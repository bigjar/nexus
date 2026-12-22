//! Workbench Multi-Agent Orchestrator (`Run -> Task -> Dispatch`).
//!
//! Coordinates heterogeneous structured engines (Codex `app-server` + Antigravity `agy acp`)
//! across isolated Git worktrees with blind review, bounded rework loops, line-level human
//! diff annotations, unified approval aggregation, and host-owned Git integration.

pub(crate) mod executor;
pub(crate) mod integrator;
pub mod model;
pub(crate) mod planner;
pub(crate) mod reviewer;
pub(crate) mod scheduler;

use crate::Workbench;
use crate::types::{Permission, id, now};
use crate::worktrees::git;
use anyhow::{Result, ensure};
use model::*;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use tokio::sync::Mutex;
use tokio_util::sync::CancellationToken;

#[derive(Default)]
pub struct Service {
    active: Mutex<HashMap<String, CancellationToken>>,
}

impl Service {
    pub fn new() -> Self {
        Self::default()
    }

    pub(crate) async fn register_active(&self, run_id: &str) -> CancellationToken {
        let token = CancellationToken::new();
        self.active
            .lock()
            .await
            .insert(run_id.to_string(), token.clone());
        token
    }

    pub(crate) async fn clear_active(&self, run_id: &str) {
        self.active.lock().await.remove(run_id);
    }

    pub async fn cancel_run(&self, app: &Workbench, run_id: &str) -> Result<()> {
        if let Some(token) = self.active.lock().await.get(run_id).cloned() {
            token.cancel();
        }
        // Also cancel any active child Workbench runs directly so cancellation is immediate.
        for mut dispatch in load_dispatches(app, run_id)? {
            if dispatch.status == DispatchStatus::Running {
                if let Some(wb_rid) = dispatch.workbench_run_id.as_deref() {
                    let _ = app.cancel_run(wb_rid).await;
                }
                dispatch.status = DispatchStatus::Cancelled;
                dispatch.finished_at = Some(now());
                let _ = save_dispatch(app, &dispatch);
            }
        }
        if let Some(mut run) = load_run(app, run_id)?
            && !matches!(run.status, RunStatus::Completed | RunStatus::Cancelled)
        {
            run.status = RunStatus::Cancelled;
            run.updated_at = now();
            save_run(app, &run)?;
        }
        app.runtime
            .events
            .publish_domain("orchestrations_changed", Some(run_id));
        Ok(())
    }
}

/// Startup crash recovery: mark any orphaned `running` dispatches / runs as `interrupted` / `needs_attention`.
pub fn recover(app: &Workbench) -> Result<()> {
    let mut touched_runs = HashSet::new();
    for val in app.store.entities(KIND_DISPATCH)? {
        if let Ok(mut dispatch) = serde_json::from_value::<OrchestrationDispatch>(val)
            && dispatch.status == DispatchStatus::Running
        {
            dispatch.status = DispatchStatus::Interrupted;
            dispatch.error = Some("服务重启，执行已中断；可重新派发继续".into());
            dispatch.finished_at = Some(now());
            save_dispatch(app, &dispatch)?;
            touched_runs.insert(dispatch.run_id.clone());
        }
    }
    for val in app.store.entities(KIND_TASK)? {
        if let Ok(mut task) = serde_json::from_value::<OrchestrationTask>(val)
            && matches!(
                task.status,
                TaskStatus::Running | TaskStatus::InReview | TaskStatus::Reworking
            )
        {
            task.status = TaskStatus::NeedsAttention;
            task.error = Some("服务重启中断，可点击重试或换引擎继续".into());
            task.updated_at = now();
            save_task(app, &task)?;
            touched_runs.insert(task.run_id.clone());
        }
    }
    for val in app.store.entities(KIND_RUN)? {
        if let Ok(mut run) = serde_json::from_value::<OrchestrationRun>(val)
            && (matches!(
                run.status,
                RunStatus::Planning | RunStatus::Running | RunStatus::Integrating
            ) || touched_runs.contains(&run.id))
        {
            run.status = RunStatus::NeedsAttention;
            run.updated_at = now();
            save_run(app, &run)?;
        }
    }
    Ok(())
}

pub(crate) fn load_run(app: &Workbench, run_id: &str) -> Result<Option<OrchestrationRun>> {
    let Some(val) = app.store.entity(KIND_RUN, run_id)? else {
        return Ok(None);
    };
    Ok(Some(serde_json::from_value(val)?))
}

pub(crate) fn save_run(app: &Workbench, run: &OrchestrationRun) -> Result<()> {
    app.store
        .put(KIND_RUN, &run.id, serde_json::to_value(run)?)?;
    app.runtime
        .events
        .publish_domain("orchestrations_changed", Some(&run.id));
    Ok(())
}

pub(crate) fn load_task(app: &Workbench, task_id: &str) -> Result<Option<OrchestrationTask>> {
    let Some(val) = app.store.entity(KIND_TASK, task_id)? else {
        return Ok(None);
    };
    Ok(Some(serde_json::from_value(val)?))
}

