//! Personal WeChat Bot (iLink / ClawBot) channel integration for Nexus.
//!
//! Architecture mirrors `nexus_tasks`: outbound-only HTTPS requests (no inbound
//! HTTP listener, no public IP required), local credential storage in
//! `data/wechat-channel.json` with `0600` permissions, explicit project and
//! permission scoping (`ReadOnly` or `WorkspaceWrite`, never `FullAccess`),
//! plus an optional built-in `wechat_send_message` agent tool and run
//! completion notifications.

mod crypto;
mod ilink;
mod listener;

use crate::{
    Workbench,
    runtime::RunContext,
    types::Permission,
};
use anyhow::{Context, Result, bail, ensure};
use ilink::{
    DEFAULT_BASE_URL, DEFAULT_BOT_TYPE, DEFAULT_CDN_BASE_URL, IlinkClient, MAX_MEDIA_BYTES,
    validate_base_url, validate_cdn_base_url,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{
        Arc, Weak,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::{Mutex, Notify, RwLock};
use tokio_util::sync::CancellationToken;

const CONFIG_FILE_NAME: &str = "wechat-channel.json";
const MAX_CONFIG_BYTES: u64 = 128 * 1024;
const ACTIVE_LOGIN_TTL: Duration = Duration::from_secs(5 * 60);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum ListenerState {
    #[default]
    Stopped,
    Connecting,
    Connected,
    SessionExpired,
    Error,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub(super) struct ChannelConfig {
    #[serde(default = "default_base_url")]
    pub base_url: String,
    #[serde(default = "default_cdn_base_url")]
    pub cdn_base_url: String,
    pub bot_token: String,
    pub account_id: String,
    #[serde(default)]
    pub owner_user_id: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
    #[serde(default)]
    pub default_project_id: Option<String>,
    #[serde(default = "default_permission")]
    pub permission: Permission,
    #[serde(default)]
    pub notify_on_complete: bool,
    #[serde(default = "default_true")]
    pub allow_agent_send: bool,
    #[serde(default)]
    pub require_tool_approval: bool,
    #[serde(default)]
    pub get_updates_buf: String,
    #[serde(default)]
    pub context_tokens: HashMap<String, String>,
    #[serde(default)]
    pub user_threads: HashMap<String, String>,
    #[serde(default)]
    pub user_projects: HashMap<String, String>,
}

fn default_base_url() -> String {
    DEFAULT_BASE_URL.to_string()
}

fn default_cdn_base_url() -> String {
    DEFAULT_CDN_BASE_URL.to_string()
}

fn default_true() -> bool {
    true
}

fn default_permission() -> Permission {
    Permission::WorkspaceWrite
}

struct PendingLogin {
    session_id: String,
    qrcode: String,
    qrcode_url: String,
    started_at: Instant,
    cancel: CancellationToken,
    verify_notify: Notify,
    state: Mutex<PendingLoginState>,
}

struct PendingLoginState {
    status: String,
    message: String,
    error: Option<String>,
    current_base_url: String,
    cdn_base_url: String,
    pending_verify_code: Option<String>,
    verify_code_rejected: bool,
}

impl PendingLogin {
    async fn view(&self) -> Value {
        let state = self.state.lock().await;
        json!({
            "session_id": self.session_id,
            "status": state.status,
            "qrcode_url": self.qrcode_url,
            "message": state.message,
            "error": state.error,
            "verify_code_rejected": state.verify_code_rejected,
        })
    }
}

#[derive(Default)]
pub(crate) struct Service {
    pub(super) client: IlinkClient,
    pub(super) config: RwLock<Option<ChannelConfig>>,
    listener_cancel: Mutex<Option<CancellationToken>>,
    listener_state: RwLock<ListenerState>,
    last_error: RwLock<Option<String>>,
    last_inbound_at: RwLock<Option<String>>,
    last_outbound_at: RwLock<Option<String>>,
    pending_login: Mutex<Option<Arc<PendingLogin>>>,
    pub(super) user_active_runs: Mutex<HashMap<String, String>>,
    pub(super) wechat_runs: Mutex<HashSet<String>>,
    pub(super) io_gate: Mutex<()>,
    tool_available_flag: AtomicBool,
    require_tool_approval_flag: AtomicBool,
    notify_on_complete_flag: AtomicBool,
}

impl Service {
    fn sync_flags(&self, cfg: Option<&ChannelConfig>) {
        match cfg {
            Some(c) if !c.bot_token.trim().is_empty() && !c.owner_user_id.trim().is_empty() => {
                self.tool_available_flag
                    .store(c.allow_agent_send, Ordering::Relaxed);
                self.require_tool_approval_flag
                    .store(c.require_tool_approval, Ordering::Relaxed);
                self.notify_on_complete_flag
                    .store(c.notify_on_complete, Ordering::Relaxed);
            }
            _ => {
                self.tool_available_flag.store(false, Ordering::Relaxed);
                self.require_tool_approval_flag
                    .store(false, Ordering::Relaxed);
                self.notify_on_complete_flag.store(false, Ordering::Relaxed);
            }
        }
    }

    pub(super) async fn set_listener_state(&self, state: ListenerState, error: Option<String>) {
        *self.listener_state.write().await = state;
        *self.last_error.write().await = error;
    }

    pub(super) async fn mark_inbound(&self) {
        *self.last_inbound_at.write().await = Some(crate::types::now());
    }

    pub(super) async fn mark_outbound(&self) {
        *self.last_outbound_at.write().await = Some(crate::types::now());
    }
}

fn config_path(app: &Workbench) -> PathBuf {
    app.data.join(CONFIG_FILE_NAME)
}

pub(super) fn persist_config(app: &Workbench, cfg: &ChannelConfig) -> Result<()> {
    let path = config_path(app);
    let tmp = path.with_extension("json.tmp");
    let bytes = serde_json::to_vec_pretty(cfg)?;
    std::fs::write(&tmp, &bytes).context("写入微信通道临时配置失败")?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
    }
    std::fs::rename(&tmp, &path).context("保存微信通道配置失败")?;
    Ok(())
}

fn remove_config_file(app: &Workbench) -> Result<()> {
    let path = config_path(app);
    if path.exists() {
        std::fs::remove_file(&path).context("删除微信通道配置失败")?;
    }
    Ok(())
}

pub(super) fn permission_label(permission: Permission) -> &'static str {
    match permission {
        Permission::ReadOnly => "只读",
        Permission::WorkspaceWrite => "工作区写入",
        Permission::FullAccess => "完全访问",
    }
}

pub(super) fn list_open_projects(app: &Workbench) -> Result<Vec<Value>> {
    let mut projects: Vec<Value> = app
        .store
        .entities("project")?
        .into_iter()
        .filter(|p| p["closed"] != true && p["projectless"] != true)
        .map(|p| {
            json!({
                "id": p["id"],
                "name": p["name"],
                "path": p["path"],
            })
        })
        .collect();
    projects.sort_by(|a, b| {
        a["name"]
            .as_str()
            .unwrap_or("")
            .cmp(b["name"].as_str().unwrap_or(""))
    });
    Ok(projects)
}

pub fn tool_available(app: &Workbench) -> bool {
    app.wechat.tool_available_flag.load(Ordering::Relaxed)
}

pub fn requires_tool_approval(app: &Workbench) -> bool {
    app.wechat.require_tool_approval_flag.load(Ordering::Relaxed)
}

pub fn tool_schema() -> Value {
    json!({
        "name": "wechat_send_message",
        "description": "通过已绑定的个人微信 Bot（iLink）通道向用户本人发送文本、图片或文件。仅在用户明确要求发微信通知、汇报结果或把图片/文件发到微信时调用；长文本自动分段发送，files 中的图片（png/jpg/jpeg/webp/gif）以图片消息发送，其他项目文件以文件附件发送（单文件上限 20 MB，每次最多 5 个）。",
        "parameters": {
            "type": "object",
            "properties": {
                "message": {
                    "type": "string",
                    "maxLength": 8000,
                    "description": "发送到个人微信的文本内容（与 files 至少填一项）"
                },
                "title": {
                    "type": "string",
                    "maxLength": 120,
                    "description": "可选消息标题，会显示在正文首行"
                },
                "files": {
                    "type": "array",
                    "maxItems": 5,
                    "items": {
                        "type": "string",
                        "minLength": 1,
                        "maxLength": 1024
                    },
                    "description": "可选，需要通过微信发送的项目内图片或文件路径（相对路径或已授权项目目录内的绝对路径）"
                }
            },
            "additionalProperties": false
        }
    })
}

fn is_image_extension(path: &std::path::Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .is_some_and(|ext| matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "webp" | "gif"))
}

