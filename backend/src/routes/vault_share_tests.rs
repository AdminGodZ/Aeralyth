//! Database tests of what happens to the keys, contacts, records and usage of
//! shares over their life.

use std::future::Future;

use actix_web::cookie::Cookie;
use actix_web::test::TestRequest;
use actix_web::{FromRequest, HttpRequest, HttpResponse, Result, web};
use ed25519_dalek::{Signer, SigningKey};
use serde_json::{Value, json};

use super::*;

const MANIFEST: &[u8] = b"encrypted-manifest";

struct Account {
    id: String,
    token: String,
}

async fn account(state: &AppState, name: &str) -> Account {
    let id = format!("usr_{name}_{}", random_id().unwrap());
    let token = format!("token-{id}");
    let hash = crate::auth::hash_session_token(&token);
    state.db.execute("INSERT INTO users(id,username,password_hash,role,status) VALUES($1,$1,'test','user','active')", &[&id]).await.unwrap();
    state.db.execute("INSERT INTO sessions(id,user_id,token_hash,csrf_token,expires_at) VALUES($1,$1,$2,'share-csrf',now()+interval '1 hour')", &[&id, &hash.as_slice()]).await.unwrap();
    state.db.execute("INSERT INTO user_vaults(user_id,kdf_algorithm,kdf_salt,kdf_operations,kdf_memory_bytes,kdf_output_bytes,password_wrapper_id,password_root_ciphertext,recovery_salt,recovery_wrapper_id,recovery_root_ciphertext,identity_record_id,identity_private_ciphertext) VALUES($1,'argon2id13',gen_random_bytes(16),3,268435456,32,gen_random_bytes(16),gen_random_bytes(48),gen_random_bytes(16),gen_random_bytes(16),gen_random_bytes(48),gen_random_bytes(16),gen_random_bytes(96))", &[&id]).await.unwrap();
    state.db.execute("INSERT INTO vault_identity_keys(user_id,key_version,x25519_public_key,ed25519_public_key,fingerprint_sha256,status) VALUES($1,1,gen_random_bytes(32),gen_random_bytes(32),gen_random_bytes(32),'active')", &[&id]).await.unwrap();
    Account { id, token }
}

/// An encrypted folder with its first record.
async fn folder(state: &AppState, owner: &Account) -> String {
    let node = format!("fil_{}", random_id().unwrap());
    state.db.execute("INSERT INTO files(id,owner_id,original_name,storage_name,size_bytes,entry_type,e2ee_state,current_generation_number,current_generation_id) VALUES($1,$2,$1,'vault-folder/'||$1,0,'folder','encrypted',1,gen_random_bytes(16))", &[&node, &owner.id]).await.unwrap();
    record(state, owner, &node, 1).await;
    node
}

/// Publishes one more record version of a node and leaves the earlier ones.
async fn record(state: &AppState, owner: &Account, node: &str, version: i64) {
    let bootstrap = tests::encode_route_bootstrap_fixture(sha256(MANIFEST), [3_u8; 32]);
    state.db.execute("INSERT INTO vault_node_records(node_id,owner_id,record_version,record_hash,bootstrap_cbor,bootstrap_signature,encrypted_manifest,manifest_hash,signer_key_version) VALUES($1,$2,$3,gen_random_bytes(32),$4,gen_random_bytes(64),$5,gen_random_bytes(32),1)", &[&node, &owner.id, &version, &bootstrap, &MANIFEST]).await.unwrap();
    state.db.execute("INSERT INTO vault_node_heads(node_id,owner_id,record_version,record_hash) SELECT node_id,owner_id,record_version,record_hash FROM vault_node_records WHERE node_id=$1 AND record_version=$2 ON CONFLICT(node_id) DO UPDATE SET record_version=EXCLUDED.record_version,record_hash=EXCLUDED.record_hash", &[&node, &version]).await.unwrap();
    state.db.execute("INSERT INTO vault_wrappers(wrapper_id,owner_id,node_id,wrapper_kind,record_version,canonical_cbor,wrapper_hash) VALUES(gen_random_bytes(16),$2,$1,'account_root',$3,gen_random_bytes(64),gen_random_bytes(32))", &[&node, &owner.id, &version]).await.unwrap();
}

/// Shares a folder at its first record version, with this owner's key copy.
async fn share(
    state: &AppState,
    owner: &Account,
    root: &str,
    recipients: &[&Account],
    owner_key: &[u8],
) -> String {
    let share = format!("shr_{}", random_id().unwrap());
    state.db.execute("INSERT INTO vault_shares(id,owner_id,root_node_id,active_epoch,status,record_version,record_hash) VALUES($1,$2,$3,1,'active',1,gen_random_bytes(32))", &[&share, &owner.id, &root]).await.unwrap();
    state.db.execute("INSERT INTO vault_share_epochs(share_id,epoch,status,protocol_version) VALUES($1,1,'published',1)", &[&share]).await.unwrap();
    state.db.execute("INSERT INTO vault_share_owner_keys(share_id,epoch,wrapper_id,root_ciphertext) VALUES($1,1,gen_random_bytes(16),$2)", &[&share, &owner_key]).await.unwrap();
    state.db.execute("INSERT INTO vault_share_wrappers(wrapper_id,share_id,epoch,node_id,wrapper_kind,record_version,canonical_cbor,wrapper_hash,commitment_source) VALUES(gen_random_bytes(16),$1,1,$2,'metadata',1,gen_random_bytes(64),gen_random_bytes(32),'epoch')", &[&share, &root]).await.unwrap();
    for recipient in recipients {
        state.db.execute("INSERT INTO vault_share_recipients(share_id,recipient_id,recipient_key_version,status) VALUES($1,$2,1,'active')", &[&share, &recipient.id]).await.unwrap();
        state.db.execute("INSERT INTO vault_share_envelopes(envelope_id,share_id,epoch,sender_id,sender_key_version,recipient_id,recipient_key_version,node_id,permissions,record_version,encapsulated_key,ciphertext,canonical_cbor,signature,envelope_hash) VALUES(gen_random_bytes(16),$1,1,$2,1,$3,1,$4,'read',1,gen_random_bytes(32),gen_random_bytes(48),gen_random_bytes(128),gen_random_bytes(64),gen_random_bytes(32))", &[&share, &owner.id, &recipient.id, &root]).await.unwrap();
    }
    share
}

fn unbound_key() -> Vec<u8> {
    vec![7_u8; 48]
}

fn bound_key(fill: u8) -> Vec<u8> {
    [&[2_u8][..], &[fill; 48]].concat()
}

/// Status and JSON body, or the error text of a refusal.
async fn answer(call: impl Future<Output = Result<HttpResponse>>) -> (u16, Value) {
    let (result, _) = crate::db::scope_request(call).await;
    match result {
        Ok(response) => {
            let status = response.status().as_u16();
            let bytes = actix_web::body::to_bytes(response.into_body())
                .await
                .unwrap();
            (
                status,
                serde_json::from_slice(&bytes).unwrap_or(Value::Null),
            )
        }
        Err(failure) => (
            failure.as_response_error().status_code().as_u16(),
            Value::String(failure.to_string()),
        ),
    }
}

fn get(state: &web::Data<AppState>, account: &Account) -> HttpRequest {
    TestRequest::get()
        .app_data(state.clone())
        .cookie(Cookie::new(
            crate::auth::SESSION_COOKIE,
            account.token.clone(),
        ))
        .to_http_request()
}

async fn post(
    state: &web::Data<AppState>,
    account: &Account,
    body: &Value,
) -> (HttpRequest, web::Payload) {
    let (request, mut payload) = TestRequest::post()
        .app_data(state.clone())
        .insert_header((CONTENT_TYPE, "application/json"))
        .insert_header(("x-csrf-token", "share-csrf"))
        .cookie(Cookie::new(
            crate::auth::SESSION_COOKIE,
            account.token.clone(),
        ))
        .set_payload(serde_json::to_vec(body).unwrap())
        .to_http_parts();
    let payload = web::Payload::from_request(&request, &mut payload)
        .await
        .unwrap();
    (request, payload)
}

async fn unbound(state: &web::Data<AppState>, account: &Account, after: &str) -> Value {
    let query = web::Query::from_query(after).unwrap();
    let (status, body) = answer(unbound_share_keys(
        state.clone(),
        get(state, account),
        query,
    ))
    .await;
    assert_eq!(status, 200, "{body}");
    body
}

