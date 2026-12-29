//! Accounts, passwords and sessions through the real routes and a database.

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use actix_web::http::header::{CACHE_CONTROL, HeaderMap, LOCATION, RETRY_AFTER, SET_COOKIE};
use actix_web::test::{TestRequest, call_service, init_service, read_body};
use actix_web::{App, middleware::from_fn, web};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};

use super::auth::CREATE_SESSION_QUERY;
use super::vault::account_cpu_tests::maximum_setup_json;
use crate::accounts::WRONG_PASSWORDS_PER_SESSION;
use crate::auth::{SESSION_COOKIE, hash_session_token};
use crate::state::{AppState, database_test_state};

const CSRF: &str = "csrf-account-test";
const HOME: &str = "198.51.100.7";

fn has_database() -> bool {
    std::env::var("AERALYTH_DATABASE_INTEGRATION_TESTS").as_deref() == Ok("1")
}

fn unique(label: &str) -> String {
    let nanoseconds = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    format!("{label}.{}", nanoseconds % 1_000_000_000_000)
}

fn credential(seed: u8) -> String {
    URL_SAFE_NO_PAD.encode([seed; 32])
}

fn salt(seed: u8) -> String {
    URL_SAFE_NO_PAD.encode([seed; 16])
}

/// A state that moves accounts to `version` when they sign in.
async fn state_with_sign_in_version(pool_size: usize, version: i16) -> web::Data<AppState> {
    let mut state = database_test_state(pool_size).await.into_inner();
    Arc::get_mut(&mut state).unwrap().sign_in_version = version;
    web::Data::from(state)
}

/// Adds an account whose id is its username.
async fn add_user(state: &AppState, username: &str, password: &str, auth_version: i16) {
    let hash = bcrypt::hash(password, 4).unwrap();
    let salt = (auth_version == 1).then_some([1_u8; 16]);
    state
        .db
        .execute(
            "INSERT INTO users (id, username, password_hash, role, status, auth_version,
                                auth_kdf_salt)
             VALUES ($1, $1, $2, 'user', 'active', $3, $4)",
            &[
                &username,
                &hash,
                &auth_version,
                &salt.as_ref().map(|salt| salt.as_slice()),
            ],
        )
        .await
        .unwrap();
}

/// Adds a session whose id is also its token.
async fn add_session(state: &AppState, username: &str) -> String {
    let token = unique("session");
    state
        .db
        .execute(
            "INSERT INTO sessions (id, user_id, token_hash, csrf_token, expires_at)
             VALUES ($1, $2, $3, $4, now() + interval '1 hour')",
            &[
                &token,
                &username,
                &hash_session_token(&token).as_slice(),
                &CSRF,
            ],
        )
        .await
        .unwrap();
    token
}

async fn sessions(state: &AppState, username: &str) -> Vec<String> {
    state
        .db
        .query(
            "SELECT id FROM sessions WHERE user_id = $1 ORDER BY id",
            &[&username],
        )
        .await
        .unwrap()
        .iter()
        .map(|row| row.get("id"))
        .collect()
}

async fn remove_user(state: &AppState, username: &str) {
    state
        .db
        .execute("DELETE FROM users WHERE id = $1", &[&username])
        .await
        .unwrap();
}

fn from(request: TestRequest, address: &str) -> TestRequest {
    request.peer_addr(SocketAddr::new(address.parse().unwrap(), 40_000))
}

fn signed_in(request: TestRequest, token: &str) -> TestRequest {
    from(request, HOME)
        .insert_header(("cookie", format!("{SESSION_COOKIE}={token}")))
        .insert_header(("x-csrf-token", CSRF))
}

fn sign_in(username: &str, field: &str, password: &str) -> TestRequest {
    let mut proof = json!({ field: password });
    if field == "credential" {
        // What a browser sends along while both versions are in use.
        proof["passwordCredential"] = credential(99).into();
        proof["passwordSalt"] = salt(99).into();
    }
    sign_in_with(username, proof)
}

fn sign_in_with(username: &str, mut proof: Value) -> TestRequest {
    proof["username"] = username.into();
    let request = TestRequest::post()
        .uri("/api/auth/login-json")
        .set_json(proof);
    from(request, HOME)
}

fn change_password(token: &str, current: &str, new: &str) -> TestRequest {
    let request = TestRequest::post()
        .uri("/api/vault/change-one-password")
        .set_json(json!({
            "currentCredential": current,
            "newCredential": new,
            "newSalt": URL_SAFE_NO_PAD.encode([9_u8; 16]),
        }));
    signed_in(request, token)
}

fn change_older_password(token: &str, current: &str, new: &str) -> TestRequest {
    let request = TestRequest::post()
        .uri("/api/profile/password")
        .set_json(json!({ "currentPassword": current, "newPassword": new }));
    signed_in(request, token)
}

fn set_up_vault(token: &str, credential: &str) -> TestRequest {
    let mut body = maximum_setup_json();
    body["currentCredential"] = credential.into();
    signed_in(
        TestRequest::post().uri("/api/vault/setup").set_json(body),
        token,
    )
}

/// Whether a response ends the session in the browser: it drops the cookie and
/// what the browser cached, always both.
fn signs_the_browser_out(headers: &HeaderMap) -> bool {
    let drops_cookie = headers.get_all(SET_COOKIE).any(|cookie| {
        cookie
            .to_str()
            .unwrap()
            .starts_with(&format!("{SESSION_COOKIE}=;"))
    });
    let clears_cache = headers
        .get("clear-site-data")
        .is_some_and(|value| value == "\"cache\"");
    assert_eq!(drops_cookie, clears_cache);
    drops_cookie
}

