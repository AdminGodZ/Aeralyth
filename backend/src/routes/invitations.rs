use actix_web::{HttpResponse, Result, error, web};
use serde::{Deserialize, Serialize};

use crate::auth::parse_json_body;
use crate::credentials::NewCredential;
use crate::state::AppState;
use crate::timestamps;

use super::auth::first_device_cookie;

const ACCEPT_JSON_LIMIT: usize = 2 * 1024;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InvitationDetails {
    username: String,
    role: String,
    expires_at: String,
}

#[derive(Serialize)]
struct InvitationDetailsResponse {
    invitation: InvitationDetails,
}

#[derive(Deserialize)]
pub(crate) struct DetailsRequest {
    token: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AcceptOnePasswordRequest {
    /// Absent from pages that still send it in the address.
    token: Option<String>,
    credential: String,
    salt: String,
    auth_version: Option<i16>,
}

#[derive(Serialize)]
struct AcceptedInvitationResponse {
    username: String,
}

/// The token arrives in the body, so no log of addresses along the way has it.
pub async fn details(
    state: web::Data<AppState>,
    request: actix_web::HttpRequest,
    body: web::Payload,
) -> Result<HttpResponse> {
    let body = parse_json_body::<DetailsRequest>(&request, body, ACCEPT_JSON_LIMIT).await?;
    if !is_valid_token(&body.token) {
        return Ok(HttpResponse::NotFound().finish());
    }

    let invitation = state
        .db
        .query_opt(
            "
                SELECT
                  target.invited_username,
                  target.role,
                  target.expires_at
                FROM invitations AS target
                WHERE target.token_hash = encode(digest($1::text, 'sha256'), 'hex')
                  AND target.status = 'pending'
                  AND target.expires_at > now()
                  AND EXISTS (
                    SELECT 1
                    FROM users AS creators
                    WHERE creators.id = target.created_by
                      AND creators.role = 'admin'
                      AND creators.status = 'active'
                  )
                LIMIT 1
            ",
            &[&body.token],
        )
        .await
        .map_err(crate::db::http_error)?;

    let Some(invitation) = invitation else {
        return Ok(HttpResponse::Gone().finish());
    };

    Ok(HttpResponse::Ok().json(InvitationDetailsResponse {
        invitation: InvitationDetails {
            username: invitation.get("invited_username"),
            role: invitation.get("role"),
            expires_at: timestamps::api(invitation.get("expires_at")),
        },
    }))
}

pub async fn accept_one_password(
    state: web::Data<AppState>,
    request: actix_web::HttpRequest,
    body: web::Payload,
) -> Result<HttpResponse> {
    let body =
        parse_json_body::<AcceptOnePasswordRequest>(&request, body, ACCEPT_JSON_LIMIT).await?;
    let token = body.token.clone().unwrap_or_default();
    accept_invitation(&state, &token, body).await
}

/// For pages that were opened before the token moved into the body.
pub async fn accept_one_password_by_address(
    state: web::Data<AppState>,
    request: actix_web::HttpRequest,
    path: web::Path<String>,
    body: web::Payload,
) -> Result<HttpResponse> {
    let body =
        parse_json_body::<AcceptOnePasswordRequest>(&request, body, ACCEPT_JSON_LIMIT).await?;
    accept_invitation(&state, &path.into_inner(), body).await
}

async fn accept_invitation(
    state: &AppState,
    token: &str,
    body: AcceptOnePasswordRequest,
) -> Result<HttpResponse> {
    if !is_valid_token(token) {
        return Ok(HttpResponse::NotFound().finish());
    }
    let new = NewCredential::new(body.credential, &body.salt, body.auth_version)?;
    let invitation_available = state
        .db
        .query_opt(
            "
                SELECT 1
                FROM invitations AS target
                WHERE target.token_hash = encode(digest($1::text, 'sha256'), 'hex')
                  AND target.status = 'pending'
                  AND target.expires_at > now()
                  AND EXISTS (
                    SELECT 1
                    FROM users AS creators
                    WHERE creators.id = target.created_by
                      AND creators.role = 'admin'
                      AND creators.status = 'active'
                  )
                  AND NOT EXISTS (
                    SELECT 1
                    FROM users
                    WHERE lower(username) = lower(target.invited_username)
                  )
                LIMIT 1
            ",
            &[&token],
        )
        .await
        .map_err(crate::db::http_error)?;
    if invitation_available.is_none() {
        return Ok(HttpResponse::Conflict().body("invitation is unavailable"));
    }
    state.db.release_request_connection().await;
    let password_hash =
        state.passwords.hash(&new.credential).await.map_err(|_| {
            error::ErrorServiceUnavailable("password service temporarily unavailable")
        })?;
    let accepted_user = state
        .db
        .query_opt(
            "
                WITH accepted_invitation AS (
                  UPDATE invitations AS target
                  SET status = 'accepted',
                      accepted_at = now()
                  WHERE target.token_hash = encode(digest($1::text, 'sha256'), 'hex')
                    AND target.status = 'pending'
                    AND target.expires_at > now()
                    AND EXISTS (
                      SELECT 1
                      FROM users AS creators
                      WHERE creators.id = target.created_by
                        AND creators.role = 'admin'
                        AND creators.status = 'active'
                    )
                    AND NOT EXISTS (
                      SELECT 1
                      FROM users
                      WHERE lower(username) = lower(target.invited_username)
                    )
                  RETURNING invited_username, role
                )
                INSERT INTO users (
                  id, username, password_hash, role, status,
                  auth_version, auth_kdf_salt, password_salt
                )
                SELECT
                  gen_random_uuid()::text,
                  invited_username,
                  $2,
                  role,
                  'active',
                  $3,
                  $4,
                  $5
                FROM accepted_invitation
                RETURNING username
            ",
            &[
                &token,
                &password_hash,
                &new.version,
                &new.first_salt(),
                &new.second_salt(),
            ],
        )
        .await
        .map_err(crate::db::http_error)?;
    let Some(accepted_user) = accepted_user else {
        return Ok(HttpResponse::Conflict().body("invitation is unavailable"));
    };
    let username: String = accepted_user.get("username");
    Ok(HttpResponse::Created()
        .cookie(first_device_cookie(state, &username)?)
        .json(AcceptedInvitationResponse { username }))
}

fn is_valid_token(token: &str) -> bool {
    (32..=128).contains(&token.len())
        && token
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'))
}

#[cfg(test)]
mod tests {
    use actix_web::{App, http::StatusCode, test};
    use base64::{Engine as _, engine::general_purpose::URL_SAFE_NO_PAD};

