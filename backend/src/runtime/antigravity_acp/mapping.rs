//! Mapping between ACP v1 `session/update` notifications / `session/request_permission`
//! requests and Workbench's native `RunEvent` + `RunContext::interact` model.

use super::client::AcpRpc;
use crate::runtime::RunContext;
use crate::types::Permission;
use anyhow::Result;
use serde_json::{Value, json};
use std::collections::HashMap;
use std::sync::Arc;

#[derive(Default)]
pub(crate) struct TurnState {
    pub item_id: String,
    pub turn_id: String,
    pub message_started: bool,
    pub final_text: String,
    pub tools: HashMap<String, ToolTracker>,
}

pub(crate) struct ToolTracker {
    pub name: String,
    pub finished: bool,
}

impl TurnState {
    pub(crate) fn new(turn_id: String) -> Self {
        Self {
            item_id: crate::types::id("acp-msg"),
            turn_id,
            message_started: false,
            final_text: String::new(),
            tools: HashMap::new(),
        }
    }
}

fn extract_content_text(content: &Value) -> String {
    if let Some(text) = content["text"].as_str() {
        return text.to_string();
    }
    if let Some(arr) = content.as_array() {
        let mut parts = Vec::new();
        for block in arr {
            if let Some(t) = block["text"].as_str() {
                parts.push(t.to_string());
            } else if let Some(inner) = block["content"]["text"].as_str() {
                parts.push(inner.to_string());
            } else if block["type"] == "diff" {
                let path = block["path"].as_str().unwrap_or("");
                let new_text = block["newText"].as_str().unwrap_or("");
                parts.push(format!("Diff ({path}):\n{new_text}"));
            }
        }
        return parts.join("\n");
    }
    if content.is_object() {
        if let Some(inner) = content["content"]["text"].as_str() {
            return inner.to_string();
        }
    }
    String::new()
}

fn extract_diff(content: &Value) -> Option<String> {
    let items = content.as_array()?;
    let mut diffs = Vec::new();
    for block in items {
        if block["type"] == "diff" {
            let path = block["path"].as_str().unwrap_or("file");
            let old_text = block["oldText"].as_str().unwrap_or("");
            let new_text = block["newText"].as_str().unwrap_or("");
            let patch = diffy::create_patch(old_text, new_text);
            diffs.push(format!("--- {path}\n+++ {path}\n{patch}"));
        }
    }
    (!diffs.is_empty()).then(|| diffs.join("\n"))
}

fn map_plan_status(raw: &str) -> &'static str {
    match raw.trim().to_ascii_lowercase().as_str() {
        "completed" | "done" => "completed",
        "in_progress" | "running" | "active" => "in_progress",
        _ => "pending",
    }
}

fn is_mutating_tool_kind(kind: &str, title: &str) -> bool {
    let k = kind.to_ascii_lowercase();
    let t = title.to_ascii_lowercase();
    matches!(
        k.as_str(),
        "edit" | "write" | "delete" | "move" | "execute" | "command" | "bash" | "shell"
    ) || t.contains("write")
        || t.contains("edit")
        || t.contains("delete")
        || t.contains("run_command")
        || t.contains("bash")
        || t.contains("shell")
}

