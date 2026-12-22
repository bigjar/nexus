//! A desktop pair delegates text tasks to one explicitly granted project.
//! No inbound listener and no remote access to the Workbench HTTP API.
mod account;
use account::Account;
mod manual;
mod receiver;
mod wire;

use crate::{
    Workbench,
    types::Permission,
    workspace::{Scope, project_roots},
};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::sync::{Mutex, RwLock};
use tokio_util::sync::CancellationToken;
use wire::Wire;

#[derive(Clone, Serialize, Deserialize)]
struct Target {
    device: String,
    name: String,
    permission: Permission,
}

#[derive(Clone, Serialize, Deserialize)]
struct Grant {
    project: String,
    fingerprint: String,
    #[serde(default)]
    all_projects: bool,
}

#[derive(Clone, Serialize, Deserialize)]
struct Config {
    origin: String,
    token: String,
    secret: String,
    target: Target,
    // Only the receiver has a grant. The sender cannot choose a path or mode.
    grant: Option<Grant>,
}

struct Link {
    config: Config,
    wire: Wire,
    cancel: CancellationToken,
}

impl Link {
    fn new(config: Config) -> Result<Arc<Self>> {
        ensure!(
            config.target.permission != Permission::FullAccess,
            "接单不支持完全访问"
        );
        let wire = Wire::new(&config.origin, &config.token, &config.secret)?;
        Ok(Arc::new(Self {
            config,
            wire,
            cancel: CancellationToken::new(),
        }))
    }

    fn id(&self) -> &str {
        &self.wire.channel[..24]
    }

    fn label(&self) -> String {
        let mode = if self.config.target.permission == Permission::ReadOnly {
            "只读"
        } else {
            "工作区写入"
        };
        format!(
            "{} · {} · {mode}",
            self.config.target.device, self.config.target.name
        )
    }

    fn view(&self) -> Value {
        json!({"role":if self.config.grant.is_some(){"receiver"}else{"sender"},"pair_id":self.id(),
            "target":self.config.target,"origin":self.config.origin})
    }
}

#[derive(Default)]
pub(crate) struct Service {
    pub(crate) pending: Mutex<std::collections::HashMap<String, CancellationToken>>,
    account: RwLock<Option<Arc<Account>>>,
    error: RwLock<Option<String>>,
    current: RwLock<Option<Arc<Link>>>,
    // Linearize revocation against admission, without holding a config lock during polling.
    gate: Mutex<()>,
}

fn path(app: &Workbench) -> std::path::PathBuf {
    app.data.join("nexus-tasks.json")
}

async fn clear(app: &Workbench) {
    if let Some(acc) = app.nexus_tasks.account.write().await.take() {
        acc.cancel.cancel()
    }
    if let Some(link) = app.nexus_tasks.current.write().await.take() {
        link.cancel.cancel()
    }
    *app.nexus_tasks.error.write().await = None;
}

async fn activate(app: &Arc<Workbench>, account: Account) -> Result<()> {
    let wire = account.wire()?;
    let account = Arc::new(account);
    let receiver = account
        .receiver
        .as_ref()
        .map(|config| -> Result<_> { Ok((Link::new(config.clone())?, account.announce(config)?)) })
        .transpose()?;
    clear(app).await;
    *app.nexus_tasks.account.write().await = Some(account.clone());
    if let Some((link, announcement)) = receiver {
        *app.nexus_tasks.current.write().await = Some(link.clone());
        tokio::spawn(receiver::listen(Arc::downgrade(app), link, announcement));
    } else {
        tokio::spawn(account::follow(Arc::downgrade(app), account, wire));
    }
    Ok(())
}

pub async fn restore(app: &Arc<Workbench>) -> Result<()> {
    let file = path(app);
    if app.desktop_token.get().is_none() || app.public_origin.is_some() || !file.exists() {
        return Ok(());
    }
    let meta = std::fs::symlink_metadata(&file)?;
    ensure!(meta.is_file() && meta.len() < 32768, "任务配对配置无效");
    let config: Account = serde_json::from_slice(&std::fs::read(file)?)?;
    activate(app, config).await
}

