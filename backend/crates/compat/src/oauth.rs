//! Standalone OpenAI OAuth PKCE + Device Code + Token Refresh + Local Credential Store (zero codex-login dep).
use crate::http_types::{AuthKeyringBackendKind, HttpClientFactory, OAuthCredentialsStoreMode};
use crate::protocol::auth::AuthMode;
use anyhow::{Result, ensure};
use axum::extract::{Query, State};
use axum::response::Html;
use axum::routing::get;
use axum::Router;
use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::sync::{Mutex, oneshot};

pub const CHATGPT_CODEX_BASE_URL: &str = "https://chatgpt.com/backend-api/codex";
const DEFAULT_OAUTH_CLIENT_ID: &str = "app_EMoamEEZ73f0CkXaXp7hrann";
const AUTH_ISSUER: &str = "https://auth.openai.com";

pub type AuthCredentialsStoreMode = OAuthCredentialsStoreMode;

pub fn oauth_client_id() -> String {
    std::env::var("NEXUS_OPENAI_OAUTH_CLIENT_ID")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| DEFAULT_OAUTH_CLIENT_ID.to_owned())
}

pub fn client_version_to_whole() -> String {
    "0.178.0".to_owned()
}

pub fn find_codex_home() -> Result<crate::path::AbsolutePathBuf> {
    if let Ok(explicit) = std::env::var("CODEX_HOME")
        && !explicit.trim().is_empty()
    {
        let p = PathBuf::from(explicit);
        let abs = if p.is_absolute() {
            p
        } else {
            std::env::current_dir()?.join(p)
        };
        return crate::path::AbsolutePathBuf::from_absolute_path(abs);
    }
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
        .ok_or_else(|| anyhow::anyhow!("无法定位用户 HOME 目录"))?;
    crate::path::AbsolutePathBuf::from_absolute_path(home.join(".codex"))
}

#[derive(Clone, Debug, Default)]
pub struct ModelInfo {
    pub slug: String,
    pub context_window: Option<u64>,
    pub supports_reasoning_summaries: bool,
    pub supports_images: bool,
}

pub fn model_info_from_slug(slug: &str) -> ModelInfo {
    let lower = slug.to_ascii_lowercase();
    let context_window = if lower.contains("gpt-5") || lower.contains("gpt-6") || lower.contains("codex") {
        Some(272_000)
    } else if lower.contains("o3") || lower.contains("o4") || lower.contains("gpt-4.1") {
        Some(200_000)
    } else {
        Some(128_000)
    };
    ModelInfo {
        slug: slug.to_owned(),
        context_window,
        supports_reasoning_summaries: lower.contains("gpt-5")
            || lower.contains("gpt-6")
            || lower.contains("o1")
            || lower.contains("o3")
            || lower.contains("o4")
            || lower.contains("codex"),
        supports_images: true,
    }
}

#[derive(Clone, Debug, Default)]
pub struct AuthRouteConfig {
    pub http_factory: HttpClientFactory,
}

impl AuthRouteConfig {
    pub fn from_http_client_factory(http_factory: HttpClientFactory) -> Self {
        Self { http_factory }
    }
}

#[derive(Clone, Debug, Default)]
pub struct LoginSuccessPage {
    pub html: Option<String>,
}

#[derive(Clone, Debug)]
pub struct ServerOptions {
    pub codex_home: PathBuf,
    pub client_id: String,
    pub forced_workspace_id: Option<String>,
    pub store_mode: AuthCredentialsStoreMode,
    pub keyring: AuthKeyringBackendKind,
    pub route_config: AuthRouteConfig,
    pub open_browser: bool,
    pub login_success_page: LoginSuccessPage,
}

