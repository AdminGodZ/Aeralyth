//! Moving an encrypted file or folder into another folder.
//!
//! A node's key is wrapped by its parent folder's key (or the account root key
//! at the top level), so a move is a new record whose single owner wrapper
//! names the destination. The server reads the destination from that signed
//! wrapper, checks it against the tree, and switches the node's parent in the
//! same transaction that publishes the record. Content and descendants are not
//! touched, so moving a large folder costs one request.

use actix_web::{HttpRequest, HttpResponse, Result, error, web};

use super::{
    DecodedNodeRecord, PublishResponse, decode_and_verify_node_record, encode_bytes, identifier,
    insert_node_record, insert_share_wrappers, lock_share_topology, parse_node_publication,
    publication_share_wrappers, reject_fenced_share_write, replace_owner_wrappers,
    update_node_head, update_share_sync_job, validate_head_cas, validate_owner_wrappers,
};
use crate::auth::{require_header_csrf, require_principal};
use crate::collection_timestamps::touch_ancestor_collections;
use crate::db::{execute_cached, query_one_cached, query_opt_cached};
use crate::state::{AppState, LoadShedError};

/// The hierarchy guard allows at most this many ancestors above any node.
const MAX_ANCESTORS: i32 = 100;

/// The destination folder, locked so it cannot be trashed or deleted while
/// the node moves into it.
pub(super) const MOVE_DESTINATION_QUERY: &str = "
    SELECT entry_type, state, e2ee_state
    FROM visible_files AS files
    WHERE id = $1 AND owner_id = $2
    FOR SHARE
";

/// How many ancestors the destination has, and whether the moved node is one
/// of them, which would make the move a cycle.
pub(super) const MOVE_DESTINATION_ANCESTRY_QUERY: &str = "
    WITH RECURSIVE ancestors AS (
      SELECT id, parent_id, ARRAY[id]::text[] AS visited_ids, 0 AS depth
      FROM visible_files AS files
      WHERE id = $1 AND owner_id = $2

      UNION ALL

      SELECT parent.id, parent.parent_id, child.visited_ids || parent.id, child.depth + 1
      FROM visible_files AS parent
      INNER JOIN ancestors AS child ON child.parent_id = parent.id
      WHERE parent.owner_id = $2
        AND child.depth < 100
        AND NOT parent.id = ANY(child.visited_ids)
    )
    SELECT COALESCE(max(depth), 0)::integer AS ancestor_count,
           COALESCE(bool_or(id = $3), FALSE) AS inside_node
    FROM ancestors
";

/// Whether anything sits more than `$3` levels below the node. Only folders
/// have children, so the walk follows folders alone and stops at that depth
/// instead of visiting the whole subtree.
pub(super) const MOVE_SUBTREE_DEPTH_QUERY: &str = "
    WITH RECURSIVE folders AS (
      SELECT id, ARRAY[id]::text[] AS visited_ids, 0 AS depth
      FROM files
      WHERE id = $1 AND owner_id = $2 AND entry_type = 'folder'

      UNION ALL

      SELECT child.id, parent.visited_ids || child.id, parent.depth + 1
      FROM files AS child
      INNER JOIN folders AS parent ON child.parent_id = parent.id
      WHERE child.owner_id = $2
        AND child.entry_type = 'folder'
        AND parent.depth < $3
        AND parent.depth < 100
        AND NOT child.id = ANY(parent.visited_ids)
    )
    SELECT EXISTS (
      SELECT 1
      FROM files
      WHERE files.owner_id = $2
        AND files.parent_id IN (SELECT id FROM folders WHERE depth = $3)
    ) AS too_deep
";

