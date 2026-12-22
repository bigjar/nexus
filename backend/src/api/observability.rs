//! HTTP routes for local observability metrics, waterfall traces, JSONL exports,
//! sanitized eval-case capture, and opt-in OTLP settings.

use super::extract::{OptionalJson, reply};
use crate::{Workbench, error::AppResult};
use axum::{
    Router,
    extract::{Path, Query, State},
    http::{HeaderValue, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde_json::json;
use std::{collections::HashMap, sync::Arc};

pub(super) fn router() -> Router<Arc<Workbench>> {
    Router::new()
        .route("/observability/summary", get(summary))
        .route("/observability/runs", get(list_runs))
        .route("/observability/runs/{id}/trace", get(run_trace))
        .route("/observability/runs/{id}/export.jsonl", get(export_jsonl))
        .route("/observability/runs/{id}/export-eval", post(export_eval))
        .route(
            "/observability/settings",
            get(get_settings).put(put_settings),
        )
        .route("/observability/settings/test", post(test_settings))
}

async fn summary(
    State(app): State<Arc<Workbench>>,
    Query(query): Query<HashMap<String, String>>,
) -> AppResult<Response> {
    let days = query
        .get("days")
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(30);
    let model = query.get("model").map(String::as_str);
    let workspace = query.get("workspace_id").map(String::as_str);
    let dto = crate::observability::summary(&app, days, model, workspace)?;
    Ok(reply(serde_json::to_value(dto)?))
}

async fn list_runs(
    State(app): State<Arc<Workbench>>,
    Query(query): Query<HashMap<String, String>>,
) -> AppResult<Response> {
    let limit = query
        .get("limit")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(50);
    let model = query.get("model").map(String::as_str);
    let status = query.get("status").map(String::as_str);
    let workspace = query.get("workspace_id").map(String::as_str);
    let runs = crate::observability::list_runs(&app, limit, model, status, workspace)?;
    Ok(reply(json!({ "runs": runs })))
}

async fn run_trace(
    State(app): State<Arc<Workbench>>,
    Path(id): Path<String>,
) -> AppResult<Response> {
    Ok(reply(crate::observability::run_trace(&app, &id)?))
}

async fn export_jsonl(
    State(app): State<Arc<Workbench>>,
    Path(id): Path<String>,
) -> AppResult<Response> {
    let body = crate::observability::export_run_jsonl(&app, &id)?;
    let safe_id: String = id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(64)
        .collect();
    let disposition = format!(
        "attachment; filename=\"nexus-trace-{}.jsonl\"",
        if safe_id.is_empty() { "run" } else { &safe_id }
    );
    let mut response = (StatusCode::OK, body).into_response();
    response.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/x-ndjson; charset=utf-8"),
    );
    if let Ok(val) = HeaderValue::from_str(&disposition) {
        response
            .headers_mut()
            .insert(header::CONTENT_DISPOSITION, val);
    }
    Ok(response)
}

async fn export_eval(
    State(app): State<Arc<Workbench>>,
    Path(id): Path<String>,
) -> AppResult<Response> {
    Ok(reply(crate::observability::export_sanitized_eval_case(
        &app, &id,
    )?))
}

async fn get_settings(State(app): State<Arc<Workbench>>) -> AppResult<Response> {
    let dto = crate::observability::get_settings(&app)?;
    Ok(reply(serde_json::to_value(dto)?))
}

async fn put_settings(
    State(app): State<Arc<Workbench>>,
    OptionalJson(body): OptionalJson,
) -> AppResult<Response> {
    let _gate = app.configuration_gate.acquire().await?;
    let dto = crate::observability::put_settings(&app, body)?;
    Ok(reply(serde_json::to_value(dto)?))
}

async fn test_settings(
    State(app): State<Arc<Workbench>>,
    OptionalJson(body): OptionalJson,
) -> AppResult<Response> {
    Ok(reply(
        crate::observability::test_otlp_connection(&app, body).await?,
    ))
}