impl ServerOptions {
    pub fn new(
        codex_home: PathBuf,
        client_id: String,
        forced_workspace_id: Option<String>,
        store_mode: AuthCredentialsStoreMode,
        keyring: AuthKeyringBackendKind,
        route_config: AuthRouteConfig,
    ) -> Self {
        Self {
            codex_home,
            client_id,
            forced_workspace_id,
            store_mode,
            keyring,
            route_config,
            open_browser: false,
            login_success_page: LoginSuccessPage::default(),
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct AuthFileTokens {
    #[serde(default)]
    id_token: Option<String>,
    #[serde(default)]
    access_token: Option<String>,
    #[serde(default)]
    #[allow(dead_code)]
    refresh_token: Option<String>,
    #[serde(default)]
    account_id: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
struct AuthFile {
    #[serde(rename = "OPENAI_API_KEY", default)]
    openai_api_key: Option<String>,
    #[serde(default)]
    tokens: Option<AuthFileTokens>,
    #[serde(default)]
    last_refresh: Option<String>,
}

#[derive(Clone, Debug)]
pub struct CodexAuth {
    mode: AuthMode,
    api_key: Option<String>,
    access_token: Option<String>,
    #[allow(dead_code)]
    refresh_token: Option<String>,
    account_id: Option<String>,
    email: Option<String>,
    plan_type: Option<String>,
}

fn decode_jwt_payload(jwt: &str) -> Option<Value> {
    let payload_b64 = jwt.split('.').nth(1)?;
    let bytes = URL_SAFE_NO_PAD
        .decode(payload_b64)
        .or_else(|_| STANDARD.decode(payload_b64))
        .ok()?;
    serde_json::from_slice(&bytes).ok()
}

impl CodexAuth {
    fn from_auth_file(file: &AuthFile) -> Option<Self> {
        if let Some(tokens) = &file.tokens
            && let Some(access) = tokens.access_token.as_deref().filter(|s| !s.trim().is_empty())
        {
            let claims = tokens
                .id_token
                .as_deref()
                .and_then(decode_jwt_payload)
                .or_else(|| decode_jwt_payload(access));
            let auth_claim = claims
                .as_ref()
                .and_then(|c| c.get("https://api.openai.com/auth"));
            let email = claims
                .as_ref()
                .and_then(|c| c.get("email").and_then(Value::as_str))
                .map(str::to_owned);
            let account_id = tokens.account_id.clone().or_else(|| {
                auth_claim
                    .and_then(|a| a.get("chatgpt_account_id").and_then(Value::as_str))
                    .map(str::to_owned)
            });
            let plan_type = auth_claim
                .and_then(|a| a.get("chatgpt_plan_type").and_then(Value::as_str))
                .map(str::to_owned);
            return Some(Self {
                mode: AuthMode::Chatgpt,
                api_key: None,
                access_token: Some(access.to_owned()),
                refresh_token: tokens.refresh_token.clone(),
                account_id,
                email,
                plan_type,
            });
        }
        if let Some(key) = file
            .openai_api_key
            .as_deref()
            .filter(|s| !s.trim().is_empty())
        {
            return Some(Self {
                mode: AuthMode::ApiKey,
                api_key: Some(key.to_owned()),
                access_token: None,
                refresh_token: None,
                account_id: None,
                email: None,
                plan_type: None,
            });
        }
        None
    }

    pub fn auth_mode(&self) -> AuthMode {
        self.mode
    }

    pub fn api_key(&self) -> Option<&str> {
        self.api_key.as_deref()
    }

    pub fn get_token(&self) -> Result<String> {
        self.access_token
            .clone()
            .or_else(|| self.api_key.clone())
            .ok_or_else(|| anyhow::anyhow!("OpenAI 凭据令牌缺失"))
    }

    pub fn get_account_id(&self) -> Option<String> {
        self.account_id.clone()
    }

    pub fn get_account_email(&self) -> Option<String> {
        self.email.clone()
    }

    pub fn account_plan_type(&self) -> Option<String> {
        self.plan_type.clone()
    }
}

pub struct AuthManager {
    home: PathBuf,
    current: Mutex<Option<CodexAuth>>,
}

impl AuthManager {
    #[allow(clippy::too_many_arguments)]
    pub async fn new(
        home: PathBuf,
        _enable_codex_api_key_env: bool,
        _store_mode: AuthCredentialsStoreMode,
        _forced_workspace_id: Option<String>,
        _chatgpt_base_url: Option<String>,
        _keyring: AuthKeyringBackendKind,
        _route_config: AuthRouteConfig,
    ) -> Self {
        let initial = load_auth_file(&home).and_then(|f| CodexAuth::from_auth_file(&f));
        Self {
            home,
            current: Mutex::new(initial),
        }
    }

    pub async fn auth(&self) -> Option<CodexAuth> {
        self.current.lock().await.clone()
    }

    pub async fn reload(&self) {
        let loaded = load_auth_file(&self.home).and_then(|f| CodexAuth::from_auth_file(&f));
        *self.current.lock().await = loaded;
    }

    pub async fn refresh_token(&self) -> Result<()> {
        let file = load_auth_file(&self.home)
            .ok_or_else(|| anyhow::anyhow!("未找到本地 auth.json 凭据"))?;
        let refresh = file
            .tokens
            .as_ref()
            .and_then(|t| t.refresh_token.clone())
            .filter(|s| !s.trim().is_empty())
            .ok_or_else(|| anyhow::anyhow!("缺少 refresh_token，请重新登录"))?;
        let client = reqwest::Client::new();
        let resp = client
            .post(format!("{AUTH_ISSUER}/oauth/token"))
            .json(&json!({
                "client_id": oauth_client_id(),
                "grant_type": "refresh_token",
                "refresh_token": refresh,
                "scope": "openid profile email"
            }))
            .send()
            .await?;
        ensure!(
            resp.status().is_success(),
            "刷新令牌失败（HTTP {}）",
            resp.status()
        );
        let body: Value = resp.json().await?;
        let new_access = body["access_token"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("刷新响应缺少 access_token"))?
            .to_owned();
        let new_id = body["id_token"]
            .as_str()
            .map(str::to_owned)
            .or_else(|| file.tokens.as_ref().and_then(|t| t.id_token.clone()));
        let new_refresh = body["refresh_token"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or(refresh);
        let updated = AuthFile {
            openai_api_key: file.openai_api_key,
            tokens: Some(AuthFileTokens {
                id_token: new_id,
                access_token: Some(new_access),
                refresh_token: Some(new_refresh),
                account_id: file.tokens.and_then(|t| t.account_id),
            }),
            last_refresh: Some(chrono::Utc::now().to_rfc3339()),
        };
        write_auth_file(&self.home, &updated)?;
        self.reload().await;
        Ok(())
    }
}

fn load_auth_file(home: &Path) -> Option<AuthFile> {
    let bytes = std::fs::read(home.join("auth.json")).ok()?;
    serde_json::from_slice(&bytes).ok()
}

fn write_auth_file(home: &Path, file: &AuthFile) -> Result<()> {
    std::fs::create_dir_all(home)?;
    let path = home.join("auth.json");
    let bytes = serde_json::to_vec_pretty(file)?;
    std::fs::write(&path, bytes)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

#[derive(Clone)]
pub struct ShutdownHandle {
    tx: Arc<Mutex<Option<oneshot::Sender<()>>>>,
}

impl ShutdownHandle {
    pub fn shutdown(&self) {
        if let Ok(mut guard) = self.tx.try_lock()
            && let Some(tx) = guard.take()
        {
            let _ = tx.send(());
        }
    }
}

pub struct LoginServer {
    pub auth_url: String,
    cancel: ShutdownHandle,
    done_rx: oneshot::Receiver<Result<()>>,
}

impl LoginServer {
    pub fn cancel_handle(&self) -> ShutdownHandle {
        self.cancel.clone()
    }

    pub async fn block_until_done_with_callback_result(self) -> Result<()> {
        self.done_rx
            .await
            .map_err(|_| anyhow::anyhow!("登录回调服务意外中断"))?
    }
}

#[derive(Clone)]
struct OAuthCallbackState {
    expected_state: String,
    code_verifier: String,
    redirect_uri: String,
    client_id: String,
    codex_home: PathBuf,
    done_tx: Arc<Mutex<Option<oneshot::Sender<Result<()>>>>>,
    shutdown_tx: Arc<Mutex<Option<oneshot::Sender<()>>>>,
}

pub fn run_login_server(opts: ServerOptions) -> Result<LoginServer> {
    let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
    listener.set_nonblocking(true)?;
    let port = listener.local_addr()?.port();
    let redirect_uri = format!("http://localhost:{port}/auth/callback");

    let verifier_bytes = uuid::Uuid::new_v4().as_bytes().repeat(2);
    let code_verifier = URL_SAFE_NO_PAD.encode(&verifier_bytes);
    let challenge_hash = Sha256::digest(code_verifier.as_bytes());
    let code_challenge = URL_SAFE_NO_PAD.encode(challenge_hash);
    let state_token = URL_SAFE_NO_PAD.encode(uuid::Uuid::new_v4().as_bytes());

    let mut auth_url = url::Url::parse(&format!("{AUTH_ISSUER}/oauth/authorize"))?;
    auth_url
        .query_pairs_mut()
        .append_pair("response_type", "code")
        .append_pair("client_id", &opts.client_id)
        .append_pair("redirect_uri", &redirect_uri)
        .append_pair("scope", "openid profile email offline_access")
        .append_pair("code_challenge", &code_challenge)
        .append_pair("code_challenge_method", "S256")
        .append_pair("id_token_add_organizations", "true")
        .append_pair("codex_cli_simplified_flow", "true")
        .append_pair("state", &state_token);

    let (done_tx, done_rx) = oneshot::channel();
    let (shutdown_tx, shutdown_rx) = oneshot::channel();
    let shutdown_arc = Arc::new(Mutex::new(Some(shutdown_tx)));
    let cancel = ShutdownHandle {
        tx: shutdown_arc.clone(),
    };

    let cb_state = OAuthCallbackState {
        expected_state: state_token,
        code_verifier,
        redirect_uri,
        client_id: opts.client_id,
        codex_home: opts.codex_home,
        done_tx: Arc::new(Mutex::new(Some(done_tx))),
        shutdown_tx: shutdown_arc,
    };

    let app = Router::new()
        .route(
            "/auth/callback",
            get(
                |State(st): State<OAuthCallbackState>,
                 Query(params): Query<HashMap<String, String>>| async move {
                    let outcome = handle_oauth_callback(&st, params).await;
                    let html = match &outcome {
                        Ok(()) => "<html><body><h2>Nexus 登录成功</h2><p>可以关闭此页面返回应用。</p></body></html>".to_owned(),
                        Err(e) => format!("<html><body><h2>登录失败</h2><p>{e}</p></body></html>"),
                    };
                    if let Some(tx) = st.done_tx.lock().await.take() {
                        let _ = tx.send(outcome);
                    }
                    if let Some(tx) = st.shutdown_tx.lock().await.take() {
                        let _ = tx.send(());
                    }
                    Html(html)
                },
            ),
        )
        .with_state(cb_state);

    tokio::spawn(async move {
        if let Ok(tokio_listener) = tokio::net::TcpListener::from_std(listener) {
            let _ = axum::serve(tokio_listener, app)
                .with_graceful_shutdown(async move {
                    let _ = shutdown_rx.await;
                })
                .await;
        }
    });

    Ok(LoginServer {
        auth_url: auth_url.to_string(),
        cancel,
        done_rx,
    })
}

async fn handle_oauth_callback(
    st: &OAuthCallbackState,
    params: HashMap<String, String>,
) -> Result<()> {
    if let Some(err) = params.get("error") {
        anyhow::bail!("OAuth 错误：{err}");
    }
    let state = params
        .get("state")
        .ok_or_else(|| anyhow::anyhow!("回调缺少 state"))?;
    ensure!(state == &st.expected_state, "OAuth state 校验失败");
    let code = params
        .get("code")
        .ok_or_else(|| anyhow::anyhow!("回调缺少 code"))?;
    let client = reqwest::Client::new();
    let resp = client
        .post(format!("{AUTH_ISSUER}/oauth/token"))
        .form(&[
            ("grant_type", "authorization_code"),
            ("code", code.as_str()),
            ("redirect_uri", st.redirect_uri.as_str()),
            ("client_id", st.client_id.as_str()),
            ("code_verifier", st.code_verifier.as_str()),
        ])
        .send()
        .await?;
    ensure!(
        resp.status().is_success(),
        "交换令牌失败（HTTP {}）",
        resp.status()
    );
    let body: Value = resp.json().await?;
    let access_token = body["access_token"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("令牌响应缺少 access_token"))?
        .to_owned();
    let id_token = body["id_token"].as_str().map(str::to_owned);
    let refresh_token = body["refresh_token"].as_str().map(str::to_owned);
    let account_id = id_token
        .as_deref()
        .and_then(decode_jwt_payload)
        .and_then(|c| {
            c.get("https://api.openai.com/auth")
                .and_then(|a| a.get("chatgpt_account_id"))
                .and_then(Value::as_str)
                .map(str::to_owned)
        });
    write_auth_file(
        &st.codex_home,
        &AuthFile {
            openai_api_key: None,
            tokens: Some(AuthFileTokens {
                id_token,
                access_token: Some(access_token),
                refresh_token,
                account_id,
            }),
            last_refresh: Some(chrono::Utc::now().to_rfc3339()),
        },
    )?;
    Ok(())
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DeviceCode {
    pub verification_url: String,
    pub user_code: String,
    pub device_auth_id: String,
    pub interval: u64,
}

pub async fn request_device_code(opts: &ServerOptions) -> Result<DeviceCode> {
    let client = opts.route_config.http_factory.build()?;
    let resp = client
        .post(format!("{AUTH_ISSUER}/api/accounts/deviceauth/usercode"))
        .json(&json!({ "client_id": opts.client_id }))
        .send()
        .await?;
    ensure!(
        resp.status().is_success(),
        "请求设备登录码失败（HTTP {}）",
        resp.status()
    );
    let body: Value = resp.json().await?;
    Ok(DeviceCode {
        verification_url: format!("{AUTH_ISSUER}/codex/device"),
        user_code: body["user_code"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("设备码响应缺少 user_code"))?
            .to_owned(),
        device_auth_id: body["device_auth_id"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("设备码响应缺少 device_auth_id"))?
            .to_owned(),
        interval: body["interval"]
            .as_str()
            .and_then(|s| s.parse().ok())
            .or_else(|| body["interval"].as_u64())
            .unwrap_or(5)
            .max(3),
    })
}

pub async fn complete_device_code_login(opts: ServerOptions, code: DeviceCode) -> Result<()> {
    let client = opts.route_config.http_factory.build()?;
    let poll_interval = std::time::Duration::from_secs(code.interval);
    loop {
        tokio::time::sleep(poll_interval).await;
        let resp = client
            .post(format!("{AUTH_ISSUER}/api/accounts/deviceauth/token"))
            .json(&json!({
                "device_auth_id": code.device_auth_id,
                "user_code": code.user_code,
            }))
            .send()
            .await?;
        if resp.status().as_u16() == 403 || resp.status().as_u16() == 404 {
            continue;
        }
        ensure!(
            resp.status().is_success(),
            "设备码轮询失败（HTTP {}）",
            resp.status()
        );
        let body: Value = resp.json().await?;
        let auth_code = body["authorization_code"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("缺少 authorization_code"))?;
        let code_verifier = body["code_verifier"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("缺少 code_verifier"))?;
        let token_resp = client
            .post(format!("{AUTH_ISSUER}/oauth/token"))
            .form(&[
                ("grant_type", "authorization_code"),
                ("code", auth_code),
                ("redirect_uri", &format!("{AUTH_ISSUER}/deviceauth/callback")),
                ("client_id", opts.client_id.as_str()),
                ("code_verifier", code_verifier),
            ])
            .send()
            .await?;
        ensure!(
            token_resp.status().is_success(),
            "设备码交换令牌失败（HTTP {}）",
            token_resp.status()
        );
        let tok: Value = token_resp.json().await?;
        let access_token = tok["access_token"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("缺少 access_token"))?
            .to_owned();
        let id_token = tok["id_token"].as_str().map(str::to_owned);
        let refresh_token = tok["refresh_token"].as_str().map(str::to_owned);
        write_auth_file(
            &opts.codex_home,
            &AuthFile {
                openai_api_key: None,
                tokens: Some(AuthFileTokens {
                    id_token,
                    access_token: Some(access_token),
                    refresh_token,
                    account_id: None,
                }),
                last_refresh: Some(chrono::Utc::now().to_rfc3339()),
            },
        )?;
        return Ok(());
    }
}

pub async fn logout_with_revoke(
    codex_home: &Path,
    _store_mode: AuthCredentialsStoreMode,
    _keyring: AuthKeyringBackendKind,
    _route_config: &AuthRouteConfig,
) -> Result<bool> {
    let path = codex_home.join("auth.json");
    if path.is_file() {
        std::fs::remove_file(path)?;
        return Ok(true);
    }
    Ok(false)
}
