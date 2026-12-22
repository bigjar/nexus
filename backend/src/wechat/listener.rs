//! Long-polling inbound WeChat message loop and command/task dispatcher.

use super::{
    ChannelConfig, ListenerState, Service,
    ilink::{
        DEFAULT_LONG_POLL_TIMEOUT_MS, IlinkClient, InboundMediaItem, MESSAGE_TYPE_USER,
        STALE_TOKEN_ERRCODE, TYPING_CANCEL, TYPING_START, WeixinMessage, extract_inbound_media,
        extract_inbound_text,
    },
    list_open_projects, permission_label, persist_config,
};
use crate::{
    Workbench,
    types::{Permission, RunRequest},
    workspace::{Scope, project_roots},
};
use anyhow::{Context, Result, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD as B64_STD};
use serde_json::{Value, json};
use std::{
    collections::{HashSet, VecDeque},
    sync::{Arc, Weak},
    time::Duration,
};
use tokio_util::sync::CancellationToken;

const MAX_SEEN_IDS: usize = 256;
const MAX_CONSECUTIVE_FAILURES: u32 = 3;
const RETRY_DELAY: Duration = Duration::from_secs(2);
const BACKOFF_DELAY: Duration = Duration::from_secs(30);
const STALE_TOKEN_PAUSE: Duration = Duration::from_secs(300);

pub(super) async fn run_loop(
    app: Weak<Workbench>,
    client: IlinkClient,
    cancel: CancellationToken,
) {
    let Some(strong) = app.upgrade() else {
        return;
    };
    let (mut base_url, token, mut sync_buf) = {
        let guard = strong.wechat.config.read().await;
        let Some(cfg) = guard.as_ref() else {
            return;
        };
        (
            cfg.base_url.clone(),
            cfg.bot_token.clone(),
            cfg.get_updates_buf.clone(),
        )
    };
    strong
        .wechat
        .set_listener_state(ListenerState::Connecting, None)
        .await;
    let _ = client.notify_start(&base_url, &token).await;

    let mut seen_order: VecDeque<String> = VecDeque::with_capacity(MAX_SEEN_IDS + 1);
    let mut seen_set: HashSet<String> = HashSet::with_capacity(MAX_SEEN_IDS + 1);
    let mut poll_timeout_ms = DEFAULT_LONG_POLL_TIMEOUT_MS;
    let mut consecutive_failures: u32 = 0;

    drop(strong);

    loop {
        if cancel.is_cancelled() {
            break;
        }
        let poll = tokio::select! {
            _ = cancel.cancelled() => break,
            res = client.get_updates(&base_url, &token, &sync_buf, poll_timeout_ms) => res,
        };
        let Some(strong) = app.upgrade() else {
            break;
        };
        if cancel.is_cancelled() {
            break;
        }
        // Keep base_url synchronized if updated.
        if let Some(cfg) = strong.wechat.config.read().await.as_ref()
            && cfg.base_url != base_url
        {
            base_url = cfg.base_url.clone();
        }

        match poll {
            Ok(resp) => {
                if let Some(ms) = resp.longpolling_timeout_ms
                    && ms >= 5_000
                {
                    poll_timeout_ms = ms;
                }
                let ret = resp.ret.unwrap_or(0);
                let errcode = resp.errcode.unwrap_or(0);
                if ret != 0 || errcode != 0 {
                    if ret == STALE_TOKEN_ERRCODE || errcode == STALE_TOKEN_ERRCODE {
                        strong
                            .wechat
                            .set_listener_state(
                                ListenerState::SessionExpired,
                                Some("微信登录态已过期（errcode=-14），请重新扫码绑定".into()),
                            )
                            .await;
                        consecutive_failures = 0;
                        tokio::select! {
                            _ = cancel.cancelled() => break,
                            _ = tokio::time::sleep(STALE_TOKEN_PAUSE) => continue,
                        }
                    }
                    consecutive_failures = consecutive_failures.saturating_add(1);
                    let detail = resp.errmsg.unwrap_or_else(|| "接口返回错误".into());
                    strong
                        .wechat
                        .set_listener_state(
                            ListenerState::Error,
                            Some(format!("拉取微信消息失败（ret={ret}, errcode={errcode}）：{detail}")),
                        )
                        .await;
                    let delay = if consecutive_failures >= MAX_CONSECUTIVE_FAILURES {
                        consecutive_failures = 0;
                        BACKOFF_DELAY
                    } else {
                        RETRY_DELAY
                    };
                    tokio::select! {
                        _ = cancel.cancelled() => break,
                        _ = tokio::time::sleep(delay) => continue,
                    }
                }

                consecutive_failures = 0;
                strong
                    .wechat
                    .set_listener_state(ListenerState::Connected, None)
                    .await;

                if let Some(next_buf) = resp.get_updates_buf
                    && !next_buf.is_empty()
                    && next_buf != sync_buf
                {
                    sync_buf = next_buf.clone();
                    let _ = update_sync_buf(&strong, next_buf).await;
                }

                for msg in resp.msgs.unwrap_or_default() {
                    if !record_seen(&mut seen_order, &mut seen_set, &msg) {
                        continue;
                    }
                    handle_inbound_message(&strong, &client, &cancel, msg).await;
                }
            }
            Err(err) => {
                consecutive_failures = consecutive_failures.saturating_add(1);
                strong
                    .wechat
                    .set_listener_state(ListenerState::Error, Some(err.to_string()))
                    .await;
                let delay = if consecutive_failures >= MAX_CONSECUTIVE_FAILURES {
                    consecutive_failures = 0;
                    BACKOFF_DELAY
                } else {
                    RETRY_DELAY
                };
                tokio::select! {
                    _ = cancel.cancelled() => break,
                    _ = tokio::time::sleep(delay) => continue,
                }
            }
        }
    }

    if let Some(strong) = app.upgrade() {
        strong
            .wechat
            .set_listener_state(ListenerState::Stopped, None)
            .await;
    }
}

