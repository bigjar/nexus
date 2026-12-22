//! Standalone host process & macOS Seatbelt sandbox execution (zero codex-core / codex-sandboxing dep).
use crate::runtime::RunContext;
#[cfg(feature = "app-server")]
use crate::types::Permission;
use anyhow::Result;
#[cfg(feature = "app-server")]
use anyhow::ensure;
use nexus_compat::path::AbsolutePathBuf;
use nexus_compat::protocol::models::PermissionProfile;
use nexus_compat::protocol::permissions::{
    FileSystemAccessMode, FileSystemPath, FileSystemSandboxEntry, FileSystemSandboxPolicy,
    NetworkSandboxPolicy,
};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tokio::io::AsyncReadExt;

const MAX_CAPTURED_BYTES: usize = 512_000;

#[derive(Debug)]
pub(crate) struct CommandOutcomeUnknown(pub i32);

impl std::fmt::Display for CommandOutcomeUnknown {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "命令被信号 {} 终止，副作用需核对", self.0)
    }
}
impl std::error::Error for CommandOutcomeUnknown {}

pub fn kernel_permissions(ctx: &RunContext) -> Result<PermissionProfile> {
    let grants = ctx.app.runtime.permissions.snapshot(ctx)?;
    permissions_snapshot(ctx, &grants, None)
}

fn permissions_snapshot(
    ctx: &RunContext,
    grants: &crate::permissions::Snapshot,
    scratch: Option<&Path>,
) -> Result<PermissionProfile> {
    scoped_permissions_roots(
        &ctx.root,
        &ctx.app.data,
        Path::new(&ctx.request.workspace_source),
        ctx.request.permission_mode,
        &crate::workspace::project_roots::scoped(&ctx.app, &ctx.request.workspace_id, &ctx.root)?
            .into_iter()
            .skip(1)
            .map(|f| f.path)
            .collect::<Vec<_>>(),
        grants,
        scratch,
    )
}

pub fn scoped_permissions(
    root: &Path,
    data: &Path,
    source: &Path,
    mode: Permission,
) -> Result<PermissionProfile> {
    scoped_permissions_roots(root, data, source, mode, &[], &Default::default(), None)
}

