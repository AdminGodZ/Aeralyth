//! The sessions of an account: what the settings list, and ending them.
//!
//! Ending one deletes it. Its next request then finds no session, and its open
//! event stream is told within seconds, which locks the vault in that tab.

use actix_web::{HttpRequest, HttpResponse, Result, web};
use serde::Serialize;

use crate::auth::{require_header_csrf, require_principal};
use crate::state::AppState;
use crate::timestamps;

use super::auth::signed_out;

/// Each start of an MCP server opens a session, so an account can have many.
const MAX_LISTED_SESSIONS: i64 = 200;

const LIST_SESSIONS_QUERY: &str = "
    SELECT id, device, created_at, COALESCE(last_used_at, created_at) AS last_used_at
    FROM sessions
    WHERE user_id = $1
      AND expires_at > now()
    ORDER BY id = $2 DESC, COALESCE(last_used_at, created_at) DESC, id
    LIMIT $3
";

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SessionsResponse {
    sessions: Vec<ListedSession>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ListedSession {
    id: String,
    current: bool,
    device: Option<String>,
    created_at: String,
    /// Up to about an hour behind.
    last_used_at: String,
}

pub async fn list(state: web::Data<AppState>, request: HttpRequest) -> Result<HttpResponse> {
    let principal = require_principal(&state, &request).await?;
    let rows = state
        .db
        .query(
            LIST_SESSIONS_QUERY,
            &[&principal.id, &principal.session_id, &MAX_LISTED_SESSIONS],
        )
        .await
        .map_err(crate::db::http_error)?;
    let sessions = rows
        .into_iter()
        .map(|row| {
            let id: String = row.get("id");
            ListedSession {
                current: id == principal.session_id,
                id,
                device: row.get("device"),
                created_at: timestamps::api(row.get("created_at")),
                last_used_at: timestamps::api(row.get("last_used_at")),
            }
        })
        .collect();
    Ok(HttpResponse::Ok().json(SessionsResponse { sessions }))
}

pub async fn end(
    state: web::Data<AppState>,
    request: HttpRequest,
    path: web::Path<String>,
) -> Result<HttpResponse> {
    let principal = require_principal(&state, &request).await?;
    require_header_csrf(&state, &request).await?;
    let session_id = path.into_inner();
    end_session(&state, &principal.id, &session_id).await?;
    let mut response = HttpResponse::NoContent();
    if session_id == principal.session_id {
        response = signed_out(response, state.config.cookie_secure);
    }
    Ok(response.finish())
}

pub async fn end_others(state: web::Data<AppState>, request: HttpRequest) -> Result<HttpResponse> {
    let principal = require_principal(&state, &request).await?;
    require_header_csrf(&state, &request).await?;
    state
        .db
        .execute(
            "DELETE FROM sessions WHERE user_id = $1 AND id <> $2",
            &[&principal.id, &principal.session_id],
        )
        .await
        .map_err(crate::db::http_error)?;
    Ok(HttpResponse::NoContent().finish())
}

/// Ends one session of an account, if it still has it.
pub(super) async fn end_session(state: &AppState, user_id: &str, session_id: &str) -> Result<()> {
    state
        .db
        .execute(
            "DELETE FROM sessions WHERE id = $1 AND user_id = $2",
            &[&session_id, &user_id],
        )
        .await
        .map_err(crate::db::http_error)?;
    Ok(())
}

/// A short name for the browser or program a user agent belongs to, such as
/// "Firefox on Linux". Only that is stored, not the user agent itself.
pub(super) fn device_name(user_agent: &str) -> Option<String> {
    // Each of these also claims to be the ones after it.
    const BROWSERS: [(&str, &str); 9] = [
        ("Edg", "Edge"),
        ("OPR/", "Opera"),
        ("SamsungBrowser/", "Samsung Internet"),
        ("Firefox/", "Firefox"),
        ("FxiOS/", "Firefox"),
        ("CriOS/", "Chrome"),
        ("HeadlessChrome/", "Chrome"),
        ("Chrome/", "Chrome"),
        ("Safari/", "Safari"),
    ];
    const SYSTEMS: [(&str, &str); 7] = [
        ("iPhone", "iPhone"),
        ("iPad", "iPad"),
        ("Android", "Android"),
        ("Windows", "Windows"),
        ("CrOS", "ChromeOS"),
        ("Mac OS X", "macOS"),
        ("Linux", "Linux"),
    ];
    let named = |names: &[(&str, &'static str)]| {
        names
            .iter()
            .find(|(token, _)| user_agent.contains(token))
            .map(|(_, name)| *name)
    };
    if user_agent.starts_with("aeralyth-mcp/") {
        return Some("MCP server".to_owned());
    }
    match (named(&BROWSERS), named(&SYSTEMS)) {
        (Some(browser), Some(system)) => Some(format!("{browser} on {system}")),
        (Some(name), None) | (None, Some(name)) => Some(name.to_owned()),
        // Another program: the name it gives itself, without the version.
        (None, None) => {
            let name: String = user_agent
                .split(['/', ' '])
                .next()?
                .chars()
                .filter(|character| {
                    character.is_ascii_alphanumeric() || matches!(character, '-' | '_' | '.')
                })
                .take(40)
                .collect();
            (!name.is_empty()).then_some(name)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::device_name;

    #[test]
    fn devices_get_a_short_name_from_their_user_agent() {
        for (user_agent, name) in [
            (
                "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36",
                "Chrome on macOS",
            ),
            (
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36 Edg/140.0.0.0",
                "Edge on Windows",
            ),
            (
                "Mozilla/5.0 (X11; Linux x86_64; rv:143.0) Gecko/20100101 Firefox/143.0",
                "Firefox on Linux",
            ),
            (
                "Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1",
                "Safari on iPhone",
            ),
            (
                "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/140.0.0.0 Mobile/15E148 Safari/604.1",
                "Chrome on iPad",
            ),
            (
                "Mozilla/5.0 (Linux; Android 16; SM-S938B) AppleWebKit/537.36 (KHTML, like Gecko) SamsungBrowser/28.0 Chrome/130.0.0.0 Mobile Safari/537.36",
                "Samsung Internet on Android",
            ),
            ("aeralyth-mcp/1.4.0", "MCP server"),
            ("curl/8.9.1", "curl"),
            ("node", "node"),
        ] {
            assert_eq!(
                device_name(user_agent).as_deref(),
                Some(name),
                "{user_agent}"
            );
        }
        assert_eq!(device_name(""), None);
        assert_eq!(device_name("<script>"), Some("script".to_owned()));
        // The column takes no more than this.
        assert!(device_name(&"x".repeat(10_000)).unwrap().len() <= 160);
    }
}
