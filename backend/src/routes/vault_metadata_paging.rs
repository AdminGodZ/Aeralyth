//! Bound metadata identities and bytes before loading encrypted records.
use super::*;
use std::io::Write;
use std::sync::LazyLock;

// UNION deduplicates shared ancestors and terminates cycles. Never sort the
// recursive result: LIMIT must stop expansion at the identity budget. The
// existing order_identities traversal validates depth, cycles and missing
// parents, then restores request order before snapshotting.
//
// The subselect hides the array length from the planner. With it, the estimate
// for the recursion grows with every requested id until reading all of
// vault_node_heads looks cheaper than a few index lookups.
const IDENTITY_QUERY: &str = r#"
    WITH RECURSIVE owned AS (
        SELECT f.id, f.parent_id, f.state, f.current_generation_number,
               h.record_version, h.record_hash
        FROM unnest((SELECT $1::text[])) AS requested(id)
        JOIN visible_files f ON f.id = requested.id
        JOIN vault_node_heads h ON h.node_id = f.id
        WHERE f.owner_id = $2 AND f.e2ee_state = 'encrypted'
          AND (f.state = 'active' OR ($4 AND f.state = 'trashed'))
        UNION
        SELECT f.id, f.parent_id, f.state, f.current_generation_number,
               h.record_version, h.record_hash
        FROM owned child
        JOIN visible_files f ON f.id = child.parent_id
        JOIN vault_node_heads h ON h.node_id = f.id
        WHERE $4 AND f.owner_id = $2 AND f.e2ee_state = 'encrypted'
          AND f.state IN ('active', 'trashed')
    )
    SELECT * FROM owned LIMIT $3
"#;

// Browsing nearly always asks for owned nodes that fit one page. This statement
// answers exactly that case in one round trip and one snapshot: identities as in
// IDENTITY_QUERY, sizes as in OWNED_SIZES_QUERY and the columns of
// OWNED_METADATA_PLANS_QUERY. `budgeted` sizes the set before any wrapper array
// is built, and a set over the node limit or page budget returns no rows.
pub(super) const COMPLETE_OWNED_PAGE_QUERY: &str = r#"
    WITH RECURSIVE owned AS (
        SELECT f.id, f.parent_id, f.state, f.entry_type, f.current_generation_number,
               f.current_generation_id, h.record_version, h.record_hash
        FROM unnest((SELECT $1::text[])) AS requested(id)
        JOIN visible_files f ON f.id = requested.id
        JOIN vault_node_heads h ON h.node_id = f.id
        WHERE f.owner_id = $2 AND f.e2ee_state = 'encrypted'
          AND (f.state = 'active' OR ($4 AND f.state = 'trashed'))
        UNION
        SELECT f.id, f.parent_id, f.state, f.entry_type, f.current_generation_number,
               f.current_generation_id, h.record_version, h.record_hash
        FROM owned child
        JOIN visible_files f ON f.id = child.parent_id
        JOIN vault_node_heads h ON h.node_id = f.id
        WHERE $4 AND f.owner_id = $2 AND f.e2ee_state = 'encrypted'
          AND f.state IN ('active', 'trashed')
    ), budgeted AS MATERIALIZED (
        SELECT identities.*, record.*,
               count(*) OVER () < $3
                 AND 1024 + sum(record.raw_bytes * 2 + 16384) OVER () <= $5::bigint AS fits
        FROM (SELECT * FROM owned LIMIT $3) AS identities
        CROSS JOIN LATERAL (
            SELECT r.bootstrap_cbor, r.bootstrap_signature, r.encrypted_manifest,
                   r.signer_key_version, signer.ed25519_public_key,
                   (octet_length(r.bootstrap_cbor)::bigint
                    + octet_length(r.bootstrap_signature)
                    + octet_length(r.encrypted_manifest)
                    + COALESCE((SELECT sum(octet_length(w.canonical_cbor))
                                FROM vault_wrappers w
                                WHERE w.node_id = r.node_id
                                  AND w.record_version = r.record_version), 0))::bigint AS raw_bytes
            FROM vault_node_records r
            JOIN vault_identity_keys signer
              ON signer.user_id = r.owner_id AND signer.key_version = r.signer_key_version
            WHERE r.node_id = identities.id AND r.record_version = identities.record_version
            LIMIT 1
        ) AS record
    )
    SELECT node.id, node.parent_id, node.state, node.entry_type,
           node.current_generation_number, node.current_generation_id,
           node.record_version, node.record_hash, node.raw_bytes,
           node.signer_key_version, node.ed25519_public_key,
           node.bootstrap_cbor, node.bootstrap_signature, node.encrypted_manifest,
           ARRAY(SELECT w.canonical_cbor FROM vault_wrappers w
                 WHERE w.node_id = node.id AND w.record_version = node.record_version
                 ORDER BY w.wrapper_id) AS wrapper_cbors,
           COALESCE(generation.ciphertext_length, 0)::bigint AS ciphertext_length,
           COALESCE(generation.crypto_chunk_bytes, 4194304)::integer AS crypto_chunk_bytes,
           COALESCE(generation.chunk_count, 0)::integer AS chunk_count,
           generation.ciphertext_merkle_root
    FROM budgeted AS node
    LEFT JOIN LATERAL (
        SELECT g.ciphertext_length, g.crypto_chunk_bytes, g.chunk_count, g.ciphertext_merkle_root
        FROM vault_object_generations g
        WHERE g.node_id = node.id AND g.generation_number = node.current_generation_number
          AND g.status = 'published'
        LIMIT 1
    ) AS generation ON TRUE
    WHERE node.fits
"#;

const OWNED_SIZES_QUERY: &str = r#"
    SELECT files.id,
           (octet_length(records.bootstrap_cbor)::bigint
            + octet_length(records.bootstrap_signature)
            + octet_length(records.encrypted_manifest)
            + COALESCE((SELECT sum(octet_length(w.canonical_cbor))
                        FROM vault_wrappers w WHERE w.node_id = files.id
                        AND w.record_version = heads.record_version), 0))::bigint AS raw_bytes
    FROM unnest($1::text[]) AS requested(id)
    JOIN visible_files AS files ON files.id = requested.id
    JOIN vault_node_heads heads ON heads.node_id = files.id
    JOIN vault_node_records records ON records.node_id = heads.node_id
                                  AND records.record_version = heads.record_version
"#;

