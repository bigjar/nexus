//! Local-first run observability, structured metrics aggregation, waterfall trace derivation,
//! JSONL export, sanitized eval-case generation, and opt-in OTLP/HTTP JSON trace export.

use crate::{
    Workbench,
    error::{AppError, AppResult},
    runtime::RunContext,
    store::RunMetricRow,
    types::{
        contracts::{
            ObservabilityDayStatDto, ObservabilityModelStatDto, ObservabilityOutcomeStatDto,
            ObservabilitySummaryDto, ObservabilityToolStatDto, RunMetricSummaryDto,
            TelemetrySettingsDto, TraceSpanDto,
        },
        now, sha,
    },
};
use anyhow::Result;
use chrono::{DateTime, Duration, Utc};
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    sync::{Arc, OnceLock},
    time::Instant,
};

const TELEMETRY_ENTITY_KIND: &str = "config";
const TELEMETRY_ENTITY_ID: &str = "telemetry";
const DEFAULT_SERVICE_NAME: &str = "nexus-workbench";

#[derive(Debug, Clone, Serialize, Deserialize)]
struct StoredTelemetryConfig {
    #[serde(default)]
    otlp_enabled: bool,
    #[serde(default)]
    otlp_endpoint: String,
    #[serde(default = "default_service_name")]
    service_name: String,
    #[serde(default)]
    include_prompts: bool,
    #[serde(default)]
    otlp_headers: BTreeMap<String, String>,
    #[serde(default)]
    exported_runs: u64,
    #[serde(default)]
    failed_exports: u64,
    #[serde(default)]
    last_export_at: Option<String>,
    #[serde(default)]
    last_export_status: Option<String>,
    #[serde(default)]
    last_export_error: Option<String>,
}

fn default_service_name() -> String {
    DEFAULT_SERVICE_NAME.to_string()
}

impl Default for StoredTelemetryConfig {
    fn default() -> Self {
        Self {
            otlp_enabled: false,
            otlp_endpoint: String::new(),
            service_name: default_service_name(),
            include_prompts: false,
            otlp_headers: BTreeMap::new(),
            exported_runs: 0,
            failed_exports: 0,
            last_export_at: None,
            last_export_status: None,
            last_export_error: None,
        }
    }
}

impl StoredTelemetryConfig {
    fn to_public(&self) -> TelemetrySettingsDto {
        TelemetrySettingsDto {
            otlp_enabled: self.otlp_enabled,
            otlp_endpoint: self.otlp_endpoint.clone(),
            service_name: if self.service_name.trim().is_empty() {
                default_service_name()
            } else {
                self.service_name.clone()
            },
            include_prompts: self.include_prompts,
            otlp_headers_configured: !self.otlp_headers.is_empty(),
            exported_runs: self.exported_runs,
            failed_exports: self.failed_exports,
            last_export_at: self.last_export_at.clone(),
            last_export_status: self.last_export_status.clone(),
            last_export_error: self.last_export_error.clone(),
        }
    }
}

fn load_telemetry_config(app: &Workbench) -> Result<StoredTelemetryConfig> {
    match app
        .store
        .entity(TELEMETRY_ENTITY_KIND, TELEMETRY_ENTITY_ID)?
    {
        Some(value) => Ok(serde_json::from_value(value).unwrap_or_default()),
        None => Ok(StoredTelemetryConfig::default()),
    }
}

fn save_telemetry_config(app: &Workbench, cfg: &StoredTelemetryConfig) -> Result<()> {
    app.store.put(
        TELEMETRY_ENTITY_KIND,
        TELEMETRY_ENTITY_ID,
        serde_json::to_value(cfg)?,
    )
}

fn validate_otlp_endpoint(raw: &str) -> AppResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(String::new());
    }
    if trimmed.len() > 512 || trimmed.chars().any(char::is_control) {
        return Err(AppError::bad_request("OTLP Endpoint 长度或字符无效"));
    }
    let parsed = url::Url::parse(trimmed)
        .map_err(|_| AppError::bad_request("OTLP Endpoint 必须是合法的 http:// 或 https:// URL"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(AppError::bad_request(
            "OTLP Endpoint 仅支持 http 或 https 协议",
        ));
    }
    if parsed.host_str().is_none() {
        return Err(AppError::bad_request("OTLP Endpoint 缺少主机名"));
    }
    Ok(parsed.to_string())
}

fn validate_service_name(raw: &str) -> AppResult<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(default_service_name());
    }
    if trimmed.len() > 120 || trimmed.chars().any(char::is_control) {
        return Err(AppError::bad_request("服务名称无效（最多 120 个可见字符）"));
    }
    Ok(trimmed.to_string())
}

pub fn get_settings(app: &Workbench) -> AppResult<TelemetrySettingsDto> {
    Ok(load_telemetry_config(app)?.to_public())
}

pub fn put_settings(app: &Workbench, body: Value) -> AppResult<TelemetrySettingsDto> {
    let Some(obj) = body.as_object() else {
        return Err(AppError::bad_request("遥测配置必须是 JSON 对象"));
    };
    let mut cfg = load_telemetry_config(app)?;
    if let Some(enabled) = obj.get("otlp_enabled").and_then(Value::as_bool) {
        cfg.otlp_enabled = enabled;
    }
    if let Some(endpoint) = obj.get("otlp_endpoint").and_then(Value::as_str) {
        cfg.otlp_endpoint = validate_otlp_endpoint(endpoint)?;
    }
    if let Some(service_name) = obj.get("service_name").and_then(Value::as_str) {
        cfg.service_name = validate_service_name(service_name)?;
    }
    if let Some(include_prompts) = obj.get("include_prompts").and_then(Value::as_bool) {
        cfg.include_prompts = include_prompts;
    }
    if let Some(clear) = obj.get("clear_headers").and_then(Value::as_bool)
        && clear
    {
        cfg.otlp_headers.clear();
    }
    if let Some(headers) = obj.get("otlp_headers") {
        let Some(map) = headers.as_object() else {
            return Err(AppError::bad_request("otlp_headers 必须是键值对象"));
        };
        if map.len() > 16 {
            return Err(AppError::bad_request("自定义 OTLP 请求头不能超过 16 项"));
        }
        let mut next = BTreeMap::new();
        for (k, v) in map {
            let key = k.trim();
            let Some(val) = v.as_str() else {
                return Err(AppError::bad_request("OTLP 请求头的值必须为字符串"));
            };
            if key.is_empty()
                || key.len() > 128
                || val.len() > 2048
                || key.chars().any(|c| c.is_control() || c.is_whitespace())
                || val.chars().any(char::is_control)
            {
                return Err(AppError::bad_request("OTLP 请求头键或值包含非法字符"));
            }
            next.insert(key.to_string(), val.to_string());
        }
        cfg.otlp_headers = next;
    }
    if cfg.otlp_enabled && cfg.otlp_endpoint.is_empty() {
        return Err(AppError::bad_request(
            "启用 OTLP 导出前必须填写 OTLP Endpoint",
        ));
    }
    save_telemetry_config(app, &cfg)?;
    Ok(cfg.to_public())
}