pub(crate) fn save_task(app: &Workbench, task: &OrchestrationTask) -> Result<()> {
    app.store
        .put(KIND_TASK, &task.id, serde_json::to_value(task)?)?;
    app.runtime
        .events
        .publish_domain("orchestrations_changed", Some(&task.run_id));
    Ok(())
}

pub(crate) fn load_tasks(app: &Workbench, run_id: &str) -> Result<Vec<OrchestrationTask>> {
    let mut out = Vec::new();
    for val in app.store.entities(KIND_TASK)? {
        if val["run_id"] == run_id {
            out.push(serde_json::from_value(val)?);
        }
    }
    Ok(out)
}

pub(crate) fn save_dispatch(app: &Workbench, dispatch: &OrchestrationDispatch) -> Result<()> {
    app.store
        .put(KIND_DISPATCH, &dispatch.id, serde_json::to_value(dispatch)?)?;
    Ok(())
}

pub(crate) fn load_dispatches(app: &Workbench, run_id: &str) -> Result<Vec<OrchestrationDispatch>> {
    let mut out = Vec::new();
    for val in app.store.entities(KIND_DISPATCH)? {
        if val["run_id"] == run_id {
            out.push(serde_json::from_value(val)?);
        }
    }
    Ok(out)
}

pub(crate) fn load_reviews(app: &Workbench, run_id: &str) -> Result<Vec<ReviewArtifact>> {
    let mut out = Vec::new();
    for val in app.store.entities(KIND_REVIEW)? {
        if val["run_id"] == run_id {
            out.push(serde_json::from_value(val)?);
        }
    }
    Ok(out)
}

pub(crate) fn load_annotations(app: &Workbench, run_id: &str) -> Result<Vec<DiffAnnotation>> {
    let mut out = Vec::new();
    for val in app.store.entities(KIND_ANNOTATION)? {
        if val["run_id"] == run_id {
            out.push(serde_json::from_value(val)?);
        }
    }
    Ok(out)
}

/// Collect all pending interactive approvals/questions across every child Workbench run of this orchestration.
pub fn pending_approvals(app: &Workbench, run_id: &str) -> Result<Vec<Value>> {
    let dispatches = load_dispatches(app, run_id)?;
    let tasks = load_tasks(app, run_id)?;
    let task_titles: HashMap<&str, &str> = tasks
        .iter()
        .map(|t| (t.id.as_str(), t.title.as_str()))
        .collect();
    let wb_run_to_dispatch: HashMap<&str, &OrchestrationDispatch> = dispatches
        .iter()
        .filter_map(|d| d.workbench_run_id.as_deref().map(|rid| (rid, d)))
        .collect();

    let mut pending = Vec::new();
    for item in app.store.entities("interaction")? {
        if item["status"] != "pending" {
            continue;
        }
        let Some(wb_rid) = item["run_id"].as_str() else {
            continue;
        };
        let Some(dispatch) = wb_run_to_dispatch.get(wb_rid) else {
            continue;
        };
        pending.push(json!({
            "interaction_id": item["id"],
            "kind": item["kind"],
            "payload": item["payload"],
            "workbench_run_id": wb_rid,
            "dispatch_id": dispatch.id,
            "task_id": dispatch.task_id,
            "task_title": task_titles.get(dispatch.task_id.as_str()).copied().unwrap_or(""),
            "engine": dispatch.engine,
            "model": dispatch.model,
        }));
    }
    Ok(pending)
}

pub fn list_runs(app: &Workbench, project_id: Option<&str>) -> Result<Vec<Value>> {
    let mut runs = Vec::new();
    for val in app.store.entities(KIND_RUN)? {
        let Ok(run) = serde_json::from_value::<OrchestrationRun>(val) else {
            continue;
        };
        if let Some(pid) = project_id
            && run.project_id != pid
        {
            continue;
        }
        let tasks = load_tasks(app, &run.id)?;
        let dispatches = load_dispatches(app, &run.id)?;
        let approvals = pending_approvals(app, &run.id)?;
        let accepted = tasks
            .iter()
            .filter(|t| t.status == TaskStatus::Accepted)
            .count();
        runs.push(json!({
            "run": run,
            "task_counts": {
                "total": tasks.len(),
                "accepted": accepted,
                "running": tasks.iter().filter(|t| matches!(t.status, TaskStatus::Running | TaskStatus::InReview | TaskStatus::Reworking)).count(),
                "failed": tasks.iter().filter(|t| matches!(t.status, TaskStatus::Failed | TaskStatus::NeedsAttention)).count(),
            },
            "pending_approvals": approvals.len(),
            "usage": scheduler::aggregate_usage(&dispatches),
        }));
    }
    runs.reverse();
    Ok(runs)
}