// This query loads identities, hashes and lengths only. Envelopes, manifests and
// wrapper/proof payloads are fetched only after the page has been selected.
pub(super) const SHARED_IDENTITY_QUERY: &str = r#"
    WITH RECURSIVE ancestors AS (
      SELECT id, parent_id, owner_id, ARRAY[id]::text[] AS visited_ids, 0 AS depth
      FROM visible_files AS files WHERE id = $1 AND state = 'active' AND e2ee_state = 'encrypted'
      UNION ALL
      SELECT p.id, p.parent_id, p.owner_id, a.visited_ids || p.id, a.depth + 1
      FROM ancestors a JOIN visible_files p ON p.id = a.parent_id
      WHERE p.state = 'active' AND p.e2ee_state = 'encrypted'
        AND a.depth < 100 AND NOT p.id = ANY(a.visited_ids)
    ), authorized AS MATERIALIZED (
      SELECT s.id, s.owner_id, s.root_node_id, s.active_epoch, s.record_version,
             r.recipient_key_version, e.wrapper_set_root
      FROM ancestors a JOIN vault_shares s ON s.root_node_id = a.id
      JOIN users u ON u.id = s.owner_id AND u.status = 'active'
      JOIN vault_share_recipients r ON r.share_id = s.id
        AND r.recipient_id = $2 AND r.status = 'active'
      JOIN vault_share_epochs e ON e.share_id = s.id AND e.epoch = s.active_epoch
        AND e.status = 'published'
      WHERE s.status = 'active'
      ORDER BY s.created_at, s.id LIMIT 1
    )
    SELECT f.id, f.parent_id, f.current_generation_number,
           h.record_version, h.record_hash,
           a.id AS share_id, a.active_epoch, a.record_version AS share_record_version,
           a.recipient_key_version, a.wrapper_set_root,
           envelope.envelope_hash, directory.wrapper_set_root AS directory_root,
           (octet_length(n.bootstrap_cbor)::bigint + octet_length(n.bootstrap_signature)
            + octet_length(n.encrypted_manifest)
            + COALESCE(envelope.raw_bytes, 0)
            + COALESCE(octet_length(directory.canonical_cbor), 0)
            + COALESCE(octet_length(directory.signature), 0)
            + COALESCE((SELECT sum(octet_length(w.canonical_cbor)::bigint
                                      + COALESCE(octet_length(w.merkle_proof),0))
                        FROM vault_share_wrappers w
                        WHERE w.share_id = a.id AND w.epoch = a.active_epoch
                          AND w.node_id = f.id AND w.record_version = h.record_version
                          AND (w.wrapper_kind = 'metadata' OR
                               (w.wrapper_kind = 'generation_dek'
                                AND w.generation_id = f.current_generation_id))), 0))::bigint AS raw_bytes
    FROM authorized a JOIN visible_files f ON f.id = $1 AND f.owner_id = a.owner_id
    JOIN vault_node_heads h ON h.node_id = f.id
    JOIN vault_node_records n ON n.node_id = h.node_id AND n.record_version = h.record_version
    LEFT JOIN LATERAL (
      SELECT env.envelope_hash,
             (octet_length(env.canonical_cbor)::bigint + octet_length(env.signature)) AS raw_bytes
      FROM vault_share_envelopes env
      WHERE env.share_id = a.id AND env.epoch = a.active_epoch AND env.recipient_id = $2
      ORDER BY env.created_at DESC, env.envelope_id DESC LIMIT 1
    ) envelope ON TRUE
    LEFT JOIN vault_share_wrapper_directories directory
      ON directory.node_id = f.id AND directory.record_version = h.record_version
"#;

#[derive(Clone, Debug)]
struct Identity {
    id: String,
    parent_id: Option<String>,
    version: i64,
    hash: Vec<u8>,
    generation: i64,
    scope: String,
    raw_bytes: usize,
    shared: bool,
}

pub(super) struct Page {
    pub owned_rows: Vec<tokio_postgres::Row>,
    pub shared_rows: Vec<(String, tokio_postgres::Row)>,
    pub order: Vec<String>,
    /// Requested nodes without a plan. The first page names all of them that
    /// the user cannot see, each page the ones it had to leave out.
    pub unavailable: Vec<UnavailableMetadataPlan>,
    pub continuation: Option<usize>,
    pub snapshot: String,
}

fn conflict() -> actix_web::Error {
    error::ErrorConflict("metadata snapshot changed; restart metadata resolution")
}

fn order_identities(
    ids: &[String],
    nodes: &HashMap<String, Identity>,
    include_owned_ancestors: bool,
) -> Result<Vec<Identity>> {
    fn visit(
        id: &str,
        nodes: &HashMap<String, Identity>,
        visiting: &mut HashSet<String>,
        emitted: &mut HashSet<String>,
        ordered: &mut Vec<Identity>,
        depth: usize,
        include_owned_ancestors: bool,
    ) -> Result<()> {
        if emitted.contains(id) {
            return Ok(());
        }
        let Some(node) = nodes.get(id) else {
            return Err(conflict());
        };
        if depth > 100 || !visiting.insert(id.to_owned()) {
            return Err(error::ErrorConflict(
                "metadata hierarchy is cyclic or too deep",
            ));
        }
        if include_owned_ancestors
            && !node.shared
            && let Some(parent) = &node.parent_id
        {
            visit(parent, nodes, visiting, emitted, ordered, depth + 1, true)?;
        }
        visiting.remove(id);
        emitted.insert(id.to_owned());
        ordered.push(node.clone());
        Ok(())
    }
    let mut ordered = Vec::with_capacity(nodes.len());
    let mut emitted = HashSet::with_capacity(nodes.len());
    for id in ids {
        visit(
            id,
            nodes,
            &mut HashSet::new(),
            &mut emitted,
            &mut ordered,
            0,
            include_owned_ancestors,
        )?;
    }
    Ok(ordered)
}

fn snapshot(identities: &[Identity], user: &str, purpose: bool) -> String {
    let mut hash = Sha256::new();
    hash.update(b"aeralyth/metadata-page/v1");
    let mut field = |bytes: &[u8]| {
        hash.update((bytes.len() as u64).to_be_bytes());
        hash.update(bytes);
    };
    field(user.as_bytes());
    field(&[u8::from(purpose)]);
    for identity in identities {
        field(identity.id.as_bytes());
        field(identity.parent_id.as_deref().unwrap_or("").as_bytes());
        field(&identity.version.to_be_bytes());
        field(&identity.hash);
        field(&identity.generation.to_be_bytes());
        field(identity.scope.as_bytes());
        field(&(identity.raw_bytes as u64).to_be_bytes());
    }
    encode_bytes(hash.finalize())
}

fn select_page(identities: &[Identity], offset: usize, page_bytes: usize) -> Result<usize> {
    if offset > identities.len() {
        return Err(error::ErrorBadRequest("metadata continuation is invalid"));
    }
    // JSON base64 expansion is <= 4/3. Two times binary bytes plus 16 KiB per
    // record also covers proof arrays, keys, numeric fields and escaped IDs.
    let mut budget = 1024usize;
    let mut end = offset;
    for identity in &identities[offset..] {
        let estimate = identity
            .raw_bytes
            .saturating_mul(2)
            .saturating_add(16 * 1024);
        if budget.saturating_add(estimate) > page_bytes {
            break;
        }
        budget += estimate;
        end += 1;
    }
    if end == offset && offset < identities.len() {
        return Err(error::ErrorPayloadTooLarge(
            "one metadata record exceeds the bounded page budget",
        ));
    }
    Ok(end)
}

fn owned_identity(row: &tokio_postgres::Row, raw_bytes: usize) -> Identity {
    Identity {
        id: row.get("id"),
        parent_id: row.get("parent_id"),
        version: row.get("record_version"),
        hash: row.get("record_hash"),
        generation: row.get("current_generation_number"),
        scope: row.get("state"),
        raw_bytes,
        shared: false,
    }
}