fn record_seen(
    order: &mut VecDeque<String>,
    set: &mut HashSet<String>,
    msg: &WeixinMessage,
) -> bool {
    let key = msg
        .message_id
        .as_deref()
        .filter(|s| !s.is_empty())
        .or(msg.client_id.as_deref().filter(|s| !s.is_empty()))
        .map(ToString::to_string);
    let Some(key) = key else {
        return true;
    };
    if set.contains(&key) {
        return false;
    }
    if order.len() >= MAX_SEEN_IDS
        && let Some(oldest) = order.pop_front()
    {
        set.remove(&oldest);
    }
    order.push_back(key.clone());
    set.insert(key);
    true
}

async fn update_sync_buf(app: &Workbench, next_buf: String) -> Result<()> {
    let _gate = app.wechat.io_gate.lock().await;
    let snapshot = {
        let mut guard = app.wechat.config.write().await;
        let Some(cfg) = guard.as_mut() else {
            return Ok(());
        };
        cfg.get_updates_buf = next_buf;
        cfg.clone()
    };
    persist_config(app, &snapshot)
}

async fn handle_inbound_message(
    app: &Arc<Workbench>,
    client: &IlinkClient,
    cancel: &CancellationToken,
    msg: WeixinMessage,
) {
    // Only process end-user messages.
    if msg.message_type.unwrap_or(MESSAGE_TYPE_USER) != MESSAGE_TYPE_USER {
        return;
    }
    let Some(from_user_id) = msg
        .from_user_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
    else {
        return;
    };

    // Enforce owner allowlist and persist context_token immediately.
    let (allowed, base_url, bot_token) = {
        let _gate = app.wechat.io_gate.lock().await;
        let mut guard = app.wechat.config.write().await;
        let Some(cfg) = guard.as_mut() else {
            return;
        };
        if !cfg.owner_user_id.is_empty() && cfg.owner_user_id != from_user_id {
            tracing::warn!(
                from = %from_user_id,
                "ignoring WeChat message from non-owner user"
            );
            (false, String::new(), String::new())
        } else {
            let mut changed = false;
            if cfg.owner_user_id.is_empty() {
                cfg.owner_user_id = from_user_id.clone();
                changed = true;
            }
            if let Some(ctx_token) = msg
                .context_token
                .as_deref()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if cfg.context_tokens.get(&from_user_id).map(String::as_str) != Some(ctx_token) {
                    cfg.context_tokens
                        .insert(from_user_id.clone(), ctx_token.to_string());
                    changed = true;
                }
            }
            if changed {
                let _ = persist_config(app, cfg);
            }
            (true, cfg.base_url.clone(), cfg.bot_token.clone())
        }
    };
    if !allowed {
        return;
    }
    app.wechat.mark_inbound().await;

    let inbound_ctx_token = msg
        .context_token
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);

    let text = extract_inbound_text(&msg);
    let media_items = extract_inbound_media(&msg);

    if text.is_none() && media_items.is_empty() {
        let _ = send_reply(
            app,
            client,
            &base_url,
            &bot_token,
            &from_user_id,
            "暂仅支持文本、图片、文件及带语音转文字的消息。",
            inbound_ctx_token.as_deref(),
            None,
        )
        .await;
        return;
    }

    // Handle slash commands synchronously without blocking on runs.
    if media_items.is_empty()
        && let Some(raw_text) = text.as_deref()
        && raw_text.starts_with('/')
    {
        let reply_text = handle_slash_command(app, &from_user_id, raw_text).await;
        if let Some(reply_text) = reply_text {
            let _ = send_reply(
                app,
                client,
                &base_url,
                &bot_token,
                &from_user_id,
                &reply_text,
                inbound_ctx_token.as_deref(),
                None,
            )
            .await;
            return;
        }
    }

    // Dispatch normal user prompt (with optional media) in a spawned task so `/stop` and `/status` remain responsive.
    let app_clone = app.clone();
    let client_clone = client.clone();
    let cancel_clone = cancel.clone();
    tokio::spawn(async move {
        dispatch_prompt(
            app_clone,
            client_clone,
            cancel_clone,
            from_user_id,
            text.unwrap_or_default(),
            media_items,
            inbound_ctx_token,
        )
        .await;
    });
}