pub async fn shutdown(app: &Workbench) {
    let _gate = app.nexus_tasks.gate.lock().await;
    clear(app).await;
}

pub(super) fn default_device_name() -> String {
    #[cfg(target_os = "macos")]
    if let Ok(out) = std::process::Command::new("scutil")
        .args(["--get", "ComputerName"])
        .output()
        && out.status.success()
    {
        let name = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if !name.is_empty() && name.chars().count() <= 48 && !name.chars().any(char::is_control) {
            return name;
        }
    }
    if let Ok(host) = std::env::var("HOSTNAME").or_else(|_| std::env::var("COMPUTERNAME")) {
        let trimmed = host.trim().to_string();
        if !trimmed.is_empty() && trimmed.chars().count() <= 48 {
            return trimmed;
        }
    }
    "我的电脑".to_string()
}

pub(super) fn projects(app: &Workbench) -> Result<Value> {
    let mut entries = Vec::new();
    for p in app.store.entities("project")? {
        if p["closed"] == true || p["projectless"] == true {
            continue;
        }
        let Some(id) = p["id"].as_str() else { continue };
        let Ok(scope) = Scope::resolve(app, id, "") else {
            continue;
        };
        let Ok(fingerprint) = project_roots::fingerprint(app, id, &scope.root) else {
            continue;
        };
        entries.push(json!({
            "id": id,
            "name": p["name"],
            "path": scope.root,
            "folders": project_roots::folders(app, &p)?,
            "fingerprint": fingerprint,
            "permission_preset": crate::workspace::project_permissions::read(&p)
        }));
    }
    Ok(json!(entries))
}

pub(super) fn default_project_parent(app: &Workbench) -> Option<String> {
    if let Ok(scope) = Scope::resolve(app, "default", "") {
        if let Some(parent) = scope.root.parent() {
            return parent.to_str().map(ToString::to_string);
        }
    }
    if let Ok(list) = app.store.entities("project") {
        for p in list {
            if p["closed"] == true || p["projectless"] == true {
                continue;
            }
            if let Some(id) = p["id"].as_str()
                && let Ok(scope) = Scope::resolve(app, id, "")
                && let Some(parent) = scope.root.parent()
                && let Some(s) = parent.to_str()
            {
                return Some(s.to_string());
            }
        }
    }
    std::env::var("HOME").ok()
}

async fn snapshot(app: &Workbench) -> Result<Value> {
    let Some(account) = app.nexus_tasks.account.read().await.clone() else {
        return Ok(json!({"role":"off"}));
    };
    let mut view = app
        .nexus_tasks
        .current
        .read()
        .await
        .as_ref()
        .map(|l| l.view())
        .unwrap_or_else(|| json!({"role":"waiting"}));
    view["username"] = json!(account.username);
    view["origin"] = json!(account.origin);
    view["session"] = json!(account.id());
    view["error"] = json!(app.nexus_tasks.error.read().await.clone());
    if view["role"] == "waiting" {
        view["projects"] = projects(app)?;
        view["default_device"] = json!(default_device_name());
    }
    Ok(view)
}

