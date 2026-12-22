pub mod antigravity_auth;
pub mod api;
pub mod artifacts;
pub mod attachments;
pub mod browser;
pub mod browser_media;
pub mod composer_predictions;
pub mod computer;
pub mod computer_history;
pub use nexus_config as config;
pub mod deliveries;
pub mod drafts;
pub use nexus_error as error;
pub use nexus_events as events;
mod execution;
pub mod external_editor;
mod file_tools;
pub mod forge;
pub mod gateway;
pub mod git_delivery;
pub mod git_review;
pub mod image_search;
pub mod integrations;
mod interaction_tools;
pub mod jsexec;
pub mod local_memory;
pub mod mcp;
pub mod mcp_apps;
pub mod mcp_elicitation;
pub mod media;
#[cfg(feature = "app-server")]
pub mod memory_worker;
pub mod messaging;
pub mod model_capabilities;
pub mod navigation;
pub mod nexus_tasks;
pub mod node_repl;
pub mod oauth_callback;
pub mod observability;
pub mod orchestrator;
#[cfg(feature = "app-server")]
pub mod openai_auth;
#[cfg(feature = "app-server")]
pub mod openai_upstream;
pub mod permissions;
pub mod plugin_git;
pub mod plugin_hooks;
pub mod plugin_sources;
pub mod plugins;
pub mod policy;
pub mod processes;
pub mod ptc;
pub use nexus_receipts as receipts;
pub mod recovery;
pub mod remote_hosts;
pub mod runtime;
pub mod schedules;
pub mod skillhub;
pub mod skills;
pub use nexus_store as store;
pub mod terminals;
pub mod tools;
pub use nexus_types as types;
pub mod wechat;
pub mod workspace;
pub mod worktree_snapshots;
pub mod worktrees;

use crate::config::ModelSettings;
use crate::runtime::Runtime;
use crate::store::Store;
use anyhow::Result;
use std::path::PathBuf;
use std::sync::{
    Arc, OnceLock,
    atomic::{AtomicBool, Ordering},
};
use std::time::Instant;
use tokio::sync::Mutex;

static BOOT_STAGES_ENABLED: AtomicBool = AtomicBool::new(false);
static BOOT_ORIGIN: OnceLock<Instant> = OnceLock::new();

/// Enable structured `WORKBENCH_BOOT_STAGE={...}` stderr progress lines for
/// process startup supervision and latency diagnostics.
pub fn enable_boot_stage_reporting() {
    let _ = BOOT_ORIGIN.set(Instant::now());
    BOOT_STAGES_ENABLED.store(true, Ordering::SeqCst);
}

pub fn emit_boot_stage(stage: &str) {
    if !BOOT_STAGES_ENABLED.load(Ordering::Relaxed) {
        return;
    }
    let elapsed_ms = BOOT_ORIGIN
        .get()
        .map(|origin| origin.elapsed().as_millis() as u64)
        .unwrap_or(0);
    eprintln!(
        "WORKBENCH_BOOT_STAGE={}",
        serde_json::json!({"stage": stage, "elapsed_ms": elapsed_ms})
    );
}

#[derive(Debug, Clone, Copy, Default)]
pub struct BootTimings {
    pub sqlite_ms: u64,
    pub recovery_ms: u64,
    pub subsystems_ms: u64,
    pub total_open_ms: u64,
}

pub struct Workbench {
    /// Trusted host-selected executable; never configurable by an API/model request.
    pub app_server_executable: PathBuf,
    pub desktop_token: std::sync::OnceLock<String>,
    pub(crate) nexus_tasks: nexus_tasks::Service,
    pub(crate) wechat: wechat::Service,
    pub public_origin: Option<url::Url>,
    pub browser: browser::BrowserService,
    pub computer: computer::ComputerService,
    pub computer_history: computer_history::Service,
    pub terminals: terminals::Terminals,
    pub store: Store,
    pub skillhub: skillhub::Service,
    pub model: Mutex<ModelSettings>,
    pub configuration_gate: tokio::sync::Semaphore,
    pub message_gate: tokio::sync::Semaphore,
    pub mcp_startups: Mutex<std::collections::HashMap<String, Arc<tokio::sync::Semaphore>>>,
    #[cfg(feature = "app-server")]
    pub memory_worker: memory_worker::Service,
    #[cfg(feature = "app-server")]
    pub openai_auth: Arc<openai_auth::Service>,
    pub antigravity_auth: Arc<antigravity_auth::Service>,
    pub orchestrator: Arc<orchestrator::Service>,
    pub runtime: Runtime,
    pub data: PathBuf,
    pub default_workspace: PathBuf,
    pub started_at: std::time::Instant,
    pub boot_generation: String,
    pub boot_timings: BootTimings,
}

