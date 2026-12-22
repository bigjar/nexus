//! Integration tests for local observability metrics, waterfall traces,
//! JSONL export, sanitized eval-case capture, and opt-in OTLP/HTTP export.

use anyhow::Result;
use axum::{
    Router,
    body::{Body, to_bytes},
    extract::State,
    http::{Method, Request, StatusCode},
    routing::post,
};
use nexus::{Workbench, api, types::RunRequest};
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::sync::Mutex;
use tower::ServiceExt;

async fn json_request(
    router: &Router,
    method: Method,
    uri: &str,
    body: Option<Value>,
) -> Result<(StatusCode, Value)> {
    let mut builder = Request::builder().method(method).uri(uri);
    let req = if let Some(payload) = body {
        builder = builder.header("content-type", "application/json");
        builder.body(Body::from(payload.to_string()))?
    } else {
        builder.body(Body::empty())?
    };
    let response = router.clone().oneshot(req).await?;
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 1024 * 1024).await?;
    let value: Value = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| json!({ "_raw": String::from_utf8_lossy(&bytes).to_string() }));
    Ok((status, value))
}

#[tokio::test]
async fn observability_backfills_aggregates_traces_jsonl_and_sanitizes_eval_export() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let data = dir.path().join("data");
    let workspace = dir.path().join("workspace");
    let web = dir.path().join("web");
    std::fs::create_dir_all(&workspace)?;
    std::fs::create_dir_all(&web)?;

    let app = Workbench::open(data, workspace.clone())?;
    let router = api::router(app.clone(), web);

    // Seed Run 1: completed run with model calls, one successful tool call, one failed tool call, and a secret in prompt.
    let req1: RunRequest = serde_json::from_value(json!({
        "prompt": format!(
            "Check {} with sk-secret1234567890abcdef and Bearer secret_tok_99999",
            workspace.join("app.rs").display()
        ),
        "thread_id": "t-obs-1",
        "workspace_id": "default",
        "model": "gpt-4.1-mini",
        "permission_mode": "workspace-write",
        "execution_mode": "native"
    }))?;
    let r1 = app.store.create_run(&req1, None)?;
    app.store.event(
        &r1,
        json!({"kind":"run_started","workspace":workspace.display().to_string()}),
    )?;
    app.store.event(
        &r1,
        json!({"kind":"model_call_started","role":"main","model_name":"gpt-4.1-mini"}),
    )?;
    tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    app.store.event(
        &r1,
        json!({"kind":"assistant_message_delta","text":"Working"}),
    )?;
    tokio::time::sleep(std::time::Duration::from_millis(15)).await;
    app.store.event(
        &r1,
        json!({"kind":"model_call_finished","role":"main","status":"completed"}),
    )?;
    app.store.event(
        &r1,
        json!({"kind":"tool_call","call_id":"c1","tool":"read_file"}),
    )?;
    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    app.store.event(
        &r1,
        json!({"kind":"tool_result","call_id":"c1","tool":"read_file","ok":true}),
    )?;
    app.store.event(
        &r1,
        json!({"kind":"tool_call","call_id":"c2","tool":"run_command"}),
    )?;
    tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    app.store.event(
        &r1,
        json!({"kind":"tool_result","call_id":"c2","tool":"run_command","ok":false,"error":"exit code 1"}),
    )?;
    app.store.usage(
        &r1,
        &json!({"input_tokens":400,"output_tokens":150,"total_tokens":550,"model_calls":1,"estimated":false}),
    )?;
    app.store.finalize(&r1, "completed", "Done", json!({}))?;

    // Seed Run 2: failed run due to provider error.
    let req2: RunRequest = serde_json::from_value(json!({
        "prompt": "Run diagnostics",
        "thread_id": "t-obs-2",
        "workspace_id": "default",
        "model": "claude-sonnet",
        "permission_mode": "read-only",
        "execution_mode": "native"
    }))?;
    let r2 = app.store.create_run(&req2, None)?;
    app.store
        .event(&r2, json!({"kind":"run_started","at_ms":0}))?;
    app.store.usage(
        &r2,
        &json!({"input_tokens":100,"output_tokens":0,"total_tokens":100,"model_calls":1,"estimated":true}),
    )?;
    app.store.finalize(
        &r2,
        "failed",
        "运行失败：HTTP 502 upstream provider timeout",
        json!({"at_ms":1500,"elapsed_ms":1500,"stop_reason":"HTTP 502 upstream provider timeout"}),
    )?;

    // 1. Summary endpoint backfills & aggregates both runs accurately.
    let (status, summary) = json_request(
        &router,
        Method::GET,
        "/api/observability/summary?days=30",
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(summary["total_runs"], 2);
    assert_eq!(summary["completed_runs"], 1);
    assert_eq!(summary["failed_runs"], 1);
    assert_eq!(summary["success_rate"], 0.5);
    assert_eq!(summary["total_tokens"], 650);
    assert_eq!(summary["total_tool_calls"], 2);
    assert_eq!(summary["total_tool_errors"], 1);
    assert_eq!(summary["tool_error_rate"], 0.5);
    assert!(summary["ttft_p50_ms"].as_u64().unwrap_or(0) >= 10);
    assert_eq!(summary["by_model"].as_array().unwrap().len(), 2);
    assert_eq!(summary["top_tools"][0]["tool"], "run_command");
    assert_eq!(summary["top_tools"][0]["errors"], 1);

    // 2. Runs listing supports filtering by model.
    let (status, filtered) = json_request(
        &router,
        Method::GET,
        "/api/observability/runs?model=claude-sonnet",
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let runs = filtered["runs"].as_array().unwrap();
    assert_eq!(runs.len(), 1);
    assert_eq!(runs[0]["run_id"], r2);
    assert_eq!(runs[0]["outcome_category"], "provider_error");

    // 3. Per-run trace includes waterfall spans for run, model, and tools.
    let (status, trace) = json_request(
        &router,
        Method::GET,
        &format!("/api/observability/runs/{r1}/trace"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert!(trace["metric"]["ttft_ms"].as_u64().unwrap_or(0) >= 10);
    assert_eq!(trace["metric"]["tool_calls"], 2);
    assert_eq!(trace["metric"]["tool_error_count"], 1);
    let spans = trace["spans"].as_array().unwrap();
    assert!(spans.iter().any(|s| s["kind"] == "run"));
    assert!(
        spans
            .iter()
            .any(|s| s["kind"] == "model" && s["duration_ms"].as_u64().unwrap_or(0) >= 10)
    );
    assert!(spans.iter().any(|s| s["kind"] == "tool"
        && s["name"] == "read_file"
        && s["duration_ms"].as_u64().unwrap_or(0) >= 5));
    assert!(
        spans
            .iter()
            .any(|s| s["kind"] == "tool" && s["name"] == "run_command" && s["status"] == "error")
    );

    // 4. JSONL export returns valid NDJSON lines with header, metric, spans, and events.
    let res = router
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/api/observability/runs/{r1}/export.jsonl"))
                .body(Body::empty())?,
        )
        .await?;
    assert_eq!(res.status(), StatusCode::OK);
    let raw_jsonl = String::from_utf8(to_bytes(res.into_body(), 1024 * 1024).await?.to_vec())?;
    let parsed_lines: Vec<Value> = raw_jsonl
        .lines()
        .filter(|l| !l.trim().is_empty())
        .map(serde_json::from_str)
        .collect::<std::result::Result<_, _>>()?;
    assert_eq!(parsed_lines[0]["record_type"], "header");
    assert!(parsed_lines.iter().any(|l| l["record_type"] == "metric"));
    assert!(parsed_lines.iter().any(|l| l["record_type"] == "span"));
    assert!(parsed_lines.iter().any(|l| l["record_type"] == "event"));

    // 5. Sanitized eval-case export redacts API keys, bearer tokens, and workspace paths.
    let (status, eval_case) = json_request(
        &router,
        Method::POST,
        &format!("/api/observability/runs/{r1}/export-eval"),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let prompt = eval_case["run"]["prompt"].as_str().unwrap();
    assert!(!prompt.contains("sk-secret1234567890abcdef"));
    assert!(!prompt.contains("secret_tok_99999"));
    assert!(!prompt.contains(&workspace.display().to_string()));
    assert!(prompt.contains("<WORKSPACE>/app.rs"));
    assert!(prompt.contains("<REDACTED_API_KEY>"));
    assert!(prompt.contains("Bearer <REDACTED>"));
    assert_eq!(eval_case["source_metadata"]["sanitized"], true);

    Ok(())
}

#[tokio::test]
async fn otlp_settings_validation_and_loopback_collector_probe() -> Result<()> {
    let dir = tempfile::tempdir()?;
    let data = dir.path().join("data");
    let workspace = dir.path().join("workspace");
    let web = dir.path().join("web");
    std::fs::create_dir_all(&workspace)?;
    std::fs::create_dir_all(&web)?;

    let app = Workbench::open(data, workspace)?;
    let router = api::router(app.clone(), web);

    // Default settings are privacy-first (disabled, no prompts).
    let (status, initial) =
        json_request(&router, Method::GET, "/api/observability/settings", None).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(initial["otlp_enabled"], false);
    assert_eq!(initial["include_prompts"], false);

    // Enabling without an endpoint is rejected.
    let (status, _) = json_request(
        &router,
        Method::PUT,
        "/api/observability/settings",
        Some(json!({"otlp_enabled": true, "otlp_endpoint": ""})),
    )
    .await?;
    assert_eq!(status, StatusCode::BAD_REQUEST);

    // Start a local loopback mock OTLP collector.
    let received: Arc<Mutex<Vec<Value>>> = Arc::new(Mutex::new(Vec::new()));
    let collector_router = Router::new()
        .route(
            "/v1/traces",
            post(
                |State(bag): State<Arc<Mutex<Vec<Value>>>>,
                 axum::Json(payload): axum::Json<Value>| async move {
                    bag.lock().await.push(payload);
                    StatusCode::OK
                },
            ),
        )
        .with_state(received.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
    let addr = listener.local_addr()?;
    let collector_task = tokio::spawn(async move {
        let _ = axum::serve(listener, collector_router).await;
    });

    let endpoint = format!("http://{addr}/v1/traces");
    let (status, saved) = json_request(
        &router,
        Method::PUT,
        "/api/observability/settings",
        Some(json!({
            "otlp_enabled": true,
            "otlp_endpoint": endpoint,
            "service_name": "nexus-test",
            "include_prompts": false,
            "otlp_headers": {"Authorization": "Bearer local-collector"}
        })),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(saved["otlp_enabled"], true);
    assert_eq!(saved["otlp_headers_configured"], true);
    assert!(saved.get("otlp_headers").is_none());

    // Probe OTLP collector connectivity.
    let (status, probe) = json_request(
        &router,
        Method::POST,
        "/api/observability/settings/test",
        Some(json!({})),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(probe["ok"], true);

    let captured = received.lock().await;
    assert_eq!(captured.len(), 1);
    assert_eq!(
        captured[0]["resourceSpans"][0]["resource"]["attributes"][0]["value"]["stringValue"],
        "nexus-test"
    );

    collector_task.abort();
    Ok(())
}