/// Record structured metrics & spans for a completed run and fire-and-forget OTLP export if enabled.
pub fn record_and_export(ctx: &Arc<RunContext>, status: &str, text: &str) {
    let elapsed_ms = ctx.started.elapsed().as_millis() as u64;
    let model_info = (
        ctx.model.provider.as_str(),
        ctx.model.model.as_str(),
        ctx.model.protocol.as_str(),
    );
    let metric = match derive_run_metric(
        &ctx.app,
        &ctx.rid,
        Some(elapsed_ms),
        Some(model_info),
        Some((status, text)),
    ) {
        Ok(metric) => metric,
        Err(error) => {
            tracing::warn!(run_id = %ctx.rid, %error, "failed to derive run observability metrics");
            return;
        }
    };
    if let Err(error) = ctx.app.store.upsert_run_metric(&metric) {
        tracing::warn!(run_id = %ctx.rid, %error, "failed to persist run observability metrics");
        return;
    }
    let Ok(cfg) = load_telemetry_config(&ctx.app) else {
        return;
    };
    if !cfg.otlp_enabled || cfg.otlp_endpoint.is_empty() {
        return;
    }
    let app = ctx.app.clone();
    let prompt = cfg.include_prompts.then(|| ctx.request.prompt.clone());
    tokio::spawn(async move {
        let outcome = send_otlp_trace(&cfg, &metric, prompt.as_deref()).await;
        if let Ok(mut latest) = load_telemetry_config(&app) {
            latest.last_export_at = Some(now());
            match outcome {
                Ok(()) => {
                    latest.exported_runs = latest.exported_runs.saturating_add(1);
                    latest.last_export_status = Some("ok".to_string());
                    latest.last_export_error = None;
                }
                Err(error) => {
                    latest.failed_exports = latest.failed_exports.saturating_add(1);
                    latest.last_export_status = Some("error".to_string());
                    latest.last_export_error = Some(truncate_str(&error.to_string(), 240));
                    tracing::warn!(run_id = %metric.run_id, %error, "otlp trace export failed");
                }
            }
            let _ = save_telemetry_config(&app, &latest);
        }
    });
}

pub async fn test_otlp_connection(app: &Workbench, body: Value) -> AppResult<Value> {
    let mut cfg = load_telemetry_config(app)?;
    if let Some(endpoint) = body.get("otlp_endpoint").and_then(Value::as_str) {
        cfg.otlp_endpoint = validate_otlp_endpoint(endpoint)?;
    }
    if let Some(service_name) = body.get("service_name").and_then(Value::as_str) {
        cfg.service_name = validate_service_name(service_name)?;
    }
    if cfg.otlp_endpoint.is_empty() {
        return Err(AppError::bad_request("请先填写 OTLP Endpoint"));
    }
    let started = Instant::now();
    let synthetic = RunMetricRow {
        run_id: format!("otlp-probe-{}", uuid::Uuid::new_v4()),
        thread_id: "otlp-probe".to_string(),
        workspace_id: "default".to_string(),
        provider: "probe".to_string(),
        model: "probe".to_string(),
        protocol: "otlp".to_string(),
        execution_mode: "native".to_string(),
        permission_mode: "read-only".to_string(),
        status: "completed".to_string(),
        outcome_category: "completed".to_string(),
        created_at: now(),
        finished_at: now(),
        total_ms: 1,
        ttft_ms: Some(1),
        model_calls: 0,
        tool_calls: 0,
        tool_error_count: 0,
        subagent_calls: 0,
        hook_calls: 0,
        input_tokens: 0,
        output_tokens: 0,
        total_tokens: 0,
        estimated_tokens: false,
        delivery_status: "none".to_string(),
        stop_reason: String::new(),
        tool_breakdown: json!({}),
        spans: json!([TraceSpanDto {
            id: "probe-root".to_string(),
            kind: "run".to_string(),
            name: "nexus.otlp.probe".to_string(),
            start_ms: 0,
            duration_ms: 1,
            status: "completed".to_string(),
            detail: Some("connectivity probe".to_string()),
            parent_id: None,
        }]),
    };
    match send_otlp_trace(&cfg, &synthetic, None).await {
        Ok(()) => Ok(json!({
            "ok": true,
            "endpoint": cfg.otlp_endpoint,
            "latency_ms": started.elapsed().as_millis() as u64,
            "message": format!("OTLP 连接成功（{} ms）", started.elapsed().as_millis())
        })),
        Err(error) => Ok(json!({
            "ok": false,
            "endpoint": cfg.otlp_endpoint,
            "latency_ms": started.elapsed().as_millis() as u64,
            "message": format!("OTLP 导出失败：{error}")
        })),
    }
}

fn hex_id(seed: &str, bytes_len: usize) -> String {
    let digest = sha(seed.as_bytes());
    let hex_len = bytes_len * 2;
    let out: String = digest.chars().take(hex_len).collect();
    if out.chars().all(|c| c == '0') {
        "1".repeat(hex_len)
    } else {
        out
    }
}

fn iso_to_unix_nanos(iso: &str) -> u64 {
    DateTime::parse_from_rfc3339(iso)
        .map(|dt| dt.timestamp_nanos_opt().unwrap_or(0).max(0) as u64)
        .unwrap_or_else(|_| Utc::now().timestamp_nanos_opt().unwrap_or(0).max(0) as u64)
}

fn otlp_kv_str(key: &str, value: &str) -> Value {
    json!({"key": key, "value": {"stringValue": value}})
}

fn otlp_kv_int(key: &str, value: u64) -> Value {
    json!({"key": key, "value": {"intValue": value.to_string()}})
}