async fn handle_slash_command(
    app: &Arc<Workbench>,
    user_id: &str,
    raw: &str,
) -> Option<String> {
    let trimmed = raw.trim();
    let mut parts = trimmed.splitn(2, char::is_whitespace);
    let cmd = parts.next().unwrap_or("").to_ascii_lowercase();
    let arg = parts.next().map(str::trim).unwrap_or("");

    match cmd.as_str() {
        "/help" | "/?" => Some(
            "Nexus 微信 Bot 命令：\n\
             • /new — 开启新的 Nexus 会话\n\
             • /project — 查看可选项目列表\n\
             • /project <编号或名称> — 切换当前项目并新建会话\n\
             • /status — 查看当前项目、权限与运行状态\n\
             • /stop — 中止当前正在执行的任务\n\
             • /help — 显示本帮助"
                .into(),
        ),
        "/new" => {
            let active_run = app.wechat.active_run_for_user(user_id).await;
            if active_run.is_some() {
                return Some("当前会话仍有任务运行中，请先发送 /stop 或等待完成后再使用 /new。".into());
            }
            let _ = reset_user_thread(app, user_id).await;
            Some("已重置微信会话，下一条消息将在 Nexus 中创建新聊天。".into())
        }
        "/stop" => {
            if let Some(rid) = app.wechat.active_run_for_user(user_id).await {
                match app.cancel_run(&rid).await {
                    Ok(()) => Some("已发送中止请求，正在停止当前任务。".into()),
                    Err(err) => Some(format!("停止当前任务失败：{err}")),
                }
            } else {
                Some("当前没有正在执行的微信任务。".into())
            }
        }
        "/status" => {
            let projects = list_open_projects(app).unwrap_or_default();
            let cfg = app.wechat.config.read().await.clone();
            let Some(cfg) = cfg else {
                return Some("微信通道未配置。".into());
            };
            let active_pid = resolve_project_id(&cfg, user_id, &projects);
            let project_name = active_pid
                .as_deref()
                .and_then(|pid| {
                    projects
                        .iter()
                        .find(|p| p["id"].as_str() == Some(pid))
                        .and_then(|p| p["name"].as_str())
                        .map(ToString::to_string)
                })
                .unwrap_or_else(|| "未选择".into());
            let thread_id = cfg
                .user_threads
                .get(user_id)
                .cloned()
                .unwrap_or_else(|| "尚未创建（下条消息自动新建）".into());
            let running = if let Some(rid) = app.wechat.active_run_for_user(user_id).await {
                format!("运行中（{rid}）")
            } else {
                "空闲".into()
            };
            Some(format!(
                "Nexus 微信通道状态\n• 项目：{project_name}\n• 权限：{}\n• 会话：{thread_id}\n• 任务：{running}",
                permission_label(cfg.permission)
            ))
        }
        "/project" | "/projects" => {
            let projects = list_open_projects(app).unwrap_or_default();
            if projects.is_empty() {
                return Some("当前 Nexus 中没有已打开的项目，请先在桌面端打开一个项目。".into());
            }
            if arg.is_empty() {
                let cfg = app.wechat.config.read().await.clone();
                let current_pid = cfg
                    .as_ref()
                    .and_then(|c| resolve_project_id(c, user_id, &projects));
                let mut lines = vec!["可用项目（发送 /project <编号或名称> 切换）：".to_string()];
                for (idx, p) in projects.iter().enumerate() {
                    let pid = p["id"].as_str().unwrap_or("");
                    let name = p["name"].as_str().unwrap_or(pid);
                    let mark = if current_pid.as_deref() == Some(pid) {
                        " ✓"
                    } else {
                        ""
                    };
                    lines.push(format!("{}. {name}{mark}", idx + 1));
                }
                return Some(lines.join("\n"));
            }
            if app.wechat.active_run_for_user(user_id).await.is_some() {
                return Some("当前会话有任务运行中，请先发送 /stop 或等待完成后再切换项目。".into());
            }
            let matched = match_project(&projects, arg);
            match matched {
                Ok((pid, name)) => {
                    if let Err(err) = set_user_project(app, user_id, pid).await {
                        Some(format!("切换项目失败：{err}"))
                    } else {
                        Some(format!("已切换至项目「{name}」，下一条消息将在此项目下开启新会话。"))
                    }
                }
                Err(msg) => Some(msg),
            }
        }
        _ => None,
    }
}

