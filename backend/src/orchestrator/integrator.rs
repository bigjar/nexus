//! Host-owned Git Integration Plane:
//! Combines accepted task patches onto an isolated `integration_worktree` in topological
//! order via `git apply --3way`, runs global verification checks, and only mutates the
//! user's main workspace (or creates a local `orch/<slug>` branch) upon explicit user
//! confirmation carrying a matching integration digest.

use super::executor::{extract_worktree_patch, resolve_worktree_path, run_acceptance_commands};
use super::model::{
    IntegrationConflict, IntegrationSummary, OrchestrationDispatch, OrchestrationRun,
    OrchestrationTask, parse_diff_stats, topological_order,
};
use crate::Workbench;
use crate::types::{id, now, sha};
use crate::worktrees::{bound_root, create_binding, git};
use anyhow::{Result, ensure};
use std::collections::HashMap;
use std::path::PathBuf;
use tokio_util::sync::CancellationToken;

/// Prepare (or reset) a clean integration worktree anchored at `run.base_sha`, apply all
/// accepted task patches in topological order, run global acceptance commands, and return
/// a verifiable `IntegrationSummary` + unified diff.
pub(crate) async fn integrate_run(
    app: &Workbench,
    run: &OrchestrationRun,
    tasks: &[OrchestrationTask],
    dispatches: &[OrchestrationDispatch],
    cancel: &CancellationToken,
) -> Result<(IntegrationSummary, String)> {
    let source = PathBuf::from(&run.workspace_source).canonicalize()?;
    let order = topological_order(tasks)?;
    let task_map: HashMap<&str, &OrchestrationTask> =
        tasks.iter().map(|t| (t.id.as_str(), t)).collect();
    let dispatch_map: HashMap<&str, &OrchestrationDispatch> =
        dispatches.iter().map(|d| (d.id.as_str(), d)).collect();

    let int_key = run
        .integration_worktree_key
        .clone()
        .unwrap_or_else(|| format!("{}:orch-int-{}", run.project_id, run.id));

    // Create or reuse the integration worktree, then reset it cleanly to `run.base_sha`.
    let int_root = if let Some(binding) = app.store.entity("worktree_binding", &int_key)? {
        bound_root(app, &binding, &source)?
    } else {
        let item = create_binding(app, &source, &int_key, &run.base_sha).await?;
        let root = bound_root(app, &item, &source)?;
        app.store.put("worktree_binding", &int_key, item)?;
        root
    };

    git(&int_root, &["reset", "--hard", &run.base_sha], None).await?;
    git(&int_root, &["clean", "-fd"], None).await?;

    let mut integrated_tasks = Vec::new();
    let mut conflicts = Vec::new();

    for task_id in &order {
        let Some(task) = task_map.get(task_id.as_str()) else {
            continue;
        };
        let Some(accepted_id) = task.accepted_dispatch_id.as_deref() else {
            continue;
        };
        let Some(dispatch) = dispatch_map.get(accepted_id) else {
            continue;
        };
        let task_wt_root = resolve_worktree_path(app, &source, &dispatch.worktree_key).await?;
        let (patch, _) = extract_worktree_patch(app, &task_wt_root, &run.base_sha).await?;
        if patch.trim().is_empty() {
            integrated_tasks.push(task.id.clone());
            continue;
        }

        let patch_file = app.data.join(id("orch-int-patch"));
        std::fs::write(&patch_file, patch.as_bytes())?;
        let patch_str = patch_file
            .to_str()
            .ok_or_else(|| anyhow::anyhow!("补丁路径无效"))?
            .to_string();

        let apply_res = git(
            &int_root,
            &["apply", "--3way", "--whitespace=nowarn", &patch_str],
            None,
        )
        .await;
        let _ = std::fs::remove_file(&patch_file);

        match apply_res {
            Ok(_) => {
                // Commit each task cleanly inside the integration worktree so later tasks get proper 3-way merge context.
                let _ = git(&int_root, &["add", "-A"], None).await;
                let commit_msg = format!("orch({}): {}", task.key, task.title);
                let _ = git(
                    &int_root,
                    &[
                        "-c",
                        "user.name=Workbench Orchestrator",
                        "-c",
                        "user.email=orchestrator@workbench.local",
                        "commit",
                        "--allow-empty",
                        "-m",
                        &commit_msg,
                    ],
                    None,
                )
                .await;
                integrated_tasks.push(task.id.clone());
            }
            Err(err) => {
                let conflict_files = git(
                    &int_root,
                    &["diff", "--name-only", "--diff-filter=U"],
                    None,
                )
                .await
                .ok()
                .map(|b| {
                    String::from_utf8_lossy(&b)
                        .lines()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(str::to_string)
                        .collect::<Vec<_>>()
                })
                .unwrap_or_default();
                conflicts.push(IntegrationConflict {
                    task_id: task.id.clone(),
                    task_title: task.title.clone(),
                    message: err.to_string(),
                    files: conflict_files,
                });
                break;
            }
        }
    }

    let checks = if conflicts.is_empty() && !run.policy.acceptance_commands.is_empty() {
        run_acceptance_commands(&int_root, &run.policy.acceptance_commands, cancel).await
    } else {
        Vec::new()
    };

    let head_sha = String::from_utf8(git(&int_root, &["rev-parse", "HEAD"], None).await?)?
        .trim()
        .to_string();
    let (unified_patch, patch_digest) = extract_worktree_patch(app, &int_root, &run.base_sha).await?;
    let diff_stats = parse_diff_stats(&unified_patch);
    let digest = sha(format!("{}:{}:{patch_digest}", run.base_sha, head_sha).as_bytes());

    let summary = IntegrationSummary {
        worktree_key: int_key,
        base_sha: run.base_sha.clone(),
        head_sha,
        digest,
        diff_stats,
        integrated_tasks,
        conflicts,
        checks,
        merged_branch: None,
        applied_to_workspace: false,
        updated_at: now(),
    };
    Ok((summary, unified_patch))
}

