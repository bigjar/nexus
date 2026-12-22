//! Conversation runtime facade over an owned `agy acp` stdio process (ACP v1).

pub(crate) mod client;
pub(crate) mod mapping;
pub(crate) mod protocol;
pub(crate) mod sessions;

use super::RunContext;
use crate::antigravity_auth::{
    AntigravityModelSummary, effort_to_acp_thought_level, resolve_agy_binary,
};
use crate::types::{ExecutionMode, Permission};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;
use tokio::process::{Child, Command};
use tokio::sync::Mutex;

pub struct Control {
    rpc: Arc<client::AcpRpc>,
    child: Mutex<Option<Child>>,
    session_id: Mutex<String>,
}

impl Control {
    pub(crate) async fn close(&self) -> Result<()> {
        self.rpc.close().await;
        let child = self.child.lock().await.take();
        let Some(mut child) = child else {
            return Ok(());
        };
        let status = match tokio::time::timeout(Duration::from_secs(6), child.wait()).await {
            Ok(res) => res?,
            Err(_) => {
                let _ = child.start_kill();
                child.wait().await?
            }
        };
        if !status.success() {
            let stderr = self.rpc.recent_stderr().await;
            if !stderr.is_empty() {
                tracing::debug!(%status, %stderr, "agy acp exited with non-zero status");
            }
        }
        Ok(())
    }
}

fn spawn_acp_child(
    bin: &Path,
    cwd: &Path,
    extra_dirs: &[PathBuf],
    sandbox: bool,
    log_file: Option<&Path>,
) -> Result<(Arc<client::AcpRpc>, Child, tokio::sync::mpsc::Receiver<Value>)> {
    let mut cmd = Command::new(bin);
    cmd.arg("acp").arg("--process-per-session");
    if sandbox {
        cmd.arg("--sandbox");
    }
    for dir in extra_dirs {
        cmd.arg("--add-dir").arg(dir);
    }
    if let Some(log) = log_file {
        if let Some(parent) = log.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        cmd.arg("--log-file").arg(log);
    }
    cmd.current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let child = cmd
        .spawn()
        .map_err(|err| anyhow::anyhow!("启动 `agy acp` 子进程失败：{err}"))?;
    client::AcpRpc::new(child)
}

/// Short-lived ACP handshake to discover available models and thought levels.
pub(crate) async fn probe_models(bin: &Path, cwd: &Path) -> Result<Vec<AntigravityModelSummary>> {
    let (rpc, child, _rx) = spawn_acp_child(bin, cwd, &[], false, None)?;
    let control = Control {
        rpc: rpc.clone(),
        child: Mutex::new(Some(child)),
        session_id: Mutex::new(String::new()),
    };
    let result = async {
        let _init = protocol::initialize(&rpc).await?;
        let session = protocol::session_new(&rpc, cwd, Vec::new()).await?;
        Ok::<_, anyhow::Error>(protocol::extract_models_from_session(&session.raw))
    }
    .await;
    let stderr = rpc.recent_stderr().await;
    let _ = control.close().await;
    result.map_err(|err| anyhow::anyhow!("{}", protocol::format_acp_error(&err, &stderr)))
}

/// Short-lived ACP handshake to verify auth and optional model selection without burning tokens.
pub(crate) async fn probe_connection(bin: &Path, cwd: &Path, model: &str) -> Result<String> {
    let (rpc, child, _rx) = spawn_acp_child(bin, cwd, &[], false, None)?;
    let control = Control {
        rpc: rpc.clone(),
        child: Mutex::new(Some(child)),
        session_id: Mutex::new(String::new()),
    };
    let result = async {
        let init = protocol::initialize(&rpc).await?;
        let session = protocol::session_new(&rpc, cwd, Vec::new()).await?;
        if !model.trim().is_empty() {
            protocol::set_model_best_effort(&rpc, &session.session_id, model.trim()).await?;
        }
        Ok::<_, anyhow::Error>(init.server_name)
    }
    .await;
    let stderr = rpc.recent_stderr().await;
    let _ = control.close().await;
    result.map_err(|err| anyhow::anyhow!("{}", protocol::format_acp_error(&err, &stderr)))
}

fn desired_acp_mode(ctx: &RunContext) -> &'static str {
    if ctx.request.execution_mode == ExecutionMode::Ptc {
        // Keep standard ACP mode mapping based on permission posture.
    }
    match ctx.request.permission_mode {
        Permission::ReadOnly => "plan",
        Permission::WorkspaceWrite => "accept-edits",
        Permission::FullAccess => "auto",
    }
}