/// Accepts COMPLETE_OWNED_PAGE_QUERY rows only when they are the entire answer:
/// every requested node with its ancestors, all within one page. Anything else,
/// such as a shared or missing node or a cycle, is left to the paged path, which
/// alone decides how such a request fails.
fn complete_owned_page(
    rows: Vec<tokio_postgres::Row>,
    user_id: &str,
    body: &MetadataPlansRequest,
    page_bytes: usize,
) -> Option<Page> {
    let share_preparation = body.purpose == MetadataPlanPurpose::SharePreparation;
    let mut nodes = HashMap::with_capacity(rows.len());
    for row in &rows {
        let raw_bytes = usize::try_from(row.get::<_, i64>("raw_bytes")).ok()?;
        let identity = owned_identity(row, raw_bytes);
        nodes.insert(identity.id.clone(), identity);
    }
    let ordered = order_identities(&body.node_ids, &nodes, !share_preparation).ok()?;
    if ordered.len() != rows.len()
        || ordered.len() > MAX_METADATA_PLAN_EXPANDED_NODES
        || select_page(&ordered, 0, page_bytes).ok()? != ordered.len()
    {
        return None;
    }
    let snapshot = snapshot(&ordered, user_id, share_preparation);
    Some(Page {
        owned_rows: rows,
        shared_rows: Vec::new(),
        order: ordered.into_iter().map(|node| node.id).collect(),
        unavailable: Vec::new(),
        continuation: None,
        snapshot,
    })
}

/// Loads one bounded page. `page_bytes` caps the estimated response: the
/// metadata-plans route allows a full response, listings embed a smaller page.
/// `expect_owned` is false when the nodes cannot be the user's own, which skips
/// the single-statement attempt; it never changes the result.
pub(super) async fn load_page(
    state: &AppState,
    user: &SessionPrincipal,
    body: &MetadataPlansRequest,
    page_bytes: usize,
    expect_owned: bool,
) -> Result<Page> {
    if expect_owned && body.continuation.is_none() && body.snapshot.is_none() {
        let limit = (MAX_METADATA_PLAN_EXPANDED_NODES + 1) as i64;
        let include_ancestors = body.purpose != MetadataPlanPurpose::SharePreparation;
        let byte_budget = page_bytes as i64;
        let rows = state
            .db
            .query(
                COMPLETE_OWNED_PAGE_QUERY,
                &[
                    &body.node_ids,
                    &user.id,
                    &limit,
                    &include_ancestors,
                    &byte_budget,
                ],
            )
            .await
            .map_err(crate::db::http_error)?;
        if let Some(page) = complete_owned_page(rows, &user.id, body, page_bytes) {
            // Decoding and encoding must not hold the database lease.
            state.db.release_request_connection().await;
            return Ok(page);
        }
    }
    let mut client = state.db.get().await.map_err(crate::db::http_error)?;
    let transaction = client
        .build_transaction()
        .isolation_level(IsolationLevel::RepeatableRead)
        .start()
        .await
        .map_err(error::ErrorInternalServerError)?;
    let page = load_transaction_page(&transaction, &user.id, body, page_bytes).await?;
    transaction
        .commit()
        .await
        .map_err(error::ErrorInternalServerError)?;
    drop(client);
    Ok(page)
}