pub fn get_run_detail(app: &Workbench, run_id: &str) -> Result<Value> {
    let run = load_run(app, run_id)?.ok_or_else(|| anyhow::anyhow!("编排 Run 不存在"))?;
    let tasks = load_tasks(app, run_id)?;
    let dispatches = load_dispatches(app, run_id)?;
    let reviews = load_reviews(app, run_id)?;
    let annotations = load_annotations(app, run_id)?;
    let approvals = pending_approvals(app, run_id)?;
    Ok(json!({
        "run": run,
        "tasks": tasks,
        "dispatches": dispatches,
        "reviews": reviews,
        "annotations": annotations,
        "pending_approvals": approvals,
        "usage": scheduler::aggregate_usage(&dispatches),
    }))
}

/// Create a new OrchestrationRun.
/// - For `WriteReview` and `Compete`: materializes the task immediately and starts execution
///   (unless `policy.require_plan_approval` is explicitly true).
/// - For `DagParallel`: if `req.tasks` are supplied, validates DAG & overlaps and enters
///   `AwaitingPlanApproval` (or starts immediately if `!require_plan_approval`); otherwise runs
///   the read-only LLM Planner in background to generate an editable DAG plan.
pub async fn create_run(app: Arc<Workbench>, req: CreateRunRequest) -> Result<Value> {
    ensure!(!req.goal.trim().is_empty(), "请输入编排目标描述");
    let project = app
        .store
        .entity("project", &req.project_id)?
        .ok_or_else(|| anyhow::anyhow!("项目不存在"))?;
    ensure!(project["closed"] != true, "项目已关闭");
    ensure!(
        project["projectless"] != true,
        "多 Agent 编排需要基于 Git 项目目录，请先打开一个本地 Git 仓库项目"
    );
    let source = PathBuf::from(
        project["path"]
            .as_str()
            .ok_or_else(|| anyhow::anyhow!("项目路径无效"))?,
    )
    .canonicalize()?;

    let base_sha = String::from_utf8(git(&source, &["rev-parse", "HEAD"], None).await?)
        .map_err(|_| anyhow::anyhow!("无法读取仓库 HEAD，请确认项目已初始化 Git 仓库并有至少一次提交"))?
        .trim()
        .to_string();
    ensure!(!base_sha.is_empty(), "项目 Git HEAD 无效");

    let run_id = id("orun");
    let title = req
        .title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| req.goal.trim().chars().take(48).collect());

    let mut policy = req.policy;
    policy.max_concurrency = policy.max_concurrency.clamp(1, 6);
    policy.max_review_rounds = policy.max_review_rounds.min(5);
    if req.mode == OrchestrationMode::DagParallel && req.tasks.is_empty() {
        policy.require_plan_approval = true;
    }

    let ts = now();
    let mut run = OrchestrationRun {
        id: run_id.clone(),
        project_id: req.project_id.clone(),
        workspace_source: source.to_string_lossy().into_owned(),
        title,
        goal: req.goal.trim().to_string(),
        mode: req.mode,
        status: RunStatus::Planning,
        base_sha,
        integration_worktree_key: None,
        policy,
        path_overlaps: Vec::new(),
        integration: None,
        error: None,
        created_at: ts.clone(),
        updated_at: ts,
    };

    let explicit_drafts = if !req.tasks.is_empty() {
        Some(req.tasks)
    } else if matches!(
        req.mode,
        OrchestrationMode::WriteReview | OrchestrationMode::Compete | OrchestrationMode::Coordinator
    ) {
        Some(vec![planner::single_task_draft(&run)])
    } else {
        None
    };

    if let Some(drafts) = explicit_drafts {
        let tasks = planner::materialize_tasks(&run, drafts)?;
        let _ = topological_order(&tasks)?;
        run.path_overlaps = detect_parallel_path_overlaps(&tasks);
        run.status = if run.policy.require_plan_approval {
            RunStatus::AwaitingPlanApproval
        } else {
            RunStatus::Running
        };
        save_run(&app, &run)?;
        for task in &tasks {
            save_task(&app, task)?;
        }
        if run.status == RunStatus::Running {
            let cancel = app.orchestrator.register_active(&run.id).await;
            tokio::spawn(scheduler::drive_run(app.clone(), run.id.clone(), cancel));
        }
    } else {
        // Async DAG planning via read-only Planner run.
        save_run(&app, &run)?;
        let p_app = app.clone();
        let p_run = run.clone();
        tokio::spawn(async move {
            let planner_target = p_run.policy.default_author.clone();
            match planner::generate_dag_plan(&p_app, &p_run, &planner_target).await {
                Ok(drafts) => {
                    if let Ok(tasks) = planner::materialize_tasks(&p_run, drafts)
                        && topological_order(&tasks).is_ok()
                    {
                        let overlaps = detect_parallel_path_overlaps(&tasks);
                        for t in &tasks {
                            let _ = save_task(&p_app, t);
                        }
                        if let Ok(Some(mut latest)) = load_run(&p_app, &p_run.id) {
                            latest.path_overlaps = overlaps;
                            latest.status = if latest.policy.require_plan_approval {
                                RunStatus::AwaitingPlanApproval
                            } else {
                                RunStatus::Running
                            };
                            latest.updated_at = now();
                            let _ = save_run(&p_app, &latest);
                            if latest.status == RunStatus::Running {
                                let cancel = p_app.orchestrator.register_active(&latest.id).await;
                                tokio::spawn(scheduler::drive_run(
                                    p_app.clone(),
                                    latest.id.clone(),
                                    cancel,
                                ));
                            }
                        }
                    } else if let Ok(Some(mut latest)) = load_run(&p_app, &p_run.id) {
                        latest.status = RunStatus::NeedsAttention;
                        latest.error = Some("Planner 生成的 DAG 存在循环依赖或格式异常".into());
                        latest.updated_at = now();
                        let _ = save_run(&p_app, &latest);
                    }
                }
                Err(err) => {
                    if let Ok(Some(mut latest)) = load_run(&p_app, &p_run.id) {
                        latest.status = RunStatus::NeedsAttention;
                        latest.error = Some(format!("自动拆解计划失败：{err}"));
                        latest.updated_at = now();
                        let _ = save_run(&p_app, &latest);
                    }
                }
            }
        });
    }

    get_run_detail(&app, &run_id)
}

