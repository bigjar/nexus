//! Event-driven DAG Scheduler for `OrchestrationRun`.
//!
//! Coordinates parallel task execution bounded by `max_concurrency`, triggers blind
//! heterogeneous review + automatic bounded rework loops (`WriteReview` / `DagParallel`),
//! supports parallel candidate comparison (`Compete`), and runs automatic dry-run
//! integration once all required tasks are accepted.

use super::executor::execute_dispatch;
use super::integrator::integrate_run;
use super::model::{
    DispatchRole, DispatchStatus, EngineTarget, KIND_RUN, KIND_TASK, OrchestrationMode,
    OrchestrationRun, OrchestrationTask, ReviewVerdict, RunStatus, TaskStatus, topological_order,
};
use super::reviewer::{build_rework_prompt, run_blind_review};
use crate::Workbench;
use crate::types::{Permission, now};
use anyhow::Result;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;

fn build_author_prompt(run: &OrchestrationRun, task: &OrchestrationTask) -> String {
    let mut parts = vec![format!("## 编排总目标\n{}\n\n## 当前子任务：{}\n{}", run.goal, task.title, task.spec)];
    if !task.owned_paths.is_empty() {
        parts.push(format!(
            "## 文件所有权边界（请尽量仅修改以下路径范围内的文件，避免与并行任务冲突）\n- {}",
            task.owned_paths.join("\n- ")
        ));
    }
    if !task.acceptance_commands.is_empty() {
        parts.push(format!(
            "## 验收标准（完成后请确保以下命令通过）\n- {}",
            task.acceptance_commands.join("\n- ")
        ));
    }
    parts.push("请在当前独立 worktree 中完成实现并简洁汇报改动与验证结果。".into());
    parts.join("\n\n")
}

/// Drive an orchestration run from `Running` until it reaches `ReadyToMerge`,
/// `NeedsAttention`, or `Cancelled`.
pub(crate) async fn drive_run(app: Arc<Workbench>, run_id: String, cancel: CancellationToken) {
    let res = drive_run_inner(app.clone(), &run_id, cancel.clone()).await;
    if let Err(err) = res {
        tracing::warn!(run_id = %run_id, error = %err, "orchestrator run loop error");
        if let Ok(Some(mut run)) = super::load_run(&app, &run_id) {
            run.status = if cancel.is_cancelled() {
                RunStatus::Cancelled
            } else {
                RunStatus::NeedsAttention
            };
            run.error = Some(err.to_string());
            run.updated_at = now();
            let _ = super::save_run(&app, &run);
        }
    }
    app.orchestrator.clear_active(&run_id).await;
    app.runtime
        .events
        .publish_domain("orchestrations_changed", Some(&run_id));
}

