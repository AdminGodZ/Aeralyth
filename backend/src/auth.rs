use actix_web::http::header;
use actix_web::{FromRequest, HttpMessage, HttpRequest, Result, dev, error, web};
use serde::{Serialize, de::DeserializeOwned};
use sha2::{Digest, Sha256};
use std::future::Future;
use std::time::Duration;

use bytes::{Bytes, BytesMut};
use futures_util::future::LocalBoxFuture;
use futures_util::{FutureExt, StreamExt};

use crate::credentials::PasswordProof;
use crate::pipeline::{Outcome, Statement, statement};
use crate::state::{AppState, HeldBody, LoadShedError};
use crate::timestamps;

pub const SESSION_COOKIE: &str = "aeralyth_session";
/// The name used once cookies are `Secure`. Browsers accept a `__Host-` cookie
/// only from this exact host over HTTPS, so a site elsewhere under the same
/// parent domain cannot plant a session of its own in a visitor's browser.
pub const HOST_SESSION_COOKIE: &str = "__Host-aeralyth_session";
/// Shows that this browser signed in to an account before. It grants nothing
/// but sign-in attempts of its own.
pub const DEVICE_COOKIE: &str = "aeralyth_device";
pub const HOST_DEVICE_COOKIE: &str = "__Host-aeralyth_device";
pub const CSRF_FIELD: &str = "csrf_token";
const SESSION_PRINCIPAL_QUERY: &str = "
    SELECT sessions.id AS session_id, sessions.csrf_token,
           users.id, users.role, users.status,
           EXISTS (SELECT 1 FROM user_vaults WHERE user_id = users.id) AS vault_configured,
           COALESCE((SELECT head FROM realtime_stream_state WHERE singleton), 0::bigint) AS realtime_cursor,
           COALESCE(sessions.last_used_at, sessions.created_at) < now() - interval '1 hour' AS use_unrecorded
    FROM sessions
    INNER JOIN users ON users.id = sessions.user_id
    WHERE sessions.token_hash = $1
      AND sessions.expires_at > now()
      AND users.status = 'active'
    LIMIT 1
";

pub fn session_cookie_name(secure: bool) -> &'static str {
    if secure {
        HOST_SESSION_COOKIE
    } else {
        SESSION_COOKIE
    }
}

pub fn device_cookie_name(secure: bool) -> &'static str {
    if secure {
        HOST_DEVICE_COOKIE
    } else {
        DEVICE_COOKIE
    }
}

/// The value of the session cookie this deployment issues, when the request
/// carries one.
pub fn request_session_cookie<'a>(state: &AppState, request: &'a HttpRequest) -> Option<&'a str> {
    request_cookie(request, session_cookie_name(state.config.cookie_secure))
}

/// The first cookie with exactly this name. Browsers check the `__Host-` prefix
/// on the name as it was sent, and other sites under the same parent domain can
/// set cookies with any other name. So nothing here decodes a name or trims more
/// than a browser does, and a cookie nobody can read is no reason to lose the
/// ones around it.
pub fn request_cookie<'a>(request: &'a HttpRequest, name: &str) -> Option<&'a str> {
    request
        .headers()
        .get_all(header::COOKIE)
        .flat_map(|header| header.as_bytes().split(|byte| *byte == b';'))
        .find_map(|cookie| {
            let separator = cookie.iter().position(|byte| *byte == b'=')?;
            let (sent_name, value) = (&cookie[..separator], &cookie[separator + 1..]);
            (sent_name.trim_ascii() == name.as_bytes())
                .then(|| std::str::from_utf8(value.trim_ascii()).ok())
                .flatten()
        })
}

pub async fn parse_json_body<T: DeserializeOwned>(
    request: &HttpRequest,
    payload: web::Payload,
    limit: usize,
) -> Result<T> {
    // The connection the session was read on is given up before any wait, such as
    // one for admission.
    let waited_before = !crate::db::holds_request_connection().await;
    let (bytes, waited) = read_control_payload(request, payload.into_inner(), limit).await?;
    let decoded = decode_json_bytes(request, bytes).await?;
    // Without a wait since the session was read, that answer is as fresh as the
    // one a request without a body goes by.
    if (waited_before || waited)
        && let Some(state) = request.app_data::<web::Data<AppState>>()
        && request.extensions().get::<SessionPrincipal>().is_some()
    {
        revalidate_principal(state, request).await?;
    }
    Ok(decoded)
}

/// Reads a bounded JSON body without checking the session again. The caller
/// must do that before acting on it.
pub(crate) async fn decode_json_body<T: DeserializeOwned>(
    request: &HttpRequest,
    payload: dev::Payload,
    limit: usize,
) -> Result<T> {
    let bytes = read_control_body(request, payload, limit).await?;
    decode_json_bytes(request, bytes).await
}

/// Reads JSON from a body that arrived completely. The extractor of Actix is
/// not used, because it unpacks compressed bodies: a few kilobytes then cost
/// megabytes before any limit applies.
async fn decode_json_bytes<T: DeserializeOwned>(request: &HttpRequest, bytes: Bytes) -> Result<T> {
    refuse_compressed_body(request)?;
    require_json(request)?;
    serde_json::from_slice(&bytes).map_err(|_| error::ErrorBadRequest("malformed request"))
}

/// No client compresses what it sends.
fn refuse_compressed_body(request: &HttpRequest) -> Result<()> {
    let plain = request
        .headers()
        .get_all(header::CONTENT_ENCODING)
        .all(|encoding| encoding.as_bytes().eq_ignore_ascii_case(b"identity"));
    if !plain {
        return Err(error::ErrorUnsupportedMediaType(
            "compressed requests are not accepted",
        ));
    }
    Ok(())
}

/// Accepts what the JSON extractor of Actix does, +json types included.
pub fn require_json(request: &HttpRequest) -> Result<()> {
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

/// Percent-encoding makes a form up to three times as long as its fields.
pub const CONTROL_FORM_LIMIT: usize = 12 * 1024;

/// A submitted form, read within the same time limits as a JSON body.
pub struct ControlForm<T>(pub T);

impl<T> std::ops::Deref for ControlForm<T> {
    type Target = T;

    fn deref(&self) -> &T {
        &self.0
    }
}

impl<T: DeserializeOwned + 'static> FromRequest for ControlForm<T> {
    type Error = actix_web::Error;
    type Future = LocalBoxFuture<'static, Result<Self>>;

    fn from_request(request: &HttpRequest, payload: &mut dev::Payload) -> Self::Future {
        let request = request.clone();
        let payload = payload.take();
        Box::pin(async move {
            refuse_compressed_body(&request)?;
            let bytes = read_control_body(&request, payload, CONTROL_FORM_LIMIT).await?;
            let form = web::Form::<T>::from_request(&request, &mut dev::Payload::from(bytes));
            Ok(Self(form.await?.into_inner()))
        })
    }
}

