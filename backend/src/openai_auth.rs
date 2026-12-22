//! Host-owned OpenAI native authentication service.
//!
//! Supports two non-conflicting credential sources:
//! - `WorkbenchIsolated`: independent OAuth session stored under `app.data/openai-auth/auth.json`
//!   so token refreshes never collide with the user's local Codex CLI.
//! - `CodexCliShared`: live single-point read/refresh against the user's local `~/.codex`
//!   (or `$CODEX_HOME`) via Nexus's standalone `AuthManager` without copying `auth.json`.

use crate::config::OpenAiAuthSource;
use crate::events::EventBus;
use anyhow::{Result, ensure};
use nexus_compat::http_types::{HttpClientFactory, OutboundProxyPolicy};
use nexus_compat::oauth::{
    AuthCredentialsStoreMode, AuthManager, AuthRouteConfig, CHATGPT_CODEX_BASE_URL, CodexAuth,
    LoginSuccessPage, ServerOptions, ShutdownHandle, complete_device_code_login,
    logout_with_revoke, oauth_client_id, request_device_code, run_login_server,
};
use nexus_compat::http_types::AuthKeyringBackendKind;
use nexus_compat::protocol::auth::AuthMode;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::sync::Mutex;

pub const DEFAULT_CHATGPT_BASE_URL: &str = "https://chatgpt.com/backend-api";
pub const DEFAULT_OPENAI_API_BASE_URL: &str = "https://api.openai.com/v1";
const LOGIN_TIMEOUT: Duration = Duration::from_secs(10 * 60);
const DEVICE_CODE_TIMEOUT: Duration = Duration::from_secs(15 * 60);
const MODELS_CACHE_TTL: Duration = Duration::from_secs(300);
const FALLBACK_CODEX_CLIENT_VERSION: &str = "0.178.0";

fn parse_semver_tuple(raw: &str) -> Option<(u64, u64, u64)> {
    let core = raw.trim().split(['-', '+']).next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    Some((major, minor, patch))
}

fn read_cli_cached_client_version(cli_home: Option<&Path>) -> Option<String> {
    let home = match cli_home {
        Some(path) => path.to_path_buf(),
        None => nexus_compat::oauth::find_codex_home().ok()?.into_path_buf(),
    };
    let bytes = std::fs::read(home.join("models_cache.json")).ok()?;
    let value: Value = serde_json::from_slice(&bytes).ok()?;
    let ver = value["client_version"].as_str()?.trim();
    let tuple = parse_semver_tuple(ver)?;
    (tuple > (0, 0, 0)).then(|| format!("{}.{}.{}", tuple.0, tuple.1, tuple.2))
}