fn read_regular_media_file(path: &std::path::Path) -> Result<(String, Vec<u8>)> {
    let meta = std::fs::symlink_metadata(path).with_context(|| format!("文件不存在：{}", path.display()))?;
    ensure!(meta.is_file(), "只能发送普通文件：{}", path.display());
    ensure!(
        meta.len() > 0 && meta.len() <= MAX_MEDIA_BYTES as u64,
        "文件大小必须在 1 字节至 {} MB 之间：{}",
        MAX_MEDIA_BYTES / (1024 * 1024),
        path.display()
    );
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| anyhow::anyhow!("文件名无效"))?
        .to_string();
    let bytes = std::fs::read(path).with_context(|| format!("读取文件失败：{}", path.display()))?;
    ensure!(
        !bytes.is_empty() && bytes.len() <= MAX_MEDIA_BYTES,
        "文件大小超出限制"
    );
    Ok((file_name, bytes))
}

pub async fn send_from_tool(ctx: Arc<RunContext>, args: Value) -> Result<Value> {
    let message = args["message"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let title = args["title"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let file_paths: Vec<String> = args["files"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()))
        .map(ToString::to_string)
        .collect();
    ensure!(
        message.is_some() || title.is_some() || !file_paths.is_empty(),
        "message、title 和 files 不能全部为空"
    );
    ensure!(file_paths.len() <= 5, "单次最多发送 5 个图片或文件");

    let body = match (title, message) {
        (Some(t), Some(m)) => Some(format!("{t}\n\n{m}")),
        (Some(t), None) => Some(t.to_string()),
        (None, Some(m)) => Some(m.to_string()),
        (None, None) => None,
    };

    // Resolve and read all files within authorized workspace boundaries before touching the network.
    let mut prepared_files = Vec::with_capacity(file_paths.len());
    for raw in &file_paths {
        let abs = crate::workspace::project_roots::tool_path(&ctx, raw)?;
        let (file_name, bytes) = read_regular_media_file(&abs)?;
        let is_image = is_image_extension(&abs);
        prepared_files.push((raw.clone(), file_name, is_image, bytes));
    }

    let (base_url, cdn_base_url, bot_token, to_user_id, context_token) = {
        let guard = ctx.app.wechat.config.read().await;
        let cfg = guard
            .as_ref()
            .ok_or_else(|| anyhow::anyhow!("个人微信 Bot 通道尚未绑定"))?;
        ensure!(cfg.allow_agent_send, "已在设置中关闭智能体主动发送微信消息");
        ensure!(
            !cfg.owner_user_id.trim().is_empty(),
            "尚未获取微信用户标识，请先在微信中向 Bot 发送一条消息"
        );
        (
            cfg.base_url.clone(),
            cfg.cdn_base_url.clone(),
            cfg.bot_token.clone(),
            cfg.owner_user_id.clone(),
            cfg.context_tokens.get(&cfg.owner_user_id).cloned(),
        )
    };

    let mut all_ids = Vec::new();
    let mut sent_text_chunks = 0usize;
    if let Some(text) = body.as_deref() {
        let ids = ctx
            .app
            .wechat
            .client
            .send_text_message(
                &base_url,
                &bot_token,
                &to_user_id,
                text,
                context_token.as_deref(),
                Some(&ctx.rid),
            )
            .await?;
        sent_text_chunks = ids.len();
        all_ids.extend(ids);
        ctx.app.wechat.mark_outbound().await;
    }

    let mut sent_files = Vec::with_capacity(prepared_files.len());
    for (raw_path, file_name, is_image, bytes) in prepared_files {
        let size = bytes.len();
        let msg_id = if is_image {
            ctx.app
                .wechat
                .client
                .send_image_bytes(
                    &base_url,
                    &cdn_base_url,
                    &bot_token,
                    &to_user_id,
                    &bytes,
                    context_token.as_deref(),
                    Some(&ctx.rid),
                )
                .await?
        } else {
            ctx.app
                .wechat
                .client
                .send_file_bytes(
                    &base_url,
                    &cdn_base_url,
                    &bot_token,
                    &to_user_id,
                    &file_name,
                    &bytes,
                    context_token.as_deref(),
                    Some(&ctx.rid),
                )
                .await?
        };
        ctx.app.wechat.mark_outbound().await;
        all_ids.push(msg_id.clone());
        sent_files.push(json!({
            "path": raw_path,
            "name": file_name,
            "kind": if is_image { "image" } else { "file" },
            "size": size,
            "message_id": msg_id,
        }));
    }

    Ok(json!({
        "ok": true,
        "sent": true,
        "chunks": sent_text_chunks,
        "files_sent": sent_files.len(),
        "sent_files": sent_files,
        "message_ids": all_ids,
        "to_user_id": to_user_id,
        "used_context_token": context_token.is_some(),
    }))
}

/// Non-blocking hook called when any Nexus run finishes.
/// Sends a concise WeChat summary if `notify_on_complete` is enabled and the
/// run did not originate from the WeChat listener itself.
pub fn notify_run_finished(ctx: &Arc<RunContext>, status: &str, text: &str) {
    if !ctx.app.wechat.notify_on_complete_flag.load(Ordering::Relaxed) || ctx.agent_id.is_some() {
        return;
    }
    let app = ctx.app.clone();
    let rid = ctx.rid.clone();
    let thread_id = ctx.request.thread_id.clone();
    let workspace_id = ctx.request.workspace_id.clone();
    let status = status.to_string();
    let text = text.to_string();

    tokio::spawn(async move {
        if app.wechat.wechat_runs.lock().await.contains(&rid) {
            return;
        }
        let (base_url, bot_token, to_user_id, context_token) = {
            let guard = app.wechat.config.read().await;
            let Some(cfg) = guard.as_ref() else {
                return;
            };
            if !cfg.notify_on_complete || cfg.owner_user_id.trim().is_empty() {
                return;
            }
            (
                cfg.base_url.clone(),
                cfg.bot_token.clone(),
                cfg.owner_user_id.clone(),
                cfg.context_tokens.get(&cfg.owner_user_id).cloned(),
            )
        };
        let project_name = app
            .store
            .entity("project", &workspace_id)
            .ok()
            .flatten()
            .and_then(|p| p["name"].as_str().map(ToString::to_string))
            .unwrap_or_else(|| workspace_id.clone());
        let thread_title = app
            .store
            .entity("thread", &thread_id)
            .ok()
            .flatten()
            .and_then(|t| t["title"].as_str().map(ToString::to_string))
            .unwrap_or_else(|| "聊天任务".to_string());
        let status_label = match status.as_str() {
            "completed" => "任务已完成",
            "needs_attention" => "任务需关注",
            "failed" => "任务失败",
            "cancelled" => "任务已中止",
            "paused" => "任务已暂停",
            _ => "任务已结束",
        };
        let clean = text.trim();
        let snippet: String = clean.chars().take(600).collect();
        let body = if snippet.is_empty() {
            format!("[Nexus {status_label}]\n项目：{project_name}\n会话：{thread_title}")
        } else if clean.chars().count() > 600 {
            format!(
                "[Nexus {status_label}]\n项目：{project_name}\n会话：{thread_title}\n\n{snippet}…"
            )
        } else {
            format!("[Nexus {status_label}]\n项目：{project_name}\n会话：{thread_title}\n\n{snippet}")
        };
        match app
            .wechat
            .client
            .send_text_message(
                &base_url,
                &bot_token,
                &to_user_id,
                &body,
                context_token.as_deref(),
                Some(&rid),
            )
            .await
        {
            Ok(_) => app.wechat.mark_outbound().await,
            Err(err) => {
                tracing::warn!(run_id = %rid, error = %err, "failed to send WeChat completion notification");
            }
        }
    });
}

async fn stop_listener(app: &Workbench, notify_remote: bool) {
    if let Some(cancel) = app.wechat.listener_cancel.lock().await.take() {
        cancel.cancel();
    }
    if notify_remote
        && let Some((base_url, token)) = app
            .wechat
            .config
            .read()
            .await
            .as_ref()
            .map(|c| (c.base_url.clone(), c.bot_token.clone()))
    {
        let _ = app.wechat.client.notify_stop(&base_url, &token).await;
    }
    app.wechat
        .set_listener_state(ListenerState::Stopped, None)
        .await;
}

async fn start_listener_if_enabled(app: &Arc<Workbench>) {
    stop_listener(app, false).await;
    let should_run = app
        .wechat
        .config
        .read()
        .await
        .as_ref()
        .is_some_and(|c| c.enabled && !c.bot_token.trim().is_empty());
    if !should_run {
        return;
    }
    let cancel = CancellationToken::new();
    *app.wechat.listener_cancel.lock().await = Some(cancel.clone());
    let weak = Arc::downgrade(app);
    let client = app.wechat.client.clone();
    tokio::spawn(listener::run_loop(weak, client, cancel));
}

pub async fn restore(app: &Arc<Workbench>) -> Result<()> {
    let file = config_path(app);
    if app.public_origin.is_some() || !file.exists() {
        return Ok(());
    }
    let meta = std::fs::symlink_metadata(&file)?;
    ensure!(
        meta.is_file() && meta.len() <= MAX_CONFIG_BYTES,
        "微信通道配置文件无效"
    );
    let mut cfg: ChannelConfig = serde_json::from_slice(&std::fs::read(&file)?)?;
    cfg.base_url = validate_base_url(&cfg.base_url)?;
    cfg.cdn_base_url = validate_cdn_base_url(&cfg.cdn_base_url)?;
    if cfg.permission == Permission::FullAccess {
        cfg.permission = Permission::WorkspaceWrite;
    }
    app.wechat.sync_flags(Some(&cfg));
    *app.wechat.config.write().await = Some(cfg);
    start_listener_if_enabled(app).await;
    Ok(())
}

pub async fn shutdown(app: &Workbench) {
    if let Some(login) = app.wechat.pending_login.lock().await.take() {
        login.cancel.cancel();
    }
    stop_listener(app, true).await;
    app.wechat.sync_flags(None);
}

async fn build_view(app: &Workbench) -> Result<Value> {
    let projects = list_open_projects(app)?;
    let cfg = app.wechat.config.read().await.clone();
    let listener_state = *app.wechat.listener_state.read().await;
    let error = app.wechat.last_error.read().await.clone();
    let last_inbound_at = app.wechat.last_inbound_at.read().await.clone();
    let last_outbound_at = app.wechat.last_outbound_at.read().await.clone();

    let login_view = {
        let mut guard = app.wechat.pending_login.lock().await;
        if let Some(login) = guard.as_ref() {
            if login.started_at.elapsed() > ACTIVE_LOGIN_TTL {
                login.cancel.cancel();
                *guard = None;
                Value::Null
            } else {
                login.view().await
            }
        } else {
            Value::Null
        }
    };

    if let Some(cfg) = cfg {
        let has_context_token = cfg
            .context_tokens
            .get(&cfg.owner_user_id)
            .is_some_and(|s| !s.trim().is_empty());
        let active_thread_id = cfg.user_threads.get(&cfg.owner_user_id).cloned();
        let active_project_id = cfg
            .user_projects
            .get(&cfg.owner_user_id)
            .cloned()
            .or_else(|| cfg.default_project_id.clone());
        Ok(json!({
            "connected": true,
            "account_id": cfg.account_id,
            "owner_user_id": cfg.owner_user_id,
            "base_url": cfg.base_url,
            "enabled": cfg.enabled,
            "default_project_id": cfg.default_project_id,
            "active_project_id": active_project_id,
            "permission": cfg.permission,
            "notify_on_complete": cfg.notify_on_complete,
            "allow_agent_send": cfg.allow_agent_send,
            "require_tool_approval": cfg.require_tool_approval,
            "has_context_token": has_context_token,
            "listener_state": listener_state,
            "error": error,
            "last_inbound_at": last_inbound_at,
            "last_outbound_at": last_outbound_at,
            "active_thread_id": active_thread_id,
            "projects": projects,
            "login": login_view,
        }))
    } else {
        Ok(json!({
            "connected": false,
            "base_url": DEFAULT_BASE_URL,
            "enabled": false,
            "permission": Permission::WorkspaceWrite,
            "notify_on_complete": false,
            "allow_agent_send": true,
            "require_tool_approval": false,
            "has_context_token": false,
            "listener_state": ListenerState::Stopped,
            "error": error,
            "projects": projects,
            "login": login_view,
        }))
    }
}

pub async fn settings(app: Arc<Workbench>, body: Value) -> Result<Value> {
    let action = body["action"].as_str().unwrap_or("");
    match action {
        "" => build_view(&app).await,
        "start_login" => {
            let base_url = validate_base_url(body["base_url"].as_str().unwrap_or(""))?;
            let cdn_base_url = validate_cdn_base_url(body["cdn_base_url"].as_str().unwrap_or(""))?;
            let local_tokens: Vec<String> = app
                .wechat
                .config
                .read()
                .await
                .as_ref()
                .map(|c| c.bot_token.trim().to_string())
                .filter(|s| !s.is_empty())
                .into_iter()
                .collect();
            let qr = app
                .wechat
                .client
                .fetch_qr_code(&base_url, DEFAULT_BOT_TYPE, &local_tokens)
                .await?;
            let login = Arc::new(PendingLogin {
                session_id: uuid::Uuid::new_v4().to_string(),
                qrcode: qr.qrcode,
                qrcode_url: qr.qrcode_img_content,
                started_at: Instant::now(),
                cancel: CancellationToken::new(),
                verify_notify: Notify::new(),
                state: Mutex::new(PendingLoginState {
                    status: "wait".into(),
                    message: "请使用手机微信扫描二维码完成绑定".into(),
                    error: None,
                    current_base_url: base_url,
                    cdn_base_url,
                    pending_verify_code: None,
                    verify_code_rejected: false,
                }),
            });
            {
                let mut guard = app.wechat.pending_login.lock().await;
                if let Some(prev) = guard.replace(login.clone()) {
                    prev.cancel.cancel();
                }
            }
            tokio::spawn(poll_login_loop(Arc::downgrade(&app), login));
            build_view(&app).await
        }
        "submit_verify_code" => {
            let session_id = body["session_id"].as_str().unwrap_or("").trim();
            let code = body["verify_code"].as_str().unwrap_or("").trim();
            ensure!(!code.is_empty() && code.len() <= 32, "请输入手机微信显示的验证码");
            let login = app
                .wechat
                .pending_login
                .lock()
                .await
                .clone()
                .ok_or_else(|| anyhow::anyhow!("当前没有进行中的微信扫码会话"))?;
            ensure!(
                session_id.is_empty() || login.session_id == session_id,
                "扫码会话已变化，请重新扫码"
            );
            {
                let mut state = login.state.lock().await;
                state.pending_verify_code = Some(code.to_string());
                state.verify_code_rejected = false;
                state.message = "正在提交验证码…".into();
            }
            login.verify_notify.notify_one();
            build_view(&app).await
        }
        "cancel_login" => {
            if let Some(login) = app.wechat.pending_login.lock().await.take() {
                login.cancel.cancel();
            }
            build_view(&app).await
        }
        "configure" => {
            let mut restart_listener = false;
            {
                let _gate = app.wechat.io_gate.lock().await;
                let mut guard = app.wechat.config.write().await;
                let cfg = guard
                    .as_mut()
                    .ok_or_else(|| anyhow::anyhow!("请先扫码绑定个人微信"))?;

                if let Some(enabled) = body["enabled"].as_bool()
                    && cfg.enabled != enabled
                {
                    cfg.enabled = enabled;
                    restart_listener = true;
                }
                if let Some(raw_pid) = body.get("default_project_id") {
                    if raw_pid.is_null() || raw_pid.as_str().is_some_and(|s| s.trim().is_empty()) {
                        cfg.default_project_id = None;
                    } else if let Some(pid) = raw_pid.as_str().map(str::trim) {
                        let projects = list_open_projects(&app)?;
                        ensure!(
                            projects.iter().any(|p| p["id"].as_str() == Some(pid)),
                            "所选项目不存在或已关闭"
                        );
                        cfg.default_project_id = Some(pid.to_string());
                        if !cfg.owner_user_id.is_empty() {
                            cfg.user_projects
                                .insert(cfg.owner_user_id.clone(), pid.to_string());
                            cfg.user_threads.remove(&cfg.owner_user_id);
                        }
                    }
                }
                if let Some(perm_val) = body.get("permission").filter(|v| !v.is_null()) {
                    let perm: Permission = serde_json::from_value(perm_val.clone())
                        .context("权限模式无效")?;
                    ensure!(
                        perm != Permission::FullAccess,
                        "微信通道不支持完全访问权限，请选择只读或工作区写入"
                    );
                    cfg.permission = perm;
                }
                if let Some(notify) = body["notify_on_complete"].as_bool() {
                    cfg.notify_on_complete = notify;
                }
                if let Some(allow_send) = body["allow_agent_send"].as_bool() {
                    cfg.allow_agent_send = allow_send;
                }
                if let Some(require_approval) = body["require_tool_approval"].as_bool() {
                    cfg.require_tool_approval = require_approval;
                }
                app.wechat.sync_flags(Some(cfg));
                persist_config(&app, cfg)?;
            }
            if restart_listener {
                start_listener_if_enabled(&app).await;
            }
            build_view(&app).await
        }
        "reset_thread" => {
            let _gate = app.wechat.io_gate.lock().await;
            let mut guard = app.wechat.config.write().await;
            if let Some(cfg) = guard.as_mut() {
                cfg.user_threads.clear();
                persist_config(&app, cfg)?;
            }
            drop(guard);
            build_view(&app).await
        }
        "test_send" => {
            let text = body["message"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or("来自 Nexus 的测试消息：个人微信 Bot 通道连接正常。");
            let (base_url, bot_token, to_user_id, context_token) = {
                let guard = app.wechat.config.read().await;
                let cfg = guard
                    .as_ref()
                    .ok_or_else(|| anyhow::anyhow!("请先扫码绑定个人微信"))?;
                ensure!(
                    !cfg.owner_user_id.trim().is_empty(),
                    "尚未获取微信用户标识，请先在微信中向 Bot 发送一条消息"
                );
                (
                    cfg.base_url.clone(),
                    cfg.bot_token.clone(),
                    cfg.owner_user_id.clone(),
                    cfg.context_tokens.get(&cfg.owner_user_id).cloned(),
                )
            };
            app.wechat
                .client
                .send_text_message(
                    &base_url,
                    &bot_token,
                    &to_user_id,
                    text,
                    context_token.as_deref(),
                    None,
                )
                .await?;
            app.wechat.mark_outbound().await;
            let mut view = build_view(&app).await?;
            view["test_sent"] = json!(true);
            Ok(view)
        }
        "disconnect" => {
            if let Some(login) = app.wechat.pending_login.lock().await.take() {
                login.cancel.cancel();
            }
            stop_listener(&app, true).await;
            {
                let _gate = app.wechat.io_gate.lock().await;
                *app.wechat.config.write().await = None;
                app.wechat.sync_flags(None);
                remove_config_file(&app)?;
            }
            *app.wechat.last_inbound_at.write().await = None;
            *app.wechat.last_outbound_at.write().await = None;
            build_view(&app).await
        }
        _ => bail!("不支持的微信通道操作"),
    }
}

async fn poll_login_loop(app: Weak<Workbench>, login: Arc<PendingLogin>) {
    loop {
        if login.cancel.is_cancelled() {
            return;
        }
        if login.started_at.elapsed() >= ACTIVE_LOGIN_TTL {
            let mut state = login.state.lock().await;
            state.status = "expired".into();
            state.message = "二维码已过期，请点击刷新二维码".into();
            return;
        }
        let Some(strong) = app.upgrade() else {
            return;
        };
        let (poll_base_url, verify_code) = {
            let state = login.state.lock().await;
            (state.current_base_url.clone(), state.pending_verify_code.clone())
        };
        let poll = tokio::select! {
            _ = login.cancel.cancelled() => return,
            res = strong.wechat.client.poll_qr_status(&poll_base_url, &login.qrcode, verify_code.as_deref()) => res,
        };
        match poll {
            Ok(resp) => match resp.status.as_str() {
                "wait" => {
                    let mut state = login.state.lock().await;
                    state.status = "wait".into();
                    state.message = "请使用手机微信扫描二维码完成绑定".into();
                    state.error = None;
                }
                "scaned" => {
                    let mut state = login.state.lock().await;
                    state.pending_verify_code = None;
                    state.verify_code_rejected = false;
                    state.status = "scaned".into();
                    state.message = "已扫码，请在手机微信上点击确认连接".into();
                    state.error = None;
                }
                "scaned_but_redirect" => {
                    if let Some(host) = resp.redirect_host.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                        let candidate = if host.starts_with("http://") || host.starts_with("https://") {
                            host.to_string()
                        } else {
                            format!("https://{host}")
                        };
                        if let Ok(valid) = validate_base_url(&candidate) {
                            let mut state = login.state.lock().await;
                            state.current_base_url = valid;
                            state.status = "scaned".into();
                            state.message = "已扫码，正在切换至所属接入节点…".into();
                        }
                    }
                }
                "need_verifycode" => {
                    {
                        let mut state = login.state.lock().await;
                        let was_submitted = state.pending_verify_code.take().is_some();
                        state.status = "need_verifycode".into();
                        state.verify_code_rejected = was_submitted;
                        state.message = if was_submitted {
                            "输入的数字不匹配，请重新输入手机微信上显示的验证码".into()
                        } else {
                            "请输入手机微信上显示的配对数字以继续连接".into()
                        };
                    }
                    // Wait until user submits a verify code or cancels/expires.
                    let remaining = ACTIVE_LOGIN_TTL.saturating_sub(login.started_at.elapsed());
                    tokio::select! {
                        _ = login.cancel.cancelled() => return,
                        _ = login.verify_notify.notified() => continue,
                        _ = tokio::time::sleep(remaining) => continue,
                    }
                }
                "verify_code_blocked" => {
                    let mut state = login.state.lock().await;
                    state.pending_verify_code = None;
                    state.status = "verify_code_blocked".into();
                    state.message = "多次输入验证码错误，请刷新二维码重试".into();
                    return;
                }
                "expired" => {
                    let mut state = login.state.lock().await;
                    state.status = "expired".into();
                    state.message = "二维码已过期，请点击刷新二维码".into();
                    return;
                }
                "binded_redirect" => {
                    let has_local = strong.wechat.config.read().await.is_some();
                    let mut state = login.state.lock().await;
                    state.status = if has_local {
                        "confirmed".into()
                    } else {
                        "binded_redirect".into()
                    };
                    state.message = if has_local {
                        "已连接过此 Nexus，无需重复绑定".into()
                    } else {
                        "该微信 Bot 已绑定其他实例，请先在微信端解绑或刷新重试".into()
                    };
                    if has_local {
                        drop(state);
                        clear_pending_if_same(&strong, &login.session_id).await;
                    }
                    return;
                }
                "confirmed" => {
                    let Some(bot_token) = resp
                        .bot_token
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToString::to_string)
                    else {
                        let mut state = login.state.lock().await;
                        state.status = "failed".into();
                        state.error = Some("登录确认成功但服务端未返回 bot_token".into());
                        return;
                    };
                    let Some(account_id) = resp
                        .ilink_bot_id
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToString::to_string)
                    else {
                        let mut state = login.state.lock().await;
                        state.status = "failed".into();
                        state.error = Some("登录确认成功但服务端未返回 ilink_bot_id".into());
                        return;
                    };
                    let final_base_url = resp
                        .baseurl
                        .as_deref()
                        .and_then(|u| validate_base_url(u).ok())
                        .unwrap_or_else(|| poll_base_url.clone());
                    let owner_user_id = resp
                        .ilink_user_id
                        .as_deref()
                        .map(str::trim)
                        .unwrap_or("")
                        .to_string();

                    let default_project_id = list_open_projects(&strong)
                        .ok()
                        .and_then(|ps| {
                            ps.first()
                                .and_then(|p| p["id"].as_str().map(ToString::to_string))
                        });

                    let save_res = {
                        let cdn_base_url = login.state.lock().await.cdn_base_url.clone();
                        let _gate = strong.wechat.io_gate.lock().await;
                        let mut guard = strong.wechat.config.write().await;
                        let prev = guard.take();
                        let mut next = ChannelConfig {
                            base_url: final_base_url,
                            cdn_base_url: if cdn_base_url != DEFAULT_CDN_BASE_URL {
                                cdn_base_url
                            } else {
                                prev.as_ref()
                                    .map(|p| p.cdn_base_url.clone())
                                    .filter(|s| !s.trim().is_empty())
                                    .unwrap_or_else(default_cdn_base_url)
                            },
                            bot_token,
                            account_id,
                            owner_user_id: if !owner_user_id.is_empty() {
                                owner_user_id
                            } else {
                                prev.as_ref()
                                    .map(|p| p.owner_user_id.clone())
                                    .unwrap_or_default()
                            },
                            enabled: prev.as_ref().map(|p| p.enabled).unwrap_or(true),
                            default_project_id: prev
                                .as_ref()
                                .and_then(|p| p.default_project_id.clone())
                                .or(default_project_id),
                            permission: prev
                                .as_ref()
                                .map(|p| p.permission)
                                .filter(|&p| p != Permission::FullAccess)
                                .unwrap_or(Permission::WorkspaceWrite),
                            notify_on_complete: prev
                                .as_ref()
                                .map(|p| p.notify_on_complete)
                                .unwrap_or(false),
                            allow_agent_send: prev
                                .as_ref()
                                .map(|p| p.allow_agent_send)
                                .unwrap_or(true),
                            require_tool_approval: prev
                                .as_ref()
                                .map(|p| p.require_tool_approval)
                                .unwrap_or(false),
                            get_updates_buf: String::new(),
                            context_tokens: prev
                                .as_ref()
                                .map(|p| p.context_tokens.clone())
                                .unwrap_or_default(),
                            user_threads: prev
                                .as_ref()
                                .map(|p| p.user_threads.clone())
                                .unwrap_or_default(),
                            user_projects: prev
                                .as_ref()
                                .map(|p| p.user_projects.clone())
                                .unwrap_or_default(),
                        };
                        if next.permission == Permission::FullAccess {
                            next.permission = Permission::WorkspaceWrite;
                        }
                        let persisted = persist_config(&strong, &next);
                        if persisted.is_ok() {
                            strong.wechat.sync_flags(Some(&next));
                            *guard = Some(next);
                        }
                        persisted
                    };

                    if let Err(err) = save_res {
                        let mut state = login.state.lock().await;
                        state.status = "failed".into();
                        state.error = Some(format!("保存微信通道配置失败：{err}"));
                        return;
                    }

                    start_listener_if_enabled(&strong).await;
                    clear_pending_if_same(&strong, &login.session_id).await;
                    return;
                }
                other => {
                    tracing::debug!(status = %other, "unhandled WeChat QR status");
                }
            },
            Err(err) => {
                let mut state = login.state.lock().await;
                state.error = Some(err.to_string());
            }
        }

        tokio::select! {
            _ = login.cancel.cancelled() => return,
            _ = tokio::time::sleep(Duration::from_secs(1)) => {}
        }
    }
}