/// Read the current unified diff of an already-integrated run.
pub(crate) async fn integration_diff(app: &Workbench, run: &OrchestrationRun) -> Result<String> {
    let summary = run
        .integration
        .as_ref()
        .ok_or_else(|| anyhow::anyhow!("尚未生成集成预览，请先执行集成预演"))?;
    let source = PathBuf::from(&run.workspace_source).canonicalize()?;
    let int_root = resolve_worktree_path(app, &source, &summary.worktree_key).await?;
    let (patch, _) = extract_worktree_patch(app, &int_root, &run.base_sha).await?;
    Ok(patch)
}

/// Apply the verified integration patch to the user's main workspace OR export the
/// integration commits as a local Git branch (`orch/<slug>`).
pub(crate) async fn merge_integration(
    app: &Workbench,
    run: &OrchestrationRun,
    strategy: &str,
    expected_digest: &str,
    branch_name: Option<&str>,
) -> Result<IntegrationSummary> {
    let mut summary = run
        .integration
        .clone()
        .ok_or_else(|| anyhow::anyhow!("尚未执行集成预演，无法合入"))?;
    ensure!(
        summary.conflicts.is_empty(),
        "集成预演存在未解决冲突，拒绝合入"
    );
    ensure!(
        summary.digest == expected_digest,
        "集成差异摘要已变化，请先刷新集成预览后再确认合入"
    );

    let source = PathBuf::from(&run.workspace_source).canonicalize()?;
    let int_root = resolve_worktree_path(app, &source, &summary.worktree_key).await?;

    match strategy {
        "branch" => {
            let default_branch = format!(
                "orch/{}",
                run.id
                    .chars()
                    .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                    .collect::<String>()
            );
            let branch = branch_name
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&default_branch);
            git(&source, &["check-ref-format", "--branch", branch], None).await?;
            // Point the branch at the integration worktree's HEAD commit (which lives in the shared Git object DB).
            git(&source, &["branch", "-f", branch, &summary.head_sha], None).await?;
            summary.merged_branch = Some(branch.to_string());
            summary.updated_at = now();
            Ok(summary)
        }
        "workspace" => {
            let source_head =
                String::from_utf8(git(&source, &["rev-parse", "HEAD"], None).await?)?
                    .trim()
                    .to_string();
            let source_status = git(&source, &["status", "--porcelain"], None).await?;
            ensure!(
                source_head == run.base_sha && source_status.is_empty(),
                "主工作区 HEAD 已变化或有未提交改动，拒绝直接覆盖；建议改用「导出为新分支」安全收口。"
            );
            let (patch, _) = extract_worktree_patch(app, &int_root, &run.base_sha).await?;
            ensure!(!patch.trim().is_empty(), "集成差异为空，无需合入");
            let patch_file = app.data.join(id("orch-merge-patch"));
            std::fs::write(&patch_file, patch.as_bytes())?;
            let path_str = patch_file
                .to_str()
                .ok_or_else(|| anyhow::anyhow!("补丁路径无效"))?
                .to_string();
            let apply_res = async {
                git(&source, &["apply", "--check", &path_str], None).await?;
                git(&source, &["apply", &path_str], None).await?;
                Ok::<_, anyhow::Error>(())
            }
            .await;
            let _ = std::fs::remove_file(&patch_file);
            apply_res?;
            summary.applied_to_workspace = true;
            summary.updated_at = now();
            Ok(summary)
        }
        _ => anyhow::bail!("不支持的合入策略：{strategy}（支持 workspace 或 branch）"),
    }
}