fn scoped_permissions_roots(
    root: &Path,
    data: &Path,
    source: &Path,
    mode: Permission,
    additional: &[PathBuf],
    snapshot: &crate::permissions::Snapshot,
    scratch: Option<&Path>,
) -> Result<PermissionProfile> {
    if mode == Permission::FullAccess {
        return Ok(PermissionProfile::Disabled);
    }
    let mut entries = Vec::new();
    if let Some(dir) = scratch {
        entries.push(FileSystemSandboxEntry::new(
            FileSystemPath::Path {
                path: AbsolutePathBuf::from_absolute_path(dir)?,
            },
            FileSystemAccessMode::Write,
        ));
    }
    let grants = &snapshot.paths;
    for grant in grants {
        entries.push(FileSystemSandboxEntry::new(
            FileSystemPath::Path {
                path: AbsolutePathBuf::from_absolute_path(&grant.path)?,
            },
            if grant.write {
                FileSystemAccessMode::Write
            } else {
                FileSystemAccessMode::Read
            },
        ));
    }
    let additional = additional
        .iter()
        .chain(grants.iter().map(|grant| &grant.path))
        .collect::<Vec<_>>();
    for path in [
        "/System",
        "/usr",
        "/bin",
        "/sbin",
        "/Library",
        "/dev",
        "/private/var/db",
        "/private/var/select",
        "/opt/homebrew",
        "/lib",
        "/lib64",
        "/etc/ld.so.cache",
        "/etc/ld.so.conf",
        "/etc/nsswitch.conf",
        "/etc/resolv.conf",
        "/etc/hosts",
        "/etc/services",
        "/etc/protocols",
        "/etc/ssl/openssl.cnf",
        "/etc/ssl/cert.pem",
        "/etc/ssl/certs",
        "/etc/passwd",
        "/etc/group",
    ] {
        if Path::new(path).exists() {
            entries.push(FileSystemSandboxEntry::new(
                FileSystemPath::Path {
                    path: AbsolutePathBuf::from_absolute_path(path)?,
                },
                FileSystemAccessMode::Read,
            ));
        }
    }
    entries.push(FileSystemSandboxEntry::new(
        FileSystemPath::Path {
            path: AbsolutePathBuf::from_absolute_path(root)?,
        },
        if mode == Permission::ReadOnly {
            FileSystemAccessMode::Read
        } else {
            FileSystemAccessMode::Write
        },
    ));
    for folder in &additional {
        if !grants.iter().any(|grant| grant.path == **folder) {
            entries.push(FileSystemSandboxEntry::new(
                FileSystemPath::Path {
                    path: AbsolutePathBuf::from_absolute_path(folder)?,
                },
                if mode == Permission::ReadOnly {
                    FileSystemAccessMode::Read
                } else {
                    FileSystemAccessMode::Write
                },
            ));
        }
        entries.push(FileSystemSandboxEntry::new(
            FileSystemPath::Path {
                path: AbsolutePathBuf::from_absolute_path(folder.join(".git"))?,
            },
            FileSystemAccessMode::Read,
        ));
    }
    if let Some(home) = std::env::var_os("HOME") {
        for relative in [
            ".rustup/toolchains",
            ".rustup/settings.toml",
            ".cargo/bin",
            ".cargo/registry",
            ".cargo/git",
            ".nvm/versions/node",
        ] {
            let path = PathBuf::from(&home).join(relative);
            if path.exists() {
                entries.push(FileSystemSandboxEntry::new(
                    FileSystemPath::Path {
                        path: AbsolutePathBuf::from_absolute_path(path)?,
                    },
                    FileSystemAccessMode::Read,
                ));
            }
        }
    }
    entries.push(FileSystemSandboxEntry::new(
        FileSystemPath::Path {
            path: AbsolutePathBuf::from_absolute_path(root.join(".git"))?,
        },
        FileSystemAccessMode::Read,
    ));
    let mut fs = FileSystemSandboxPolicy::restricted(entries);
    let mut protected = vec![
        root.join(".env"),
        root.join(".agent-state"),
        root.join(".agent-project.json"),
        root.join(".codex/environments"),
    ];
    for folder in &additional {
        for name in [
            ".env",
            ".agent-state",
            ".agent-tmp",
            ".agent-project.json",
            ".codex/environments",
        ] {
            protected.push(folder.join(name));
        }
    }
    if root.starts_with(data.join("worktrees")) {
        for name in [
            "kernel-home",
            "model-settings.json",
            "workbench.sqlite",
            "workbench.sqlite-wal",
            "workbench.sqlite-shm",
            "worker.lock",
        ] {
            protected.push(data.join(name));
        }
    } else {
        protected.push(data.to_path_buf());
    }
    if root.join(".git").is_file() {
        let source_git = source.join(".git");
        if source_git.is_dir() {
            fs.entries.push(FileSystemSandboxEntry::new(
                FileSystemPath::Path {
                    path: AbsolutePathBuf::from_absolute_path(source_git)?,
                },
                FileSystemAccessMode::Read,
            ));
        }
    }
    for path in protected {
        fs.entries.push(FileSystemSandboxEntry::new(
            FileSystemPath::Path {
                path: AbsolutePathBuf::from_absolute_path(path)?,
            },
            FileSystemAccessMode::Deny,
        ));
    }
    fs.entries.push(FileSystemSandboxEntry::new(
        FileSystemPath::GlobPattern {
            pattern: format!("{}/**/.env*", root.display()),
        },
        FileSystemAccessMode::Deny,
    ));
    for folder in &additional {
        fs.entries.push(FileSystemSandboxEntry::new(
            FileSystemPath::GlobPattern {
                pattern: format!("{}/**/.env*", folder.display()),
            },
            FileSystemAccessMode::Deny,
        ));
    }
    Ok(PermissionProfile::from_runtime_permissions(
        &fs,
        if snapshot.network {
            NetworkSandboxPolicy::Enabled
        } else {
            NetworkSandboxPolicy::Restricted
        },
    ))
}