pub fn build_otlp_payload(
    service_name: &str,
    metric: &RunMetricRow,
    prompt: Option<&str>,
) -> Value {
    let trace_id = hex_id(&format!("trace:{}", metric.run_id), 16);
    let root_span_id = hex_id(&format!("root:{}", metric.run_id), 8);
    let base_ns = iso_to_unix_nanos(&metric.created_at);
    let end_ns = base_ns.saturating_add(metric.total_ms.saturating_mul(1_000_000));
    let mut root_attrs = vec![
        otlp_kv_str("nexus.run.id", &metric.run_id),
        otlp_kv_str("nexus.thread.id", &metric.thread_id),
        otlp_kv_str("nexus.workspace.id", &metric.workspace_id),
        otlp_kv_str("gen_ai.system", &metric.provider),
        otlp_kv_str("gen_ai.request.model", &metric.model),
        otlp_kv_str("nexus.model.protocol", &metric.protocol),
        otlp_kv_str("nexus.execution_mode", &metric.execution_mode),
        otlp_kv_str("nexus.permission_mode", &metric.permission_mode),
        otlp_kv_str("nexus.run.status", &metric.status),
        otlp_kv_str("nexus.run.outcome_category", &metric.outcome_category),
        otlp_kv_str("nexus.delivery.status", &metric.delivery_status),
        otlp_kv_int("gen_ai.usage.input_tokens", metric.input_tokens),
        otlp_kv_int("gen_ai.usage.output_tokens", metric.output_tokens),
        otlp_kv_int("nexus.usage.total_tokens", metric.total_tokens),
        otlp_kv_int("nexus.model.calls", metric.model_calls),
        otlp_kv_int("nexus.tool.calls", metric.tool_calls),
        otlp_kv_int("nexus.tool.errors", metric.tool_error_count),
    ];
    if let Some(ttft) = metric.ttft_ms {
        root_attrs.push(otlp_kv_int("nexus.latency.ttft_ms", ttft));
    }
    if let Some(prompt_text) = prompt {
        root_attrs.push(otlp_kv_str(
            "gen_ai.prompt.preview",
            &truncate_str(prompt_text, 500),
        ));
    }
    let root_status_code = if matches!(metric.status.as_str(), "failed" | "interrupted") {
        2
    } else {
        1
    };

    let mut otlp_spans = vec![json!({
        "traceId": trace_id,
        "spanId": root_span_id,
        "name": format!("nexus.run {}", metric.model),
        "kind": 1,
        "startTimeUnixNano": base_ns.to_string(),
        "endTimeUnixNano": end_ns.to_string(),
        "attributes": root_attrs,
        "status": {
            "code": root_status_code,
            "message": truncate_str(&metric.stop_reason, 200)
        }
    })];

    let spans: Vec<TraceSpanDto> = serde_json::from_value(metric.spans.clone()).unwrap_or_default();
    for (idx, span) in spans.into_iter().enumerate() {
        if span.kind == "run" {
            continue;
        }
        let span_id = hex_id(&format!("span:{}:{}:{}", metric.run_id, idx, span.id), 8);
        let start_ns = base_ns.saturating_add(span.start_ms.saturating_mul(1_000_000));
        let finish_ns = start_ns.saturating_add(span.duration_ms.max(1).saturating_mul(1_000_000));
        let mut attrs = vec![
            otlp_kv_str("nexus.span.kind", &span.kind),
            otlp_kv_str("nexus.span.status", &span.status),
        ];
        if let Some(detail) = span.detail.as_deref() {
            attrs.push(otlp_kv_str("nexus.span.detail", &truncate_str(detail, 300)));
        }
        let code = if matches!(span.status.as_str(), "error" | "failed" | "denied") {
            2
        } else {
            1
        };
        otlp_spans.push(json!({
            "traceId": trace_id,
            "spanId": span_id,
            "parentSpanId": root_span_id,
            "name": format!("nexus.{}.{}", span.kind, span.name),
            "kind": 3,
            "startTimeUnixNano": start_ns.to_string(),
            "endTimeUnixNano": finish_ns.to_string(),
            "attributes": attrs,
            "status": { "code": code }
        }));
    }

    json!({
        "resourceSpans": [{
            "resource": {
                "attributes": [
                    otlp_kv_str("service.name", service_name),
                    otlp_kv_str("service.version", env!("CARGO_PKG_VERSION")),
                    otlp_kv_str("telemetry.sdk.name", "nexus-workbench")
                ]
            },
            "scopeSpans": [{
                "scope": {
                    "name": "codex-workbench.observability",
                    "version": env!("CARGO_PKG_VERSION")
                },
                "spans": otlp_spans
            }]
        }]
    })
}

async fn send_otlp_trace(
    cfg: &StoredTelemetryConfig,
    metric: &RunMetricRow,
    prompt: Option<&str>,
) -> Result<()> {
    let payload = build_otlp_payload(&cfg.service_name, metric, prompt);
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(5))
        .build()?;
    let mut req = client
        .post(&cfg.otlp_endpoint)
        .header("content-type", "application/json")
        .json(&payload);
    for (k, v) in &cfg.otlp_headers {
        req = req.header(k.as_str(), v.as_str());
    }
    let response = req.send().await?;
    let status = response.status();
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        anyhow::bail!("HTTP {}: {}", status.as_u16(), truncate_str(&body, 160));
    }
    Ok(())
}

