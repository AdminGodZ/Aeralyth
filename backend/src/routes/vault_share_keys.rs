//! Owner copies of share keys that name the item the share was made for.
//!
//! An owner's client keeps each share key sealed under its root key so that it
//! can add items to the share later. Copies from before they named the shared
//! item are replaced once: the client opens the copy, checks it against the
//! metadata wrapper it sealed for the root when it made the share, and sends
//! back the bound form. The server only hands out that evidence and swaps the
//! copy; it cannot open either.

use serde::{Deserialize, Serialize};
use tokio_postgres::Row;

use super::*;
use crate::e2ee::BootstrapRecord;

const UNBOUND_SHARE_KEY_PAGE: usize = 32;
const CHUNK_TAG_BYTES: u64 = 16;
const UNBOUND_OWNER_KEY_BYTES: usize = 48;
pub(super) const BOUND_OWNER_KEY_BYTES: usize = 49;
const BOUND_OWNER_KEY_FORMAT: u8 = 2;

/// Whether the owner still has share keys to bind, next to the sync jobs.
pub(super) const UNBOUND_SHARE_KEYS_EXIST_QUERY: &str = "
    SELECT EXISTS (
      SELECT 1
      FROM vault_shares AS shares
      INNER JOIN vault_share_owner_keys AS owner_keys
        ON owner_keys.share_id = shares.id AND owner_keys.epoch = shares.active_epoch
      WHERE shares.owner_id = $1
        AND shares.status IN ('active', 'rotating')
        AND octet_length(owner_keys.root_ciphertext) = 48
    ) AS unbound
";

/// The wrapper names the record version it was sealed for, so the plan is the
/// one of that version, not of the current head.
const UNBOUND_SHARE_KEYS_QUERY: &str = "
    SELECT shares.id AS share_id, shares.active_epoch, shares.root_node_id,
           owner_keys.wrapper_id, owner_keys.root_ciphertext,
           evidence.canonical_cbor AS root_wrapper,
           files.entry_type,
           records.record_version, records.record_hash,
           records.bootstrap_cbor, records.bootstrap_signature,
           records.encrypted_manifest, records.signer_key_version,
           ARRAY(SELECT wrappers.canonical_cbor FROM vault_wrappers AS wrappers
                 WHERE wrappers.node_id = records.node_id
                   AND wrappers.record_version = records.record_version
                 ORDER BY wrappers.wrapper_id) AS wrapper_cbors,
           identity.ed25519_public_key
    FROM vault_shares AS shares
    INNER JOIN vault_share_owner_keys AS owner_keys
      ON owner_keys.share_id = shares.id AND owner_keys.epoch = shares.active_epoch
    INNER JOIN visible_files AS files
      ON files.id = shares.root_node_id AND files.owner_id = shares.owner_id
    INNER JOIN LATERAL (
      SELECT wrappers.canonical_cbor, wrappers.record_version
      FROM vault_share_wrappers AS wrappers
      WHERE wrappers.share_id = shares.id
        AND wrappers.epoch = shares.active_epoch
        AND wrappers.node_id = shares.root_node_id
        AND wrappers.wrapper_kind = 'metadata'
      ORDER BY wrappers.record_version DESC
      LIMIT 1
    ) AS evidence ON TRUE
    INNER JOIN vault_node_records AS records
      ON records.node_id = shares.root_node_id
     AND records.record_version = evidence.record_version
    INNER JOIN vault_identity_keys AS identity
      ON identity.user_id = records.owner_id
     AND identity.key_version = records.signer_key_version
    WHERE shares.owner_id = $1
      AND shares.status IN ('active', 'rotating')
      AND octet_length(owner_keys.root_ciphertext) = 48
      AND ($2::text IS NULL OR shares.id > $2)
    ORDER BY shares.id
    LIMIT $3
";

const BIND_SHARE_KEY_QUERY: &str = "
    UPDATE vault_share_owner_keys AS owner_keys
    SET wrapper_id = $5, root_ciphertext = $6
    FROM vault_shares AS shares
    WHERE shares.id = $1
      AND shares.owner_id = $2
      AND shares.active_epoch = $3
      AND shares.status IN ('active', 'rotating')
      AND owner_keys.share_id = shares.id
      AND owner_keys.epoch = shares.active_epoch
      AND owner_keys.wrapper_id = $4
      AND octet_length(owner_keys.root_ciphertext) = 48