pub(crate) async fn steer(
    ctx: &RunContext,
    text: &str,
    attachments: &[crate::attachments::AttachmentRef],
) -> Result<bool> {
    let control = ctx
        .acp_control
        .lock()
        .await
        .clone()
        .ok_or_else(|| anyhow::anyhow!("Antigravity ACP 会话尚未就绪"))?;
    let session_id = control.session_id.lock().await.clone();
    ensure!(!session_id.is_empty(), "Antigravity ACP 会话尚未建立");
    let blocks = crate::attachments::acp_prompt_blocks(
        &ctx.app,
        &ctx.request,
        text.to_owned(),
        attachments,
        ctx.model.supports_images,
    )?;
    // ACP supports steering by sending a prompt while a turn is already active.
    let rpc = control.rpc.clone();
    tokio::spawn(async move {
        let _ = rpc
            .call(
                "session/prompt",
                json!({
                    "sessionId": session_id,
                    "prompt": blocks,
                }),
                None,
            )
            .await;
    });
    Ok(true)
}

pub async fn run(ctx: Arc<RunContext>, feedback: Option<String>) -> Result<String> {
    ensure!(!ctx.cancel.is_cancelled(), "运行已取消");
    let bin = resolve_agy_binary()
        .ok_or_else(|| anyhow::anyhow!("未检测到本机 agy CLI，请先安装 Antigravity CLI 并完成登录"))?;

    let extra_dirs: Vec<PathBuf> =
        crate::workspace::project_roots::scoped(&ctx.app, &ctx.request.workspace_id, &ctx.root)
            .unwrap_or_default()
            .into_iter()
            .filter_map(|folder| {
                let p = folder.path;
                (p != ctx.root).then_some(p)
            })
            .collect();

    let use_sandbox = ctx.request.permission_mode != Permission::FullAccess;
    let log_file = ctx
        .app
        .data
        .join("antigravity-acp-logs")
        .join(format!("{}.log", ctx.rid));
    let (rpc, child, mut incoming) =
        spawn_acp_child(&bin, &ctx.root, &extra_dirs, use_sandbox, Some(&log_file))?;
    let pid = child.id().unwrap_or(0);
    let control = Arc::new(Control {
        rpc: rpc.clone(),
        child: Mutex::new(Some(child)),
        session_id: Mutex::new(String::new()),
    });
    *ctx.acp_control.lock().await = Some(control.clone());
    ctx.emit(json!({
        "kind": "kernel_process_started",
        "engine": "antigravity-acp",
        "pid": pid,
    }))?;

    let mut pending_permissions = tokio::task::JoinSet::new();

    let run_result = async {
        let init = protocol::initialize(&rpc).await?;
        let existing = sessions::load(&ctx.app, &ctx.request.thread_id)?;
        let session = if let Some(saved) = existing
            && init.supports_load_session
            && Path::new(&saved.cwd) == ctx.root
        {
            match protocol::session_load(&rpc, &saved.session_id, &ctx.root, Vec::new()).await {
                Ok(loaded) => loaded,
                Err(err) if protocol::is_session_not_found(&err) => {
                    ctx.emit(json!({
                        "kind": "status",
                        "label": "原 Antigravity 会话已过期，正在创建新会话",
                    }))?;
                    protocol::session_new(&rpc, &ctx.root, Vec::new()).await?
                }
                Err(err) => return Err(err),
            }
        } else {
            protocol::session_new(&rpc, &ctx.root, Vec::new()).await?
        };

        let session_id = session.session_id.clone();
        *control.session_id.lock().await = session_id.clone();
        sessions::save(
            &ctx.app,
            &ctx.request.thread_id,
            &session_id,
            &ctx.root,
            &ctx.request.workspace_id,
        )?;

        if !ctx.model.model.trim().is_empty() {
            if let Err(err) =
                protocol::set_model_best_effort(&rpc, &session_id, ctx.model.model.trim()).await
            {
                tracing::warn!(model = %ctx.model.model, error = %err, "failed to set ACP model");
            }
        }
        if let Some(effort) = ctx.model.reasoning_effort.as_deref() {
            let level = effort_to_acp_thought_level(effort);
            if let Err(err) =
                protocol::set_config_option(&rpc, &session_id, "thought_level", level).await
            {
                tracing::debug!(level, error = %err, "ACP server ignored thought_level option");
            }
        }
        let mode = desired_acp_mode(&ctx);
        if let Err(err) = protocol::set_mode_best_effort(&rpc, &session_id, mode).await {
            tracing::debug!(mode, error = %err, "ACP server ignored mode option");
        }

        let prompt_text = feedback.unwrap_or_else(|| ctx.request.prompt.clone());
        let prompt_blocks = crate::attachments::acp_prompt_blocks(
            &ctx.app,
            &ctx.request,
            prompt_text,
            &ctx.request.attachments,
            ctx.model.supports_images,
        )?;

        ctx.emit(json!({
            "kind": "status",
            "label": "Antigravity 开始执行",
        }))?;

        let turn_id = crate::types::id("acp-turn");
        let mut state = mapping::TurnState::new(turn_id);

        let prompt_rpc = rpc.clone();
        let prompt_sid = session_id.clone();
        let mut prompt_task = tokio::spawn(async move {
            prompt_rpc
                .call(
                    "session/prompt",
                    json!({
                        "sessionId": prompt_sid,
                        "prompt": prompt_blocks,
                    }),
                    None,
                )
                .await
        });

        let prompt_response = loop {
            tokio::select! {
                biased;
                _ = ctx.cancel.cancelled() => {
                    let _ = protocol::cancel_session(&rpc, &session_id).await;
                    prompt_task.abort();
                    anyhow::bail!("任务已取消");
                }
                res = &mut prompt_task => {
                    break res.map_err(|e| anyhow::anyhow!("Antigravity 回合任务异常终止：{e}"))??;
                }
                maybe_msg = incoming.recv() => {
                    let Some(msg) = maybe_msg else {
                        anyhow::bail!("agy acp 事件流意外结束");
                    };
                    let method = msg["method"].as_str().unwrap_or("");
                    if method == "workbench/acpTransportClosed" {
                        anyhow::bail!(
                            "agy acp 连接中断：{}",
                            msg["params"]["error"].as_str().unwrap_or("进程退出")
                        );
                    }
                    if let Some(req_id) = msg.get("id").cloned() && !req_id.is_null() {
                        if method == "session/request_permission" {
                            let p_ctx = ctx.clone();
                            let p_rpc = rpc.clone();
                            let params = msg.get("params").cloned().unwrap_or(Value::Null);
                            pending_permissions.spawn(async move {
                                mapping::handle_permission_request(p_ctx, p_rpc, req_id, params).await
                            });
                        } else {
                            let _ = rpc
                                .respond_error(
                                    req_id,
                                    -32601,
                                    &format!("Workbench ACP client does not implement method `{method}`"),
                                )
                                .await;
                        }
                    } else if method == "session/update" {
                        let params = msg.get("params").cloned().unwrap_or(Value::Null);
                        mapping::handle_session_update(&ctx, &mut state, &params).await?;
                    }
                }
                Some(perm_res) = pending_permissions.join_next(), if !pending_permissions.is_empty() => {
                    perm_res.map_err(|e| anyhow::anyhow!("审批任务异常：{e}"))??;
                }
            }
        };

        // Drain any remaining `session/update` notifications already buffered before `session/prompt` returned.
        while let Ok(msg) = incoming.try_recv() {
            if msg["method"].as_str() == Some("session/update") {
                let params = msg.get("params").cloned().unwrap_or(Value::Null);
                mapping::handle_session_update(&ctx, &mut state, &params).await?;
            }
        }

        mapping::record_usage(&ctx, &prompt_response).await;

        if state.final_text.is_empty()
            && let Some(fallback_text) = prompt_response["text"]
                .as_str()
                .or_else(|| prompt_response["response"].as_str())
        {
            state.final_text = fallback_text.to_string();
        }

        if let Some(stop_reason) = prompt_response["stopReason"].as_str()
            && stop_reason == "cancelled"
        {
            anyhow::bail!("任务已取消");
        }

        ctx.emit(json!({
            "kind": "assistant_message_completed",
            "item_id": state.item_id,
            "turn_id": state.turn_id,
            "phase": "final_answer",
            "text": state.final_text,
        }))?;
        ctx.emit(json!({
            "kind": "model_token",
            "text": state.final_text,
        }))?;

        Ok::<_, anyhow::Error>(state.final_text)
    }
    .await;

    pending_permissions.abort_all();
    while pending_permissions.join_next().await.is_some() {}

    let stderr_tail = rpc.recent_stderr().await;
    let _ = control.close().await;
    *ctx.acp_control.lock().await = None;

    run_result.map_err(|err| anyhow::anyhow!("{}", protocol::format_acp_error(&err, &stderr_tail)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{RunRequest, id};
    use std::os::unix::fs::PermissionsExt;

    fn write_mock_agy_script(dir: &Path) -> PathBuf {
        let script_path = dir.join("mock-agy");
        let script = r#"#!/usr/bin/env python3
import json, sys

args = sys.argv[1:]
if args[:1] == ["--version"]:
    print("agy 1.6.0-mock")
    sys.exit(0)
if args[:2] == ["acp", "--help"]:
    print("Usage: agy acp [--process-per-session]")
    sys.exit(0)
if args[:2] == ["login", "--status"]:
    print("Signed in as test@example.com")
    sys.exit(0)
if args[:2] == ["usage", "--json"]:
    print(json.dumps({"plan": "pro", "remaining_percent": 82}))
    sys.exit(0)
if args[:1] == ["models"]:
    print("Gemini 4 Neon\nGemini 4 Carbon")
    sys.exit(0)
if args[:1] != ["acp"]:
    sys.exit(1)

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

session_id = "acp-sess-mock-1"
pending_prompt_id = None

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    req_id = msg.get("id")

    if method == "initialize":
        send({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "protocolVersion": 1,
                "agentInfo": {"name": "Mock Antigravity ACP", "version": "1.6.0"},
                "agentCapabilities": {"loadSession": True}
            }
        })
    elif method in ("session/new", "session/load"):
        send({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "sessionId": session_id,
                "configOptions": [
                    {
                        "id": "model",
                        "category": "model",
                        "currentValue": "gemini-4-neon",
                        "options": [
                            {"value": "gemini-4-neon", "name": "Gemini 4 Neon", "description": "Flagship"},
                            {"value": "gemini-4-carbon", "name": "Gemini 4 Carbon"}
                        ]
                    },
                    {
                        "id": "thought_level",
                        "category": "thought_level",
                        "currentValue": "High",
                        "options": [
                            {"value": "Low", "name": "Low"},
                            {"value": "Medium", "name": "Medium"},
                            {"value": "High", "name": "High"},
                            {"value": "Extra", "name": "Extra"}
                        ]
                    }
                ]
            }
        })
    elif method in ("session/set_config_option", "session/set_mode", "session/set_model"):
        send({"jsonrpc": "2.0", "id": req_id, "result": {}})
    elif method == "session/prompt":
        prompt_text = ""
        for blk in msg.get("params", {}).get("prompt", []):
            if blk.get("type") == "text":
                prompt_text += blk.get("text", "")
        send({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": session_id,
                "update": {
                    "sessionUpdate": "plan",
                    "entries": [{"content": "Inspect workspace", "status": "in_progress"}]
                }
            }
        })
        send({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": session_id,
                "update": {
                    "sessionUpdate": "tool_call",
                    "toolCallId": "tc-1",
                    "title": "Run echo",
                    "kind": "execute",
                    "rawInput": {"command": "echo hi"}
                }
            }
        })
        if "NEED_APPROVAL" in prompt_text:
            pending_prompt_id = req_id
            send({
                "jsonrpc": "2.0",
                "id": 999,
                "method": "session/request_permission",
                "params": {
                    "sessionId": session_id,
                    "toolCall": {
                        "toolCallId": "tc-1",
                        "title": "Run echo",
                        "kind": "execute",
                        "rawInput": {"command": "echo hi"}
                    },
                    "options": [
                        {"optionId": "allow-once", "name": "Allow", "kind": "allow_once"},
                        {"optionId": "reject-once", "name": "Reject", "kind": "reject_once"}
                    ]
                }
            })
        else:
            send({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": session_id,
                    "update": {
                        "sessionUpdate": "tool_call_update",
                        "toolCallId": "tc-1",
                        "status": "completed",
                        "content": [{"type": "text", "text": "hi"}]
                    }
                }
            })
            send({
                "jsonrpc": "2.0",
                "method": "session/update",
                "params": {
                    "sessionId": session_id,
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": {"type": "text", "text": "Hello from Mock ACP"}
                    }
                }
            })
            send({
                "jsonrpc": "2.0",
                "id": req_id,
                "result": {
                    "stopReason": "end_turn",
                    "usage": {"inputTokens": 120, "outputTokens": 45, "totalTokens": 165}
                }
            })
    elif req_id == 999 and pending_prompt_id is not None:
        outcome = msg.get("result", {}).get("outcome", {})
        approved = outcome.get("optionId") == "allow-once"
        send({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": session_id,
                "update": {
                    "sessionUpdate": "tool_call_update",
                    "toolCallId": "tc-1",
                    "status": "completed" if approved else "failed",
                    "content": [{"type": "text", "text": "approved" if approved else "denied"}]
                }
            }
        })
        send({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {
                "sessionId": session_id,
                "update": {
                    "sessionUpdate": "agent_message_chunk",
                    "content": {"type": "text", "text": "Approved run done" if approved else "Denied by policy"}
                }
            }
        })
        send({
            "jsonrpc": "2.0",
            "id": pending_prompt_id,
            "result": {"stopReason": "end_turn"}
        })
        pending_prompt_id = None
