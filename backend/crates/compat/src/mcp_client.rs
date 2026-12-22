//! Standalone MCP client (Streamable HTTP + stdio) built on standard `rmcp` + custom `HttpClient` + `tokio::process`.
use crate::http_types::{
    AuthKeyringBackendKind, HttpClient, HttpHeader, HttpRequestParams, OAuthCredentialsStoreMode,
};
use anyhow::{Result, ensure};
use futures::future::BoxFuture;
use rmcp::model::{
    CallToolResult, InitializeRequestParams, ListToolsResult, PaginatedRequestParams,
    ProtocolVersion, ReadResourceRequestParams, ReadResourceResult,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{Mutex, mpsc, oneshot};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum McpProtocolMode {
    #[default]
    Legacy,
    Draft,
    V20260728,
}

impl McpProtocolMode {
    pub fn preferred_protocol_version(self) -> ProtocolVersion {
        ProtocolVersion::LATEST
    }
}

#[derive(Clone, Debug)]
pub enum StreamableHttpBearerToken {
    Static(String),
    ProvidedByHttpClient,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum StreamableHttpRedirectMode {
    #[default]
    AgentPluginV1,
    None,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum McpOAuthRefreshMode {
    #[default]
    Legacy,
    Coordinated,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ElicitationAction {
    Accept,
    Decline,
    Cancel,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ElicitationResponse {
    pub action: ElicitationAction,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<Value>,
    #[serde(rename = "_meta", default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<Value>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[non_exhaustive]
pub enum Elicitation {
    Mcp(Value),
    OpenAiForm {
        message: String,
        requested_schema: Value,
    },
    OpenAiElicitationForm {
        message: String,
        requested_schema: Value,
    },
}

pub type SendElicitation =
    Box<dyn Fn(Value, Elicitation) -> BoxFuture<'static, Result<ElicitationResponse>> + Send + Sync>;

#[derive(Clone, Debug)]
pub struct LocalStdioServerLauncher {
    pub root: PathBuf,
}

impl LocalStdioServerLauncher {
    pub fn new(root: PathBuf) -> Self {
        Self { root }
    }
}

enum Transport {
    Http {
        url: String,
        http: Arc<dyn HttpClient>,
        session_id: Mutex<Option<String>>,
        bearer: Option<String>,
        protocol_version: Mutex<String>,
        elicitation: Arc<Mutex<Option<SendElicitation>>>,
    },
    Stdio {
        child: Mutex<Option<Child>>,
        child_pid: Option<u32>,
        writer_tx: Mutex<Option<mpsc::Sender<Vec<u8>>>>,
        pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value>>>>>,
        elicitation: Arc<Mutex<Option<SendElicitation>>>,
    },
}

pub struct RmcpClient {
    transport: Transport,
    seq: AtomicU64,
}

impl RmcpClient {
    #[allow(clippy::too_many_arguments)]
    pub async fn new_streamable_http_client_with_protocol_mode_and_redirect_mode(
        _server_name: &str,
        url: &str,
        bearer: Option<StreamableHttpBearerToken>,
        _http_headers: Option<HashMap<String, String>>,
        _env_http_headers: Option<HashMap<String, String>>,
        _store_dir: Option<PathBuf>,
        _store_mode: OAuthCredentialsStoreMode,
        _keyring: AuthKeyringBackendKind,
        http: Arc<dyn HttpClient>,
        _timeout: Option<Duration>,
        _protocol_mode: McpProtocolMode,
        _redirect_mode: StreamableHttpRedirectMode,
        _refresh_mode: McpOAuthRefreshMode,
    ) -> Result<Self> {
        let token = match bearer {
            Some(StreamableHttpBearerToken::Static(t)) => Some(t),
            _ => None,
        };
        Ok(Self {
            transport: Transport::Http {
                url: url.to_owned(),
                http,
                session_id: Mutex::new(None),
                bearer: token,
                protocol_version: Mutex::new(ProtocolVersion::LATEST.to_string()),
                elicitation: Arc::new(Mutex::new(None)),
            },
            seq: AtomicU64::new(1),
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn new_stdio_client_with_protocol_mode(
        program: OsString,
        args: Vec<OsString>,
        env: Option<HashMap<String, String>>,
        _env_vars: &[String],
        cwd: Option<PathBuf>,
        launcher: Arc<LocalStdioServerLauncher>,
        _protocol_mode: McpProtocolMode,
    ) -> Result<Self> {
        let mut cmd = Command::new(&program);
        cmd.args(&args);
        cmd.stdin(std::process::Stdio::piped());
        cmd.stdout(std::process::Stdio::piped());
        cmd.stderr(std::process::Stdio::null());
        cmd.kill_on_drop(true);
        if let Some(dir) = cwd.as_deref().or(Some(launcher.root.as_path())) {
            cmd.current_dir(dir);
        }
        if let Some(vars) = env {
            cmd.env_clear();
            for (k, v) in vars {
                cmd.env(k, v);
            }
        }
        #[cfg(unix)]
        unsafe {
            cmd.pre_exec(|| {
                libc::setpgid(0, 0);
                Ok(())
            });
        }
        let mut child = cmd.spawn()?;
        let child_pid = child.id();
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| anyhow::anyhow!("MCP stdio stdin unavailable"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| anyhow::anyhow!("MCP stdio stdout unavailable"))?;

        let (writer_tx, mut writer_rx) = mpsc::channel::<Vec<u8>>(64);
        tokio::spawn(async move {
            while let Some(bytes) = writer_rx.recv().await {
                if stdin.write_all(&bytes).await.is_err() {
                    break;
                }
                let _ = stdin.flush().await;
            }
        });

        let pending: Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value>>>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let elicitation: Arc<Mutex<Option<SendElicitation>>> = Arc::new(Mutex::new(None));

        let pending_reader = pending.clone();
        let elicitation_reader = elicitation.clone();
        let writer_for_reader = writer_tx.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout).lines();
            while let Ok(Some(line)) = reader.next_line().await {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let Ok(val) = serde_json::from_str::<Value>(trimmed) else {
                    continue;
                };
                if let Some(method) = val.get("method").and_then(Value::as_str) {
                    if method == "elicitation/create"
                        && let Some(id) = val.get("id").cloned()
                    {
                        let params = val.get("params").cloned().unwrap_or(Value::Null);
                        let response = {
                            let guard = elicitation_reader.lock().await;
                            if let Some(cb) = guard.as_ref() {
                                let fut = cb(id.clone(), Elicitation::Mcp(params));
                                drop(guard);
                                fut.await.unwrap_or(ElicitationResponse {
                                    action: ElicitationAction::Cancel,
                                    content: None,
                                    meta: None,
                                })
                            } else {
                                ElicitationResponse {
                                    action: ElicitationAction::Cancel,
                                    content: None,
                                    meta: None,
                                }
                            }
                        };
                        let reply = json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": response,
                        });
                        if let Ok(mut bytes) = serde_json::to_vec(&reply) {
                            bytes.push(b'\n');
                            let _ = writer_for_reader.send(bytes).await;
                        }
                    }
                    continue;
                }
                if let Some(id) = val.get("id").and_then(Value::as_u64)
                    && let Some(tx) = pending_reader.lock().await.remove(&id)
                {
                    if let Some(err) = val.get("error") {
                        let _ = tx.send(Err(anyhow::anyhow!("MCP RPC error: {err}")));
                    } else {
                        let _ = tx.send(Ok(val.get("result").cloned().unwrap_or(Value::Null)));
                    }
                }
            }
            for (_, tx) in pending_reader.lock().await.drain() {
                let _ = tx.send(Err(anyhow::anyhow!("MCP stdio server exited")));
            }
        });

        Ok(Self {
            transport: Transport::Stdio {
                child: Mutex::new(Some(child)),
                child_pid,
                writer_tx: Mutex::new(Some(writer_tx)),
                pending,
                elicitation,
            },
            seq: AtomicU64::new(1),
        })
    }

    async fn rpc_call(
        &self,
        method: &str,
        params: Value,
        timeout: Option<Duration>,
    ) -> Result<Value> {
        let id = self.seq.fetch_add(1, Ordering::SeqCst);
        let payload = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        match &self.transport {
            Transport::Http {
                url,
                http,
                session_id,
                bearer,
                protocol_version,
                ..
            } => {
                let mut headers = vec![
                    HttpHeader {
                        name: "content-type".into(),
                        value: "application/json".into(),
                        value_env_var: None,
                    },
                    HttpHeader {
                        name: "accept".into(),
                        value: "application/json, text/event-stream".into(),
                        value_env_var: None,
                    },
                ];
                let ver = protocol_version.lock().await.clone();
                if !ver.is_empty() {
                    headers.push(HttpHeader {
                        name: "mcp-protocol-version".into(),
                        value: ver,
                        value_env_var: None,
                    });
                }
                if let Some(sid) = session_id.lock().await.clone() {
                    headers.push(HttpHeader {
                        name: "mcp-session-id".into(),
                        value: sid,
                        value_env_var: None,
                    });
                }
                if let Some(tok) = bearer {
                    headers.push(HttpHeader {
                        name: "authorization".into(),
                        value: format!("Bearer {tok}"),
                        value_env_var: None,
                    });
                }
                let (resp, body_stream) = http
                    .http_request_stream(HttpRequestParams {
                        method: "POST".into(),
                        url: url.clone(),
                        headers,
                        body: Some(crate::http_types::HttpRequestBody(serde_json::to_vec(&payload)?)),
                        timeout_ms: timeout.map(|d| d.as_millis() as u64),
                    })
                    .await?;
                for h in &resp.headers {
                    if h.name.eq_ignore_ascii_case("mcp-session-id") && !h.value.is_empty() {
                        *session_id.lock().await = Some(h.value.clone());
                    }
                }
                let content_type = resp
                    .headers
                    .iter()
                    .find(|h| h.name.eq_ignore_ascii_case("content-type"))
                    .map(|h| h.value.clone())
                    .unwrap_or_default();
                let raw = body_stream.collect_bytes().await?;
                ensure!(
                    (200..300).contains(&resp.status),
                    "MCP HTTP status {}: {}",
                    resp.status,
                    String::from_utf8_lossy(&raw).chars().take(240).collect::<String>()
                );
                let msg = if content_type.contains("text/event-stream") {
                    parse_sse_rpc_response(&raw, id)?
                } else {
                    serde_json::from_slice::<Value>(&raw)?
                };
                if let Some(err) = msg.get("error") {
                    anyhow::bail!("MCP error: {err}");
                }
                Ok(msg.get("result").cloned().unwrap_or(Value::Null))
            }
            Transport::Stdio {
                writer_tx, pending, ..
            } => {
                let (tx, rx) = oneshot::channel();
                pending.lock().await.insert(id, tx);
                let mut bytes = serde_json::to_vec(&payload)?;
                bytes.push(b'\n');
                let sender = writer_tx
                    .lock()
                    .await
                    .clone()
                    .ok_or_else(|| anyhow::anyhow!("MCP stdio 已关闭"))?;
                sender
                    .send(bytes)
                    .await
                    .map_err(|_| anyhow::anyhow!("MCP stdio 写入失败"))?;
                let res = match timeout {
                    Some(dur) => tokio::time::timeout(dur, rx)
                        .await
                        .map_err(|_| anyhow::anyhow!("MCP 请求超时"))?,
                    None => rx.await,
                };
                res.map_err(|_| anyhow::anyhow!("MCP stdio 响应通道关闭"))?
            }
        }
    }

    async fn rpc_notify(&self, method: &str, params: Option<Value>) -> Result<()> {
        let mut payload = json!({
            "jsonrpc": "2.0",
            "method": method,
        });
        if let Some(p) = params {
            payload["params"] = p;
        }
        match &self.transport {
            Transport::Http {
                url,
                http,
                session_id,
                bearer,
                protocol_version,
                ..
            } => {
                let mut headers = vec![
                    HttpHeader {
                        name: "content-type".into(),
                        value: "application/json".into(),
                        value_env_var: None,
                    },
                    HttpHeader {
                        name: "accept".into(),
                        value: "application/json, text/event-stream".into(),
                        value_env_var: None,
                    },
                ];
                let ver = protocol_version.lock().await.clone();
                if !ver.is_empty() {
                    headers.push(HttpHeader {
                        name: "mcp-protocol-version".into(),
                        value: ver,
                        value_env_var: None,
                    });
                }
                if let Some(sid) = session_id.lock().await.clone() {
                    headers.push(HttpHeader {
                        name: "mcp-session-id".into(),
                        value: sid,
                        value_env_var: None,
                    });
                }
                if let Some(tok) = bearer {
                    headers.push(HttpHeader {
                        name: "authorization".into(),
                        value: format!("Bearer {tok}"),
                        value_env_var: None,
                    });
                }
                let _ = http
                    .http_request(HttpRequestParams {
                        method: "POST".into(),
                        url: url.clone(),
                        headers,
                        body: Some(crate::http_types::HttpRequestBody(serde_json::to_vec(&payload)?)),
                        timeout_ms: Some(10_000),
                    })
                    .await;
                Ok(())
            }
            Transport::Stdio { writer_tx, .. } => {
                let mut bytes = serde_json::to_vec(&payload)?;
                bytes.push(b'\n');
                if let Some(sender) = writer_tx.lock().await.clone() {
                    let _ = sender.send(bytes).await;
                }
                Ok(())
            }
        }
    }

    pub async fn initialize(
        &self,
        params: InitializeRequestParams,
        timeout: Option<Duration>,
        elicitation: SendElicitation,
    ) -> Result<Value> {
        match &self.transport {
            Transport::Http {
                elicitation: slot, ..
            }
            | Transport::Stdio {
                elicitation: slot, ..
            } => {
                *slot.lock().await = Some(elicitation);
            }
        }
        let result = self
            .rpc_call("initialize", serde_json::to_value(&params)?, timeout)
            .await?;
        if let Transport::Http {
            protocol_version, ..
        } = &self.transport
            && let Some(ver) = result.get("protocolVersion").and_then(Value::as_str)
        {
            *protocol_version.lock().await = ver.to_owned();
        }
        let _ = self.rpc_notify("notifications/initialized", None).await;
        Ok(result)
    }

    pub async fn list_tools(
        &self,
        params: Option<PaginatedRequestParams>,
        timeout: Option<Duration>,
    ) -> Result<ListToolsResult> {
        let p = params
            .map(serde_json::to_value)
            .transpose()?
            .unwrap_or_else(|| json!({}));
        let val = self.rpc_call("tools/list", p, timeout).await?;
        Ok(serde_json::from_value(val)?)
    }

    pub async fn read_resource(
        &self,
        params: ReadResourceRequestParams,
        timeout: Option<Duration>,
    ) -> Result<ReadResourceResult> {
        let val = self
            .rpc_call("resources/read", serde_json::to_value(params)?, timeout)
            .await?;
        Ok(serde_json::from_value(val)?)
    }

    pub async fn call_tool(
        &self,
        name: String,
        arguments: Option<Value>,
        _meta: Option<Value>,
        timeout: Option<Duration>,
    ) -> Result<CallToolResult> {
        let mut params = json!({ "name": name });
        if let Some(args) = arguments {
            params["arguments"] = args;
        }
        let val = self.rpc_call("tools/call", params, timeout).await?;
        Ok(serde_json::from_value(val)?)
    }

    pub async fn shutdown(&self) {
        match &self.transport {
            Transport::Http { .. } => {}
            Transport::Stdio {
                child,
                child_pid,
                writer_tx,
                ..
            } => {
                *writer_tx.lock().await = None;
                if let Some(pid) = child_pid {
                    let _ = crate::pty::process_group::kill_process_group_by_pid(*pid);
                }
                if let Some(mut c) = child.lock().await.take() {
                    let _ = c.kill().await;
                    let _ = c.wait().await;
                }
            }
        }
    }
}

fn parse_sse_rpc_response(raw: &[u8], expected_id: u64) -> Result<Value> {
    let text = String::from_utf8_lossy(raw);
    let mut last_json: Option<Value> = None;
    for line in text.lines() {
        let trimmed = line.trim();
        if let Some(data) = trimmed.strip_prefix("data:") {
            let data = data.trim();
            if data.is_empty() || data == "[DONE]" {
                continue;
            }
            if let Ok(val) = serde_json::from_str::<Value>(data) {
                if val.get("id").and_then(Value::as_u64) == Some(expected_id) {
                    return Ok(val);
                }
                last_json = Some(val);
            }
        }
    }
    last_json.ok_or_else(|| anyhow::anyhow!("MCP SSE 响应中未包含 JSON-RPC 消息"))
}

// --- File-backed MCP OAuth token store ---

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct StoredOAuthTokenResponse {
    pub access_token: String,
    #[serde(default)]
    pub refresh_token: Option<String>,
    #[serde(default)]
    pub token_type: Option<String>,
    #[serde(default)]
    pub scope: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct StoredOAuthTokens {
    pub server_name: String,
    pub url: String,
    #[serde(default)]
    pub client_id: String,
    pub token_response: StoredOAuthTokenResponse,
    #[serde(default)]
    pub expires_at: Option<u64>,
}

fn oauth_store_path() -> Result<PathBuf> {
    let base = std::env::var_os("CODEX_HOME")
        .or_else(|| std::env::var_os("NEXUS_HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            std::env::var_os("HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("."))
                .join(".nexus")
        });
    Ok(base.join(".mcp-oauth-credentials.json"))
}

fn oauth_key(server_name: &str, url: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(server_name.as_bytes());
    hasher.update(b"\0");
    hasher.update(url.as_bytes());
    format!("{:x}", hasher.finalize())
}

fn read_oauth_map(path: &Path) -> HashMap<String, StoredOAuthTokens> {
    std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

pub fn stored_oauth_credentials_at(
    home: &Path,
    server_name: &str,
    url: &str,
) -> Result<Option<StoredOAuthTokens>> {
    let path = home.join(".mcp-oauth-credentials.json");
    let map = read_oauth_map(&path);
    Ok(map.get(&oauth_key(server_name, url)).cloned())
}

pub fn delete_oauth_tokens_at(home: &Path, server_name: &str, url: &str) -> Result<bool> {
    let path = home.join(".mcp-oauth-credentials.json");
    let mut map = read_oauth_map(&path);
    let existed = map.remove(&oauth_key(server_name, url)).is_some();
    if existed {
        std::fs::write(&path, serde_json::to_vec_pretty(&map)?)?;
    }
    Ok(existed)
}

pub fn stored_oauth_credentials(
    server_name: &str,
    url: &str,
    _store_mode: OAuthCredentialsStoreMode,
    _keyring: AuthKeyringBackendKind,
) -> Result<Option<StoredOAuthTokens>> {
    let path = oauth_store_path()?;
    let map = read_oauth_map(&path);
    Ok(map.get(&oauth_key(server_name, url)).cloned())
}

pub fn save_oauth_tokens(
    server_name: &str,
    tokens: &StoredOAuthTokens,
    _store_mode: OAuthCredentialsStoreMode,
    _keyring: AuthKeyringBackendKind,
) -> Result<()> {
    let path = oauth_store_path()?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let mut map = read_oauth_map(&path);
    map.insert(oauth_key(server_name, &tokens.url), tokens.clone());
    std::fs::write(&path, serde_json::to_vec_pretty(&map)?)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

pub fn delete_oauth_tokens(
    server_name: &str,
    url: &str,
    _store_mode: OAuthCredentialsStoreMode,
    _keyring: AuthKeyringBackendKind,
) -> Result<bool> {
    let path = oauth_store_path()?;
    let mut map = read_oauth_map(&path);
    let existed = map.remove(&oauth_key(server_name, url)).is_some();
    if existed {
        std::fs::write(&path, serde_json::to_vec_pretty(&map)?)?;
    }
    Ok(existed)
}