/// Builds a standalone macOS Seatbelt (`sandbox-exec`) command wrapper when sandboxing is active.
#[cfg(target_os = "macos")]
pub(crate) fn wrap_command_for_sandbox(
    argv: Vec<String>,
    root: &Path,
    permission: &PermissionProfile,
    port: Option<u16>,
) -> Result<Vec<String>> {
    let PermissionProfile::Restricted {
        file_system,
        network,
    } = permission
    else {
        return Ok(argv);
    };
    if !Path::new("/usr/bin/sandbox-exec").is_file() {
        return Ok(argv);
    }
    let mut profile = String::from(
        "(version 1)\n\
         (deny default)\n\
         (allow process*)\n\
         (allow signal (target same-sandbox))\n\
         (allow sysctl-read)\n\
         (allow mach-lookup)\n\
         (allow ipc-posix-shm*)\n\
         (allow file-read* file-test-existence (literal \"/\"))\n",
    );
    if *network == NetworkSandboxPolicy::Enabled {
        profile.push_str("(allow network*)\n");
    } else if let Some(port) = port {
        profile.push_str(&format!(
            "(allow network-bind (local ip \"localhost:{port}\"))\n\
             (allow network-inbound (local ip \"localhost:{port}\"))\n\
             (allow network-outbound (local ip \"localhost:{port}\"))\n"
        ));
    }

    let mut readable_roots = Vec::new();
    for entry in &file_system.entries {
        if let FileSystemPath::Path { path } = &entry.path {
            let escaped = serde_json::to_string(&path.as_path().to_string_lossy())?;
            match entry.access {
                FileSystemAccessMode::Read => {
                    readable_roots.push(path.clone());
                    profile.push_str(&format!("(allow file-read* (subpath {escaped}))\n"));
                }
                FileSystemAccessMode::Write => {
                    readable_roots.push(path.clone());
                    profile.push_str(&format!(
                        "(allow file-read* file-write* (subpath {escaped}))\n"
                    ));
                }
                FileSystemAccessMode::Deny | FileSystemAccessMode::None => {}
            }
        }
    }

    for alias in ["/var", "/tmp", "/etc"] {
        if std::fs::symlink_metadata(alias).is_ok_and(|m| m.file_type().is_symlink())
            && std::fs::canonicalize(alias)
                .is_ok_and(|target| readable_roots.iter().any(|r| r.as_path().starts_with(&target)))
        {
            profile.push_str(&format!(
                "(allow file-read* file-test-existence (literal {}))\n",
                serde_json::to_string(alias)?
            ));
        }
    }

    let parents: std::collections::BTreeSet<_> = readable_roots
        .iter()
        .flat_map(|r| r.as_path().ancestors().skip(1))
        .collect();
    for parent in parents {
        if let Some(s) = parent.to_str() {
            profile.push_str(&format!(
                "(allow file-read-metadata file-test-existence (literal {}))\n",
                serde_json::to_string(s)?
            ));
        }
    }

    // Apply explicit denies last so they override broader subpath grants.
    for entry in &file_system.entries {
        if matches!(
            entry.access,
            FileSystemAccessMode::Deny | FileSystemAccessMode::None
        ) {
            match &entry.path {
                FileSystemPath::Path { path } => {
                    let escaped = serde_json::to_string(&path.as_path().to_string_lossy())?;
                    profile.push_str(&format!(
                        "(deny file-read* file-write* (subpath {escaped}))\n"
                    ));
                }
                FileSystemPath::GlobPattern { pattern } => {
                    if pattern.ends_with("/.env*") {
                        let base = pattern.trim_end_matches("/**/.env*");
                        let escaped = serde_json::to_string(&format!("^{base}/.*\\.env"))?;
                        profile.push_str(&format!(
                            "(deny file-read* file-write* (regex {escaped}))\n"
                        ));
                    }
                }
                FileSystemPath::Special { .. } => {}
            }
        }
    }

    let _ = root;
    let mut wrapped = vec!["/usr/bin/sandbox-exec".to_owned(), "-p".to_owned(), profile];
    wrapped.extend(argv);
    Ok(wrapped)
}

#[cfg(not(target_os = "macos"))]
pub(crate) fn wrap_command_for_sandbox(
    argv: Vec<String>,
    _root: &Path,
    _permission: &PermissionProfile,
    _port: Option<u16>,
) -> Result<Vec<String>> {
    Ok(argv)
}