// Control metadata is bounded separately from multi-gigabyte file streams. An idle
// sender gets five seconds; even a continuously trickling publication gets 60 seconds.
const CONTROL_BODY_IDLE_TIMEOUT: Duration = Duration::from_secs(5);
const CONTROL_BODY_TOTAL_TIMEOUT: Duration = Duration::from_secs(60);

pub async fn read_control_body(
    request: &HttpRequest,
    payload: dev::Payload,
    limit: usize,
) -> Result<Bytes> {
    let (bytes, _) = read_control_payload(request, payload, limit).await?;
    Ok(bytes)
}

/// Reads a bounded body and reports whether the client kept it waiting. The
/// request connection goes back to the pool before any wait.
async fn read_control_payload(
    request: &HttpRequest,
    mut payload: dev::Payload,
    limit: usize,
) -> Result<(Bytes, bool)> {
    let declared = request
        .headers()
        .get(actix_web::http::header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<usize>().ok());
    if declared.is_some_and(|length| length > limit) {
        return Err(error::ErrorPayloadTooLarge("control body is too large"));
    }
    let mut held = held_body(request)?;
    let mut bytes = BytesMut::new();
    while let Some(next) = payload.next().now_or_never() {
        let Some(chunk) = next else {
            return Ok((finished_body(bytes, held), false));
        };
        append_control_chunk(&mut bytes, chunk, limit, &mut held)?;
    }
    crate::db::release_request_connection().await;
    let bytes = read_control_chunks(
        payload,
        bytes,
        limit,
        held,
        CONTROL_BODY_IDLE_TIMEOUT,
        CONTROL_BODY_TOTAL_TIMEOUT,
    )
    .await?;
    Ok((bytes, true))
}

/// The share of the memory for bodies that a signed-in user's request takes.
fn held_body(request: &HttpRequest) -> Result<Option<HeldBody>> {
    let Some(state) = request.app_data::<web::Data<AppState>>() else {
        return Ok(None);
    };
    let extensions = request.extensions();
    let Some(principal) = extensions.get::<SessionPrincipal>() else {
        return Ok(None);
    };
    Ok(Some(state.body_memory.admit(&principal.id)?))
}

fn finished_body(bytes: BytesMut, held: Option<HeldBody>) -> Bytes {
    let bytes = bytes.freeze();
    match held {
        Some(held) => held.attach(bytes),
        None => bytes,
    }
}

fn append_control_chunk(
    bytes: &mut BytesMut,
    chunk: std::result::Result<Bytes, error::PayloadError>,
    limit: usize,
    held: &mut Option<HeldBody>,
) -> Result<()> {
    let chunk = chunk.map_err(error::ErrorBadRequest)?;
    if bytes.len().saturating_add(chunk.len()) > limit {
        return Err(error::ErrorPayloadTooLarge("control body is too large"));
    }
    if let Some(held) = held {
        held.grow(bytes.len() + chunk.len())?;
    }
    bytes.extend_from_slice(&chunk);
    Ok(())
}

async fn read_control_chunks(
    mut payload: dev::Payload,
    mut bytes: BytesMut,
    limit: usize,
    mut held: Option<HeldBody>,
    idle: Duration,
    total: Duration,
) -> Result<Bytes> {
    let deadline = tokio::time::Instant::now() + total;
    loop {
        if tokio::time::Instant::now() >= deadline {
            return Err(error::ErrorRequestTimeout("control body deadline exceeded"));
        }
        let next_deadline = deadline.min(tokio::time::Instant::now() + idle);
        let next = tokio::time::timeout_at(next_deadline, payload.next())
            .await
            .map_err(|_| error::ErrorRequestTimeout("control body deadline exceeded"))?;
        let Some(chunk) = next else {
            return Ok(finished_body(bytes, held));
        };
        append_control_chunk(&mut bytes, chunk, limit, &mut held)?;
    }
}

/// Revalidate after body/CPU/provider waits; the request extension is only a phase-local cache.
/// A role or session change invalidates already-derived authorization decisions.
pub async fn revalidate_principal(
    state: &AppState,
    request: &HttpRequest,
) -> Result<SessionPrincipal> {
    let previous = request.extensions_mut().remove::<SessionPrincipal>();
    request.extensions_mut().remove::<AuthUser>();
    let current = require_principal(state, request).await?;
    reject_changed_principal(previous.as_ref(), &current)?;
    Ok(current)
}

fn reject_changed_principal(
    previous: Option<&SessionPrincipal>,
    current: &SessionPrincipal,
) -> Result<()> {
    if previous.is_some_and(|previous| {
        previous.id != current.id
            || previous.session_id != current.session_id
            || previous.role != current.role
            || previous.vault_configured != current.vault_configured
    }) {
        return Err(error::ErrorUnauthorized(
            "authentication changed; retry request",
        ));
    }
    Ok(())
}

/// `revalidate_principal` as a statement of the caller's own transaction. The
/// check then shares a round trip with the statements it guards, and runs
/// after every lock sent before it has been granted. Nothing may be committed
/// or answered before `confirm` accepts the outcome.
pub struct SessionRecheck<'a> {
    token_hash: [u8; 32],
    principal: &'a SessionPrincipal,
}

impl<'a> SessionRecheck<'a> {
    /// `principal` is the one the request has been acting for.
    pub fn new(
        state: &AppState,
        request: &HttpRequest,
        principal: &'a SessionPrincipal,
    ) -> Result<Self> {
        let cookie = request_session_cookie(state, request)
            .ok_or_else(|| error::ErrorUnauthorized("authentication required"))?;
        Ok(Self {
            token_hash: hash_session_token(cookie),
            principal,
        })
    }

    pub fn statement(&self) -> Statement<'_> {
        statement(SESSION_PRINCIPAL_QUERY).bind(self.token_hash.as_slice())
    }

    pub fn confirm(&self, outcome: &Outcome) -> Result<()> {
        let current = outcome
            .first()
            .map(session_principal_from_row)
            .filter(SessionPrincipal::is_valid)
            .ok_or_else(|| error::ErrorUnauthorized("authentication required"))?;
        reject_changed_principal(Some(self.principal), &current)
    }
}

#[derive(Clone, Debug)]
pub struct SessionPrincipal {
    pub session_id: String,
    pub id: String,
    pub role: String,
    pub status: String,
    csrf_token: Option<String>,
    pub vault_configured: bool,
    pub realtime_cursor: i64,
    /// The stored last use of the session is over an hour old.
    use_unrecorded: bool,
}

impl SessionPrincipal {
    fn is_valid(&self) -> bool {
        !self.session_id.is_empty()
            && !self.id.is_empty()
            && matches!(self.role.as_str(), "admin" | "user")
            && self.status == "active"
    }

    pub fn is_admin(&self) -> bool {
        self.role == "admin"
    }

    pub fn csrf_token(&self) -> Option<&str> {
        self.csrf_token.as_deref()
    }
}

pub fn hash_session_token(token: &str) -> [u8; 32] {
    Sha256::digest(token.as_bytes()).into()
}