/// Replace/edit the DAG task plan while a run is in `AwaitingPlanApproval` or `NeedsAttention`.
pub fn update_plan(app: &Workbench, run_id: &str, drafts: Vec<PlanTaskDraft>) -> Result<Value> {
    let mut run = load_run(app, run_id)?.ok_or_else(|| anyhow::anyhow!("编排 Run 不存在"))?;
    ensure!(
        matches!(
            run.status,
            RunStatus::AwaitingPlanApproval | RunStatus::NeedsAttention | RunStatus::Planning
        ),
        "仅可在计划待审批或待处理状态下编辑任务 DAG"
    );
    let new_tasks = planner::materialize_tasks(&run, drafts)?;
    let _ = topological_order(&new_tasks)?;
    let overlaps = detect_parallel_path_overlaps(&new_tasks);

    for old in load_tasks(app, run_id)? {
        let _ = app.store.delete(KIND_TASK, &old.id);
    }
    for task in &new_tasks {
        save_task(app, task)?;
    }
    run.path_overlaps = overlaps;
    run.status = RunStatus::AwaitingPlanApproval;
    run.error = None;
    run.updated_at = now();
    save_run(app, &run)?;
    get_run_detail(app, run_id)
}

/// Approve a plan and launch the DAG scheduler.
pub async fn approve_plan(app: Arc<Workbench>, run_id: &str) -> Result<Value> {
    let mut run = load_run(&app, run_id)?.ok_or_else(|| anyhow::anyhow!("编排 Run 不存在"))?;
    ensure!(
        matches!(
            run.status,
            RunStatus::AwaitingPlanApproval | RunStatus::NeedsAttention
        ),
        "当前状态无需审批启动"
    );
    let tasks = load_tasks(&app, run_id)?;
    ensure!(!tasks.is_empty(), "请先添加至少一个编排任务");
    let _ = topological_order(&tasks)?;

    run.status = RunStatus::Running;
    run.error = None;
    run.updated_at = now();
    save_run(&app, &run)?;

    let cancel = app.orchestrator.register_active(&run.id).await;
    tokio::spawn(scheduler::drive_run(app.clone(), run.id.clone(), cancel));
    get_run_detail(&app, run_id)
}