async fn has_unbound(state: &web::Data<AppState>, account: &Account) -> bool {
    let (status, body) = answer(share_sync_jobs(state.clone(), get(state, account))).await;
    assert_eq!(status, 200, "{body}");
    body["unboundShareKeys"].as_bool().unwrap()
}

async fn bind(
    state: &web::Data<AppState>,
    account: &Account,
    share: &str,
    previous: &str,
    ciphertext: &[u8],
) -> u16 {
    let (request, payload) = post(
        state,
        account,
        &json!({
            "epoch": 1,
            "previousWrapperId": previous,
            "wrapperId": encode_bytes([8_u8; 16]),
            "ciphertext": encode_bytes(ciphertext),
        }),
    )
    .await;
    answer(bind_share_key(
        state.clone(),
        request,
        web::Path::from(share.to_owned()),
        payload,
    ))
    .await
    .0
}

/// Returns once another connection waits for this one.
async fn blocked_by(state: &AppState, backend: i32) {
    let waiting = "SELECT count(*) FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))";
    while state
        .db
        .query_one(waiting, &[&backend])
        .await
        .unwrap()
        .get::<_, i64>(0)
        == 0
    {
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
}

async fn count(state: &AppState, table: &str, column: &str, id: &str) -> i64 {
    state
        .db
        .query_one(
            &format!("SELECT count(*) FROM {table} WHERE {column} = $1"),
            &[&id],
        )
        .await
        .unwrap()
        .get(0)
}

async fn usage(state: &AppState, owner: &Account) -> i64 {
    let client = state.db.get().await.unwrap();
    let [usage] = pipeline(&client, [metadata_usage(&owner.id)])
        .await
        .unwrap();
    usage.first().unwrap().get("metadata_bytes")
}

async fn remove(state: &AppState, accounts: &[&Account]) {
    let ids = accounts
        .iter()
        .map(|account| account.id.as_str())
        .collect::<Vec<_>>();
    // Files, records, shares and sessions cascade from their users.
    state
        .db
        .execute("DELETE FROM users WHERE id = ANY($1)", &[&ids])
        .await
        .unwrap();
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn owners_bind_their_earlier_share_keys_once() {
    let state = crate::state::database_test_state(2).await;
    let owner = account(&state, "bind_owner").await;
    let other = account(&state, "bind_other").await;
    let root = folder(&state, &owner).await;
    let earlier = share(&state, &owner, &root, &[&other], &unbound_key()).await;
    let bound_root = folder(&state, &owner).await;
    share(&state, &owner, &bound_root, &[&other], &bound_key(1)).await;

    // The wrapper that proves the key was sealed for the first record. Later
    // records of the item do not change which one the client is given.
    record(&state, &owner, &root, 2).await;
    assert!(has_unbound(&state, &owner).await);
    let listed = unbound(&state, &owner, "").await;
    assert_eq!(listed["hasMore"], false);
    let keys = listed["shareKeys"].as_array().unwrap();
    assert_eq!(keys.len(), 1, "{listed}");
    let key = &keys[0];
    assert_eq!(key["shareId"], earlier.as_str());
    assert_eq!(key["epoch"], 1);
    assert_eq!(key["rootNodeId"], root.as_str());
    assert_eq!(key["ciphertext"], encode_bytes(unbound_key()));
    assert_eq!(key["rootPlan"]["nodeId"], root.as_str());
    assert_eq!(key["rootPlan"]["recordVersion"], 1);
    assert_eq!(key["rootPlan"]["chunkCount"], 1);
    assert_eq!(key["rootPlan"]["wrappers"].as_array().unwrap().len(), 1);
    assert!(key["rootWrapper"].is_string());
    let after = format!("after={earlier}");
    assert_eq!(
        unbound(&state, &owner, &after).await["shareKeys"],
        json!([])
    );

    // Someone the item is shared with neither sees nor changes the copy.
    assert!(!has_unbound(&state, &other).await);
    assert_eq!(unbound(&state, &other, "").await["shareKeys"], json!([]));
    let previous = key["wrapperId"].as_str().unwrap();
    let bound = bound_key(9);
    assert_eq!(bind(&state, &other, &earlier, previous, &bound).await, 409);

    let stale = encode_bytes([0_u8; 16]);
    assert_eq!(bind(&state, &owner, &earlier, &stale, &bound).await, 409);
    let mut unknown_format = bound.clone();
    unknown_format[0] = 3;
    for invalid in [unknown_format, unbound_key()] {
        assert_eq!(
            bind(&state, &owner, &earlier, previous, &invalid).await,
            400
        );
    }
    assert_eq!(bind(&state, &owner, &earlier, previous, &bound).await, 204);
    // A repeat is answered like the first request and changes nothing.
    assert_eq!(
        bind(&state, &owner, &earlier, previous, &bound_key(5)).await,
        204
    );
    let stored: Vec<u8> = state
        .db
        .query_one(
            "SELECT root_ciphertext FROM vault_share_owner_keys WHERE share_id = $1",
            &[&earlier],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(stored, bound);
    assert!(!has_unbound(&state, &owner).await);
    assert_eq!(unbound(&state, &owner, "").await["shareKeys"], json!([]));

    remove(&state, &[&owner, &other]).await;
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn contact_confirmations_belong_to_one_key() {
    let state = crate::state::database_test_state(2).await;
    let user = account(&state, "trust_user").await;
    let peer = account(&state, "trust_peer").await;

    async fn seen(state: &web::Data<AppState>, user: &Account, peer: &Account) -> Value {
        // Fixture accounts use their id as their username.
        let (status, body) = answer(identity(
            state.clone(),
            get(state, user),
            web::Path::from(peer.id.clone()),
        ))
        .await;
        assert_eq!(status, 200, "{body}");
        body
    }
    async fn confirm(
        state: &web::Data<AppState>,
        user: &Account,
        peer: &Account,
        fingerprint: &Value,
        signature: Option<&str>,
    ) -> u16 {
        let mut body = json!({ "keyVersion": 1, "fingerprintSha256": fingerprint });
        if let Some(signature) = signature {
            body["acceptanceSignature"] = signature.into();
        }
        let (request, payload) = post(state, user, &body).await;
        answer(trust_identity(
            state.clone(),
            request,
            web::Path::from(peer.id.clone()),
            payload,
        ))
        .await
        .0
    }

    let contact = seen(&state, &user, &peer).await;
    assert_eq!(contact["trustStatus"], "pending");
    assert_eq!(contact["acceptanceSignature"], Value::Null);
    let fingerprint = &contact["fingerprintSha256"];

    // A client from before signed confirmations still confirms a contact.
    assert_eq!(confirm(&state, &user, &peer, fingerprint, None).await, 204);
    let contact = seen(&state, &user, &peer).await;
    assert_eq!(contact["trustStatus"], "accepted");
    assert_eq!(contact["acceptanceSignature"], Value::Null);

    let short = encode_bytes([4_u8; 63]);
    assert_eq!(
        confirm(&state, &user, &peer, fingerprint, Some(&short)).await,
        400
    );
    let signature = encode_bytes([4_u8; 64]);
    assert_eq!(
        confirm(&state, &user, &peer, fingerprint, Some(&signature)).await,
        204
    );
    // The earlier client does not remove the signature of the same key.
    assert_eq!(confirm(&state, &user, &peer, fingerprint, None).await, 204);
    let contact = seen(&state, &user, &peer).await;
    assert_eq!(contact["trustStatus"], "accepted");
    assert_eq!(contact["acceptanceSignature"], signature.as_str());

    // Another key under the same account and version is not the confirmed one.
    state
        .db
        .execute(
            "UPDATE vault_identity_keys SET fingerprint_sha256 = gen_random_bytes(32) WHERE user_id = $1",
            &[&peer.id],
        )
        .await
        .unwrap();
    let contact = seen(&state, &user, &peer).await;
    assert_eq!(contact["trustStatus"], "changed");
    assert_eq!(contact["acceptanceSignature"], Value::Null);
    let changed = &contact["fingerprintSha256"];
    assert_eq!(confirm(&state, &user, &peer, changed, None).await, 204);
    let contact = seen(&state, &user, &peer).await;
    assert_eq!(contact["trustStatus"], "accepted");
    assert_eq!(contact["acceptanceSignature"], Value::Null);

    remove(&state, &[&user, &peer]).await;
}

/// A share wrapper in the canonical form the publication routes decode.
fn metadata_wrapper(share: &str, epoch: u8, node: &str) -> String {
    metadata_wrapper_at(share, epoch, node, 1)
}

fn metadata_wrapper_at(share: &str, epoch: u8, node: &str, record: u8) -> String {
    fn text(output: &mut Vec<u8>, value: &str) {
        output.extend_from_slice(&[0x78, value.len() as u8]);
        output.extend_from_slice(value.as_bytes());
    }
    let mut output = vec![0xab, 1, 1, 2, 0x50];
    output.extend_from_slice(&sha256(format!("{share}/{node}").as_bytes())[..16]);
    output.extend_from_slice(&[3, 4, 4]);
    text(&mut output, node);
    output.extend_from_slice(&[5, 0xf6, 6, 0xf6, 7]);
    text(&mut output, share);
    output.extend_from_slice(&[8, epoch, 9, record, 10, 0x58, 48]);
    output.extend_from_slice(&[9_u8; 48]);
    output.extend_from_slice(&[11, 1]);
    encode_bytes(output)
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn a_share_ends_with_its_last_recipient() {
    let state = crate::state::database_test_state(2).await;
    let owner = account(&state, "end_owner").await;
    let last = account(&state, "end_last").await;
    let root = folder(&state, &owner).await;
    let share = share(&state, &owner, &root, &[&last], &bound_key(1)).await;

    let (request, payload) = post(&state, &owner, &json!({ "revokedRecipientId": last.id })).await;
    let (status, plan) = answer(begin_epoch_rotation(
        state.clone(),
        request,
        web::Path::from(share.clone()),
        payload,
    ))
    .await;
    assert_eq!(status, 201, "{plan}");
    assert_eq!(plan["pendingEpoch"], 2);
    assert_eq!(plan["retainedRecipients"], json!([]));

    let (request, payload) = post(
        &state,
        &owner,
        &json!({
            "fenceSnapshotHash": plan["fenceSnapshotHash"],
            "wrappers": [metadata_wrapper(&share, 2, &root)],
            "envelopes": [],
            "ownerEpochKey": {
                "wrapperId": encode_bytes([6_u8; 16]),
                "ciphertext": encode_bytes(bound_key(3)),
            },
        }),
    )
    .await;
    let (status, body) = answer(publish_epoch_rotation(
        state.clone(),
        request,
        web::Path::from((share.clone(), 2)),
        payload,
    ))
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["activeEpoch"], 2);

    let ended = state
        .db
        .query_one(
            "
                SELECT status, revoked_at IS NOT NULL AS dated, publication_fenced,
                       (SELECT count(*) FROM vault_share_owner_keys WHERE share_id = $1) AS keys,
                       (SELECT count(*) FROM vault_share_epochs
                        WHERE share_id = $1 AND status <> 'retired') AS open_epochs,
                       (SELECT count(*) FROM vault_share_wrappers
                        WHERE share_id = $1 AND epoch = 2) AS new_wrappers,
                       (SELECT count(*) FROM vault_share_recipients
                        WHERE share_id = $1 AND status <> 'revoked') AS recipients
                FROM vault_shares WHERE id = $1
            ",
            &[&share],
        )
        .await
        .unwrap();
    assert_eq!(ended.get::<_, String>("status"), "revoked");
    assert!(ended.get::<_, bool>("dated"));
    assert!(!ended.get::<_, bool>("publication_fenced"));
    for left in ["keys", "open_epochs", "new_wrappers", "recipients"] {
        assert_eq!(ended.get::<_, i64>(left), 0, "{left}");
    }

    remove(&state, &[&owner, &last]).await;
}

/// What a recipient finds in the listing of shared items, in their counters
/// and behind each of these folders.
async fn recipient_view(
    state: &web::Data<AppState>,
    recipient: &Account,
    folders: &[&str],
) -> (Vec<String>, i64, Vec<u16>) {
    let query = |text: &str| web::Query::from_query(text).unwrap();
    let (status, body) = answer(crate::routes::files::list_files(
        state.clone(),
        get(state, recipient),
        query("view=shared&includePlans=true"),
    ))
    .await;
    assert_eq!(status, 200, "{body}");
    let mut listed = body["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["id"].as_str().unwrap().to_owned())
        .collect::<Vec<_>>();
    listed.sort();
    let shared = body["summary"]["sharedFiles"].as_i64().unwrap();
    let mut opened = Vec::new();
    for folder in folders {
        let (listing, _) = answer(crate::routes::files::list_files(
            state.clone(),
            get(state, recipient),
            query(&format!("view=shared&folder={folder}&includePlans=true")),
        ))
        .await;
        let (archive, _) = answer(crate::routes::files::folder_archive_manifest(
            state.clone(),
            get(state, recipient),
            web::Path::from((*folder).to_owned()),
        ))
        .await;
        assert_eq!(listing, archive, "{folder}");
        opened.push(listing);
    }
    (listed, shared, opened)
}

/// Expands every pending change and returns how many updates of shared items
/// this person has received so far.
async fn shared_updates(state: &AppState, owner: &Account, recipient: &Account) -> i64 {
    let pending = "
        SELECT EXISTS (SELECT 1 FROM realtime_audience_jobs WHERE owner_id = $1 AND NOT complete)
            OR EXISTS (SELECT 1 FROM realtime_outbox WHERE user_id IN ($1, $2))
    ";
    while state
        .db
        .query_one(pending, &[&owner.id, &recipient.id])
        .await
        .unwrap()
        .get::<_, bool>(0)
    {
        state
            .db
            .query_one("SELECT realtime_dispatch()", &[])
            .await
            .unwrap();
    }
    state
        .db
        .query_one(
            "SELECT count(*) FROM realtime_events WHERE user_id = $1 AND scope = 'shared'",
            &[&recipient.id],
        )
        .await
        .unwrap()
        .get(0)
}

async fn begin_removal(
    state: &web::Data<AppState>,
    owner: &Account,
    share: &str,
    recipient: &Account,
) -> (u16, Value) {
    let (request, payload) =
        post(state, owner, &json!({ "revokedRecipientId": recipient.id })).await;
    answer(begin_epoch_rotation(
        state.clone(),
        request,
        web::Path::from(share.to_owned()),
        payload,
    ))
    .await
}

async fn share_status(state: &AppState, share: &str) -> String {
    state
        .db
        .query_one("SELECT status FROM vault_shares WHERE id = $1", &[&share])
        .await
        .unwrap()
        .get(0)
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn an_item_is_shared_once_with_each_person() {
    let state = crate::state::database_test_state(4).await;
    let (owner, key) = signing_account(&state, "once_owner").await;
    let recipient = account(&state, "once_recipient").await;
    let other = account(&state, "once_other").await;
    for contact in [&recipient, &other] {
        state.db.execute("INSERT INTO vault_identity_trust(user_id,peer_user_id,peer_key_version,fingerprint_sha256,status,accepted_at) SELECT $1,user_id,key_version,fingerprint_sha256,'accepted',now() FROM vault_identity_keys WHERE user_id=$2", &[&owner.id, &contact.id]).await.unwrap();
    }
    let root = folder(&state, &owner).await;
    let second = folder(&state, &owner).await;
    let create = async |recipient: &Account, root: &str| {
        let body = share_publication(&key, &owner, recipient, root);
        let (request, payload) = post(&state, &owner, &body).await;
        answer(create_share(state.clone(), request, payload)).await
    };

    let (status, body) = create(&recipient, &root).await;
    assert_eq!(status, 201, "{body}");
    let share = body["shareId"].as_str().unwrap().to_owned();
    assert_eq!(create(&recipient, &root).await.0, 409);
    // Two requests at the same time create one share as well.
    let both = futures_util::future::join(create(&other, &root), create(&other, &root)).await;
    let mut statuses = [both.0.0, both.1.0];
    statuses.sort_unstable();
    assert_eq!(statuses, [201, 409], "{both:?}");
    assert_eq!(create(&recipient, &second).await.0, 201);
    assert_eq!(
        count(&state, "vault_shares", "root_node_id", &root).await,
        2
    );

    // The removal has to finish or be cancelled before a new share.
    assert_eq!(
        begin_removal(&state, &owner, &share, &recipient).await.0,
        201
    );
    assert_eq!(create(&recipient, &root).await.0, 409);
    state
        .db
        .execute(
            "UPDATE vault_share_recipients SET status = 'revoked' WHERE share_id = $1",
            &[&share],
        )
        .await
        .unwrap();
    state
        .db
        .execute(
            "UPDATE vault_shares SET status = 'revoked', pending_epoch = NULL WHERE id = $1",
            &[&share],
        )
        .await
        .unwrap();
    assert_eq!(create(&recipient, &root).await.0, 201);

    remove(&state, &[&owner, &recipient, &other]).await;
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn removing_a_person_ends_every_share_of_the_item_at_once() {
    let state = crate::state::database_test_state(4).await;
    let owner = account(&state, "leave_owner").await;
    let leaving = account(&state, "leave_leaving").await;
    let staying = account(&state, "leave_staying").await;
    let root = folder(&state, &owner).await;
    let child = folder(&state, &owner).await;
    let elsewhere = folder(&state, &owner).await;
    state
        .db
        .execute(
            "UPDATE files SET parent_id = $1 WHERE id = $2",
            &[&root, &child],
        )
        .await
        .unwrap();
    // Two shares of the folder, as earlier releases allowed.
    let first = share(&state, &owner, &root, &[&leaving], &bound_key(1)).await;
    let second = share(&state, &owner, &root, &[&leaving], &bound_key(2)).await;
    let beside = share(&state, &owner, &root, &[&staying], &bound_key(3)).await;
    let other_item = share(&state, &owner, &elsewhere, &[&leaving], &bound_key(4)).await;
    for (item, recipient) in [(&root, &leaving), (&root, &staying), (&elsewhere, &leaving)] {
        state
            .db
            .execute(
                "INSERT INTO file_shares(id,file_id,owner_id,recipient_id,counts_toward_shared) VALUES(gen_random_uuid()::text,$1,$2,$3,true)",
                &[item, &owner.id, &recipient.id],
            )
            .await
            .unwrap();
    }
    let folders = [root.as_str(), child.as_str(), elsewhere.as_str()];
    let mut everything = vec![root.clone(), elsewhere.clone()];
    everything.sort();
    let (listed, counted, opened) = recipient_view(&state, &leaving, &folders).await;
    assert_eq!((listed, opened), (everything.clone(), vec![200; 3]));

    let mut updates = shared_updates(&state, &owner, &leaving).await;
    let (status, plan) = begin_removal(&state, &owner, &first, &leaving).await;
    assert_eq!(status, 201, "{plan}");
    let hidden = (vec![elsewhere.clone()], vec![404, 404, 200]);
    let (listed, counted_now, opened) = recipient_view(&state, &leaving, &folders).await;
    assert_eq!((listed, opened), hidden);
    assert!(counted_now <= counted);
    // Their client is told once that the item went, and nothing after that.
    let told = shared_updates(&state, &owner, &leaving).await;
    assert!(told > updates);
    updates = told;
    let mut others = shared_updates(&state, &owner, &staying).await;
    record(&state, &owner, &root, 2).await;
    record(&state, &owner, &child, 2).await;
    assert_eq!(shared_updates(&state, &owner, &leaving).await, updates);
    let told = shared_updates(&state, &owner, &staying).await;
    assert!(told > others);
    others = told;

    assert_eq!(share_status(&state, &first).await, "rotating");
    assert_eq!(share_status(&state, &second).await, "revoked");
    for untouched in [&beside, &other_item] {
        assert_eq!(share_status(&state, untouched).await, "active");
    }
    assert_eq!(
        count(&state, "vault_share_owner_keys", "share_id", &second).await,
        0
    );

    // Cancelling gives back what was there, through one share.
    let (request, _) = post(&state, &owner, &Value::Null).await;
    let (status, body) = answer(abort_epoch_rotation(
        state.clone(),
        request,
        web::Path::from((first.clone(), 2)),
    ))
    .await;
    assert_eq!(status, 204, "{body}");
    let (listed, _, opened) = recipient_view(&state, &leaving, &folders).await;
    assert_eq!((listed, opened), (everything, vec![200; 3]));
    let told = shared_updates(&state, &owner, &leaving).await;
    assert!(told > updates);

    // A share that came back in between ends with the last step too.
    let (status, plan) = begin_removal(&state, &owner, &first, &leaving).await;
    assert_eq!(status, 201, "{plan}");
    let third = share(&state, &owner, &root, &[&leaving], &bound_key(5)).await;
    updates = shared_updates(&state, &owner, &leaving).await;
    let (request, payload) = post(
        &state,
        &owner,
        &json!({
            "fenceSnapshotHash": plan["fenceSnapshotHash"],
            "wrappers": [
                metadata_wrapper_at(&first, 2, &root, 2),
                metadata_wrapper_at(&first, 2, &child, 2),
            ],
            "envelopes": [],
            "ownerEpochKey": {
                "wrapperId": encode_bytes([6_u8; 16]),
                "ciphertext": encode_bytes(bound_key(3)),
            },
        }),
    )
    .await;
    let (status, body) = answer(publish_epoch_rotation(
        state.clone(),
        request,
        web::Path::from((first.clone(), 2)),
        payload,
    ))
    .await;
    assert_eq!(status, 200, "{body}");
    for ended in [&first, &second, &third] {
        assert_eq!(share_status(&state, ended).await, "revoked");
    }
    let (listed, _, opened) = recipient_view(&state, &leaving, &folders).await;
    assert_eq!((listed, opened), hidden);
    // Only the end of that later share is news to them.
    assert_eq!(shared_updates(&state, &owner, &leaving).await, updates + 1);
    record(&state, &owner, &root, 3).await;
    assert_eq!(shared_updates(&state, &owner, &leaving).await, updates + 1);
    assert!(shared_updates(&state, &owner, &staying).await > others);

    // Accounts go while a removal is unfinished.
    let (status, plan) = begin_removal(&state, &owner, &other_item, &leaving).await;
    assert_eq!(status, 201, "{plan}");
    remove(&state, &[&leaving]).await;
    state
        .db
        .execute("DELETE FROM file_shares WHERE owner_id = $1", &[&owner.id])
        .await
        .unwrap();
    remove(&state, &[&owner, &staying]).await;
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn an_expired_link_cannot_be_extended_and_loses_its_keys() {
    let state = crate::state::database_test_state(2).await;
    let owner = account(&state, "expiry_owner").await;
    let root = folder(&state, &owner).await;
    let share = format!("shr_{}", random_id().unwrap());
    let token = [0x3c_u8; 32];
    let (status, body) = create_link(&state, &owner, &link_publication(&share, &root)).await;
    assert_eq!(status, 201, "{body}");
    state
        .db
        .execute(
            "UPDATE vault_shares SET link_access_hash = $2 WHERE id = $1",
            &[&share, &sha256(&token).as_slice()],
        )
        .await
        .unwrap();

    let visit = async || {
        let request = TestRequest::get()
            .peer_addr(([203, 0, 113, 77], 40_000).into())
            .insert_header(("x-aeralyth-link-access", URL_SAFE_NO_PAD.encode(token)))
            .to_http_request();
        answer(links::link_root(
            state.clone(),
            request,
            web::Path::from(share.clone()),
        ))
        .await
        .0
    };
    let extend = async |expires: &str| {
        let (request, payload) = post(
            &state,
            &owner,
            &json!({ "accessScope": "public", "expiresAt": expires }),
        )
        .await;
        answer(links::update_share_link(
            state.clone(),
            request,
            web::Path::from(share.clone()),
            payload,
        ))
        .await
        .0
    };
    let listed = async || {
        let query = web::Query::from_query(&format!("rootNodeId={root}")).unwrap();
        let (status, body) = answer(links::list_share_links(
            state.clone(),
            get(&state, &owner),
            query,
        ))
        .await;
        assert_eq!(status, 200, "{body}");
        body["links"].clone()
    };
    let in_days = |days| {
        (time::OffsetDateTime::now_utc() + time::Duration::days(days))
            .format(&time::format_description::well_known::Rfc3339)
            .unwrap()
    };

    assert_eq!(visit().await, 200);
    assert_eq!(extend(&in_days(1)).await, 200);
    assert_eq!(extend(&in_days(20)).await, 200);
    assert_eq!(listed().await[0]["status"], "active");
    assert!(listed().await[0]["ownerEpochKey"].is_object());

    // Extending ends with the expiry, also before the clean-up has run.
    state
        .db
        .execute(
            "UPDATE vault_shares SET link_expires_at = now() - interval '1 second' WHERE id = $1",
            &[&share],
        )
        .await
        .unwrap();
    assert_eq!(visit().await, 410);
    assert_eq!(extend(&in_days(1)).await, 409);
    crate::storage::run_retired_share_material(&state.db).await;
    assert_eq!(share_status(&state, &share).await, "revoked");
    for table in ["vault_share_owner_keys", "vault_share_wrappers"] {
        assert_eq!(count(&state, table, "share_id", &share).await, 0, "{table}");
    }

    // Visitors and the owner still learn that it was the expiry.
    assert_eq!(visit().await, 410);
    assert_eq!(extend(&in_days(1)).await, 409);
    let links = listed().await;
    assert_eq!(links[0]["status"], "expired");
    assert_eq!(links[0]["ownerEpochKey"], Value::Null);
    let (request, _) = post(&state, &owner, &Value::Null).await;
    let (status, _) = answer(links::revoke_share_link(
        state.clone(),
        request,
        web::Path::from(share.clone()),
    ))
    .await;
    assert_eq!(status, 204);
    assert_eq!(listed().await, json!([]));
    assert_eq!(visit().await, 404);
    assert_eq!(extend(&in_days(1)).await, 404);

    remove(&state, &[&owner]).await;
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn retired_epochs_keep_no_owner_key() {
    let state = crate::state::database_test_state(1).await;
    let owner = account(&state, "retire_owner").await;
    let root = folder(&state, &owner).await;
    let rotated = share(&state, &owner, &root, &[], &bound_key(1)).await;
    let revoked = share(&state, &owner, &root, &[], &bound_key(1)).await;
    state
        .db
        .execute(
            "INSERT INTO vault_share_epochs(share_id,epoch,status,protocol_version) VALUES($1,2,'published',1)",
            &[&rotated],
        )
        .await
        .unwrap();
    state
        .db
        .execute(
            "INSERT INTO vault_share_owner_keys(share_id,epoch,wrapper_id,root_ciphertext) VALUES($1,2,gen_random_bytes(16),$2)",
            &[&rotated, &bound_key(2)],
        )
        .await
        .unwrap();
    state
        .db
        .execute(
            "UPDATE vault_share_epochs SET status = 'retired', retired_at = now() WHERE share_id = $1 AND epoch = 1",
            &[&rotated],
        )
        .await
        .unwrap();
    state
        .db
        .execute(
            "UPDATE vault_shares SET status = 'revoked', revoked_at = now() WHERE id = $1",
            &[&revoked],
        )
        .await
        .unwrap();
    let left = state
        .db
        .query(
            "SELECT share_id, epoch FROM vault_share_owner_keys WHERE share_id = ANY($1)",
            &[&[rotated.as_str(), revoked.as_str()].as_slice()],
        )
        .await
        .unwrap();
    assert_eq!(left.len(), 1);
    assert_eq!(left[0].get::<_, String>("share_id"), rotated);
    assert_eq!(left[0].get::<_, i64>("epoch"), 2);
    let retired: bool = state
        .db
        .query_one(
            "SELECT status = 'retired' FROM vault_share_epochs WHERE share_id = $1",
            &[&revoked],
        )
        .await
        .unwrap()
        .get(0);
    assert!(retired);

    remove(&state, &[&owner]).await;
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn superseded_records_go_except_what_an_unbound_key_needs() {
    let state = crate::state::database_test_state(1).await;
    let owner = account(&state, "prune_owner").await;
    let plain = folder(&state, &owner).await;
    let shared = folder(&state, &owner).await;
    let share = share(&state, &owner, &shared, &[], &unbound_key()).await;
    for version in 2..=4 {
        record(&state, &owner, &plain, version).await;
        record(&state, &owner, &shared, version).await;
    }

    async fn prune(state: &AppState, heads: [(&str, i64); 2]) {
        let client = state.db.get().await.unwrap();
        pipeline(&client, [superseded_record_prune(heads).unwrap()])
            .await
            .unwrap();
    }
    async fn versions(state: &AppState, table: &str, node: &str) -> Vec<i64> {
        state
            .db
            .query(
                &format!("SELECT record_version FROM {table} WHERE node_id = $1 ORDER BY 1"),
                &[&node],
            )
            .await
            .unwrap()
            .iter()
            .map(|row| row.get(0))
            .collect()
    }

    let heads = [(plain.as_str(), 4), (shared.as_str(), 4)];
    prune(&state, heads).await;
    for table in ["vault_node_records", "vault_wrappers"] {
        assert_eq!(versions(&state, table, &plain).await, [4]);
        assert_eq!(versions(&state, table, &shared).await, [1, 4]);
    }
    // The owner's client still gets the record the key was sealed for.
    assert_eq!(
        unbound(&state, &owner, "").await["shareKeys"][0]["rootPlan"]["recordVersion"],
        1
    );
    state
        .db
        .execute(
            "UPDATE vault_share_owner_keys SET root_ciphertext = $2 WHERE share_id = $1",
            &[&share, &bound_key(1)],
        )
        .await
        .unwrap();
    prune(&state, heads).await;
    assert_eq!(versions(&state, "vault_node_records", &shared).await, [4]);

    remove(&state, &[&owner]).await;
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn metadata_usage_follows_every_record_and_share() {
    let state = crate::state::database_test_state(1).await;
    let owner = account(&state, "usage_owner").await;
    assert_eq!(usage(&state, &owner).await, 0);

    let bootstrap = tests::encode_route_bootstrap_fixture(sha256(MANIFEST), [3_u8; 32]);
    let record_bytes = (1024 + bootstrap.len() + MANIFEST.len()) as i64;
    let first = folder(&state, &owner).await;
    let second = folder(&state, &owner).await;
    assert_eq!(usage(&state, &owner).await, 2 * record_bytes);
    record(&state, &owner, &first, 2).await;
    assert_eq!(usage(&state, &owner).await, 3 * record_bytes);

    // One wrapper of 64 bytes, and one published later with a proof.
    let share = share(&state, &owner, &first, &[], &bound_key(1)).await;
    let share_bytes = 2048 + 128 + 64;
    assert_eq!(usage(&state, &owner).await, 3 * record_bytes + share_bytes);
    state.db.execute("INSERT INTO vault_share_wrappers(wrapper_id,share_id,epoch,node_id,wrapper_kind,record_version,canonical_cbor,wrapper_hash,commitment_source) VALUES(gen_random_bytes(16),$1,1,$2,'metadata',2,gen_random_bytes(100),gen_random_bytes(32),'bootstrap')", &[&share, &first]).await.unwrap();
    assert_eq!(
        usage(&state, &owner).await,
        3 * record_bytes + share_bytes + 128 + 100
    );
    state
        .db
        .execute(
            "DELETE FROM vault_share_wrappers WHERE share_id = $1",
            &[&share],
        )
        .await
        .unwrap();
    assert_eq!(usage(&state, &owner).await, 3 * record_bytes + 2048);

    // Deleting the item removes its records, its share and their usage.
    state
        .db
        .execute("DELETE FROM files WHERE id = $1", &[&first])
        .await
        .unwrap();
    assert_eq!(count(&state, "vault_shares", "id", &share).await, 0);
    assert_eq!(usage(&state, &owner).await, record_bytes);
    state
        .db
        .execute("DELETE FROM files WHERE id = $1", &[&second])
        .await
        .unwrap();
    assert_eq!(usage(&state, &owner).await, 0);

    remove(&state, &[&owner]).await;
    assert_eq!(
        count(&state, "vault_share_usage", "owner_id", &owner.id).await,
        0
    );
}

/// Canonical CBOR of one record, with keys and values as small as the tests
/// need them.
struct Cbor(Vec<u8>);

impl Cbor {
    fn map(fields: u8) -> Self {
        assert!(fields < 24);
        Self(vec![0xa0 | fields])
    }

    fn head(&mut self, major: u8, length: usize) {
        match length {
            0..24 => self.0.push(major | length as u8),
            24..256 => self.0.extend_from_slice(&[major | 24, length as u8]),
            _ => {
                self.0.push(major | 25);
                self.0
                    .extend_from_slice(&u16::try_from(length).unwrap().to_be_bytes());
            }
        }
    }

    fn uint(mut self, key: u8, value: u8) -> Self {
        self.head(0, key.into());
        self.head(0, value.into());
        self
    }

    fn text(mut self, key: u8, value: &str) -> Self {
        self.head(0, key.into());
        self.head(0x60, value.len());
        self.0.extend_from_slice(value.as_bytes());
        self
    }

    fn bytes(mut self, key: u8, value: &[u8]) -> Self {
        self.head(0, key.into());
        self.head(0x40, value.len());
        self.0.extend_from_slice(value);
        self
    }

    fn null(mut self, key: u8) -> Self {
        self.head(0, key.into());
        self.0.push(0xf6);
        self
    }

    /// A list with one item.
    fn list(mut self, key: u8, value: &[u8]) -> Self {
        self.head(0, key.into());
        self.0.push(0x81);
        self.head(0x40, value.len());
        self.0.extend_from_slice(value);
        self
    }
}

/// An account whose signatures the routes accept.
async fn signing_account(state: &AppState, name: &str) -> (Account, SigningKey) {
    let account = account(state, name).await;
    let key = SigningKey::from_bytes(&sha256(account.id.as_bytes()));
    state
        .db
        .execute(
            "UPDATE vault_identity_keys SET ed25519_public_key = $2 WHERE user_id = $1",
            &[&account.id, &key.verifying_key().to_bytes().as_slice()],
        )
        .await
        .unwrap();
    (account, key)
}

/// A folder's signed record as its owner's client publishes it.
fn folder_record(
    key: &SigningKey,
    node: &str,
    generation_id: &[u8],
    parent: Option<&str>,
    previous: Option<(i64, &[u8])>,
    manifest: usize,
) -> NodePublication {
    let version = previous.map_or(1, |(version, _)| version + 1) as u8;
    let wrapper_id = random_id().unwrap().as_bytes()[..16].to_vec();
    let wrapper = Cbor::map(11)
        .uint(1, 1)
        .bytes(2, &wrapper_id)
        .uint(3, if parent.is_some() { 2 } else { 1 })
        .text(4, node);
    let wrapper = match parent {
        Some(parent) => wrapper.text(5, parent),
        None => wrapper.null(5),
    }
    .null(6)
    .null(7)
    .null(8)
    .uint(9, version)
    .bytes(10, &[9; 48])
    .uint(11, 1)
    .0;
    let manifest = vec![5_u8; manifest];
    let bootstrap = Cbor::map(15)
        .uint(1, 1)
        .uint(2, 1)
        .uint(3, 1)
        .text(4, node)
        .uint(5, 1)
        .bytes(6, generation_id)
        .bytes(7, &[0; 12])
        .list(8, &wrapper_id)
        .uint(9, 0)
        .uint(10, 1)
        .uint(11, version);
    let bootstrap = match previous {
        Some((_, hash)) => bootstrap.bytes(12, hash),
        None => bootstrap.null(12),
    }
    .bytes(13, &sha256(&manifest))
    .list(14, &sha256(&wrapper))
    .bytes(15, &sha256(&[]))
    .0;
    NodePublication {
        parts: Vec::new(),
        bootstrap_signature: Bytes::copy_from_slice(&key.sign(&bootstrap).to_bytes()),
        bootstrap_cbor: bootstrap.into(),
        encrypted_manifest: manifest.into(),
        wrappers: vec![wrapper.into()],
    }
}

/// The next record of a folder at the top level, for this parent.
async fn next_record(
    state: &AppState,
    key: &SigningKey,
    node: &str,
    parent: Option<&str>,
    manifest: usize,
) -> Value {
    let row = state
        .db
        .query_one(
            "
                SELECT files.current_generation_id, heads.record_version, heads.record_hash
                FROM files INNER JOIN vault_node_heads AS heads ON heads.node_id = files.id
                WHERE files.id = $1
            ",
            &[&node],
        )
        .await
        .unwrap();
    let previous: Vec<u8> = row.get("record_hash");
    let record = folder_record(
        key,
        node,
        &row.get::<_, Vec<u8>>("current_generation_id"),
        parent,
        Some((row.get("record_version"), &previous)),
        manifest,
    );
    json!({
        "bootstrapCbor": encode_bytes(&record.bootstrap_cbor),
        "bootstrapSignature": encode_bytes(&record.bootstrap_signature),
        "encryptedManifest": encode_bytes(&record.encrypted_manifest),
        "wrappers": [encode_bytes(&record.wrappers[0])],
    })
}

/// Renames a folder, or moves it when the record names another parent.
async fn publish(
    state: &web::Data<AppState>,
    owner: &Account,
    node: &str,
    moves: bool,
    body: &Value,
) -> (u16, Value) {
    let (request, payload) = post(state, owner, body).await;
    let path = web::Path::from(node.to_owned());
    if moves {
        answer(move_node::move_node(state.clone(), request, path, payload)).await
    } else {
        answer(publish_record(state.clone(), request, path, payload)).await
    }
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn folders_change_while_an_upload_starts_inside_them() {
    let state = crate::state::database_test_state(4).await;
    let (owner, key) = signing_account(&state, "beside_owner").await;
    let changed = folder(&state, &owner).await;
    let destination = folder(&state, &owner).await;

    for moves in [false, true] {
        let mut client = state.db.get().await.unwrap();
        let upload = client.transaction().await.unwrap();
        let backend: i32 = upload
            .query_one("SELECT pg_backend_pid()", &[])
            .await
            .unwrap()
            .get(0);
        // An upload reserves its bytes first and then names its folder.
        upload
            .execute(
                "UPDATE user_storage_usage SET reserved_bytes = reserved_bytes WHERE owner_id = $1",
                &[&owner.id],
            )
            .await
            .unwrap();
        let parent = moves.then_some(destination.as_str());
        let body = next_record(&state, &key, &changed, parent, 32).await;
        let change = publish(&state, &owner, &changed, moves, &body);
        let start = async {
            // The change has its folder by now and waits for the reservation.
            blocked_by(&state, backend).await;
            upload
                .execute(
                    "
                        INSERT INTO vault_uploads (
                          id, node_id, owner_id, parent_id, entry_type, generation_number,
                          generation_id, ciphertext_length, chunk_count, upload_mode, status
                        ) VALUES ($1, $1, $2, $3, 'folder', 1, gen_random_bytes(16), 0, 0,
                                  'none', 'pending')
                    ",
                    &[&format!("vup_{changed}_{moves}"), &owner.id, &changed],
                )
                .await
                .expect("the upload starts");
            upload.commit().await.unwrap();
        };
        let ((status, body), ()) = tokio::time::timeout(
            std::time::Duration::from_secs(20),
            futures_util::future::join(change, start),
        )
        .await
        .expect("neither waits for the other");
        assert_eq!(status, 200, "{body}");
    }
    let parent: Option<String> = state
        .db
        .query_one("SELECT parent_id FROM files WHERE id = $1", &[&changed])
        .await
        .unwrap()
        .get(0);
    assert_eq!(parent, Some(destination));

    remove(&state, &[&owner]).await;
}

/// A share is prepared from what the owner sees and then waits for the owner's
/// other changes. The timestamp of the shared folder may change meanwhile, but
/// an item that was added in that time must not be left out.
#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn a_new_share_counts_what_changed_while_it_waited() {
    let state = crate::state::database_test_state(4).await;
    let (owner, key) = signing_account(&state, "waiting_owner").await;
    let recipient = account(&state, "waiting_recipient").await;
    state.db.execute("INSERT INTO vault_identity_trust(user_id,peer_user_id,peer_key_version,fingerprint_sha256,status,accepted_at) SELECT $1,user_id,key_version,fingerprint_sha256,'accepted',now() FROM vault_identity_keys WHERE user_id=$2", &[&owner.id, &recipient.id]).await.unwrap();

    for (link, adds, expected) in [
        (false, false, 201),
        (true, false, 201),
        (false, true, 409),
        (true, true, 409),
    ] {
        let root = folder(&state, &owner).await;
        let added = folder(&state, &owner).await;
        let mut client = state.db.get().await.unwrap();
        let change = client.transaction().await.unwrap();
        lock_share_topology(&change, &owner.id).await.unwrap();
        let backend: i32 = change
            .query_one("SELECT pg_backend_pid()", &[])
            .await
            .unwrap()
            .get(0);
        let create = async {
            if link {
                let share = format!("shr_{}", random_id().unwrap());
                create_link(&state, &owner, &link_publication(&share, &root)).await
            } else {
                let body = share_publication(&key, &owner, &recipient, &root);
                let (request, payload) = post(&state, &owner, &body).await;
                answer(create_share(state.clone(), request, payload)).await
            }
        };
        let finish = async {
            blocked_by(&state, backend).await;
            change
                .execute(
                    "UPDATE files SET updated_at = clock_timestamp() WHERE id = $1",
                    &[&root],
                )
                .await
                .unwrap();
            if adds {
                change
                    .execute(
                        "UPDATE files SET parent_id = $1 WHERE id = $2",
                        &[&root, &added],
                    )
                    .await
                    .unwrap();
            }
            change.commit().await.unwrap();
        };
        let ((status, body), ()) = tokio::time::timeout(
            std::time::Duration::from_secs(20),
            futures_util::future::join(create, finish),
        )
        .await
        .expect("the share only waits for the other change");
        assert_eq!(status, expected, "link {link}, adds {adds}: {body}");
    }

    remove(&state, &[&owner, &recipient]).await;
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn an_outdated_replacement_is_refused_before_its_transfer() {
    let state = crate::state::database_test_state(1).await;
    let owner = account(&state, "outdated_owner").await;
    let node = folder(&state, &owner).await;
    // The upload of the current generation is no longer on record.
    state
        .db
        .execute(
            "UPDATE files SET current_generation_number = 3 WHERE id = $1",
            &[&node],
        )
        .await
        .unwrap();

    for (generation, expected) in [(2, 409), (3, 409), (4, 201)] {
        let body = json!({
            "nodeId": node, "parentId": null, "entryType": "folder",
            "generationNumber": generation,
            "generationId": URL_SAFE_NO_PAD.encode([generation as u8; 16]),
            "ciphertextLength": 0, "chunkCount": 0,
        });
        let (request, payload) = post(&state, &owner, &body).await;
        let (status, answer) = answer(init_upload(state.clone(), request, payload)).await;
        assert_eq!(status, expected, "{generation}: {answer}");
    }

    remove(&state, &[&owner]).await;
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn every_change_that_adds_records_or_shares_stops_at_the_allowance() {
    let state = crate::state::database_test_state(3).await;
    let (owner, key) = signing_account(&state, "allowance_owner").await;
    let recipient = account(&state, "allowance_recipient").await;
    let changed = folder(&state, &owner).await;
    let destination = folder(&state, &owner).await;
    let shared = folder(&state, &owner).await;
    let linked = folder(&state, &owner).await;
    let synced = folder(&state, &owner).await;
    let synced_share = share(&state, &owner, &synced, &[], &bound_key(1)).await;
    state
        .db
        .execute(
            "INSERT INTO vault_share_sync_jobs(node_id,owner_id,record_version) VALUES($1,$2,1)",
            &[&synced, &owner.id],
        )
        .await
        .unwrap();
    state.db.execute("INSERT INTO vault_identity_trust(user_id,peer_user_id,peer_key_version,fingerprint_sha256,status,accepted_at) SELECT $1,user_id,key_version,fingerprint_sha256,'accepted',now() FROM vault_identity_keys WHERE user_id=$2", &[&owner.id, &recipient.id]).await.unwrap();
    // A first signed record, so that a later one of the same size adds nothing.
    let body = next_record(&state, &key, &changed, None, 32).await;
    assert_eq!(publish(&state, &owner, &changed, false, &body).await.0, 200);

    let allowance = i64::try_from(state.config.metadata_quota_bytes).unwrap();
    let set_usage = async |bytes: i64| {
        state
            .db
            .execute(
                "
                    UPDATE user_storage_usage
                    SET metadata_bytes = $2 - (
                      SELECT COALESCE(sum(metadata_bytes), 0) FROM vault_share_usage
                      WHERE owner_id = $1
                    )::bigint
                    WHERE owner_id = $1
                ",
                &[&owner.id, &bytes],
            )
            .await
            .unwrap();
    };
    let kept = async || {
        let row = state
            .db
            .query_one(
                "
                    SELECT (SELECT count(*) FROM vault_node_records WHERE owner_id = $1),
                           (SELECT count(*) FROM vault_shares WHERE owner_id = $1),
                           (SELECT count(*) FROM vault_share_sync_jobs WHERE owner_id = $1),
                           (SELECT parent_id FROM files WHERE id = $2)
                ",
                &[&owner.id, &changed],
            )
            .await
            .unwrap();
        (
            row.get::<_, i64>(0),
            row.get::<_, i64>(1),
            row.get::<_, i64>(2),
            row.get::<_, Option<String>>(3),
        )
    };

    let new_folder = format!("fil_{}", random_id().unwrap());
    let create_folder = async || {
        let (request, _) = post(&state, &owner, &Value::Null).await;
        let user = require_principal(&state, &request).await.unwrap();
        let identities = active_signing_identities(&state, &user).await.unwrap();
        let record = folder_record(&key, &new_folder, &[4; 16], None, None, 32);
        let decoded = decode_and_verify_folder_batch(&state, &user, vec![record], &identities)
            .await
            .unwrap();
        let (result, _) = crate::db::scope_request(publish_folder_batch_transaction(
            &state,
            &request,
            &user,
            &identities,
            &decoded,
        ))
        .await;
        result.map_or_else(
            |failure| failure.as_response_error().status_code().as_u16(),
            |_| 201,
        )
    };
    let share_body = share_publication(&key, &owner, &recipient, &shared);
    let create_share = async || {
        let (request, payload) = post(&state, &owner, &share_body).await;
        answer(super::create_share(state.clone(), request, payload)).await
    };
    let link_id = format!("shr_{}", random_id().unwrap());
    let link_body = link_publication(&link_id, &linked);
    let create_link = async || create_link(&state, &owner, &link_body).await;
    let synced_wrapper = metadata_wrapper(&synced_share, 1, &synced);
    let head = state
        .db
        .query_one(
            "SELECT heads.record_hash, files.current_generation_id FROM vault_node_heads AS heads INNER JOIN files ON files.id = heads.node_id WHERE files.id = $1",
            &[&synced],
        )
        .await
        .unwrap();
    let directory = Cbor::map(11)
        .uint(1, SHARE_DIRECTORY_VERSION as u8)
        .uint(2, 1)
        .uint(3, 1)
        .text(4, &synced)
        .uint(5, 1)
        .bytes(6, &head.get::<_, Vec<u8>>(0))
        .uint(7, 1)
        .bytes(8, &head.get::<_, Vec<u8>>(1))
        .uint(9, 1)
        .bytes(10, &wrapper_root(&synced_wrapper))
        .uint(11, 1)
        .0;
    let directory_body = json!({
        "directoryCbor": encode_bytes(&directory),
        "directorySignature": encode_bytes(key.sign(&directory).to_bytes()),
        "wrappers": [synced_wrapper],
    });
    let sync_share = async || {
        let (request, payload) = post(&state, &owner, &directory_body).await;
        let path = web::Path::from(synced.clone());
        answer(publish_share_directory(
            state.clone(),
            request,
            path,
            payload,
        ))
        .await
    };

    set_usage(allowance).await;
    let before = kept().await;
    let longer_name = next_record(&state, &key, &changed, None, 64).await;
    let longer_move = next_record(&state, &key, &changed, Some(&destination), 64).await;
    let answers = [
        (
            "rename",
            publish(&state, &owner, &changed, false, &longer_name).await,
        ),
        (
            "move",
            publish(&state, &owner, &changed, true, &longer_move).await,
        ),
        ("folder", (create_folder().await, Value::Null)),
        ("share", create_share().await),
        ("link", create_link().await),
        ("directory", sync_share().await),
    ];
    for (change, (status, body)) in answers {
        assert_eq!(status, 413, "{change}: {body}");
    }
    assert_eq!(kept().await, before);
    assert_eq!(usage(&state, &owner).await, allowance);

    // A name of the same length takes no more than the one it replaces.
    let same_size = next_record(&state, &key, &changed, None, 32).await;
    let (status, body) = publish(&state, &owner, &changed, false, &same_size).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(usage(&state, &owner).await, allowance);

    // With room again, every one of them is answered as usual.
    set_usage(allowance / 2).await;
    let longer_name = next_record(&state, &key, &changed, None, 64).await;
    let (status, body) = publish(&state, &owner, &changed, false, &longer_name).await;
    assert_eq!(status, 200, "{body}");
    let longer_move = next_record(&state, &key, &changed, Some(&destination), 96).await;
    let (status, body) = publish(&state, &owner, &changed, true, &longer_move).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(create_folder().await, 201);
    for (change, (status, body), expected) in [
        ("share", create_share().await, 201),
        ("link", create_link().await, 201),
        ("directory", sync_share().await, 204),
    ] {
        assert_eq!(status, expected, "{change}: {body}");
    }
    assert_eq!(
        kept().await,
        (before.0 + 1, before.1 + 2, 0, Some(destination))
    );

    remove(&state, &[&owner, &recipient]).await;
}

/// The commitment to a share that covers one folder.
fn wrapper_root(wrapper: &str) -> [u8; 32] {
    let canonical = URL_SAFE_NO_PAD.decode(wrapper).unwrap();
    wrapper_set_commitment(&[sha256(&canonical)]).unwrap().root
}

fn random_wrapper_id() -> [u8; 16] {
    let digest: [u8; 32] = sha256(random_id().unwrap().as_bytes());
    digest[..16].try_into().unwrap()
}

/// A new share of one folder with one person.
fn share_publication(key: &SigningKey, owner: &Account, recipient: &Account, root: &str) -> Value {
    let share_id = format!("shr_{}", random_id().unwrap());
    let wrapper = metadata_wrapper(&share_id, 1, root);
    let envelope = Cbor::map(19)
        .uint(1, 2)
        .uint(2, 1)
        .bytes(3, &random_wrapper_id())
        .text(4, &share_id)
        .uint(5, 1)
        .text(6, &owner.id)
        .uint(7, 1)
        .text(8, &recipient.id)
        .uint(9, 1)
        .text(10, root)
        .uint(11, 1)
        .null(12)
        .uint(13, 1)
        .null(14)
        .bytes(15, &[12; 32])
        .bytes(16, &[13; 48])
        .uint(17, 1)
        .bytes(18, &wrapper_root(&wrapper))
        .uint(19, 1)
        .0;
    json!({
        "shareId": share_id,
        "rootNodeId": root,
        "recipientId": recipient.id,
        "recipientKeyVersion": 1,
        "wrappers": [wrapper],
        "envelopes": [{
            "canonicalCbor": encode_bytes(&envelope),
            "signature": encode_bytes(key.sign(&envelope).to_bytes()),
        }],
        "ownerEpochKey": {
            "wrapperId": encode_bytes(random_wrapper_id()),
            "ciphertext": encode_bytes(bound_key(3)),
        },
    })
}

async fn create_link(
    state: &web::Data<AppState>,
    owner: &Account,
    publication: &[u8],
) -> (u16, Value) {
    let (request, mut payload) = TestRequest::post()
        .app_data(state.clone())
        .insert_header((CONTENT_TYPE, VAULT_PUBLICATION_CONTENT_TYPE))
        .insert_header(("x-csrf-token", "share-csrf"))
        .cookie(Cookie::new(
            crate::auth::SESSION_COOKIE,
            owner.token.clone(),
        ))
        .set_payload(publication.to_vec())
        .to_http_parts();
    let payload = web::Payload::from_request(&request, &mut payload)
        .await
        .unwrap();
    answer(links::create_share_link(state.clone(), request, payload)).await
}

/// A new link to one folder in the binary form that browsers send.
fn link_publication(share: &str, root: &str) -> Vec<u8> {
    fn field(output: &mut Vec<u8>, value: &[u8]) {
        output.extend_from_slice(&(value.len() as u32).to_be_bytes());
        output.extend_from_slice(value);
    }
    let mut output = b"AVLT\x01\x07\x00\x00".to_vec();
    field(&mut output, share.as_bytes());
    field(&mut output, root.as_bytes());
    field(&mut output, &sha256(share.as_bytes()));
    field(&mut output, b"public");
    output.extend_from_slice(&0_u64.to_be_bytes());
    output.extend_from_slice(&1_u32.to_be_bytes());
    field(
        &mut output,
        &URL_SAFE_NO_PAD
            .decode(metadata_wrapper(share, 1, root))
            .unwrap(),
    );
    field(&mut output, &random_wrapper_id());
    field(&mut output, &bound_key(4));
    output
}

/// A request whose body arrives in the given pieces.
async fn arriving(
    state: &web::Data<AppState>,
    account: &Account,
    pieces: impl futures_util::Stream<Item = Bytes> + 'static,
) -> (HttpRequest, web::Payload) {
    type Piece = std::result::Result<Bytes, error::PayloadError>;
    let (request, _) = post(state, account, &Value::Null).await;
    let pieces = futures_util::StreamExt::map(pieces, Ok::<_, error::PayloadError>);
    let pieces: std::pin::Pin<Box<dyn futures_util::Stream<Item = Piece>>> = Box::pin(pieces);
    let payload = web::Payload::from_request(&request, &mut pieces.into())
        .await
        .unwrap();
    (request, payload)
}

fn new_folder(owner: &Account, name: &str) -> Vec<u8> {
    serde_json::to_vec(&json!({
        "nodeId": format!("fil_{}_{name}", owner.id), "parentId": null, "entryType": "folder",
        "generationNumber": 1, "generationId": URL_SAFE_NO_PAD.encode([1_u8; 16]),
        "ciphertextLength": 0, "chunkCount": 0,
    }))
    .unwrap()
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn requests_that_are_still_arriving_take_no_place_from_others() {
    use futures_util::{StreamExt, stream};
    let state = crate::state::database_test_state(2).await;
    let waiting = std::rc::Rc::new(std::cell::Cell::new(0));
    let mut senders = Vec::new();
    let mut unfinished = Vec::new();
    for name in ["arriving_a", "arriving_b", "arriving_c"] {
        let sender = account(&state, name).await;
        for _ in 0..4 {
            let waiting = waiting.clone();
            let pieces = stream::iter([Bytes::from_static(b"{")]).chain(stream::once(async move {
                waiting.set(waiting.get() + 1);
                std::future::pending().await
            }));
            let (request, payload) = arriving(&state, &sender, pieces).await;
            unfinished.push(actix_web::rt::spawn(answer(init_upload(
                state.clone(),
                request,
                payload,
            ))));
        }
        senders.push(sender);
    }
    let all_read = async {
        while waiting.get() < unfinished.len() {
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
    };
    tokio::time::timeout(std::time::Duration::from_secs(5), all_read)
        .await
        .expect("every request is read before it needs a place");

    let other = account(&state, "arriving_other").await;
    let body = new_folder(&other, "at_once");
    let (request, payload) = arriving(&state, &other, stream::iter([Bytes::from(body)])).await;
    let (status, plan) = Box::pin(answer(init_upload(state.clone(), request, payload))).await;
    assert_eq!(status, 201, "{plan}");

    // A slow connection that keeps sending gets the same answer.
    let body = new_folder(&other, "piece_by_piece");
    let pieces = body.chunks(20).map(Bytes::copy_from_slice);
    let pieces = stream::iter(pieces.collect::<Vec<_>>()).then(|piece| async {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        piece
    });
    let (request, payload) = arriving(&state, &other, pieces).await;
    let (status, plan) = Box::pin(answer(init_upload(state.clone(), request, payload))).await;
    assert_eq!(status, 201, "{plan}");

    assert!(unfinished.iter().all(|request| !request.is_finished()));
    for request in unfinished {
        request.abort();
    }
    senders.push(other);
    remove(&state, &senders.iter().collect::<Vec<_>>()).await;
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn a_change_that_has_arrived_waits_shortly_for_a_place() {
    let state = crate::state::database_test_state(2).await;
    let owner = account(&state, "waiting_owner").await;
    let hold = || {
        (0..4)
            .map(|_| state.upload_control_limiter.try_acquire(&owner.id).unwrap())
            .collect::<Vec<_>>()
    };
    let init = async |name: &str| {
        let body = serde_json::from_slice(&new_folder(&owner, name)).unwrap();
        let (request, payload) = post(&state, &owner, &body).await;
        Box::pin(answer(init_upload(state.clone(), request, payload))).await
    };
    let shortly = || tokio::time::sleep(std::time::Duration::from_millis(100));

    let mut places = hold();
    let (_, (status, plan)) = tokio::join!(
        async {
            shortly().await;
            drop(places.pop());
        },
        init("in_time")
    );
    assert_eq!(status, 201, "{plan}");
    drop(places);

    let places = hold();
    let (status, refusal) = init("too_late").await;
    assert_eq!(status, 429, "{refusal}");
    drop(places);

    // The session may end while a request waits.
    let places = hold();
    let (_, (status, refusal)) = tokio::join!(
        async {
            shortly().await;
            state
                .db
                .execute("DELETE FROM sessions WHERE user_id = $1", &[&owner.id])
                .await
                .unwrap();
            drop(places);
        },
        init("signed_out")
    );
    assert_eq!(status, 401, "{refusal}");

    remove(&state, &[&owner]).await;
}