/// Locate an external `codex` CLI executable for the optional Codex app-server runtime.
/// Returns an empty `PathBuf` when not installed so Nexus still starts cleanly for
/// Antigravity, browser/desktop tools, and direct OpenAI-compatible workflows.
pub fn resolve_external_codex_binary() -> PathBuf {
    let bin_name = if cfg!(windows) { "codex.exe" } else { "codex" };
    for env_key in ["NEXUS_CODEX_BIN", "WORKBENCH_CODEX_BIN"] {
        if let Ok(explicit) = std::env::var(env_key) {
            let p = PathBuf::from(explicit.trim());
            if p.is_file() {
                return p;
            }
        }
    }
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join(bin_name);
            if candidate.is_file() {
                return candidate;
            }
        }
    }
    for fallback in ["/opt/homebrew/bin/codex", "/usr/local/bin/codex"] {
        let candidate = PathBuf::from(fallback);
        if candidate.is_file() {
            return candidate;
        }
    }
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from) {
        for rel in [
            ".local/bin",
            ".volta/bin",
            ".bun/bin",
            ".npm-global/bin",
            "Library/pnpm",
        ] {
            let candidate = home.join(rel).join(bin_name);
            if candidate.is_file() {
                return candidate;
            }
        }
        // Check NVM-managed Node installations (newest version first) for macOS GUI launches.
        let nvm_root = home.join(".nvm/versions/node");
        if let Ok(entries) = std::fs::read_dir(nvm_root) {
            let mut versions: Vec<PathBuf> = entries
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.is_dir())
                .collect();
            versions.sort();
            for ver_dir in versions.into_iter().rev() {
                let candidate = ver_dir.join("bin").join(bin_name);
                if candidate.is_file() {
                    return candidate;
                }
            }
        }
    }
    PathBuf::new()
}

impl Workbench {
    pub fn effective_codex_binary(&self) -> Option<PathBuf> {
        (!self.app_server_executable.as_os_str().is_empty()
            && self.app_server_executable.is_file())
        .then(|| self.app_server_executable.clone())
    }
    pub fn receipt_ledger(&self, domain: &str) -> receipts::ReceiptLedger {
        receipts::ReceiptLedger::new(self.store.clone(), domain, self.boot_generation.clone())
    }

    pub fn open(data: PathBuf, workspace: PathBuf) -> Result<Arc<Self>> {
        Self::open_with_app_server(data, workspace, resolve_external_codex_binary())
    }
    pub fn open_with_app_server(
        data: PathBuf,
        workspace: PathBuf,
        app_server_executable: PathBuf,
    ) -> Result<Arc<Self>> {
        let open_started = Instant::now();
        if !app_server_executable.as_os_str().is_empty() {
            anyhow::ensure!(
                app_server_executable.is_absolute() && app_server_executable.is_file(),
                "外部 Codex CLI 服务程序路径无效"
            );
        }
        emit_boot_stage("data");
        std::fs::create_dir_all(&data)?;
        let data = data.canonicalize()?;
        emit_boot_stage("workspace");
        let workspace = workspace.canonicalize()?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&data, std::fs::Permissions::from_mode(0o700))?;
        }
        emit_boot_stage("sqlite");
        let sqlite_started = Instant::now();
        let store = Store::open(&data.join("workbench.sqlite"))?;
        let sqlite_ms = sqlite_started.elapsed().as_millis() as u64;
        let model = ModelSettings::load(&data)?;
        emit_boot_stage("recovery");
        let recovery_started = Instant::now();
        let _recovery = recovery::recover_store(&store, &workspace)?;
        let recovery_ms = recovery_started.elapsed().as_millis() as u64;
        emit_boot_stage("subsystems");
        let subsystems_started = Instant::now();
        let computer = computer::ComputerService::restore(
            store.entities("computer_pending")?,
            store.entities("computer_app_grant")?,
        );
        let app = Arc::new(Self {
            app_server_executable,
            desktop_token: std::sync::OnceLock::new(),
            nexus_tasks: Default::default(),
            wechat: Default::default(),
            public_origin: std::env::var("WORKBENCH_PUBLIC_ORIGIN")
                .ok()
                .map(|v| -> Result<url::Url> {
                    let u = url::Url::parse(&v)?;
                    anyhow::ensure!(
                        u.scheme() == "https"
                            && u.host_str().is_some()
                            && u.username().is_empty()
                            && u.password().is_none()
                            && u.path() == "/"
                            && u.query().is_none()
                            && u.fragment().is_none(),
                        "WORKBENCH_PUBLIC_ORIGIN 必须是纯HTTPS源"
                    );
                    Ok(u)
                })
                .transpose()?,
            browser: browser::BrowserService::with_data_dir(data.join("browser")),
            computer,
            computer_history: computer_history::Service::default(),
            terminals: terminals::Terminals::new(data.clone()),
            store,
            skillhub: skillhub::Service::new(
                &std::env::var("WORKBENCH_SKILLHUB_ORIGIN")
                    .unwrap_or_else(|_| "https://api.skillhub.cn".into()),
            )?,
            model: Mutex::new(model),
            configuration_gate: tokio::sync::Semaphore::new(1),
            message_gate: tokio::sync::Semaphore::new(1),
            mcp_startups: Default::default(),
            #[cfg(feature = "app-server")]
            memory_worker: memory_worker::Service::default(),
            #[cfg(feature = "app-server")]
            openai_auth: Arc::new(openai_auth::Service::new(&data)),
            antigravity_auth: Arc::new(antigravity_auth::Service::new()),
            orchestrator: Arc::new(orchestrator::Service::new()),
            runtime: Runtime::default(),
            data,
            default_workspace: workspace,
            started_at: std::time::Instant::now(),
            boot_generation: uuid::Uuid::new_v4().to_string(),
            boot_timings: BootTimings {
                sqlite_ms,
                recovery_ms,
                subsystems_ms: 0,
                total_open_ms: 0,
            },
        });
        schedules::recover(&app)?;
        computer_history::recover(&app)?;
        orchestrator::recover(&app)?;
        let subsystems_ms = subsystems_started.elapsed().as_millis() as u64;
        let total_open_ms = open_started.elapsed().as_millis() as u64;
        let mut app = app;
        if let Some(inner) = Arc::get_mut(&mut app) {
            inner.boot_timings = BootTimings {
                sqlite_ms,
                recovery_ms,
                subsystems_ms,
                total_open_ms,
            };
        }
        Ok(app)
    }
}