async fn clear_pending_if_same(app: &Workbench, session_id: &str) {
    let mut guard = app.wechat.pending_login.lock().await;
    if guard.as_ref().is_some_and(|l| l.session_id == session_id) {
        *guard = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{
        Json, Router,
        body::Bytes,
        extract::{Query, State},
        http::{HeaderMap, HeaderValue, StatusCode},
        routing::{get, post},
    };
    use base64::{Engine as _, engine::general_purpose::STANDARD as B64_STD};

    #[derive(Default)]
    struct MediaServerState {
        uploaded: Mutex<HashMap<String, Vec<u8>>>,
        sent_messages: Mutex<Vec<Value>>,
    }

    #[tokio::test]
    async fn wechat_media_upload_encrypt_and_download_decrypt_roundtrip() -> Result<()> {
        let state = Arc::new(MediaServerState::default());
        let app = Router::new()
            .route(
                "/ilink/bot/getuploadurl",
                post(|Json(body): Json<Value>| async move {
                    let fk = body["filekey"].as_str().unwrap_or("fk").to_string();
                    Json(json!({
                        "ret": 0,
                        "upload_param": format!("up-{fk}"),
                    }))
                }),
            )
            .route(
                "/c2c/upload",
                post(
                    |State(s): State<Arc<MediaServerState>>,
                     Query(q): Query<HashMap<String, String>>,
                     body: Bytes| async move {
                        let fk = q.get("filekey").cloned().unwrap_or_default();
                        let dl_param = format!("dl-{fk}");
                        s.uploaded
                            .lock()
                            .await
                            .insert(dl_param.clone(), body.to_vec());
                        let mut headers = HeaderMap::new();
                        headers.insert(
                            "x-encrypted-param",
                            HeaderValue::from_str(&dl_param).unwrap(),
                        );
                        (StatusCode::OK, headers, Bytes::new())
                    },
                ),
            )
            .route(
                "/c2c/download",
                get(
                    |State(s): State<Arc<MediaServerState>>,
                     Query(q): Query<HashMap<String, String>>| async move {
                        let key = q.get("encrypted_query_param").cloned().unwrap_or_default();
                        match s.uploaded.lock().await.get(&key).cloned() {
                            Some(bytes) => (StatusCode::OK, Bytes::from(bytes)),
                            None => (StatusCode::NOT_FOUND, Bytes::new()),
                        }
                    },
                ),
            )
            .route(
                "/ilink/bot/sendmessage",
                post(
                    |State(s): State<Arc<MediaServerState>>, Json(body): Json<Value>| async move {
                        s.sent_messages.lock().await.push(body);
                        Json(json!({"ret": 0, "message_id": 424242u64}))
                    },
                ),
            )
            .with_state(state.clone());

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        let base_url = format!("http://{addr}");
        let cdn_url = format!("http://{addr}/c2c");

        let client = IlinkClient::new();
        // Minimal valid 1x1 PNG
        let mut png_buf = std::io::Cursor::new(Vec::new());
        image::RgbaImage::from_pixel(1, 1, image::Rgba([255, 0, 0, 255]))
            .write_to(&mut png_buf, image::ImageFormat::Png)?;
        let png_bytes = png_buf.into_inner();
        let doc_bytes = b"Hello Nexus WeChat file content!\nLine 2.".to_vec();

        client
            .send_image_bytes(
                &base_url,
                &cdn_url,
                "tok-1",
                "user-1",
                &png_bytes,
                Some("ctx-1"),
                Some("run-1"),
            )
            .await?;
        client
            .send_file_bytes(
                &base_url,
                &cdn_url,
                "tok-1",
                "user-1",
                "report.txt",
                &doc_bytes,
                Some("ctx-1"),
                Some("run-1"),
            )
            .await?;

        let sent = state.sent_messages.lock().await.clone();
        assert_eq!(sent.len(), 2);

        // Verify sent image item and decrypt via download_and_decrypt_media.
        let img_item = &sent[0]["msg"]["item_list"][0];
        assert_eq!(img_item["type"], ilink::MESSAGE_ITEM_IMAGE);
        let img_media = ilink::InboundMediaItem {
            is_image: true,
            file_name: None,
            encrypt_query_param: img_item["image_item"]["media"]["encrypt_query_param"]
                .as_str()
                .map(ToString::to_string),
            full_url: None,
            aes_key_raw: None,
            aes_key_b64: img_item["image_item"]["media"]["aes_key"]
                .as_str()
                .map(ToString::to_string),
        };
        let decrypted_png = client.download_and_decrypt_media(&cdn_url, &img_media).await?;
        assert_eq!(decrypted_png, png_bytes);

        // Verify sent file item and decrypt via download_and_decrypt_media.
        let file_item = &sent[1]["msg"]["item_list"][0];
        assert_eq!(file_item["type"], ilink::MESSAGE_ITEM_FILE);
        assert_eq!(file_item["file_item"]["file_name"], "report.txt");
        assert_eq!(file_item["file_item"]["len"], doc_bytes.len().to_string());
        let file_media = ilink::InboundMediaItem {
            is_image: false,
            file_name: Some("report.txt".into()),
            encrypt_query_param: file_item["file_item"]["media"]["encrypt_query_param"]
                .as_str()
                .map(ToString::to_string),
            full_url: None,
            aes_key_raw: None,
            aes_key_b64: file_item["file_item"]["media"]["aes_key"]
                .as_str()
                .map(ToString::to_string),
        };
        let decrypted_doc = client.download_and_decrypt_media(&cdn_url, &file_media).await?;
        assert_eq!(decrypted_doc, doc_bytes);

        // Verify raw-16-byte image aes_key encoding (common for inbound WeChat photos).
        let raw_key = [0x11u8; 16];
        let encrypted_raw = crypto::aes128_ecb_encrypt_pkcs7(&png_bytes, &raw_key);
        state
            .uploaded
            .lock()
            .await
            .insert("dl-inbound-photo".into(), encrypted_raw);
        let inbound_raw_media = ilink::InboundMediaItem {
            is_image: true,
            file_name: None,
            encrypt_query_param: Some("dl-inbound-photo".into()),
            full_url: None,
            aes_key_raw: None,
            aes_key_b64: Some(B64_STD.encode(raw_key)),
        };
        let decrypted_inbound = client
            .download_and_decrypt_media(&cdn_url, &inbound_raw_media)
            .await?;
        assert_eq!(decrypted_inbound, png_bytes);
        Ok(())
    }
}