fn resolve_codex_client_version(cli_home: Option<&Path>) -> String {
    if let Ok(explicit) = std::env::var("WORKBENCH_CODEX_CLIENT_VERSION")
        && let Some((ma, mi, pa)) = parse_semver_tuple(&explicit)
        && (ma, mi, pa) > (0, 0, 0)
    {
        return format!("{ma}.{mi}.{pa}");
    }
    let mut best = parse_semver_tuple(FALLBACK_CODEX_CLIENT_VERSION).unwrap_or((0, 178, 0));
    let compiled = nexus_compat::oauth::client_version_to_whole();
    if let Some(tuple) = parse_semver_tuple(&compiled)
        && tuple > best
    {
        best = tuple;
    }
    if let Some(cached) = read_cli_cached_client_version(cli_home)
        && let Some(tuple) = parse_semver_tuple(&cached)
        && tuple > best
    {
        best = tuple;
    }
    format!("{}.{}.{}", best.0, best.1, best.2)
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ResolvedOpenAiAuth {
    ChatgptOAuth {
        access_token: String,
        account_id: Option<String>,
        plan_type: Option<String>,
        email: Option<String>,
    },
    ApiKey {
        api_key: String,
    },
}

impl ResolvedOpenAiAuth {
    pub fn bearer_token(&self) -> &str {
        match self {
            Self::ChatgptOAuth { access_token, .. } => access_token,
            Self::ApiKey { api_key } => api_key,
        }
    }

    pub fn is_chatgpt_oauth(&self) -> bool {
        matches!(self, Self::ChatgptOAuth { .. })
    }

    pub fn account_id(&self) -> Option<&str> {
        match self {
            Self::ChatgptOAuth { account_id, .. } => account_id.as_deref(),
            Self::ApiKey { .. } => None,
        }
    }

    pub fn plan_type(&self) -> Option<&str> {
        match self {
            Self::ChatgptOAuth { plan_type, .. } => plan_type.as_deref(),
            Self::ApiKey { .. } => None,
        }
    }

    pub fn responses_endpoint(&self, chatgpt_codex_base: &str, openai_api_base: &str) -> String {
        match self {
            Self::ChatgptOAuth { .. } => {
                format!("{}/responses", chatgpt_codex_base.trim_end_matches('/'))
            }
            Self::ApiKey { .. } => {
                format!("{}/responses", openai_api_base.trim_end_matches('/'))
            }
        }
    }

    pub fn models_endpoint(
        &self,
        chatgpt_codex_base: &str,
        openai_api_base: &str,
        client_version: &str,
    ) -> String {
        match self {
            Self::ChatgptOAuth { .. } => {
                format!(
                    "{}/models?client_version={client_version}",
                    chatgpt_codex_base.trim_end_matches('/')
                )
            }
            Self::ApiKey { .. } => {
                format!("{}/models", openai_api_base.trim_end_matches('/'))
            }
        }
    }

    pub fn apply_reqwest_headers(&self, req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        let version = resolve_codex_client_version(None);
        let mut req = req
            .bearer_auth(self.bearer_token())
            .header("version", &version)
            .header("originator", "codex_cli_rs")
            .header(
                reqwest::header::USER_AGENT,
                format!("codex_cli_rs/{version}"),
            );
        if let Some(account_id) = self.account_id().filter(|id| !id.is_empty()) {
            req = req.header("ChatGPT-Account-Id", account_id);
        }
        req
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct OpenAiModelDescriptor {
    pub slug: String,
    pub display_name: String,
    pub description: String,
    pub context_window: u64,
    pub default_reasoning_level: Option<String>,
    pub supported_reasoning_levels: Vec<String>,
    pub supports_images: bool,
    pub visibility: String,
}

#[derive(Clone, Debug, Serialize)]
pub struct PendingLoginView {
    pub login_id: String,
    pub mode: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auth_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub verification_url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

enum ActiveLoginCancel {
    Browser(ShutdownHandle),
    DeviceCode(tokio::task::AbortHandle),
}

struct ActiveLoginState {
    view: PendingLoginView,
    cancel: Option<ActiveLoginCancel>,
}

struct CachedModels {
    fetched_at: Instant,
    models: Vec<OpenAiModelDescriptor>,
    raw_catalog: Option<Value>,
}

pub struct Service {
    isolated_home: PathBuf,
    cli_home_override: Option<PathBuf>,
    chatgpt_base_url: String,
    chatgpt_codex_base_url: String,
    openai_api_base_url: String,
    isolated_manager: Mutex<Option<Arc<AuthManager>>>,
    cli_manager: Mutex<Option<(PathBuf, Arc<AuthManager>)>>,
    isolated_refresh_lock: Mutex<()>,
    cli_refresh_lock: Mutex<()>,
    active_login: Mutex<Option<ActiveLoginState>>,
    models_cache: Mutex<HashMap<OpenAiAuthSourceKey, CachedModels>>,
}

#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum OpenAiAuthSourceKey {
    WorkbenchIsolated,
    CodexCliShared,
}

impl From<OpenAiAuthSource> for OpenAiAuthSourceKey {
    fn from(value: OpenAiAuthSource) -> Self {
        match value {
            OpenAiAuthSource::WorkbenchIsolated => Self::WorkbenchIsolated,
            OpenAiAuthSource::CodexCliShared => Self::CodexCliShared,
        }
    }
}

fn plan_type_label(auth: &CodexAuth) -> Option<String> {
    auth.account_plan_type().map(|plan| {
        serde_json::to_value(&plan)
            .ok()
            .and_then(|v| v.as_str().map(str::to_owned))
            .unwrap_or_else(|| format!("{plan:?}").to_lowercase())
    })
}

fn account_id_hint(account_id: Option<&str>) -> Option<String> {
    let id = account_id?.trim();
    if id.len() <= 8 {
        return (!id.is_empty()).then(|| id.to_owned());
    }
    Some(format!("{}…{}", &id[..4], &id[id.len() - 4..]))
}

fn auth_mode_label(mode: AuthMode) -> &'static str {
    match mode {
        AuthMode::Chatgpt | AuthMode::ChatgptAuthTokens => "chatgpt",
        AuthMode::ApiKey => "api_key",
        AuthMode::Headers => "headers",
        AuthMode::AgentIdentity => "agent_identity",
        AuthMode::PersonalAccessToken => "personal_access_token",
        AuthMode::BedrockApiKey | AuthMode::BedrockAccessKeys => "bedrock",
    }
}

fn auth_route_config() -> AuthRouteConfig {
    let factory = HttpClientFactory::new(OutboundProxyPolicy::RespectSystemProxy);
    AuthRouteConfig::from_http_client_factory(factory)
}

fn ensure_private_dir(path: &Path) -> Result<()> {
    std::fs::create_dir_all(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

fn extract_resolved(auth: &CodexAuth) -> Result<ResolvedOpenAiAuth> {
    match auth.auth_mode() {
        AuthMode::ApiKey => {
            let key = auth
                .api_key()
                .map(str::to_owned)
                .or_else(|| auth.get_token().ok())
                .filter(|k| !k.trim().is_empty())
                .ok_or_else(|| anyhow::anyhow!("OpenAI API Key 凭据不可用"))?;
            Ok(ResolvedOpenAiAuth::ApiKey { api_key: key })
        }
        AuthMode::Chatgpt | AuthMode::ChatgptAuthTokens => {
            let access_token = auth
                .get_token()
                .map_err(|err| anyhow::anyhow!("无法读取 OpenAI 访问令牌：{err}"))?;
            ensure!(!access_token.trim().is_empty(), "OpenAI 访问令牌为空");
            Ok(ResolvedOpenAiAuth::ChatgptOAuth {
                access_token,
                account_id: auth.get_account_id(),
                plan_type: plan_type_label(auth),
                email: auth.get_account_email(),
            })
        }
        other => anyhow::bail!("当前 OpenAI 凭据类型不受支持：{other:?}"),
    }
}

impl Service {
    pub fn new(data: &Path) -> Self {
        Self {
            isolated_home: data.join("openai-auth"),
            cli_home_override: None,
            chatgpt_base_url: DEFAULT_CHATGPT_BASE_URL.to_owned(),
            chatgpt_codex_base_url: CHATGPT_CODEX_BASE_URL.to_owned(),
            openai_api_base_url: DEFAULT_OPENAI_API_BASE_URL.to_owned(),
            isolated_manager: Mutex::new(None),
            cli_manager: Mutex::new(None),
            isolated_refresh_lock: Mutex::new(()),
            cli_refresh_lock: Mutex::new(()),
            active_login: Mutex::new(None),
            models_cache: Mutex::new(HashMap::new()),
        }
    }

    #[cfg(test)]
    pub(crate) fn for_tests(
        isolated_home: PathBuf,
        cli_home: Option<PathBuf>,
        chatgpt_base_url: String,
        chatgpt_codex_base_url: String,
        openai_api_base_url: String,
    ) -> Self {
        Self {
            isolated_home,
            cli_home_override: cli_home,
            chatgpt_base_url,
            chatgpt_codex_base_url,
            openai_api_base_url,
            isolated_manager: Mutex::new(None),
            cli_manager: Mutex::new(None),
            isolated_refresh_lock: Mutex::new(()),
            cli_refresh_lock: Mutex::new(()),
            active_login: Mutex::new(None),
            models_cache: Mutex::new(HashMap::new()),
        }
    }

    pub fn chatgpt_codex_base_url(&self) -> &str {
        &self.chatgpt_codex_base_url
    }

    pub fn openai_api_base_url(&self) -> &str {
        &self.openai_api_base_url
    }

    pub fn client_version(&self) -> String {
        resolve_codex_client_version(self.cli_home_override.as_deref())
    }

    pub fn isolated_home(&self) -> &Path {
        &self.isolated_home
    }

    fn resolve_cli_home(&self) -> Result<PathBuf> {
        if let Some(path) = &self.cli_home_override {
            return Ok(path.clone());
        }
        nexus_compat::oauth::find_codex_home()
            .map(|p| p.into_path_buf())
            .map_err(|err| anyhow::anyhow!("无法定位本机 Codex CLI 目录：{err}"))
    }

    async fn manager_for(&self, source: OpenAiAuthSource) -> Result<Arc<AuthManager>> {
        match source {
            OpenAiAuthSource::WorkbenchIsolated => {
                let mut guard = self.isolated_manager.lock().await;
                if let Some(existing) = guard.as_ref() {
                    return Ok(existing.clone());
                }
                ensure_private_dir(&self.isolated_home)?;
                let manager = Arc::new(
                    AuthManager::new(
                        self.isolated_home.clone(),
                        /*enable_codex_api_key_env*/ false,
                        AuthCredentialsStoreMode::File,
                        None,
                        Some(self.chatgpt_base_url.clone()),
                        AuthKeyringBackendKind::default(),
                        auth_route_config(),
                    )
                    .await,
                );
                *guard = Some(manager.clone());
                Ok(manager)
            }
            OpenAiAuthSource::CodexCliShared => {
                let cli_home = self.resolve_cli_home()?;
                let mut guard = self.cli_manager.lock().await;
                if let Some((cached_home, existing)) = guard.as_ref()
                    && cached_home == &cli_home
                {
                    return Ok(existing.clone());
                }
                let manager = Arc::new(
                    AuthManager::new(
                        cli_home.clone(),
                        /*enable_codex_api_key_env*/ false,
                        AuthCredentialsStoreMode::Auto,
                        None,
                        Some(self.chatgpt_base_url.clone()),
                        AuthKeyringBackendKind::default(),
                        auth_route_config(),
                    )
                    .await,
                );
                *guard = Some((cli_home, manager.clone()));
                Ok(manager)
            }
        }
    }

    fn describe_auth(auth: Option<&CodexAuth>) -> Value {
        let Some(auth) = auth else {
            return json!({
                "signed_in": false,
                "auth_mode": Value::Null,
                "email": Value::Null,
                "plan_type": Value::Null,
                "account_id_hint": Value::Null,
            });
        };
        json!({
            "signed_in": true,
            "auth_mode": auth_mode_label(auth.auth_mode()),
            "email": auth.get_account_email(),
            "plan_type": plan_type_label(auth),
            "account_id_hint": account_id_hint(auth.get_account_id().as_deref()),
        })
    }

    pub async fn status(&self) -> Value {
        let isolated_info = match self.manager_for(OpenAiAuthSource::WorkbenchIsolated).await {
            Ok(manager) => {
                manager.reload().await;
                let auth = manager.auth().await;
                let mut v = Self::describe_auth(auth.as_ref());
                v["available"] = json!(true);
                v["home"] = json!(self.isolated_home.to_string_lossy());
                v
            }
            Err(err) => json!({
                "available": false,
                "signed_in": false,
                "home": self.isolated_home.to_string_lossy(),
                "error": err.to_string(),
            }),
        };

        let cli_info = match self.resolve_cli_home() {
            Ok(home) => match self.manager_for(OpenAiAuthSource::CodexCliShared).await {
                Ok(manager) => {
                    manager.reload().await;
                    let auth = manager.auth().await;
                    let mut v = Self::describe_auth(auth.as_ref());
                    v["available"] = json!(true);
                    v["home"] = json!(home.to_string_lossy());
                    v
                }
                Err(err) => json!({
                    "available": false,
                    "signed_in": false,
                    "home": home.to_string_lossy(),
                    "error": err.to_string(),
                }),
            },
            Err(err) => json!({
                "available": false,
                "signed_in": false,
                "home": Value::Null,
                "error": err.to_string(),
            }),
        };

        let pending_login = self
            .active_login
            .lock()
            .await
            .as_ref()
            .map(|state| serde_json::to_value(&state.view).unwrap_or(Value::Null))
            .unwrap_or(Value::Null);

        json!({
            "workbench_isolated": isolated_info,
            "codex_cli_shared": cli_info,
            "pending_login": pending_login,
        })
    }

    pub async fn resolve_auth(&self, source: OpenAiAuthSource) -> Result<ResolvedOpenAiAuth> {
        let manager = self.manager_for(source).await?;
        let auth = match manager.auth().await {
            Some(auth) => auth,
            None => {
                manager.reload().await;
                manager.auth().await.ok_or_else(|| match source {
                    OpenAiAuthSource::WorkbenchIsolated => {
                        anyhow::anyhow!("尚未登录 OpenAI 账号，请在模型设置中完成登录")
                    }
                    OpenAiAuthSource::CodexCliShared => {
                        anyhow::anyhow!(
                            "未检测到本机 Codex CLI 登录态，请先在终端运行 `codex login` 或切换为 Workbench 独立登录"
                        )
                    }
                })?
            }
        };
        extract_resolved(&auth)
    }

    /// Singleflight 401 refresh: reloads first to see if a sibling request or external CLI already
    /// rotated the token; otherwise runs `AuthManager::refresh_token()`.
    pub async fn refresh_if_unauthorized(
        &self,
        source: OpenAiAuthSource,
        failed_token: &str,
    ) -> Result<ResolvedOpenAiAuth> {
        let _lock = match source {
            OpenAiAuthSource::WorkbenchIsolated => self.isolated_refresh_lock.lock().await,
            OpenAiAuthSource::CodexCliShared => self.cli_refresh_lock.lock().await,
        };
        let manager = self.manager_for(source).await?;
        manager.reload().await;
        if let Some(current) = manager.auth().await
            && let Ok(resolved) = extract_resolved(&current)
            && resolved.bearer_token() != failed_token
        {
            return Ok(resolved);
        }
        manager
            .refresh_token()
            .await
            .map_err(|err| anyhow::anyhow!("刷新 OpenAI 凭据失败，请重新登录：{err}"))?;
        let refreshed = manager
            .auth()
            .await
            .ok_or_else(|| anyhow::anyhow!("刷新后 OpenAI 凭据不可用，请重新登录"))?;
        self.models_cache.lock().await.remove(&source.into());
        extract_resolved(&refreshed)
    }

    fn isolated_server_options(&self) -> Result<ServerOptions> {
        ensure_private_dir(&self.isolated_home)?;
        let mut opts = ServerOptions::new(
            self.isolated_home.clone(),
            oauth_client_id(),
            None,
            AuthCredentialsStoreMode::File,
            AuthKeyringBackendKind::default(),
            auth_route_config(),
        );
        opts.open_browser = false;
        opts.login_success_page = LoginSuccessPage::default();
        Ok(opts)
    }

    async fn clear_active_login_locked(slot: &mut Option<ActiveLoginState>) {
        if let Some(existing) = slot.take()
            && let Some(cancel) = existing.cancel
        {
            match cancel {
                ActiveLoginCancel::Browser(handle) => handle.shutdown(),
                ActiveLoginCancel::DeviceCode(handle) => handle.abort(),
            }
        }
    }

    pub async fn start_browser_login(
        self: &Arc<Self>,
        app: Arc<crate::Workbench>,
    ) -> Result<PendingLoginView> {
        let opts = self.isolated_server_options()?;
        let server = run_login_server(opts)
            .map_err(|err| anyhow::anyhow!("启动 OpenAI 本地回调服务失败：{err}"))?;
        let login_id = uuid::Uuid::new_v4().to_string();
        let auth_url = server.auth_url.clone();
        let cancel_handle = server.cancel_handle();
        let view = PendingLoginView {
            login_id: login_id.clone(),
            mode: "browser".into(),
            status: "pending".into(),
            auth_url: Some(auth_url),
            verification_url: None,
            user_code: None,
            error: None,
        };
        {
            let mut guard = self.active_login.lock().await;
            Self::clear_active_login_locked(&mut guard).await;
            *guard = Some(ActiveLoginState {
                view: view.clone(),
                cancel: Some(ActiveLoginCancel::Browser(cancel_handle.clone())),
            });
        }
        app.runtime
            .events
            .publish_domain("openai_auth_changed", Some(&login_id));

        let service = self.clone();
        let task_login_id = login_id.clone();
        tokio::spawn(async move {
            let outcome = tokio::time::timeout(
                LOGIN_TIMEOUT,
                server.block_until_done_with_callback_result(),
            )
            .await;
            let (success, error_msg) = match outcome {
                Ok(Ok(_)) => (true, None),
                Ok(Err(err)) => (false, Some(format!("OpenAI 登录回调失败：{err}"))),
                Err(_) => {
                    cancel_handle.shutdown();
                    (false, Some("OpenAI 登录已超时，请重试".into()))
                }
            };
            if success
                && let Ok(manager) = service.manager_for(OpenAiAuthSource::WorkbenchIsolated).await
            {
                manager.reload().await;
            }
            service
                .models_cache
                .lock()
                .await
                .remove(&OpenAiAuthSourceKey::WorkbenchIsolated);
            {
                let mut guard = service.active_login.lock().await;
                if guard
                    .as_ref()
                    .is_some_and(|state| state.view.login_id == task_login_id)
                {
                    if success {
                        *guard = None;
                    } else if let Some(state) = guard.as_mut() {
                        state.view.status = "failed".into();
                        state.view.error = error_msg;
                        state.cancel = None;
                    }
                }
            }
            app.runtime
                .events
                .publish_domain("openai_auth_changed", Some(&task_login_id));
        });

        Ok(view)
    }

    pub async fn start_device_code_login(
        self: &Arc<Self>,
        app: Arc<crate::Workbench>,
    ) -> Result<PendingLoginView> {
        let opts = self.isolated_server_options()?;
        let device_code = request_device_code(&opts)
            .await
            .map_err(|err| anyhow::anyhow!("获取 OpenAI 设备码失败：{err}"))?;
        let login_id = uuid::Uuid::new_v4().to_string();
        let view = PendingLoginView {
            login_id: login_id.clone(),
            mode: "device_code".into(),
            status: "pending".into(),
            auth_url: None,
            verification_url: Some(device_code.verification_url.clone()),
            user_code: Some(device_code.user_code.clone()),
            error: None,
        };

        let service = self.clone();
        let task_login_id = login_id.clone();
        let task_app = app.clone();
        let join = tokio::spawn(async move {
            let outcome = tokio::time::timeout(
                DEVICE_CODE_TIMEOUT,
                complete_device_code_login(opts, device_code),
            )
            .await;
            let (success, error_msg) = match outcome {
                Ok(Ok(())) => (true, None),
                Ok(Err(err)) => (false, Some(format!("OpenAI 设备码登录失败：{err}"))),
                Err(_) => (false, Some("OpenAI 设备码已过期，请重新发起".into())),
            };
            if success
                && let Ok(manager) = service.manager_for(OpenAiAuthSource::WorkbenchIsolated).await
            {
                manager.reload().await;
            }
            service
                .models_cache
                .lock()
                .await
                .remove(&OpenAiAuthSourceKey::WorkbenchIsolated);
            {
                let mut guard = service.active_login.lock().await;
                if guard
                    .as_ref()
                    .is_some_and(|state| state.view.login_id == task_login_id)
                {
                    if success {
                        *guard = None;
                    } else if let Some(state) = guard.as_mut() {
                        state.view.status = "failed".into();
                        state.view.error = error_msg;
                        state.cancel = None;
                    }
                }
            }
            task_app
                .runtime
                .events
                .publish_domain("openai_auth_changed", Some(&task_login_id));
        });

        {
            let mut guard = self.active_login.lock().await;
            Self::clear_active_login_locked(&mut guard).await;
            *guard = Some(ActiveLoginState {
                view: view.clone(),
                cancel: Some(ActiveLoginCancel::DeviceCode(join.abort_handle())),
            });
        }
        app.runtime
            .events
            .publish_domain("openai_auth_changed", Some(&login_id));
        Ok(view)
    }

    pub async fn cancel_login(&self, events: &EventBus) -> bool {
        let mut guard = self.active_login.lock().await;
        let had = guard.is_some();
        Self::clear_active_login_locked(&mut guard).await;
        drop(guard);
        if had {
            events.publish_domain("openai_auth_changed", None);
        }
        had
    }

    /// Logs out ONLY Workbench's isolated credential store. Never modifies `~/.codex`.
    pub async fn logout_isolated(&self, events: &EventBus) -> Result<bool> {
        {
            let mut guard = self.active_login.lock().await;
            Self::clear_active_login_locked(&mut guard).await;
        }
        let removed = if self.isolated_home.exists() {
            logout_with_revoke(
                &self.isolated_home,
                AuthCredentialsStoreMode::File,
                AuthKeyringBackendKind::default(),
                &auth_route_config(),
            )
            .await
            .map_err(|err| anyhow::anyhow!("退出 OpenAI 独立账号失败：{err}"))?
        } else {
            false
        };
        if let Some(manager) = self.isolated_manager.lock().await.as_ref() {
            manager.reload().await;
        }
        self.models_cache
            .lock()
            .await
            .remove(&OpenAiAuthSourceKey::WorkbenchIsolated);
        events.publish_domain("openai_auth_changed", None);
        Ok(removed)
    }

    pub async fn list_models(
        &self,
        source: OpenAiAuthSource,
        force_refresh: bool,
    ) -> Result<Vec<OpenAiModelDescriptor>> {
        let key: OpenAiAuthSourceKey = source.into();
        if !force_refresh
            && let Some(cached) = self.models_cache.lock().await.get(&key)
            && cached.fetched_at.elapsed() < MODELS_CACHE_TTL
        {
            return Ok(cached.models.clone());
        }

        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(20))
            .build()?;

        let client_version = resolve_codex_client_version(self.cli_home_override.as_deref());
        let mut auth = self.resolve_auth(source).await?;
        let response = {
            let url = auth.models_endpoint(
                &self.chatgpt_codex_base_url,
                &self.openai_api_base_url,
                &client_version,
            );
            let resp = auth.apply_reqwest_headers(client.get(&url)).send().await?;
            if resp.status() == reqwest::StatusCode::UNAUTHORIZED && auth.is_chatgpt_oauth() {
                auth = self
                    .refresh_if_unauthorized(source, auth.bearer_token())
                    .await?;
                let retry_url = auth.models_endpoint(
                    &self.chatgpt_codex_base_url,
                    &self.openai_api_base_url,
                    &client_version,
                );
                auth.apply_reqwest_headers(client.get(&retry_url))
                    .send()
                    .await?
            } else {
                resp
            }
        };

        let status = response.status();
        let bytes = response.bytes().await?;
        ensure!(
            status.is_success(),
            "获取 OpenAI 模型列表失败（HTTP {}）",
            status.as_u16()
        );
        let parsed: Value = serde_json::from_slice(&bytes)
            .map_err(|err| anyhow::anyhow!("解析 OpenAI 模型列表失败：{err}"))?;

        let models = parse_models_catalog(&parsed);
        let raw_catalog = parsed
            .get("models")
            .filter(|v| v.is_array())
            .map(|list| json!({ "models": list }));
        self.models_cache.lock().await.insert(
            key,
            CachedModels {
                fetched_at: Instant::now(),
                models: models.clone(),
                raw_catalog,
            },
        );
        Ok(models)
    }

    pub async fn raw_models_catalog(&self, source: OpenAiAuthSource) -> Option<Value> {
        let key: OpenAiAuthSourceKey = source.into();
        if let Some(cached) = self.models_cache.lock().await.get(&key)
            && cached.fetched_at.elapsed() < MODELS_CACHE_TTL
        {
            return cached.raw_catalog.clone();
        }
        if self.list_models(source, false).await.is_ok() {
            return self
                .models_cache
                .lock()
                .await
                .get(&key)
                .and_then(|c| c.raw_catalog.clone());
        }
        None
    }

    pub async fn rate_limits(&self, source: OpenAiAuthSource) -> Result<Value> {
        let mut auth = self.resolve_auth(source).await?;
        if !auth.is_chatgpt_oauth() {
            return Ok(json!({
                "available": false,
                "reason": "api_key_mode",
            }));
        }

        let client = reqwest::Client::builder()
            .timeout(Duration::from_secs(15))
            .build()?;
        let url = format!("{}/wham/usage", self.chatgpt_base_url.trim_end_matches('/'));
        let resp = auth.apply_reqwest_headers(client.get(&url)).send().await?;
        let resp = if resp.status() == reqwest::StatusCode::UNAUTHORIZED {
            auth = self
                .refresh_if_unauthorized(source, auth.bearer_token())
                .await?;
            auth.apply_reqwest_headers(client.get(&url)).send().await?
        } else {
            resp
        };

        let status = resp.status();
        let bytes = resp.bytes().await?;
        ensure!(
            status.is_success(),
            "获取 OpenAI 额度状态失败（HTTP {}）",
            status.as_u16()
        );
        let raw: Value = serde_json::from_slice(&bytes)
            .map_err(|err| anyhow::anyhow!("解析 OpenAI 额度响应失败：{err}"))?;
        Ok(json!({
            "available": true,
            "plan_type": raw.get("plan_type").cloned().unwrap_or_else(|| json!(auth.plan_type())),
            "rate_limit": raw.get("rate_limit").cloned().unwrap_or(Value::Null),
            "credits": raw.get("credits").cloned().unwrap_or(Value::Null),
            "additional_rate_limits": raw.get("additional_rate_limits").cloned().unwrap_or(Value::Null),
        }))
    }
}

fn parse_models_catalog(value: &Value) -> Vec<OpenAiModelDescriptor> {
    let mut out = Vec::new();
    let mut seen = std::collections::HashSet::new();

    if let Some(items) = value["models"].as_array() {
        for item in items {
            let Some(slug) = item["slug"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            if !seen.insert(slug.to_owned()) {
                continue;
            }
            let visibility = item["visibility"].as_str().unwrap_or("list").to_owned();
            if visibility == "hide" {
                continue;
            }
            let display_name = item["display_name"]
                .as_str()
                .filter(|s| !s.trim().is_empty())
                .unwrap_or(slug)
                .to_owned();
            let description = item["description"].as_str().unwrap_or("").to_owned();
            let context_window = item["context_window"].as_u64().unwrap_or(272_000);
            let default_reasoning_level = item["default_reasoning_level"]
                .as_str()
                .map(str::to_owned);
            let supported_reasoning_levels = item["supported_reasoning_levels"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|lvl| {
                    lvl.as_str()
                        .or_else(|| lvl["effort"].as_str())
                        .map(str::to_owned)
                })
                .collect::<Vec<_>>();
            let supports_images = item["input_modalities"]
                .as_array()
                .is_none_or(|mods| mods.iter().any(|m| m.as_str() == Some("image")));
            out.push(OpenAiModelDescriptor {
                slug: slug.to_owned(),
                display_name,
                description,
                context_window,
                default_reasoning_level,
                supported_reasoning_levels,
                supports_images,
                visibility,
            });
        }
    } else if let Some(items) = value["data"].as_array() {
        for item in items {
            let Some(id) = item["id"].as_str().map(str::trim).filter(|s| !s.is_empty()) else {
                continue;
            };
            if !seen.insert(id.to_owned()) {
                continue;
            }
            out.push(OpenAiModelDescriptor {
                slug: id.to_owned(),
                display_name: id.to_owned(),
                description: item["owned_by"].as_str().unwrap_or("openai").to_owned(),
                context_window: 128_000,
                default_reasoning_level: None,
                supported_reasoning_levels: Vec::new(),
                supports_images: true,
                visibility: "list".into(),
            });
        }
        out.sort_by(|a, b| a.slug.cmp(&b.slug));
    }

    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Router, routing::get};

    #[tokio::test]
    async fn isolated_and_cli_shared_are_independent_and_logout_never_touches_cli() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let iso_dir = temp.path().join("iso");
        let cli_dir = temp.path().join("cli");
        std::fs::create_dir_all(&iso_dir)?;
        std::fs::create_dir_all(&cli_dir)?;

        std::fs::write(
            iso_dir.join("auth.json"),
            serde_json::to_vec(&json!({
                "auth_mode": "apikey",
                "OPENAI_API_KEY": "sk-iso-test-key"
            }))?,
        )?;
        std::fs::write(
            cli_dir.join("auth.json"),
            serde_json::to_vec(&json!({
                "auth_mode": "apikey",
                "OPENAI_API_KEY": "sk-cli-test-key"
            }))?,
        )?;

        let app = Router::new().route(
            "/v1/models",
            get(|| async {
                axum::Json(json!({
                    "data": [
                        {"id": "gpt-5.4", "owned_by": "openai"},
                        {"id": "gpt-5.4-mini", "owned_by": "openai"}
                    ]
                }))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let svc = Service::for_tests(
            iso_dir.clone(),
            Some(cli_dir.clone()),
            format!("http://{addr}/backend-api"),
            format!("http://{addr}/backend-api/codex"),
            format!("http://{addr}/v1"),
        );

        let status = svc.status().await;
        assert_eq!(status["workbench_isolated"]["signed_in"], true);
        assert_eq!(status["codex_cli_shared"]["signed_in"], true);

        let iso = svc.resolve_auth(OpenAiAuthSource::WorkbenchIsolated).await?;
        assert_eq!(iso.bearer_token(), "sk-iso-test-key");
        let cli = svc.resolve_auth(OpenAiAuthSource::CodexCliShared).await?;
        assert_eq!(cli.bearer_token(), "sk-cli-test-key");

        let models = svc
            .list_models(OpenAiAuthSource::CodexCliShared, true)
            .await?;
        assert_eq!(models.len(), 2);
        assert_eq!(models[0].slug, "gpt-5.4");

        // Logout MUST remove only isolated credentials and preserve CLI auth.json untouched.
        let events = EventBus::default();
        svc.logout_isolated(&events).await?;
        let status_after = svc.status().await;
        assert_eq!(status_after["workbench_isolated"]["signed_in"], false);
        assert_eq!(status_after["codex_cli_shared"]["signed_in"], true);
        assert!(cli_dir.join("auth.json").exists());

        server.abort();
        Ok(())
    }

    #[test]
    fn parses_codex_backend_model_catalog_metadata() {
        let payload = json!({
            "models": [
                {
                    "slug": "gpt-5.4",
                    "display_name": "GPT-5.4",
                    "description": "Frontier model",
                    "context_window": 272000,
                    "default_reasoning_level": "medium",
                    "supported_reasoning_levels": [
                        {"effort": "low", "description": "fast"},
                        {"effort": "high", "description": "deep"}
                    ],
                    "input_modalities": ["text", "image"],
                    "visibility": "list"
                },
                {
                    "slug": "hidden-internal",
                    "visibility": "hide"
                }
            ]
        });
        let models = parse_models_catalog(&payload);
        assert_eq!(models.len(), 1);
        assert_eq!(models[0].slug, "gpt-5.4");
        assert_eq!(models[0].context_window, 272000);
        assert_eq!(models[0].supported_reasoning_levels, vec!["low", "high"]);
        assert!(models[0].supports_images);
    }
}