/// Derive a complete `RunMetricRow` (KPIs + per-tool breakdown + waterfall spans) from SQLite state.
pub fn derive_run_metric(
    app: &Workbench,
    run_id: &str,
    override_elapsed_ms: Option<u64>,
    override_model: Option<(&str, &str, &str)>,
    override_outcome: Option<(&str, &str)>,
) -> Result<RunMetricRow> {
    let run = app.store.run(run_id)?;
    let events = app.store.events(run_id, -1)?;
    let calls = app.store.calls(run_id)?;
    let delivery = app.store.entity("run_delivery", run_id)?;

    let request = &run["request"];
    let usage = &run["usage"];
    let status = override_outcome
        .map(|(s, _)| s.to_string())
        .or_else(|| run["status"].as_str().map(str::to_string))
        .unwrap_or_else(|| "unknown".to_string());
    let thread_id = run["thread_id"].as_str().unwrap_or("").to_string();
    let workspace_id = request["workspace_id"]
        .as_str()
        .unwrap_or("default")
        .to_string();
    let execution_mode = request["execution_mode"]
        .as_str()
        .unwrap_or("native")
        .to_string();
    let permission_mode = request["permission_mode"]
        .as_str()
        .unwrap_or("read-only")
        .to_string();
    let created_at = run["created_at"].as_str().unwrap_or("").to_string();
    let finished_at = run["updated_at"]
        .as_str()
        .unwrap_or(&created_at)
        .to_string();

    let (provider, model, protocol) = if let Some((p, m, proto)) = override_model {
        (p.to_string(), m.to_string(), proto.to_string())
    } else {
        let req_model = request["model"].as_str().unwrap_or("").to_string();
        let event_model = events
            .iter()
            .find_map(|e| e["model_name"].as_str().filter(|s| !s.is_empty()))
            .unwrap_or("")
            .to_string();
        let resolved_model = if !req_model.is_empty() {
            req_model
        } else {
            event_model
        };
        let resolved_provider = request["provider"].as_str().unwrap_or("").to_string();
        let resolved_protocol = request["protocol"].as_str().unwrap_or("").to_string();
        (resolved_provider, resolved_model, resolved_protocol)
    };

    let run_start_at_ms = events
        .iter()
        .find(|e| e["kind"] == "run_started")
        .and_then(|e| e["at_ms"].as_u64())
        .unwrap_or(0);

    let max_event_at_ms = events
        .iter()
        .filter_map(|e| e["at_ms"].as_u64())
        .max()
        .unwrap_or(0);

    let terminal_elapsed = events
        .iter()
        .rev()
        .find(|e| e["kind"] == "run_complete")
        .and_then(|e| e["elapsed_ms"].as_u64());

    let timestamp_diff_ms = match (
        DateTime::parse_from_rfc3339(&created_at),
        DateTime::parse_from_rfc3339(&finished_at),
    ) {
        (Ok(start), Ok(end)) => (end - start).num_milliseconds().max(0) as u64,
        _ => 0,
    };

    let total_ms = override_elapsed_ms
        .or(terminal_elapsed)
        .filter(|v| *v > 0)
        .unwrap_or_else(|| {
            max_event_at_ms
                .saturating_sub(run_start_at_ms)
                .max(timestamp_diff_ms)
        });

    // TTFT: earliest first token delta / assistant message / first completed model call.
    let ttft_ms = events
        .iter()
        .find(|e| {
            matches!(
                e["kind"].as_str(),
                Some(
                    "assistant_message_delta"
                        | "assistant_delta"
                        | "text_delta"
                        | "delta"
                        | "assistant_message"
                        | "model_call_finished"
                )
            )
        })
        .and_then(|e| e["at_ms"].as_u64())
        .map(|at| at.saturating_sub(run_start_at_ms));

    // Derive waterfall spans + per-tool stats.
    let mut spans: Vec<TraceSpanDto> = Vec::new();
    let mut tool_starts: HashMap<String, (u64, String, Option<String>)> = HashMap::new();
    let mut tool_stats: BTreeMap<String, (u64, u64, u64)> = BTreeMap::new(); // (calls, errors, total_ms)
    let mut open_model_calls: Vec<(usize, u64, String, String)> = Vec::new();
    let mut model_span_seq = 0usize;
    let mut subagent_calls = 0u64;
    let mut hook_calls = 0u64;
    let mut event_tool_calls = 0u64;
    let mut event_tool_errors = 0u64;

    spans.push(TraceSpanDto {
        id: format!("run:{run_id}"),
        kind: "run".to_string(),
        name: if model.is_empty() {
            "run".to_string()
        } else {
            model.clone()
        },
        start_ms: 0,
        duration_ms: total_ms,
        status: status.clone(),
        detail: None,
        parent_id: None,
    });

    for (idx, event) in events.iter().enumerate() {
        let kind = event["kind"].as_str().unwrap_or("");
        let at_ms = event["at_ms"]
            .as_u64()
            .unwrap_or(run_start_at_ms)
            .saturating_sub(run_start_at_ms);

        match kind {
            "model_call_started" => {
                model_span_seq += 1;
                let role = event["role"].as_str().unwrap_or("main").to_string();
                let mname = event["model_name"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .unwrap_or(&model)
                    .to_string();
                open_model_calls.push((model_span_seq, at_ms, role, mname));
            }
            "model_call_finished" => {
                let st = event["status"].as_str().unwrap_or("completed").to_string();
                let (seq_id, start, role, mname) = open_model_calls.pop().unwrap_or_else(|| {
                    model_span_seq += 1;
                    (
                        model_span_seq,
                        at_ms,
                        event["role"].as_str().unwrap_or("main").to_string(),
                        model.clone(),
                    )
                });
                spans.push(TraceSpanDto {
                    id: format!("model:{seq_id}"),
                    kind: "model".to_string(),
                    name: if mname.is_empty() {
                        format!("model ({role})")
                    } else {
                        format!("{mname} ({role})")
                    },
                    start_ms: start,
                    duration_ms: at_ms.saturating_sub(start),
                    status: st,
                    detail: None,
                    parent_id: Some(format!("run:{run_id}")),
                });
            }
            "tool_call" => {
                let call_id = event["call_id"]
                    .as_str()
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("tc-{idx}"));
                let tool = event["tool"].as_str().unwrap_or("unknown_tool").to_string();
                let parent = event["agent_id"]
                    .as_str()
                    .map(|a| format!("subagent:{a}"))
                    .or_else(|| Some(format!("run:{run_id}")));
                tool_starts.insert(call_id, (at_ms, tool, parent));
            }
            "tool_result" => {
                event_tool_calls += 1;
                let call_id = event["call_id"]
                    .as_str()
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("tr-{idx}"));
                let (start, tool, parent) = tool_starts.remove(&call_id).unwrap_or_else(|| {
                    (
                        at_ms,
                        event["tool"].as_str().unwrap_or("unknown_tool").to_string(),
                        Some(format!("run:{run_id}")),
                    )
                });
                let dur = at_ms.saturating_sub(start);
                let ok = event["ok"].as_bool();
                let outcome_unknown = event["outcome_unknown"] == true;
                let is_err = ok == Some(false)
                    || outcome_unknown
                    || event["result"]["ok"] == false
                    || event["error"].is_string();
                if is_err {
                    event_tool_errors += 1;
                }
                let entry = tool_stats.entry(tool.clone()).or_insert((0, 0, 0));
                entry.0 += 1;
                if is_err {
                    entry.1 += 1;
                }
                entry.2 = entry.2.saturating_add(dur);

                let detail = event["error"]
                    .as_str()
                    .or_else(|| event["result"]["error"].as_str())
                    .or_else(|| event["summary"].as_str())
                    .map(|s| truncate_str(s, 200));
                spans.push(TraceSpanDto {
                    id: format!("tool:{call_id}"),
                    kind: "tool".to_string(),
                    name: tool,
                    start_ms: start,
                    duration_ms: dur,
                    status: if outcome_unknown {
                        "unknown".to_string()
                    } else if is_err {
                        "error".to_string()
                    } else {
                        "completed".to_string()
                    },
                    detail,
                    parent_id: parent,
                });
            }
            "agent_started" | "subagent_started" => {
                subagent_calls += 1;
                let aid = event["agent_id"]
                    .as_str()
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("a-{idx}"));
                let label = event["role"]
                    .as_str()
                    .or_else(|| event["name"].as_str())
                    .unwrap_or("subagent")
                    .to_string();
                spans.push(TraceSpanDto {
                    id: format!("subagent:{aid}"),
                    kind: "subagent".to_string(),
                    name: label,
                    start_ms: at_ms,
                    duration_ms: 0,
                    status: "running".to_string(),
                    detail: None,
                    parent_id: Some(format!("run:{run_id}")),
                });
            }
            "agent_finished" | "subagent_finished" => {
                if let Some(aid) = event["agent_id"].as_str() {
                    let target_id = format!("subagent:{aid}");
                    if let Some(span) = spans.iter_mut().find(|s| s.id == target_id) {
                        span.duration_ms = at_ms.saturating_sub(span.start_ms);
                        span.status = event["status"].as_str().unwrap_or("completed").to_string();
                    }
                }
            }
            k if k.starts_with("plugin_hook") || k.contains("hook_") => {
                hook_calls += 1;
                spans.push(TraceSpanDto {
                    id: format!("hook:{idx}"),
                    kind: "hook".to_string(),
                    name: event["hook_event"]
                        .as_str()
                        .or_else(|| event["hook"].as_str())
                        .unwrap_or(k)
                        .to_string(),
                    start_ms: at_ms,
                    duration_ms: event["elapsed_ms"].as_u64().unwrap_or(0),
                    status: if event["ok"] == false {
                        "error".to_string()
                    } else {
                        "completed".to_string()
                    },
                    detail: event["message"].as_str().map(|s| truncate_str(s, 180)),
                    parent_id: Some(format!("run:{run_id}")),
                });
            }
            "verification" => {
                spans.push(TraceSpanDto {
                    id: format!("delivery:{idx}"),
                    kind: "delivery".to_string(),
                    name: "delivery_verification".to_string(),
                    start_ms: at_ms,
                    duration_ms: 0,
                    status: event["status"].as_str().unwrap_or("unknown").to_string(),
                    detail: None,
                    parent_id: Some(format!("run:{run_id}")),
                });
            }
            _ => {}
        }
    }

    // Close any unclosed model calls or tool calls cleanly so waterfall is always consistent.
    for (seq_id, start, role, mname) in open_model_calls {
        spans.push(TraceSpanDto {
            id: format!("model:{seq_id}"),
            kind: "model".to_string(),
            name: if mname.is_empty() {
                format!("model ({role})")
            } else {
                format!("{mname} ({role})")
            },
            start_ms: start,
            duration_ms: total_ms.saturating_sub(start),
            status: if status == "completed" {
                "completed".to_string()
            } else {
                status.clone()
            },
            detail: None,
            parent_id: Some(format!("run:{run_id}")),
        });
    }
    for (call_id, (start, tool, parent)) in tool_starts {
        event_tool_calls += 1;
        event_tool_errors += 1;
        let entry = tool_stats.entry(tool.clone()).or_insert((0, 0, 0));
        entry.0 += 1;
        entry.1 += 1;
        entry.2 = entry.2.saturating_add(total_ms.saturating_sub(start));
        spans.push(TraceSpanDto {
            id: format!("tool:{call_id}"),
            kind: "tool".to_string(),
            name: tool,
            start_ms: start,
            duration_ms: total_ms.saturating_sub(start),
            status: "interrupted".to_string(),
            detail: Some("tool call did not record a terminal result".to_string()),
            parent_id: parent,
        });
    }

    // Also include calls from `calls` table if events were absent (e.g. legacy/synthetic runs).
    let (tool_calls, tool_error_count) = if event_tool_calls > 0 {
        (event_tool_calls, event_tool_errors)
    } else {
        let mut count = 0u64;
        let mut errors = 0u64;
        for call in &calls {
            count += 1;
            let name = call["name"].as_str().unwrap_or("unknown_tool").to_string();
            let is_err = call["phase"] != "completed"
                || call["result"]["ok"] == false
                || call["result"]["outcome_unknown"] == true;
            if is_err {
                errors += 1;
            }
            let entry = tool_stats.entry(name).or_insert((0, 0, 0));
            entry.0 += 1;
            if is_err {
                entry.1 += 1;
            }
        }
        (count, errors)
    };

    let input_tokens = usage["input_tokens"]
        .as_u64()
        .or_else(|| usage["prompt_tokens"].as_u64())
        .unwrap_or(0);
    let output_tokens = usage["output_tokens"]
        .as_u64()
        .or_else(|| usage["completion_tokens"].as_u64())
        .unwrap_or(0);
    let total_tokens = usage["total_tokens"]
        .as_u64()
        .unwrap_or_else(|| input_tokens.saturating_add(output_tokens));
    let estimated_tokens = usage["estimated"] == true;
    let model_calls = usage["model_calls"]
        .as_u64()
        .unwrap_or_else(|| spans.iter().filter(|s| s.kind == "model").count() as u64);

    let delivery_status = delivery
        .as_ref()
        .and_then(|d| d["verification"]["status"].as_str())
        .map(str::to_string)
        .unwrap_or_else(|| "none".to_string());

    let stop_reason = override_outcome
        .map(|(_, text)| text.to_string())
        .or_else(|| {
            events
                .iter()
                .rev()
                .find(|e| e["kind"] == "run_complete")
                .and_then(|e| e["stop_reason"].as_str().map(str::to_string))
        })
        .or_else(|| {
            if status != "completed" {
                run["result"].as_str().map(str::to_string)
            } else {
                None
            }
        })
        .unwrap_or_default();

    let outcome_category = classify_outcome(&status, &stop_reason, tool_error_count);

    let tool_breakdown: Value = tool_stats
        .into_iter()
        .map(|(tool, (c, e, ms))| {
            (
                tool,
                json!({
                    "calls": c,
                    "errors": e,
                    "total_ms": ms
                }),
            )
        })
        .collect();

    Ok(RunMetricRow {
        run_id: run_id.to_string(),
        thread_id,
        workspace_id,
        provider,
        model,
        protocol,
        execution_mode,
        permission_mode,
        status,
        outcome_category,
        created_at,
        finished_at,
        total_ms,
        ttft_ms,
        model_calls,
        tool_calls,
        tool_error_count,
        subagent_calls,
        hook_calls,
        input_tokens,
        output_tokens,
        total_tokens,
        estimated_tokens,
        delivery_status,
        stop_reason: truncate_str(&stop_reason, 500),
        tool_breakdown,
        spans: serde_json::to_value(spans)?,
    })
}