fn match_project(projects: &[Value], query: &str) -> std::result::Result<(String, String), String> {
    if let Ok(index) = query.parse::<usize>()
        && index >= 1
        && index <= projects.len()
    {
        let p = &projects[index - 1];
        let id = p["id"].as_str().unwrap_or("").to_string();
        let name = p["name"].as_str().unwrap_or(&id).to_string();
        return Ok((id, name));
    }
    let lowered = query.to_ascii_lowercase();
    if let Some(p) = projects.iter().find(|p| {
        p["id"].as_str().is_some_and(|id| id.eq_ignore_ascii_case(query))
            || p["name"]
                .as_str()
                .is_some_and(|name| name.eq_ignore_ascii_case(query))
    }) {
        let id = p["id"].as_str().unwrap_or("").to_string();
        let name = p["name"].as_str().unwrap_or(&id).to_string();
        return Ok((id, name));
    }
    let partial: Vec<&Value> = projects
        .iter()
        .filter(|p| {
            p["name"]
                .as_str()
                .is_some_and(|name| name.to_ascii_lowercase().contains(&lowered))
        })
        .collect();
    if partial.len() == 1 {
        let p = partial[0];
        let id = p["id"].as_str().unwrap_or("").to_string();
        let name = p["name"].as_str().unwrap_or(&id).to_string();
        return Ok((id, name));
    }
    if partial.len() > 1 {
        return Err(format!(
            "匹配到多个项目（{}），请发送 /project 查看编号后精确切换。",
            partial
                .iter()
                .filter_map(|p| p["name"].as_str())
                .collect::<Vec<_>>()
                .join("、")
        ));
    }
    Err(format!("未找到项目「{query}」，发送 /project 查看全部项目列表。"))
}