/// The shares (other than revoked ones) rooted at the folder or one of its
/// ancestors: everyone a node in that folder is shared with.
pub(super) const MOVE_SHARE_COVERAGE_QUERY: &str = "
    WITH RECURSIVE ancestors AS (
      SELECT id, parent_id, ARRAY[id]::text[] AS visited_ids, 0 AS depth
      FROM visible_files AS files
      WHERE id = $1 AND owner_id = $2

      UNION ALL

      SELECT parent.id, parent.parent_id, child.visited_ids || parent.id, child.depth + 1
      FROM visible_files AS parent
      INNER JOIN ancestors AS child ON child.parent_id = parent.id
      WHERE parent.owner_id = $2
        AND child.depth < 100
        AND NOT parent.id = ANY(child.visited_ids)
    )
    SELECT COALESCE(array_agg(shares.id ORDER BY shares.id), ARRAY[]::text[]) AS share_ids
    FROM vault_shares AS shares
    INNER JOIN ancestors ON ancestors.id = shares.root_node_id
    WHERE shares.owner_id = $2 AND shares.status <> 'revoked'
";

pub async fn move_node(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<String>,
    body: web::Payload,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    require_header_csrf(&state, &request).await?;
    state.db.release_request_connection().await;
    let _mutation_permit = state
        .upload_control_limiter
        .try_acquire(&user.id)
        .map_err(|()| LoadShedError::too_many_requests("vault mutation capacity is full"))?;
    let body = parse_node_publication(&state, &user.id, &request, body, false).await?;
    let decoded = decode_and_verify_node_record(&state, &user, body).await?;
    let node_id = path.into_inner();
    if decoded.verified.bootstrap.node_id != node_id {
        return Err(error::ErrorBadRequest("node record targets another node"));
    }
    let destination = owner_wrapper_parent(&decoded)?;
    if destination.as_deref() == Some(node_id.as_str()) {
        return Err(error::ErrorBadRequest(
            "A folder can't be moved into itself.",
        ));
    }

    let _recursive_permit = state.acquire_recursive_operation(&user.id).await?;
    crate::auth::revalidate_principal(&state, &request).await?;
    let mut client = state.db.get().await.map_err(crate::db::http_error)?;
    let transaction = client
        .transaction()
        .await
        .map_err(error::ErrorInternalServerError)?;
    // Share coverage is compared below; holding the owner's topology lock keeps
    // a share from being created or rotated between that check and the move.
    lock_share_topology(&transaction, &user.id).await?;
    let file = query_opt_cached(
        &transaction,
        "
                SELECT parent_id, state, entry_type, current_generation_number,
                       current_generation_id, size_bytes
                FROM visible_files AS files
                WHERE id = $1 AND owner_id = $2 AND e2ee_state = 'encrypted'
                FOR UPDATE
            ",
        &[&node_id, &user.id],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    let Some(file) = file else {
        return Ok(HttpResponse::NotFound().finish());
    };
    if file.get::<_, String>("state") != "active" {
        return Err(error::ErrorConflict("Items in the trash can't be moved."));
    }
    let current_parent: Option<String> = file.get("parent_id");
    if current_parent == destination {
        return Err(error::ErrorConflict("This item is already in that folder."));
    }

    let head = query_one_cached(
        &transaction,
        "SELECT record_version, record_hash FROM vault_node_heads WHERE node_id = $1 FOR UPDATE",
        &[&node_id],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    validate_head_cas(
        head.get("record_version"),
        head.get::<_, Vec<u8>>("record_hash").as_slice(),
        &decoded.verified.bootstrap,
    )?;
    let current_generation_number: i64 = file.get("current_generation_number");
    let current_generation_id: Vec<u8> = file.get("current_generation_id");
    if decoded.verified.bootstrap.generation_number != current_generation_number as u64
        || decoded.verified.bootstrap.generation_id.as_slice() != current_generation_id
        || decoded.verified.bootstrap.ciphertext_length != file.get::<_, i64>("size_bytes") as u64
    {
        return Err(error::ErrorConflict(
            "node generation changed; regenerate the record",
        ));
    }

    if let Some(destination) = destination.as_deref() {
        let folder = query_opt_cached(
            &transaction,
            MOVE_DESTINATION_QUERY,
            &[&destination, &user.id],
        )
        .await
        .map_err(error::ErrorInternalServerError)?;
        let Some(folder) = folder else {
            return Err(error::ErrorNotFound(
                "The destination folder no longer exists.",
            ));
        };
        if folder.get::<_, String>("entry_type") != "folder"
            || folder.get::<_, String>("state") != "active"
        {
            return Err(error::ErrorConflict(
                "The destination folder no longer exists.",
            ));
        }
        if folder.get::<_, String>("e2ee_state") != "encrypted" {
            return Err(error::ErrorConflict(
                "Items can only be moved into encrypted folders.",
            ));
        }
        let ancestry = query_one_cached(
            &transaction,
            MOVE_DESTINATION_ANCESTRY_QUERY,
            &[&destination, &user.id, &node_id],
        )
        .await
        .map_err(error::ErrorInternalServerError)?;
        if ancestry.get::<_, bool>("inside_node") {
            return Err(error::ErrorConflict(
                "A folder can't be moved into one of its own subfolders.",
            ));
        }
        // Every node already has at most MAX_ANCESTORS ancestors, so a move
        // that does not go deeper cannot break the limit for its descendants.
        // A deeper move only walks as many levels as the subtree may still use.
        let current_ancestors = match current_parent.as_deref() {
            Some(parent) => {
                query_one_cached(
                    &transaction,
                    MOVE_DESTINATION_ANCESTRY_QUERY,
                    &[&parent, &user.id, &node_id],
                )
                .await
                .map_err(error::ErrorInternalServerError)?
                .get::<_, i32>("ancestor_count")
                    + 1
            }
            None => 0,
        };
        let next_ancestors = ancestry.get::<_, i32>("ancestor_count") + 1;
        if let Some(levels_left) = levels_left_below(current_ancestors, next_ancestors) {
            let too_deep = levels_left < 0
                || query_one_cached(
                    &transaction,
                    MOVE_SUBTREE_DEPTH_QUERY,
                    &[&node_id, &user.id, &levels_left],
                )
                .await
                .map_err(error::ErrorInternalServerError)?
                .get::<_, bool>("too_deep");
            if too_deep {
                return Err(error::ErrorConflict(
                    "Folders can be nested at most 100 levels deep.",
                ));
            }
        }
    }

    let (current_shares, destination_shares) = (
        share_coverage(&transaction, current_parent.as_deref(), &user.id).await?,
        share_coverage(&transaction, destination.as_deref(), &user.id).await?,
    );
    if current_shares != destination_shares {
        return Err(error::ErrorConflict(
            "Items can't be moved into or out of a shared folder yet. Stop sharing the folder first, then move the items.",
        ));
    }
    reject_fenced_share_write(&transaction, &node_id, None, &user.id).await?;
    if let Some(destination) = destination.as_deref() {
        reject_fenced_share_write(&transaction, destination, None, &user.id).await?;
    }
    validate_owner_wrappers(&decoded, destination.as_deref())?;

    execute_cached(
        &transaction,
        "UPDATE files SET parent_id = $1, updated_at = now() WHERE id = $2 AND owner_id = $3",
        &[&destination, &node_id, &user.id],
    )
    .await
    .map_err(move_write_error)?;

    let (committed_share_wrappers, share_sync_required) = publication_share_wrappers(
        &transaction,
        &decoded,
        &node_id,
        destination.as_deref(),
        &user.id,
        false,
    )
    .await?;
    insert_node_record(&transaction, &user.id, &decoded).await?;
    update_share_sync_job(
        &transaction,
        &node_id,
        &user.id,
        i64::try_from(decoded.verified.bootstrap.record_version)
            .map_err(|_| error::ErrorBadRequest("record version is invalid"))?,
        share_sync_required,
    )
    .await?;
    replace_owner_wrappers(&transaction, &user.id, &decoded).await?;
    insert_share_wrappers(&transaction, committed_share_wrappers.iter().copied(), None).await?;
    update_node_head(&transaction, &user.id, &decoded).await?;
    for parent in [current_parent.as_deref(), destination.as_deref()] {
        touch_ancestor_collections(&transaction, parent, &user.id)
            .await
            .map_err(move_write_error)?;
    }
    transaction.commit().await.map_err(move_write_error)?;

    Ok(HttpResponse::Ok().json(PublishResponse {
        node_id,
        generation_number: current_generation_number,
        generation_id: encode_bytes(current_generation_id),
        record_version: decoded.verified.bootstrap.record_version as i64,
        record_hash: encode_bytes(decoded.verified.record_hash),
        share_sync_required,
    }))
}

/// The parent the record's single owner wrapper is sealed under: a folder for
/// a parent-node wrapper, or none for an account-root wrapper.
fn owner_wrapper_parent(decoded: &DecodedNodeRecord) -> Result<Option<String>> {
    let mut owner_wrappers = decoded
        .wrappers
        .iter()
        .map(|wrapper| &wrapper.record)
        .filter(|wrapper| matches!(wrapper.kind, 1 | 2));
    let (Some(wrapper), None) = (owner_wrappers.next(), owner_wrappers.next()) else {
        return Err(error::ErrorBadRequest(
            "an owner record must contain exactly one node-key wrapper",
        ));
    };
    match (wrapper.kind, wrapper.parent_node_id.as_ref()) {
        (1, None) => Ok(None),
        (2, Some(parent)) => Ok(Some(identifier(parent).to_owned())),
        _ => Err(error::ErrorBadRequest(
            "node-key wrapper does not name a valid parent",
        )),
    }
}

/// How many levels the node's subtree may use below it after moving from a
/// place with `current_ancestors` to one with `next_ancestors`, or `None` when
/// the move is not deeper and so cannot break the limit.
fn levels_left_below(current_ancestors: i32, next_ancestors: i32) -> Option<i32> {
    (next_ancestors > current_ancestors).then_some(MAX_ANCESTORS - next_ancestors)
}

async fn share_coverage(
    transaction: &deadpool_postgres::Transaction<'_>,
    folder_id: Option<&str>,
    owner_id: &str,
) -> Result<Vec<String>> {
    let Some(folder_id) = folder_id else {
        return Ok(Vec::new());
    };
    Ok(query_one_cached(
        transaction,
        MOVE_SHARE_COVERAGE_QUERY,
        &[&folder_id, &owner_id],
    )
    .await
    .map_err(error::ErrorInternalServerError)?
    .get("share_ids"))
}

/// The hierarchy and tree-operation guards refuse a move in the database; say
/// why instead of answering with a bare server error.
fn move_write_error(failure: tokio_postgres::Error) -> actix_web::Error {
    match failure.code().map(|code| code.code()) {
        Some("55000") => error::ErrorConflict("tree operation is still processing"),
        Some("23514") => {
            error::ErrorConflict("A folder can't be moved into one of its own subfolders.")
        }
        Some("40001" | "40P01") => error::ErrorConflict("node head changed; regenerate the record"),
        _ => error::ErrorInternalServerError(failure),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn moves_that_do_not_go_deeper_skip_the_subtree_walk() {
        assert_eq!(levels_left_below(5, 5), None);
        assert_eq!(levels_left_below(5, 1), None);
        assert_eq!(levels_left_below(100, 1), None);
    }

    #[test]
    fn deeper_moves_walk_only_the_levels_left() {
        assert_eq!(levels_left_below(0, 1), Some(99));
        assert_eq!(levels_left_below(3, 40), Some(60));
        assert_eq!(levels_left_below(1, 100), Some(0));
        assert_eq!(levels_left_below(1, 101), Some(-1));
    }

    #[test]
    fn move_queries_stay_owner_scoped_and_bounded() {
        for query in [
            MOVE_DESTINATION_ANCESTRY_QUERY,
            MOVE_SUBTREE_DEPTH_QUERY,
            MOVE_SHARE_COVERAGE_QUERY,
        ] {
            assert!(query.contains("owner_id = $2"));
            assert!(query.contains("depth < 100"));
            assert!(query.contains("visited_ids"));
        }
        assert!(MOVE_SUBTREE_DEPTH_QUERY.contains("parent.depth < $3"));
        assert!(MOVE_SHARE_COVERAGE_QUERY.contains("status <> 'revoked'"));
        assert!(MOVE_DESTINATION_QUERY.contains("owner_id = $2"));
        assert!(MOVE_DESTINATION_QUERY.contains("FOR SHARE"));
    }
}