"#;
        std::fs::write(&script_path, script).expect("write mock agy");
        let mut perms = std::fs::metadata(&script_path)
            .expect("metadata")
            .permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&script_path, perms).expect("chmod");
        script_path
    }

    #[tokio::test]
    async fn probes_models_and_connection_via_mock_acp() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let bin = write_mock_agy_script(dir.path());
        let models = probe_models(&bin, dir.path()).await?;
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].id, "gemini-4-neon");
        assert_eq!(models[0].display_name, "Gemini 4 Neon");
        assert_eq!(models[0].default_reasoning_level.as_deref(), Some("high"));
        assert_eq!(
            models[0].supported_reasoning_levels,
            vec!["low", "medium", "high", "xhigh"]
        );

        let server_name = probe_connection(&bin, dir.path(), "gemini-4-neon").await?;
        assert_eq!(server_name, "Mock Antigravity ACP");
        Ok(())
    }

    #[tokio::test]
    async fn runs_streaming_turn_and_enforces_readonly_approval_rejection() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let data = dir.path().join("data");
        let workspace = dir.path().join("workspace");
        std::fs::create_dir_all(&workspace)?;
        let bin = write_mock_agy_script(dir.path());
        // SAFETY: isolated unit test pointing to temporary mock executable.
        unsafe {
            std::env::set_var("WORKBENCH_AGY_BIN", &bin);
        }

        let app = crate::Workbench::open(data, workspace.clone())?;
        let project = app
            .store
            .entities("project")?
            .into_iter()
            .next()
            .ok_or_else(|| anyhow::anyhow!("missing default project"))?;
        let workspace_id = project["id"].as_str().unwrap().to_string();

        // Save Antigravity ACP model config.
        let updated = app.model.lock().await.updated(json!({
            "multi_provider": true,
            "default_provider_id": "antigravity-acp",
            "default_model": "gemini-4-neon",
            "providers": [{
                "id": "antigravity-acp",
                "name": "Antigravity 本机账号（ACP）",
                "preset": "antigravity-acp",
                "auth_mode": "antigravity_acp",
                "base_url": "",
                "api_key": "",
                "protocol": "responses",
                "streaming": true,
                "stream_usage": true,
                "supports_images": true,
                "context_tokens": 1000000,
                "output_tokens": 65536,
                "models": [{"model": "gemini-4-neon", "reasoning_effort": "high"}]
            }]
        }))?;
        *app.model.lock().await = updated;

        // 1. Standard streaming turn.
        let thread_id = id("thread");
        let req: RunRequest = serde_json::from_value(json!({
            "prompt": "Say hello",
            "thread_id": thread_id,
            "workspace_id": workspace_id,
            "permission_mode": "workspace-write",
        }))?;
        let rid = app.start_run(req, None).await?;
        for _ in 0..100 {
            let run = app.store.run(&rid)?;
            if matches!(
                run["status"].as_str(),
                Some("completed" | "failed" | "needs_attention" | "cancelled")
            ) {
                assert_eq!(run["status"], "completed", "run={run}");
                assert_eq!(run["result"], "Hello from Mock ACP");
                assert_eq!(run["usage"]["total_tokens"], 165);
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let saved = sessions::load(&app, &thread_id)?;
        assert_eq!(
            saved.as_ref().map(|s| s.session_id.as_str()),
            Some("acp-sess-mock-1")
        );

        // 2. ReadOnly mode automatically rejects mutating permission request without hanging.
        let req2: RunRequest = serde_json::from_value(json!({
            "prompt": "NEED_APPROVAL please run command",
            "thread_id": thread_id,
            "workspace_id": workspace_id,
            "permission_mode": "read-only",
        }))?;
        let rid2 = app.start_run(req2, None).await?;
        for _ in 0..100 {
            let run = app.store.run(&rid2)?;
            if matches!(
                run["status"].as_str(),
                Some("completed" | "failed" | "needs_attention" | "cancelled")
            ) {
                assert!(
                    run["result"]
                        .as_str()
                        .unwrap_or("")
                        .contains("Denied by policy"),
                    "run={run}"
                );
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }

        // 3. Cross-engine affinity blocks switching an Antigravity thread to a non-ACP engine.
        let switch_err = sessions::ensure_engine_affinity(&app, &thread_id, false);
        assert!(switch_err.is_err());

        unsafe {
            std::env::remove_var("WORKBENCH_AGY_BIN");
        }
        Ok(())
    }
}