async fn drive_run_inner(
    app: Arc<Workbench>,
    run_id: &str,
    cancel: CancellationToken,
) -> Result<()> {
    let mut run = super::load_run(&app, run_id)?
        .ok_or_else(|| anyhow::anyhow!("编排 Run 不存在"))?;
    let tasks = super::load_tasks(&app, run_id)?;
    let _ = topological_order(&tasks)?;

    run.status = RunStatus::Running;
    run.error = None;
    run.updated_at = now();
    super::save_run(&app, &run)?;

    if run.mode == OrchestrationMode::Compete {
        return drive_compete_mode(app, run, tasks, cancel).await;
    }

    let concurrency = run.policy.max_concurrency.clamp(1, 6);
    let sem = Arc::new(Semaphore::new(concurrency));
    let mut in_flight: HashSet<String> = HashSet::new();
    let mut join_set = tokio::task::JoinSet::new();

    loop {
        if cancel.is_cancelled() {
            join_set.abort_all();
            while join_set.join_next().await.is_some() {}
            mark_run_cancelled(&app, run_id)?;
            return Ok(());
        }

        let current_tasks = super::load_tasks(&app, run_id)?;
        let accepted_ids: HashSet<String> = current_tasks
            .iter()
            .filter(|t| t.status == TaskStatus::Accepted)
            .map(|t| t.id.clone())
            .collect();

        // Spawn newly ready tasks whose dependencies are all accepted.
        for task in &current_tasks {
            if in_flight.contains(&task.id) {
                continue;
            }
            if !matches!(task.status, TaskStatus::Pending | TaskStatus::Ready) {
                continue;
            }
            let deps_satisfied = task.depends_on.iter().all(|d| accepted_ids.contains(d));
            if !deps_satisfied {
                continue;
            }
            in_flight.insert(task.id.clone());
            let t_app = app.clone();
            let t_run = run.clone();
            let t_task_id = task.id.clone();
            let t_sem = sem.clone();
            let t_cancel = cancel.clone();
            join_set.spawn(async move {
                let _permit = t_sem.acquire_owned().await;
                let res = execute_task_lifecycle(t_app, t_run, t_task_id.clone(), t_cancel).await;
                (t_task_id, res)
            });
        }

        if join_set.is_empty() {
            break;
        }

        tokio::select! {
            _ = cancel.cancelled() => {
                join_set.abort_all();
                while join_set.join_next().await.is_some() {}
                mark_run_cancelled(&app, run_id)?;
                return Ok(());
            }
            Some(joined) = join_set.join_next() => {
                if let Ok((task_id, task_res)) = joined {
                    in_flight.remove(&task_id);
                    if let Err(err) = task_res {
                        if let Ok(Some(mut task)) = super::load_task(&app, &task_id) {
                            task.status = TaskStatus::Failed;
                            task.error = Some(err.to_string());
                            task.updated_at = now();
                            let _ = super::save_task(&app, &task);
                        }
                    }
                }
            }
        }
    }

    let final_tasks = super::load_tasks(&app, run_id)?;
    let all_accepted = !final_tasks.is_empty()
        && final_tasks.iter().all(|t| t.status == TaskStatus::Accepted);

    let mut latest_run = super::load_run(&app, run_id)?
        .ok_or_else(|| anyhow::anyhow!("编排 Run 不存在"))?;

    if all_accepted {
        latest_run.status = RunStatus::Integrating;
        latest_run.updated_at = now();
        super::save_run(&app, &latest_run)?;

        let dispatches = super::load_dispatches(&app, run_id)?;
        match integrate_run(&app, &latest_run, &final_tasks, &dispatches, &cancel).await {
            Ok((summary, _diff)) => {
                let has_issues = !summary.conflicts.is_empty()
                    || summary.checks.iter().any(|c| !c.passed);
                latest_run.integration_worktree_key = Some(summary.worktree_key.clone());
                latest_run.integration = Some(summary);
                latest_run.status = if has_issues {
                    RunStatus::NeedsAttention
                } else {
                    RunStatus::ReadyToMerge
                };
                latest_run.updated_at = now();
                super::save_run(&app, &latest_run)?;
            }
            Err(err) => {
                latest_run.status = RunStatus::NeedsAttention;
                latest_run.error = Some(format!("自动集成预演失败：{err}"));
                latest_run.updated_at = now();
                super::save_run(&app, &latest_run)?;
            }
        }
    } else {
        latest_run.status = RunStatus::NeedsAttention;
        latest_run.updated_at = now();
        super::save_run(&app, &latest_run)?;
    }

    Ok(())
}

async fn execute_task_lifecycle(
    app: Arc<Workbench>,
    run: OrchestrationRun,
    task_id: String,
    cancel: CancellationToken,
) -> Result<()> {
    let mut task = super::load_task(&app, &task_id)?
        .ok_or_else(|| anyhow::anyhow!("任务不存在"))?;
    let worktree_key = task
        .worktree_key
        .clone()
        .unwrap_or_else(|| format!("{}:orch-task-{}", run.project_id, task.id));
    task.worktree_key = Some(worktree_key.clone());
    task.status = TaskStatus::Running;
    task.error = None;
    task.updated_at = now();
    super::save_task(&app, &task)?;

    let mut attempt: u32 = 1;
    let mut prompt = build_author_prompt(&run, &task);

    loop {
        if cancel.is_cancelled() {
            task.status = TaskStatus::Cancelled;
            task.updated_at = now();
            super::save_task(&app, &task)?;
            return Ok(());
        }

        let (author_dispatch, _) = execute_dispatch(
            &app,
            &run,
            &task,
            DispatchRole::Author,
            attempt,
            &task.assigned_author,
            Permission::WorkspaceWrite,
            prompt.clone(),
            worktree_key.clone(),
            cancel.clone(),
        )
        .await?;

        task.active_dispatch_id = Some(author_dispatch.id.clone());
        if author_dispatch.status != DispatchStatus::Completed {
            task.status = if author_dispatch.status == DispatchStatus::Cancelled {
                TaskStatus::Cancelled
            } else {
                TaskStatus::Failed
            };
            task.error = author_dispatch.error.clone();
            task.updated_at = now();
            super::save_task(&app, &task)?;
            return Ok(());
        }

        // Check if heterogeneous blind review is configured for this task.
        let Some(reviewer_target) = task.assigned_reviewer.clone() else {
            // No reviewer configured: accept if all acceptance commands pass.
            let checks_ok = author_dispatch.checks.iter().all(|c| c.passed);
            if checks_ok {
                task.accepted_dispatch_id = Some(author_dispatch.id.clone());
                task.status = TaskStatus::Accepted;
            } else {
                task.status = TaskStatus::NeedsAttention;
                task.error = Some("自动验收命令未通过，请查看详情或派发修订".into());
            }
            task.updated_at = now();
            super::save_task(&app, &task)?;
            return Ok(());
        };

        task.review_round += 1;
        task.status = TaskStatus::InReview;
        task.updated_at = now();
        super::save_task(&app, &task)?;

        let (review, _rev_dispatch) = run_blind_review(
            &app,
            &run,
            &task,
            &author_dispatch,
            &reviewer_target,
            task.review_round,
            cancel.clone(),
        )
        .await?;

        match review.verdict {
            ReviewVerdict::Approved => {
                task.accepted_dispatch_id = Some(author_dispatch.id.clone());
                task.status = TaskStatus::Accepted;
                task.error = None;
                task.updated_at = now();
                super::save_task(&app, &task)?;
                return Ok(());
            }
            ReviewVerdict::NeedsRevision if task.review_round < task.max_review_rounds => {
                task.status = TaskStatus::Reworking;
                task.updated_at = now();
                super::save_task(&app, &task)?;
                attempt += 1;
                prompt = build_rework_prompt(&task, Some(&review), &[], None);
            }
            ReviewVerdict::NeedsRevision | ReviewVerdict::Blocked => {
                task.status = TaskStatus::NeedsAttention;
                task.error = Some(format!(
                    "经过 {} 轮异构盲审仍需人工介入：{}",
                    task.review_round, review.summary
                ));
                task.updated_at = now();
                super::save_task(&app, &task)?;
                return Ok(());
            }
        }
    }
}

