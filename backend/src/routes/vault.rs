use std::collections::{HashMap, HashSet};

use actix_web::http::header::{CONTENT_ENCODING, CONTENT_TYPE, ContentEncoding};
use actix_web::{HttpMessage, HttpRequest, HttpResponse, Result, error, web};
use base64::{
    Engine as _,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use bytes::Bytes;
use deadpool_postgres::GenericClient;
use futures_util::{StreamExt, TryStreamExt};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use tokio_postgres::IsolationLevel;

use crate::auth::{
    SessionPrincipal, SessionRecheck, decode_json_body, parse_json_body, require_header_csrf,
    require_principal,
};
use crate::collection_timestamps::ancestor_collections_touch;
use crate::config::E2eeMode;
use crate::credentials::{NewCredential, PasswordProof};
use crate::db::{execute_cached, query_cached, query_one_cached, query_opt_cached};
use crate::e2ee::{
    ARGON2ID_ALGORITHM, ARGON2ID_MEMORY_BYTES, ARGON2ID_OPERATIONS, ARGON2ID_OUTPUT_BYTES,
    CRYPTO_CHUNK_BYTES, DecodedWrapper, FORMAT_VERSION, MAX_CIPHERTEXT_BYTES,
    MAX_MANIFEST_CIPHERTEXT, MAX_SHARE_WRAPPERS, SHARE_DIRECTORY_VERSION, SHARE_ENVELOPE_VERSION,
    ShareEnvelopeMaterialRecord, UPLOAD_PART_BYTES, WrapperSetCommitment, decode_bootstrap,
    decode_share_directory, decode_wrapper_material, sha256, sha256_parts,
    uses_vault_multipart_upload, verify_decoded_node_record, verify_ed25519_signature,
    verify_share_envelope_material, verify_wrapper_set_proof, wrapper_set_commitment,
};
use crate::passwords::PasswordError;
use crate::pipeline::{Outcome, Statement, pipeline, pipeline_all, statement};
use crate::routes::auth::{confirm_password, session_account};
use crate::routes::pagination::{decode_cursor, encode_cursor, row_limit};
use crate::routes::tree_walk::{TREE_MUTATION_BATCH_SIZE, TreeWalkScope, walk_subtree};
use crate::routes::upload_reservations::{
    reservation_amount, reservation_refusal, reservation_write, usage_lock, waits_for_deletion,
};
use crate::state::{AppState, LoadShedError, VaultValidationError};
use crate::storage::{ObjectMetadata, UploadedPart, stored_object_key};
use crate::timestamps;
use crate::vault_wire::{
    self, CreateSharePublication, NodePublication, OwnerEpochKey, PublishEpochPublication,
    ShareDirectoryPublication, SignedEnvelope,
};
use crate::visitors::too_many_requests;

const MAX_IDENTITY_PRIVATE_CIPHERTEXT: usize = 8_192;
const VAULT_SHARE_PAGE_SIZE: usize = 100;
const MAX_ACCOUNT_STATE_CIPHERTEXT: usize = 16 * 1024;
const MAX_PRESIGN_PARTS: usize = 32;
const PRESIGN_BATCH_CONCURRENCY: usize = 4;
const VAULT_CONTROL_JSON_LIMIT: usize = 64 * 1024;
const VAULT_ACCOUNT_JSON_LIMIT: usize = 6 * 1024 * 1024;
const VAULT_PUBLISH_JSON_LIMIT: usize = 8 * 1024 * 1024;
const VAULT_SHARE_PUBLICATION_LIMIT: usize = 64 * 1024 * 1024;
const MAX_SHARE_TREE_NODES: usize = 50_000;
const _: () = assert!(MAX_SHARE_WRAPPERS >= MAX_SHARE_TREE_NODES * 2);
const MAX_METADATA_PLAN_REQUEST_NODES: usize = 100;
const MAX_METADATA_PLAN_EXPANDED_NODES: usize = 512;
const MAX_METADATA_PLAN_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
// Listings embed their first metadata page in the dashboard's server render.
// The estimate is conservative (16 KiB per record plus twice its raw bytes),
// so a 100-entry owned folder still fits in one page.
const MAX_LISTING_METADATA_PLAN_BYTES: usize = 2 * 1024 * 1024;
const MAX_DOWNLOAD_PLAN_REQUEST_NODES: usize = 100;
const MAX_DOWNLOAD_PLAN_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
const VAULT_PUBLICATION_CONTENT_TYPE: &str = "application/vnd.aeralyth.vault-publication";
#[path = "vault_inline_batches.rs"]
mod inline_batches;
#[path = "vault_inline_uploads.rs"]
mod inline_uploads;
#[path = "vault_links.rs"]
mod links;
#[path = "vault_metadata_paging.rs"]
mod metadata_paging;
#[path = "vault_move.rs"]
mod move_node;
#[path = "vault_record_limits.rs"]
mod record_limits;
#[path = "vault_share_keys.rs"]
mod share_keys;
pub use inline_uploads::publish_inline_uploads;
pub use links::{
    create_share_link, link_children, link_download_plan, link_root, list_share_links,
    revoke_share_link, update_share_link,
};
pub use move_node::move_node;
use record_limits::{
    confirm_metadata_allowance, confirm_new_share_allowance, metadata_usage,
    superseded_record_prune,
};
pub use share_keys::{bind_share_key, unbound_share_keys};

const OWNED_METADATA_PLANS_QUERY: &str = "
    WITH requested AS (
      SELECT node_id, ordinality::bigint AS ordinal
      FROM unnest($1::text[]) WITH ORDINALITY AS input(node_id, ordinality)
    )
    SELECT 0::integer AS depth, requested.ordinal,
           files.id, files.entry_type, files.current_generation_number,
           files.current_generation_id,
           records.bootstrap_cbor, records.bootstrap_signature,
           records.encrypted_manifest, records.signer_key_version,
           heads.record_version, heads.record_hash,
           ARRAY(SELECT w.canonical_cbor FROM vault_wrappers w
                 WHERE w.node_id = heads.node_id AND w.record_version = heads.record_version
                 ORDER BY w.wrapper_id) AS wrapper_cbors,
           COALESCE(generations.ciphertext_length, 0)::bigint AS ciphertext_length,
           COALESCE(generations.crypto_chunk_bytes, 4194304)::integer AS crypto_chunk_bytes,
           COALESCE(generations.chunk_count, 0)::integer AS chunk_count,
           generations.ciphertext_merkle_root,
           identity.ed25519_public_key
    FROM requested
    INNER JOIN visible_files AS files ON files.id = requested.node_id
      AND files.owner_id = $2
      AND files.state IN ('active', 'trashed')
      AND files.e2ee_state = 'encrypted'
    INNER JOIN vault_node_heads AS heads ON heads.node_id = files.id
    INNER JOIN vault_node_records AS records
      ON records.node_id = heads.node_id
     AND records.record_version = heads.record_version
    INNER JOIN vault_identity_keys AS identity
      ON identity.user_id = records.owner_id
     AND identity.key_version = records.signer_key_version
    LEFT JOIN vault_object_generations AS generations
      ON generations.node_id = files.id
     AND generations.generation_number = files.current_generation_number
     AND generations.status = 'published'
    ORDER BY requested.ordinal
";
const OWNED_SHARE_PREPARATION_PLANS_QUERY: &str = "
    WITH requested AS (
      SELECT node_id, ordinality::bigint AS ordinal
      FROM unnest($1::text[]) WITH ORDINALITY AS input(node_id, ordinality)
    )
    SELECT 0::integer AS depth, requested.ordinal,
           files.id, files.entry_type, files.current_generation_number,
           files.current_generation_id,
           records.bootstrap_cbor, records.bootstrap_signature,
           records.encrypted_manifest, records.signer_key_version,
           heads.record_version, heads.record_hash,
           ARRAY(SELECT w.canonical_cbor FROM vault_wrappers w
                 WHERE w.node_id = heads.node_id AND w.record_version = heads.record_version
                 ORDER BY w.wrapper_id) AS wrapper_cbors,
           COALESCE(generations.ciphertext_length, 0)::bigint AS ciphertext_length,
           COALESCE(generations.crypto_chunk_bytes, 4194304)::integer AS crypto_chunk_bytes,
           COALESCE(generations.chunk_count, 0)::integer AS chunk_count,
           generations.ciphertext_merkle_root,
           identity.ed25519_public_key
    FROM requested
    INNER JOIN visible_files AS files ON files.id = requested.node_id
      AND files.owner_id = $2
      AND files.state = 'active'
      AND files.e2ee_state = 'encrypted'
    INNER JOIN vault_node_heads AS heads ON heads.node_id = files.id
    INNER JOIN vault_node_records AS records
      ON records.node_id = heads.node_id
     AND records.record_version = heads.record_version
    INNER JOIN vault_identity_keys AS identity
      ON identity.user_id = records.owner_id
     AND identity.key_version = records.signer_key_version
    LEFT JOIN vault_object_generations AS generations
      ON generations.node_id = files.id
     AND generations.generation_number = files.current_generation_number
     AND generations.status = 'published'
    ORDER BY requested.ordinal
";
// Single and batched download plans share these queries, so both apply the
// same ownership and state checks before a URL is signed.
const OWNED_DOWNLOAD_PLANS_QUERY: &str = "
    SELECT files.id, files.owner_id, files.entry_type,
           files.current_generation_number,
           files.current_generation_id,
           records.bootstrap_cbor, records.bootstrap_signature,
           records.encrypted_manifest, records.signer_key_version,
           heads.record_version, heads.record_hash,
           ARRAY(SELECT w.canonical_cbor FROM vault_wrappers w
                 WHERE w.node_id = heads.node_id AND w.record_version = heads.record_version
                 ORDER BY w.wrapper_id) AS wrapper_cbors,
           identity.ed25519_public_key,
           generations.object_key, generations.ciphertext_length,
           generations.crypto_chunk_bytes, generations.chunk_count,
           generations.ciphertext_merkle_root
    FROM unnest($1::text[]) WITH ORDINALITY AS requested(node_id, ordinal)
    INNER JOIN visible_files AS files ON files.id = requested.node_id
    INNER JOIN vault_node_heads AS heads ON heads.node_id = files.id
    INNER JOIN vault_node_records AS records
      ON records.node_id = heads.node_id
     AND records.record_version = heads.record_version
    INNER JOIN vault_identity_keys AS identity
      ON identity.user_id = records.owner_id
     AND identity.key_version = records.signer_key_version
    LEFT JOIN vault_object_generations AS generations
      ON generations.node_id = files.id
     AND generations.generation_number = files.current_generation_number
     AND generations.status = 'published'
    WHERE files.owner_id = $2
      AND files.e2ee_state = 'encrypted'
      AND files.state = 'active'
    ORDER BY requested.ordinal
";
const SHARED_DOWNLOAD_SNAPSHOT_QUERY: &str = "
    WITH RECURSIVE ancestors AS (
      SELECT id, parent_id, ARRAY[id]::text[] AS visited_ids,
             0::integer AS depth FROM visible_files AS files
      WHERE id = $1 AND state = 'active' AND e2ee_state = 'encrypted'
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
             shares.active_epoch, shares.record_version AS share_record_version,
             shares.previous_record_hash AS share_previous_record_hash,
             recipients.recipient_key_version,
             epochs.protocol_version AS epoch_protocol_version,
             epochs.wrapper_set_root AS epoch_wrapper_set_root,
             epochs.wrapper_count AS epoch_wrapper_count
      FROM vault_shares AS shares
      INNER JOIN users AS owners
        ON owners.id = shares.owner_id
       AND owners.status = 'active'
      INNER JOIN ancestors ON ancestors.id = shares.root_node_id
      INNER JOIN vault_share_recipients AS recipients
        ON recipients.share_id = shares.id
       AND recipients.recipient_id = $2
       AND recipients.status = 'active'
      INNER JOIN vault_share_epochs AS epochs
        ON epochs.share_id = shares.id
       AND epochs.epoch = shares.active_epoch
       AND epochs.status = 'published'
      WHERE shares.status = 'active'
      ORDER BY shares.created_at, shares.id
      LIMIT 1
      FOR SHARE OF shares, recipients, epochs
    ), node AS MATERIALIZED (
      SELECT files.entry_type, files.current_generation_number,
             files.current_generation_id,
             records.bootstrap_cbor, records.bootstrap_signature,
             records.encrypted_manifest, records.signer_key_version,
             heads.record_version AS node_record_version, heads.record_hash,
             signer.ed25519_public_key AS node_signer_ed25519_public_key,
             generations.object_key, generations.ciphertext_length,
             generations.crypto_chunk_bytes, generations.chunk_count,
             generations.ciphertext_merkle_root
      FROM authorized_share
      INNER JOIN visible_files AS files
        ON files.id = $1
       AND files.owner_id = authorized_share.owner_id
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
       AND wrappers.node_id = $1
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
        COALESCE(
          array_agg(canonical_cbor ORDER BY wrapper_kind),
          ARRAY[]::bytea[]
        ) AS wrapper_cbors,
        COALESCE(
          array_agg(merkle_leaf_index ORDER BY wrapper_kind),
          ARRAY[]::integer[]
        ) AS wrapper_leaf_indexes,
        COALESCE(
          array_agg(merkle_proof ORDER BY wrapper_kind),
          ARRAY[]::bytea[]
        ) AS wrapper_merkle_proofs,
        COALESCE(
          array_agg(commitment_source ORDER BY wrapper_kind),
          ARRAY[]::text[]
        ) AS wrapper_commitment_sources
      FROM current_wrappers
    )
    SELECT authorized_share.*,
           node.*,
           wrapper_snapshot.*,
           envelope.canonical_cbor AS envelope_cbor,
           envelope.signature AS envelope_signature,
           envelope.envelope_hash,
           envelope.sender_key_version AS envelope_sender_key_version,
           envelope.recipient_key_version AS envelope_recipient_key_version,
           envelope.sender_id AS envelope_sender_id,
           envelope.recipient_id AS envelope_recipient_id,
           envelope.node_id AS envelope_node_id,
           envelope.record_version AS envelope_record_version,
           envelope.previous_record_hash AS envelope_previous_record_hash,
           envelope.x25519_public_key AS envelope_sender_x25519_public_key,
           envelope.ed25519_public_key AS envelope_sender_ed25519_public_key,
           envelope.fingerprint_sha256 AS envelope_sender_fingerprint_sha256,
           directory.canonical_cbor AS directory_cbor,
           directory.signature AS directory_signature,
           directory.wrapper_set_root AS directory_wrapper_set_root,
           directory.wrapper_count AS directory_wrapper_count,
           directory.signer_key_version AS directory_signer_key_version
    FROM authorized_share
    CROSS JOIN node
    CROSS JOIN wrapper_snapshot
    LEFT JOIN LATERAL (
      SELECT envelopes.canonical_cbor, envelopes.signature,
             envelopes.envelope_hash, envelopes.sender_key_version,
             envelopes.recipient_key_version, envelopes.sender_id,
             envelopes.recipient_id, envelopes.node_id,
             envelopes.record_version, envelopes.previous_record_hash,
             sender.x25519_public_key, sender.ed25519_public_key,
             sender.fingerprint_sha256
      FROM vault_share_envelopes AS envelopes
      INNER JOIN vault_identity_keys AS sender
        ON sender.user_id = envelopes.sender_id
       AND sender.key_version = envelopes.sender_key_version
      WHERE envelopes.share_id = authorized_share.share_id
        AND envelopes.epoch = authorized_share.active_epoch
        AND envelopes.recipient_id = $2
      ORDER BY envelopes.created_at DESC, envelopes.envelope_id DESC
      LIMIT 1
    ) AS envelope ON TRUE
    LEFT JOIN vault_share_wrapper_directories AS directory
      ON directory.node_id = $1
     AND directory.record_version = node.node_record_version
";
const MIGRATION_CLAIM_QUERY: &str = "
    SELECT files.id, files.parent_id, files.entry_type,
           files.original_name, files.mime_type, files.size_bytes,
           files.storage_name,
           (extract(epoch FROM files.updated_at) * 1000)::bigint AS last_modified
    FROM visible_files AS files
    LEFT JOIN visible_files AS parent ON parent.id = files.parent_id
    WHERE files.owner_id = $1
      AND files.e2ee_state IN ('legacy', 'staged')
      AND (files.parent_id IS NULL OR parent.e2ee_state = 'encrypted')
    ORDER BY files.created_at, files.id
    LIMIT 1
    FOR UPDATE OF files SKIP LOCKED
";
const MIGRATION_SUMMARY_QUERY: &str = "
    SELECT
      COALESCE(progress.legacy_nodes, 0)::bigint AS legacy_nodes,
      COALESCE(progress.incomplete_nodes, 0)::bigint AS incomplete_nodes
    FROM (VALUES ($1::text)) AS owner(id)
    LEFT JOIN vault_migration_progress AS progress ON progress.owner_id = owner.id
";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct VaultStatusResponse {
    mode: String,
    configured: bool,
    vault_version: Option<i64>,
    migration: MigrationSummary,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MigrationSummary {
    legacy_nodes: i64,
    incomplete_nodes: i64,
    ready_for_required: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MigrationClaimResponse {
    node: Option<MigrationNodeResponse>,
    migration: MigrationSummary,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct MigrationNodeResponse {
    node_id: String,
    parent_id: Option<String>,
    entry_type: String,
    name: String,
    mime_type: Option<String>,
    plaintext_bytes: i64,
    last_modified: i64,
    download_url: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct KdfRequest {
    algorithm: String,
    salt: String,
    operations: u64,
    memory_bytes: u64,
    output_bytes: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RootWrapperRequest {
    id: String,
    ciphertext: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RecoveryWrapperRequest {
    salt: String,
    id: String,
    ciphertext: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct IdentitySetupRequest {
    key_version: u64,
    x25519_public_key: String,
    ed25519_public_key: String,
    fingerprint_sha256: String,
    private_record_id: String,
    private_ciphertext: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VaultSetupRequest {
    format_version: u64,
    kdf: KdfRequest,
    password_wrapper: RootWrapperRequest,
    recovery_wrapper: RecoveryWrapperRequest,
    identity: IdentitySetupRequest,
    account_state_record_id: Option<String>,
    encrypted_account_state: Option<String>,
    /// Proof of the account password: a derived credential, or the raw password
    /// of an account that has not been enrolled yet.
    current_credential: Option<String>,
    current_password_credential: Option<String>,
    legacy_password: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VaultRewrapRequest {
    expected_vault_version: u64,
    kdf: KdfRequest,
    password_wrapper: RootWrapperRequest,
    recovery_wrapper: RecoveryWrapperRequest,
    account_state_record_id: Option<String>,
    encrypted_account_state: Option<String>,
    recovery: Option<bool>,
    proof_signature: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VaultPasswordRewrapRequest {
    expected_vault_version: u64,
    kdf: KdfRequest,
    password_wrapper: RootWrapperRequest,
    proof_signature: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OnePasswordChangeRequest {
    current_credential: Option<String>,
    current_password_credential: Option<String>,
    new_credential: String,
    new_salt: String,
    new_auth_version: Option<i16>,
    vault: Option<VaultPasswordRewrapRequest>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct VaultMutationResponse {
    vault_version: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct UnlockMaterialResponse {
    format_version: i16,
    vault_version: i64,
    kdf: KdfResponse,
    password_wrapper: RootWrapperResponse,
    recovery_wrapper: RecoveryWrapperResponse,
    identity: IdentityMaterialResponse,
    account_state: Option<AccountStateManifestResponse>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AccountStateManifestResponse {
    record_id: String,
    version: i64,
    ciphertext_bytes: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct KdfResponse {
    algorithm: String,
    salt: String,
    operations: i64,
    memory_bytes: i64,
    output_bytes: i32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RootWrapperResponse {
    id: String,
    ciphertext: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RecoveryWrapperResponse {
    salt: String,
    id: String,
    ciphertext: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct IdentityMaterialResponse {
    key_version: i64,
    x25519_public_key: String,
    ed25519_public_key: String,
    fingerprint_sha256: String,
    private_record_id: String,
    private_ciphertext: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PublicIdentityResponse {
    user_id: String,
    username: String,
    key_version: i64,
    x25519_public_key: String,
    ed25519_public_key: String,
    fingerprint_sha256: String,
    trust_status: String,
    acceptance_signature: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct TrustIdentityRequest {
    key_version: u64,
    fingerprint_sha256: String,
    /// Missing from clients of before contacts were confirmed with a signature.
    acceptance_signature: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct VaultUploadInitRequest {
    node_id: String,
    parent_id: Option<String>,
    entry_type: String,
    generation_number: u64,
    generation_id: String,
    ciphertext_length: u64,
    chunk_count: u32,
    #[serde(default)]
    migration: bool,
    /// Single-object uploads are fully encrypted before init, so the client can
    /// send their checksum here and receive the signed PUT URL in the plan.
    #[serde(default)]
    checksum_sha256: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct VaultUploadPlanResponse {
    upload_id: String,
    node_id: String,
    mode: String,
    part_size_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    content_url: Option<UploadUrlResponse>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ChecksumRequest {
    checksum_sha256: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct UploadUrlResponse {
    url: String,
    content_length: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PartChecksumRequest {
    part_number: i32,
    checksum_sha256: String,
}

#[derive(Deserialize)]
pub(crate) struct PartChecksumsRequest {
    parts: Vec<PartChecksumRequest>,
}

#[derive(Serialize)]
struct PartUrlsResponse {
    parts: Vec<PartUrlResponse>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PartUrlResponse {
    part_number: i32,
    url: String,
    content_length: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompletedUploadPartRequest {
    part_number: i32,
    etag: String,
    checksum_sha256: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PublishUploadRequest {
    parts: Vec<CompletedUploadPartRequest>,
    bootstrap_cbor: String,
    bootstrap_signature: String,
    encrypted_manifest: String,
    wrappers: Vec<String>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PublishResponse {
    node_id: String,
    generation_number: i64,
    generation_id: String,
    record_version: i64,
    record_hash: String,
    share_sync_required: bool,
}

#[derive(Serialize)]
struct FolderBatchResponse {
    folders: Vec<PublishResponse>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PublishShareDirectoryRequest {
    directory_cbor: Option<String>,
    directory_signature: Option<String>,
    #[serde(default)]
    wrappers: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ShareSyncJobResponse {
    node_id: String,
    entry_type: String,
    generation_number: i64,
    generation_id: String,
    record_version: i64,
    record_hash: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ShareSyncJobsResponse {
    jobs: Vec<ShareSyncJobResponse>,
    unbound_share_keys: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PublishRecordRequest {
    bootstrap_cbor: String,
    bootstrap_signature: String,
    encrypted_manifest: String,
    wrappers: Vec<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DownloadPlanResponse {
    node_id: String,
    entry_type: String,
    generation_number: i64,
    generation_id: String,
    ciphertext_length: i64,
    crypto_chunk_bytes: i32,
    chunk_count: i32,
    ciphertext_merkle_root: String,
    download_url: Option<String>,
    bootstrap_cbor: String,
    bootstrap_signature: String,
    encrypted_manifest: String,
    wrappers: Vec<String>,
    signer_key_version: i64,
    signer_ed25519_public_key: String,
    record_version: i64,
    record_hash: String,
    share: Option<ShareDownloadMaterial>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MetadataPlanResponse {
    node_id: String,
    entry_type: String,
    generation_number: i64,
    generation_id: String,
    ciphertext_length: i64,
    crypto_chunk_bytes: i32,
    chunk_count: i32,
    ciphertext_merkle_root: String,
    bootstrap_cbor: String,
    bootstrap_signature: String,
    encrypted_manifest: String,
    wrappers: Vec<String>,
    signer_key_version: i64,
    signer_ed25519_public_key: String,
    record_version: i64,
    record_hash: String,
    share: Option<ShareDownloadMaterial>,
}

impl From<DownloadPlanResponse> for MetadataPlanResponse {
    fn from(plan: DownloadPlanResponse) -> Self {
        Self {
            node_id: plan.node_id,
            entry_type: plan.entry_type,
            generation_number: plan.generation_number,
            generation_id: plan.generation_id,
            ciphertext_length: plan.ciphertext_length,
            crypto_chunk_bytes: plan.crypto_chunk_bytes,
            chunk_count: plan.chunk_count,
            ciphertext_merkle_root: plan.ciphertext_merkle_root,
            bootstrap_cbor: plan.bootstrap_cbor,
            bootstrap_signature: plan.bootstrap_signature,
            encrypted_manifest: plan.encrypted_manifest,
            wrappers: plan.wrappers,
            signer_key_version: plan.signer_key_version,
            signer_ed25519_public_key: plan.signer_ed25519_public_key,
            record_version: plan.record_version,
            record_hash: plan.record_hash,
            share: plan.share,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MetadataPlansRequest {
    node_ids: Vec<String>,
    #[serde(default)]
    continuation: Option<usize>,
    #[serde(default)]
    snapshot: Option<String>,
    #[serde(default)]
    purpose: MetadataPlanPurpose,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DownloadPlansRequest {
    node_ids: Vec<String>,
}

/// One node of a batched download-plan response. `status` is the HTTP status
/// the single download-plan route would have answered for this node.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DownloadPlanResult {
    node_id: String,
    status: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    plan: Option<DownloadPlanResponse>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Default, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
enum MetadataPlanPurpose {
    #[default]
    Listing,
    SharePreparation,
}

#[derive(Serialize)]
struct MetadataPlansResponse {
    plans: Vec<MetadataPlanResponse>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    unavailable: Vec<UnavailableMetadataPlan>,
    snapshot: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    continuation: Option<usize>,
}

/// A node its page has no plan for, so that one share that cannot be read
/// leaves the names of everything else in the listing readable. `status` is
/// what a request for the node alone would have been answered with.
#[derive(Clone, Debug, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
struct UnavailableMetadataPlan {
    node_id: String,
    status: u16,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ShareDownloadMaterial {
    share_id: String,
    epoch: i64,
    root_node_id: String,
    sender_id: String,
    recipient_id: String,
    record_version: i64,
    previous_record_hash: Option<String>,
    envelope_cbor: String,
    envelope_signature: String,
    envelope_hash: String,
    sender_key_version: i64,
    sender_x25519_public_key: String,
    sender_ed25519_public_key: String,
    sender_fingerprint_sha256: String,
    recipient_key_version: i64,
    authorization_version: String,
    wrapper_proofs: Vec<Option<ShareWrapperProofResponse>>,
    directory: Option<ShareDirectoryResponse>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ShareDirectoryResponse {
    canonical_cbor: String,
    signature: String,
    wrapper_proofs: Vec<ShareWrapperProofResponse>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ShareWrapperProofResponse {
    leaf_index: i32,
    proof: String,
}

struct SharedWrapperSnapshot {
    canonical_cbor: Vec<u8>,
    merkle_leaf_index: Option<i32>,
    merkle_proof: Option<Vec<u8>>,
    commitment_source: String,
}

struct SharedEnvelopeSnapshot {
    canonical_cbor: Vec<u8>,
    signature: Vec<u8>,
    envelope_hash: Vec<u8>,
    sender_key_version: i64,
    recipient_key_version: i64,
    sender_id: String,
    recipient_id: String,
    node_id: String,
    record_version: i64,
    previous_record_hash: Option<Vec<u8>>,
    sender_x25519_public_key: Vec<u8>,
    sender_ed25519_public_key: Vec<u8>,
    sender_fingerprint_sha256: Vec<u8>,
}

struct SharedDirectorySnapshot {
    canonical_cbor: Vec<u8>,
    signature: Vec<u8>,
    wrapper_set_root: Vec<u8>,
    wrapper_count: i32,
    signer_key_version: i64,
}

struct SharedDownloadSnapshot {
    share_id: String,
    owner_id: String,
    root_node_id: String,
    active_epoch: i64,
    share_record_version: i64,
    share_previous_record_hash: Option<Vec<u8>>,
    recipient_key_version: i64,
    epoch_protocol_version: i16,
    epoch_wrapper_set_root: Option<Vec<u8>>,
    epoch_wrapper_count: Option<i32>,
    entry_type: String,
    current_generation_number: i64,
    current_generation_id: Vec<u8>,
    bootstrap_cbor: Vec<u8>,
    bootstrap_signature: Vec<u8>,
    encrypted_manifest: Vec<u8>,
    signer_key_version: i64,
    node_record_version: i64,
    record_hash: Vec<u8>,
    node_signer_ed25519_public_key: Vec<u8>,
    ciphertext_length: Option<i64>,
    crypto_chunk_bytes: Option<i32>,
    chunk_count: Option<i32>,
    ciphertext_merkle_root: Option<Vec<u8>>,
    wrappers: Vec<SharedWrapperSnapshot>,
    envelope: SharedEnvelopeSnapshot,
    directory: Option<SharedDirectorySnapshot>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SignedEnvelopeRequest {
    canonical_cbor: String,
    signature: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct OwnerEpochKeyRequest {
    wrapper_id: String,
    ciphertext: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateShareRequest {
    share_id: String,
    root_node_id: String,
    recipient_id: String,
    recipient_key_version: u64,
    wrappers: Vec<String>,
    envelopes: Vec<SignedEnvelopeRequest>,
    owner_epoch_key: OwnerEpochKeyRequest,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ShareMutationResponse {
    share_id: String,
    active_epoch: i64,
    record_hash: String,
    limitation: &'static str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OwnedShareResponse {
    share_id: String,
    root_node_id: String,
    active_epoch: i64,
    pending_epoch: Option<i64>,
    pending_revoked_recipient_id: Option<String>,
    status: String,
    recipients: Vec<OwnedShareRecipient>,
    #[serde(skip)]
    cursor_created_at: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct OwnedSharesQuery {
    root_node_id: Option<String>,
    cursor: Option<String>,
}

#[derive(Deserialize, Serialize)]
struct OwnedSharesCursor {
    scope: String,
    root_node_id: Option<String>,
    created_at: String,
    id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OwnedSharesResponse {
    shares: Vec<OwnedShareResponse>,
    next_cursor: Option<String>,
    has_more: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct OwnedShareRecipient {
    user_id: String,
    username: String,
    key_version: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BeginEpochRotationRequest {
    revoked_recipient_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EpochNodeSnapshot {
    node_id: String,
    parent_id: Option<String>,
    depth: i32,
    entry_type: String,
    generation_number: i64,
    generation_id: Option<String>,
    record_version: i64,
    record_hash: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SharePreparationResponse {
    nodes: Vec<EpochNodeSnapshot>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ActiveShareContextResponse {
    share_id: String,
    epoch: i64,
    root_node_id: String,
    wrapper_id: String,
    ciphertext: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EpochRecipient {
    user_id: String,
    key_version: i64,
    x25519_public_key: String,
    ed25519_public_key: String,
    fingerprint_sha256: String,
    acceptance_signature: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct EpochRotationPlanResponse {
    share_id: String,
    pending_epoch: i64,
    fence_snapshot_hash: String,
    nodes: Vec<EpochNodeSnapshot>,
    retained_recipients: Vec<EpochRecipient>,
    record_version: i64,
    previous_record_hash: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PublishEpochRequest {
    fence_snapshot_hash: String,
    wrappers: Vec<String>,
    envelopes: Vec<SignedEnvelopeRequest>,
    owner_epoch_key: OwnerEpochKeyRequest,
}

type ShareWrapperMaterial = DecodedWrapper;

struct ShareEnvelopeMaterial {
    canonical: Bytes,
    signature: Bytes,
    record: ShareEnvelopeMaterialRecord,
    hash: [u8; 32],
}

struct OwnerEpochKeyMaterial {
    wrapper_id: [u8; 16],
    ciphertext: Bytes,
}

struct EpochRecipientMaterial {
    user_id: String,
    key_version: i64,
    x25519_public_key: Vec<u8>,
    ed25519_public_key: Vec<u8>,
    fingerprint_sha256: Vec<u8>,
    acceptance_signature: Option<Vec<u8>>,
}

#[derive(Eq, PartialEq)]
struct EpochPublicationSnapshot {
    root_node_id: String,
    active_epoch: i64,
    pending_epoch: Option<i64>,
    publication_fenced: bool,
    fence_snapshot_hash: Option<Vec<u8>>,
    record_version: i64,
    record_hash: Option<Vec<u8>>,
    revoked_recipient_id: String,
    retained_recipients: Vec<(String, i64)>,
    nodes: Vec<SnapshotNode>,
}

#[derive(Eq, PartialEq)]
struct ShareDirectorySnapshot {
    record_version: i64,
    entry_type: String,
    generation_number: i64,
    generation_id: Vec<u8>,
    record_hash: Vec<u8>,
    signer_key_version: i64,
    signer_public_key: Vec<u8>,
    shares: Vec<(String, i64)>,
}

#[derive(Eq, PartialEq)]
struct SnapshotNode {
    node_id: String,
    parent_id: Option<String>,
    depth: i32,
    entry_type: String,
    generation_number: i64,
    generation_id: Option<Vec<u8>>,
    record_version: i64,
    record_hash: Vec<u8>,
}

struct VaultUpload {
    id: String,
    node_id: String,
    parent_id: Option<String>,
    entry_type: String,
    generation_number: i64,
    generation_id: Vec<u8>,
    object_key: Option<String>,
    ciphertext_length: i64,
    chunk_count: i32,
    mode: String,
    part_size_bytes: Option<i64>,
    multipart_upload_id: Option<String>,
    status: String,
    checksum_sha256: Option<String>,
}

struct DecodedNodeRecord {
    bootstrap_cbor: Bytes,
    signature: Bytes,
    encrypted_manifest: Bytes,
    wrappers: Vec<DecodedWrapper>,
    verified: crate::e2ee::VerifiedNodeRecord,
}

pub async fn status(state: web::Data<AppState>, request: HttpRequest) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    let (configured, migration) = futures_util::try_join!(
        async {
            state
                .db
                .query_opt(
                    "SELECT vault_version FROM user_vaults WHERE user_id = $1",
                    &[&user.id],
                )
                .await
                .map_err(crate::db::http_error)
        },
        migration_summary(&state, &user),
    )?;

    Ok(HttpResponse::Ok().json(VaultStatusResponse {
        mode: state.config.e2ee_mode.as_str().to_owned(),
        configured: configured.is_some(),
        vault_version: configured.map(|row| row.get("vault_version")),
        migration,
    }))
}

pub async fn claim_migration(
    state: web::Data<AppState>,
    request: HttpRequest,
) -> Result<HttpResponse> {
    if state.config.e2ee_mode != E2eeMode::Migrate {
        return Ok(HttpResponse::NotFound().finish());
    }
    let user = require_principal(&state, &request).await?;
    require_header_csrf(&state, &request).await?;
    require_configured_vault(&user)?;
    let mut client = state.db.get().await.map_err(crate::db::http_error)?;
    let transaction = client
        .transaction()
        .await
        .map_err(error::ErrorInternalServerError)?;
    let candidate = query_opt_cached(&transaction, MIGRATION_CLAIM_QUERY, &[&user.id])
        .await
        .map_err(error::ErrorInternalServerError)?;
    let Some(candidate) = candidate else {
        transaction
            .commit()
            .await
            .map_err(error::ErrorInternalServerError)?;
        drop(client);
        return Ok(HttpResponse::Ok().json(MigrationClaimResponse {
            node: None,
            migration: migration_summary(&state, &user).await?,
        }));
    };
    let node_id: String = candidate.get("id");
    let stale_upload = query_opt_cached(
        &transaction,
        "
                SELECT id
                FROM vault_uploads
                WHERE owner_id = $1 AND node_id = $2
                  AND status IN ('initializing', 'pending', 'completing', 'aborting')
                LIMIT 1
                FOR UPDATE
            ",
        &[&user.id, &node_id],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    if let Some(stale_upload) = stale_upload {
        let upload_id: String = stale_upload.get("id");
        execute_cached(
            &transaction,
            ABORT_VAULT_UPLOADS_QUERY,
            &[&[upload_id].as_slice(), &user.id],
        )
        .await
        .map_err(error::ErrorInternalServerError)?;
        transaction
            .commit()
            .await
            .map_err(error::ErrorInternalServerError)?;
        return Ok(HttpResponse::Conflict()
            .body("an interrupted migration upload is being cleaned up; retry shortly"));
    }
    execute_cached(
        &transaction,
        "DELETE FROM vault_uploads WHERE owner_id = $1 AND node_id = $2 AND status = 'aborted'",
        &[&user.id, &node_id],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    let entry_type: String = candidate.get("entry_type");
    let legacy_object_key =
        (entry_type == "file").then(|| stored_object_key(&user.id, candidate.get("storage_name")));
    // Match publication/file mutation lock order: file revision shard, then progress counter.
    execute_cached(&transaction, "UPDATE files SET e2ee_state = 'staged', updated_at = now() WHERE id = $1 AND owner_id = $2",
            &[&node_id, &user.id],
        )
        .await
        .map_err(error::ErrorInternalServerError)?;
    execute_cached(
        &transaction,
        "
                INSERT INTO vault_migrations (
                  node_id, owner_id, legacy_object_key, state, attempts, last_error
                ) VALUES ($1, $2, $3, 'encrypting', 1, NULL)
                ON CONFLICT (node_id) DO UPDATE
                SET state = 'encrypting', attempts = vault_migrations.attempts + 1,
                    legacy_object_key = EXCLUDED.legacy_object_key,
                    staged_object_key = NULL, last_error = NULL, updated_at = now()
            ",
        &[&node_id, &user.id, &legacy_object_key],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    execute_cached(
        &transaction,
        "DELETE FROM file_shares WHERE file_id = $1",
        &[&node_id],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    let response = MigrationNodeResponse {
        node_id: node_id.clone(),
        parent_id: candidate.get("parent_id"),
        entry_type: entry_type.clone(),
        name: candidate.get("original_name"),
        mime_type: candidate.get("mime_type"),
        plaintext_bytes: if entry_type == "file" {
            candidate.get("size_bytes")
        } else {
            0
        },
        last_modified: candidate.get("last_modified"),
        download_url: (entry_type == "file").then(|| format!("/api/files/{node_id}/download")),
    };
    transaction
        .commit()
        .await
        .map_err(error::ErrorInternalServerError)?;

    drop(client);
    Ok(HttpResponse::Ok().json(MigrationClaimResponse {
        node: Some(response),
        migration: migration_summary(&state, &user).await?,
    }))
}

pub async fn setup(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Payload,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    require_header_csrf(&state, &request).await?;
    let material = parse_account_material(
        &state,
        &user.id,
        &request,
        body,
        |body: VaultSetupRequest| validate_setup_material(&body),
    )
    .await?;
    let _mutation_permit = state.acquire_upload_control(&request, &user.id).await?;
    let password_hash = require_account_password(&state, &request, &user, &material).await?;

    let mut client = state.db.get().await.map_err(crate::db::http_error)?;
    let transaction = client
        .transaction()
        .await
        .map_err(error::ErrorInternalServerError)?;
    lock_account_for_mutation(&transaction, &user).await?;
    // The vault is encrypted with the password that was just checked, so that
    // one still has to be the account's.
    let password_is_current = query_opt_cached(
        &transaction,
        "
                SELECT 1
                FROM users
                WHERE id = $1 AND password_hash = $2 AND NOT password_change_required
            ",
        &[&user.id, &password_hash],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    if password_is_current.is_none() {
        return Ok(HttpResponse::Conflict().body("the password was changed; sign in again"));
    }
    let inserted = execute_cached(
        &transaction,
        "
                INSERT INTO user_vaults (
                  user_id, format_version, kdf_algorithm, kdf_salt,
                  kdf_operations, kdf_memory_bytes, kdf_output_bytes,
                  password_wrapper_id, password_root_ciphertext,
                  recovery_salt, recovery_wrapper_id, recovery_root_ciphertext,
                  identity_record_id, identity_private_ciphertext,
                  account_state_record_id, encrypted_account_state
                )
                VALUES ($1, 1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
                ON CONFLICT (user_id) DO NOTHING
            ",
        &[
            &user.id,
            &ARGON2ID_ALGORITHM,
            &material.kdf_salt,
            &(ARGON2ID_OPERATIONS as i64),
            &(ARGON2ID_MEMORY_BYTES as i64),
            &(ARGON2ID_OUTPUT_BYTES as i32),
            &material.password_wrapper_id,
            &material.password_root_ciphertext,
            &material.recovery_salt,
            &material.recovery_wrapper_id,
            &material.recovery_root_ciphertext,
            &material.identity_record_id,
            &material.identity_private_ciphertext,
            &material.account_state_record_id,
            &material.encrypted_account_state,
        ],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;

    if inserted != 1 {
        return Ok(HttpResponse::Conflict().body("vault is already configured"));
    }

    execute_cached(
        &transaction,
        "
                INSERT INTO vault_identity_keys (
                  user_id, key_version, x25519_public_key, ed25519_public_key,
                  fingerprint_sha256, status
                )
                VALUES ($1, $2, $3, $4, $5, 'active')
            ",
        &[
            &user.id,
            &(material.identity_key_version as i64),
            &material.x25519_public_key,
            &material.ed25519_public_key,
            &material.fingerprint_sha256,
        ],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    if state.config.e2ee_mode == E2eeMode::Migrate {
        execute_cached(
            &transaction,
            "
                    DELETE FROM file_shares AS shares
                    USING files
                    WHERE shares.file_id = files.id
                      AND files.owner_id = $1
                      AND files.e2ee_state <> 'encrypted'
                ",
            &[&user.id],
        )
        .await
        .map_err(error::ErrorInternalServerError)?;
    }
    transaction
        .commit()
        .await
        .map_err(error::ErrorInternalServerError)?;

    Ok(HttpResponse::Created().json(VaultMutationResponse { vault_version: 1 }))
}

/// The first vault decides who can ever read the account's files, and nothing
/// replaces it afterwards. A session alone must not be enough to create it:
/// whoever holds a stolen cookie would lock the owner out with their own keys.
///
/// Returns the stored hash the password was right for.
async fn require_account_password(
    state: &AppState,
    request: &HttpRequest,
    user: &SessionPrincipal,
    material: &SetupMaterial,
) -> Result<String> {
    let account = session_account(state, user).await?;
    if account.password_change_required && !account.vault_configured {
        return Err(error::ErrorConflict(
            "choose a new password first; reload the page and sign in again",
        ));
    }
    let Some(candidate) = material.password.for_version(account.auth_version) else {
        return Err(error::ErrorForbidden("sign in again to set up the vault"));
    };
    if !confirm_password(state, request, user, &account, candidate).await? {
        return Err(error::ErrorForbidden("account password is incorrect"));
    }
    Ok(account.password_hash)
}

pub async fn unlock_material(
    state: web::Data<AppState>,
    request: HttpRequest,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    let Some(row) = unlock_material_row(&state, &user.id).await? else {
        return Ok(HttpResponse::NotFound().body("vault is not configured"));
    };
    state.db.release_request_connection().await;
    let response = run_metadata_decode(&state, &user.id, move || {
        encode_json_response(&unlock_material_from_row(&row))
    })
    .await?;

    Ok(HttpResponse::Ok()
        .content_type("application/json")
        .body(response))
}

/// The unlock material a sign-in needs next, for the login response. Only for
/// a caller whose password was just verified. A failed read leaves it out and
/// the browser asks for it the usual way, so it never fails a sign-in.
pub(super) async fn login_unlock_material(
    state: &AppState,
    user_id: &str,
) -> Option<UnlockMaterialResponse> {
    let row = unlock_material_row(state, user_id).await.ok().flatten()?;
    Some(unlock_material_from_row(&row))
}

async fn unlock_material_row(
    state: &AppState,
    user_id: &str,
) -> Result<Option<tokio_postgres::Row>> {
    state
        .db
        .query_opt(
            "
                SELECT
                  vault.format_version, vault.vault_version,
                  vault.kdf_algorithm, vault.kdf_salt, vault.kdf_operations,
                  vault.kdf_memory_bytes, vault.kdf_output_bytes,
                  vault.password_wrapper_id, vault.password_root_ciphertext,
                  vault.recovery_salt, vault.recovery_wrapper_id,
                  vault.recovery_root_ciphertext, vault.identity_record_id,
                  vault.identity_private_ciphertext, vault.account_state_record_id,
                  octet_length(vault.encrypted_account_state)::bigint
                    AS account_state_ciphertext_bytes,
                  identity.key_version, identity.x25519_public_key,
                  identity.ed25519_public_key, identity.fingerprint_sha256
                FROM user_vaults AS vault
                INNER JOIN vault_identity_keys AS identity
                  ON identity.user_id = vault.user_id AND identity.status = 'active'
                WHERE vault.user_id = $1
                LIMIT 1
            ",
            &[&user_id],
        )
        .await
        .map_err(crate::db::http_error)
}

fn unlock_material_from_row(row: &tokio_postgres::Row) -> UnlockMaterialResponse {
    UnlockMaterialResponse {
        format_version: row.get("format_version"),
        vault_version: row.get("vault_version"),
        kdf: KdfResponse {
            algorithm: row.get("kdf_algorithm"),
            salt: encode_bytes(row.get::<_, Vec<u8>>("kdf_salt")),
            operations: row.get("kdf_operations"),
            memory_bytes: row.get("kdf_memory_bytes"),
            output_bytes: row.get("kdf_output_bytes"),
        },
        password_wrapper: RootWrapperResponse {
            id: encode_bytes(row.get::<_, Vec<u8>>("password_wrapper_id")),
            ciphertext: encode_bytes(row.get::<_, Vec<u8>>("password_root_ciphertext")),
        },
        recovery_wrapper: RecoveryWrapperResponse {
            salt: encode_bytes(row.get::<_, Vec<u8>>("recovery_salt")),
            id: encode_bytes(row.get::<_, Vec<u8>>("recovery_wrapper_id")),
            ciphertext: encode_bytes(row.get::<_, Vec<u8>>("recovery_root_ciphertext")),
        },
        identity: IdentityMaterialResponse {
            key_version: row.get("key_version"),
            x25519_public_key: encode_bytes(row.get::<_, Vec<u8>>("x25519_public_key")),
            ed25519_public_key: encode_bytes(row.get::<_, Vec<u8>>("ed25519_public_key")),
            fingerprint_sha256: encode_bytes(row.get::<_, Vec<u8>>("fingerprint_sha256")),
            private_record_id: encode_bytes(row.get::<_, Vec<u8>>("identity_record_id")),
            private_ciphertext: encode_bytes(row.get::<_, Vec<u8>>("identity_private_ciphertext")),
        },
        account_state: row
            .get::<_, Option<Vec<u8>>>("account_state_record_id")
            .map(|record_id| AccountStateManifestResponse {
                record_id: encode_bytes(record_id),
                version: row.get("vault_version"),
                ciphertext_bytes: row.get("account_state_ciphertext_bytes"),
            }),
    }
}

pub async fn account_state(
    state: web::Data<AppState>,
    request: HttpRequest,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    let row = state
        .db
        .query_opt(
            "
                SELECT vault_version, account_state_record_id, encrypted_account_state
                FROM user_vaults
                WHERE user_id = $1 AND account_state_record_id IS NOT NULL
                LIMIT 1
            ",
            &[&user.id],
        )
        .await
        .map_err(crate::db::http_error)?;
    let Some(row) = row else {
        return Ok(HttpResponse::NotFound().body("vault account state is unavailable"));
    };
    state.db.release_request_connection().await;
    let ciphertext: Vec<u8> = row.get("encrypted_account_state");
    let record_id = encode_bytes(row.get::<_, Vec<u8>>("account_state_record_id"));
    let version: i64 = row.get("vault_version");
    Ok(HttpResponse::Ok()
        .insert_header((CONTENT_TYPE, "application/octet-stream"))
        .insert_header(("x-vault-account-state-record-id", record_id))
        .insert_header(("x-vault-account-state-version", version.to_string()))
        .body(ciphertext))
}

pub async fn rewrap(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Payload,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    require_header_csrf(&state, &request).await?;
    let material = parse_account_material(
        &state,
        &user.id,
        &request,
        body,
        |body: VaultRewrapRequest| validate_rewrap_material(&body),
    )
    .await?;
    let _mutation_permit = state.acquire_upload_control(&request, &user.id).await?;
    let signer = active_identity(&state, &user.id).await?;
    verify_ed25519_signature(
        &material.proof,
        &material.proof_signature,
        &signer.ed25519_public_key,
    )
    .map_err(error::ErrorForbidden)?;
    let row = state
        .db
        .query_opt(
            "
                UPDATE user_vaults
                SET vault_version = vault_version + 1,
                    kdf_salt = $1,
                    password_wrapper_id = $2,
                    password_root_ciphertext = $3,
                    recovery_salt = $4,
                    recovery_wrapper_id = $5,
                    recovery_root_ciphertext = $6,
                    account_state_record_id = $7,
                    encrypted_account_state = $8,
                    status = 'active',
                    recovered_at = CASE WHEN $9 THEN now() ELSE recovered_at END,
                    updated_at = now()
                WHERE user_id = $10 AND vault_version = $11
                RETURNING vault_version
            ",
            &[
                &material.kdf_salt,
                &material.password_wrapper_id,
                &material.password_ciphertext,
                &material.recovery_salt,
                &material.recovery_wrapper_id,
                &material.recovery_ciphertext,
                &material.account_state_record_id,
                &material.encrypted_account_state,
                &material.recovered_at,
                &user.id,
                &material.expected_vault_version,
            ],
        )
        .await
        .map_err(crate::db::http_error)?;
    let Some(row) = row else {
        return Ok(HttpResponse::Conflict().body("vault material changed; unlock again"));
    };

    Ok(HttpResponse::Ok().json(VaultMutationResponse {
        vault_version: row.get("vault_version"),
    }))
}

pub async fn rewrap_password(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Payload,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    require_header_csrf(&state, &request).await?;
    let material = parse_account_material(
        &state,
        &user.id,
        &request,
        body,
        |body: VaultPasswordRewrapRequest| validate_password_rewrap(&body),
    )
    .await?;
    let _mutation_permit = state.acquire_upload_control(&request, &user.id).await?;
    let signer = active_identity(&state, &user.id).await?;
    verify_ed25519_signature(
        &material.proof,
        &material.proof_signature,
        &signer.ed25519_public_key,
    )
    .map_err(error::ErrorForbidden)?;
    let row = state
        .db
        .query_opt(
            "
                UPDATE user_vaults
                SET kdf_salt = $1,
                    password_wrapper_id = $2,
                    password_root_ciphertext = $3,
                    updated_at = now()
                WHERE user_id = $4 AND vault_version = $5
                RETURNING vault_version
            ",
            &[
                &material.kdf_salt,
                &material.password_wrapper_id,
                &material.password_ciphertext,
                &user.id,
                &material.expected_vault_version,
            ],
        )
        .await
        .map_err(crate::db::http_error)?;
    let Some(row) = row else {
        return Ok(HttpResponse::Conflict().body("vault material changed; unlock again"));
    };

    Ok(HttpResponse::Ok().json(VaultMutationResponse {
        vault_version: row.get("vault_version"),
    }))
}

pub async fn change_one_password(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Payload,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    require_header_csrf(&state, &request).await?;
    let body = parse_account_material(
        &state,
        &user.id,
        &request,
        body,
        validate_one_password_change,
    )
    .await?;
    let _mutation_permit = state.acquire_upload_control(&request, &user.id).await?;

    let account = session_account(&state, &user).await?;
    if account.auth_version == 0 {
        return Ok(
            HttpResponse::Conflict().body("account must be migrated before changing password")
        );
    }
    let Some(current) = body.current.for_version(account.auth_version) else {
        return Ok(HttpResponse::Conflict()
            .body("this page is out of date; reload it to change the password"));
    };
    if !confirm_password(&state, &request, &user, &account, current).await? {
        return Ok(HttpResponse::BadRequest().body("current password is incorrect"));
    }
    if account.vault_configured != body.vault.is_some() {
        return Ok(HttpResponse::Conflict()
            .body("vault password material must be changed together with the account password"));
    }

    let new_hash = state
        .passwords
        .hash(&body.new.credential)
        .await
        .map_err(map_account_password_error)?;
    crate::auth::revalidate_principal(&state, &request).await?;
    if let Some(material) = body.vault.as_ref() {
        let signer = active_identity(&state, &user.id).await?;
        verify_ed25519_signature(
            &material.proof,
            &material.proof_signature,
            &signer.ed25519_public_key,
        )
        .map_err(error::ErrorForbidden)?;
    }

    let mut client = state.db.get().await.map_err(crate::db::http_error)?;
    let transaction = client
        .transaction()
        .await
        .map_err(error::ErrorInternalServerError)?;
    validate_password_account_state(&transaction, &user, body.vault.is_some()).await?;
    let changed = execute_cached(
        &transaction,
        "
                UPDATE users
                SET password_hash = $1, auth_version = $2,
                    auth_kdf_salt = COALESCE($3, auth_kdf_salt), password_salt = $4,
                    password_change_required = FALSE, updated_at = now()
                WHERE id = $5 AND password_hash = $6
                  AND auth_version = $7 AND status = 'active'
            ",
        &[
            &new_hash,
            &body.new.version,
            &body.new.first_salt(),
            &body.new.second_salt(),
            &user.id,
            &account.password_hash,
            &account.auth_version,
        ],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    if changed != 1 {
        return Ok(HttpResponse::Conflict().body("password changed concurrently; try again"));
    }
    if let Some(material) = body.vault {
        let changed = execute_cached(
            &transaction,
            "
                    UPDATE user_vaults
                    SET kdf_salt = $1,
                        password_wrapper_id = $2,
                        password_root_ciphertext = $3,
                        updated_at = now()
                    WHERE user_id = $4 AND vault_version = $5
                ",
            &[
                &material.kdf_salt,
                &material.password_wrapper_id,
                &material.password_ciphertext,
                &user.id,
                &material.expected_vault_version,
            ],
        )
        .await
        .map_err(error::ErrorInternalServerError)?;
        if changed != 1 {
            return Ok(HttpResponse::Conflict().body("vault material changed; unlock again"));
        }
    }
    execute_cached(
        &transaction,
        "DELETE FROM sessions WHERE user_id = $1",
        &[&user.id],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    transaction
        .commit()
        .await
        .map_err(error::ErrorInternalServerError)?;

    Ok(super::auth::signed_out(HttpResponse::NoContent(), state.config.cookie_secure).finish())
}

fn map_account_password_error(password_error: PasswordError) -> actix_web::Error {
    match password_error {
        PasswordError::Busy => error::ErrorTooManyRequests("too many password requests"),
        _ => error::ErrorServiceUnavailable("password change temporarily unavailable"),
    }
}

pub async fn identity(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<String>,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    if let Err(wait) = state.accounts.look_up(&user.id) {
        return Ok(too_many_requests(wait));
    }
    let username = path.into_inner();
    let row = state
        .db
        .query_opt(
            "
                SELECT users.id, users.username, identity.key_version,
                       identity.x25519_public_key, identity.ed25519_public_key,
                       identity.fingerprint_sha256,
                       CASE
                         WHEN trust.status = 'accepted'
                          AND (trust.peer_key_version <> identity.key_version
                               OR trust.fingerprint_sha256 <> identity.fingerprint_sha256)
                         THEN 'changed'
                         ELSE COALESCE(trust.status, 'pending')
                       END AS trust_status,
                       CASE
                         WHEN trust.status = 'accepted'
                          AND trust.peer_key_version = identity.key_version
                          AND trust.fingerprint_sha256 = identity.fingerprint_sha256
                         THEN trust.acceptance_signature
                       END AS acceptance_signature
                FROM users
                INNER JOIN vault_identity_keys AS identity
                  ON identity.user_id = users.id AND identity.status = 'active'
                LEFT JOIN vault_identity_trust AS trust
                  ON trust.user_id = $1 AND trust.peer_user_id = users.id
                WHERE lower(users.username) = lower($2)
                  AND users.status = 'active'
                  AND users.id <> $1
                LIMIT 1
            ",
            &[&user.id, &username],
        )
        .await
        .map_err(crate::db::http_error)?;
    let Some(row) = row else {
        return Ok(HttpResponse::NotFound().finish());
    };

    Ok(HttpResponse::Ok().json(PublicIdentityResponse {
        user_id: row.get("id"),
        username: row.get("username"),
        key_version: row.get("key_version"),
        x25519_public_key: encode_bytes(row.get::<_, Vec<u8>>("x25519_public_key")),
        ed25519_public_key: encode_bytes(row.get::<_, Vec<u8>>("ed25519_public_key")),
        fingerprint_sha256: encode_bytes(row.get::<_, Vec<u8>>("fingerprint_sha256")),
        trust_status: row.get("trust_status"),
        acceptance_signature: row
            .get::<_, Option<Vec<u8>>>("acceptance_signature")
            .map(encode_bytes),
    }))
}

pub async fn trust_identity(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<String>,
    body: web::Payload,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    require_header_csrf(&state, &request).await?;
    let body =
        parse_json_body::<TrustIdentityRequest>(&request, body, VAULT_CONTROL_JSON_LIMIT).await?;
    let peer_user_id = path.into_inner();
    let key_version = i64::try_from(body.key_version)
        .map_err(|_| error::ErrorBadRequest("identity key version is invalid"))?;
    let fingerprint = decode_fixed::<32>(&body.fingerprint_sha256, "identity fingerprint")?;
    let acceptance_signature = body
        .acceptance_signature
        .as_deref()
        .map(|signature| decode_fixed::<64>(signature, "contact confirmation"))
        .transpose()?;
    let exists = state
        .db
        .query_opt(
            "
                SELECT 1 FROM vault_identity_keys
                WHERE user_id = $1 AND key_version = $2
                  AND fingerprint_sha256 = $3 AND status = 'active'
            ",
            &[&peer_user_id, &key_version, &fingerprint.as_slice()],
        )
        .await
        .map_err(crate::db::http_error)?;
    if exists.is_none() || peer_user_id == user.id {
        return Err(error::ErrorBadRequest("identity key changed or is invalid"));
    }

    state
        .db
        .execute(
            "
                INSERT INTO vault_identity_trust AS trust (
                  user_id, peer_user_id, peer_key_version,
                  fingerprint_sha256, acceptance_signature, status, accepted_at
                )
                VALUES ($1, $2, $3, $4, $5, 'accepted', now())
                ON CONFLICT (user_id, peer_user_id) DO UPDATE SET
                  peer_key_version = EXCLUDED.peer_key_version,
                  fingerprint_sha256 = EXCLUDED.fingerprint_sha256,
                  acceptance_signature = COALESCE(
                    EXCLUDED.acceptance_signature,
                    CASE WHEN trust.peer_key_version = EXCLUDED.peer_key_version
                          AND trust.fingerprint_sha256 = EXCLUDED.fingerprint_sha256
                         THEN trust.acceptance_signature END
                  ),
                  status = 'accepted', accepted_at = now(), updated_at = now()
            ",
            &[
                &user.id,
                &peer_user_id,
                &key_version,
                &fingerprint.as_slice(),
                &acceptance_signature
                    .as_ref()
                    .map(|signature| signature.as_slice()),
            ],
        )
        .await
        .map_err(crate::db::http_error)?;

    Ok(HttpResponse::NoContent().finish())
}

pub async fn init_upload(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Payload,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    require_header_csrf(&state, &request).await?;
    // Staging checks the session again in the transaction that reserves.
    let body = decode_json_body::<VaultUploadInitRequest>(
        &request,
        body.into_inner(),
        VAULT_CONTROL_JSON_LIMIT,
    )
    .await?;
    let _upload_permit = state.acquire_upload_control(&request, &user.id).await?;
    require_configured_vault(&user)?;
    if body.entry_type == "file" {
        state.storage.warm_connection();
    }
    let content_checksum = body
        .checksum_sha256
        .as_deref()
        .map(validate_sha256_checksum)
        .transpose()?;
    let staged =
        stage_vault_upload(&state, &request, &user, &body, content_checksum.as_deref()).await?;
    if staged.created {
        let mut plan = upload_plan(&staged.upload);
        plan.content_url = staged.content_url;
        return Ok(HttpResponse::Created().json(plan));
    }
    let plan = upload_plan_with_content_url(
        &state,
        &request,
        &user,
        &staged.upload,
        content_checksum.as_deref(),
    )
    .await?;
    state.db.release_request_connection().await;
    Ok(HttpResponse::Ok().json(plan))
}

struct StagedUpload {
    upload: VaultUpload,
    /// True when this call created the upload, false when it resumed one.
    created: bool,
    /// The signed PUT of a new single-object upload staged with its checksum.
    content_url: Option<UploadUrlResponse>,
}

fn generation_taken() -> actix_web::Error {
    error::ErrorConflict("node generation changed; regenerate the upload")
}

/// An upload keeps its generation while it is unfinished and for a day after it
/// was published, so a request that lost the race for one finds it taken.
fn upload_insert_error(failure: tokio_postgres::Error) -> actix_web::Error {
    let taken = failure.as_db_error().is_some_and(|failure| {
        *failure.code() == tokio_postgres::error::SqlState::UNIQUE_VIOLATION
            && failure.constraint().is_some_and(|constraint| {
                constraint.starts_with("vault_uploads_owner_id_node_id_generation_")
            })
    });
    if taken {
        generation_taken()
    } else {
        error::ErrorInternalServerError(failure)
    }
}

/// Reserves capacity for one encrypted generation and stages its storage
/// target, or resumes the pending upload of that same generation. With a
/// checksum, a new single-object upload is bound to it and its PUT is signed.
///
/// Another unfinished upload of the same node gives way to the new one. The
/// server cannot tell a transfer that still runs from one whose tab was closed
/// or whose cancellation got lost, and refusing would block the file until that
/// upload expires. Only one of them can publish, and the one that gave way
/// fails with a conflict.
async fn stage_vault_upload(
    state: &AppState,
    request: &HttpRequest,
    user: &SessionPrincipal,
    body: &VaultUploadInitRequest,
    checksum: Option<&str>,
) -> Result<StagedUpload> {
    validate_node_id(&body.node_id)?;
    let generation_id = decode_fixed::<16>(&body.generation_id, "generation id")?.to_vec();
    let generation_number = i64::try_from(body.generation_number)
        .ok()
        .filter(|value| *value > 0)
        .ok_or_else(|| error::ErrorBadRequest("generation number is invalid"))?;
    let ciphertext_length = i64::try_from(body.ciphertext_length)
        .map_err(|_| error::ErrorPayloadTooLarge("ciphertext is too large"))?;
    let chunk_count = i32::try_from(body.chunk_count)
        .map_err(|_| error::ErrorBadRequest("chunk count is invalid"))?;
    validate_ciphertext_shape(
        &body.entry_type,
        body.ciphertext_length,
        u64::from(body.chunk_count),
    )?;
    let parent_id = requested_parent_id(body.parent_id.as_deref())?.map(str::to_owned);
    let migration_expected_size = if body.migration {
        if state.config.e2ee_mode != E2eeMode::Migrate || generation_number != 1 {
            return Err(error::ErrorBadRequest(
                "encrypted migration request is invalid",
            ));
        }
        let row = state
            .db
            .query_opt(
                "
                    SELECT files.parent_id, files.entry_type, files.size_bytes,
                           migrations.state
                    FROM visible_files AS files
                    INNER JOIN vault_migrations AS migrations
                      ON migrations.node_id = files.id AND migrations.owner_id = files.owner_id
                    WHERE files.id = $1 AND files.owner_id = $2
                      AND files.e2ee_state = 'staged'
                    LIMIT 1
                ",
                &[&body.node_id, &user.id],
            )
            .await
            .map_err(crate::db::http_error)?
            .ok_or_else(|| error::ErrorConflict("legacy node is not claimed for migration"))?;
        if row.get::<_, String>("state") != "encrypting"
            || row.get::<_, String>("entry_type") != body.entry_type
            || row.get::<_, Option<String>>("parent_id") != parent_id
        {
            return Err(error::ErrorConflict("legacy node changed during migration"));
        }
        if body.entry_type == "file" {
            Some(row.get::<_, i64>("size_bytes"))
        } else {
            Some(0)
        }
    } else {
        None
    };

    let upload_id = format!("vup_{}", random_id()?);
    let object_key = if body.entry_type == "file" {
        Some(vault_object_key()?)
    } else {
        None
    };
    let mode = if body.entry_type == "folder" {
        "none"
    } else if uses_vault_multipart_upload(body.ciphertext_length) {
        "multipart"
    } else {
        "single"
    };
    if mode == "single" && !matches!(state.storage, crate::storage::Storage::S3 { .. }) {
        return Err(error::ErrorBadGateway(
            "encrypted vault uploads require S3 storage",
        ));
    }
    let part_size_bytes = (mode == "multipart").then_some(UPLOAD_PART_BYTES as i64);
    let checksum = checksum.filter(|_| mode == "single");
    // The PUT is signed before anything is reserved: a full signing queue then
    // costs nothing, and the write lease the transaction opens outlives the
    // URL. The URL only leaves the server once that transaction committed.
    let content_url = match (checksum, object_key.as_deref()) {
        (Some(checksum), Some(object_key)) => Some(UploadUrlResponse {
            url: state
                .url_signing
                .run(
                    &user.id,
                    state.storage.presign_single_upload(
                        object_key,
                        "application/octet-stream",
                        checksum,
                        body.ciphertext_length,
                    ),
                )
                .await?
                .map_err(error::ErrorBadGateway)?,
            content_length: body.ciphertext_length,
        }),
        _ => None,
    };
    let mut client = state.db.get().await.map_err(crate::db::http_error)?;
    let transaction = client
        .transaction()
        .await
        .map_err(error::ErrorInternalServerError)?;
    let upload_lock_key = format!("vault-upload:{}:{}", user.id, body.node_id);
    let recheck = SessionRecheck::new(state, request, user)?;
    // Uploads are locked before their node, in the order a publication takes.
    let [_, session, parent, resumed, unfinished, existing_node] = pipeline(
        &transaction,
        [
            statement("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
                .bind(&upload_lock_key),
            recheck.statement(),
            statement(
                "
                    SELECT 1 FROM visible_files AS files
                    WHERE id = $1 AND owner_id = $2 AND entry_type = 'folder'
                      AND state = 'active' AND e2ee_state = 'encrypted'
                ",
            )
            .bind(&parent_id)
            .bind(&user.id),
            statement(
                "
                    UPDATE vault_uploads
                    SET expires_at = now() + interval '1 hour'
                    WHERE owner_id = $1 AND node_id = $2
                      AND generation_number = $3 AND generation_id = $4
                      AND status = 'pending'
                    RETURNING id, node_id, parent_id, entry_type,
                              generation_number, generation_id, object_key,
                              ciphertext_length, chunk_count, upload_mode,
                              part_size_bytes, multipart_upload_id, status,
                              checksum_sha256
                ",
            )
            .bind(&user.id)
            .bind(&body.node_id)
            .bind(generation_number)
            .bind(&generation_id),
            statement(
                "
                    SELECT id, status FROM vault_uploads
                    WHERE owner_id = $1 AND node_id = $2
                      AND (status IN ('initializing', 'pending', 'completing')
                        OR (status = 'aborting' AND $3))
                    ORDER BY id
                    FOR UPDATE
                ",
            )
            .bind(&user.id)
            .bind(&body.node_id)
            .bind(body.migration),
            statement(
                "
                    SELECT entry_type, size_bytes, e2ee_state,
                           current_generation_number
                    FROM visible_files AS files
                    WHERE id = $1 AND owner_id = $2 AND state = 'active'
                    FOR UPDATE
                ",
            )
            .bind(&body.node_id)
            .bind(&user.id),
        ],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    recheck.confirm(&session)?;
    if parent_id.is_some() && parent.first().is_none() {
        return Err(error::ErrorBadRequest("encrypted parent folder is invalid"));
    }
    let existing_node = existing_node.first();
    if let Some(existing_node) = existing_node
        && existing_node.get::<_, String>("entry_type") != body.entry_type
    {
        return Err(error::ErrorConflict("encrypted node type changed"));
    }
    if let Some(expected_size) = migration_expected_size
        && existing_node.is_none_or(|node| {
            node.get::<_, String>("e2ee_state") != "staged"
                || node.get::<_, i64>("size_bytes") != expected_size
        })
    {
        return Err(error::ErrorConflict("legacy node changed during migration"));
    }
    if let Some(row) = resumed.first() {
        let upload = vault_upload_from_row(row);
        transaction
            .commit()
            .await
            .map_err(error::ErrorInternalServerError)?;
        drop(client);
        state.db.release_request_connection().await;
        return Ok(StagedUpload {
            upload,
            created: false,
            content_url: None,
        });
    }
    // Its publication would be refused, but only after the whole transfer.
    if !body.migration
        && existing_node
            .and_then(|node| node.get::<_, Option<i64>>("current_generation_number"))
            .is_some_and(|current| generation_number <= current)
    {
        return Err(generation_taken());
    }
    // A migration claim cleans up its own uploads, and an upload whose object
    // is being assembled is about to publish.
    if unfinished
        .rows
        .iter()
        .any(|upload| body.migration || upload.get::<_, String>("status") == "completing")
    {
        return Err(error::ErrorConflict(
            "another encrypted generation is already uploading",
        ));
    }
    let superseded = unfinished
        .rows
        .iter()
        .map(|upload| upload.get::<_, String>("id"))
        .collect::<Vec<_>>();
    if !superseded.is_empty() {
        // This also returns their reservation before the new one is made.
        pipeline(
            &transaction,
            [
                statement(ABORT_VAULT_UPLOADS_QUERY)
                    .bind(&superseded)
                    .bind(&user.id),
                statement("SAVEPOINT superseded"),
            ],
        )
        .await
        .map_err(error::ErrorInternalServerError)?;
    }
    let replacement_credit = existing_node
        .filter(|node| node.get::<_, String>("entry_type") == "file")
        .map_or(0, |node| node.get::<_, i64>("size_bytes"));
    let reservation = reservation_amount(ciphertext_length, replacement_credit)?;
    let quota_bytes = state.config.storage_quota_bytes;
    let upload_lease_seconds = state.storage.upload_lease_seconds();
    let [_, reserved, _] = pipeline(
        &transaction,
        [
            usage_lock(&user.id),
            reservation_write(&user.id, reservation, quota_bytes)?,
            statement(
                "
                    INSERT INTO vault_uploads (
                      id, node_id, owner_id, parent_id, entry_type,
                      generation_number, generation_id, object_key,
                      ciphertext_length, chunk_count, upload_mode,
                      part_size_bytes, reservation_bytes, status,
                      checksum_sha256, write_expires_at, expires_at
                    )
                    VALUES (
                      $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
                      CASE WHEN $11 = 'multipart' THEN 'initializing' ELSE 'pending' END,
                      $14::text,
                      CASE WHEN $14::text IS NOT NULL
                        THEN now() + ($15::bigint * interval '1 second') END,
                      now() + interval '1 hour'
                    )
                ",
            )
            .bind(&upload_id)
            .bind(&body.node_id)
            .bind(&user.id)
            .bind(&parent_id)
            .bind(&body.entry_type)
            .bind(generation_number)
            .bind(&generation_id)
            .bind(&object_key)
            .bind(ciphertext_length)
            .bind(chunk_count)
            .bind(mode)
            .bind(part_size_bytes)
            .bind(reservation.ledger_bytes)
            .bind(checksum)
            .bind(upload_lease_seconds),
        ],
    )
    .await
    .map_err(upload_insert_error)?;
    if reserved.affected != 1 {
        let refusal = reservation_refusal(&transaction, &user.id, reservation, quota_bytes).await;
        if !superseded.is_empty() && waits_for_deletion(&refusal) {
            // The space this upload waits for is that of the ones it replaces,
            // so they end even though it has to be started again.
            transaction
                .batch_execute("ROLLBACK TO SAVEPOINT superseded")
                .await
                .map_err(error::ErrorInternalServerError)?;
            transaction
                .commit()
                .await
                .map_err(error::ErrorInternalServerError)?;
        }
        return Err(refusal);
    }
    transaction
        .commit()
        .await
        .map_err(error::ErrorInternalServerError)?;
    drop(client);
    state.db.release_request_connection().await;

    let mut upload = VaultUpload {
        id: upload_id,
        node_id: body.node_id.clone(),
        parent_id,
        entry_type: body.entry_type.clone(),
        generation_number,
        generation_id,
        object_key,
        ciphertext_length,
        chunk_count,
        mode: mode.to_owned(),
        part_size_bytes,
        multipart_upload_id: None,
        status: "pending".to_owned(),
        checksum_sha256: checksum.map(str::to_owned),
    };
    if mode != "multipart" {
        return Ok(StagedUpload {
            upload,
            created: true,
            content_url,
        });
    }

    let prepared = if let Some(object_key) = upload.object_key.as_deref() {
        match state
            .storage_operations
            .run(
                &user.id,
                state
                    .storage
                    .prepare_vault_upload(object_key, body.ciphertext_length),
            )
            .await?
        {
            Ok(prepared) => Some(prepared),
            Err(storage_error) => {
                let _ = state
                    .db
                    .execute(
                        "
                            WITH transitioned AS (
                              UPDATE vault_uploads
                              SET status = 'aborted', expires_at = now()
                              WHERE id = $1 AND status = 'initializing'
                              RETURNING object_key
                            )
                            INSERT INTO storage_deletion_jobs (object_key, available_at)
                            SELECT object_key, now()
                            FROM transitioned
                            WHERE object_key IS NOT NULL
                            ON CONFLICT (object_key) DO UPDATE SET
                              available_at = LEAST(
                                storage_deletion_jobs.available_at,
                                EXCLUDED.available_at
                              )
                        ",
                        &[&upload.id],
                    )
                    .await;
                return Err(error::ErrorBadGateway(storage_error));
            }
        }
    } else {
        None
    };
    let prepared_mode = prepared.as_ref().map(|value| value.mode).unwrap_or("none");
    if prepared_mode != mode {
        return Err(error::ErrorInternalServerError(
            "storage returned an incompatible encrypted upload plan",
        ));
    }
    let multipart_upload_id = prepared
        .as_ref()
        .and_then(|value| value.multipart_upload_id.clone());
    let initialized = state
        .db
        .query_one(
            "
                WITH initialized AS (
                  UPDATE vault_uploads
                  SET multipart_upload_id = $1, status = 'pending'
                  WHERE id = $2 AND status = 'initializing'
                  RETURNING id
                ), cleanup AS (
                  INSERT INTO storage_deletion_jobs (
                    object_key,
                    multipart_upload_id,
                    available_at
                  )
                  SELECT
                    uploads.object_key,
                    $1,
                    CASE
                      WHEN uploads.upload_mode = 'single'
                        THEN GREATEST(COALESCE(uploads.write_expires_at, now()), now())
                      ELSE now()
                    END
                  FROM vault_uploads AS uploads
                  WHERE uploads.id = $2
                    AND uploads.object_key IS NOT NULL
                    AND NOT EXISTS (SELECT 1 FROM initialized)
                  ON CONFLICT (object_key) DO UPDATE SET
                    multipart_upload_id = COALESCE(
                      EXCLUDED.multipart_upload_id,
                      storage_deletion_jobs.multipart_upload_id
                    ),
                    available_at = GREATEST(
                      storage_deletion_jobs.available_at,
                      EXCLUDED.available_at
                    )
                  RETURNING id
                )
                SELECT EXISTS (SELECT 1 FROM initialized) AS initialized
            ",
            &[&multipart_upload_id, &upload.id],
        )
        .await
        .map_err(crate::db::http_error)?
        .get::<_, bool>("initialized");
    if !initialized {
        return Err(error::ErrorConflict(
            "upload was canceled during storage initialization",
        ));
    }
    upload.multipart_upload_id = multipart_upload_id;

    Ok(StagedUpload {
        upload,
        created: true,
        content_url: None,
    })
}

/// A fresh bucket key for one generation of an encrypted file. Everyone who
/// downloads the file sees it, so it says nothing about the file or its owner.
fn vault_object_key() -> Result<String> {
    Ok(format!("users/vault/{}", random_id()?))
}

pub async fn presign_content(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<String>,
    body: web::Payload,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    require_header_csrf(&state, &request).await?;
    let upload = get_upload(&state, &user.id, &path.into_inner())
        .await?
        .ok_or_else(|| error::ErrorNotFound("upload not found"))?;
    if upload.mode != "single" || upload.status != "pending" {
        return Ok(HttpResponse::Conflict().finish());
    }
    let body = parse_json_body::<ChecksumRequest>(&request, body, VAULT_CONTROL_JSON_LIMIT).await?;
    let _upload_permit = state.acquire_upload_control(&request, &user.id).await?;
    let checksum = validate_sha256_checksum(&body.checksum_sha256)?;
    match sign_single_upload_content(&state, &request, &user, &upload, &checksum).await? {
        Some(signed) => Ok(HttpResponse::Ok().json(signed)),
        None => Ok(HttpResponse::Conflict().body("upload checksum changed")),
    }
}

/// Binds a pending single-object upload to its checksum and signs the PUT.
/// `None` means the upload is already bound to a different checksum.
async fn sign_single_upload_content(
    state: &AppState,
    request: &HttpRequest,
    user: &SessionPrincipal,
    upload: &VaultUpload,
    checksum: &str,
) -> Result<Option<UploadUrlResponse>> {
    let object_key = upload
        .object_key
        .as_deref()
        .ok_or_else(|| error::ErrorInternalServerError("object key is missing"))?;
    let content_length = u64::try_from(upload.ciphertext_length)
        .map_err(|_| error::ErrorInternalServerError("ciphertext length is invalid"))?;
    state
        .url_signing
        .run(&user.id, async {
            crate::auth::revalidate_principal(state, request).await?;
            // The conditional bind opens both leases. Do it after admission
            // so a queued request cannot revive an expired upload.
            if !bind_single_upload_checksum(state, &user.id, &upload.id, checksum).await? {
                return Ok(None);
            }
            state.db.release_request_connection().await;
            let url = state
                .storage
                .presign_single_upload(
                    object_key,
                    "application/octet-stream",
                    checksum,
                    content_length,
                )
                .await
                .map_err(error::ErrorBadGateway)?;
            Ok(Some(UploadUrlResponse {
                url,
                content_length,
            }))
        })
        .await?
}

/// Binds a pending single-object upload to the checksum its object must
/// carry and opens its write lease. False means it is bound to another one.
async fn bind_single_upload_checksum(
    state: &AppState,
    owner_id: &str,
    upload_id: &str,
    checksum: &str,
) -> Result<bool> {
    let reserved = state
        .db
        .execute(
            "
                UPDATE vault_uploads
                SET checksum_sha256 = $1,
                    write_expires_at = now() + ($4::bigint * interval '1 second'),
                    expires_at = now() + interval '1 hour'
                WHERE id = $2 AND owner_id = $3 AND status = 'pending'
                  AND expires_at > now()
                  AND (checksum_sha256 IS NULL OR checksum_sha256 = $1)
            ",
            &[
                &checksum,
                &upload_id,
                &owner_id,
                &state.storage.upload_lease_seconds(),
            ],
        )
        .await
        .map_err(crate::db::http_error)?;
    Ok(reserved == 1)
}

/// The upload plan, carrying the signed single-object PUT when the client
/// already sent the ciphertext checksum with init.
async fn upload_plan_with_content_url(
    state: &AppState,
    request: &HttpRequest,
    user: &SessionPrincipal,
    upload: &VaultUpload,
    checksum: Option<&str>,
) -> Result<VaultUploadPlanResponse> {
    let mut plan = upload_plan(upload);
    if let Some(checksum) = checksum
        && upload.mode == "single"
        && upload.status == "pending"
    {
        plan.content_url =
            sign_single_upload_content(state, request, user, upload, checksum).await?;
    }
    Ok(plan)
}

pub async fn presign_part(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<(String, i32)>,
    body: web::Payload,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    require_header_csrf(&state, &request).await?;
    let (upload_id, part_number) = path.into_inner();
    let upload = get_upload(&state, &user.id, &upload_id)
        .await?
        .ok_or_else(|| error::ErrorNotFound("upload not found"))?;
    if upload.mode != "multipart" || upload.status != "pending" {
        return Ok(HttpResponse::Conflict().finish());
    }
    let body = parse_json_body::<ChecksumRequest>(&request, body, VAULT_CONTROL_JSON_LIMIT).await?;
    let _upload_permit = state.acquire_upload_control(&request, &user.id).await?;
    let total = u64::try_from(upload.ciphertext_length)
        .map_err(|_| error::ErrorInternalServerError("ciphertext length is invalid"))?;
    let part_number_u64 = u64::try_from(part_number)
        .ok()
        .filter(|value| *value > 0)
        .ok_or_else(|| error::ErrorBadRequest("part number is invalid"))?;
    let part_count = total.div_ceil(UPLOAD_PART_BYTES);
    if part_number_u64 > part_count {
        return Err(error::ErrorBadRequest("part number is invalid"));
    }
    let offset = (part_number_u64 - 1) * UPLOAD_PART_BYTES;
    let content_length = (total - offset).min(UPLOAD_PART_BYTES);
    let checksum = validate_sha256_checksum(&body.checksum_sha256)?;
    let object_key = upload
        .object_key
        .as_deref()
        .ok_or_else(|| error::ErrorInternalServerError("object key is missing"))?;
    let multipart_upload_id = upload
        .multipart_upload_id
        .as_deref()
        .ok_or_else(|| error::ErrorInternalServerError("multipart upload id is missing"))?;
    let url = state
        .url_signing
        .run(&user.id, async {
            crate::auth::revalidate_principal(&state, &request).await?;
            if renew_vault_upload_idle_lease(&state, &user.id, &upload.id)
                .await?
                .is_none()
            {
                return Err(error::ErrorConflict("upload lease changed"));
            }
            state.db.release_request_connection().await;
            state
                .storage
                .presign_upload_part(
                    object_key,
                    multipart_upload_id,
                    part_number,
                    &checksum,
                    content_length,
                )
                .await
                .map_err(error::ErrorBadGateway)
        })
        .await??;

    Ok(HttpResponse::Ok().json(UploadUrlResponse {
        url,
        content_length,
    }))
}

pub async fn presign_parts(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<String>,
    body: web::Payload,
) -> Result<HttpResponse> {
    let principal = require_principal(&state, &request).await?;
    require_header_csrf(&state, &request).await?;
    let upload_id = path.into_inner();
    // Signing checks the session and the upload once the batch is admitted.
    let body = decode_json_body::<PartChecksumsRequest>(
        &request,
        body.into_inner(),
        VAULT_CONTROL_JSON_LIMIT,
    )
    .await?;
    let _upload_permit = state
        .acquire_upload_control(&request, &principal.id)
        .await?;
    if body.parts.is_empty() || body.parts.len() > MAX_PRESIGN_PARTS {
        return Err(error::ErrorBadRequest(
            "multipart presign batch must contain 1 to 32 parts",
        ));
    }
    // A whole local-signing batch consumes one admission slot. Individual parts must not
    // compete with their siblings for the user's bounded storage queue.
    state.db.release_request_connection().await;
    state
        .url_signing
        .run(&principal.id, async {
            let principal = crate::auth::revalidate_principal(&state, &request).await?;
            require_header_csrf(&state, &request).await?;
            // Renewing first returns the upload, so a live one takes a single
            // round trip. The lease only ever extends the caller's own upload.
            let Some(upload) =
                renew_vault_upload_idle_lease(&state, &principal.id, &upload_id).await?
            else {
                return match get_upload(&state, &principal.id, &upload_id).await? {
                    Some(_) => Ok(HttpResponse::Conflict().finish()),
                    None => Err(error::ErrorNotFound("upload not found")),
                };
            };
            if upload.mode != "multipart" {
                return Ok(HttpResponse::Conflict().finish());
            }
            let total = u64::try_from(upload.ciphertext_length)
                .map_err(|_| error::ErrorInternalServerError("ciphertext length is invalid"))?;
            let part_count = total.div_ceil(UPLOAD_PART_BYTES);
            let mut parts = body
                .parts
                .iter()
                .map(|part| {
                    let part_number = u64::try_from(part.part_number)
                        .ok()
                        .filter(|value| *value > 0 && *value <= part_count)
                        .ok_or_else(|| error::ErrorBadRequest("part number is invalid"))?;
                    let offset = (part_number - 1)
                        .checked_mul(UPLOAD_PART_BYTES)
                        .ok_or_else(|| error::ErrorBadRequest("part number is invalid"))?;
                    let content_length = total
                        .checked_sub(offset)
                        .map(|remaining| remaining.min(UPLOAD_PART_BYTES))
                        .filter(|length| *length > 0)
                        .ok_or_else(|| error::ErrorBadRequest("part number is invalid"))?;
                    Ok((
                        part.part_number,
                        validate_sha256_checksum(&part.checksum_sha256)?,
                        content_length,
                    ))
                })
                .collect::<Result<Vec<_>>>()?;
            parts.sort_by_key(|(part_number, _, _)| *part_number);
            if parts.windows(2).any(|pair| pair[0].0 == pair[1].0) {
                return Err(error::ErrorBadRequest("upload part is duplicated"));
            }
            let object_key = upload
                .object_key
                .as_deref()
                .ok_or_else(|| error::ErrorInternalServerError("object key is missing"))?;
            let multipart_upload_id = upload
                .multipart_upload_id
                .as_deref()
                .ok_or_else(|| error::ErrorInternalServerError("multipart upload id is missing"))?;
            state.db.release_request_connection().await;
            let urls =
                collect_presign_batch(parts.iter().map(|(part_number, checksum, length)| {
                    state.storage.presign_upload_part(
                        object_key,
                        multipart_upload_id,
                        *part_number,
                        checksum,
                        *length,
                    )
                }))
                .await
                .map_err(error::ErrorBadGateway)?;
            let parts = parts
                .into_iter()
                .zip(urls)
                .map(|((part_number, _, content_length), url)| PartUrlResponse {
                    part_number,
                    url,
                    content_length,
                })
                .collect();

            Ok(HttpResponse::Ok().json(PartUrlsResponse { parts }))
        })
        .await?
}

async fn collect_presign_batch<T, E, Operation>(
    operations: impl IntoIterator<Item = Operation>,
) -> std::result::Result<Vec<T>, E>
where
    Operation: std::future::Future<Output = std::result::Result<T, E>>,
{
    // Replace each completed signer immediately, then restore the request's part order.
    let mut completed = futures_util::stream::iter(
        operations
            .into_iter()
            .enumerate()
            .map(|(index, operation)| async move { operation.await.map(|value| (index, value)) }),
    )
    .buffer_unordered(PRESIGN_BATCH_CONCURRENCY)
    .try_collect::<Vec<_>>()
    .await?;
    completed.sort_by_key(|(index, _)| *index);
    Ok(completed.into_iter().map(|(_, value)| value).collect())
}

pub async fn publish_upload(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<String>,
    body: web::Payload,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    require_header_csrf(&state, &request).await?;
    let upload_id = path.into_inner();
    let (upload, identities) = tokio::join!(
        get_upload(&state, &user.id, &upload_id),
        active_signing_identities(&state, &user),
    );
    let upload = upload?.ok_or_else(|| error::ErrorNotFound("upload not found"))?;
    if upload.status == "published" {
        return current_publish_response(&state, &user, &upload.node_id).await;
    }
    if !matches!(upload.status.as_str(), "pending" | "completing") {
        return Ok(HttpResponse::Conflict().body("upload cannot be published"));
    }
    let identities = identities?;
    state.db.release_request_connection().await;
    let mut body = parse_node_publication(&state, &user.id, &request, body, true).await?;
    let _mutation_permit = state.acquire_upload_control(&request, &user.id).await?;
    let requested_parts = std::mem::take(&mut body.parts);
    let upload_mode = upload.mode.clone();
    let ciphertext_length = upload.ciphertext_length;
    let completed_parts = run_publication_decode(&state, &user.id, move || {
        validate_completed_parts(upload_mode, ciphertext_length, requested_parts)
            .map_err(portable_publication_error)
    })
    .await?;
    let decoded = decode_and_verify_node_record(&state, &user, body, &identities).await?;
    validate_record_for_upload(&decoded, &upload)?;
    let (upload, metadata) = if upload.mode == "multipart" {
        // Completing the object changes the bucket, so it needs the current
        // session and the upload claimed against an abort first.
        crate::auth::revalidate_principal(&state, &request).await?;
        let upload = get_upload(&state, &user.id, &upload.id)
            .await?
            .ok_or_else(|| error::ErrorNotFound("upload not found"))?;
        if upload.status == "published" {
            return current_publish_response(&state, &user, &upload.node_id).await;
        }
        if !matches!(upload.status.as_str(), "pending" | "completing") {
            return Ok(HttpResponse::Conflict().body("upload cannot be published"));
        }
        validate_record_for_upload(&decoded, &upload)?;
        let metadata = complete_multipart_object(&state, &user, &upload, &completed_parts).await?;
        (upload, Some(metadata))
    } else {
        // Reading what a single PUT stored changes nothing. The publishing
        // transaction locks the upload and rechecks it with the session, and
        // an object is only ever deleted after its upload left that state.
        let metadata = stored_object_metadata(&state, &user, &upload).await?;
        (upload, metadata)
    };
    let _recursive_permit = state.acquire_recursive_operation(&user.id).await?;
    let published = publish_record_transaction(
        &state,
        &request,
        &user,
        &upload,
        &identities,
        &decoded,
        metadata.as_ref(),
    )
    .await?;

    match published {
        Some(published) => Ok(HttpResponse::Created().json(published)),
        // A repeated request lost the race to its first attempt.
        None => current_publish_response(&state, &user, &upload.node_id).await,
    }
}

pub async fn publish_folders_batch(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Payload,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    require_header_csrf(&state, &request).await?;
    require_configured_vault(&user)?;
    if !is_binary_publication(&request) {
        return Err(error::ErrorUnsupportedMediaType(
            "folder batches require the vault binary publication format",
        ));
    }
    let identities = active_signing_identities(&state, &user).await?;
    state.db.release_request_connection().await;
    let bytes = read_publication_body(&request, body, VAULT_PUBLISH_JSON_LIMIT).await?;
    let _mutation_permit = state.acquire_upload_control(&request, &user.id).await?;
    let publication = run_publication_decode(&state, &user.id, move || {
        vault_wire::decode_folder_batch(bytes).map_err(|failure| (400_u16, failure.to_string()))
    })
    .await?;
    let decoded =
        decode_and_verify_folder_batch(&state, &user, publication.records, &identities).await?;
    let _recursive_permit = state.acquire_recursive_operation(&user.id).await?;
    let folders =
        publish_folder_batch_transaction(&state, &request, &user, &identities, &decoded).await?;

    Ok(HttpResponse::Created().json(FolderBatchResponse { folders }))
}

pub async fn publish_record(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<String>,
    body: web::Payload,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    require_header_csrf(&state, &request).await?;
    let identities = active_signing_identities(&state, &user).await?;
    state.db.release_request_connection().await;
    let body = parse_node_publication(&state, &user.id, &request, body, false).await?;
    let _mutation_permit = state.acquire_upload_control(&request, &user.id).await?;
    let decoded = decode_and_verify_node_record(&state, &user, body, &identities).await?;
    let node_id = path.into_inner();
    if decoded.verified.bootstrap.node_id != node_id {
        return Err(error::ErrorBadRequest("node record targets another node"));
    }

    let _recursive_permit = state.acquire_recursive_operation(&user.id).await?;
    let mut client = state.db.get().await.map_err(crate::db::http_error)?;
    let transaction = client
        .transaction()
        .await
        .map_err(error::ErrorInternalServerError)?;
    let recheck = SessionRecheck::new(&state, &request, &user)?;
    let [_, session, active_identities, file, head, shares, usage] = pipeline(
        &transaction,
        [
            share_topology_lock(&user.id),
            recheck.statement(),
            signing_identities(&user.id),
            statement(
                "
                    SELECT owner_id, parent_id, current_generation_number,
                           current_generation_id, size_bytes, entry_type
                    FROM visible_files AS files
                    WHERE id = $1 AND owner_id = $2 AND e2ee_state = 'encrypted'
                    FOR NO KEY UPDATE
                ",
            )
            .bind(&node_id)
            .bind(&user.id),
            locked_node_head(&node_id, &user.id),
            node_shares(&decoded, &node_id, None, &user.id),
            metadata_usage(&user.id),
        ],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    recheck.confirm(&session)?;
    confirm_signing_identities(&identities, &active_identities)?;
    let Some(file) = file.first() else {
        return Ok(HttpResponse::NotFound().finish());
    };
    let head = head
        .first()
        .ok_or_else(|| error::ErrorInternalServerError("node head is missing"))?;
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
    reject_fenced_share_write(&shares)?;
    validate_owner_wrappers(
        &decoded,
        file.get::<_, Option<String>>("parent_id").as_deref(),
    )?;
    let (committed_share_wrappers, share_sync_required) =
        publication_share_wrappers(&shares, &decoded, &node_id, false)?;
    let mut writes = node_record_writes(
        &user.id,
        &decoded,
        &committed_share_wrappers,
        share_sync_required,
    )?;
    writes.push(statement("UPDATE files SET updated_at = now() WHERE id = $1").bind(&node_id));
    writes.push(metadata_usage(&user.id));
    let written = pipeline_all(&transaction, &writes)
        .await
        .map_err(error::ErrorInternalServerError)?;
    confirm_metadata_allowance(state.config.metadata_quota_bytes, &usage, written.last())?;
    transaction
        .commit()
        .await
        .map_err(error::ErrorInternalServerError)?;

    Ok(HttpResponse::Ok().json(PublishResponse {
        node_id: node_id.clone(),
        generation_number: current_generation_number,
        generation_id: encode_bytes(current_generation_id),
        record_version: decoded.verified.bootstrap.record_version as i64,
        record_hash: encode_bytes(decoded.verified.record_hash),
        share_sync_required,
    }))
}

pub async fn metadata_plans(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Payload,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    require_configured_vault(&user)?;
    require_header_csrf(&state, &request).await?;
    let body =
        parse_json_body::<MetadataPlansRequest>(&request, body, VAULT_CONTROL_JSON_LIMIT).await?;
    if body.node_ids.is_empty() || body.node_ids.len() > MAX_METADATA_PLAN_REQUEST_NODES {
        return Err(error::ErrorBadRequest(
            "metadata plan request must contain between 1 and 100 node ids",
        ));
    }
    let mut unique_ids = HashSet::with_capacity(body.node_ids.len());
    for node_id in &body.node_ids {
        validate_node_id(node_id)?;
        if !unique_ids.insert(node_id.as_str()) {
            return Err(error::ErrorBadRequest(
                "metadata plan request contains duplicate node ids",
            ));
        }
    }

    let page = {
        let _interactive_permit = state.acquire_interactive_operation(&user.id).await?;
        metadata_paging::load_page(&state, &user, &body, MAX_METADATA_PLAN_RESPONSE_BYTES, true)
            .await?
    };
    let metadata_paging::Page {
        owned_rows,
        shared_rows,
        order,
        mut unavailable,
        continuation,
        snapshot,
    } = page;
    let is_whole_request = body.continuation.is_none() && continuation.is_none();
    let payloads = load_metadata_plan_payloads(&state, &user, owned_rows, shared_rows).await?;
    unavailable.extend(payloads.unavailable());
    let MetadataPlanPayloads { plans, failures } = payloads;
    if plans.is_empty() && is_whole_request {
        // With nothing to show, the request is answered like one for its
        // first node alone.
        let failure = failures.into_iter().next().map_or_else(
            || (409, "share material is still synchronizing".to_owned()),
            |(_, failure)| failure,
        );
        return Err(publication_body_error(failure));
    }
    let body = run_metadata_decode(&state, &user.id, move || {
        // Payload queries may group owned/shared work; restore the selected
        // parent-first identity order before the one-pass response writer.
        metadata_paging::encode_page(plans, order, unavailable, continuation, snapshot)
    })
    .await?;
    Ok(HttpResponse::Ok()
        .content_type("application/json")
        .body(body))
}

/// Decodes the selected rows of a metadata page into plans. The
/// metadata-plans route and folder listings share this path, so a plan
/// delivered with a listing is built exactly like a fetched one.
async fn load_metadata_plan_payloads(
    state: &AppState,
    user: &SessionPrincipal,
    owned_rows: Vec<tokio_postgres::Row>,
    shared_rows: Vec<(String, tokio_postgres::Row)>,
) -> Result<MetadataPlanPayloads> {
    let user_id = user.id.clone();
    // The page already has row and byte limits. Run one bounded CPU job for
    // the whole snapshot, retaining each node's own proof and scope checks.
    run_metadata_decode(state, &user.id, move || {
        let mut plans = Vec::with_capacity(owned_rows.len() + shared_rows.len());
        for row in owned_rows {
            let wrappers = row.get("wrapper_cbors");
            plans.push(owned_metadata_plan_from_row(row, wrappers));
        }
        let mut failures = Vec::new();
        let mut verified = VerifiedEnvelopes::new();
        for (node_id, row) in shared_rows {
            // Someone else's share decides whether its rows can be used, so
            // each one succeeds or fails for itself.
            let plan = shared_download_plan_from_row(row, &user_id, &node_id, None, &mut verified)
                .and_then(|plan| {
                    shared_metadata_response(match plan {
                        Some(plan) => SharedDownloadCpuResponse::Plan(Box::new(plan)),
                        None => SharedDownloadCpuResponse::Conflict,
                    })
                });
            match plan {
                Ok(plan) => plans.push(plan),
                Err(failure) => {
                    let failure = portable_publication_error(failure);
                    log::debug!("shared metadata of {node_id} is unavailable: {}", failure.1);
                    failures.push((node_id, failure));
                }
            }
        }
        Ok(MetadataPlanPayloads { plans, failures })
    })
    .await
}

/// The plans of one metadata page, and why shared nodes of it have none.
struct MetadataPlanPayloads {
    plans: Vec<MetadataPlanResponse>,
    failures: Vec<(String, (u16, String))>,
}

impl MetadataPlanPayloads {
    fn unavailable(&self) -> impl Iterator<Item = UnavailableMetadataPlan> {
        self.failures
            .iter()
            .map(|(node_id, (status, _))| UnavailableMetadataPlan {
                node_id: node_id.clone(),
                status: *status,
            })
    }
}

/// Builds the metadata-plans request a browser would send for a listing page:
/// the listed encrypted nodes and their breadcrumbs, without a continuation.
pub(crate) fn listing_metadata_plan_request(
    node_ids: impl IntoIterator<Item = String>,
) -> Option<MetadataPlansRequest> {
    let mut seen = HashSet::new();
    let node_ids: Vec<_> = node_ids
        .into_iter()
        .filter(|node_id| seen.insert(node_id.clone()))
        .take(MAX_METADATA_PLAN_REQUEST_NODES)
        .collect();
    (!node_ids.is_empty()).then_some(MetadataPlansRequest {
        node_ids,
        continuation: None,
        snapshot: None,
        purpose: MetadataPlanPurpose::Listing,
    })
}

/// Loads the first metadata page for a listing so the browser can decrypt its
/// names without a metadata-plans round trip. Authorization is the
/// metadata-plans route's: the same identity, share and trash rules select
/// the rows. Plans are opportunistic: nodes that were revoked or changed since
/// the listing was read are left out, any other failure omits all of them, and
/// the browser fetches what is missing itself. `owned` says whether the listing
/// shows the user's own nodes.
pub(crate) async fn listing_metadata_plans(
    state: &AppState,
    user: &SessionPrincipal,
    request: &MetadataPlansRequest,
    owned: bool,
) -> Option<Vec<MetadataPlanResponse>> {
    let plans: Result<Vec<MetadataPlanResponse>> = async {
        require_configured_vault(user)?;
        let metadata_paging::Page {
            owned_rows,
            shared_rows,
            order,
            mut unavailable,
            ..
        } = metadata_paging::load_page(
            state,
            user,
            request,
            MAX_LISTING_METADATA_PLAN_BYTES,
            owned,
        )
        .await?;
        let payloads = load_metadata_plan_payloads(state, user, owned_rows, shared_rows).await?;
        unavailable.extend(payloads.unavailable());
        metadata_paging::order_plans(payloads.plans, &order, &unavailable)
            .map_err(publication_body_error)
    }
    .await;
    plans.ok()
}

fn owned_metadata_plan_from_row(
    row: tokio_postgres::Row,
    wrapper_cbors: Vec<Vec<u8>>,
) -> MetadataPlanResponse {
    let bootstrap_cbor: Vec<u8> = row.get("bootstrap_cbor");
    MetadataPlanResponse {
        node_id: row.get("id"),
        entry_type: row.get("entry_type"),
        generation_number: row.get("current_generation_number"),
        generation_id: encode_bytes(row.get::<_, Vec<u8>>("current_generation_id")),
        ciphertext_length: row.get("ciphertext_length"),
        crypto_chunk_bytes: row.get("crypto_chunk_bytes"),
        chunk_count: row.get("chunk_count"),
        ciphertext_merkle_root: encode_bytes(
            row.get::<_, Option<Vec<u8>>>("ciphertext_merkle_root")
                .unwrap_or_else(|| sha256(&[]).to_vec()),
        ),
        bootstrap_cbor: encode_bytes(bootstrap_cbor),
        bootstrap_signature: encode_bytes(row.get::<_, Vec<u8>>("bootstrap_signature")),
        encrypted_manifest: encode_bytes(row.get::<_, Vec<u8>>("encrypted_manifest")),
        wrappers: wrapper_cbors.into_iter().map(encode_bytes).collect(),
        signer_key_version: row.get("signer_key_version"),
        signer_ed25519_public_key: encode_bytes(row.get::<_, Vec<u8>>("ed25519_public_key")),
        record_version: row.get("record_version"),
        record_hash: encode_bytes(row.get::<_, Vec<u8>>("record_hash")),
        share: None,
    }
}

pub async fn download_plan(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<String>,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    require_configured_vault(&user)?;
    let node_id = path.into_inner();
    let mut owned =
        load_owned_download_rows(&state, &user.id, std::slice::from_ref(&node_id)).await?;
    let Some((row, wrapper_cbors)) = owned.remove(&node_id) else {
        return shared_download_plan(&state, &user, &node_id).await;
    };
    state.db.release_request_connection().await;
    let download_url = sign_download_urls(&state, &user.id, vec![row.get("object_key")])
        .await?
        .pop()
        .unwrap_or(Ok(None))
        .map_err(error::ErrorBadGateway)?;
    let response = run_metadata_decode(&state, &user.id, move || {
        let response = owned_download_plan_from_row(node_id, row, wrapper_cbors, download_url)
            .map_err(portable_publication_error)?;
        encode_json_response(&response)
    })
    .await?;

    Ok(HttpResponse::Ok()
        .content_type("application/json")
        .body(response))
}

/// Download plans for up to `MAX_DOWNLOAD_PLAN_REQUEST_NODES` nodes, each with
/// exactly the checks, status and body the single route would answer, so one
/// inaccessible node fails only its own entry. The batch takes one admission
/// permit, one storage operation for all URL signatures, and one decode job.
pub async fn download_plans(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Payload,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    require_configured_vault(&user)?;
    require_header_csrf(&state, &request).await?;
    let body =
        parse_json_body::<DownloadPlansRequest>(&request, body, VAULT_CONTROL_JSON_LIMIT).await?;
    if body.node_ids.is_empty() || body.node_ids.len() > MAX_DOWNLOAD_PLAN_REQUEST_NODES {
        return Err(error::ErrorBadRequest(
            "download plan request must contain between 1 and 100 node ids",
        ));
    }
    let mut unique_ids = HashSet::with_capacity(body.node_ids.len());
    for node_id in &body.node_ids {
        validate_node_id(node_id)?;
        if !unique_ids.insert(node_id.as_str()) {
            return Err(error::ErrorBadRequest(
                "download plan request contains duplicate node ids",
            ));
        }
    }

    let (mut owned, mut shared) = {
        let _interactive_permit = state.acquire_interactive_operation(&user.id).await?;
        let owned = load_owned_download_rows(&state, &user.id, &body.node_ids).await?;
        let unowned = body
            .node_ids
            .iter()
            .filter(|node_id| !owned.contains_key(*node_id))
            .cloned()
            .collect::<Vec<_>>();
        let shared = if unowned.is_empty() {
            HashMap::new()
        } else {
            // As for a single shared plan, the statement is its own transaction:
            // the rows own the consistent snapshot and the share locks end with it.
            state
                .db
                .query(
                    &metadata_paging::SHARED_PAYLOAD_BATCH_QUERY,
                    &[&unowned, &user.id],
                )
                .await
                .map_err(crate::db::http_error)?
                .into_iter()
                .map(|row| (row.get::<_, String>("requested_node_id"), row))
                .collect::<HashMap<_, _>>()
        };
        state.db.release_request_connection().await;
        (owned, shared)
    };
    let sources = body
        .node_ids
        .into_iter()
        .map(|node_id| {
            let source = if let Some((row, wrapper_cbors)) = owned.remove(&node_id) {
                DownloadPlanSource::Owned(row, wrapper_cbors)
            } else if let Some(row) = shared.remove(&node_id) {
                DownloadPlanSource::Shared(row)
            } else {
                DownloadPlanSource::NotFound
            };
            (node_id, source)
        })
        .collect::<Vec<_>>();
    let object_keys = sources
        .iter()
        .map(|(_, source)| match source {
            DownloadPlanSource::Owned(row, _) | DownloadPlanSource::Shared(row) => {
                row.get("object_key")
            }
            DownloadPlanSource::NotFound => None,
        })
        .collect();
    let download_urls = sign_download_urls(&state, &user.id, object_keys)
        .await?
        .into_iter()
        .map(|url| {
            url.map_err(|failure| portable_publication_error(error::ErrorBadGateway(failure)))
        })
        .collect::<Vec<_>>();
    let user_id = user.id.clone();
    let response = run_metadata_decode(&state, &user.id, move || {
        encode_download_plan_results(sources, download_urls, &user_id)
    })
    .await?;

    Ok(HttpResponse::Ok()
        .content_type("application/json")
        .body(response))
}

enum DownloadPlanSource {
    Owned(tokio_postgres::Row, Vec<Vec<u8>>),
    Shared(tokio_postgres::Row),
    NotFound,
}

fn encode_download_plan_results(
    sources: Vec<(String, DownloadPlanSource)>,
    download_urls: Vec<std::result::Result<Option<String>, (u16, String)>>,
    user_id: &str,
) -> std::result::Result<Bytes, (u16, String)> {
    let mut body = br#"{"results":["#.to_vec();
    let mut verified = VerifiedEnvelopes::new();
    for (index, ((node_id, source), download_url)) in
        sources.into_iter().zip(download_urls).enumerate()
    {
        let plan = download_url.and_then(|download_url| match source {
            DownloadPlanSource::Owned(row, wrapper_cbors) => {
                owned_download_plan_from_row(node_id.clone(), row, wrapper_cbors, download_url)
                    .map(Some)
                    .map_err(portable_publication_error)
            }
            DownloadPlanSource::Shared(row) => {
                match shared_download_plan_from_row(
                    row,
                    user_id,
                    &node_id,
                    download_url,
                    &mut verified,
                )
                .map_err(portable_publication_error)?
                {
                    Some(plan) => Ok(Some(plan)),
                    None => Err((409, "share material is still synchronizing".to_owned())),
                }
            }
            DownloadPlanSource::NotFound => Ok(None),
        });
        let result = match plan {
            Ok(Some(plan)) => DownloadPlanResult {
                node_id: node_id.clone(),
                status: 200,
                plan: Some(plan),
                error: None,
            },
            Ok(None) => DownloadPlanResult {
                node_id: node_id.clone(),
                status: 404,
                plan: None,
                error: None,
            },
            Err((status, message)) => DownloadPlanResult {
                node_id: node_id.clone(),
                status,
                plan: None,
                error: Some(message),
            },
        };
        let mut encoded =
            serde_json::to_vec(&result).map_err(|failure| (500, failure.to_string()))?;
        // Leave room for the closing bytes; an oversized plan is answered on
        // its own by the single route instead.
        if body.len() + encoded.len() + 3 > MAX_DOWNLOAD_PLAN_RESPONSE_BYTES {
            encoded = serde_json::to_vec(&DownloadPlanResult {
                node_id,
                status: 413,
                plan: None,
                error: Some("download plan batch is too large; request this node alone".into()),
            })
            .map_err(|failure| (500, failure.to_string()))?;
        }
        if index > 0 {
            body.push(b',');
        }
        body.extend_from_slice(&encoded);
    }
    body.extend_from_slice(b"]}");
    Ok(Bytes::from(body))
}

/// Loads the owned, active, encrypted nodes among `node_ids` with the wrappers
/// of their current record, keyed by node id.
async fn load_owned_download_rows(
    state: &AppState,
    owner_id: &str,
    node_ids: &[String],
) -> Result<HashMap<String, (tokio_postgres::Row, Vec<Vec<u8>>)>> {
    let rows = state
        .db
        .query(OWNED_DOWNLOAD_PLANS_QUERY, &[&node_ids, &owner_id])
        .await
        .map_err(crate::db::http_error)?;
    Ok(rows
        .into_iter()
        .map(|row| {
            let wrappers = row.get("wrapper_cbors");
            (row.get("id"), (row, wrappers))
        })
        .collect())
}

/// Signs every object of a request inside one signing permit. Presigning is
/// local work, so a batch must not take one per-user queue slot per node.
async fn sign_download_urls(
    state: &AppState,
    user_id: &str,
    object_keys: Vec<Option<String>>,
) -> Result<Vec<std::result::Result<Option<String>, crate::storage::StorageError>>> {
    if object_keys.iter().all(Option::is_none) {
        return Ok(object_keys.into_iter().map(|_| Ok(None)).collect());
    }
    let storage = &state.storage;
    Ok(state
        .url_signing
        .run(user_id, async move {
            let mut urls = Vec::with_capacity(object_keys.len());
            for object_key in object_keys {
                urls.push(match object_key {
                    Some(object_key) => {
                        storage
                            .download_url(&object_key, "aeralyth-ciphertext.bin")
                            .await
                    }
                    None => Ok(None),
                });
            }
            urls
        })
        .await?)
}

fn owned_download_plan_from_row(
    node_id: String,
    row: tokio_postgres::Row,
    wrapper_cbors: Vec<Vec<u8>>,
    download_url: Option<String>,
) -> Result<DownloadPlanResponse> {
    let bootstrap_cbor: Vec<u8> = row.get("bootstrap_cbor");
    let bootstrap = decode_bootstrap(&bootstrap_cbor).map_err(error::ErrorInternalServerError)?;
    Ok(DownloadPlanResponse {
        node_id,
        entry_type: row.get("entry_type"),
        generation_number: row.get("current_generation_number"),
        generation_id: encode_bytes(row.get::<_, Vec<u8>>("current_generation_id")),
        ciphertext_length: row.get::<_, Option<i64>>("ciphertext_length").unwrap_or(0),
        crypto_chunk_bytes: row
            .get::<_, Option<i32>>("crypto_chunk_bytes")
            .unwrap_or(CRYPTO_CHUNK_BYTES as i32),
        chunk_count: row.get::<_, Option<i32>>("chunk_count").unwrap_or(0),
        ciphertext_merkle_root: encode_bytes(
            row.get::<_, Option<Vec<u8>>>("ciphertext_merkle_root")
                .unwrap_or_else(|| bootstrap.ciphertext_merkle_root.to_vec()),
        ),
        download_url,
        bootstrap_cbor: encode_bytes(bootstrap_cbor),
        bootstrap_signature: encode_bytes(row.get::<_, Vec<u8>>("bootstrap_signature")),
        encrypted_manifest: encode_bytes(row.get::<_, Vec<u8>>("encrypted_manifest")),
        wrappers: wrapper_cbors.into_iter().map(encode_bytes).collect(),
        signer_key_version: row.get("signer_key_version"),
        signer_ed25519_public_key: encode_bytes(row.get::<_, Vec<u8>>("ed25519_public_key")),
        record_version: row.get("record_version"),
        record_hash: encode_bytes(row.get::<_, Vec<u8>>("record_hash")),
        share: None,
    })
}

pub async fn abort_upload(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<String>,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    require_header_csrf(&state, &request).await?;
    let _upload_permit = state
        .upload_control_limiter
        .try_acquire(&user.id)
        .map_err(|()| LoadShedError::too_many_requests("upload control capacity is full"))?;
    let Some(upload) = get_upload(&state, &user.id, &path.into_inner()).await? else {
        return Ok(HttpResponse::NoContent().finish());
    };
    if upload.status == "published" {
        return Ok(HttpResponse::Conflict().body("published uploads cannot be aborted"));
    }
    abort_vault_upload_row(&state, &user.id, &upload.id).await?;

    Ok(HttpResponse::Accepted().finish())
}

/// Aborts unpublished uploads and schedules their staged objects for deletion.
/// A single object may still be written until its signed PUT expires.
const ABORT_VAULT_UPLOADS_QUERY: &str = "
    WITH transitioned AS (
      UPDATE vault_uploads
      SET status = 'aborted', expires_at = now()
      WHERE id = ANY($1::text[])
        AND owner_id = $2
        AND status IN ('initializing', 'pending', 'completing', 'aborting')
      RETURNING object_key, multipart_upload_id, upload_mode, write_expires_at
    )
    INSERT INTO storage_deletion_jobs (
      object_key,
      multipart_upload_id,
      available_at
    )
    SELECT
      object_key,
      multipart_upload_id,
      CASE
        WHEN upload_mode = 'single'
          THEN GREATEST(COALESCE(write_expires_at, now()), now())
        ELSE now()
      END
    FROM transitioned
    WHERE object_key IS NOT NULL
    ON CONFLICT (object_key) DO UPDATE SET
      multipart_upload_id = COALESCE(
        EXCLUDED.multipart_upload_id,
        storage_deletion_jobs.multipart_upload_id
      ),
      available_at = GREATEST(
        storage_deletion_jobs.available_at,
        EXCLUDED.available_at
      )
";

async fn abort_vault_upload_row(state: &AppState, owner_id: &str, upload_id: &str) -> Result<()> {
    state
        .db
        .execute(
            ABORT_VAULT_UPLOADS_QUERY,
            &[&[upload_id].as_slice(), &owner_id],
        )
        .await
        .map_err(crate::db::http_error)?;
    Ok(())
}

pub async fn share_plan(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<String>,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    require_configured_vault(&user)?;
    let _recursive_permit = state.acquire_recursive_operation(&user.id).await?;
    let node_id = path.into_inner();
    validate_node_id(&node_id)?;
    let mut client = state.db.get().await.map_err(crate::db::http_error)?;
    let transaction = client
        .build_transaction()
        .isolation_level(IsolationLevel::RepeatableRead)
        .read_only(true)
        .start()
        .await
        .map_err(error::ErrorInternalServerError)?;
    let snapshot = subtree_snapshot(&transaction, &node_id, &user.id).await?;
    transaction
        .commit()
        .await
        .map_err(error::ErrorInternalServerError)?;
    drop(client);
    drop(_recursive_permit);
    let response = run_publication_decode(&state, &user.id, move || {
        encode_json_response(&SharePreparationResponse {
            nodes: snapshot.into_iter().map(snapshot_response).collect(),
        })
    })
    .await?;

    Ok(HttpResponse::Ok()
        .content_type("application/json")
        .body(response))
}

pub async fn share_contexts(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<String>,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    require_configured_vault(&user)?;
    let _recursive_permit = state.acquire_interactive_operation(&user.id).await?;
    let node_id = path.into_inner();
    validate_node_id(&node_id)?;
    let rows = state
        .db
        .query(
            "
                WITH RECURSIVE ancestors AS (
                  SELECT id, parent_id, ARRAY[id]::text[] AS visited_ids,
                         0::integer AS depth FROM visible_files AS files
                  WHERE id = $1 AND owner_id = $2 AND e2ee_state = 'encrypted'
                  UNION ALL
                  SELECT parent.id, parent.parent_id,
                         child.visited_ids || parent.id, child.depth + 1
                  FROM visible_files AS parent
                  INNER JOIN ancestors AS child ON child.parent_id = parent.id
                  WHERE parent.owner_id = $2 AND parent.e2ee_state = 'encrypted'
                    AND child.depth < 100
                    AND NOT parent.id = ANY(child.visited_ids)
                )
                SELECT shares.id, shares.active_epoch, shares.root_node_id,
                       owner_keys.wrapper_id, owner_keys.root_ciphertext
                FROM vault_shares AS shares
                INNER JOIN ancestors ON ancestors.id = shares.root_node_id
                INNER JOIN vault_share_owner_keys AS owner_keys
                  ON owner_keys.share_id = shares.id
                 AND owner_keys.epoch = shares.active_epoch
                WHERE shares.owner_id = $2 AND shares.status = 'active'
                  AND shares.publication_fenced = FALSE
                ORDER BY shares.id
            ",
            &[&node_id, &user.id],
        )
        .await
        .map_err(crate::db::http_error)?;
    let contexts = rows
        .into_iter()
        .map(|row| ActiveShareContextResponse {
            share_id: row.get("id"),
            epoch: row.get("active_epoch"),
            root_node_id: row.get("root_node_id"),
            wrapper_id: encode_bytes(row.get::<_, Vec<u8>>("wrapper_id")),
            ciphertext: encode_bytes(row.get::<_, Vec<u8>>("root_ciphertext")),
        })
        .collect::<Vec<_>>();

    Ok(HttpResponse::Ok().json(contexts))
}

const SHARE_SYNC_JOBS_QUERY: &str = "
    SELECT jobs.node_id, files.entry_type,
           files.current_generation_number,
           files.current_generation_id,
           heads.record_version, heads.record_hash
    FROM vault_share_sync_jobs AS jobs
    INNER JOIN visible_files AS files ON files.id = jobs.node_id
    INNER JOIN vault_node_heads AS heads
      ON heads.node_id = jobs.node_id
     AND heads.record_version = jobs.record_version
    WHERE jobs.owner_id = $1
      AND files.owner_id = $1
      AND files.e2ee_state = 'encrypted'
      AND files.state = 'active'
    ORDER BY jobs.updated_at, jobs.node_id
    LIMIT 32
";

pub async fn share_sync_jobs(
    state: web::Data<AppState>,
    request: HttpRequest,
) -> Result<HttpResponse> {
    let principal = require_principal(&state, &request).await?;
    let client = state.db.get().await.map_err(crate::db::http_error)?;
    let [jobs, unbound] = pipeline(
        &client,
        [
            statement(SHARE_SYNC_JOBS_QUERY).bind(&principal.id),
            statement(share_keys::UNBOUND_SHARE_KEYS_EXIST_QUERY).bind(&principal.id),
        ],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    drop(client);
    let unbound_share_keys = unbound.first().is_some_and(|row| row.get("unbound"));
    let jobs = jobs
        .rows
        .into_iter()
        .map(|row| ShareSyncJobResponse {
            node_id: row.get("node_id"),
            entry_type: row.get("entry_type"),
            generation_number: row.get("current_generation_number"),
            generation_id: encode_bytes(row.get::<_, Vec<u8>>("current_generation_id")),
            record_version: row.get("record_version"),
            record_hash: encode_bytes(row.get::<_, Vec<u8>>("record_hash")),
        })
        .collect();
    Ok(HttpResponse::Ok().json(ShareSyncJobsResponse {
        jobs,
        unbound_share_keys,
    }))
}

pub async fn publish_share_directory(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<String>,
    body: web::Payload,
) -> Result<HttpResponse> {
    let principal = require_principal(&state, &request).await?;
    require_header_csrf(&state, &request).await?;
    state.db.release_request_connection().await;
    let body = parse_share_directory_publication(&state, &principal.id, &request, body).await?;
    let _mutation_permit = state
        .acquire_upload_control(&request, &principal.id)
        .await?;
    let node_id = path.into_inner();
    validate_node_id(&node_id)?;
    let _recursive_permit = state.acquire_recursive_operation(&principal.id).await?;
    crate::auth::revalidate_principal(&state, &request).await?;
    let mut client = state.db.get().await.map_err(crate::db::http_error)?;
    let transaction = client
        .transaction()
        .await
        .map_err(error::ErrorInternalServerError)?;
    lock_share_topology(&transaction, &principal.id).await?;
    let job = query_opt_cached(
        &transaction,
        "
                SELECT jobs.record_version, files.entry_type,
                       files.current_generation_number,
                       files.current_generation_id,
                       heads.record_hash, records.signer_key_version,
                       identity.ed25519_public_key
                FROM vault_share_sync_jobs AS jobs
                INNER JOIN visible_files AS files ON files.id = jobs.node_id
                INNER JOIN vault_node_heads AS heads
                  ON heads.node_id = jobs.node_id
                 AND heads.record_version = jobs.record_version
                INNER JOIN vault_node_records AS records
                  ON records.node_id = heads.node_id
                 AND records.record_version = heads.record_version
                INNER JOIN vault_identity_keys AS identity
                  ON identity.user_id = records.owner_id
                 AND identity.key_version = records.signer_key_version
                WHERE jobs.node_id = $1 AND jobs.owner_id = $2
                  AND files.owner_id = $2
                FOR UPDATE OF jobs
            ",
        &[&node_id, &principal.id],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    let Some(job) = job else {
        return Ok(HttpResponse::NoContent().finish());
    };
    let shares = query_cached(
        &transaction,
        "
                WITH RECURSIVE ancestors AS (
                  SELECT id, parent_id, ARRAY[id]::text[] AS visited_ids,
                         0::integer AS depth FROM visible_files AS files
                  WHERE id = $1 AND owner_id = $2
                  UNION ALL
                  SELECT parent.id, parent.parent_id,
                         child.visited_ids || parent.id, child.depth + 1
                  FROM visible_files AS parent
                  INNER JOIN ancestors AS child ON child.parent_id = parent.id
                  WHERE parent.owner_id = $2
                    AND child.depth < 100
                    AND NOT parent.id = ANY(child.visited_ids)
                )
                SELECT shares.id, shares.active_epoch
                FROM vault_shares AS shares
                INNER JOIN ancestors ON ancestors.id = shares.root_node_id
                WHERE shares.owner_id = $2 AND shares.status = 'active'
                  AND shares.publication_fenced = FALSE
                ORDER BY shares.id
                FOR SHARE OF shares
            ",
        &[&node_id, &principal.id],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    if shares.is_empty() {
        if body.directory_cbor.is_some()
            || body.directory_signature.is_some()
            || !body.wrappers.is_empty()
        {
            return Err(error::ErrorConflict(
                "active shares changed; refresh the share directory",
            ));
        }
        execute_cached(
            &transaction,
            "DELETE FROM vault_share_sync_jobs WHERE node_id = $1 AND owner_id = $2",
            &[&node_id, &principal.id],
        )
        .await
        .map_err(error::ErrorInternalServerError)?;
        transaction
            .commit()
            .await
            .map_err(error::ErrorInternalServerError)?;
        return Ok(HttpResponse::NoContent().finish());
    }

    let directory_cbor = body
        .directory_cbor
        .ok_or_else(|| error::ErrorBadRequest("share directory is required"))?;
    let directory_signature = body
        .directory_signature
        .ok_or_else(|| error::ErrorBadRequest("share directory signature is required"))?;
    let validation_snapshot = ShareDirectorySnapshot {
        record_version: job.get("record_version"),
        entry_type: job.get("entry_type"),
        generation_number: job.get("current_generation_number"),
        generation_id: job.get("current_generation_id"),
        record_hash: job.get("record_hash"),
        signer_key_version: job.get("signer_key_version"),
        signer_public_key: job.get("ed25519_public_key"),
        shares: shares
            .into_iter()
            .map(|share| (share.get("id"), share.get("active_epoch")))
            .collect(),
    };
    let include_generation = validation_snapshot.entry_type == "file";
    let expected_count = validation_snapshot
        .shares
        .len()
        .checked_mul(if include_generation { 2 } else { 1 })
        .ok_or_else(|| error::ErrorBadRequest("share wrapper count is invalid"))?;
    if body.wrappers.len() != expected_count || body.wrappers.len() > MAX_SHARE_WRAPPERS {
        return Err(error::ErrorConflict(
            "active shares changed; refresh the share directory",
        ));
    }
    transaction
        .commit()
        .await
        .map_err(error::ErrorInternalServerError)?;
    drop(client);
    drop(_recursive_permit);
    let validation_node_id = node_id.clone();
    let (validation_snapshot, directory_cbor, directory_signature, material, commitment) = state
        .vault_validation
        .run(&principal.id, move || {
            let mut expected = HashSet::with_capacity(expected_count);
            for (share_id, epoch) in &validation_snapshot.shares {
                expected.insert((share_id.clone(), *epoch, 4_u64, None));
                if include_generation {
                    expected.insert((
                        share_id.clone(),
                        *epoch,
                        3_u64,
                        Some(validation_snapshot.generation_id.clone()),
                    ));
                }
            }
            let directory = decode_share_directory(&directory_cbor)
                .map_err(|failure| (false, failure.to_string()))?;
            if directory.format_version != SHARE_DIRECTORY_VERSION
                || directory.node_id != validation_node_id
                || i64::try_from(directory.record_version).ok()
                    != Some(validation_snapshot.record_version)
                || directory.record_hash.as_slice() != validation_snapshot.record_hash
                || i64::try_from(directory.generation_number).ok()
                    != Some(validation_snapshot.generation_number)
                || directory.generation_id.as_slice() != validation_snapshot.generation_id
                || i64::try_from(directory.signer_key_version).ok()
                    != Some(validation_snapshot.signer_key_version)
            {
                return Err((
                    true,
                    "share directory targets a stale node record".to_owned(),
                ));
            }
            verify_ed25519_signature(
                &directory_cbor,
                &directory_signature,
                &validation_snapshot.signer_public_key,
            )
            .map_err(|failure| (false, failure.to_string()))?;

            let mut actual = HashSet::with_capacity(expected_count);
            let mut material = Vec::with_capacity(expected_count);
            for canonical in body.wrappers {
                let wrapper = decode_wrapper_material(canonical)
                    .map_err(|failure| (false, failure.to_string()))?;
                let record = &wrapper.record;
                if !matches!(record.kind, 3 | 4)
                    || identifier(&record.node_id) != validation_node_id
                    || i64::try_from(record.record_version).ok()
                        != Some(validation_snapshot.record_version)
                {
                    return Err((
                        false,
                        "share wrapper targets another node record".to_owned(),
                    ));
                }
                let share_id = record
                    .share_id
                    .as_ref()
                    .map(identifier)
                    .unwrap_or_default()
                    .to_owned();
                let epoch = i64::try_from(record.epoch.unwrap_or_default())
                    .map_err(|_| (false, "share epoch is invalid".to_owned()))?;
                let wrapper_generation_id = record.generation_id.map(Vec::from);
                if !actual.insert((share_id, epoch, record.kind, wrapper_generation_id)) {
                    return Err((false, "share wrapper is duplicated".to_owned()));
                }
                material.push(wrapper);
            }
            if actual != expected {
                return Err((
                    true,
                    "active shares changed; refresh the share directory".to_owned(),
                ));
            }
            let hashes = material.iter().map(|value| value.hash).collect::<Vec<_>>();
            let commitment =
                wrapper_set_commitment(&hashes).map_err(|failure| (false, failure.to_string()))?;
            if directory.wrapper_set_root != commitment.root
                || i32::try_from(directory.wrapper_count).ok() != Some(commitment.count)
            {
                return Err((
                    false,
                    "share directory commitment does not match its wrappers".to_owned(),
                ));
            }
            Ok((
                validation_snapshot,
                directory_cbor,
                directory_signature,
                material,
                commitment,
            ))
        })
        .await
        .map_err(vault_validation_error)?
        .map_err(publication_validation_error)?;
    let _recursive_permit = state.acquire_recursive_operation(&principal.id).await?;
    crate::auth::revalidate_principal(&state, &request).await?;
    let mut client = state.db.get().await.map_err(crate::db::http_error)?;
    let transaction = client
        .transaction()
        .await
        .map_err(error::ErrorInternalServerError)?;
    let [_, usage] = pipeline(
        &transaction,
        [
            share_topology_lock(&principal.id),
            metadata_usage(&principal.id),
        ],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    let current_snapshot =
        load_share_directory_snapshot(&transaction, &node_id, &principal.id, true).await?;
    let Some(current_snapshot) = current_snapshot else {
        return Ok(HttpResponse::NoContent().finish());
    };
    if current_snapshot != validation_snapshot {
        return Err(error::ErrorConflict(
            "active shares changed; refresh the share directory",
        ));
    }
    let directory_cbor_bytes: &[u8] = directory_cbor.as_ref();
    let directory_signature_bytes: &[u8] = directory_signature.as_ref();
    execute_cached(
        &transaction,
        "
                DELETE FROM vault_share_wrappers AS wrappers
                USING vault_shares AS shares
                WHERE wrappers.share_id = shares.id
                  AND shares.owner_id = $1
                  AND wrappers.node_id = $2
            ",
        &[&principal.id, &node_id],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    insert_share_wrappers(
        &transaction,
        material.iter(),
        Some((&commitment, "directory")),
    )
    .await?;
    execute_cached(
        &transaction,
        "
                INSERT INTO vault_share_wrapper_directories (
                  node_id, record_version, owner_id, signer_key_version,
                  canonical_cbor, signature, wrapper_set_root, wrapper_count
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                ON CONFLICT (node_id, record_version) DO UPDATE SET
                  canonical_cbor = EXCLUDED.canonical_cbor,
                  signature = EXCLUDED.signature,
                  wrapper_set_root = EXCLUDED.wrapper_set_root,
                  wrapper_count = EXCLUDED.wrapper_count
            ",
        &[
            &node_id,
            &validation_snapshot.record_version,
            &principal.id,
            &validation_snapshot.signer_key_version,
            &directory_cbor_bytes,
            &directory_signature_bytes,
            &commitment.root.as_slice(),
            &commitment.count,
        ],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    let [_, written] = pipeline(
        &transaction,
        [
            statement("DELETE FROM vault_share_sync_jobs WHERE node_id = $1 AND owner_id = $2")
                .bind(&node_id)
                .bind(&principal.id),
            metadata_usage(&principal.id),
        ],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    confirm_metadata_allowance(state.config.metadata_quota_bytes, &usage, Some(&written))?;
    transaction
        .commit()
        .await
        .map_err(error::ErrorInternalServerError)?;
    Ok(HttpResponse::NoContent().finish())
}

pub async fn create_share(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Payload,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    require_header_csrf(&state, &request).await?;
    state.db.release_request_connection().await;
    let mut body = parse_create_share_publication(&state, &user.id, &request, body).await?;
    let _mutation_permit = state.acquire_upload_control(&request, &user.id).await?;
    validate_prefixed_id(&body.share_id, "shr_", "share id")?;
    validate_node_id(&body.root_node_id)?;
    if body.recipient_id == user.id {
        return Err(error::ErrorBadRequest(
            "a vault cannot be shared with its owner",
        ));
    }
    let recipient_key_version = i64::try_from(body.recipient_key_version)
        .map_err(|_| error::ErrorBadRequest("recipient key version is invalid"))?;
    let owner_epoch_key = validate_owner_epoch_key(&body.owner_epoch_key)?;
    let trusted = state
        .db
        .query_opt(
            "
                SELECT 1
                FROM vault_identity_trust AS trust
                INNER JOIN vault_identity_keys AS identity
                  ON identity.user_id = trust.peer_user_id
                 AND identity.key_version = trust.peer_key_version
                 AND identity.fingerprint_sha256 = trust.fingerprint_sha256
                 AND identity.status = 'active'
                WHERE trust.user_id = $1 AND trust.peer_user_id = $2
                  AND trust.peer_key_version = $3 AND trust.status = 'accepted'
            ",
            &[&user.id, &body.recipient_id, &recipient_key_version],
        )
        .await
        .map_err(crate::db::http_error)?;
    if trusted.is_none() {
        return Err(error::ErrorPreconditionFailed(
            "confirm the recipient identity fingerprint before sharing",
        ));
    }

    let sender_identity = active_identity(&state, &user.id).await?;
    state.db.release_request_connection().await;
    let wrapper_input = std::mem::take(&mut body.wrappers);
    let envelope_input = std::mem::take(&mut body.envelopes);
    let validation_share_id = body.share_id.clone();
    let sender_public_key = sender_identity.ed25519_public_key.clone();
    let (wrappers, envelopes) = state
        .vault_validation
        .run(&user.id, move || {
            let wrappers = decode_share_wrappers(wrapper_input, &validation_share_id, 1)
                .map_err(|failure| failure.to_string())?;
            let envelopes = decode_share_envelopes(envelope_input, &sender_public_key)
                .map_err(|failure| failure.to_string())?;
            Ok::<_, String>((wrappers, envelopes))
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
    let validation_share_id = body.share_id.clone();
    let validation_sender_id = user.id.clone();
    let validation_recipient_id = body.recipient_id.clone();
    let validation_root_node_id = body.root_node_id.clone();
    let (wrappers, envelopes, wrapper_commitment, share_hash, snapshot) = state
        .vault_validation
        .run(&user.id, move || {
            let wrapper_commitment = validate_share_material(
                &wrappers,
                &envelopes,
                &snapshot,
                &validation_share_id,
                1,
                &validation_sender_id,
                sender_identity.key_version,
                &validation_recipient_id,
                recipient_key_version,
                &validation_root_node_id,
                1,
                None,
            )
            .map_err(|failure| failure.to_string())?;
            let snapshot_hash = snapshot_hash(&snapshot);
            let share_hash = share_record_hash(&snapshot_hash, &wrapper_commitment, &envelopes, 1);
            Ok::<_, String>((
                wrappers,
                envelopes,
                wrapper_commitment,
                share_hash,
                snapshot,
            ))
        })
        .await
        .map_err(vault_validation_error)?
        .map_err(error::ErrorBadRequest)?;
    let _recursive_permit = state.acquire_recursive_operation(&user.id).await?;
    crate::auth::revalidate_principal(&state, &request).await?;
    let mut client = state.db.get().await.map_err(crate::db::http_error)?;
    // Every statement sees what is there after the lock. One snapshot for the
    // whole transaction would be older than the lock: it missed an item that
    // was published while this waited, and any change of the item's row in that
    // time, such as its timestamp, refused the share.
    let transaction = client.transaction().await.map_err(share_write_error)?;
    lock_share_topology(&transaction, &user.id).await?;
    let root = query_opt_cached(
        &transaction,
        "
                SELECT entry_type,
                       EXISTS (
                         SELECT 1
                         FROM vault_shares AS shares
                         INNER JOIN vault_share_recipients AS recipients
                           ON recipients.share_id = shares.id
                          AND recipients.recipient_id = $3
                          AND recipients.status = 'active'
                         WHERE shares.owner_id = $2 AND shares.root_node_id = $1
                           AND shares.kind = 'recipient'
                           AND shares.status IN ('active', 'rotating')
                       ) AS already_shared
                FROM visible_files AS files
                WHERE id = $1 AND owner_id = $2
                  AND e2ee_state = 'encrypted' AND state = 'active'
                FOR UPDATE
            ",
        &[&body.root_node_id, &user.id, &body.recipient_id],
    )
    .await
    .map_err(share_write_error)?;
    let Some(root) = root else {
        return Ok(HttpResponse::NotFound().body("encrypted share root not found"));
    };
    if root.get::<_, bool>("already_shared") {
        return Ok(HttpResponse::Conflict().body("This item is already shared with that person."));
    }
    let counts_toward_shared = root.get::<_, String>("entry_type") == "file";
    let current_snapshot = subtree_snapshot(&transaction, &body.root_node_id, &user.id).await?;
    if current_snapshot != snapshot {
        return Err(error::ErrorConflict(
            "shared subtree changed; regenerate the share material",
        ));
    }
    execute_cached(
        &transaction,
        "
                INSERT INTO vault_shares (
                  id, owner_id, root_node_id, active_epoch, status,
                  record_version, record_hash
                )
                VALUES ($1, $2, $3, 1, 'active', 1, $4)
            ",
        &[
            &body.share_id,
            &user.id,
            &body.root_node_id,
            &share_hash.as_slice(),
        ],
    )
    .await
    .map_err(share_write_error)?;
    execute_cached(&transaction, "INSERT INTO vault_share_epochs (share_id, epoch, status, protocol_version, wrapper_set_root, wrapper_count, published_at) VALUES ($1, 1, 'published', $2, $3, $4, now())",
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
    execute_cached(
        &transaction,
        "
                INSERT INTO vault_share_recipients (
                  share_id, recipient_id, recipient_key_version, status
                ) VALUES ($1, $2, $3, 'active')
            ",
        &[&body.share_id, &body.recipient_id, &recipient_key_version],
    )
    .await
    .map_err(share_write_error)?;
    insert_share_wrappers(
        &transaction,
        wrappers.iter(),
        Some((&wrapper_commitment, "epoch")),
    )
    .await?;
    insert_share_envelopes(&transaction, &envelopes).await?;
    execute_cached(
        &transaction,
        "
                INSERT INTO file_shares (
                  id, file_id, owner_id, recipient_id, counts_toward_shared
                )
                VALUES (gen_random_uuid()::text, $1, $2, $3, $4)
                ON CONFLICT (file_id, recipient_id) DO NOTHING
            ",
        &[
            &body.root_node_id,
            &user.id,
            &body.recipient_id,
            &counts_toward_shared,
        ],
    )
    .await
    .map_err(share_write_error)?;
    confirm_new_share_allowance(&transaction, state.config.metadata_quota_bytes, &user.id).await?;
    transaction.commit().await.map_err(share_write_error)?;

    Ok(HttpResponse::Created().json(ShareMutationResponse {
        share_id: body.share_id.clone(),
        active_epoch: 1,
        record_hash: encode_bytes(share_hash),
        limitation: "Revocation prevents future access only; it cannot erase keys or plaintext already obtained by a recipient.",
    }))
}

pub async fn list_shares(
    state: web::Data<AppState>,
    request: HttpRequest,
    query: web::Query<OwnedSharesQuery>,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    require_configured_vault(&user)?;
    let root_node_id = query
        .root_node_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned);
    let cursor = decode_cursor::<OwnedSharesCursor>(query.cursor.as_deref())?;
    if cursor.as_ref().is_some_and(|cursor| {
        cursor.scope != "owned-vault-shares" || cursor.root_node_id != root_node_id
    }) {
        return Err(error::ErrorBadRequest(
            "pagination cursor does not match vault share list",
        ));
    }
    let cursor_created_at = cursor.as_ref().map(|cursor| cursor.created_at.clone());
    let cursor_id = cursor.as_ref().map(|cursor| cursor.id.clone());
    let limit = row_limit(VAULT_SHARE_PAGE_SIZE)?;
    let rows = state
        .db
        .query(
            "
                WITH share_page AS MATERIALIZED (
                  SELECT shares.id, shares.root_node_id, shares.active_epoch,
                         shares.pending_epoch, shares.status, shares.created_at,
                         shares.created_at AS cursor_created_at
                  FROM vault_shares AS shares
                  WHERE shares.owner_id = $1
                    AND shares.kind = 'recipient'
                    AND shares.status IN ('active', 'rotating')
                    AND ($2::text IS NULL OR shares.root_node_id = $2)
                    AND (
                      $3::text IS NULL
                      OR shares.created_at > $3::text::timestamptz
                      OR (shares.created_at = $3::text::timestamptz AND shares.id > $4)
                    )
                  ORDER BY shares.created_at, shares.id
                  LIMIT $5
                )
                SELECT share_page.id, share_page.root_node_id,
                       share_page.active_epoch, share_page.pending_epoch,
                       share_page.status, share_page.cursor_created_at,
                       recipients.recipient_id,
                       recipients.recipient_key_version, users.username,
                       pending.recipient_id AS pending_revoked_recipient_id
                FROM share_page
                LEFT JOIN vault_share_recipients AS recipients
                  ON recipients.share_id = share_page.id AND recipients.status = 'active'
                LEFT JOIN users ON users.id = recipients.recipient_id
                LEFT JOIN vault_share_pending_revocations AS pending
                  ON pending.share_id = share_page.id
                 AND pending.pending_epoch = share_page.pending_epoch
                ORDER BY share_page.created_at, share_page.id,
                         recipients.joined_at, recipients.recipient_id
            ",
            &[
                &user.id,
                &root_node_id,
                &cursor_created_at,
                &cursor_id,
                &limit,
            ],
        )
        .await
        .map_err(crate::db::http_error)?;
    let mut shares = Vec::<OwnedShareResponse>::new();
    for row in rows {
        let share_id: String = row.get("id");
        if shares.last().map(|share| share.share_id.as_str()) != Some(share_id.as_str()) {
            shares.push(OwnedShareResponse {
                share_id: share_id.clone(),
                root_node_id: row.get("root_node_id"),
                active_epoch: row.get("active_epoch"),
                pending_epoch: row.get("pending_epoch"),
                pending_revoked_recipient_id: row.get("pending_revoked_recipient_id"),
                status: row.get("status"),
                recipients: Vec::new(),
                cursor_created_at: timestamps::cursor(row.get("cursor_created_at")),
            });
        }
        if let (Some(user_id), Some(username), Some(key_version)) = (
            row.get::<_, Option<String>>("recipient_id"),
            row.get::<_, Option<String>>("username"),
            row.get::<_, Option<i64>>("recipient_key_version"),
        ) && let Some(share) = shares.last_mut()
        {
            share.recipients.push(OwnedShareRecipient {
                user_id,
                username,
                key_version,
            });
        }
    }

    let has_more = shares.len() > VAULT_SHARE_PAGE_SIZE;
    shares.truncate(VAULT_SHARE_PAGE_SIZE);
    let next_cursor = if has_more {
        shares
            .last()
            .map(|share| {
                encode_cursor(&OwnedSharesCursor {
                    scope: "owned-vault-shares".to_owned(),
                    root_node_id,
                    created_at: share.cursor_created_at.clone(),
                    id: share.share_id.clone(),
                })
            })
            .transpose()?
    } else {
        None
    };

    Ok(HttpResponse::Ok().json(OwnedSharesResponse {
        shares,
        next_cursor,
        has_more,
    }))
}

pub async fn pending_epoch_rotation(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<String>,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    require_configured_vault(&user)?;
    let _recursive_permit = state.acquire_recursive_operation(&user.id).await?;
    let share_id = path.into_inner();
    let mut client = state.db.get().await.map_err(crate::db::http_error)?;
    let transaction = client
        .build_transaction()
        .isolation_level(IsolationLevel::RepeatableRead)
        .start()
        .await
        .map_err(error::ErrorInternalServerError)?;
    let share = query_opt_cached(
        &transaction,
        "
                SELECT shares.root_node_id, shares.pending_epoch,
                       shares.fence_snapshot_hash, shares.record_version,
                       shares.record_hash, pending.recipient_id AS revoked_recipient_id
                FROM vault_shares AS shares
                INNER JOIN vault_share_pending_revocations AS pending
                  ON pending.share_id = shares.id
                 AND pending.pending_epoch = shares.pending_epoch
                WHERE shares.id = $1 AND shares.owner_id = $2
                  AND shares.status = 'rotating'
                  AND shares.publication_fenced = TRUE
                FOR SHARE OF shares
            ",
        &[&share_id, &user.id],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    let Some(share) = share else {
        return Ok(HttpResponse::NotFound().finish());
    };
    let root_node_id: String = share.get("root_node_id");
    let pending_epoch: i64 = share
        .get::<_, Option<i64>>("pending_epoch")
        .ok_or_else(|| error::ErrorConflict("pending share epoch is missing"))?;
    let expected_snapshot_hash: Vec<u8> = share
        .get::<_, Option<Vec<u8>>>("fence_snapshot_hash")
        .ok_or_else(|| error::ErrorConflict("share rotation fence is missing"))?;
    let snapshot = subtree_snapshot(&transaction, &root_node_id, &user.id).await?;
    let revoked_recipient_id: String = share.get("revoked_recipient_id");
    let current_record_version: i64 = share.get("record_version");
    let previous_record_hash = share
        .get::<_, Option<Vec<u8>>>("record_hash")
        .unwrap_or_default();
    let retained_recipients =
        load_epoch_rotation_recipients(&transaction, &share_id, &revoked_recipient_id).await?;
    transaction
        .commit()
        .await
        .map_err(error::ErrorInternalServerError)?;
    drop(client);
    drop(_recursive_permit);
    let validation_share_id = share_id.clone();
    let plan = run_publication_decode(&state, &user.id, move || {
        let actual_snapshot_hash = snapshot_hash(&snapshot);
        if expected_snapshot_hash.as_slice() != actual_snapshot_hash {
            return Err((
                409,
                "shared subtree changed; cancel this pending rotation and start again".to_owned(),
            ));
        }
        encode_json_response(&encode_epoch_rotation_plan(
            validation_share_id,
            pending_epoch,
            actual_snapshot_hash,
            snapshot,
            retained_recipients,
            current_record_version,
            previous_record_hash,
        ))
    })
    .await?;

    Ok(HttpResponse::Ok()
        .content_type("application/json")
        .body(plan))
}

pub async fn begin_epoch_rotation(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<String>,
    body: web::Payload,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    require_header_csrf(&state, &request).await?;
    state.db.release_request_connection().await;
    let body =
        parse_json_body::<BeginEpochRotationRequest>(&request, body, VAULT_CONTROL_JSON_LIMIT)
            .await?;
    let _mutation_permit = state.acquire_upload_control(&request, &user.id).await?;
    let _recursive_permit = state.acquire_recursive_operation(&user.id).await?;
    crate::auth::revalidate_principal(&state, &request).await?;
    let share_id = path.into_inner();
    let (root_node_id, active_epoch, current_record_version, previous_record_hash, snapshot) = {
        let mut client = state.db.get().await.map_err(crate::db::http_error)?;
        let transaction = client
            .build_transaction()
            .isolation_level(IsolationLevel::RepeatableRead)
            .read_only(true)
            .start()
            .await
            .map_err(error::ErrorInternalServerError)?;
        let share = query_opt_cached(
            &transaction,
            "
                    SELECT root_node_id, active_epoch, record_version, record_hash,
                           status, publication_fenced
                    FROM vault_shares
                    WHERE id = $1 AND owner_id = $2 AND kind = 'recipient'
                ",
            &[&share_id, &user.id],
        )
        .await
        .map_err(error::ErrorInternalServerError)?;
        let Some(share) = share else {
            return Ok(HttpResponse::NotFound().finish());
        };
        if share.get::<_, String>("status") != "active"
            || share.get::<_, bool>("publication_fenced")
        {
            return Ok(HttpResponse::Conflict().body("share is already rotating or revoked"));
        }
        let recipient = query_opt_cached(&transaction, "SELECT 1 FROM vault_share_recipients WHERE share_id = $1 AND recipient_id = $2 AND status = 'active'",
                &[&share_id, &body.revoked_recipient_id],
            )
            .await
            .map_err(error::ErrorInternalServerError)?;
        if recipient.is_none() {
            return Err(error::ErrorBadRequest("active share recipient not found"));
        }
        let root_node_id: String = share.get("root_node_id");
        let snapshot = subtree_snapshot(&transaction, &root_node_id, &user.id).await?;
        let values = (
            root_node_id,
            share.get::<_, i64>("active_epoch"),
            share.get::<_, i64>("record_version"),
            share
                .get::<_, Option<Vec<u8>>>("record_hash")
                .unwrap_or_default(),
            snapshot,
        );
        transaction
            .commit()
            .await
            .map_err(error::ErrorInternalServerError)?;
        drop(client);
        values
    };
    drop(_recursive_permit);
    let (snapshot, fence_snapshot_hash) = state
        .vault_validation
        .run(&user.id, move || {
            let fence_snapshot_hash = snapshot_hash(&snapshot);
            (snapshot, fence_snapshot_hash)
        })
        .await
        .map_err(vault_validation_error)?;

    let _recursive_permit = state.acquire_recursive_operation(&user.id).await?;
    crate::auth::revalidate_principal(&state, &request).await?;
    let mut client = state.db.get().await.map_err(crate::db::http_error)?;
    let transaction = client
        .build_transaction()
        .isolation_level(IsolationLevel::RepeatableRead)
        .start()
        .await
        .map_err(share_write_error)?;
    lock_share_topology(&transaction, &user.id).await?;
    let share = query_opt_cached(
        &transaction,
        "
                SELECT root_node_id, active_epoch, record_version, record_hash,
                       status, publication_fenced
                FROM vault_shares
                WHERE id = $1 AND owner_id = $2 AND kind = 'recipient'
                FOR UPDATE
            ",
        &[&share_id, &user.id],
    )
    .await
    .map_err(share_write_error)?;
    let Some(share) = share else {
        return Ok(HttpResponse::NotFound().finish());
    };
    if share.get::<_, String>("status") != "active"
        || share.get::<_, bool>("publication_fenced")
        || share.get::<_, String>("root_node_id") != root_node_id
        || share.get::<_, i64>("active_epoch") != active_epoch
        || share.get::<_, i64>("record_version") != current_record_version
        || share
            .get::<_, Option<Vec<u8>>>("record_hash")
            .unwrap_or_default()
            != previous_record_hash
    {
        return Ok(HttpResponse::Conflict().body("share changed; retry the rotation"));
    }
    let recipient = query_opt_cached(&transaction, "SELECT 1 FROM vault_share_recipients WHERE share_id = $1 AND recipient_id = $2 AND status = 'active' FOR UPDATE",
            &[&share_id, &body.revoked_recipient_id],
        )
        .await
        .map_err(share_write_error)?;
    if recipient.is_none() {
        return Err(error::ErrorBadRequest("active share recipient not found"));
    }
    let current_snapshot = subtree_snapshot(&transaction, &root_node_id, &user.id).await?;
    if current_snapshot != snapshot {
        return Err(error::ErrorConflict(
            "shared subtree changed; retry the rotation",
        ));
    }
    let pending_epoch = active_epoch
        .checked_add(1)
        .ok_or_else(|| error::ErrorInternalServerError("share epoch exhausted"))?;
    execute_cached(
        &transaction,
        "
                UPDATE vault_shares
                SET pending_epoch = $1, publication_fenced = TRUE,
                    status = 'rotating', updated_at = now()
                WHERE id = $2
            ",
        &[&pending_epoch, &share_id],
    )
    .await
    .map_err(share_write_error)?;
    execute_cached(
        &transaction,
        "INSERT INTO vault_share_epochs (share_id, epoch, status) VALUES ($1, $2, 'pending')",
        &[&share_id, &pending_epoch],
    )
    .await
    .map_err(share_write_error)?;
    execute_cached(
        &transaction,
        "
                INSERT INTO vault_share_pending_revocations (
                  share_id, pending_epoch, recipient_id
                ) VALUES ($1, $2, $3)
            ",
        &[&share_id, &pending_epoch, &body.revoked_recipient_id],
    )
    .await
    .map_err(share_write_error)?;
    execute_cached(
        &transaction,
        "UPDATE vault_shares SET fence_snapshot_hash = $1 WHERE id = $2",
        &[&fence_snapshot_hash.as_slice(), &share_id],
    )
    .await
    .map_err(share_write_error)?;
    end_other_shares(
        &transaction,
        &user.id,
        &root_node_id,
        &share_id,
        &body.revoked_recipient_id,
    )
    .await?;
    let retained_recipients =
        load_epoch_rotation_recipients(&transaction, &share_id, &body.revoked_recipient_id).await?;
    transaction.commit().await.map_err(share_write_error)?;
    drop(client);
    let validation_share_id = share_id.clone();
    let plan = run_publication_decode(&state, &user.id, move || {
        encode_json_response(&encode_epoch_rotation_plan(
            validation_share_id,
            pending_epoch,
            fence_snapshot_hash,
            snapshot,
            retained_recipients,
            current_record_version,
            previous_record_hash,
        ))
    })
    .await?;

    Ok(HttpResponse::Created()
        .content_type("application/json")
        .body(plan))
}

async fn load_epoch_rotation_recipients(
    transaction: &deadpool_postgres::Transaction<'_>,
    share_id: &str,
    revoked_recipient_id: &str,
) -> Result<Vec<EpochRecipientMaterial>> {
    let recipient_rows = query_cached(
        transaction,
        "
                SELECT recipients.recipient_id, recipients.recipient_key_version,
                       identity.x25519_public_key, identity.ed25519_public_key,
                       identity.fingerprint_sha256, trust.acceptance_signature
                FROM vault_share_recipients AS recipients
                INNER JOIN vault_shares AS shares ON shares.id = recipients.share_id
                INNER JOIN vault_identity_keys AS identity
                  ON identity.user_id = recipients.recipient_id
                 AND identity.key_version = recipients.recipient_key_version
                 AND identity.status = 'active'
                LEFT JOIN vault_identity_trust AS trust
                  ON trust.user_id = shares.owner_id
                 AND trust.peer_user_id = recipients.recipient_id
                 AND trust.peer_key_version = identity.key_version
                 AND trust.fingerprint_sha256 = identity.fingerprint_sha256
                 AND trust.status = 'accepted'
                WHERE recipients.share_id = $1 AND recipients.status = 'active'
                  AND recipients.recipient_id <> $2
                ORDER BY recipients.recipient_id
            ",
        &[&share_id, &revoked_recipient_id],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    Ok(recipient_rows
        .into_iter()
        .map(|row| EpochRecipientMaterial {
            user_id: row.get("recipient_id"),
            key_version: row.get("recipient_key_version"),
            x25519_public_key: row.get("x25519_public_key"),
            ed25519_public_key: row.get("ed25519_public_key"),
            fingerprint_sha256: row.get("fingerprint_sha256"),
            acceptance_signature: row.get("acceptance_signature"),
        })
        .collect())
}

/// Ends every other share that gives this person the same item. Earlier
/// releases allowed several of them, and an owner who removes a person means
/// all of them.
async fn end_other_shares(
    transaction: &deadpool_postgres::Transaction<'_>,
    owner_id: &str,
    root_node_id: &str,
    share_id: &str,
    recipient_id: &str,
) -> Result<()> {
    execute_cached(
        transaction,
        "
                WITH ended AS (
                  UPDATE vault_share_recipients AS recipients
                  SET status = 'revoked', revoked_at = now()
                  FROM vault_shares AS shares
                  WHERE shares.id = recipients.share_id
                    AND shares.owner_id = $1 AND shares.root_node_id = $2
                    AND shares.kind = 'recipient' AND shares.id <> $3
                    AND recipients.recipient_id = $4
                    AND recipients.status = 'active'
                  RETURNING recipients.share_id
                )
                UPDATE vault_shares AS shares
                SET status = 'revoked', revoked_at = now(), updated_at = now(),
                    pending_epoch = NULL, publication_fenced = FALSE,
                    fence_snapshot_hash = NULL
                WHERE shares.id IN (SELECT share_id FROM ended)
                  AND NOT EXISTS (
                    SELECT 1 FROM vault_share_recipients AS others
                    WHERE others.share_id = shares.id
                      AND others.status = 'active'
                      AND others.recipient_id <> $4
                  )
            ",
        &[&owner_id, &root_node_id, &share_id, &recipient_id],
    )
    .await
    .map_err(share_write_error)?;
    execute_cached(
        transaction,
        "
                DELETE FROM vault_share_pending_revocations AS pending
                USING vault_shares AS shares
                WHERE shares.id = pending.share_id AND shares.status = 'revoked'
                  AND shares.owner_id = $1 AND shares.root_node_id = $2
                  AND shares.id <> $3 AND pending.recipient_id = $4
            ",
        &[&owner_id, &root_node_id, &share_id, &recipient_id],
    )
    .await
    .map_err(share_write_error)?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn encode_epoch_rotation_plan(
    share_id: String,
    pending_epoch: i64,
    fence_snapshot_hash: [u8; 32],
    snapshot: Vec<SnapshotNode>,
    retained_recipients: Vec<EpochRecipientMaterial>,
    current_record_version: i64,
    previous_record_hash: Vec<u8>,
) -> EpochRotationPlanResponse {
    EpochRotationPlanResponse {
        share_id,
        pending_epoch,
        fence_snapshot_hash: encode_bytes(fence_snapshot_hash),
        nodes: snapshot.into_iter().map(snapshot_response).collect(),
        retained_recipients: retained_recipients
            .into_iter()
            .map(|recipient| EpochRecipient {
                user_id: recipient.user_id,
                key_version: recipient.key_version,
                x25519_public_key: encode_bytes(recipient.x25519_public_key),
                ed25519_public_key: encode_bytes(recipient.ed25519_public_key),
                fingerprint_sha256: encode_bytes(recipient.fingerprint_sha256),
                acceptance_signature: recipient.acceptance_signature.map(encode_bytes),
            })
            .collect(),
        record_version: current_record_version + 1,
        previous_record_hash: encode_bytes(previous_record_hash),
    }
}

pub async fn publish_epoch_rotation(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<(String, i64)>,
    body: web::Payload,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    require_header_csrf(&state, &request).await?;
    state.db.release_request_connection().await;
    let mut body = parse_publish_epoch_publication(&state, &user.id, &request, body).await?;
    let _mutation_permit = state.acquire_upload_control(&request, &user.id).await?;
    let (share_id, pending_epoch) = path.into_inner();
    let requested_snapshot_hash: [u8; 32] = body
        .fence_snapshot_hash
        .as_ref()
        .try_into()
        .map_err(|_| error::ErrorBadRequest("fence snapshot hash has an invalid length"))?;
    let owner_epoch_key = validate_owner_epoch_key(&body.owner_epoch_key)?;
    let sender_identity = active_identity(&state, &user.id).await?;
    state.db.release_request_connection().await;
    let wrapper_input = std::mem::take(&mut body.wrappers);
    let envelope_input = std::mem::take(&mut body.envelopes);
    let validation_share_id = share_id.clone();
    let sender_public_key = sender_identity.ed25519_public_key.clone();
    let (wrappers, envelopes) = state
        .vault_validation
        .run(&user.id, move || {
            let wrappers =
                decode_share_wrappers(wrapper_input, &validation_share_id, pending_epoch)
                    .map_err(|failure| failure.to_string())?;
            let envelopes = decode_share_envelopes(envelope_input, &sender_public_key)
                .map_err(|failure| failure.to_string())?;
            Ok::<_, String>((wrappers, envelopes))
        })
        .await
        .map_err(vault_validation_error)?
        .map_err(error::ErrorBadRequest)?;
    let _recursive_permit = state.acquire_recursive_operation(&user.id).await?;
    crate::auth::revalidate_principal(&state, &request).await?;
    let publication_snapshot = {
        let mut client = state.db.get().await.map_err(crate::db::http_error)?;
        let transaction = client
            .build_transaction()
            .isolation_level(IsolationLevel::RepeatableRead)
            .read_only(true)
            .start()
            .await
            .map_err(error::ErrorInternalServerError)?;
        let snapshot =
            load_epoch_publication_snapshot(&transaction, &share_id, &user.id, false).await?;
        transaction
            .commit()
            .await
            .map_err(error::ErrorInternalServerError)?;
        drop(client);
        snapshot
    };
    drop(_recursive_permit);
    let Some(publication_snapshot) = publication_snapshot else {
        return Ok(HttpResponse::NotFound().finish());
    };
    if publication_snapshot.pending_epoch != Some(pending_epoch)
        || !publication_snapshot.publication_fenced
        || publication_snapshot.fence_snapshot_hash.as_deref()
            != Some(requested_snapshot_hash.as_slice())
    {
        return Err(error::ErrorConflict("share rotation fence changed"));
    }
    let next_record_version = publication_snapshot
        .record_version
        .checked_add(1)
        .ok_or_else(|| error::ErrorInternalServerError("share record version exhausted"))?;
    let validation_share_id = share_id.clone();
    let validation_sender_id = user.id.clone();
    let (wrappers, envelopes, wrapper_commitment, cutoff_hash, publication_snapshot) = state
        .vault_validation
        .run(&user.id, move || {
            let current_snapshot_hash = snapshot_hash(&publication_snapshot.nodes);
            if current_snapshot_hash != requested_snapshot_hash {
                return Err(
                    "shared subtree changed; discard this epoch material and regenerate it"
                        .to_owned(),
                );
            }
            let wrapper_commitment = validate_rotation_material(
                &wrappers,
                &envelopes,
                &publication_snapshot.nodes,
                &validation_share_id,
                pending_epoch,
                &validation_sender_id,
                sender_identity.key_version,
                &publication_snapshot.retained_recipients,
                &publication_snapshot.root_node_id,
                next_record_version,
                publication_snapshot.record_hash.as_deref(),
            )
            .map_err(|failure| failure.to_string())?;
            let cutoff_hash = share_record_hash(
                &requested_snapshot_hash,
                &wrapper_commitment,
                &envelopes,
                pending_epoch,
            );
            Ok::<_, String>((
                wrappers,
                envelopes,
                wrapper_commitment,
                cutoff_hash,
                publication_snapshot,
            ))
        })
        .await
        .map_err(vault_validation_error)?
        .map_err(error::ErrorBadRequest)?;
    let _recursive_permit = state.acquire_recursive_operation(&user.id).await?;
    crate::auth::revalidate_principal(&state, &request).await?;
    let mut client = state.db.get().await.map_err(crate::db::http_error)?;
    let transaction = client
        .build_transaction()
        .isolation_level(IsolationLevel::RepeatableRead)
        .start()
        .await
        .map_err(share_write_error)?;
    lock_share_topology(&transaction, &user.id).await?;
    let current_snapshot =
        load_epoch_publication_snapshot(&transaction, &share_id, &user.id, true).await?;
    let Some(current_snapshot) = current_snapshot else {
        return Ok(HttpResponse::NotFound().finish());
    };
    if current_snapshot != publication_snapshot {
        return Err(error::ErrorConflict(
            "share rotation state changed; regenerate the epoch material",
        ));
    }
    let root_node_id = publication_snapshot.root_node_id;
    let revoked = publication_snapshot.revoked_recipient_id;
    let active_epoch = publication_snapshot.active_epoch;
    // A share that nobody is left in ends here. Its new keys would open
    // nothing for anyone and would still have to follow every later change.
    let ends_share = publication_snapshot.retained_recipients.is_empty();
    if !ends_share {
        insert_owner_epoch_key(&transaction, &share_id, pending_epoch, &owner_epoch_key).await?;
        insert_share_wrappers(
            &transaction,
            wrappers.iter(),
            Some((&wrapper_commitment, "epoch")),
        )
        .await?;
        insert_share_envelopes(&transaction, &envelopes).await?;
    }
    execute_cached(&transaction, "UPDATE vault_share_epochs SET status = 'retired', retired_at = now() WHERE share_id = $1 AND epoch = $2",
            &[&share_id, &active_epoch],
        )
        .await
        .map_err(share_write_error)?;
    execute_cached(&transaction, "UPDATE vault_share_epochs SET status = 'published', protocol_version = $3, wrapper_set_root = $4, wrapper_count = $5, published_at = now() WHERE share_id = $1 AND epoch = $2 AND status = 'pending'",
            &[
                &share_id,
                &pending_epoch,
                &(SHARE_ENVELOPE_VERSION as i16),
                &wrapper_commitment.root.as_slice(),
                &wrapper_commitment.count,
            ],
        )
        .await
        .map_err(share_write_error)?;
    execute_cached(&transaction, "UPDATE vault_share_recipients SET status = 'revoked', revoked_at = now() WHERE share_id = $1 AND recipient_id = $2",
            &[&share_id, &revoked],
        )
        .await
        .map_err(share_write_error)?;
    execute_cached(
        &transaction,
        "DELETE FROM file_shares WHERE file_id = $1 AND recipient_id = $2",
        &[&root_node_id, &revoked],
    )
    .await
    .map_err(share_write_error)?;
    end_other_shares(&transaction, &user.id, &root_node_id, &share_id, &revoked).await?;
    execute_cached(
        &transaction,
        "
                INSERT INTO vault_revocation_cutoffs (
                  share_id, retired_epoch, published_epoch,
                  cutoff_record_version, cutoff_record_hash,
                  revoked_recipient_id
                ) VALUES ($1, $2, $3, $4, $5, $6)
            ",
        &[
            &share_id,
            &active_epoch,
            &pending_epoch,
            &next_record_version,
            &cutoff_hash.as_slice(),
            &revoked,
        ],
    )
    .await
    .map_err(share_write_error)?;
    execute_cached(
        &transaction,
        "
                UPDATE vault_shares
                SET active_epoch = $1, pending_epoch = NULL,
                    publication_fenced = FALSE, fence_snapshot_hash = NULL,
                    status = CASE WHEN $5 THEN 'revoked' ELSE 'active' END,
                    revoked_at = CASE WHEN $5 THEN now() END,
                    record_version = $2,
                    previous_record_hash = record_hash,
                    record_hash = $3, updated_at = now()
                WHERE id = $4
            ",
        &[
            &pending_epoch,
            &next_record_version,
            &cutoff_hash.as_slice(),
            &share_id,
            &ends_share,
        ],
    )
    .await
    .map_err(share_write_error)?;
    execute_cached(
        &transaction,
        "DELETE FROM vault_share_pending_revocations WHERE share_id = $1 AND pending_epoch = $2",
        &[&share_id, &pending_epoch],
    )
    .await
    .map_err(share_write_error)?;
    transaction.commit().await.map_err(share_write_error)?;

    Ok(HttpResponse::Ok().json(ShareMutationResponse {
        share_id,
        active_epoch: pending_epoch,
        record_hash: encode_bytes(cutoff_hash),
        limitation: "Revocation prevents future access only; it cannot erase keys or plaintext already obtained by a recipient.",
    }))
}

pub async fn abort_epoch_rotation(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<(String, i64)>,
) -> Result<HttpResponse> {
    let user = require_principal(&state, &request).await?;
    require_header_csrf(&state, &request).await?;
    let (share_id, pending_epoch) = path.into_inner();
    let mut client = state.db.get().await.map_err(crate::db::http_error)?;
    let transaction = client
        .transaction()
        .await
        .map_err(error::ErrorInternalServerError)?;
    lock_share_topology(&transaction, &user.id).await?;
    let share = query_opt_cached(
        &transaction,
        "
                SELECT pending_epoch FROM vault_shares
                WHERE id = $1 AND owner_id = $2 AND status = 'rotating'
                FOR UPDATE
            ",
        &[&share_id, &user.id],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    let Some(share) = share else {
        return Ok(HttpResponse::NoContent().finish());
    };
    if share.get::<_, Option<i64>>("pending_epoch") != Some(pending_epoch) {
        return Err(error::ErrorConflict("share rotation epoch changed"));
    }
    execute_cached(
        &transaction,
        "DELETE FROM vault_share_pending_revocations WHERE share_id = $1 AND pending_epoch = $2",
        &[&share_id, &pending_epoch],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    execute_cached(
        &transaction,
        "DELETE FROM vault_share_epochs WHERE share_id = $1 AND epoch = $2 AND status = 'pending'",
        &[&share_id, &pending_epoch],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    execute_cached(
        &transaction,
        "
                UPDATE vault_shares
                SET pending_epoch = NULL, publication_fenced = FALSE,
                    fence_snapshot_hash = NULL, status = 'active', updated_at = now()
                WHERE id = $1
            ",
        &[&share_id],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    transaction
        .commit()
        .await
        .map_err(error::ErrorInternalServerError)?;

    Ok(HttpResponse::NoContent().finish())
}

struct ActiveIdentity {
    key_version: i64,
    ed25519_public_key: Vec<u8>,
}

async fn active_identity(state: &AppState, user_id: &str) -> Result<ActiveIdentity> {
    let row = state
        .db
        .query_opt(
            "
                SELECT key_version, ed25519_public_key
                FROM vault_identity_keys
                WHERE user_id = $1 AND status = 'active'
                LIMIT 1
            ",
            &[&user_id],
        )
        .await
        .map_err(crate::db::http_error)?;
    let Some(row) = row else {
        return Err(error::ErrorPreconditionFailed(
            "an active vault identity is required",
        ));
    };
    Ok(ActiveIdentity {
        key_version: row.get("key_version"),
        ed25519_public_key: row.get("ed25519_public_key"),
    })
}

/// Shares are created and rotated from one snapshot of the account. PostgreSQL
/// refuses a write to rows that someone else changed after it was taken, and
/// the client can prepare the share again.
fn share_write_error(failure: tokio_postgres::Error) -> actix_web::Error {
    match failure.code().map(|code| code.code()) {
        Some("40001" | "40P01") => {
            error::ErrorConflict("The shared items changed in the meantime. Try again.")
        }
        _ => error::ErrorInternalServerError(failure),
    }
}

fn validate_owner_epoch_key(request: &OwnerEpochKey) -> Result<OwnerEpochKeyMaterial> {
    Ok(OwnerEpochKeyMaterial {
        wrapper_id: request
            .wrapper_id
            .as_ref()
            .try_into()
            .map_err(|_| error::ErrorBadRequest("owner epoch wrapper id has an invalid length"))?,
        ciphertext: Some(&request.ciphertext)
            .filter(|ciphertext| share_keys::is_owner_key_ciphertext(ciphertext))
            .cloned()
            .ok_or_else(|| error::ErrorBadRequest("owner epoch ciphertext is invalid"))?,
    })
}

async fn insert_owner_epoch_key(
    transaction: &deadpool_postgres::Transaction<'_>,
    share_id: &str,
    epoch: i64,
    material: &OwnerEpochKeyMaterial,
) -> Result<()> {
    execute_cached(
        transaction,
        "
                INSERT INTO vault_share_owner_keys (
                  share_id, epoch, wrapper_id, root_ciphertext
                ) VALUES ($1, $2, $3, $4)
            ",
        &[
            &share_id,
            &epoch,
            &material.wrapper_id.as_slice(),
            &material.ciphertext.as_ref(),
        ],
    )
    .await
    .map_err(share_write_error)?;
    Ok(())
}

fn decode_share_wrappers(
    encoded: Vec<Bytes>,
    share_id: &str,
    epoch: i64,
) -> Result<Vec<ShareWrapperMaterial>> {
    if encoded.is_empty() || encoded.len() > MAX_SHARE_WRAPPERS || epoch <= 0 {
        return Err(error::ErrorBadRequest("share wrapper count is invalid"));
    }
    let mut ids = HashSet::new();
    encoded
        .into_iter()
        .map(|canonical| {
            let material = decode_wrapper_material(canonical).map_err(error::ErrorBadRequest)?;
            let record = &material.record;
            if !matches!(record.kind, 3 | 4)
                || record.share_id.as_ref().map(identifier) != Some(share_id)
                || i64::try_from(record.epoch.unwrap_or_default()).ok() != Some(epoch)
                || !ids.insert(record.wrapper_id)
            {
                return Err(error::ErrorBadRequest("share wrapper scope is invalid"));
            }
            Ok(material)
        })
        .collect()
}

fn decode_share_envelopes(
    encoded: Vec<SignedEnvelope>,
    sender_ed25519_public_key: &[u8],
) -> Result<Vec<ShareEnvelopeMaterial>> {
    if encoded.len() > 1_024 {
        return Err(error::ErrorBadRequest("share envelope count is invalid"));
    }
    let mut ids = HashSet::new();
    encoded
        .into_iter()
        .map(|value| {
            let canonical = value.canonical_cbor;
            let signature = value.signature;
            let (record, hash) = verify_share_envelope_material(
                canonical.clone(),
                &signature,
                sender_ed25519_public_key,
            )
            .map_err(error::ErrorBadRequest)?;
            if !ids.insert(record.envelope_id) {
                return Err(error::ErrorBadRequest("share envelope id is duplicated"));
            }
            Ok(ShareEnvelopeMaterial {
                canonical,
                signature,
                record,
                hash,
            })
        })
        .collect()
}

#[allow(clippy::too_many_arguments)]
fn validate_share_material(
    wrappers: &[ShareWrapperMaterial],
    envelopes: &[ShareEnvelopeMaterial],
    snapshot: &[SnapshotNode],
    share_id: &str,
    epoch: i64,
    sender_id: &str,
    sender_key_version: i64,
    recipient_id: &str,
    recipient_key_version: i64,
    root_node_id: &str,
    record_version: i64,
    previous_record_hash: Option<&[u8]>,
) -> Result<WrapperSetCommitment> {
    validate_wrapper_completeness(wrappers, snapshot)?;
    let commitment = share_wrapper_commitment(wrappers)?;
    if envelopes.len() != 1 {
        return Err(error::ErrorBadRequest(
            "each initial share requires exactly one recipient envelope",
        ));
    }
    validate_envelope(
        &envelopes[0],
        &commitment,
        share_id,
        epoch,
        sender_id,
        sender_key_version,
        recipient_id,
        recipient_key_version,
        root_node_id,
        record_version,
        previous_record_hash,
    )?;
    Ok(commitment)
}

#[allow(clippy::too_many_arguments)]
fn validate_rotation_material(
    wrappers: &[ShareWrapperMaterial],
    envelopes: &[ShareEnvelopeMaterial],
    snapshot: &[SnapshotNode],
    share_id: &str,
    epoch: i64,
    sender_id: &str,
    sender_key_version: i64,
    retained: &[(String, i64)],
    root_node_id: &str,
    record_version: i64,
    previous_record_hash: Option<&[u8]>,
) -> Result<WrapperSetCommitment> {
    validate_wrapper_completeness(wrappers, snapshot)?;
    let commitment = share_wrapper_commitment(wrappers)?;
    if envelopes.len() != retained.len() {
        return Err(error::ErrorBadRequest(
            "new epoch envelopes do not cover every retained recipient",
        ));
    }
    let expected = retained.iter().cloned().collect::<HashSet<_>>();
    let actual = envelopes
        .iter()
        .map(|envelope| {
            (
                identifier(&envelope.record.recipient_id).to_owned(),
                envelope.record.recipient_key_version as i64,
            )
        })
        .collect::<HashSet<_>>();
    if expected != actual {
        return Err(error::ErrorBadRequest(
            "new epoch envelope recipients are incomplete",
        ));
    }
    for envelope in envelopes {
        validate_envelope(
            envelope,
            &commitment,
            share_id,
            epoch,
            sender_id,
            sender_key_version,
            identifier(&envelope.record.recipient_id),
            envelope.record.recipient_key_version as i64,
            root_node_id,
            record_version,
            previous_record_hash,
        )?;
    }
    Ok(commitment)
}

fn share_wrapper_commitment(wrappers: &[ShareWrapperMaterial]) -> Result<WrapperSetCommitment> {
    let hashes = wrappers
        .iter()
        .map(|wrapper| wrapper.hash)
        .collect::<Vec<_>>();
    wrapper_set_commitment(&hashes).map_err(error::ErrorBadRequest)
}

fn validate_wrapper_completeness(
    wrappers: &[ShareWrapperMaterial],
    snapshot: &[SnapshotNode],
) -> Result<()> {
    let mut expected = HashSet::new();
    for node in snapshot {
        let record_version = u64::try_from(node.record_version).ok();
        expected.insert((node.node_id.clone(), 4_u64, None, record_version));
        if node.entry_type == "file" {
            let generation_id = node.generation_id.clone();
            expected.insert((node.node_id.clone(), 3_u64, generation_id, record_version));
        }
    }
    let actual = wrappers
        .iter()
        .map(|wrapper| {
            (
                identifier(&wrapper.record.node_id).to_owned(),
                wrapper.record.kind,
                wrapper.record.generation_id.map(Vec::from),
                Some(wrapper.record.record_version),
            )
        })
        .collect::<HashSet<_>>();
    if expected != actual || actual.len() != wrappers.len() {
        return Err(error::ErrorBadRequest(
            "share wrappers do not cover the fenced subtree snapshot exactly",
        ));
    }
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn validate_envelope(
    envelope: &ShareEnvelopeMaterial,
    commitment: &WrapperSetCommitment,
    share_id: &str,
    epoch: i64,
    sender_id: &str,
    sender_key_version: i64,
    recipient_id: &str,
    recipient_key_version: i64,
    root_node_id: &str,
    record_version: i64,
    previous_record_hash: Option<&[u8]>,
) -> Result<()> {
    let record = &envelope.record;
    if record.format_version != SHARE_ENVELOPE_VERSION
        || record.wrapper_set_root != Some(commitment.root)
        || i32::try_from(record.wrapper_count).ok() != Some(commitment.count)
        || !record.wrapper_hashes.is_empty()
        || record.share_id != share_id
        || i64::try_from(record.epoch).ok() != Some(epoch)
        || record.sender_id != sender_id
        || i64::try_from(record.sender_key_version).ok() != Some(sender_key_version)
        || record.recipient_id != recipient_id
        || i64::try_from(record.recipient_key_version).ok() != Some(recipient_key_version)
        || record.node_id != root_node_id
        || record.generation_scope.is_some()
        || i64::try_from(record.record_version).ok() != Some(record_version)
        || record
            .previous_record_hash
            .as_ref()
            .map(|value| value.as_slice())
            != previous_record_hash
    {
        return Err(error::ErrorBadRequest(
            "signed share envelope does not match the share epoch",
        ));
    }
    Ok(())
}

async fn read_owned_subtree_snapshot(
    state: &AppState,
    root_node_id: &str,
    owner_id: &str,
) -> Result<Option<Vec<SnapshotNode>>> {
    let mut client = state.db.get().await.map_err(crate::db::http_error)?;
    let transaction = client
        .build_transaction()
        .isolation_level(IsolationLevel::RepeatableRead)
        .read_only(true)
        .start()
        .await
        .map_err(error::ErrorInternalServerError)?;
    let root_exists = query_opt_cached(&transaction, "SELECT 1 FROM visible_files AS files WHERE id = $1 AND owner_id = $2 AND e2ee_state = 'encrypted' AND state = 'active'",
            &[&root_node_id, &owner_id],
        )
        .await
        .map_err(error::ErrorInternalServerError)?
        .is_some();
    let snapshot = if root_exists {
        Some(subtree_snapshot(&transaction, root_node_id, owner_id).await?)
    } else {
        None
    };
    transaction
        .commit()
        .await
        .map_err(error::ErrorInternalServerError)?;
    drop(client);
    Ok(snapshot)
}

async fn load_epoch_publication_snapshot(
    transaction: &deadpool_postgres::Transaction<'_>,
    share_id: &str,
    owner_id: &str,
    lock: bool,
) -> Result<Option<EpochPublicationSnapshot>> {
    let share_query = if lock {
        "
            SELECT root_node_id, active_epoch, pending_epoch,
                   publication_fenced, fence_snapshot_hash,
                   record_version, record_hash
            FROM vault_shares
            WHERE id = $1 AND owner_id = $2 AND status = 'rotating'
            FOR UPDATE
        "
    } else {
        "
            SELECT root_node_id, active_epoch, pending_epoch,
                   publication_fenced, fence_snapshot_hash,
                   record_version, record_hash
            FROM vault_shares
            WHERE id = $1 AND owner_id = $2 AND status = 'rotating'
        "
    };
    let Some(share) = query_opt_cached(transaction, share_query, &[&share_id, &owner_id])
        .await
        .map_err(share_write_error)?
    else {
        return Ok(None);
    };
    let root_node_id: String = share.get("root_node_id");
    let pending_epoch: Option<i64> = share.get("pending_epoch");
    let revoked_recipient_id = query_opt_cached(transaction, "SELECT recipient_id FROM vault_share_pending_revocations WHERE share_id = $1 AND pending_epoch = $2",
            &[&share_id, &pending_epoch],
        )
        .await
        .map_err(share_write_error)?
        .ok_or_else(|| error::ErrorConflict("pending share revocation changed"))?
        .get::<_, String>("recipient_id");
    let retained_recipients = query_cached(
        transaction,
        "
                SELECT recipient_id, recipient_key_version
                FROM vault_share_recipients
                WHERE share_id = $1 AND status = 'active' AND recipient_id <> $2
                ORDER BY recipient_id
            ",
        &[&share_id, &revoked_recipient_id],
    )
    .await
    .map_err(share_write_error)?
    .into_iter()
    .map(|row| {
        (
            row.get::<_, String>("recipient_id"),
            row.get::<_, i64>("recipient_key_version"),
        )
    })
    .collect();
    let nodes = subtree_snapshot(transaction, &root_node_id, owner_id).await?;
    Ok(Some(EpochPublicationSnapshot {
        root_node_id,
        active_epoch: share.get("active_epoch"),
        pending_epoch,
        publication_fenced: share.get("publication_fenced"),
        fence_snapshot_hash: share.get("fence_snapshot_hash"),
        record_version: share.get("record_version"),
        record_hash: share.get("record_hash"),
        revoked_recipient_id,
        retained_recipients,
        nodes,
    }))
}

async fn load_share_directory_snapshot(
    transaction: &deadpool_postgres::Transaction<'_>,
    node_id: &str,
    owner_id: &str,
    lock: bool,
) -> Result<Option<ShareDirectorySnapshot>> {
    let job_query = if lock {
        "
            SELECT jobs.record_version, files.entry_type,
                   files.current_generation_number,
                   files.current_generation_id,
                   heads.record_hash, records.signer_key_version,
                   identity.ed25519_public_key
            FROM vault_share_sync_jobs AS jobs
            INNER JOIN visible_files AS files ON files.id = jobs.node_id
            INNER JOIN vault_node_heads AS heads
              ON heads.node_id = jobs.node_id
             AND heads.record_version = jobs.record_version
            INNER JOIN vault_node_records AS records
              ON records.node_id = heads.node_id
             AND records.record_version = heads.record_version
            INNER JOIN vault_identity_keys AS identity
              ON identity.user_id = records.owner_id
             AND identity.key_version = records.signer_key_version
            WHERE jobs.node_id = $1 AND jobs.owner_id = $2
              AND files.owner_id = $2
            FOR UPDATE OF jobs
        "
    } else {
        "
            SELECT jobs.record_version, files.entry_type,
                   files.current_generation_number,
                   files.current_generation_id,
                   heads.record_hash, records.signer_key_version,
                   identity.ed25519_public_key
            FROM vault_share_sync_jobs AS jobs
            INNER JOIN visible_files AS files ON files.id = jobs.node_id
            INNER JOIN vault_node_heads AS heads
              ON heads.node_id = jobs.node_id
             AND heads.record_version = jobs.record_version
            INNER JOIN vault_node_records AS records
              ON records.node_id = heads.node_id
             AND records.record_version = heads.record_version
            INNER JOIN vault_identity_keys AS identity
              ON identity.user_id = records.owner_id
             AND identity.key_version = records.signer_key_version
            WHERE jobs.node_id = $1 AND jobs.owner_id = $2
              AND files.owner_id = $2
        "
    };
    let Some(job) = query_opt_cached(transaction, job_query, &[&node_id, &owner_id])
        .await
        .map_err(error::ErrorInternalServerError)?
    else {
        return Ok(None);
    };
    let share_query = if lock {
        "
            WITH RECURSIVE ancestors AS (
              SELECT id, parent_id, ARRAY[id]::text[] AS visited_ids,
                     0::integer AS depth FROM visible_files AS files
              WHERE id = $1 AND owner_id = $2
              UNION ALL
              SELECT parent.id, parent.parent_id,
                     child.visited_ids || parent.id, child.depth + 1
              FROM visible_files AS parent
              INNER JOIN ancestors AS child ON child.parent_id = parent.id
              WHERE parent.owner_id = $2
                AND child.depth < 100
                AND NOT parent.id = ANY(child.visited_ids)
            )
            SELECT shares.id, shares.active_epoch
            FROM vault_shares AS shares
            INNER JOIN ancestors ON ancestors.id = shares.root_node_id
            WHERE shares.owner_id = $2 AND shares.status = 'active'
              AND shares.publication_fenced = FALSE
            ORDER BY shares.id
            FOR SHARE OF shares
        "
    } else {
        "
            WITH RECURSIVE ancestors AS (
              SELECT id, parent_id, ARRAY[id]::text[] AS visited_ids,
                     0::integer AS depth FROM visible_files AS files
              WHERE id = $1 AND owner_id = $2
              UNION ALL
              SELECT parent.id, parent.parent_id,
                     child.visited_ids || parent.id, child.depth + 1
              FROM visible_files AS parent
              INNER JOIN ancestors AS child ON child.parent_id = parent.id
              WHERE parent.owner_id = $2
                AND child.depth < 100
                AND NOT parent.id = ANY(child.visited_ids)
            )
            SELECT shares.id, shares.active_epoch
            FROM vault_shares AS shares
            INNER JOIN ancestors ON ancestors.id = shares.root_node_id
            WHERE shares.owner_id = $2 AND shares.status = 'active'
              AND shares.publication_fenced = FALSE
            ORDER BY shares.id
        "
    };
    let shares = query_cached(transaction, share_query, &[&node_id, &owner_id])
        .await
        .map_err(error::ErrorInternalServerError)?
        .into_iter()
        .map(|row| {
            (
                row.get::<_, String>("id"),
                row.get::<_, i64>("active_epoch"),
            )
        })
        .collect();
    Ok(Some(ShareDirectorySnapshot {
        record_version: job.get("record_version"),
        entry_type: job.get("entry_type"),
        generation_number: job.get("current_generation_number"),
        generation_id: job.get("current_generation_id"),
        record_hash: job.get("record_hash"),
        signer_key_version: job.get("signer_key_version"),
        signer_public_key: job.get("ed25519_public_key"),
        shares,
    }))
}

async fn subtree_snapshot(
    transaction: &deadpool_postgres::Transaction<'_>,
    root_node_id: &str,
    owner_id: &str,
) -> Result<Vec<SnapshotNode>> {
    let Some(tree) = walk_subtree(
        transaction,
        TreeWalkScope {
            owner_id,
            root_id: root_node_id,
            root_state: Some("active"),
            child_state: Some("active"),
            e2ee_state: Some("encrypted"),
            max_nodes: MAX_SHARE_TREE_NODES,
        },
    )
    .await
    .map_err(error::ErrorInternalServerError)?
    else {
        return Err(error::ErrorConflict(
            "shared subtree is empty or incomplete",
        ));
    };
    if tree.truncated {
        return Err(error::ErrorPayloadTooLarge(
            "shared subtree contains too many nodes",
        ));
    }
    let node_ids = tree
        .nodes
        .iter()
        .map(|node| node.id.as_str())
        .collect::<Vec<_>>();
    let hierarchy = tree
        .nodes
        .iter()
        .map(|node| (node.id.as_str(), (node.parent_id.as_deref(), node.depth)))
        .collect::<HashMap<_, _>>();
    let mut snapshot = Vec::with_capacity(node_ids.len());
    for ids in node_ids.chunks(TREE_MUTATION_BATCH_SIZE) {
        let rows = query_cached(
            transaction,
            "
                    SELECT files.id, files.entry_type,
                           files.current_generation_number,
                           files.current_generation_id,
                           heads.record_version, heads.record_hash
                    FROM unnest($1::text[]) WITH ORDINALITY AS requested(id, ordinal)
                    INNER JOIN visible_files AS files ON files.id = requested.id
                    INNER JOIN vault_node_heads AS heads ON heads.node_id = files.id
                    WHERE files.owner_id = $2
                      AND files.state = 'active'
                      AND files.e2ee_state = 'encrypted'
                    ORDER BY requested.ordinal
                ",
            &[&ids, &owner_id],
        )
        .await
        .map_err(error::ErrorInternalServerError)?;
        snapshot.extend(rows.into_iter().map(|row| {
            let node_id: String = row.get("id");
            let (parent_id, depth) = hierarchy
                .get(node_id.as_str())
                .copied()
                .unwrap_or((None, 0));
            SnapshotNode {
                node_id,
                parent_id: parent_id.map(str::to_owned),
                depth,
                entry_type: row.get("entry_type"),
                generation_number: row.get("current_generation_number"),
                generation_id: row.get("current_generation_id"),
                record_version: row.get("record_version"),
                record_hash: row.get("record_hash"),
            }
        }));
    }
    if snapshot.len() != node_ids.len() {
        return Err(error::ErrorConflict(
            "shared subtree is empty or incomplete",
        ));
    }
    Ok(snapshot)
}

fn snapshot_hash(snapshot: &[SnapshotNode]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(b"aeralyth/share-snapshot/v1");
    for node in snapshot {
        update_length_prefixed(&mut hasher, node.node_id.as_bytes());
        update_length_prefixed(&mut hasher, node.entry_type.as_bytes());
        hasher.update(node.generation_number.to_be_bytes());
        update_length_prefixed(
            &mut hasher,
            node.generation_id.as_deref().unwrap_or_default(),
        );
        hasher.update(node.record_version.to_be_bytes());
        update_length_prefixed(&mut hasher, &node.record_hash);
    }
    hasher.finalize().into()
}

fn share_record_hash(
    snapshot_hash: &[u8; 32],
    wrapper_commitment: &WrapperSetCommitment,
    envelopes: &[ShareEnvelopeMaterial],
    epoch: i64,
) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(b"aeralyth/share-record/v1");
    hasher.update(epoch.to_be_bytes());
    hasher.update(snapshot_hash);
    // Commitment proofs are emitted in canonical wrapper-hash order. Reuse that order instead
    // of cloning and sorting the same set again for the share-record commitment.
    for proof in &wrapper_commitment.proofs {
        hasher.update(proof.wrapper_hash);
    }
    let mut envelope_hashes = envelopes.iter().map(|value| value.hash).collect::<Vec<_>>();
    envelope_hashes.sort_unstable();
    for hash in envelope_hashes {
        hasher.update(hash);
    }
    hasher.finalize().into()
}

/// The live shares over a node: rooted at it or at one of its ancestors. A
/// node that does not exist yet is covered through the parent it is created
/// in. `$lock` closes the statement.
macro_rules! node_shares_query {
    ($lock:literal) => {
        concat!(
            "
                WITH RECURSIVE ancestors AS (
                  SELECT id, parent_id, ARRAY[id]::text[] AS visited_ids,
                         0::integer AS depth FROM visible_files AS files
                  WHERE id = COALESCE(
                      (SELECT existing.id FROM visible_files AS existing WHERE existing.id = $1),
                      $3::text
                    )
                    AND owner_id = $2
                  UNION ALL
                  SELECT parent.id, parent.parent_id,
                         child.visited_ids || parent.id, child.depth + 1
                  FROM visible_files AS parent
                  INNER JOIN ancestors AS child ON child.parent_id = parent.id
                  WHERE parent.owner_id = $2
                    AND child.depth < 100
                    AND NOT parent.id = ANY(child.visited_ids)
                )
                SELECT shares.id, shares.active_epoch,
                       shares.status = 'rotating' OR shares.publication_fenced AS blocked
                FROM vault_shares AS shares
                INNER JOIN ancestors ON ancestors.id = shares.root_node_id
                WHERE shares.owner_id = $2
                  AND (shares.status IN ('active', 'rotating') OR shares.publication_fenced)
                ORDER BY shares.id
            ",
            $lock
        )
    };
}
const NODE_SHARES_QUERY: &str = node_shares_query!("");
const LOCKED_NODE_SHARES_QUERY: &str = node_shares_query!("FOR SHARE OF shares");

fn has_inline_share_wrappers(decoded: &DecodedNodeRecord) -> bool {
    decoded
        .wrappers
        .iter()
        .any(|wrapper| matches!(wrapper.record.kind, 3 | 4))
}

/// Reads what `publication_share_wrappers` checks. Shares whose wrappers the
/// record already carries are locked until those wrappers are stored.
fn node_shares<'a>(
    decoded: &DecodedNodeRecord,
    node_id: &'a str,
    parent_id: Option<&'a str>,
    owner_id: &'a str,
) -> Statement<'a> {
    let query = if has_inline_share_wrappers(decoded) {
        LOCKED_NODE_SHARES_QUERY
    } else {
        NODE_SHARES_QUERY
    };
    statement(query)
        .bind(node_id)
        .bind(owner_id)
        .bind(parent_id)
}

fn reject_fenced_share_write(shares: &Outcome) -> Result<()> {
    if shares.rows.iter().any(|share| share.get("blocked")) {
        return Err(share_rotation_conflict());
    }
    Ok(())
}

fn share_rotation_conflict() -> actix_web::Error {
    error::ErrorConflict("a share epoch rotation is publishing; regenerate after it completes")
}

/// The share wrappers the record carries, and whether active shares still
/// need theirs. Wrappers sent with the record must match the active shares
/// exactly.
fn publication_share_wrappers<'a>(
    shares: &Outcome,
    decoded: &'a DecodedNodeRecord,
    node_id: &str,
    include_generation: bool,
) -> Result<(Vec<&'a ShareWrapperMaterial>, bool)> {
    if !has_inline_share_wrappers(decoded) {
        return Ok((Vec::new(), !shares.rows.is_empty()));
    }
    let mut expected = HashSet::new();
    for share in &shares.rows {
        let share_id: String = share.get("id");
        let epoch: i64 = share.get("active_epoch");
        expected.insert((share_id.clone(), epoch, 4_u64, None));
        if include_generation {
            expected.insert((
                share_id,
                epoch,
                3_u64,
                Some(decoded.verified.bootstrap.generation_id.to_vec()),
            ));
        }
    }

    let mut material = Vec::new();
    let mut actual = HashSet::new();
    for wrapper in &decoded.wrappers {
        let record = &wrapper.record;
        if !matches!(record.kind, 3 | 4) {
            continue;
        }
        if identifier(&record.node_id) != node_id
            || record.record_version != decoded.verified.bootstrap.record_version
        {
            return Err(error::ErrorBadRequest(
                "committed share wrapper targets another node record",
            ));
        }
        let share_id = record
            .share_id
            .as_ref()
            .map(identifier)
            .unwrap_or_default()
            .to_owned();
        let epoch = i64::try_from(record.epoch.unwrap_or_default())
            .map_err(|_| error::ErrorBadRequest("share epoch is invalid"))?;
        let generation_id = record.generation_id.map(Vec::from);
        if !actual.insert((share_id, epoch, record.kind, generation_id)) {
            return Err(error::ErrorBadRequest("share wrapper is duplicated"));
        }
        material.push(wrapper);
    }
    if actual != expected {
        return Err(error::ErrorConflict(
            "active shares changed; regenerate the node record with current share-epoch wrappers",
        ));
    }
    Ok((material, false))
}

/// The writes every new node record makes, in the order the record's foreign
/// keys need.
fn node_record_writes<'a>(
    owner_id: &'a str,
    decoded: &'a DecodedNodeRecord,
    share_wrappers: &[&ShareWrapperMaterial],
    share_sync_required: bool,
) -> Result<Vec<Statement<'a>>> {
    let record_version = i64::try_from(decoded.verified.bootstrap.record_version)
        .map_err(|_| error::ErrorBadRequest("record version is invalid"))?;
    let mut writes = vec![
        node_record_insert(owner_id, decoded, record_version)?,
        share_sync_job_write(
            &decoded.verified.bootstrap.node_id,
            owner_id,
            record_version,
            share_sync_required,
        ),
    ];
    for material in &decoded.wrappers {
        if matches!(material.record.kind, 1 | 2) {
            writes.push(owner_wrapper_insert(owner_id, material)?);
        }
    }
    for wrappers in share_wrappers.chunks(TREE_MUTATION_BATCH_SIZE) {
        writes.push(share_wrapper_insert(wrappers, None, "bootstrap")?);
    }
    writes.push(node_head_write(owner_id, decoded, record_version));
    writes.extend(superseded_record_prune([(
        decoded.verified.bootstrap.node_id.as_str(),
        record_version,
    )]));
    Ok(writes)
}

fn share_sync_job_write<'a>(
    node_id: &'a str,
    owner_id: &'a str,
    record_version: i64,
    required: bool,
) -> Statement<'a> {
    if required {
        statement(
            "
                    INSERT INTO vault_share_sync_jobs (
                      node_id, owner_id, record_version
                    ) VALUES ($1, $2, $3)
                    ON CONFLICT (node_id) DO UPDATE SET
                      owner_id = EXCLUDED.owner_id,
                      record_version = EXCLUDED.record_version,
                      attempts = 0,
                      last_error = NULL,
                      updated_at = now()
                ",
        )
        .bind(node_id)
        .bind(owner_id)
        .bind(record_version)
    } else {
        statement("DELETE FROM vault_share_sync_jobs WHERE node_id = $1 AND owner_id = $2")
            .bind(node_id)
            .bind(owner_id)
    }
}

async fn insert_share_wrappers<'a>(
    transaction: &deadpool_postgres::Transaction<'_>,
    wrappers: impl IntoIterator<Item = &'a ShareWrapperMaterial>,
    commitment: Option<(&WrapperSetCommitment, &'static str)>,
) -> Result<()> {
    let wrappers = wrappers.into_iter().collect::<Vec<_>>();
    let proofs = commitment.map(|(value, _)| WrapperProofs {
        commitment: value,
        indexes: value
            .proofs
            .iter()
            .enumerate()
            .map(|(index, proof)| (proof.wrapper_hash, index))
            .collect(),
    });
    let commitment_source = commitment.map(|(_, source)| source).unwrap_or("bootstrap");

    for wrappers in wrappers.chunks(TREE_MUTATION_BATCH_SIZE) {
        pipeline(
            transaction,
            [share_wrapper_insert(
                wrappers,
                proofs.as_ref(),
                commitment_source,
            )?],
        )
        .await
        .map_err(share_write_error)?;
    }
    Ok(())
}

struct WrapperProofs<'a> {
    commitment: &'a WrapperSetCommitment,
    indexes: HashMap<[u8; 32], usize>,
}

/// Stores one bounded chunk of share wrappers.
fn share_wrapper_insert<'a>(
    wrappers: &[&ShareWrapperMaterial],
    proofs: Option<&WrapperProofs<'a>>,
    commitment_source: &'static str,
) -> Result<Statement<'a>> {
    let mut wrapper_ids = Vec::with_capacity(wrappers.len());
    let mut share_ids = Vec::with_capacity(wrappers.len());
    let mut epochs = Vec::with_capacity(wrappers.len());
    let mut node_ids = Vec::with_capacity(wrappers.len());
    let mut generation_ids = Vec::with_capacity(wrappers.len());
    let mut wrapper_kinds = Vec::with_capacity(wrappers.len());
    let mut record_versions = Vec::with_capacity(wrappers.len());
    let mut canonical_records = Vec::with_capacity(wrappers.len());
    let mut wrapper_hashes = Vec::with_capacity(wrappers.len());
    let mut leaf_indices = Vec::with_capacity(wrappers.len());
    let mut merkle_proofs: Vec<Option<&'a [u8]>> = Vec::with_capacity(wrappers.len());

    for wrapper in wrappers {
        let epoch = i64::try_from(wrapper.record.epoch.unwrap_or_default())
            .map_err(|_| error::ErrorBadRequest("share epoch is invalid"))?;
        let (leaf_index, merkle_proof) = if let Some(proofs) = proofs {
            let Some(index) = proofs.indexes.get(&wrapper.hash) else {
                return Err(error::ErrorInternalServerError(
                    "share wrapper proof is missing",
                ));
            };
            let proof = &proofs.commitment.proofs[*index];
            (Some(proof.leaf_index), Some(proof.proof.as_slice()))
        } else {
            (None, None)
        };

        wrapper_ids.push(wrapper.record.wrapper_id.to_vec());
        share_ids.push(
            wrapper
                .record
                .share_id
                .as_ref()
                .map(identifier)
                .unwrap_or_default()
                .to_owned(),
        );
        epochs.push(epoch);
        node_ids.push(identifier(&wrapper.record.node_id).to_owned());
        generation_ids.push(wrapper.record.generation_id.map(|value| value.to_vec()));
        wrapper_kinds.push(if wrapper.record.kind == 3 {
            "generation_dek"
        } else {
            "metadata"
        });
        record_versions.push(wrapper.record.record_version as i64);
        canonical_records.push(wrapper.canonical.to_vec());
        wrapper_hashes.push(wrapper.hash.to_vec());
        leaf_indices.push(leaf_index);
        merkle_proofs.push(merkle_proof);
    }

    Ok(statement(
        "
            INSERT INTO vault_share_wrappers (
              wrapper_id, share_id, epoch, node_id, generation_id,
              wrapper_kind, record_version, canonical_cbor, wrapper_hash,
              merkle_leaf_index, merkle_proof, commitment_source
            )
            SELECT batch.wrapper_id, batch.share_id, batch.epoch,
                   batch.node_id, batch.generation_id, batch.wrapper_kind,
                   batch.record_version, batch.canonical_cbor,
                   batch.wrapper_hash, batch.merkle_leaf_index,
                   batch.merkle_proof, $12
            FROM unnest(
              $1::bytea[], $2::text[], $3::bigint[], $4::text[],
              $5::bytea[], $6::text[], $7::bigint[], $8::bytea[],
              $9::bytea[], $10::integer[], $11::bytea[]
            ) AS batch(
              wrapper_id, share_id, epoch, node_id, generation_id,
              wrapper_kind, record_version, canonical_cbor, wrapper_hash,
              merkle_leaf_index, merkle_proof
            )
            ",
    )
    .bind(wrapper_ids)
    .bind(share_ids)
    .bind(epochs)
    .bind(node_ids)
    .bind(generation_ids)
    .bind(wrapper_kinds)
    .bind(record_versions)
    .bind(canonical_records)
    .bind(wrapper_hashes)
    .bind(leaf_indices)
    .bind(merkle_proofs)
    .bind(commitment_source))
}

async fn insert_share_envelopes(
    transaction: &deadpool_postgres::Transaction<'_>,
    envelopes: &[ShareEnvelopeMaterial],
) -> Result<()> {
    if envelopes.is_empty() {
        return Ok(());
    }

    let mut envelope_ids = Vec::with_capacity(envelopes.len());
    let mut share_ids = Vec::with_capacity(envelopes.len());
    let mut epochs = Vec::with_capacity(envelopes.len());
    let mut sender_ids = Vec::with_capacity(envelopes.len());
    let mut sender_key_versions = Vec::with_capacity(envelopes.len());
    let mut recipient_ids = Vec::with_capacity(envelopes.len());
    let mut recipient_key_versions = Vec::with_capacity(envelopes.len());
    let mut node_ids = Vec::with_capacity(envelopes.len());
    let mut generation_scopes = Vec::with_capacity(envelopes.len());
    let mut record_versions = Vec::with_capacity(envelopes.len());
    let mut previous_record_hashes = Vec::with_capacity(envelopes.len());
    let mut encapsulated_keys = Vec::with_capacity(envelopes.len());
    let mut ciphertexts = Vec::with_capacity(envelopes.len());
    let mut canonical_records = Vec::with_capacity(envelopes.len());
    let mut signatures = Vec::with_capacity(envelopes.len());
    let mut envelope_hashes = Vec::with_capacity(envelopes.len());

    for envelope in envelopes {
        let record = &envelope.record;
        envelope_ids.push(record.envelope_id.to_vec());
        share_ids.push(identifier(&record.share_id).to_owned());
        epochs.push(record.epoch as i64);
        sender_ids.push(identifier(&record.sender_id).to_owned());
        sender_key_versions.push(record.sender_key_version as i64);
        recipient_ids.push(identifier(&record.recipient_id).to_owned());
        recipient_key_versions.push(record.recipient_key_version as i64);
        node_ids.push(identifier(&record.node_id).to_owned());
        generation_scopes.push(record.generation_scope.map(|value| value as i64));
        record_versions.push(record.record_version as i64);
        previous_record_hashes.push(record.previous_record_hash.map(|value| value.to_vec()));
        encapsulated_keys.push(record.encapsulated_key.to_vec());
        ciphertexts.push(record.ciphertext.to_vec());
        canonical_records.push(envelope.canonical.to_vec());
        signatures.push(envelope.signature.to_vec());
        envelope_hashes.push(envelope.hash.to_vec());
    }

    execute_cached(
        transaction,
        "
            INSERT INTO vault_share_envelopes (
              envelope_id, share_id, epoch, sender_id,
              sender_key_version, recipient_id, recipient_key_version,
              node_id, permissions, generation_scope, record_version,
              previous_record_hash, encapsulated_key, ciphertext,
              canonical_cbor, signature, envelope_hash
            )
            SELECT batch.envelope_id, batch.share_id, batch.epoch,
                   batch.sender_id, batch.sender_key_version,
                   batch.recipient_id, batch.recipient_key_version,
                   batch.node_id, 'read', batch.generation_scope,
                   batch.record_version, batch.previous_record_hash,
                   batch.encapsulated_key, batch.ciphertext,
                   batch.canonical_cbor, batch.signature, batch.envelope_hash
            FROM unnest(
              $1::bytea[], $2::text[], $3::bigint[], $4::text[],
              $5::bigint[], $6::text[], $7::bigint[], $8::text[],
              $9::bigint[], $10::bigint[], $11::bytea[], $12::bytea[],
              $13::bytea[], $14::bytea[], $15::bytea[], $16::bytea[]
            ) AS batch(
              envelope_id, share_id, epoch, sender_id,
              sender_key_version, recipient_id, recipient_key_version,
              node_id, generation_scope, record_version,
              previous_record_hash, encapsulated_key, ciphertext,
              canonical_cbor, signature, envelope_hash
            )
            ",
        &[
            &envelope_ids,
            &share_ids,
            &epochs,
            &sender_ids,
            &sender_key_versions,
            &recipient_ids,
            &recipient_key_versions,
            &node_ids,
            &generation_scopes,
            &record_versions,
            &previous_record_hashes,
            &encapsulated_keys,
            &ciphertexts,
            &canonical_records,
            &signatures,
            &envelope_hashes,
        ],
    )
    .await
    .map_err(share_write_error)?;
    Ok(())
}

fn snapshot_response(node: SnapshotNode) -> EpochNodeSnapshot {
    EpochNodeSnapshot {
        node_id: node.node_id,
        parent_id: node.parent_id,
        depth: node.depth,
        entry_type: node.entry_type,
        generation_number: node.generation_number,
        generation_id: node.generation_id.map(encode_bytes),
        record_version: node.record_version,
        record_hash: encode_bytes(node.record_hash),
    }
}

fn update_length_prefixed(hasher: &mut Sha256, value: &[u8]) {
    hasher.update((value.len() as u32).to_be_bytes());
    hasher.update(value);
}

fn share_authorization_version(
    share_id: &str,
    epoch: i64,
    recipient_id: &str,
    recipient_key_version: i64,
    share_record_version: i64,
    envelope_hash: &[u8],
) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(b"aeralyth/share-authorization/v1");
    update_length_prefixed(&mut hasher, share_id.as_bytes());
    hasher.update(epoch.to_be_bytes());
    update_length_prefixed(&mut hasher, recipient_id.as_bytes());
    hasher.update(recipient_key_version.to_be_bytes());
    hasher.update(share_record_version.to_be_bytes());
    update_length_prefixed(&mut hasher, envelope_hash);
    hasher.finalize().into()
}

/// What the bucket stored for a single PUT, checked against the upload. A
/// folder stores nothing.
async fn stored_object_metadata(
    state: &AppState,
    user: &SessionPrincipal,
    upload: &VaultUpload,
) -> Result<Option<ObjectMetadata>> {
    if upload.mode == "none" {
        return Ok(None);
    }
    let object_key = upload
        .object_key
        .as_deref()
        .ok_or_else(|| error::ErrorInternalServerError("object key is missing"))?;
    let metadata = state
        .storage_operations
        .run(&user.id, state.storage.object_metadata(object_key))
        .await?
        .map_err(error::ErrorBadGateway)?;
    verify_object_metadata(upload, metadata).map(Some)
}

/// Claims a multipart upload and assembles its object.
async fn complete_multipart_object(
    state: &AppState,
    user: &SessionPrincipal,
    upload: &VaultUpload,
    parts: &[UploadedPart],
) -> Result<ObjectMetadata> {
    let object_key = upload
        .object_key
        .as_deref()
        .ok_or_else(|| error::ErrorInternalServerError("object key is missing"))?;
    if upload.status == "pending" {
        let claimed = state
            .db
            .execute(
                "UPDATE vault_uploads SET status = 'completing', expires_at = now() + interval '10 minutes' WHERE id = $1 AND owner_id = $2 AND status = 'pending' AND expires_at > now()",
                &[&upload.id, &user.id],
            )
            .await
            .map_err(crate::db::http_error)?;
        if claimed != 1 {
            return Err(error::ErrorConflict("upload state changed; retry"));
        }
    }
    state.db.release_request_connection().await;
    let multipart_id = upload
        .multipart_upload_id
        .as_deref()
        .ok_or_else(|| error::ErrorInternalServerError("multipart upload id is missing"))?;
    let completed = state
        .storage_operations
        .run(
            &user.id,
            state.storage.complete_multipart(
                object_key,
                multipart_id,
                parts,
                u64::try_from(upload.ciphertext_length)
                    .map_err(|_| error::ErrorInternalServerError("invalid ciphertext length"))?,
            ),
        )
        .await?;
    let complete_error = match completed {
        Ok(metadata) => return verify_object_metadata(upload, metadata),
        Err(complete_error) => complete_error,
    };
    match state
        .storage_operations
        .run(&user.id, state.storage.object_metadata(object_key))
        .await?
    {
        Ok(metadata) => verify_object_metadata(upload, metadata),
        Err(metadata_error) if metadata_error.is_not_found() => {
            state
                .db
                .execute(
                    "UPDATE vault_uploads SET status = 'pending', expires_at = now() + interval '1 hour' WHERE id = $1 AND owner_id = $2 AND status = 'completing'",
                    &[&upload.id, &user.id],
                )
                .await
                .map_err(crate::db::http_error)?;
            Err(error::ErrorBadGateway(complete_error))
        }
        Err(metadata_error) => {
            log::warn!(
                "encrypted upload {} completion is uncertain: {}; metadata: {}",
                upload.id,
                complete_error,
                metadata_error
            );
            Err(error::ErrorServiceUnavailable(
                "upload completion is being reconciled; retry shortly",
            ))
        }
    }
}

fn verify_object_metadata(
    upload: &VaultUpload,
    metadata: ObjectMetadata,
) -> Result<ObjectMetadata> {
    if u64::try_from(upload.ciphertext_length).ok() != Some(metadata.size_bytes) {
        return Err(error::ErrorBadRequest(
            "ciphertext object length does not match the signed generation",
        ));
    }
    if upload.mode == "single"
        && upload.checksum_sha256.as_deref() != metadata.checksum_sha256.as_deref()
    {
        return Err(error::ErrorBadRequest(
            "ciphertext object checksum verification failed",
        ));
    }
    Ok(metadata)
}

/// Publishes one staged upload, or returns `None` when another request
/// already did.
async fn publish_record_transaction(
    state: &AppState,
    request: &HttpRequest,
    user: &SessionPrincipal,
    upload: &VaultUpload,
    identities: &[SigningIdentity],
    decoded: &DecodedNodeRecord,
    metadata: Option<&ObjectMetadata>,
) -> Result<Option<PublishResponse>> {
    let mut client = state.db.get().await.map_err(crate::db::http_error)?;
    let transaction = client
        .transaction()
        .await
        .map_err(error::ErrorInternalServerError)?;
    let recheck = SessionRecheck::new(state, request, user)?;
    let [staged, node, head, shares, usage] = publication_reads(&user.id, upload, decoded);
    let [
        _,
        session,
        active_identities,
        staged,
        node,
        head,
        shares,
        usage,
    ] = pipeline(
        &transaction,
        [
            share_topology_lock(&user.id),
            recheck.statement(),
            signing_identities(&user.id),
            staged,
            node,
            head,
            shares,
            usage,
        ],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    recheck.confirm(&session)?;
    confirm_signing_identities(identities, &active_identities)?;
    if staged
        .first()
        .is_some_and(|staged| staged.get::<_, String>("status") == "published")
    {
        return Ok(None);
    }
    let published = publish_record_in_transaction(
        &transaction,
        user,
        upload,
        decoded,
        metadata,
        [staged, node, head, shares, usage],
        state.config.metadata_quota_bytes,
    )
    .await?;
    transaction
        .commit()
        .await
        .map_err(error::ErrorInternalServerError)?;
    Ok(Some(published))
}

/// The rows a publication checks and locks, in the order every publication
/// takes them, and the account's use of its allowance before it. The owner's
/// share-topology lock must come first.
///
/// A publication keeps its node locked until it has written the record, which
/// updates the owner's usage row. An upload that starts takes that usage row
/// first and then refers to its parent folder. Nodes are therefore locked in
/// the mode that lets others refer to them, or both would wait forever.
fn publication_reads<'a>(
    owner_id: &'a str,
    upload: &'a VaultUpload,
    decoded: &DecodedNodeRecord,
) -> [Statement<'a>; 5] {
    [
        statement(
            "
                SELECT status, status <> 'pending' OR expires_at > now() AS live
                FROM vault_uploads
                WHERE id = $1 AND owner_id = $2
                FOR UPDATE
            ",
        )
        .bind(&upload.id)
        .bind(owner_id),
        statement(
            "
                SELECT parent_id, entry_type, e2ee_state,
                       current_generation_number, current_generation_id,
                       storage_name
                FROM visible_files AS files
                WHERE id = $1 AND owner_id = $2
                FOR NO KEY UPDATE
            ",
        )
        .bind(&upload.node_id)
        .bind(owner_id),
        locked_node_head(&upload.node_id, owner_id),
        node_shares(
            decoded,
            &upload.node_id,
            upload.parent_id.as_deref(),
            owner_id,
        ),
        metadata_usage(owner_id),
    ]
}

fn locked_node_head<'a>(node_id: &'a str, owner_id: &'a str) -> Statement<'a> {
    statement(
        "
            SELECT record_version, record_hash FROM vault_node_heads
            WHERE node_id = $1 AND owner_id = $2
            FOR UPDATE
        ",
    )
    .bind(node_id)
    .bind(owner_id)
}

/// A new node can have an id that is already taken.
fn node_insert_error(failure: tokio_postgres::Error, message: &'static str) -> actix_web::Error {
    let taken = failure.as_db_error().is_some_and(|failure| {
        *failure.code() == tokio_postgres::error::SqlState::UNIQUE_VIOLATION
            && failure.constraint() == Some("files_pkey")
    });
    if taken {
        error::ErrorConflict(message)
    } else {
        error::ErrorInternalServerError(failure)
    }
}

/// Publishes one staged upload inside a transaction that already holds the
/// owner's share-topology lock, from the outcomes of `publication_reads`.
async fn publish_record_in_transaction(
    transaction: &impl GenericClient,
    user: &SessionPrincipal,
    upload: &VaultUpload,
    decoded: &DecodedNodeRecord,
    metadata: Option<&ObjectMetadata>,
    [staged, node, head, shares, usage]: [Outcome; 5],
    metadata_quota_bytes: u64,
) -> Result<PublishResponse> {
    let upload_status = staged
        .first()
        .filter(|row| row.get("live"))
        .map(|row| row.get::<_, String>("status"));
    if !matches!(upload_status.as_deref(), Some("pending" | "completing")) {
        return Err(error::ErrorConflict("upload state changed; retry"));
    }
    let existing = node.first();

    let mut is_migration = false;
    if let Some(existing) = existing {
        if existing.get::<_, String>("entry_type") != upload.entry_type
            || existing.get::<_, Option<String>>("parent_id") != upload.parent_id
        {
            return Err(error::ErrorConflict("node identity changed"));
        }
        match existing.get::<_, String>("e2ee_state").as_str() {
            "encrypted" => {}
            "staged" => {
                let migration = query_opt_cached(
                    transaction,
                    "
                            SELECT state FROM vault_migrations
                            WHERE node_id = $1 AND owner_id = $2
                            FOR UPDATE
                        ",
                    &[&upload.node_id, &user.id],
                )
                .await
                .map_err(error::ErrorInternalServerError)?;
                if migration
                    .as_ref()
                    .map(|row| row.get::<_, String>("state"))
                    .as_deref()
                    != Some("encrypting")
                    || upload.generation_number != 1
                    || decoded.verified.bootstrap.record_version != 1
                {
                    return Err(error::ErrorConflict("legacy migration state changed"));
                }
                is_migration = true;
            }
            _ => return Err(error::ErrorConflict("node identity changed")),
        }
    } else if upload.generation_number != 1 || decoded.verified.bootstrap.record_version != 1 {
        return Err(error::ErrorConflict(
            "a new node must start at generation and record version one",
        ));
    }

    match head.first() {
        Some(head) => validate_head_cas(
            head.get("record_version"),
            head.get::<_, Vec<u8>>("record_hash").as_slice(),
            &decoded.verified.bootstrap,
        )?,
        None if decoded.verified.bootstrap.record_version == 1
            && decoded.verified.bootstrap.previous_record_hash.is_none() => {}
        None => {
            return Err(error::ErrorConflict(
                "node head changed; regenerate the record",
            ));
        }
    }
    if let Some(existing) = existing
        && !is_migration
    {
        let current_generation: Option<i64> = existing.get("current_generation_number");
        if current_generation.map(|value| value + 1) != Some(upload.generation_number) {
            return Err(error::ErrorConflict(
                "node generation changed; regenerate the upload",
            ));
        }
    }
    reject_fenced_share_write(&shares)?;
    validate_owner_wrappers(decoded, upload.parent_id.as_deref())?;
    let (committed_share_wrappers, share_sync_required) = publication_share_wrappers(
        &shares,
        decoded,
        &upload.node_id,
        upload.entry_type == "file",
    )?;

    let storage_name = upload
        .object_key
        .clone()
        .unwrap_or_else(|| format!("vault-folder/{}", upload.node_id));
    let original_name = format!(
        "encrypted-{}",
        upload.node_id.chars().rev().take(8).collect::<String>()
    );
    let object_checksum = metadata.and_then(|value| value.checksum_sha256.as_deref());
    let object_etag = metadata.and_then(|value| value.etag.as_deref());
    let mut writes = Vec::with_capacity(14);
    if let Some(existing) = existing {
        let old_storage_name: String = existing.get("storage_name");
        writes.push(
            statement(
                "
                    UPDATE files
                    SET original_name = $1,
                        storage_name = $2, mime_type = 'application/octet-stream',
                        size_bytes = $3, checksum_sha256 = $4, object_etag = $5,
                        e2ee_state = 'encrypted', current_generation_number = $6,
                        current_generation_id = $7, updated_at = now()
                    WHERE id = $8 AND owner_id = $9
                ",
            )
            .bind(&original_name)
            .bind(&storage_name)
            .bind(upload.ciphertext_length)
            .bind(object_checksum)
            .bind(object_etag)
            .bind(upload.generation_number)
            .bind(&upload.generation_id)
            .bind(&upload.node_id)
            .bind(&user.id),
        );
        if upload.entry_type == "file" && old_storage_name != storage_name {
            writes.push(
                statement("UPDATE vault_object_generations SET status = 'retired', retired_at = now() WHERE node_id = $1 AND status = 'published'")
                    .bind(&upload.node_id),
            );
            writes.push(
                statement("INSERT INTO storage_deletion_jobs (object_key) VALUES ($1) ON CONFLICT (object_key) DO NOTHING")
                    .bind(stored_object_key(&user.id, &old_storage_name)),
            );
        }
        if is_migration {
            let migration_state = if upload.entry_type == "file" {
                "cleanup_queued"
            } else {
                "complete"
            };
            writes.push(
                statement(
                    "
                        UPDATE vault_migrations
                        SET staged_object_key = $1, state = $2,
                            last_error = NULL, updated_at = now()
                        WHERE node_id = $3 AND owner_id = $4
                    ",
                )
                .bind(&upload.object_key)
                .bind(migration_state)
                .bind(&upload.node_id)
                .bind(&user.id),
            );
        }
    } else {
        writes.push(
            statement(
                "
                    INSERT INTO files (
                      id, owner_id, original_name, storage_name, mime_type,
                      size_bytes, entry_type, parent_id, checksum_sha256,
                      object_etag, e2ee_state, current_generation_number,
                      current_generation_id
                    )
                    VALUES ($1, $2, $3, $4, 'application/octet-stream', $5, $6, $7, $8, $9, 'encrypted', $10, $11)
                ",
            )
            .bind(&upload.node_id)
            .bind(&user.id)
            .bind(&original_name)
            .bind(&storage_name)
            .bind(upload.ciphertext_length)
            .bind(&upload.entry_type)
            .bind(&upload.parent_id)
            .bind(object_checksum)
            .bind(object_etag)
            .bind(upload.generation_number)
            .bind(&upload.generation_id),
        );
    }

    writes.extend(node_record_writes(
        &user.id,
        decoded,
        &committed_share_wrappers,
        share_sync_required,
    )?);
    if upload.entry_type == "file" {
        writes.push(
            statement(
                "
                    INSERT INTO vault_object_generations (
                      node_id, owner_id, generation_number, generation_id,
                      object_key, ciphertext_length, chunk_count,
                      ciphertext_merkle_root, status
                    )
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'published')
                ",
            )
            .bind(&upload.node_id)
            .bind(&user.id)
            .bind(upload.generation_number)
            .bind(&upload.generation_id)
            .bind(&storage_name)
            .bind(upload.ciphertext_length)
            .bind(upload.chunk_count)
            .bind(decoded.verified.bootstrap.ciphertext_merkle_root.as_slice()),
        );
    }
    if upload.entry_type == "file"
        && !is_migration
        && let Some(parent_id) = upload.parent_id.as_deref()
    {
        writes.push(ancestor_collections_touch(parent_id, &user.id));
    }
    writes.push(
        statement("UPDATE vault_uploads SET status = 'published', published_at = now() WHERE id = $1 AND owner_id = $2 AND status IN ('pending', 'completing')")
            .bind(&upload.id)
            .bind(&user.id),
    );
    let published = writes.len() - 1;
    writes.push(metadata_usage(&user.id));
    let written = pipeline_all(transaction, &writes)
        .await
        .map_err(|failure| node_insert_error(failure, "node identity changed"))?;
    if written[published].affected != 1 {
        return Err(error::ErrorConflict("upload state changed; retry"));
    }
    confirm_metadata_allowance(metadata_quota_bytes, &usage, written.last())?;

    Ok(PublishResponse {
        node_id: upload.node_id.clone(),
        generation_number: upload.generation_number,
        generation_id: encode_bytes(&upload.generation_id),
        record_version: decoded.verified.bootstrap.record_version as i64,
        record_hash: encode_bytes(decoded.verified.record_hash),
        share_sync_required,
    })
}

/// A signing key version and its Ed25519 public key.
type SigningIdentity = (i64, Vec<u8>);

fn signing_identities(user_id: &str) -> Statement<'_> {
    statement(ACTIVE_SIGNING_IDENTITIES_QUERY).bind(user_id)
}

fn signing_identity(row: &tokio_postgres::Row) -> SigningIdentity {
    (row.get("key_version"), row.get("ed25519_public_key"))
}

/// The keys a record was verified with are read before its body arrives. The
/// transaction that publishes it asks again.
fn confirm_signing_identities(verified_with: &[SigningIdentity], active: &Outcome) -> Result<()> {
    let active = active.rows.iter().map(signing_identity).collect::<Vec<_>>();
    if verified_with
        .iter()
        .any(|identity| !active.contains(identity))
    {
        return Err(error::ErrorForbidden("signing identity is not active"));
    }
    Ok(())
}

const ACTIVE_SIGNING_IDENTITIES_QUERY: &str = "
    SELECT key_version, ed25519_public_key
    FROM vault_identity_keys
    WHERE user_id = $1 AND status = 'active'
";

/// The caller's active signing keys, read before CPU validation so no
/// database lease is held while records are verified.
async fn active_signing_identities(
    state: &AppState,
    user: &SessionPrincipal,
) -> Result<Vec<SigningIdentity>> {
    Ok(state
        .db
        .query(ACTIVE_SIGNING_IDENTITIES_QUERY, &[&user.id])
        .await
        .map_err(crate::db::http_error)?
        .iter()
        .map(signing_identity)
        .collect())
}

async fn decode_and_verify_node_record(
    state: &AppState,
    user: &SessionPrincipal,
    body: NodePublication,
    identities: &[SigningIdentity],
) -> Result<DecodedNodeRecord> {
    let identities = identities.to_vec();
    state
        .vault_validation
        .run(&user.id, move || {
            validate_node_publication_material(body, identities)
        })
        .await
        .map_err(vault_validation_error)?
        .map_err(|(forbidden, message)| {
            if forbidden {
                error::ErrorForbidden(message)
            } else {
                error::ErrorBadRequest(message)
            }
        })
}

async fn decode_and_verify_folder_batch(
    state: &AppState,
    user: &SessionPrincipal,
    records: Vec<NodePublication>,
    identities: &[SigningIdentity],
) -> Result<Vec<DecodedNodeRecord>> {
    let identities = identities.to_vec();
    state
        .vault_validation
        .run(&user.id, move || {
            records
                .into_iter()
                .map(|record| validate_node_publication_material(record, identities.clone()))
                .collect::<std::result::Result<Vec<_>, _>>()
        })
        .await
        .map_err(vault_validation_error)?
        .map_err(|(forbidden, message)| {
            if forbidden {
                error::ErrorForbidden(message)
            } else {
                error::ErrorBadRequest(message)
            }
        })
}

async fn publish_folder_batch_transaction(
    state: &AppState,
    request: &HttpRequest,
    user: &SessionPrincipal,
    identities: &[SigningIdentity],
    decoded: &[DecodedNodeRecord],
) -> Result<Vec<PublishResponse>> {
    if decoded.is_empty() || decoded.len() > 100 {
        return Err(error::ErrorBadRequest(
            "folder publication batch size is invalid",
        ));
    }

    let empty_ciphertext_root = sha256(&[]);
    let mut node_ids = Vec::with_capacity(decoded.len());
    let mut parent_ids = Vec::with_capacity(decoded.len());
    let mut generation_ids = Vec::with_capacity(decoded.len());
    let mut record_hashes = Vec::with_capacity(decoded.len());
    let mut bootstrap_cbors = Vec::with_capacity(decoded.len());
    let mut signatures = Vec::with_capacity(decoded.len());
    let mut encrypted_manifests = Vec::with_capacity(decoded.len());
    let mut manifest_hashes = Vec::with_capacity(decoded.len());
    let mut signer_key_versions = Vec::with_capacity(decoded.len());
    let mut wrapper_ids = Vec::with_capacity(decoded.len());
    let mut wrapper_kinds = Vec::with_capacity(decoded.len());
    let mut wrapper_cbors = Vec::with_capacity(decoded.len());
    let mut wrapper_hashes = Vec::with_capacity(decoded.len());
    let mut unique_node_ids = HashSet::with_capacity(decoded.len());
    let mut unique_wrapper_ids = HashSet::with_capacity(decoded.len());

    for record in decoded {
        let bootstrap = &record.verified.bootstrap;
        validate_node_id(&bootstrap.node_id)?;
        if bootstrap.generation_number != 1
            || bootstrap.record_version != 1
            || bootstrap.previous_record_hash.is_some()
            || bootstrap.ciphertext_length != 0
            || bootstrap.ciphertext_merkle_root != empty_ciphertext_root
        {
            return Err(error::ErrorBadRequest(
                "a new folder record must use an empty first generation",
            ));
        }
        if record.wrappers.len() != 1 {
            return Err(error::ErrorBadRequest(
                "a folder batch record must contain only its owner wrapper",
            ));
        }
        let wrapper = &record.wrappers[0];
        if !matches!(wrapper.record.kind, 1 | 2) {
            return Err(error::ErrorBadRequest(
                "a folder batch record must contain an owner wrapper",
            ));
        }
        let parent_id = wrapper
            .record
            .parent_node_id
            .as_ref()
            .map(|value| identifier(value).to_owned());
        validate_owner_wrappers(record, parent_id.as_deref())?;
        if !unique_node_ids.insert(bootstrap.node_id.clone())
            || !unique_wrapper_ids.insert(wrapper.record.wrapper_id)
        {
            return Err(error::ErrorBadRequest(
                "folder publication batch contains duplicate identities",
            ));
        }

        node_ids.push(bootstrap.node_id.clone());
        parent_ids.push(parent_id);
        generation_ids.push(bootstrap.generation_id.to_vec());
        record_hashes.push(record.verified.record_hash.to_vec());
        bootstrap_cbors.push(record.bootstrap_cbor.to_vec());
        signatures.push(record.signature.to_vec());
        encrypted_manifests.push(record.encrypted_manifest.to_vec());
        manifest_hashes.push(bootstrap.manifest_hash.to_vec());
        signer_key_versions.push(
            i64::try_from(bootstrap.signer_key_version)
                .map_err(|_| error::ErrorBadRequest("folder signer key version is invalid"))?,
        );
        wrapper_ids.push(wrapper.record.wrapper_id.to_vec());
        wrapper_kinds.push(if wrapper.record.kind == 1 {
            "account_root".to_owned()
        } else {
            "parent_node".to_owned()
        });
        wrapper_cbors.push(wrapper.canonical.to_vec());
        wrapper_hashes.push(wrapper.hash.to_vec());
    }

    let batch_node_ids = node_ids.iter().cloned().collect::<HashSet<_>>();
    let mut earlier_node_ids = HashSet::with_capacity(node_ids.len());
    let mut external_parent_ids = HashSet::new();
    for (node_id, parent_id) in node_ids.iter().zip(&parent_ids) {
        if let Some(parent_id) = parent_id {
            validate_node_id(parent_id)?;
            if batch_node_ids.contains(parent_id) {
                if !earlier_node_ids.contains(parent_id) {
                    return Err(error::ErrorBadRequest(
                        "folder batch is not ordered with parents before children",
                    ));
                }
            } else {
                external_parent_ids.insert(parent_id.clone());
            }
        }
        earlier_node_ids.insert(node_id.clone());
    }

    let mut client = state.db.get().await.map_err(crate::db::http_error)?;
    let transaction = client
        .transaction()
        .await
        .map_err(error::ErrorInternalServerError)?;
    let external_parent_ids = external_parent_ids.into_iter().collect::<Vec<_>>();
    let recheck = SessionRecheck::new(state, request, user)?;
    let [_, session, active_identities, existing, parents, usage] = pipeline(
        &transaction,
        [
            share_topology_lock(&user.id),
            recheck.statement(),
            signing_identities(&user.id),
            statement(
                "
                SELECT files.id, files.parent_id, files.entry_type,
                       files.state, files.e2ee_state, files.size_bytes,
                       files.current_generation_number, files.current_generation_id,
                       heads.record_version, heads.record_hash,
                       EXISTS (
                         SELECT 1 FROM vault_share_sync_jobs AS jobs
                         WHERE jobs.node_id = files.id
                           AND jobs.record_version = heads.record_version
                       ) AS share_sync_required
                FROM visible_files AS files
                LEFT JOIN vault_node_heads AS heads ON heads.node_id = files.id
                WHERE files.id = ANY($1::text[]) AND files.owner_id = $2
                FOR UPDATE OF files
            ",
            )
            .bind(&node_ids)
            .bind(&user.id),
            statement(
                "
                    SELECT id, entry_type, state, e2ee_state
                    FROM visible_files AS files
                    WHERE id = ANY($1::text[]) AND owner_id = $2
                    FOR SHARE
                ",
            )
            .bind(&external_parent_ids)
            .bind(&user.id),
            metadata_usage(&user.id),
        ],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    recheck.confirm(&session)?;
    confirm_signing_identities(identities, &active_identities)?;
    let existing = existing.rows;
    if !existing.is_empty() {
        if existing.len() != node_ids.len() {
            return Err(error::ErrorConflict(
                "folder batch was only partially published",
            ));
        }
        let rows = existing
            .into_iter()
            .map(|row| (row.get::<_, String>("id"), row))
            .collect::<HashMap<_, _>>();
        let mut response = Vec::with_capacity(decoded.len());
        for (index, record) in decoded.iter().enumerate() {
            let row = rows
                .get(&node_ids[index])
                .ok_or_else(|| error::ErrorConflict("folder batch identity changed"))?;
            let matches = row.get::<_, Option<String>>("parent_id") == parent_ids[index]
                && row.get::<_, String>("entry_type") == "folder"
                && row.get::<_, String>("state") == "active"
                && row.get::<_, Option<String>>("e2ee_state").as_deref() == Some("encrypted")
                && row.get::<_, i64>("size_bytes") == 0
                && row.get::<_, Option<i64>>("current_generation_number") == Some(1)
                && row
                    .get::<_, Option<Vec<u8>>>("current_generation_id")
                    .as_deref()
                    == Some(generation_ids[index].as_slice())
                && row.get::<_, Option<i64>>("record_version") == Some(1)
                && row.get::<_, Option<Vec<u8>>>("record_hash").as_deref()
                    == Some(record_hashes[index].as_slice());
            if !matches {
                return Err(error::ErrorConflict("folder batch identity changed"));
            }
            response.push(PublishResponse {
                node_id: node_ids[index].clone(),
                generation_number: 1,
                generation_id: encode_bytes(&generation_ids[index]),
                record_version: 1,
                record_hash: encode_bytes(record.verified.record_hash),
                share_sync_required: row.get("share_sync_required"),
            });
        }
        transaction
            .commit()
            .await
            .map_err(error::ErrorInternalServerError)?;
        return Ok(response);
    }

    let parents = parents.rows;
    if parents.len() != external_parent_ids.len()
        || parents.iter().any(|row| {
            row.get::<_, String>("entry_type") != "folder"
                || row.get::<_, String>("state") != "active"
                || row.get::<_, Option<String>>("e2ee_state").as_deref() != Some("encrypted")
        })
    {
        return Err(error::ErrorConflict("folder batch parent is unavailable"));
    }

    // The share states follow the new folders into the pipeline, so they are
    // read with every ancestor in place. A refusal rolls the writes back.
    let [_, share_states, _, _, _, grown] = pipeline(
        &transaction,
        [
            statement(
                "
                INSERT INTO files (
                  id, owner_id, original_name, storage_name, mime_type,
                  size_bytes, entry_type, parent_id, e2ee_state,
                  current_generation_number, current_generation_id
                )
                SELECT batch.id, $4,
                       'encrypted-' || right(batch.id, 8),
                       'vault-folder/' || batch.id,
                       'application/octet-stream', 0, 'folder', batch.parent_id,
                       'encrypted', 1, batch.generation_id
                FROM unnest(
                  $1::text[], $2::text[], $3::bytea[]
                ) AS batch(id, parent_id, generation_id)
            ",
            )
            .bind(&node_ids)
            .bind(&parent_ids)
            .bind(&generation_ids)
            .bind(&user.id),
            statement(
                "
                WITH RECURSIVE requested AS (
                  SELECT id AS start_id FROM unnest($1::text[]) AS input(id)
                ), ancestors AS (
                  SELECT requested.start_id, files.id, files.parent_id,
                         ARRAY[files.id]::text[] AS visited_ids, 0::integer AS depth
                  FROM requested
                  INNER JOIN visible_files AS files ON files.id = requested.start_id
                  WHERE files.owner_id = $2
                  UNION ALL
                  SELECT child.start_id, parent.id, parent.parent_id,
                         child.visited_ids || parent.id, child.depth + 1
                  FROM ancestors AS child
                  INNER JOIN visible_files AS parent ON parent.id = child.parent_id
                  WHERE parent.owner_id = $2 AND child.depth < 100
                    AND NOT parent.id = ANY(child.visited_ids)
                )
                SELECT requested.start_id,
                       COALESCE(bool_or(
                         ancestors.depth = 100 AND ancestors.parent_id IS NOT NULL
                       ), FALSE) AS ancestry_truncated,
                       COALESCE(bool_or(
                         shares.status = 'rotating' OR shares.publication_fenced
                       ), FALSE) AS blocked,
                       COALESCE(bool_or(
                         shares.status = 'active' AND NOT shares.publication_fenced
                       ), FALSE) AS share_sync_required
                FROM requested
                INNER JOIN ancestors ON ancestors.start_id = requested.start_id
                LEFT JOIN vault_shares AS shares
                  ON shares.root_node_id = ancestors.id AND shares.owner_id = $2
                GROUP BY requested.start_id
            ",
            )
            .bind(&node_ids)
            .bind(&user.id),
            statement(
                "
                INSERT INTO vault_node_records (
                  node_id, owner_id, record_version, record_hash,
                  previous_record_hash, bootstrap_cbor, bootstrap_signature,
                  encrypted_manifest, manifest_hash, signer_key_version
                )
                SELECT batch.node_id, $8, 1, batch.record_hash, NULL,
                       batch.bootstrap_cbor, batch.bootstrap_signature,
                       batch.encrypted_manifest, batch.manifest_hash,
                       batch.signer_key_version
                FROM unnest(
                  $1::text[], $2::bytea[], $3::bytea[], $4::bytea[],
                  $5::bytea[], $6::bytea[], $7::bigint[]
                ) AS batch(
                  node_id, record_hash, bootstrap_cbor, bootstrap_signature,
                  encrypted_manifest, manifest_hash, signer_key_version
                )
            ",
            )
            .bind(&node_ids)
            .bind(&record_hashes)
            .bind(&bootstrap_cbors)
            .bind(&signatures)
            .bind(&encrypted_manifests)
            .bind(&manifest_hashes)
            .bind(&signer_key_versions)
            .bind(&user.id),
            statement(
                "
                INSERT INTO vault_wrappers (
                  wrapper_id, owner_id, node_id, parent_node_id,
                  wrapper_kind, record_version, canonical_cbor, wrapper_hash
                )
                SELECT batch.wrapper_id, $7, batch.node_id, batch.parent_id,
                       batch.wrapper_kind, 1, batch.canonical_cbor, batch.wrapper_hash
                FROM unnest(
                  $1::bytea[], $2::text[], $3::text[], $4::text[],
                  $5::bytea[], $6::bytea[]
                ) AS batch(
                  wrapper_id, node_id, parent_id, wrapper_kind,
                  canonical_cbor, wrapper_hash
                )
            ",
            )
            .bind(&wrapper_ids)
            .bind(&node_ids)
            .bind(&parent_ids)
            .bind(&wrapper_kinds)
            .bind(&wrapper_cbors)
            .bind(&wrapper_hashes)
            .bind(&user.id),
            statement(
                "
                INSERT INTO vault_node_heads (
                  node_id, owner_id, record_version, record_hash
                )
                SELECT batch.node_id, $3, 1, batch.record_hash
                FROM unnest($1::text[], $2::bytea[])
                  AS batch(node_id, record_hash)
            ",
            )
            .bind(&node_ids)
            .bind(&record_hashes)
            .bind(&user.id),
            metadata_usage(&user.id),
        ],
    )
    .await
    .map_err(|failure| node_insert_error(failure, "folder batch identity changed"))?;
    confirm_metadata_allowance(state.config.metadata_quota_bytes, &usage, Some(&grown))?;
    let share_sync_required = share_states
        .rows
        .iter()
        .map(|row| {
            if row.get::<_, bool>("ancestry_truncated") {
                Err(error::ErrorBadRequest(
                    "folder ancestry exceeds the supported depth",
                ))
            } else if row.get::<_, bool>("blocked") {
                Err(share_rotation_conflict())
            } else {
                Ok((
                    row.get::<_, String>("start_id"),
                    row.get::<_, bool>("share_sync_required"),
                ))
            }
        })
        .collect::<Result<HashMap<_, _>>>()?;

    let sync_node_ids = node_ids
        .iter()
        .filter(|node_id| share_sync_required.get(*node_id) == Some(&true))
        .cloned()
        .collect::<Vec<_>>();
    if !sync_node_ids.is_empty() {
        execute_cached(
            &transaction,
            "
                    INSERT INTO vault_share_sync_jobs (
                      node_id, owner_id, record_version
                    )
                    SELECT node_id, $2, 1
                    FROM unnest($1::text[]) AS batch(node_id)
                ",
            &[&sync_node_ids, &user.id],
        )
        .await
        .map_err(error::ErrorInternalServerError)?;
    }
    transaction
        .commit()
        .await
        .map_err(error::ErrorInternalServerError)?;

    Ok(decoded
        .iter()
        .enumerate()
        .map(|(index, record)| PublishResponse {
            node_id: node_ids[index].clone(),
            generation_number: 1,
            generation_id: encode_bytes(&generation_ids[index]),
            record_version: 1,
            record_hash: encode_bytes(record.verified.record_hash),
            share_sync_required: share_sync_required
                .get(&node_ids[index])
                .copied()
                .unwrap_or(false),
        })
        .collect())
}

fn validate_node_publication_material(
    body: NodePublication,
    identities: Vec<(i64, Vec<u8>)>,
) -> std::result::Result<DecodedNodeRecord, (bool, String)> {
    let NodePublication {
        parts: _,
        bootstrap_cbor,
        bootstrap_signature: signature,
        encrypted_manifest,
        wrappers,
    } = body;
    if wrappers.is_empty() || wrappers.len() > 4_096 {
        return Err((false, "wrapper count is invalid".to_owned()));
    }
    let bootstrap =
        decode_bootstrap(&bootstrap_cbor).map_err(|failure| (false, failure.to_string()))?;
    let signer_key_version = i64::try_from(bootstrap.signer_key_version)
        .map_err(|_| (false, "signer key version is invalid".to_owned()))?;
    let public_key = identities
        .iter()
        .find(|(key_version, _)| *key_version == signer_key_version)
        .map(|(_, public_key)| public_key)
        .ok_or_else(|| (true, "signing identity is not active".to_owned()))?;
    let wrappers = wrappers
        .into_iter()
        .map(decode_wrapper_material)
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(|failure| (false, failure.to_string()))?;
    let verified = verify_decoded_node_record(
        &bootstrap_cbor,
        bootstrap,
        &signature,
        &encrypted_manifest,
        &wrappers,
        public_key,
    )
    .map_err(|failure| (false, failure.to_string()))?;
    Ok(DecodedNodeRecord {
        bootstrap_cbor,
        signature,
        encrypted_manifest,
        wrappers,
        verified,
    })
}

fn validate_record_for_upload(decoded: &DecodedNodeRecord, upload: &VaultUpload) -> Result<()> {
    let bootstrap = &decoded.verified.bootstrap;
    if bootstrap.node_id != upload.node_id
        || i64::try_from(bootstrap.generation_number).ok() != Some(upload.generation_number)
        || bootstrap.generation_id.as_slice() != upload.generation_id
        || i64::try_from(bootstrap.ciphertext_length).ok() != Some(upload.ciphertext_length)
    {
        return Err(error::ErrorBadRequest(
            "signed bootstrap does not match the staged upload",
        ));
    }
    if upload.entry_type == "folder" {
        if bootstrap.ciphertext_merkle_root != sha256(&[]) {
            return Err(error::ErrorBadRequest(
                "folder bootstrap has an invalid empty ciphertext commitment",
            ));
        }
    } else if upload.chunk_count <= 0 {
        return Err(error::ErrorBadRequest("file chunk count is invalid"));
    }

    Ok(())
}

fn validate_owner_wrappers(decoded: &DecodedNodeRecord, parent_id: Option<&str>) -> Result<()> {
    let owner_wrappers = decoded
        .wrappers
        .iter()
        .map(|wrapper| &wrapper.record)
        .filter(|wrapper| matches!(wrapper.kind, 1 | 2))
        .collect::<Vec<_>>();
    if owner_wrappers.len() != 1 {
        return Err(error::ErrorBadRequest(
            "an owner record must contain exactly one node-key wrapper",
        ));
    }
    let wrapper = &owner_wrappers[0];
    match parent_id {
        Some(parent_id)
            if wrapper.kind == 2
                && wrapper.parent_node_id.as_ref().map(identifier) == Some(parent_id) => {}
        None if wrapper.kind == 1 && wrapper.parent_node_id.is_none() => {}
        _ => {
            return Err(error::ErrorBadRequest(
                "node-key wrapper does not match the node parent",
            ));
        }
    }
    Ok(())
}

fn validate_completed_parts(
    upload_mode: String,
    ciphertext_length: i64,
    requested: Vec<vault_wire::CompletedPart>,
) -> Result<Vec<UploadedPart>> {
    if upload_mode != "multipart" {
        if requested.is_empty() {
            return Ok(Vec::new());
        }
        return Err(error::ErrorBadRequest("multipart parts are not expected"));
    }
    let ciphertext_length = u64::try_from(ciphertext_length)
        .map_err(|_| error::ErrorInternalServerError("ciphertext length is invalid"))?;
    let expected_count = ciphertext_length.div_ceil(UPLOAD_PART_BYTES);
    if requested.is_empty()
        || requested.len() > 10_000
        || u64::try_from(requested.len()).ok() != Some(expected_count)
    {
        return Err(error::ErrorBadRequest("multipart parts are invalid"));
    }
    let mut parts = requested
        .into_iter()
        .map(|part| {
            Ok(UploadedPart {
                part_number: part.part_number,
                etag: part.etag.trim().to_owned(),
                checksum_sha256: validate_sha256_checksum(&part.checksum_sha256)?,
            })
        })
        .collect::<Result<Vec<_>>>()?;
    parts.sort_by_key(|part| part.part_number);
    if parts.iter().enumerate().any(|(index, part)| {
        part.part_number != i32::try_from(index + 1).unwrap_or(-1) || part.etag.is_empty()
    }) {
        return Err(error::ErrorBadRequest("multipart parts are invalid"));
    }
    Ok(parts)
}

fn node_record_insert<'a>(
    owner_id: &'a str,
    decoded: &'a DecodedNodeRecord,
    record_version: i64,
) -> Result<Statement<'a>> {
    let bootstrap = &decoded.verified.bootstrap;
    let signer_key_version = i64::try_from(bootstrap.signer_key_version)
        .map_err(|_| error::ErrorBadRequest("signer key version is invalid"))?;
    Ok(statement(
        "
                INSERT INTO vault_node_records (
                  node_id, owner_id, record_version, record_hash,
                  previous_record_hash, bootstrap_cbor, bootstrap_signature,
                  encrypted_manifest, manifest_hash, signer_key_version
                )
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
            ",
    )
    .bind(&bootstrap.node_id)
    .bind(owner_id)
    .bind(record_version)
    .bind(decoded.verified.record_hash.as_slice())
    .bind(
        bootstrap
            .previous_record_hash
            .as_ref()
            .map(|value| value.as_slice()),
    )
    .bind(decoded.bootstrap_cbor.as_ref())
    .bind(decoded.signature.as_ref())
    .bind(decoded.encrypted_manifest.as_ref())
    .bind(bootstrap.manifest_hash.as_slice())
    .bind(signer_key_version))
}

fn owner_wrapper_insert<'a>(
    owner_id: &'a str,
    material: &'a DecodedWrapper,
) -> Result<Statement<'a>> {
    let wrapper = &material.record;
    let kind = if wrapper.kind == 1 {
        "account_root"
    } else {
        "parent_node"
    };
    let record_version = i64::try_from(wrapper.record_version)
        .map_err(|_| error::ErrorBadRequest("wrapper version is invalid"))?;
    Ok(statement(
        "
                    INSERT INTO vault_wrappers (
                      wrapper_id, owner_id, node_id, parent_node_id,
                      wrapper_kind, record_version, canonical_cbor, wrapper_hash
                    )
                    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
                ",
    )
    .bind(wrapper.wrapper_id.as_slice())
    .bind(owner_id)
    .bind(identifier(&wrapper.node_id))
    .bind(wrapper.parent_node_id.as_ref().map(identifier))
    .bind(kind)
    .bind(record_version)
    .bind(material.canonical.as_ref())
    .bind(material.hash.as_slice()))
}

fn node_head_write<'a>(
    owner_id: &'a str,
    decoded: &'a DecodedNodeRecord,
    record_version: i64,
) -> Statement<'a> {
    statement(
        "
                INSERT INTO vault_node_heads (
                  node_id, owner_id, record_version, record_hash
                )
                VALUES ($1, $2, $3, $4)
                ON CONFLICT (node_id) DO UPDATE SET
                  record_version = EXCLUDED.record_version,
                  record_hash = EXCLUDED.record_hash,
                  updated_at = now()
            ",
    )
    .bind(&decoded.verified.bootstrap.node_id)
    .bind(owner_id)
    .bind(record_version)
    .bind(decoded.verified.record_hash.as_slice())
}

fn validate_head_cas(
    current_version: i64,
    current_hash: &[u8],
    bootstrap: &crate::e2ee::BootstrapRecord,
) -> Result<()> {
    let expected_version = u64::try_from(current_version)
        .ok()
        .and_then(|version| version.checked_add(1));
    if expected_version != Some(bootstrap.record_version)
        || bootstrap
            .previous_record_hash
            .as_ref()
            .map(|value| value.as_slice())
            != Some(current_hash)
    {
        return Err(error::ErrorConflict(
            "node head changed; fetch the current head and regenerate with fresh encryption ids",
        ));
    }
    Ok(())
}

fn share_topology_lock(owner_id: &str) -> Statement<'_> {
    statement("SELECT pg_advisory_xact_lock(hashtextextended($1, 11881376))").bind(owner_id)
}

async fn lock_share_topology(
    transaction: &deadpool_postgres::Transaction<'_>,
    owner_id: &str,
) -> Result<()> {
    pipeline(transaction, [share_topology_lock(owner_id)])
        .await
        .map_err(share_write_error)?;
    Ok(())
}

async fn current_publish_response(
    state: &AppState,
    user: &SessionPrincipal,
    node_id: &str,
) -> Result<HttpResponse> {
    Ok(
        match current_publish_record(state, &user.id, node_id).await? {
            Some(published) => HttpResponse::Ok().json(published),
            None => HttpResponse::Conflict().body("published node is unavailable"),
        },
    )
}

async fn current_publish_record(
    state: &AppState,
    owner_id: &str,
    node_id: &str,
) -> Result<Option<PublishResponse>> {
    Ok(
        current_publish_records(state, owner_id, std::slice::from_ref(&node_id.to_owned()))
            .await?
            .remove(node_id),
    )
}

/// The current publication of each of the owner's nodes that has one.
async fn current_publish_records(
    state: &AppState,
    owner_id: &str,
    node_ids: &[String],
) -> Result<HashMap<String, PublishResponse>> {
    let rows = state
        .db
        .query(
            "
                SELECT files.id, files.current_generation_number,
                       files.current_generation_id,
                       heads.record_version, heads.record_hash,
                       EXISTS (
                         SELECT 1 FROM vault_share_sync_jobs AS jobs
                         WHERE jobs.node_id = files.id
                           AND jobs.record_version = heads.record_version
                       ) AS share_sync_required
                FROM visible_files AS files
                INNER JOIN vault_node_heads AS heads ON heads.node_id = files.id
                WHERE files.id = ANY($1::text[]) AND files.owner_id = $2
            ",
            &[&node_ids, &owner_id],
        )
        .await
        .map_err(crate::db::http_error)?;
    Ok(rows
        .into_iter()
        .map(|row| {
            let node_id = row.get::<_, String>("id");
            let published = PublishResponse {
                node_id: node_id.clone(),
                generation_number: row.get("current_generation_number"),
                generation_id: encode_bytes(row.get::<_, Vec<u8>>("current_generation_id")),
                record_version: row.get("record_version"),
                record_hash: encode_bytes(row.get::<_, Vec<u8>>("record_hash")),
                share_sync_required: row.get("share_sync_required"),
            };
            (node_id, published)
        })
        .collect())
}

async fn load_shared_plan(
    state: &AppState,
    user: &SessionPrincipal,
    node_id: &str,
    include_download_url: bool,
    encode_response: bool,
) -> Result<SharedDownloadCpuResponse> {
    let row = {
        let _interactive_permit = state.acquire_interactive_operation(&user.id).await?;
        // One statement outside an explicit transaction: its share, recipient, and
        // epoch locks end with it, before decoding, hashing, base64 work, or S3 URL
        // signing. The row owns the complete consistent snapshot, and those steps
        // cannot extend revocation safety after response.
        let row = state
            .db
            .query_opt(SHARED_DOWNLOAD_SNAPSHOT_QUERY, &[&node_id, &user.id])
            .await
            .map_err(crate::db::http_error)?;
        state.db.release_request_connection().await;
        row
    };
    let Some(row) = row else {
        return Ok(SharedDownloadCpuResponse::NotFound);
    };
    prepare_shared_plan(
        state,
        user,
        node_id,
        row,
        include_download_url,
        encode_response,
    )
    .await
}

async fn prepare_shared_plan(
    state: &AppState,
    user: &SessionPrincipal,
    node_id: &str,
    row: tokio_postgres::Row,
    include_download_url: bool,
    encode_response: bool,
) -> Result<SharedDownloadCpuResponse> {
    let download_url = if include_download_url {
        sign_download_urls(state, &user.id, vec![row.get("object_key")])
            .await?
            .pop()
            .unwrap_or(Ok(None))
            .map_err(error::ErrorBadGateway)?
    } else {
        None
    };
    let user_id = user.id.clone();
    let node_id = node_id.to_owned();
    let response = run_metadata_decode(state, &user.id, move || {
        let prepared = shared_download_plan_from_row(
            row,
            &user_id,
            &node_id,
            download_url,
            &mut VerifiedEnvelopes::new(),
        );
        match prepared.map_err(portable_publication_error)? {
            Some(response) if encode_response => {
                encode_json_response(&response).map(SharedDownloadCpuResponse::Json)
            }
            Some(response) => Ok(SharedDownloadCpuResponse::Plan(Box::new(response))),
            None => Ok(SharedDownloadCpuResponse::Conflict),
        }
    })
    .await?;
    Ok(response)
}

// Request-local only. Equality covers the entire signed message, signature
// and verifying key. Scope and wrapper proofs are checked for every node.
type VerifiedEnvelopes =
    HashMap<(Bytes, Vec<u8>, Vec<u8>), (ShareEnvelopeMaterialRecord, [u8; 32])>;

/// Verifies a recipient's shared-node snapshot and builds its download plan;
/// `None` while the share material for the node is still synchronizing.
fn shared_download_plan_from_row(
    row: tokio_postgres::Row,
    user_id: &str,
    node_id: &str,
    download_url: Option<String>,
    verified: &mut VerifiedEnvelopes,
) -> Result<Option<DownloadPlanResponse>> {
    let SharedDownloadSnapshot {
        share_id,
        owner_id,
        root_node_id,
        active_epoch,
        share_record_version,
        share_previous_record_hash,
        recipient_key_version,
        epoch_protocol_version,
        epoch_wrapper_set_root,
        epoch_wrapper_count,
        entry_type,
        current_generation_number,
        current_generation_id: generation_id,
        bootstrap_cbor,
        bootstrap_signature,
        encrypted_manifest,
        signer_key_version,
        node_record_version,
        record_hash,
        node_signer_ed25519_public_key,
        ciphertext_length,
        crypto_chunk_bytes,
        chunk_count,
        ciphertext_merkle_root,
        wrappers: wrapper_snapshots,
        envelope,
        directory: directory_snapshot,
    } = shared_download_snapshot_from_row(row)?;

    let expected_wrapper_count = if entry_type == "file" { 2 } else { 1 };
    if wrapper_snapshots.len() != expected_wrapper_count {
        return Ok(None);
    }
    let envelope_cbor = Bytes::from(envelope.canonical_cbor);
    let key = (
        envelope_cbor.clone(),
        envelope.signature.clone(),
        envelope.sender_ed25519_public_key.clone(),
    );
    let (decoded_envelope, verified_envelope_hash) = match verified.entry(key) {
        std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
        std::collections::hash_map::Entry::Vacant(entry) => {
            let value = verify_share_envelope_material(
                envelope_cbor.clone(),
                &envelope.signature,
                &envelope.sender_ed25519_public_key,
            )
            .map_err(error::ErrorInternalServerError)?;
            entry.insert(value)
        }
    };
    if envelope.sender_id != owner_id
        || envelope.recipient_id != user_id
        || envelope.node_id != root_node_id
        || envelope.record_version != share_record_version
        || envelope.previous_record_hash != share_previous_record_hash
        || envelope.recipient_key_version != recipient_key_version
        || decoded_envelope.share_id.as_ref() != share_id.as_bytes()
        || i64::try_from(decoded_envelope.epoch).ok() != Some(active_epoch)
        || decoded_envelope.sender_id.as_ref() != owner_id.as_bytes()
        || decoded_envelope.recipient_id.as_ref() != user_id.as_bytes()
        || decoded_envelope.node_id.as_ref() != root_node_id.as_bytes()
        || i64::try_from(decoded_envelope.recipient_key_version).ok() != Some(recipient_key_version)
        || i64::try_from(decoded_envelope.record_version).ok() != Some(share_record_version)
        || decoded_envelope
            .previous_record_hash
            .as_ref()
            .map(|value| value.as_slice())
            != share_previous_record_hash.as_deref()
        || verified_envelope_hash.as_slice() != envelope.envelope_hash
        || i16::try_from(decoded_envelope.format_version).ok() != Some(epoch_protocol_version)
        || (epoch_protocol_version == SHARE_ENVELOPE_VERSION as i16
            && (decoded_envelope
                .wrapper_set_root
                .as_ref()
                .map(|value| value.as_slice())
                != epoch_wrapper_set_root.as_deref()
                || i32::try_from(decoded_envelope.wrapper_count).ok() != epoch_wrapper_count))
    {
        return Err(error::ErrorInternalServerError(
            "published share envelope is inconsistent with its active epoch",
        ));
    }
    let VerifiedShareWrappers {
        wrappers,
        wrapper_proofs,
        directory,
    } = verify_share_wrapper_snapshots(
        &ShareWrapperContext {
            node_id,
            node_record_version,
            record_hash: &record_hash,
            generation_id: &generation_id,
            generation_number: current_generation_number,
            signer_ed25519_public_key: &node_signer_ed25519_public_key,
            epoch_protocol_version,
            epoch_wrapper_set_root: epoch_wrapper_set_root.as_deref(),
            epoch_wrapper_count,
        },
        wrapper_snapshots,
        directory_snapshot,
    )?;
    let bootstrap = decode_bootstrap(&bootstrap_cbor).map_err(error::ErrorInternalServerError)?;
    let authorization_version = encode_bytes(share_authorization_version(
        &share_id,
        active_epoch,
        user_id,
        recipient_key_version,
        share_record_version,
        &envelope.envelope_hash,
    ));
    let response = DownloadPlanResponse {
        node_id: node_id.to_owned(),
        entry_type,
        generation_number: current_generation_number,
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
        signer_ed25519_public_key: encode_bytes(node_signer_ed25519_public_key),
        record_version: node_record_version,
        record_hash: encode_bytes(record_hash),
        share: Some(ShareDownloadMaterial {
            share_id,
            epoch: active_epoch,
            root_node_id,
            sender_id: owner_id,
            recipient_id: user_id.to_owned(),
            record_version: share_record_version,
            previous_record_hash: share_previous_record_hash.map(encode_bytes),
            envelope_cbor: encode_bytes(envelope_cbor),
            envelope_signature: encode_bytes(envelope.signature),
            envelope_hash: encode_bytes(envelope.envelope_hash),
            sender_key_version: envelope.sender_key_version,
            sender_x25519_public_key: encode_bytes(envelope.sender_x25519_public_key),
            sender_ed25519_public_key: encode_bytes(envelope.sender_ed25519_public_key),
            sender_fingerprint_sha256: encode_bytes(envelope.sender_fingerprint_sha256),
            recipient_key_version,
            authorization_version,
            wrapper_proofs,
            directory,
        }),
    };

    Ok(Some(response))
}

/// The node and epoch a stored set of share wrappers must match.
struct ShareWrapperContext<'a> {
    node_id: &'a str,
    node_record_version: i64,
    record_hash: &'a [u8],
    generation_id: &'a [u8],
    generation_number: i64,
    signer_ed25519_public_key: &'a [u8],
    epoch_protocol_version: i16,
    epoch_wrapper_set_root: Option<&'a [u8]>,
    epoch_wrapper_count: Option<i32>,
}

struct VerifiedShareWrappers {
    wrappers: Vec<String>,
    wrapper_proofs: Vec<Option<ShareWrapperProofResponse>>,
    directory: Option<ShareDirectoryResponse>,
}

/// Checks a node's stored share wrappers against their epoch commitment or
/// signed share-wrapper directory, and encodes them with their proofs.
fn verify_share_wrapper_snapshots(
    context: &ShareWrapperContext<'_>,
    wrapper_snapshots: Vec<SharedWrapperSnapshot>,
    directory_snapshot: Option<SharedDirectorySnapshot>,
) -> Result<VerifiedShareWrappers> {
    let commitment_sources = wrapper_snapshots
        .iter()
        .map(|wrapper| wrapper.commitment_source.as_str())
        .collect::<HashSet<_>>();
    if commitment_sources.len() != 1 {
        return Err(error::ErrorInternalServerError(
            "share wrappers use inconsistent commitments",
        ));
    }
    let uses_directory = commitment_sources.contains("directory");
    if uses_directory && directory_snapshot.is_none() {
        return Err(error::ErrorInternalServerError(
            "share-wrapper directory is missing",
        ));
    }
    // The directory lists the shares there were when the item was added or
    // changed. A share made since then has its wrappers in its own epoch. A
    // client wants a proof from every directory it gets, so it gets none here.
    let directory_snapshot = directory_snapshot.filter(|_| uses_directory);
    let epoch_root = context
        .epoch_wrapper_set_root
        .map(<[u8; 32]>::try_from)
        .transpose()
        .map_err(|_| error::ErrorInternalServerError("stored wrapper root is invalid"))?;
    let directory_material = directory_snapshot
        .map(|directory| -> Result<_> {
            let root = <[u8; 32]>::try_from(directory.wrapper_set_root.as_slice())
                .map_err(|_| error::ErrorInternalServerError("stored directory root is invalid"))?;
            let decoded = decode_share_directory(&directory.canonical_cbor)
                .map_err(error::ErrorInternalServerError)?;
            if decoded.node_id != context.node_id
                || i64::try_from(decoded.record_version).ok() != Some(context.node_record_version)
                || decoded.record_hash.as_slice() != context.record_hash
                || decoded.generation_id.as_slice() != context.generation_id
                || i64::try_from(decoded.generation_number).ok() != Some(context.generation_number)
                || i64::try_from(decoded.signer_key_version).ok()
                    != Some(directory.signer_key_version)
                || decoded.wrapper_set_root != root
                || i32::try_from(decoded.wrapper_count).ok() != Some(directory.wrapper_count)
            {
                return Err(error::ErrorInternalServerError(
                    "stored share-wrapper directory is inconsistent",
                ));
            }
            verify_ed25519_signature(
                &directory.canonical_cbor,
                &directory.signature,
                context.signer_ed25519_public_key,
            )
            .map_err(error::ErrorInternalServerError)?;
            Ok((
                directory.canonical_cbor,
                directory.signature,
                root,
                directory.wrapper_count,
            ))
        })
        .transpose()?;
    let mut wrappers = Vec::with_capacity(wrapper_snapshots.len());
    let mut wrapper_proofs = Vec::with_capacity(wrapper_snapshots.len());
    let mut directory_proofs = Vec::with_capacity(wrapper_snapshots.len());
    for wrapper in wrapper_snapshots {
        let canonical = wrapper.canonical_cbor;
        let wrapper_hash = sha256(&canonical);
        wrappers.push(encode_bytes(canonical));
        let leaf_index = wrapper.merkle_leaf_index;
        let proof = wrapper.merkle_proof;
        let commitment_source = wrapper.commitment_source;
        let response_proof = match (commitment_source.as_str(), leaf_index, proof) {
            ("bootstrap" | "epoch", None, None) => None,
            (_, Some(leaf_index), Some(proof)) if proof.len() % 32 == 0 => {
                match commitment_source.as_str() {
                    "epoch" => {
                        if context.epoch_protocol_version != SHARE_ENVELOPE_VERSION as i16
                            || !verify_wrapper_set_proof(
                                wrapper_hash,
                                leaf_index,
                                &proof,
                                context.epoch_wrapper_count.unwrap_or_default(),
                                epoch_root.unwrap_or_default(),
                            )
                        {
                            return Err(error::ErrorInternalServerError(
                                "stored share wrapper proof does not match its epoch",
                            ));
                        }
                        Some(ShareWrapperProofResponse {
                            leaf_index,
                            proof: encode_bytes(proof),
                        })
                    }
                    "directory" => {
                        let Some((_, _, root, count)) = directory_material.as_ref() else {
                            return Err(error::ErrorInternalServerError(
                                "stored share directory proof is missing its directory",
                            ));
                        };
                        if !verify_wrapper_set_proof(
                            wrapper_hash,
                            leaf_index,
                            &proof,
                            *count,
                            *root,
                        ) {
                            return Err(error::ErrorInternalServerError(
                                "stored share wrapper proof does not match its directory",
                            ));
                        }
                        directory_proofs.push(ShareWrapperProofResponse {
                            leaf_index,
                            proof: encode_bytes(proof),
                        });
                        None
                    }
                    _ => {
                        return Err(error::ErrorInternalServerError(
                            "stored share wrapper commitment source is invalid",
                        ));
                    }
                }
            }
            _ => {
                return Err(error::ErrorInternalServerError(
                    "stored share wrapper proof is invalid",
                ));
            }
        };
        wrapper_proofs.push(response_proof);
    }
    let directory =
        directory_material.map(|(canonical_cbor, signature, _, _)| ShareDirectoryResponse {
            canonical_cbor: encode_bytes(canonical_cbor),
            signature: encode_bytes(signature),
            wrapper_proofs: directory_proofs,
        });
    Ok(VerifiedShareWrappers {
        wrappers,
        wrapper_proofs,
        directory,
    })
}

enum SharedDownloadCpuResponse {
    Plan(Box<DownloadPlanResponse>),
    Json(Bytes),
    Conflict,
    NotFound,
}

async fn shared_download_plan(
    state: &AppState,
    user: &SessionPrincipal,
    node_id: &str,
) -> Result<HttpResponse> {
    match load_shared_plan(state, user, node_id, true, true).await? {
        SharedDownloadCpuResponse::Json(body) => Ok(HttpResponse::Ok()
            .content_type("application/json")
            .body(body)),
        SharedDownloadCpuResponse::Conflict => {
            Ok(HttpResponse::Conflict().body("share material is still synchronizing"))
        }
        SharedDownloadCpuResponse::NotFound => Ok(HttpResponse::NotFound().finish()),
        SharedDownloadCpuResponse::Plan(_) => Err(error::ErrorInternalServerError(
            "shared download plan response was not encoded",
        )),
    }
}

fn shared_metadata_response(response: SharedDownloadCpuResponse) -> Result<MetadataPlanResponse> {
    match response {
        SharedDownloadCpuResponse::Plan(plan) => Ok((*plan).into()),
        SharedDownloadCpuResponse::Conflict => Err(error::ErrorConflict(
            "share material is still synchronizing",
        )),
        SharedDownloadCpuResponse::NotFound => Err(error::ErrorConflict(
            "selected shared metadata is no longer available",
        )),
        SharedDownloadCpuResponse::Json(_) => Err(error::ErrorInternalServerError(
            "shared metadata plan was unexpectedly encoded",
        )),
    }
}

/// Reads the `wrapper_snapshot` aggregate columns of a shared node row.
fn shared_wrapper_snapshots_from_row(
    row: &tokio_postgres::Row,
) -> Result<Vec<SharedWrapperSnapshot>> {
    let wrapper_cbors: Vec<Vec<u8>> = row.get("wrapper_cbors");
    let wrapper_leaf_indexes: Vec<Option<i32>> = row.get("wrapper_leaf_indexes");
    let wrapper_merkle_proofs: Vec<Option<Vec<u8>>> = row.get("wrapper_merkle_proofs");
    let wrapper_commitment_sources: Vec<String> = row.get("wrapper_commitment_sources");
    let wrapper_count = wrapper_cbors.len();
    if wrapper_leaf_indexes.len() != wrapper_count
        || wrapper_merkle_proofs.len() != wrapper_count
        || wrapper_commitment_sources.len() != wrapper_count
    {
        return Err(error::ErrorInternalServerError(
            "shared download wrapper snapshot is misaligned",
        ));
    }
    Ok(wrapper_cbors
        .into_iter()
        .zip(wrapper_leaf_indexes)
        .zip(wrapper_merkle_proofs)
        .zip(wrapper_commitment_sources)
        .map(
            |(((canonical_cbor, merkle_leaf_index), merkle_proof), commitment_source)| {
                SharedWrapperSnapshot {
                    canonical_cbor,
                    merkle_leaf_index,
                    merkle_proof,
                    commitment_source,
                }
            },
        )
        .collect())
}

/// Reads the optional `directory_*` columns of a shared node row.
fn shared_directory_snapshot_from_row(
    row: &tokio_postgres::Row,
) -> Result<Option<SharedDirectorySnapshot>> {
    let directory_cbor: Option<Vec<u8>> = row.get("directory_cbor");
    directory_cbor
        .map(|canonical_cbor| -> Result<_> {
            Ok(SharedDirectorySnapshot {
                canonical_cbor,
                signature: required_snapshot_column(row, "directory_signature")?,
                wrapper_set_root: required_snapshot_column(row, "directory_wrapper_set_root")?,
                wrapper_count: required_snapshot_column(row, "directory_wrapper_count")?,
                signer_key_version: required_snapshot_column(row, "directory_signer_key_version")?,
            })
        })
        .transpose()
}

fn shared_download_snapshot_from_row(row: tokio_postgres::Row) -> Result<SharedDownloadSnapshot> {
    let wrappers = shared_wrapper_snapshots_from_row(&row)?;

    let envelope_cbor: Option<Vec<u8>> = row.get("envelope_cbor");
    let Some(envelope_cbor) = envelope_cbor else {
        return Err(error::ErrorInternalServerError(
            "published share envelope is missing",
        ));
    };
    let envelope = SharedEnvelopeSnapshot {
        canonical_cbor: envelope_cbor,
        signature: required_snapshot_column(&row, "envelope_signature")?,
        envelope_hash: required_snapshot_column(&row, "envelope_hash")?,
        sender_key_version: required_snapshot_column(&row, "envelope_sender_key_version")?,
        recipient_key_version: required_snapshot_column(&row, "envelope_recipient_key_version")?,
        sender_id: required_snapshot_column(&row, "envelope_sender_id")?,
        recipient_id: required_snapshot_column(&row, "envelope_recipient_id")?,
        node_id: required_snapshot_column(&row, "envelope_node_id")?,
        record_version: required_snapshot_column(&row, "envelope_record_version")?,
        previous_record_hash: row.get("envelope_previous_record_hash"),
        sender_x25519_public_key: required_snapshot_column(
            &row,
            "envelope_sender_x25519_public_key",
        )?,
        sender_ed25519_public_key: required_snapshot_column(
            &row,
            "envelope_sender_ed25519_public_key",
        )?,
        sender_fingerprint_sha256: required_snapshot_column(
            &row,
            "envelope_sender_fingerprint_sha256",
        )?,
    };

    let directory = shared_directory_snapshot_from_row(&row)?;

    Ok(SharedDownloadSnapshot {
        share_id: row.get("share_id"),
        owner_id: row.get("owner_id"),
        root_node_id: row.get("root_node_id"),
        active_epoch: row.get("active_epoch"),
        share_record_version: row.get("share_record_version"),
        share_previous_record_hash: row.get("share_previous_record_hash"),
        recipient_key_version: row.get("recipient_key_version"),
        epoch_protocol_version: row.get("epoch_protocol_version"),
        epoch_wrapper_set_root: row.get("epoch_wrapper_set_root"),
        epoch_wrapper_count: row.get("epoch_wrapper_count"),
        entry_type: row.get("entry_type"),
        current_generation_number: row.get("current_generation_number"),
        current_generation_id: row.get("current_generation_id"),
        bootstrap_cbor: row.get("bootstrap_cbor"),
        bootstrap_signature: row.get("bootstrap_signature"),
        encrypted_manifest: row.get("encrypted_manifest"),
        signer_key_version: row.get("signer_key_version"),
        node_record_version: row.get("node_record_version"),
        record_hash: row.get("record_hash"),
        node_signer_ed25519_public_key: row.get("node_signer_ed25519_public_key"),
        ciphertext_length: row.get("ciphertext_length"),
        crypto_chunk_bytes: row.get("crypto_chunk_bytes"),
        chunk_count: row.get("chunk_count"),
        ciphertext_merkle_root: row.get("ciphertext_merkle_root"),
        wrappers,
        envelope,
        directory,
    })
}

fn required_snapshot_column<T>(row: &tokio_postgres::Row, name: &str) -> Result<T>
where
    T: for<'a> tokio_postgres::types::FromSql<'a>,
{
    row.get::<_, Option<T>>(name).ok_or_else(|| {
        error::ErrorInternalServerError(format!("shared download snapshot is missing {name}"))
    })
}

async fn get_upload(
    state: &AppState,
    owner_id: &str,
    upload_id: &str,
) -> Result<Option<VaultUpload>> {
    let row = state
        .db
        .query_opt(
            "
                SELECT id, node_id, parent_id, entry_type,
                       generation_number, generation_id, object_key,
                       ciphertext_length, chunk_count, upload_mode,
                       part_size_bytes, multipart_upload_id, status,
                       checksum_sha256
                FROM vault_uploads
                WHERE id = $1 AND owner_id = $2
                LIMIT 1
            ",
            &[&upload_id, &owner_id],
        )
        .await
        .map_err(crate::db::http_error)?;
    Ok(row.as_ref().map(vault_upload_from_row))
}

fn vault_upload_from_row(row: &tokio_postgres::Row) -> VaultUpload {
    VaultUpload {
        id: row.get("id"),
        node_id: row.get("node_id"),
        parent_id: row.get("parent_id"),
        entry_type: row.get("entry_type"),
        generation_number: row.get("generation_number"),
        generation_id: row.get("generation_id"),
        object_key: row.get("object_key"),
        ciphertext_length: row.get("ciphertext_length"),
        chunk_count: row.get("chunk_count"),
        mode: row.get("upload_mode"),
        part_size_bytes: row.get("part_size_bytes"),
        multipart_upload_id: row.get("multipart_upload_id"),
        status: row.get("status"),
        checksum_sha256: row.get("checksum_sha256"),
    }
}

/// Extends a pending upload's idle lease and returns the upload, or `None`
/// when it is no longer pending.
async fn renew_vault_upload_idle_lease(
    state: &AppState,
    owner_id: &str,
    upload_id: &str,
) -> Result<Option<VaultUpload>> {
    let renewed = state
        .db
        .query_opt(
            "
                UPDATE vault_uploads
                SET expires_at = now() + interval '1 hour'
                WHERE id = $1 AND owner_id = $2 AND status = 'pending' AND expires_at > now()
                RETURNING id, node_id, parent_id, entry_type,
                          generation_number, generation_id, object_key,
                          ciphertext_length, chunk_count, upload_mode,
                          part_size_bytes, multipart_upload_id, status,
                          checksum_sha256
            ",
            &[&upload_id, &owner_id],
        )
        .await
        .map_err(crate::db::http_error)?;
    Ok(renewed.as_ref().map(vault_upload_from_row))
}

fn upload_plan(upload: &VaultUpload) -> VaultUploadPlanResponse {
    VaultUploadPlanResponse {
        upload_id: upload.id.clone(),
        node_id: upload.node_id.clone(),
        mode: upload.mode.clone(),
        part_size_bytes: upload
            .part_size_bytes
            .and_then(|value| u64::try_from(value).ok()),
        content_url: None,
    }
}

/// The parent a request names, with blank meaning the vault root.
fn requested_parent_id(parent_id: Option<&str>) -> Result<Option<&str>> {
    let Some(parent_id) = parent_id.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    validate_node_id(parent_id)?;
    Ok(Some(parent_id))
}

fn require_configured_vault(user: &SessionPrincipal) -> Result<()> {
    if !user.vault_configured {
        return Err(error::ErrorPreconditionFailed(
            "configure and unlock the encrypted vault first",
        ));
    }
    Ok(())
}

async fn migration_summary(state: &AppState, user: &SessionPrincipal) -> Result<MigrationSummary> {
    let row = state
        .db
        .query_one(MIGRATION_SUMMARY_QUERY, &[&user.id])
        .await
        .map_err(crate::db::http_error)?;
    let legacy_nodes: i64 = row.get("legacy_nodes");
    let incomplete_nodes: i64 = row.get("incomplete_nodes");
    Ok(MigrationSummary {
        legacy_nodes,
        incomplete_nodes,
        ready_for_required: legacy_nodes == 0 && incomplete_nodes == 0,
    })
}

async fn lock_account_for_mutation(
    transaction: &deadpool_postgres::Transaction<'_>,
    user: &SessionPrincipal,
) -> Result<()> {
    // Setup and password changes serialize on the account row. Refresh the
    // principal after acquiring it, since lock admission may also have waited.
    let account = query_opt_cached(
        transaction,
        "SELECT id FROM users WHERE id = $1 AND role = $2 AND status = 'active' FOR UPDATE",
        &[&user.id, &user.role],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    if account.is_none() {
        return Err(error::ErrorUnauthorized(
            "authentication changed; retry request",
        ));
    }
    let session = query_opt_cached(
        transaction,
        "SELECT 1 FROM sessions WHERE id = $1 AND user_id = $2 AND expires_at > clock_timestamp()",
        &[&user.session_id, &user.id],
    )
    .await
    .map_err(error::ErrorInternalServerError)?;
    if session.is_none() {
        return Err(error::ErrorUnauthorized(
            "authentication changed; retry request",
        ));
    }
    Ok(())
}

async fn validate_password_account_state(
    transaction: &deadpool_postgres::Transaction<'_>,
    user: &SessionPrincipal,
    includes_vault: bool,
) -> Result<()> {
    lock_account_for_mutation(transaction, user).await?;
    let configured: bool = query_one_cached(
        transaction,
        "SELECT EXISTS(SELECT 1 FROM user_vaults WHERE user_id = $1)",
        &[&user.id],
    )
    .await
    .map_err(error::ErrorInternalServerError)?
    .get(0);
    if configured != includes_vault {
        return Err(error::ErrorConflict(
            "vault password material must be changed together with the account password",
        ));
    }
    Ok(())
}

async fn parse_account_material<Body, Material, Validate>(
    state: &AppState,
    user_id: &str,
    request: &HttpRequest,
    body: web::Payload,
    validate: Validate,
) -> Result<Material>
where
    Body: DeserializeOwned + 'static,
    Material: Send + 'static,
    Validate: FnOnce(Body) -> Result<Material> + Send + 'static,
{
    require_account_json(request)?;
    let encoding = request
        .headers()
        .get(CONTENT_ENCODING)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse().ok())
        .unwrap_or(ContentEncoding::Identity);
    let bytes =
        crate::auth::read_control_body(request, body.into_inner(), VAULT_ACCOUNT_JSON_LIMIT)
            .await?;
    crate::auth::revalidate_principal(state, request).await?;
    state.db.release_request_connection().await;
    let material =
        offload_account_material(&state.vault_validation, user_id, bytes, encoding, validate)
            .await?;
    crate::auth::revalidate_principal(state, request).await?;
    Ok(material)
}

fn require_account_json(request: &HttpRequest) -> Result<()> {
    // Preserve the JSON extractor's MIME checks, including structured +json types.
    let accepted = request.mime_type().ok().flatten().is_some_and(|mime| {
        mime.subtype().as_str() == "json"
            || mime
                .suffix()
                .is_some_and(|suffix| suffix.as_str() == "json")
    });
    if !accepted {
        return Err(error::JsonPayloadError::ContentType.into());
    }
    Ok(())
}

async fn offload_account_material<Body, Material, Validate>(
    service: &crate::state::VaultValidationService,
    user_id: &str,
    bytes: Bytes,
    encoding: ContentEncoding,
    validate: Validate,
) -> Result<Material>
where
    Body: DeserializeOwned + 'static,
    Material: Send + 'static,
    Validate: FnOnce(Body) -> Result<Material> + Send + 'static,
{
    // Queue admission precedes the parsed JSON and decoded buffers. Both permits
    // remain in the blocking closure even if the HTTP request is cancelled.
    service
        .run(user_id, move || {
            let bytes =
                decode_account_content(bytes, encoding).map_err(portable_publication_error)?;
            let body = serde_json::from_slice::<Body>(&bytes).map_err(|failure| {
                portable_publication_error(error::JsonPayloadError::Deserialize(failure).into())
            })?;
            validate(body).map_err(portable_publication_error)
        })
        .await
        .map_err(vault_validation_error)?
        .map_err(publication_body_error)
}

fn decode_account_content(bytes: Bytes, encoding: ContentEncoding) -> Result<Bytes> {
    use std::io::Read;
    let decoder: Box<dyn Read + '_> = match encoding {
        ContentEncoding::Identity => return Ok(bytes),
        ContentEncoding::Gzip => Box::new(flate2::read::GzDecoder::new(bytes.as_ref())),
        ContentEncoding::Deflate => Box::new(flate2::read::ZlibDecoder::new(bytes.as_ref())),
        ContentEncoding::Brotli => Box::new(brotli::Decompressor::new(bytes.as_ref(), 8192)),
        ContentEncoding::Zstd => {
            let mut decoder =
                zstd::stream::read::Decoder::new(bytes.as_ref()).map_err(error::ErrorBadRequest)?;
            // The body fits in an 8 MiB history window. Bound frame workspace too.
            decoder.window_log_max(23).map_err(error::ErrorBadRequest)?;
            Box::new(decoder)
        }
        _ => return Ok(bytes),
    };
    // Stop decoding after the first excess byte, even for tiny compressed bombs.
    // Decompression, allocation and JSON parsing all share the validation permit.
    let mut decoded = Vec::new();
    decoder
        .take(VAULT_ACCOUNT_JSON_LIMIT as u64 + 1)
        .read_to_end(&mut decoded)
        .map_err(error::ErrorBadRequest)?;
    if decoded.len() > VAULT_ACCOUNT_JSON_LIMIT {
        return Err(error::ErrorPayloadTooLarge("control body is too large"));
    }
    Ok(Bytes::from(decoded))
}

struct RewrapMaterial {
    expected_vault_version: i64,
    kdf_salt: Vec<u8>,
    password_wrapper_id: Vec<u8>,
    password_ciphertext: Vec<u8>,
    recovery_salt: Vec<u8>,
    recovery_wrapper_id: Vec<u8>,
    recovery_ciphertext: Vec<u8>,
    account_state_record_id: Option<Vec<u8>>,
    encrypted_account_state: Vec<u8>,
    recovered_at: bool,
    proof_signature: [u8; 64],
    proof: Vec<u8>,
}

fn validate_rewrap_material(body: &VaultRewrapRequest) -> Result<RewrapMaterial> {
    validate_kdf(&body.kdf)?;
    let kdf_salt = decode_fixed::<16>(&body.kdf.salt, "KDF salt")?.to_vec();
    let password_wrapper_id =
        decode_fixed::<16>(&body.password_wrapper.id, "password wrapper id")?.to_vec();
    let password_ciphertext = decode_fixed::<48>(
        &body.password_wrapper.ciphertext,
        "password root ciphertext",
    )?
    .to_vec();
    let recovery_salt = decode_fixed::<16>(&body.recovery_wrapper.salt, "recovery salt")?.to_vec();
    let recovery_wrapper_id =
        decode_fixed::<16>(&body.recovery_wrapper.id, "recovery wrapper id")?.to_vec();
    let recovery_ciphertext = decode_fixed::<48>(
        &body.recovery_wrapper.ciphertext,
        "recovery root ciphertext",
    )?
    .to_vec();
    let account_state_record_id = decode_optional_fixed::<16>(
        body.account_state_record_id.as_deref(),
        "account state record id",
    )?
    .map(Vec::from);
    let encrypted_account_state = decode_limited(
        body.encrypted_account_state.as_deref().unwrap_or(""),
        MAX_ACCOUNT_STATE_CIPHERTEXT,
        "encrypted account state",
    )?;
    let expected_vault_version = i64::try_from(body.expected_vault_version)
        .map_err(|_| error::ErrorBadRequest("vault version is invalid"))?;
    let recovered_at = body.recovery.unwrap_or(false);
    let proof_signature = decode_fixed::<64>(&body.proof_signature, "rewrap proof signature")?;
    let proof = rewrap_proof_message(
        expected_vault_version,
        recovered_at,
        &body.kdf,
        &kdf_salt,
        &password_wrapper_id,
        &password_ciphertext,
        &recovery_salt,
        &recovery_wrapper_id,
        &recovery_ciphertext,
        account_state_record_id.as_deref(),
        &encrypted_account_state,
    )?;
    Ok(RewrapMaterial {
        expected_vault_version,
        kdf_salt,
        password_wrapper_id,
        password_ciphertext,
        recovery_salt,
        recovery_wrapper_id,
        recovery_ciphertext,
        account_state_record_id,
        encrypted_account_state,
        recovered_at,
        proof_signature,
        proof,
    })
}

struct OnePasswordChangeMaterial {
    current: PasswordProof,
    new: NewCredential,
    vault: Option<PasswordRewrapMaterial>,
}

fn validate_one_password_change(
    body: OnePasswordChangeRequest,
) -> Result<OnePasswordChangeMaterial> {
    let current = PasswordProof::new(
        None,
        body.current_credential,
        body.current_password_credential,
    )?;
    if current.is_empty() {
        return Err(error::ErrorBadRequest("the current password is not proven"));
    }
    Ok(OnePasswordChangeMaterial {
        current,
        new: NewCredential::new(body.new_credential, &body.new_salt, body.new_auth_version)?,
        vault: body
            .vault
            .as_ref()
            .map(validate_password_rewrap)
            .transpose()?,
    })
}

struct SetupMaterial {
    kdf_salt: Vec<u8>,
    password_wrapper_id: Vec<u8>,
    password_root_ciphertext: Vec<u8>,
    recovery_salt: Vec<u8>,
    recovery_wrapper_id: Vec<u8>,
    recovery_root_ciphertext: Vec<u8>,
    identity_key_version: u64,
    x25519_public_key: Vec<u8>,
    ed25519_public_key: Vec<u8>,
    fingerprint_sha256: Vec<u8>,
    identity_record_id: Vec<u8>,
    identity_private_ciphertext: Vec<u8>,
    account_state_record_id: Option<Vec<u8>>,
    encrypted_account_state: Vec<u8>,
    password: PasswordProof,
}

fn validate_setup_material(body: &VaultSetupRequest) -> Result<SetupMaterial> {
    if body.format_version != FORMAT_VERSION {
        return Err(error::ErrorBadRequest(
            "vault format version is unsupported",
        ));
    }
    validate_kdf(&body.kdf)?;
    if body.identity.key_version != 1 {
        return Err(error::ErrorBadRequest(
            "the first identity key version must be one",
        ));
    }
    let material = SetupMaterial {
        kdf_salt: decode_fixed::<16>(&body.kdf.salt, "KDF salt")?.to_vec(),
        password_wrapper_id: decode_fixed::<16>(&body.password_wrapper.id, "password wrapper id")?
            .to_vec(),
        password_root_ciphertext: decode_fixed::<48>(
            &body.password_wrapper.ciphertext,
            "password root ciphertext",
        )?
        .to_vec(),
        recovery_salt: decode_fixed::<16>(&body.recovery_wrapper.salt, "recovery salt")?.to_vec(),
        recovery_wrapper_id: decode_fixed::<16>(&body.recovery_wrapper.id, "recovery wrapper id")?
            .to_vec(),
        recovery_root_ciphertext: decode_fixed::<48>(
            &body.recovery_wrapper.ciphertext,
            "recovery root ciphertext",
        )?
        .to_vec(),
        identity_key_version: body.identity.key_version,
        x25519_public_key: decode_fixed::<32>(
            &body.identity.x25519_public_key,
            "X25519 public key",
        )?
        .to_vec(),
        ed25519_public_key: decode_fixed::<32>(
            &body.identity.ed25519_public_key,
            "Ed25519 public key",
        )?
        .to_vec(),
        fingerprint_sha256: decode_fixed::<32>(
            &body.identity.fingerprint_sha256,
            "identity fingerprint",
        )?
        .to_vec(),
        identity_record_id: decode_fixed::<16>(
            &body.identity.private_record_id,
            "identity record id",
        )?
        .to_vec(),
        identity_private_ciphertext: decode_limited(
            &body.identity.private_ciphertext,
            MAX_IDENTITY_PRIVATE_CIPHERTEXT,
            "encrypted identity private keys",
        )?,
        account_state_record_id: decode_optional_fixed::<16>(
            body.account_state_record_id.as_deref(),
            "account state record id",
        )?
        .map(Vec::from),
        encrypted_account_state: decode_limited(
            body.encrypted_account_state.as_deref().unwrap_or(""),
            MAX_ACCOUNT_STATE_CIPHERTEXT,
            "encrypted account state",
        )?,
        password: PasswordProof::new(
            body.legacy_password.clone(),
            body.current_credential.clone(),
            body.current_password_credential.clone(),
        )?,
    };
    if identity_fingerprint(&material.x25519_public_key, &material.ed25519_public_key)
        != material.fingerprint_sha256
    {
        return Err(error::ErrorBadRequest("identity fingerprint is invalid"));
    }
    Ok(material)
}

fn validate_kdf(kdf: &KdfRequest) -> Result<()> {
    if kdf.algorithm != ARGON2ID_ALGORITHM
        || kdf.operations != ARGON2ID_OPERATIONS
        || kdf.memory_bytes != ARGON2ID_MEMORY_BYTES
        || kdf.output_bytes != ARGON2ID_OUTPUT_BYTES
    {
        return Err(error::ErrorBadRequest(
            "unsupported Argon2id parameters; this client must use the fixed moderate profile",
        ));
    }
    Ok(())
}

pub(crate) struct PasswordRewrapMaterial {
    pub expected_vault_version: i64,
    pub kdf_salt: Vec<u8>,
    pub password_wrapper_id: Vec<u8>,
    pub password_ciphertext: Vec<u8>,
    pub proof_signature: Vec<u8>,
    pub proof: Vec<u8>,
}

pub(crate) fn validate_password_rewrap(
    body: &VaultPasswordRewrapRequest,
) -> Result<PasswordRewrapMaterial> {
    validate_kdf(&body.kdf)?;
    let expected_vault_version = i64::try_from(body.expected_vault_version)
        .map_err(|_| error::ErrorBadRequest("vault version is invalid"))?;
    let kdf_salt = decode_fixed::<16>(&body.kdf.salt, "KDF salt")?.to_vec();
    let password_wrapper_id =
        decode_fixed::<16>(&body.password_wrapper.id, "password wrapper id")?.to_vec();
    let password_ciphertext = decode_fixed::<48>(
        &body.password_wrapper.ciphertext,
        "password root ciphertext",
    )?
    .to_vec();
    let proof_signature =
        decode_fixed::<64>(&body.proof_signature, "password rewrap proof signature")?.to_vec();
    let proof = password_rewrap_proof_message(
        expected_vault_version,
        &body.kdf,
        &kdf_salt,
        &password_wrapper_id,
        &password_ciphertext,
    )?;
    Ok(PasswordRewrapMaterial {
        expected_vault_version,
        kdf_salt,
        password_wrapper_id,
        password_ciphertext,
        proof_signature,
        proof,
    })
}

fn password_rewrap_proof_message(
    expected_vault_version: i64,
    kdf: &KdfRequest,
    kdf_salt: &[u8],
    password_wrapper_id: &[u8],
    password_ciphertext: &[u8],
) -> Result<Vec<u8>> {
    let expected_vault_version = u64::try_from(expected_vault_version)
        .map_err(|_| error::ErrorBadRequest("vault version is invalid"))?;
    let mut output = b"aeralyth/vault-password-rewrap-proof/v1".to_vec();
    output.extend_from_slice(&FORMAT_VERSION.to_be_bytes());
    output.extend_from_slice(&expected_vault_version.to_be_bytes());
    append_proof_field(&mut output, kdf.algorithm.as_bytes())?;
    append_proof_field(&mut output, kdf_salt)?;
    output.extend_from_slice(&kdf.operations.to_be_bytes());
    output.extend_from_slice(&kdf.memory_bytes.to_be_bytes());
    output.extend_from_slice(&kdf.output_bytes.to_be_bytes());
    append_proof_field(&mut output, password_wrapper_id)?;
    append_proof_field(&mut output, password_ciphertext)?;
    Ok(output)
}

#[allow(clippy::too_many_arguments)]
fn rewrap_proof_message(
    expected_vault_version: i64,
    recovery: bool,
    kdf: &KdfRequest,
    kdf_salt: &[u8],
    password_wrapper_id: &[u8],
    password_ciphertext: &[u8],
    recovery_salt: &[u8],
    recovery_wrapper_id: &[u8],
    recovery_ciphertext: &[u8],
    account_state_record_id: Option<&[u8]>,
    encrypted_account_state: &[u8],
) -> Result<Vec<u8>> {
    let expected_vault_version = u64::try_from(expected_vault_version)
        .map_err(|_| error::ErrorBadRequest("vault version is invalid"))?;
    let mut output = b"aeralyth/vault-rewrap-proof/v1".to_vec();
    output.extend_from_slice(&FORMAT_VERSION.to_be_bytes());
    output.extend_from_slice(&expected_vault_version.to_be_bytes());
    output.push(u8::from(recovery));
    append_proof_field(&mut output, kdf.algorithm.as_bytes())?;
    append_proof_field(&mut output, kdf_salt)?;
    output.extend_from_slice(&kdf.operations.to_be_bytes());
    output.extend_from_slice(&kdf.memory_bytes.to_be_bytes());
    output.extend_from_slice(&kdf.output_bytes.to_be_bytes());
    append_proof_field(&mut output, password_wrapper_id)?;
    append_proof_field(&mut output, password_ciphertext)?;
    append_proof_field(&mut output, recovery_salt)?;
    append_proof_field(&mut output, recovery_wrapper_id)?;
    append_proof_field(&mut output, recovery_ciphertext)?;
    match account_state_record_id {
        Some(record_id) => {
            output.push(1);
            append_proof_field(&mut output, record_id)?;
        }
        None => output.push(0),
    }
    append_proof_field(&mut output, encrypted_account_state)?;
    Ok(output)
}

fn append_proof_field(output: &mut Vec<u8>, value: &[u8]) -> Result<()> {
    let length = u64::try_from(value.len())
        .map_err(|_| error::ErrorPayloadTooLarge("rewrap proof field is too large"))?;
    output.extend_from_slice(&length.to_be_bytes());
    output.extend_from_slice(value);
    Ok(())
}

fn validate_ciphertext_shape(entry_type: &str, ciphertext: u64, chunks: u64) -> Result<()> {
    match entry_type {
        "folder" if ciphertext == 0 && chunks == 0 => Ok(()),
        "file" if ciphertext > 16 && ciphertext <= MAX_CIPHERTEXT_BYTES && chunks > 0 => {
            let encrypted_payload = ciphertext
                .checked_sub(chunks.saturating_mul(16))
                .filter(|value| *value >= 4_096)
                .ok_or_else(|| error::ErrorBadRequest("ciphertext chunk layout is invalid"))?;
            if encrypted_payload.div_ceil(CRYPTO_CHUNK_BYTES) != chunks {
                return Err(error::ErrorBadRequest("ciphertext chunk layout is invalid"));
            }
            Ok(())
        }
        "file" => Err(error::ErrorBadRequest("ciphertext shape is invalid")),
        _ => Err(error::ErrorBadRequest("entry type is invalid")),
    }
}

fn validate_node_id(node_id: &str) -> Result<()> {
    if !is_modern_node_id(node_id) && !is_legacy_uuid_node_id(node_id) {
        return Err(error::ErrorBadRequest("node id is invalid"));
    }
    Ok(())
}

fn identifier(value: &Bytes) -> &str {
    std::str::from_utf8(value).expect("validated CBOR identifiers are ASCII")
}

fn is_modern_node_id(node_id: &str) -> bool {
    (8..=96).contains(&node_id.len())
        && node_id.starts_with("fil_")
        && node_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn is_legacy_uuid_node_id(node_id: &str) -> bool {
    let bytes = node_id.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => *byte == b'-',
            _ => byte.is_ascii_digit() || matches!(byte, b'a'..=b'f'),
        })
        && matches!(bytes[14], b'1'..=b'5')
        && matches!(bytes[19], b'8' | b'9' | b'a' | b'b')
}

fn validate_prefixed_id(value: &str, prefix: &str, label: &str) -> Result<()> {
    if !(8..=96).contains(&value.len())
        || !value.starts_with(prefix)
        || !value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    {
        return Err(error::ErrorBadRequest(format!("{label} is invalid")));
    }
    Ok(())
}

fn validate_sha256_checksum(value: &str) -> Result<String> {
    let value = value.trim();
    let decoded = STANDARD
        .decode(value)
        .map_err(|_| error::ErrorBadRequest("SHA-256 checksum is invalid"))?;
    if decoded.len() != 32 {
        return Err(error::ErrorBadRequest("SHA-256 checksum is invalid"));
    }
    Ok(value.to_owned())
}

fn identity_fingerprint(x25519: &[u8], ed25519: &[u8]) -> Vec<u8> {
    sha256_parts(&[x25519, ed25519]).to_vec()
}

fn decode_fixed<const SIZE: usize>(value: &str, label: &str) -> Result<[u8; SIZE]> {
    let value = value.trim();
    if value.len() != (SIZE * 4).div_ceil(3) {
        return Err(error::ErrorBadRequest(format!(
            "{label} has an invalid length"
        )));
    }
    URL_SAFE_NO_PAD
        .decode(value)
        .map_err(|_| error::ErrorBadRequest(format!("{label} is not valid base64url")))?
        .try_into()
        .map_err(|_| error::ErrorBadRequest(format!("{label} has an invalid length")))
}

fn decode_optional_fixed<const SIZE: usize>(
    value: Option<&str>,
    label: &str,
) -> Result<Option<[u8; SIZE]>> {
    value
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| decode_fixed::<SIZE>(value, label))
        .transpose()
}

fn decode_limited(value: &str, maximum: usize, label: &str) -> Result<Vec<u8>> {
    let value = value.trim();
    if value.len() > maximum.saturating_mul(4).div_ceil(3) {
        return Err(error::ErrorPayloadTooLarge(format!("{label} is too large")));
    }
    let decoded = URL_SAFE_NO_PAD
        .decode(value)
        .map_err(|_| error::ErrorBadRequest(format!("{label} is not valid base64url")))?;
    if decoded.len() > maximum {
        return Err(error::ErrorPayloadTooLarge(format!("{label} is too large")));
    }
    Ok(decoded)
}

async fn parse_node_publication(
    state: &AppState,
    user_id: &str,
    request: &HttpRequest,
    body: web::Payload,
    allow_parts: bool,
) -> Result<NodePublication> {
    let publication = if is_binary_publication(request) {
        let bytes = read_publication_body(request, body, VAULT_PUBLISH_JSON_LIMIT).await?;
        run_publication_decode(state, user_id, move || {
            vault_wire::decode_node_publication(bytes)
                .map_err(|failure| (400_u16, failure.to_string()))
        })
        .await?
    } else if allow_parts {
        require_json_publication(request)?;
        let bytes = read_publication_body(request, body, VAULT_PUBLISH_JSON_LIMIT).await?;
        run_publication_decode(state, user_id, move || {
            publish_upload_publication_from_json(&bytes)
        })
        .await?
    } else {
        require_json_publication(request)?;
        let bytes = read_publication_body(request, body, VAULT_PUBLISH_JSON_LIMIT).await?;
        run_publication_decode(state, user_id, move || {
            let body = serde_json::from_slice::<PublishRecordRequest>(&bytes)
                .map_err(portable_json_publication_error)?;
            node_publication_from_json(
                Vec::new(),
                body.bootstrap_cbor,
                body.bootstrap_signature,
                body.encrypted_manifest,
                body.wrappers,
            )
            .map_err(portable_publication_error)
        })
        .await?
    };
    if !allow_parts && !publication.parts.is_empty() {
        return Err(error::ErrorBadRequest(
            "record publication cannot contain upload parts",
        ));
    }
    Ok(publication)
}

fn publish_upload_publication_from_json(
    bytes: &[u8],
) -> std::result::Result<NodePublication, (u16, String)> {
    let body = serde_json::from_slice::<PublishUploadRequest>(bytes)
        .map_err(portable_json_publication_error)?;
    node_publication_from_json(
        body.parts,
        body.bootstrap_cbor,
        body.bootstrap_signature,
        body.encrypted_manifest,
        body.wrappers,
    )
    .map_err(portable_publication_error)
}

fn node_publication_from_json(
    parts: Vec<CompletedUploadPartRequest>,
    bootstrap_cbor: String,
    bootstrap_signature: String,
    encrypted_manifest: String,
    wrappers: Vec<String>,
) -> Result<NodePublication> {
    Ok(NodePublication {
        parts: parts
            .into_iter()
            .map(|part| vault_wire::CompletedPart {
                part_number: part.part_number,
                etag: part.etag,
                checksum_sha256: part.checksum_sha256,
            })
            .collect(),
        bootstrap_cbor: Bytes::from(decode_limited(&bootstrap_cbor, 65_536, "bootstrap record")?),
        bootstrap_signature: Bytes::copy_from_slice(&decode_fixed::<64>(
            &bootstrap_signature,
            "bootstrap signature",
        )?),
        encrypted_manifest: Bytes::from(decode_limited(
            &encrypted_manifest,
            MAX_MANIFEST_CIPHERTEXT,
            "encrypted manifest",
        )?),
        wrappers: wrappers
            .iter()
            .map(|wrapper| decode_limited(wrapper, 65_536, "key wrapper").map(Bytes::from))
            .collect::<Result<Vec<_>>>()?,
    })
}

async fn parse_share_directory_publication(
    state: &AppState,
    user_id: &str,
    request: &HttpRequest,
    body: web::Payload,
) -> Result<ShareDirectoryPublication> {
    if is_binary_publication(request) {
        let bytes = read_publication_body(request, body, VAULT_PUBLISH_JSON_LIMIT).await?;
        return run_publication_decode(state, user_id, move || {
            vault_wire::decode_share_directory(bytes)
                .map_err(|failure| (400_u16, failure.to_string()))
        })
        .await;
    }
    require_json_publication(request)?;
    let bytes = read_publication_body(request, body, VAULT_PUBLISH_JSON_LIMIT).await?;
    run_publication_decode(state, user_id, move || {
        let body = serde_json::from_slice::<PublishShareDirectoryRequest>(&bytes)
            .map_err(portable_json_publication_error)?;
        let decoded: Result<ShareDirectoryPublication> = (|| {
            Ok(ShareDirectoryPublication {
                directory_cbor: body
                    .directory_cbor
                    .as_deref()
                    .map(|value| decode_limited(value, 4_096, "share directory"))
                    .transpose()?
                    .map(Bytes::from),
                directory_signature: body
                    .directory_signature
                    .as_deref()
                    .map(|value| decode_fixed::<64>(value, "share directory signature"))
                    .transpose()?
                    .map(|value| Bytes::copy_from_slice(&value)),
                wrappers: body
                    .wrappers
                    .iter()
                    .map(|value| decode_limited(value, 65_536, "share wrapper").map(Bytes::from))
                    .collect::<Result<Vec<_>>>()?,
            })
        })();
        decoded.map_err(portable_publication_error)
    })
    .await
}

async fn parse_create_share_publication(
    state: &AppState,
    user_id: &str,
    request: &HttpRequest,
    body: web::Payload,
) -> Result<CreateSharePublication> {
    if is_binary_publication(request) {
        let bytes = read_publication_body(request, body, VAULT_SHARE_PUBLICATION_LIMIT).await?;
        return run_publication_decode(state, user_id, move || {
            vault_wire::decode_create_share(bytes).map_err(|failure| (400_u16, failure.to_string()))
        })
        .await;
    }
    require_json_publication(request)?;
    let bytes = read_publication_body(request, body, VAULT_SHARE_PUBLICATION_LIMIT).await?;
    run_publication_decode(state, user_id, move || {
        create_share_publication_from_json(&bytes)
    })
    .await
}

fn create_share_publication_from_json(
    bytes: &[u8],
) -> std::result::Result<CreateSharePublication, (u16, String)> {
    let body = serde_json::from_slice::<CreateShareRequest>(bytes)
        .map_err(portable_json_publication_error)?;
    let decoded: Result<CreateSharePublication> = (|| {
        Ok(CreateSharePublication {
            share_id: body.share_id,
            root_node_id: body.root_node_id,
            recipient_id: body.recipient_id,
            recipient_key_version: body.recipient_key_version,
            wrappers: body
                .wrappers
                .iter()
                .map(|value| decode_limited(value, 65_536, "share wrapper").map(Bytes::from))
                .collect::<Result<Vec<_>>>()?,
            envelopes: signed_envelopes_from_json(body.envelopes)?,
            owner_epoch_key: owner_epoch_key_from_json(body.owner_epoch_key)?,
        })
    })();
    decoded.map_err(portable_publication_error)
}

async fn parse_publish_epoch_publication(
    state: &AppState,
    user_id: &str,
    request: &HttpRequest,
    body: web::Payload,
) -> Result<PublishEpochPublication> {
    if is_binary_publication(request) {
        let bytes = read_publication_body(request, body, VAULT_SHARE_PUBLICATION_LIMIT).await?;
        return run_publication_decode(state, user_id, move || {
            vault_wire::decode_publish_epoch(bytes)
                .map_err(|failure| (400_u16, failure.to_string()))
        })
        .await;
    }
    require_json_publication(request)?;
    let bytes = read_publication_body(request, body, VAULT_SHARE_PUBLICATION_LIMIT).await?;
    run_publication_decode(state, user_id, move || {
        let body = serde_json::from_slice::<PublishEpochRequest>(&bytes)
            .map_err(portable_json_publication_error)?;
        let decoded: Result<PublishEpochPublication> = (|| {
            Ok(PublishEpochPublication {
                fence_snapshot_hash: Bytes::copy_from_slice(&decode_fixed::<32>(
                    &body.fence_snapshot_hash,
                    "fence snapshot hash",
                )?),
                wrappers: body
                    .wrappers
                    .iter()
                    .map(|value| decode_limited(value, 65_536, "share wrapper").map(Bytes::from))
                    .collect::<Result<Vec<_>>>()?,
                envelopes: signed_envelopes_from_json(body.envelopes)?,
                owner_epoch_key: owner_epoch_key_from_json(body.owner_epoch_key)?,
            })
        })();
        decoded.map_err(portable_publication_error)
    })
    .await
}

async fn run_publication_decode<T, Operation>(
    state: &AppState,
    user_id: &str,
    operation: Operation,
) -> Result<T>
where
    T: Send + 'static,
    Operation: FnOnce() -> std::result::Result<T, (u16, String)> + Send + 'static,
{
    state
        .vault_validation
        .run(user_id, operation)
        .await
        .map_err(vault_validation_error)?
        .map_err(publication_body_error)
}

async fn run_metadata_decode<T, Operation>(
    state: &AppState,
    user_id: &str,
    operation: Operation,
) -> Result<T>
where
    T: Send + 'static,
    Operation: FnOnce() -> std::result::Result<T, (u16, String)> + Send + 'static,
{
    state
        .interactive_validation
        .run(user_id, operation)
        .await
        .map_err(vault_validation_error)?
        .map_err(publication_body_error)
}

fn portable_publication_error(error: actix_web::Error) -> (u16, String) {
    (
        error.as_response_error().status_code().as_u16(),
        error.to_string(),
    )
}

fn portable_json_publication_error(error: serde_json::Error) -> (u16, String) {
    (400, format!("vault publication JSON is invalid: {error}"))
}

fn encode_json_response<T: Serialize>(value: &T) -> std::result::Result<Bytes, (u16, String)> {
    serde_json::to_vec(value)
        .map(Bytes::from)
        .map_err(|failure| (500, failure.to_string()))
}

fn publication_body_error((status, message): (u16, String)) -> actix_web::Error {
    match status {
        409 => error::ErrorConflict(message),
        413 => error::ErrorPayloadTooLarge(message),
        500..=599 => error::ErrorInternalServerError(message),
        _ => error::ErrorBadRequest(message),
    }
}

fn signed_envelopes_from_json(
    envelopes: Vec<SignedEnvelopeRequest>,
) -> Result<Vec<SignedEnvelope>> {
    envelopes
        .into_iter()
        .map(|envelope| {
            Ok(SignedEnvelope {
                canonical_cbor: Bytes::from(decode_limited(
                    &envelope.canonical_cbor,
                    131_072,
                    "share envelope",
                )?),
                signature: Bytes::copy_from_slice(&decode_fixed::<64>(
                    &envelope.signature,
                    "share envelope signature",
                )?),
            })
        })
        .collect()
}

fn owner_epoch_key_from_json(owner: OwnerEpochKeyRequest) -> Result<OwnerEpochKey> {
    Ok(OwnerEpochKey {
        wrapper_id: Bytes::copy_from_slice(&decode_fixed::<16>(
            &owner.wrapper_id,
            "owner epoch wrapper id",
        )?),
        ciphertext: Bytes::from(decode_limited(
            &owner.ciphertext,
            share_keys::BOUND_OWNER_KEY_BYTES,
            "owner epoch ciphertext",
        )?),
    })
}

fn is_binary_publication(request: &HttpRequest) -> bool {
    request
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .is_some_and(|value| {
            value
                .trim()
                .eq_ignore_ascii_case(VAULT_PUBLICATION_CONTENT_TYPE)
        })
}

fn require_json_publication(request: &HttpRequest) -> Result<()> {
    let media_type = request
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next())
        .map(str::trim)
        .map(str::to_ascii_lowercase);
    if media_type.as_deref().is_some_and(|value| {
        value == "application/json"
            || (value.starts_with("application/") && value.ends_with("+json"))
    }) {
        return Ok(());
    }
    Err(error::ErrorUnsupportedMediaType(
        "vault publication Content-Type must be application/json",
    ))
}

async fn read_publication_body(
    request: &HttpRequest,
    body: web::Payload,
    limit: usize,
) -> Result<Bytes> {
    crate::auth::read_control_body(request, body.into_inner(), limit).await
}

fn vault_validation_error(error: VaultValidationError) -> actix_web::Error {
    match error {
        VaultValidationError::Busy => {
            LoadShedError::too_many_requests("vault validation queue is full; retry shortly").into()
        }
        VaultValidationError::Worker(_) => {
            error::ErrorServiceUnavailable("vault validation worker failed")
        }
    }
}

fn publication_validation_error((conflict, message): (bool, String)) -> actix_web::Error {
    if conflict {
        error::ErrorConflict(message)
    } else {
        error::ErrorBadRequest(message)
    }
}

fn encode_bytes(value: impl AsRef<[u8]>) -> String {
    URL_SAFE_NO_PAD.encode(value)
}

fn random_id() -> Result<String> {
    let mut bytes = [0_u8; 18];
    getrandom::fill(&mut bytes).map_err(error::ErrorInternalServerError)?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

#[cfg(test)]
mod tests {
    use ed25519_dalek::{Signer, SigningKey};

    use super::*;

    #[actix_web::test]
    async fn presign_batches_complete_under_partial_admission_with_bounded_signing() {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::time::Duration;

        let service = crate::state::AsyncOperationService::new(2, 2, 2, 2);
        let occupied_service = service.clone();
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        let occupied = actix_web::rt::spawn(async move {
            occupied_service
                .run("same-user", async move {
                    started_tx.send(()).unwrap();
                    release_rx.await.unwrap();
                })
                .await
                .unwrap();
        });
        started_rx.await.unwrap();

        // One queue slot remains, even though either supported batch has more parts.
        for part_count in [4, MAX_PRESIGN_PARTS] {
            let active = Arc::new(AtomicUsize::new(0));
            let peak = Arc::new(AtomicUsize::new(0));
            let signed = Arc::new(AtomicUsize::new(0));
            let result = tokio::time::timeout(
                Duration::from_secs(2),
                service.run("same-user", async {
                    collect_presign_batch((0..part_count).map(|part| {
                        let active = Arc::clone(&active);
                        let peak = Arc::clone(&peak);
                        let signed = Arc::clone(&signed);
                        async move {
                            let count = active.fetch_add(1, Ordering::SeqCst) + 1;
                            peak.fetch_max(count, Ordering::SeqCst);
                            // Vary completion order to verify URLs remain paired with their parts.
                            tokio::time::sleep(Duration::from_millis(1 + (part % 3) as u64)).await;
                            active.fetch_sub(1, Ordering::SeqCst);
                            signed.fetch_add(1, Ordering::SeqCst);
                            Ok::<_, ()>(part)
                        }
                    }))
                    .await
                }),
            )
            .await
            .expect("a supported batch must finish without self-induced admission failure")
            .unwrap()
            .unwrap();
            assert_eq!(result, (0..part_count).collect::<Vec<_>>());
            assert_eq!(signed.load(Ordering::SeqCst), part_count);
            assert_eq!(peak.load(Ordering::SeqCst), PRESIGN_BATCH_CONCURRENCY);
            assert_eq!(active.load(Ordering::SeqCst), 0);
        }
        release_tx.send(()).unwrap();
        occupied.await.unwrap();
    }

    #[actix_web::test]
    async fn presign_batch_replenishes_slots_while_the_first_part_is_pending() {
        let (next_tx, next_rx) = tokio::sync::oneshot::channel();
        let mut next_tx = Some(next_tx);
        let mut next_rx = Some(next_rx);
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(2),
            collect_presign_batch((0..MAX_PRESIGN_PARTS).map(|part| {
                let wait_for_replacement = (part == 0).then(|| next_rx.take().unwrap());
                let release_first_part =
                    (part == PRESIGN_BATCH_CONCURRENCY).then(|| next_tx.take().unwrap());
                async move {
                    if let Some(replacement) = wait_for_replacement {
                        replacement.await.unwrap();
                    }
                    if let Some(release) = release_first_part {
                        release.send(()).unwrap();
                    }
                    Ok::<_, ()>(part)
                }
            })),
        )
        .await
        .expect("a finished slot must be refilled even while the first part remains pending")
        .unwrap();
        assert_eq!(result, (0..MAX_PRESIGN_PARTS).collect::<Vec<_>>());
    }

    #[actix_web::test]
    async fn presign_batch_rejection_does_not_start_any_signing() {
        use std::sync::Arc;
        use std::sync::atomic::{AtomicUsize, Ordering};

        let service = crate::state::AsyncOperationService::new(1, 1, 1, 1);
        let occupied_service = service.clone();
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = tokio::sync::oneshot::channel();
        let occupied = actix_web::rt::spawn(async move {
            occupied_service
                .run("same-user", async move {
                    started_tx.send(()).unwrap();
                    release_rx.await.unwrap();
                })
                .await
                .unwrap();
        });
        started_rx.await.unwrap();
        let signed = Arc::new(AtomicUsize::new(0));
        let result = service
            .run("same-user", async {
                collect_presign_batch((0..MAX_PRESIGN_PARTS).map(|part| {
                    let signed = Arc::clone(&signed);
                    async move {
                        signed.fetch_add(1, Ordering::SeqCst);
                        Ok::<_, ()>(part)
                    }
                }))
                .await
            })
            .await
            .unwrap_err();
        assert_eq!(
            actix_web::ResponseError::status_code(&result),
            actix_web::http::StatusCode::SERVICE_UNAVAILABLE
        );
        assert_eq!(signed.load(Ordering::SeqCst), 0);
        release_tx.send(()).unwrap();
        occupied.await.unwrap();
    }

    #[test]
    fn node_id_validation_accepts_modern_and_legacy_ids() {
        assert!(validate_node_id("fil_test").is_ok());
        assert!(validate_node_id("0cd06ddb-e797-4e7d-baf3-caa3a7880544").is_ok());
    }

    #[test]
    fn node_id_validation_rejects_malformed_ids() {
        for node_id in [
            "fil_abc",
            "0CD06DDB-E797-4E7D-BAF3-CAA3A7880544",
            "0cd06ddbe7974e7dbaf3caa3a7880544",
            "0cd06ddb-e797-0e7d-baf3-caa3a7880544",
            "0cd06ddb-e797-4e7d-7af3-caa3a7880544",
        ] {
            assert!(validate_node_id(node_id).is_err(), "accepted {node_id}");
        }
    }

    #[test]
    fn metadata_plan_batches_are_bounded_ancestor_first_and_storage_free() {
        assert!(OWNED_METADATA_PLANS_QUERY.contains("unnest($1::text[]) WITH ORDINALITY"));
        assert!(!OWNED_METADATA_PLANS_QUERY.contains("WITH RECURSIVE"));
        assert!(OWNED_METADATA_PLANS_QUERY.contains("ORDER BY requested.ordinal"));
        assert!(OWNED_METADATA_PLANS_QUERY.contains("w.record_version = heads.record_version"));
        assert!(!OWNED_METADATA_PLANS_QUERY.contains("object_key"));
        assert!(OWNED_METADATA_PLANS_QUERY.contains("vault_object_generations"));
        assert!(OWNED_SHARE_PREPARATION_PLANS_QUERY.contains("files.owner_id = $2"));
        assert!(OWNED_SHARE_PREPARATION_PLANS_QUERY.contains("files.id = requested.node_id"));
        assert!(!OWNED_SHARE_PREPARATION_PLANS_QUERY.contains("WITH RECURSIVE"));

        let source = include_str!("vault.rs");
        let production = source.split("#[cfg(test)]").next().unwrap_or(source);
        let handler = source_between(
            production,
            "pub async fn metadata_plans(",
            "fn owned_metadata_plan_from_row(",
        );
        assert!(handler.contains("MAX_METADATA_PLAN_REQUEST_NODES"));
        assert!(handler.contains("metadata_paging::load_page"));
        assert!(handler.contains("run_metadata_decode("));
        assert!(handler.contains("shared_download_plan_from_row("));
        assert!(handler.contains("metadata_paging::encode_page"));
        assert!(handler.contains("let mut verified = VerifiedEnvelopes::new()"));
        assert!(!handler.contains("sign_download_urls("));
        assert!(production.contains("MAX_METADATA_PLAN_RESPONSE_BYTES: usize = 8 * 1024 * 1024"));
    }

    #[test]
    fn owned_metadata_plans_reveal_trashed_nodes_without_enabling_share_preparation() {
        assert_eq!(
            OWNED_METADATA_PLANS_QUERY
                .matches("state IN ('active', 'trashed')")
                .count(),
            1,
            "selected listing payloads must include trashed nodes"
        );
        assert!(OWNED_SHARE_PREPARATION_PLANS_QUERY.contains("files.state = 'active'"));
        assert!(!OWNED_SHARE_PREPARATION_PLANS_QUERY.contains("'trashed'"));
    }

    #[test]
    fn share_authorization_version_matches_the_browser_protocol_vector() {
        let version =
            share_authorization_version("shr_test", 2, "usr_recipient", 4, 7, &[9_u8; 32]);

        assert_eq!(
            encode_bytes(version),
            "me5Sbd9R3sw1vLpt3dfq1E1fo7bDT4rNU54cTMPYBYE"
        );
    }

    #[test]
    fn metadata_plan_response_continues_before_eight_mebibytes() {
        let plan = |node_id: &str| MetadataPlanResponse {
            node_id: node_id.to_owned(),
            entry_type: "file".to_owned(),
            generation_number: 1,
            generation_id: "A".repeat(22),
            ciphertext_length: 4_112,
            crypto_chunk_bytes: CRYPTO_CHUNK_BYTES as i32,
            chunk_count: 1,
            ciphertext_merkle_root: "A".repeat(43),
            bootstrap_cbor: "bootstrap".to_owned(),
            bootstrap_signature: "signature".to_owned(),
            encrypted_manifest: "A".repeat(5 * 1024 * 1024),
            wrappers: Vec::new(),
            signer_key_version: 1,
            signer_ed25519_public_key: "A".repeat(43),
            record_version: 1,
            record_hash: "A".repeat(43),
            share: None,
        };
        let encoded = metadata_paging::encode_page(
            vec![plan("fil_first")],
            vec!["fil_first".into()],
            Vec::new(),
            Some(1),
            "snapshot".to_owned(),
        )
        .unwrap();
        let value: serde_json::Value = serde_json::from_slice(&encoded).unwrap();

        assert!(encoded.len() <= MAX_METADATA_PLAN_RESPONSE_BYTES);
        assert_eq!(value["plans"].as_array().unwrap().len(), 1);
        assert_eq!(value["continuation"], 1);
        assert!(value.get("unavailable").is_none());
        assert_eq!(
            metadata_paging::encode_page(
                vec![plan("fil_first")],
                vec!["fil_other".into()],
                Vec::new(),
                None,
                "snapshot".into()
            )
            .unwrap_err()
            .0,
            409
        );
    }

    #[test]
    fn selected_shared_metadata_cannot_silently_disappear_from_a_page() {
        for response in [
            SharedDownloadCpuResponse::Conflict,
            SharedDownloadCpuResponse::NotFound,
        ] {
            assert_eq!(
                shared_metadata_response(response)
                    .err()
                    .unwrap()
                    .as_response_error()
                    .status_code(),
                actix_web::http::StatusCode::CONFLICT
            );
        }
    }

    #[test]
    fn unlock_material_keeps_account_state_lazy_compact_and_binary() {
        assert_eq!(MAX_ACCOUNT_STATE_CIPHERTEXT, 16 * 1024);
        let source = include_str!("vault.rs");
        let production = source.split("#[cfg(test)]").next().unwrap_or(source);
        let unlock = source_between(
            production,
            "pub async fn unlock_material(",
            "pub async fn account_state(",
        );
        assert!(unlock.contains("account_state_ciphertext_bytes"));
        assert!(
            !unlock.contains("encode_bytes(row.get::<_, Vec<u8>>(\"encrypted_account_state\"))")
        );
        let lazy = source_between(
            production,
            "pub async fn account_state(",
            "pub async fn rewrap(",
        );
        assert!(lazy.contains("application/octet-stream"));
        assert!(lazy.contains("x-vault-account-state-record-id"));
        let migration = include_str!("../../../database/init/021_compact_account_state.sql");
        assert!(migration.contains("octet_length(encrypted_account_state) <= 16384"));
        assert!(migration.contains("NOT VALID"));
    }

    #[test]
    fn publication_pipeline_stays_decode_once_bounded_and_binary_first() {
        let source = include_str!("vault.rs");
        let production = source.split("#[cfg(test)]").next().unwrap_or(source);

        assert!(!production.contains("decode_wrapper("));
        assert!(!production.contains("decode_share_envelope("));
        assert!(production.contains(".map(decode_wrapper_material)"));
        assert!(production.contains("verify_share_envelope_material("));
        assert!(production.contains("let wrapper = decode_wrapper_material(canonical)"));
        assert!(production.contains("application/vnd.aeralyth.vault-publication"));
        assert!(production.contains("vault_wire::decode_node_publication"));
        let legacy_json_parser =
            ["serde_json::from_slice", "::<", "PublishUploadRequest>"].concat();
        assert!(production.contains(&legacy_json_parser));

        for (start, end) in [
            (
                "async fn parse_node_publication(",
                "fn node_publication_from_json(",
            ),
            (
                "async fn parse_share_directory_publication(",
                "async fn parse_create_share_publication(",
            ),
            (
                "async fn parse_create_share_publication(",
                "async fn parse_publish_epoch_publication(",
            ),
            (
                "async fn parse_publish_epoch_publication(",
                "async fn run_publication_decode<",
            ),
        ] {
            let body = source_between(production, start, end);
            assert!(
                body.contains("run_publication_decode"),
                "{start} must offload both binary and JSON/base64 publication decoding"
            );
            assert!(
                body.contains("serde_json::from_slice")
                    || body.contains("create_share_publication_from_json"),
                "{start} must offload legacy JSON deserialization with its base64 conversion"
            );
        }

        let publish_upload = source_between(
            production,
            "pub async fn publish_upload(",
            "pub async fn publish_record(",
        );
        assert_markers_in_order(
            publish_upload,
            &["release_request_connection", "validate_completed_parts"],
        );
        assert!(publish_upload.contains("run_publication_decode"));

        let e2ee = include_str!("../e2ee.rs");
        assert!(e2ee.contains("#[derive(Debug, Eq, PartialEq)]\npub struct DecodedWrapper"));
        let body = source_between(
            production,
            "fn publication_share_wrappers<'a>(",
            "fn node_record_writes<'a>(",
        );
        assert!(body.contains("Vec<&'a ShareWrapperMaterial>"));
        assert!(!body.contains("wrapper.clone()"));

        for (start, end) in [
            (
                "pub async fn publish_share_directory(",
                "pub async fn create_share(",
            ),
            ("pub async fn create_share(", "pub async fn list_shares("),
            (
                "pub async fn pending_epoch_rotation(",
                "pub async fn begin_epoch_rotation(",
            ),
            (
                "pub async fn begin_epoch_rotation(",
                "async fn load_epoch_rotation_recipients(",
            ),
            (
                "pub async fn publish_epoch_rotation(",
                "pub async fn abort_epoch_rotation(",
            ),
            (
                "async fn decode_and_verify_node_record(",
                "fn validate_record_for_upload(",
            ),
        ] {
            let body = production
                .split_once(start)
                .and_then(|(_, tail)| tail.split_once(end))
                .map(|(body, _)| body)
                .expect("validation path should remain inspectable");
            assert!(
                body.contains("vault_validation") || body.contains("run_publication_decode"),
                "{start} must keep CPU-heavy work off Actix workers"
            );
        }
    }

    #[test]
    fn folder_publication_batches_are_bounded_set_wise_and_retry_safe() {
        let source = include_str!("vault.rs");
        let production = source.split("#[cfg(test)]").next().unwrap_or(source);
        let handler = source_between(
            production,
            "pub async fn publish_folders_batch(",
            "pub async fn publish_record(",
        );
        assert_markers_in_order(
            handler,
            &[
                "release_request_connection",
                "decode_folder_batch",
                "decode_and_verify_folder_batch",
                "publish_folder_batch_transaction",
            ],
        );
        let transaction = source_between(
            production,
            "async fn publish_folder_batch_transaction(",
            "fn validate_node_publication_material(",
        );
        for marker in [
            "decoded.len() > 100",
            "parents before children",
            "ancestry_truncated",
            "FOR UPDATE OF files",
            "FROM unnest(",
            "INSERT INTO vault_node_records",
            "INSERT INTO vault_wrappers",
            "INSERT INTO vault_node_heads",
            "INSERT INTO vault_share_sync_jobs",
            ".commit()",
        ] {
            assert!(
                transaction.contains(marker),
                "missing batch invariant: {marker}"
            );
        }
        assert!(transaction.contains("folder batch was only partially published"));
        assert!(transaction.contains("record_hashes[index].as_slice()"));
    }

    #[test]
    fn recursive_vault_paths_are_admitted_in_their_database_phase() {
        let source = include_str!("vault.rs");
        let production = source.split("#[cfg(test)]").next().unwrap_or(source);
        for (start, end) in [
            (
                "pub async fn publish_upload(",
                "pub async fn publish_folders_batch(",
            ),
            (
                "pub async fn publish_folders_batch(",
                "pub async fn publish_record(",
            ),
            (
                "pub async fn publish_record(",
                "pub async fn metadata_plans(",
            ),
            (
                "pub async fn metadata_plans(",
                "fn owned_metadata_plan_from_row(",
            ),
            (
                "pub async fn download_plan(",
                "pub async fn download_plans(",
            ),
            ("pub async fn download_plans(", "enum DownloadPlanSource"),
            ("pub async fn share_plan(", "pub async fn share_contexts("),
            (
                "pub async fn share_contexts(",
                "pub async fn share_sync_jobs(",
            ),
            (
                "pub async fn publish_share_directory(",
                "pub async fn create_share(",
            ),
            ("pub async fn create_share(", "pub async fn list_shares("),
            (
                "pub async fn pending_epoch_rotation(",
                "pub async fn begin_epoch_rotation(",
            ),
            (
                "pub async fn begin_epoch_rotation(",
                "async fn load_epoch_rotation_recipients(",
            ),
            (
                "pub async fn publish_epoch_rotation(",
                "pub async fn abort_epoch_rotation(",
            ),
        ] {
            let handler = source_between(production, start, end);
            let owns_phase = handler.contains("acquire_recursive_operation")
                || handler.contains("acquire_interactive_operation");
            let delegated_snapshot =
                start == "pub async fn download_plan(" && handler.contains("shared_download_plan");
            assert!(
                owns_phase || delegated_snapshot,
                "{start} must admit its database traversal phase"
            );
        }

        let snapshot_helper = source_between(
            production,
            "async fn read_owned_subtree_snapshot(",
            "async fn load_epoch_publication_snapshot(",
        );
        assert!(
            !snapshot_helper.contains("acquire_recursive_operation"),
            "the create-share handler owns separate permits for its two database phases"
        );
    }

    #[actix_web::test]
    async fn node_publication_route_pipeline_decodes_each_wrapper_once() {
        let manifest = Bytes::from_static(b"encrypted-manifest-with-tag");
        let wrapper = encode_route_wrapper_fixture();
        let wrapper_hash = sha256(&wrapper);
        let signing_key = SigningKey::from_bytes(&[7_u8; 32]);
        let bootstrap = encode_route_bootstrap_fixture(sha256(&manifest), wrapper_hash);
        let signature = signing_key.sign(&bootstrap).to_bytes();
        let calls = crate::state::VaultValidationService::new(1, 1, 2, 2)
            .run("user-route-test", move || {
                crate::e2ee::reset_wrapper_decode_calls();
                let decoded = validate_node_publication_material(
                    NodePublication {
                        parts: Vec::new(),
                        bootstrap_cbor: Bytes::from(bootstrap),
                        bootstrap_signature: Bytes::copy_from_slice(&signature),
                        encrypted_manifest: manifest,
                        wrappers: vec![Bytes::from(wrapper)],
                    },
                    vec![(1, signing_key.verifying_key().to_bytes().to_vec())],
                )
                .expect("the route validation fixture should be accepted");
                validate_record_for_upload(
                    &decoded,
                    &VaultUpload {
                        id: "upl_test".to_owned(),
                        node_id: "fil_test".to_owned(),
                        parent_id: None,
                        entry_type: "file".to_owned(),
                        generation_number: 1,
                        generation_id: vec![3_u8; 16],
                        object_key: None,
                        ciphertext_length: 25,
                        chunk_count: 1,
                        mode: "single".to_owned(),
                        part_size_bytes: None,
                        multipart_upload_id: None,
                        status: "pending".to_owned(),
                        checksum_sha256: None,
                    },
                )
                .unwrap();
                validate_owner_wrappers(&decoded, None).unwrap();
                crate::e2ee::wrapper_decode_calls()
            })
            .await
            .unwrap();
        assert_eq!(
            calls, 1,
            "the blocking route pipeline must decode once and reuse typed wrapper material"
        );
    }

    #[test]
    fn database_leases_are_released_before_blocking_validation() {
        let source = include_str!("vault.rs");
        let production = source.split("#[cfg(test)]").next().unwrap_or(source);

        for (start, end) in [
            ("pub async fn share_plan(", "pub async fn share_contexts("),
            (
                "pub async fn pending_epoch_rotation(",
                "pub async fn begin_epoch_rotation(",
            ),
        ] {
            let body = source_between(production, start, end);
            assert_markers_in_order(
                body,
                &[".commit()", "drop(client)", "run_publication_decode"],
            );
        }

        let begin = source_between(
            production,
            "pub async fn begin_epoch_rotation(",
            "async fn load_epoch_rotation_recipients(",
        );
        assert_markers_in_order(begin, &[".commit()", "drop(client)", ".vault_validation"]);
        assert!(
            begin.matches("drop(client)").count() >= 2,
            "both rotation read and write transactions must release their leases"
        );

        let create = source_between(
            production,
            "pub async fn create_share(",
            "pub async fn list_shares(",
        );
        assert_markers_in_order(
            create,
            &[
                "read_owned_subtree_snapshot",
                ".vault_validation",
                "let mut client = state",
            ],
        );

        let publish = source_between(
            production,
            "pub async fn publish_epoch_rotation(",
            "pub async fn abort_epoch_rotation(",
        );
        assert_markers_in_order(
            publish,
            &[
                ".commit()",
                "drop(client)",
                ".vault_validation",
                "let mut client = state",
            ],
        );

        let directory = source_between(
            production,
            "pub async fn publish_share_directory(",
            "pub async fn create_share(",
        );
        assert_markers_in_order(
            directory,
            &[
                ".commit()",
                "drop(client)",
                ".vault_validation",
                "let mut client = state",
            ],
        );

        let unlock = source_between(
            production,
            "pub async fn unlock_material(",
            "pub async fn rewrap(",
        );
        assert_markers_in_order(
            unlock,
            &[
                "release_request_connection",
                "run_metadata_decode",
                "encode_json_response",
            ],
        );

        let download = source_between(
            production,
            "pub async fn download_plan(",
            "pub async fn download_plans(",
        );
        assert_markers_in_order(
            download,
            &[
                "release_request_connection",
                "sign_download_urls(",
                "run_metadata_decode",
                "encode_json_response",
            ],
        );

        let batch = source_between(
            production,
            "pub async fn download_plans(",
            "enum DownloadPlanSource",
        );
        assert_markers_in_order(
            batch,
            &[
                "acquire_interactive_operation",
                "SHARED_PAYLOAD_BATCH_QUERY",
                "release_request_connection",
                "sign_download_urls(",
                "run_metadata_decode",
            ],
        );
        // An explicit transaction would hold share locks for two more round trips.
        assert!(!batch.contains(".transaction()"));
        // A whole batch is signed in one storage operation and decoded in one
        // CPU job, never one queue slot per node.
        assert_eq!(batch.matches("sign_download_urls(").count(), 1);
        assert_eq!(batch.matches("run_metadata_decode(").count(), 1);
        assert!(!batch.contains(".storage_operations"));
        let signing = source_between(
            production,
            "async fn sign_download_urls(",
            "fn owned_download_plan_from_row(",
        );
        assert_eq!(signing.matches(".url_signing").count(), 1);
        assert_markers_in_order(
            signing,
            &[".url_signing", "for object_key in", ".download_url("],
        );

        let shared = source_between(
            production,
            "async fn load_shared_plan(",
            "enum SharedDownloadCpuResponse",
        );
        assert_markers_in_order(
            shared,
            &[
                "SHARED_DOWNLOAD_SNAPSHOT_QUERY",
                "release_request_connection",
                "sign_download_urls(",
                "run_metadata_decode",
                "encode_json_response",
            ],
        );

        let snapshot = source_between(
            production,
            "async fn subtree_snapshot(",
            "fn snapshot_hash(",
        );
        assert!(snapshot.contains("WITH ORDINALITY"));
        assert!(snapshot.contains("ORDER BY requested.ordinal"));
        assert!(!snapshot.contains("sort_"));
    }

    #[test]
    fn encrypted_upload_plans_do_not_advertise_unusable_resume_parts() {
        let source = include_str!("vault.rs");
        let production = source.split("#[cfg(test)]").next().unwrap_or(source);
        let response = source_between(
            production,
            "struct VaultUploadPlanResponse {",
            "struct ChecksumRequest {",
        );
        let init = source_between(
            production,
            "pub async fn init_upload(",
            "pub async fn presign_content(",
        );
        let multipart = source_between(
            production,
            "pub async fn presign_part(",
            "pub async fn publish_upload(",
        );

        assert!(!response.contains("existing_parts"));
        assert!(!init.contains("uploaded_parts("));
        assert!(init.contains("now() + interval '1 hour'"));
        assert!(
            !production.contains("interval '24 hours'"),
            "encrypted upload code must not regress to the legacy 24-hour lease"
        );
        let single_part = multipart
            .split("pub async fn presign_parts(")
            .next()
            .unwrap();
        assert!(single_part.contains("renew_vault_upload_idle_lease"));
        let batched_parts = multipart
            .split("pub async fn presign_parts(")
            .nth(1)
            .unwrap();
        assert!(batched_parts.contains("renew_vault_upload_idle_lease"));
    }

    #[test]
    fn legacy_json_publications_remain_a_compatible_fallback() {
        let publication = node_publication_from_json(
            Vec::new(),
            encode_bytes([1_u8, 2, 3]),
            encode_bytes([4_u8; 64]),
            encode_bytes([5_u8; 16]),
            vec![encode_bytes([6_u8, 7, 8])],
        )
        .unwrap();
        assert_eq!(publication.bootstrap_cbor.as_ref(), &[1, 2, 3]);
        assert_eq!(publication.bootstrap_signature.as_ref(), &[4_u8; 64]);
        assert_eq!(publication.encrypted_manifest.as_ref(), &[5_u8; 16]);
        assert_eq!(publication.wrappers[0].as_ref(), &[6, 7, 8]);

        let request = actix_web::test::TestRequest::post()
            .insert_header((CONTENT_TYPE, VAULT_PUBLICATION_CONTENT_TYPE))
            .to_http_request();
        assert!(is_binary_publication(&request));

        let request = actix_web::test::TestRequest::post()
            .insert_header((CONTENT_TYPE, "application/json; charset=utf-8"))
            .to_http_request();
        assert!(require_json_publication(&request).is_ok());
        let request = actix_web::test::TestRequest::post()
            .insert_header((CONTENT_TYPE, "application/vnd.aeralyth+json"))
            .to_http_request();
        assert!(require_json_publication(&request).is_ok());
        let request = actix_web::test::TestRequest::post()
            .insert_header((CONTENT_TYPE, "text/plain"))
            .to_http_request();
        assert_eq!(
            require_json_publication(&request)
                .unwrap_err()
                .as_response_error()
                .status_code(),
            actix_web::http::StatusCode::UNSUPPORTED_MEDIA_TYPE
        );
        assert_eq!(
            publication_body_error((409, "stale snapshot".to_owned()))
                .as_response_error()
                .status_code(),
            actix_web::http::StatusCode::CONFLICT
        );
    }

    #[test]
    fn representative_share_server_parse_compares_binary_with_actual_legacy_json() {
        const WRAPPER_COUNT: usize = 1_024;
        const ENVELOPE_COUNT: usize = 128;
        const SAMPLES: usize = 7;
        let wrapper = vec![7_u8; 4 * 1_024];
        let envelope = vec![8_u8; 512];
        let signature = vec![9_u8; 64];
        let wrapper_text = encode_bytes(&wrapper);
        let envelope_text = encode_bytes(&envelope);
        let signature_text = encode_bytes(&signature);
        let json = serde_json::to_vec(&serde_json::json!({
            "shareId": "shr_representative",
            "rootNodeId": "fil_representative",
            "recipientId": "usr_representative",
            "recipientKeyVersion": 7,
            "wrappers": vec![wrapper_text; WRAPPER_COUNT],
            "envelopes": (0..ENVELOPE_COUNT)
                .map(|_| serde_json::json!({
                    "canonicalCbor": envelope_text,
                    "signature": signature_text,
                }))
                .collect::<Vec<_>>(),
            "ownerEpochKey": {
                "wrapperId": encode_bytes([3_u8; 16]),
                "ciphertext": encode_bytes([4_u8; 48]),
            },
        }))
        .unwrap();
        assert!(json.len() < VAULT_PUBLISH_JSON_LIMIT);

        let mut binary = vec![b'A', b'V', b'L', b'T', 1, 3, 0, 0];
        push_wire_bytes(&mut binary, b"shr_representative");
        push_wire_bytes(&mut binary, b"fil_representative");
        push_wire_bytes(&mut binary, b"usr_representative");
        binary.extend_from_slice(&7_u64.to_be_bytes());
        push_wire_u32(&mut binary, WRAPPER_COUNT as u32);
        for _ in 0..WRAPPER_COUNT {
            push_wire_bytes(&mut binary, &wrapper);
        }
        push_wire_u32(&mut binary, ENVELOPE_COUNT as u32);
        for _ in 0..ENVELOPE_COUNT {
            push_wire_bytes(&mut binary, &envelope);
            push_wire_bytes(&mut binary, &signature);
        }
        push_wire_bytes(&mut binary, &[3_u8; 16]);
        push_wire_bytes(&mut binary, &[4_u8; 48]);
        let binary = Bytes::from(binary);

        std::hint::black_box(vault_wire::decode_create_share(binary.clone()).unwrap());
        std::hint::black_box(create_share_publication_from_json(&json).unwrap());
        let mut binary_micros = Vec::with_capacity(SAMPLES);
        let mut json_micros = Vec::with_capacity(SAMPLES);
        for _ in 0..SAMPLES {
            let started = std::time::Instant::now();
            std::hint::black_box(vault_wire::decode_create_share(binary.clone()).unwrap());
            binary_micros.push(started.elapsed().as_micros());

            let started = std::time::Instant::now();
            let publication = create_share_publication_from_json(&json).unwrap();
            assert_eq!(publication.wrappers.len(), WRAPPER_COUNT);
            assert_eq!(publication.envelopes.len(), ENVELOPE_COUNT);
            std::hint::black_box(publication);
            json_micros.push(started.elapsed().as_micros());
        }
        binary_micros.sort_unstable();
        json_micros.sort_unstable();
        let binary_median = binary_micros[SAMPLES / 2];
        let json_median = json_micros[SAMPLES / 2];
        assert!(binary_median < json_median);
        println!(
            "{{\"metric\":\"vault_server_share_publication_parse\",\"binaryBytes\":{},\"legacyJsonBytes\":{},\"samples\":{SAMPLES},\"binaryMedianMicros\":{binary_median},\"legacyJsonMedianMicros\":{json_median}}}",
            binary.len(),
            json.len(),
        );
    }

    #[test]
    fn representative_node_server_parse_is_zero_copy_and_beats_actual_legacy_json() {
        const WRAPPER_COUNT: usize = 64;
        const SAMPLES: usize = 7;
        let bootstrap = vec![3_u8; 8 * 1_024];
        let signature = vec![4_u8; 64];
        let manifest = vec![5_u8; MAX_MANIFEST_CIPHERTEXT];
        let wrapper = vec![6_u8; 8 * 1_024];
        let json = serde_json::to_vec(&serde_json::json!({
            "parts": [],
            "bootstrapCbor": encode_bytes(&bootstrap),
            "bootstrapSignature": encode_bytes(&signature),
            "encryptedManifest": encode_bytes(&manifest),
            "wrappers": vec![encode_bytes(&wrapper); WRAPPER_COUNT],
        }))
        .unwrap();
        assert!(json.len() < VAULT_PUBLISH_JSON_LIMIT);

        let mut binary = vec![b'A', b'V', b'L', b'T', 1, 1, 0, 0];
        push_wire_u32(&mut binary, 0);
        push_wire_bytes(&mut binary, &bootstrap);
        push_wire_bytes(&mut binary, &signature);
        push_wire_bytes(&mut binary, &manifest);
        push_wire_u32(&mut binary, WRAPPER_COUNT as u32);
        for _ in 0..WRAPPER_COUNT {
            push_wire_bytes(&mut binary, &wrapper);
        }
        let binary = Bytes::from(binary);
        let allocation_start = binary.as_ptr() as usize;
        let allocation_end = allocation_start + binary.len();
        let decoded = vault_wire::decode_node_publication(binary.clone()).unwrap();
        let copied_binary_field_bytes = decoded
            .wrappers
            .iter()
            .chain([
                &decoded.bootstrap_cbor,
                &decoded.bootstrap_signature,
                &decoded.encrypted_manifest,
            ])
            .filter(|field| {
                let start = field.as_ptr() as usize;
                start < allocation_start || start + field.len() > allocation_end
            })
            .map(|field| field.len())
            .sum::<usize>();
        assert_eq!(copied_binary_field_bytes, 0);

        std::hint::black_box(publish_upload_publication_from_json(&json).unwrap());
        let mut binary_micros = Vec::with_capacity(SAMPLES);
        let mut json_micros = Vec::with_capacity(SAMPLES);
        for _ in 0..SAMPLES {
            let started = std::time::Instant::now();
            std::hint::black_box(vault_wire::decode_node_publication(binary.clone()).unwrap());
            binary_micros.push(started.elapsed().as_micros());

            let started = std::time::Instant::now();
            let publication = publish_upload_publication_from_json(&json).unwrap();
            assert_eq!(publication.wrappers.len(), WRAPPER_COUNT);
            std::hint::black_box(publication);
            json_micros.push(started.elapsed().as_micros());
        }
        binary_micros.sort_unstable();
        json_micros.sort_unstable();
        let binary_median = binary_micros[SAMPLES / 2];
        let json_median = json_micros[SAMPLES / 2];
        assert!(binary_median < json_median);
        println!(
            "{{\"metric\":\"vault_server_node_publication_parse\",\"binaryBytes\":{},\"legacyJsonBytes\":{},\"samples\":{SAMPLES},\"binaryMedianMicros\":{binary_median},\"legacyJsonMedianMicros\":{json_median},\"copiedBinaryFieldBytes\":{copied_binary_field_bytes}}}",
            binary.len(),
            json.len(),
        );
    }

    #[test]
    fn validates_encrypted_chunk_layouts() {
        assert!(validate_ciphertext_shape("folder", 0, 0).is_ok());
        assert!(validate_ciphertext_shape("file", 4_112, 1).is_ok());
        assert!(validate_ciphertext_shape("file", CRYPTO_CHUNK_BYTES + 16, 1).is_ok());
        assert!(validate_ciphertext_shape("file", 4_096, 1).is_err());
        assert!(validate_ciphertext_shape("file", 4_112, 2).is_err());
        assert!(validate_ciphertext_shape("folder", 4_112, 1).is_err());
    }

    #[test]
    fn rejects_stale_or_replaced_node_heads() {
        let current_hash = [9_u8; 32];
        let successor = bootstrap_for_cas(2, Some(current_hash));
        assert!(validate_head_cas(1, &current_hash, &successor).is_ok());

        let stale = bootstrap_for_cas(1, None);
        assert!(validate_head_cas(1, &current_hash, &stale).is_err());

        let replacement = bootstrap_for_cas(2, Some([8_u8; 32]));
        assert!(validate_head_cas(1, &current_hash, &replacement).is_err());
    }

    #[test]
    fn share_snapshot_hash_commits_order_and_node_heads() {
        let first = SnapshotNode {
            node_id: "fil_alpha".to_owned(),
            parent_id: None,
            depth: 0,
            entry_type: "folder".to_owned(),
            generation_number: 1,
            generation_id: None,
            record_version: 1,
            record_hash: vec![1_u8; 32],
        };
        let second = SnapshotNode {
            node_id: "fil_beta".to_owned(),
            parent_id: Some("fil_alpha".to_owned()),
            depth: 1,
            entry_type: "file".to_owned(),
            generation_number: 2,
            generation_id: Some(vec![2_u8; 16]),
            record_version: 3,
            record_hash: vec![3_u8; 32],
        };
        let ordered = snapshot_hash(&[clone_snapshot(&first), clone_snapshot(&second)]);
        let reordered = snapshot_hash(&[clone_snapshot(&second), clone_snapshot(&first)]);
        assert_ne!(ordered, reordered);

        let mut changed = clone_snapshot(&second);
        changed.record_hash[0] ^= 1;
        assert_ne!(ordered, snapshot_hash(&[clone_snapshot(&first), changed]));
    }

    #[test]
    fn rewrap_proof_rejects_field_changes() {
        let kdf = KdfRequest {
            algorithm: ARGON2ID_ALGORITHM.to_owned(),
            salt: encode_bytes([1_u8; 16]),
            operations: ARGON2ID_OPERATIONS,
            memory_bytes: ARGON2ID_MEMORY_BYTES,
            output_bytes: ARGON2ID_OUTPUT_BYTES,
        };
        let proof = rewrap_proof_message(
            7,
            true,
            &kdf,
            &[1_u8; 16],
            &[2_u8; 16],
            &[3_u8; 48],
            &[4_u8; 16],
            &[5_u8; 16],
            &[6_u8; 48],
            Some(&[7_u8; 16]),
            &[8_u8; 64],
        )
        .unwrap();
        let signing_key = SigningKey::from_bytes(&[9_u8; 32]);
        let signature = signing_key.sign(&proof).to_bytes();
        assert!(
            verify_ed25519_signature(&proof, &signature, &signing_key.verifying_key().to_bytes(),)
                .is_ok()
        );

        let changed = rewrap_proof_message(
            8,
            true,
            &kdf,
            &[1_u8; 16],
            &[2_u8; 16],
            &[3_u8; 48],
            &[4_u8; 16],
            &[5_u8; 16],
            &[6_u8; 48],
            Some(&[7_u8; 16]),
            &[8_u8; 64],
        )
        .unwrap();
        assert!(
            verify_ed25519_signature(
                &changed,
                &signature,
                &signing_key.verifying_key().to_bytes(),
            )
            .is_err()
        );
    }

    #[test]
    fn password_rewrap_proof_rejects_wrapper_changes() {
        let kdf = KdfRequest {
            algorithm: ARGON2ID_ALGORITHM.to_owned(),
            salt: encode_bytes([1_u8; 16]),
            operations: ARGON2ID_OPERATIONS,
            memory_bytes: ARGON2ID_MEMORY_BYTES,
            output_bytes: ARGON2ID_OUTPUT_BYTES,
        };
        let proof =
            password_rewrap_proof_message(7, &kdf, &[1_u8; 16], &[2_u8; 16], &[3_u8; 48]).unwrap();
        let signing_key = SigningKey::from_bytes(&[9_u8; 32]);
        let signature = signing_key.sign(&proof).to_bytes();
        assert!(
            verify_ed25519_signature(&proof, &signature, &signing_key.verifying_key().to_bytes())
                .is_ok()
        );

        let changed =
            password_rewrap_proof_message(7, &kdf, &[1_u8; 16], &[4_u8; 16], &[3_u8; 48]).unwrap();
        assert!(
            verify_ed25519_signature(
                &changed,
                &signature,
                &signing_key.verifying_key().to_bytes(),
            )
            .is_err()
        );
    }

    #[test]
    fn shared_download_snapshot_releases_locks_before_response_work() {
        assert!(
            SHARED_DOWNLOAD_SNAPSHOT_QUERY.contains("FOR SHARE OF shares, recipients"),
            "the authorization snapshot must conflict with epoch rotation until copied"
        );
        assert!(SHARED_DOWNLOAD_SNAPSHOT_QUERY.contains("recipients.status = 'active'"));
        assert!(SHARED_DOWNLOAD_SNAPSHOT_QUERY.contains("shares.status = 'active'"));
        assert!(SHARED_DOWNLOAD_SNAPSHOT_QUERY.contains("wrapper_snapshot AS MATERIALIZED"));
        assert!(SHARED_DOWNLOAD_SNAPSHOT_QUERY.contains("LEFT JOIN LATERAL"));

        let source = include_str!("vault.rs");
        let handler = source
            .split_once("async fn load_shared_plan(")
            .and_then(|(_, tail)| tail.split_once("enum SharedDownloadCpuResponse"))
            .map(|(handler, _)| handler)
            .expect("shared download handler should remain inspectable");
        // A lone statement releases its row locks when it completes. An explicit
        // transaction would keep them until a separate commit.
        assert_eq!(
            handler
                .matches(".query_opt(SHARED_DOWNLOAD_SNAPSHOT_QUERY")
                .count(),
            1
        );
        assert!(!handler.contains(".transaction()"));
        let snapshot = handler.find("SHARED_DOWNLOAD_SNAPSHOT_QUERY").unwrap();
        let release = handler
            .find("release_request_connection")
            .expect("snapshot connection must be returned");
        assert!(snapshot < release);
        for work in [
            "shared_download_snapshot_from_row(row)",
            "verify_share_envelope_material",
            "sign_download_urls(",
            "encode_bytes(",
        ] {
            assert!(
                release
                    < handler
                        .find(work)
                        .expect("response work must remain visible"),
                "{work} moved back inside the shared download transaction"
            );
        }
    }

    #[actix_web::test]
    #[ignore = "requires an initialized PostgreSQL test database"]
    async fn database_query_contracts_prepare() {
        let database_url = std::env::var("DATABASE_URL").expect("DATABASE_URL is required");
        let (client, connection) = tokio_postgres::connect(&database_url, tokio_postgres::NoTls)
            .await
            .expect("connect to PostgreSQL");
        actix_web::rt::spawn(async move {
            connection
                .await
                .expect("PostgreSQL connection stays healthy");
        });

        client
            .prepare(SHARED_DOWNLOAD_SNAPSHOT_QUERY)
            .await
            .expect("shared download snapshot query should prepare");
        client
            .prepare(OWNED_METADATA_PLANS_QUERY)
            .await
            .expect("owned metadata batch query should prepare");
        client
            .prepare(OWNED_DOWNLOAD_PLANS_QUERY)
            .await
            .expect("owned download plan query should prepare");
        client
            .prepare(OWNED_SHARE_PREPARATION_PLANS_QUERY)
            .await
            .expect("owned share-preparation batch query should prepare");
        client
            .prepare(metadata_paging::COMPLETE_OWNED_PAGE_QUERY)
            .await
            .expect("single-statement metadata page query should prepare");
        client
            .prepare(metadata_paging::SHARED_IDENTITY_QUERY)
            .await
            .expect("shared metadata batch query should prepare");
        for (query, name) in [
            (move_node::MOVE_NODE_QUERY, "move node"),
            (move_node::MOVE_CURRENT_PLACE_QUERY, "move current place"),
            (move_node::MOVE_DESTINATION_QUERY, "move destination"),
            (
                move_node::MOVE_DESTINATION_ANCESTRY_QUERY,
                "move destination ancestry",
            ),
            (move_node::MOVE_SUBTREE_DEPTH_QUERY, "move subtree depth"),
            (move_node::MOVE_SHARE_COVERAGE_QUERY, "move share coverage"),
        ] {
            client
                .prepare(query)
                .await
                .unwrap_or_else(|failure| panic!("{name} query should prepare: {failure}"));
        }
    }

    #[actix_web::test]
    #[ignore = "requires an initialized PostgreSQL test database"]
    async fn database_optimized_queries_execute() {
        use tokio_postgres::error::SqlState;

        let database_url = std::env::var("DATABASE_URL").expect("DATABASE_URL is required");
        let mut snapshot_client = crate::db::test_client(&database_url).await;
        let (contender, contender_connection) =
            tokio_postgres::connect(&database_url, tokio_postgres::NoTls)
                .await
                .expect("connect contender client to PostgreSQL");
        actix_web::rt::spawn(async move {
            contender_connection
                .await
                .expect("contender PostgreSQL connection stays healthy");
        });

        snapshot_client
            .batch_execute(
                "INSERT INTO users (id, username, password_hash, role, status)
                   VALUES
                     ('usr_perf_share_owner', 'perf_share_owner', 'not-a-login-hash', 'user', 'active'),
                     ('usr_perf_share_recipient', 'perf_share_recipient', 'not-a-login-hash', 'user', 'active');
                 INSERT INTO vault_identity_keys (
                   user_id, key_version, x25519_public_key, ed25519_public_key,
                   fingerprint_sha256, status
                 ) VALUES
                   ('usr_perf_share_owner', 1, decode(repeat('11', 32), 'hex'),
                    decode(repeat('12', 32), 'hex'), decode(repeat('13', 32), 'hex'), 'active'),
                   ('usr_perf_share_recipient', 1, decode(repeat('21', 32), 'hex'),
                    decode(repeat('22', 32), 'hex'), decode(repeat('23', 32), 'hex'), 'active');
                 INSERT INTO files (
                   id, owner_id, original_name, storage_name, size_bytes, entry_type,
                   e2ee_state, current_generation_number, current_generation_id
                 ) VALUES (
                   'fil_perf_share_root', 'usr_perf_share_owner', 'shared-root',
                   'perf-share/root', 0, 'folder', 'encrypted', 1,
                   decode(repeat('31', 16), 'hex')
                 );
                 INSERT INTO files (
                   id, owner_id, original_name, storage_name, size_bytes, entry_type,
                   parent_id, state, e2ee_state, current_generation_number,
                   current_generation_id
                 ) VALUES
                   ('fil_perf_trash_parent', 'usr_perf_share_owner', 'trashed-parent',
                    'perf-trash/parent', 0, 'folder', NULL, 'trashed', 'encrypted', 1,
                    decode(repeat('51', 16), 'hex')),
                   ('fil_perf_trash_child', 'usr_perf_share_owner', 'trashed-child',
                    'perf-trash/child', 0, 'folder', 'fil_perf_trash_parent', 'trashed',
                    'encrypted', 1, decode(repeat('52', 16), 'hex'));
                 INSERT INTO vault_node_records (
                   node_id, owner_id, record_version, record_hash,
                   bootstrap_cbor, bootstrap_signature, encrypted_manifest,
                   manifest_hash, signer_key_version
                 ) VALUES (
                   'fil_perf_share_root', 'usr_perf_share_owner', 1,
                   decode(repeat('32', 32), 'hex'), decode(repeat('33', 128), 'hex'),
                   decode(repeat('34', 64), 'hex'), decode(repeat('35', 16), 'hex'),
                   decode(repeat('36', 32), 'hex'), 1
                 );
                 INSERT INTO vault_node_records (
                   node_id, owner_id, record_version, record_hash,
                   bootstrap_cbor, bootstrap_signature, encrypted_manifest,
                   manifest_hash, signer_key_version
                 ) VALUES
                   ('fil_perf_trash_parent', 'usr_perf_share_owner', 1,
                    decode(repeat('53', 32), 'hex'), decode(repeat('54', 128), 'hex'),
                    decode(repeat('55', 64), 'hex'), decode(repeat('56', 16), 'hex'),
                    decode(repeat('57', 32), 'hex'), 1),
                   ('fil_perf_trash_child', 'usr_perf_share_owner', 1,
                    decode(repeat('58', 32), 'hex'), decode(repeat('59', 128), 'hex'),
                    decode(repeat('5a', 64), 'hex'), decode(repeat('5b', 16), 'hex'),
                    decode(repeat('5c', 32), 'hex'), 1);
                 INSERT INTO vault_node_heads (
                   node_id, owner_id, record_version, record_hash
                 ) VALUES (
                   'fil_perf_share_root', 'usr_perf_share_owner', 1,
                   decode(repeat('32', 32), 'hex')
                 );
                 INSERT INTO vault_node_heads (
                   node_id, owner_id, record_version, record_hash
                 ) VALUES
                   ('fil_perf_trash_parent', 'usr_perf_share_owner', 1,
                    decode(repeat('53', 32), 'hex')),
                   ('fil_perf_trash_child', 'usr_perf_share_owner', 1,
                    decode(repeat('58', 32), 'hex'));
                 INSERT INTO vault_shares (
                   id, owner_id, root_node_id, active_epoch, status, record_version,
                   record_hash
                 ) VALUES (
                   'shr_perf_snapshot', 'usr_perf_share_owner', 'fil_perf_share_root',
                   1, 'active', 1, decode(repeat('41', 32), 'hex')
                 );
                 INSERT INTO vault_share_epochs (share_id, epoch, status, protocol_version)
                   VALUES ('shr_perf_snapshot', 1, 'published', 1);
                 INSERT INTO vault_share_recipients (
                   share_id, recipient_id, recipient_key_version, status
                 ) VALUES (
                   'shr_perf_snapshot', 'usr_perf_share_recipient', 1, 'active'
                 );
                 INSERT INTO vault_share_envelopes (
                   envelope_id, share_id, epoch, sender_id, sender_key_version,
                   recipient_id, recipient_key_version, node_id, permissions,
                   record_version, encapsulated_key, ciphertext, canonical_cbor,
                   signature, envelope_hash
                 ) VALUES (
                   decode(repeat('42', 16), 'hex'), 'shr_perf_snapshot', 1,
                   'usr_perf_share_owner', 1, 'usr_perf_share_recipient', 1,
                   'fil_perf_share_root', 'read', 1,
                   decode(repeat('43', 32), 'hex'), decode(repeat('44', 48), 'hex'),
                   decode(repeat('45', 128), 'hex'), decode(repeat('46', 64), 'hex'),
                   decode(repeat('47', 32), 'hex')
                 );
                 INSERT INTO vault_share_wrappers (
                   wrapper_id, share_id, epoch, node_id, wrapper_kind,
                   record_version, canonical_cbor, wrapper_hash, commitment_source
                 ) VALUES (
                   decode(repeat('48', 16), 'hex'), 'shr_perf_snapshot', 1,
                   'fil_perf_share_root', 'metadata', 1,
                   decode(repeat('49', 64), 'hex'), decode(repeat('4a', 32), 'hex'),
                   'epoch'
                 );",
            )
            .await
            .expect("shared-download fixture should insert");

        // Shared metadata resolves authorization in a bounded identity batch,
        // then fetches payloads only for the selected page in the same snapshot.
        let metadata_transaction = snapshot_client.transaction().await.unwrap();
        let mut metadata_request = MetadataPlansRequest {
            node_ids: vec!["fil_perf_share_root".to_owned()],
            continuation: None,
            snapshot: None,
            purpose: MetadataPlanPurpose::Listing,
        };
        let shared_page = metadata_paging::load_transaction_page(
            &metadata_transaction,
            "usr_perf_share_recipient",
            &metadata_request,
            MAX_METADATA_PLAN_RESPONSE_BYTES,
        )
        .await
        .unwrap();
        assert_eq!(shared_page.shared_rows.len(), 1);
        assert!(shared_page.owned_rows.is_empty());
        assert_eq!(shared_page.order, vec!["fil_perf_share_root"]);
        // The batch path must hold the same grant locks as a single read.
        contender
            .batch_execute("SET lock_timeout = '100ms'")
            .await
            .unwrap();
        let blocked = contender.execute(
            "UPDATE vault_share_recipients SET status = 'revoked' WHERE share_id = 'shr_perf_snapshot'", &[],
        ).await.expect_err("a concurrent revocation must wait for the batch snapshot");
        assert_eq!(blocked.code(), Some(&SqlState::LOCK_NOT_AVAILABLE));
        // A listing asks for the same identities under the same rules, so its
        // embedded plans authorize exactly what the metadata-plans route would.
        let listing_request =
            listing_metadata_plan_request(vec!["fil_perf_share_root".to_owned()]).unwrap();
        let listing_page = metadata_paging::load_transaction_page(
            &metadata_transaction,
            "usr_perf_share_recipient",
            &listing_request,
            MAX_LISTING_METADATA_PLAN_BYTES,
        )
        .await
        .unwrap();
        assert_eq!(listing_page.snapshot, shared_page.snapshot);
        assert_eq!(listing_page.order, shared_page.order);
        assert_eq!(listing_page.shared_rows.len(), 1);
        assert_eq!(listing_page.continuation, None);
        metadata_request.snapshot = Some(shared_page.snapshot);
        metadata_transaction.execute(
            "UPDATE vault_share_recipients SET status='revoked' WHERE share_id='shr_perf_snapshot' AND recipient_id='usr_perf_share_recipient'", &[],
        ).await.unwrap();
        let revoked = metadata_paging::load_transaction_page(
            &metadata_transaction,
            "usr_perf_share_recipient",
            &metadata_request,
            MAX_METADATA_PLAN_RESPONSE_BYTES,
        )
        .await
        .err()
        .unwrap();
        assert_eq!(
            revoked.as_response_error().status_code(),
            actix_web::http::StatusCode::CONFLICT
        );
        // A revoked recipient's listing gets no plans; the browser then asks
        // the metadata-plans route, which refuses the node as well.
        let revoked_listing = metadata_paging::load_transaction_page(
            &metadata_transaction,
            "usr_perf_share_recipient",
            &listing_request,
            MAX_LISTING_METADATA_PLAN_BYTES,
        )
        .await
        .err()
        .unwrap();
        assert_eq!(
            revoked_listing.as_response_error().status_code(),
            actix_web::http::StatusCode::NOT_FOUND
        );
        metadata_transaction.rollback().await.unwrap();

        // Trash listings carry plans for trashed nodes, as the route does.
        let trash_transaction = snapshot_client.transaction().await.unwrap();
        let trash_listing = metadata_paging::load_transaction_page(
            &trash_transaction,
            "usr_perf_share_owner",
            &listing_metadata_plan_request(vec!["fil_perf_trash_child".to_owned()]).unwrap(),
            MAX_LISTING_METADATA_PLAN_BYTES,
        )
        .await
        .unwrap();
        assert_eq!(
            trash_listing.order,
            vec!["fil_perf_trash_parent", "fil_perf_trash_child"]
        );
        assert_eq!(trash_listing.owned_rows.len(), 2);
        trash_transaction.rollback().await.unwrap();

        let trashed_node_ids = vec![
            "fil_perf_trash_parent".to_owned(),
            "fil_perf_trash_child".to_owned(),
        ];
        let metadata_rows = snapshot_client
            .query(
                OWNED_METADATA_PLANS_QUERY,
                &[&trashed_node_ids, &"usr_perf_share_owner"],
            )
            .await
            .expect("trashed encrypted metadata query should execute");
        assert_eq!(metadata_rows.len(), 2);
        assert_eq!(
            metadata_rows[0].get::<_, &str>("id"),
            "fil_perf_trash_parent"
        );
        assert_eq!(metadata_rows[0].get::<_, i32>("depth"), 0);
        assert_eq!(
            metadata_rows[1].get::<_, &str>("id"),
            "fil_perf_trash_child"
        );
        assert_eq!(metadata_rows[1].get::<_, i32>("depth"), 0);
        assert!(
            snapshot_client
                .query(
                    OWNED_SHARE_PREPARATION_PLANS_QUERY,
                    &[&trashed_node_ids, &"usr_perf_share_owner"],
                )
                .await
                .expect("share preparation query should execute")
                .is_empty(),
            "trashed metadata must not become shareable"
        );

        let transaction = snapshot_client
            .transaction()
            .await
            .expect("snapshot transaction should start");
        let row = transaction
            .query_one(
                SHARED_DOWNLOAD_SNAPSHOT_QUERY,
                &[&"fil_perf_share_root", &"usr_perf_share_recipient"],
            )
            .await
            .expect("shared download snapshot should execute");

        contender
            .batch_execute("SET lock_timeout = '100ms'")
            .await
            .expect("contender lock timeout should apply");
        let blocked = contender
            .execute(
                "UPDATE vault_shares SET updated_at = now() WHERE id = 'shr_perf_snapshot'",
                &[],
            )
            .await
            .expect_err("share mutation should wait while the snapshot lock is held");
        assert_eq!(blocked.code(), Some(&SqlState::LOCK_NOT_AVAILABLE));

        transaction
            .commit()
            .await
            .expect("snapshot transaction should commit before response work");
        let snapshot = shared_download_snapshot_from_row(row)
            .expect("owned snapshot values should remain usable after commit");
        assert_eq!(snapshot.share_id, "shr_perf_snapshot");
        assert_eq!(snapshot.wrappers.len(), 1);
        assert_eq!(snapshot.envelope.recipient_id, "usr_perf_share_recipient");
        assert_eq!(
            contender
                .execute(
                    "UPDATE vault_shares SET updated_at = now() WHERE id = 'shr_perf_snapshot'",
                    &[],
                )
                .await
                .expect("share mutation should proceed after snapshot commit"),
            1
        );
        snapshot_client
            .execute(
                "DELETE FROM users WHERE id IN ('usr_perf_share_owner', 'usr_perf_share_recipient')",
                &[],
            )
            .await
            .expect("shared-download fixture should clean up");
    }

    #[test]
    fn latest_share_envelope_query_matches_the_no_sort_index_order() {
        assert!(
            SHARED_DOWNLOAD_SNAPSHOT_QUERY
                .contains("WHERE envelopes.share_id = authorized_share.share_id")
        );
        assert!(
            SHARED_DOWNLOAD_SNAPSHOT_QUERY
                .contains("envelopes.epoch = authorized_share.active_epoch")
        );
        assert!(SHARED_DOWNLOAD_SNAPSHOT_QUERY.contains("envelopes.recipient_id = $2"));
        assert!(
            SHARED_DOWNLOAD_SNAPSHOT_QUERY
                .contains("ORDER BY envelopes.created_at DESC, envelopes.envelope_id DESC")
        );
        assert!(SHARED_DOWNLOAD_SNAPSHOT_QUERY.contains("LIMIT 1"));

        let vault_schema = include_str!("../../../database/init/002_e2ee.sql");
        assert!(vault_schema.contains("vault_share_envelopes_recipient_latest_idx"));
    }

    #[test]
    fn migration_queries_stay_aligned_with_their_partial_indexes() {
        assert!(MIGRATION_CLAIM_QUERY.contains("files.e2ee_state IN ('legacy', 'staged')"));
        assert!(MIGRATION_CLAIM_QUERY.contains("ORDER BY files.created_at, files.id"));
        assert!(MIGRATION_CLAIM_QUERY.contains("FOR UPDATE OF files SKIP LOCKED"));
        assert!(MIGRATION_SUMMARY_QUERY.contains("vault_migration_progress"));
        assert!(!MIGRATION_SUMMARY_QUERY.contains("count("));

        let vault_schema = include_str!("../../../database/init/002_e2ee.sql");
        assert!(vault_schema.contains("files_e2ee_migration_claim_idx"));
        assert!(vault_schema.contains("vault_migrations_incomplete_owner_idx"));
        assert!(vault_schema.contains("vault_migrations_cleanup_object_idx"));
    }

    #[test]
    fn share_epoch_guards_stay_set_wise() {
        let vault_schema = include_str!("../../../database/init/002_e2ee.sql");
        assert_eq!(
            vault_schema
                .matches("REFERENCING NEW TABLE AS new_share_writes")
                .count(),
            4
        );
        assert!(!vault_schema.contains("BEFORE INSERT OR UPDATE ON vault_share_envelopes"));
        assert!(!vault_schema.contains("BEFORE INSERT OR UPDATE ON vault_share_wrappers"));
    }

    #[test]
    fn large_share_limits_cover_the_fifty_thousand_node_validation_target() {
        assert_eq!(MAX_SHARE_TREE_NODES, 50_000);
        assert_eq!(MAX_SHARE_WRAPPERS, 100_000);
        assert_eq!(VAULT_SHARE_PUBLICATION_LIMIT, 64 * 1024 * 1024);

        let vault_schema = include_str!("../../../database/init/002_e2ee.sql");
        let migration = include_str!("../../../database/init/022_large_share_commitments.sql");
        assert!(vault_schema.contains("wrapper_count BETWEEN 1 AND 100000"));
        assert!(migration.contains("vault_share_epochs_wrapper_commitment_check"));
        assert!(migration.contains("wrapper_count BETWEEN 1 AND 100000"));

        let source = include_str!("vault.rs");
        let insert = source_between(
            source,
            "fn share_wrapper_insert<'a>(",
            "async fn insert_share_envelopes(",
        );
        assert!(insert.contains("Vec<Option<&'a [u8]>>"));
        assert!(!insert.contains("proof.proof.clone()"));
    }

    #[test]
    fn share_wrapper_decoder_accepts_the_full_fifty_thousand_file_set() {
        let encoded = (0..MAX_SHARE_WRAPPERS as u32)
            .map(|index| {
                let mut wrapper_id = [0_u8; 16];
                wrapper_id[12..].copy_from_slice(&index.to_be_bytes());
                Bytes::from(encode_route_share_wrapper_fixture(wrapper_id))
            })
            .collect::<Vec<_>>();

        let decoded = decode_share_wrappers(encoded, "shr_scale", 1).unwrap();
        assert_eq!(decoded.len(), MAX_SHARE_WRAPPERS);
    }

    #[test]
    fn share_record_hash_reuses_the_commitments_canonical_wrapper_order() {
        let wrapper_hashes = [[3_u8; 32], [1_u8; 32], [2_u8; 32]];
        let commitment = wrapper_set_commitment(&wrapper_hashes).unwrap();
        let snapshot = [9_u8; 32];
        let actual = share_record_hash(&snapshot, &commitment, &[], 7);

        let mut expected_input = b"aeralyth/share-record/v1".to_vec();
        expected_input.extend_from_slice(&7_i64.to_be_bytes());
        expected_input.extend_from_slice(&snapshot);
        let mut ordered = wrapper_hashes;
        ordered.sort_unstable();
        for hash in ordered {
            expected_input.extend_from_slice(&hash);
        }

        assert_eq!(actual, sha256(&expected_input));
        assert!(
            commitment
                .proofs
                .windows(2)
                .all(|pair| pair[0].wrapper_hash < pair[1].wrapper_hash)
        );
    }

    #[test]
    fn a_later_share_is_answered_without_the_directory_of_earlier_ones() {
        let cbors = [vec![1_u8; 8], vec![2_u8; 8]];
        let commitment =
            wrapper_set_commitment(&cbors.each_ref().map(|cbor| sha256(cbor))).unwrap();
        let wrappers = cbors
            .into_iter()
            .map(|canonical_cbor| {
                let hash = sha256(&canonical_cbor);
                let proof = commitment
                    .proofs
                    .iter()
                    .find(|proof| proof.wrapper_hash == hash)
                    .unwrap();
                SharedWrapperSnapshot {
                    canonical_cbor,
                    merkle_leaf_index: Some(proof.leaf_index),
                    merkle_proof: Some(proof.proof.clone()),
                    commitment_source: "epoch".to_owned(),
                }
            })
            .collect();
        let verified = verify_share_wrapper_snapshots(
            &ShareWrapperContext {
                node_id: "fil_added",
                node_record_version: 1,
                record_hash: &[3; 32],
                generation_id: &[4; 16],
                generation_number: 1,
                signer_ed25519_public_key: &[5; 32],
                epoch_protocol_version: SHARE_ENVELOPE_VERSION as i16,
                epoch_wrapper_set_root: Some(&commitment.root),
                epoch_wrapper_count: Some(commitment.count),
            },
            wrappers,
            Some(SharedDirectorySnapshot {
                canonical_cbor: vec![6],
                signature: vec![7; 64],
                wrapper_set_root: vec![8; 32],
                wrapper_count: 2,
                signer_key_version: 1,
            }),
        )
        .unwrap();
        assert!(verified.directory.is_none());
        assert!(verified.wrapper_proofs.iter().all(Option::is_some));
    }

    #[test]
    fn protocol_v2_envelopes_reuse_one_precomputed_wrapper_commitment() {
        let commitment = wrapper_set_commitment(&[[4_u8; 32], [5_u8; 32]]).unwrap();
        for index in 0..128 {
            let recipient = format!("usr_recipient_{index}");
            let envelope = envelope_for_test(&recipient, &commitment);
            assert!(
                validate_envelope(
                    &envelope,
                    &commitment,
                    "shr_test",
                    2,
                    "usr_sender",
                    3,
                    &recipient,
                    4,
                    "fil_root",
                    1,
                    None,
                )
                .is_ok()
            );
        }

        let mut legacy = envelope_for_test("usr_legacy", &commitment);
        legacy.record.format_version = FORMAT_VERSION;
        legacy.record.wrapper_hashes = vec![[4_u8; 32], [5_u8; 32]];
        legacy.record.wrapper_set_root = None;
        assert!(
            validate_envelope(
                &legacy,
                &commitment,
                "shr_test",
                2,
                "usr_sender",
                3,
                "usr_legacy",
                4,
                "fil_root",
                1,
                None,
            )
            .is_err()
        );
    }

    #[test]
    fn vault_share_counter_flag_matches_the_locked_root_type() {
        let source = include_str!("vault.rs");
        let production = source.split("#[cfg(test)]").next().unwrap_or(source);
        let create_share = source_between(
            production,
            "pub async fn create_share(",
            "pub async fn list_shares(",
        );
        let root = source_between(create_share, "SELECT entry_type,", ".await");
        assert!(root.contains("FROM visible_files AS files"));
        assert!(root.contains("FOR UPDATE"));
        assert!(create_share.contains(
            "let counts_toward_shared = root.get::<_, String>(\"entry_type\") == \"file\";"
        ));
        assert!(create_share.contains("recipient_id, counts_toward_shared"));
        assert!(create_share.contains("&counts_toward_shared"));
    }

    fn source_between<'a>(source: &'a str, start: &str, end: &str) -> &'a str {
        source
            .split_once(start)
            .and_then(|(_, tail)| tail.split_once(end))
            .map(|(body, _)| body)
            .expect("validation path should remain inspectable")
    }

    fn assert_markers_in_order(source: &str, markers: &[&str]) {
        let mut remaining = source;
        for marker in markers {
            let (_, tail) = remaining
                .split_once(marker)
                .unwrap_or_else(|| panic!("expected `{marker}` after the preceding marker"));
            remaining = tail;
        }
    }

    pub(super) fn encode_route_bootstrap_fixture(
        manifest_hash: [u8; 32],
        wrapper_hash: [u8; 32],
    ) -> Vec<u8> {
        let mut output = vec![0xaf];
        push_test_uint_pair(&mut output, 1, 1);
        push_test_uint_pair(&mut output, 2, 1);
        push_test_uint_pair(&mut output, 3, 1);
        push_test_key(&mut output, 4);
        push_test_text(&mut output, b"fil_test");
        push_test_uint_pair(&mut output, 5, 1);
        push_test_key(&mut output, 6);
        push_test_bytes(&mut output, &[3_u8; 16]);
        push_test_key(&mut output, 7);
        push_test_bytes(&mut output, &[0_u8; 12]);
        push_test_key(&mut output, 8);
        output.push(0x81);
        push_test_bytes(&mut output, &[4_u8; 16]);
        push_test_uint_pair(&mut output, 9, 25);
        push_test_uint_pair(&mut output, 10, 1);
        push_test_uint_pair(&mut output, 11, 1);
        push_test_key(&mut output, 12);
        output.push(0xf6);
        push_test_key(&mut output, 13);
        push_test_bytes(&mut output, &manifest_hash);
        push_test_key(&mut output, 14);
        output.push(0x81);
        push_test_bytes(&mut output, &wrapper_hash);
        push_test_key(&mut output, 15);
        push_test_bytes(&mut output, &[5_u8; 32]);
        output
    }

    fn encode_route_wrapper_fixture() -> Vec<u8> {
        let mut output = vec![0xab];
        push_test_uint_pair(&mut output, 1, 1);
        push_test_key(&mut output, 2);
        push_test_bytes(&mut output, &[4_u8; 16]);
        push_test_uint_pair(&mut output, 3, 1);
        push_test_key(&mut output, 4);
        push_test_text(&mut output, b"fil_test");
        for key in [5_u8, 6, 7, 8] {
            push_test_key(&mut output, key);
            output.push(0xf6);
        }
        push_test_uint_pair(&mut output, 9, 1);
        push_test_key(&mut output, 10);
        push_test_bytes(&mut output, &[9_u8; 48]);
        push_test_uint_pair(&mut output, 11, 1);
        output
    }

    fn encode_route_share_wrapper_fixture(wrapper_id: [u8; 16]) -> Vec<u8> {
        let mut output = vec![0xab];
        push_test_uint_pair(&mut output, 1, 1);
        push_test_key(&mut output, 2);
        push_test_bytes(&mut output, &wrapper_id);
        push_test_uint_pair(&mut output, 3, 4);
        push_test_key(&mut output, 4);
        push_test_text(&mut output, b"fil_scale");
        for key in [5_u8, 6] {
            push_test_key(&mut output, key);
            output.push(0xf6);
        }
        push_test_key(&mut output, 7);
        push_test_text(&mut output, b"shr_scale");
        push_test_uint_pair(&mut output, 8, 1);
        push_test_uint_pair(&mut output, 9, 1);
        push_test_key(&mut output, 10);
        push_test_bytes(&mut output, &[9_u8; 48]);
        push_test_uint_pair(&mut output, 11, 1);
        output
    }

    fn push_test_uint_pair(output: &mut Vec<u8>, key: u8, value: u8) {
        push_test_key(output, key);
        push_test_uint(output, value);
    }

    fn push_test_key(output: &mut Vec<u8>, key: u8) {
        push_test_uint(output, key);
    }

    fn push_test_uint(output: &mut Vec<u8>, value: u8) {
        if value < 24 {
            output.push(value);
        } else {
            output.extend_from_slice(&[0x18, value]);
        }
    }

    fn push_test_bytes(output: &mut Vec<u8>, value: &[u8]) {
        if value.len() < 24 {
            output.push(0x40 | value.len() as u8);
        } else {
            output.extend_from_slice(&[0x58, value.len() as u8]);
        }
        output.extend_from_slice(value);
    }

    fn push_test_text(output: &mut Vec<u8>, value: &[u8]) {
        output.push(0x60 | value.len() as u8);
        output.extend_from_slice(value);
    }

    fn push_wire_u32(output: &mut Vec<u8>, value: u32) {
        output.extend_from_slice(&value.to_be_bytes());
    }

    fn push_wire_bytes(output: &mut Vec<u8>, value: &[u8]) {
        push_wire_u32(output, value.len() as u32);
        output.extend_from_slice(value);
    }

    fn bootstrap_for_cas(
        record_version: u64,
        previous_record_hash: Option<[u8; 32]>,
    ) -> crate::e2ee::BootstrapRecord {
        crate::e2ee::BootstrapRecord {
            format_version: FORMAT_VERSION,
            suite_id: 1,
            aad_schema_id: 1,
            node_id: "fil_test".to_owned(),
            generation_number: 1,
            generation_id: [1_u8; 16],
            manifest_iv: [0_u8; 12],
            wrapper_ids: vec![[2_u8; 16]],
            ciphertext_length: 4_112,
            signer_key_version: 1,
            record_version,
            previous_record_hash,
            manifest_hash: [3_u8; 32],
            wrapper_hashes: vec![[4_u8; 32]],
            ciphertext_merkle_root: [5_u8; 32],
        }
    }

    fn clone_snapshot(node: &SnapshotNode) -> SnapshotNode {
        SnapshotNode {
            node_id: node.node_id.clone(),
            parent_id: node.parent_id.clone(),
            depth: node.depth,
            entry_type: node.entry_type.clone(),
            generation_number: node.generation_number,
            generation_id: node.generation_id.clone(),
            record_version: node.record_version,
            record_hash: node.record_hash.clone(),
        }
    }

    fn envelope_for_test(
        recipient_id: &str,
        commitment: &WrapperSetCommitment,
    ) -> ShareEnvelopeMaterial {
        ShareEnvelopeMaterial {
            canonical: Bytes::new(),
            signature: Bytes::new(),
            record: ShareEnvelopeMaterialRecord {
                format_version: SHARE_ENVELOPE_VERSION,
                suite_id: 1,
                envelope_id: [1_u8; 16],
                share_id: Bytes::from_static(b"shr_test"),
                epoch: 2,
                sender_id: Bytes::from_static(b"usr_sender"),
                sender_key_version: 3,
                recipient_id: Bytes::copy_from_slice(recipient_id.as_bytes()),
                recipient_key_version: 4,
                node_id: Bytes::from_static(b"fil_root"),
                permissions: 1,
                generation_scope: None,
                record_version: 1,
                previous_record_hash: None,
                encapsulated_key: [2_u8; 32],
                ciphertext: Bytes::from_static(&[3_u8; 48]),
                aad_schema_id: 1,
                wrapper_hashes: Vec::new(),
                wrapper_set_root: Some(commitment.root),
                wrapper_count: commitment.count as u64,
            },
            hash: [6_u8; 32],
        }
    }
}

#[cfg(test)]
pub(super) mod account_cpu_tests {
    use super::*;
    use crate::state::VaultValidationService;
    use actix_web::{App, http::StatusCode, test as actix_test};
    use std::time::Duration;

    pub(in crate::routes) fn maximum_setup_json() -> serde_json::Value {
        let x25519 = [7_u8; 32];
        let ed25519 = [9_u8; 32];
        serde_json::json!({
            "formatVersion": FORMAT_VERSION,
            "kdf": {
                "algorithm": ARGON2ID_ALGORITHM,
                "salt": encode_bytes([1_u8; 16]),
                "operations": ARGON2ID_OPERATIONS,
                "memoryBytes": ARGON2ID_MEMORY_BYTES,
                "outputBytes": ARGON2ID_OUTPUT_BYTES
            },
            "passwordWrapper": {"id": encode_bytes([2_u8; 16]), "ciphertext": encode_bytes([3_u8; 48])},
            "recoveryWrapper": {
                "salt": encode_bytes([4_u8; 16]),
                "id": encode_bytes([5_u8; 16]),
                "ciphertext": encode_bytes([6_u8; 48])
            },
            "identity": {
                "keyVersion": 1,
                "x25519PublicKey": encode_bytes(x25519),
                "ed25519PublicKey": encode_bytes(ed25519),
                "fingerprintSha256": encode_bytes(identity_fingerprint(&x25519, &ed25519)),
                "privateRecordId": encode_bytes([8_u8; 16]),
                "privateCiphertext": encode_bytes(vec![10_u8; MAX_IDENTITY_PRIVATE_CIPHERTEXT])
            },
            "accountStateRecordId": encode_bytes([11_u8; 16]),
            "encryptedAccountState": encode_bytes(vec![12_u8; MAX_ACCOUNT_STATE_CIPHERTEXT])
        })
    }

    #[test]
    fn setup_carries_the_account_password_proof_it_was_given() {
        let credential = URL_SAFE_NO_PAD.encode([5_u8; 32]);
        let with = |field: &str, value: &str| {
            let mut body = maximum_setup_json();
            body[field] = serde_json::Value::from(value);
            validate_setup_material(&serde_json::from_value::<VaultSetupRequest>(body).unwrap())
        };

        for (field, value, version) in [
            ("legacyPassword", "correct horse", 0),
            ("currentCredential", credential.as_str(), 1),
            ("currentPasswordCredential", credential.as_str(), 2),
        ] {
            let proof = with(field, value).unwrap().password;
            for other in 0..=2 {
                let expected = (other == version).then_some(value);
                assert_eq!(proof.for_version(other), expected, "{field}");
            }
        }

        assert!(with("currentCredential", "not-a-credential").is_err());
        assert!(with("currentPasswordCredential", "not-a-credential").is_err());
        assert!(with("legacyPassword", "").unwrap().password.is_empty());
        let unproven = validate_setup_material(
            &serde_json::from_value::<VaultSetupRequest>(maximum_setup_json()).unwrap(),
        )
        .unwrap();
        assert!(unproven.password.is_empty());
    }

    #[test]
    fn a_session_alone_cannot_create_the_first_vault() {
        let source = include_str!("vault.rs");
        let setup = source
            .split_once("pub async fn setup(")
            .and_then(|(_, tail)| tail.split_once("async fn require_account_password("))
            .map(|(handler, _)| handler)
            .expect("vault setup should remain inspectable");
        let proof = setup
            .find("require_account_password(&state, &request, &user, &material).await?;")
            .expect("setup must check the account password");
        assert!(proof < setup.find("INSERT INTO user_vaults").unwrap());
    }

    fn maximum_envelope() -> Bytes {
        let mut bytes = serde_json::to_vec(&maximum_setup_json()).unwrap();
        // Unknown fields and whitespace are part of the existing JSON compatibility
        // contract. This exercises the entire accepted envelope, not only its ciphertext.
        bytes.resize(VAULT_ACCOUNT_JSON_LIMIT, b' ');
        Bytes::from(bytes)
    }

    async fn collected_account_body(bytes: Bytes) -> Result<Bytes> {
        let (request, payload) = actix_test::TestRequest::post()
            .insert_header((CONTENT_TYPE, "application/json"))
            .set_payload(bytes)
            .to_http_parts();
        require_account_json(&request)?;
        crate::auth::read_control_body(&request, payload, VAULT_ACCOUNT_JSON_LIMIT).await
    }

    #[actix_web::test]
    async fn account_decode_accepts_maximum_ciphertexts_and_envelope_off_worker() {
        let service = VaultValidationService::new(1, 1, 1, 1);
        let event_loop = std::thread::current().id();
        let bytes = collected_account_body(maximum_envelope()).await.unwrap();
        let material = offload_account_material(
            &service,
            "user",
            bytes,
            ContentEncoding::Identity,
            move |body: VaultSetupRequest| {
                assert_ne!(std::thread::current().id(), event_loop);
                validate_setup_material(&body)
            },
        )
        .await
        .unwrap();
        assert_eq!(
            material.identity_private_ciphertext,
            vec![10_u8; MAX_IDENTITY_PRIVATE_CIPHERTEXT]
        );
        assert_eq!(
            material.encrypted_account_state,
            vec![12_u8; MAX_ACCOUNT_STATE_CIPHERTEXT]
        );
        assert_eq!(material.account_state_record_id, Some(vec![11_u8; 16]));
    }

    #[actix_web::test]
    async fn account_decode_preserves_rewrap_and_password_material() {
        let service = VaultValidationService::new(1, 1, 1, 1);
        let mut rewrap = maximum_setup_json();
        rewrap["expectedVaultVersion"] = 7.into();
        rewrap["recovery"] = true.into();
        rewrap["proofSignature"] = encode_bytes([13_u8; 64]).into();
        let bytes = collected_account_body(Bytes::from(serde_json::to_vec(&rewrap).unwrap()))
            .await
            .unwrap();
        let material = offload_account_material(
            &service,
            "user",
            bytes,
            ContentEncoding::Identity,
            |body: VaultRewrapRequest| validate_rewrap_material(&body),
        )
        .await
        .unwrap();
        assert_eq!(material.expected_vault_version, 7);
        assert!(material.recovered_at);
        assert_eq!(material.proof_signature, [13_u8; 64]);
        assert_eq!(
            material.encrypted_account_state.len(),
            MAX_ACCOUNT_STATE_CIPHERTEXT
        );
        assert!(
            material
                .proof
                .starts_with(b"aeralyth/vault-rewrap-proof/v1")
        );

        let bytes = Bytes::from(serde_json::to_vec(&rewrap).unwrap());
        let material = offload_account_material(
            &service,
            "user",
            bytes,
            ContentEncoding::Identity,
            |body: VaultPasswordRewrapRequest| validate_password_rewrap(&body),
        )
        .await
        .unwrap();
        assert_eq!(material.expected_vault_version, 7);
        assert_eq!(material.password_ciphertext, vec![3_u8; 48]);

        let change = serde_json::json!({
            "currentCredential": encode_bytes([14_u8; 32]),
            "newCredential": encode_bytes([15_u8; 32]),
            "newSalt": encode_bytes([16_u8; 16]),
            "vault": rewrap
        });
        let bytes = Bytes::from(serde_json::to_vec(&change).unwrap());
        let material = offload_account_material(
            &service,
            "user",
            bytes,
            ContentEncoding::Identity,
            validate_one_password_change,
        )
        .await
        .unwrap();
        assert_eq!(material.new.first_salt(), Some([16_u8; 16].as_slice()));
        assert_eq!(material.current.for_version(2), None);
        assert_eq!(material.vault.unwrap().expected_vault_version, 7);
    }

    #[actix_web::test]
    async fn account_decode_rejects_oversize_malformed_and_invalid_material() {
        let failure = collected_account_body(Bytes::from(vec![b' '; VAULT_ACCOUNT_JSON_LIMIT + 1]))
            .await
            .err()
            .unwrap();
        assert_eq!(
            failure.as_response_error().status_code(),
            StatusCode::PAYLOAD_TOO_LARGE
        );
        let service = VaultValidationService::new(1, 1, 1, 1);
        let malformed = offload_account_material(
            &service,
            "user",
            Bytes::from_static(b"{"),
            ContentEncoding::Identity,
            |_: VaultSetupRequest| -> Result<()> {
                panic!("malformed JSON must fail before material validation")
            },
        )
        .await
        .err()
        .unwrap();
        assert_eq!(
            malformed.as_response_error().status_code(),
            StatusCode::BAD_REQUEST
        );
        for (field, value, expected_status) in [
            (
                "encryptedAccountState",
                encode_bytes(vec![12_u8; MAX_ACCOUNT_STATE_CIPHERTEXT + 1]),
                StatusCode::PAYLOAD_TOO_LARGE,
            ),
            (
                "encryptedAccountState",
                "%%%".to_owned(),
                StatusCode::BAD_REQUEST,
            ),
        ] {
            let mut invalid = maximum_setup_json();
            invalid[field] = value.into();
            let bytes = Bytes::from(serde_json::to_vec(&invalid).unwrap());
            let failure = offload_account_material(
                &service,
                "user",
                bytes,
                ContentEncoding::Identity,
                |body: VaultSetupRequest| validate_setup_material(&body),
            )
            .await
            .err()
            .unwrap();
            assert_eq!(failure.as_response_error().status_code(), expected_status);
        }
        let mut invalid = maximum_setup_json();
        invalid["identity"]["fingerprintSha256"] = encode_bytes([0_u8; 32]).into();
        let failure = offload_account_material(
            &service,
            "user",
            Bytes::from(serde_json::to_vec(&invalid).unwrap()),
            ContentEncoding::Identity,
            |body: VaultSetupRequest| validate_setup_material(&body),
        )
        .await
        .err()
        .unwrap();
        assert_eq!(failure.to_string(), "identity fingerprint is invalid");
    }

    #[test]
    fn account_decode_preserves_json_mime_acceptance() {
        for content_type in [
            "application/json",
            "application/json; charset=utf-8",
            "application/vnd.aeralyth+json",
        ] {
            let request = actix_test::TestRequest::post()
                .insert_header((CONTENT_TYPE, content_type))
                .to_http_request();
            assert!(require_account_json(&request).is_ok());
        }
        for content_type in ["text/plain", "application/json broken", ""] {
            let request = actix_test::TestRequest::post()
                .insert_header((CONTENT_TYPE, content_type))
                .to_http_request();
            assert_eq!(
                require_account_json(&request)
                    .unwrap_err()
                    .as_response_error()
                    .status_code(),
                StatusCode::UNSUPPORTED_MEDIA_TYPE
            );
        }
    }

    #[actix_web::test]
    async fn account_decode_keeps_health_responsive_and_capacity_after_cancel() {
        let service = VaultValidationService::new(1, 1, 1, 1);
        let bytes = collected_account_body(maximum_envelope()).await.unwrap();
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let first_service = service.clone();
        let first = actix_web::rt::spawn(async move {
            offload_account_material(
                &first_service,
                "first",
                bytes,
                ContentEncoding::Identity,
                move |body: VaultSetupRequest| {
                    let material = validate_setup_material(&body)?;
                    started_tx.send(()).unwrap();
                    release_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                    Ok(material)
                },
            )
            .await
        });
        tokio::time::timeout(Duration::from_secs(5), started_rx)
            .await
            .unwrap()
            .unwrap();
        let app = actix_test::init_service(App::new().route(
            "/health",
            web::get().to(|| async { HttpResponse::Ok().finish() }),
        ))
        .await;
        let health = tokio::time::timeout(
            Duration::from_millis(250),
            actix_test::call_service(
                &app,
                actix_test::TestRequest::get().uri("/health").to_request(),
            ),
        )
        .await
        .expect("the Actix event loop must serve health while account CPU work is active");
        assert_eq!(health.status(), StatusCode::OK);
        first.abort();
        assert!(first.await.err().unwrap().is_cancelled());
        let failure = offload_account_material(
            &service,
            "second",
            Bytes::from_static(b"{}"),
            ContentEncoding::Identity,
            |_: serde_json::Value| -> Result<()> {
                panic!("cancelled HTTP task must not release a running CPU worker's admission")
            },
        )
        .await
        .err()
        .unwrap();
        assert_eq!(
            failure.as_response_error().status_code(),
            StatusCode::TOO_MANY_REQUESTS
        );
        release_tx.send(()).unwrap();
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if service.run("third", || ()).await.is_ok() {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("admission must return after the blocking operation exits");
    }
    #[actix_web::test]
    #[ignore = "requires PostgreSQL initialized through migration 028"]
    async fn migration_claims_return_connections_with_one_slot_and_synchronized_claims() {
        use actix_web::{cookie::Cookie, test::TestRequest};
        use std::time::Duration;
        for pool_size in [1_usize, 2] {
            let state = crate::state::database_test_state(pool_size).await;
            let suffix = random_id().unwrap();
            let mut claims = Vec::new();
            for index in 0..pool_size {
                let user = format!("usr_phase_{suffix}_{index}");
                let session = format!("ses_phase_{suffix}_{index}");
                let node = format!("fil_phase_{suffix}_{index}");
                let token = format!("token_{suffix}_{index}");
                state.db.execute("INSERT INTO users(id,username,password_hash,role,status) VALUES($1,$1,'test','user','active')", &[&user]).await.unwrap();
                let hash = crate::auth::hash_session_token(&token);
                state.db.execute("INSERT INTO sessions(id,user_id,token_hash,csrf_token,expires_at) VALUES($1,$2,$3,'phase-csrf',now()+interval '1 hour')", &[&session,&user,&hash.as_slice()]).await.unwrap();
                state.db.execute("INSERT INTO user_vaults(user_id,kdf_algorithm,kdf_salt,kdf_operations,kdf_memory_bytes,kdf_output_bytes,password_wrapper_id,password_root_ciphertext,recovery_salt,recovery_wrapper_id,recovery_root_ciphertext,identity_record_id,identity_private_ciphertext) VALUES($1,'argon2id13',gen_random_bytes(16),3,268435456,32,gen_random_bytes(16),gen_random_bytes(48),gen_random_bytes(16),gen_random_bytes(16),gen_random_bytes(48),gen_random_bytes(16),gen_random_bytes(96))", &[&user]).await.unwrap();
                state.db.execute("INSERT INTO files(id,owner_id,original_name,storage_name,size_bytes,entry_type,e2ee_state) VALUES($1,$2,'tiny',$1,1,'file','legacy')", &[&node,&user]).await.unwrap();
                claims.push((user, node, token));
            }
            let barrier = std::sync::Arc::new(tokio::sync::Barrier::new(pool_size));
            let futures = claims.iter().map(|(user, node, token)| {
                let state = state.clone();
                let barrier = barrier.clone();
                let user = user.clone();
                let node = node.clone();
                let token = token.clone();
                async move {
                    let request = TestRequest::post()
                        .app_data(state.clone())
                        .cookie(Cookie::new(crate::auth::SESSION_COOKIE, token))
                        .insert_header(("x-csrf-token", "phase-csrf"))
                        .to_http_request();
                    let (response, _) = crate::db::scope_request(async {
                        require_principal(&state, &request).await.unwrap();
                        barrier.wait().await; // Every pool slot is held by authentication here.
                        claim_migration(state.clone(), request).await.unwrap()
                    })
                    .await;
                    assert_eq!(response.status(), actix_web::http::StatusCode::OK);
                    let bytes = actix_web::body::to_bytes(response.into_body())
                        .await
                        .unwrap();
                    let body: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                    assert_eq!(body["node"]["nodeId"], node);
                    let row = state
                        .db
                        .query_one(
                            "SELECT owner_id, legacy_object_key FROM vault_migrations WHERE node_id=$1",
                            &[&node],
                        )
                        .await
                        .unwrap();
                    assert_eq!(row.get::<_, String>(0), user);
                    assert_eq!(row.get::<_, String>(1), format!("{user}/{node}"));
                }
            });
            tokio::time::timeout(
                Duration::from_secs(3),
                futures_util::future::join_all(futures),
            )
            .await
            .expect("claims must not wait for a nested checkout");
            assert_eq!(state.db.status().available, state.db.status().size);
            for (user, _, token) in &claims {
                state
                    .db
                    .execute("DELETE FROM files WHERE owner_id=$1", &[user])
                    .await
                    .unwrap();
                let request = TestRequest::post()
                    .app_data(state.clone())
                    .cookie(Cookie::new(crate::auth::SESSION_COOKIE, token.clone()))
                    .insert_header(("x-csrf-token", "phase-csrf"))
                    .to_http_request();
                let (response, _) = tokio::time::timeout(
                    Duration::from_secs(1),
                    crate::db::scope_request(claim_migration(state.clone(), request)),
                )
                .await
                .expect("empty claim must not wait for another connection");
                let response = response.unwrap();
                assert_eq!(response.status(), actix_web::http::StatusCode::OK);
                let bytes = actix_web::body::to_bytes(response.into_body())
                    .await
                    .unwrap();
                assert!(
                    serde_json::from_slice::<serde_json::Value>(&bytes).unwrap()["node"].is_null()
                );
                state
                    .db
                    .execute("DELETE FROM users WHERE id=$1", &[user])
                    .await
                    .unwrap();
            }
            assert_eq!(state.db.status().available, state.db.status().size);
        }
    }
    fn compressed_account_body(bytes: &[u8], encoding: ContentEncoding) -> Bytes {
        use std::io::Write;
        let result = match encoding {
            ContentEncoding::Gzip => {
                let mut encoder =
                    flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
                encoder.write_all(bytes).unwrap();
                encoder.finish().unwrap()
            }
            ContentEncoding::Deflate => {
                let mut encoder =
                    flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
                encoder.write_all(bytes).unwrap();
                encoder.finish().unwrap()
            }
            ContentEncoding::Brotli => {
                let mut output = Vec::new();
                {
                    let mut encoder = brotli::CompressorWriter::new(&mut output, 8192, 1, 22);
                    encoder.write_all(bytes).unwrap();
                }
                output
            }
            ContentEncoding::Zstd => zstd::stream::encode_all(bytes, 1).unwrap(),
            _ => panic!("compression fixture must use a supported codec"),
        };
        Bytes::from(result)
    }

    #[actix_web::test]
    async fn account_decode_preserves_compression_and_bounds_decompressed_bodies() {
        let service = VaultValidationService::new(1, 1, 1, 1);
        let bytes = maximum_envelope();
        let mut oversized = bytes.to_vec();
        oversized.push(b' ');
        for encoding in [
            ContentEncoding::Gzip,
            ContentEncoding::Deflate,
            ContentEncoding::Brotli,
            ContentEncoding::Zstd,
        ] {
            let compressed = compressed_account_body(&bytes, encoding);
            assert!(compressed.len() < VAULT_ACCOUNT_JSON_LIMIT);
            let material = offload_account_material(
                &service,
                "user",
                compressed,
                encoding,
                |body: VaultSetupRequest| validate_setup_material(&body),
            )
            .await
            .unwrap();
            assert_eq!(
                material.encrypted_account_state.len(),
                MAX_ACCOUNT_STATE_CIPHERTEXT
            );
            let overflow = offload_account_material(
                &service,
                "user",
                compressed_account_body(&oversized, encoding),
                encoding,
                |_: VaultSetupRequest| -> Result<()> {
                    panic!("expanded overflow must fail before JSON material validation")
                },
            )
            .await
            .err()
            .unwrap();
            assert_eq!(
                overflow.as_response_error().status_code(),
                StatusCode::PAYLOAD_TOO_LARGE
            );
            let malformed = offload_account_material(
                &service,
                "user",
                Bytes::from_static(b"invalid compressed data"),
                encoding,
                |_: VaultSetupRequest| -> Result<()> {
                    panic!("invalid compression must fail before material validation")
                },
            )
            .await
            .err()
            .unwrap();
            assert_eq!(
                malformed.as_response_error().status_code(),
                StatusCode::BAD_REQUEST
            );
        }
    }

    #[actix_web::test]
    #[ignore = "requires an initialized PostgreSQL test database"]
    async fn batched_download_plans_match_single_route_authorization() {
        use actix_web::{FromRequest, cookie::Cookie, test::TestRequest};
        use serde_json::Value;

        // Each outcome is (status, plan for 200 or error text otherwise).
        async fn single(state: &web::Data<AppState>, token: &str, node: &str) -> (u16, Value) {
            let request = TestRequest::get()
                .app_data(state.clone())
                .cookie(Cookie::new(crate::auth::SESSION_COOKIE, token.to_owned()))
                .to_http_request();
            let (result, _) = crate::db::scope_request(download_plan(
                state.clone(),
                request,
                web::Path::from(node.to_owned()),
            ))
            .await;
            match result {
                Ok(response) => {
                    let status = response.status().as_u16();
                    let bytes = actix_web::body::to_bytes(response.into_body())
                        .await
                        .unwrap();
                    if status == 200 {
                        (status, serde_json::from_slice(&bytes).unwrap())
                    } else if bytes.is_empty() {
                        (status, Value::Null)
                    } else {
                        (
                            status,
                            Value::String(String::from_utf8(bytes.to_vec()).unwrap()),
                        )
                    }
                }
                Err(failure) => (
                    failure.as_response_error().status_code().as_u16(),
                    Value::String(failure.to_string()),
                ),
            }
        }

        async fn batch(
            state: &web::Data<AppState>,
            token: &str,
            nodes: &[String],
        ) -> std::result::Result<Vec<(String, u16, Value)>, u16> {
            let (request, mut payload) = TestRequest::post()
                .app_data(state.clone())
                .insert_header((CONTENT_TYPE, "application/json"))
                .insert_header(("x-csrf-token", "batch-csrf"))
                .cookie(Cookie::new(crate::auth::SESSION_COOKIE, token.to_owned()))
                .set_payload(serde_json::to_vec(&serde_json::json!({ "nodeIds": nodes })).unwrap())
                .to_http_parts();
            let body = web::Payload::from_request(&request, &mut payload)
                .await
                .unwrap();
            let (result, _) =
                crate::db::scope_request(download_plans(state.clone(), request, body)).await;
            let response =
                result.map_err(|failure| failure.as_response_error().status_code().as_u16())?;
            assert_eq!(response.status(), actix_web::http::StatusCode::OK);
            let bytes = actix_web::body::to_bytes(response.into_body())
                .await
                .unwrap();
            let body: Value = serde_json::from_slice(&bytes).unwrap();
            Ok(body["results"]
                .as_array()
                .unwrap()
                .iter()
                .map(|result| {
                    let status = result["status"].as_u64().unwrap() as u16;
                    let detail = if status == 200 {
                        result["plan"].clone()
                    } else {
                        result.get("error").cloned().unwrap_or(Value::Null)
                    };
                    (
                        result["nodeId"].as_str().unwrap().to_owned(),
                        status,
                        detail,
                    )
                })
                .collect())
        }

        async fn assert_parity(
            state: &web::Data<AppState>,
            token: &str,
            nodes: &[String],
        ) -> Vec<u16> {
            let results = batch(state, token, nodes).await.unwrap();
            assert_eq!(results.len(), nodes.len());
            let mut statuses = Vec::new();
            for ((node_id, status, detail), node) in results.into_iter().zip(nodes) {
                assert_eq!(&node_id, node);
                assert_eq!(
                    (status, detail),
                    single(state, token, node).await,
                    "batched plan for {node} must match the single route"
                );
                statuses.push(status);
            }
            statuses
        }

        let state = crate::state::database_test_state(2).await;
        let suffix = random_id().unwrap();
        let owner = format!("usr_batch_owner_{suffix}");
        let recipient = format!("usr_batch_recipient_{suffix}");
        let owner_token = format!("batch-owner-{suffix}");
        let recipient_token = format!("batch-recipient-{suffix}");
        let owned = format!("fil_batch_owned_{suffix}");
        let trashed = format!("fil_batch_trashed_{suffix}");
        let shared = format!("fil_batch_shared_{suffix}");
        let share = format!("shr_batch_{suffix}");
        let manifest = b"encrypted-manifest";
        let bootstrap = super::tests::encode_route_bootstrap_fixture(sha256(manifest), [3_u8; 32]);
        for (user, token) in [(&owner, &owner_token), (&recipient, &recipient_token)] {
            let hash = crate::auth::hash_session_token(token);
            state.db.execute("INSERT INTO users(id,username,password_hash,role,status) VALUES($1,$1,'test','user','active')", &[user]).await.unwrap();
            state.db.execute("INSERT INTO sessions(id,user_id,token_hash,csrf_token,expires_at) VALUES($1,$1,$2,'batch-csrf',now()+interval '1 hour')", &[user, &hash.as_slice()]).await.unwrap();
            state.db.execute("INSERT INTO user_vaults(user_id,kdf_algorithm,kdf_salt,kdf_operations,kdf_memory_bytes,kdf_output_bytes,password_wrapper_id,password_root_ciphertext,recovery_salt,recovery_wrapper_id,recovery_root_ciphertext,identity_record_id,identity_private_ciphertext) VALUES($1,'argon2id13',gen_random_bytes(16),3,268435456,32,gen_random_bytes(16),gen_random_bytes(48),gen_random_bytes(16),gen_random_bytes(16),gen_random_bytes(48),gen_random_bytes(16),gen_random_bytes(96))", &[user]).await.unwrap();
            state.db.execute("INSERT INTO vault_identity_keys(user_id,key_version,x25519_public_key,ed25519_public_key,fingerprint_sha256,status) VALUES($1,1,gen_random_bytes(32),gen_random_bytes(32),gen_random_bytes(32),'active')", &[user]).await.unwrap();
        }
        for (node, node_state) in [
            (&owned, "active"),
            (&trashed, "trashed"),
            (&shared, "active"),
        ] {
            state.db.execute("INSERT INTO files(id,owner_id,original_name,storage_name,size_bytes,entry_type,state,e2ee_state,current_generation_number,current_generation_id) VALUES($1,$2,$1,$1,0,'folder',$3,'encrypted',1,gen_random_bytes(16))", &[node, &owner, &node_state]).await.unwrap();
            state.db.execute("INSERT INTO vault_node_records(node_id,owner_id,record_version,record_hash,bootstrap_cbor,bootstrap_signature,encrypted_manifest,manifest_hash,signer_key_version) VALUES($1,$2,1,gen_random_bytes(32),$3,gen_random_bytes(64),$4,gen_random_bytes(32),1)", &[node, &owner, &bootstrap, &manifest.as_slice()]).await.unwrap();
            state.db.execute("INSERT INTO vault_node_heads(node_id,owner_id,record_version,record_hash) SELECT node_id,owner_id,record_version,record_hash FROM vault_node_records WHERE node_id=$1", &[node]).await.unwrap();
            state.db.execute("INSERT INTO vault_wrappers(wrapper_id,owner_id,node_id,wrapper_kind,record_version,canonical_cbor,wrapper_hash) VALUES(gen_random_bytes(16),$2,$1,'account_root',1,gen_random_bytes(64),gen_random_bytes(32))", &[node, &owner]).await.unwrap();
        }
        state.db.execute("INSERT INTO vault_shares(id,owner_id,root_node_id,active_epoch,status,record_version,record_hash) VALUES($1,$2,$3,1,'active',1,gen_random_bytes(32))", &[&share, &owner, &shared]).await.unwrap();
        state.db.execute("INSERT INTO vault_share_epochs(share_id,epoch,status,protocol_version) VALUES($1,1,'published',1)", &[&share]).await.unwrap();
        state.db.execute("INSERT INTO vault_share_recipients(share_id,recipient_id,recipient_key_version,status) VALUES($1,$2,1,'active')", &[&share, &recipient]).await.unwrap();
        state.db.execute("INSERT INTO vault_share_envelopes(envelope_id,share_id,epoch,sender_id,sender_key_version,recipient_id,recipient_key_version,node_id,permissions,record_version,encapsulated_key,ciphertext,canonical_cbor,signature,envelope_hash) VALUES(gen_random_bytes(16),$1,1,$2,1,$3,1,$4,'read',1,gen_random_bytes(32),gen_random_bytes(48),gen_random_bytes(128),gen_random_bytes(64),gen_random_bytes(32))", &[&share, &owner, &recipient, &shared]).await.unwrap();
        state.db.execute("INSERT INTO vault_share_wrappers(wrapper_id,share_id,epoch,node_id,wrapper_kind,record_version,canonical_cbor,wrapper_hash,commitment_source) VALUES(gen_random_bytes(16),$1,1,$2,'metadata',1,gen_random_bytes(64),gen_random_bytes(32),'epoch')", &[&share, &shared]).await.unwrap();

        // The owner sees active nodes; a trashed node fails only its own entry.
        let nodes = [owned.clone(), trashed.clone(), shared.clone()];
        assert_eq!(
            assert_parity(&state, &owner_token, &nodes).await,
            [200_u16, 404, 200]
        );
        // A recipient reaches only the shared node, through the share path
        // (its fixture envelope is unsigned, so both routes reject it alike);
        // foreign and trashed nodes are not found.
        let statuses = assert_parity(&state, &recipient_token, &nodes).await;
        assert_eq!(statuses[..2], [404_u16, 404]);
        assert_ne!(statuses[2], 404);
        state.db.execute("UPDATE vault_share_recipients SET status='revoked',revoked_at=now() WHERE share_id=$1", &[&share]).await.unwrap();
        assert_eq!(
            assert_parity(&state, &recipient_token, &nodes).await,
            [404_u16, 404, 404]
        );

        for invalid in [
            Vec::new(),
            (0..=MAX_DOWNLOAD_PLAN_REQUEST_NODES)
                .map(|index| format!("fil_batch_{index:04}"))
                .collect(),
            vec![owned.clone(), owned.clone()],
            vec!["not a node".to_owned()],
        ] {
            assert_eq!(batch(&state, &owner_token, &invalid).await.err(), Some(400));
        }

        // Files, records, shares and sessions cascade from their users.
        state
            .db
            .execute(
                "DELETE FROM users WHERE id = ANY($1)",
                &[&[owner, recipient].as_slice()],
            )
            .await
            .unwrap();
    }

    async fn account_test_session(state: &AppState) -> (String, String, String) {
        let suffix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let user = format!("usr_cpu_{suffix}");
        let session = format!("ses_cpu_{suffix}");
        let token = format!("cpu-token-{suffix}");
        let hash = crate::auth::hash_session_token(&token);
        state.db.execute("INSERT INTO users(id, username, password_hash, role, status, auth_version) VALUES($1,$1,'original-hash','user','active',1)", &[&user]).await.unwrap();
        state.db.execute("INSERT INTO sessions(id,user_id,token_hash,csrf_token,expires_at) VALUES($1,$2,$3,'csrf',now()+interval '1 hour')", &[&session,&user,&hash.as_slice()]).await.unwrap();
        (user, session, token)
    }

    #[actix_web::test]
    #[ignore = "requires an initialized PostgreSQL test database"]
    async fn account_cpu_releases_database_and_revalidates_revoked_session() {
        use actix_web::{FromRequest, cookie::Cookie};
        let state = crate::state::database_test_state(1).await;
        let (user, session, token) = account_test_session(&state).await;
        let (request, mut payload) = actix_test::TestRequest::post()
            .app_data(state.clone())
            .insert_header((CONTENT_TYPE, "application/json"))
            .cookie(Cookie::new(crate::auth::SESSION_COOKIE, token))
            .set_payload(maximum_envelope())
            .to_http_parts();
        let body = web::Payload::from_request(&request, &mut payload)
            .await
            .unwrap();
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let pending = crate::db::scope_request(async {
            let principal = require_principal(&state, &request).await.unwrap();
            let failure = parse_account_material(
                &state,
                &principal.id,
                &request,
                body,
                move |body: VaultSetupRequest| {
                    let material = validate_setup_material(&body)?;
                    started_tx.send(()).unwrap();
                    release_rx.recv_timeout(Duration::from_secs(5)).unwrap();
                    Ok(material)
                },
            )
            .await
            .err()
            .unwrap();
            assert_eq!(
                failure.as_response_error().status_code(),
                StatusCode::UNAUTHORIZED
            );
        });
        let revoke = async {
            started_rx.await.unwrap();
            tokio::time::timeout(
                Duration::from_millis(200),
                state.db.query_one("SELECT 1", &[]),
            )
            .await
            .expect("admitted account validation must release the only database connection")
            .unwrap();
            state
                .db
                .execute("DELETE FROM sessions WHERE id = $1", &[&session])
                .await
                .unwrap();
            release_tx.send(()).unwrap();
        };
        tokio::join!(pending, revoke);
        state
            .db
            .execute("DELETE FROM users WHERE id = $1", &[&user])
            .await
            .unwrap();
    }

    #[actix_web::test]
    #[ignore = "requires an initialized PostgreSQL test database"]
    async fn account_password_commit_rechecks_vault_after_concurrent_setup() {
        use actix_web::{FromRequest, cookie::Cookie};
        let state = crate::state::database_test_state(1).await;
        let (user, _session, token) = account_test_session(&state).await;
        let request = actix_test::TestRequest::post()
            .app_data(state.clone())
            .cookie(Cookie::new(crate::auth::SESSION_COOKIE, token.clone()))
            .to_http_request();
        let principal = require_principal(&state, &request).await.unwrap();
        let configured: bool = state
            .db
            .query_one(
                "SELECT EXISTS(SELECT 1 FROM user_vaults WHERE user_id = $1)",
                &[&user],
            )
            .await
            .unwrap()
            .get(0);
        assert!(!configured);
        // Setup proves the account password, so the account needs a real hash.
        let credential = URL_SAFE_NO_PAD.encode([5_u8; 32]);
        let stored_hash = bcrypt::hash(&credential, 4).unwrap();
        state
            .db
            .execute(
                "UPDATE users SET password_hash = $1 WHERE id = $2",
                &[&stored_hash, &user],
            )
            .await
            .unwrap();
        let attempt_setup = |current_credential: Option<String>| {
            let state = state.clone();
            let token = token.clone();
            async move {
                let mut body = maximum_setup_json();
                if let Some(current_credential) = current_credential {
                    body["currentCredential"] = serde_json::Value::from(current_credential);
                }
                let (request, mut payload) = actix_test::TestRequest::post()
                    .app_data(state.clone())
                    .insert_header((CONTENT_TYPE, "application/json"))
                    .insert_header(("x-csrf-token", "csrf"))
                    .cookie(Cookie::new(crate::auth::SESSION_COOKIE, token))
                    .set_payload(serde_json::to_vec(&body).unwrap())
                    .to_http_parts();
                let body = web::Payload::from_request(&request, &mut payload)
                    .await
                    .unwrap();
                match crate::db::scope_request(setup(state, request, body))
                    .await
                    .0
                {
                    Ok(response) => response.status(),
                    Err(failure) => failure.as_response_error().status_code(),
                }
            }
        };
        let (resume_tx, resume_rx) = tokio::sync::oneshot::channel();
        let password = async {
            resume_rx.await.unwrap();
            let mut client = state.db.get().await.unwrap();
            let transaction = client.transaction().await.unwrap();
            let failure = validate_password_account_state(&transaction, &principal, configured)
                .await
                .unwrap_err();
            assert_eq!(
                failure.as_response_error().status_code(),
                actix_web::http::StatusCode::CONFLICT
            );
            transaction.rollback().await.unwrap();
        };
        let configure = async {
            // A session without the account password cannot create the vault.
            assert_eq!(attempt_setup(None).await, StatusCode::FORBIDDEN);
            let wrong_credential = URL_SAFE_NO_PAD.encode([6_u8; 32]);
            assert_eq!(
                attempt_setup(Some(wrong_credential)).await,
                StatusCode::FORBIDDEN
            );
            let still_unconfigured: bool = state
                .db
                .query_one(
                    "SELECT NOT EXISTS(SELECT 1 FROM user_vaults WHERE user_id = $1)",
                    &[&user],
                )
                .await
                .unwrap()
                .get(0);
            assert!(still_unconfigured);
            assert_eq!(
                attempt_setup(Some(credential.clone())).await,
                StatusCode::CREATED
            );
            resume_tx.send(()).unwrap();
        };
        tokio::join!(password, configure);
        let hash: String = state
            .db
            .query_one("SELECT password_hash FROM users WHERE id = $1", &[&user])
            .await
            .unwrap()
            .get(0);
        assert_eq!(hash, stored_hash);
        state
            .db
            .execute("DELETE FROM users WHERE id = $1", &[&user])
            .await
            .unwrap();
    }

    #[actix_web::test]
    #[ignore = "requires an initialized PostgreSQL test database"]
    async fn account_lock_rejects_session_expiring_while_waiting() {
        use actix_web::cookie::Cookie;
        let state = crate::state::database_test_state(2).await;
        let (user, session, token) = account_test_session(&state).await;
        let request = actix_test::TestRequest::post()
            .app_data(state.clone())
            .cookie(Cookie::new(crate::auth::SESSION_COOKIE, token))
            .to_http_request();
        let principal = require_principal(&state, &request).await.unwrap();
        let mut holder = state.db.get().await.unwrap();
        let held = holder.transaction().await.unwrap();
        held.query_one("SELECT id FROM users WHERE id = $1 FOR UPDATE", &[&user])
            .await
            .unwrap();
        state.db.execute("UPDATE sessions SET expires_at = clock_timestamp() + interval '1 second' WHERE id = $1", &[&session]).await.unwrap();
        let mut waiter = state.db.get().await.unwrap();
        let waiting = waiter.transaction().await.unwrap();
        let initially_valid: bool = waiting
            .query_one(
                "SELECT expires_at > now() FROM sessions WHERE id = $1",
                &[&session],
            )
            .await
            .unwrap()
            .get(0);
        assert!(
            initially_valid,
            "session must be valid when this transaction starts"
        );
        let check = async {
            let failure = lock_account_for_mutation(&waiting, &principal)
                .await
                .unwrap_err();
            assert_eq!(
                failure.as_response_error().status_code(),
                StatusCode::UNAUTHORIZED
            );
        };
        let unlock = async {
            tokio::time::sleep(Duration::from_millis(1100)).await;
            held.rollback().await.unwrap();
        };
        tokio::join!(check, unlock);
        waiting.rollback().await.unwrap();
        drop(holder);
        drop(waiter);
        state
            .db
            .execute("DELETE FROM users WHERE id = $1", &[&user])
            .await
            .unwrap();
    }
}

#[cfg(test)]
mod control_lease_tests {
    use super::*;
    use actix_web::{FromRequest, cookie::Cookie, dev, test::TestRequest};
    use futures_util::Stream;
    use std::pin::Pin;

    #[actix_web::test]
    #[ignore = "requires an initialized PostgreSQL test database"]
    async fn single_presign_does_not_revive_a_lease_expired_during_body_read() {
        let state = crate::state::database_test_state(1).await;
        let suffix = random_id().unwrap();
        let user = format!("usr_lease_{suffix}");
        let session = format!("ses_lease_{suffix}");
        let upload = format!("upl_lease_{suffix}");
        let node = format!("fil_lease_{suffix}");
        let token = format!("token_{suffix}");
        state.db.execute("INSERT INTO users(id,username,password_hash,role,status) VALUES($1,$1,'test','user','active')", &[&user]).await.unwrap();
        let hash = crate::auth::hash_session_token(&token);
        state.db.execute("INSERT INTO sessions(id,user_id,token_hash,csrf_token,expires_at) VALUES($1,$2,$3,'csrf',now()+interval '1 hour')", &[&session,&user,&hash.as_slice()]).await.unwrap();
        state.db.execute("INSERT INTO vault_uploads(id,node_id,owner_id,entry_type,generation_number,generation_id,object_key,ciphertext_length,chunk_count,upload_mode,status,expires_at) VALUES($1,$2,$3,'file',1,gen_random_bytes(16),$1,100,1,'single','pending',now()+interval '1 hour')", &[&upload,&node,&user]).await.unwrap();
        let request = TestRequest::post()
            .app_data(state.clone())
            .cookie(Cookie::new(crate::auth::SESSION_COOKIE, token))
            .insert_header(("x-csrf-token", "csrf"))
            .insert_header(("content-type", "application/json"))
            .to_http_request();
        let (body_started, started) = tokio::sync::oneshot::channel();
        let (send, receive) = tokio::sync::oneshot::channel();
        let stream = futures_util::stream::once(async move {
            body_started.send(()).unwrap();
            receive.await.unwrap();
            Ok::<_, actix_web::error::PayloadError>(Bytes::from_static(
                br#"{"checksumSha256":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="}"#,
            ))
        });
        let mut payload = dev::Payload::from(Box::pin(stream) as Pin<Box<dyn Stream<Item = _>>>);
        let payload = web::Payload::from_request(&request, &mut payload)
            .await
            .unwrap();
        let signing = crate::db::scope_request(presign_content(
            state.clone(),
            request,
            web::Path::from(upload.clone()),
            payload,
        ));
        let expire = async {
            started.await.unwrap();
            state
                .db
                .execute(
                    "UPDATE vault_uploads SET expires_at=now()-interval '1 second' WHERE id=$1",
                    &[&upload],
                )
                .await
                .unwrap();
            send.send(()).unwrap();
        };
        let ((response, _), ()) = tokio::join!(signing, expire);
        assert_eq!(
            response.unwrap().status(),
            actix_web::http::StatusCode::CONFLICT
        );
        let row=state.db.query_one("SELECT expires_at <= now() AS expired, checksum_sha256 IS NULL AS unsigned FROM vault_uploads WHERE id=$1", &[&upload]).await.unwrap();
        assert!(row.get::<_, bool>("expired"));
        assert!(row.get::<_, bool>("unsigned"));
        state
            .db
            .execute("DELETE FROM users WHERE id=$1", &[&user])
            .await
            .unwrap();
    }
}

#[cfg(test)]
#[path = "vault_share_tests.rs"]
mod share_tests;
