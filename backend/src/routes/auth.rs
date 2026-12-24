use actix_web::cookie::{Cookie, SameSite, time::Duration};
use actix_web::http::header::{HOST, HeaderMap, LOCATION, ORIGIN};
use actix_web::{HttpRequest, HttpResponse, Result, error, web};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use hmac::{Hmac, KeyInit, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::net::{IpAddr, Ipv4Addr};
use time::OffsetDateTime;

use crate::auth::{
    AuthUser, LoginName, authenticate_password, current_user, device_cookie_name,
    hash_session_token, parse_json_body, require_csrf, require_principal, session_cookie_name,
};
use crate::passwords::{DeviceId, LoginAdmission, LoginAttempt, rate_limit_address};
use crate::state::{AppState, LoadShedError};

const DEFAULT_SESSION_SECONDS: i64 = 24 * 60 * 60;
const REMEMBER_SESSION_SECONDS: i64 = 30 * 24 * 60 * 60;
const DEVICE_COOKIE_SECONDS: i64 = 180 * 24 * 60 * 60;
const AUTH_JSON_LIMIT: usize = 4 * 1024;
/// Percent-encoding makes a form up to three times as long as its fields.
const LOGIN_FORM_LIMIT: usize = 3 * AUTH_JSON_LIMIT;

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
    user: Option<AuthUser>,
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

/// What `info` answers for every name. Names without an active account and
/// accounts that still have an old raw password look like any other: they get a
/// synthetic salt, and a credential derived from it is a wrong password.
const ANNOUNCED_AUTH_VERSION: i16 = 1;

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
    user: AuthUser,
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
    let Some(username) = LoginName::parse(&query.username) else {
        return Ok(HttpResponse::BadRequest().body("username is invalid"));
    };
    let row = state
        .db
        .query_opt_idempotent(
            "
                SELECT auth_kdf_salt
                FROM users
                WHERE lower(username) = lower($1)
                  AND (
                    username = $1
                    OR octet_length(username || $1) = char_length(username || $1)
                  )
                  AND status = 'active'
                LIMIT 1
            ",
            &[&username.as_str()],
        )
        .await
        .map_err(crate::db::http_error)?;
    state.db.release_request_connection().await;
    let synthetic_salt = synthetic_auth_salt(&state.config.share_link_secret, &username);
    let salt = row
        .and_then(|row| row.get::<_, Option<Vec<u8>>>("auth_kdf_salt"))
        .unwrap_or(synthetic_salt);
    Ok(HttpResponse::Ok().json(AuthInfoResponse {
        auth_version: ANNOUNCED_AUTH_VERSION,
        salt: URL_SAFE_NO_PAD.encode(salt),
    }))
}

/// Bounds the form of `login`, which anyone may send.
pub fn login_form_config() -> web::FormConfig {
    web::FormConfig::default()
        .limit(LOGIN_FORM_LIMIT)
        .error_handler(|_, _| crate::malformed_request())
}

pub async fn login(
    state: web::Data<AppState>,
    request: HttpRequest,
    form: web::Form<LoginForm>,
) -> Result<HttpResponse> {
    require_same_origin_login(&request)?;
    let username = LoginName::parse(&form.username).filter(|_| !form.password.is_empty());
    let Some(username) = username else {
        return Ok(redirect(login_error_location(form.next.as_deref())));
    };

    let login = verify_login(&state, &request, &username, &form.password, None).await?;

    let Some(login) = login else {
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

    create_session(&state, &login, &token_hash, &csrf_token, session_seconds).await?;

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
        .cookie(login.device_cookie)
        .finish())
}