fn resolve_project_id(cfg: &ChannelConfig, user_id: &str, open_projects: &[Value]) -> Option<String> {
    let is_open = |id: &str| open_projects.iter().any(|p| p["id"].as_str() == Some(id));
    if let Some(pid) = cfg.user_projects.get(user_id)
        && is_open(pid)
    {
        return Some(pid.clone());
    }
    if let Some(pid) = cfg.default_project_id.as_deref()
        && is_open(pid)
    {
        return Some(pid.to_string());
    }
    open_projects
        .first()
        .and_then(|p| p["id"].as_str().map(ToString::to_string))
}

async fn reset_user_thread(app: &Workbench, user_id: &str) -> Result<()> {
    let _gate = app.wechat.io_gate.lock().await;
    let snapshot = {
        let mut guard = app.wechat.config.write().await;
        let Some(cfg) = guard.as_mut() else {
            return Ok(());
        };
        cfg.user_threads.remove(user_id);
        cfg.clone()
    };
    persist_config(app, &snapshot)
}

async fn set_user_project(app: &Workbench, user_id: &str, project_id: String) -> Result<()> {
    let _gate = app.wechat.io_gate.lock().await;
    let snapshot = {
        let mut guard = app.wechat.config.write().await;
        let Some(cfg) = guard.as_mut() else {
            return Ok(());
        };
        cfg.user_projects.insert(user_id.to_string(), project_id);
        cfg.user_threads.remove(user_id);
        cfg.clone()
    };
    persist_config(app, &snapshot)
}

async fn save_user_thread(app: &Workbench, user_id: &str, thread_id: String) -> Result<()> {
    let _gate = app.wechat.io_gate.lock().await;
    let snapshot = {
        let mut guard = app.wechat.config.write().await;
        let Some(cfg) = guard.as_mut() else {
            return Ok(());
        };
        cfg.user_threads.insert(user_id.to_string(), thread_id);
        cfg.clone()
    };
    persist_config(app, &snapshot)
}

async fn dispatch_prompt(
    app: Arc<Workbench>,
    client: IlinkClient,
    cancel: CancellationToken,
    user_id: String,
    prompt: String,
    media_items: Vec<InboundMediaItem>,
    inbound_ctx_token: Option<String>,
) {
    let cfg = match app.wechat.config.read().await.clone() {
        Some(cfg) => cfg,
        None => return,
    };
    let base_url = cfg.base_url.clone();
    let bot_token = cfg.bot_token.clone();

    if app.wechat.active_run_for_user(&user_id).await.is_some() {
        let _ = send_reply(
            &app,
            &client,
            &base_url,
            &bot_token,
            &user_id,
            "当前微信会话仍在执行上一条任务，请等待完成或发送 /stop 中止。",
            inbound_ctx_token.as_deref(),
            None,
        )
        .await;
        return;
    }

    let start_result = start_wechat_run(&app, &client, &cfg, &user_id, &prompt, &media_items).await;
    let (thread_id, run_id) = match start_result {
        Ok(pair) => pair,
        Err(err) => {
            let _ = send_reply(
                &app,
                &client,
                &base_url,
                &bot_token,
                &user_id,
                &format!("无法在 Nexus 启动任务：{err}"),
                inbound_ctx_token.as_deref(),
                None,
            )
            .await;
            return;
        }
    };

    app.wechat.register_active_run(&user_id, &run_id).await;
    let _ = save_user_thread(&app, &user_id, thread_id.clone()).await;

    // Best-effort typing indicator while Nexus is running.
    let typing_ticket = client
        .get_config(
            &base_url,
            &bot_token,
            &user_id,
            inbound_ctx_token.as_deref(),
        )
        .await
        .ok()
        .and_then(|resp| resp.typing_ticket)
        .filter(|s| !s.is_empty());
    if let Some(ticket) = typing_ticket.as_deref() {
        let _ = client
            .send_typing(&base_url, &bot_token, &user_id, ticket, TYPING_START)
            .await;
    }

    let mut notified_interactions: HashSet<String> = HashSet::new();
    let final_reply = loop {
        if cancel.is_cancelled() {
            break None;
        }
        match app.store.run(&run_id) {
            Ok(run) => {
                let status = run["status"].as_str().unwrap_or("running");
                if !matches!(status, "running" | "waiting") {
                    let reply = format_terminal_reply(&app, &run_id, status, &run);
                    break Some(reply);
                }
                // If waiting on a desktop approval/question, notify once in WeChat.
                if let Ok(interactions) = app.store.entities("interaction") {
                    for item in interactions {
                        if item["run_id"].as_str() == Some(run_id.as_str())
                            && item["status"].as_str() == Some("pending")
                            && let Some(iid) = item["id"].as_str()
                            && notified_interactions.insert(iid.to_string())
                        {
                            let summary = item["payload"]["summary"]
                                .as_str()
                                .unwrap_or("需要人工确认");
                            let latest_ctx = latest_context_token(&app, &user_id, &inbound_ctx_token).await;
                            let _ = send_reply(
                                &app,
                                &client,
                                &base_url,
                                &bot_token,
                                &user_id,
                                &format!("⏸ 任务等待确认：{summary}\n请在 Nexus 桌面端批准或回复后继续执行。"),
                                latest_ctx.as_deref(),
                                Some(&run_id),
                            )
                            .await;
                        }
                    }
                }
            }
            Err(err) => {
                break Some(format!("读取 Nexus 任务状态失败：{err}"));
            }
        }
        tokio::select! {
            _ = cancel.cancelled() => break None,
            _ = tokio::time::sleep(Duration::from_millis(400)) => {}
        }
    };

    if let Some(ticket) = typing_ticket.as_deref() {
        let _ = client
            .send_typing(&base_url, &bot_token, &user_id, ticket, TYPING_CANCEL)
            .await;
    }

    app.wechat.unregister_active_run(&user_id, &run_id).await;

    if let Some(reply_text) = final_reply {
        let latest_ctx = latest_context_token(&app, &user_id, &inbound_ctx_token).await;
        if let Err(err) = send_reply(
            &app,
            &client,
            &base_url,
            &bot_token,
            &user_id,
            &reply_text,
            latest_ctx.as_deref(),
            Some(&run_id),
        )
        .await
        {
            tracing::warn!(run_id = %run_id, error = %err, "failed to deliver WeChat reply");
        }
    }
}

