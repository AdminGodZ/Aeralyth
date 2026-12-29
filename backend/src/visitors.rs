//! The budget that requests without a session share out by network address.
//!
//! Signed-in people never run into it, even when somebody behind the same
//! address has used it up. Telling them apart costs nothing on the way: most
//! handlers load the session anyway, and this only looks at what they found.

use std::net::IpAddr;
use std::time::Duration;

use actix_web::body::{EitherBody, MessageBody};
use actix_web::dev::{ServiceRequest, ServiceResponse};
use actix_web::http::header::RETRY_AFTER;
use actix_web::middleware::Next;
use actix_web::{HttpMessage, HttpRequest, HttpResponse, Result, web};

use crate::auth::{SessionPrincipal, hash_session_token, request_session_cookie};
use crate::passwords::{UseCounter, Uses, wider_networks};
use crate::state::AppState;

const WINDOW: Duration = Duration::from_secs(60);
/// Session cookies that are looked up in a window for an address whose budget
/// is used up. The answer is remembered, so a real session needs one.
const COOKIE_CHECKS: u32 = 600;

const REQUEST: u8 = 0;
const COOKIE_CHECK: u8 = 1;
const SESSION: u8 = 2;
/// Requests of an IPv6 network wider than a /64, by the length of its prefix.
const WIDER_REQUEST: u8 = 100;

pub struct VisitorBudget {
    uses: UseCounter,
    requests: u32,
    cookie_checks: u32,
}

impl VisitorBudget {
    pub fn new(requests: u32) -> Self {
        assert!(requests > 0);
        Self {
            uses: UseCounter::new(WINDOW),
            requests,
            cookie_checks: COOKIE_CHECKS.min(requests),
        }
    }

    /// Counts a request toward its address and the wider networks that is in.
    /// Those have several times its budget, and what an address asks for beyond
    /// its own does not count there. Returns what was counted, and how long to
    /// wait if that is too much.
    fn count(&self, address: IpAddr) -> (Vec<(u8, String, Uses)>, Option<Duration>) {
        let own = (address, REQUEST, 1);
        let wider = wider_networks(address)
            .map(|(network, prefix, factor)| (network, WIDER_REQUEST + prefix, factor));
        let mut counted = Vec::with_capacity(3);
        for (network, kind, factor) in std::iter::once(own).chain(wider) {
            let network = network.to_string();
            let uses = self.uses.count(kind, network.as_bytes());
            counted.push((kind, network, uses));
            if uses.count > self.requests.saturating_mul(factor) {
                return (counted, Some(uses.window_left));
            }
        }
        (counted, None)
    }
}

/// Answers 429 once the address of a request without a session has used up its
/// budget.
pub async fn limit_visitors<B: MessageBody + 'static>(
    request: ServiceRequest,
    next: Next<B>,
) -> Result<ServiceResponse<EitherBody<B>>> {
    let counted = request
        .app_data::<web::Data<AppState>>()
        .cloned()
        .zip(counted_address(request.path(), request.request()));
    let Some((state, address)) = counted else {
        return Ok(next.call(request).await?.map_into_left_body());
    };
    let budget = &state.visitors;
    let session = request_session_cookie(&state, request.request())
        .map(|cookie| hash_session_token(cookie.value()));

    // Counted up front, so that requests in parallel cannot pass together.
    let (counted, wait) = budget.count(address);
    if let Some(wait) = wait
        && !is_signed_in(&state, request.request(), session.as_ref(), address).await?
    {
        return Ok(request
            .into_response(too_many_requests(wait))
            .map_into_right_body());
    }

    let response = next.call(request).await?;
    if let Some(session) = session
        && response
            .request()
            .extensions()
            .get::<SessionPrincipal>()
            .is_some()
    {
        for (kind, network, uses) in &counted {
            budget
                .uses
                .give_back(*kind, network.as_bytes(), uses.started_at);
        }
        budget.uses.count(SESSION, &session);
    }
    Ok(response.map_into_left_body())
}

/// The address whose budget a request counts toward. Next.js renders pages with
/// requests of its own from inside the server. It passes the address of the
/// visitor on, and without one a request is not a visitor's.
fn counted_address(path: &str, request: &HttpRequest) -> Option<IpAddr> {
    let path = path.strip_prefix("/api").unwrap_or(path);
    let probe = ["/health", "/metrics"].iter().any(|probe| {
        path.strip_prefix(probe)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
    });
    if probe {
        return None;
    }
    let address = crate::routes::client_network(request);
    (!address.is_loopback()).then_some(address)
}

async fn is_signed_in(
    state: &AppState,
    request: &HttpRequest,
    session: Option<&[u8; 32]>,
    address: IpAddr,
) -> Result<bool> {
    let Some(session) = session else {
        return Ok(false);
    };
    let budget = &state.visitors;
    if budget.uses.is_known(SESSION, session) {
        return Ok(true);
    }
    let address = address.to_string();
    if budget.uses.count(COOKIE_CHECK, address.as_bytes()).count > budget.cookie_checks {
        return Ok(false);
    }
    // The handler finds the session this loads and does not ask again.
    Ok(crate::auth::session_principal(state, request)
        .await?
        .is_some())
}

/// A refusal that says when to come back.
pub fn too_many_requests(wait: Duration) -> HttpResponse {
    let seconds = wait.as_secs() + u64::from(wait.subsec_nanos() > 0);
    HttpResponse::TooManyRequests()
        .insert_header((RETRY_AFTER, seconds.max(1).to_string()))
        .body("too many requests")
}
