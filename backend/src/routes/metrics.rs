use actix_web::http::header::{CACHE_CONTROL, CONTENT_TYPE};
use actix_web::{HttpRequest, HttpResponse, web};

use crate::observability::has_metrics_token;
use crate::state::AppState;

pub async fn metrics(state: web::Data<AppState>, request: HttpRequest) -> HttpResponse {
    if state.config.metrics_token.is_none() {
        return HttpResponse::NotFound().finish();
    }
    if !has_metrics_token(&state, &request) {
        return HttpResponse::Unauthorized().finish();
    }

    HttpResponse::Ok()
        .insert_header((CONTENT_TYPE, "text/plain; version=0.0.4; charset=utf-8"))
        .insert_header((CACHE_CONTROL, "no-store"))
        .body(state.metrics.render(&state.database_pools.statuses()))
}
