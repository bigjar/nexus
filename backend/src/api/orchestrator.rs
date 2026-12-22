//! HTTP REST and NDJSON event stream routes for the Multi-Agent Orchestrator.

use super::extract::{OptionalJson, no_store, reply};
use crate::{
    Workbench,
    error::{AppError, AppResult},
    orchestrator::{
        self,
        model::{CreateRunRequest, EngineTarget, PlanTaskDraft},
    },
};
use axum::{
    Router,
    body::{Body, Bytes},
    extract::{Path, Query, State},
    http::header,
    response::{IntoResponse, Response},
    routing::{get, post, put},
};
use serde_json::{Value, json};
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::sync::broadcast;

pub(super) fn router() -> Router<Arc<Workbench>> {
    Router::new()
        .route("/orchestrations", get(list_runs).post(create_run))
        .route("/orchestrations/{run_id}", get(get_run))
        .route("/orchestrations/{run_id}/stream", get(stream_run))
        .route("/orchestrations/{run_id}/plan", put(update_plan))
        .route("/orchestrations/{run_id}/approve-plan", post(approve_plan))
        .route("/orchestrations/{run_id}/cancel", post(cancel_run))
        .route(
            "/orchestrations/{run_id}/tasks/{task_id}/dispatch",
            post(redispatch_task),
        )
        .route(
            "/orchestrations/{run_id}/tasks/{task_id}/select",
            post(select_dispatch),
        )
        .route(
            "/orchestrations/{run_id}/dispatches/{dispatch_id}/diff",
            get(get_dispatch_diff),
        )
        .route(
            "/orchestrations/{run_id}/dispatches/{dispatch_id}/annotations",
            post(add_annotation),
        )
        .route(
            "/orchestrations/{run_id}/integrate",
            post(run_integration).get(get_integration_diff),
        )
        .route("/orchestrations/{run_id}/merge", post(merge_run))
}

async fn list_runs(
    State(app): State<Arc<Workbench>>,
    Query(query): Query<HashMap<String, String>>,
) -> AppResult<Response> {
    let project_id = query.get("project_id").map(String::as_str);
    let runs = orchestrator::list_runs(&app, project_id)?;
    Ok(no_store(reply(json!({ "runs": runs }))))
}

async fn create_run(
    State(app): State<Arc<Workbench>>,
    OptionalJson(body): OptionalJson,
) -> AppResult<Response> {
    let req: CreateRunRequest = serde_json::from_value(body)
        .map_err(|err| AppError::bad_request(format!("编排请求参数无效：{err}")))?;
    let detail = orchestrator::create_run(app, req)
        .await
        .map_err(|err| AppError::bad_request(err.to_string()))?;
    Ok(no_store(reply(detail)))
}

async fn get_run(
    State(app): State<Arc<Workbench>>,
    Path(run_id): Path<String>,
) -> AppResult<Response> {
    let detail = orchestrator::get_run_detail(&app, &run_id)
        .map_err(|err| AppError::not_found(err.to_string()))?;
    Ok(no_store(reply(detail)))
}

async fn stream_run(State(app): State<Arc<Workbench>>, Path(run_id): Path<String>) -> Response {
    let rx = app.runtime.events.subscribe_global();
    let initial = (app, run_id, rx, true);

    let body_stream = futures::stream::unfold(initial, |(app, run_id, mut rx, send_initial)| async move {
        if send_initial {
            if let Ok(detail) = orchestrator::get_run_detail(&app, &run_id) {
                let line = format!("{}\n", json!({ "kind": "snapshot", "detail": detail }));
                return Some((
                    Ok::<Bytes, std::io::Error>(Bytes::from(line)),
                    (app, run_id, rx, false),
                ));
            }
            return None;
        }

        loop {
            match tokio::time::timeout(Duration::from_secs(12), rx.recv()).await {
                Ok(Ok(event)) => {
                    let topic = event["topic"].as_str().unwrap_or("");
                    let entity = event["entity_id"].as_str().unwrap_or("");
                    let relevant = (topic == "orchestrations_changed" && (entity.is_empty() || entity == run_id))
                        || matches!(topic, "attention_changed" | "runs_changed");
                    if relevant && let Ok(detail) = orchestrator::get_run_detail(&app, &run_id) {
                        let line = format!("{}\n", json!({ "kind": "snapshot", "detail": detail }));
                        return Some((
                            Ok::<Bytes, std::io::Error>(Bytes::from(line)),
                            (app, run_id, rx, false),
                        ));
                    }
                }
                Ok(Err(broadcast::error::RecvError::Lagged(_))) => {
                    if let Ok(detail) = orchestrator::get_run_detail(&app, &run_id) {
                        let line = format!("{}\n", json!({ "kind": "snapshot", "detail": detail }));
                        return Some((
                            Ok::<Bytes, std::io::Error>(Bytes::from(line)),
                            (app, run_id, rx, false),
                        ));
                    }
                }
                Ok(Err(broadcast::error::RecvError::Closed)) => return None,
                Err(_) => {
                    let hb = format!("{}\n", json!({ "kind": "stream_heartbeat" }));
                    return Some((
                        Ok::<Bytes, std::io::Error>(Bytes::from(hb)),
                        (app, run_id, rx, false),
                    ));
                }
            }
        }
    });

    (
        [
            (header::CONTENT_TYPE, "application/x-ndjson"),
            (header::CACHE_CONTROL, "no-cache"),
        ],
        Body::from_stream(body_stream),
    )
        .into_response()
}

