//! Explicit host operations. No model tool can merge or remove a workspace.
use crate::{
    Workbench,
    policy::Progress,
    runtime::{Budget, RunContext},
    types::RunRequest,
};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
    sync::Arc,
};
use tokio::sync::Mutex;

fn manager(app: &Workbench) -> nexus_compat::git::WorktreeManager {
    nexus_compat::git::WorktreeManager::new(nexus_compat::git::WorktreeSettings {
        root: app.data.join("worktrees"),
        auto_cleanup_enabled: false,
        keep_count: nexus_compat::git::DEFAULT_WORKTREE_KEEP_COUNT,
    })
}

/// Validate both historical flat bindings and official bucket/repository layouts.
pub fn bound_root(app: &Workbench, item: &Value, source: &Path) -> Result<std::path::PathBuf> {
    ensure!(
        !matches!(item["status"].as_str(), Some("removed" | "archived")),
        "独立工作目录已移除或归档，请先恢复"
    );
    let saved_root = std::path::PathBuf::from(item["root"].as_str().unwrap_or(""));
    let root = saved_root.canonicalize()?;
    ensure!(saved_root == root, "worktree 路径被链接或重定向");
    ensure!(
        std::path::PathBuf::from(item["source"].as_str().unwrap_or("")).canonicalize()? == source,
        "工作目录源身份不符"
    );
    let source_identity = nexus_compat::git::repository_identity(source)
        .ok_or_else(|| anyhow::anyhow!("源仓库身份无效"))?;
    let identity = nexus_compat::git::repository_identity(&root)
        .ok_or_else(|| anyhow::anyhow!("worktree 仓库身份无效"))?;
    ensure!(
        identity.common_dir == source_identity.common_dir,
        "worktree 属于其他仓库"
    );
    let managed = app.data.join("worktrees").canonicalize()?;
    if item["manager"] == "codex" {
        let checkout = std::path::PathBuf::from(item["checkout_root"].as_str().unwrap_or(""))
            .canonicalize()?;
        ensure!(
            checkout.parent().and_then(Path::parent) == Some(managed.as_path())
                && root == checkout.join(&source_identity.relative_cwd)
                && identity.relative_cwd == source_identity.relative_cwd,
            "官方 worktree 布局或 cwd 变化"
        );
    } else {
        ensure!(
            root.parent() == Some(managed.as_path()),
            "旧 worktree 登记身份不符"
        );
    }
    Ok(root)
}

pub async fn create_binding(
    app: &Workbench,
    source: &Path,
    key: &str,
    base: &str,
) -> Result<Value> {
    let directory = app.data.join("worktrees");
    match std::fs::symlink_metadata(&directory) {
        Ok(metadata) => ensure!(
            metadata.is_dir() && !metadata.is_symlink(),
            "托管 worktree 根目录不能重定向"
        ),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            std::fs::create_dir(&directory)?
        }
        Err(error) => return Err(error.into()),
    }
    ensure!(
        directory.canonicalize()? == directory,
        "托管 worktree 根目录身份变化"
    );
    let manager = manager(app);
    let source = source.to_owned();
    let key = key.to_owned();
    let base = base.to_owned();
    tokio::task::spawn_blocking(move || {
        let checkout = manager.create(&nexus_compat::git::CreateWorktree { source_cwd: source.clone(), base: Some(base) })?;
        manager.bind_thread(&checkout.root, &key)?;
        Ok(json!({"id":key,"root":checkout.cwd,"checkout_root":checkout.root,"source":source,"base":checkout.head_sha,"status":"active","manager":"codex"}))
    }).await?
}