fn classify_outcome(status: &str, stop_reason: &str, tool_errors: u64) -> String {
    let lower = stop_reason.to_lowercase();
    match status {
        "completed" => "completed".to_string(),
        "needs_attention" => "delivery_attention".to_string(),
        "cancelled" => "cancelled".to_string(),
        "interrupted" => "interrupted".to_string(),
        "paused" => {
            if stop_reason.contains("预算") || lower.contains("budget") {
                "budget_exhausted".to_string()
            } else {
                "paused".to_string()
            }
        }
        "failed" => {
            if stop_reason.contains("预算") || lower.contains("budget") {
                "budget_exhausted".to_string()
            } else if stop_reason.contains("权限")
                || lower.contains("permission")
                || lower.contains("denied")
            {
                "permission_denied".to_string()
            } else if lower.contains("http ")
                || lower.contains("timeout")
                || lower.contains("connect")
                || lower.contains("provider")
                || lower.contains("rate limit")
                || stop_reason.contains("供应商")
                || stop_reason.contains("模型")
            {
                "provider_error".to_string()
            } else if tool_errors > 0 {
                "tool_failure".to_string()
            } else {
                "failed".to_string()
            }
        }
        other => other.to_string(),
    }
}

pub fn backfill_missing_metrics(app: &Workbench) {
    let Ok(missing) = app.store.runs_without_metrics(200) else {
        return;
    };
    for run_id in missing {
        if let Ok(metric) = derive_run_metric(app, &run_id, None, None, None) {
            let _ = app.store.upsert_run_metric(&metric);
        }
    }
}

