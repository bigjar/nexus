//! Dispatch executor: bridges an `OrchestrationDispatch` to Workbench's native
//! `start_run()` + isolated Git worktree, extracts private-index diffs, runs optional
//! acceptance commands, and collects token usage.

use super::model::{
    CheckResult, DispatchRole, DispatchStatus, EngineTarget, OrchestrationDispatch,
    OrchestrationRun, OrchestrationTask, UsageRecord, parse_diff_stats,
};
use crate::Workbench;
use crate::types::{Permission, RunRequest, id, now, sha};
use crate::worktrees::{bound_root, ensure_binding, git};
use anyhow::{Result, ensure};
use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tokio::process::Command;
use tokio_util::sync::CancellationToken;

/// Extract a clean unified patch (`base_sha` -> current working tree) using a private
/// temporary Git index so the worktree's real index and files are never mutated.
pub(crate) async fn extract_worktree_patch(
    app: &Workbench,
    worktree_root: &Path,
    base_sha: &str,
) -> Result<(String, String)> {
    let index = app.data.join(id("orch-diff-index"));
    let patch_res = async {
        git(worktree_root, &["read-tree", base_sha], Some(&index)).await?;
        git(
            worktree_root,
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
            worktree_root,
            &["diff", "--cached", "--binary", "--no-ext-diff", base_sha],
            Some(&index),
        )
        .await
    }
    .await;
    let _ = std::fs::remove_file(&index);
    let patch_bytes = patch_res?;
    ensure!(
        patch_bytes.len() <= 2_500_000,
        "任务 worktree 差异超过 2.5MB 上限，请拆分任务或人工处理"
    );
    let digest = sha(&patch_bytes);
    let text = String::from_utf8_lossy(&patch_bytes).into_owned();
    Ok((text, digest))
}

pub(crate) async fn run_acceptance_commands(
    cwd: &Path,
    commands: &[String],
    cancel: &CancellationToken,
) -> Vec<CheckResult> {
    let mut results = Vec::new();
    for raw in commands {
        let cmd_str = raw.trim();
        if cmd_str.is_empty() {
            continue;
        }
        if cancel.is_cancelled() {
            break;
        }
        let started = Instant::now();
        #[cfg(windows)]
        let mut command = {
            let mut c = Command::new("cmd");
            c.args(["/C", cmd_str]);
            c
        };
        #[cfg(not(windows))]
        let mut command = {
            let mut c = Command::new("/bin/sh");
            c.args(["-c", cmd_str]);
            c
        };
        command
            .current_dir(cwd)
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true);

        let output = tokio::select! {
            _ = cancel.cancelled() => {
                results.push(CheckResult {
                    command: cmd_str.to_string(),
                    passed: false,
                    exit_code: -1,
                    output_tail: "已取消".into(),
                    duration_ms: started.elapsed().as_millis() as u64,
                });
                break;
            }
            res = tokio::time::timeout(Duration::from_secs(300), command.output()) => res,
        };

        let duration_ms = started.elapsed().as_millis() as u64;
        match output {
            Ok(Ok(out)) => {
                let mut combined = String::from_utf8_lossy(&out.stdout).into_owned();
                let stderr = String::from_utf8_lossy(&out.stderr);
                if !stderr.trim().is_empty() {
                    if !combined.is_empty() {
                        combined.push('\n');
                    }
                    combined.push_str(&stderr);
                }
                let tail: String = combined
                    .lines()
                    .rev()
                    .take(40)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect::<Vec<_>>()
                    .join("\n");
                let exit_code = out.status.code().unwrap_or(-1);
                results.push(CheckResult {
                    command: cmd_str.to_string(),
                    passed: out.status.success(),
                    exit_code,
                    output_tail: tail.chars().take(4000).collect(),
                    duration_ms,
                });
            }
            Ok(Err(err)) => {
                results.push(CheckResult {
                    command: cmd_str.to_string(),
                    passed: false,
                    exit_code: -1,
                    output_tail: format!("执行命令失败：{err}"),
                    duration_ms,
                });
            }
            Err(_) => {
                results.push(CheckResult {
                    command: cmd_str.to_string(),
                    passed: false,
                    exit_code: -1,
                    output_tail: "验收命令执行超时（300 秒）".into(),
                    duration_ms,
                });
            }
        }
    }
    results
}