/// Lowercase hex SHA-256 of `value`, encoded into one preallocated buffer.
pub fn sha256_hex(value: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let digest = Sha256::digest(value.as_bytes());
    let mut encoded = String::with_capacity(digest.len() * 2);
    for byte in digest {
        encoded.push(char::from(HEX[usize::from(byte >> 4)]));
        encoded.push(char::from(HEX[usize::from(byte & 0x0f)]));
    }
    encoded
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthUser {
    pub id: String,
    pub username: String,
    pub role: String,
    pub status: String,
    pub display_name: Option<String>,
    pub theme_preference: String,
    pub accent_color: String,
    pub folder_zip_prompt_enabled: bool,
    pub vault_auto_lock_minutes: i32,
    pub trash_retention_days: i32,
    pub trash_retention_minutes: i32,
    pub one_password_enabled: bool,
    pub profile_image_url: Option<String>,
    pub e2ee_mode: String,
    pub vault_configured: bool,
    /// Somebody else chose the password, so it has to be replaced before the
    /// account can get a vault.
    pub password_change_required: bool,
}

impl AuthUser {
    pub fn is_admin(&self) -> bool {
        self.role == "admin"
    }
}

const MAX_LOGIN_NAME_BYTES: usize = 128;

/// A submitted username in the one spelling that stands for its account.
///
/// Accounts have ASCII names, which are matched without regard to case.
/// PostgreSQL's `lower()` would match more than that: it also turns U+212A into
/// `k` and, in some locales, U+0130 into `i`. Every such spelling would get
/// attempt budgets of its own, and because all of them return the salt of a real
/// account but different synthetic ones, they would show whether it exists.
///
/// Reproducing the database's locale here is not possible, so a name with other
/// characters is a name of its own. It finds an account only if that is stored
/// in exactly this spelling, which an account from before the current rules for
/// usernames may be. Queries therefore match a name with
/// `lower(username) = lower($1)`, which has the index, and require the exact
/// spelling unless both sides are ASCII.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct LoginName(String);

impl LoginName {
    /// `None` for a name that no account can have.
    pub fn parse(submitted: &str) -> Option<Self> {
        let name = submitted.trim();
        if name.is_empty() || name.len() > MAX_LOGIN_NAME_BYTES || name.contains('\0') {
            return None;
        }
        Some(Self(if name.is_ascii() {
            name.to_ascii_lowercase()
        } else {
            name.to_owned()
        }))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// The account whose password was right, and the stored hash it was right for.
pub struct AuthenticatedUser {
    pub user: AuthUser,
    pub auth_version: i16,
    pub password_hash: String,
}

pub async fn authenticate_password(
    state: &AppState,
    username: &LoginName,
    proof: &PasswordProof,
) -> Result<Option<AuthenticatedUser>> {
    let user = state
        .db
        .query_opt_idempotent(
            "
                SELECT
                  id,
                  username,
                  password_hash,
                  COALESCE(auth_version, 0::smallint) AS auth_version,
                  role,
                  status,
                  display_name,
                  COALESCE(theme_preference, 'system') AS theme_preference,
                  COALESCE(accent_color, '#3088f0') AS accent_color,
                  COALESCE(folder_zip_prompt_enabled, TRUE) AS folder_zip_prompt_enabled,
                  COALESCE(vault_auto_lock_minutes, 15) AS vault_auto_lock_minutes,
                  COALESCE(trash_retention_days, 30) AS trash_retention_days,
                  COALESCE(trash_retention_minutes, 43200) AS trash_retention_minutes,
                  profile_image_bytes IS NOT NULL AS has_profile_image,
                  COALESCE(profile_image_updated_at, updated_at)
                    AS profile_image_version_at,
                  password_change_required,
                  EXISTS (SELECT 1 FROM user_vaults WHERE user_id = users.id) AS vault_configured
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
    let candidate = user.map(|row| {
        let password_hash: String = row.get("password_hash");
        let auth_version: i16 = row.get("auth_version");
        let user = auth_user_from_row(row, state.config.e2ee_mode.as_str());
        (user, password_hash, auth_version)
    });
    // The account's hash and what was sent for it, if that is of the same kind.
    let is_derived = proof.any_credential().is_some();
    let checked = candidate
        .as_ref()
        .filter(|(_, _, auth_version)| (*auth_version != 0) == is_derived)
        .and_then(|(_, password_hash, auth_version)| {
            Some((proof.for_version(*auth_version)?, password_hash.as_str()))
        });

    // Bcrypt is CPU-bound. Return the scarce PostgreSQL connection before
    // waiting for the bounded blocking worker, including for invalid users.
    state.db.release_request_connection().await;
    let stored_hash = checked.map(|(_, password_hash)| password_hash);
    let verified = match proof.any_credential() {
        Some(credential) => {
            // Without an account to check, this takes as long and fails.
            let credential = checked.map_or(credential, |(credential, _)| credential);
            state
                .passwords
                .verify_candidate(credential, stored_hash)
                .await
        }
        None => {
            let password = proof.for_version(0).unwrap_or_default();
            state
                .passwords
                .verify_raw_password(username.as_str(), password, stored_hash)
                .await
        }
    }
    .map_err(|password_error| match password_error {
        crate::passwords::PasswordError::Busy => {
            LoadShedError::too_many_requests("too many authentication requests").into()
        }
        _ => error::ErrorServiceUnavailable("authentication temporarily unavailable"),
    })?;

    Ok(candidate
        .filter(|_| verified)
        .map(|(user, password_hash, auth_version)| AuthenticatedUser {
            user,
            auth_version,
            password_hash,
        }))
}

pub async fn current_user(state: &AppState, request: &HttpRequest) -> Result<Option<AuthUser>> {
    if let Some(user) = request.extensions().get::<AuthUser>().cloned() {
        return Ok(Some(user));
    }

    let Some(cookie) = request_session_cookie(state, request) else {
        return Ok(None);
    };

    let cached_principal = request.extensions().get::<SessionPrincipal>().cloned();
    let user = if let Some(principal) = cached_principal {
        state
            .db
            .query_opt(
                "
                    SELECT
                      users.id,
                      users.username,
                      users.role,
                      users.status,
                      users.display_name,
                      COALESCE(users.theme_preference, 'system') AS theme_preference,
                      COALESCE(users.accent_color, '#3088f0') AS accent_color,
                      COALESCE(users.folder_zip_prompt_enabled, TRUE) AS folder_zip_prompt_enabled,
                      COALESCE(users.vault_auto_lock_minutes, 15) AS vault_auto_lock_minutes,
                      COALESCE(users.trash_retention_days, 30) AS trash_retention_days,
                  COALESCE(users.trash_retention_minutes, 43200) AS trash_retention_minutes,
                      COALESCE(users.auth_version, 0::smallint) AS auth_version,
                      users.profile_image_bytes IS NOT NULL AS has_profile_image,
                      COALESCE(users.profile_image_updated_at, users.updated_at)
                        AS profile_image_version_at,
                      users.password_change_required,
                      EXISTS (SELECT 1 FROM user_vaults WHERE user_id = users.id) AS vault_configured
                    FROM users
                    WHERE users.id = $1 AND users.status = 'active'
                    LIMIT 1
                ",
                &[&principal.id],
            )
            .await
            .map_err(crate::db::http_error)?
    } else {
        let token_hash = hash_session_token(cookie);
        state
            .db
            .query_opt_idempotent(
                "
                SELECT
                  sessions.id AS session_id,
                  sessions.csrf_token,
                  COALESCE((SELECT head FROM realtime_stream_state WHERE singleton), 0::bigint) AS realtime_cursor,
                  users.id,
                  users.username,
                  users.role,
                  users.status,
                  users.display_name,
                  COALESCE(users.theme_preference, 'system') AS theme_preference,
                  COALESCE(users.accent_color, '#3088f0') AS accent_color,
                  COALESCE(users.folder_zip_prompt_enabled, TRUE) AS folder_zip_prompt_enabled,
                  COALESCE(users.vault_auto_lock_minutes, 15) AS vault_auto_lock_minutes,
                  COALESCE(users.trash_retention_days, 30) AS trash_retention_days,
                  COALESCE(users.trash_retention_minutes, 43200) AS trash_retention_minutes,
                  COALESCE(users.auth_version, 0::smallint) AS auth_version,
                  users.profile_image_bytes IS NOT NULL AS has_profile_image,
                  COALESCE(users.profile_image_updated_at, users.updated_at)
                    AS profile_image_version_at,
                  users.password_change_required,
                  COALESCE(sessions.last_used_at, sessions.created_at)
                    < now() - interval '1 hour' AS use_unrecorded,
                  EXISTS (SELECT 1 FROM user_vaults WHERE user_id = users.id) AS vault_configured
                FROM sessions
                INNER JOIN users ON users.id = sessions.user_id
                WHERE sessions.token_hash = $1
                  AND sessions.expires_at > now()
                  AND users.status = 'active'
                LIMIT 1
            ",
                &[&token_hash.as_slice()],
            )
            .await
            .map_err(crate::db::http_error)?
    };

    let Some(row) = user else {
        return Ok(None);
    };
    if request.extensions().get::<SessionPrincipal>().is_none() {
        accept_principal(state, request, session_principal_from_row(&row));
    }
    let user = auth_user_from_row(row, state.config.e2ee_mode.as_str());
    request.extensions_mut().insert(user.clone());

    Ok(Some(user))
}

pub async fn session_principal(
    state: &AppState,
    request: &HttpRequest,
) -> Result<Option<SessionPrincipal>> {
    cached_or_load_principal(request, || async {
        let Some(cookie) = request_session_cookie(state, request) else {
            return Ok(None);
        };
        let token_hash = hash_session_token(cookie);
        let row = state
            .db
            .query_opt_idempotent(SESSION_PRINCIPAL_QUERY, &[&token_hash.as_slice()])
            .await
            .map_err(crate::db::http_error)?;
        let principal = row.as_ref().map(session_principal_from_row);
        if let Some(principal) = principal.as_ref() {
            record_use(state, principal);
        }
        Ok(principal)
    })
    .await
}

/// Keeps a session that a handler loaded with a query of its own for the rest
/// of the request.
pub(crate) fn accept_principal(
    state: &AppState,
    request: &HttpRequest,
    principal: SessionPrincipal,
) {
    record_use(state, &principal);
    request.extensions_mut().insert(principal);
}

fn record_use(state: &AppState, principal: &SessionPrincipal) {
    if principal.use_unrecorded {
        state.session_use.note(&state.db, &principal.session_id);
    }
}

async fn cached_or_load_principal<Load, Loaded>(
    request: &HttpRequest,
    load: Load,
) -> Result<Option<SessionPrincipal>>
where
    Load: FnOnce() -> Loaded,
    Loaded: Future<Output = Result<Option<SessionPrincipal>>>,
{
    if let Some(principal) = request.extensions().get::<SessionPrincipal>().cloned() {
        return Ok(Some(principal));
    }
    let principal = load().await?.filter(SessionPrincipal::is_valid);
    if let Some(principal) = principal.as_ref() {
        request.extensions_mut().insert(principal.clone());
    }
    Ok(principal)
}

pub async fn require_principal(
    state: &AppState,
    request: &HttpRequest,
) -> Result<SessionPrincipal> {
    session_principal(state, request)
        .await?
        .ok_or_else(|| error::ErrorUnauthorized("authentication required"))
}

pub async fn require_user(state: &AppState, request: &HttpRequest) -> Result<AuthUser> {
    current_user(state, request)
        .await?
        .ok_or_else(|| error::ErrorUnauthorized("authentication required"))
}

pub async fn require_admin(state: &AppState, request: &HttpRequest) -> Result<SessionPrincipal> {
    let principal = require_principal(state, request).await?;

    if principal.is_admin() {
        return Ok(principal);
    }

    Err(error::ErrorForbidden("admin access required"))
}

pub async fn require_admin_user(state: &AppState, request: &HttpRequest) -> Result<AuthUser> {
    let user = require_user(state, request).await?;

    if user.is_admin() {
        return Ok(user);
    }

    Err(error::ErrorForbidden("admin access required"))
}

pub async fn require_csrf(state: &AppState, request: &HttpRequest, csrf_token: &str) -> Result<()> {
    let csrf_token = csrf_token.trim();

    if csrf_token.is_empty() {
        return Err(error::ErrorForbidden("csrf token required"));
    }

    let principal = require_principal(state, request).await?;
    if principal
        .csrf_token
        .as_deref()
        .is_some_and(|expected| constant_time_equal(expected.as_bytes(), csrf_token.as_bytes()))
    {
        return Ok(());
    }

    Err(error::ErrorForbidden("csrf token invalid"))
}

/// CSRF check for JSON and fetch requests, which send the token as a header.
pub async fn require_header_csrf(state: &AppState, request: &HttpRequest) -> Result<()> {
    let csrf_token = request
        .headers()
        .get("x-csrf-token")
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| error::ErrorForbidden("csrf token required"))?;
    require_csrf(state, request, csrf_token).await
}

pub fn normalize_username(username: &str) -> String {
    username.trim().to_ascii_lowercase()
}

pub fn is_valid_username(username: &str) -> bool {
    (3..=32).contains(&username.len())
        && username.chars().all(|character| {
            character.is_ascii_alphanumeric() || matches!(character, '.' | '_' | '-')
        })
}

pub(crate) fn session_principal_from_row(row: &tokio_postgres::Row) -> SessionPrincipal {
    SessionPrincipal {
        session_id: row.get("session_id"),
        id: row.get("id"),
        role: row.get("role"),
        status: row.get("status"),
        csrf_token: row.get("csrf_token"),
        vault_configured: row.get("vault_configured"),
        realtime_cursor: row.get("realtime_cursor"),
        use_unrecorded: row.get("use_unrecorded"),
    }
}

pub(crate) fn constant_time_equal(left: &[u8], right: &[u8]) -> bool {
    if left.len() != right.len() {
        return false;
    }
    left.iter()
        .zip(right)
        .fold(0_u8, |difference, (left, right)| {
            difference | (left ^ right)
        })
        == 0
}

pub(crate) fn auth_user_from_row(row: tokio_postgres::Row, e2ee_mode: &str) -> AuthUser {
    let has_profile_image: bool = row.get("has_profile_image");
    let profile_image_version = timestamps::version_millis(row.get("profile_image_version_at"));
    let profile_image_url =
        has_profile_image.then(|| format!("/api/profile/avatar?v={profile_image_version}"));

    AuthUser {
        id: row.get("id"),
        username: row.get("username"),
        role: row.get("role"),
        status: row.get("status"),
        display_name: row.get("display_name"),
        theme_preference: row.get("theme_preference"),
        accent_color: row.get("accent_color"),
        folder_zip_prompt_enabled: row.get("folder_zip_prompt_enabled"),
        vault_auto_lock_minutes: row.get("vault_auto_lock_minutes"),
        trash_retention_days: row.get("trash_retention_days"),
        trash_retention_minutes: row.get("trash_retention_minutes"),
        one_password_enabled: row.get::<_, i16>("auth_version") >= 1,
        profile_image_url,
        e2ee_mode: e2ee_mode.to_owned(),
        vault_configured: row.get("vault_configured"),
        password_change_required: row.get("password_change_required"),
    }
}

#[cfg(test)]
mod tests {
    use super::{
        ControlForm, LoginName, SESSION_COOKIE, SESSION_PRINCIPAL_QUERY, SessionPrincipal,
        cached_or_load_principal, constant_time_equal, hash_session_token, parse_json_body,
        read_control_chunks, read_control_payload, request_cookie, require_principal,
    };
    use actix_web::{FromRequest, dev, http::StatusCode, test as actix_test};
    use bytes::{Bytes, BytesMut};
    use serde::Deserialize;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    #[test]
    fn csrf_comparison_rejects_wrong_values_and_lengths() {
        assert!(constant_time_equal(b"csrf-token", b"csrf-token"));
        assert!(!constant_time_equal(b"csrf-token", b"csrf-tokem"));
        assert!(!constant_time_equal(b"csrf-token", b"csrf"));
    }

    #[test]
    fn a_cookie_counts_only_by_the_name_that_was_sent() {
        const NAME: &str = "__Host-name";
        let read = |headers: &[&[u8]]| {
            let mut request = actix_test::TestRequest::get();
            for header in headers {
                let value = actix_web::http::header::HeaderValue::from_bytes(header).unwrap();
                request = request.append_header((actix_web::http::header::COOKIE, value));
            }
            request_cookie(&request.to_http_request(), NAME).map(str::to_owned)
        };
        assert_eq!(read(&[]), None);
        assert_eq!(read(&[b"__Host-name=own"]).as_deref(), Some("own"));
        assert_eq!(
            read(&[b"a=b;\t __Host-name = own ; c"]).as_deref(),
            Some("own")
        );
        assert_eq!(read(&[b"a=b", b"__Host-name=a=b"]).as_deref(), Some("a=b"));
        assert_eq!(
            read(&[b"__Host-name=1; __Host-name=2"]).as_deref(),
            Some("1")
        );
        assert_eq!(read(&[b"__host-name=1; x__Host-name=2; __Host-name"]), None);
        // What another site can set, before or after the cookie itself.
        for planted in [
            b"%5F%5FHost-name=planted".as_slice(),
            "\u{2000}__Host-name=planted".as_bytes(),
            "\u{a0}__Host-name=planted".as_bytes(),
            "\u{85}__Host-name=planted".as_bytes(),
            "__Host-name\u{3000}=planted".as_bytes(),
            "\u{2028}__Host-name=planted".as_bytes(),
            b"\xff=planted",
            b"name=\xff",
            b"=__Host-name=planted",
        ] {
            assert_eq!(read(&[planted]), None, "{planted:?}");
            let before = [planted, b"; __Host-name=own"].concat();
            let after = [b"__Host-name=own; ", planted].concat();
            for header in [before, after] {
                assert_eq!(read(&[&header]).as_deref(), Some("own"), "{planted:?}");
            }
        }
    }

    #[test]
    fn login_names_have_one_spelling_per_account() {
        let name = |submitted: &str| LoginName::parse(submitted).map(|name| name.0);

        assert_eq!(name(" Alice.B-1_ \n").as_deref(), Some("alice.b-1_"));
        // Older accounts may break today's rules for usernames.
        assert_eq!(name("Jo Doe").as_deref(), Some("jo doe"));
        assert_eq!(name("a").as_deref(), Some("a"));
        // Other characters keep their exact spelling and never fold into ASCII.
        assert_eq!(name("J\u{f6}rg").as_deref(), Some("J\u{f6}rg"));
        assert_eq!(name("adm\u{130}n").as_deref(), Some("adm\u{130}n"));
        assert_eq!(name("\u{212a}im").as_deref(), Some("\u{212a}im"));

        assert_eq!(name(&"a".repeat(128)), Some("a".repeat(128)));
        for unusable in ["", " \t", "ali\0ce", &"a".repeat(129), &"\u{f6}".repeat(65)] {
            assert_eq!(name(unusable), None, "{unusable:?}");
        }
    }

    #[test]
    fn session_principal_query_stays_narrow() {
        for forbidden in [
            "username",
            "display_name",
            "theme_preference",
            "accent_color",
            "profile_image",
            "private_ciphertext",
            "password_root_ciphertext",
        ] {
            assert!(
                !SESSION_PRINCIPAL_QUERY.contains(forbidden),
                "principal query unexpectedly selects {forbidden}"
            );
        }
    }

    #[test]
    fn auth_version_fallbacks_keep_the_smallint_wire_type() {
        let untyped_fallback = ["auth_version, ", "0)"].concat();
        let smallint_fallback = ["auth_version, ", "0::smallint)"].concat();
        for (name, source) in [
            ("authentication", include_str!("auth.rs")),
            ("auth routes", include_str!("routes/auth.rs")),
            ("vault routes", include_str!("routes/vault.rs")),
        ] {
            assert!(
                !source.contains(&untyped_fallback),
                "{name} has an untyped auth-version fallback"
            );
            // The vault routes read it through the auth routes.
            assert_eq!(
                source.contains(&smallint_fallback),
                name != "vault routes",
                "{name} does not preserve the SMALLINT result type"
            );
        }
    }

    #[test]
    fn username_identity_uses_one_case_insensitive_indexed_rule() {
        let authentication = include_str!("auth.rs");
        let administration = include_str!("routes/admin.rs");
        let files = include_str!("routes/files.rs");
        let invitations = include_str!("routes/invitations.rs");
        let share_links = include_str!("routes/share_links.rs");
        let vault = include_str!("routes/vault.rs");

        assert!(authentication.contains("WHERE lower(username) = lower($1)"));
        assert!(administration.contains("WHERE lower(username) = lower($1)"));
        assert!(files.contains("WHERE lower(username) = lower($1)"));
        assert!(invitations.contains("lower(username) = lower(target.invited_username)"));
        assert!(share_links.contains("WHERE lower(username) = lower($1)"));
        assert!(vault.contains("WHERE lower(users.username) = lower($2)"));

        let auth_schema = include_str!("../../database/init/001_auth.sql");
        assert!(auth_schema.contains("CREATE UNIQUE INDEX IF NOT EXISTS users_username_ci_idx"));
        assert!(auth_schema.contains("ON users (lower(username))"));
    }

    #[test]
    fn session_tokens_are_hashed_in_application_to_fixed_width() {
        assert_eq!(
            hash_session_token("session-token"),
            [
                0xc1, 0x01, 0xe9, 0x11, 0x46, 0x9c, 0x96, 0x91, 0x71, 0x04, 0x0b, 0x50, 0xd7, 0x05,
                0x43, 0x31, 0x3c, 0xf9, 0x68, 0xfd, 0xef, 0x5b, 0xac, 0xc7, 0x80, 0x77, 0x6f, 0x8f,
                0xb3, 0x99, 0xab, 0x36,
            ]
        );
    }

    #[test]
    fn runtime_session_queries_never_hash_tokens_in_postgres() {
        let database_hash_call = ["encode(", "digest("].concat();
        let parameterized_database_hash = ["digest(", "$"].concat();
        for (name, source) in [
            ("authentication", include_str!("auth.rs")),
            ("session routes", include_str!("routes/auth.rs")),
        ] {
            assert!(
                !source.contains(&database_hash_call),
                "{name} reintroduced PostgreSQL session-token hashing"
            );
            assert!(
                !source.contains(&parameterized_database_hash),
                "{name} reintroduced parameterized PostgreSQL session-token hashing"
            );
        }

        let database_session_hash = ["sessions.token_hash = encode(", "digest("].concat();
        let parameterized_session_hash = ["sessions.token_hash = digest(", "$"].concat();
        let admin_source = include_str!("routes/admin.rs");
        assert!(
            !admin_source.contains(&database_session_hash)
                && !admin_source.contains(&parameterized_session_hash),
            "admin transaction checks reintroduced PostgreSQL session-token hashing"
        );
    }

    #[test]
    fn ordinary_route_modules_do_not_load_full_profiles() {
        for (name, source) in [
            ("files", include_str!("routes/files.rs")),
            ("share links", include_str!("routes/share_links.rs")),
            ("vault", include_str!("routes/vault.rs")),
            ("profile mutations", include_str!("routes/profile.rs")),
        ] {
            assert!(
                !source.contains("require_user("),
                "{name} route reintroduced full-profile authentication"
            );
            assert!(
                !source.contains("current_user("),
                "{name} route reintroduced full-profile authentication"
            );
        }

        let admin_routes = include_str!("routes/admin.rs");
        assert_eq!(
            admin_routes.matches("require_admin_user(").count(),
            1,
            "only the explicit admin session response may load a full profile"
        );
    }

    #[derive(Debug, Deserialize)]
    struct JsonProbe {
        value: String,
    }

    async fn body_of(
        request: &actix_web::HttpRequest,
        mut payload: dev::Payload,
    ) -> actix_web::web::Payload {
        use actix_web::FromRequest;
        actix_web::web::Payload::from_request(request, &mut payload)
            .await
            .expect("a raw payload always extracts")
    }

    #[actix_web::test]
    async fn only_a_body_the_client_withheld_counts_as_a_wait() {
        use futures_util::{Stream, StreamExt, stream};
        use std::pin::Pin;
        type Chunk = std::result::Result<Bytes, actix_web::error::PayloadError>;
        let request = actix_test::TestRequest::post().to_http_request();
        let boxed = |chunks: Pin<Box<dyn Stream<Item = Chunk>>>| dev::Payload::from(chunks);

        let arrived = stream::iter([
            Ok(Bytes::from_static(b"arr")),
            Ok(Bytes::from_static(b"ived")),
        ]);
        let (bytes, waited) = read_control_payload(&request, boxed(Box::pin(arrived)), 16)
            .await
            .unwrap();
        assert_eq!((bytes.as_ref(), waited), (b"arrived".as_slice(), false));

        // The end of the body matters too: until it is seen, more may follow.
        let withheld_end =
            stream::iter([Ok(Bytes::from_static(b"held"))]).chain(stream::once(async {
                tokio::task::yield_now().await;
                Ok(Bytes::from_static(b" back"))
            }));
        let (bytes, waited) = read_control_payload(&request, boxed(Box::pin(withheld_end)), 16)
            .await
            .unwrap();
        assert_eq!((bytes.as_ref(), waited), (b"held back".as_slice(), true));

        let oversized = stream::iter([
            Ok(Bytes::from_static(b"four")),
            Ok(Bytes::from_static(b"!")),
        ]);
        let failure = read_control_payload(&request, boxed(Box::pin(oversized)), 4)
            .await
            .unwrap_err();
        assert_eq!(
            failure.as_response_error().status_code(),
            StatusCode::PAYLOAD_TOO_LARGE
        );
    }

    #[actix_web::test]
    async fn bounded_json_decode_preserves_json_validation_and_limits() {
        let (request, payload) = actix_test::TestRequest::post()
            .insert_header(("content-type", "application/json"))
            .set_payload(r#"{"value":"ok"}"#)
            .to_http_parts();
        let payload = body_of(&request, payload).await;
        let parsed = parse_json_body::<JsonProbe>(&request, payload, 64)
            .await
            .expect("small JSON should parse");
        assert_eq!(parsed.value, "ok");

        let (request, payload) = actix_test::TestRequest::post()
            .insert_header(("content-type", "application/json"))
            .set_payload(r#"{"value":"too large"}"#)
            .to_http_parts();
        let payload = body_of(&request, payload).await;
        let error = parse_json_body::<JsonProbe>(&request, payload, 8)
            .await
            .expect_err("oversized JSON should be rejected");
        assert_eq!(
            error.as_response_error().status_code(),
            StatusCode::PAYLOAD_TOO_LARGE
        );
    }

    #[actix_web::test]
    async fn bodies_are_never_unpacked_and_errors_do_not_name_fields() {
        let json = ("content-type", "application/json");
        let form = ("content-type", "application/x-www-form-urlencoded");
        for encoding in ["gzip", "br", "zstd", "deflate", "identity, gzip"] {
            for (content_type, body) in [(json, r#"{"value":"ok"}"#), (form, "value=ok")] {
                let (request, payload) = actix_test::TestRequest::post()
                    .insert_header(content_type)
                    .insert_header(("content-encoding", encoding))
                    .set_payload(body)
                    .to_http_parts();
                let failure = if content_type == json {
                    let payload = body_of(&request, payload).await;
                    parse_json_body::<JsonProbe>(&request, payload, 1024)
                        .await
                        .err()
                } else {
                    let mut payload = payload;
                    ControlForm::<JsonProbe>::from_request(&request, &mut payload)
                        .await
                        .err()
                };
                assert_eq!(
                    failure.unwrap().as_response_error().status_code(),
                    StatusCode::UNSUPPORTED_MEDIA_TYPE,
                    "{encoding} {content_type:?}"
                );
            }
        }

        let (request, payload) = actix_test::TestRequest::post()
            .insert_header(json)
            .insert_header(("content-encoding", "identity"))
            .set_payload("{}")
            .to_http_parts();
        let payload = body_of(&request, payload).await;
        let failure = parse_json_body::<JsonProbe>(&request, payload, 1024)
            .await
            .unwrap_err();
        assert_eq!(
            failure.as_response_error().status_code(),
            StatusCode::BAD_REQUEST
        );
        assert_eq!(failure.to_string(), "malformed request");
    }

    #[test]
    fn protected_json_routes_keep_body_parsing_inside_authenticated_handlers() {
        for (name, source, expected_payloads) in [
            ("files", include_str!("routes/files.rs"), 8),
            ("share links", include_str!("routes/share_links.rs"), 1),
            ("profile", include_str!("routes/profile.rs"), 1),
            ("admin", include_str!("routes/admin.rs"), 1),
            ("vault", include_str!("routes/vault.rs"), 12),
        ] {
            let source = source.split("#[cfg(test)]").next().unwrap();
            assert!(
                !source.contains("web::Json<"),
                "{name} reintroduced eager JSON extraction"
            );
            assert_eq!(
                source.matches("parse_json_body::<").count()
                    + source.matches("decode_json_body::<").count()
                    + if name == "vault" {
                        source.matches("parse_account_material(").count()
                    } else {
                        0
                    },
                expected_payloads,
                "{name} JSON route coverage changed; authenticate before parsing any new body"
            );
        }
        let vault = include_str!("routes/vault.rs");
        let production = vault.split("#[cfg(test)]").next().unwrap();
        assert_eq!(
            production.matches("parse_account_material(").count(),
            4,
            "all four account mutations must use bounded CPU decoding"
        );
        // Handlers that read a body without `parse_json_body` check the session
        // again themselves before they act on it.
        assert_eq!(production.matches("decode_json_body::<").count(), 2);
        for (start, recheck) in [
            (
                "pub async fn init_upload(",
                "stage_vault_upload(&state, &request, &user",
            ),
            (
                "pub async fn presign_parts(",
                "crate::auth::revalidate_principal(",
            ),
        ] {
            let handler = production.split_once(start).unwrap().1;
            let handler = handler.split_once("\n}\n").unwrap().0;
            let authenticated = handler.find("require_principal(").unwrap();
            let read = handler.find("decode_json_body::<").unwrap();
            let rechecked = handler.find(recheck).expect("session must be rechecked");
            assert!(authenticated < read && read < rechecked, "{start}");
        }
        let staging = production
            .split_once("async fn stage_vault_upload(")
            .unwrap()
            .1;
        assert!(
            staging.find("recheck.confirm(&session)?").unwrap()
                < staging.find("INSERT INTO vault_uploads").unwrap()
        );
        let account_decoder = production
            .split_once("async fn offload_account_material<")
            .unwrap()
            .1
            .split_once("fn decode_account_content(")
            .unwrap()
            .0;
        assert!(account_decoder.contains(".run(user_id, move ||"));
        assert!(production.contains("offload_account_material(&state.vault_validation"));
        assert!(account_decoder.contains("serde_json::from_slice::<Body>"));
        assert_eq!(
            production.matches("serde_json::from_slice::<").count(),
            6,
            "large compatibility publications and account bodies must deserialize inside bounded CPU work"
        );
    }

    #[test]
    fn application_password_paths_never_run_bcrypt_in_postgres() {
        for (name, source) in [
            ("authentication", include_str!("auth.rs")),
            ("admin user creation", include_str!("routes/admin.rs")),
            (
                "invitation acceptance",
                include_str!("routes/invitations.rs"),
            ),
            ("password change", include_str!("routes/profile.rs")),
        ] {
            let crypt_call = ["cr", "ypt("].concat();
            let salt_call = ["gen_", "salt("].concat();
            assert!(
                !source.contains(&crypt_call),
                "{name} moved bcrypt back into PostgreSQL"
            );
            assert!(
                !source.contains(&salt_call),
                "{name} moved hashing back into PostgreSQL"
            );
        }
    }

    #[actix_web::test]
    async fn session_principal_is_loaded_once_per_request() {
        let request = actix_test::TestRequest::default().to_http_request();
        let loads = AtomicUsize::new(0);
        let principal = || SessionPrincipal {
            session_id: "session-1".to_owned(),
            id: "user-1".to_owned(),
            role: "user".to_owned(),
            status: "active".to_owned(),
            csrf_token: Some("csrf-token".to_owned()),
            vault_configured: true,
            realtime_cursor: 0,
            use_unrecorded: false,
        };

        let first = cached_or_load_principal(&request, || async {
            loads.fetch_add(1, Ordering::Relaxed);
            Ok(Some(principal()))
        })
        .await
        .expect("first principal lookup should succeed");
        let second = cached_or_load_principal(&request, || async {
            loads.fetch_add(1, Ordering::Relaxed);
            Ok(Some(principal()))
        })
        .await
        .expect("cached principal lookup should succeed");

        assert_eq!(loads.load(Ordering::Relaxed), 1);
        assert_eq!(first.expect("principal should exist").id, "user-1");
        assert_eq!(second.expect("principal should be cached").id, "user-1");
    }
    #[actix_web::test]
    async fn control_body_enforces_idle_and_total_deadlines() {
        use futures_util::Stream;
        use std::pin::Pin;
        let idle_stream = futures_util::stream::pending::<
            std::result::Result<Bytes, actix_web::error::PayloadError>,
        >();
        let payload = dev::Payload::from(Box::pin(idle_stream) as Pin<Box<dyn Stream<Item = _>>>);
        let failure = read_control_chunks(
            payload,
            BytesMut::new(),
            100,
            None,
            Duration::from_millis(10),
            Duration::from_secs(1),
        )
        .await
        .unwrap_err();
        assert_eq!(
            failure.as_response_error().status_code(),
            StatusCode::REQUEST_TIMEOUT
        );
        let trickle = futures_util::stream::unfold((), |()| async {
            tokio::time::sleep(Duration::from_millis(3)).await;
            Some((
                Ok::<_, actix_web::error::PayloadError>(Bytes::from_static(b"x")),
                (),
            ))
        });
        let payload = dev::Payload::from(Box::pin(trickle) as Pin<Box<dyn Stream<Item = _>>>);
        let failure = read_control_chunks(
            payload,
            BytesMut::new(),
            100,
            None,
            Duration::from_millis(20),
            Duration::from_millis(15),
        )
        .await
        .unwrap_err();
        assert_eq!(
            failure.as_response_error().status_code(),
            StatusCode::REQUEST_TIMEOUT
        );
    }

    #[actix_web::test]
    async fn a_form_has_the_limits_of_any_other_control_body() {
        use actix_web::FromRequest;
        use futures_util::Stream;
        use std::pin::Pin;

        type Fields = std::collections::HashMap<String, String>;
        async fn read(payload: dev::Payload) -> actix_web::Result<Fields> {
            let request = actix_web::test::TestRequest::post()
                .insert_header(("content-type", "application/x-www-form-urlencoded"))
                .to_http_request();
            let mut payload = payload;
            Ok(
                super::ControlForm::<Fields>::from_request(&request, &mut payload)
                    .await?
                    .0,
            )
        }
        let status = |failure: actix_web::Error| failure.as_response_error().status_code();

        let fields = read(Bytes::from_static(b"name=a+b&role=user").into())
            .await
            .unwrap();
        assert_eq!((&*fields["name"], &*fields["role"]), ("a b", "user"));
        let large = Bytes::from(vec![b'a'; super::CONTROL_FORM_LIMIT + 1]);
        assert_eq!(
            status(read(large.into()).await.unwrap_err()),
            StatusCode::PAYLOAD_TOO_LARGE
        );

        // A sender that stops, and one that never does.
        tokio::time::pause();
        let started = tokio::time::Instant::now();
        let silent =
            futures_util::stream::pending::<Result<Bytes, actix_web::error::PayloadError>>();
        let silent = dev::Payload::from(Box::pin(silent) as Pin<Box<dyn Stream<Item = _>>>);
        assert_eq!(
            status(read(silent).await.unwrap_err()),
            StatusCode::REQUEST_TIMEOUT
        );
        assert!(started.elapsed() <= super::CONTROL_BODY_IDLE_TIMEOUT * 2);
        let started = tokio::time::Instant::now();
        let slow = futures_util::stream::unfold((), |()| async {
            tokio::time::sleep(Duration::from_secs(1)).await;
            Some((
                Ok::<_, actix_web::error::PayloadError>(Bytes::from_static(b"a")),
                (),
            ))
        });
        let slow = dev::Payload::from(Box::pin(slow) as Pin<Box<dyn Stream<Item = _>>>);
        assert_eq!(
            status(read(slow).await.unwrap_err()),
            StatusCode::REQUEST_TIMEOUT
        );
        assert!(started.elapsed() <= super::CONTROL_BODY_TOTAL_TIMEOUT * 2);
    }

    #[test]
    fn every_form_is_read_within_those_limits() {
        for (name, source) in [
            ("admin", include_str!("routes/admin.rs")),
            ("auth", include_str!("routes/auth.rs")),
            ("files", include_str!("routes/files.rs")),
            ("invitations", include_str!("routes/invitations.rs")),
            ("profile", include_str!("routes/profile.rs")),
            ("share links", include_str!("routes/share_links.rs")),
            ("vault", include_str!("routes/vault.rs")),
        ] {
            let unlimited = ["web::", "Form<"].concat();
            assert!(!source.contains(&unlimited), "{name}");
        }
    }

    #[actix_web::test]
    #[ignore = "requires an initialized PostgreSQL test database"]
    async fn slow_control_body_releases_pool_and_honors_session_revocation() {
        use actix_web::{FromRequest, cookie::Cookie, test::TestRequest, web};
        use futures_util::Stream;
        use std::pin::Pin;
        let state = crate::state::database_test_state(1).await;
        let suffix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let user = format!("usr_body_{suffix}");
        let session = format!("ses_body_{suffix}");
        let token = format!("body-token-{suffix}");
        let hash = hash_session_token(&token);
        state.db.execute("INSERT INTO users(id,username,password_hash,role,status) VALUES($1,$1,'test','user','active')", &[&user]).await.unwrap();
        state.db.execute("INSERT INTO sessions(id,user_id,token_hash,csrf_token,expires_at) VALUES($1,$2,$3,'csrf',now()+interval '1 hour')", &[&session,&user,&hash.as_slice()]).await.unwrap();
        let request = TestRequest::post()
            .app_data(state.clone())
            .insert_header(("content-type", "application/json"))
            .cookie(Cookie::new(SESSION_COOKIE, token))
            .to_http_request();
        let (send, receive) = tokio::sync::oneshot::channel::<()>();
        let stream = futures_util::stream::once(async move {
            receive.await.unwrap();
            Ok::<_, actix_web::error::PayloadError>(Bytes::from_static(br#"{"value":"ok"}"#))
        });
        let payload = dev::Payload::from(Box::pin(stream) as Pin<Box<dyn Stream<Item = _>>>);
        let (authenticated_send, authenticated_receive) = tokio::sync::oneshot::channel();
        let slow = crate::db::scope_request(async {
            require_principal(&state, &request).await.unwrap();
            authenticated_send.send(()).unwrap();
            let mut payload = payload;
            let payload = web::Payload::from_request(&request, &mut payload)
                .await
                .unwrap();
            let failure = super::parse_json_body::<JsonProbe>(&request, payload, 1024)
                .await
                .unwrap_err();
            assert_eq!(
                failure.as_response_error().status_code(),
                StatusCode::UNAUTHORIZED
            );
        });
        let concurrent = async {
            authenticated_receive.await.unwrap();
            tokio::task::yield_now().await;
            tokio::time::timeout(
                Duration::from_millis(150),
                state.db.query_one("SELECT 1", &[]),
            )
            .await
            .expect("slow body must release the only connection")
            .unwrap();
            state
                .db
                .execute("DELETE FROM sessions WHERE id=$1", &[&session])
                .await
                .unwrap();
            send.send(()).unwrap();
        };
        tokio::join!(slow, concurrent);
        assert_eq!(state.db.status().available, state.db.status().size);

        // A body that is already there is not a wait, but giving up the
        // connection before it is: the session may have been revoked since.
        let token = format!("body-token-present-{suffix}");
        let hash = hash_session_token(&token);
        state.db.execute("INSERT INTO sessions(id,user_id,token_hash,csrf_token,expires_at) VALUES($1,$2,$3,'csrf',now()+interval '1 hour')", &[&session,&user,&hash.as_slice()]).await.unwrap();
        for waited in [false, true] {
            let (request, payload) = TestRequest::post()
                .app_data(state.clone())
                .insert_header(("content-type", "application/json"))
                .cookie(Cookie::new(SESSION_COOKIE, token.clone()))
                .set_payload(r#"{"value":"ok"}"#)
                .to_http_parts();
            let (parsed, checkouts) = crate::db::scope_request(async {
                require_principal(&state, &request).await.unwrap();
                if waited {
                    crate::db::release_request_connection().await;
                    state
                        .db
                        .execute("DELETE FROM sessions WHERE id=$1", &[&session])
                        .await
                        .unwrap();
                    crate::db::release_request_connection().await;
                }
                let payload = body_of(&request, payload).await;
                parse_json_body::<JsonProbe>(&request, payload, 1024).await
            })
            .await;
            if waited {
                assert_eq!(
                    parsed.unwrap_err().as_response_error().status_code(),
                    StatusCode::UNAUTHORIZED
                );
            } else {
                assert_eq!(parsed.unwrap().value, "ok");
                assert_eq!(checkouts, 1);
            }
        }
        state
            .db
            .execute("DELETE FROM users WHERE id=$1", &[&user])
            .await
            .unwrap();
    }
}