/// Ensure `source` is an initialized Git repository with at least one commit,
/// automatically running `git init` and creating a baseline commit if needed,
/// and return the resolved `HEAD` commit SHA.
pub async fn ensure_git_repository(source: &Path) -> Result<String> {
    if let Ok(out) = git(source, &["rev-parse", "--verify", "HEAD"], None).await {
        let sha = String::from_utf8(out)?.trim().to_owned();
        if !sha.is_empty() {
            return Ok(sha);
        }
    }

    ensure!(
        source.parent().is_some(),
        "不能在文件系统根目录自动初始化 Git 仓库"
    );
    if let Some(home) = std::env::var_os("HOME").map(std::path::PathBuf::from)
        && let Ok(home_canon) = home.canonicalize()
    {
        ensure!(
            source != home_canon,
            "不能在用户主目录自动初始化 Git 仓库，请打开具体项目子目录"
        );
    }

    let inside_repo = git(source, &["rev-parse", "--is-inside-work-tree"], None)
        .await
        .ok()
        .and_then(|out| String::from_utf8(out).ok())
        .is_some_and(|s| s.trim() == "true");

    if !inside_repo && git(source, &["init", "-b", "main"], None).await.is_err() {
        git(source, &["init"], None).await?;
    }

    git(source, &["add", "-A"], None).await?;
    git(
        source,
        &[
            "-c",
            "user.name=NEXUS",
            "-c",
            "user.email=nexus@local",
            "-c",
            "commit.gpgsign=false",
            "commit",
            "--allow-empty",
            "-m",
            "chore: initialize NEXUS repository",
        ],
        None,
    )
    .await?;

    let sha = String::from_utf8(git(source, &["rev-parse", "--verify", "HEAD"], None).await?)?
        .trim()
        .to_owned();
    ensure!(!sha.is_empty(), "自动初始化 Git 仓库后仍无法读取有效 HEAD");
    Ok(sha)
}

pub async fn ensure_binding(
    app: &Workbench,
    source: &Path,
    key: &str,
) -> Result<std::path::PathBuf> {
    if let Some(item) = app.store.entity("worktree_binding", key)? {
        return bound_root(app, &item, source);
    }
    ensure!(
        app.store.entity("worktree_allocation", key)?.is_none(),
        "工作目录分配未确认，禁止自动重试，请核对托管目录"
    );
    let base = ensure_git_repository(source).await?;
    app.store.put(
        "worktree_allocation",
        key,
        json!({"id":key,"status":"executing","source":source,"base":base}),
    )?;
    let result = create_binding(app, source, key, &base).await;
    match result {
        Ok(item) => {
            let root = bound_root(app, &item, source)?;
            app.store.put_entities(&[
                ("worktree_binding".into(), key.into(), item.clone()),
                (
                    "worktree_allocation".into(),
                    key.into(),
                    json!({"id":key,"status":"completed","binding":item}),
                ),
            ])?;
            Ok(root)
        }
        Err(error) => {
            app.store.put(
                "worktree_allocation",
                key,
                json!({"id":key,"status":"unknown","source":source,"error":error.to_string()}),
            )?;
            Err(error)
        }
    }
}

pub async fn git(root: &Path, args: &[&str], index: Option<&Path>) -> Result<Vec<u8>> {
    let mut command = tokio::process::Command::new("git");
    let mut filters = tokio::process::Command::new("git");
    for (name, _) in std::env::vars_os() {
        if name.to_str().is_some_and(|s| s.starts_with("GIT_")) {
            command.env_remove(&name);
            filters.env_remove(name);
        }
    }
    // Reviewing/snapshotting files must not execute repository/user clean, smudge,
    // process filters. Disable every configured filter, including arbitrary names.
    let configured = tokio::time::timeout(
        std::time::Duration::from_secs(10),
        filters
            .args([
                "-c",
                "core.fsmonitor=false",
                "-c",
                "core.hooksPath=/dev/null",
                "config",
                "--null",
                "--name-only",
                "--get-regexp",
                "^filter\\..*\\.(clean|smudge|process|required)$",
            ])
            .current_dir(root)
            .kill_on_drop(true)
            .output(),
    )
    .await??;
    ensure!(
        configured.status.success() || configured.status.code() == Some(1),
        "无法核对Git过滤器配置"
    );
    ensure!(configured.stdout.len() <= 65536, "Git过滤器配置过大");
    let keys = String::from_utf8(configured.stdout)?;
    let prefixes = keys
        .split('\0')
        .filter_map(|key| key.rsplit_once('.').map(|(prefix, _)| prefix))
        .collect::<HashSet<_>>();
    command.envs(nexus_compat::git::git_config_override_env(
        prefixes.into_iter().flat_map(|prefix| {
            [
                (format!("{prefix}.clean"), String::new()),
                (format!("{prefix}.smudge"), String::new()),
                (format!("{prefix}.process"), String::new()),
                (format!("{prefix}.required"), "false".to_owned()),
            ]
        }),
    ));
    command
        .args([
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.fsmonitor=false",
        ])
        .current_dir(root)
        .kill_on_drop(true);
    if let Some((first, rest)) = args.split_first() {
        command.arg(first);
        if *first == "diff" {
            command.args(["--no-textconv", "--no-ext-diff"]);
        }
        command.args(rest);
    }
    if let Some(index) = index {
        command.env("GIT_INDEX_FILE", index);
    }
    let output =
        tokio::time::timeout(std::time::Duration::from_secs(120), command.output()).await??;
    ensure!(
        output.status.success(),
        "Git 管理操作失败：{}",
        String::from_utf8_lossy(&output.stderr)
            .chars()
            .take(2000)
            .collect::<String>()
    );
    Ok(output.stdout)
}