/// Manually re-dispatch a task (with optional engine/model override, human diff annotations,
/// and extra feedback note) or trigger a targeted rework on its worktree.
pub async fn redispatch_task(
    app: Arc<Workbench>,
    run_id: &str,
    task_id: &str,
    override_author: Option<EngineTarget>,
    override_reviewer: Option<Option<EngineTarget>>,
    note: Option<String>,
    include_annotations: bool,
) -> Result<Value> {
    let mut run = load_run(&app, run_id)?.ok_or_else(|| anyhow::anyhow!("编排 Run 不存在"))?;
    let mut task = load_task(&app, task_id)?.ok_or_else(|| anyhow::anyhow!("任务不存在"))?;
    ensure!(task.run_id == run_id, "任务不属于该编排 Run");

    if let Some(author) = override_author {
        task.assigned_author = author;
    }
    if let Some(reviewer) = override_reviewer {
        task.assigned_reviewer = reviewer;
    }

    let annotations: Vec<DiffAnnotation> = if include_annotations {
        load_annotations(&app, run_id)?
            .into_iter()
            .filter(|a| a.task_id == task_id && !a.resolved)
            .collect()
    } else {
        Vec::new()
    };

    let prior_dispatches = load_dispatches(&app, run_id)?;
    let attempt = prior_dispatches
        .iter()
        .filter(|d| d.task_id == task_id && d.role == DispatchRole::Author)
        .count() as u32
        + 1;
    let worktree_key = task
        .worktree_key
        .clone()
        .unwrap_or_else(|| format!("{}:orch-task-{}", run.project_id, task.id));
    task.worktree_key = Some(worktree_key.clone());
    task.status = TaskStatus::Reworking;
    task.error = None;
    task.updated_at = now();
    save_task(&app, &task)?;

    run.status = RunStatus::Running;
    run.error = None;
    run.updated_at = now();
    save_run(&app, &run)?;

    let latest_review = load_reviews(&app, run_id)?
        .into_iter()
        .filter(|r| r.task_id == task_id)
        .last();

    let prompt = reviewer::build_rework_prompt(
        &task,
        latest_review.as_ref(),
        &annotations,
        note.as_deref(),
    );

    let cancel = app.orchestrator.register_active(&run.id).await;
    let bg_app = app.clone();
    let bg_run = run.clone();
    let bg_task = task.clone();
    tokio::spawn(async move {
        let outcome = executor::execute_dispatch(
            &bg_app,
            &bg_run,
            &bg_task,
            DispatchRole::Author,
            attempt,
            &bg_task.assigned_author,
            Permission::WorkspaceWrite,
            prompt,
            worktree_key,
            cancel.clone(),
        )
        .await;

        if let Ok((author_dispatch, _)) = outcome {
            // Mark consumed annotations resolved once rework finishes.
            if author_dispatch.status == DispatchStatus::Completed {
                for mut ann in annotations {
                    ann.resolved = true;
                    let _ = bg_app.store.put(
                        KIND_ANNOTATION,
                        &ann.id,
                        serde_json::to_value(&ann).unwrap_or(Value::Null),
                    );
                }
            }
            if let Ok(Some(mut t)) = load_task(&bg_app, &bg_task.id) {
                t.active_dispatch_id = Some(author_dispatch.id.clone());
                if author_dispatch.status == DispatchStatus::Completed {
                    if let Some(reviewer_target) = t.assigned_reviewer.clone() {
                        t.review_round += 1;
                        t.status = TaskStatus::InReview;
                        t.updated_at = now();
                        let _ = save_task(&bg_app, &t);
                        if let Ok((rev, _)) = reviewer::run_blind_review(
                            &bg_app,
                            &bg_run,
                            &t,
                            &author_dispatch,
                            &reviewer_target,
                            t.review_round,
                            cancel.clone(),
                        )
                        .await
                        {
                            if rev.verdict == ReviewVerdict::Approved {
                                t.accepted_dispatch_id = Some(author_dispatch.id.clone());
                                t.status = TaskStatus::Accepted;
                                t.error = None;
                            } else {
                                t.status = TaskStatus::NeedsAttention;
                                t.error = Some(rev.summary);
                            }
                            t.updated_at = now();
                            let _ = save_task(&bg_app, &t);
                        }
                    } else {
                        t.accepted_dispatch_id = Some(author_dispatch.id.clone());
                        t.status = TaskStatus::Accepted;
                        t.updated_at = now();
                        let _ = save_task(&bg_app, &t);
                    }
                } else {
                    t.status = TaskStatus::Failed;
                    t.error = author_dispatch.error.clone();
                    t.updated_at = now();
                    let _ = save_task(&bg_app, &t);
                }
            }
        }
        // Re-drive the run to unlock downstream tasks / trigger integration if all accepted.
        scheduler::drive_run(bg_app, bg_run.id, cancel).await;
    });

    get_run_detail(&app, run_id)
}

/// Select a winning dispatch (e.g., in `Compete` mode or manually accepting a `NeedsAttention` task).
pub async fn select_dispatch(
    app: Arc<Workbench>,
    run_id: &str,
    task_id: &str,
    dispatch_id: &str,
) -> Result<Value> {
    let mut task = load_task(&app, task_id)?.ok_or_else(|| anyhow::anyhow!("任务不存在"))?;
    ensure!(task.run_id == run_id, "任务不属于该编排 Run");
    let dispatches = load_dispatches(&app, run_id)?;
    let chosen = dispatches
        .iter()
        .find(|d| d.id == dispatch_id && d.task_id == task_id)
        .ok_or_else(|| anyhow::anyhow!("找不到对应的 Dispatch 记录"))?;
    ensure!(
        chosen.status == DispatchStatus::Completed,
        "只能选择已完成的 Dispatch 作为胜出方案"
    );

    task.accepted_dispatch_id = Some(chosen.id.clone());
    task.active_dispatch_id = Some(chosen.id.clone());
    task.worktree_key = Some(chosen.worktree_key.clone());
    task.status = TaskStatus::Accepted;
    task.error = None;
    task.updated_at = now();
    save_task(&app, &task)?;

    // Check if all tasks are now accepted; if so, trigger integration dry-run automatically.
    let all_tasks = load_tasks(&app, run_id)?;
    if all_tasks.iter().all(|t| t.status == TaskStatus::Accepted) {
        let _ = run_integration(&app, run_id).await?;
    }
    get_run_detail(&app, run_id)
}

