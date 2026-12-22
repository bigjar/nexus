//! Host-owned Antigravity CLI (`agy`) discovery, authentication status, model discovery,
//! and quota inspection service.
//!
//! Reuses the machine's unified Antigravity authentication layer (shared between the
//! desktop Antigravity App and `agy` CLI) without requiring a Gemini API key or touching
//! private credentials directly.

use crate::events::EventBus;
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};
use tokio::process::Command;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

const PROBE_TIMEOUT: Duration = Duration::from_secs(8);
const USAGE_TIMEOUT: Duration = Duration::from_secs(12);
const LOGIN_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const MODELS_CACHE_TTL: Duration = Duration::from_secs(300);

#[cfg(windows)]
pub const INSTALL_COMMAND: &str = "irm https://antigravity.google/cli/install.ps1 | iex";
#[cfg(not(windows))]
pub const INSTALL_COMMAND: &str = "curl -fsSL https://antigravity.google/cli/install.sh | bash";

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PendingLoginView {
    pub login_id: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

struct PendingLogin {
    login_id: String,
    status: String,
    error: Option<String>,
    cancel: CancellationToken,
}

impl PendingLogin {
    fn view(&self) -> PendingLoginView {
        PendingLoginView {
            login_id: self.login_id.clone(),
            status: self.status.clone(),
            error: self.error.clone(),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AntigravityStatus {
    pub installed: bool,
    pub binary_path: Option<String>,
    pub version: Option<String>,
    pub acp_supported: bool,
    pub signed_in: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account: Option<String>,
    pub install_command: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub pending_login: Option<PendingLoginView>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AntigravityModelSummary {
    pub id: String,
    pub display_name: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_reasoning_level: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub supported_reasoning_levels: Vec<String>,
    pub supports_images: bool,
}

#[derive(Default)]
pub struct Service {
    pending_login: Mutex<Option<PendingLogin>>,
    models_cache: Mutex<Option<(Instant, Vec<AntigravityModelSummary>)>>,
}

/// Resolve the local `agy` binary path using trusted host-controlled locations only.
pub fn resolve_agy_binary() -> Option<PathBuf> {
    if let Ok(explicit) = std::env::var("WORKBENCH_AGY_BIN") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            let path = PathBuf::from(trimmed);
            if path.is_file() {
                return Some(path);
            }
        }
    }

    #[cfg(windows)]
    let binary_name = "agy.exe";
    #[cfg(not(windows))]
    let binary_name = "agy";

    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            let candidate = dir.join(binary_name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    #[cfg(not(windows))]
    {
        if let Ok(home) = std::env::var("HOME") {
            let local_bin = PathBuf::from(home).join(".local/bin/agy");
            if local_bin.is_file() {
                return Some(local_bin);
            }
        }
        for fixed in ["/opt/homebrew/bin/agy", "/usr/local/bin/agy"] {
            let candidate = PathBuf::from(fixed);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    #[cfg(windows)]
    {
        if let Ok(local_app_data) = std::env::var("LOCALAPPDATA") {
            let candidate = PathBuf::from(local_app_data).join("agy\\bin\\agy.exe");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }

    None
}

async fn run_cli_capture(
    bin: &Path,
    args: &[&str],
    timeout: Duration,
) -> Result<(bool, String, String)> {
    let mut cmd = Command::new(bin);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let output = tokio::time::timeout(timeout, cmd.output())
        .await
        .map_err(|_| anyhow::anyhow!("执行 `agy {}` 超时", args.join(" ")))??;
    let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    Ok((output.status.success(), stdout, stderr))
}

/// Normalize Antigravity thought level names (e.g. "Extra", "High", "None") into Workbench
/// reasoning effort identifiers (`none`, `low`, `medium`, `high`, `xhigh`, `max`).
pub fn normalize_thought_level(raw: &str) -> Option<String> {
    let lowered = raw.trim().to_ascii_lowercase();
    match lowered.as_str() {
        "none" | "off" => Some("none".into()),
        "minimal" => Some("minimal".into()),
        "low" => Some("low".into()),
        "medium" | "med" => Some("medium".into()),
        "high" => Some("high".into()),
        "extra" | "xhigh" | "extra_high" | "extra-high" => Some("xhigh".into()),
        "max" => Some("max".into()),
        _ => None,
    }
}

/// Map Workbench reasoning effort back to Antigravity ACP `thought_level` value.
pub fn effort_to_acp_thought_level(effort: &str) -> &'static str {
    match effort.trim().to_ascii_lowercase().as_str() {
        "none" => "none",
        "minimal" | "low" => "low",
        "medium" => "medium",
        "high" => "high",
        "xhigh" => "xhigh",
        "max" | "ultra" | "persistent" => "max",
        _ => "medium",
    }
}

/// Parse text/JSON output of `agy models` as a fallback when ACP session options are unavailable.
pub fn parse_cli_models_output(raw: &str) -> Vec<AntigravityModelSummary> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    if let Ok(parsed) = serde_json::from_str::<Value>(trimmed) {
        let items = parsed
            .as_array()
            .or_else(|| parsed["models"].as_array())
            .or_else(|| parsed["data"].as_array());
        if let Some(items) = items {
            let mut out = Vec::new();
            let mut seen = std::collections::HashSet::new();
            for item in items {
                let id = item["id"]
                    .as_str()
                    .or_else(|| item["slug"].as_str())
                    .or_else(|| item["value"].as_str())
                    .or_else(|| item["name"].as_str())
                    .or_else(|| item.as_str())
                    .map(str::trim)
                    .unwrap_or("");
                if id.is_empty()
                    || id.len() > 200
                    || id.chars().any(char::is_control)
                    || id.contains("::")
                    || !seen.insert(id.to_string())
                {
                    continue;
                }
                let display_name = item["display_name"]
                    .as_str()
                    .or_else(|| item["name"].as_str())
                    .or_else(|| item["label"].as_str())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or(id)
                    .to_string();
                let description = item["description"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                out.push(AntigravityModelSummary {
                    id: id.to_string(),
                    display_name,
                    description,
                    context_window: item["context_window"].as_u64(),
                    default_reasoning_level: item["default_reasoning_level"]
                        .as_str()
                        .and_then(normalize_thought_level),
                    supported_reasoning_levels: item["supported_reasoning_levels"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|v| v.as_str().and_then(normalize_thought_level))
                        .collect(),
                    supports_images: true,
                });
            }
            if !out.is_empty() {
                return out;
            }
        }
    }

    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for line in trimmed.lines() {
        let cleaned = line
            .trim()
            .trim_start_matches(['*', '-', '•', '▸', '>', ' '])
            .trim();
        if cleaned.is_empty() {
            continue;
        }
        let lower = cleaned.to_ascii_lowercase();
        if lower.starts_with("available models")
            || lower.starts_with("fetching ")
            || lower.starts_with("usage:")
            || lower.starts_with("model ") && lower.contains("description")
            || cleaned.chars().all(|c| matches!(c, '-' | '=' | '─' | ' '))
        {
            continue;
        }
        // Take first column if tabular (`slug   Display Name`) or whole label if space-separated model name.
        let (id, desc) = if let Some((left, right)) = cleaned.split_once("  ") {
            let l = left.trim();
            let r = right.trim();
            (l, (!r.is_empty()).then(|| r.to_string()))
        } else if let Some((left, right)) = cleaned.split_once('\t') {
            let l = left.trim();
            let r = right.trim();
            (l, (!r.is_empty()).then(|| r.to_string()))
        } else {
            (cleaned, None)
        };
        if id.is_empty()
            || id.len() > 200
            || id.chars().any(char::is_control)
            || id.contains("::")
            || !seen.insert(id.to_string())
        {
            continue;
        }
        out.push(AntigravityModelSummary {
            id: id.to_string(),
            display_name: id.to_string(),
            description: desc,
            context_window: None,
            default_reasoning_level: None,
            supported_reasoning_levels: vec![
                "low".into(),
                "medium".into(),
                "high".into(),
                "xhigh".into(),
            ],
            supports_images: true,
        });
    }
    out
}

impl Service {
    pub fn new() -> Self {
        Self::default()
    }

    pub async fn status(&self) -> AntigravityStatus {
        let pending_login = self
            .pending_login
            .lock()
            .await
            .as_ref()
            .map(PendingLogin::view);
        let Some(bin) = resolve_agy_binary() else {
            return AntigravityStatus {
                installed: false,
                binary_path: None,
                version: None,
                acp_supported: false,
                signed_in: false,
                account: None,
                install_command: INSTALL_COMMAND.into(),
                error: None,
                pending_login,
            };
        };

        let binary_path = Some(bin.to_string_lossy().into_owned());
        let (version, version_err) = match run_cli_capture(&bin, &["--version"], PROBE_TIMEOUT)
            .await
        {
            Ok((true, stdout, stderr)) => {
                let text = if !stdout.is_empty() { stdout } else { stderr };
                let first_line = text
                    .lines()
                    .next()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                (first_line, None)
            }
            Ok((false, _, stderr)) => (
                None,
                Some(if stderr.is_empty() {
                    "无法读取 agy 版本".into()
                } else {
                    stderr
                }),
            ),
            Err(err) => (None, Some(err.to_string())),
        };

        let acp_supported = matches!(
            run_cli_capture(&bin, &["acp", "--help"], PROBE_TIMEOUT).await,
            Ok((true, _, _))
        );

        let (signed_in, account, auth_err) =
            match run_cli_capture(&bin, &["login", "--status"], PROBE_TIMEOUT).await {
                Ok((ok, stdout, _)) => {
                    let acct = if ok {
                        stdout
                            .lines()
                            .next()
                            .map(str::trim)
                            .and_then(|line| {
                                line.strip_prefix("Signed in as ")
                                    .unwrap_or(line)
                                    .trim_end_matches('.')
                                    .trim()
                                    .to_string()
                                    .into()
                            })
                            .filter(|s: &String| !s.is_empty())
                    } else {
                        None
                    };
                    (ok, acct, None)
                }
                Err(err) => (false, None, Some(err.to_string())),
            };

        AntigravityStatus {
            installed: true,
            binary_path,
            version,
            acp_supported,
            signed_in,
            account,
            install_command: INSTALL_COMMAND.into(),
            error: version_err.or(auth_err),
            pending_login,
        }
    }

    pub async fn start_login(&self, app: std::sync::Arc<crate::Workbench>) -> Result<PendingLoginView> {
        let bin = resolve_agy_binary()
            .ok_or_else(|| anyhow::anyhow!("未检测到本机 agy CLI，请先安装 Antigravity CLI"))?;
        {
            let guard = self.pending_login.lock().await;
            if let Some(active) = guard.as_ref()
                && active.status == "pending"
            {
                return Ok(active.view());
            }
        }

        let login_id = crate::types::id("agy-login");
        let cancel = CancellationToken::new();
        let entry = PendingLogin {
            login_id: login_id.clone(),
            status: "pending".into(),
            error: None,
            cancel: cancel.clone(),
        };
        let view = entry.view();
        *self.pending_login.lock().await = Some(entry);
        app.runtime
            .events
            .publish_domain("antigravity_auth_changed", Some(&login_id));

        let mut child = Command::new(&bin)
            .arg("login")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|err| anyhow::anyhow!("启动 `agy login` 失败：{err}"))?;
        let stderr_pipe = child.stderr.take();

        let app_bg = app.clone();
        let login_id_bg = login_id.clone();
        tokio::spawn(async move {
            let outcome = tokio::select! {
                _ = cancel.cancelled() => {
                    let _ = child.start_kill();
                    let _ = child.wait().await;
                    Err("已取消登录".to_string())
                }
                res = tokio::time::timeout(LOGIN_TIMEOUT, child.wait()) => {
                    match res {
                        Ok(Ok(status)) if status.success() => Ok(()),
                        Ok(Ok(status)) => {
                            let mut err_buf = String::new();
                            if let Some(mut pipe) = stderr_pipe {
                                use tokio::io::AsyncReadExt;
                                let _ = pipe.read_to_string(&mut err_buf).await;
                            }
                            let err = err_buf.trim().to_string();
                            Err(if err.is_empty() {
                                format!("agy login 退出异常（{status}）")
                            } else {
                                err
                            })
                        }
                        Ok(Err(err)) => Err(format!("等待 agy login 失败：{err}")),
                        Err(_) => {
                            let _ = child.start_kill();
                            let _ = child.wait().await;
                            Err("Antigravity 登录超时（10 分钟）".into())
                        }
                    }
                }
            };
            {
                let mut guard = app_bg.antigravity_auth.pending_login.lock().await;
                if guard.as_ref().is_some_and(|p| p.login_id == login_id_bg) {
                    match outcome {
                        Ok(()) => {
                            *guard = None;
                        }
                        Err(err) => {
                            if let Some(p) = guard.as_mut() {
                                p.status = "failed".into();
                                p.error = Some(err);
                            }
                        }
                    }
                }
            }
            app_bg
                .runtime
                .events
                .publish_domain("antigravity_auth_changed", Some(&login_id_bg));
        });

        Ok(view)
    }

    pub async fn clear_pending_if_signed_in(&self, signed_in: bool) {
        if signed_in {
            let mut guard = self.pending_login.lock().await;
            if guard.as_ref().is_some_and(|p| p.status == "pending") {
                *guard = None;
            }
        }
    }

    pub async fn cancel_login(&self, events: &EventBus) -> bool {
        let active = self.pending_login.lock().await.take();
        if let Some(login) = active {
            login.cancel.cancel();
            events.publish_domain("antigravity_auth_changed", Some(&login.login_id));
            return true;
        }
        false
    }

    pub async fn list_models(
        &self,
        cwd: &Path,
        force_refresh: bool,
    ) -> Result<Vec<AntigravityModelSummary>> {
        if !force_refresh
            && let Some((cached_at, models)) = self.models_cache.lock().await.as_ref()
            && cached_at.elapsed() < MODELS_CACHE_TTL
        {
            return Ok(models.clone());
        }

        let bin = resolve_agy_binary()
            .ok_or_else(|| anyhow::anyhow!("未检测到本机 agy CLI，请先安装 Antigravity CLI"))?;

        let mut models = match crate::runtime::antigravity_acp::probe_models(&bin, cwd).await {
            Ok(list) if !list.is_empty() => list,
            _ => Vec::new(),
        };

        if models.is_empty() {
            let (ok, stdout, stderr) = run_cli_capture(&bin, &["models"], PROBE_TIMEOUT).await?;
            ensure!(
                ok,
                "获取 Antigravity 模型列表失败：{}",
                if stderr.is_empty() {
                    "请先确认已完成 Antigravity 登录"
                } else {
                    &stderr
                }
            );
            models = parse_cli_models_output(&stdout);
        }

        ensure!(
            !models.is_empty(),
            "未能从 Antigravity CLI 解析到可用模型，请确认本机已完成登录"
        );

        *self.models_cache.lock().await = Some((Instant::now(), models.clone()));
        Ok(models)
    }

    pub async fn usage(&self) -> Value {
        let Some(bin) = resolve_agy_binary() else {
            return json!({
                "available": false,
                "error": "未检测到本机 agy CLI"
            });
        };
        match run_cli_capture(&bin, &["usage", "--json"], USAGE_TIMEOUT).await {
            Ok((true, stdout, _)) => match serde_json::from_str::<Value>(&stdout) {
                Ok(parsed) => json!({
                    "available": true,
                    "data": parsed,
                }),
                Err(_) => json!({
                    "available": !stdout.is_empty(),
                    "text": stdout,
                }),
            },
            Ok((false, _, stderr)) => json!({
                "available": false,
                "error": if stderr.is_empty() { "无法读取 Antigravity 额度" } else { &stderr }
            }),
            Err(err) => json!({
                "available": false,
                "error": err.to_string(),
            }),
        }
    }

    pub async fn test_connection(&self, model: &str, cwd: &Path) -> Result<Value> {
        let bin = resolve_agy_binary()
            .ok_or_else(|| anyhow::anyhow!("未检测到本机 agy CLI，请先安装 Antigravity CLI"))?;
        let started = Instant::now();
        let probe = crate::runtime::antigravity_acp::probe_connection(&bin, cwd, model).await;
        let latency_ms = started.elapsed().as_millis() as u64;
        match probe {
            Ok(server_name) => Ok(json!({
                "ok": true,
                "status": 200,
                "latency_ms": latency_ms,
                "endpoint": "antigravity-acp",
                "message": format!("{} 连接成功（{} ms）", server_name, latency_ms),
            })),
            Err(err) => Ok(json!({
                "ok": false,
                "status": 0,
                "latency_ms": latency_ms,
                "endpoint": "antigravity-acp",
                "message": format!("连接失败：{err}"),
            })),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_acp_thought_levels_both_ways() {
        assert_eq!(normalize_thought_level("Extra").as_deref(), Some("xhigh"));
        assert_eq!(normalize_thought_level("High").as_deref(), Some("high"));
        assert_eq!(normalize_thought_level("None").as_deref(), Some("none"));
        assert_eq!(normalize_thought_level("Max").as_deref(), Some("max"));
        assert_eq!(effort_to_acp_thought_level("xhigh"), "xhigh");
        assert_eq!(effort_to_acp_thought_level("max"), "max");
        assert_eq!(effort_to_acp_thought_level("low"), "low");
    }

    #[test]
    fn parses_json_and_text_cli_models_output() {
        let json_out = r#"{"models":[{"id":"gemini-4-neon","display_name":"Gemini 4 Neon","supported_reasoning_levels":["Low","Medium","High","Extra"]}]}"#;
        let parsed = parse_cli_models_output(json_out);
        assert_eq!(parsed.len(), 1);
        assert_eq!(parsed[0].id, "gemini-4-neon");
        assert_eq!(
            parsed[0].supported_reasoning_levels,
            vec!["low", "medium", "high", "xhigh"]
        );

        let text_out = "Available models:\n  Gemini 4 Neon  Flagship reasoning model\n  Gemini 4 Carbon\n";
        let parsed_text = parse_cli_models_output(text_out);
        assert_eq!(parsed_text.len(), 2);
        assert_eq!(parsed_text[0].id, "Gemini 4 Neon");
        assert_eq!(
            parsed_text[0].description.as_deref(),
            Some("Flagship reasoning model")
        );
        assert_eq!(parsed_text[1].id, "Gemini 4 Carbon");
    }
}