pub async fn handle(
    app: Arc<Workbench>,
    method: &str,
    parts: &[&str],
    body: Value,
) -> Result<Value> {
    if method == "GET" && parts.is_empty() {
        return Ok(
            json!({"worktrees":app.store.entities("worktree_binding")?,"operations":app.store.entities("worktree_operation")?}),
        );
    }
    let _gate = app.configuration_gate.acquire().await?;
    let id = parts
        .first()
        .ok_or_else(|| anyhow::anyhow!("缺少工作目录标识"))?;
    let mut item = app
        .store
        .entity("worktree_binding", id)?
        .ok_or_else(|| anyhow::anyhow!("worktree 不存在"))?;
    if item["status"] == "archived"
        || matches!(
            body["action"].as_str(),
            Some("archive" | "restore" | "reconcile")
        )
    {
        return crate::worktree_snapshots::handle(app.clone(), id, method, &body).await;
    }
    ensure!(item["status"] != "removed", "worktree 已移除");
    let source = std::path::PathBuf::from(item["source"].as_str().unwrap_or("")).canonicalize()?;
    let root = bound_root(&app, &item, &source)?;
    let head = git(&root, &["rev-parse", "HEAD"], None).await?;
    let base = item["base"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("worktree 缺少原始版本，请人工核对"))?;
    let top = git(&root, &["rev-parse", "--show-toplevel"], None).await?;
    ensure!(
        Path::new(String::from_utf8_lossy(&top).trim()).canonicalize()?
            == item["checkout_root"]
                .as_str()
                .map(std::path::PathBuf::from)
                .unwrap_or_else(|| root.clone()),
        "worktree 路径身份变化"
    );
    let source_head = git(&source, &["rev-parse", "HEAD"], None).await?;
    let source_status = git(&source, &["status", "--porcelain"], None).await?;
    let status = git(&root, &["status", "--porcelain", "--ignored"], None).await?;
    let index = app.data.join(crate::types::id("preview-index"));
    let patch = async {
        git(&root, &["read-tree", base], Some(&index)).await?;
        git(
            &root,
            &[
                "add",
                "-A",
                "--",
                ".",
                ":(glob,exclude)**/.env*",
                ":(glob,exclude)**/.agent-state/**",
                ":(glob,exclude)**/.agent-tmp/**",
                ":(exclude).agent-project.json",
            ],
            Some(&index),
        )
        .await?;
        git(
            &root,
            &["diff", "--cached", "--binary", "--no-ext-diff", base],
            Some(&index),
        )
        .await
    }
    .await;
    let _ = std::fs::remove_file(&index);
    let patch = patch?;
    ensure!(patch.len() <= 2_000_000, "差异超过2MB，请人工处理");
    let config = if source.join(".agent-project.json").exists() {
        serde_json::from_slice::<Value>(&std::fs::read(source.join(".agent-project.json"))?)?
    } else {
        json!({})
    };
    let project_id = app
        .store
        .entities("project")?
        .into_iter()
        .find(|p| p["path"].as_str() == source.to_str())
        .and_then(|p| p["id"].as_str().map(str::to_owned))
        .ok_or_else(|| anyhow::anyhow!("源项目已不存在"))?;
    let (environment, environment_version, _) =
        crate::workspace::environments::read(&app, &project_id)?;
    let setup = if environment_version != "absent" {
        if environment.setup.effective().trim().is_empty() {
            json!([])
        } else {
            json!([["/bin/sh", "-c", environment.setup.effective()]])
        }
    } else {
        config.get("setup").cloned().unwrap_or(json!([]))
    };
    ensure!(
        setup.as_array().is_some_and(|a| a.len() <= 10
            && a.iter()
                .all(|cmd| cmd.as_array().is_some_and(|argv| !argv.is_empty()
                    && argv
                        .iter()
                        .all(|s| s.as_str().is_some_and(|v| !v.contains('\0')))))),
        "初始化命令必须是最多10项 argv 数组"
    );
    let source_unchanged = String::from_utf8_lossy(&source_head).trim() == base;
    let digest = crate::types::sha(
        &[
            patch.as_slice(),
            status.as_slice(),
            source_head.as_slice(),
            source_status.as_slice(),
            head.as_slice(),
            setup.to_string().as_bytes(),
        ]
        .concat(),
    );
    if method == "GET" {
        item["head"] = json!(String::from_utf8_lossy(&head).trim());
        item["recovery"] = crate::worktree_snapshots::preview(&app, &item).await?;
        item["diff"] = json!(String::from_utf8_lossy(&patch));
        item["digest"] = json!(digest);
        item["setup"] = setup;
        item["source_clean"] = json!(source_status.is_empty());
        item["source_unchanged"] = json!(source_unchanged);
        return Ok(item);
    }
    ensure!(
        method == "POST" && body["digest"] == digest,
        "工作目录或初始化命令已变化，请重新预览"
    );
    ensure!(
        !app.store.runs(None)?.iter().any(|r| matches!(
            r["status"].as_str(),
            Some("running" | "waiting")
        ) && (r["request"]["workspace"].as_str()
            == root.to_str()
            || r["request"]["workspace_source"].as_str() == source.to_str())),
        "相关工作区正在运行"
    );
    if matches!(
        body["action"].as_str(),
        Some("apply" | "initialize" | "remove")
    ) {
        let source_top = std::path::PathBuf::from(
            String::from_utf8(git(&source, &["rev-parse", "--show-toplevel"], None).await?)?.trim(),
        )
        .canonicalize()?;
        let root_top = std::path::PathBuf::from(
            String::from_utf8(git(&root, &["rev-parse", "--show-toplevel"], None).await?)?.trim(),
        )
        .canonicalize()?;
        crate::workspace::ensure_idle_paths(&app, &[&source_top, &root_top]).await?;
        crate::workspace::ensure_settled_git(&app, &[&source_top, &root_top])?;
        ensure!(
            !app.terminals.has_root(&root).await && !app.terminals.has_root(&source).await,
            "相关工作目录仍有交互终端，请先结束终端"
        );
    }
    match body["action"].as_str() {
        Some("retain") => item["status"] = json!("retained"),
        Some("remove") => {
            ensure!(status.is_empty(), "目录含修改、未跟踪或忽略文件，拒绝移除");
            if item["manager"] == "codex" {
                for thread in app.store.entities("thread")? {
                    if thread["isolation"] == "worktree" {
                        let key = format!(
                            "{}:{}",
                            thread["workspace_id"].as_str().unwrap_or(""),
                            thread["id"].as_str().unwrap_or("")
                        );
                        ensure!(
                            app.store
                                .entity("worktree_binding", &key)?
                                .is_none_or(|other| other["root"] != item["root"]
                                    || other["status"] == "removed"),
                            "聊天仍绑定此目录，请先切回项目目录"
                        );
                    }
                }
            }
            if item["manager"] == "codex" {
                let manager = manager(&app);
                let source = source.clone();
                let checkout =
                    std::path::PathBuf::from(item["checkout_root"].as_str().unwrap_or(""));
                tokio::task::spawn_blocking(move || manager.remove(&source, &checkout)).await??;
            } else {
                git(
                    &source,
                    &[
                        "worktree",
                        "remove",
                        root.to_str()
                            .ok_or_else(|| anyhow::anyhow!("工作目录路径编码无效"))?,
                    ],
                    None,
                )
                .await?;
            }
            item["status"] = json!("removed");
        }
        Some("apply") => {
            ensure!(
                source_unchanged && source_status.is_empty(),
                "源目录版本已变化或已有修改，拒绝合入"
            );
            ensure!(!patch.is_empty(), "没有文件差异");
            let path = app.data.join(crate::types::id("patch"));
            std::fs::write(&path, &patch)?;
            let applied = async {
                git(
                    &source,
                    &[
                        "apply",
                        "--check",
                        path.to_str()
                            .ok_or_else(|| anyhow::anyhow!("补丁路径编码无效"))?,
                    ],
                    None,
                )
                .await?;
                git(
                    &source,
                    &[
                        "apply",
                        path.to_str()
                            .ok_or_else(|| anyhow::anyhow!("补丁路径编码无效"))?,
                    ],
                    None,
                )
                .await
            }
            .await;
            let _ = std::fs::remove_file(path);
            applied?;
            item["status"] = json!("applied");
        }
        Some("initialize") => {
            ensure!(
                !setup
                    .as_array()
                    .ok_or_else(|| anyhow::anyhow!("初始化配置无效"))?
                    .is_empty(),
                "尚未配置初始化命令"
            );
            let request: RunRequest = serde_json::from_value(
                json!({"prompt":"用户已核对工作目录初始化命令","workspace_id":project_id,"thread_id":"host-setup","permission_mode":"workspace-write","workspace_source":source}),
            )?;
            let model = app.model.lock().await.clone();
            let ctx = Arc::new(RunContext {
                #[cfg(feature = "app-server")]
                control: Mutex::new(None),
                acp_control: Mutex::new(None),
                app: app.clone(),
                rid: crate::types::id("setup"),
                agent_id: None,
                request,
                root: root.clone(),
                cancel: tokio_util::sync::CancellationToken::new(),
                run_cancel: tokio_util::sync::CancellationToken::new(),
                started: std::time::Instant::now(),
                progress: Arc::new(Mutex::new(Progress::default())),
                observed: Arc::new(Mutex::new(HashMap::new())),
                mutations: Arc::new(Mutex::new(())),
                grants: Arc::new(Mutex::new(HashSet::new())),
                criteria: Arc::new(Mutex::new(Vec::new())),
                model,
                budget: Arc::new(std::sync::Mutex::new(Budget::default())),
                limit_reason: Arc::new(Mutex::new(None)),
                used_tokens: Arc::new(std::sync::atomic::AtomicU64::new(0)),
                capabilities: json!({}),
            });
            let mut log = Vec::new();
            for argv in setup
                .as_array()
                .ok_or_else(|| anyhow::anyhow!("初始化配置无效"))?
            {
                let command = argv
                    .as_array()
                    .ok_or_else(|| anyhow::anyhow!("初始化命令必须为 argv"))?
                    .iter()
                    .map(|s| {
                        s.as_str()
                            .map(|s| shell_words::quote(s).into_owned())
                            .ok_or_else(|| anyhow::anyhow!("初始化 argv 必须为字符串"))
                    })
                    .collect::<Result<Vec<_>>>()?
                    .join(" ");
                let result = crate::tools::execute_command_options(
                    ctx.clone(),
                    &command,
                    120,
                    ctx.cancel.clone(),
                    None,
                )
                .await?;
                let success = result["exit_code"] == 0;
                log.push(result);
                item["log"] = json!(log);
                app.store.put("worktree_binding", id, item.clone())?;
                ensure!(success, "初始化命令失败，输出已保存");
            }
            item["status"] = json!("initialized");
        }
        _ => anyhow::bail!("工作目录操作无效"),
    }
    app.store.put("worktree_binding", id, item.clone())?;
    Ok(item)
}