pub async fn get_dispatch_diff(
    app: &Workbench,
    run_id: &str,
    dispatch_id: &str,
) -> Result<Value> {
    let run = load_run(app, run_id)?.ok_or_else(|| anyhow::anyhow!("编排 Run 不存在"))?;
    let dispatches = load_dispatches(app, run_id)?;
    let dispatch = dispatches
        .into_iter()
        .find(|d| d.id == dispatch_id)
        .ok_or_else(|| anyhow::anyhow!("Dispatch 不存在"))?;
    let source = PathBuf::from(&run.workspace_source).canonicalize()?;
    let wt_root = executor::resolve_worktree_path(app, &source, &dispatch.worktree_key).await?;
    let (diff, digest) = executor::extract_worktree_patch(app, &wt_root, &run.base_sha).await?;
    let stats = parse_diff_stats(&diff);
    Ok(json!({
        "dispatch_id": dispatch_id,
        "worktree_key": dispatch.worktree_key,
        "base_sha": run.base_sha,
        "digest": digest,
        "stats": stats,
        "diff": diff,
    }))
}

pub fn add_annotation(
    app: &Workbench,
    run_id: &str,
    dispatch_id: &str,
    path: String,
    line: u32,
    hunk_id: Option<String>,
    body: String,
) -> Result<DiffAnnotation> {
    ensure!(!path.trim().is_empty() && !body.trim().is_empty(), "文件路径与批注内容不能为空");
    let dispatches = load_dispatches(app, run_id)?;
    let dispatch = dispatches
        .into_iter()
        .find(|d| d.id == dispatch_id)
        .ok_or_else(|| anyhow::anyhow!("Dispatch 不存在"))?;
    let ann = DiffAnnotation {
        id: id("oann"),
        run_id: run_id.to_string(),
        task_id: dispatch.task_id,
        dispatch_id: dispatch_id.to_string(),
        path: path.trim().to_string(),
        line,
        hunk_id,
        body: body.trim().to_string(),
        resolved: false,
        created_at: now(),
    };
    app.store
        .put(KIND_ANNOTATION, &ann.id, serde_json::to_value(&ann)?)?;
    app.runtime
        .events
        .publish_domain("orchestrations_changed", Some(run_id));
    Ok(ann)
}

pub async fn run_integration(app: &Workbench, run_id: &str) -> Result<Value> {
    let mut run = load_run(app, run_id)?.ok_or_else(|| anyhow::anyhow!("编排 Run 不存在"))?;
    let tasks = load_tasks(app, run_id)?;
    let dispatches = load_dispatches(app, run_id)?;
    let cancel = CancellationToken::new();
    let (summary, diff) = integrator::integrate_run(app, &run, &tasks, &dispatches, &cancel).await?;
    let has_issues = !summary.conflicts.is_empty() || summary.checks.iter().any(|c| !c.passed);
    run.integration_worktree_key = Some(summary.worktree_key.clone());
    run.integration = Some(summary.clone());
    run.status = if has_issues {
        RunStatus::NeedsAttention
    } else {
        RunStatus::ReadyToMerge
    };
    run.updated_at = now();
    save_run(app, &run)?;
    Ok(json!({
        "integration": summary,
        "diff": diff,
    }))
}

