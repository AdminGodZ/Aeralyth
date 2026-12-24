use actix_web::{HttpRequest, HttpResponse, web};
use serde::Serialize;

use crate::observability::may_see_details;
use crate::state::AppState;

// Health is public, so it says only whether the service can take traffic. The
// version is for callers with the metrics token, and pool and configuration
// detail is on the metrics endpoint itself.
#[derive(Serialize)]
struct HealthResponse {
    status: &'static str,
    service: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    version: Option<&'static str>,
}

impl HealthResponse {
    fn new(status: &'static str, request: &HttpRequest) -> Self {
        Self {
            status,
            service: "aeralyth-api",
            version: may_see_details(request).then_some(env!("CARGO_PKG_VERSION")),
        }
    }
}

pub async fn live(request: HttpRequest) -> HttpResponse {
    HttpResponse::Ok().json(HealthResponse::new("ok", &request))
}

pub async fn ready(state: web::Data<AppState>, request: HttpRequest) -> HttpResponse {
    let database_ready = state
        .database_readiness
        .get_or_check(|| async { state.db.ping().await.is_ok() })
        .await;

    if database_ready {
        HttpResponse::Ok().json(HealthResponse::new("ok", &request))
    } else {
        HttpResponse::ServiceUnavailable().json(HealthResponse::new("unavailable", &request))
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    use std::time::Duration;

    use crate::state::ReadinessCache;

    #[test]
    fn readiness_reports_no_pool_or_configuration_detail() {
        let source = include_str!("health.rs");
        let response = source
            .split_once("struct HealthResponse {")
            .and_then(|(_, tail)| tail.split_once('}'))
            .map(|(fields, _)| fields)
            .expect("health response should remain inspectable");

        assert_eq!(response.matches(": ").count(), 3);
        for field in ["status", "service", "version"] {
            assert!(response.contains(field));
        }
    }

    #[test]
    fn liveness_handler_is_dependency_free() {
        let source = include_str!("health.rs");
        let live = source
            .split_once("pub async fn live(")
            .and_then(|(_, tail)| tail.split_once("pub async fn ready("))
            .map(|(handler, _)| handler)
            .expect("liveness handler should remain inspectable");

        assert!(!live.contains("AppState"));
        assert!(!live.contains(".db"));
        assert!(!live.contains("ping("));
    }

    #[actix_web::test]
    async fn readiness_reuses_one_check_within_its_ttl() {
        let checks = Arc::new(AtomicUsize::new(0));
        let cache = ReadinessCache::new(Duration::from_secs(60));
        let first_checks = Arc::clone(&checks);
        let first = cache
            .get_or_check(|| async move {
                first_checks.fetch_add(1, Ordering::Relaxed);
                true
            })
            .await;
        let second_checks = Arc::clone(&checks);
        let second = cache
            .get_or_check(|| async move {
                second_checks.fetch_add(1, Ordering::Relaxed);
                false
            })
            .await;

        assert!(first && second);
        assert_eq!(checks.load(Ordering::Relaxed), 1);
    }
}
