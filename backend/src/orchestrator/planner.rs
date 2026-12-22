//! Task DAG Planner: decomposes a high-level goal into structured tasks with `owned_paths`,
//! dependencies, and acceptance checks using a read-only Workbench run.

use super::model::{
    EngineTarget, OrchestrationRun, OrchestrationTask, PlanTaskDraft, TaskKind, TaskStatus,
    extract_json_block,
};
use crate::Workbench;
use crate::types::{Permission, RunRequest, id, now};
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

fn build_repo_overview(root: &Path) -> String {
    let mut entries = Vec::new();
    for entry in walkdir::WalkDir::new(root)
        .max_depth(3)
        .into_iter()
        .filter_entry(|e| {
            let name = e.file_name().to_string_lossy();
            !matches!(
                name.as_ref(),
                ".git" | "node_modules" | "target" | "dist" | ".next" | ".agent-state"
            )
        })
        .flatten()
    {
        if entry.depth() == 0 {
            continue;
        }
        if let Ok(rel) = entry.path().strip_prefix(root) {
            let suffix = if entry.file_type().is_dir() { "/" } else { "" };
            entries.push(format!("{}{suffix}", rel.display()));
        }
        if entries.len() >= 120 {
            break;
        }
    }
    entries.sort();
    entries.join("\n")
}

/// Convert validated `PlanTaskDraft` items into persisted `OrchestrationTask` nodes.
pub(crate) fn materialize_tasks(
    run: &OrchestrationRun,
    drafts: Vec<PlanTaskDraft>,
) -> Result<Vec<OrchestrationTask>> {
    ensure!(!drafts.is_empty() && drafts.len() <= 16, "编排任务数须在 1–16 之间");
    let ts = now();
    let mut key_to_id: HashMap<String, String> = HashMap::new();
    let mut raw_tasks = Vec::with_capacity(drafts.len());

    for (idx, draft) in drafts.into_iter().enumerate() {
        let key = if draft.key.trim().is_empty() {
            format!("task-{}", idx + 1)
        } else {
            draft.key.trim().to_string()
        };
        let task_id = id("otask");
        ensure!(
            key_to_id.insert(key.clone(), task_id.clone()).is_none(),
            "重复的任务标识：{key}"
        );
        raw_tasks.push((task_id, key, draft));
    }

    let mut tasks = Vec::with_capacity(raw_tasks.len());
    for (task_id, key, draft) in raw_tasks {
        let depends_on: Vec<String> = draft
            .depends_on
            .into_iter()
            .filter_map(|dep| {
                let d = dep.trim();
                if d.is_empty() {
                    None
                } else {
                    Some(key_to_id.get(d).cloned().unwrap_or_else(|| d.to_string()))
                }
            })
            .collect();
        let author = draft
            .assigned_author
            .filter(|t| t.model.is_some() || t.reasoning_effort.is_some())
            .unwrap_or_else(|| run.policy.default_author.clone());
        let reviewer = draft
            .assigned_reviewer
            .or_else(|| run.policy.default_reviewer.clone());
        let acceptance = if draft.acceptance_commands.is_empty() {
            run.policy.acceptance_commands.clone()
        } else {
            draft.acceptance_commands
        };
        tasks.push(OrchestrationTask {
            id: task_id.clone(),
            run_id: run.id.clone(),
            key,
            title: draft.title.trim().to_string(),
            spec: draft.spec.trim().to_string(),
            kind: TaskKind::Implement,
            depends_on,
            owned_paths: draft.owned_paths,
            acceptance_commands: acceptance,
            status: TaskStatus::Pending,
            review_round: 0,
            max_review_rounds: run.policy.max_review_rounds,
            active_dispatch_id: None,
            accepted_dispatch_id: None,
            worktree_key: Some(format!("{}:orch-task-{task_id}", run.project_id)),
            assigned_author: author,
            assigned_reviewer: reviewer,
            error: None,
            created_at: ts.clone(),
            updated_at: ts.clone(),
        });
    }
    Ok(tasks)
}

/// Build the initial single-task draft for `WriteReview` or `Compete` modes.
pub(crate) fn single_task_draft(run: &OrchestrationRun) -> PlanTaskDraft {
    PlanTaskDraft {
        key: "main".into(),
        title: run.title.clone(),
        spec: run.goal.clone(),
        depends_on: Vec::new(),
        owned_paths: Vec::new(),
        acceptance_commands: run.policy.acceptance_commands.clone(),
        assigned_author: Some(run.policy.default_author.clone()),
        assigned_reviewer: run.policy.default_reviewer.clone(),
    }
}

