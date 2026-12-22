//! ACP v1 protocol helpers and session config option extraction.

use super::client::{AcpRpc, AcpRpcError};
use crate::antigravity_auth::{AntigravityModelSummary, normalize_thought_level};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::path::Path;
use std::time::Duration;

const CONTROL_TIMEOUT: Duration = Duration::from_secs(30);

pub(crate) struct InitResult {
    pub server_name: String,
    pub supports_load_session: bool,
}

pub(crate) struct SessionResult {
    pub session_id: String,
    pub raw: Value,
}

pub(crate) fn format_acp_error(err: &anyhow::Error, stderr_tail: &str) -> String {
    if let Some(rpc_err) = err.downcast_ref::<AcpRpcError>() {
        return match rpc_err.code {
            -32000 => {
                "Antigravity 登录态不可用或已过期，请在模型设置中完成登录或确认本机 Antigravity 客户端已登录。"
                    .into()
            }
            -32002 => format!("Antigravity 会话不存在：{}", rpc_err.message),
            -32800 => "任务已取消".into(),
            _ => format!("Antigravity ACP 错误（{}）：{}", rpc_err.code, rpc_err.message),
        };
    }
    if !stderr_tail.is_empty() {
        format!("{err}（stderr：{stderr_tail}）")
    } else {
        err.to_string()
    }
}

pub(crate) fn is_session_not_found(err: &anyhow::Error) -> bool {
    err.downcast_ref::<AcpRpcError>()
        .is_some_and(|e| e.code == -32002)
}

pub(crate) async fn initialize(rpc: &AcpRpc) -> Result<InitResult> {
    let result = rpc
        .call(
            "initialize",
            json!({
                "protocolVersion": 1,
                "clientInfo": {
                    "name": "nexus-workbench",
                    "version": env!("CARGO_PKG_VERSION"),
                },
                "clientCapabilities": {},
            }),
            Some(CONTROL_TIMEOUT),
        )
        .await?;

    let server_name = result["agentInfo"]["name"]
        .as_str()
        .or_else(|| result["serverInfo"]["name"].as_str())
        .unwrap_or("Antigravity ACP Server")
        .to_string();
    let supports_load_session = result["agentCapabilities"]["loadSession"]
        .as_bool()
        .unwrap_or(true);
    Ok(InitResult {
        server_name,
        supports_load_session,
    })
}

pub(crate) async fn session_new(
    rpc: &AcpRpc,
    cwd: &Path,
    mcp_servers: Vec<Value>,
) -> Result<SessionResult> {
    let raw = rpc
        .call(
            "session/new",
            json!({
                "cwd": cwd.to_string_lossy(),
                "mcpServers": mcp_servers,
            }),
            Some(CONTROL_TIMEOUT),
        )
        .await?;
    let session_id = raw["sessionId"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("agy acp session/new 缺少 sessionId"))?
        .to_string();
    ensure!(!session_id.is_empty(), "agy acp 返回空 sessionId");
    Ok(SessionResult { session_id, raw })
}

