//! Standalone Git repository identity and worktree manager (no codex-git-utils / codex-worktree).
use anyhow::{Result, ensure};
use std::path::{Path, PathBuf};
use std::process::Command;

pub const DEFAULT_WORKTREE_KEEP_COUNT: usize = 10;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RepositoryIdentity {
    pub common_dir: PathBuf,
    pub top_level: PathBuf,
    pub primary_root: PathBuf,
    pub relative_cwd: PathBuf,
}

/// Returns `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_*` / `GIT_CONFIG_VALUE_*` env pairs
/// to safely override git config entries without command-line escaping issues.
pub fn git_config_override_env<I, K, V>(pairs: I) -> Vec<(String, String)>
where
    I: IntoIterator<Item = (K, V)>,
    K: Into<String>,
    V: Into<String>,
{
    let mut env = Vec::new();
    let mut count = 0usize;
    for (key, value) in pairs {
        env.push((format!("GIT_CONFIG_KEY_{count}"), key.into()));
        env.push((format!("GIT_CONFIG_VALUE_{count}"), value.into()));
        count += 1;
    }
    env.push(("GIT_CONFIG_COUNT".into(), count.to_string()));
    env
}

fn clean_git(cwd: &Path) -> Command {
    let mut cmd = Command::new("git");
    for (k, _) in std::env::vars_os() {
        if k.to_str().is_some_and(|s| s.starts_with("GIT_")) {
            cmd.env_remove(k);
        }
    }
    cmd.args([
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
    ]);
    cmd.current_dir(cwd);
    cmd
}

pub fn repository_identity(path: &Path) -> Option<RepositoryIdentity> {
    let canonical = path.canonicalize().ok()?;
    let output = clean_git(&canonical)
        .args([
            "rev-parse",
            "--path-format=absolute",
            "--git-common-dir",
            "--show-toplevel",
        ])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8(output.stdout).ok()?;
    let mut lines = text.lines();
    let common_raw = lines.next()?.trim();
    let top_raw = lines.next()?.trim();
    let common_dir = PathBuf::from(common_raw).canonicalize().ok()?;
    let top_level = PathBuf::from(top_raw).canonicalize().ok()?;
    let relative_cwd = canonical
        .strip_prefix(&top_level)
        .ok()
        .map(Path::to_path_buf)
        .unwrap_or_default();
    let primary_root = if common_dir.file_name().and_then(|n| n.to_str()) == Some(".git") {
        common_dir
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| top_level.clone())
    } else {
        top_level.clone()
    };
    Some(RepositoryIdentity {
        common_dir,
        top_level,
        primary_root,
        relative_cwd,
    })
}

#[derive(Clone, Debug)]
pub struct WorktreeSettings {
    pub root: PathBuf,
    pub auto_cleanup_enabled: bool,
    pub keep_count: usize,
}

#[derive(Clone, Debug)]
pub struct CreateWorktree {
    pub source_cwd: PathBuf,
    pub base: Option<String>,
}

#[derive(Clone, Debug)]
pub struct WorktreeCheckout {
    pub root: PathBuf,
    pub cwd: PathBuf,
    pub head_sha: String,
}

#[derive(Clone, Debug)]
pub struct WorktreeManager {
    settings: WorktreeSettings,
}

impl WorktreeManager {
    pub fn new(settings: WorktreeSettings) -> Self {
        Self { settings }
    }

    pub fn create(&self, request: &CreateWorktree) -> Result<WorktreeCheckout> {
        let identity = repository_identity(&request.source_cwd)
            .ok_or_else(|| anyhow::anyhow!("源目录不是有效的 Git 仓库"))?;
        std::fs::create_dir_all(&self.settings.root)?;
        let managed = self.settings.root.canonicalize()?;
        let repo_name = identity
            .top_level
            .file_name()
            .and_then(|s| s.to_str())
            .filter(|s| !s.is_empty() && *s != "." && *s != "..")
            .unwrap_or("repo");
        let bucket_id = format!("{:08x}", uuid::Uuid::new_v4().as_u128() as u32);
        let bucket = managed.join(&bucket_id);
        std::fs::create_dir_all(&bucket)?;
        let checkout_root = bucket.join(repo_name);
        let base_ref = request.base.as_deref().unwrap_or("HEAD");
        let out = clean_git(&identity.top_level)
            .args([
                "worktree",
                "add",
                "--detach",
                checkout_root
                    .to_str()
                    .ok_or_else(|| anyhow::anyhow!("worktree 路径不是有效 UTF-8"))?,
                base_ref,
            ])
            .output()?;
        ensure!(
            out.status.success(),
            "创建 git worktree 失败：{}",
            String::from_utf8_lossy(&out.stderr).trim()
        );
        let checkout_root = checkout_root.canonicalize()?;
        let head_out = clean_git(&checkout_root)
            .args(["rev-parse", "HEAD"])
            .output()?;
        ensure!(head_out.status.success(), "无法读取 worktree HEAD");
        let head_sha = String::from_utf8(head_out.stdout)?.trim().to_owned();
        let cwd = if identity.relative_cwd.as_os_str().is_empty() {
            checkout_root.clone()
        } else {
            checkout_root.join(&identity.relative_cwd)
        };
        Ok(WorktreeCheckout {
            root: checkout_root,
            cwd,
            head_sha,
        })
    }

    pub fn bind_thread(&self, checkout_root: &Path, thread_key: &str) -> Result<()> {
        let meta_dir = self.settings.root.join(".bindings");
        std::fs::create_dir_all(&meta_dir)?;
        let payload = serde_json::json!({
            "thread": thread_key,
            "checkout_root": checkout_root,
        });
        let safe_name: String = thread_key
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || matches!(c, '-' | '_') {
                    c
                } else {
                    '_'
                }
            })
            .collect();
        std::fs::write(
            meta_dir.join(format!("{safe_name}.json")),
            serde_json::to_vec(&payload)?,
        )?;
        Ok(())
    }

    pub fn remove(&self, source: &Path, checkout_root: &Path) -> Result<()> {
        let out = clean_git(source)
            .args([
                "worktree",
                "remove",
                "--force",
                checkout_root
                    .to_str()
                    .ok_or_else(|| anyhow::anyhow!("worktree 路径不是有效 UTF-8"))?,
            ])
            .output()?;
        if !out.status.success() && checkout_root.exists() {
            std::fs::remove_dir_all(checkout_root)?;
            let _ = clean_git(source).args(["worktree", "prune"]).output();
        }
        Ok(())
    }
}