    #[actix_web::test]
    #[ignore = "requires an initialized PostgreSQL test database"]
    async fn invitations_need_a_sender_who_is_still_an_active_admin() {
        if std::env::var("AERALYTH_DATABASE_INTEGRATION_TESTS").as_deref() != Ok("1") {
            return;
        }
        let state = crate::state::database_test_state(2).await;
        let app = test::init_service(
            App::new()
                .app_data(state.clone())
                .configure(crate::routes::configure),
        )
        .await;
        let suffix = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let sender = format!("usr_invite_sender_{suffix}");
        let other_admin = format!("usr_invite_other_{suffix}");
        let session_token = format!("invite-session-{suffix}");
        let session_hash = crate::auth::hash_session_token(&session_token);
        for admin in [&sender, &other_admin] {
            state
                .db
                .execute(
                    "INSERT INTO users (id, username, password_hash, role, status)
                     VALUES ($1, $1, 'not-a-login-hash', 'admin', 'active')",
                    &[admin],
                )
                .await
                .unwrap();
        }
        state
            .db
            .execute(
                "INSERT INTO sessions (id, user_id, token_hash, csrf_token, expires_at)
                 VALUES ($1, $1, $2, 'csrf-invite', now() + interval '1 hour')",
                &[&other_admin, &session_hash.as_slice()],
            )
            .await
            .unwrap();

        // Pages opened before the token moved into the body send it in the
        // address.
        let accept = |token: &str, in_address: bool| {
            let mut body = serde_json::json!({
                "credential": URL_SAFE_NO_PAD.encode([5_u8; 32]),
                "salt": URL_SAFE_NO_PAD.encode([6_u8; 16]),
            });
            let address = if in_address {
                format!("/api/invitations/{token}/accept-one-password")
            } else {
                body["token"] = token.into();
                "/api/invitations/accept-one-password".to_owned()
            };
            test::TestRequest::post()
                .uri(&address)
                .set_json(body)
                .to_request()
        };
        let look_up = |token: &str| {
            test::TestRequest::post()
                .uri("/api/invitations/details")
                .set_json(serde_json::json!({ "token": token }))
                .to_request()
        };
        for (index, (role, status, valid)) in [
            ("admin", "active", true),
            ("user", "active", false),
            ("admin", "disabled", false),
            ("admin", "deleting", false),
        ]
        .into_iter()
        .enumerate()
        {
            let guest = format!("guest{index}.{}", suffix % 1_000_000_000);
            let token = format!("invite-token-{index}-{suffix:0>32}");
            // Past the statements that revoke it, as one that was sent while
            // the sender was being removed.
            state
                .db
                .execute(
                    "INSERT INTO invitations (
                       id, invited_username, role, token_hash, created_by, expires_at
                     ) VALUES (
                       $1, $1, 'admin', encode(digest($2::text, 'sha256'), 'hex'), $3,
                       now() + interval '1 day'
                     )",
                    &[&guest, &token, &sender],
                )
                .await
                .unwrap();
            state
                .db
                .execute(
                    "UPDATE users SET role = $2, status = $3 WHERE id = $1",
                    &[&sender, &role, &status],
                )
                .await
                .unwrap();

            let details = test::call_service(&app, look_up(&token)).await.status();
            let accepted = test::call_service(&app, accept(&token, valid)).await;
            // Whoever chose the password has attempts of their own from then on.
            let device = accepted
                .headers()
                .get("set-cookie")
                .is_some_and(|cookie| cookie.to_str().unwrap().contains("aeralyth_device="));
            assert_eq!(device, valid);
            let accepted = accepted.status();
            if valid {
                assert_eq!((details, accepted), (StatusCode::OK, StatusCode::CREATED));
            } else {
                assert_eq!(
                    (details, accepted),
                    (StatusCode::GONE, StatusCode::CONFLICT),
                    "{role} {status}"
                );
                // Renewed by an active admin, it is that admin's invitation.
                let renewed = test::call_service(
                    &app,
                    test::TestRequest::post()
                        .uri(&format!("/api/admin/invitations/{guest}/rotate"))
                        .insert_header((
                            "cookie",
                            format!("{}={session_token}", crate::auth::SESSION_COOKIE),
                        ))
                        .set_form([("csrf_token", "csrf-invite")])
                        .to_request(),
                )
                .await;
                let location = renewed
                    .headers()
                    .get("location")
                    .and_then(|value| value.to_str().ok())
                    .unwrap_or_default()
                    .to_owned();
                let (_, renewed_token) = location
                    .split_once("#invitation=")
                    .unwrap_or_else(|| panic!("no new link in {location:?}"));
                let details = test::call_service(&app, look_up(renewed_token)).await;
                assert_eq!(details.status(), StatusCode::OK);
                let accepted = test::call_service(&app, accept(renewed_token, false)).await;
                assert_eq!(accepted.status(), StatusCode::CREATED);
            }
            let accounts: i64 = state
                .db
                .query_one("SELECT count(*) FROM users WHERE username = $1", &[&guest])
                .await
                .unwrap()
                .get(0);
            assert_eq!(accounts, 1);
            state
                .db
                .execute("DELETE FROM users WHERE username = $1", &[&guest])
                .await
                .unwrap();
        }

        for admin in [&sender, &other_admin] {
            state
                .db
                .execute("DELETE FROM users WHERE id = $1", &[admin])
                .await
                .unwrap();
        }
    }
}