/// Best-of-N Competition mode: dispatch the same task in parallel to multiple engines/models,
/// each in its own isolated worktree, then pause in `InReview` / `NeedsAttention` for human
/// (or automated check) winner selection.
async fn drive_compete_mode(
    app: Arc<Workbench>,
    mut run: OrchestrationRun,
    tasks: Vec<OrchestrationTask>,
    cancel: CancellationToken,
) -> Result<()> {
    let mut task = tasks
        .into_iter()
        .next()
        .ok_or_else(|| anyhow::anyhow!("竞跑模式缺少主任务"))?;
    let mut candidates: Vec<EngineTarget> = run.policy.competitors.clone();
    if candidates.is_empty() {
        candidates.push(run.policy.default_author.clone());
        if let Some(rev) = run.policy.default_reviewer.clone() {
            candidates.push(rev);
        }
    }
    task.status = TaskStatus::Running;
    task.updated_at = now();
    super::save_task(&app, &task)?;

    let prompt = build_author_prompt(&run, &task);
    let mut join_set = tokio::task::JoinSet::new();
    for (idx, candidate) in candidates.into_iter().enumerate() {
        let c_app = app.clone();
        let c_run = run.clone();
        let c_task = task.clone();
        let c_prompt = prompt.clone();
        let c_cancel = cancel.clone();
        let wt_key = format!("{}:orch-cmp-{}-{}", run.project_id, task.id, idx + 1);
        join_set.spawn(async move {
            execute_dispatch(
                &c_app,
                &c_run,
                &c_task,
                DispatchRole::Author,
                (idx + 1) as u32,
                &candidate,
                Permission::WorkspaceWrite,
                c_prompt,
                wt_key,
                c_cancel,
            )
            .await
        });
    }

    let mut completed_count = 0usize;
    while let Some(res) = join_set.join_next().await {
        if let Ok(Ok((dispatch, _))) = res
            && dispatch.status == DispatchStatus::Completed
        {
            completed_count += 1;
        }
    }

    if cancel.is_cancelled() {
        mark_run_cancelled(&app, &run.id)?;
        return Ok(());
    }

    task.status = if completed_count > 0 {
        TaskStatus::InReview
    } else {
        TaskStatus::Failed
    };
    task.updated_at = now();
    super::save_task(&app, &task)?;

    run.status = RunStatus::NeedsAttention;
    run.updated_at = now();
    super::save_run(&app, &run)?;
    Ok(())
}

fn mark_run_cancelled(app: &Workbench, run_id: &str) -> Result<()> {
    if let Some(mut run) = super::load_run(app, run_id)? {
        run.status = RunStatus::Cancelled;
        run.updated_at = now();
        let _ = app
            .store
            .put(KIND_RUN, &run.id, serde_json::to_value(&run)?);
    }
    for mut task in super::load_tasks(app, run_id)? {
        if matches!(
            task.status,
            TaskStatus::Pending | TaskStatus::Ready | TaskStatus::Running | TaskStatus::InReview | TaskStatus::Reworking
        ) {
            task.status = TaskStatus::Cancelled;
            task.updated_at = now();
            let _ = app
                .store
                .put(KIND_TASK, &task.id, serde_json::to_value(&task)?);
        }
    }
    Ok(())
}

/// Compute aggregate token usage across all dispatches in a run, grouped by engine.
pub(crate) fn aggregate_usage(
    dispatches: &[super::model::OrchestrationDispatch],
) -> serde_json::Value {
    let mut total = 0u64;
    let mut by_engine: HashMap<String, u64> = HashMap::new();
    for d in dispatches {
        total = total.saturating_add(d.usage.total_tokens);
        *by_engine.entry(d.engine.clone()).or_insert(0) += d.usage.total_tokens;
    }
    serde_json::json!({
        "total_tokens": total,
        "by_engine": by_engine,
    })
}