#[cfg(test)]
mod tests {
    use super::{ensure_git_repository, git};
    use tempfile::tempdir;

    #[tokio::test]
    async fn ensure_git_repository_auto_inits_empty_and_populated_dirs() -> anyhow::Result<()> {
        // 1. Completely empty non-git directory
        let empty = tempdir()?;
        let empty_path = empty.path().canonicalize()?;
        let sha1 = ensure_git_repository(&empty_path).await?;
        assert_eq!(sha1.len(), 40);
        // Second call is idempotent and returns the same HEAD
        let sha1_again = ensure_git_repository(&empty_path).await?;
        assert_eq!(sha1, sha1_again);

        // 2. Non-git directory containing an existing file
        let populated = tempdir()?;
        let pop_path = populated.path().canonicalize()?;
        std::fs::write(pop_path.join("README.md"), "hello nexus\n")?;
        let sha2 = ensure_git_repository(&pop_path).await?;
        assert_eq!(sha2.len(), 40);
        let tracked = String::from_utf8(git(&pop_path, &["ls-files"], None).await?)?;
        assert!(tracked.lines().any(|line| line == "README.md"));

        // 3. Pre-initialized `git init` directory with unborn HEAD (zero commits)
        let unborn = tempdir()?;
        let unborn_path = unborn.path().canonicalize()?;
        git(&unborn_path, &["init"], None).await?;
        std::fs::write(unborn_path.join("app.txt"), "draft\n")?;
        let sha3 = ensure_git_repository(&unborn_path).await?;
        assert_eq!(sha3.len(), 40);
        let tracked3 = String::from_utf8(git(&unborn_path, &["ls-files"], None).await?)?;
        assert!(tracked3.lines().any(|line| line == "app.txt"));

        Ok(())
    }
}