fn prepare_inbound_image(idx: usize, raw: Vec<u8>) -> Result<(String, Vec<u8>)> {
    if raw.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Ok((format!("wechat-image-{idx}.png"), raw));
    }
    if raw.len() >= 3 && raw[0] == 0xff && raw[1] == 0xd8 && raw[2] == 0xff {
        return Ok((format!("wechat-image-{idx}.jpg"), raw));
    }
    let decoded = image::load_from_memory(&raw).context("无法识别微信图片格式")?;
    let mut png = std::io::Cursor::new(Vec::new());
    decoded
        .write_to(&mut png, image::ImageFormat::Png)
        .context("转换微信图片为 PNG 失败")?;
    Ok((format!("wechat-image-{idx}.png"), png.into_inner()))
}

fn sanitize_inbound_file_name(raw: Option<&str>, idx: usize) -> String {
    raw.and_then(|s| std::path::Path::new(s.trim()).file_name())
        .and_then(|n| n.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty() && *s != "." && *s != "..")
        .map(ToString::to_string)
        .unwrap_or_else(|| format!("wechat-file-{idx}.txt"))
}

async fn start_wechat_run(
    app: &Arc<Workbench>,
    client: &IlinkClient,
    cfg: &ChannelConfig,
    user_id: &str,
    prompt: &str,
    media_items: &[InboundMediaItem],
) -> Result<(String, String)> {
    ensure!(
        cfg.permission != Permission::FullAccess,
        "微信通道不支持完全访问权限"
    );
    let open_projects = list_open_projects(app)?;
    let workspace_id = resolve_project_id(cfg, user_id, &open_projects)
        .context("请先在 Nexus 桌面端打开并选择一个绑定项目")?;

    let existing_thread_id = cfg.user_threads.get(user_id).cloned().filter(|tid| {
        let Ok(Some(thread)) = app.store.entity("thread", tid) else {
            return false;
        };
        let deleted = app
            .store
            .entity("deleted_thread", tid)
            .ok()
            .flatten()
            .is_some();
        let remote = app
            .store
            .entity("nexus_destination", tid)
            .ok()
            .flatten()
            .is_some();
        !deleted
            && !remote
            && thread["archived"] != true
            && thread["workspace_id"].as_str() == Some(workspace_id.as_str())
    });

    let is_new_thread = existing_thread_id.is_none();
    let thread_id =
        existing_thread_id.clone().unwrap_or_else(|| format!("thread-{}", uuid::Uuid::new_v4()));

    ensure!(
        !app.store
            .active_runs()?
            .iter()
            .any(|r| r["thread_id"] == thread_id),
        "当前会话正在执行中，请等待完成"
    );

    let scope = Scope::resolve(app, &workspace_id, existing_thread_id.as_deref().unwrap_or(""))?;
    let fingerprint = project_roots::fingerprint(app, &workspace_id, &scope.root)?;

    let mut attachment_refs: Vec<Value> = Vec::new();
    let mut media_errors: Vec<String> = Vec::new();
    for (idx, item) in media_items.iter().take(crate::attachments::MAX_FILES).enumerate() {
        let downloaded = match client.download_and_decrypt_media(&cfg.cdn_base_url, item).await {
            Ok(bytes) => bytes,
            Err(err) => {
                media_errors.push(format!("第 {} 个附件下载失败：{err}", idx + 1));
                continue;
            }
        };
        let prepared = if item.is_image {
            prepare_inbound_image(idx + 1, downloaded)
        } else {
            Ok((sanitize_inbound_file_name(item.file_name.as_deref(), idx + 1), downloaded))
        };
        let (file_name, bytes) = match prepared {
            Ok(pair) => pair,
            Err(err) => {
                media_errors.push(format!("第 {} 个附件处理失败：{err}", idx + 1));
                continue;
            }
        };
        match crate::attachments::create(
            app,
            &scope,
            &json!({
                "files": [{
                    "name": file_name,
                    "data": B64_STD.encode(&bytes),
                }]
            }),
        )
        .await
        {
            Ok(created) => {
                if let Some(id) = created["attachments"]
                    .as_array()
                    .and_then(|a| a.first())
                    .and_then(|v| v["id"].as_str())
                {
                    attachment_refs.push(json!({"id": id}));
                }
            }
            Err(err) => {
                media_errors.push(format!("{file_name}：{err}"));
            }
        }
    }

    let trimmed_prompt = prompt.trim();
    if trimmed_prompt.is_empty() && attachment_refs.is_empty() {
        let reason = if media_errors.is_empty() {
            "未能读取微信附件".to_string()
        } else {
            media_errors.join("；")
        };
        anyhow::bail!("{reason}");
    }
    let effective_prompt = if trimmed_prompt.is_empty() {
        "请查看并分析我通过微信发送的图片或文件。".to_string()
    } else if media_errors.is_empty() {
        trimmed_prompt.to_string()
    } else {
        format!(
            "{trimmed_prompt}\n\n[系统提示：以下微信附件未能导入：{}]",
            media_errors.join("；")
        )
    };

    let mut req_json = json!({
        "thread_id": thread_id,
        "client_request_id": uuid::Uuid::new_v4().to_string(),
        "workspace_id": workspace_id,
        "expected_project_fingerprint": fingerprint,
        "execution_mode": "native",
        "permission_mode": cfg.permission,
        "full_access_approved": false,
        "prompt": effective_prompt,
    });
    if !attachment_refs.is_empty() {
        req_json["attachments"] = json!(attachment_refs);
    }
    let request: RunRequest = serde_json::from_value(req_json)?;

    let rid = app.start_run(request, None).await?;

    if is_new_thread
        && let Ok(Some(mut thread_record)) = app.store.entity("thread", &thread_id)
    {
        let snippet: String = trimmed_prompt.chars().take(24).collect();
        let title = if !snippet.is_empty() {
            format!("微信 · {snippet}")
        } else {
            "微信 · 图片/文件".to_string()
        };
        thread_record["title"] = json!(title);
        thread_record["pending_title"] = json!(false);
        thread_record["source"] = json!("wechat");
        let _ = app.store.put("thread", &thread_id, thread_record);
    }

    app.runtime.events.publish_domain("runs_changed", Some(&rid));
    app.runtime
        .events
        .publish_domain("threads_changed", Some(&thread_id));

    Ok((thread_id, rid))
}