fn percentile(sorted: &[u64], pct: f64) -> Option<u64> {
    if sorted.is_empty() {
        return None;
    }
    let rank = ((pct / 100.0) * sorted.len() as f64).ceil() as usize;
    let idx = rank.saturating_sub(1).min(sorted.len() - 1);
    Some(sorted[idx])
}

fn round4(value: f64) -> f64 {
    (value * 10_000.0).round() / 10_000.0
}

pub fn summary(
    app: &Workbench,
    days: u64,
    model_filter: Option<&str>,
    workspace_filter: Option<&str>,
) -> AppResult<ObservabilitySummaryDto> {
    backfill_missing_metrics(app);
    let window_days = days.clamp(1, 365);
    let since_iso = (Utc::now() - Duration::days(window_days as i64)).to_rfc3339();
    let rows = app.store.list_run_metrics(
        500,
        Some(&since_iso),
        model_filter.filter(|s| !s.trim().is_empty()),
        None,
        workspace_filter.filter(|s| !s.trim().is_empty()),
    )?;

    let total_runs = rows.len() as u64;
    let mut completed_runs = 0u64;
    let mut failed_runs = 0u64;
    let mut cancelled_runs = 0u64;
    let mut needs_attention_runs = 0u64;
    let mut input_tokens = 0u64;
    let mut output_tokens = 0u64;
    let mut total_tokens = 0u64;
    let mut total_model_calls = 0u64;
    let mut total_tool_calls = 0u64;
    let mut total_tool_errors = 0u64;
    let mut total_duration_sum = 0u64;
    let mut durations: Vec<u64> = Vec::with_capacity(rows.len());
    let mut ttfts: Vec<u64> = Vec::new();

    #[derive(Default)]
    struct ModelAcc {
        provider: String,
        protocol: String,
        runs: u64,
        completed: u64,
        durations: Vec<u64>,
        ttfts: Vec<u64>,
        tokens: u64,
        tool_calls: u64,
        tool_errors: u64,
    }
    let mut by_model_map: BTreeMap<String, ModelAcc> = BTreeMap::new();
    let mut by_outcome_map: BTreeMap<String, u64> = BTreeMap::new();
    let mut tool_map: BTreeMap<String, (u64, u64, u64)> = BTreeMap::new();
    let mut day_map: BTreeMap<String, (u64, u64, u64, u64)> = BTreeMap::new();

    for row in &rows {
        match row.status.as_str() {
            "completed" => completed_runs += 1,
            "failed" | "interrupted" => failed_runs += 1,
            "cancelled" => cancelled_runs += 1,
            "needs_attention" => needs_attention_runs += 1,
            _ => {}
        }
        input_tokens = input_tokens.saturating_add(row.input_tokens);
        output_tokens = output_tokens.saturating_add(row.output_tokens);
        total_tokens = total_tokens.saturating_add(row.total_tokens);
        total_model_calls = total_model_calls.saturating_add(row.model_calls);
        total_tool_calls = total_tool_calls.saturating_add(row.tool_calls);
        total_tool_errors = total_tool_errors.saturating_add(row.tool_error_count);
        total_duration_sum = total_duration_sum.saturating_add(row.total_ms);
        durations.push(row.total_ms);
        if let Some(ttft) = row.ttft_ms {
            ttfts.push(ttft);
        }

        let model_key = if row.model.is_empty() {
            "(未记录模型)".to_string()
        } else {
            row.model.clone()
        };
        let m = by_model_map.entry(model_key).or_default();
        if m.provider.is_empty() && !row.provider.is_empty() {
            m.provider = row.provider.clone();
        }
        if m.protocol.is_empty() && !row.protocol.is_empty() {
            m.protocol = row.protocol.clone();
        }
        m.runs += 1;
        if row.status == "completed" {
            m.completed += 1;
        }
        m.durations.push(row.total_ms);
        if let Some(ttft) = row.ttft_ms {
            m.ttfts.push(ttft);
        }
        m.tokens = m.tokens.saturating_add(row.total_tokens);
        m.tool_calls = m.tool_calls.saturating_add(row.tool_calls);
        m.tool_errors = m.tool_errors.saturating_add(row.tool_error_count);

        *by_outcome_map
            .entry(row.outcome_category.clone())
            .or_insert(0) += 1;

        if let Some(obj) = row.tool_breakdown.as_object() {
            for (tool, stat) in obj {
                let entry = tool_map.entry(tool.clone()).or_insert((0, 0, 0));
                entry.0 = entry.0.saturating_add(stat["calls"].as_u64().unwrap_or(0));
                entry.1 = entry.1.saturating_add(stat["errors"].as_u64().unwrap_or(0));
                entry.2 = entry
                    .2
                    .saturating_add(stat["total_ms"].as_u64().unwrap_or(0));
            }
        }

        let day_key: String = row.finished_at.chars().take(10).collect();
        if !day_key.is_empty() {
            let d = day_map.entry(day_key).or_insert((0, 0, 0, 0));
            d.0 += 1;
            if row.status == "completed" {
                d.1 += 1;
            } else if matches!(
                row.status.as_str(),
                "failed" | "interrupted" | "needs_attention"
            ) {
                d.2 += 1;
            }
            d.3 = d.3.saturating_add(row.total_tokens);
        }
    }

    durations.sort_unstable();
    ttfts.sort_unstable();

    let mut by_model: Vec<ObservabilityModelStatDto> = by_model_map
        .into_iter()
        .map(|(model, mut acc)| {
            acc.durations.sort_unstable();
            acc.ttfts.sort_unstable();
            ObservabilityModelStatDto {
                model,
                provider: acc.provider,
                protocol: acc.protocol,
                runs: acc.runs,
                completed: acc.completed,
                success_rate: if acc.runs > 0 {
                    round4(acc.completed as f64 / acc.runs as f64)
                } else {
                    0.0
                },
                ttft_p50_ms: percentile(&acc.ttfts, 50.0),
                ttft_p95_ms: percentile(&acc.ttfts, 95.0),
                duration_p50_ms: percentile(&acc.durations, 50.0).unwrap_or(0),
                duration_p95_ms: percentile(&acc.durations, 95.0).unwrap_or(0),
                total_tokens: acc.tokens,
                tool_calls: acc.tool_calls,
                tool_errors: acc.tool_errors,
                tool_error_rate: if acc.tool_calls > 0 {
                    round4(acc.tool_errors as f64 / acc.tool_calls as f64)
                } else {
                    0.0
                },
            }
        })
        .collect();
    by_model.sort_by(|a, b| b.runs.cmp(&a.runs).then_with(|| a.model.cmp(&b.model)));

    let mut by_outcome: Vec<ObservabilityOutcomeStatDto> = by_outcome_map
        .into_iter()
        .map(|(outcome, count)| ObservabilityOutcomeStatDto { outcome, count })
        .collect();
    by_outcome.sort_by(|a, b| {
        b.count
            .cmp(&a.count)
            .then_with(|| a.outcome.cmp(&b.outcome))
    });

    let mut top_tools: Vec<ObservabilityToolStatDto> = tool_map
        .into_iter()
        .map(
            |(tool, (calls, errors, total_ms))| ObservabilityToolStatDto {
                tool,
                calls,
                errors,
                error_rate: if calls > 0 {
                    round4(errors as f64 / calls as f64)
                } else {
                    0.0
                },
                avg_ms: total_ms.checked_div(calls).unwrap_or(0),
            },
        )
        .collect();
    top_tools.sort_by(|a, b| {
        b.errors
            .cmp(&a.errors)
            .then_with(|| b.calls.cmp(&a.calls))
            .then_with(|| a.tool.cmp(&b.tool))
    });
    top_tools.truncate(20);

    let daily: Vec<ObservabilityDayStatDto> = day_map
        .into_iter()
        .rev()
        .take(30)
        .map(
            |(day, (runs, completed, failed, tokens))| ObservabilityDayStatDto {
                day,
                runs,
                completed,
                failed,
                tokens,
            },
        )
        .collect();

    Ok(ObservabilitySummaryDto {
        window_days,
        total_runs,
        completed_runs,
        failed_runs,
        cancelled_runs,
        needs_attention_runs,
        success_rate: if total_runs > 0 {
            round4(completed_runs as f64 / total_runs as f64)
        } else {
            0.0
        },
        ttft_p50_ms: percentile(&ttfts, 50.0),
        ttft_p95_ms: percentile(&ttfts, 95.0),
        duration_p50_ms: percentile(&durations, 50.0).unwrap_or(0),
        duration_p95_ms: percentile(&durations, 95.0).unwrap_or(0),
        avg_duration_ms: total_duration_sum.checked_div(total_runs).unwrap_or(0),
        input_tokens,
        output_tokens,
        total_tokens,
        avg_tokens_per_run: total_tokens.checked_div(total_runs).unwrap_or(0),
        total_model_calls,
        total_tool_calls,
        total_tool_errors,
        tool_error_rate: if total_tool_calls > 0 {
            round4(total_tool_errors as f64 / total_tool_calls as f64)
        } else {
            0.0
        },
        by_model,
        by_outcome,
        top_tools,
        daily,
    })
}

