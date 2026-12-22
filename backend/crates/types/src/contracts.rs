//! Shared typed HTTP API contracts exported to TypeScript via `ts-rs`.
//!
//! Run `UPDATE_TS_CONTRACTS=1 cargo test -p codex-workbench-types contracts_typescript_is_in_sync`
//! to regenerate `workbench/web/src/generated/contracts.ts` whenever these DTOs change.

use crate::{AttachmentRef, ExecutionMode, Permission};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, TS)]
#[serde(rename_all = "snake_case")]
pub enum GlobalEventKind {
    Connected,
    StreamHeartbeat,
    ResyncRequired,
    ThreadsChanged,
    RunsChanged,
    ProjectsChanged,
    SchedulesChanged,
    QueueChanged,
    AttentionChanged,
    IntegrationsChanged,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, TS)]
pub struct GlobalEventDto {
    #[ts(type = "number | undefined")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub seq: Option<u64>,
    pub kind: GlobalEventKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entity_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<String>,
    #[ts(type = "number | null | undefined")]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub missed: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, TS)]
pub struct ApiErrorResponseDto {
    pub code: String,
    pub detail: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, TS)]
#[serde(rename_all = "snake_case")]
pub enum RunStatusDto {
    Running,
    Waiting,
    Completed,
    Failed,
    Cancelled,
    Interrupted,
    Paused,
    NeedsAttention,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, TS)]
pub struct ActiveRunSummaryDto {
    pub id: String,
    pub status: RunStatusDto,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, TS)]
pub struct ProjectPermissionPresetDto {
    pub permission_mode: Permission,
    pub full_access_approved: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, TS)]
pub struct EventBusDiagnosticsDto {
    #[ts(type = "number")]
    pub published_global_events: u64,
    #[ts(type = "number")]
    pub published_run_events: u64,
    pub active_run_channels: usize,
    pub global_subscribers: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, TS)]
pub struct StoreDiagnosticsDto {
    #[ts(type = "number")]
    pub schema_version: i64,
    pub reader_pool_size: usize,
    #[ts(type = "number")]
    pub read_ops: u64,
    #[ts(type = "number")]
    pub write_ops: u64,
    #[ts(type = "number")]
    pub slow_writes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, TS)]
pub struct InspectPoolDiagnosticsDto {
    #[ts(type = "number")]
    pub hits: u64,
    #[ts(type = "number")]
    pub misses: u64,
    #[ts(type = "number")]
    pub invalidations: u64,
    pub warm: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, TS)]
pub struct DiagnosticsResponseDto {
    #[ts(type = "number")]
    pub uptime_secs: u64,
    pub active_runs: usize,
    pub event_bus: EventBusDiagnosticsDto,
    pub store: StoreDiagnosticsDto,
    pub inspect_pool: Option<InspectPoolDiagnosticsDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, TS)]
pub struct ObservabilityModelStatDto {
    pub model: String,
    pub provider: String,
    pub protocol: String,
    #[ts(type = "number")]
    pub runs: u64,
    #[ts(type = "number")]
    pub completed: u64,
    pub success_rate: f64,
    #[ts(type = "number | null")]
    pub ttft_p50_ms: Option<u64>,
    #[ts(type = "number | null")]
    pub ttft_p95_ms: Option<u64>,
    #[ts(type = "number")]
    pub duration_p50_ms: u64,
    #[ts(type = "number")]
    pub duration_p95_ms: u64,
    #[ts(type = "number")]
    pub total_tokens: u64,
    #[ts(type = "number")]
    pub tool_calls: u64,
    #[ts(type = "number")]
    pub tool_errors: u64,
    pub tool_error_rate: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, TS)]
pub struct ObservabilityToolStatDto {
    pub tool: String,
    #[ts(type = "number")]
    pub calls: u64,
    #[ts(type = "number")]
    pub errors: u64,
    pub error_rate: f64,
    #[ts(type = "number")]
    pub avg_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, TS)]
pub struct ObservabilityDayStatDto {
    pub day: String,
    #[ts(type = "number")]
    pub runs: u64,
    #[ts(type = "number")]
    pub completed: u64,
    #[ts(type = "number")]
    pub failed: u64,
    #[ts(type = "number")]
    pub tokens: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, TS)]
pub struct ObservabilityOutcomeStatDto {
    pub outcome: String,
    #[ts(type = "number")]
    pub count: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, TS)]