fn format_terminal_reply(app: &Workbench, run_id: &str, status: &str, run: &Value) -> String {
    let raw_result = run["result"].as_str().unwrap_or("").trim().to_string();
    let body = if !raw_result.is_empty() {
        raw_result
    } else {
        extract_text_from_run_events(app, run_id)
    };

    match status {
        "completed" => {
            if body.is_empty() {
                "任务已完成（无文字输出）。".into()
            } else {
                body
            }
        }
        "cancelled" => {
            if body.is_empty() {
                "任务已中止。".into()
            } else {
                format!("任务已中止。\n\n{body}")
            }
        }
        "needs_attention" => {
            if body.is_empty() {
                "任务结束，但有未通过的检查或待核对项，请在 Nexus 桌面端查看详情。".into()
            } else {
                format!("{body}\n\n[提示：存在待核对项，可在 Nexus 桌面端查看详情]")
            }
        }
        "failed" | "paused" | "interrupted" => {
            if body.is_empty() {
                format!("任务未完成（状态：{status}），请在 Nexus 桌面端查看日志。")
            } else {
                format!("任务未完成（{status}）：\n{body}")
            }
        }
        _ => {
            if body.is_empty() {
                format!("任务已结束（状态：{status}）。")
            } else {
                body
            }
        }
    }
}