pub async fn execute_command_options(
    ctx: Arc<RunContext>,
    command: &str,
    seconds: u64,
    cancel: tokio_util::sync::CancellationToken,
    job: Option<Arc<crate::processes::Job>>,
) -> Result<Value> {
    let elevated = job.as_ref().is_some_and(|job| job.elevated);
    execute_command_authorized(ctx, command, seconds, cancel, job, elevated).await
}

pub(crate) async fn execute_command_authorized(
    ctx: Arc<RunContext>,
    command: &str,
    seconds: u64,
    cancel: tokio_util::sync::CancellationToken,
    job: Option<Arc<crate::processes::Job>>,
    elevated: bool,
) -> Result<Value> {
    execute_command_inner(ctx, command, seconds, cancel, job, None, elevated).await
}

pub(crate) async fn execute_command_input(
    ctx: Arc<RunContext>,
    command: &str,
    seconds: u64,
    cancel: tokio_util::sync::CancellationToken,
    job: Option<Arc<crate::processes::Job>>,
    stdin: Option<&str>,
) -> Result<Value> {
    execute_command_inner(ctx, command, seconds, cancel, job, stdin, false).await
}

async fn execute_command_inner(
    ctx: Arc<RunContext>,
    command: &str,
    seconds: u64,
    cancel: tokio_util::sync::CancellationToken,
    job: Option<Arc<crate::processes::Job>>,
    stdin: Option<&str>,
    elevated: bool,
) -> Result<Value> {
    let mut env: HashMap<String, String> = std::env::vars()
        .filter(|(name, _)| {
            let upper = name.to_ascii_uppercase();
            !matches!(upper.as_str(), "GIT_CONFIG_COUNT" | "GIT_CONFIG_PARAMETERS")
                && !upper.starts_with("GIT_CONFIG_VALUE_")
                && !["KEY", "TOKEN", "SECRET", "PASSWORD", "CREDENTIAL"]
                    .iter()
                    .any(|part| upper.contains(part))
        })
        .collect();

    let mut temporary = tempfile::Builder::new();
    temporary.prefix("nexus-command-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        temporary.permissions(std::fs::Permissions::from_mode(0o700));
    }
    let temp_dir = temporary.tempdir()?;
    let scratch = temp_dir.path().canonicalize()?;
    env.insert("TMPDIR".into(), scratch.to_string_lossy().into());
    if ctx.request.permission_mode != Permission::FullAccess && !elevated {
        env.entry("PYTHONDONTWRITEBYTECODE".into())
            .or_insert_with(|| "1".into());
    }
    env.insert("GIT_OPTIONAL_LOCKS".into(), "0".into());

    let argv = if let Some(input) = stdin {
        ensure!(input.len() <= 64000, "Hook标准输入超过64 KB");
        let input_path = scratch.join("stdin.json");
        std::fs::write(&input_path, input)?;
        let quote = |s: &str| format!("'{}'", s.replace('\'', "'\\''"));
        vec![
            "/bin/sh".into(),
            "-c".into(),
            format!(
                "exec /bin/sh -c {} < {}",
                quote(command),
                quote(&input_path.to_string_lossy())
            ),
        ]
    } else {
        vec!["/bin/sh".into(), "-c".into(), command.into()]
    };
    ensure!(!argv.is_empty(), "命令为空");

    let grants = ctx.app.runtime.permissions.snapshot(&ctx)?;
    let execution_cancel = cancel.child_token();
    let mut watchers = Vec::new();
    for revoked in &grants.cancellation {
        let revoked = revoked.clone();
        let execution_cancel = execution_cancel.clone();
        watchers.push(tokio::spawn(async move {
            revoked.cancelled().await;
            execution_cancel.cancel();
        }));
    }
    struct Watchers(Vec<tokio::task::JoinHandle<()>>);
    impl Drop for Watchers {
        fn drop(&mut self) {
            for task in &self.0 {
                task.abort();
            }
        }
    }
    let _watchers = Watchers(watchers);

    let permission = if elevated {
        PermissionProfile::Disabled
    } else {
        permissions_snapshot(&ctx, &grants, Some(&scratch))?
    };

    if ctx.request.permission_mode != Permission::FullAccess
        && !elevated
        && !env.contains_key("GIT_CONFIG_GLOBAL")
        && let Some(home) = env.get("HOME").map(PathBuf::from)
    {
        let fs = permission.file_system_sandbox_policy();
        if !fs.can_read_local_path_with_cwd(&home.join(".gitconfig"), &ctx.root) {
            let xdg = env
                .get("XDG_CONFIG_HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| home.join(".config"))
                .join("git/config");
            let global = if fs.can_read_local_path_with_cwd(&xdg, &ctx.root) {
                xdg
            } else {
                PathBuf::from("/dev/null")
            };
            env.insert("GIT_CONFIG_GLOBAL".into(), global.to_string_lossy().into());
        }
    }

    let wrapped = wrap_command_for_sandbox(
        argv,
        &ctx.root,
        &permission,
        job.as_ref().and_then(|j| j.port),
    )?;
    let (program, args) = wrapped
        .split_first()
        .ok_or_else(|| anyhow::anyhow!("命令为空"))?;

    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args)
        .current_dir(&ctx.root)
        .env_clear()
        .envs(&env)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    #[cfg(unix)]
    unsafe {
        cmd.pre_exec(|| {
            libc::setpgid(0, 0);
            Ok(())
        });
    }

    let mut child = cmd.spawn()?;
    let pid = child.id();
    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();

    let job_out = job.clone();
    let stdout_task = tokio::spawn(async move {
        let mut collected = Vec::new();
        if let Some(mut reader) = stdout_pipe.take() {
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if let Some(j) = &job_out {
                            let text = String::from_utf8_lossy(&buf[..n]);
                            let mut output = j.output.lock().await;
                            if output.len() < 400_000 {
                                output.push_str(&text);
                            }
                        }
                        if collected.len() < MAX_CAPTURED_BYTES {
                            let remain = MAX_CAPTURED_BYTES - collected.len();
                            collected.extend_from_slice(&buf[..n.min(remain)]);
                        }
                    }
                }
            }
        }
        String::from_utf8_lossy(&collected).into_owned()
    });

    let job_err = job.clone();
    let stderr_task = tokio::spawn(async move {
        let mut collected = Vec::new();
        if let Some(mut reader) = stderr_pipe.take() {
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf).await {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if let Some(j) = &job_err {
                            let text = String::from_utf8_lossy(&buf[..n]);
                            let mut output = j.output.lock().await;
                            if output.len() < 400_000 {
                                output.push_str(&text);
                            }
                        }
                        if collected.len() < MAX_CAPTURED_BYTES {
                            let remain = MAX_CAPTURED_BYTES - collected.len();
                            collected.extend_from_slice(&buf[..n.min(remain)]);
                        }
                    }
                }
            }
        }
        String::from_utf8_lossy(&collected).into_owned()
    });

    let timeout = std::time::Duration::from_secs(seconds.min(1800));
    let mut timed_out = false;
    let status = tokio::select! {
        biased;
        _ = execution_cancel.cancelled() => {
            if let Some(p) = pid {
                let _ = nexus_compat::pty::process_group::kill_process_group_by_pid(p);
            }
            let _ = child.kill().await;
            let _ = child.wait().await;
            None
        }
        _ = tokio::time::sleep(timeout) => {
            timed_out = true;
            if let Some(p) = pid {
                let _ = nexus_compat::pty::process_group::kill_process_group_by_pid(p);
            }
            let _ = child.kill().await;
            let _ = child.wait().await;
            None
        }
        res = child.wait() => Some(res?),
    };

    let stdout = stdout_task.await.unwrap_or_default();
    let stderr = stderr_task.await.unwrap_or_default();

    #[cfg(unix)]
    if let Some(st) = &status {
        use std::os::unix::process::ExitStatusExt;
        if st.code().is_none()
            && let Some(sig) = st.signal()
            && !timed_out
            && !cancel.is_cancelled()
        {
            return Err(CommandOutcomeUnknown(sig).into());
        }
    }

    let exit_code = status.and_then(|s| s.code()).unwrap_or(-1);
    Ok(json!({
        "command": command,
        "exit_code": exit_code,
        "stdout": stdout,
        "stderr": stderr,
        "outcome_unknown": timed_out || cancel.is_cancelled()
    }))
}