async fn update_plan(
    State(app): State<Arc<Workbench>>,
    Path(run_id): Path<String>,
    OptionalJson(body): OptionalJson,
) -> AppResult<Response> {
    let drafts: Vec<PlanTaskDraft> = serde_json::from_value(body["tasks"].clone())
        .map_err(|err| AppError::bad_request(format!("计划任务列表无效：{err}")))?;
    let detail = orchestrator::update_plan(&app, &run_id, drafts)
        .map_err(|err| AppError::bad_request(err.to_string()))?;
    Ok(no_store(reply(detail)))
}

async fn approve_plan(
    State(app): State<Arc<Workbench>>,
    Path(run_id): Path<String>,
) -> AppResult<Response> {
    let detail = orchestrator::approve_plan(app, &run_id)
        .await
        .map_err(|err| AppError::bad_request(err.to_string()))?;
    Ok(no_store(reply(detail)))
}

async fn cancel_run(
    State(app): State<Arc<Workbench>>,
    Path(run_id): Path<String>,
) -> AppResult<Response> {
    app.orchestrator.cancel_run(&app, &run_id).await?;
    let detail = orchestrator::get_run_detail(&app, &run_id)?;
    Ok(no_store(reply(detail)))
}

async fn redispatch_task(
    State(app): State<Arc<Workbench>>,
    Path((run_id, task_id)): Path<(String, String)>,
    OptionalJson(body): OptionalJson,
) -> AppResult<Response> {
    let override_author: Option<EngineTarget> = body
        .get("author")
        .filter(|v| !v.is_null())
        .map(|v| serde_json::from_value(v.clone()))
        .transpose()
        .map_err(|err| AppError::bad_request(format!("作者模型参数无效：{err}")))?;
    let override_reviewer: Option<Option<EngineTarget>> = if body.get("reviewer").is_some() {
        let v = &body["reviewer"];
        if v.is_null() {
            Some(None)
        } else {
            Some(Some(serde_json::from_value(v.clone()).map_err(|err| {
                AppError::bad_request(format!("审稿模型参数无效：{err}"))
            })?))
        }
    } else {
        None
    };
    let note = body["note"].as_str().map(str::to_string);
    let include_annotations = body["include_annotations"].as_bool().unwrap_or(true);
    let detail = orchestrator::redispatch_task(
        app,
        &run_id,
        &task_id,
        override_author,
        override_reviewer,
        note,
        include_annotations,
    )
    .await
    .map_err(|err| AppError::bad_request(err.to_string()))?;
    Ok(no_store(reply(detail)))
}

async fn select_dispatch(
    State(app): State<Arc<Workbench>>,
    Path((run_id, task_id)): Path<(String, String)>,
    OptionalJson(body): OptionalJson,
) -> AppResult<Response> {
    let dispatch_id = body["dispatch_id"]
        .as_str()
        .ok_or_else(|| AppError::bad_request("缺少 dispatch_id"))?;
    let detail = orchestrator::select_dispatch(app, &run_id, &task_id, dispatch_id)
        .await
        .map_err(|err| AppError::bad_request(err.to_string()))?;
    Ok(no_store(reply(detail)))
}

async fn get_dispatch_diff(
    State(app): State<Arc<Workbench>>,
    Path((run_id, dispatch_id)): Path<(String, String)>,
) -> AppResult<Response> {
    let payload = orchestrator::get_dispatch_diff(&app, &run_id, &dispatch_id)
        .await
        .map_err(|err| AppError::bad_request(err.to_string()))?;
    Ok(no_store(reply(payload)))
}

async fn add_annotation(
    State(app): State<Arc<Workbench>>,
    Path((run_id, dispatch_id)): Path<(String, String)>,
    OptionalJson(body): OptionalJson,
) -> AppResult<Response> {
    let path = body["path"].as_str().unwrap_or("").to_string();
    let line = body["line"].as_u64().unwrap_or(1) as u32;
    let hunk_id = body["hunk_id"].as_str().map(str::to_string);
    let comment = body["body"].as_str().unwrap_or("").to_string();
    let ann = orchestrator::add_annotation(&app, &run_id, &dispatch_id, path, line, hunk_id, comment)
        .map_err(|err| AppError::bad_request(err.to_string()))?;
    Ok(no_store(reply(serde_json::to_value(ann)?)))
}

async fn run_integration(
    State(app): State<Arc<Workbench>>,
    Path(run_id): Path<String>,
) -> AppResult<Response> {
    let payload = orchestrator::run_integration(&app, &run_id)
        .await
        .map_err(|err| AppError::bad_request(err.to_string()))?;
    Ok(no_store(reply(payload)))
}

async fn get_integration_diff(
    State(app): State<Arc<Workbench>>,
    Path(run_id): Path<String>,
) -> AppResult<Response> {
    let run = orchestrator::load_run(&app, &run_id)?
        .ok_or_else(|| AppError::not_found("编排 Run 不存在"))?;
    let diff = orchestrator::integrator::integration_diff(&app, &run)
        .await
        .map_err(|err| AppError::bad_request(err.to_string()))?;
    Ok(no_store(reply(json!({
        "integration": run.integration,
        "diff": diff,
    }))))
}

async fn merge_run(
    State(app): State<Arc<Workbench>>,
    Path(run_id): Path<String>,
    OptionalJson(body): OptionalJson,
) -> AppResult<Response> {
    let strategy = body["strategy"].as_str().unwrap_or("branch");
    let digest = body["digest"]
        .as_str()
        .ok_or_else(|| AppError::bad_request("缺少集成差异摘要 digest"))?;
    let branch = body["branch"].as_str();
    let payload: Value = orchestrator::merge_run(&app, &run_id, strategy, digest, branch)
        .await
        .map_err(|err| AppError::bad_request(err.to_string()))?;
    Ok(no_store(reply(payload)))
}