pub(crate) async fn handle_session_update(
    ctx: &Arc<RunContext>,
    state: &mut TurnState,
    params: &Value,
) -> Result<()> {
    let update = params.get("update").unwrap_or(params);
    let kind = update["sessionUpdate"]
        .as_str()
        .or_else(|| update["type"].as_str())
        .unwrap_or("");

    match kind {
        "agent_message_chunk" => {
            let chunk = extract_content_text(&update["content"]);
            if !chunk.is_empty() {
                if !state.message_started {
                    state.message_started = true;
                    ctx.emit(json!({
                        "kind": "assistant_message_started",
                        "item_id": state.item_id,
                        "turn_id": state.turn_id,
                        "phase": "final_answer",
                        "text": "",
                    }))?;
                }
                state.final_text.push_str(&chunk);
                ctx.emit(json!({
                    "kind": "assistant_message_delta",
                    "item_id": state.item_id,
                    "turn_id": state.turn_id,
                    "text": chunk,
                }))?;
                ctx.emit(json!({
                    "kind": "model_delta",
                    "item_id": state.item_id,
                    "text": chunk,
                }))?;
            }
        }
        "agent_thought_chunk" => {
            let thought = extract_content_text(&update["content"]);
            let trimmed = thought.trim();
            if !trimmed.is_empty() {
                let preview: String = trimmed.chars().take(120).collect();
                ctx.emit(json!({
                    "kind": "status",
                    "label": format!("思考中：{preview}"),
                }))?;
            }
        }
        "plan" => {
            let items: Vec<Value> = update["entries"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|entry| {
                    let content = entry["content"].as_str()?.trim();
                    if content.is_empty() {
                        return None;
                    }
                    let status = map_plan_status(entry["status"].as_str().unwrap_or("pending"));
                    Some(json!({
                        "content": content,
                        "status": status,
                    }))
                })
                .collect();
            if !items.is_empty() {
                ctx.emit(json!({
                    "kind": "plan",
                    "items": items,
                }))?;
            }
        }
        "tool_call" => {
            let call_id = update["toolCallId"]
                .as_str()
                .unwrap_or("acp-tool")
                .to_string();
            let tool = update["kind"]
                .as_str()
                .or_else(|| update["title"].as_str())
                .unwrap_or("tool")
                .to_string();
            let summary = update["title"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or(&tool)
                .to_string();
            let args = update
                .get("rawInput")
                .cloned()
                .unwrap_or_else(|| json!({}));
            state.tools.insert(
                call_id.clone(),
                ToolTracker {
                    name: tool.clone(),
                    finished: false,
                },
            );
            ctx.emit(json!({
                "kind": "tool_call",
                "call_id": call_id,
                "tool": tool,
                "arguments": args,
                "summary": summary,
                "requires_approval": false,
            }))?;
        }
        "tool_call_update" => {
            let call_id = update["toolCallId"]
                .as_str()
                .unwrap_or("acp-tool")
                .to_string();
            let tracker = state.tools.entry(call_id.clone()).or_insert_with(|| {
                let tool = update["kind"]
                    .as_str()
                    .or_else(|| update["title"].as_str())
                    .unwrap_or("tool")
                    .to_string();
                ToolTracker {
                    name: tool,
                    finished: false,
                }
            });
            let tool_name = tracker.name.clone();
            let output_text = update
                .get("content")
                .map(extract_content_text)
                .filter(|s| !s.is_empty())
                .or_else(|| {
                    update
                        .get("rawOutput")
                        .and_then(|v| {
                            if v.is_null() {
                                None
                            } else if let Some(s) = v.as_str() {
                                Some(s.to_string())
                            } else {
                                serde_json::to_string(v).ok()
                            }
                        })
                })
                .unwrap_or_default();
            let diff = update.get("content").and_then(extract_diff);

            if !output_text.is_empty() || diff.is_some() {
                ctx.emit(json!({
                    "kind": "tool_output_delta",
                    "call_id": call_id,
                    "tool": tool_name,
                    "text": output_text,
                    "diff": diff,
                }))?;
            }

            if let Some(status) = update["status"].as_str()
                && matches!(status, "completed" | "failed" | "cancelled")
                && !tracker.finished
            {
                tracker.finished = true;
                let ok = status == "completed";
                if !ok {
                    ctx.progress
                        .lock()
                        .await
                        .failures
                        .insert(format!("{tool_name}:{call_id}"));
                }
                ctx.emit(json!({
                    "kind": "tool_result",
                    "call_id": call_id,
                    "tool": tool_name,
                    "ok": ok,
                }))?;
            }
        }
        "usage_update" => {
            // Final authoritative turn usage is reported in the `session/prompt` response;
            // skip intermediate `usage_update` notifications to avoid double-counting.
        }
        "session_info_update" => {
            if let Some(title) = update["title"].as_str().map(str::trim)
                && !title.is_empty()
                && let Ok(Some(mut thread)) = ctx.app.store.entity("thread", &ctx.request.thread_id)
            {
                thread["title"] = json!(title.chars().take(80).collect::<String>());
                let _ = ctx.app.store.put("thread", &ctx.request.thread_id, thread);
            }
        }
        _ => {}
    }
    Ok(())
}

pub(crate) async fn record_usage(ctx: &Arc<RunContext>, payload: &Value) {
    let usage = payload.get("usage").unwrap_or(payload);
    let input = usage["inputTokens"]
        .as_u64()
        .or_else(|| usage["input_tokens"].as_u64())
        .unwrap_or(0);
    let output = usage["outputTokens"]
        .as_u64()
        .or_else(|| usage["output_tokens"].as_u64())
        .unwrap_or(0);
    let total = usage["totalTokens"]
        .as_u64()
        .or_else(|| usage["total_tokens"].as_u64())
        .unwrap_or_else(|| input.saturating_add(output));
    if total == 0 && input == 0 && output == 0 {
        return;
    }

    if let Ok(mut budget) = ctx.budget.lock() {
        budget.used = budget.used.saturating_add(total);
    }
    let cumulative = ctx
        .used_tokens
        .fetch_add(total, std::sync::atomic::Ordering::Relaxed)
        + total;
    let prior = ctx
        .app
        .store
        .run(&ctx.rid)
        .ok()
        .map(|v| v["usage"].clone())
        .unwrap_or(Value::Null);
    let model_calls = prior["model_calls"].as_u64().unwrap_or(0) + 1;
    let _ = ctx.app.store.usage(
        &ctx.rid,
        &json!({
            "total_tokens": cumulative,
            "input_tokens": prior["input_tokens"].as_u64().unwrap_or(0) + input,
            "output_tokens": prior["output_tokens"].as_u64().unwrap_or(0) + output,
            "estimated": false,
            "model_calls": model_calls,
        }),
    );
    let _ = ctx.emit(json!({
        "kind": "model_usage",
        "role": "main",
        "usage": {
            "total_tokens": total,
            "input_tokens": input,
            "output_tokens": output,
        },
        "estimated": false,
    }));
}

fn pick_option_id(options: &[Value], preferred_kinds: &[&str]) -> Option<String> {
    for target in preferred_kinds {
        if let Some(found) = options.iter().find(|opt| {
            opt["kind"]
                .as_str()
                .is_some_and(|k| k.eq_ignore_ascii_case(target))
        }) && let Some(id) = found["optionId"].as_str()
        {
            return Some(id.to_string());
        }
    }
    None
}

/// Handle an interactive `session/request_permission` request from `agy acp`.
pub(crate) async fn handle_permission_request(
    ctx: Arc<RunContext>,
    rpc: Arc<AcpRpc>,
    request_id: Value,
    params: Value,
) -> Result<()> {
    let tool_call = &params["toolCall"];
    let call_id = tool_call["toolCallId"]
        .as_str()
        .unwrap_or("acp-approval")
        .to_string();
    let kind = tool_call["kind"].as_str().unwrap_or("command");
    let title = tool_call["title"].as_str().unwrap_or(kind);
    let raw_input = tool_call.get("rawInput").cloned().unwrap_or(Value::Null);
    let diff = tool_call.get("content").and_then(extract_diff);
    let options = params["options"].as_array().cloned().unwrap_or_default();

    let summary = if raw_input.is_null() {
        title.to_string()
    } else {
        format!("{title} {raw_input}")
    };
    let risk = if matches!(kind, "edit" | "write" | "delete" | "move") {
        "write"
    } else {
        "command"
    };

    // Enforce Workbench ReadOnly mode strictly without prompting.
    if ctx.request.permission_mode == Permission::ReadOnly && is_mutating_tool_kind(kind, title) {
        let outcome = if let Some(opt_id) =
            pick_option_id(&options, &["reject_once", "reject_always"])
        {
            json!({ "outcome": "selected", "optionId": opt_id })
        } else {
            json!({ "outcome": "cancelled" })
        };
        let _ = ctx.emit(json!({
            "kind": "approval_resolved",
            "call_id": call_id,
            "approved": false,
        }));
        rpc.respond(request_id, json!({ "outcome": outcome })).await?;
        return Ok(());
    }

    let grant_key = format!("acp:{kind}:{summary}");
    if ctx.grants.lock().await.contains(&grant_key)
        && let Some(opt_id) = pick_option_id(&options, &["allow_once", "allow_always"])
    {
        let _ = ctx.emit(json!({
            "kind": "approval_resolved",
            "call_id": call_id,
            "approved": true,
        }));
        rpc.respond(
            request_id,
            json!({ "outcome": { "outcome": "selected", "optionId": opt_id } }),
        )
        .await?;
        return Ok(());
    }

    let interaction = ctx
        .interact(
            "approval_request",
            json!({
                "call_id": call_id,
                "tool": title,
                "summary": summary,
                "risk": risk,
                "diff": diff,
            }),
        )
        .await;

    let (approved, response_body) = match interaction {
        Ok(reply) => {
            let approved = reply["approved"] == true;
            let scope = reply["scope"].as_str().unwrap_or("once");
            if approved && matches!(scope, "run" | "session") {
                ctx.grants.lock().await.insert(grant_key);
            }
            let preferred: &[&str] = if approved {
                if matches!(scope, "run" | "session") {
                    &["allow_always", "allow_once"]
                } else {
                    &["allow_once", "allow_always"]
                }
            } else {
                &["reject_once", "reject_always"]
            };
            let outcome = if let Some(opt_id) = pick_option_id(&options, preferred) {
                json!({ "outcome": "selected", "optionId": opt_id })
            } else if approved && let Some(first) = options.first().and_then(|o| o["optionId"].as_str()) {
                json!({ "outcome": "selected", "optionId": first })
            } else {
                json!({ "outcome": "cancelled" })
            };
            (approved, json!({ "outcome": outcome }))
        }
        Err(_) => (false, json!({ "outcome": { "outcome": "cancelled" } })),
    };

    let _ = ctx.emit(json!({
        "kind": "approval_resolved",
        "call_id": call_id,
        "approved": approved,
    }));
    rpc.respond(request_id, response_body).await?;
    Ok(())
}
