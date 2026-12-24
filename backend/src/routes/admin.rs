use actix_web::http::header::LOCATION;
use actix_web::{HttpRequest, HttpResponse, Result, error, web};
use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};

use crate::auth::{
    AuthUser, ControlForm, SessionPrincipal, SessionRecheck, is_valid_username, normalize_username,
    parse_json_body, require_admin, require_admin_user, require_csrf, require_header_csrf,
};
use crate::credentials::NewCredential;
use crate::pipeline::{Outcome, Statement, pipeline_all, statement};
use crate::state::AppState;
use crate::timestamps;

use super::avatar;

const INVITATION_LIFETIME_DAYS: i64 = 7;
const ADMIN_USER_MUTATION_LOCK_ID: i64 = 4_132_591_101;
const DEFAULT_ADMIN_PAGE_SIZE: usize = 50;
const MAX_ADMIN_PAGE_SIZE: usize = 100;
const CREATE_INVITATION_QUERY: &str = r#"
    WITH decision AS MATERIALIZED (
      SELECT EXISTS (
               SELECT 1
               FROM users
               WHERE lower(username) = lower($1)
             ) AS user_exists
    ), inserted AS (
      INSERT INTO invitations (
        id, invited_username, role, token_hash, created_by, expires_at
      )
      SELECT gen_random_uuid()::text,
             $1,
             $2,
             encode(digest($3::text, 'sha256'), 'hex'),
             $4,
             now() + ($5::bigint * interval '1 day')
      FROM decision
      WHERE NOT decision.user_exists
      ON CONFLICT (lower(invited_username)) WHERE status = 'pending'
      DO UPDATE SET
        invited_username = EXCLUDED.invited_username,
        role = EXCLUDED.role,
        token_hash = EXCLUDED.token_hash,
        created_by = EXCLUDED.created_by,
        expires_at = EXCLUDED.expires_at,
        accepted_at = NULL,
        created_at = now()
      WHERE invitations.expires_at <= now()
      RETURNING id
    )
    SELECT decision.user_exists,
           NOT decision.user_exists
             AND NOT EXISTS (SELECT 1 FROM inserted) AS invitation_exists,
           EXISTS (SELECT 1 FROM inserted) AS inserted
    FROM decision
"#;
// The admin knows this password, so the account's owner has to choose another
// one before it gets a vault.
const CREATE_ONE_PASSWORD_USER_QUERY: &str = r#"
    WITH inserted AS (
      INSERT INTO users (
        id, username, password_hash, role, status, auth_version, auth_kdf_salt,
        password_salt, password_change_required
      )
      VALUES (gen_random_uuid()::text, $1, $2, $3, 'active', $4, $5, $6, TRUE)
      ON CONFLICT DO NOTHING
      RETURNING username
    ), accepted_invitations AS (
      UPDATE invitations
      SET status = 'accepted', accepted_at = now()
      WHERE lower(invited_username) = lower($1)
        AND status = 'pending'
        AND EXISTS (SELECT 1 FROM inserted)
      RETURNING id
    )
    SELECT EXISTS (SELECT 1 FROM inserted) AS inserted,
           (SELECT count(*) FROM accepted_invitations) AS accepted_invitations
"#;
// An invitation is only as good as the admin who sent it. The statements that
// take the admin role or the account away therefore also revoke what that admin
// has pending, and accepting an invitation checks its sender again.
const UPDATE_USER_ROLE_QUERY: &str = "
    WITH target AS MATERIALIZED (
      SELECT users.id, users.role, users.status
      FROM users
      WHERE users.id = $1
      FOR UPDATE
    ), decision AS MATERIALIZED (
      SELECT target.*,
             target.role = 'admin'
             AND target.status = 'active'
             AND $2::text <> 'admin'
             AND (
               SELECT count(*) FROM users
               WHERE role = 'admin' AND status = 'active'
             ) <= 1 AS last_admin_blocked
      FROM target
    ), updated AS (
      UPDATE users
      SET role = $2, updated_at = now()
      FROM decision
      WHERE users.id = decision.id
        AND NOT decision.last_admin_blocked
      RETURNING users.id
    ), revoked_invitations AS (
      UPDATE invitations
      SET status = 'revoked'
      WHERE created_by IN (SELECT id FROM updated)
        AND status = 'pending'
        AND $2::text <> 'admin'
      RETURNING id
    )
    SELECT EXISTS (SELECT 1 FROM target) AS target_exists,
           COALESCE((SELECT last_admin_blocked FROM decision), FALSE)
             AS last_admin_blocked,
           EXISTS (SELECT 1 FROM updated) AS updated
";
const UPDATE_USER_STATUS_QUERY: &str = "
    WITH target AS MATERIALIZED (
      SELECT users.id, users.role, users.status
      FROM users
      WHERE users.id = $1
      FOR UPDATE
    ), decision AS MATERIALIZED (
      SELECT target.*,
             target.role = 'admin'
             AND target.status = 'active'
             AND $2::text = 'disabled'
             AND (
               SELECT count(*) FROM users
               WHERE role = 'admin' AND status = 'active'
             ) <= 1 AS last_admin_blocked
      FROM target
    ), updated AS (
      UPDATE users
      SET status = $2, updated_at = now()
      FROM decision
      WHERE users.id = decision.id
        AND NOT decision.last_admin_blocked
      RETURNING users.id
    ), revoked_invitations AS (
      UPDATE invitations
      SET status = 'revoked'
      WHERE created_by IN (SELECT id FROM updated)
        AND status = 'pending'
        AND $2::text = 'disabled'
      RETURNING id
    )
    SELECT EXISTS (SELECT 1 FROM target) AS target_exists,
           COALESCE((SELECT last_admin_blocked FROM decision), FALSE)
             AS last_admin_blocked,
           EXISTS (SELECT 1 FROM updated) AS updated
";
// With sign-in version 1 the credential contains the name, so under another
// name the right password would no longer be accepted.
const UPDATE_USER_QUERY: &str = "
    WITH target AS MATERIALIZED (
      SELECT users.id, users.username, users.role, users.status, users.auth_version
      FROM users
      WHERE users.id = $1
      FOR UPDATE
    ), decision AS MATERIALIZED (
      SELECT target.*,
             target.auth_version = 1
             AND lower(target.username) <> lower($2) AS username_in_password,
             target.role = 'admin'
             AND target.status = 'active'
             AND ($4::text <> 'admin' OR $5::text <> 'active')
             AND (
               SELECT count(*) FROM users
               WHERE role = 'admin' AND status = 'active'
             ) <= 1 AS last_admin_blocked,
             EXISTS (
               SELECT 1 FROM users AS existing
               WHERE lower(existing.username) = lower($2)
                 AND existing.id <> target.id
             ) AS username_in_use
      FROM target
    ), updated AS (
      UPDATE users
      SET username = $2,
          display_name = $3,
          role = $4,
          status = $5,
          updated_at = now()
      FROM decision
      WHERE users.id = decision.id
        AND NOT decision.last_admin_blocked
        AND NOT decision.username_in_use
        AND NOT decision.username_in_password
      RETURNING users.id
    ), revoked_invitations AS (
      UPDATE invitations
      SET status = 'revoked'
      WHERE created_by IN (SELECT id FROM updated)
        AND status = 'pending'
        AND ($4::text <> 'admin' OR $5::text <> 'active')
      RETURNING id
    )
    SELECT EXISTS (SELECT 1 FROM target) AS target_exists,
           COALESCE((SELECT last_admin_blocked FROM decision), FALSE)
             AS last_admin_blocked,
           COALESCE((SELECT username_in_use FROM decision), FALSE)
             AS username_in_use,
           COALESCE((SELECT username_in_password FROM decision), FALSE)
             AS username_in_password,
           EXISTS (SELECT 1 FROM updated) AS updated
";
// Disabling an account also ends its sessions. Otherwise a session taken before
// the account was disabled would work again the moment it is re-enabled. This
// runs after the statement that disables it, which may have waited for a sign-in
// whose session it cannot see.
const END_SESSIONS_OF_INACTIVE_USER_QUERY: &str = "
    DELETE FROM sessions
    WHERE user_id = $1
      AND EXISTS (SELECT 1 FROM users WHERE id = $1 AND status <> 'active')
";
const EXPIRE_INVITATIONS_QUERY: &str = "
    UPDATE invitations
    SET status = 'expired'
    WHERE status = 'pending'
      AND expires_at <= now()
      AND lower(invited_username) = (
        SELECT lower(invited_username)
        FROM invitations
        WHERE id = $1
      )