pub async fn merge_run(
    app: &Workbench,
    run_id: &str,
    strategy: &str,
    digest: &str,
    branch: Option<&str>,
) -> Result<Value> {
    let mut run = load_run(app, run_id)?.ok_or_else(|| anyhow::anyhow!("编排 Run 不存在"))?;
    let summary = integrator::merge_integration(app, &run, strategy, digest, branch).await?;
    run.integration = Some(summary.clone());
    run.status = RunStatus::Completed;
    run.updated_at = now();
    save_run(app, &run)?;
    Ok(json!({
        "ok": true,
        "integration": summary,
        "run": run,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    async fn init_temp_git_repo(dir: &std::path::Path) -> Result<()> {
        git(dir, &["init"], None).await?;
        git(dir, &["config", "user.name", "Test User"], None).await?;
        git(dir, &["config", "user.email", "test@example.com"], None).await?;
        std::fs::write(dir.join("hello.txt"), "initial\n")?;
        git(dir, &["add", "."], None).await?;
        git(dir, &["commit", "-m", "initial"], None).await?;
        Ok(())
    }

    fn write_mock_acp_orchestrator_agy(dir: &std::path::Path) -> PathBuf {
        let path = dir.join("mock-orch-agy");
        let script = r#"#!/usr/bin/env python3
import json, os, sys

args = sys.argv[1:]
if args[:1] == ["--version"]:
    print("1.6.1-mock")
    sys.exit(0)
if args[:2] == ["acp", "--help"]:
    print("Usage: agy acp")
    sys.exit(0)
if args[:2] == ["login", "--status"]:
    print("Signed in as mock@example.com")
    sys.exit(0)
if args[:1] != ["acp"]:
    sys.exit(1)

def send(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

cwd = os.getcwd()
sid = "orch-acp-sess"

for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    msg = json.loads(line)
    method = msg.get("method")
    rid = msg.get("id")
    if method == "initialize":
        send({"jsonrpc": "2.0", "id": rid, "result": {"protocolVersion": 1, "agentInfo": {"name": "Mock ACP"}, "agentCapabilities": {"loadSession": True}}})
    elif method in ("session/new", "session/load"):
        cwd = msg.get("params", {}).get("cwd", cwd)
        send({"jsonrpc": "2.0", "id": rid, "result": {"sessionId": sid, "configOptions": []}})
    elif method in ("session/set_config_option", "session/set_mode", "session/set_model"):
        send({"jsonrpc": "2.0", "id": rid, "result": {}})
    elif method == "session/prompt":
        text = "".join(b.get("text", "") for b in msg.get("params", {}).get("prompt", []) if b.get("type") == "text")
        if "盲审模式" in text:
            # Approve once feature.txt contains v2; otherwise ask for revision.
            if "feature-v2" in text:
                reply = '```json\n{"verdict":"approved","summary":"All checks passed","findings":[]}\n```'
            else:
                reply = '```json\n{"verdict":"needs_revision","summary":"Needs feature-v2 marker","findings":[{"path":"feature.txt","line":1,"severity":"major","category":"correctness","comment":"Missing v2","suggestion":"Write feature-v2"}]}\n```'
        elif "定向修订" in text:
            with open(os.path.join(cwd, "feature.txt"), "w") as f:
                f.write("feature-v2\n")
            reply = "Updated feature.txt to feature-v2"
        else:
            fname = "task_b.txt" if "TASK_B" in text else "feature.txt"
            content = "from-task-b\n" if "TASK_B" in text else "feature-v1\n"
            with open(os.path.join(cwd, fname), "w") as f:
                f.write(content)
            reply = f"Wrote {fname}"
        send({
            "jsonrpc": "2.0",
            "method": "session/update",
            "params": {"sessionId": sid, "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": reply}}}
        })
        send({
            "jsonrpc": "2.0",
            "id": rid,
            "result": {"stopReason": "end_turn", "usage": {"inputTokens": 100, "outputTokens": 50, "totalTokens": 150}}
        })
"#;
        std::fs::write(&path, script).expect("write mock agy");
        let mut perms = std::fs::metadata(&path).expect("meta").permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&path, perms).expect("chmod");
        path
    }

    #[tokio::test]
    async fn end_to_end_write_review_rework_integrate_and_merge_branch_and_workspace() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let data = dir.path().join("data");
        let workspace = dir.path().join("repo");
        std::fs::create_dir_all(&workspace)?;
        init_temp_git_repo(&workspace).await?;

        let mock_bin = write_mock_acp_orchestrator_agy(dir.path());
        unsafe {
            std::env::set_var("WORKBENCH_AGY_BIN", &mock_bin);
        }

        let app = Workbench::open(data, workspace.clone())?;
        let project = app
            .store
            .entities("project")?
            .into_iter()
            .next()
            .ok_or_else(|| anyhow::anyhow!("missing project"))?;
        let project_id = project["id"].as_str().unwrap().to_string();

        let updated = app.model.lock().await.updated(json!({
            "multi_provider": true,
            "default_provider_id": "antigravity-acp",
            "default_model": "gemini-4-neon",
            "providers": [{
                "id": "antigravity-acp",
                "name": "Antigravity ACP",
                "preset": "antigravity-acp",
                "auth_mode": "antigravity_acp",
                "supports_images": true,
                "context_tokens": 1000000,
                "output_tokens": 65536,
                "models": [
                    {"model": "gemini-4-neon", "reasoning_effort": "high"},
                    {"model": "gemini-4-carbon", "reasoning_effort": "medium"}
                ]
            }]
        }))?;
        *app.model.lock().await = updated;

        // Run Write + Blind Review (Round 1 requests revision -> Round 2 writes feature-v2 -> Approved -> Auto Integrate).
        let created = create_run(
            app.clone(),
            CreateRunRequest {
                project_id: project_id.clone(),
                title: Some("Feature V2 Orchestration".into()),
                goal: "Implement feature.txt and pass blind review".into(),
                mode: OrchestrationMode::WriteReview,
                policy: OrchestrationPolicy {
                    max_concurrency: 2,
                    max_review_rounds: 2,
                    task_timeout_secs: 120,
                    require_plan_approval: false,
                    require_merge_approval: true,
                    default_author: EngineTarget {
                        model: Some("gemini-4-neon".into()),
                        reasoning_effort: Some("high".into()),
                        label: None,
                    },
                    default_reviewer: Some(EngineTarget {
                        model: Some("gemini-4-carbon".into()),
                        reasoning_effort: Some("medium".into()),
                        label: None,
                    }),
                    competitors: Vec::new(),
                    acceptance_commands: Vec::new(),
                },
                tasks: Vec::new(),
            },
        )
        .await?;

        let run_id = created["run"]["id"].as_str().unwrap().to_string();

        let mut final_detail = Value::Null;
        for _ in 0..160 {
            let detail = get_run_detail(&app, &run_id)?;
            let status = detail["run"]["status"].as_str().unwrap_or("");
            if matches!(status, "ready_to_merge" | "needs_attention" | "cancelled") {
                final_detail = detail;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }

        assert_eq!(
            final_detail["run"]["status"], "ready_to_merge",
            "detail={final_detail}"
        );
        assert_eq!(final_detail["reviews"].as_array().unwrap().len(), 2);
        assert_eq!(final_detail["reviews"][0]["verdict"], "needs_revision");
        assert_eq!(final_detail["reviews"][1]["verdict"], "approved");

        let digest = final_detail["run"]["integration"]["digest"]
            .as_str()
            .unwrap()
            .to_string();

        // Main workspace must still be completely untouched prior to human merge.
        assert!(!workspace.join("feature.txt").exists());

        // Export to branch first.
        let branch_merged = merge_run(&app, &run_id, "branch", &digest, Some("orch/test-v2")).await?;
        assert_eq!(branch_merged["integration"]["merged_branch"], "orch/test-v2");

        // Also verify direct apply to workspace.
        let ws_merged = merge_run(&app, &run_id, "workspace", &digest, None).await?;
        assert_eq!(ws_merged["integration"]["applied_to_workspace"], true);
        assert_eq!(
            std::fs::read_to_string(workspace.join("feature.txt"))?,
            "feature-v2\n"
        );

        // Verify dispatch diff & line-level annotation persistence.
        let author_dispatch_id = final_detail["tasks"][0]["accepted_dispatch_id"]
            .as_str()
            .unwrap()
            .to_string();
        let diff_payload = get_dispatch_diff(&app, &run_id, &author_dispatch_id).await?;
        assert!(
            diff_payload["diff"]
                .as_str()
                .unwrap_or("")
                .contains("feature-v2")
        );
        let ann = add_annotation(
            &app,
            &run_id,
            &author_dispatch_id,
            "feature.txt".into(),
            1,
            None,
            "Looks great".into(),
        )?;
        assert_eq!(ann.line, 1);

        // Verify DAG parallel mode: 2 independent tasks run in separate worktrees, then integrate cleanly.
        // Reset workspace back to clean committed state for the second orchestration run.
        git(&workspace, &["add", "."], None).await?;
        git(&workspace, &["commit", "-m", "apply feature v2"], None).await?;

        let dag_created = create_run(
            app.clone(),
            CreateRunRequest {
                project_id,
                title: Some("Parallel DAG Run".into()),
                goal: "Run two independent worktree tasks in parallel".into(),
                mode: OrchestrationMode::DagParallel,
                policy: OrchestrationPolicy {
                    max_concurrency: 2,
                    max_review_rounds: 0,
                    task_timeout_secs: 120,
                    require_plan_approval: true,
                    require_merge_approval: true,
                    default_author: EngineTarget {
                        model: Some("gemini-4-neon".into()),
                        reasoning_effort: Some("medium".into()),
                        label: None,
                    },
                    default_reviewer: None,
                    competitors: Vec::new(),
                    acceptance_commands: Vec::new(),
                },
                tasks: vec![
                    PlanTaskDraft {
                        key: "part-a".into(),
                        title: "Write feature".into(),
                        spec: "Write part A".into(),
                        depends_on: Vec::new(),
                        owned_paths: vec!["feature.txt".into()],
                        acceptance_commands: Vec::new(),
                        assigned_author: None,
                        assigned_reviewer: None,
                    },
                    PlanTaskDraft {
                        key: "part-b".into(),
                        title: "Write TASK_B".into(),
                        spec: "Write TASK_B output".into(),
                        depends_on: Vec::new(),
                        owned_paths: vec!["task_b.txt".into()],
                        acceptance_commands: Vec::new(),
                        assigned_author: None,
                        assigned_reviewer: None,
                    },
                ],
            },
        )
        .await?;
        let dag_run_id = dag_created["run"]["id"].as_str().unwrap().to_string();
        assert_eq!(dag_created["run"]["status"], "awaiting_plan_approval");
        assert!(dag_created["run"]["path_overlaps"].as_array().unwrap().is_empty());

        approve_plan(app.clone(), &dag_run_id).await?;
        let mut dag_final = Value::Null;
        for _ in 0..160 {
            let detail = get_run_detail(&app, &dag_run_id)?;
            let status = detail["run"]["status"].as_str().unwrap_or("");
            if matches!(status, "ready_to_merge" | "needs_attention" | "cancelled") {
                dag_final = detail;
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        assert_eq!(dag_final["run"]["status"], "ready_to_merge", "dag={dag_final}");
        let dag_digest = dag_final["run"]["integration"]["digest"]
            .as_str()
            .unwrap()
            .to_string();
        merge_run(&app, &dag_run_id, "workspace", &dag_digest, None).await?;
        assert_eq!(
            std::fs::read_to_string(workspace.join("task_b.txt"))?,
            "from-task-b\n"
        );

        unsafe {
            std::env::remove_var("WORKBENCH_AGY_BIN");
        }
        Ok(())
    }
}