";

const SHARE_KEY_IS_BOUND_QUERY: &str = "
    SELECT 1
    FROM vault_shares AS shares
    INNER JOIN vault_share_owner_keys AS owner_keys
      ON owner_keys.share_id = shares.id AND owner_keys.epoch = shares.active_epoch
    WHERE shares.id = $1 AND shares.owner_id = $2 AND shares.active_epoch = $3
      AND shares.status IN ('active', 'rotating')
      AND octet_length(owner_keys.root_ciphertext) = 49
";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UnboundShareKeysQuery {
    after: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UnboundShareKeysResponse {
    share_keys: Vec<UnboundShareKey>,
    has_more: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UnboundShareKey {
    share_id: String,
    epoch: i64,
    root_node_id: String,
    wrapper_id: String,
    ciphertext: String,
    root_wrapper: String,
    root_plan: MetadataPlanResponse,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BindShareKeyRequest {
    epoch: i64,
    previous_wrapper_id: String,
    wrapper_id: String,
    ciphertext: String,
}

/// Accepts both forms of an owner's share key copy: the bound one, and the
/// earlier one that clients from before this release still send.
pub(super) fn is_owner_key_ciphertext(ciphertext: &[u8]) -> bool {
    match ciphertext.len() {
        UNBOUND_OWNER_KEY_BYTES => true,
        BOUND_OWNER_KEY_BYTES => ciphertext[0] == BOUND_OWNER_KEY_FORMAT,
        _ => false,
    }
}

pub async fn unbound_share_keys(
    state: web::Data<AppState>,
    request: HttpRequest,
    query: web::Query<UnboundShareKeysQuery>,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    require_configured_vault(&user)?;
    if let Some(after) = &query.after {
        validate_prefixed_id(after, "shr_", "share id")?;
    }
    let limit = row_limit(UNBOUND_SHARE_KEY_PAGE)?;
    let mut rows = {
        let _interactive_permit = state.acquire_interactive_operation(&user.id).await?;
        state
            .db
            .query(UNBOUND_SHARE_KEYS_QUERY, &[&user.id, &query.after, &limit])
            .await
            .map_err(crate::db::http_error)?
    };
    state.db.release_request_connection().await;
    let has_more = rows.len() > UNBOUND_SHARE_KEY_PAGE;
    rows.truncate(UNBOUND_SHARE_KEY_PAGE);
    let body = run_metadata_decode(&state, &user.id, move || {
        let share_keys = rows
            .iter()
            .map(unbound_share_key)
            .collect::<std::result::Result<Vec<_>, _>>()?;
        encode_json_response(&UnboundShareKeysResponse {
            share_keys,
            has_more,
        })
    })
    .await?;
    Ok(HttpResponse::Ok()
        .content_type("application/json")
        .body(body))
}

fn unbound_share_key(row: &Row) -> std::result::Result<UnboundShareKey, (u16, String)> {
    let bootstrap_cbor: Vec<u8> = row.get("bootstrap_cbor");
    let bootstrap = decode_bootstrap(&bootstrap_cbor)
        .map_err(|_| (500, "the shared item's record is unreadable".to_owned()))?;
    let root_node_id: String = row.get("root_node_id");
    Ok(UnboundShareKey {
        share_id: row.get("share_id"),
        epoch: row.get("active_epoch"),
        wrapper_id: encode_bytes(row.get::<_, Vec<u8>>("wrapper_id")),
        ciphertext: encode_bytes(row.get::<_, Vec<u8>>("root_ciphertext")),
        root_wrapper: encode_bytes(row.get::<_, Vec<u8>>("root_wrapper")),
        root_plan: record_plan(row, root_node_id.clone(), &bootstrap, bootstrap_cbor)?,
        root_node_id,
    })
}

/// The plan of one stored record version. The node may have moved on to
/// another generation, so its fields come from the signed record itself.
fn record_plan(
    row: &Row,
    node_id: String,
    bootstrap: &BootstrapRecord,
    bootstrap_cbor: Vec<u8>,
) -> std::result::Result<MetadataPlanResponse, (u16, String)> {
    let out_of_range = |_| (500, "the shared item's record is out of range".to_owned());
    Ok(MetadataPlanResponse {
        node_id,
        entry_type: row.get("entry_type"),
        generation_number: i64::try_from(bootstrap.generation_number).map_err(out_of_range)?,
        generation_id: encode_bytes(bootstrap.generation_id),
        ciphertext_length: i64::try_from(bootstrap.ciphertext_length).map_err(out_of_range)?,
        crypto_chunk_bytes: CRYPTO_CHUNK_BYTES as i32,
        chunk_count: i32::try_from(
            bootstrap
                .ciphertext_length
                .div_ceil(CRYPTO_CHUNK_BYTES + CHUNK_TAG_BYTES),
        )
        .map_err(out_of_range)?,
        ciphertext_merkle_root: encode_bytes(bootstrap.ciphertext_merkle_root),
        bootstrap_cbor: encode_bytes(bootstrap_cbor),
        bootstrap_signature: encode_bytes(row.get::<_, Vec<u8>>("bootstrap_signature")),
        encrypted_manifest: encode_bytes(row.get::<_, Vec<u8>>("encrypted_manifest")),
        wrappers: row
            .get::<_, Vec<Vec<u8>>>("wrapper_cbors")
            .into_iter()
            .map(encode_bytes)
            .collect(),
        signer_key_version: row.get("signer_key_version"),
        signer_ed25519_public_key: encode_bytes(row.get::<_, Vec<u8>>("ed25519_public_key")),
        record_version: row.get("record_version"),
        record_hash: encode_bytes(row.get::<_, Vec<u8>>("record_hash")),
        share: None,
    })
}

pub async fn bind_share_key(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<String>,
    body: web::Payload,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    require_header_csrf(&state, &request).await?;
    require_configured_vault(&user)?;
    let body =
        parse_json_body::<BindShareKeyRequest>(&request, body, VAULT_CONTROL_JSON_LIMIT).await?;
    let share_id = path.into_inner();
    validate_prefixed_id(&share_id, "shr_", "share id")?;
    let previous_wrapper_id = decode_fixed::<16>(&body.previous_wrapper_id, "share key id")?;
    let wrapper_id = decode_fixed::<16>(&body.wrapper_id, "share key id")?;
    let ciphertext = decode_fixed::<BOUND_OWNER_KEY_BYTES>(&body.ciphertext, "share key")?;
    if ciphertext[0] != BOUND_OWNER_KEY_FORMAT {
        return Err(error::ErrorBadRequest("share key format is unsupported"));
    }

    let mut client = state.db.get().await.map_err(crate::db::http_error)?;
    let transaction = client
        .transaction()
        .await
        .map_err(error::ErrorInternalServerError)?;
    lock_share_topology(&transaction, &user.id).await?;
    let bound = execute_cached(
        &transaction,
        BIND_SHARE_KEY_QUERY,
        &[
            &share_id,
            &user.id,
            &body.epoch,
            &previous_wrapper_id.as_slice(),
            &wrapper_id.as_slice(),
            &ciphertext.as_slice(),
        ],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    // Another client of the same account may have bound the key first, or this
    // request is a repeat whose first answer got lost.
    if bound == 0
        && query_opt_cached(
            &transaction,
            SHARE_KEY_IS_BOUND_QUERY,
            &[&share_id, &user.id, &body.epoch],
        )
        .await
        .map_err(error::ErrorInternalServerError)?
        .is_none()
    {
        return Err(error::ErrorConflict("the share key changed; reload it"));
    }
    transaction
        .commit()
        .await
        .map_err(error::ErrorInternalServerError)?;
    Ok(HttpResponse::NoContent().finish())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn owner_keys_have_one_of_two_exact_forms() {
        let mut bound = [0_u8; 49];
        bound[0] = 2;
        assert!(is_owner_key_ciphertext(&bound));
        assert!(is_owner_key_ciphertext(&[0_u8; 48]));
        bound[0] = 1;
        assert!(!is_owner_key_ciphertext(&bound));
        for length in [0, 47, 50] {
            assert!(!is_owner_key_ciphertext(&vec![2_u8; length]));
        }
    }
}
