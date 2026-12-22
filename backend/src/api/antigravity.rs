//! HTTP routes for Antigravity CLI (`agy`) status, login, model discovery, and usage quota.

use super::extract::{no_store, reply};
use crate::{Workbench, error::AppResult};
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
        .route("/antigravity/status", get(status))
        .route("/antigravity/login/start", post(login_start))
        .route("/antigravity/login/cancel", post(login_cancel))
        .route("/antigravity/models", get(models))
        .route("/antigravity/usage", get(usage))
}

async fn status(State(app): State<Arc<Workbench>>) -> AppResult<Response> {
    let mut info = app.antigravity_auth.status().await;
    if info.signed_in {
        app.antigravity_auth.clear_pending_if_signed_in(true).await;
        info.pending_login = None;
    }
    Ok(no_store(reply(serde_json::to_value(info)?)))
}

async fn login_start(State(app): State<Arc<Workbench>>) -> AppResult<Response> {
    let view = app.antigravity_auth.start_login(app.clone()).await?;
    Ok(no_store(reply(serde_json::to_value(view)?)))
}

async fn login_cancel(State(app): State<Arc<Workbench>>) -> AppResult<Response> {
    let canceled = app
        .antigravity_auth
        .cancel_login(&app.runtime.events)
        .await;
    Ok(no_store(reply(json!({ "canceled": canceled }))))
}

async fn models(
    State(app): State<Arc<Workbench>>,
    Query(query): Query<HashMap<String, String>>,
) -> AppResult<Response> {
    let force_refresh = query.get("refresh").map(String::as_str) == Some("true");
    let models = app
        .antigravity_auth
        .list_models(&app.default_workspace, force_refresh)
        .await?;
    Ok(no_store(reply(json!({
        "ok": true,
        "models": models,
    }))))
}

async fn usage(State(app): State<Arc<Workbench>>) -> AppResult<Response> {
    let snapshot = app.antigravity_auth.usage().await;
    Ok(no_store(reply(snapshot)))
}