/// Waits until a statement in this database waits for a lock.
async fn wait_for_a_blocked_statement(state: &AppState) {
    for _ in 0..500 {
        let blocked: bool = state
            .db
            .query_one(
                "SELECT EXISTS (
                   SELECT 1 FROM pg_stat_activity
                   WHERE datname = current_database() AND wait_event_type = 'Lock'
                 )",
                &[],
            )
            .await
            .unwrap()
            .get(0);
        if blocked {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("no statement waited for the lock");
}

macro_rules! routes {
    ($state:expr) => {
        init_service(
            App::new()
                .app_data($state.clone())
                .configure(crate::routes::configure),
        )
        .await
    };
}

macro_rules! send {
    ($app:expr, $request:expr) => {{
        let response = call_service(&$app, $request.to_request()).await;
        let status = response.status().as_u16();
        let headers = response.headers().clone();
        let body = String::from_utf8(read_body(response).await.to_vec()).unwrap();
        (status, headers, body)
    }};
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn a_sign_in_does_not_outlive_a_change_it_waited_for() {
    if !has_database() {
        return;
    }
    let state = database_test_state(4).await;
    let app = routes!(state);
    let another_hash = bcrypt::hash("another password", 4).unwrap();
    for change in [
        format!("UPDATE users SET password_hash = '{another_hash}' WHERE id = $1"),
        "UPDATE users SET status = 'disabled' WHERE id = $1".to_owned(),
    ] {
        let user = unique("opening");
        add_user(&state, &user, &credential(1), 1).await;
        let mut client = state.db.get().await.unwrap();
        let transaction = client.transaction().await.unwrap();
        transaction.execute(&change, &[&user]).await.unwrap();
        // The password is right for what is committed so far.
        let request = sign_in(&user, "credential", &credential(1)).to_request();
        let (response, ()) = futures_util::join!(call_service(&app, request), async {
            wait_for_a_blocked_statement(&state).await;
            transaction.commit().await.unwrap();
        });
        assert_eq!(response.status().as_u16(), 401, "{change}");
        assert!(!response.headers().contains_key(SET_COOKIE));
        assert!(sessions(&state, &user).await.is_empty(), "{change}");
        remove_user(&state, &user).await;
    }
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn a_password_change_also_ends_a_session_that_was_just_being_opened() {
    if !has_database() {
        return;
    }
    let state = database_test_state(4).await;
    let app = routes!(state);
    let admin = unique("admin");
    add_user(&state, &admin, &credential(1), 1).await;
    state
        .db
        .execute("UPDATE users SET role = 'admin' WHERE id = $1", &[&admin])
        .await
        .unwrap();
    let admin_session = add_session(&state, &admin).await;

    for (change, auth_version) in [("older", 0), ("derived", 1), ("disabled", 1)] {
        let user = unique(change);
        let password = if auth_version == 0 {
            "the old password".to_owned()
        } else {
            credential(1)
        };
        add_user(&state, &user, &password, auth_version).await;
        let own = add_session(&state, &user).await;
        let request = match change {
            "older" => change_older_password(&own, &password, "the new password"),
            "derived" => change_password(&own, &password, &credential(2)),
            _ => signed_in(
                TestRequest::post()
                    .uri(&format!("/api/admin/users/{user}/status"))
                    .set_form([("csrf_token", CSRF), ("status", "disabled")]),
                &admin_session,
            ),
        };

        let hash: String = state
            .db
            .query_one("SELECT password_hash FROM users WHERE id = $1", &[&user])
            .await
            .unwrap()
            .get(0);
        let mut client = state.db.get().await.unwrap();
        let opening = client.transaction().await.unwrap();
        let token = hash_session_token(&unique("opening"));
        let opened: bool = opening
            .query_one(
                CREATE_SESSION_QUERY,
                &[
                    &user,
                    &hash,
                    &token.as_slice(),
                    &CSRF,
                    &3_600_i64,
                    &None::<&[u8]>,
                    &None::<&str>,
                    &None::<&[u8]>,
                ],
            )
            .await
            .unwrap()
            .get("created");
        assert!(opened);
        let (response, ()) = futures_util::join!(call_service(&app, request.to_request()), async {
            wait_for_a_blocked_statement(&state).await;
            opening.commit().await.unwrap();
        });
        let expected = if change == "disabled" { 303 } else { 204 };
        assert_eq!(response.status().as_u16(), expected, "{change}");
        assert!(sessions(&state, &user).await.is_empty(), "{change}");
        remove_user(&state, &user).await;
    }
    remove_user(&state, &admin).await;
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn signing_in_again_ends_the_session_of_the_same_browser_only() {
    if !has_database() {
        return;
    }
    let state = database_test_state(2).await;
    let app = routes!(state);
    let user = unique("again");
    add_user(&state, &user, &credential(1), 1).await;
    let phone = add_session(&state, &user).await;
    let browser = add_session(&state, &user).await;
    let cookie = |token: &str| ("cookie", format!("{SESSION_COOKIE}={token}"));

    let refused = sign_in(&user, "credential", &credential(2)).insert_header(cookie(&browser));
    assert_eq!(send!(app, refused).0, 401);
    assert_eq!(sessions(&state, &user).await.len(), 2);

    let again = sign_in(&user, "credential", &credential(1)).insert_header(cookie(&browser));
    let (status, headers, _) = send!(app, again);
    assert_eq!(status, 200);
    let left = sessions(&state, &user).await;
    assert_eq!(left.len(), 2);
    assert!(left.contains(&phone) && !left.contains(&browser));

    // The new cookie works, and signing in with it replaces that session too.
    let token = headers
        .get(SET_COOKIE)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(['=', ';']).nth(1))
        .unwrap()
        .to_owned();
    let me = TestRequest::get()
        .uri("/api/auth/me")
        .insert_header(cookie(&token));
    assert_eq!(send!(app, me).0, 200);
    let again = sign_in(&user, "credential", &credential(1)).insert_header(cookie(&token));
    assert_eq!(send!(app, again).0, 200);
    assert_eq!(sessions(&state, &user).await.len(), 2);
    remove_user(&state, &user).await;
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn an_account_lists_and_ends_its_own_sessions() {
    if !has_database() {
        return;
    }
    let state = database_test_state(2).await;
    let app = routes!(state);
    let user = unique("lister");
    let other = unique("stranger");
    add_user(&state, &user, &credential(1), 1).await;
    add_user(&state, &other, &credential(1), 1).await;
    let foreign = add_session(&state, &other).await;
    let older = add_session(&state, &user).await;
    for agent in [
        "Mozilla/5.0 (X11; Linux x86_64; rv:143.0) Gecko/20100101 Firefox/143.0",
        "aeralyth-mcp/1.0.0",
    ] {
        let request =
            sign_in(&user, "credential", &credential(1)).insert_header(("user-agent", agent));
        assert_eq!(send!(app, request).0, 200);
    }
    let own = add_session(&state, &user).await;
    let list = |token: &str| signed_in(TestRequest::get().uri("/api/auth/sessions"), token);
    let end = |id: &str| TestRequest::delete().uri(&format!("/api/auth/sessions/{id}"));

    let (status, headers, body) = send!(app, list(&own));
    assert_eq!(status, 200);
    assert!(!headers.contains_key(SET_COOKIE));
    assert!(!body.contains(CSRF) && !body.contains("token"), "{body}");
    let listed: Value = serde_json::from_str(&body).unwrap();
    let listed = listed["sessions"].as_array().unwrap();
    assert_eq!(listed.len(), 4);
    assert_eq!(listed[0]["id"], own.as_str());
    assert_eq!(listed[0]["current"], true);
    assert!(
        listed[1..]
            .iter()
            .all(|session| session["current"] == false)
    );
    let device_of = |id: &str| {
        listed
            .iter()
            .find(|session| session["id"] == id)
            .map(|session| session["device"].clone())
            .unwrap()
    };
    // One from before the device was kept has none.
    assert_eq!(device_of(&older), Value::Null);
    let mut devices: Vec<_> = listed
        .iter()
        .filter_map(|session| session["device"].as_str())
        .collect();
    devices.sort_unstable();
    assert_eq!(devices, ["Firefox on Linux", "MCP server"]);
    for session in listed {
        assert!(session["createdAt"].is_string() && session["lastUsedAt"].is_string());
    }

    // It takes a session and its token, and reaches only the same account.
    assert_eq!(
        send!(app, TestRequest::get().uri("/api/auth/sessions")).0,
        401
    );
    let without_token = end(&older).insert_header(("cookie", format!("{SESSION_COOKIE}={own}")));
    assert_eq!(send!(app, without_token).0, 403);
    assert_eq!(send!(app, signed_in(end(&foreign), &own)).0, 204);
    assert_eq!(
        sessions(&state, &other).await,
        std::slice::from_ref(&foreign)
    );
    assert_eq!(sessions(&state, &user).await.len(), 4);

    let (status, headers, _) = send!(app, signed_in(end(&older), &own));
    assert_eq!(status, 204);
    assert!(!signs_the_browser_out(&headers));
    assert_eq!(send!(app, list(&older)).0, 401);
    assert_eq!(sessions(&state, &user).await.len(), 3);

    let end_others = TestRequest::post().uri("/api/auth/sessions/end-others");
    assert_eq!(send!(app, signed_in(end_others, &own)).0, 204);
    assert_eq!(sessions(&state, &user).await, std::slice::from_ref(&own));
    assert_eq!(sessions(&state, &other).await, [foreign]);

    let (status, headers, _) = send!(app, signed_in(end(&own), &own));
    assert_eq!(status, 204);
    assert!(signs_the_browser_out(&headers));
    assert!(sessions(&state, &user).await.is_empty());
    remove_user(&state, &user).await;
    remove_user(&state, &other).await;
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn the_last_use_of_a_session_is_stored_about_once_an_hour() {
    if !has_database() {
        return;
    }
    let state = database_test_state(2).await;
    let app = routes!(state);
    let user = unique("used");
    add_user(&state, &user, &credential(1), 1).await;
    let token = add_session(&state, &user).await;
    for (age, stored) in [(None, true), (Some(30), false), (Some(120), true)] {
        state
            .db
            .execute(
                "UPDATE sessions
                 SET created_at = now() - interval '3 hours',
                     last_used_at = now() - ($2::float8 * interval '1 minute')
                 WHERE id = $1",
                &[&token, &age.map(f64::from)],
            )
            .await
            .unwrap();
        for _ in 0..3 {
            let me = TestRequest::get().uri("/api/auth/me");
            assert_eq!(send!(app, signed_in(me, &token)).0, 200);
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
        let is_recent: bool = state
            .db
            .query_one(
                "SELECT COALESCE(last_used_at > now() - interval '1 minute', FALSE)
                 FROM sessions WHERE id = $1",
                &[&token],
            )
            .await
            .unwrap()
            .get(0);
        assert_eq!(is_recent, stored, "{age:?}");
    }
    remove_user(&state, &user).await;
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn a_session_that_keeps_guessing_the_password_ends() {
    if !has_database() {
        return;
    }
    let state = database_test_state(2).await;
    let app = routes!(state);
    for (index, route) in ["change", "older", "enroll", "vault"].iter().enumerate() {
        let route = *route;
        // An address has ten attempts for all accounts together.
        let address = format!("198.51.100.{}", 20 + index);
        let user = unique(route);
        let auth_version = i16::from(matches!(route, "change" | "vault"));
        let password = if auth_version == 1 {
            credential(1)
        } else {
            "the right password".to_owned()
        };
        add_user(&state, &user, &password, auth_version).await;
        let elsewhere = add_session(&state, &user).await;
        let token = add_session(&state, &user).await;
        let guess = || {
            let request = match route {
                "change" => change_password(&token, &credential(8), &credential(2)),
                "older" => change_older_password(&token, "a wrong password", "another password"),
                "enroll" => signed_in(
                    TestRequest::post()
                        .uri("/api/auth/enroll-one-password")
                        .set_json(json!({
                            "currentPassword": "a wrong password",
                            "credential": credential(3),
                            "salt": URL_SAFE_NO_PAD.encode([3_u8; 16]),
                        })),
                    &token,
                ),
                _ => set_up_vault(&token, &credential(8)),
            };
            from(request, &address)
        };
        for _ in 1..WRONG_PASSWORDS_PER_SESSION {
            let (status, _, body) = send!(app, guess());
            assert_eq!(status, if route == "vault" { 403 } else { 400 }, "{route}");
            assert!(body.contains("password is incorrect"), "{body}");
        }
        let (status, headers, body) = send!(app, guess());
        assert_eq!(status, 401, "{route}");
        assert_eq!(body, "too many wrong passwords; sign in again");
        assert!(signs_the_browser_out(&headers));
        assert_eq!(sessions(&state, &user).await, [elsewhere], "{route}");
        assert_eq!(send!(app, guess()).0, 401);

        // Whoever knows the password is not kept out.
        let field = if auth_version == 1 {
            "credential"
        } else {
            "legacyPassword"
        };
        let right = from(sign_in(&user, field, &password), &address);
        assert_eq!(send!(app, right).0, 200);
        remove_user(&state, &user).await;
    }
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn password_checks_in_sessions_spend_the_sign_in_attempts() {
    if !has_database() {
        return;
    }
    let state = database_test_state(2).await;
    let app = routes!(state);
    let user = unique("spender");
    add_user(&state, &user, &credential(1), 1).await;
    // Two sessions with five guesses each use up what one address has.
    for _ in 0..2 {
        let token = add_session(&state, &user).await;
        for _ in 0..WRONG_PASSWORDS_PER_SESSION {
            send!(app, change_password(&token, &credential(8), &credential(2)));
        }
    }
    let token = add_session(&state, &user).await;
    let right = change_password(&token, &credential(1), &credential(2));
    let (status, _, body) = send!(app, right);
    assert_eq!(status, 429);
    assert!(body.contains("too many password attempts"), "{body}");
    assert_eq!(sessions(&state, &user).await, std::slice::from_ref(&token));
    // From another address the owner gets on.
    let right = change_password(&token, &credential(1), &credential(2));
    assert_eq!(send!(app, from(right, "198.51.100.8")).0, 204);
    remove_user(&state, &user).await;
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn a_password_someone_else_typed_is_replaced_before_the_vault() {
    if !has_database() {
        return;
    }
    let state = database_test_state(2).await;
    let app = routes!(state);
    let admin = unique("creator");
    add_user(&state, &admin, &credential(1), 1).await;
    state
        .db
        .execute("UPDATE users SET role = 'admin' WHERE id = $1", &[&admin])
        .await
        .unwrap();
    let admin_session = add_session(&state, &admin).await;
    let name = format!("new{}", unique(""));
    let create = TestRequest::post()
        .uri("/api/admin/users/one-password")
        .set_json(json!({
            "username": name,
            "authVersion": 2,
            "credential": credential(5),
            "salt": URL_SAFE_NO_PAD.encode([5_u8; 16]),
            "role": "user",
        }));
    let (status, _, body) = send!(app, signed_in(create, &admin_session));
    assert!((200..300).contains(&status), "{status} {body}");
    let user: String = state
        .db
        .query_one("SELECT id FROM users WHERE username = $1", &[&name])
        .await
        .unwrap()
        .get(0);

    let sign_in = |seed| {
        sign_in_with(
            &name,
            json!({ "passwordCredential": credential(seed), "passwordSalt": salt(seed) }),
        )
    };
    let set_up_vault = |token: &str| {
        let mut body = maximum_setup_json();
        body["currentPasswordCredential"] = credential(6).into();
        let request = TestRequest::post().uri("/api/vault/setup").set_json(body);
        signed_in(request, token)
    };
    let (status, _, body) = send!(app, sign_in(5));
    assert_eq!(status, 200);
    let login: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(login["user"]["passwordChangeRequired"], true);
    assert_eq!(login["user"]["vaultConfigured"], false);

    let token = add_session(&state, &user).await;
    let (status, _, body) = send!(app, set_up_vault(&token));
    assert_eq!(status, 409);
    assert!(body.starts_with("choose a new password first"), "{body}");
    let change = TestRequest::post()
        .uri("/api/vault/change-one-password")
        .set_json(json!({
            "currentPasswordCredential": credential(5),
            "newAuthVersion": 2,
            "newCredential": credential(6),
            "newSalt": salt(6),
        }));
    assert_eq!(send!(app, signed_in(change, &token)).0, 204);
    assert!(sessions(&state, &user).await.is_empty());

    // From here on it is an account like any other, with the new password.
    assert_eq!(send!(app, sign_in(5)).0, 401);
    let (status, _, body) = send!(app, sign_in(6));
    assert_eq!(status, 200);
    let login: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(login["user"]["passwordChangeRequired"], false);
    let token = add_session(&state, &user).await;
    assert_eq!(send!(app, set_up_vault(&token)).0, 201);
    remove_user(&state, &user).await;
    remove_user(&state, &admin).await;
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn the_vault_is_not_created_with_a_password_that_was_just_replaced() {
    if !has_database() {
        return;
    }
    let state = database_test_state(4).await;
    let app = routes!(state);
    let user = unique("replaced");
    add_user(&state, &user, &credential(1), 1).await;
    let token = add_session(&state, &user).await;
    let mut client = state.db.get().await.unwrap();
    let transaction = client.transaction().await.unwrap();
    transaction
        .execute(
            "UPDATE users SET password_hash = 'another hash' WHERE id = $1",
            &[&user],
        )
        .await
        .unwrap();
    let setup = set_up_vault(&token, &credential(1)).to_request();
    let (response, ()) = futures_util::join!(call_service(&app, setup), async {
        wait_for_a_blocked_statement(&state).await;
        transaction.commit().await.unwrap();
    });
    assert_eq!(response.status().as_u16(), 409);
    let vaults: i64 = state
        .db
        .query_one(
            "SELECT count(*) FROM user_vaults WHERE user_id = $1",
            &[&user],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(vaults, 0);
    remove_user(&state, &user).await;
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn the_older_password_change_is_for_older_accounts() {
    if !has_database() {
        return;
    }
    let state = database_test_state(2).await;
    let app = routes!(state);
    let user = unique("current");
    add_user(&state, &user, &credential(1), 1).await;
    let token = add_session(&state, &user).await;
    // Even with the right credential, it would leave a password that the
    // sign-in of this account cannot use.
    let change = change_older_password(&token, &credential(1), "another password");
    let (status, _, body) = send!(app, change);
    assert_eq!(status, 409);
    assert!(body.contains("reload it to change the password"), "{body}");
    let still = sign_in(&user, "credential", &credential(1));
    assert_eq!(send!(app, still).0, 200);
    remove_user(&state, &user).await;
}

fn picture_form(content_type: &str, picture: &[u8]) -> TestRequest {
    let mut body = format!(
        "--form\r\nContent-Disposition: form-data; name=\"profile_image\"; \
         filename=\"picture\"\r\nContent-Type: {content_type}\r\n\r\n"
    )
    .into_bytes();
    body.extend_from_slice(picture);
    body.extend_from_slice(b"\r\n--form--\r\n");
    TestRequest::post()
        .uri("/api/profile")
        .insert_header(("content-type", "multipart/form-data; boundary=form"))
        .set_payload(body)
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn a_profile_picture_is_what_its_bytes_say() {
    if !has_database() {
        return;
    }
    let state = database_test_state(2).await;
    let app = routes!(state);
    let user = unique("picture");
    add_user(&state, &user, &credential(1), 1).await;
    let token = add_session(&state, &user).await;
    let avatar = || signed_in(TestRequest::get().uri("/api/profile/avatar"), &token);
    let png = b"\x89PNG\r\n\x1a\nrest of the picture";
    let page = b"<svg xmlns=\"http://www.w3.org/2000/svg\"><script/></svg>";

    let (status, headers, _) = send!(app, signed_in(picture_form("image/png", page), &token));
    assert_eq!(status, 303);
    assert_eq!(
        headers.get(LOCATION).unwrap(),
        "/settings?profile=invalid-image"
    );
    assert_eq!(send!(app, avatar()).0, 404);

    let upload = picture_form("image/svg+xml", png);
    let (status, headers, _) = send!(app, signed_in(upload, &token));
    assert_eq!(status, 303);
    assert_eq!(headers.get(LOCATION).unwrap(), "/settings?profile=updated");
    let (status, headers, _) = {
        let response = call_service(&app, avatar().to_request()).await;
        (response.status().as_u16(), response.headers().clone(), ())
    };
    assert_eq!(status, 200);
    assert_eq!(headers.get("content-type").unwrap(), "image/png");
    assert_eq!(headers.get(CACHE_CONTROL).unwrap(), "private, no-cache");

    // One that was stored under a wrong type before is only a download.
    state
        .db
        .execute(
            "UPDATE users SET profile_image_bytes = $2, profile_image_mime_type = 'text/html',
                              profile_image_size_bytes = $3
             WHERE id = $1",
            &[&user, &page.as_slice(), &(page.len() as i64)],
        )
        .await
        .unwrap();
    let response = call_service(&app, avatar().to_request()).await;
    let headers = response.headers();
    assert_eq!(
        headers.get("content-type").unwrap(),
        "application/octet-stream"
    );
    assert_eq!(headers.get("x-content-type-options").unwrap(), "nosniff");

    // Two of one person are under way, so a third is turned away unread.
    let first = state.accounts.picture_uploads.try_acquire(&user).unwrap();
    let _second = state.accounts.picture_uploads.try_acquire(&user).unwrap();
    let upload = || signed_in(picture_form("image/png", png), &token);
    assert_eq!(send!(app, upload()).0, 429);
    drop(first);
    assert_eq!(send!(app, upload()).0, 303);
    remove_user(&state, &user).await;
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn looking_other_people_up_is_limited_for_each_user() {
    if !has_database() {
        return;
    }
    let state = database_test_state(2).await;
    let app = routes!(state);
    let user = unique("sharer");
    let other = unique("second");
    for name in [&user, &other] {
        add_user(&state, name, &credential(1), 1).await;
    }
    let token = add_session(&state, &user).await;
    let other_token = add_session(&state, &other).await;
    let look_up = |token: &str| {
        signed_in(
            TestRequest::get().uri("/api/vault/identities/nobody"),
            token,
        )
    };
    assert_eq!(send!(app, look_up(&token)).0, 404);
    while state.accounts.look_up(&user).is_ok() {}
    let (status, headers, _) = send!(app, look_up(&token));
    assert_eq!(status, 429);
    let wait: u64 = headers
        .get(RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse().ok())
        .unwrap();
    assert!((1..=600).contains(&wait));
    assert_eq!(send!(app, look_up(&other_token)).0, 404);
    for name in [&user, &other] {
        remove_user(&state, name).await;
    }
}

const METRICS_TOKEN: &str = "metrics-token-of-the-account-tests";

/// The routes behind the same middleware as in production.
macro_rules! service {
    ($state:expr) => {
        init_service(
            App::new()
                .app_data($state.clone())
                .app_data(web::Data::new($state.metrics.clone()))
                .wrap(from_fn(crate::visitors::limit_visitors))
                .wrap(from_fn(crate::observability::observe_request))
                .configure(crate::routes::configure),
        )
        .await
    };
}

async fn state_with_metrics_token() -> web::Data<AppState> {
    let mut state = database_test_state(2).await.into_inner();
    Arc::get_mut(&mut state)
        .expect("nothing else holds the state yet")
        .config
        .metrics_token = Some(METRICS_TOKEN.to_owned());
    web::Data::from(state)
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn only_the_name_of_a_cookie_as_it_was_sent_counts() {
    if !has_database() {
        return;
    }
    let state = database_test_state(2).await;
    let app = service!(state);
    let user = unique("cookie");
    add_user(&state, &user, &credential(1), 1).await;
    let token = add_session(&state, &user).await;
    // Another site of the same domain can set the first one, in any order.
    let encoded = SESSION_COOKIE.replace('_', "%5F");
    for planted in [
        encoded.clone().into_bytes(),
        format!("\u{2000}{SESSION_COOKIE}").into_bytes(),
        format!("{SESSION_COOKIE}\u{a0}").into_bytes(),
        vec![0xff],
    ] {
        let planted = [planted.as_slice(), b"=planted"].concat();
        let own = format!("{SESSION_COOKIE}={token}").into_bytes();
        for cookies in [[&planted, &own], [&own, &planted]] {
            let cookies = cookies.map(Vec::as_slice).join(b"; ".as_slice());
            let cookies = actix_web::http::header::HeaderValue::from_bytes(&cookies).unwrap();
            let request = from(TestRequest::get().uri("/api/auth/me"), HOME)
                .insert_header(("cookie", cookies.clone()));
            assert_eq!(send!(app, request).0, 200, "{cookies:?}");
        }
    }
    let request = from(TestRequest::get().uri("/api/auth/me"), HOME)
        .insert_header(("cookie", format!("{encoded}={token}")));
    assert_eq!(send!(app, request).0, 401);
    remove_user(&state, &user).await;
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn a_failed_query_does_not_tell_why() {
    if !has_database() {
        return;
    }
    let state = database_test_state(1).await;
    let failure = async |statement: &str, value: &str| {
        let error = state.db.query_one(statement, &[&value]).await.unwrap_err();
        let error = crate::db::http_error(error);
        (
            error.as_response_error().status_code().as_u16(),
            error.to_string(),
        )
    };
    assert_eq!(
        failure("SELECT $1::text", "a\0b").await,
        (400, "malformed request".to_owned())
    );
    assert_eq!(
        failure("SELECT length($1::text) / 0", "a").await,
        (500, "the request failed; try again later".to_owned())
    );
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn requests_without_a_session_share_a_budget_per_address() {
    if !has_database() {
        return;
    }
    let state = state_with_metrics_token().await;
    let app = service!(state);
    let user = unique("visitor");
    add_user(&state, &user, &credential(1), 1).await;
    let token = add_session(&state, &user).await;
    // The budget of a test state is ten requests a minute.
    let anonymous = |address: &str| {
        from(
            TestRequest::get().uri("/api/auth/info?username=nobody"),
            address,
        )
    };
    let with_cookie = |address: &str, cookie: &str| {
        from(TestRequest::get().uri("/api/auth/me"), address)
            .insert_header(("cookie", format!("{SESSION_COOKIE}={cookie}")))
    };

    // Requests of signed-in people do not use it up.
    for _ in 0..30 {
        assert_eq!(send!(app, with_cookie("203.0.113.1", &token)).0, 200);
    }
    for _ in 0..10 {
        assert_eq!(send!(app, anonymous("203.0.113.1")).0, 200);
    }
    let (status, headers, _) = send!(app, anonymous("203.0.113.1"));
    assert_eq!(status, 429);
    let wait: u64 = headers
        .get(RETRY_AFTER)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse().ok())
        .unwrap();
    assert!((1..=60).contains(&wait));
    // Nor does a used-up budget stop them, or anybody at another address.
    for _ in 0..30 {
        assert_eq!(send!(app, with_cookie("203.0.113.1", &token)).0, 200);
    }
    assert_eq!(send!(app, anonymous("203.0.113.2")).0, 200);
    let later = add_session(&state, &user).await;
    assert_eq!(send!(app, with_cookie("203.0.113.1", &later)).0, 200);

    // An invented cookie is looked up a few times and is worth nothing.
    for index in 0..30 {
        let invented = with_cookie("203.0.113.3", &format!("invented-{index}"));
        assert_eq!(send!(app, invented).0, if index < 10 { 401 } else { 429 });
    }

    // One home is one IPv6 network, whatever address it uses.
    for index in 0..10 {
        let address = format!("2001:db8:0:1::{index:x}");
        assert_eq!(send!(app, anonymous(&address)).0, 200);
    }
    assert_eq!(send!(app, anonymous("2001:db8:0:1:ffff::1")).0, 429);
    assert_eq!(send!(app, anonymous("2001:db8:0:2::1")).0, 200);
    // The /56 around it has two such budgets and the /48 around that has four.
    for _ in 0..9 {
        assert_eq!(send!(app, anonymous("2001:db8:0:3::1")).0, 200);
    }
    assert_eq!(send!(app, anonymous("2001:db8:0:4::1")).0, 429);
    for index in 0..20 {
        let address = format!("2001:db8:0:{:x}::1", 0x100 + index / 10);
        assert_eq!(send!(app, anonymous(&address)).0, 200);
    }
    assert_eq!(send!(app, anonymous("2001:db8:0:200::1")).0, 429);
    assert_eq!(send!(app, anonymous("2001:db8:1::1")).0, 200);

    // Behind the proxy the address is the one it names. A call from inside the
    // server without one, and the probes, are nobody's visit.
    let forwarded = || anonymous("127.0.0.1").insert_header(("x-forwarded-for", "203.0.113.4"));
    for _ in 0..10 {
        assert_eq!(send!(app, forwarded()).0, 200);
    }
    assert_eq!(send!(app, forwarded()).0, 429);
    for _ in 0..20 {
        assert_eq!(send!(app, anonymous("127.0.0.1")).0, 200);
        let probe = from(TestRequest::get().uri("/api/health/live"), "203.0.113.4");
        assert_eq!(send!(app, probe).0, 200);
    }
    remove_user(&state, &user).await;
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn answers_are_not_kept_and_say_little_to_strangers() {
    if !has_database() {
        return;
    }
    let state = state_with_metrics_token().await;
    let app = service!(state);
    let user = unique("header");
    add_user(&state, &user, &credential(1), 1).await;
    let token = add_session(&state, &user).await;
    let get = |path: &str| TestRequest::get().uri(path);
    let bearer = ("authorization", format!("Bearer {METRICS_TOKEN}"));

    for (request, status, knows) in [
        (get("/api/health/live"), 200, false),
        (get("/health/ready"), 200, false),
        (get("/api/auth/me"), 401, false),
        (get("/api/auth/info?username=nobody"), 200, false),
        (get("/api/no-such-route"), 404, false),
        (get("/metrics"), 404, false),
        (signed_in(get("/api/auth/me"), &token), 200, true),
        (signed_in(get("/api/health/live"), &token), 200, false),
        (
            get("/api/health/live").insert_header(bearer.clone()),
            200,
            true,
        ),
        (get("/metrics").insert_header(bearer.clone()), 200, true),
        (
            get("/api/health/live").insert_header(("authorization", "Bearer wrong")),
            200,
            false,
        ),
    ] {
        let request = from(request, HOME).to_request();
        let path = request.path().to_owned();
        let response = call_service(&app, request).await;
        let headers = response.headers().clone();
        if path != "/metrics" {
            assert_eq!(response.status().as_u16(), status, "{path}");
        }
        assert_eq!(headers.contains_key("server-timing"), knows, "{path}");
        let cache = headers.get(CACHE_CONTROL).unwrap().to_str().unwrap();
        assert!(cache.contains("no-store"), "{path}: {cache}");
        let body = String::from_utf8(read_body(response).await.to_vec()).unwrap();
        if path.contains("health") {
            assert_eq!(body.contains("version"), knows, "{body}");
        }
    }
    remove_user(&state, &user).await;
}

/// Version, the two salts and the hash of an account.
async fn stored_credential(
    state: &AppState,
    id: &str,
) -> (i16, Option<Vec<u8>>, Option<Vec<u8>>, String) {
    let row = state
        .db
        .query_one(
            "SELECT auth_version, auth_kdf_salt, password_salt, password_hash
             FROM users WHERE id = $1",
            &[&id],
        )
        .await
        .unwrap();
    (row.get(0), row.get(1), row.get(2), row.get(3))
}

/// The proof a browser sends while both versions are in use.
fn both(first: u8, second: u8, second_salt: u8) -> Value {
    json!({
        "credential": credential(first),
        "passwordCredential": credential(second),
        "passwordSalt": salt(second_salt),
    })
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn signing_in_moves_an_account_to_the_next_version_once() {
    if !has_database() {
        return;
    }
    let state = state_with_sign_in_version(2, 2).await;
    let app = routes!(state);
    let user = unique("moving");
    add_user(&state, &user, &credential(1), 1).await;
    let elsewhere = add_session(&state, &user).await;
    let before = stored_credential(&state, &user).await;

    // Neither a wrong password nor a program without the next version does.
    assert_eq!(send!(app, sign_in_with(&user, both(8, 2, 3))).0, 401);
    let older = json!({ "credential": credential(1) });
    assert_eq!(send!(app, sign_in_with(&user, older.clone())).0, 200);
    assert_eq!(stored_credential(&state, &user).await, before);

    let (status, _, body) = send!(app, sign_in_with(&user, both(1, 2, 3)));
    assert_eq!(status, 200);
    let login: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(login["user"]["onePasswordEnabled"], true);
    let moved = stored_credential(&state, &user).await;
    assert_eq!((moved.0, &moved.1), (2, &before.1));
    assert_eq!(moved.2.as_deref(), Some([3_u8; 16].as_slice()));
    assert!(bcrypt::verify(credential(2), &moved.3).unwrap());
    assert!(sessions(&state, &user).await.contains(&elsewhere));

    // From here on only the next version counts, and nothing changes again.
    for proof in [
        both(1, 2, 3),
        both(8, 2, 9),
        json!({ "passwordCredential": credential(2), "passwordSalt": salt(3) }),
        json!({ "passwordCredential": credential(2) }),
    ] {
        assert_eq!(send!(app, sign_in_with(&user, proof)).0, 200);
    }
    assert_eq!(stored_credential(&state, &user).await, moved);
    assert_eq!(send!(app, sign_in_with(&user, both(1, 8, 3))).0, 401);
    let (status, _, body) = send!(app, sign_in_with(&user, older));
    assert_eq!(status, 409);
    assert!(body.contains("reload this page"), "{body}");
    remove_user(&state, &user).await;
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn an_account_moves_only_with_the_salt_of_its_vault() {
    if !has_database() {
        return;
    }
    let state = state_with_sign_in_version(2, 2).await;
    let app = routes!(state);
    let user = unique("salted");
    add_user(&state, &user, &credential(1), 1).await;
    let token = add_session(&state, &user).await;
    assert_eq!(send!(app, set_up_vault(&token, &credential(1))).0, 201);
    let vault_salt: Vec<u8> = state
        .db
        .query_one(
            "SELECT kdf_salt FROM user_vaults WHERE user_id = $1",
            &[&user],
        )
        .await
        .unwrap()
        .get(0);
    assert_eq!(send!(app, sign_in_with(&user, both(1, 2, 99))).0, 200);
    assert_eq!(stored_credential(&state, &user).await.0, 1);
    let mut proof = both(1, 2, 99);
    proof["passwordSalt"] = URL_SAFE_NO_PAD.encode(&vault_salt).into();
    assert_eq!(send!(app, sign_in_with(&user, proof)).0, 200);
    let moved = stored_credential(&state, &user).await;
    assert_eq!((moved.0, moved.2), (2, Some(vault_salt)));
    remove_user(&state, &user).await;
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn two_sign_ins_that_move_the_same_account_both_work() {
    if !has_database() {
        return;
    }
    let state = state_with_sign_in_version(4, 2).await;
    let app = routes!(state);
    let user = unique("twice");
    add_user(&state, &user, &credential(1), 1).await;
    // Another sign-in moves the account between the check of this one and its
    // session.
    let mut client = state.db.get().await.unwrap();
    let transaction = client.transaction().await.unwrap();
    transaction
        .execute(
            "UPDATE users SET password_hash = $2, auth_version = 2, password_salt = $3
             WHERE id = $1",
            &[
                &user,
                &bcrypt::hash(credential(2), 4).unwrap(),
                &[3_u8; 16].as_slice(),
            ],
        )
        .await
        .unwrap();
    let request = sign_in_with(&user, both(1, 2, 3)).to_request();
    let (response, ()) = futures_util::join!(call_service(&app, request), async {
        wait_for_a_blocked_statement(&state).await;
        transaction.commit().await.unwrap();
    });
    assert_eq!(response.status().as_u16(), 200);
    assert_eq!(sessions(&state, &user).await.len(), 1);
    remove_user(&state, &user).await;
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn a_password_change_works_from_and_to_either_version() {
    if !has_database() {
        return;
    }
    let state = database_test_state(2).await;
    let app = routes!(state);
    let user = unique("changing");
    add_user(&state, &user, &credential(1), 1).await;
    let change = |token: &str, proof: Value, new: u8, version: Option<i16>| {
        let mut body = json!({
            "newCredential": credential(new), "newSalt": salt(new), "newAuthVersion": version,
        });
        for (field, value) in proof.as_object().unwrap() {
            body[field] = value.clone();
        }
        let request = TestRequest::post()
            .uri("/api/vault/change-one-password")
            .set_json(body);
        signed_in(request, token)
    };
    let first = |seed| json!({ "currentCredential": credential(seed) });
    let second = |seed| json!({ "currentPasswordCredential": credential(seed) });

    let token = add_session(&state, &user).await;
    assert_eq!(send!(app, change(&token, json!({}), 2, None)).0, 400);
    assert_eq!(send!(app, change(&token, first(1), 2, Some(3))).0, 400);
    // To the next version. The salt from before stays what it was.
    assert_eq!(send!(app, change(&token, first(1), 2, Some(2))).0, 204);
    let stored = stored_credential(&state, &user).await;
    assert_eq!(
        (stored.0, stored.1.as_deref(), stored.2.as_deref()),
        (2, Some([1_u8; 16].as_slice()), Some([2_u8; 16].as_slice()))
    );

    // A page from before that cannot say what the password is.
    let token = add_session(&state, &user).await;
    let (status, _, body) = send!(app, change(&token, first(1), 3, None));
    assert_eq!(status, 409);
    assert!(body.contains("reload it to change the password"), "{body}");
    assert_eq!(send!(app, change(&token, second(1), 3, Some(2))).0, 400);
    assert_eq!(send!(app, change(&token, second(2), 3, Some(2))).0, 204);
    let stored = stored_credential(&state, &user).await;
    assert_eq!((stored.0, stored.2), (2, Some(vec![3; 16])));

    // And back, for a release that still writes the first one.
    let token = add_session(&state, &user).await;
    assert_eq!(send!(app, change(&token, second(3), 4, Some(1))).0, 204);
    let stored = stored_credential(&state, &user).await;
    assert_eq!((stored.0, stored.1, stored.2), (1, Some(vec![4; 16]), None));
    remove_user(&state, &user).await;
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn an_older_account_can_enroll_in_the_next_version_and_create_its_vault() {
    if !has_database() {
        return;
    }
    let state = database_test_state(2).await;
    let app = routes!(state);
    let user = unique("enrolling");
    add_user(&state, &user, "the old password", 0).await;
    let token = add_session(&state, &user).await;
    let enroll = TestRequest::post()
        .uri("/api/auth/enroll-one-password")
        .set_json(json!({
            "currentPassword": "the old password",
            "credential": credential(2), "salt": salt(2), "authVersion": 2,
        }));
    assert_eq!(send!(app, signed_in(enroll, &token)).0, 204);
    let stored = stored_credential(&state, &user).await;
    assert_eq!((stored.0, stored.1, stored.2), (2, None, Some(vec![2; 16])));

    let set_up = |field: &str| {
        let mut body = maximum_setup_json();
        body[field] = credential(2).into();
        signed_in(
            TestRequest::post().uri("/api/vault/setup").set_json(body),
            &token,
        )
    };
    assert_eq!(send!(app, set_up("currentCredential")).0, 403);
    assert_eq!(send!(app, set_up("currentPasswordCredential")).0, 201);
    remove_user(&state, &user).await;
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn new_accounts_can_start_with_the_next_version() {
    if !has_database() {
        return;
    }
    let state = database_test_state(2).await;
    let app = routes!(state);
    let admin = unique("maker");
    add_user(&state, &admin, &credential(1), 1).await;
    state
        .db
        .execute("UPDATE users SET role = 'admin' WHERE id = $1", &[&admin])
        .await
        .unwrap();
    let admin_session = add_session(&state, &admin).await;

    let created = format!("made{}", unique(""));
    let create = TestRequest::post()
        .uri("/api/admin/users/one-password")
        .set_json(json!({
            "username": created, "role": "user",
            "credential": credential(5), "salt": salt(5), "authVersion": 2,
        }));
    assert_eq!(send!(app, signed_in(create, &admin_session)).0, 201);

    let invited = format!("asked{}", unique(""));
    let invite = TestRequest::post().uri("/api/admin/invitations").set_form([
        ("csrf_token", CSRF),
        ("username", &invited),
        ("role", "user"),
    ]);
    let (status, headers, _) = send!(app, signed_in(invite, &admin_session));
    assert_eq!(status, 303);
    let token = headers
        .get(LOCATION)
        .and_then(|location| location.to_str().ok())
        .and_then(|location| location.split_once("#invitation="))
        .map(|(_, token)| token.to_owned())
        .expect("the invitation link should carry the token");
    let accept = TestRequest::post()
        .uri("/api/invitations/accept-one-password")
        .set_json(json!({
            "token": token,
            "credential": credential(5), "salt": salt(5), "authVersion": 2,
        }));
    assert_eq!(send!(app, from(accept, HOME)).0, 201);

    for name in [&created, &invited] {
        let id: String = state
            .db
            .query_one("SELECT id FROM users WHERE username = $1", &[name])
            .await
            .unwrap()
            .get(0);
        let stored = stored_credential(&state, &id).await;
        assert_eq!((stored.0, stored.1, stored.2), (2, None, Some(vec![5; 16])));
        let login = sign_in_with(name, json!({ "passwordCredential": credential(5) }));
        assert_eq!(send!(app, login).0, 200);
        remove_user(&state, &id).await;
    }
    remove_user(&state, &admin).await;
}

#[actix_web::test]
#[ignore = "requires an initialized PostgreSQL test database"]
async fn an_account_whose_password_contains_its_name_keeps_the_name() {
    if !has_database() {
        return;
    }
    let state = database_test_state(2).await;
    let app = routes!(state);
    let admin = unique("renamer");
    let user = unique("named");
    for name in [&admin, &user] {
        add_user(&state, name, &credential(1), 1).await;
    }
    state
        .db
        .execute("UPDATE users SET role = 'admin' WHERE id = $1", &[&admin])
        .await
        .unwrap();
    let session = add_session(&state, &admin).await;
    let rename = |id: &str, name: &str, role: &str| {
        let request = TestRequest::post()
            .uri(&format!("/api/admin/users/{id}"))
            .set_form([
                ("csrf_token", CSRF),
                ("username", name),
                ("display_name", "Someone"),
                ("role", role),
                ("status", "active"),
            ]);
        signed_in(request, &session)
    };
    let other = unique("renamed");
    let in_capitals = user.to_uppercase();
    // For others and for oneself alike, and nothing else in the form counts.
    for (id, role) in [(&user, "user"), (&admin, "admin")] {
        let (status, headers, _) = send!(app, rename(id, &other, role));
        assert_eq!(status, 303);
        assert_eq!(
            headers.get(LOCATION).unwrap(),
            "/users?user=sign-in-first",
            "{id}"
        );
    }
    // The credential does not depend on how the name is capitalized.
    let expect_renamed = [(&user, &in_capitals), (&user, &other)];
    for (id, name) in expect_renamed {
        if name == &other {
            state
                .db
                .execute(
                    "UPDATE users SET auth_version = 2, password_salt = $2 WHERE id = $1",
                    &[id, &[2_u8; 16].as_slice()],
                )
                .await
                .unwrap();
        }
        let (_, headers, _) = send!(app, rename(id, name, "user"));
        assert_eq!(headers.get(LOCATION).unwrap(), "/users?user=updated");
        let stored: String = state
            .db
            .query_one("SELECT username FROM users WHERE id = $1", &[id])
            .await
            .unwrap()
            .get(0);
        // Names are stored in lower case, whatever the form says.
        assert_eq!(stored, name.to_lowercase());
    }
    let login = sign_in_with(&other, json!({ "passwordCredential": credential(1) }));
    assert_eq!(send!(app, login).0, 200);
    remove_user(&state, &user).await;
    remove_user(&state, &admin).await;
}
