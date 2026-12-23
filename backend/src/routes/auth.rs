use actix_web::cookie::{Cookie, SameSite, time::Duration};
use actix_web::http::header::{HOST, HeaderMap, LOCATION, ORIGIN};
use actix_web::{HttpRequest, HttpResponse, Result, error, web};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use hmac::{Hmac, KeyInit, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::net::{IpAddr, Ipv4Addr};

use crate::auth::{
    authenticate_password, current_user, hash_session_token, parse_json_body, require_csrf,
    require_principal, session_cookie_name,
};
use crate::state::{AppState, LoadShedError};

const DEFAULT_SESSION_SECONDS: i64 = 24 * 60 * 60;
const REMEMBER_SESSION_SECONDS: i64 = 30 * 24 * 60 * 60;
const AUTH_JSON_LIMIT: usize = 4 * 1024;

#[derive(Deserialize)]
pub struct LoginForm {
    username: String,
    password: String,
    remember: Option<String>,
    next: Option<String>,
}

#[derive(Deserialize)]
pub struct CsrfForm {
    #[serde(rename = "csrf_token")]
    csrf_token: String,
}

#[derive(Serialize)]
struct MeResponse {
    user: Option<crate::auth::AuthUser>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CsrfResponse {
    csrf_token: String,
}

#[derive(Deserialize)]
pub struct AuthInfoQuery {
    username: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AuthInfoResponse {
    auth_version: i16,
    salt: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JsonLoginRequest {
    username: String,
    credential: Option<String>,
    legacy_password: Option<String>,
    remember: Option<bool>,
    next: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct JsonLoginResponse {
    user: crate::auth::AuthUser,
    csrf_token: String,
    next: String,
    /// What `/api/vault/unlock-material` answers for the new session, so the
    /// browser can start unlocking without another round trip.
    #[serde(skip_serializing_if = "Option::is_none")]
    unlock_material: Option<super::vault::UnlockMaterialResponse>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EnrollOnePasswordRequest {
    current_password: String,
    credential: String,
    salt: String,
}

pub async fn info(
    state: web::Data<AppState>,
    query: web::Query<AuthInfoQuery>,
) -> Result<HttpResponse> {
    let username = query.username.trim().to_ascii_lowercase();
    if username.is_empty() || username.len() > 128 {
        return Ok(HttpResponse::BadRequest().body("username is invalid"));
    }
    let row = state
        .db
        .query_opt_idempotent(
            "
                SELECT COALESCE(auth_version, 0::smallint) AS auth_version, auth_kdf_salt
                FROM users
                WHERE lower(username) = lower($1) AND status = 'active'
                LIMIT 1
            ",
            &[&username],
        )
        .await
        .map_err(crate::db::http_error)?;
    state.db.release_request_connection().await;
    let synthetic_salt = synthetic_auth_salt(&state, &username);
    let auth_version = row
        .as_ref()
        .map(|row| row.get::<_, i16>("auth_version"))
        .unwrap_or(i16::from(synthetic_salt[0] & 1));
    let salt = row
        .and_then(|row| row.get::<_, Option<Vec<u8>>>("auth_kdf_salt"))
        .unwrap_or(synthetic_salt);
    Ok(HttpResponse::Ok().json(AuthInfoResponse {
        auth_version,
        salt: URL_SAFE_NO_PAD.encode(salt),
    }))
}

pub async fn login(
    state: web::Data<AppState>,
    request: HttpRequest,
    form: web::Form<LoginForm>,
) -> Result<HttpResponse> {
    require_same_origin_login(&request)?;
    let username = form.username.trim();

    if username.is_empty() || form.password.is_empty() {
        return Ok(redirect(login_error_location(form.next.as_deref())));
    }

    let address = login_client_address(&request);
    if !state.login_rate_limiter.allow(address, username) {
        return Err(LoadShedError::too_many_requests("login rate limit exceeded").into());
    }

    let user = authenticate_password(&state, username, &form.password, None).await?;

    let Some(user) = user else {
        return Ok(redirect(login_error_location(form.next.as_deref())));
    };

    let session_seconds = if form.remember.is_some() {
        REMEMBER_SESSION_SECONDS
    } else {
        DEFAULT_SESSION_SECONDS
    };
    let token = create_session_token()?;
    let token_hash = hash_session_token(&token);
    let csrf_token = create_session_token()?;

    create_session(&state, &user.id, &token_hash, &csrf_token, session_seconds).await?;

    let location = safe_next_path(form.next.as_deref())
        .unwrap_or("/files")
        .to_owned();

    Ok(HttpResponse::SeeOther()
        .insert_header((LOCATION, location))
        .cookie(session_cookie(
            token,
            session_seconds,
            state.config.cookie_secure,
        ))
        .finish())
}

pub async fn login_json(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Payload,
) -> Result<HttpResponse> {
    require_same_origin_login(&request)?;
    let body = parse_json_body::<JsonLoginRequest>(&request, body, AUTH_JSON_LIMIT).await?;
    let username = body.username.trim();
    let legacy_password = body.legacy_password.as_deref().unwrap_or("");
    let credential = body
        .credential
        .as_deref()
        .filter(|value| valid_credential(value));
    if username.is_empty() || (legacy_password.is_empty() && credential.is_none()) {
        return Ok(HttpResponse::Unauthorized().body("invalid username or password"));
    }
    let address = login_client_address(&request);
    if !state.login_rate_limiter.allow(address, username) {
        return Err(LoadShedError::too_many_requests("login rate limit exceeded").into());
    }
    let user = authenticate_password(&state, username, legacy_password, credential).await?;
    let Some(user) = user else {
        return Ok(HttpResponse::Unauthorized().body("invalid username or password"));
    };
    let session_seconds = if body.remember.unwrap_or(false) {
        REMEMBER_SESSION_SECONDS
    } else {
        DEFAULT_SESSION_SECONDS
    };
    let token = create_session_token()?;
    let token_hash = hash_session_token(&token);
    let csrf_token = create_session_token()?;
    let material = async {
        if user.vault_configured && user.e2ee_mode != "off" {
            super::vault::login_unlock_material(&state, &user.id).await
        } else {
            None
        }
    };
    // Creating the session proves the request's connection first; the read
    // waits for that and then uses the same connection.
    let (session, unlock_material) = tokio::join!(
        create_session(&state, &user.id, &token_hash, &csrf_token, session_seconds),
        material,
    );
    session?;
    let next = safe_next_path(body.next.as_deref())
        .unwrap_or("/files")
        .to_owned();
    Ok(HttpResponse::Ok()
        .cookie(session_cookie(
            token,
            session_seconds,
            state.config.cookie_secure,
        ))
        .json(JsonLoginResponse {
            user,
            csrf_token,
            next,
            unlock_material,
        }))
}

pub async fn enroll_one_password(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Payload,
) -> Result<HttpResponse> {
    let principal = require_principal(&state, &request).await?;
    let csrf_token = request
        .headers()
        .get("x-csrf-token")
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| error::ErrorForbidden("csrf token required"))?;
    require_csrf(&state, &request, csrf_token).await?;
    let body = parse_json_body::<EnrollOnePasswordRequest>(&request, body, AUTH_JSON_LIMIT).await?;
    let salt = decode_fixed_auth_value::<16>(&body.salt, "authentication salt")?;
    if !valid_credential(&body.credential) || body.current_password.is_empty() {
        return Ok(HttpResponse::BadRequest().body("one-password material is invalid"));
    }
    let row = state
        .db
        .query_opt(
            "SELECT password_hash, COALESCE(auth_version, 0::smallint) AS auth_version FROM users WHERE id = $1 AND status = 'active' LIMIT 1",
            &[&principal.id],
        )
        .await
        .map_err(crate::db::http_error)?;
    let Some(row) = row else {
        return Ok(HttpResponse::Unauthorized().finish());
    };
    if row.get::<_, i16>("auth_version") != 0 {
        return Ok(HttpResponse::NoContent().finish());
    }
    let current_hash: String = row.get("password_hash");
    state.db.release_request_connection().await;
    let current_valid = state
        .passwords
        .verify_candidate(&body.current_password, Some(&current_hash))
        .await
        .map_err(|_| error::ErrorServiceUnavailable("password service temporarily unavailable"))?;
    if !current_valid {
        return Ok(HttpResponse::BadRequest().body("current password is incorrect"));
    }
    let credential_hash =
        state.passwords.hash(&body.credential).await.map_err(|_| {
            error::ErrorServiceUnavailable("password service temporarily unavailable")
        })?;
    let updated = state
        .db
        .execute(
            "
                UPDATE users
                SET password_hash = $1,
                    auth_version = 1,
                    auth_kdf_salt = $2,
                    updated_at = now()
                WHERE id = $3 AND auth_version = 0 AND password_hash = $4
            ",
            &[
                &credential_hash,
                &salt.as_slice(),
                &principal.id,
                &current_hash,
            ],
        )
        .await
        .map_err(crate::db::http_error)?;
    if updated != 1 {
        return Ok(HttpResponse::Conflict().body("account authentication changed; sign in again"));
    }
    Ok(HttpResponse::NoContent().finish())
}

pub async fn logout(
    state: web::Data<AppState>,
    request: HttpRequest,
    form: web::Form<CsrfForm>,
) -> Result<HttpResponse> {
    require_csrf(&state, &request, &form.csrf_token).await?;

    let principal = require_principal(&state, &request).await?;
    state
        .db
        .execute(
            "DELETE FROM sessions WHERE id = $1",
            &[&principal.session_id],
        )
        .await
        .map_err(crate::db::http_error)?;

    Ok(HttpResponse::SeeOther()
        .insert_header((LOCATION, "/login"))
        .cookie(expired_session_cookie(state.config.cookie_secure))
        .finish())
}

pub async fn csrf(state: web::Data<AppState>, request: HttpRequest) -> Result<HttpResponse> {
    let Some(principal) = crate::auth::session_principal(&state, &request).await? else {
        return Ok(HttpResponse::Unauthorized().finish());
    };

    if let Some(csrf_token) = principal.csrf_token().filter(|token| !token.is_empty()) {
        return Ok(HttpResponse::Ok().json(CsrfResponse {
            csrf_token: csrf_token.to_owned(),
        }));
    }

    let csrf_token = create_session_token()?;
    let updated = state
        .db
        .query_opt(
            "
                UPDATE sessions
                SET csrf_token = $2
                WHERE id = $1
                  AND expires_at > now()
                RETURNING csrf_token
            ",
            &[&principal.session_id, &csrf_token],
        )
        .await
        .map_err(crate::db::http_error)?;

    if updated.is_none() {
        return Ok(HttpResponse::Unauthorized().finish());
    }

    Ok(HttpResponse::Ok().json(CsrfResponse { csrf_token }))
}

pub async fn me(state: web::Data<AppState>, request: HttpRequest) -> Result<HttpResponse> {
    let user = current_user(&state, &request).await?;
    let mut status = if user.is_some() {
        HttpResponse::Ok()
    } else {
        HttpResponse::Unauthorized()
    };

    Ok(status.json(MeResponse { user }))
}

/// Refuses sign-ins that another site started. Signing in needs no existing
/// session, so the CSRF token cannot cover it; without this check any page
/// could sign a visitor into an account of its own choosing and collect
/// whatever they then upload.
fn require_same_origin_login(request: &HttpRequest) -> Result<()> {
    if is_same_origin_request(request.headers()) {
        return Ok(());
    }
    Err(error::ErrorForbidden("cross-site sign-in is not allowed"))
}

/// Browsers state where a request came from in `Sec-Fetch-Site`; older ones
/// only send `Origin` with a form post. A request with neither header did not
/// come from a page, so there is no visitor to protect.
fn is_same_origin_request(headers: &HeaderMap) -> bool {
    if let Some(site) = headers.get("sec-fetch-site") {
        return matches!(site.as_bytes(), b"same-origin" | b"none");
    }
    let Some(origin) = headers.get(ORIGIN) else {
        return true;
    };
    let origin_host = origin
        .to_str()
        .ok()
        .and_then(|origin| origin.split_once("://"))
        .map(|(_, host)| host);
    let host = headers.get(HOST).and_then(|host| host.to_str().ok());
    matches!(
        (origin_host, host),
        (Some(origin_host), Some(host)) if origin_host.eq_ignore_ascii_case(host)
    )
}

/// The address the login limiter keys on. In production the API listens on
/// loopback behind Caddy, so every connection's peer is 127.0.0.1. Caddy
/// overwrites X-Forwarded-For with the client address it resolved through its
/// own trusted_proxies setting, and only that loopback hop is trusted here: a
/// header on a direct connection from any other address is ignored.
fn login_client_address(request: &HttpRequest) -> IpAddr {
    let peer = request
        .peer_addr()
        .map(|address| address.ip())
        .unwrap_or(IpAddr::V4(Ipv4Addr::UNSPECIFIED));
    client_address(peer, request.headers())
}

fn client_address(peer: IpAddr, headers: &HeaderMap) -> IpAddr {
    if !peer.to_canonical().is_loopback() {
        return peer;
    }
    forwarded_client_address(headers).unwrap_or(peer)
}

/// The rightmost X-Forwarded-For entry is the one the trusted proxy wrote;
/// anything to its left came from further away and is not trusted.
fn forwarded_client_address(headers: &HeaderMap) -> Option<IpAddr> {
    let last_entry = headers
        .get_all("x-forwarded-for")
        .last()?
        .to_str()
        .ok()?
        .rsplit(',')
        .next()?
        .trim();
    last_entry
        .parse::<IpAddr>()
        .ok()
        .map(|address| address.to_canonical())
}

/// Stores a new session. The token hash is unique and was generated for this
/// call alone, so running the statement twice still leaves one session.
async fn create_session(
    state: &AppState,
    user_id: &str,
    token_hash: &[u8; 32],
    csrf_token: &str,
    seconds: i64,
) -> Result<()> {
    state
        .db
        .execute_idempotent(
            "
                INSERT INTO sessions (id, user_id, token_hash, csrf_token, expires_at)
                VALUES (
                  gen_random_uuid()::text,
                  $1,
                  $2,
                  $3,
                  now() + ($4::bigint * interval '1 second')
                )
                ON CONFLICT (token_hash) DO NOTHING
            ",
            &[&user_id, &token_hash.as_slice(), &csrf_token, &seconds],
        )
        .await
        .map_err(crate::db::http_error)?;
    Ok(())
}

pub(super) fn create_session_token() -> Result<String> {
    let mut bytes = [0_u8; 32];
    getrandom::fill(&mut bytes).map_err(error::ErrorInternalServerError)?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

fn synthetic_auth_salt(state: &AppState, username: &str) -> Vec<u8> {
    let mut mac = Hmac::<Sha256>::new_from_slice(state.config.share_link_secret.as_bytes())
        .expect("the configured authentication salt key is valid");
    mac.update(b"aeralyth/auth-info-salt/v1/");
    mac.update(username.as_bytes());
    mac.finalize().into_bytes()[..16].to_vec()
}

pub(crate) fn valid_credential(value: &str) -> bool {
    decode_fixed_auth_value::<32>(value, "authentication credential").is_ok()
}

pub(crate) fn decode_fixed_auth_value<const N: usize>(value: &str, label: &str) -> Result<[u8; N]> {
    let decoded = URL_SAFE_NO_PAD
        .decode(value)
        .map_err(|_| error::ErrorBadRequest(format!("{label} is invalid")))?;
    decoded
        .try_into()
        .map_err(|_| error::ErrorBadRequest(format!("{label} has an invalid length")))
}

fn session_cookie(value: String, max_age_seconds: i64, secure: bool) -> Cookie<'static> {
    Cookie::build(session_cookie_name(secure), value)
        .path("/")
        .http_only(true)
        .same_site(SameSite::Lax)
        .secure(secure)
        .max_age(Duration::seconds(max_age_seconds))
        .finish()
}

pub(super) fn expired_session_cookie(secure: bool) -> Cookie<'static> {
    Cookie::build(session_cookie_name(secure), "")
        .path("/")
        .http_only(true)
        .same_site(SameSite::Lax)
        .secure(secure)
        .max_age(Duration::seconds(0))
        .finish()
}

fn redirect(location: String) -> HttpResponse {
    HttpResponse::SeeOther()
        .insert_header((LOCATION, location))
        .finish()
}

fn safe_next_path(value: Option<&str>) -> Option<&str> {
    value.map(str::trim).filter(|next| {
        (next.starts_with("/s/") || next.starts_with("/l/"))
            && next.len() <= 512
            && !next.contains(['\r', '\n', '#'])
    })
}

fn login_error_location(next: Option<&str>) -> String {
    let mut location = "/login?error=invalid".to_owned();
    if let Some(next) = safe_next_path(next) {
        location.push_str("&next=");
        location.push_str(&encode_query_component(next));
    }
    location
}

fn encode_query_component(value: &str) -> String {
    use std::fmt::Write as _;

    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            encoded.push(char::from(byte));
        } else {
            let _ = write!(&mut encoded, "%{byte:02X}");
        }
    }
    encoded
}

#[cfg(test)]
mod tests {
    use actix_web::http::header::{HeaderMap, HeaderName, HeaderValue};
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

    use super::{
        client_address, encode_query_component, expired_session_cookie, is_same_origin_request,
        login_error_location, safe_next_path, session_cookie,
    };

    const LOOPBACK: IpAddr = IpAddr::V4(Ipv4Addr::LOCALHOST);

    fn forwarded(values: &[&'static str]) -> HeaderMap {
        let mut headers = HeaderMap::new();
        for value in values {
            headers.append(
                HeaderName::from_static("x-forwarded-for"),
                HeaderValue::from_static(value),
            );
        }
        headers
    }

    #[test]
    fn keys_login_attempts_on_the_forwarded_client_behind_the_loopback_proxy() {
        assert_eq!(
            client_address(LOOPBACK, &forwarded(&["203.0.113.7"])),
            "203.0.113.7".parse::<IpAddr>().unwrap()
        );
        assert_eq!(
            client_address(
                IpAddr::V6(Ipv6Addr::LOCALHOST),
                &forwarded(&["2001:db8::1"])
            ),
            "2001:db8::1".parse::<IpAddr>().unwrap()
        );
        assert_eq!(
            client_address(LOOPBACK, &forwarded(&["::ffff:198.51.100.4"])),
            "198.51.100.4".parse::<IpAddr>().unwrap()
        );
    }

    #[test]
    fn trusts_only_the_entry_the_loopback_proxy_wrote() {
        assert_eq!(
            client_address(LOOPBACK, &forwarded(&["192.0.2.1, 203.0.113.7"])),
            "203.0.113.7".parse::<IpAddr>().unwrap()
        );
        assert_eq!(
            client_address(LOOPBACK, &forwarded(&["192.0.2.1", "203.0.113.7"])),
            "203.0.113.7".parse::<IpAddr>().unwrap()
        );
    }

    #[test]
    fn ignores_forwarded_addresses_from_untrusted_peers() {
        let peer = "198.51.100.9".parse::<IpAddr>().unwrap();
        assert_eq!(client_address(peer, &forwarded(&["203.0.113.7"])), peer);
    }

    #[test]
    fn falls_back_to_the_peer_without_a_usable_forwarded_address() {
        assert_eq!(client_address(LOOPBACK, &HeaderMap::new()), LOOPBACK);
        assert_eq!(client_address(LOOPBACK, &forwarded(&["unknown"])), LOOPBACK);
        assert_eq!(
            client_address(LOOPBACK, &forwarded(&["203.0.113.7, "])),
            LOOPBACK
        );
        assert_eq!(
            client_address(LOOPBACK, &forwarded(&["203.0.113.7:443"])),
            LOOPBACK
        );
    }

    fn request_headers(values: &[(&'static str, &'static str)]) -> HeaderMap {
        let mut headers = HeaderMap::new();
        for (name, value) in values {
            headers.insert(
                HeaderName::from_static(name),
                HeaderValue::from_static(value),
            );
        }
        headers
    }

    #[test]
    fn sign_in_is_refused_when_another_site_started_it() {
        for site in ["cross-site", "same-site"] {
            assert!(!is_same_origin_request(&request_headers(&[
                ("sec-fetch-site", site),
                // Sec-Fetch-Site is authoritative when the browser sends it.
                ("origin", "https://cloud.example"),
                ("host", "cloud.example"),
            ])));
        }
        assert!(!is_same_origin_request(&request_headers(&[
            ("origin", "https://evil.example"),
            ("host", "cloud.example"),
        ])));
        assert!(!is_same_origin_request(&request_headers(&[
            ("origin", "null"),
            ("host", "cloud.example"),
        ])));
        assert!(!is_same_origin_request(&request_headers(&[(
            "origin",
            "https://cloud.example"
        )])));
    }

    #[test]
    fn sign_in_is_accepted_from_the_app_and_from_non_browser_clients() {
        assert!(is_same_origin_request(&request_headers(&[(
            "sec-fetch-site",
            "same-origin"
        )])));
        assert!(is_same_origin_request(&request_headers(&[
            ("origin", "https://Cloud.Example:8443"),
            ("host", "cloud.example:8443"),
        ])));
        assert!(is_same_origin_request(&HeaderMap::new()));
    }

    #[test]
    fn secure_session_cookies_are_bound_to_this_host() {
        for cookie in [
            session_cookie("token".to_owned(), 60, true),
            expired_session_cookie(true),
        ] {
            assert_eq!(cookie.name(), "__Host-aeralyth_session");
            // Browsers drop a `__Host-` cookie that breaks any of these.
            assert_eq!(cookie.secure(), Some(true));
            assert_eq!(cookie.path(), Some("/"));
            assert_eq!(cookie.domain(), None);
        }
        // Plain HTTP in development cannot carry the prefix.
        assert_eq!(
            session_cookie("token".to_owned(), 60, false).name(),
            "aeralyth_session"
        );
    }

    #[test]
    fn accepts_only_local_share_return_paths() {
        assert_eq!(
            safe_next_path(Some("/s/abc_123?folder=fil_456")),
            Some("/s/abc_123?folder=fil_456")
        );
        assert_eq!(safe_next_path(Some("https://example.com")), None);
        assert_eq!(safe_next_path(Some("/files")), None);
        assert_eq!(safe_next_path(Some("/s/token#fragment")), None);
        assert_eq!(safe_next_path(Some("/s/token\r\nLocation: /admin")), None);
        assert_eq!(safe_next_path(Some("/l/shr_abc")), Some("/l/shr_abc"));
        assert_eq!(safe_next_path(Some("/l/shr_abc#key")), None);
        assert_eq!(safe_next_path(Some("/l/shr_abc\nLocation: /admin")), None);
        assert_eq!(
            safe_next_path(Some(&format!("/l/{}", "a".repeat(510)))),
            None
        );
        assert_eq!(safe_next_path(Some("/lx/shr_abc")), None);
    }

    #[test]
    fn preserves_a_safe_return_path_on_login_errors() {
        assert_eq!(
            login_error_location(Some("/s/token?folder=fil_1")),
            "/login?error=invalid&next=%2Fs%2Ftoken%3Ffolder%3Dfil_1"
        );
        assert_eq!(
            login_error_location(Some("https://example.com")),
            "/login?error=invalid"
        );
    }

    #[test]
    fn encodes_every_non_unreserved_query_byte() {
        assert_eq!(
            encode_query_component("/s/a b?x=1&y=2"),
            "%2Fs%2Fa%20b%3Fx%3D1%26y%3D2"
        );
    }

    /// Signs in through the real route and returns the status and the body.
    async fn sign_in(
        state: &actix_web::web::Data<crate::state::AppState>,
        username: &str,
        password: &str,
    ) -> (u16, serde_json::Value) {
        use actix_web::FromRequest;

        let body = serde_json::json!({ "username": username, "legacyPassword": password });
        let (request, mut payload) = actix_web::test::TestRequest::post()
            .insert_header(("content-type", "application/json"))
            .set_payload(body.to_string())
            .to_http_parts();
        let payload = actix_web::web::Payload::from_request(&request, &mut payload)
            .await
            .unwrap();
        let (response, checkouts) =
            crate::db::scope_request(super::login_json(state.clone(), request, payload)).await;
        let response = response.unwrap();
        let status = response.status().as_u16();
        let body = actix_web::body::to_bytes(response.into_body())
            .await
            .unwrap();
        // One connection for the password lookup and one shared by the session
        // insert and the vault read, on both sides of the password check.
        assert!(checkouts <= 2, "{checkouts} checkouts");
        (
            status,
            serde_json::from_slice(&body).unwrap_or(serde_json::Value::Null),
        )
    }

    #[actix_web::test]
    #[ignore = "requires an initialized PostgreSQL test database"]
    async fn login_carries_the_unlock_material_of_the_signed_in_vault_only() {
        if std::env::var("AERALYTH_DATABASE_INTEGRATION_TESTS").as_deref() != Ok("1") {
            return;
        }
        let state = crate::state::database_test_state(1).await;
        let suffix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let with_vault = format!("usr_login_vault_{suffix}");
        let without_vault = format!("usr_login_plain_{suffix}");
        let password_hash = bcrypt::hash("fixture password", 4).unwrap();
        for user in [&with_vault, &without_vault] {
            state
                .db
                .execute(
                    "INSERT INTO users(id,username,password_hash,role,status) VALUES($1,$1,$2,'user','active')",
                    &[user, &password_hash],
                )
                .await
                .unwrap();
        }
        // Every value is derived from the user, so a row of another account
        // could not pass for this one.
        let bytes = |label: &str, length: usize| {
            use sha2::Digest;
            sha2::Sha256::digest(format!("{label}:{with_vault}"))
                .iter()
                .copied()
                .cycle()
                .take(length)
                .collect::<Vec<u8>>()
        };
        state
            .db
            .execute(
                "INSERT INTO user_vaults (user_id, kdf_algorithm, kdf_salt, kdf_operations,
                   kdf_memory_bytes, kdf_output_bytes, password_wrapper_id,
                   password_root_ciphertext, recovery_salt, recovery_wrapper_id,
                   recovery_root_ciphertext, identity_record_id, identity_private_ciphertext)
                 VALUES ($1, 'argon2id13', $2, 3, 268435456, 32, $3, $4, $5, $6, $7, $8, $9)",
                &[
                    &with_vault,
                    &bytes("salt", 16),
                    &bytes("password-wrapper", 16),
                    &bytes("password-root", 48),
                    &bytes("recovery-salt", 16),
                    &bytes("recovery-wrapper", 16),
                    &bytes("recovery-root", 48),
                    &bytes("identity-record", 16),
                    &bytes("identity-private", 96),
                ],
            )
            .await
            .unwrap();
        state
            .db
            .execute(
                "INSERT INTO vault_identity_keys (user_id, key_version, x25519_public_key,
                   ed25519_public_key, fingerprint_sha256) VALUES ($1, 1, $2, $3, $4)",
                &[
                    &with_vault,
                    &bytes("x25519", 32),
                    &bytes("ed25519", 32),
                    &bytes("fingerprint", 32),
                ],
            )
            .await
            .unwrap();

        let (status, login) = sign_in(&state, &with_vault, "fixture password").await;
        assert_eq!(status, 200);
        assert_eq!(login["user"]["id"], with_vault.as_str());
        let expected = super::super::vault::login_unlock_material(&state, &with_vault)
            .await
            .unwrap();
        assert_eq!(
            login["unlockMaterial"],
            serde_json::to_value(expected).unwrap()
        );
        assert_eq!(login["unlockMaterial"]["kdf"]["algorithm"], "argon2id13");
        let sessions: i64 = state
            .db
            .query_one(
                "SELECT count(*) FROM sessions WHERE user_id = $1",
                &[&with_vault],
            )
            .await
            .unwrap()
            .get(0);
        assert_eq!(sessions, 1);

        // An account without a vault signs in as before, without the field.
        let (status, login) = sign_in(&state, &without_vault, "fixture password").await;
        assert_eq!(status, 200);
        assert!(login.get("unlockMaterial").is_none(), "{login}");

        // A wrong password gets neither a session nor any vault data.
        let (status, login) = sign_in(&state, &with_vault, "wrong password").await;
        assert_eq!(status, 401);
        assert!(login.is_null(), "{login}");

        for user in [&with_vault, &without_vault] {
            state
                .db
                .execute("DELETE FROM users WHERE id = $1", &[user])
                .await
                .unwrap();
        }
    }

    #[test]
    fn login_does_not_synchronously_clean_expired_sessions() {
        let source = include_str!("auth.rs");
        let login_source = source
            .split_once("pub async fn login(")
            .expect("login handler must exist")
            .1
            .split_once("pub async fn logout(")
            .expect("logout handler must follow login")
            .0;
        assert!(
            !login_source.contains("DELETE FROM sessions"),
            "login reintroduced session cleanup"
        );
    }
}
