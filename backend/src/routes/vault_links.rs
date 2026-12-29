//! Link shares: encrypted vault shares with no named recipients.
//!
//! The epoch key of a link share lives only in the URL fragment. A browser
//! derives an access token from it and sends that in a header; the server keeps
//! only the token's SHA-256 and serves the same encrypted node records and
//! share wrappers that recipients get. It never sees the key.
use super::*;
use crate::routes::auth::anonymous_client;
use crate::share_link_check::LinkName;
use actix_web::http::header::CACHE_CONTROL;
use time::OffsetDateTime;
use time::format_description::well_known::Rfc3339;
use tokio_postgres::error::SqlState;

const LINK_ACCESS_HEADER: &str = "x-aeralyth-link-access";
const LINK_TOKEN_BYTES: usize = 32;
const OWNED_SHARE_LINKS_LIMIT: i64 = 100;
const LINK_CHILDREN_PAGE_SIZE: usize = 200;
/// Raw record bytes one children page may carry. Base64 and the fixed JSON
/// fields keep the encoded page under about 6 MiB.
const MAX_LINK_CHILDREN_RAW_BYTES: i64 = 4 * 1024 * 1024;
const LINK_CHILDREN_CURSOR_SCOPE: &str = "vault-link-children";
const MIN_LINK_LIFETIME: time::Duration = time::Duration::minutes(5);
const MAX_LINK_LIFETIME: time::Duration = time::Duration::days(365);
/// Browsers compute expiry from their own clock.
const LINK_CLOCK_SLACK: time::Duration = time::Duration::seconds(60);

/// Authorizes a link share by id and access-token hash, and locks the share and
/// its epoch so a revoke cannot race the response. `$3` is the node to read, or
/// NULL for the share root; any other node must sit below the root.
pub(super) const LINK_NODE_SNAPSHOT_QUERY: &str = "
    WITH RECURSIVE ancestors AS (
      SELECT id, parent_id, ARRAY[id]::text[] AS visited_ids,
             0::integer AS depth FROM visible_files AS files
      WHERE id = $3::text AND state = 'active' AND e2ee_state = 'encrypted'
      UNION ALL
      SELECT parent.id, parent.parent_id,
             child.visited_ids || parent.id, child.depth + 1
      FROM visible_files AS parent
      INNER JOIN ancestors AS child ON child.parent_id = parent.id
      WHERE parent.state = 'active' AND parent.e2ee_state = 'encrypted'
        AND child.depth < 100
        AND NOT parent.id = ANY(child.visited_ids)
    ), authorized_share AS MATERIALIZED (
      SELECT shares.id AS share_id, shares.owner_id, shares.root_node_id,
             roots.entry_type AS root_entry_type, shares.active_epoch,
             shares.link_access_scope, shares.link_expires_at,
             COALESCE(shares.link_expires_at <= now(), FALSE) AS link_expired,
             epochs.protocol_version AS epoch_protocol_version,
             epochs.wrapper_set_root AS epoch_wrapper_set_root,
             epochs.wrapper_count AS epoch_wrapper_count
      FROM vault_shares AS shares
      INNER JOIN users AS owners
        ON owners.id = shares.owner_id
       AND owners.status = 'active'
      INNER JOIN visible_files AS roots
        ON roots.id = shares.root_node_id
       AND roots.owner_id = shares.owner_id
       AND roots.state = 'active'
       AND roots.e2ee_state = 'encrypted'
      INNER JOIN vault_share_epochs AS epochs
        ON epochs.share_id = shares.id
       AND epochs.epoch = shares.active_epoch
       AND epochs.status = 'published'
      WHERE shares.id = $1 AND shares.kind = 'link'
        AND shares.link_access_hash = $2
        AND shares.status = 'active'
      FOR SHARE OF shares, epochs
    ), node AS MATERIALIZED (
      SELECT files.id AS node_id, files.entry_type,
             files.current_generation_number, files.current_generation_id,
             records.bootstrap_cbor, records.bootstrap_signature,
             records.encrypted_manifest, records.signer_key_version,
             heads.record_version AS node_record_version, heads.record_hash,
             signer.ed25519_public_key AS node_signer_ed25519_public_key,
             generations.object_key, generations.ciphertext_length,
             generations.crypto_chunk_bytes, generations.chunk_count,
             generations.ciphertext_merkle_root
      FROM authorized_share
      INNER JOIN visible_files AS files
        ON files.id = COALESCE($3::text, authorized_share.root_node_id)
       AND files.owner_id = authorized_share.owner_id
       AND files.state = 'active'
       AND files.e2ee_state = 'encrypted'
      INNER JOIN vault_node_heads AS heads ON heads.node_id = files.id
      INNER JOIN vault_node_records AS records
        ON records.node_id = heads.node_id
       AND records.record_version = heads.record_version
      INNER JOIN vault_identity_keys AS signer
        ON signer.user_id = records.owner_id
       AND signer.key_version = records.signer_key_version
      LEFT JOIN vault_object_generations AS generations
        ON generations.node_id = files.id
       AND generations.generation_number = files.current_generation_number
       AND generations.status = 'published'
      WHERE $3::text IS NULL
         OR EXISTS (
           SELECT 1 FROM ancestors
           WHERE ancestors.id = authorized_share.root_node_id
         )
    ), current_wrappers AS MATERIALIZED (
      SELECT DISTINCT ON (wrappers.wrapper_kind)
             wrappers.wrapper_kind, wrappers.canonical_cbor,
             wrappers.merkle_leaf_index, wrappers.merkle_proof,
             wrappers.commitment_source
      FROM authorized_share
      CROSS JOIN node
      INNER JOIN vault_share_wrappers AS wrappers
        ON wrappers.share_id = authorized_share.share_id
       AND wrappers.epoch = authorized_share.active_epoch
       AND wrappers.node_id = node.node_id
       AND wrappers.record_version = node.node_record_version
       AND (
         wrappers.wrapper_kind = 'metadata'
         OR (
           wrappers.wrapper_kind = 'generation_dek'
           AND wrappers.generation_id = node.current_generation_id
         )
       )
      ORDER BY wrappers.wrapper_kind,
               wrappers.record_version DESC,
               wrappers.wrapper_id DESC
    ), wrapper_snapshot AS MATERIALIZED (
      SELECT
        COALESCE(array_agg(canonical_cbor ORDER BY wrapper_kind), ARRAY[]::bytea[])
          AS wrapper_cbors,
        COALESCE(array_agg(merkle_leaf_index ORDER BY wrapper_kind), ARRAY[]::integer[])
          AS wrapper_leaf_indexes,
        COALESCE(array_agg(merkle_proof ORDER BY wrapper_kind), ARRAY[]::bytea[])
          AS wrapper_merkle_proofs,
        COALESCE(array_agg(commitment_source ORDER BY wrapper_kind), ARRAY[]::text[])
          AS wrapper_commitment_sources
      FROM current_wrappers
    )
    SELECT authorized_share.*,
           node.*,
           wrapper_snapshot.*,
           directory.canonical_cbor AS directory_cbor,
           directory.signature AS directory_signature,
           directory.wrapper_set_root AS directory_wrapper_set_root,
           directory.wrapper_count AS directory_wrapper_count,
           directory.signer_key_version AS directory_signer_key_version
    FROM authorized_share
    LEFT JOIN node ON TRUE
    CROSS JOIN wrapper_snapshot
    LEFT JOIN vault_share_wrapper_directories AS directory
      ON directory.node_id = node.node_id
     AND directory.record_version = node.node_record_version
";

