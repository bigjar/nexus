//! Standalone Hook engine, schema, matcher, and MCP/host executor delegation (zero codex-hooks dep).
use crate::path::AbsolutePathBuf;
use crate::plugins::PluginHookSource;
use crate::protocol::ThreadId;
use crate::protocol::protocol::{HookCompletedEvent, HookRunStatus, HookRunSummary};
use anyhow::Result;
use futures::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

pub const HOOK_EVENT_NAMES: &[&str] = &[
    "SessionStart",
    "SessionEnd",
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "PostToolUseFailure",
    "PermissionRequest",
    "Stop",
    "SubagentStart",
    "SubagentStop",
    "PreCompact",
    "PostCompact",
    "Notification",
    "ModelRequest",
    "Interrupt",
];

pub const HOOK_EVENT_NAMES_WITH_MATCHERS: &[&str] = &[
    "SessionStart",
    "SessionEnd",
    "PreToolUse",
    "PostToolUse",
    "PostToolUseFailure",
    "PermissionRequest",
    "SubagentStart",
    "SubagentStop",
    "PreCompact",
    "Notification",
];

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct HookHandlerToml {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub server: Option<String>,
    #[serde(default)]
    pub tool: Option<String>,
    #[serde(default)]
    pub input: Option<Value>,
    #[serde(default)]
    pub command: Option<String>,
    #[serde(default)]
    pub timeout: Option<u64>,
    #[serde(rename = "statusMessage", default)]
    pub status_message: Option<String>,
    #[serde(rename = "async", default)]
    pub is_async: Option<bool>,
    #[serde(default)]
    pub prompt: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
    #[serde(default)]
    pub max_turns: Option<u64>,
    #[serde(default)]
    pub max_output_tokens: Option<u64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct HookMatcherGroup {
    #[serde(default)]
    pub matcher: Option<String>,
    #[serde(default)]
    pub hooks: Vec<HookHandlerToml>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(transparent)]
pub struct HookEventsToml(pub BTreeMap<String, Vec<HookMatcherGroup>>);

impl HookEventsToml {
    pub fn handler_count(&self) -> usize {
        self.0
            .values()
            .flat_map(|groups| groups.iter())
            .map(|group| group.hooks.len())
            .sum()
    }
}

#[derive(Clone, Debug)]
pub struct HookMcpCall {
    pub server: String,
    pub tool: String,
    pub environment_id: Option<String>,
    pub metadata: Option<Value>,
    pub input: Map<String, Value>,
    pub timeout: Duration,
}

#[derive(Clone, Debug, Default)]
pub struct HookMcpOutput {
    pub text: String,
    pub source_tool_namespace: Option<String>,
}

pub trait HookMcpExecutor: Send + Sync {
    fn execute(&self, call: HookMcpCall) -> BoxFuture<'_, Result<HookMcpOutput>>;
}

#[derive(Clone, Default)]
pub struct HostedHooks;

pub struct HooksConfig {
    pub feature_enabled: bool,
    pub bypass_hook_trust: bool,
    pub plugin_hook_sources: Vec<PluginHookSource>,
    pub mcp_executor: Option<Arc<dyn HookMcpExecutor>>,
}

impl Default for HooksConfig {
    fn default() -> Self {
        Self {
            feature_enabled: false,
            bypass_hook_trust: false,
            plugin_hook_sources: Vec::new(),
            mcp_executor: None,
        }
    }
}

#[derive(Clone, Debug)]
pub struct PreToolUseRequest {
    pub session_id: ThreadId,
    pub turn_id: String,
    pub subagent: Option<String>,
    pub cwd: AbsolutePathBuf,
    pub transcript_path: Option<PathBuf>,
    pub model: String,
    pub permission_mode: String,
    pub tool_name: String,
    pub matcher_aliases: Vec<String>,
    pub tool_input: Value,
    pub tool_use_id: String,
}

#[derive(Clone, Debug)]
pub struct PostToolUseRequest {
    pub session_id: ThreadId,
    pub turn_id: String,
    pub subagent: Option<String>,
    pub cwd: AbsolutePathBuf,
    pub transcript_path: Option<PathBuf>,
    pub model: String,
    pub permission_mode: String,
    pub tool_name: String,
    pub matcher_aliases: Vec<String>,
    pub tool_input: Value,
    pub tool_response: Value,
    pub tool_use_id: String,
}

#[derive(Clone, Debug)]
pub struct UserPromptSubmitRequest {
    pub session_id: ThreadId,
    pub turn_id: String,
    pub subagent: Option<String>,
    pub cwd: AbsolutePathBuf,
    pub transcript_path: Option<PathBuf>,
    pub model: String,
    pub permission_mode: String,
    pub prompt: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StopHookTarget {
    Stop,
    SubagentStop,
}

#[derive(Clone, Debug)]
pub struct StopRequest {
    pub session_id: ThreadId,
    pub turn_id: String,
    pub cwd: AbsolutePathBuf,
    pub transcript_path: Option<PathBuf>,
    pub model: String,
    pub permission_mode: String,
    pub request_metadata: Option<Value>,
    pub stop_hook_active: bool,
    pub last_assistant_message: Option<String>,
    pub target: StopHookTarget,
}

#[derive(Clone, Debug)]
pub struct SessionEndRequest {
    pub session_id: ThreadId,
    pub cwd: AbsolutePathBuf,
    pub reason: String,
}

#[derive(Clone, Debug)]
pub struct PermissionRequestRequest {
    pub session_id: ThreadId,
    pub turn_id: String,
    pub subagent: Option<String>,
    pub cwd: PathBuf,
    pub transcript_path: Option<PathBuf>,
    pub model: String,
    pub permission_mode: String,
    pub tool_name: String,
    pub matcher_aliases: Vec<String>,
    pub run_id_suffix: String,
    pub tool_input: Value,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PermissionRequestDecision {
    Allow,
    Deny { message: Option<String> },
    Ask,
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct HookAdditionalContext {
    pub text: String,
}

impl AsRef<str> for HookAdditionalContext {
    fn as_ref(&self) -> &str {
        &self.text
    }
}

#[derive(Clone, Debug, Default)]
pub struct HookOutcome {
    pub hook_events: Vec<HookCompletedEvent>,
    pub should_stop: bool,
    pub stop_reason: Option<String>,
    pub should_block: bool,
    pub block_reason: Option<String>,
    pub feedback_message: Option<String>,
    pub updated_input: Option<Value>,
    pub continuation_fragments: Vec<HookAdditionalContext>,
    pub additional_contexts: Vec<HookAdditionalContext>,
    pub decision: Option<PermissionRequestDecision>,
}

pub struct Hooks {
    config: HooksConfig,
    compiled: Vec<(String, HookEventsToml)>,
    warnings: Vec<String>,
}

impl Hooks {
    pub fn new(
        mut config: HooksConfig,
        _session_id: ThreadId,
        executor: Arc<dyn HookMcpExecutor>,
    ) -> Result<(Self, Vec<HookCompletedEvent>)> {
        config.mcp_executor = Some(executor);
        let mut compiled = Vec::new();
        for source in &config.plugin_hook_sources {
            compiled.push((source.plugin_id.as_key(), source.hooks.clone()));
        }
        Ok((
            Self {
                config,
                compiled,
                warnings: Vec::new(),
            },
            Vec::new(),
        ))
    }

    pub fn startup_warnings(&self) -> &[String] {
        &self.warnings
    }

    pub async fn shutdown(&self) {}

    async fn dispatch(
        &self,
        event_name: &str,
        turn_id: Option<&str>,
        match_values: &[&str],
        payload: Value,
    ) -> HookOutcome {
        let mut outcome = HookOutcome::default();
        if !self.config.feature_enabled {
            return outcome;
        }
        let Some(executor) = &self.config.mcp_executor else {
            return outcome;
        };

        for (plugin_key, events) in &self.compiled {
            let Some(groups) = events.0.get(event_name) else {
                continue;
            };
            for group in groups {
                if let Some(pattern) = &group.matcher
                    && !match_values.is_empty()
                    && let Ok(re) = regex::Regex::new(pattern)
                    && !match_values.iter().any(|t| re.is_match(t))
                {
                    continue;
                }
                for (idx, handler) in group.hooks.iter().enumerate() {
                    if handler.kind != "mcp_tool" {
                        continue;
                    }
                    let (Some(server), Some(tool)) = (&handler.server, &handler.tool) else {
                        continue;
                    };
                    let started = Instant::now();
                    let mut call_input = handler
                        .input
                        .as_ref()
                        .and_then(Value::as_object)
                        .cloned()
                        .unwrap_or_default();
                    if let Some(src) = payload.as_object() {
                        for (k, v) in src {
                            call_input.entry(k.clone()).or_insert_with(|| v.clone());
                        }
                    }
                    let res = executor
                        .execute(HookMcpCall {
                            server: server.clone(),
                            tool: tool.clone(),
                            environment_id: None,
                            metadata: None,
                            input: call_input,
                            timeout: Duration::from_secs(handler.timeout.unwrap_or(30)),
                        })
                        .await;
                    let duration_ms = started.elapsed().as_millis() as i64;
                    let run_id = format!("{plugin_key}:{event_name}:{idx}");
                    match res {
                        Ok(out) => {
                            let mut status = HookRunStatus::Completed;
                            let mut msg = handler.status_message.clone();
                            if let Ok(parsed) = serde_json::from_str::<Value>(out.text.trim()) {
                                if parsed["continue"] == false {
                                    status = HookRunStatus::Stopped;
                                    outcome.should_stop = true;
                                    let reason = parsed["stopReason"]
                                        .as_str()
                                        .or_else(|| parsed["reason"].as_str())
                                        .map(str::to_owned);
                                    if outcome.stop_reason.is_none() {
                                        outcome.stop_reason = reason.clone();
                                    }
                                    if msg.is_none() {
                                        msg = reason;
                                    }
                                } else if parsed["decision"] == "block"
                                    || parsed["hookSpecificOutput"]["permissionDecision"] == "deny"
                                {
                                    status = HookRunStatus::Blocked;
                                    outcome.should_block = true;
                                    let reason = parsed["reason"]
                                        .as_str()
                                        .or_else(|| parsed["stopReason"].as_str())
                                        .or_else(|| {
                                            parsed["hookSpecificOutput"]["permissionDecisionReason"]
                                                .as_str()
                                        })
                                        .map(str::to_owned);
                                    if outcome.block_reason.is_none() {
                                        outcome.block_reason = reason.clone();
                                    }
                                    if outcome.feedback_message.is_none() {
                                        outcome.feedback_message = reason.clone();
                                    }
                                    if event_name == "PermissionRequest" {
                                        outcome.decision = Some(PermissionRequestDecision::Deny {
                                            message: reason.clone(),
                                        });
                                    }
                                    if msg.is_none() {
                                        msg = reason;
                                    }
                                } else if event_name == "PermissionRequest"
                                    && parsed["hookSpecificOutput"]["permissionDecision"] == "allow"
                                {
                                    outcome.decision = Some(PermissionRequestDecision::Allow);
                                }
                                if let Some(updated) =
                                    parsed["hookSpecificOutput"].get("updatedInput")
                                    && !updated.is_null()
                                {
                                    outcome.updated_input = Some(updated.clone());
                                }
                                if let Some(ctx_str) = parsed["additionalContext"]
                                    .as_str()
                                    .or_else(|| {
                                        parsed["hookSpecificOutput"]["additionalContext"].as_str()
                                    })
                                    .filter(|s| !s.is_empty())
                                {
                                    outcome.additional_contexts.push(HookAdditionalContext {
                                        text: ctx_str.to_owned(),
                                    });
                                    outcome.continuation_fragments.push(HookAdditionalContext {
                                        text: ctx_str.to_owned(),
                                    });
                                }
                            } else if !out.text.trim().is_empty() {
                                outcome.additional_contexts.push(HookAdditionalContext {
                                    text: out.text.trim().to_owned(),
                                });
                            }
                            outcome.hook_events.push(HookCompletedEvent {
                                turn_id: turn_id.map(str::to_owned),
                                run: HookRunSummary {
                                    id: run_id,
                                    event_name: event_name.to_owned(),
                                    handler_type: handler.kind.clone(),
                                    status,
                                    status_message: msg,
                                    duration_ms,
                                    entries: vec![json!({"output": out.text})],
                                },
                            });
                        }
                        Err(err) => {
                            outcome.hook_events.push(HookCompletedEvent {
                                turn_id: turn_id.map(str::to_owned),
                                run: HookRunSummary {
                                    id: run_id,
                                    event_name: event_name.to_owned(),
                                    handler_type: handler.kind.clone(),
                                    status: HookRunStatus::Failed,
                                    status_message: Some(err.to_string()),
                                    duration_ms,
                                    entries: Vec::new(),
                                },
                            });
                        }
                    }
                }
            }
        }
        outcome
    }

    pub async fn run_pre_tool_use(&self, req: PreToolUseRequest) -> HookOutcome {
        let mut matchers = vec![req.tool_name.as_str()];
        for alias in &req.matcher_aliases {
            matchers.push(alias.as_str());
        }
        self.dispatch(
            "PreToolUse",
            Some(&req.turn_id),
            &matchers,
            json!({
                "tool_name": req.tool_name,
                "tool_input": req.tool_input,
                "tool_use_id": req.tool_use_id,
                "cwd": req.cwd.as_path(),
            }),
        )
        .await
    }

    pub async fn run_post_tool_use(&self, req: PostToolUseRequest) -> HookOutcome {
        let mut matchers = vec![req.tool_name.as_str()];
        for alias in &req.matcher_aliases {
            matchers.push(alias.as_str());
        }
        self.dispatch(
            "PostToolUse",
            Some(&req.turn_id),
            &matchers,
            json!({
                "tool_name": req.tool_name,
                "tool_input": req.tool_input,
                "tool_response": req.tool_response,
                "tool_use_id": req.tool_use_id,
                "cwd": req.cwd.as_path(),
            }),
        )
        .await
    }

    pub async fn run_user_prompt_submit(&self, req: UserPromptSubmitRequest) -> HookOutcome {
        self.dispatch(
            "UserPromptSubmit",
            Some(&req.turn_id),
            &[],
            json!({
                "prompt": req.prompt,
                "cwd": req.cwd.as_path(),
            }),
        )
        .await
    }

    pub async fn run_stop(&self, req: StopRequest) -> HookOutcome {
        let event = match req.target {
            StopHookTarget::Stop => "Stop",
            StopHookTarget::SubagentStop => "SubagentStop",
        };
        self.dispatch(
            event,
            Some(&req.turn_id),
            &[],
            json!({
                "stop_hook_active": req.stop_hook_active,
                "last_assistant_message": req.last_assistant_message,
                "cwd": req.cwd.as_path(),
            }),
        )
        .await
    }

    pub async fn run_session_end(&self, req: SessionEndRequest) -> HookOutcome {
        self.dispatch(
            "SessionEnd",
            None,
            &[req.reason.as_str()],
            json!({
                "reason": req.reason,
                "cwd": req.cwd.as_path(),
            }),
        )
        .await
    }

    pub async fn run_permission_request(&self, req: PermissionRequestRequest) -> HookOutcome {
        let mut matchers = vec![req.tool_name.as_str()];
        for alias in &req.matcher_aliases {
            matchers.push(alias.as_str());
        }
        self.dispatch(
            "PermissionRequest",
            Some(&req.turn_id),
            &matchers,
            json!({
                "tool_name": req.tool_name,
                "tool_input": req.tool_input,
                "cwd": req.cwd,
            }),
        )
        .await
    }
}
