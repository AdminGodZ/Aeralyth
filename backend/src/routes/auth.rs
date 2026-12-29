use actix_web::cookie::{Cookie, SameSite, time::Duration};
use actix_web::http::header::{CLEAR_SITE_DATA, HOST, HeaderMap, LOCATION, ORIGIN, USER_AGENT};
use actix_web::{HttpRequest, HttpResponse, HttpResponseBuilder, Result, error, web};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use hmac::{Hmac, KeyInit, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use std::net::{IpAddr, Ipv4Addr};
use time::OffsetDateTime;

use crate::auth::{
    AuthUser, ControlForm, LoginName, SessionPrincipal, authenticate_password, current_user,
    device_cookie_name, hash_session_token, parse_json_body, request_cookie,
    request_session_cookie, require_csrf, require_header_csrf, require_principal,
    session_cookie_name,
};
use crate::credentials::{NewCredential, PasswordProof};
use crate::passwords::{
    DeviceId, LoginAdmission, LoginAttempt, PasswordError, rate_limit_address, widest_network,
};
use crate::state::{AppState, LoadShedError};

use super::sessions::device_name;

const DEFAULT_SESSION_SECONDS: i64 = 24 * 60 * 60;
const REMEMBER_SESSION_SECONDS: i64 = 30 * 24 * 60 * 60;
const DEVICE_COOKIE_SECONDS: i64 = 180 * 24 * 60 * 60;
const AUTH_JSON_LIMIT: usize = 4 * 1024;
const MAX_RETURN_PATH_BYTES: usize = 512;

/// Opens a session for an account whose password is still the one that was just
/// checked, and ends the one the same browser had before.
///
/// The lock on the account puts this in order with a password change. One that
/// is under way finishes first, and then the hash no longer matches. One that
/// comes later finds this session among those it ends.
pub(super) const CREATE_SESSION_QUERY: &str = "
    WITH account AS MATERIALIZED (
      SELECT id
      FROM users
      WHERE id = $1
        AND password_hash = $2
        AND status = 'active'
      FOR SHARE
    ), created AS (
      INSERT INTO sessions (
        id, user_id, token_hash, csrf_token, expires_at, source_hash, device, last_used_at
      )
      SELECT gen_random_uuid()::text, account.id, $3, $4,
             now() + ($5::bigint * interval '1 second'), $6, $7, now()
      FROM account
      ON CONFLICT (token_hash) DO NOTHING
    ), replaced AS (
      DELETE FROM sessions
      WHERE token_hash = $8
        AND EXISTS (SELECT 1 FROM account)
    )
    SELECT EXISTS (SELECT 1 FROM account) AS created
";

/// The salt is the one of the vault, if there is one, so that one calculation
/// serves both. A vault that got another password meanwhile has another salt,
/// and then the next sign-in does this.
const STORE_SECOND_CREDENTIAL_QUERY: &str = "
    UPDATE users
    SET password_hash = $3, auth_version = 2, password_salt = $4
    WHERE id = $1
      AND password_hash = $2
      AND auth_version = 1
      AND status = 'active'
      AND NOT EXISTS (
        SELECT 1 FROM user_vaults WHERE user_id = users.id AND kdf_salt <> $4
      )
";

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

/// What a browser needs to derive the credential for a name.
///
/// While any account still has version 1, every name gets that version and the
/// salts for both, whatever its account has. Names without an account and
/// accounts that still have an old raw password look like any other: they get
/// synthetic salts, and a credential derived from one is a wrong password. A
/// disabled account keeps its salts, so that nobody sees it being disabled.
const AUTH_INFO_QUERY: &str = "
    SELECT EXISTS (
             SELECT 1 FROM users WHERE auth_version = 1 AND status = 'active'
           ) AS first_version_in_use,
           account.auth_kdf_salt,
           COALESCE(
             account.password_salt,
             (SELECT kdf_salt FROM user_vaults WHERE user_id = account.id)
           ) AS password_salt
    FROM (VALUES (TRUE)) AS always
    LEFT JOIN LATERAL (
      SELECT id, auth_kdf_salt, password_salt
      FROM users
      WHERE lower(username) = lower($1)
        AND (
          username = $1
          OR octet_length(username || $1) = char_length(username || $1)
        )
      LIMIT 1
    ) AS account ON TRUE
";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AuthInfoResponse {
    auth_version: i16,
    /// The salt for that version.
    salt: String,
    /// The one for version 2, while the answer says 1.
    #[serde(skip_serializing_if = "Option::is_none")]
    password_salt: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JsonLoginRequest {
    username: String,
    credential: Option<String>,
    password_credential: Option<String>,
    /// The salt `password_credential` was derived with.
    password_salt: Option<String>,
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
    auth_version: Option<i16>,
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
        .query_one_idempotent(AUTH_INFO_QUERY, &[&username.as_str()])
        .await
        .map_err(crate::db::http_error)?;
    state.db.release_request_connection().await;
    let salt = |column: &str, label: &[u8]| {
        let synthetic = synthetic_salt(state.config.share_link_secret.as_bytes(), label, &username);
        let stored = row.get::<_, Option<Vec<u8>>>(column);
        URL_SAFE_NO_PAD.encode(stored.unwrap_or(synthetic))
    };
    let first_salt = salt("auth_kdf_salt", FIRST_SALT_LABEL);
    let password_salt = salt("password_salt", PASSWORD_SALT_LABEL);
    let info = if row.get("first_version_in_use") {
        AuthInfoResponse {
            auth_version: 1,
            salt: first_salt,
            password_salt: Some(password_salt),
        }
    } else {
        AuthInfoResponse {
            auth_version: 2,
            salt: password_salt,
            password_salt: None,
        }
    };
    Ok(HttpResponse::Ok().json(info))
}

pub async fn login(
    state: web::Data<AppState>,
    request: HttpRequest,
    form: ControlForm<LoginForm>,
) -> Result<HttpResponse> {
    require_same_origin_login(&request)?;
    let refused = || Ok(redirect(login_error_location(form.next.as_deref())));
    let username = LoginName::parse(&form.username).filter(|_| !form.password.is_empty());
    let Some(username) = username else {
        return refused();
    };
    let proof = PasswordProof::raw(&form.password);
    let Some(login) = verify_login(&state, &request, &username, &proof).await? else {
        return refused();
    };
    let session = NewSession::generate(form.remember.is_some())?;
    if !create_session(&state, &request, &login, &session).await? {
        return refused();
    }

    let location = safe_next_path(form.next.as_deref())
        .unwrap_or("/files")
        .to_owned();

    Ok(HttpResponse::SeeOther()
        .insert_header((LOCATION, location))
        .cookie(session.cookie(state.config.cookie_secure))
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
    let proof = PasswordProof::new(
        body.legacy_password,
        body.credential,
        body.password_credential.clone(),
    )
    .unwrap_or_default();
    let refused = || {
        Ok(if proof.knows_only_the_first_version() {
            HttpResponse::Conflict().body(
                "Invalid username or password. If they are right, reload this page \
                 (or update the MCP server) and try again.",
            )
        } else {
            HttpResponse::Unauthorized().body("invalid username or password")
        })
    };
    let username = LoginName::parse(&body.username).filter(|_| !proof.is_empty());
    let Some(username) = username else {
        return refused();
    };
    let second_credential = body
        .password_credential
        .zip(body.password_salt)
        .and_then(|(credential, salt)| NewCredential::new(credential, &salt, Some(2)).ok());
    let session = NewSession::generate(body.remember.unwrap_or(false))?;

    // If the stored password changes between the check and the session, another
    // sign-in may just have moved the account to the next version, so the
    // password is checked once more against what is stored now.
    for _ in 0..2 {
        let Some(login) = verify_login(&state, &request, &username, &proof).await? else {
            return refused();
        };
        let material = async {
            if login.user.vault_configured {
                super::vault::login_unlock_material(&state, &login.user.id).await
            } else {
                None
            }
        };
        let upgrade = second_credential
            .as_ref()
            .filter(|_| login.auth_version == 1 && state.sign_in_version == 2);
        // Creating the session proves the request's connection first; the read
        // waits for that and then uses the same connection.
        let (created, unlock_material, upgraded_hash) = tokio::join!(
            create_session(&state, &request, &login, &session),
            material,
            async { state.passwords.hash(&upgrade?.credential).await.ok() },
        );
        if !created? {
            continue;
        }
        if let Some((upgrade, hash)) = upgrade.zip(upgraded_hash) {
            store_second_credential(&state, &login, upgrade, &hash).await;
        }
        let next = safe_next_path(body.next.as_deref())
            .unwrap_or("/files")
            .to_owned();
        return Ok(HttpResponse::Ok()
            .cookie(session.cookie(state.config.cookie_secure))
            .cookie(login.device_cookie)
            .json(JsonLoginResponse {
                user: login.user,
                csrf_token: session.csrf_token,
                next,
                unlock_material,
            }));
    }
    refused()
}

/// Moves an account that was just signed in to over to version 2. The password
/// stays the same, so its sessions stay too. If this does not work, the next
/// sign-in tries again.
async fn store_second_credential(
    state: &AppState,
    login: &VerifiedLogin,
    upgrade: &NewCredential,
    hash: &str,
) {
    let stored = state
        .db
        .execute(
            STORE_SECOND_CREDENTIAL_QUERY,
            &[
                &login.user.id,
                &login.password_hash,
                &hash,
                &upgrade.second_salt(),
            ],
        )
        .await;
    if let Err(error) = stored {
        tracing::warn!(%error, "an account was not moved to the next sign-in version");
    }
}

pub async fn enroll_one_password(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Payload,
) -> Result<HttpResponse> {
    let principal = require_principal(&state, &request).await?;
    require_header_csrf(&state, &request).await?;
    let body = parse_json_body::<EnrollOnePasswordRequest>(&request, body, AUTH_JSON_LIMIT).await?;
    let new = NewCredential::new(body.credential, &body.salt, body.auth_version)?;
    if body.current_password.is_empty() {
        return Ok(HttpResponse::BadRequest().body("one-password material is invalid"));
    }
    let account = session_account(&state, &principal).await?;
    if account.auth_version != 0 {
        return Ok(HttpResponse::NoContent().finish());
    }
    if !confirm_password(
        &state,
        &request,
        &principal,
        &account,
        &body.current_password,
    )
    .await?
    {
        return Ok(HttpResponse::BadRequest().body("current password is incorrect"));
    }
    let credential_hash =
        state.passwords.hash(&new.credential).await.map_err(|_| {
            error::ErrorServiceUnavailable("password service temporarily unavailable")
        })?;
    let updated = state
        .db
        .execute(
            "
                UPDATE users
                SET password_hash = $1,
                    auth_version = $2,
                    auth_kdf_salt = $3,
                    password_salt = $4,
                    updated_at = now()
                WHERE id = $5 AND auth_version = 0 AND password_hash = $6
            ",
            &[
                &credential_hash,
                &new.version,
                &new.first_salt(),
                &new.second_salt(),
                &principal.id,
                &account.password_hash,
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
    form: ControlForm<CsrfForm>,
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

    Ok(
        signed_out(HttpResponse::SeeOther(), state.config.cookie_secure)
            .insert_header((LOCATION, "/login"))
            .finish(),
    )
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
    auth_version: i16,
    /// The stored hash it was right for.
    password_hash: String,
    source_hash: [u8; 32],
    device_cookie: Cookie<'static>,
}

/// Checks a password within the attempt budgets. `None` is a wrong one.
async fn verify_login(
    state: &AppState,
    request: &HttpRequest,
    username: &LoginName,
    proof: &PasswordProof,
) -> Result<Option<VerifiedLogin>> {
    let address = login_client_address(request);
    let source_hash = login_source_hash(&state.config.sign_in_keys.source, username, address);
    let device = known_device(state, request, username);

    let attempt =
        admit_login_attempt(state, address, username, device.as_ref(), &source_hash).await?;
    let verified = authenticate_password(state, username, proof).await;
    if !matches!(verified, Ok(None)) {
        attempt.give_back();
    }
    let Some(verified) = verified? else {
        log_refusal(state, address, "wrong name or password");
        return Ok(None);
    };

    // A browser keeps its id, so signing in again never adds to its attempts.
    let device = match device {
        Some(device) => device,
        None => create_device_id()?,
    };
    Ok(Some(VerifiedLogin {
        user: verified.user,
        auth_version: verified.auth_version,
        password_hash: verified.password_hash,
        source_hash,
        device_cookie: device_cookie(state, username, &device),
    }))
}

fn device_cookie(state: &AppState, username: &LoginName, device: &DeviceId) -> Cookie<'static> {
    let secure = state.config.cookie_secure;
    let expires_at = OffsetDateTime::now_utc().unix_timestamp() + DEVICE_COOKIE_SECONDS;
    host_cookie(
        device_cookie_name(secure),
        device_token(
            &state.config.sign_in_keys.device,
            username,
            device,
            expires_at,
        ),
        DEVICE_COOKIE_SECONDS,
        secure,
    )
}

/// The device cookie for a browser that just chose the first password of an
/// account. Its first sign-in then has attempts of its own, too.
pub(super) fn first_device_cookie(state: &AppState, username: &str) -> Result<Cookie<'static>> {
    let username = LoginName::parse(username)
        .ok_or_else(|| error::ErrorInternalServerError("stored username is invalid"))?;
    Ok(device_cookie(state, &username, &create_device_id()?))
}

/// The device from a cookie that was signed for this account.
fn known_device(state: &AppState, request: &HttpRequest, username: &LoginName) -> Option<DeviceId> {
    let token = request_cookie(request, device_cookie_name(state.config.cookie_secure))?;
    let now = OffsetDateTime::now_utc().unix_timestamp();
    verify_device_token(&state.config.sign_in_keys.device, username, token, now)
}

/// The account behind a session, as far as a check of its password needs it.
pub(super) struct SessionAccount {
    username: String,
    pub password_hash: String,
    pub auth_version: i16,
    pub vault_configured: bool,
    pub password_change_required: bool,
}

pub(super) async fn session_account(
    state: &AppState,
    principal: &SessionPrincipal,
) -> Result<SessionAccount> {
    let row = state
        .db
        .query_opt(
            "
                SELECT username, password_hash, password_change_required,
                       COALESCE(auth_version, 0::smallint) AS auth_version,
                       EXISTS (
                         SELECT 1 FROM user_vaults WHERE user_id = users.id
                       ) AS vault_configured
                FROM users
                WHERE id = $1 AND status = 'active'
                LIMIT 1
            ",
            &[&principal.id],
        )
        .await
        .map_err(crate::db::http_error)?
        .ok_or_else(|| error::ErrorUnauthorized("authentication required"))?;
    Ok(SessionAccount {
        username: row.get("username"),
        password_hash: row.get("password_hash"),
        auth_version: row.get("auth_version"),
        vault_configured: row.get("vault_configured"),
        password_change_required: row.get("password_change_required"),
    })
}

/// Checks the password of the account a session belongs to, before something a
/// session alone must not be enough for. `password` is what the account's sign-in
/// takes: the credential, or the password itself for an older account.
///
/// This spends the same attempts as signing in, except those shared with
/// strangers, which a session need not queue behind. A session that keeps
/// getting it wrong ends, and whoever knows the password signs in again.
pub(super) async fn confirm_password(
    state: &AppState,
    request: &HttpRequest,
    principal: &SessionPrincipal,
    account: &SessionAccount,
    password: &str,
) -> Result<bool> {
    let address = login_client_address(request);
    // A name from before the current rules is still one name.
    let username = LoginName::parse(&account.username)
        .ok_or_else(|| error::ErrorInternalServerError("stored username is invalid"))?;
    let device = known_device(state, request, &username);
    let attempt = match state
        .login_rate_limiter
        .admit(address, username.as_str(), device.as_ref())
    {
        LoginAdmission::Allowed(attempt) | LoginAdmission::KnownSourceOnly(attempt) => attempt,
        LoginAdmission::Refused => {
            log_refusal(state, address, "too many password checks in a session");
            return Err(LoadShedError::too_many_attempts(
                "too many password attempts; wait a minute and try again",
            )
            .into());
        }
    };
    state.db.release_request_connection().await;
    let verified = state
        .passwords
        .verify_candidate(password, Some(&account.password_hash))
        .await;
    if !matches!(verified, Ok(false)) {
        attempt.give_back();
    }
    let verified = verified.map_err(|password_error| match password_error {
        PasswordError::Busy => error::ErrorTooManyRequests("too many password requests"),
        _ => error::ErrorServiceUnavailable("password check temporarily unavailable"),
    })?;
    if verified {
        state.accounts.right_password(&principal.session_id);
        return Ok(true);
    }
    log_refusal(state, address, "wrong password in a session");
    if !state.accounts.wrong_password(&principal.session_id) {
        return Ok(false);
    }
    super::sessions::end_session(state, &principal.id, &principal.session_id).await?;
    let response = signed_out(HttpResponse::Unauthorized(), state.config.cookie_secure)
        .body("too many wrong passwords; sign in again");
    Err(error::InternalError::from_response("session ended", response).into())
}

/// Says in the log that a password was refused, and to whom: the client appears
/// as a hash that stays the same for a day.
fn log_refusal(state: &AppState, address: IpAddr, reason: &'static str) {
    let day = OffsetDateTime::now_utc()
        .unix_timestamp()
        .div_euclid(86_400);
    let client = client_log_id(&state.config.sign_in_keys.log, address, day);
    state.metrics.log_refused_password(reason, &client);
}

fn client_log_id(key: &[u8; 32], address: IpAddr, day: i64) -> String {
    let mut mac = labeled_mac(key, b"aeralyth/client-log/v1/");
    mac.update(&day.to_be_bytes());
    mac.update(&network_octets(address));
    URL_SAFE_NO_PAD.encode(&mac.finalize().into_bytes()[..12])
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
            log_refusal(state, address, "too many sign-ins");
            Err(LoadShedError::too_many_attempts("login rate limit exceeded").into())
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

/// The key under which visitors of share links share out their budget: one IPv4
/// address, or the /48 that is the most one IPv6 customer normally gets.
pub(super) fn anonymous_client(request: &HttpRequest) -> String {
    widest_network(login_client_address(request)).to_string()
}

pub(crate) fn client_network(request: &HttpRequest) -> IpAddr {
    rate_limit_address(login_client_address(request))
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

/// The secrets of a session that is about to be opened.
struct NewSession {
    token: String,
    csrf_token: String,
    seconds: i64,
}

impl NewSession {
    fn generate(remember: bool) -> Result<Self> {
        Ok(Self {
            token: create_session_token()?,
            csrf_token: create_session_token()?,
            seconds: if remember {
                REMEMBER_SESSION_SECONDS
            } else {
                DEFAULT_SESSION_SECONDS
            },
        })
    }

    fn cookie(&self, secure: bool) -> Cookie<'static> {
        session_cookie(self.token.clone(), self.seconds, secure)
    }
}

/// Stores a new session. False if the password or the account changed since the
/// password was checked. The token hash is unique and was generated for this
/// call alone, so running the statement twice still leaves one session.
async fn create_session(
    state: &AppState,
    request: &HttpRequest,
    login: &VerifiedLogin,
    session: &NewSession,
) -> Result<bool> {
    let device = request
        .headers()
        .get(USER_AGENT)
        .and_then(|value| value.to_str().ok())
        .and_then(device_name);
    let replaced = request_session_cookie(state, request).map(hash_session_token);
    let row = state
        .db
        .query_one_idempotent(
            CREATE_SESSION_QUERY,
            &[
                &login.user.id,
                &login.password_hash,
                &hash_session_token(&session.token).as_slice(),
                &session.csrf_token,
                &session.seconds,
                &login.source_hash.as_slice(),
                &device,
                &replaced.as_ref().map(|hash| hash.as_slice()),
            ],
        )
        .await
        .map_err(crate::db::http_error)?;
    Ok(row.get("created"))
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

/// A MAC under one of the server's keys. Each label is used for one purpose only
/// and is followed by a fixed layout.
fn labeled_mac(key: &[u8], label: &[u8]) -> Hmac<Sha256> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC accepts keys of any length");
    mac.update(label);
    mac
}

const FIRST_SALT_LABEL: &[u8] = b"aeralyth/auth-info-salt/v1/";
const PASSWORD_SALT_LABEL: &[u8] = b"aeralyth/auth-info-password-salt/v1/";

/// The salt announced for a name without one. It must never change for a name,
/// so this uses the configured secret itself.
fn synthetic_salt(secret: &[u8], label: &[u8], username: &LoginName) -> Vec<u8> {
    let mut mac = labeled_mac(secret, label);
    mac.update(username.as_str().as_bytes());
    mac.finalize().into_bytes()[..16].to_vec()
}

/// Recognizes a source without storing its address. The account is part of it,
/// so equal hashes never show that two accounts share an address.
fn login_source_hash(key: &[u8; 32], username: &LoginName, address: IpAddr) -> [u8; 32] {
    let mut mac = labeled_mac(key, b"aeralyth/login-source/v1/");
    mac.update(&network_octets(address));
    mac.update(username.as_str().as_bytes());
    mac.finalize().into_bytes().into()
}

/// The network the limits count an address under, in a fixed length.
fn network_octets(address: IpAddr) -> [u8; 16] {
    match rate_limit_address(address) {
        IpAddr::V4(address) => address.to_ipv6_mapped(),
        IpAddr::V6(address) => address,
    }
    .octets()
}

fn device_token_mac(
    key: &[u8; 32],
    username: &LoginName,
    device: &DeviceId,
    expires_at: i64,
) -> Hmac<Sha256> {
    let mut mac = labeled_mac(key, b"aeralyth/login-device/v1/");
    mac.update(&expires_at.to_be_bytes());
    mac.update(device);
    mac.update(username.as_str().as_bytes());
    mac
}

/// The device cookie: expiry, device id and MAC. The account is only in the
/// MAC, so the cookie does not say whose device it is.
fn device_token(
    key: &[u8; 32],
    username: &LoginName,
    device: &DeviceId,
    expires_at: i64,
) -> String {
    let mac = device_token_mac(key, username, device, expires_at).finalize();
    let mut token = Vec::with_capacity(56);
    token.extend_from_slice(&expires_at.to_be_bytes());
    token.extend_from_slice(device);
    token.extend_from_slice(&mac.into_bytes());
    URL_SAFE_NO_PAD.encode(token)
}

/// The id of a device that signed in to exactly this account before.
fn verify_device_token(
    key: &[u8; 32],
    username: &LoginName,
    token: &str,
    now: i64,
) -> Option<DeviceId> {
    let token: [u8; 56] = URL_SAFE_NO_PAD.decode(token).ok()?.try_into().ok()?;
    let (expires_at, token) = token.split_first_chunk::<8>()?;
    let (device, mac) = token.split_first_chunk::<16>()?;
    let expires_at = i64::from_be_bytes(*expires_at);
    device_token_mac(key, username, device, expires_at)
        .verify_slice(mac)
        .ok()?;
    (now < expires_at).then_some(*device)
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

/// Tells the browser that its session is over: it drops the session cookie and
/// what it cached for the account, such as pictures it may keep for a year.
pub(super) fn signed_out(mut response: HttpResponseBuilder, secure: bool) -> HttpResponseBuilder {
    response
        .insert_header((CLEAR_SITE_DATA, "\"cache\""))
        .cookie(expired_session_cookie(secure));
    response
}

fn expired_session_cookie(secure: bool) -> Cookie<'static> {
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

/// The share link a sign-in started from, as a path on this site that says what
/// it means: nothing in it is folded away or read differently by a browser.
fn safe_next_path(value: Option<&str>) -> Option<&str> {
    let next = value.map(str::trim_ascii)?;
    let path = next.split_once('?').map_or(next, |(path, _)| path);
    let is_share_link = path.starts_with("/s/") || path.starts_with("/l/");
    let has_dot_segment = path.split('/').any(|segment| {
        matches!(
            segment.to_ascii_lowercase().replace("%2e", ".").as_str(),
            "." | ".."
        )
    });
    (is_share_link
        && next.len() <= MAX_RETURN_PATH_BYTES
        && !has_dot_segment
        // Share links are plain ASCII, and a header takes nothing else.
        && !next.contains(|character: char| {
            !character.is_ascii() || character.is_control() || matches!(character, '#' | '\\')
        }))
    .then_some(next)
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
        DEVICE_COOKIE_SECONDS, FIRST_SALT_LABEL, PASSWORD_SALT_LABEL, client_address,
        client_log_id, device_token, encode_query_component, expired_session_cookie, host_cookie,
        is_same_origin_request, login_error_location, login_source_hash, safe_next_path,
        session_cookie, synthetic_salt, verify_device_token,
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
        let key = &[1; 32];
        let token = device_token(key, &name("Alice"), &device, 1_000);
        assert_eq!(
            verify_device_token(key, &name("alice "), &token, 999),
            Some(device)
        );
        for (key, account, now) in [
            (key, "alice", 1_000),
            (key, "alice2", 999),
            (&[2; 32], "alice", 999),
        ] {
            assert_eq!(verify_device_token(key, &name(account), &token, now), None);
        }

        // Neither the expiry nor the id nor the MAC can be changed.
        use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
        let bytes = URL_SAFE_NO_PAD.decode(&token).unwrap();
        for index in 0..bytes.len() {
            let mut changed = bytes.clone();
            changed[index] ^= 1;
            let changed = URL_SAFE_NO_PAD.encode(changed);
            assert_eq!(verify_device_token(key, &name("alice"), &changed, 0), None);
        }
        for malformed in ["", "!", &token[1..], &format!("{token}AAAA")] {
            assert_eq!(verify_device_token(key, &name("alice"), malformed, 0), None);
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
            login_source_hash(&[1; 32], &name(account), address.parse().unwrap())
        };
        let home = hash("alice", "2001:db8:1:2::3");
        assert_eq!(home, hash("ALICE", "2001:db8:1:2:ffff::4"));
        assert_ne!(home, hash("alice", "2001:db8:1:3::3"));
        // Two accounts behind one address cannot be linked to each other.
        assert_ne!(home, hash("bob", "2001:db8:1:2::3"));
        assert_ne!(
            home,
            login_source_hash(&[2; 32], &name("alice"), "2001:db8:1:2::3".parse().unwrap())
        );
        assert_eq!(
            hash("alice", "::ffff:198.51.100.4"),
            hash("alice", "198.51.100.4")
        );
        assert_ne!(hash("alice", "198.51.100.5"), hash("alice", "198.51.100.4"));
    }

    #[test]
    fn a_client_keeps_its_name_in_the_log_for_a_day() {
        let id =
            |key: u8, address: &str, day| client_log_id(&[key; 32], address.parse().unwrap(), day);
        let client = id(1, "198.51.100.4", 20_000);
        assert_eq!(client.len(), 16);
        assert_eq!(client, id(1, "198.51.100.4", 20_000));
        for other in [
            id(1, "198.51.100.5", 20_000),
            id(1, "198.51.100.4", 20_001),
            id(2, "198.51.100.4", 20_000),
        ] {
            assert_ne!(client, other);
        }
        assert_eq!(
            id(1, "2001:db8:1:2::3", 20_000),
            id(1, "2001:db8:1:2:ffff::4", 20_000)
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
        // Nothing a browser would resolve to another page.
        for path in [
            "/s/..",
            "/s/../files",
            "/s/abc/../../api/auth/me",
            "/s/abc/./def",
            "/s/%2e%2e/files",
            "/s/.%2E/files",
            "/l/%2e/abc",
            "/s/..\\files",
            "/s\\abc",
            "/s/abc?folder=a\\b",
            "/s/abc\ndef",
            "/s/abc?folder=\u{0}",
            "/s/abc\tdef",
            "/s/abc\u{7f}",
            "/s/\u{2028}abc",
            "/s/\u{f6}",
            // White space to some, and part of the text to others.
            "\u{85}/s/abc",
            "\u{a0}/s/abc",
            "\u{feff}/s/abc",
            "/s/abc\u{2028}",
            "\u{b}/s/abc",
        ] {
            assert_eq!(safe_next_path(Some(path)), None, "{path:?}");
        }
        assert_eq!(safe_next_path(Some(" \t\r\n/s/abc ")), Some("/s/abc"));
        // Dots that are not a segment of their own stay as they are.
        for path in ["/s/a.b..c", "/s/...", "/s/abc?folder=../x"] {
            assert_eq!(safe_next_path(Some(path)), Some(path));
        }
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

        let secret = state.config.share_link_secret.as_bytes();
        let synthetic =
            |submitted: &str| synthetic_salt(secret, FIRST_SALT_LABEL, &name(submitted));
        let password_salt =
            |submitted: &str| synthetic_salt(secret, PASSWORD_SALT_LABEL, &name(submitted));
        let mut answers = Vec::new();
        for (submitted, expected_salt) in [
            ("info.kim", salt.to_vec()),
            (" Info.KIM ", salt.to_vec()),
            ("info.\u{212a}im", synthetic("info.\u{212a}im")),
            ("info.k\u{130}m", synthetic("info.k\u{130}m")),
            ("info.nobody", synthetic("info.nobody")),
            ("INFO.nobody", synthetic("info.nobody")),
            ("info.old", synthetic("info.old")),
            ("info.disabled", salt.to_vec()),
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
                    "passwordSalt": URL_SAFE_NO_PAD.encode(password_salt(submitted)),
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
        // even when it is right for that password. A program that sends only the
        // first version is told how to go on, whatever the name.
        for (network, fields, expected) in [
            (1, ["credential", "passwordCredential"].as_slice(), 401),
            (2, &["passwordCredential"], 401),
            (3, &["credential"], 409),
        ] {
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
                let mut body = serde_json::json!({ "username": username });
                for field in fields {
                    body[field] = credential.as_str().into();
                }
                let login = actix_web::test::TestRequest::post()
                    .uri("/api/auth/login-json")
                    .set_json(body);
                let address = format!("198.18.{network}.{}", index + 10);
                let (status, headers, body) = send!(app, login, address, vec![]);
                if username.len() > 4_096 {
                    assert_eq!(status, 413);
                    continue;
                }
                refusals.push((status, header_names(&headers), body));
            }
            refusals.dedup();
            assert_eq!(refusals.len(), 1, "{refusals:?}");
            assert_eq!(refusals[0].0, expected, "{fields:?}");
        }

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
    async fn info_names_the_second_version_once_nobody_has_the_first() {
        if std::env::var("AERALYTH_DATABASE_INTEGRATION_TESTS").as_deref() != Ok("1") {
            return;
        }
        use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};

        // Tables of its own hide the ones other tests put accounts in.
        let state = crate::state::database_test_state(1).await;
        let app = actix_web::test::init_service(
            actix_web::App::new()
                .app_data(state.clone())
                .configure(crate::routes::configure),
        )
        .await;
        for statement in [
            "CREATE TEMP TABLE users (id TEXT, username TEXT, status TEXT, auth_version SMALLINT,
                                      auth_kdf_salt BYTEA, password_salt BYTEA)",
            "CREATE TEMP TABLE user_vaults (user_id TEXT, kdf_salt BYTEA)",
            "INSERT INTO users VALUES
               ('one', 'first', 'active', 1, 'first', NULL),
               ('two', 'with.vault', 'active', 1, 'vault', NULL),
               ('three', 'second', 'active', 2, 'before', 'second'),
               ('four', 'disabled', 'disabled', 1, 'disabled', NULL)",
            "INSERT INTO user_vaults VALUES ('two', 'vault salt'), ('three', 'another')",
        ] {
            state.db.execute(statement, &[]).await.unwrap();
        }
        let secret = state.config.share_link_secret.as_bytes();
        let made_up = |label: &[u8], username: &str| {
            URL_SAFE_NO_PAD.encode(synthetic_salt(secret, label, &name(username)))
        };
        let stored = |salt: &str| URL_SAFE_NO_PAD.encode(salt);
        let password_salts = [
            ("first", made_up(PASSWORD_SALT_LABEL, "first")),
            ("with.vault", stored("vault salt")),
            ("second", stored("second")),
            ("disabled", made_up(PASSWORD_SALT_LABEL, "disabled")),
            ("nobody", made_up(PASSWORD_SALT_LABEL, "nobody")),
        ];
        let first_salts = [
            stored("first"),
            stored("vault"),
            stored("before"),
            stored("disabled"),
            made_up(FIRST_SALT_LABEL, "nobody"),
        ];
        for version in [1, 2] {
            for ((username, password_salt), first_salt) in password_salts.iter().zip(&first_salts) {
                let expected = if version == 1 {
                    serde_json::json!({
                        "authVersion": 1, "salt": first_salt, "passwordSalt": password_salt,
                    })
                } else {
                    serde_json::json!({ "authVersion": 2, "salt": password_salt })
                };
                let request = actix_web::test::TestRequest::get()
                    .uri(&format!("/api/auth/info?username={username}"));
                let (status, _, body) = send!(app, request, "192.0.2.1", vec![]);
                assert_eq!(status, 200);
                assert_eq!(
                    serde_json::from_slice::<serde_json::Value>(&body).unwrap(),
                    expected,
                    "{username}"
                );
            }
            // Everybody who can sign in has now done so. The salts stay.
            state
                .db
                .execute(
                    "UPDATE users
                     SET auth_version = 2,
                         password_salt = CASE id WHEN 'two' THEN 'vault salt'::bytea END
                     WHERE auth_version = 1 AND status = 'active'",
                    &[],
                )
                .await
                .unwrap();
        }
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
                &state.config.sign_in_keys.source,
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
        let key = &state.config.sign_in_keys.device;
        let device_id = |token: &str| {
            let now = time::OffsetDateTime::now_utc().unix_timestamp();
            verify_device_token(key, &name("lockout.owner"), token, now).unwrap()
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
        // The pictures of the account go with it.
        assert_eq!(headers.get("clear-site-data").unwrap(), "\"cache\"");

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
        assert_eq!(send!(app, login, "192.0.2.1", vec![]).0, 413);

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