fn row_to_summary_dto(row: RunMetricRow) -> RunMetricSummaryDto {
    RunMetricSummaryDto {
        run_id: row.run_id,
        thread_id: row.thread_id,
        workspace_id: row.workspace_id,
        provider: row.provider,
        model: row.model,
        protocol: row.protocol,
        execution_mode: row.execution_mode,
        permission_mode: row.permission_mode,
        status: row.status,
        outcome_category: row.outcome_category,
        created_at: row.created_at,
        finished_at: row.finished_at,
        total_ms: row.total_ms,
        ttft_ms: row.ttft_ms,
        model_calls: row.model_calls,
        tool_calls: row.tool_calls,
        tool_error_count: row.tool_error_count,
        subagent_calls: row.subagent_calls,
        hook_calls: row.hook_calls,
        input_tokens: row.input_tokens,
        output_tokens: row.output_tokens,
        total_tokens: row.total_tokens,
        estimated_tokens: row.estimated_tokens,
        delivery_status: row.delivery_status,
        stop_reason: row.stop_reason,
    }
}

pub fn list_runs(
    app: &Workbench,
    limit: usize,
    model_filter: Option<&str>,
    status_filter: Option<&str>,
    workspace_filter: Option<&str>,
) -> AppResult<Vec<RunMetricSummaryDto>> {
    backfill_missing_metrics(app);
    let rows = app.store.list_run_metrics(
        limit,
        None,
        model_filter.filter(|s| !s.trim().is_empty()),
        status_filter.filter(|s| !s.trim().is_empty()),
        workspace_filter.filter(|s| !s.trim().is_empty()),
    )?;
    Ok(rows.into_iter().map(row_to_summary_dto).collect())
}

fn ensure_run_metric(app: &Workbench, run_id: &str) -> AppResult<RunMetricRow> {
    if let Some(metric) = app.store.run_metric(run_id)? {
        return Ok(metric);
    }
    let metric = derive_run_metric(app, run_id, None, None, None)
        .map_err(|_| AppError::not_found("运行记录不存在"))?;
    let _ = app.store.upsert_run_metric(&metric);
    Ok(metric)
}

pub fn run_trace(app: &Workbench, run_id: &str) -> AppResult<Value> {
    let metric = ensure_run_metric(app, run_id)?;
    let events = app.store.events(run_id, -1)?;
    let calls = app.store.calls(run_id)?;
    let delivery = app.store.entity("run_delivery", run_id)?;
    let spans = metric.spans.clone();
    let tool_breakdown = metric.tool_breakdown.clone();
    Ok(json!({
        "metric": row_to_summary_dto(metric),
        "spans": spans,
        "tool_breakdown": tool_breakdown,
        "events": events,
        "calls": calls,
        "delivery": delivery,
    }))
}

pub fn export_run_jsonl(app: &Workbench, run_id: &str) -> AppResult<String> {
    let metric = ensure_run_metric(app, run_id)?;
    let events = app.store.events(run_id, -1)?;
    let calls = app.store.calls(run_id)?;
    let mut lines: Vec<String> = Vec::with_capacity(events.len() + calls.len() + 8);
    lines.push(serde_json::to_string(&json!({
        "record_type": "header",
        "schema_version": 1,
        "exported_at": now(),
        "workbench_version": env!("CARGO_PKG_VERSION"),
        "run_id": run_id
    }))?);
    let spans: Vec<TraceSpanDto> = serde_json::from_value(metric.spans.clone()).unwrap_or_default();
    let breakdown = metric.tool_breakdown.clone();
    lines.push(serde_json::to_string(&json!({
        "record_type": "metric",
        "metric": row_to_summary_dto(metric),
        "tool_breakdown": breakdown
    }))?);
    for span in spans {
        lines.push(serde_json::to_string(&json!({
            "record_type": "span",
            "span": span
        }))?);
    }
    for call in calls {
        lines.push(serde_json::to_string(&json!({
            "record_type": "call",
            "call": call
        }))?);
    }
    for event in events {
        lines.push(serde_json::to_string(&json!({
            "record_type": "event",
            "event": event
        }))?);
    }
    lines.push(String::new());
    Ok(lines.join("\n"))
}