/// One keyset page of a shared folder's children, with each child's record,
/// current link wrappers and wrapper directory, in a single round trip. The
/// page stops early once its raw record bytes pass `$6`, keeping at least one
/// child. Every row repeats the share; a folder without children yields one
/// row whose child columns are NULL.
pub(super) const LINK_CHILDREN_QUERY: &str = "
    WITH RECURSIVE ancestors AS (
      SELECT id, parent_id, ARRAY[id]::text[] AS visited_ids,
             0::integer AS depth FROM visible_files AS files
      WHERE id = $3::text AND state = 'active' AND e2ee_state = 'encrypted'
      UNION ALL
      SELECT parent.id, parent.parent_id,
             child.visited_ids || parent.id, child.depth + 1
      FROM visible_files AS parent
      INNER JOIN ancestors AS child ON child.parent_id = parent.id
      WHERE parent.state = 'active' AND parent.e2ee_state = 'encrypted'
        AND child.depth < 100
        AND NOT parent.id = ANY(child.visited_ids)
    ), authorized_share AS MATERIALIZED (
      SELECT shares.id AS share_id, shares.owner_id, shares.root_node_id,
             roots.entry_type AS root_entry_type, shares.active_epoch,
             shares.link_access_scope, shares.link_expires_at,
             COALESCE(shares.link_expires_at <= now(), FALSE) AS link_expired,
             epochs.protocol_version AS epoch_protocol_version,
             epochs.wrapper_set_root AS epoch_wrapper_set_root,
             epochs.wrapper_count AS epoch_wrapper_count
      FROM vault_shares AS shares
      INNER JOIN users AS owners
        ON owners.id = shares.owner_id
       AND owners.status = 'active'
      INNER JOIN visible_files AS roots
        ON roots.id = shares.root_node_id
       AND roots.owner_id = shares.owner_id
       AND roots.state = 'active'
       AND roots.e2ee_state = 'encrypted'
      INNER JOIN vault_share_epochs AS epochs
        ON epochs.share_id = shares.id
       AND epochs.epoch = shares.active_epoch
       AND epochs.status = 'published'
      WHERE shares.id = $1 AND shares.kind = 'link'
        AND shares.link_access_hash = $2
        AND shares.status = 'active'
      FOR SHARE OF shares, epochs
    ), folder AS MATERIALIZED (
      SELECT files.id, files.owner_id
      FROM authorized_share
      INNER JOIN visible_files AS files
        ON files.id = $3::text
       AND files.owner_id = authorized_share.owner_id
       AND files.state = 'active'
       AND files.e2ee_state = 'encrypted'
       AND files.entry_type = 'folder'
      WHERE EXISTS (
        SELECT 1 FROM ancestors
        WHERE ancestors.id = authorized_share.root_node_id
      )
    ), page AS MATERIALIZED (
      SELECT files.id, files.owner_id, files.entry_type,
             files.current_generation_number, files.current_generation_id,
             heads.record_version, heads.record_hash,
             (octet_length(records.bootstrap_cbor)::bigint
              + octet_length(records.bootstrap_signature)
              + octet_length(records.encrypted_manifest)
              + 1024)::bigint AS raw_bytes
      FROM folder
      INNER JOIN visible_files AS files
        ON files.owner_id = folder.owner_id
       AND files.parent_id = folder.id
       AND files.state = 'active'
       AND files.e2ee_state = 'encrypted'
      INNER JOIN vault_node_heads AS heads ON heads.node_id = files.id
      INNER JOIN vault_node_records AS records
        ON records.node_id = heads.node_id
       AND records.record_version = heads.record_version
      WHERE $4::text IS NULL OR files.id > $4::text
      ORDER BY files.id
      LIMIT $5
    ), selected AS MATERIALIZED (
      SELECT budget.*
      FROM (
        SELECT page.*, sum(page.raw_bytes) OVER (ORDER BY page.id) AS running_bytes
        FROM page
      ) AS budget
      WHERE budget.running_bytes - budget.raw_bytes < $6::bigint
    )
    SELECT authorized_share.*,
           EXISTS (SELECT 1 FROM folder) AS folder_found,
           (SELECT count(*) FROM page) AS page_rows,
           child.*
    FROM authorized_share
    LEFT JOIN LATERAL (
      SELECT selected.id AS node_id, selected.entry_type,
             selected.current_generation_number, selected.current_generation_id,
             records.bootstrap_cbor, records.bootstrap_signature,
             records.encrypted_manifest, records.signer_key_version,
             selected.record_version AS node_record_version, selected.record_hash,
             signer.ed25519_public_key AS node_signer_ed25519_public_key,
             generations.object_key, generations.ciphertext_length,
             generations.crypto_chunk_bytes, generations.chunk_count,
             generations.ciphertext_merkle_root,
             wrapper_snapshot.*,
             directory.canonical_cbor AS directory_cbor,
             directory.signature AS directory_signature,
             directory.wrapper_set_root AS directory_wrapper_set_root,
             directory.wrapper_count AS directory_wrapper_count,
             directory.signer_key_version AS directory_signer_key_version
      FROM selected
      INNER JOIN vault_node_records AS records
        ON records.node_id = selected.id
       AND records.record_version = selected.record_version
      INNER JOIN vault_identity_keys AS signer
        ON signer.user_id = records.owner_id
       AND signer.key_version = records.signer_key_version
      LEFT JOIN vault_object_generations AS generations
        ON generations.node_id = selected.id
       AND generations.generation_number = selected.current_generation_number
       AND generations.status = 'published'
      CROSS JOIN LATERAL (
        SELECT
          COALESCE(array_agg(current_wrappers.canonical_cbor
                             ORDER BY current_wrappers.wrapper_kind), ARRAY[]::bytea[])
            AS wrapper_cbors,
          COALESCE(array_agg(current_wrappers.merkle_leaf_index
                             ORDER BY current_wrappers.wrapper_kind), ARRAY[]::integer[])
            AS wrapper_leaf_indexes,
          COALESCE(array_agg(current_wrappers.merkle_proof
                             ORDER BY current_wrappers.wrapper_kind), ARRAY[]::bytea[])
            AS wrapper_merkle_proofs,
          COALESCE(array_agg(current_wrappers.commitment_source
                             ORDER BY current_wrappers.wrapper_kind), ARRAY[]::text[])
            AS wrapper_commitment_sources
        FROM (
          SELECT DISTINCT ON (wrappers.wrapper_kind)
                 wrappers.wrapper_kind, wrappers.canonical_cbor,
                 wrappers.merkle_leaf_index, wrappers.merkle_proof,
                 wrappers.commitment_source
          FROM vault_share_wrappers AS wrappers
          WHERE wrappers.share_id = authorized_share.share_id
            AND wrappers.epoch = authorized_share.active_epoch
            AND wrappers.node_id = selected.id
            AND wrappers.record_version = selected.record_version
            AND (
              wrappers.wrapper_kind = 'metadata'
              OR (
                wrappers.wrapper_kind = 'generation_dek'
                AND wrappers.generation_id = selected.current_generation_id
              )
            )
          ORDER BY wrappers.wrapper_kind,
                   wrappers.record_version DESC,
                   wrappers.wrapper_id DESC
        ) AS current_wrappers
      ) AS wrapper_snapshot
      LEFT JOIN vault_share_wrapper_directories AS directory
        ON directory.node_id = selected.id
       AND directory.record_version = selected.record_version
    ) AS child ON TRUE
    ORDER BY child.node_id
";

/// A link that ended at its expiry has that moment as its `revoked_at`. It
/// stays in its owner's list, without its keys, until they turn it off.
pub(super) const OWNED_SHARE_LINKS_QUERY: &str = "
    SELECT shares.id, shares.root_node_id, shares.link_access_scope,
           shares.link_expires_at, shares.created_at, shares.active_epoch,
           COALESCE(shares.link_expires_at <= now(), FALSE) AS link_expired,
           owner_keys.wrapper_id, owner_keys.root_ciphertext
    FROM vault_shares AS shares
    LEFT JOIN vault_share_owner_keys AS owner_keys
      ON owner_keys.share_id = shares.id
     AND owner_keys.epoch = shares.active_epoch
    WHERE shares.owner_id = $1 AND shares.root_node_id = $2
      AND shares.kind = 'link'
      AND (shares.status <> 'revoked' OR shares.revoked_at = shares.link_expires_at)
      AND (owner_keys.share_id IS NOT NULL OR shares.link_expires_at <= now())
    ORDER BY shares.created_at DESC, shares.id DESC
    LIMIT $3
";

pub(super) const UPDATE_SHARE_LINK_QUERY: &str = "
    UPDATE vault_shares
    SET link_access_scope = $3, link_expires_at = $4, updated_at = now()
    WHERE id = $1 AND owner_id = $2
      AND kind = 'link' AND status <> 'revoked'
      AND (link_expires_at IS NULL OR link_expires_at > now())
    RETURNING root_node_id, created_at, link_access_scope, link_expires_at
";

const OWNED_LINK_EXPIRED_QUERY: &str = "
    SELECT 1 FROM vault_shares
    WHERE id = $1 AND owner_id = $2 AND kind = 'link'
      AND link_expires_at <= now()
      AND (status <> 'revoked' OR revoked_at = link_expires_at)
";

pub(super) const REVOKE_SHARE_LINK_QUERY: &str = "
    UPDATE vault_shares
    SET status = 'revoked', revoked_at = now(), updated_at = now()
    WHERE id = $1 AND owner_id = $2 AND kind = 'link'
      AND (status <> 'revoked' OR revoked_at = link_expires_at)
";

/// Tells a visitor whose link has ended whether that was its expiry.
const EXPIRED_LINK_QUERY: &str = "
    SELECT 1 FROM vault_shares
    WHERE id = $1 AND kind = 'link' AND link_access_hash = $2
      AND status = 'revoked' AND revoked_at = link_expires_at