pub(crate) async fn session_load(
    rpc: &AcpRpc,
    session_id: &str,
    cwd: &Path,
    mcp_servers: Vec<Value>,
) -> Result<SessionResult> {
    let raw = rpc
        .call(
            "session/load",
            json!({
                "sessionId": session_id,
                "cwd": cwd.to_string_lossy(),
                "mcpServers": mcp_servers,
            }),
            Some(CONTROL_TIMEOUT),
        )
        .await?;
    let returned_id = raw["sessionId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(session_id)
        .to_string();
    Ok(SessionResult {
        session_id: returned_id,
        raw,
    })
}

pub(crate) async fn set_config_option(
    rpc: &AcpRpc,
    session_id: &str,
    config_id: &str,
    value: &str,
) -> Result<Value> {
    rpc.call(
        "session/set_config_option",
        json!({
            "sessionId": session_id,
            "configId": config_id,
            "value": value,
        }),
        Some(CONTROL_TIMEOUT),
    )
    .await
}

pub(crate) async fn set_model_best_effort(
    rpc: &AcpRpc,
    session_id: &str,
    model_id: &str,
) -> Result<()> {
    // Prefer ACP standard `session/set_config_option` (`configId: "model"`), fall back to
    // `session/set_model` for ACP clients/servers implementing the dedicated method.
    match set_config_option(rpc, session_id, "model", model_id).await {
        Ok(_) => Ok(()),
        Err(primary_err) => rpc
            .call(
                "session/set_model",
                json!({
                    "sessionId": session_id,
                    "modelId": model_id,
                }),
                Some(CONTROL_TIMEOUT),
            )
            .await
            .map(|_| ())
            .map_err(|_| primary_err),
    }
}

pub(crate) async fn set_mode_best_effort(
    rpc: &AcpRpc,
    session_id: &str,
    mode_id: &str,
) -> Result<()> {
    match rpc
        .call(
            "session/set_mode",
            json!({
                "sessionId": session_id,
                "modeId": mode_id,
            }),
            Some(CONTROL_TIMEOUT),
        )
        .await
    {
        Ok(_) => Ok(()),
        Err(primary_err) => set_config_option(rpc, session_id, "mode", mode_id)
            .await
            .map(|_| ())
            .map_err(|_| primary_err),
    }
}

pub(crate) async fn cancel_session(rpc: &AcpRpc, session_id: &str) -> Result<()> {
    rpc.notify(
        "session/cancel",
        json!({
            "sessionId": session_id,
        }),
    )
    .await
}

fn collect_option_values(option_obj: &Value) -> Vec<&Value> {
    let mut out = Vec::new();
    if let Some(options) = option_obj["options"].as_array() {
        for entry in options {
            if let Some(grouped) = entry["options"].as_array() {
                out.extend(grouped.iter());
            } else {
                out.push(entry);
            }
        }
    }
    out
}

/// Extract available models and thought levels from an ACP `session/new` response.
pub(crate) fn extract_models_from_session(raw: &Value) -> Vec<AntigravityModelSummary> {
    let mut thought_levels = Vec::new();
    let mut default_thought_level = None;

    if let Some(config_options) = raw["configOptions"].as_array() {
        for opt in config_options {
            let id = opt["id"].as_str().unwrap_or("");
            let cat = opt["category"].as_str().unwrap_or("");
            if id == "thought_level" || cat == "thought_level" {
                default_thought_level = opt["currentValue"]
                    .as_str()
                    .and_then(normalize_thought_level);
                for choice in collect_option_values(opt) {
                    if let Some(val) = choice["value"]
                        .as_str()
                        .or_else(|| choice["name"].as_str())
                        .and_then(normalize_thought_level)
                        && !thought_levels.contains(&val)
                    {
                        thought_levels.push(val);
                    }
                }
            }
        }
    }

    let mut models = Vec::new();
    let mut seen = std::collections::HashSet::new();

    if let Some(config_options) = raw["configOptions"].as_array() {
        for opt in config_options {
            let id = opt["id"].as_str().unwrap_or("");
            let cat = opt["category"].as_str().unwrap_or("");
            if id == "model" || cat == "model" {
                for choice in collect_option_values(opt) {
                    let value = choice["value"]
                        .as_str()
                        .or_else(|| choice["id"].as_str())
                        .map(str::trim)
                        .unwrap_or("");
                    if value.is_empty()
                        || value.len() > 200
                        || value.contains("::")
                        || !seen.insert(value.to_string())
                    {
                        continue;
                    }
                    let name = choice["name"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .unwrap_or(value)
                        .to_string();
                    let description = choice["description"]
                        .as_str()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string);
                    models.push(AntigravityModelSummary {
                        id: value.to_string(),
                        display_name: name,
                        description,
                        context_window: choice["contextWindow"].as_u64(),
                        default_reasoning_level: default_thought_level.clone(),
                        supported_reasoning_levels: thought_levels.clone(),
                        supports_images: true,
                    });
                }
            }
        }
    }

    if models.is_empty()
        && let Some(available) = raw["models"]["availableModels"].as_array()
    {
        for item in available {
            let id = item["modelId"]
                .as_str()
                .or_else(|| item["id"].as_str())
                .map(str::trim)
                .unwrap_or("");
            if id.is_empty()
                || id.len() > 200
                || id.contains("::")
                || !seen.insert(id.to_string())
            {
                continue;
            }
            let name = item["name"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(id)
                .to_string();
            let description = item["description"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            models.push(AntigravityModelSummary {
                id: id.to_string(),
                display_name: name,
                description,
                context_window: item["contextWindow"].as_u64(),
                default_reasoning_level: default_thought_level.clone(),
                supported_reasoning_levels: thought_levels.clone(),
                supports_images: true,
            });
        }
    }

    models
}