fn extract_text_from_run_events(app: &Workbench, run_id: &str) -> String {
    let Ok(events) = app.store.events(run_id, -1) else {
        return String::new();
    };
    let mut text = String::new();
    let mut last_non_empty = String::new();
    for ev in events {
        let payload = &ev["payload"];
        match payload["kind"].as_str() {
            Some("model_delta") => {
                if let Some(delta) = payload["text"].as_str() {
                    text.push_str(delta);
                }
            }
            Some("model_token") => {
                if let Some(full) = payload["text"].as_str() {
                    text = full.to_string();
                }
            }
            Some("agent_round_started" | "model_call_started" | "tool_call") => {
                if !text.trim().is_empty() {
                    last_non_empty = std::mem::take(&mut text);
                } else {
                    text.clear();
                }
            }
            _ => {}
        }
    }
    if !text.trim().is_empty() {
        text.trim().to_string()
    } else {
        last_non_empty.trim().to_string()
    }
}

async fn latest_context_token(
    app: &Workbench,
    user_id: &str,
    fallback: &Option<String>,
) -> Option<String> {
    app.wechat
        .config
        .read()
        .await
        .as_ref()
        .and_then(|c| c.context_tokens.get(user_id).cloned())
        .or_else(|| fallback.clone())
}

async fn send_reply(
    app: &Workbench,
    client: &IlinkClient,
    base_url: &str,
    bot_token: &str,
    to_user_id: &str,
    text: &str,
    context_token: Option<&str>,
    run_id: Option<&str>,
) -> Result<()> {
    let res = client
        .send_text_message(base_url, bot_token, to_user_id, text, context_token, run_id)
        .await;
    if res.is_ok() {
        app.wechat.mark_outbound().await;
    }
    res.map(|_| ())
}

impl Service {
    pub(super) async fn register_active_run(&self, user_id: &str, run_id: &str) {
        self.user_active_runs
            .lock()
            .await
            .insert(user_id.to_string(), run_id.to_string());
        self.wechat_runs.lock().await.insert(run_id.to_string());
    }

    pub(super) async fn unregister_active_run(&self, user_id: &str, run_id: &str) {
        let mut map = self.user_active_runs.lock().await;
        if map.get(user_id).map(String::as_str) == Some(run_id) {
            map.remove(user_id);
        }
        drop(map);
        self.wechat_runs.lock().await.remove(run_id);
    }

    pub(super) async fn active_run_for_user(&self, user_id: &str) -> Option<String> {
        self.user_active_runs.lock().await.get(user_id).cloned()
    }
}