pub async fn login_json(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Payload,
) -> Result<HttpResponse> {
    require_same_origin_login(&request)?;
    let body = parse_json_body::<JsonLoginRequest>(&request, body, AUTH_JSON_LIMIT).await?;
    let legacy_password = body.legacy_password.as_deref().unwrap_or("");
    let credential = body
        .credential
        .as_deref()
        .filter(|value| valid_credential(value));
    let username = LoginName::parse(&body.username)
        .filter(|_| !legacy_password.is_empty() || credential.is_some());
    let Some(username) = username else {
        return Ok(HttpResponse::Unauthorized().body("invalid username or password"));
    };
    let login = verify_login(&state, &request, &username, legacy_password, credential).await?;
    let Some(login) = login else {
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
        if login.user.vault_configured && login.user.e2ee_mode != "off" {
            super::vault::login_unlock_material(&state, &login.user.id).await
        } else {
            None
        }
    };
    // Creating the session proves the request's connection first; the read
    // waits for that and then uses the same connection.
    let (session, unlock_material) = tokio::join!(
        create_session(&state, &login, &token_hash, &csrf_token, session_seconds),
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
        .cookie(login.device_cookie)
        .json(JsonLoginResponse {
            user: login.user,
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

/// A sign-in whose password was right.
struct VerifiedLogin {
    user: AuthUser,
    source_hash: [u8; 32],
    device_cookie: Cookie<'static>,
}

/// Checks a password within the attempt budgets. `None` is a wrong one.
async fn verify_login(
    state: &AppState,
    request: &HttpRequest,
    username: &LoginName,
    legacy_password: &str,
    credential: Option<&str>,
) -> Result<Option<VerifiedLogin>> {
    let secret = &state.config.share_link_secret;
    let secure = state.config.cookie_secure;
    let now = OffsetDateTime::now_utc().unix_timestamp();
    let address = login_client_address(request);
    let source_hash = login_source_hash(secret, username, address);
    let device = request
        .cookie(device_cookie_name(secure))
        .and_then(|cookie| verify_device_token(secret, username, cookie.value(), now));

    let attempt =
        admit_login_attempt(state, address, username, device.as_ref(), &source_hash).await?;
    let user = authenticate_password(state, username, legacy_password, credential).await;
    if !matches!(user, Ok(None)) {
        attempt.give_back();
    }
    let Some(user) = user? else {
        return Ok(None);
    };

    // A browser keeps its id, so signing in again never adds to its attempts.
    let device = match device {
        Some(device) => device,
        None => create_device_id()?,
    };
    let token = device_token(secret, username, &device, now + DEVICE_COOKIE_SECONDS);
    Ok(Some(VerifiedLogin {
        user,
        source_hash,
        device_cookie: host_cookie(
            device_cookie_name(secure),
            token,
            DEVICE_COOKIE_SECONDS,
            secure,
        ),
    }))
}

async fn admit_login_attempt(
    state: &AppState,
    address: IpAddr,
    username: &LoginName,
    device: Option<&DeviceId>,
    source_hash: &[u8; 32],
) -> Result<LoginAttempt> {
    match state
        .login_rate_limiter
        .admit(address, username.as_str(), device)
    {
        LoginAdmission::Allowed(attempt) => Ok(attempt),
        LoginAdmission::KnownSourceOnly(attempt)
            if has_session_from_source(state, source_hash).await? =>
        {
            Ok(attempt)
        }
        LoginAdmission::KnownSourceOnly(_) | LoginAdmission::Refused => {
            Err(LoadShedError::too_many_requests("login rate limit exceeded").into())
        }
    }
}

/// Whether this source signed in to the account before, for clients that do
/// not keep cookies. An expired session still counts until it is cleaned up.
async fn has_session_from_source(state: &AppState, source_hash: &[u8; 32]) -> Result<bool> {
    let row = state
        .db
        .query_one_idempotent(
            "SELECT EXISTS (SELECT 1 FROM sessions WHERE source_hash = $1) AS known",
            &[&source_hash.as_slice()],
        )
        .await
        .map_err(crate::db::http_error)?;
    Ok(row.get("known"))
}

/// The key under which requests without a session share out a budget: one IPv4
/// address or one IPv6 /64.
pub(super) fn anonymous_client(request: &HttpRequest) -> String {
    rate_limit_address(login_client_address(request)).to_string()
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
    login: &VerifiedLogin,
    token_hash: &[u8; 32],
    csrf_token: &str,
    seconds: i64,
) -> Result<()> {
    state
        .db
        .execute_idempotent(
            "
                INSERT INTO sessions (
                  id, user_id, token_hash, csrf_token, expires_at, source_hash
                )
                VALUES (
                  gen_random_uuid()::text,
                  $1,
                  $2,
                  $3,
                  now() + ($4::bigint * interval '1 second'),
                  $5
                )
                ON CONFLICT (token_hash) DO NOTHING
            ",
            &[
                &login.user.id,
                &token_hash.as_slice(),
                &csrf_token,
                &seconds,
                &login.source_hash.as_slice(),
            ],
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

fn create_device_id() -> Result<DeviceId> {
    let mut device = DeviceId::default();
    getrandom::fill(&mut device).map_err(error::ErrorInternalServerError)?;
    Ok(device)
}

/// A MAC under the server's secret. Each label is used for one purpose only and
/// is followed by a fixed layout.
fn labeled_mac(secret: &str, label: &[u8]) -> Hmac<Sha256> {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes())
        .expect("the configured secret is a valid key");
    mac.update(label);
    mac
}

fn synthetic_auth_salt(secret: &str, username: &LoginName) -> Vec<u8> {
    let mut mac = labeled_mac(secret, b"aeralyth/auth-info-salt/v1/");
    mac.update(username.as_str().as_bytes());
    mac.finalize().into_bytes()[..16].to_vec()
}

/// Recognizes a source without storing its address. The account is part of it,
/// so equal hashes never show that two accounts share an address.
fn login_source_hash(secret: &str, username: &LoginName, address: IpAddr) -> [u8; 32] {
    let address = match rate_limit_address(address) {
        IpAddr::V4(address) => address.to_ipv6_mapped(),
        IpAddr::V6(address) => address,
    };
    let mut mac = labeled_mac(secret, b"aeralyth/login-source/v1/");
    mac.update(&address.octets());
    mac.update(username.as_str().as_bytes());
    mac.finalize().into_bytes().into()
}

fn device_token_mac(
    secret: &str,
    username: &LoginName,
    device: &DeviceId,
    expires_at: i64,
) -> Hmac<Sha256> {
    let mut mac = labeled_mac(secret, b"aeralyth/login-device/v1/");
    mac.update(&expires_at.to_be_bytes());
    mac.update(device);
    mac.update(username.as_str().as_bytes());
    mac
}

/// The device cookie: expiry, device id and MAC. The account is only in the
/// MAC, so the cookie does not say whose device it is.
fn device_token(secret: &str, username: &LoginName, device: &DeviceId, expires_at: i64) -> String {
    let mac = device_token_mac(secret, username, device, expires_at).finalize();
    let mut token = Vec::with_capacity(56);
    token.extend_from_slice(&expires_at.to_be_bytes());
    token.extend_from_slice(device);
    token.extend_from_slice(&mac.into_bytes());
    URL_SAFE_NO_PAD.encode(token)
}

/// The id of a device that signed in to exactly this account before.
fn verify_device_token(
    secret: &str,
    username: &LoginName,
    token: &str,
    now: i64,
) -> Option<DeviceId> {
    let token: [u8; 56] = URL_SAFE_NO_PAD.decode(token).ok()?.try_into().ok()?;
    let (expires_at, token) = token.split_first_chunk::<8>()?;
    let (device, mac) = token.split_first_chunk::<16>()?;
    let expires_at = i64::from_be_bytes(*expires_at);
    device_token_mac(secret, username, device, expires_at)
        .verify_slice(mac)
        .ok()?;
    (now < expires_at).then_some(*device)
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
    host_cookie(session_cookie_name(secure), value, max_age_seconds, secure)
}

fn host_cookie(
    name: &'static str,
    value: String,
    max_age_seconds: i64,
    secure: bool,
) -> Cookie<'static> {
    Cookie::build(name, value)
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
        DEVICE_COOKIE_SECONDS, client_address, device_token, encode_query_component,
        expired_session_cookie, host_cookie, is_same_origin_request, login_error_location,
        login_source_hash, safe_next_path, session_cookie, synthetic_auth_salt,
        verify_device_token,
    };
    use crate::auth::{DEVICE_COOKIE, LoginName, SESSION_COOKIE, device_cookie_name};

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

    fn name(submitted: &str) -> LoginName {
        LoginName::parse(submitted).unwrap()
    }

    #[test]
    fn device_tokens_hold_for_one_account_until_they_expire() {
        let device = [9_u8; 16];
        let token = device_token("secret", &name("Alice"), &device, 1_000);
        assert_eq!(
            verify_device_token("secret", &name("alice "), &token, 999),
            Some(device)
        );
        for (secret, account, now) in [
            ("secret", "alice", 1_000),
            ("secret", "alice2", 999),
            ("other secret", "alice", 999),
        ] {
            assert_eq!(
                verify_device_token(secret, &name(account), &token, now),
                None
            );
        }

        // Neither the expiry nor the id nor the MAC can be changed.
        use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
        let bytes = URL_SAFE_NO_PAD.decode(&token).unwrap();
        for index in 0..bytes.len() {
            let mut changed = bytes.clone();
            changed[index] ^= 1;
            let changed = URL_SAFE_NO_PAD.encode(changed);
            assert_eq!(
                verify_device_token("secret", &name("alice"), &changed, 0),
                None
            );
        }
        for malformed in ["", "!", &token[1..], &format!("{token}AAAA")] {
            assert_eq!(
                verify_device_token("secret", &name("alice"), malformed, 0),
                None
            );
        }
    }

    #[test]
    fn device_cookies_follow_the_rules_of_the_session_cookie() {
        let cookie = |secure| {
            host_cookie(
                device_cookie_name(secure),
                "token".to_owned(),
                DEVICE_COOKIE_SECONDS,
                secure,
            )
        };
        assert_eq!(
            cookie(true).to_string(),
            "__Host-aeralyth_device=token; HttpOnly; SameSite=Lax; Secure; Path=/; \
             Max-Age=15552000"
        );
        assert_eq!(cookie(false).name(), "aeralyth_device");
        assert_eq!(cookie(false).secure(), Some(false));
    }

    #[test]
    fn source_hashes_name_a_network_and_an_account_but_no_address() {
        let hash = |account: &str, address: &str| {
            login_source_hash("secret", &name(account), address.parse().unwrap())
        };
        let home = hash("alice", "2001:db8:1:2::3");
        assert_eq!(home, hash("ALICE", "2001:db8:1:2:ffff::4"));
        assert_ne!(home, hash("alice", "2001:db8:1:3::3"));
        // Two accounts behind one address cannot be linked to each other.
        assert_ne!(home, hash("bob", "2001:db8:1:2::3"));
        assert_ne!(
            home,
            login_source_hash(
                "other secret",
                &name("alice"),
                "2001:db8:1:2::3".parse().unwrap()
            )
        );
        assert_eq!(
            hash("alice", "::ffff:198.51.100.4"),
            hash("alice", "198.51.100.4")
        );
        assert_ne!(hash("alice", "198.51.100.5"), hash("alice", "198.51.100.4"));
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

    /// Requests through the real routes, as `address` with `cookies`.
    macro_rules! send {
        ($app:expr, $request:expr, $address:expr, $cookies:expr) => {{
            let mut request =
                $request.peer_addr(std::net::SocketAddr::new($address.parse().unwrap(), 40_000));
            let cookies: Vec<&str> = $cookies;
            if !cookies.is_empty() {
                request = request.insert_header(("cookie", cookies.join("; ")));
            }
            let response = actix_web::test::call_service(&$app, request.to_request()).await;
            let status = response.status().as_u16();
            let headers = response.headers().clone();
            let body = actix_web::test::read_body(response).await;
            (status, headers, body)
        }};
    }

    fn json_login(username: &str, secret: (&str, &str)) -> actix_web::test::TestRequest {
        actix_web::test::TestRequest::post()
            .uri("/api/auth/login-json")
            .set_json(serde_json::json!({ "username": username, secret.0: secret.1 }))
    }

    fn form_login(username: &str, password: &str) -> actix_web::test::TestRequest {
        actix_web::test::TestRequest::post()
            .uri("/api/auth/login")
            .set_form([("username", username), ("password", password)])
    }

    fn set_cookies(headers: &HeaderMap) -> Vec<(String, String)> {
        headers
            .get_all("set-cookie")
            .map(|value| {
                let (pair, _) = value.to_str().unwrap().split_once(';').unwrap();
                let (name, value) = pair.split_once('=').unwrap();
                (name.to_owned(), value.to_owned())
            })
            .collect()
    }

    /// Username, password hash, status, authentication version and salt.
    type UserFixture<'a> = (&'a str, &'a str, &'a str, i16, Option<&'a [u8]>);

    /// Inserts accounts, in place of those a failed run left behind.
    async fn reset_users(state: &crate::state::AppState, users: &[UserFixture<'_>]) {
        for (username, password_hash, status, auth_version, salt) in users {
            state
                .db
                .execute("DELETE FROM users WHERE username = $1", &[username])
                .await
                .unwrap();
            state
                .db
                .execute(
                    "INSERT INTO users (id, username, password_hash, role, status,
                       auth_version, auth_kdf_salt)
                     VALUES (gen_random_uuid()::text, $1, $2, 'user', $3, $4, $5)",
                    &[username, password_hash, status, auth_version, salt],
                )
                .await
                .unwrap();
        }
    }

    async fn remove_users(state: &crate::state::AppState, usernames: &[&str]) {
        for username in usernames {
            state
                .db
                .execute("DELETE FROM users WHERE username = $1", &[username])
                .await
                .unwrap();
        }
    }

    fn header_names(headers: &HeaderMap) -> Vec<String> {
        let mut names = headers
            .iter()
            .map(|(name, value)| format!("{name}: {}", value.to_str().unwrap()))
            .collect::<Vec<_>>();
        names.sort();
        names
    }

    #[actix_web::test]
    #[ignore = "requires an initialized PostgreSQL test database"]
    async fn info_and_wrong_passwords_answer_alike_for_every_name() {
        if std::env::var("AERALYTH_DATABASE_INTEGRATION_TESTS").as_deref() != Ok("1") {
            return;
        }
        use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};

        let state = crate::state::database_test_state(1).await;
        let app = actix_web::test::init_service(
            actix_web::App::new()
                .app_data(state.clone())
                .configure(crate::routes::configure),
        )
        .await;
        let credential = URL_SAFE_NO_PAD.encode([3_u8; 32]);
        let wrong = URL_SAFE_NO_PAD.encode([4_u8; 32]);
        let credential_hash = bcrypt::hash(&credential, 4).unwrap();
        let old_hash = bcrypt::hash("old password", 4).unwrap();
        // `kim` could be typed with the Kelvin sign, which lower() folds to k.
        let old_spelling = "J\u{f6}rg info";
        let salt: &[u8] = &[1; 16];
        let old_salt: &[u8] = &[2; 16];
        reset_users(
            &state,
            &[
                ("info.kim", &credential_hash, "active", 1, Some(salt)),
                ("info.old", &old_hash, "active", 0, None),
                ("info.disabled", &credential_hash, "disabled", 1, Some(salt)),
                (old_spelling, &credential_hash, "active", 1, Some(old_salt)),
            ],
        )
        .await;

        let secret = &state.config.share_link_secret;
        let synthetic = |submitted: &str| synthetic_auth_salt(secret, &name(submitted));
        let mut answers = Vec::new();
        for (submitted, expected_salt) in [
            ("info.kim", salt.to_vec()),
            (" Info.KIM ", salt.to_vec()),
            ("info.\u{212a}im", synthetic("info.\u{212a}im")),
            ("info.k\u{130}m", synthetic("info.k\u{130}m")),
            ("info.nobody", synthetic("info.nobody")),
            ("INFO.nobody", synthetic("info.nobody")),
            ("info.old", synthetic("info.old")),
            ("info.disabled", synthetic("info.disabled")),
            (old_spelling, old_salt.to_vec()),
            ("j\u{f6}rg info", synthetic("j\u{f6}rg info")),
        ] {
            let query = super::encode_query_component(submitted);
            let request = actix_web::test::TestRequest::get()
                .uri(&format!("/api/auth/info?username={query}"));
            let (status, headers, body) = send!(app, request, "192.0.2.1", vec![]);
            assert_eq!(status, 200);
            assert_eq!(
                serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
                serde_json::json!({
                    "authVersion": 1,
                    "salt": URL_SAFE_NO_PAD.encode(expected_salt),
                }),
                "{submitted}"
            );
            answers.push((header_names(&headers), body.len()));
        }
        answers.dedup();
        assert_eq!(answers.len(), 1, "{answers:?}");
        for unusable in ["", "%20", "ali%00ce", &"a".repeat(129)] {
            let request = actix_web::test::TestRequest::get()
                .uri(&format!("/api/auth/info?username={unusable}"));
            assert_eq!(send!(app, request, "192.0.2.1", vec![]).0, 400);
        }

        // A credential for an account with an old password is a wrong password,
        // even when it is right for that password.
        let mut refusals = Vec::new();
        for (index, (username, credential)) in [
            ("info.kim", &wrong),
            ("info.nobody", &credential),
            ("info.old", &credential),
            ("info.disabled", &credential),
            ("info.\u{212a}im", &credential),
            ("info.k\u{130}m", &credential),
            ("j\u{f6}rg info", &credential),
            ("ali\0ce", &credential),
            (&"a".repeat(30_000), &credential),
        ]
        .into_iter()
        .enumerate()
        {
            let login = json_login(username, ("credential", credential));
            let (status, headers, body) =
                send!(app, login, format!("192.0.2.{}", index + 10), vec![]);
            if username.len() > 4_096 {
                assert_eq!(status, 413);
                continue;
            }
            refusals.push((status, header_names(&headers), body));
        }
        refusals.dedup();
        assert_eq!(refusals.len(), 1, "{refusals:?}");
        assert_eq!(refusals[0].0, 401);

        // A refused raw password takes the same time for every name.
        for (index, username) in ["info.kim", "info.nobody", "info.old"].iter().enumerate() {
            let login = json_login(username, ("legacyPassword", "not the password"));
            let started = std::time::Instant::now();
            let (status, _, _) = send!(app, login, format!("192.0.2.{}", index + 30), vec![]);
            assert_eq!(status, 401, "{username}");
            assert!(started.elapsed() >= crate::passwords::RAW_PASSWORD_REFUSAL_TIME);
        }

        for (username, secret) in [
            ("INFO.kim", ("credential", credential.as_str())),
            ("info.old", ("legacyPassword", "old password")),
            (old_spelling, ("credential", credential.as_str())),
        ] {
            let login = json_login(username, secret);
            assert_eq!(send!(app, login, "192.0.2.90", vec![]).0, 200, "{username}");
        }

        remove_users(
            &state,
            &["info.kim", "info.old", "info.disabled", old_spelling],
        )
        .await;
    }

    #[actix_web::test]
    #[ignore = "requires an initialized PostgreSQL test database"]
    async fn strangers_cannot_use_up_the_sign_in_attempts_of_the_owner() {
        if std::env::var("AERALYTH_DATABASE_INTEGRATION_TESTS").as_deref() != Ok("1") {
            return;
        }
        let state = crate::state::database_test_state(2).await;
        let app = actix_web::test::init_service(
            actix_web::App::new()
                .app_data(state.clone())
                .configure(crate::routes::configure),
        )
        .await;
        let password_hash = bcrypt::hash("right password", 4).unwrap();
        reset_users(
            &state,
            &[
                ("lockout.owner", &password_hash, "active", 0, None),
                ("lockout.other", &password_hash, "active", 0, None),
            ],
        )
        .await;
        let right = ("legacyPassword", "right password");
        let wrong = ("legacyPassword", "wrong password");

        // The owner signed in from home, as a browser and as a program that
        // keeps no cookies. The other account has a device cookie as well.
        let home = "198.51.100.1";
        let (status, headers, _) = send!(app, json_login("Lockout.Owner", right), home, vec![]);
        assert_eq!(status, 200);
        let cookies = set_cookies(&headers);
        assert_eq!(
            cookies
                .iter()
                .map(|(name, _)| name.as_str())
                .collect::<Vec<_>>(),
            [SESSION_COOKIE, DEVICE_COOKIE],
            "clients that read one cookie expect the session first"
        );
        let session = format!("{SESSION_COOKIE}={}", cookies[0].1);
        let device = format!("{DEVICE_COOKIE}={}", cookies[1].1);
        let (status, headers, _) = send!(
            app,
            form_login("lockout.other", "right password"),
            "198.51.100.2",
            vec![]
        );
        assert_eq!(status, 303);
        let foreign_device = format!("{DEVICE_COOKIE}={}", set_cookies(&headers)[1].1);
        let stored = state
            .db
            .query_one(
                "SELECT source_hash FROM sessions
                 INNER JOIN users ON users.id = sessions.user_id
                 WHERE username = 'lockout.owner'",
                &[],
            )
            .await
            .unwrap()
            .get::<_, Vec<u8>>("source_hash");
        assert_eq!(
            stored,
            login_source_hash(
                &state.config.share_link_secret,
                &name("lockout.owner"),
                home.parse().unwrap()
            )
        );

        // A hundred wrong passwords, from ten networks with ten attempts each.
        for network in 1..=10 {
            for attempt in 0..10 {
                let address = format!("203.0.113.{network}");
                let status = if attempt % 2 == 0 {
                    send!(app, json_login("lockout.owner", wrong), address, vec![]).0
                } else {
                    let (status, headers, _) = send!(
                        app,
                        form_login("lockout.owner", "wrong password"),
                        address,
                        vec![]
                    );
                    assert_eq!(headers.get("location").unwrap(), "/login?error=invalid");
                    if status == 303 { 401 } else { status }
                };
                assert_eq!(status, 401);
            }
        }

        // The account takes no more guesses from anywhere, right or wrong.
        for (cookies, address) in [
            (vec![], "203.0.113.50"),
            (vec![foreign_device.as_str()], "203.0.113.51"),
            // The address belongs to a session, but of the other account.
            (vec![], "198.51.100.2"),
        ] {
            for request in [
                json_login("lockout.owner", right),
                form_login("lockout.owner", "right password"),
            ] {
                assert_eq!(send!(app, request, address, cookies.clone()).0, 429);
            }
        }
        // Other accounts are not affected.
        let other = json_login("lockout.other", right);
        assert_eq!(send!(app, other, "203.0.113.52", vec![]).0, 200);

        // The owner gets in: at home without a cookie, elsewhere with it.
        let at_home = json_login("lockout.owner", right);
        assert_eq!(send!(app, at_home, home, vec![]).0, 200);
        let at_home = form_login("lockout.owner", "right password");
        assert_eq!(send!(app, at_home, home, vec![]).0, 303);
        let roaming = form_login("lockout.owner", "right password");
        let (status, headers, _) = send!(app, roaming, "203.0.113.60", vec![device.as_str()]);
        assert_eq!(status, 303);
        assert_eq!(headers.get("location").unwrap(), "/files");

        // Signing in again renews the cookie and keeps the device's id, so it
        // has ten attempts and not ten per sign-in.
        let secret = &state.config.share_link_secret;
        let device_id = |token: &str| {
            let now = time::OffsetDateTime::now_utc().unix_timestamp();
            verify_device_token(secret, &name("lockout.owner"), token, now).unwrap()
        };
        let renewed = set_cookies(&headers)[1].1.clone();
        assert_eq!(device_id(&renewed), device_id(&cookies[1].1));
        let renewed = format!("{DEVICE_COOKIE}={renewed}");
        for attempt in 2..=11 {
            let guess = json_login("lockout.owner", wrong);
            let address = format!("203.0.113.{}", 100 + attempt);
            let status = send!(app, guess, address, vec![renewed.as_str()]).0;
            assert_eq!(status, if attempt <= 10 { 401 } else { 429 });
        }

        // Signing out ends the session and leaves the device known.
        let csrf: String = state
            .db
            .query_one(
                "SELECT csrf_token FROM sessions WHERE token_hash = $1",
                &[&crate::auth::hash_session_token(&cookies[0].1).as_slice()],
            )
            .await
            .unwrap()
            .get(0);
        let logout = actix_web::test::TestRequest::post()
            .uri("/api/auth/logout")
            .set_form([("csrf_token", csrf.as_str())]);
        let (status, headers, _) =
            send!(app, logout, home, vec![session.as_str(), device.as_str()]);
        assert_eq!(status, 303);
        assert_eq!(
            set_cookies(&headers),
            [(SESSION_COOKIE.to_owned(), String::new())]
        );

        remove_users(&state, &["lockout.owner", "lockout.other"]).await;
    }

    #[actix_web::test]
    #[ignore = "requires an initialized PostgreSQL test database"]
    async fn the_sign_in_form_has_a_small_body() {
        if std::env::var("AERALYTH_DATABASE_INTEGRATION_TESTS").as_deref() != Ok("1") {
            return;
        }
        let state = crate::state::database_test_state(1).await;
        let app = actix_web::test::init_service(
            actix_web::App::new()
                .app_data(state.clone())
                .configure(crate::routes::configure),
        )
        .await;

        let location = |headers: &HeaderMap| headers.get("location").cloned();
        // A password as long as the JSON route takes still fits.
        let long_password = "\u{f6}".repeat(2_000);
        let login = form_login("form.nobody", &long_password);
        let (status, headers, _) = send!(app, login, "192.0.2.1", vec![]);
        assert_eq!(status, 303);
        assert_eq!(location(&headers).unwrap(), "/login?error=invalid");
        let login = form_login("form.nobody", &"a".repeat(13_000));
        assert_eq!(send!(app, login, "192.0.2.1", vec![]).0, 400);

        // Names that no account can have are wrong without a try.
        for username in ["", " ", "form\0nobody", &"a".repeat(129)] {
            for _ in 0..11 {
                let login = form_login(username, "password");
                let (status, headers, _) = send!(app, login, "192.0.2.2", vec![]);
                assert_eq!(status, 303);
                assert_eq!(location(&headers).unwrap(), "/login?error=invalid");
            }
        }
        // Other methods get the answer they get on the JSON route.
        let get =
            |route: &str| actix_web::test::TestRequest::get().uri(&format!("/api/auth/{route}"));
        let (status, headers, _) = send!(app, get("login"), "192.0.2.2", vec![]);
        let (json_status, json_headers, _) = send!(app, get("login-json"), "192.0.2.2", vec![]);
        assert_eq!(
            (status, headers.get("allow")),
            (json_status, json_headers.get("allow"))
        );
        assert_eq!(status, 405);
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