";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ShareLinkSummary {
    share_id: String,
    root_node_id: String,
    access_scope: String,
    expires_at: Option<String>,
    created_at: String,
    status: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OwnerEpochKeyResponse {
    wrapper_id: String,
    ciphertext: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OwnedShareLink {
    share_id: String,
    root_node_id: String,
    access_scope: String,
    expires_at: Option<String>,
    created_at: String,
    status: &'static str,
    epoch: i64,
    /// Null once the link has ended.
    owner_epoch_key: Option<OwnerEpochKeyResponse>,
}

#[derive(Serialize)]
struct OwnedShareLinksResponse {
    links: Vec<OwnedShareLink>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OwnedShareLinksQuery {
    root_node_id: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UpdateShareLinkRequest {
    access_scope: String,
    expires_at: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct LinkChildrenQuery {
    cursor: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct LinkChildrenCursor {
    scope: String,
    share_id: String,
    folder_id: String,
    id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LinkShareMaterial {
    share_id: String,
    epoch: i64,
    root_node_id: String,
    wrapper_set_root: String,
    wrapper_count: i32,
    wrapper_proofs: Vec<Option<ShareWrapperProofResponse>>,
    directory: Option<ShareDirectoryResponse>,
}

/// The recipient metadata plan shape with `share: null` and the link's
/// wrapper commitment in `link`.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LinkPlanResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    parent_id: Option<String>,
    node_id: String,
    entry_type: String,
    generation_number: i64,
    generation_id: String,
    ciphertext_length: i64,
    crypto_chunk_bytes: i32,
    chunk_count: i32,
    ciphertext_merkle_root: String,
    /// Present (possibly null) only on download plans.
    #[serde(skip_serializing_if = "Option::is_none")]
    download_url: Option<Option<String>>,
    bootstrap_cbor: String,
    bootstrap_signature: String,
    encrypted_manifest: String,
    wrappers: Vec<String>,
    signer_key_version: i64,
    signer_ed25519_public_key: String,
    record_version: i64,
    record_hash: String,
    share: Option<()>,
    link: LinkShareMaterial,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LinkRootResponse {
    share_id: String,
    epoch: i64,
    root_node_id: String,
    entry_type: String,
    access_scope: String,
    expires_at: Option<String>,
    plan: LinkPlanResponse,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LinkChildrenResponse {
    entries: Vec<LinkPlanResponse>,
    next_cursor: Option<String>,
    has_more: bool,
    pending_count: usize,
}

struct LinkShareSnapshot {
    share_id: String,
    root_node_id: String,
    active_epoch: i64,
    access_scope: String,
    expires_at: Option<OffsetDateTime>,
    expired: bool,
    epoch_protocol_version: i16,
    epoch_wrapper_set_root: Option<Vec<u8>>,
    epoch_wrapper_count: Option<i32>,
}

struct LinkNodeSnapshot {
    node_id: String,
    entry_type: String,
    generation_number: i64,
    generation_id: Vec<u8>,
    bootstrap_cbor: Vec<u8>,
    bootstrap_signature: Vec<u8>,
    encrypted_manifest: Vec<u8>,
    signer_key_version: i64,
    record_version: i64,
    record_hash: Vec<u8>,
    signer_ed25519_public_key: Vec<u8>,
    object_key: Option<String>,
    ciphertext_length: Option<i64>,
    crypto_chunk_bytes: Option<i32>,
    chunk_count: Option<i32>,
    ciphertext_merkle_root: Option<Vec<u8>>,
    wrappers: Vec<SharedWrapperSnapshot>,
    directory: Option<SharedDirectorySnapshot>,
}

impl LinkNodeSnapshot {
    /// Share sync has not written this node's current wrappers yet.
    fn is_pending(&self) -> bool {
        self.wrappers.len() != expected_link_wrapper_count(&self.entry_type)
    }
}

fn expected_link_wrapper_count(entry_type: &str) -> usize {
    if entry_type == "file" { 2 } else { 1 }
}

// ---------------------------------------------------------------------------
// Owner endpoints
// ---------------------------------------------------------------------------

pub async fn create_share_link(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Payload,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    require_header_csrf(&state, &request).await?;
    require_configured_vault(&user)?;
    state.db.release_request_connection().await;
    if !is_binary_publication(&request) {
        return Err(error::ErrorUnsupportedMediaType(
            "share link publication Content-Type must be application/vnd.aeralyth.vault-publication",
        ));
    }
    let bytes = read_publication_body(&request, body, VAULT_SHARE_PUBLICATION_LIMIT).await?;
    let _mutation_permit = state.acquire_upload_control(&request, &user.id).await?;
    let mut body = run_publication_decode(&state, &user.id, move || {
        vault_wire::decode_create_share_link(bytes)
            .map_err(|failure| (400_u16, failure.to_string()))
    })
    .await?;
    validate_prefixed_id(&body.share_id, "shr_", "share id")?;
    validate_node_id(&body.root_node_id)?;
    let access_scope = link_access_scope(&body.access_scope)?;
    let now = OffsetDateTime::now_utc();
    let expires_at = link_expiry_from_millis(body.expires_at_ms, now)?;
    let access_hash: [u8; 32] = body
        .access_hash
        .as_ref()
        .try_into()
        .map_err(|_| error::ErrorBadRequest("share link access hash has an invalid length"))?;
    let owner_epoch_key = validate_owner_epoch_key(&body.owner_epoch_key)?;
    let wrapper_input = std::mem::take(&mut body.wrappers);
    let validation_share_id = body.share_id.clone();
    let wrappers = state
        .vault_validation
        .run(&user.id, move || {
            decode_share_wrappers(wrapper_input, &validation_share_id, 1)
                .map_err(|failure| failure.to_string())
        })
        .await
        .map_err(vault_validation_error)?
        .map_err(error::ErrorBadRequest)?;
    let _recursive_permit = state.acquire_recursive_operation(&user.id).await?;
    crate::auth::revalidate_principal(&state, &request).await?;
    let Some(snapshot) = read_owned_subtree_snapshot(&state, &body.root_node_id, &user.id).await?
    else {
        return Ok(HttpResponse::NotFound().body("encrypted share root not found"));
    };
    drop(_recursive_permit);
    let (wrappers, wrapper_commitment, share_hash, snapshot) = state
        .vault_validation
        .run(&user.id, move || {
            validate_wrapper_completeness(&wrappers, &snapshot)
                .map_err(|failure| failure.to_string())?;
            let wrapper_commitment =
                share_wrapper_commitment(&wrappers).map_err(|failure| failure.to_string())?;
            // A link share has no envelopes; its record commits to the
            // subtree snapshot and the wrapper set only.
            let share_hash =
                share_record_hash(&snapshot_hash(&snapshot), &wrapper_commitment, &[], 1);
            Ok::<_, String>((wrappers, wrapper_commitment, share_hash, snapshot))
        })
        .await
        .map_err(vault_validation_error)?
        .map_err(error::ErrorBadRequest)?;
    let _recursive_permit = state.acquire_recursive_operation(&user.id).await?;
    crate::auth::revalidate_principal(&state, &request).await?;
    let mut client = state.db.get().await.map_err(crate::db::http_error)?;
    // As in `create_share`, every statement sees what is there after the lock.
    let transaction = client.transaction().await.map_err(share_write_error)?;
    lock_share_topology(&transaction, &user.id).await?;
    let root = query_opt_cached(
        &transaction,
        "SELECT 1 FROM visible_files AS files WHERE id = $1 AND owner_id = $2 AND e2ee_state = 'encrypted' AND state = 'active' FOR UPDATE",
        &[&body.root_node_id, &user.id],
    )
    .await
    .map_err(share_write_error)?;
    if root.is_none() {
        return Ok(HttpResponse::NotFound().body("encrypted share root not found"));
    }
    let current_snapshot = subtree_snapshot(&transaction, &body.root_node_id, &user.id).await?;
    if current_snapshot != snapshot {
        return Err(error::ErrorConflict(
            "shared subtree changed; regenerate the share link material",
        ));
    }
    let created = query_one_cached(
        &transaction,
        "
            INSERT INTO vault_shares (
              id, owner_id, root_node_id, active_epoch, status,
              record_version, record_hash, kind, link_access_hash,
              link_access_scope, link_expires_at
            )
            VALUES ($1, $2, $3, 1, 'active', 1, $4, 'link', $5, $6, $7)
            RETURNING created_at, link_expires_at
        ",
        &[
            &body.share_id,
            &user.id,
            &body.root_node_id,
            &share_hash.as_slice(),
            &access_hash.as_slice(),
            &access_scope,
            &expires_at,
        ],
    )
    .await
    .map_err(share_link_insert_error)?;
    execute_cached(
        &transaction,
        "INSERT INTO vault_share_epochs (share_id, epoch, status, protocol_version, wrapper_set_root, wrapper_count, published_at) VALUES ($1, 1, 'published', $2, $3, $4, now())",
        &[
            &body.share_id,
            &(SHARE_ENVELOPE_VERSION as i16),
            &wrapper_commitment.root.as_slice(),
            &wrapper_commitment.count,
        ],
    )
    .await
    .map_err(share_write_error)?;
    insert_owner_epoch_key(&transaction, &body.share_id, 1, &owner_epoch_key).await?;
    insert_share_wrappers(
        &transaction,
        wrappers.iter(),
        Some((&wrapper_commitment, "epoch")),
    )
    .await?;
    confirm_new_share_allowance(&transaction, state.config.metadata_quota_bytes, &user.id).await?;
    transaction.commit().await.map_err(share_write_error)?;
    drop(client);

    Ok(no_store(HttpResponse::Created()).json(ShareLinkSummary {
        share_id: body.share_id,
        root_node_id: body.root_node_id,
        access_scope: access_scope.to_owned(),
        expires_at: timestamps::optional_api(created.get("link_expires_at")),
        created_at: timestamps::api(created.get("created_at")),
        status: "active",
    }))
}

pub async fn list_share_links(
    state: web::Data<AppState>,
    request: HttpRequest,
    query: web::Query<OwnedShareLinksQuery>,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    require_configured_vault(&user)?;
    let Some(root_node_id) = query
        .root_node_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    else {
        return Err(error::ErrorBadRequest("rootNodeId is required"));
    };
    validate_node_id(root_node_id)?;
    let rows = state
        .db
        .query(
            OWNED_SHARE_LINKS_QUERY,
            &[&user.id, &root_node_id, &OWNED_SHARE_LINKS_LIMIT],
        )
        .await
        .map_err(crate::db::http_error)?;
    let links = rows
        .into_iter()
        .map(|row| OwnedShareLink {
            share_id: row.get("id"),
            root_node_id: row.get("root_node_id"),
            access_scope: row.get("link_access_scope"),
            expires_at: timestamps::optional_api(row.get("link_expires_at")),
            created_at: timestamps::api(row.get("created_at")),
            status: if row.get::<_, bool>("link_expired") {
                "expired"
            } else {
                "active"
            },
            epoch: row.get("active_epoch"),
            owner_epoch_key: row
                .get::<_, Option<Vec<u8>>>("wrapper_id")
                .zip(row.get::<_, Option<Vec<u8>>>("root_ciphertext"))
                .map(|(wrapper_id, ciphertext)| OwnerEpochKeyResponse {
                    wrapper_id: encode_bytes(wrapper_id),
                    ciphertext: encode_bytes(ciphertext),
                }),
        })
        .collect();

    Ok(no_store(HttpResponse::Ok()).json(OwnedShareLinksResponse { links }))
}

pub async fn update_share_link(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<String>,
    body: web::Payload,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    require_header_csrf(&state, &request).await?;
    require_configured_vault(&user)?;
    let body =
        parse_json_body::<UpdateShareLinkRequest>(&request, body, VAULT_CONTROL_JSON_LIMIT).await?;
    let share_id = path.into_inner();
    let access_scope = link_access_scope(&body.access_scope)?;
    let expires_at = link_expiry_from_iso(body.expires_at.as_deref(), OffsetDateTime::now_utc())?;
    let mut client = state.db.get().await.map_err(crate::db::http_error)?;
    let transaction = client.transaction().await.map_err(crate::db::http_error)?;
    lock_share_topology(&transaction, &user.id).await?;
    let updated = query_opt_cached(
        &transaction,
        UPDATE_SHARE_LINK_QUERY,
        &[&share_id, &user.id, &access_scope, &expires_at],
    )
    .await
    .map_err(crate::db::http_error)?;
    let Some(updated) = updated else {
        let expired = query_opt_cached(
            &transaction,
            OWNED_LINK_EXPIRED_QUERY,
            &[&share_id, &user.id],
        )
        .await
        .map_err(crate::db::http_error)?;
        return Ok(if expired.is_some() {
            no_store(HttpResponse::Conflict())
                .body("This link has expired. Create a new link instead.")
        } else {
            no_store(HttpResponse::NotFound()).body("share link not found")
        });
    };
    transaction.commit().await.map_err(crate::db::http_error)?;
    drop(client);

    Ok(no_store(HttpResponse::Ok()).json(ShareLinkSummary {
        share_id,
        root_node_id: updated.get("root_node_id"),
        access_scope: updated.get("link_access_scope"),
        expires_at: timestamps::optional_api(updated.get("link_expires_at")),
        created_at: timestamps::api(updated.get("created_at")),
        status: "active",
    }))
}

pub async fn revoke_share_link(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<String>,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    require_header_csrf(&state, &request).await?;
    require_configured_vault(&user)?;
    let share_id = path.into_inner();
    let mut client = state.db.get().await.map_err(crate::db::http_error)?;
    let transaction = client.transaction().await.map_err(crate::db::http_error)?;
    lock_share_topology(&transaction, &user.id).await?;
    execute_cached(
        &transaction,
        REVOKE_SHARE_LINK_QUERY,
        &[&share_id, &user.id],
    )
    .await
    .map_err(crate::db::http_error)?;
    transaction.commit().await.map_err(crate::db::http_error)?;
    drop(client);

    Ok(no_store(HttpResponse::NoContent()).finish())
}

// ---------------------------------------------------------------------------
// Public endpoints
// ---------------------------------------------------------------------------

pub async fn link_root(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<String>,
) -> Result<HttpResponse> {
    let share_id = path.into_inner();
    let Some(access_hash) = link_request_access(&request, &share_id) else {
        return Ok(link_not_found());
    };
    let client = anonymous_client(&request);
    let link = LinkName::new(&share_id, &access_hash);
    let Some(_link_permit) = state.admit_link_visitor(&client, link).await? else {
        return Ok(link_not_found());
    };
    let no_node: Option<String> = None;
    let rows = load_link_rows(
        &state,
        LINK_NODE_SNAPSHOT_QUERY,
        &[&share_id, &access_hash.as_slice(), &no_node],
    )
    .await?;
    let Some(row) = rows.into_iter().next() else {
        return ended_link(&state, &share_id, &access_hash).await;
    };
    let share = link_share_from_row(&row);
    if let Some(denied) = deny_link_access(&state, &request, &share).await? {
        return Ok(denied);
    }
    let Some(node) = link_node_from_row(&row)? else {
        return Ok(link_not_found());
    };
    drop(row);
    if node.is_pending() {
        return Ok(link_pending());
    }
    let body = run_link_decode(&state, &client, move || {
        let expires_at = timestamps::optional_api(share.expires_at);
        let entry_type = node.entry_type.clone();
        let plan = link_plan(&share, node, None, None)
            .map_err(portable_publication_error)?
            .ok_or_else(|| {
                (
                    409_u16,
                    "share link material is still synchronizing".to_owned(),
                )
            })?;
        encode_json_response(&LinkRootResponse {
            share_id: share.share_id.clone(),
            epoch: share.active_epoch,
            root_node_id: share.root_node_id.clone(),
            entry_type,
            access_scope: share.access_scope.clone(),
            expires_at,
            plan,
        })
    })
    .await?;

    Ok(link_json(body))
}

pub async fn link_children(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<(String, String)>,
    query: web::Query<LinkChildrenQuery>,
) -> Result<HttpResponse> {
    let (share_id, folder_id) = path.into_inner();
    let Some(access_hash) = link_request_access(&request, &share_id) else {
        return Ok(link_not_found());
    };
    if validate_node_id(&folder_id).is_err() {
        return Ok(link_item_not_found());
    }
    let cursor = decode_cursor::<LinkChildrenCursor>(query.cursor.as_deref())?;
    if cursor.as_ref().is_some_and(|cursor| {
        cursor.scope != LINK_CHILDREN_CURSOR_SCOPE
            || cursor.share_id != share_id
            || cursor.folder_id != folder_id
            || validate_node_id(&cursor.id).is_err()
    }) {
        return Err(error::ErrorBadRequest(
            "pagination cursor does not match shared folder",
        ));
    }
    let cursor_id = cursor.map(|cursor| cursor.id);
    let limit = row_limit(LINK_CHILDREN_PAGE_SIZE)?;
    let client = anonymous_client(&request);
    let link = LinkName::new(&share_id, &access_hash);
    let Some(_link_permit) = state.admit_link_visitor(&client, link).await? else {
        return Ok(link_not_found());
    };
    let rows = load_link_rows(
        &state,
        LINK_CHILDREN_QUERY,
        &[
            &share_id,
            &access_hash.as_slice(),
            &folder_id,
            &cursor_id,
            &limit,
            &MAX_LINK_CHILDREN_RAW_BYTES,
        ],
    )
    .await?;
    let Some(first) = rows.first() else {
        return ended_link(&state, &share_id, &access_hash).await;
    };
    let share = link_share_from_row(first);
    if let Some(denied) = deny_link_access(&state, &request, &share).await? {
        return Ok(denied);
    }
    if !first.get::<_, bool>("folder_found") {
        return Ok(link_item_not_found());
    }
    let page_rows = usize::try_from(first.get::<_, i64>("page_rows")).unwrap_or_default();
    let nodes = rows
        .iter()
        .filter_map(|row| link_node_from_row(row).transpose())
        .collect::<Result<Vec<_>>>()?;
    drop(rows);
    let body = run_link_decode(&state, &client, move || {
        let page = link_children_page(&share, &folder_id, nodes, page_rows)
            .map_err(portable_publication_error)?;
        encode_json_response(&page)
    })
    .await?;

    Ok(link_json(body))
}

pub async fn link_download_plan(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<(String, String)>,
) -> Result<HttpResponse> {
    let (share_id, node_id) = path.into_inner();
    let Some(access_hash) = link_request_access(&request, &share_id) else {
        return Ok(link_not_found());
    };
    if validate_node_id(&node_id).is_err() {
        return Ok(link_item_not_found());
    }
    let client = anonymous_client(&request);
    let link = LinkName::new(&share_id, &access_hash);
    let Some(_link_permit) = state.admit_link_visitor(&client, link).await? else {
        return Ok(link_not_found());
    };
    let requested_node = Some(node_id);
    let rows = load_link_rows(
        &state,
        LINK_NODE_SNAPSHOT_QUERY,
        &[&share_id, &access_hash.as_slice(), &requested_node],
    )
    .await?;
    let Some(row) = rows.into_iter().next() else {
        return ended_link(&state, &share_id, &access_hash).await;
    };
    let share = link_share_from_row(&row);
    if let Some(denied) = deny_link_access(&state, &request, &share).await? {
        return Ok(denied);
    }
    let Some(mut node) = link_node_from_row(&row)? else {
        return Ok(link_item_not_found());
    };
    drop(row);
    if node.entry_type != "file" {
        return Ok(link_item_not_found());
    }
    if node.is_pending() {
        return Ok(link_pending());
    }
    let download_url = sign_download_urls(&state, &client, vec![node.object_key.take()])
        .await?
        .pop()
        .unwrap_or(Ok(None))
        .map_err(error::ErrorBadGateway)?;
    let body = run_link_decode(&state, &client, move || {
        let plan = link_plan(&share, node, None, Some(download_url))
            .map_err(portable_publication_error)?
            .ok_or_else(|| {
                (
                    409_u16,
                    "share link material is still synchronizing".to_owned(),
                )
            })?;
        encode_json_response(&plan)
    })
    .await?;

    Ok(link_json(body))
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/// Reads the link snapshot in one statement, which is its own transaction. The
/// share and epoch row locks end with it, before any decoding, URL signing or
/// encoding.
async fn load_link_rows(
    state: &AppState,
    query: &str,
    params: &[&(dyn tokio_postgres::types::ToSql + Sync)],
) -> Result<Vec<tokio_postgres::Row>> {
    let rows = state
        .db
        .query(query, params)
        .await
        .map_err(crate::db::http_error)?;
    state.db.release_request_connection().await;
    Ok(rows)
}

/// `run_metadata_decode` with the workers for visitors of share links.
async fn run_link_decode<T, Operation>(
    state: &AppState,
    client: &str,
    operation: Operation,
) -> Result<T>
where
    T: Send + 'static,
    Operation: FnOnce() -> std::result::Result<T, (u16, String)> + Send + 'static,
{
    state
        .link_validation
        .run(client, operation)
        .await
        .map_err(vault_validation_error)?
        .map_err(publication_body_error)
}

/// The SHA-256 of the request's link access token, or `None` when the share
/// id or token is malformed. Every failure answers like an unknown link.
fn link_request_access(request: &HttpRequest, share_id: &str) -> Option<[u8; 32]> {
    validate_prefixed_id(share_id, "shr_", "share id").ok()?;
    let value = request.headers().get(LINK_ACCESS_HEADER)?.to_str().ok()?;
    link_access_hash(value)
}

fn link_access_hash(encoded_token: &str) -> Option<[u8; 32]> {
    let encoded_token = encoded_token.trim();
    if encoded_token.len() != 43 {
        return None;
    }
    let token = URL_SAFE_NO_PAD.decode(encoded_token).ok()?;
    if token.len() != LINK_TOKEN_BYTES {
        return None;
    }
    Some(sha256(&token))
}

/// Expired links answer 410 and account-only links need any signed-in user.
async fn deny_link_access(
    state: &AppState,
    request: &HttpRequest,
    share: &LinkShareSnapshot,
) -> Result<Option<HttpResponse>> {
    if share.expired {
        return Ok(Some(link_expired()));
    }
    if share.access_scope != "public"
        && crate::auth::session_principal(state, request)
            .await?
            .is_none()
    {
        return Ok(Some(
            no_store(HttpResponse::Unauthorized()).body("sign in to open this share link"),
        ));
    }
    Ok(None)
}

/// Answers a visitor whose link opens nothing: 410 if it has expired, and 404
/// if it was turned off or never existed.
async fn ended_link(
    state: &AppState,
    share_id: &str,
    access_hash: &[u8; 32],
) -> Result<HttpResponse> {
    let expired = state
        .db
        .query_opt(EXPIRED_LINK_QUERY, &[&share_id, &access_hash.as_slice()])
        .await
        .map_err(crate::db::http_error)?;
    Ok(if expired.is_some() {
        link_expired()
    } else {
        link_not_found()
    })
}

fn link_share_from_row(row: &tokio_postgres::Row) -> LinkShareSnapshot {
    LinkShareSnapshot {
        share_id: row.get("share_id"),
        root_node_id: row.get("root_node_id"),
        active_epoch: row.get("active_epoch"),
        access_scope: row.get("link_access_scope"),
        expires_at: row.get("link_expires_at"),
        expired: row.get("link_expired"),
        epoch_protocol_version: row.get("epoch_protocol_version"),
        epoch_wrapper_set_root: row.get("epoch_wrapper_set_root"),
        epoch_wrapper_count: row.get("epoch_wrapper_count"),
    }
}

fn link_node_from_row(row: &tokio_postgres::Row) -> Result<Option<LinkNodeSnapshot>> {
    let Some(node_id) = row.get::<_, Option<String>>("node_id") else {
        return Ok(None);
    };
    Ok(Some(LinkNodeSnapshot {
        node_id,
        entry_type: required_snapshot_column(row, "entry_type")?,
        generation_number: required_snapshot_column(row, "current_generation_number")?,
        generation_id: required_snapshot_column(row, "current_generation_id")?,
        bootstrap_cbor: required_snapshot_column(row, "bootstrap_cbor")?,
        bootstrap_signature: required_snapshot_column(row, "bootstrap_signature")?,
        encrypted_manifest: required_snapshot_column(row, "encrypted_manifest")?,
        signer_key_version: required_snapshot_column(row, "signer_key_version")?,
        record_version: required_snapshot_column(row, "node_record_version")?,
        record_hash: required_snapshot_column(row, "record_hash")?,
        signer_ed25519_public_key: required_snapshot_column(row, "node_signer_ed25519_public_key")?,
        object_key: row.get("object_key"),
        ciphertext_length: row.get("ciphertext_length"),
        crypto_chunk_bytes: row.get("crypto_chunk_bytes"),
        chunk_count: row.get("chunk_count"),
        ciphertext_merkle_root: row.get("ciphertext_merkle_root"),
        wrappers: shared_wrapper_snapshots_from_row(row)?,
        directory: shared_directory_snapshot_from_row(row)?,
    }))
}

/// Builds one page from children ordered by id. Pending children are skipped
/// and counted, but still advance the cursor.
fn link_children_page(
    share: &LinkShareSnapshot,
    folder_id: &str,
    mut nodes: Vec<LinkNodeSnapshot>,
    page_rows: usize,
) -> Result<LinkChildrenResponse> {
    nodes.truncate(LINK_CHILDREN_PAGE_SIZE);
    let has_more = page_rows > nodes.len();
    let last_id = nodes.last().map(|node| node.node_id.clone());
    let mut entries = Vec::with_capacity(nodes.len());
    let mut pending_count = 0;
    for node in nodes {
        match link_plan(share, node, Some(folder_id.to_owned()), None)? {
            Some(plan) => entries.push(plan),
            None => pending_count += 1,
        }
    }
    let next_cursor = match last_id {
        Some(id) if has_more => Some(encode_cursor(&LinkChildrenCursor {
            scope: LINK_CHILDREN_CURSOR_SCOPE.to_owned(),
            share_id: share.share_id.clone(),
            folder_id: folder_id.to_owned(),
            id,
        })?),
        _ => None,
    };
    Ok(LinkChildrenResponse {
        entries,
        next_cursor,
        has_more,
        pending_count,
    })
}

/// Verifies a node's link wrappers and builds its plan; `None` while share
/// sync has not written the node's current wrappers.
fn link_plan(
    share: &LinkShareSnapshot,
    node: LinkNodeSnapshot,
    parent_id: Option<String>,
    download_url: Option<Option<String>>,
) -> Result<Option<LinkPlanResponse>> {
    if node.is_pending() {
        return Ok(None);
    }
    let (Some(wrapper_set_root), Some(wrapper_count)) = (
        share.epoch_wrapper_set_root.as_deref(),
        share.epoch_wrapper_count,
    ) else {
        return Err(error::ErrorInternalServerError(
            "share link epoch has no wrapper commitment",
        ));
    };
    if share.epoch_protocol_version != SHARE_ENVELOPE_VERSION as i16 {
        return Err(error::ErrorInternalServerError(
            "share link epoch uses an unsupported protocol",
        ));
    }
    let LinkNodeSnapshot {
        node_id,
        entry_type,
        generation_number,
        generation_id,
        bootstrap_cbor,
        bootstrap_signature,
        encrypted_manifest,
        signer_key_version,
        record_version,
        record_hash,
        signer_ed25519_public_key,
        object_key: _,
        ciphertext_length,
        crypto_chunk_bytes,
        chunk_count,
        ciphertext_merkle_root,
        wrappers,
        directory,
    } = node;
    let VerifiedShareWrappers {
        wrappers,
        wrapper_proofs,
        directory,
    } = verify_share_wrapper_snapshots(
        &ShareWrapperContext {
            node_id: &node_id,
            node_record_version: record_version,
            record_hash: &record_hash,
            generation_id: &generation_id,
            generation_number,
            signer_ed25519_public_key: &signer_ed25519_public_key,
            epoch_protocol_version: share.epoch_protocol_version,
            epoch_wrapper_set_root: Some(wrapper_set_root),
            epoch_wrapper_count: Some(wrapper_count),
        },
        wrappers,
        directory,
    )?;
    let bootstrap = decode_bootstrap(&bootstrap_cbor).map_err(error::ErrorInternalServerError)?;
    Ok(Some(LinkPlanResponse {
        parent_id,
        node_id,
        entry_type,
        generation_number,
        generation_id: encode_bytes(generation_id),
        ciphertext_length: ciphertext_length.unwrap_or(0),
        crypto_chunk_bytes: crypto_chunk_bytes.unwrap_or(CRYPTO_CHUNK_BYTES as i32),
        chunk_count: chunk_count.unwrap_or(0),
        ciphertext_merkle_root: encode_bytes(
            ciphertext_merkle_root.unwrap_or_else(|| bootstrap.ciphertext_merkle_root.to_vec()),
        ),
        download_url,
        bootstrap_cbor: encode_bytes(bootstrap_cbor),
        bootstrap_signature: encode_bytes(bootstrap_signature),
        encrypted_manifest: encode_bytes(encrypted_manifest),
        wrappers,
        signer_key_version,
        signer_ed25519_public_key: encode_bytes(signer_ed25519_public_key),
        record_version,
        record_hash: encode_bytes(record_hash),
        share: None,
        link: LinkShareMaterial {
            share_id: share.share_id.clone(),
            epoch: share.active_epoch,
            root_node_id: share.root_node_id.clone(),
            wrapper_set_root: encode_bytes(wrapper_set_root),
            wrapper_count,
            wrapper_proofs,
            directory,
        },
    }))
}

fn link_access_scope(value: &str) -> Result<&'static str> {
    match value.trim() {
        "public" => Ok("public"),
        "account" => Ok("account"),
        _ => Err(error::ErrorBadRequest("invalid share link access scope")),
    }
}

/// An expiry is either absent (never) or between five minutes and one year
/// from now, allowing for a browser clock a minute off.
fn validate_link_expiry(
    expires_at: Option<OffsetDateTime>,
    now: OffsetDateTime,
) -> Result<Option<OffsetDateTime>> {
    if let Some(expires_at) = expires_at
        && (expires_at < now + MIN_LINK_LIFETIME - LINK_CLOCK_SLACK
            || expires_at > now + MAX_LINK_LIFETIME + LINK_CLOCK_SLACK)
    {
        return Err(error::ErrorBadRequest(
            "share link expiry must be between five minutes and one year from now",
        ));
    }
    Ok(expires_at)
}

fn link_expiry_from_millis(
    expires_at_ms: u64,
    now: OffsetDateTime,
) -> Result<Option<OffsetDateTime>> {
    if expires_at_ms == 0 {
        return Ok(None);
    }
    let expires_at =
        OffsetDateTime::from_unix_timestamp_nanos(i128::from(expires_at_ms) * 1_000_000)
            .map_err(|_| error::ErrorBadRequest("share link expiry is invalid"))?;
    validate_link_expiry(Some(expires_at), now)
}

fn link_expiry_from_iso(
    expires_at: Option<&str>,
    now: OffsetDateTime,
) -> Result<Option<OffsetDateTime>> {
    let Some(expires_at) = expires_at.map(str::trim) else {
        return Ok(None);
    };
    let expires_at = OffsetDateTime::parse(expires_at, &Rfc3339)
        .map_err(|_| error::ErrorBadRequest("share link expiry is invalid"))?;
    validate_link_expiry(Some(expires_at), now)
}

fn share_link_insert_error(failure: tokio_postgres::Error) -> actix_web::Error {
    if failure.code() == Some(&SqlState::UNIQUE_VIOLATION) {
        error::ErrorConflict("share id already exists")
    } else {
        share_write_error(failure)
    }
}

fn no_store(mut builder: actix_web::HttpResponseBuilder) -> actix_web::HttpResponseBuilder {
    builder
        .insert_header((CACHE_CONTROL, "private, no-store"))
        .insert_header(("Referrer-Policy", "no-referrer"))
        .insert_header(("X-Robots-Tag", "noindex, nofollow, noarchive"));
    builder
}

fn link_json(body: Bytes) -> HttpResponse {
    no_store(HttpResponse::Ok())
        .content_type("application/json")
        .body(body)
}

/// Missing, malformed, unknown, revoked and wrong tokens all look alike.
fn link_not_found() -> HttpResponse {
    no_store(HttpResponse::NotFound()).body("share link not found")
}

fn link_expired() -> HttpResponse {
    no_store(HttpResponse::Gone()).body("share link has expired")
}

fn link_item_not_found() -> HttpResponse {
    no_store(HttpResponse::NotFound()).body("shared item not found")
}

fn link_pending() -> HttpResponse {
    no_store(HttpResponse::Conflict()).body("share link material is still synchronizing")
}

#[cfg(test)]
mod tests {
    use futures_util::future::join_all;

    use super::*;

    fn at(seconds: i64) -> OffsetDateTime {
        OffsetDateTime::from_unix_timestamp(seconds).unwrap()
    }

    #[test]
    fn link_expiry_is_never_or_between_five_minutes_and_a_year() {
        let now = at(1_800_000_000);
        assert_eq!(link_expiry_from_millis(0, now).unwrap(), None);
        let in_an_hour = (1_800_000_000 + 3_600) * 1_000;
        assert_eq!(
            link_expiry_from_millis(in_an_hour, now).unwrap(),
            Some(at(1_800_003_600))
        );
        // A browser clock a minute behind still sets a five-minute link.
        assert!(link_expiry_from_millis((1_800_000_000 + 250) * 1_000, now).is_ok());
        assert!(link_expiry_from_millis((1_800_000_000 + 200) * 1_000, now).is_err());
        assert!(link_expiry_from_millis(1_800_000_000 * 1_000, now).is_err());
        let one_year = 365 * 24 * 3_600;
        assert!(link_expiry_from_millis((1_800_000_000 + one_year + 30) * 1_000, now).is_ok());
        assert!(link_expiry_from_millis((1_800_000_000 + one_year + 120) * 1_000, now).is_err());
        assert!(link_expiry_from_millis(u64::MAX, now).is_err());

        assert_eq!(link_expiry_from_iso(None, now).unwrap(), None);
        assert_eq!(
            link_expiry_from_iso(Some("2027-01-15T09:00:00Z"), now).unwrap(),
            Some(at(1_800_003_600))
        );
        assert_eq!(
            link_expiry_from_iso(Some("2027-01-15T10:00:00+01:00"), now).unwrap(),
            Some(at(1_800_003_600))
        );
        assert!(link_expiry_from_iso(Some("not a date"), now).is_err());
        assert!(link_expiry_from_iso(Some("2020-01-01T00:00:00Z"), now).is_err());
    }

    #[test]
    fn link_access_tokens_are_exactly_32_url_safe_bytes() {
        let token = [7_u8; 32];
        let encoded = URL_SAFE_NO_PAD.encode(token);
        assert_eq!(link_access_hash(&encoded), Some(sha256(&token)));
        assert_eq!(
            link_access_hash(&format!(" {encoded} ")),
            Some(sha256(&token))
        );
        assert_eq!(link_access_hash(&URL_SAFE_NO_PAD.encode([7_u8; 31])), None);
        assert_eq!(link_access_hash(&URL_SAFE_NO_PAD.encode([7_u8; 33])), None);
        assert_eq!(link_access_hash(&"!".repeat(43)), None);
        assert_eq!(link_access_hash(""), None);
    }

    #[test]
    fn link_scopes_are_public_or_account() {
        assert_eq!(link_access_scope("public").unwrap(), "public");
        assert_eq!(link_access_scope(" account ").unwrap(), "account");
        assert!(link_access_scope("editor").is_err());
        assert!(link_access_scope("").is_err());
    }

    #[test]
    fn link_plans_have_the_recipient_plan_fields_with_a_null_share() {
        let plan = LinkPlanResponse {
            parent_id: None,
            node_id: "fil_a".to_owned(),
            entry_type: "folder".to_owned(),
            generation_number: 1,
            generation_id: "g".to_owned(),
            ciphertext_length: 0,
            crypto_chunk_bytes: 1,
            chunk_count: 0,
            ciphertext_merkle_root: "m".to_owned(),
            download_url: None,
            bootstrap_cbor: "b".to_owned(),
            bootstrap_signature: "s".to_owned(),
            encrypted_manifest: "e".to_owned(),
            wrappers: vec!["w".to_owned()],
            signer_key_version: 1,
            signer_ed25519_public_key: "k".to_owned(),
            record_version: 1,
            record_hash: "h".to_owned(),
            share: None,
            link: LinkShareMaterial {
                share_id: "shr_a".to_owned(),
                epoch: 1,
                root_node_id: "fil_a".to_owned(),
                wrapper_set_root: "r".to_owned(),
                wrapper_count: 1,
                wrapper_proofs: vec![None],
                directory: None,
            },
        };
        let json = serde_json::to_value(&plan).unwrap();
        let object = json.as_object().unwrap();
        for field in [
            "nodeId",
            "entryType",
            "generationNumber",
            "generationId",
            "ciphertextLength",
            "cryptoChunkBytes",
            "chunkCount",
            "ciphertextMerkleRoot",
            "bootstrapCbor",
            "bootstrapSignature",
            "encryptedManifest",
            "wrappers",
            "signerKeyVersion",
            "signerEd25519PublicKey",
            "recordVersion",
            "recordHash",
            "share",
            "link",
        ] {
            assert!(object.contains_key(field), "{field} is missing");
        }
        assert!(object["share"].is_null());
        assert!(!object.contains_key("parentId"));
        assert!(!object.contains_key("downloadUrl"));
        assert_eq!(object["link"]["wrapperProofs"], serde_json::json!([null]));
        assert!(object["link"]["directory"].is_null());

        let download = LinkPlanResponse {
            parent_id: Some("fil_parent".to_owned()),
            download_url: Some(None),
            ..plan
        };
        let json = serde_json::to_value(&download).unwrap();
        assert_eq!(json["parentId"], "fil_parent");
        assert!(json.as_object().unwrap().contains_key("downloadUrl"));
        assert!(json["downloadUrl"].is_null());
    }

    #[test]
    fn pending_nodes_lack_their_current_wrappers() {
        let wrapper = || SharedWrapperSnapshot {
            canonical_cbor: vec![1],
            merkle_leaf_index: None,
            merkle_proof: None,
            commitment_source: "epoch".to_owned(),
        };
        let mut node = node_fixture("file", vec![wrapper()]);
        assert!(node.is_pending());
        node.wrappers.push(wrapper());
        assert!(!node.is_pending());
        assert!(node_fixture("folder", Vec::new()).is_pending());
        assert!(!node_fixture("folder", vec![wrapper()]).is_pending());
    }

    #[test]
    fn children_pages_skip_pending_nodes_and_continue_after_them() {
        let share = LinkShareSnapshot {
            share_id: "shr_children".to_owned(),
            root_node_id: "fil_root".to_owned(),
            active_epoch: 1,
            access_scope: "public".to_owned(),
            expires_at: None,
            expired: false,
            epoch_protocol_version: SHARE_ENVELOPE_VERSION as i16,
            epoch_wrapper_set_root: Some(vec![0; 32]),
            epoch_wrapper_count: Some(1),
        };
        let mut pending = node_fixture("folder", Vec::new());
        pending.node_id = "fil_b".to_owned();
        let page = link_children_page(&share, "fil_root", vec![pending], 2).unwrap();
        assert!(page.entries.is_empty());
        assert_eq!(page.pending_count, 1);
        assert!(page.has_more);
        let cursor = decode_cursor::<LinkChildrenCursor>(page.next_cursor.as_deref())
            .unwrap()
            .unwrap();
        assert_eq!(cursor.scope, LINK_CHILDREN_CURSOR_SCOPE);
        assert_eq!(cursor.share_id, "shr_children");
        assert_eq!(cursor.folder_id, "fil_root");
        assert_eq!(cursor.id, "fil_b");

        let last = link_children_page(&share, "fil_root", Vec::new(), 0).unwrap();
        assert!(!last.has_more);
        assert_eq!(last.next_cursor, None);
    }

    #[test]
    fn link_queries_lock_the_share_and_never_join_recipients() {
        for query in [LINK_NODE_SNAPSHOT_QUERY, LINK_CHILDREN_QUERY] {
            assert!(query.contains("shares.kind = 'link'"));
            assert!(query.contains("shares.link_access_hash = $2"));
            assert!(query.contains("shares.status = 'active'"));
            assert!(query.contains("owners.status = 'active'"));
            assert!(query.contains("epochs.status = 'published'"));
            assert!(query.contains("FOR SHARE OF shares, epochs"));
            assert!(query.contains("depth < 100"));
            assert!(query.contains("visited_ids"));
            assert!(!query.contains("vault_share_recipients"));
            assert!(!query.contains("vault_share_envelopes"));
        }
        assert!(OWNED_SHARE_LINKS_QUERY.contains("shares.kind = 'link'"));
        assert!(UPDATE_SHARE_LINK_QUERY.contains("kind = 'link'"));
        assert!(REVOKE_SHARE_LINK_QUERY.contains("kind = 'link'"));
    }

    fn node_fixture(entry_type: &str, wrappers: Vec<SharedWrapperSnapshot>) -> LinkNodeSnapshot {
        LinkNodeSnapshot {
            node_id: "fil_node".to_owned(),
            entry_type: entry_type.to_owned(),
            generation_number: 1,
            generation_id: vec![0; 16],
            bootstrap_cbor: Vec::new(),
            bootstrap_signature: Vec::new(),
            encrypted_manifest: Vec::new(),
            signer_key_version: 1,
            record_version: 1,
            record_hash: vec![0; 32],
            signer_ed25519_public_key: vec![0; 32],
            object_key: None,
            ciphertext_length: None,
            crypto_chunk_bytes: None,
            chunk_count: None,
            ciphertext_merkle_root: None,
            wrappers,
            directory: None,
        }
    }

    #[actix_web::test]
    #[ignore = "requires an initialized PostgreSQL test database"]
    async fn database_query_contracts_prepare() {
        let database_url = std::env::var("DATABASE_URL").expect("DATABASE_URL is required");
        let client = crate::db::test_client(&database_url).await;
        for (query, name) in [
            (LINK_NODE_SNAPSHOT_QUERY, "link node snapshot"),
            (LINK_CHILDREN_QUERY, "link children"),
            (OWNED_SHARE_LINKS_QUERY, "owned share links"),
            (UPDATE_SHARE_LINK_QUERY, "update share link"),
            (OWNED_LINK_EXPIRED_QUERY, "owned expired link"),
            (EXPIRED_LINK_QUERY, "expired link"),
            (REVOKE_SHARE_LINK_QUERY, "revoke share link"),
        ] {
            client
                .prepare(query)
                .await
                .unwrap_or_else(|failure| panic!("{name} query should prepare: {failure}"));
        }
    }

    #[actix_web::test]
    #[ignore = "requires an initialized PostgreSQL test database"]
    async fn database_link_share_is_authorized_paged_expired_and_revoked() {
        let database_url = std::env::var("DATABASE_URL").expect("DATABASE_URL is required");
        let mut client = crate::db::test_client(&database_url).await;
        let mut transaction = client.transaction().await.unwrap();
        let token = [0x5a_u8; 32];
        let access_hash = sha256(&token).to_vec();
        transaction
            .batch_execute(
                "INSERT INTO users (id, username, password_hash, role, status)
                   VALUES ('usr_link_owner', 'link_owner', 'not-a-login-hash', 'user', 'active');
                 INSERT INTO vault_identity_keys (
                   user_id, key_version, x25519_public_key, ed25519_public_key,
                   fingerprint_sha256, status
                 ) VALUES (
                   'usr_link_owner', 1, decode(repeat('11', 32), 'hex'),
                   decode(repeat('12', 32), 'hex'), decode(repeat('13', 32), 'hex'), 'active'
                 );
                 INSERT INTO files (
                   id, owner_id, original_name, storage_name, size_bytes, entry_type,
                   parent_id, e2ee_state, current_generation_number, current_generation_id
                 ) VALUES
                   ('fil_link_root', 'usr_link_owner', 'root', 'link/root', 0, 'folder',
                    NULL, 'encrypted', 1, decode(repeat('21', 16), 'hex')),
                   ('fil_link_file', 'usr_link_owner', 'file', 'link/file', 1, 'file',
                    'fil_link_root', 'encrypted', 1, decode(repeat('22', 16), 'hex')),
                   ('fil_link_pending', 'usr_link_owner', 'pending', 'link/pending', 0,
                    'folder', 'fil_link_root', 'encrypted', 1, decode(repeat('23', 16), 'hex')),
                   ('fil_link_outside', 'usr_link_owner', 'outside', 'link/outside', 0,
                    'folder', NULL, 'encrypted', 1, decode(repeat('24', 16), 'hex'));
                 INSERT INTO vault_node_records (
                   node_id, owner_id, record_version, record_hash,
                   bootstrap_cbor, bootstrap_signature, encrypted_manifest,
                   manifest_hash, signer_key_version
                 )
                 SELECT id, 'usr_link_owner', 1, sha256(id::bytea),
                        decode(repeat('33', 128), 'hex'), decode(repeat('34', 64), 'hex'),
                        decode(repeat('35', 16), 'hex'), decode(repeat('36', 32), 'hex'), 1
                 FROM files WHERE owner_id = 'usr_link_owner';
                 INSERT INTO vault_node_heads (node_id, owner_id, record_version, record_hash)
                 SELECT id, 'usr_link_owner', 1, sha256(id::bytea)
                 FROM files WHERE owner_id = 'usr_link_owner';",
            )
            .await
            .expect("link share fixture should insert");
        transaction
            .execute(
                "INSERT INTO vault_shares (
                   id, owner_id, root_node_id, active_epoch, status, record_version,
                   record_hash, kind, link_access_hash, link_access_scope
                 ) VALUES (
                   'shr_link_fixture', 'usr_link_owner', 'fil_link_root', 1, 'active', 1,
                   decode(repeat('41', 32), 'hex'), 'link', $1, 'public'
                 )",
                &[&access_hash],
            )
            .await
            .expect("link share should insert");
        transaction
            .batch_execute(
                "INSERT INTO vault_share_epochs (
                   share_id, epoch, status, protocol_version, wrapper_set_root, wrapper_count
                 ) VALUES (
                   'shr_link_fixture', 1, 'published', 2, decode(repeat('42', 32), 'hex'), 3
                 );
                 INSERT INTO vault_share_owner_keys (share_id, epoch, wrapper_id, root_ciphertext)
                 VALUES ('shr_link_fixture', 1, decode(repeat('43', 16), 'hex'),
                         decode(repeat('44', 48), 'hex'));
                 INSERT INTO vault_share_wrappers (
                   wrapper_id, share_id, epoch, node_id, generation_id, wrapper_kind,
                   record_version, canonical_cbor, wrapper_hash, commitment_source
                 ) VALUES
                   (decode(repeat('51', 16), 'hex'), 'shr_link_fixture', 1, 'fil_link_root',
                    NULL, 'metadata', 1, decode(repeat('61', 64), 'hex'),
                    decode(repeat('71', 32), 'hex'), 'epoch'),
                   (decode(repeat('52', 16), 'hex'), 'shr_link_fixture', 1, 'fil_link_file',
                    NULL, 'metadata', 1, decode(repeat('62', 64), 'hex'),
                    decode(repeat('72', 32), 'hex'), 'epoch'),
                   (decode(repeat('53', 16), 'hex'), 'shr_link_fixture', 1, 'fil_link_file',
                    decode(repeat('22', 16), 'hex'), 'generation_dek', 1,
                    decode(repeat('63', 64), 'hex'), decode(repeat('73', 32), 'hex'), 'epoch');",
            )
            .await
            .expect("link share epoch and wrappers should insert");

        let share_id = "shr_link_fixture";
        let root: Option<String> = None;
        let rows = transaction
            .query(LINK_NODE_SNAPSHOT_QUERY, &[&share_id, &access_hash, &root])
            .await
            .unwrap();
        assert_eq!(rows.len(), 1);
        let share = link_share_from_row(&rows[0]);
        assert!(!share.expired);
        assert_eq!(share.access_scope, "public");
        let node = link_node_from_row(&rows[0]).unwrap().unwrap();
        assert_eq!(node.node_id, "fil_link_root");
        assert!(!node.is_pending());

        let wrong_hash = sha256(&[0x5b_u8; 32]).to_vec();
        assert!(
            transaction
                .query(LINK_NODE_SNAPSHOT_QUERY, &[&share_id, &wrong_hash, &root])
                .await
                .unwrap()
                .is_empty()
        );

        let file = Some("fil_link_file".to_owned());
        let rows = transaction
            .query(LINK_NODE_SNAPSHOT_QUERY, &[&share_id, &access_hash, &file])
            .await
            .unwrap();
        let node = link_node_from_row(&rows[0]).unwrap().unwrap();
        assert_eq!(node.entry_type, "file");
        assert_eq!(node.wrappers.len(), 2);
        let outside = Some("fil_link_outside".to_owned());
        let rows = transaction
            .query(
                LINK_NODE_SNAPSHOT_QUERY,
                &[&share_id, &access_hash, &outside],
            )
            .await
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert!(link_node_from_row(&rows[0]).unwrap().is_none());

        let no_cursor: Option<String> = None;
        let limit = row_limit(LINK_CHILDREN_PAGE_SIZE).unwrap();
        let rows = transaction
            .query(
                LINK_CHILDREN_QUERY,
                &[
                    &share_id,
                    &access_hash,
                    &"fil_link_root",
                    &no_cursor,
                    &limit,
                    &MAX_LINK_CHILDREN_RAW_BYTES,
                ],
            )
            .await
            .unwrap();
        assert!(rows[0].get::<_, bool>("folder_found"));
        assert_eq!(rows[0].get::<_, i64>("page_rows"), 2);
        let children = rows
            .iter()
            .filter_map(|row| link_node_from_row(row).transpose())
            .collect::<Result<Vec<_>>>()
            .unwrap();
        assert_eq!(
            children
                .iter()
                .map(|node| (node.node_id.as_str(), node.is_pending()))
                .collect::<Vec<_>>(),
            vec![("fil_link_file", false), ("fil_link_pending", true)]
        );
        // A one-byte budget still returns the first child, then continues.
        let rows = transaction
            .query(
                LINK_CHILDREN_QUERY,
                &[
                    &share_id,
                    &access_hash,
                    &"fil_link_root",
                    &no_cursor,
                    &limit,
                    &1_i64,
                ],
            )
            .await
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].get::<_, i64>("page_rows"), 2);
        let after = Some("fil_link_file".to_owned());
        let rows = transaction
            .query(
                LINK_CHILDREN_QUERY,
                &[
                    &share_id,
                    &access_hash,
                    &"fil_link_root",
                    &after,
                    &limit,
                    &MAX_LINK_CHILDREN_RAW_BYTES,
                ],
            )
            .await
            .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(
            rows[0].get::<_, Option<String>>("node_id").as_deref(),
            Some("fil_link_pending")
        );
        let rows = transaction
            .query(
                LINK_CHILDREN_QUERY,
                &[
                    &share_id,
                    &access_hash,
                    &"fil_link_outside",
                    &no_cursor,
                    &limit,
                    &MAX_LINK_CHILDREN_RAW_BYTES,
                ],
            )
            .await
            .unwrap();
        assert!(!rows[0].get::<_, bool>("folder_found"));

        let links = transaction
            .query(
                OWNED_SHARE_LINKS_QUERY,
                &[
                    &"usr_link_owner",
                    &"fil_link_root",
                    &OWNED_SHARE_LINKS_LIMIT,
                ],
            )
            .await
            .unwrap();
        assert_eq!(links.len(), 1);
        assert!(!links[0].get::<_, bool>("link_expired"));

        transaction
            .execute(
                "UPDATE vault_shares SET link_expires_at = now() - interval '1 second'
                 WHERE id = 'shr_link_fixture'",
                &[],
            )
            .await
            .unwrap();
        let rows = transaction
            .query(LINK_NODE_SNAPSHOT_QUERY, &[&share_id, &access_hash, &root])
            .await
            .unwrap();
        assert!(link_share_from_row(&rows[0]).expired);

        let revoked = transaction
            .execute(REVOKE_SHARE_LINK_QUERY, &[&share_id, &"usr_link_owner"])
            .await
            .unwrap();
        assert_eq!(revoked, 1);
        assert!(
            transaction
                .query(LINK_NODE_SNAPSHOT_QUERY, &[&share_id, &access_hash, &root])
                .await
                .unwrap()
                .is_empty()
        );
        assert_eq!(
            transaction
                .execute(REVOKE_SHARE_LINK_QUERY, &[&share_id, &"usr_link_owner"])
                .await
                .unwrap(),
            0
        );
        assert!(
            transaction
                .query(
                    OWNED_SHARE_LINKS_QUERY,
                    &[
                        &"usr_link_owner",
                        &"fil_link_root",
                        &OWNED_SHARE_LINKS_LIMIT
                    ],
                )
                .await
                .unwrap()
                .is_empty()
        );

        // Recipient shares cannot carry link columns, and links need a hash.
        for statement in [
            "INSERT INTO vault_shares (id, owner_id, root_node_id, link_access_scope)
             VALUES ('shr_link_bad_recipient', 'usr_link_owner', 'fil_link_root', 'public')",
            "INSERT INTO vault_shares (id, owner_id, root_node_id, kind, link_access_scope)
             VALUES ('shr_link_bad_link', 'usr_link_owner', 'fil_link_root', 'link', 'public')",
        ] {
            let savepoint = transaction.savepoint("link_constraint").await.unwrap();
            let failure = savepoint.batch_execute(statement).await.unwrap_err();
            assert_eq!(failure.code(), Some(&SqlState::CHECK_VIOLATION));
            savepoint.rollback().await.unwrap();
        }
        transaction.rollback().await.unwrap();
    }

    const VISITOR_TOKEN: [u8; 32] = [7; 32];
    const EXPIRED_LINK: &str = "shr_link_visitors";

    fn made_up_link(number: usize) -> String {
        format!("shr_unknown{number:08}")
    }

    /// Adds a link that `VISITOR_TOKEN` opened until it expired, so that asking
    /// for it answers 410 and for any other 404.
    async fn add_expired_link(state: &AppState) {
        let client = state.db.get().await.unwrap();
        client
            .batch_execute(
                "DELETE FROM users WHERE id = 'usr_link_visitors';
                 INSERT INTO users (id, username, password_hash, role, status)
                   VALUES ('usr_link_visitors', 'link_visitors', 'test', 'user', 'active');
                 INSERT INTO files (id, owner_id, original_name, storage_name, size_bytes,
                                    entry_type, e2ee_state)
                   VALUES ('fil_link_visitors', 'usr_link_visitors', 'root', 'visitors/root', 0,
                           'folder', 'legacy');",
            )
            .await
            .unwrap();
        client
            .execute(
                "INSERT INTO vault_shares (id, owner_id, root_node_id, status, revoked_at, kind,
                                           link_access_hash, link_access_scope, link_expires_at)
                 VALUES ($1, 'usr_link_visitors', 'fil_link_visitors', 'revoked', now(), 'link',
                         $2, 'public', now())",
                &[&EXPIRED_LINK, &sha256(&VISITOR_TOKEN).as_slice()],
            )
            .await
            .unwrap();
    }

    /// Asks for a link and returns the status.
    async fn visit(state: &web::Data<AppState>, client: u8, share_id: &str, route: usize) -> u16 {
        let request = actix_web::test::TestRequest::get()
            .peer_addr(([203, 0, 113, client], 40_000).into())
            .insert_header((LINK_ACCESS_HEADER, URL_SAFE_NO_PAD.encode(VISITOR_TOKEN)))
            .to_http_request();
        let share_id = share_id.to_owned();
        let node_id = "fil_unknown".to_owned();
        let state = state.clone();
        let query = || web::Query(LinkChildrenQuery { cursor: None });
        let (response, _) = crate::db::scope_request(async move {
            match route % 3 {
                0 => link_root(state, request, share_id.into()).await,
                1 => link_children(state, request, (share_id, node_id).into(), query()).await,
                _ => link_download_plan(state, request, (share_id, node_id).into()).await,
            }
        })
        .await;
        match response {
            Ok(response) => response.status().as_u16(),
            Err(error) => error.as_response_error().status_code().as_u16(),
        }
    }

    #[actix_web::test]
    #[ignore = "requires an initialized PostgreSQL test database"]
    async fn a_made_up_cursor_does_not_reach_the_database() {
        if std::env::var("AERALYTH_DATABASE_INTEGRATION_TESTS").as_deref() != Ok("1") {
            return;
        }
        let state = crate::state::database_test_state(1).await;
        for (id, expected) in [
            ("fil_known", 404),
            ("fil_kno\0n", 400),
            ("", 400),
            ("fil_a'b--", 400),
        ] {
            let cursor = encode_cursor(&LinkChildrenCursor {
                scope: LINK_CHILDREN_CURSOR_SCOPE.to_owned(),
                share_id: "shr_unknown0000".to_owned(),
                folder_id: "fil_unknown".to_owned(),
                id: id.to_owned(),
            })
            .unwrap();
            let request = actix_web::test::TestRequest::get()
                .insert_header((LINK_ACCESS_HEADER, URL_SAFE_NO_PAD.encode([7_u8; 32])))
                .to_http_request();
            let answer = link_children(
                state.clone(),
                request,
                ("shr_unknown0000".to_owned(), "fil_unknown".to_owned()).into(),
                web::Query(LinkChildrenQuery {
                    cursor: Some(cursor),
                }),
            )
            .await;
            let status = match answer {
                Ok(response) => response.status(),
                Err(error) => error.as_response_error().status_code(),
            };
            assert_eq!(status.as_u16(), expected, "{id:?}");
        }
    }

    #[actix_web::test]
    #[ignore = "requires an initialized PostgreSQL test database"]
    async fn link_visitors_and_signed_in_users_never_wait_for_each_other() {
        if std::env::var("AERALYTH_DATABASE_INTEGRATION_TESTS").as_deref() != Ok("1") {
            return;
        }
        let state = crate::state::database_test_state(1).await;
        add_expired_link(&state).await;

        // Links that arrive together get an answer each.
        let expired_link = || LinkName::new(EXPIRED_LINK, &sha256(&VISITOR_TOKEN));
        let answers = join_all((0..600).map(|number| {
            let link = match number % 200 {
                0 => expired_link(),
                1 => LinkName::new(EXPIRED_LINK, &sha256(b"another token")),
                2 => LinkName::older(EXPIRED_LINK),
                _ => LinkName::new(&made_up_link(number), &sha256(&VISITOR_TOKEN)),
            };
            state.share_link_check.exists(link)
        }))
        .await;
        for (number, exists) in answers.into_iter().enumerate() {
            assert_eq!(exists.unwrap(), number % 200 == 0, "{number}");
        }

        // Links are served while both queues for signed-in users are full.
        let browsing = state.acquire_interactive_operation("user").await.unwrap();
        let bulk = state.acquire_recursive_operation("user").await.unwrap();
        assert!(
            state
                .interactive_operation_limiter
                .try_acquire_now("other")
                .is_none()
        );
        assert!(
            state
                .recursive_operation_limiter
                .try_acquire_now("other")
                .is_none()
        );
        for route in 0..3 {
            assert_eq!(visit(&state, 1, &made_up_link(route), route).await, 404);
            assert_eq!(visit(&state, 1, EXPIRED_LINK, route).await, 410);
        }
        drop((browsing, bulk));

        // One visitor holds the only link worker. Made-up links need none, so
        // any number of them keeps nobody waiting.
        let held = state
            .admit_link_visitor("held", expired_link())
            .await
            .unwrap()
            .unwrap();
        let made_up = join_all((0..600).map(|number| {
            let state = &state;
            async move { visit(state, 2, &made_up_link(number), number).await }
        }))
        .await;
        assert!(made_up.iter().all(|status| *status == 404));

        // Asking for a real one many times takes no more than one visitor's
        // places.
        let flood = join_all((0..60).map(|route| visit(&state, 2, EXPIRED_LINK, route)));
        let checks = async {
            for _ in 0..200 {
                actix_web::rt::task::yield_now().await;
            }
            for user in ["one", "two", "three"] {
                drop(
                    state
                        .interactive_operation_limiter
                        .try_acquire_now(user)
                        .unwrap(),
                );
                drop(
                    state
                        .recursive_operation_limiter
                        .try_acquire_now(user)
                        .unwrap(),
                );
            }
            // The waiting requests hold no request connection either.
            state.db.query_one("SELECT 1", &[]).await.unwrap();
            // A third visitor still finds a place in the queue.
            let other = actix_web::rt::spawn({
                let state = state.clone();
                async move { visit(&state, 3, EXPIRED_LINK, 0).await }
            });
            for _ in 0..200 {
                actix_web::rt::task::yield_now().await;
            }
            drop(held);
            assert_eq!(other.await.unwrap(), 410);
        };
        let (answers, ()) = futures_util::future::join(flood, checks).await;
        assert_eq!(answers.iter().filter(|status| **status == 410).count(), 1);
        assert_eq!(answers.iter().filter(|status| **status == 503).count(), 59);
        state
            .db
            .execute("DELETE FROM users WHERE id = 'usr_link_visitors'", &[])
            .await
            .unwrap();
    }
}