pub(crate) async fn resolve_engine_info(
    app: &Workbench,
    target: &EngineTarget,
) -> (String, String, Option<String>) {
    let settings = app.model.lock().await;
    let selected = settings
        .select(target.model.as_deref())
        .unwrap_or_else(|_| settings.clone());
    let engine = if selected.is_antigravity_acp() {
        "antigravity_acp"
    } else if selected.is_openai_native() {
        "codex_native"
    } else {
        "codex_api_key"
    }
    .to_string();
    let effort = target
        .reasoning_effort
        .clone()
        .or_else(|| selected.reasoning_effort.clone());
    (engine, selected.model.clone(), effort)
}

pub(crate) async fn resolve_worktree_path(
    app: &Workbench,
    source: &Path,
    worktree_key: &str,
) -> Result<PathBuf> {
    if let Some(binding) = app.store.entity("worktree_binding", worktree_key)? {
        return bound_root(app, &binding, source);
    }
    ensure_binding(app, source, worktree_key).await
}

/// Execute a single `OrchestrationDispatch` via `Workbench::start_run()` and persist its
/// progress, final diff digest, acceptance checks, and token usage.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn execute_dispatch(
    app: &Arc<Workbench>,
    run: &OrchestrationRun,
    task: &OrchestrationTask,
    role: DispatchRole,
    attempt: u32,
    target: &EngineTarget,
    permission: Permission,
    prompt: String,
    worktree_key: String,
    cancel: CancellationToken,
) -> Result<(OrchestrationDispatch, String)> {
    let (engine, resolved_model, resolved_effort) = resolve_engine_info(app, target).await;
    let dispatch_id = id("odisp");
    // Use the suffix after `<project_id>:` as the Workbench thread_id so `start_run()`
    // with `isolation: "worktree"` binds to the exact `worktree_key`!
    let thread_id = worktree_key
        .strip_prefix(&format!("{}:", run.project_id))
        .map(str::to_string)
        .unwrap_or_else(|| format!("orch-{dispatch_id}"));

    // Ensure the worktree exists at the expected key before launching the run.
    let source = PathBuf::from(&run.workspace_source).canonicalize()?;
    let wt_root = resolve_worktree_path(app, &source, &worktree_key).await?;

    // If a previous dispatch in the same worktree used a *different* engine, use a fresh
    // thread_id that shares the same worktree? Wait: Workbench binds worktree by `project:thread_id`.
    // To allow cross-engine review/rework on the same worktree cleanly, reviewer dispatches run
    // read-only against the extracted patch on a fresh thread_id (shared or isolated), while
    // author dispatches keep the task's worktree thread_id (and clear affinity if engine switched).
    let effective_thread_id = if role == DispatchRole::Reviewer {
        format!("orch-rev-{dispatch_id}")
    } else {
        // Clear opposing engine thread binding if the user explicitly switched engines on re-dispatch.
        if engine == "antigravity_acp" {
            let _ = app.store.delete("kernel_thread", &thread_id);
        } else {
            let _ = app.store.delete(
                crate::runtime::antigravity_acp::sessions::ENTITY_KIND,
                &thread_id,
            );
        }
        thread_id
    };

    let isolation = if role == DispatchRole::Reviewer {
        "shared"
    } else {
        "worktree"
    };

    let mut dispatch = OrchestrationDispatch {
        id: dispatch_id.clone(),
        run_id: run.id.clone(),
        task_id: task.id.clone(),
        role,
        attempt,
        engine,
        model: resolved_model.clone(),
        reasoning_effort: resolved_effort.clone(),
        permission_mode: match permission {
            Permission::ReadOnly => "read-only",
            Permission::WorkspaceWrite => "workspace-write",
            Permission::FullAccess => "full-access",
        }
        .into(),
        workbench_thread_id: effective_thread_id.clone(),
        workbench_run_id: None,
        worktree_key: worktree_key.clone(),
        status: DispatchStatus::Running,
        base_sha: run.base_sha.clone(),
        diff_digest: None,
        diff_stats: Default::default(),
        usage: UsageRecord::default(),
        checks: Vec::new(),
        summary: None,
        error: None,
        started_at: now(),
        finished_at: None,
    };

    app.store.put(
        super::model::KIND_DISPATCH,
        &dispatch.id,
        serde_json::to_value(&dispatch)?,
    )?;
    app.runtime
        .events
        .publish_domain("orchestrations_changed", Some(&run.id));

    let req: RunRequest = serde_json::from_value(json!({
        "prompt": prompt,
        "thread_id": effective_thread_id,
        "workspace_id": run.project_id,
        "permission_mode": permission,
        "isolation": isolation,
        "model": target.model.as_deref().unwrap_or(&resolved_model),
        "reasoning_effort": resolved_effort,
        "budget_seconds": run.policy.task_timeout_secs,
    }))?;

    let wb_run_id = match app.start_run(req, None).await {
        Ok(rid) => rid,
        Err(err) => {
            dispatch.status = DispatchStatus::Failed;
            dispatch.error = Some(err.to_string());
            dispatch.finished_at = Some(now());
            app.store.put(
                super::model::KIND_DISPATCH,
                &dispatch.id,
                serde_json::to_value(&dispatch)?,
            )?;
            app.runtime
                .events
                .publish_domain("orchestrations_changed", Some(&run.id));
            return Err(err);
        }
    };

    dispatch.workbench_run_id = Some(wb_run_id.clone());
    app.store.put(
        super::model::KIND_DISPATCH,
        &dispatch.id,
        serde_json::to_value(&dispatch)?,
    )?;
    app.runtime
        .events
        .publish_domain("orchestrations_changed", Some(&run.id));

    let mut rx = app.runtime.events.subscribe_run(&wb_run_id);
    let timeout = Duration::from_secs(run.policy.task_timeout_secs.max(60) + 30);
    let deadline = tokio::time::Instant::now() + timeout;

    let (terminal_status, result_text, usage_val) = loop {
        let snapshot = app.store.run_async(wb_run_id.clone()).await?;
        let st = snapshot["status"].as_str().unwrap_or("").to_string();
        if matches!(
            st.as_str(),
            "completed" | "needs_attention" | "failed" | "cancelled" | "interrupted" | "paused"
        ) {
            break (
                st,
                snapshot["result"].as_str().unwrap_or("").to_string(),
                snapshot["usage"].clone(),
            );
        }

        if cancel.is_cancelled() {
            let _ = app.cancel_run(&wb_run_id).await;
            break ("cancelled".into(), "编排任务已取消".into(), snapshot["usage"].clone());
        }

        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            let _ = app.cancel_run(&wb_run_id).await;
            break (
                "failed".into(),
                "子任务执行超时".into(),
                snapshot["usage"].clone(),
            );
        }

        tokio::select! {
            _ = cancel.cancelled() => {
                let _ = app.cancel_run(&wb_run_id).await;
                let latest = app.store.run_async(wb_run_id.clone()).await.unwrap_or(json!({}));
                break ("cancelled".into(), "编排任务已取消".into(), latest["usage"].clone());
            }
            ev = tokio::time::timeout(remaining.min(Duration::from_secs(2)), rx.recv()) => {
                if let Ok(Ok(event)) = ev {
                    let kind = event["kind"].as_str().unwrap_or("");
                    if matches!(kind, "approval_required" | "approval_resolved" | "user_question_required") {
                        app.runtime
                            .events
                            .publish_domain("orchestrations_changed", Some(&run.id));
                    }
                }
            }
        }
    };

    dispatch.usage = UsageRecord {
        input_tokens: usage_val["input_tokens"].as_u64().unwrap_or(0),
        output_tokens: usage_val["output_tokens"].as_u64().unwrap_or(0),
        total_tokens: usage_val["total_tokens"].as_u64().unwrap_or(0),
    };

    let succeeded = matches!(terminal_status.as_str(), "completed" | "needs_attention");
    if succeeded {
        dispatch.status = DispatchStatus::Completed;
        dispatch.summary = Some(result_text.chars().take(1200).collect());
        if role != DispatchRole::Reviewer {
            if let Ok((patch, digest)) = extract_worktree_patch(app, &wt_root, &run.base_sha).await
            {
                dispatch.diff_stats = parse_diff_stats(&patch);
                dispatch.diff_digest = Some(digest);
            }
            if !task.acceptance_commands.is_empty() {
                dispatch.checks =
                    run_acceptance_commands(&wt_root, &task.acceptance_commands, &cancel).await;
            }
        }
    } else if terminal_status == "cancelled" {
        dispatch.status = DispatchStatus::Cancelled;
        dispatch.error = Some(result_text.clone());
    } else {
        dispatch.status = DispatchStatus::Failed;
        dispatch.error = Some(result_text.clone());
    }
    dispatch.finished_at = Some(now());

    app.store.put(
        super::model::KIND_DISPATCH,
        &dispatch.id,
        serde_json::to_value(&dispatch)?,
    )?;
    app.runtime
        .events
        .publish_domain("orchestrations_changed", Some(&run.id));

    Ok((dispatch, result_text))
}