pub struct ObservabilitySummaryDto {
    #[ts(type = "number")]
    pub window_days: u64,
    #[ts(type = "number")]
    pub total_runs: u64,
    #[ts(type = "number")]
    pub completed_runs: u64,
    #[ts(type = "number")]
    pub failed_runs: u64,
    #[ts(type = "number")]
    pub cancelled_runs: u64,
    #[ts(type = "number")]
    pub needs_attention_runs: u64,
    pub success_rate: f64,
    #[ts(type = "number | null")]
    pub ttft_p50_ms: Option<u64>,
    #[ts(type = "number | null")]
    pub ttft_p95_ms: Option<u64>,
    #[ts(type = "number")]
    pub duration_p50_ms: u64,
    #[ts(type = "number")]
    pub duration_p95_ms: u64,
    #[ts(type = "number")]
    pub avg_duration_ms: u64,
    #[ts(type = "number")]
    pub input_tokens: u64,
    #[ts(type = "number")]
    pub output_tokens: u64,
    #[ts(type = "number")]
    pub total_tokens: u64,
    #[ts(type = "number")]
    pub avg_tokens_per_run: u64,
    #[ts(type = "number")]
    pub total_model_calls: u64,
    #[ts(type = "number")]
    pub total_tool_calls: u64,
    #[ts(type = "number")]
    pub total_tool_errors: u64,
    pub tool_error_rate: f64,
    pub by_model: Vec<ObservabilityModelStatDto>,
    pub by_outcome: Vec<ObservabilityOutcomeStatDto>,
    pub top_tools: Vec<ObservabilityToolStatDto>,
    pub daily: Vec<ObservabilityDayStatDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, TS)]
pub struct RunMetricSummaryDto {
    pub run_id: String,
    pub thread_id: String,
    pub workspace_id: String,
    pub provider: String,
    pub model: String,
    pub protocol: String,
    pub execution_mode: String,
    pub permission_mode: String,
    pub status: String,
    pub outcome_category: String,
    pub created_at: String,
    pub finished_at: String,
    #[ts(type = "number")]
    pub total_ms: u64,
    #[ts(type = "number | null")]
    pub ttft_ms: Option<u64>,
    #[ts(type = "number")]
    pub model_calls: u64,
    #[ts(type = "number")]
    pub tool_calls: u64,
    #[ts(type = "number")]
    pub tool_error_count: u64,
    #[ts(type = "number")]
    pub subagent_calls: u64,
    #[ts(type = "number")]
    pub hook_calls: u64,
    #[ts(type = "number")]
    pub input_tokens: u64,
    #[ts(type = "number")]
    pub output_tokens: u64,
    #[ts(type = "number")]
    pub total_tokens: u64,
    pub estimated_tokens: bool,
    pub delivery_status: String,
    pub stop_reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, TS)]
pub struct TraceSpanDto {
    pub id: String,
    pub kind: String,
    pub name: String,
    #[ts(type = "number")]
    pub start_ms: u64,
    #[ts(type = "number")]
    pub duration_ms: u64,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_id: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, TS)]
pub struct TelemetrySettingsDto {
    pub otlp_enabled: bool,
    pub otlp_endpoint: String,
    pub service_name: String,
    pub include_prompts: bool,
    pub otlp_headers_configured: bool,
    #[ts(type = "number")]
    pub exported_runs: u64,
    #[ts(type = "number")]
    pub failed_exports: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_export_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_export_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_export_error: Option<String>,
}

/// Render all exported API contracts into a single self-contained TypeScript module.
pub fn render_ts_contracts() -> String {
    let decls = [
        Permission::decl(),
        ExecutionMode::decl(),
        AttachmentRef::decl(),
        GlobalEventKind::decl(),
        GlobalEventDto::decl(),
        ApiErrorResponseDto::decl(),
        RunStatusDto::decl(),
        ActiveRunSummaryDto::decl(),
        ProjectPermissionPresetDto::decl(),
        EventBusDiagnosticsDto::decl(),
        StoreDiagnosticsDto::decl(),
        InspectPoolDiagnosticsDto::decl(),
        DiagnosticsResponseDto::decl(),
        ObservabilityModelStatDto::decl(),
        ObservabilityToolStatDto::decl(),
        ObservabilityDayStatDto::decl(),
        ObservabilityOutcomeStatDto::decl(),
        ObservabilitySummaryDto::decl(),
        RunMetricSummaryDto::decl(),
        TraceSpanDto::decl(),
        TelemetrySettingsDto::decl(),
    ];
    let mut out = String::from(
        "// AUTO-GENERATED by codex-workbench-types (`ts-rs`). Do not edit manually.\n\
         // Regenerate via:\n\
         //   UPDATE_TS_CONTRACTS=1 cargo test -p codex-workbench-types contracts_typescript_is_in_sync\n\n",
    );
    for decl in decls {
        out.push_str("export ");
        out.push_str(decl.trim());
        out.push_str("\n\n");
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn contracts_typescript_is_in_sync() {
        let generated = render_ts_contracts();
        let target = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../web/src/generated/contracts.ts");
        if std::env::var("UPDATE_TS_CONTRACTS").ok().as_deref() == Some("1") {
            if let Some(parent) = target.parent() {
                std::fs::create_dir_all(parent).unwrap();
            }
            std::fs::write(&target, &generated).unwrap();
        }
        let actual = std::fs::read_to_string(&target).unwrap_or_else(|e| {
            panic!(
                "missing generated contracts at {}: {e} (run with UPDATE_TS_CONTRACTS=1)",
                target.display()
            )
        });
        assert_eq!(
            actual, generated,
            "TypeScript API contracts drifted from Rust definitions; re-run with UPDATE_TS_CONTRACTS=1"
        );
    }
}