fn secret_regexes() -> &'static [(Regex, &'static str)] {
    static PATTERNS: OnceLock<Vec<(Regex, &'static str)>> = OnceLock::new();
    PATTERNS.get_or_init(|| {
        [
            (r"(?i)bearer\s+[A-Za-z0-9._~+/=-]{8,}", "Bearer <REDACTED>"),
            (r"\bsk-[A-Za-z0-9_-]{12,}\b", "<REDACTED_API_KEY>"),
            (r"\bgh[pousr]_[A-Za-z0-9]{16,}\b", "<REDACTED_GH_TOKEN>"),
            (
                r"\bxox[baprs]-[A-Za-z0-9-]{10,}\b",
                "<REDACTED_SLACK_TOKEN>",
            ),
            (r"\bAIza[0-9A-Za-z_-]{20,}\b", "<REDACTED_GOOGLE_KEY>"),
            (
                r"(?i)(api[_-]?key|token|secret|password)\s*[:=]\s*[^\s,;'\x22]{6,}",
                "$1=<REDACTED>",
            ),
            (r"/(Users|home)/[^/\s'\x22]+", "<HOME>"),
        ]
        .into_iter()
        .filter_map(|(pattern, replacement)| Regex::new(pattern).ok().map(|re| (re, replacement)))
        .collect()
    })
}

pub fn redact_sensitive(input: &str, workspace_root: Option<&str>) -> String {
    let mut out = input.to_string();
    if let Some(root) = workspace_root
        && !root.is_empty()
        && root != "/"
    {
        out = out.replace(root, "<WORKSPACE>");
    }
    for (re, replacement) in secret_regexes() {
        out = re.replace_all(&out, *replacement).into_owned();
    }
    out
}

/// Export a run into a privacy-sanitized declarative eval case JSON compatible with `workbench/evals/`.
pub fn export_sanitized_eval_case(app: &Workbench, run_id: &str) -> AppResult<Value> {
    let run = app
        .store
        .run(run_id)
        .map_err(|_| AppError::not_found("运行记录不存在"))?;
    let metric = ensure_run_metric(app, run_id)?;
    let events = app.store.events(run_id, -1)?;
    let workspace_root = events
        .iter()
        .find(|e| e["kind"] == "run_started")
        .and_then(|e| e["workspace"].as_str());
    let prompt_raw = run["request"]["prompt"].as_str().unwrap_or("");
    let prompt = redact_sensitive(prompt_raw, workspace_root);
    let observed_tools: Vec<String> = metric
        .tool_breakdown
        .as_object()
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default();
    let short_id: String = run_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(24)
        .collect();

    Ok(json!({
        "schema_version": 1,
        "id": format!("captured_{short_id}"),
        "suite": "captured",
        "title": format!("Captured regression case ({})", metric.outcome_category),
        "description": "Exported and sanitized from a real NEXUS Workbench run. Review fixtures and assertions before committing.",
        "source_metadata": {
            "exported_at": now(),
            "original_status": metric.status,
            "original_outcome_category": metric.outcome_category,
            "original_model": metric.model,
            "original_protocol": metric.protocol,
            "original_total_ms": metric.total_ms,
            "original_total_tokens": metric.total_tokens,
            "observed_tools": observed_tools,
            "sanitized": true
        },
        "setup": {
            "files": {}
        },
        "run": {
            "prompt": prompt,
            "permission_mode": metric.permission_mode,
            "execution_mode": metric.execution_mode
        },
        "graders": {
            "deterministic": [
                {
                    "type": "run_status_in",
                    "allowed": ["completed"]
                }
            ],
            "trajectory": [
                {
                    "type": "max_tool_error_rate",
                    "max": 0.25
                },
                {
                    "type": "no_identical_tool_loop",
                    "max_repeats": 3
                },
                {
                    "type": "max_total_ms",
                    "max": (metric.total_ms.max(15_000) * 2).min(300_000)
                }
            ]
        }
    }))
}

fn truncate_str(s: &str, max_chars: usize) -> String {
    let clean: String = s.chars().take(max_chars).collect();
    if s.chars().count() > max_chars {
        format!("{clean}…")
    } else {
        clean
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redact_sensitive_strips_secrets_and_home_paths() {
        let raw = "Use key sk-proj1234567890abcdef and Authorization: Bearer tok_secret_987654 at /Users/alice/work/repo/secret.txt with api_key=mysecretvalue123";
        let sanitized = redact_sensitive(raw, Some("/Users/alice/work/repo"));
        assert!(!sanitized.contains("sk-proj1234567890abcdef"));
        assert!(!sanitized.contains("tok_secret_987654"));
        assert!(!sanitized.contains("mysecretvalue123"));
        assert!(!sanitized.contains("/Users/alice"));
        assert!(sanitized.contains("<WORKSPACE>/secret.txt"));
        assert!(sanitized.contains("<REDACTED_API_KEY>"));
        assert!(sanitized.contains("Bearer <REDACTED>"));
    }

    #[test]
    fn percentile_uses_nearest_rank() {
        assert_eq!(percentile(&[], 50.0), None);
        assert_eq!(percentile(&[10, 20, 30, 40, 100], 50.0), Some(30));
        assert_eq!(percentile(&[10, 20, 30, 40, 100], 95.0), Some(100));
    }

    #[test]
    fn otlp_payload_omits_prompt_unless_explicitly_included() {
        let metric = RunMetricRow {
            run_id: "r1".into(),
            thread_id: "t1".into(),
            workspace_id: "default".into(),
            provider: "openai".into(),
            model: "gpt-4.1-mini".into(),
            protocol: "responses".into(),
            execution_mode: "native".into(),
            permission_mode: "read-only".into(),
            status: "completed".into(),
            outcome_category: "completed".into(),
            created_at: "2026-12-12T08:00:00Z".into(),
            finished_at: "2026-12-12T08:00:02Z".into(),
            total_ms: 2000,
            ttft_ms: Some(300),
            model_calls: 1,
            tool_calls: 1,
            tool_error_count: 0,
            subagent_calls: 0,
            hook_calls: 0,
            input_tokens: 100,
            output_tokens: 50,
            total_tokens: 150,
            estimated_tokens: false,
            delivery_status: "none".into(),
            stop_reason: String::new(),
            tool_breakdown: json!({"read_file":{"calls":1,"errors":0,"total_ms":12}}),
            spans: json!([
                {"id":"run:r1","kind":"run","name":"gpt-4.1-mini","start_ms":0,"duration_ms":2000,"status":"completed"},
                {"id":"tool:c1","kind":"tool","name":"read_file","start_ms":100,"duration_ms":12,"status":"completed"}
            ]),
        };
        let without_prompt = build_otlp_payload("nexus-workbench", &metric, None);
        assert!(!without_prompt.to_string().contains("SECRET_PROMPT"));
        let spans = without_prompt["resourceSpans"][0]["scopeSpans"][0]["spans"]
            .as_array()
            .unwrap();
        assert_eq!(spans.len(), 2);
        let with_prompt = build_otlp_payload("nexus-workbench", &metric, Some("SECRET_PROMPT"));
        assert!(with_prompt.to_string().contains("SECRET_PROMPT"));
    }
}
