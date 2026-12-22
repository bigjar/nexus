//! HTTP routes for OpenAI native authentication (isolated OAuth + shared Codex CLI).

use super::extract::{OptionalJson, no_store, reply};
use crate::{
    Workbench,
    config::OpenAiAuthSource,
    error::{AppError, AppResult},
};
use axum::{
    Router,
    extract::{Query, State},
    response::Response,
    routing::{get, post},
};
use serde_json::json;
use std::{collections::HashMap, sync::Arc};

pub(super) fn router() -> Router<Arc<Workbench>> {
    Router::new()
        .route("/openai-auth/status", get(status))
        .route("/openai-auth/login/start", post(login_start))
        .route("/openai-auth/login/cancel", post(login_cancel))
        .route("/openai-auth/logout", post(logout))
        .route("/openai-auth/models", get(models))
        .route("/openai-auth/rate-limits", get(rate_limits))
}

fn parse_source(raw: Option<&str>) -> AppResult<OpenAiAuthSource> {
    match raw.unwrap_or("workbench_isolated") {
        "workbench_isolated" => Ok(OpenAiAuthSource::WorkbenchIsolated),
        "codex_cli_shared" => Ok(OpenAiAuthSource::CodexCliShared),
        _ => Err(AppError::bad_request("无效的 OpenAI 凭据来源")),
    }
}

async fn status(State(app): State<Arc<Workbench>>) -> AppResult<Response> {
    Ok(no_store(reply(app.openai_auth.status().await)))
}

async fn login_start(
    State(app): State<Arc<Workbench>>,
    OptionalJson(body): OptionalJson,
) -> AppResult<Response> {
    let mode = body["mode"].as_str().unwrap_or("browser");
    let view = match mode {
        "browser" => app.openai_auth.start_browser_login(app.clone()).await?,
        "device_code" => {
            app.openai_auth
                .start_device_code_login(app.clone())
                .await?
        }
        _ => return Err(AppError::bad_request("不支持的 OpenAI 登录方式")),
    };
    Ok(no_store(reply(serde_json::to_value(view)?)))
}

async fn login_cancel(State(app): State<Arc<Workbench>>) -> AppResult<Response> {
    let canceled = app.openai_auth.cancel_login(&app.runtime.events).await;
    Ok(no_store(reply(json!({ "canceled": canceled }))))
}

async fn logout(State(app): State<Arc<Workbench>>) -> AppResult<Response> {
    let removed = app.openai_auth.logout_isolated(&app.runtime.events).await?;
    Ok(no_store(reply(json!({
        "ok": true,
        "removed": removed,
        "status": app.openai_auth.status().await,
    }))))
}

async fn models(
    State(app): State<Arc<Workbench>>,
    Query(query): Query<HashMap<String, String>>,
) -> AppResult<Response> {
    let source = parse_source(query.get("source").map(String::as_str))?;
    let force_refresh = query.get("refresh").map(String::as_str) == Some("true");
    let models = app.openai_auth.list_models(source, force_refresh).await?;
    Ok(no_store(reply(json!({
        "ok": true,
        "source": source,
        "models": models,
    }))))
}

async fn rate_limits(
    State(app): State<Arc<Workbench>>,
    Query(query): Query<HashMap<String, String>>,
) -> AppResult<Response> {
    let source = parse_source(query.get("source").map(String::as_str))?;
    let snapshot = app.openai_auth.rate_limits(source).await?;
    Ok(no_store(reply(snapshot)))
}