/// Ask an LLM (read-only Workbench run) to decompose `run.goal` into a Task DAG.
pub(crate) async fn generate_dag_plan(
    app: &Arc<Workbench>,
    run: &OrchestrationRun,
    planner_target: &EngineTarget,
) -> Result<Vec<PlanTaskDraft>> {
    let repo_map = build_repo_overview(Path::new(&run.workspace_source));
    let prompt = format!(
        "你是资深软件架构师与多 Agent 编排规划器。请将下面的研发目标拆解为可并行执行且文件所有权尽量不重叠的任务 DAG。\n\
        【重要】只读分析项目即可，不要修改任何文件；最终回复必须包含一个标准 ```json ... ``` 代码块，结构如下：\n\
        ```json\n\
        {{\n  \"tasks\": [\n    {{\n      \"key\": \"short-kebab-id\",\n      \"title\": \"简洁中文任务标题\",\n      \"spec\": \"精确实现规格、边界条件与不要改动的范围\",\n      \"depends_on\": [],\n      \"owned_paths\": [\"relative/glob/**\"],\n      \"acceptance_commands\": [\"可运行的验证命令，可为空\"]\n    }}\n  ]\n}}\n\
        ```\n\
        规则：\n\
        1. 任务数控制在 2 到 6 个，粒度适中，避免无意义碎拆。\n\
        2. 并行任务（无依赖关系的任务）的 `owned_paths` 必须尽量互斥；如果两个任务必须修改同一公共文件，请用 `depends_on` 串行化。\n\
        3. 每个任务都必须有清晰的完成标准。\n\n\
        项目目录概览：\n{repo_map}\n\n\
        研发目标：\n{}",
        run.goal
    );

    let thread_id = id("orch-plan");
    let req: RunRequest = serde_json::from_value(json!({
        "prompt": prompt,
        "thread_id": thread_id,
        "workspace_id": run.project_id,
        "permission_mode": Permission::ReadOnly,
        "isolation": "shared",
        "model": planner_target.model,
        "reasoning_effort": planner_target.reasoning_effort,
        "budget_seconds": 300,
    }))?;
    let wb_run_id = app.start_run(req, None).await?;
    let result_text = wait_for_workbench_run(app, &wb_run_id, Duration::from_secs(320)).await?;
    let parsed = extract_json_block(&result_text)
        .ok_or_else(|| anyhow::anyhow!("Planner 未返回有效 JSON 任务计划"))?;
    let tasks_val = parsed["tasks"]
        .as_array()
        .ok_or_else(|| anyhow::anyhow!("Planner JSON 缺少 tasks 数组"))?;
    let mut drafts = Vec::new();
    for item in tasks_val {
        let draft: PlanTaskDraft = serde_json::from_value(item.clone())?;
        if !draft.title.trim().is_empty() && !draft.spec.trim().is_empty() {
            drafts.push(draft);
        }
    }
    ensure!(!drafts.is_empty(), "Planner 未生成任何有效任务");
    Ok(drafts)
}

pub(crate) async fn wait_for_workbench_run(
    app: &Arc<Workbench>,
    wb_run_id: &str,
    timeout: Duration,
) -> Result<String> {
    let mut rx = app.runtime.events.subscribe_run(wb_run_id);
    let deadline = tokio::time::Instant::now() + timeout;

    loop {
        let snapshot = app.store.run_async(wb_run_id.to_string()).await?;
        let status = snapshot["status"].as_str().unwrap_or("");
        match status {
            "completed" | "needs_attention" => {
                return Ok(snapshot["result"].as_str().unwrap_or("").to_string());
            }
            "failed" | "cancelled" | "interrupted" | "paused" => {
                let reason = snapshot["result"].as_str().unwrap_or("运行未完成");
                anyhow::bail!("子运行 {wb_run_id} 结束于 {status}：{reason}");
            }
            _ => {}
        }

        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            let _ = app.cancel_run(wb_run_id).await;
            anyhow::bail!("子运行 {wb_run_id} 超时");
        }

        match tokio::time::timeout(remaining.min(Duration::from_secs(2)), rx.recv()).await {
            Ok(Ok(event)) if event["kind"] == "run_complete" => continue,
            Ok(Ok(_)) => continue,
            Ok(Err(_)) => continue,
            Err(_) => continue,
        }
    }
}

/// Helper to read a JSON array of strings safely.
#[allow(dead_code)]
pub(crate) fn _value_string_list(v: &Value) -> Vec<String> {
    v.as_array()
        .into_iter()
        .flatten()
        .filter_map(|x| x.as_str().map(str::to_string))
        .collect()
}