pub(crate) async fn settings(app: Arc<Workbench>, body: Value) -> Result<Value> {
    let service = &app.nexus_tasks;
    let action = body["action"].as_str().unwrap_or("view");
    let _gate = service.gate.lock().await;
    if matches!(action, "devices" | "select" | "send") {
        return manual::handle(&app, action, &body).await;
    }
    if action == "view" {
        return snapshot(&app).await;
    }
    let current = service.account.read().await.clone();
    let next = if matches!(action, "register" | "login") {
        ensure!(current.is_none(), "请先退出当前账号");
        Account::login(action, &body).await?
    } else {
        let account = current.context("请先登录")?;
        ensure!(body["session"] == account.id(), "登录状态已改变，请刷新");
        let wire = account.wire()?;
        if action == "logout" {
            std::fs::remove_file(path(&app))?;
            clear(&app).await;
            let confirmed = tokio::time::timeout(
                std::time::Duration::from_secs(4),
                wire.post("logout", json!({})),
            )
            .await
            .is_ok_and(|r| r.is_ok());
            return Ok(json!({"role":"off","logout_confirmed":confirmed}));
        }
        if action == "test" {
            let link = service
                .current
                .read()
                .await
                .clone()
                .context("尚未发现接单电脑")?;
            ensure!(link.config.grant.is_none(), "请在派单端检测连接");
            let info = link.wire.ask(json!({"action":"ping"})).await?;
            ensure!(
                info["target"] == json!(link.config.target),
                "对方项目或权限已更改"
            );
            return snapshot(&app).await;
        }
        let mut next = (*account).clone();
        next.cancel = CancellationToken::new();
        if action == "disable" {
            ensure!(next.receiver.is_some(), "本机未开启远控");
            next.receiver = None;
        } else if action == "quick_receive" {
            ensure!(next.receiver.is_none(), "本机已开启远控");
            let device = body["device"]
                .as_str()
                .map(str::trim)
                .filter(|s| {
                    !s.is_empty() && s.chars().count() <= 48 && !s.chars().any(char::is_control)
                })
                .map(ToString::to_string)
                .unwrap_or_else(default_device_name);
            let permission: Permission = body
                .get("permission")
                .filter(|v| !v.is_null())
                .map(|v| serde_json::from_value(v.clone()))
                .transpose()?
                .unwrap_or(Permission::WorkspaceWrite);
            ensure!(permission != Permission::FullAccess, "不能授权完全访问");
            let config = Config {
                origin: account.origin.clone(),
                token: account.token.clone(),
                secret: wire::new_secret(),
                target: Target {
                    device,
                    name: "全部项目".to_string(),
                    permission,
                },
                grant: Some(Grant {
                    project: "*".into(),
                    fingerprint: String::new(),
                    all_projects: true,
                }),
            };
            wire.post("claim", json!({"announcement":account.announce(&config)?}))
                .await?;
            next.receiver = Some(config)
        } else {
            ensure!(
                action == "receive" && next.receiver.is_none() && body["reviewed"] == true,
                "请确认接单授权"
            );
            let device = body["device"]
                .as_str()
                .map(str::trim)
                .filter(|s| {
                    !s.is_empty() && s.chars().count() <= 48 && !s.chars().any(char::is_control)
                })
                .context("请填写本机名称")?
                .to_string();
            let project = body["project"].as_str().context("请选择项目")?.to_string();
            let all_projects = project == "*" || body["all_projects"] == true;
            let (name, grant) = if all_projects {
                (
                    "全部项目".to_string(),
                    Grant {
                        project: "*".into(),
                        fingerprint: String::new(),
                        all_projects: true,
                    },
                )
            } else {
                let list = projects(&app)?;
                let selected = list
                    .as_array()
                    .and_then(|v| v.iter().find(|p| p["id"] == project))
                    .context("项目不可用")?;
                ensure!(
                    selected["fingerprint"] == body["fingerprint"],
                    "项目授权已变化，请刷新"
                );
                let fingerprint = selected["fingerprint"]
                    .as_str()
                    .context("项目授权无效")?
                    .to_string();
                let name = selected["name"]
                    .as_str()
                    .unwrap_or(&project)
                    .chars()
                    .take(80)
                    .collect();
                (
                    name,
                    Grant {
                        project,
                        fingerprint,
                        all_projects: false,
                    },
                )
            };
            let permission: Permission = serde_json::from_value(body["permission"].clone())?;
            ensure!(permission != Permission::FullAccess, "不能授权完全访问");
            let config = Config {
                origin: account.origin.clone(),
                token: account.token.clone(),
                secret: wire::new_secret(),
                target: Target {
                    device,
                    name,
                    permission,
                },
                grant: Some(grant),
            };
            wire.post("claim", json!({"announcement":account.announce(&config)?}))
                .await?;
            next.receiver = Some(config)
        }
        next
    };
    crate::config::atomic_write(&path(&app), &serde_json::to_vec(&next)?, true)?;
    let release = if action == "disable" {
        Some(next.wire()?)
    } else {
        None
    };
    activate(&app, next).await?;
    if let Some(wire) = release {
        let _ = tokio::time::timeout(
            std::time::Duration::from_secs(4),
            wire.post("release", json!({})),
        )
        .await;
    }
    snapshot(&app).await
}