pub(super) async fn load_transaction_page(
    transaction: &deadpool_postgres::Transaction<'_>,
    user_id: &str,
    body: &MetadataPlansRequest,
    page_bytes: usize,
) -> Result<Page> {
    let share_preparation = body.purpose == MetadataPlanPurpose::SharePreparation;
    let offset = body.continuation.unwrap_or(0);
    if offset > MAX_METADATA_PLAN_EXPANDED_NODES {
        return Err(conflict());
    }
    let mut nodes = HashMap::new();
    let limit = (MAX_METADATA_PLAN_EXPANDED_NODES + 1) as i64;
    let rows = query_cached(
        transaction,
        IDENTITY_QUERY,
        &[&body.node_ids, &user_id, &limit, &!share_preparation],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    if rows.len() > MAX_METADATA_PLAN_EXPANDED_NODES {
        return Err(error::ErrorPayloadTooLarge(
            "metadata plan ancestry exceeds the bounded batch limit",
        ));
    }
    for row in rows {
        let identity = owned_identity(&row, 0);
        nodes.insert(identity.id.clone(), identity);
    }
    if share_preparation && nodes.len() != body.node_ids.len() {
        return Err(conflict());
    }
    let owned_ids: Vec<_> = nodes.keys().cloned().collect();
    if !owned_ids.is_empty() {
        let rows = query_cached(transaction, OWNED_SIZES_QUERY, &[&owned_ids])
            .await
            .map_err(error::ErrorInternalServerError)?;
        if rows.len() != owned_ids.len() {
            return Err(conflict());
        }
        for row in rows {
            let id: String = row.get("id");
            nodes
                .get_mut(&id)
                .expect("selected owned identity")
                .raw_bytes = usize::try_from(row.get::<_, i64>("raw_bytes"))
                .map_err(error::ErrorInternalServerError)?;
        }
    }
    if !share_preparation {
        let shared_ids: Vec<_> = body
            .node_ids
            .iter()
            .filter(|id| !owned_ids.contains(id))
            .cloned()
            .collect();
        if nodes.len().saturating_add(shared_ids.len()) > MAX_METADATA_PLAN_EXPANDED_NODES {
            return Err(error::ErrorPayloadTooLarge(
                "metadata identity budget exceeded",
            ));
        }
        let rows = if shared_ids.is_empty() {
            Vec::new()
        } else {
            query_cached(
                transaction,
                &SHARED_IDENTITY_BATCH_QUERY,
                &[&shared_ids, &user_id],
            )
            .await
            .map_err(error::ErrorInternalServerError)?
        };
        for row in rows {
            let id: String = row.get("id");
            let scope = serde_json::to_string(&(
                row.get::<_, String>("share_id"),
                row.get::<_, i64>("active_epoch"),
                row.get::<_, i64>("share_record_version"),
                row.get::<_, i64>("recipient_key_version"),
                row.get::<_, Option<Vec<u8>>>("wrapper_set_root"),
                row.get::<_, Option<Vec<u8>>>("envelope_hash"),
                row.get::<_, Option<Vec<u8>>>("directory_root"),
            ))
            .map_err(error::ErrorInternalServerError)?;
            nodes.insert(
                id.clone(),
                Identity {
                    id: id.clone(),
                    parent_id: row.get("parent_id"),
                    version: row.get("record_version"),
                    hash: row.get("record_hash"),
                    generation: row.get("current_generation_number"),
                    scope,
                    raw_bytes: usize::try_from(row.get::<_, i64>("raw_bytes"))
                        .map_err(error::ErrorInternalServerError)?,
                    shared: true,
                },
            );
        }
    }
    let (available, missing): (Vec<_>, Vec<_>) = body
        .node_ids
        .iter()
        .cloned()
        .partition(|id| nodes.contains_key(id));
    if available.is_empty() {
        return Err(if body.snapshot.is_some() || offset > 0 {
            conflict()
        } else {
            error::ErrorNotFound("requested metadata is not available")
        });
    }
    // The snapshot covers the available nodes, so a node that comes or goes
    // between two pages restarts the request like any other change.
    let ordered = order_identities(&available, &nodes, !share_preparation)?;
    let snapshot = snapshot(&ordered, user_id, share_preparation);
    if (offset > 0 && body.snapshot.is_none())
        || body
            .snapshot
            .as_ref()
            .is_some_and(|previous| previous != &snapshot)
    {
        return Err(conflict());
    }
    let end = select_page(&ordered, offset, page_bytes)?;
    let selected = &ordered[offset..end];
    let selected_owned: Vec<_> = selected
        .iter()
        .filter(|id| !id.shared)
        .map(|id| id.id.clone())
        .collect();
    let owned_rows = if selected_owned.is_empty() {
        Vec::new()
    } else {
        query_cached(
            transaction,
            if share_preparation {
                OWNED_SHARE_PREPARATION_PLANS_QUERY
            } else {
                OWNED_METADATA_PLANS_QUERY
            },
            &[&selected_owned, &user_id],
        )
        .await
        .map_err(error::ErrorInternalServerError)?
    };
    let selected_shared: Vec<_> = selected
        .iter()
        .filter(|id| id.shared)
        .map(|id| id.id.clone())
        .collect();
    let shared_rows = if selected_shared.is_empty() {
        Vec::new()
    } else {
        query_cached(
            transaction,
            &SHARED_PAYLOAD_BATCH_QUERY,
            &[&selected_shared, &user_id],
        )
        .await
        .map_err(error::ErrorInternalServerError)?
        .into_iter()
        .map(|row| (row.get::<_, String>("requested_node_id"), row))
        .collect::<Vec<_>>()
    };
    if owned_rows.len() != selected_owned.len() {
        return Err(conflict());
    }
    let mut unavailable = Vec::new();
    if offset == 0 {
        unavailable.extend(missing.into_iter().map(|node_id| UnavailableMetadataPlan {
            node_id,
            status: 404,
        }));
    }
    let loaded: HashSet<&str> = shared_rows.iter().map(|(id, _)| id.as_str()).collect();
    unavailable.extend(
        selected_shared
            .into_iter()
            .filter(|id| !loaded.contains(id.as_str()))
            .map(|node_id| UnavailableMetadataPlan {
                node_id,
                status: 409,
            }),
    );
    Ok(Page {
        owned_rows,
        shared_rows,
        order: selected.iter().map(|node| node.id.clone()).collect(),
        unavailable,
        continuation: (end < ordered.len()).then_some(end),
        snapshot,
    })
}

// Siblings share the same visible parent path. Build it once per parent,
// then run the original grant selection (including a grant on the requested
// node itself), recipient/epoch checks and snapshot locks for EACH node.
fn shared_batch_query(single: &str) -> String {
    let (_, authorization) = single
        .split_once("), authorized")
        .expect("shared snapshot starts with the ancestors CTE");
    let authorization = authorization.replace("$1", "requested.node_id");
    format!(
        r#"
        WITH RECURSIVE requested AS MATERIALIZED (
            SELECT f.id AS node_id, f.parent_id, input.ordinal
            FROM unnest($1::text[]) WITH ORDINALITY AS input(id, ordinal)
            JOIN visible_files f ON f.id = input.id
            WHERE f.state = 'active' AND f.e2ee_state = 'encrypted'
        ), paths AS (
            SELECT f.id AS origin, f.id, f.parent_id, ARRAY[f.id]::text[] AS visited, 1 AS depth
            FROM (SELECT DISTINCT parent_id FROM requested WHERE parent_id IS NOT NULL) roots
            JOIN visible_files f ON f.id = roots.parent_id
            WHERE f.state = 'active' AND f.e2ee_state = 'encrypted'
            UNION ALL
            SELECT p.origin, f.id, f.parent_id, p.visited || f.id, p.depth + 1
            FROM paths p JOIN visible_files f ON f.id = p.parent_id
            WHERE p.depth < 100 AND NOT f.id = ANY(p.visited)
              AND f.state = 'active' AND f.e2ee_state = 'encrypted'
        ), parent_paths AS MATERIALIZED (
            SELECT origin, array_agg(id) AS ids FROM paths GROUP BY origin
        )
        SELECT requested.node_id AS requested_node_id, snapshot.*
        FROM requested LEFT JOIN parent_paths path ON path.origin = requested.parent_id
        CROSS JOIN LATERAL (
            WITH ancestors AS (
                SELECT requested.node_id AS id UNION SELECT unnest(path.ids)
            ), authorized{authorization}
        ) snapshot ORDER BY requested.ordinal
    "#
    )
}

static SHARED_IDENTITY_BATCH_QUERY: LazyLock<String> =
    LazyLock::new(|| shared_batch_query(SHARED_IDENTITY_QUERY));

pub(super) static SHARED_PAYLOAD_BATCH_QUERY: LazyLock<String> =
    LazyLock::new(|| shared_batch_query(SHARED_DOWNLOAD_SNAPSHOT_QUERY));

struct CappedWriter {
    bytes: Vec<u8>,
    limit: usize,
}
impl Write for CappedWriter {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        if self.bytes.len().saturating_add(bytes.len()) > self.limit {
            return Err(std::io::Error::other(
                "metadata response exceeds byte budget",
            ));
        }
        let required = self.bytes.len() + bytes.len();
        if required > self.bytes.capacity() {
            let capacity = self
                .bytes
                .capacity()
                .saturating_mul(2)
                .max(required)
                .min(self.limit);
            self.bytes
                .try_reserve_exact(capacity - self.bytes.len())
                .map_err(std::io::Error::other)?;
        }
        self.bytes.extend_from_slice(bytes);
        Ok(bytes.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Restores the selected parent-first identity order and rejects a page whose
/// payloads do not match its identities one to one. The nodes reported as
/// unavailable are the only ones that may lack a payload.
pub(super) fn order_plans(
    mut plans: Vec<MetadataPlanResponse>,
    order: &[String],
    unavailable: &[UnavailableMetadataPlan],
) -> std::result::Result<Vec<MetadataPlanResponse>, (u16, String)> {
    let unavailable: HashSet<&str> = unavailable
        .iter()
        .map(|node| node.node_id.as_str())
        .collect();
    let order: Vec<&str> = order
        .iter()
        .map(String::as_str)
        .filter(|id| !unavailable.contains(id))
        .collect();
    let positions: HashMap<_, _> = order
        .iter()
        .enumerate()
        .map(|(index, id)| (*id, index))
        .collect();
    plans.sort_by_key(|plan| positions.get(plan.node_id.as_str()).copied());
    if plans.len() != order.len()
        || plans
            .iter()
            .zip(&order)
            .any(|(plan, id)| plan.node_id != *id)
    {
        return Err((
            409,
            "metadata page is incomplete; restart metadata resolution".into(),
        ));
    }
    Ok(plans)
}

pub(super) fn encode_page(
    plans: Vec<MetadataPlanResponse>,
    order: Vec<String>,
    unavailable: Vec<UnavailableMetadataPlan>,
    continuation: Option<usize>,
    snapshot: String,
) -> std::result::Result<Bytes, (u16, String)> {
    let plans = order_plans(plans, &order, &unavailable)?;
    let mut writer = CappedWriter {
        bytes: Vec::new(),
        limit: MAX_METADATA_PLAN_RESPONSE_BYTES,
    };
    let response = MetadataPlansResponse {
        plans,
        unavailable,
        continuation,
        snapshot,
    };
    serde_json::to_writer(&mut writer, &response).map_err(|failure| {
        if failure.is_io() {
            (413, failure.to_string())
        } else {
            (500, failure.to_string())
        }
    })?;
    Ok(Bytes::from(writer.bytes))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn identity(id: &str, parent: Option<&str>, bytes: usize) -> Identity {
        Identity {
            id: id.into(),
            parent_id: parent.map(str::to_owned),
            version: 1,
            hash: vec![1; 32],
            generation: 1,
            scope: "active".into(),
            raw_bytes: bytes,
            shared: false,
        }
    }

    #[test]
    fn shared_ancestors_are_emitted_once_before_children() {
        let nodes = [
            identity("root", None, 10),
            identity("a", Some("root"), 10),
            identity("b", Some("root"), 10),
        ]
        .into_iter()
        .map(|node| (node.id.clone(), node))
        .collect();
        let ordered = order_identities(&["b".into(), "a".into()], &nodes, true).unwrap();
        assert_eq!(
            ordered.iter().map(|n| n.id.as_str()).collect::<Vec<_>>(),
            vec!["root", "b", "a"]
        );
        let cyclic = [identity("a", Some("b"), 10), identity("b", Some("a"), 10)]
            .into_iter()
            .map(|node| (node.id.clone(), node))
            .collect();
        assert!(order_identities(&["a".into()], &cyclic, true).is_err());
    }

    #[test]
    fn incomplete_requested_and_owned_key_chains_fail_closed() {
        let nodes = [identity("child", Some("missing_parent"), 10)]
            .into_iter()
            .map(|node| (node.id.clone(), node))
            .collect();
        assert!(order_identities(&["missing_request".into()], &nodes, true).is_err());
        assert!(order_identities(&["child".into()], &nodes, true).is_err());
        // Share preparation intentionally selects exact IDs, without key ancestors.
        assert_eq!(
            order_identities(&["child".into()], &nodes, false)
                .unwrap()
                .len(),
            1
        );
        let mut shared = identity("shared", Some("outside_share"), 10);
        shared.shared = true;
        let nodes = [(shared.id.clone(), shared)].into_iter().collect();
        assert_eq!(
            order_identities(&["shared".into()], &nodes, true)
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn paging_limits_payload_bytes_before_rows_are_fetched() {
        let nodes: Vec<_> = (0..20)
            .map(|n| identity(&n.to_string(), None, 1024 * 1024))
            .collect();
        assert_eq!(
            select_page(&nodes, 0, MAX_METADATA_PLAN_RESPONSE_BYTES).unwrap(),
            3
        );
        assert_eq!(
            select_page(&nodes, 3, MAX_METADATA_PLAN_RESPONSE_BYTES).unwrap(),
            6
        );
        assert_eq!(
            select_page(&nodes, 18, MAX_METADATA_PLAN_RESPONSE_BYTES).unwrap(),
            20
        );
        assert!(select_page(&nodes, 21, MAX_METADATA_PLAN_RESPONSE_BYTES).is_err());
        assert!(
            select_page(
                &[identity("huge", None, MAX_METADATA_PLAN_RESPONSE_BYTES)],
                0,
                MAX_METADATA_PLAN_RESPONSE_BYTES,
            )
            .is_err()
        );
    }

    #[test]
    fn snapshot_binds_identity_record_ancestry_generation_and_permissions() {
        let original = vec![identity("a", None, 10)];
        let expected = snapshot(&original, "owner", false);
        assert_ne!(expected, snapshot(&original, "other", false));
        assert_ne!(expected, snapshot(&original, "owner", true));
        for change in 0..6 {
            let mut nodes = original.clone();
            match change {
                0 => nodes[0].version += 1,
                1 => nodes[0].hash[0] += 1,
                2 => nodes[0].parent_id = Some("new-parent".into()),
                3 => nodes[0].generation += 1,
                4 => nodes[0].scope = "revoked".into(),
                _ => nodes[0].raw_bytes += 1,
            }
            assert_ne!(expected, snapshot(&nodes, "owner", false));
        }
    }

    #[test]
    fn capped_writer_never_allocates_past_response_limit() {
        let mut writer = CappedWriter {
            bytes: Vec::new(),
            limit: 5,
        };
        writer.write_all(b"12345").unwrap();
        assert!(writer.write_all(b"6").is_err());
        assert_eq!(writer.bytes, b"12345");
        assert!(writer.bytes.capacity() <= writer.limit);
        assert_eq!(
            encode_page(
                Vec::new(),
                vec!["missing".into()],
                Vec::new(),
                None,
                "fingerprint".into()
            )
            .unwrap_err()
            .0,
            409
        );
        let encoded = encode_page(
            Vec::new(),
            vec!["broken".into()],
            vec![UnavailableMetadataPlan {
                node_id: "broken".into(),
                status: 409,
            }],
            Some(1),
            "fingerprint".into(),
        )
        .unwrap();
        let value: serde_json::Value = serde_json::from_slice(&encoded).unwrap();
        assert_eq!(value["plans"], serde_json::json!([]));
        assert_eq!(
            value["unavailable"],
            serde_json::json!([{ "nodeId": "broken", "status": 409 }])
        );
        assert_eq!(value["continuation"], 1);
        let encoded = encode_page(
            Vec::new(),
            Vec::new(),
            Vec::new(),
            None,
            "fingerprint".into(),
        )
        .unwrap();
        let value: serde_json::Value = serde_json::from_slice(&encoded).unwrap();
        assert_eq!(value["plans"], serde_json::json!([]));
        assert_eq!(value["snapshot"], "fingerprint");
        assert!(value.get("continuation").is_none());
    }

    #[test]
    fn metadata_encoding_allocation_benchmark() {
        fn plans(raw_bytes: usize, count: usize) -> Vec<MetadataPlanResponse> {
            (0..count)
                .map(|index| MetadataPlanResponse {
                    node_id: format!("fil_bench_{index}"),
                    entry_type: "file".into(),
                    generation_number: 1,
                    generation_id: "A".repeat(22),
                    ciphertext_length: 4112,
                    crypto_chunk_bytes: CRYPTO_CHUNK_BYTES as i32,
                    chunk_count: 1,
                    ciphertext_merkle_root: "A".repeat(43),
                    bootstrap_cbor: encode_bytes(vec![0; 128]),
                    bootstrap_signature: encode_bytes(vec![0; 64]),
                    encrypted_manifest: encode_bytes(vec![1; raw_bytes]),
                    wrappers: vec![encode_bytes(vec![0; 128])],
                    signer_key_version: 1,
                    signer_ed25519_public_key: "A".repeat(43),
                    record_version: 1,
                    record_hash: "A".repeat(43),
                    share: None,
                })
                .collect()
        }
        fn encode_fixture(
            plans: Vec<MetadataPlanResponse>,
            order: Vec<String>,
            one_pass: bool,
        ) -> Bytes {
            let count = plans.len();
            if one_pass {
                encode_page(plans, order, Vec::new(), Some(count), "benchmark".into()).unwrap()
            } else {
                let sized_bytes: usize = plans
                    .iter()
                    .map(|plan| serde_json::to_vec(plan).unwrap().len())
                    .sum();
                assert!(sized_bytes < MAX_METADATA_PLAN_RESPONSE_BYTES);
                Bytes::from(
                    serde_json::to_vec(&MetadataPlansResponse {
                        plans,
                        unavailable: Vec::new(),
                        continuation: Some(count),
                        snapshot: "benchmark".into(),
                    })
                    .unwrap(),
                )
            }
        }
        const OTHER_BINARY_BYTES: usize = 128 + 64 + 128;
        let max_page_record_bytes =
            (MAX_METADATA_PLAN_RESPONSE_BYTES - 1024 - 4 * 16 * 1024) / 8 - OTHER_BINARY_BYTES;
        for (profile, bytes, count, iterations) in [
            ("small", 64, 8, 100),
            ("maximum_schema_sized_page", max_page_record_bytes, 4, 8),
        ] {
            let identities: Vec<_> = (0..count)
                .map(|index| identity(&index.to_string(), None, bytes + OTHER_BINARY_BYTES))
                .collect();
            assert_eq!(
                select_page(&identities, 0, MAX_METADATA_PLAN_RESPONSE_BYTES).unwrap(),
                count
            );
            let mut summaries = Vec::new();
            let mut reference = None;
            let mut timings = [0_u128; 2];
            // Warm both paths, then alternate their order. Allocation measurement
            // runs separately, with its counter disabled during these timings.
            for iteration in 0..iterations + 2 {
                for one_pass in if iteration % 2 == 0 {
                    [false, true]
                } else {
                    [true, false]
                } {
                    let plans = plans(bytes, count);
                    let order = plans.iter().map(|plan| plan.node_id.clone()).collect();
                    let started = std::time::Instant::now();
                    let body = encode_fixture(plans, order, one_pass);
                    let elapsed = started.elapsed().as_nanos();
                    std::hint::black_box(&body);
                    if iteration >= 2 {
                        timings[usize::from(one_pass)] += elapsed;
                    }
                }
            }
            for one_pass in [false, true] {
                let mut allocation_bytes = 0_usize;
                let mut allocations = 0_usize;
                for _ in 0..iterations {
                    let plans = plans(bytes, count);
                    let order = plans.iter().map(|plan| plan.node_id.clone()).collect();
                    let (body, allocated, calls) =
                        crate::test_allocations::measure(|| encode_fixture(plans, order, one_pass));
                    if let Some(expected) = &reference {
                        assert_eq!(&body, expected);
                    } else {
                        reference = Some(body.clone());
                    }
                    allocation_bytes += allocated;
                    allocations += calls;
                }
                let row = serde_json::json!({
                    "profile": profile, "implementation": if one_pass { "one_pass" } else { "historical_two_pass" },
                    "release": !cfg!(debug_assertions), "iterations": iterations,
                    "plans": count, "raw_manifest_bytes_per_plan": bytes,
                    "response_bytes": reference.as_ref().unwrap().len(),
                    "mean_encode_nanoseconds": timings[usize::from(one_pass)] / iterations as u128,
                    "timing_allocation_counter_enabled": false,
                    "fixture_crypto_validated": false,
                    "mean_requested_allocation_bytes": allocation_bytes / iterations,
                    "mean_allocation_calls": allocations / iterations,
                });
                println!("metadata_encode_benchmark={row}");
                summaries.push(allocation_bytes);
            }
            assert!(
                summaries[1] < summaries[0],
                "one-pass encoding must reduce allocation volume"
            );
        }
    }

    async fn fixture(transaction: &tokio_postgres::Transaction<'_>) {
        transaction.batch_execute(r#"
            CREATE TEMP TABLE files (
                id text PRIMARY KEY, parent_id text, owner_id text NOT NULL DEFAULT 'owner',
                state text NOT NULL DEFAULT 'active', e2ee_state text NOT NULL DEFAULT 'encrypted',
                entry_type text NOT NULL DEFAULT 'folder', current_generation_number bigint DEFAULT 1,
                current_generation_id bytea DEFAULT decode(repeat('aa',16),'hex')
            );
            CREATE TEMP VIEW visible_files AS SELECT * FROM files;
            CREATE TEMP TABLE vault_node_heads (node_id text PRIMARY KEY, record_version bigint DEFAULT 1,
                record_hash bytea DEFAULT decode(repeat('ab',32),'hex'));
            CREATE TEMP TABLE vault_node_records (node_id text, record_version bigint DEFAULT 1,
                owner_id text DEFAULT 'owner', bootstrap_cbor bytea DEFAULT '\x01',
                bootstrap_signature bytea DEFAULT '\x02', encrypted_manifest bytea DEFAULT '\x03',
                signer_key_version bigint DEFAULT 1, PRIMARY KEY(node_id,record_version));
            CREATE TEMP TABLE vault_wrappers (node_id text, record_version bigint DEFAULT 1,
                wrapper_id bytea, canonical_cbor bytea);
            CREATE TEMP TABLE vault_identity_keys (user_id text, key_version bigint,
                ed25519_public_key bytea);
            CREATE TEMP TABLE vault_object_generations (node_id text,generation_number bigint,
                status text,ciphertext_length bigint,crypto_chunk_bytes integer,chunk_count integer,
                ciphertext_merkle_root bytea);
            INSERT INTO vault_identity_keys VALUES ('owner',1,decode(repeat('01',32),'hex'));
        "#).await.unwrap();
    }

    fn request(ids: Vec<String>) -> MetadataPlansRequest {
        MetadataPlansRequest {
            node_ids: ids,
            continuation: None,
            snapshot: None,
            purpose: MetadataPlanPurpose::Listing,
        }
    }

    #[tokio::test]
    #[ignore = "requires isolated PostgreSQL DATABASE_URL"]
    async fn metadata_database_pages_load_only_selected_payloads_and_reject_changed_snapshot() {
        let mut client = crate::db::test_client(&std::env::var("DATABASE_URL").unwrap()).await;
        let transaction = client.transaction().await.unwrap();
        fixture(&transaction).await;
        transaction.batch_execute(r#"
            INSERT INTO files(id) VALUES ('root');
            INSERT INTO files(id,parent_id,entry_type) SELECT 'child_'||n,'root','file' FROM generate_series(1,20) n;
            INSERT INTO vault_node_heads(node_id) SELECT id FROM files;
            INSERT INTO vault_node_records(node_id,encrypted_manifest)
                SELECT id,decode(repeat('ff',1048576),'hex') FROM files;
        "#).await.unwrap();
        let mut body = request((1..=20).map(|n| format!("child_{n}")).collect());
        let first = load_transaction_page(
            &transaction,
            "owner",
            &body,
            MAX_METADATA_PLAN_RESPONSE_BYTES,
        )
        .await
        .unwrap();
        assert_eq!(first.order[0], "root");
        assert_eq!(first.owned_rows.len(), 3);
        assert_eq!(first.continuation, Some(3));
        assert_eq!(
            first
                .owned_rows
                .iter()
                .map(|r| r.get::<_, Vec<u8>>("encrypted_manifest").len())
                .sum::<usize>(),
            3 * 1024 * 1024
        );
        body.continuation = first.continuation;
        body.snapshot = Some(first.snapshot.clone());
        let second = load_transaction_page(
            &transaction,
            "owner",
            &body,
            MAX_METADATA_PLAN_RESPONSE_BYTES,
        )
        .await
        .unwrap();
        assert_eq!(second.owned_rows.len(), 3);
        assert!(second.order.iter().all(|id| !first.order.contains(id)));
        let mut seen = first.order;
        seen.extend(second.order);
        body.continuation = second.continuation;
        while body.continuation.is_some() {
            let page = load_transaction_page(
                &transaction,
                "owner",
                &body,
                MAX_METADATA_PLAN_RESPONSE_BYTES,
            )
            .await
            .unwrap();
            seen.extend(page.order);
            body.continuation = page.continuation;
        }
        assert_eq!(seen.len(), 21);
        assert_eq!(seen.iter().collect::<HashSet<_>>().len(), 21);
        body.continuation = Some(3);
        transaction.execute("UPDATE vault_node_heads SET record_hash = decode(repeat('ff',32),'hex') WHERE node_id='child_20'",&[]).await.unwrap();
        assert_eq!(
            load_transaction_page(
                &transaction,
                "owner",
                &body,
                MAX_METADATA_PLAN_RESPONSE_BYTES
            )
            .await
            .err()
            .unwrap()
            .as_response_error()
            .status_code(),
            actix_web::http::StatusCode::CONFLICT
        );
        transaction.rollback().await.unwrap();
    }

    #[test]
    fn listing_requests_are_deduplicated_and_capped_like_route_requests() {
        assert!(listing_metadata_plan_request(Vec::new()).is_none());
        let request =
            listing_metadata_plan_request(["a", "b", "a", "c"].into_iter().map(str::to_owned))
                .unwrap();
        assert_eq!(request.node_ids, vec!["a", "b", "c"]);
        assert!(request.continuation.is_none() && request.snapshot.is_none());
        assert!(request.purpose == MetadataPlanPurpose::Listing);
        let capped = listing_metadata_plan_request((0..150).map(|n| format!("node_{n}"))).unwrap();
        assert_eq!(capped.node_ids.len(), MAX_METADATA_PLAN_REQUEST_NODES);
        assert_eq!(capped.node_ids[0], "node_0");
    }

    #[tokio::test]
    #[ignore = "requires isolated PostgreSQL DATABASE_URL"]
    async fn listing_pages_select_what_the_route_selects_within_a_smaller_budget() {
        let mut client = crate::db::test_client(&std::env::var("DATABASE_URL").unwrap()).await;
        let transaction = client.transaction().await.unwrap();
        fixture(&transaction).await;
        transaction.batch_execute(r#"
            INSERT INTO files(id) VALUES ('root');
            INSERT INTO files(id,parent_id,entry_type) SELECT 'child_'||n,'root','file' FROM generate_series(1,8) n;
            INSERT INTO files(id,parent_id,state) VALUES ('trashed','root','trashed');
            INSERT INTO files(id,owner_id) VALUES ('foreign','someone_else');
            INSERT INTO vault_node_heads(node_id) SELECT id FROM files;
            INSERT INTO vault_node_records(node_id,owner_id,encrypted_manifest)
                SELECT id,owner_id,decode(repeat('ff',262144),'hex') FROM files;
        "#).await.unwrap();
        let ids: Vec<String> = (1..=8)
            .map(|n| format!("child_{n}"))
            .chain(["trashed".to_owned(), "root".to_owned()])
            .collect();
        let listing = listing_metadata_plan_request(ids.clone()).unwrap();
        let route = request(ids);
        let full = load_transaction_page(
            &transaction,
            "owner",
            &route,
            MAX_METADATA_PLAN_RESPONSE_BYTES,
        )
        .await
        .unwrap();
        assert_eq!(full.order.len(), 10);
        assert_eq!(full.order[0], "root");
        assert!(full.order.contains(&"trashed".to_owned()));
        assert_eq!(full.continuation, None);
        // Same identities and snapshot; the listing embeds a parent-first
        // prefix and the browser fetches the remainder as before.
        let embedded = load_transaction_page(
            &transaction,
            "owner",
            &listing,
            MAX_LISTING_METADATA_PLAN_BYTES,
        )
        .await
        .unwrap();
        assert_eq!(embedded.snapshot, full.snapshot);
        assert_eq!(embedded.order[..], full.order[..embedded.order.len()]);
        assert_eq!(embedded.owned_rows.len(), embedded.order.len());
        assert_eq!(embedded.continuation, Some(embedded.order.len()));
        assert!(embedded.order.len() < full.order.len());
        // A node the route would refuse is named and leaves the rest alone.
        let foreign = listing_metadata_plan_request(vec!["child_1".into(), "foreign".into()]);
        let partial = load_transaction_page(
            &transaction,
            "owner",
            &foreign.unwrap(),
            MAX_LISTING_METADATA_PLAN_BYTES,
        )
        .await
        .unwrap();
        assert_eq!(partial.order, ["root", "child_1"]);
        assert_eq!(
            partial.unavailable,
            [UnavailableMetadataPlan {
                node_id: "foreign".into(),
                status: 404,
            }]
        );
        transaction.rollback().await.unwrap();
    }

    async fn single_statement_page(
        transaction: &tokio_postgres::Transaction<'_>,
        body: &MetadataPlansRequest,
        page_bytes: usize,
    ) -> Option<Page> {
        let rows = transaction
            .query(
                COMPLETE_OWNED_PAGE_QUERY,
                &[
                    &body.node_ids,
                    &"owner",
                    &((MAX_METADATA_PLAN_EXPANDED_NODES + 1) as i64),
                    &(body.purpose != MetadataPlanPurpose::SharePreparation),
                    &(page_bytes as i64),
                ],
            )
            .await
            .unwrap();
        complete_owned_page(rows, "owner", body, page_bytes)
    }

    fn encoded_owned_page(page: Page) -> serde_json::Value {
        assert!(page.shared_rows.is_empty());
        let plans = page
            .owned_rows
            .into_iter()
            .map(|row| {
                let wrappers = row.get("wrapper_cbors");
                owned_metadata_plan_from_row(row, wrappers)
            })
            .collect();
        let bytes = encode_page(
            plans,
            page.order,
            page.unavailable,
            page.continuation,
            page.snapshot,
        )
        .unwrap();
        serde_json::from_slice(&bytes).unwrap()
    }

    #[tokio::test]
    #[ignore = "requires isolated PostgreSQL DATABASE_URL"]
    async fn single_statement_pages_answer_like_the_paged_path_or_not_at_all() {
        let mut client = crate::db::test_client(&std::env::var("DATABASE_URL").unwrap()).await;
        let transaction = client.transaction().await.unwrap();
        fixture(&transaction).await;
        transaction
            .batch_execute(
                r#"
            INSERT INTO files(id,parent_id,state,entry_type,current_generation_number) VALUES
                ('root',NULL,'active','folder',1),('inner','root','active','folder',1),
                ('file_a','inner','active','file',3),('file_b','inner','active','file',1),
                ('binned','inner','trashed','file',1),('orphan','gone','active','file',1),
                ('loop_a','loop_b','active','folder',1),('loop_b','loop_a','active','folder',1),
                ('recordless','root','active','file',1);
            INSERT INTO files(id,owner_id) VALUES ('foreign','someone_else');
            INSERT INTO files(id,e2ee_state) VALUES ('legacy','legacy');
            INSERT INTO files(id,parent_id)
                SELECT 'chain_'||c||'_'||d, CASE WHEN d>0 THEN 'chain_'||c||'_'||(d-1) END
                FROM generate_series(1,6) c CROSS JOIN generate_series(0,99) d;
            INSERT INTO vault_node_heads(node_id) SELECT id FROM files;
            UPDATE vault_node_heads SET record_version = 2 WHERE node_id = 'file_a';
            INSERT INTO vault_node_records(node_id,record_version,encrypted_manifest)
                SELECT node_id,record_version,decode(repeat('ff',1024),'hex')
                FROM vault_node_heads WHERE node_id <> 'recordless';
            INSERT INTO vault_node_records(node_id,record_version) VALUES ('file_a',1);
            INSERT INTO vault_wrappers(node_id,record_version,wrapper_id,canonical_cbor) VALUES
                ('file_a',2,'\x02','\xbb'),('file_a',2,'\x01','\xaa'),('file_a',1,'\x03','\xcc');
            INSERT INTO vault_object_generations VALUES
                ('file_a',3,'published',4112,4194304,1,decode(repeat('0c',32),'hex')),
                ('file_a',2,'published',99,4194304,9,decode(repeat('0d',32),'hex')),
                ('file_b',1,'pending',77,4194304,7,decode(repeat('0e',32),'hex'));
        "#,
            )
            .await
            .unwrap();

        let share_preparation = |ids: &[&str]| {
            let mut body = request(ids.iter().map(|id| (*id).to_owned()).collect());
            body.purpose = MetadataPlanPurpose::SharePreparation;
            body
        };
        let listing = |ids: &[&str]| request(ids.iter().map(|id| (*id).to_owned()).collect());
        for (body, order) in [
            (
                listing(&["file_b", "file_a", "binned", "inner"]),
                vec!["root", "inner", "file_b", "file_a", "binned"],
            ),
            (listing(&["root"]), vec!["root"]),
            (
                share_preparation(&["file_a", "inner"]),
                vec!["file_a", "inner"],
            ),
        ] {
            let single =
                single_statement_page(&transaction, &body, MAX_METADATA_PLAN_RESPONSE_BYTES)
                    .await
                    .expect("owned nodes within one page");
            assert_eq!(single.order, order);
            let paged = load_transaction_page(
                &transaction,
                "owner",
                &body,
                MAX_METADATA_PLAN_RESPONSE_BYTES,
            )
            .await
            .unwrap();
            assert_eq!(encoded_owned_page(single), encoded_owned_page(paged));
        }

        // Every other request belongs to the paged path, which pages it, finds
        // shared nodes or picks the error. One node alone never fits 16 KiB.
        for (body, page_bytes) in [
            (listing(&["file_a", "missing"]), None),
            (listing(&["file_a", "foreign"]), None),
            (listing(&["file_a", "legacy"]), None),
            (listing(&["file_a", "recordless"]), None),
            (listing(&["foreign"]), None),
            (listing(&["orphan"]), None),
            (listing(&["loop_a"]), None),
            (share_preparation(&["file_a", "binned"]), None),
            (listing(&["file_a"]), Some(16 * 1024)),
            (listing(&["file_a"]), Some(48 * 1024)),
            (
                request((1..=6).map(|chain| format!("chain_{chain}_99")).collect()),
                None,
            ),
        ] {
            assert!(
                single_statement_page(
                    &transaction,
                    &body,
                    page_bytes.unwrap_or(MAX_METADATA_PLAN_RESPONSE_BYTES),
                )
                .await
                .is_none(),
                "{:?} must be left to the paged path",
                body.node_ids
            );
        }
        // Under every limit, the budget in SQL and the one in Rust agree.
        for page_bytes in (16 * 1024..80 * 1024).step_by(1024) {
            let body = listing(&["file_a"]);
            let paged = load_transaction_page(&transaction, "owner", &body, page_bytes).await;
            let complete = paged.is_ok_and(|page| page.continuation.is_none());
            assert_eq!(
                single_statement_page(&transaction, &body, page_bytes)
                    .await
                    .is_some(),
                complete,
                "at {page_bytes} bytes"
            );
        }
        transaction.rollback().await.unwrap();
    }

    #[tokio::test]
    #[ignore = "requires isolated PostgreSQL DATABASE_URL"]
    async fn metadata_database_leaves_out_missing_nodes_and_rejects_missing_ancestors() {
        let mut client = crate::db::test_client(&std::env::var("DATABASE_URL").unwrap()).await;
        let transaction = client.transaction().await.unwrap();
        fixture(&transaction).await;
        transaction
            .batch_execute(
                r#"
            INSERT INTO files(id,parent_id) VALUES ('root',NULL),('orphan','unavailable_parent');
            INSERT INTO vault_node_heads(node_id) SELECT id FROM files;
            INSERT INTO vault_node_records(node_id) SELECT id FROM files;
        "#,
            )
            .await
            .unwrap();
        let body = request(vec!["root".into(), "missing".into()]);
        let page = load_transaction_page(
            &transaction,
            "owner",
            &body,
            MAX_METADATA_PLAN_RESPONSE_BYTES,
        )
        .await
        .unwrap();
        assert_eq!(page.order, ["root"]);
        assert_eq!(
            page.unavailable,
            [UnavailableMetadataPlan {
                node_id: "missing".into(),
                status: 404,
            }]
        );
        for ids in [
            vec!["missing".into()],
            vec!["missing".into(), "missing_too".into()],
        ] {
            let mut body = request(ids);
            assert_eq!(
                load_transaction_page(
                    &transaction,
                    "owner",
                    &body,
                    MAX_METADATA_PLAN_RESPONSE_BYTES
                )
                .await
                .err()
                .unwrap()
                .as_response_error()
                .status_code(),
                actix_web::http::StatusCode::NOT_FOUND
            );
            body.snapshot = Some("previous".into());
            assert_eq!(
                load_transaction_page(
                    &transaction,
                    "owner",
                    &body,
                    MAX_METADATA_PLAN_RESPONSE_BYTES
                )
                .await
                .err()
                .unwrap()
                .as_response_error()
                .status_code(),
                actix_web::http::StatusCode::CONFLICT
            );
        }
        let body = request(vec!["orphan".into()]);
        assert_eq!(
            load_transaction_page(
                &transaction,
                "owner",
                &body,
                MAX_METADATA_PLAN_RESPONSE_BYTES
            )
            .await
            .err()
            .unwrap()
            .as_response_error()
            .status_code(),
            actix_web::http::StatusCode::CONFLICT
        );
        transaction.rollback().await.unwrap();
    }

    #[tokio::test]
    #[ignore = "requires isolated PostgreSQL DATABASE_URL"]
    async fn metadata_database_rejects_disjoint_ancestry_before_reading_record_contents() {
        let mut client = crate::db::test_client(&std::env::var("DATABASE_URL").unwrap()).await;
        let transaction = client.transaction().await.unwrap();
        fixture(&transaction).await;
        transaction
            .batch_execute(
                r#"
            INSERT INTO files(id,parent_id)
            SELECT 'chain_'||chain||'_'||depth,
                   CASE WHEN depth>0 THEN 'chain_'||chain||'_'||(depth-1) ELSE NULL END
            FROM generate_series(1,6) chain CROSS JOIN generate_series(0,99) depth;
            INSERT INTO vault_node_heads(node_id) SELECT id FROM files;
            -- No record rows: identity rejection must precede any payload/sizing load.
        "#,
            )
            .await
            .unwrap();
        let body = request((1..=6).map(|n| format!("chain_{n}_99")).collect());
        let failure = load_transaction_page(
            &transaction,
            "owner",
            &body,
            MAX_METADATA_PLAN_RESPONSE_BYTES,
        )
        .await
        .err()
        .unwrap();
        assert_eq!(
            failure.as_response_error().status_code(),
            actix_web::http::StatusCode::PAYLOAD_TOO_LARGE
        );
        let plan = transaction
            .query(
                &format!("EXPLAIN (ANALYZE,BUFFERS) {IDENTITY_QUERY}"),
                &[&body.node_ids, &"owner", &7_i64, &true],
            )
            .await
            .unwrap();
        for row in plan {
            println!("metadata_identity_plan={}", row.get::<_, String>(0));
        }
        transaction.rollback().await.unwrap();
    }
}