";
// The new link comes from the admin who asked for it, and stays valid as long
// as that one is an admin.
const ROTATE_INVITATION_QUERY: &str = "
    UPDATE invitations AS target
    SET token_hash = encode(digest($1::text, 'sha256'), 'hex'),
        status = 'pending',
        created_by = $4,
        expires_at = now() + ($2::bigint * interval '1 day'),
        accepted_at = NULL
    WHERE target.id = $3
      AND target.status <> 'accepted'
      AND NOT EXISTS (
        SELECT 1
        FROM invitations AS existing
        WHERE existing.id <> target.id
          AND lower(existing.invited_username) = lower(target.invited_username)
          AND existing.status = 'pending'
          AND existing.expires_at > now()
      )
";
const REVOKE_INVITATION_QUERY: &str = "
    UPDATE invitations
    SET status = 'revoked'
    WHERE id = $1
      AND status = 'pending'
";
const DELETE_USER_QUERY: &str = "
    WITH target AS MATERIALIZED (
      SELECT users.id, users.role, users.status
      FROM users
      WHERE users.id = $1
      FOR UPDATE
    ), decision AS MATERIALIZED (
      SELECT target.*,
             target.role = 'admin'
             AND target.status = 'active'
             AND (
               SELECT count(*) FROM users
               WHERE role = 'admin' AND status = 'active'
             ) <= 1 AS last_admin_blocked
      FROM target
    ), updated AS (
      UPDATE users
      SET status = 'deleting', updated_at = now()
      FROM decision
      WHERE users.id = decision.id
        AND NOT decision.last_admin_blocked
      RETURNING users.id
    ), revoked_invitations AS (
      UPDATE invitations
      SET status = 'revoked'
      WHERE created_by IN (SELECT id FROM updated)
        AND status = 'pending'
      RETURNING id
    ), queued AS (
      INSERT INTO user_deletion_jobs (
        user_id, phase, available_at, locked_until, last_error, updated_at
      )
      SELECT id, 'file_uploads', now(), NULL, NULL, now()
      FROM updated
      ON CONFLICT (user_id) DO UPDATE SET
        available_at = LEAST(user_deletion_jobs.available_at, now()),
        updated_at = now()
      RETURNING user_id
    )
    SELECT EXISTS (SELECT 1 FROM target) AS target_exists,
           COALESCE((SELECT last_admin_blocked FROM decision), FALSE)
             AS last_admin_blocked,
           EXISTS (SELECT 1 FROM updated) AS updated,
           EXISTS (SELECT 1 FROM queued) AS queued
";

#[derive(Serialize)]
struct AdminSessionResponse {
    user: AuthUser,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AdminUsersResponse {
    users: Vec<AdminUser>,
    invitations: Vec<Invitation>,
    summary: AdminUsersSummary,
    users_next_cursor: Option<String>,
    users_has_more: bool,
    invitations_next_cursor: Option<String>,
    invitations_has_more: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AdminUsersSummary {
    total_users: i64,
    active_users: i64,
    admins: i64,
    pending_invites: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AdminUser {
    id: String,
    username: String,
    display_name: Option<String>,
    role: String,
    status: String,
    profile_image_url: Option<String>,
    created_at: String,
    updated_at: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Invitation {
    id: String,
    invited_username: String,
    role: String,
    status: String,
    created_by_username: String,
    expires_at: String,
    created_at: String,
}

#[derive(Deserialize)]
pub(crate) struct AdminUsersQuery {
    users_cursor: Option<String>,
    invitations_cursor: Option<String>,
    q: Option<String>,
    limit: Option<usize>,
}

struct AdminPage<T> {
    items: Vec<T>,
    next_cursor: Option<String>,
    has_more: bool,
}

#[derive(Deserialize, Serialize)]
struct AdminCursor {
    kind: String,
    query: Option<String>,
    created_at: String,
    id: String,
}

#[derive(Deserialize)]
pub(crate) struct InvitationForm {
    username: String,
    role: String,
    csrf_token: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct CreateOnePasswordUserRequest {
    username: String,
    credential: String,
    salt: String,
    auth_version: Option<i16>,
    role: String,
}

#[derive(Deserialize)]
pub(crate) struct RoleForm {
    role: String,
    csrf_token: String,
}

#[derive(Deserialize)]
pub(crate) struct StatusForm {
    status: String,
    csrf_token: String,
}

#[derive(Deserialize)]
pub(crate) struct UpdateUserForm {
    username: String,
    display_name: String,
    role: String,
    status: String,
    csrf_token: String,
}

#[derive(Deserialize)]
pub(crate) struct CsrfForm {
    csrf_token: String,
}

struct AdminMutationOutcome {
    target_exists: bool,
    last_admin_blocked: bool,
    username_in_use: bool,
    username_in_password: bool,
    updated: bool,
    queued: bool,
}

pub async fn me(state: web::Data<AppState>, request: HttpRequest) -> Result<HttpResponse> {
    let user = require_admin_user(&state, &request).await?;

    Ok(HttpResponse::Ok().json(AdminSessionResponse { user }))
}

pub async fn users(
    state: web::Data<AppState>,
    request: HttpRequest,
    query: web::Query<AdminUsersQuery>,
) -> Result<HttpResponse> {
    require_admin(&state, &request).await?;

    let page_size = query
        .limit
        .unwrap_or(DEFAULT_ADMIN_PAGE_SIZE)
        .clamp(1, MAX_ADMIN_PAGE_SIZE);
    let search = query
        .q
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(|value| value.chars().take(100).collect::<String>());
    // All three reads share the request-scoped client and can be pipelined by
    // tokio-postgres instead of paying three serial network round trips.
    let (users, invitations, summary) = futures_util::try_join!(
        list_users(
            &state,
            query.users_cursor.as_deref(),
            search.as_deref(),
            page_size,
        ),
        list_invitations(
            &state,
            query.invitations_cursor.as_deref(),
            search.as_deref(),
            page_size,
        ),
        load_admin_summary(&state),
    )?;

    Ok(HttpResponse::Ok().json(AdminUsersResponse {
        users: users.items,
        invitations: invitations.items,
        summary,
        users_next_cursor: users.next_cursor,
        users_has_more: users.has_more,
        invitations_next_cursor: invitations.next_cursor,
        invitations_has_more: invitations.has_more,
    }))
}

pub async fn create_invitation(
    state: web::Data<AppState>,
    request: HttpRequest,
    form: ControlForm<InvitationForm>,
) -> Result<HttpResponse> {
    let current_user = require_admin(&state, &request).await?;
    require_csrf(&state, &request, &form.csrf_token).await?;
    let username = normalize_username(&form.username);
    let role = normalize_role(&form.role);

    if !is_valid_username(&username) {
        return Ok(redirect("/users?invite=invalid-username"));
    }

    let Some(role) = role else {
        return Ok(redirect("/users?invite=invalid-role"));
    };

    let token = create_token()?;
    let expires_after_days = INVITATION_LIFETIME_DAYS;
    let outcomes = mutate(
        &state,
        &request,
        &current_user,
        vec![
            statement(CREATE_INVITATION_QUERY)
                .bind(username)
                .bind(role)
                .bind(token.as_str())
                .bind(current_user.id.as_str())
                .bind(expires_after_days),
        ],
    )
    .await?;
    let outcome = only_row(&outcomes)?;
    if outcome.get("user_exists") {
        return Ok(redirect("/users?invite=user-exists"));
    }
    if !outcome.get::<_, bool>("inserted") {
        return Ok(redirect("/users?invite=invite-exists"));
    }

    Ok(redirect(invitation_created_location(&token)))
}

pub async fn create_one_password_user(
    state: web::Data<AppState>,
    request: HttpRequest,
    body: web::Payload,
) -> Result<HttpResponse> {
    let current_user = require_admin(&state, &request).await?;
    require_header_csrf(&state, &request).await?;
    let body = parse_json_body::<CreateOnePasswordUserRequest>(&request, body, 2 * 1024).await?;
    let username = normalize_username(&body.username);
    let Some(role) = normalize_role(&body.role) else {
        return Ok(HttpResponse::BadRequest().body("role is invalid"));
    };
    if !is_valid_username(&username) {
        return Ok(HttpResponse::BadRequest().body("username is invalid"));
    }
    let new = NewCredential::new(body.credential, &body.salt, body.auth_version)?;
    state.db.release_request_connection().await;
    let password_hash =
        state.passwords.hash(&new.credential).await.map_err(|_| {
            error::ErrorServiceUnavailable("password service temporarily unavailable")
        })?;
    let outcomes = mutate(
        &state,
        &request,
        &current_user,
        vec![
            statement(CREATE_ONE_PASSWORD_USER_QUERY)
                .bind(username)
                .bind(password_hash)
                .bind(role)
                .bind(new.version)
                .bind(new.first_salt())
                .bind(new.second_salt()),
        ],
    )
    .await?;
    if !only_row(&outcomes)?.get::<_, bool>("inserted") {
        return Ok(HttpResponse::Conflict().body("username already exists"));
    }
    Ok(HttpResponse::Created().finish())
}

pub async fn update_user_role(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<String>,
    form: ControlForm<RoleForm>,
) -> Result<HttpResponse> {
    let current_user = require_admin(&state, &request).await?;
    require_csrf(&state, &request, &form.csrf_token).await?;
    let target_user_id = path.into_inner();
    let Some(role) = normalize_role(&form.role) else {
        return Ok(redirect("/users?user=invalid-role"));
    };

    if target_user_id == current_user.id && role != "admin" {
        return Ok(redirect("/users?user=self-protected"));
    }

    let outcomes = mutate(
        &state,
        &request,
        &current_user,
        vec![
            statement(UPDATE_USER_ROLE_QUERY)
                .bind(target_user_id)
                .bind(role),
        ],
    )
    .await?;
    let outcome = admin_mutation_outcome(only_row(&outcomes)?);
    if let Some(response) = admin_mutation_failure(&outcome)? {
        return Ok(response);
    }
    if !outcome.updated {
        return Err(error::ErrorInternalServerError(
            "admin role was not updated",
        ));
    }
    Ok(redirect("/users?user=updated"))
}

pub async fn update_user_status(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<String>,
    form: ControlForm<StatusForm>,
) -> Result<HttpResponse> {
    let current_user = require_admin(&state, &request).await?;
    require_csrf(&state, &request, &form.csrf_token).await?;
    let target_user_id = path.into_inner();
    let Some(status) = normalize_status(&form.status) else {
        return Ok(redirect("/users?user=invalid-status"));
    };

    if target_user_id == current_user.id && status == "disabled" {
        return Ok(redirect("/users?user=self-protected"));
    }

    let outcomes = mutate(
        &state,
        &request,
        &current_user,
        vec![
            statement(UPDATE_USER_STATUS_QUERY)
                .bind(target_user_id.as_str())
                .bind(status),
            statement(END_SESSIONS_OF_INACTIVE_USER_QUERY).bind(target_user_id.as_str()),
        ],
    )
    .await?;
    let outcome = admin_mutation_outcome(only_row(&outcomes)?);
    if let Some(response) = admin_mutation_failure(&outcome)? {
        return Ok(response);
    }
    if !outcome.updated {
        return Err(error::ErrorInternalServerError(
            "admin status was not updated",
        ));
    }
    Ok(redirect("/users?user=updated"))
}

pub async fn update_user(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<String>,
    form: ControlForm<UpdateUserForm>,
) -> Result<HttpResponse> {
    let current_user = require_admin(&state, &request).await?;
    require_csrf(&state, &request, &form.csrf_token).await?;
    let target_user_id = path.into_inner();
    let username = normalize_username(&form.username);
    let display_name = normalize_display_name(&form.display_name);
    let Some(role) = normalize_role(&form.role) else {
        return Ok(redirect("/users?user=invalid-role"));
    };
    let Some(status) = normalize_status(&form.status) else {
        return Ok(redirect("/users?user=invalid-status"));
    };

    if !is_valid_username(&username) {
        return Ok(redirect("/users?user=invalid-username"));
    }

    if target_user_id == current_user.id && (role != "admin" || status != "active") {
        return Ok(redirect("/users?user=self-protected"));
    }

    let outcomes = mutate(
        &state,
        &request,
        &current_user,
        vec![
            statement(UPDATE_USER_QUERY)
                .bind(target_user_id.as_str())
                .bind(username)
                .bind(display_name)
                .bind(role)
                .bind(status),
            statement(END_SESSIONS_OF_INACTIVE_USER_QUERY).bind(target_user_id.as_str()),
        ],
    )
    .await?;
    let outcome = admin_mutation_outcome(only_row(&outcomes)?);
    if let Some(response) = admin_mutation_failure(&outcome)? {
        return Ok(response);
    }
    if outcome.username_in_use {
        return Ok(redirect("/users?user=user-exists"));
    }
    if outcome.username_in_password {
        return Ok(redirect("/users?user=sign-in-first"));
    }
    if !outcome.updated {
        return Err(error::ErrorInternalServerError(
            "admin user was not updated",
        ));
    }
    Ok(redirect("/users?user=updated"))
}

pub async fn delete_user(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<String>,
    form: ControlForm<CsrfForm>,
) -> Result<HttpResponse> {
    let current_user = require_admin(&state, &request).await?;
    require_csrf(&state, &request, &form.csrf_token).await?;
    let target_user_id = path.into_inner();

    if target_user_id == current_user.id {
        return Ok(redirect("/users?user=self-protected"));
    }

    let outcomes = mutate(
        &state,
        &request,
        &current_user,
        vec![
            statement(DELETE_USER_QUERY).bind(target_user_id.as_str()),
            statement(END_SESSIONS_OF_INACTIVE_USER_QUERY).bind(target_user_id.as_str()),
        ],
    )
    .await?;
    let outcome = admin_mutation_outcome(only_row(&outcomes)?);
    if let Some(response) = admin_mutation_failure(&outcome)? {
        return Ok(response);
    }
    if !outcome.updated || !outcome.queued {
        return Err(error::ErrorInternalServerError(
            "user deletion job was not queued",
        ));
    }

    Ok(redirect("/users?user=deleted"))
}

pub async fn user_avatar(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<String>,
) -> Result<HttpResponse> {
    require_admin(&state, &request).await?;
    let user_id = path.into_inner();
    avatar::load(&state, &request, &user_id, timestamps::version_micros).await
}

pub async fn rotate_invitation(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<String>,
    form: ControlForm<CsrfForm>,
) -> Result<HttpResponse> {
    let current_user = require_admin(&state, &request).await?;
    require_csrf(&state, &request, &form.csrf_token).await?;
    let invitation_id = path.into_inner();
    let token = create_token()?;
    let outcomes = mutate(
        &state,
        &request,
        &current_user,
        vec![
            statement(EXPIRE_INVITATIONS_QUERY).bind(invitation_id.as_str()),
            statement(ROTATE_INVITATION_QUERY)
                .bind(token.as_str())
                .bind(INVITATION_LIFETIME_DAYS)
                .bind(invitation_id.as_str())
                .bind(current_user.id.as_str()),
        ],
    )
    .await?;

    if outcomes.last().is_none_or(|rotated| rotated.affected == 0) {
        return Ok(redirect("/users?invite=missing"));
    }

    Ok(redirect(invitation_created_location(&token)))
}

pub async fn revoke_invitation(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<String>,
    form: ControlForm<CsrfForm>,
) -> Result<HttpResponse> {
    let current_user = require_admin(&state, &request).await?;
    require_csrf(&state, &request, &form.csrf_token).await?;
    mutate(
        &state,
        &request,
        &current_user,
        vec![statement(REVOKE_INVITATION_QUERY).bind(path.into_inner())],
    )
    .await?;

    Ok(redirect("/users?invite=revoked"))
}

/// Runs the statements of an admin's change in one transaction and answers their
/// outcomes, in order.
///
/// The lock comes first and in a statement of its own. A statement goes by what
/// was stored when it began, even if it then waits, so only the ones after the
/// lock see what the change before this one did. One of them checks that whoever
/// asks is still signed in as an admin, and nothing is kept unless that holds.
async fn mutate(
    state: &AppState,
    request: &HttpRequest,
    admin: &SessionPrincipal,
    changes: Vec<Statement<'_>>,
) -> Result<Vec<Outcome>> {
    let recheck = SessionRecheck::new(state, request, admin)?;
    let mut statements = vec![
        statement("SELECT pg_advisory_xact_lock($1)").bind(ADMIN_USER_MUTATION_LOCK_ID),
        recheck.statement(),
    ];
    statements.extend(changes);

    state.db.release_request_connection().await;
    let mut client = state.db.get().await.map_err(crate::db::http_error)?;
    let transaction = client
        .transaction()
        .await
        .map_err(error::ErrorInternalServerError)?;
    let mut outcomes = pipeline_all(&transaction, &statements)
        .await
        .map_err(error::ErrorInternalServerError)?;
    let changed = outcomes.split_off(2);
    recheck.confirm(&outcomes[1])?;
    transaction
        .commit()
        .await
        .map_err(error::ErrorInternalServerError)?;
    Ok(changed)
}

/// The row of a change that answers what it decided.
fn only_row(outcomes: &[Outcome]) -> Result<&tokio_postgres::Row> {
    outcomes
        .first()
        .and_then(Outcome::first)
        .ok_or_else(|| error::ErrorInternalServerError("admin mutation gave no answer"))
}

async fn list_users(
    state: &AppState,
    encoded_cursor: Option<&str>,
    search: Option<&str>,
    page_size: usize,
) -> Result<AdminPage<AdminUser>> {
    let cursor = decode_admin_cursor(encoded_cursor, "users", search)?;
    let search_pattern = search.map(literal_ilike_pattern);
    let normalized_search = search.map(str::to_ascii_lowercase);
    let exact_role = normalized_search
        .as_deref()
        .filter(|value| matches!(*value, "admin" | "user"));
    let exact_status = normalized_search
        .as_deref()
        .filter(|value| matches!(*value, "active" | "disabled"));
    let cursor_date = cursor.as_ref().map(|value| value.created_at.clone());
    let cursor_id = cursor.as_ref().map(|value| value.id.clone());
    let row_limit = i64::try_from(page_size + 1)
        .map_err(|_| error::ErrorInternalServerError("invalid admin page size"))?;
    let mut rows = state
        .db
        .query(
            "
                SELECT
                  id,
                  username,
                  display_name,
                  role,
                  status,
                  profile_image_bytes IS NOT NULL AS has_profile_image,
                  COALESCE(profile_image_updated_at, updated_at)
                    AS profile_image_version_at,
                  created_at,
                  updated_at,
                  created_at AS cursor_created_at
                FROM users
                WHERE status <> 'deleting'
                  AND (
                  $1::text IS NULL
                  OR username ILIKE $1 ESCAPE '\\'
                  OR COALESCE(display_name, '') ILIKE $1 ESCAPE '\\'
                  OR role = $5
                  OR status = $6
                )
                  AND (
                    $2::text IS NULL
                    OR created_at > $2::text::timestamptz
                    OR (created_at = $2::text::timestamptz AND id > $3)
                  )
                ORDER BY created_at ASC, id ASC
                LIMIT $4
            ",
            &[
                &search_pattern,
                &cursor_date,
                &cursor_id,
                &row_limit,
                &exact_role,
                &exact_status,
            ],
        )
        .await
        .map_err(crate::db::http_error)?;
    let has_more = rows.len() > page_size;
    rows.truncate(page_size);
    let next_cursor = if has_more {
        rows.last()
            .map(|row| {
                encode_admin_cursor(&AdminCursor {
                    kind: "users".to_owned(),
                    query: search.map(str::to_owned),
                    created_at: timestamps::cursor(row.get("cursor_created_at")),
                    id: row.get("id"),
                })
            })
            .transpose()?
    } else {
        None
    };

    let items = rows
        .into_iter()
        .map(|row| {
            let id: String = row.get("id");
            let has_profile_image: bool = row.get("has_profile_image");
            let profile_image_version =
                timestamps::version_micros(row.get("profile_image_version_at"));
            let profile_image_url = has_profile_image
                .then(|| format!("/api/admin/users/{id}/avatar?v={profile_image_version}"));

            AdminUser {
                id,
                username: row.get("username"),
                display_name: row.get("display_name"),
                role: row.get("role"),
                status: row.get("status"),
                profile_image_url,
                created_at: timestamps::api(row.get("created_at")),
                updated_at: timestamps::api(row.get("updated_at")),
            }
        })
        .collect();

    Ok(AdminPage {
        items,
        next_cursor,
        has_more,
    })
}

async fn list_invitations(
    state: &AppState,
    encoded_cursor: Option<&str>,
    search: Option<&str>,
    page_size: usize,
) -> Result<AdminPage<Invitation>> {
    let cursor = decode_admin_cursor(encoded_cursor, "invitations", search)?;
    let search_pattern = search.map(literal_ilike_pattern);
    let normalized_search = search.map(str::to_ascii_lowercase);
    let exact_role = normalized_search
        .as_deref()
        .filter(|value| matches!(*value, "admin" | "user"));
    let exact_status = normalized_search
        .as_deref()
        .filter(|value| matches!(*value, "pending" | "accepted" | "revoked" | "expired"));
    let cursor_date = cursor.as_ref().map(|value| value.created_at.clone());
    let cursor_id = cursor.as_ref().map(|value| value.id.clone());
    let row_limit = i64::try_from(page_size + 1)
        .map_err(|_| error::ErrorInternalServerError("invalid admin page size"))?;
    let mut rows = if search_pattern.is_some() {
        state
            .db
            .query(
                "
                    WITH candidate_ids AS MATERIALIZED (
                      (
                        SELECT invitations.id, invitations.created_at
                        FROM invitations
                        WHERE invitations.invited_username ILIKE $1 ESCAPE '\\'
                          AND (
                            $2::text IS NULL
                            OR invitations.created_at < $2::text::timestamptz
                            OR (invitations.created_at = $2::text::timestamptz AND invitations.id < $3)
                          )
                        ORDER BY invitations.created_at DESC, invitations.id DESC
                        LIMIT $4
                      )
                      UNION
                      (
                        SELECT invitations.id, invitations.created_at
                        FROM users
                        INNER JOIN invitations ON invitations.created_by = users.id
                        WHERE users.status <> 'deleting'
                          AND users.username ILIKE $1 ESCAPE '\\'
                          AND (
                            $2::text IS NULL
                            OR invitations.created_at < $2::text::timestamptz
                            OR (invitations.created_at = $2::text::timestamptz AND invitations.id < $3)
                          )
                        ORDER BY invitations.created_at DESC, invitations.id DESC
                        LIMIT $4
                      )
                      UNION
                      (
                        SELECT invitations.id, invitations.created_at
                        FROM invitations
                        WHERE invitations.role = $5
                          AND (
                            $2::text IS NULL
                            OR invitations.created_at < $2::text::timestamptz
                            OR (invitations.created_at = $2::text::timestamptz AND invitations.id < $3)
                          )
                        ORDER BY invitations.created_at DESC, invitations.id DESC
                        LIMIT $4
                      )
                      UNION
                      (
                        SELECT invitations.id, invitations.created_at
                        FROM invitations
                        WHERE invitations.status = $6
                          AND (
                            $2::text IS NULL
                            OR invitations.created_at < $2::text::timestamptz
                            OR (invitations.created_at = $2::text::timestamptz AND invitations.id < $3)
                          )
                        ORDER BY invitations.created_at DESC, invitations.id DESC
                        LIMIT $4
                      )
                    )
                    SELECT
                      invitations.id,
                      invitations.invited_username,
                      invitations.role,
                      invitations.status,
                      users.username AS created_by_username,
                      invitations.expires_at,
                      invitations.created_at,
                      invitations.created_at AS cursor_created_at
                    FROM candidate_ids
                    INNER JOIN invitations ON invitations.id = candidate_ids.id
                    INNER JOIN users ON users.id = invitations.created_by
                    ORDER BY candidate_ids.created_at DESC, candidate_ids.id DESC
                    LIMIT $4
                ",
                &[
                    &search_pattern,
                    &cursor_date,
                    &cursor_id,
                    &row_limit,
                    &exact_role,
                    &exact_status,
                ],
            )
            .await
    } else {
        state
            .db
            .query(
                "
                    SELECT
                      invitations.id,
                      invitations.invited_username,
                      invitations.role,
                      invitations.status,
                      users.username AS created_by_username,
                      invitations.expires_at,
                      invitations.created_at,
                      invitations.created_at AS cursor_created_at
                    FROM invitations
                    INNER JOIN users ON users.id = invitations.created_by
                    WHERE (
                      $1::text IS NULL
                      OR invitations.created_at < $1::text::timestamptz
                      OR (invitations.created_at = $1::text::timestamptz AND invitations.id < $2)
                    )
                    ORDER BY invitations.created_at DESC, invitations.id DESC
                    LIMIT $3
                ",
                &[&cursor_date, &cursor_id, &row_limit],
            )
            .await
    }
    .map_err(crate::db::http_error)?;
    let has_more = rows.len() > page_size;
    rows.truncate(page_size);
    let next_cursor = if has_more {
        rows.last()
            .map(|row| {
                encode_admin_cursor(&AdminCursor {
                    kind: "invitations".to_owned(),
                    query: search.map(str::to_owned),
                    created_at: timestamps::cursor(row.get("cursor_created_at")),
                    id: row.get("id"),
                })
            })
            .transpose()?
    } else {
        None
    };

    let items = rows
        .into_iter()
        .map(|row| Invitation {
            id: row.get("id"),
            invited_username: row.get("invited_username"),
            role: row.get("role"),
            status: row.get("status"),
            created_by_username: row.get("created_by_username"),
            expires_at: timestamps::api(row.get("expires_at")),
            created_at: timestamps::api(row.get("created_at")),
        })
        .collect();

    Ok(AdminPage {
        items,
        next_cursor,
        has_more,
    })
}

async fn load_admin_summary(state: &AppState) -> Result<AdminUsersSummary> {
    let row = state
        .db
        .query_one(
            "
                SELECT total_users, active_users, active_admins, pending_invitations
                FROM admin_directory_counters
                WHERE singleton = TRUE
            ",
            &[],
        )
        .await
        .map_err(crate::db::http_error)?;

    Ok(AdminUsersSummary {
        total_users: row.get("total_users"),
        active_users: row.get("active_users"),
        admins: row.get("active_admins"),
        pending_invites: row.get("pending_invitations"),
    })
}

fn literal_ilike_pattern(value: &str) -> String {
    let mut pattern = String::with_capacity(value.len() + 2);
    pattern.push('%');
    for character in value.chars() {
        if matches!(character, '\\' | '%' | '_') {
            pattern.push('\\');
        }
        pattern.push(character);
    }
    pattern.push('%');
    pattern
}

fn decode_admin_cursor(
    encoded: Option<&str>,
    expected_kind: &str,
    search: Option<&str>,
) -> Result<Option<AdminCursor>> {
    let Some(encoded) = encoded else {
        return Ok(None);
    };

    if encoded.len() > 1024 {
        return Err(error::ErrorBadRequest("invalid admin cursor"));
    }

    let bytes = URL_SAFE_NO_PAD
        .decode(encoded)
        .map_err(|_| error::ErrorBadRequest("invalid admin cursor"))?;
    let cursor = serde_json::from_slice::<AdminCursor>(&bytes)
        .map_err(|_| error::ErrorBadRequest("invalid admin cursor"))?;

    if cursor.kind != expected_kind || cursor.query.as_deref() != search {
        return Err(error::ErrorBadRequest(
            "admin cursor does not match this list",
        ));
    }

    Ok(Some(cursor))
}

fn encode_admin_cursor(cursor: &AdminCursor) -> Result<String> {
    let bytes = serde_json::to_vec(cursor).map_err(error::ErrorInternalServerError)?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

fn admin_mutation_outcome(row: &tokio_postgres::Row) -> AdminMutationOutcome {
    AdminMutationOutcome {
        target_exists: row.get("target_exists"),
        last_admin_blocked: row.get("last_admin_blocked"),
        username_in_use: row.try_get("username_in_use").unwrap_or(false),
        username_in_password: row.try_get("username_in_password").unwrap_or(false),
        updated: row.get("updated"),
        queued: row.try_get("queued").unwrap_or(false),
    }
}

fn admin_mutation_failure(outcome: &AdminMutationOutcome) -> Result<Option<HttpResponse>> {
    if !outcome.target_exists {
        return Ok(Some(redirect("/users?user=missing")));
    }
    if outcome.last_admin_blocked {
        return Ok(Some(redirect("/users?user=last-admin")));
    }

    Ok(None)
}

fn normalize_display_name(display_name: &str) -> Option<String> {
    let display_name = display_name
        .chars()
        .filter(|character| !character.is_control())
        .collect::<String>();
    let display_name = display_name.trim();

    if display_name.is_empty() {
        return None;
    }

    Some(display_name.chars().take(80).collect())
}

fn normalize_role(role: &str) -> Option<String> {
    match role {
        "admin" => Some("admin".to_owned()),
        "user" => Some("user".to_owned()),
        _ => None,
    }
}

fn normalize_status(status: &str) -> Option<String> {
    match status {
        "active" => Some("active".to_owned()),
        "disabled" => Some("disabled".to_owned()),
        _ => None,
    }
}

fn create_token() -> Result<String> {
    let mut bytes = [0_u8; 32];
    getrandom::fill(&mut bytes).map_err(error::ErrorInternalServerError)?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

/// The new token travels in the URL fragment, which the browser keeps to itself:
/// it is absent from the follow-up request, so no proxy or access log sees it.
fn invitation_created_location(token: &str) -> String {
    format!("/users?invite=created#invitation={token}")
}

fn redirect(location: impl AsRef<str>) -> HttpResponse {
    HttpResponse::SeeOther()
        .insert_header((LOCATION, location.as_ref().to_owned()))
        .finish()
}

#[cfg(test)]
mod tests {
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};

    use super::{
        ADMIN_USER_MUTATION_LOCK_ID, CREATE_INVITATION_QUERY, CREATE_ONE_PASSWORD_USER_QUERY,
        DELETE_USER_QUERY, END_SESSIONS_OF_INACTIVE_USER_QUERY, EXPIRE_INVITATIONS_QUERY,
        INVITATION_LIFETIME_DAYS, REVOKE_INVITATION_QUERY, ROTATE_INVITATION_QUERY,
        UPDATE_USER_QUERY, UPDATE_USER_ROLE_QUERY, UPDATE_USER_STATUS_QUERY,
        admin_mutation_outcome, invitation_created_location, literal_ilike_pattern,
    };

    #[test]
    fn admin_search_treats_wildcards_as_literal_text() {
        assert_eq!(literal_ilike_pattern(r"a%b_c\d"), r"%a\%b\_c\\d%");
    }

    #[test]
    fn directory_reads_remain_concurrent_and_exact_filters_are_normalized() {
        let source = include_str!("admin.rs");
        let handler = source
            .split_once("pub async fn users(")
            .and_then(|(_, tail)| tail.split_once("pub async fn create_invitation("))
            .map(|(handler, _)| handler)
            .expect("admin directory handler should remain inspectable");
        assert!(handler.contains("futures_util::try_join!("));
        assert!(handler.contains("load_admin_summary(&state)"));
        assert!(!source.contains(&("role ".to_owned() + "ILIKE")));
        assert!(!source.contains(&("status ".to_owned() + "ILIKE")));
        assert!(source.contains("OR role = $5"));
        assert!(source.contains("OR invitations.status = $6"));
    }

    #[test]
    fn a_new_invitation_token_stays_out_of_the_request_url() {
        let location = invitation_created_location("new-token");
        let (request_url, fragment) = location
            .split_once('#')
            .expect("the token belongs in the fragment");
        assert_eq!(request_url, "/users?invite=created");
        assert_eq!(fragment, "invitation=new-token");
    }

    #[test]
    fn admin_mutations_decide_after_the_lock_and_revoke_what_they_must() {
        for query in [
            UPDATE_USER_ROLE_QUERY,
            UPDATE_USER_STATUS_QUERY,
            UPDATE_USER_QUERY,
            DELETE_USER_QUERY,
        ] {
            // A lock inside the statement would be waited for with old data.
            assert!(!query.contains("pg_advisory_xact_lock"));
            assert!(query.contains("target AS MATERIALIZED"));
            assert_eq!(query.matches("UPDATE users").count(), 1);
            assert!(query.contains("RETURNING users.id"));
        }
        for (query, condition) in [
            (UPDATE_USER_ROLE_QUERY, "AND $2::text <> 'admin'"),
            (UPDATE_USER_STATUS_QUERY, "AND $2::text = 'disabled'"),
            (
                UPDATE_USER_QUERY,
                "AND ($4::text <> 'admin' OR $5::text <> 'active')",
            ),
            (DELETE_USER_QUERY, ""),
        ] {
            let revocation = query
                .split_once("revoked_invitations AS (")
                .and_then(|(_, tail)| tail.split_once("RETURNING id"))
                .expect("removing an admin must revoke their invitations")
                .0;
            assert!(revocation.contains("SET status = 'revoked'"));
            assert!(revocation.contains("created_by IN (SELECT id FROM updated)"));
            assert!(revocation.contains("status = 'pending'"));
            assert!(revocation.contains(condition));
        }

        assert!(UPDATE_USER_QUERY.contains("username_in_use"));
        assert!(DELETE_USER_QUERY.contains("INSERT INTO user_deletion_jobs"));

        let source = include_str!("admin.rs");
        for (start, end, ends_sessions) in [
            (
                "pub async fn create_invitation(",
                "pub async fn create_one_password_user(",
                false,
            ),
            (
                "pub async fn create_one_password_user(",
                "pub async fn update_user_role(",
                false,
            ),
            (
                "pub async fn update_user_role(",
                "pub async fn update_user_status(",
                false,
            ),
            (
                "pub async fn update_user_status(",
                "pub async fn update_user(",
                true,
            ),
            (
                "pub async fn update_user(",
                "pub async fn delete_user(",
                true,
            ),
            (
                "pub async fn delete_user(",
                "pub async fn user_avatar(",
                true,
            ),
            (
                "pub async fn rotate_invitation(",
                "pub async fn revoke_invitation(",
                false,
            ),
            ("pub async fn revoke_invitation(", "async fn mutate(", false),
        ] {
            let handler = source
                .split_once(start)
                .and_then(|(_, tail)| tail.split_once(end))
                .map(|(handler, _)| handler)
                .expect("admin mutation handler should remain inspectable");
            assert_eq!(handler.matches("mutate(").count(), 1, "{start}");
            assert!(!handler.contains(".db\n"), "{start}");
            assert_eq!(
                handler.contains("END_SESSIONS_OF_INACTIVE_USER_QUERY"),
                ends_sessions,
                "{start}"
            );
        }
        let mutate = source
            .split_once("async fn mutate(")
            .and_then(|(_, tail)| tail.split_once("fn only_row("))
            .map(|(helper, _)| helper)
            .expect("the shared mutation should remain inspectable");
        let lock = mutate.find("pg_advisory_xact_lock").unwrap();
        let recheck = mutate.find("recheck.statement()").unwrap();
        let changes = mutate.find("statements.extend(changes)").unwrap();
        let confirm = mutate.find("recheck.confirm(").unwrap();
        let commit = mutate.find(".commit()").unwrap();
        assert!(lock < recheck && recheck < changes && changes < confirm && confirm < commit);
    }

    #[test]
    fn admin_creation_paths_are_one_atomic_statement_after_validation() {
        assert!(CREATE_INVITATION_QUERY.contains("WITH decision AS"));
        assert!(
            CREATE_INVITATION_QUERY
                .contains("ON CONFLICT (lower(invited_username)) WHERE status = 'pending'")
        );
        assert!(CREATE_INVITATION_QUERY.contains("DO UPDATE SET"));
        assert!(CREATE_INVITATION_QUERY.contains("WHERE invitations.expires_at <= now()"));
        assert!(CREATE_INVITATION_QUERY.contains("user_exists"));
        assert!(CREATE_INVITATION_QUERY.contains("invitation_exists"));
        assert!(CREATE_ONE_PASSWORD_USER_QUERY.contains("WITH inserted AS"));
        assert!(CREATE_ONE_PASSWORD_USER_QUERY.contains("ON CONFLICT DO NOTHING"));
        assert!(CREATE_ONE_PASSWORD_USER_QUERY.contains("accepted_invitations"));
        assert!(CREATE_ONE_PASSWORD_USER_QUERY.contains("auth_version, auth_kdf_salt"));

        let source = include_str!("admin.rs");
        for (start, end, query_name) in [
            (
                "pub async fn create_invitation(",
                "pub async fn create_one_password_user(",
                "CREATE_INVITATION_QUERY",
            ),
            (
                "pub async fn create_one_password_user(",
                "pub async fn update_user_role(",
                "CREATE_ONE_PASSWORD_USER_QUERY",
            ),
        ] {
            let handler = source
                .split_once(start)
                .and_then(|(_, tail)| tail.split_once(end))
                .map(|(handler, _)| handler)
                .expect("admin creation handler should remain inspectable");
            assert_eq!(handler.matches("statement(").count(), 1);
            assert!(handler.contains(query_name));
            assert!(!handler.contains(".query_opt("));
            assert!(!handler.contains(".execute("));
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

        for query in [
            CREATE_INVITATION_QUERY,
            CREATE_ONE_PASSWORD_USER_QUERY,
            UPDATE_USER_ROLE_QUERY,
            UPDATE_USER_STATUS_QUERY,
            UPDATE_USER_QUERY,
            DELETE_USER_QUERY,
            END_SESSIONS_OF_INACTIVE_USER_QUERY,
            EXPIRE_INVITATIONS_QUERY,
            ROTATE_INVITATION_QUERY,
            REVOKE_INVITATION_QUERY,
        ] {
            client
                .prepare(query)
                .await
                .expect("admin mutation query should prepare");
        }
    }

    #[actix_web::test]
    #[ignore = "requires an initialized PostgreSQL test database"]
    async fn concurrent_duplicate_creation_has_one_deterministic_winner() {
        let database_url = std::env::var("DATABASE_URL").expect("DATABASE_URL is required");
        let (client_a, connection_a) =
            tokio_postgres::connect(&database_url, tokio_postgres::NoTls)
                .await
                .expect("connect first PostgreSQL client");
        let (client_b, connection_b) =
            tokio_postgres::connect(&database_url, tokio_postgres::NoTls)
                .await
                .expect("connect second PostgreSQL client");
        actix_web::rt::spawn(async move {
            connection_a.await.expect("first connection stays healthy");
        });
        actix_web::rt::spawn(async move {
            connection_b.await.expect("second connection stays healthy");
        });

        let suffix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock is after the Unix epoch")
            .as_nanos();
        let admin_id = format!("usr_perf_create_admin_{suffix}");
        let admin_username = format!("perf_create_admin_{suffix}");
        let invitation_username = format!("perf_invite_{suffix}");
        let user_username = format!("perf_user_{suffix}");
        client_a
            .execute(
                "INSERT INTO users (id, username, password_hash, role, status)
                 VALUES ($1, $2, 'not-a-login-hash', 'admin', 'active')",
                &[&admin_id, &admin_username],
            )
            .await
            .expect("admin fixture inserts");

        let role = "user";
        let lifetime_days = INVITATION_LIFETIME_DAYS;
        let token_a = format!("invite-a-{suffix}");
        let token_b = format!("invite-b-{suffix}");
        let invite_params_a: [&(dyn tokio_postgres::types::ToSql + Sync); 5] = [
            &invitation_username,
            &role,
            &token_a,
            &admin_id,
            &lifetime_days,
        ];
        let invite_params_b: [&(dyn tokio_postgres::types::ToSql + Sync); 5] = [
            &invitation_username,
            &role,
            &token_b,
            &admin_id,
            &lifetime_days,
        ];
        let (invite_a, invite_b) = futures_util::try_join!(
            client_a.query_one(CREATE_INVITATION_QUERY, &invite_params_a),
            client_b.query_one(CREATE_INVITATION_QUERY, &invite_params_b),
        )
        .expect("concurrent invitation statements complete");
        let invite_rows = [invite_a, invite_b];
        assert_eq!(
            invite_rows
                .iter()
                .filter(|row| row.get::<_, bool>("inserted"))
                .count(),
            1
        );
        assert!(invite_rows.iter().all(|row| {
            row.get::<_, bool>("inserted") || row.get::<_, bool>("invitation_exists")
        }));
        let pending_invitations: i64 = client_a
            .query_one(
                "SELECT count(*) FROM invitations
                 WHERE lower(invited_username) = lower($1)
                   AND status = 'pending'",
                &[&invitation_username],
            )
            .await
            .expect("pending invitation count loads")
            .get(0);
        assert_eq!(pending_invitations, 1);

        let setup_token = format!("user-invite-{suffix}");
        let setup_invitation = client_a
            .query_one(
                CREATE_INVITATION_QUERY,
                &[
                    &user_username,
                    &role,
                    &setup_token,
                    &admin_id,
                    &lifetime_days,
                ],
            )
            .await
            .expect("user invitation fixture inserts");
        assert!(setup_invitation.get::<_, bool>("inserted"));

        let auth_salt_a = [1_u8; 16];
        let auth_salt_b = [2_u8; 16];
        let no_salt = None::<&[u8]>;
        let user_params_a: [&(dyn tokio_postgres::types::ToSql + Sync); 6] = [
            &user_username,
            &"hash-a",
            &role,
            &1_i16,
            &&auth_salt_a[..],
            &no_salt,
        ];
        let user_params_b: [&(dyn tokio_postgres::types::ToSql + Sync); 6] = [
            &user_username,
            &"hash-b",
            &role,
            &2_i16,
            &no_salt,
            &&auth_salt_b[..],
        ];
        let (user_a, user_b) = futures_util::try_join!(
            client_a.query_one(CREATE_ONE_PASSWORD_USER_QUERY, &user_params_a),
            client_b.query_one(CREATE_ONE_PASSWORD_USER_QUERY, &user_params_b),
        )
        .expect("concurrent user statements complete");
        assert_eq!(
            [user_a, user_b]
                .iter()
                .filter(|row| row.get::<_, bool>("inserted"))
                .count(),
            1
        );
        let accepted_invitations: i64 = client_a
            .query_one(
                "SELECT count(*) FROM invitations
                 WHERE lower(invited_username) = lower($1)
                   AND status = 'accepted'",
                &[&user_username],
            )
            .await
            .expect("accepted invitation count loads")
            .get(0);
        assert_eq!(accepted_invitations, 1);

        client_a
            .execute(
                "DELETE FROM invitations WHERE created_by = $1",
                &[&admin_id],
            )
            .await
            .expect("invitation fixtures clean up");
        client_a
            .execute(
                "DELETE FROM users WHERE lower(username) = lower($1)",
                &[&user_username],
            )
            .await
            .expect("user fixture cleans up");
        client_a
            .execute("DELETE FROM users WHERE id = $1", &[&admin_id])
            .await
            .expect("admin fixture cleans up");
    }

    #[actix_web::test]
    #[ignore = "requires an initialized PostgreSQL test database"]
    async fn database_optimized_queries_execute() {
        let database_url = std::env::var("DATABASE_URL").expect("DATABASE_URL is required");
        let (mut client, connection) =
            tokio_postgres::connect(&database_url, tokio_postgres::NoTls)
                .await
                .expect("connect to PostgreSQL");
        actix_web::rt::spawn(async move {
            connection
                .await
                .expect("PostgreSQL connection stays healthy");
        });
        let transaction = client
            .transaction()
            .await
            .expect("test transaction should start");
        transaction
            .batch_execute(
                "INSERT INTO users (id, username, password_hash, role, status)
                   VALUES
                     ('usr_perf_admin', 'perf_admin', 'not-a-login-hash', 'admin', 'active'),
                     ('usr_perf_target', 'perf_target', 'not-a-login-hash', 'user', 'active');
                 INSERT INTO sessions (
                   id, user_id, token_hash, csrf_token, expires_at
                 ) VALUES (
                   'ses_perf_admin', 'usr_perf_admin',
                   decode(repeat('a1', 32), 'hex'), 'csrf-perf-admin', now() + interval '1 hour'
                 ), (
                   'ses_perf_target', 'usr_perf_target',
                   decode(repeat('b2', 32), 'hex'), 'csrf-perf-target', now() + interval '1 hour'
                 );",
            )
            .await
            .expect("admin mutation fixtures should insert");

        let role = transaction
            .query_one(UPDATE_USER_ROLE_QUERY, &[&"usr_perf_target", &"admin"])
            .await
            .map(|row| admin_mutation_outcome(&row))
            .expect("one-statement role update should execute");
        assert!(role.target_exists && role.updated);
        assert!(!role.last_admin_blocked);
        async fn end_sessions(transaction: &tokio_postgres::Transaction<'_>, user_id: &str) {
            transaction
                .execute(END_SESSIONS_OF_INACTIVE_USER_QUERY, &[&user_id])
                .await
                .expect("sessions of an inactive account should end");
        }
        end_sessions(&transaction, "usr_perf_target").await;
        async fn session_count(
            transaction: &tokio_postgres::Transaction<'_>,
            user_id: &str,
        ) -> i64 {
            transaction
                .query_one(
                    "SELECT count(*) FROM sessions WHERE user_id = $1",
                    &[&user_id],
                )
                .await
                .expect("sessions should count")
                .get(0)
        }
        assert_eq!(
            session_count(&transaction, "usr_perf_target").await,
            1,
            "a role change keeps sessions"
        );

        let status = transaction
            .query_one(UPDATE_USER_STATUS_QUERY, &[&"usr_perf_target", &"disabled"])
            .await
            .map(|row| admin_mutation_outcome(&row))
            .expect("one-statement status update should execute");
        assert!(status.target_exists && status.updated);
        end_sessions(&transaction, "usr_perf_target").await;
        end_sessions(&transaction, "usr_perf_admin").await;
        assert_eq!(
            session_count(&transaction, "usr_perf_target").await,
            0,
            "disabling revokes sessions"
        );
        assert_eq!(
            session_count(&transaction, "usr_perf_admin").await,
            1,
            "only the disabled account is signed out"
        );

        transaction
            .execute(
                "INSERT INTO sessions (id, user_id, token_hash, csrf_token, expires_at)
                 VALUES ('ses_perf_target_2', 'usr_perf_target',
                         decode(repeat('c3', 32), 'hex'), 'csrf-perf-target-2',
                         now() + interval '1 hour')",
                &[],
            )
            .await
            .expect("second target session should insert");

        let display_name = Some("Updated Target");
        let update = transaction
            .query_one(
                UPDATE_USER_QUERY,
                &[
                    &"usr_perf_target",
                    &"perf_target_updated",
                    &display_name,
                    &"user",
                    &"active",
                ],
            )
            .await
            .map(|row| admin_mutation_outcome(&row))
            .expect("one-statement full update should execute");
        assert!(update.target_exists && update.updated);
        assert!(!update.username_in_use);
        end_sessions(&transaction, "usr_perf_target").await;
        assert_eq!(
            session_count(&transaction, "usr_perf_target").await,
            1,
            "re-enabling keeps new sessions"
        );
        let disabling_update = transaction
            .query_one(
                UPDATE_USER_QUERY,
                &[
                    &"usr_perf_target",
                    &"perf_target_updated",
                    &display_name,
                    &"user",
                    &"disabled",
                ],
            )
            .await
            .map(|row| admin_mutation_outcome(&row))
            .expect("one-statement disabling update should execute");
        assert!(disabling_update.updated);
        end_sessions(&transaction, "usr_perf_target").await;
        assert_eq!(
            session_count(&transaction, "usr_perf_target").await,
            0,
            "a disabling edit revokes sessions"
        );

        let deletion = transaction
            .query_one(DELETE_USER_QUERY, &[&"usr_perf_target"])
            .await
            .map(|row| admin_mutation_outcome(&row))
            .expect("one-statement deletion handoff should execute");
        assert!(deletion.target_exists && deletion.updated);
        assert!(deletion.queued);
        transaction
            .rollback()
            .await
            .expect("admin mutation fixtures should roll back");
    }

    #[actix_web::test]
    #[ignore = "requires an initialized PostgreSQL test database"]
    async fn removing_an_admin_revokes_exactly_their_pending_invitations() {
        let database_url = std::env::var("DATABASE_URL").expect("DATABASE_URL is required");
        let (mut client, connection) =
            tokio_postgres::connect(&database_url, tokio_postgres::NoTls)
                .await
                .expect("connect to PostgreSQL");
        actix_web::rt::spawn(async move {
            connection
                .await
                .expect("PostgreSQL connection stays healthy");
        });

        const ACTOR: &str = "usr_removal_actor";
        const TARGET: &str = "usr_removal_target";
        async fn pending(transaction: &tokio_postgres::Transaction<'_>) -> (i64, i64, i64) {
            let row = transaction
                .query_one(
                    "SELECT
                       (SELECT count(*) FROM invitations
                        WHERE created_by = $1 AND status = 'pending') AS actor,
                       (SELECT count(*) FROM invitations
                        WHERE created_by = $2 AND status = 'pending') AS target,
                       (SELECT pending_invitations FROM admin_directory_counters) AS counter",
                    &[&ACTOR, &TARGET],
                )
                .await
                .expect("pending invitations should count");
            (row.get("actor"), row.get("target"), row.get("counter"))
        }

        let username = "removal_target";
        let no_display_name: Option<&str> = None;
        let role = |role: &'static str| (UPDATE_USER_ROLE_QUERY, vec![role]);
        let status = |status: &'static str| (UPDATE_USER_STATUS_QUERY, vec![status]);
        let edit =
            |role: &'static str, status: &'static str| (UPDATE_USER_QUERY, vec![role, status]);
        for ((query, values), keeps_invitations) in [
            (role("admin"), true),
            (role("user"), false),
            (status("active"), true),
            (status("disabled"), false),
            (edit("admin", "active"), true),
            (edit("user", "active"), false),
            (edit("admin", "disabled"), false),
            ((DELETE_USER_QUERY, vec![]), false),
        ] {
            let transaction = client
                .transaction()
                .await
                .expect("test transaction should start");
            transaction
                .batch_execute(
                    "INSERT INTO users (id, username, password_hash, role, status) VALUES
                       ('usr_removal_actor', 'removal_actor', 'not-a-login-hash', 'admin', 'active'),
                       ('usr_removal_target', 'removal_target', 'not-a-login-hash', 'admin', 'active');
                     INSERT INTO sessions (id, user_id, token_hash, csrf_token, expires_at)
                     VALUES (
                       'ses_removal_actor', 'usr_removal_actor',
                       decode(repeat('d4', 32), 'hex'), 'csrf-removal-actor',
                       now() + interval '1 hour'
                     );
                     INSERT INTO invitations (
                       id, invited_username, role, token_hash, created_by, expires_at, status
                     )
                     SELECT 'inv_removal_' || creator || number, 'removal_guest_' || creator || number,
                            'admin', md5(creator || number), 'usr_removal_' || creator,
                            now() + interval '1 day',
                            CASE number WHEN 3 THEN 'accepted' ELSE 'pending' END
                     FROM unnest(ARRAY['actor', 'target']) AS creator,
                          generate_series(1, 3) AS number;",
                )
                .await
                .expect("invitation fixtures should insert");
            let before = pending(&transaction).await;
            assert_eq!((before.0, before.1), (2, 2));

            let mut params: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> = vec![&TARGET];
            if query == UPDATE_USER_QUERY {
                params.push(&username);
                params.push(&no_display_name);
            }
            params.extend(
                values
                    .iter()
                    .map(|value| value as &(dyn tokio_postgres::types::ToSql + Sync)),
            );
            let outcome = transaction
                .query_one(query, &params)
                .await
                .map(|row| admin_mutation_outcome(&row))
                .expect("admin mutation should execute");
            assert!(outcome.updated);

            let revoked = if keeps_invitations { 0 } else { 2 };
            assert_eq!(
                pending(&transaction).await,
                (2, 2 - revoked, before.2 - revoked),
                "{values:?}"
            );
            let accepted: i64 = transaction
                .query_one(
                    "SELECT count(*) FROM invitations
                     WHERE created_by = $1 AND status = 'accepted'",
                    &[&TARGET],
                )
                .await
                .expect("accepted invitations should count")
                .get(0);
            assert_eq!(accepted, 1, "accepted invitations are history");
            transaction
                .rollback()
                .await
                .expect("invitation fixtures should roll back");
        }
    }

    #[actix_web::test]
    #[ignore = "requires an initialized PostgreSQL test database"]
    async fn a_change_that_waited_for_another_goes_by_what_that_one_left() {
        if std::env::var("AERALYTH_DATABASE_INTEGRATION_TESTS").as_deref() != Ok("1") {
            return;
        }
        let state = crate::state::database_test_state(4).await;
        let app = actix_web::test::init_service(
            actix_web::App::new()
                .app_data(state.clone())
                .configure(crate::routes::configure),
        )
        .await;
        let suffix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
            % 1_000_000_000;
        let first = format!("race-a-{suffix}");
        let second = format!("race-b-{suffix}");
        let guest = format!("race-c-{suffix}");
        let salt: &[u8] = &[7; 16];
        for admin in [&first, &second] {
            state
                .db
                .execute(
                    "INSERT INTO users (id, username, password_hash, role, status)
                     VALUES ($1, $1, 'not-a-login-hash', 'admin', 'active')",
                    &[admin],
                )
                .await
                .unwrap();
            let token = crate::auth::hash_session_token(admin);
            state
                .db
                .execute(
                    "INSERT INTO sessions (id, user_id, token_hash, csrf_token, expires_at)
                     VALUES ($1, $1, $2, 'csrf-race', now() + interval '1 hour')",
                    &[admin, &token.as_slice()],
                )
                .await
                .unwrap();
        }
        let post = |admin: &str, path: &str, form: &[(&str, &str)]| {
            let mut fields = vec![("csrf_token", "csrf-race")];
            fields.extend_from_slice(form);
            actix_web::test::TestRequest::post()
                .uri(&format!("/api/admin{path}"))
                .insert_header(("cookie", format!("{}={admin}", crate::auth::SESSION_COOKIE)))
                .set_form(fields)
        };
        let lock = ADMIN_USER_MUTATION_LOCK_ID;
        let role_path = format!("/users/{first}/role");
        let credential = URL_SAFE_NO_PAD.encode([3_u8; 32]);
        let account = serde_json::json!({
            "username": guest, "credential": credential,
            "salt": URL_SAFE_NO_PAD.encode(salt), "role": "admin",
        });

        // While these wait for the lock, the first admin is demoted.
        let mut holder = state.db.get().await.unwrap();
        let demotion = holder.transaction().await.unwrap();
        demotion
            .execute("SELECT pg_advisory_xact_lock($1)", &[&lock])
            .await
            .unwrap();
        demotion
            .execute("UPDATE users SET role = 'user' WHERE id = $1", &[&first])
            .await
            .unwrap();
        let waiting = async {
            let promote = post(&first, &role_path, &[("role", "admin")]);
            let invite = post(
                &first,
                "/invitations",
                &[("username", guest.as_str()), ("role", "admin")],
            );
            let create = actix_web::test::TestRequest::post()
                .uri("/api/admin/users/one-password")
                .insert_header(("cookie", format!("{}={first}", crate::auth::SESSION_COOKIE)))
                .insert_header(("x-csrf-token", "csrf-race"))
                .set_json(&account);
            futures_util::join!(
                actix_web::test::call_service(&app, promote.to_request()),
                actix_web::test::call_service(&app, invite.to_request()),
                actix_web::test::call_service(&app, create.to_request()),
            )
        };
        let release = async {
            loop {
                let row = demotion
                    .query_one(
                        "SELECT count(*) FROM pg_locks WHERE locktype = 'advisory'
                           AND objid = ($1::bigint & 4294967295)::oid AND NOT granted
                           AND database = (SELECT oid FROM pg_database
                                           WHERE datname = current_database())",
                        &[&lock],
                    )
                    .await
                    .unwrap();
                if row.get::<_, i64>(0) == 3 {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            }
            demotion.commit().await.unwrap();
        };
        let ((promoted, invited, created), ()) = futures_util::join!(waiting, release);
        for response in [promoted, invited, created] {
            assert_eq!(response.status().as_u16(), 401);
        }
        let row = state
            .db
            .query_one(
                "SELECT (SELECT role FROM users WHERE id = $1) AS role,
                        (SELECT count(*) FROM users WHERE username = $2) AS accounts,
                        (SELECT count(*) FROM invitations WHERE invited_username = $2) AS invitations",
                &[&first, &guest],
            )
            .await
            .unwrap();
        assert_eq!(row.get::<_, String>("role"), "user");
        assert_eq!(row.get::<_, i64>("accounts"), 0);
        assert_eq!(row.get::<_, i64>("invitations"), 0);

        // Two admins who remove each other at once leave one of them.
        state
            .db
            .execute("UPDATE users SET role = 'admin' WHERE id = $1", &[&first])
            .await
            .unwrap();
        for path in ["role", "status"] {
            let field: (&str, &str) = if path == "role" {
                ("role", "user")
            } else {
                ("status", "disabled")
            };
            let of_first = format!("/users/{first}/{path}");
            let of_second = format!("/users/{second}/{path}");
            let (left, right) = futures_util::join!(
                actix_web::test::call_service(
                    &app,
                    post(&second, &of_first, &[field]).to_request()
                ),
                actix_web::test::call_service(
                    &app,
                    post(&first, &of_second, &[field]).to_request()
                ),
            );
            let mut statuses = [left.status().as_u16(), right.status().as_u16()];
            statuses.sort_unstable();
            assert_eq!(statuses, [303, 401], "{path}");
            let admins: i64 = state
                .db
                .query_one(
                    "SELECT count(*) FROM users
                     WHERE id = ANY($1) AND role = 'admin' AND status = 'active'",
                    &[&vec![first.as_str(), second.as_str()]],
                )
                .await
                .unwrap()
                .get(0);
            assert_eq!(admins, 1, "{path}");
            for admin in [&first, &second] {
                state
                    .db
                    .execute(
                        "UPDATE users SET role = 'admin', status = 'active' WHERE id = $1",
                        &[admin],
                    )
                    .await
                    .unwrap();
                let token = crate::auth::hash_session_token(admin);
                state
                    .db
                    .execute(
                        "INSERT INTO sessions (id, user_id, token_hash, csrf_token, expires_at)
                         VALUES ($1, $1, $2, 'csrf-race', now() + interval '1 hour')
                         ON CONFLICT DO NOTHING",
                        &[admin, &token.as_slice()],
                    )
                    .await
                    .unwrap();
            }
        }
        state
            .db
            .execute(
                "DELETE FROM users WHERE id = ANY($1)",
                &[&vec![first.as_str(), second.as_str()]],
            )
            .await
            .unwrap();
    }
}
