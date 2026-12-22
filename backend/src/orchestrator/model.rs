//! Domain types, validation, DAG cycle detection, and `owned_paths` static overlap checks
//! for the Workbench Multi-Agent Orchestrator (`Run -> Task -> Dispatch`).

use anyhow::{Result, ensure};
use globset::Glob;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet, VecDeque};

pub(crate) const KIND_RUN: &str = "orch_run";
pub(crate) const KIND_TASK: &str = "orch_task";
pub(crate) const KIND_DISPATCH: &str = "orch_dispatch";
pub(crate) const KIND_REVIEW: &str = "orch_review";
pub(crate) const KIND_ANNOTATION: &str = "orch_annotation";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OrchestrationMode {
    WriteReview,
    DagParallel,
    Compete,
    Coordinator,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunStatus {
    Planning,
    AwaitingPlanApproval,
    Running,
    Integrating,
    ReadyToMerge,
    Completed,
    NeedsAttention,
    Cancelled,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskKind {
    Implement,
    Review,
    Verify,
    ConflictResolve,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TaskStatus {
    Pending,
    Ready,
    Running,
    InReview,
    Reworking,
    Accepted,
    Failed,
    NeedsAttention,
    Cancelled,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DispatchRole {
    Planner,
    Author,
    Reviewer,
    ConflictResolver,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DispatchStatus {
    Queued,
    Running,
    Completed,
    Failed,
    Interrupted,
    Cancelled,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReviewVerdict {
    Approved,
    NeedsRevision,
    Blocked,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct EngineTarget {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct OrchestrationPolicy {
    #[serde(default = "default_max_concurrency")]
    pub max_concurrency: usize,
    #[serde(default = "default_max_review_rounds")]
    pub max_review_rounds: u32,
    #[serde(default = "default_task_timeout_secs")]
    pub task_timeout_secs: u64,
    #[serde(default)]
    pub require_plan_approval: bool,
    #[serde(default = "default_true")]
    pub require_merge_approval: bool,
    #[serde(default)]
    pub default_author: EngineTarget,
    #[serde(default)]
    pub default_reviewer: Option<EngineTarget>,
    #[serde(default)]
    pub competitors: Vec<EngineTarget>,
    #[serde(default)]
    pub acceptance_commands: Vec<String>,
}

fn default_max_concurrency() -> usize {
    3
}
fn default_max_review_rounds() -> u32 {
    2
}
fn default_task_timeout_secs() -> u64 {
    1200
}
fn default_true() -> bool {
    true
}

impl Default for OrchestrationPolicy {
    fn default() -> Self {
        Self {
            max_concurrency: default_max_concurrency(),
            max_review_rounds: default_max_review_rounds(),
            task_timeout_secs: default_task_timeout_secs(),
            require_plan_approval: false,
            require_merge_approval: true,
            default_author: EngineTarget::default(),
            default_reviewer: None,
            competitors: Vec::new(),
            acceptance_commands: Vec::new(),
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct DiffStats {
    pub files: usize,
    pub additions: usize,
    pub deletions: usize,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct UsageRecord {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub total_tokens: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PathOverlapWarning {
    pub task_a: String,
    pub task_b: String,
    pub pattern_a: String,
    pub pattern_b: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct IntegrationSummary {
    pub worktree_key: String,
    pub base_sha: String,
    pub head_sha: String,
    pub digest: String,
    pub diff_stats: DiffStats,
    pub integrated_tasks: Vec<String>,
    #[serde(default)]
    pub conflicts: Vec<IntegrationConflict>,
    #[serde(default)]
    pub checks: Vec<CheckResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub merged_branch: Option<String>,
    #[serde(default)]
    pub applied_to_workspace: bool,
    pub updated_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct IntegrationConflict {
    pub task_id: String,
    pub task_title: String,
    pub message: String,
    #[serde(default)]
    pub files: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct CheckResult {
    pub command: String,
    pub passed: bool,
    pub exit_code: i32,
    pub output_tail: String,
    pub duration_ms: u64,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct OrchestrationRun {
    pub id: String,
    pub project_id: String,
    pub workspace_source: String,
    pub title: String,
    pub goal: String,
    pub mode: OrchestrationMode,
    pub status: RunStatus,
    pub base_sha: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub integration_worktree_key: Option<String>,
    pub policy: OrchestrationPolicy,
    #[serde(default)]
    pub path_overlaps: Vec<PathOverlapWarning>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub integration: Option<IntegrationSummary>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct OrchestrationTask {
    pub id: String,
    pub run_id: String,
    pub key: String,
    pub title: String,
    pub spec: String,
    pub kind: TaskKind,
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default)]
    pub owned_paths: Vec<String>,
    #[serde(default)]
    pub acceptance_commands: Vec<String>,
    pub status: TaskStatus,
    pub review_round: u32,
    pub max_review_rounds: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub active_dispatch_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accepted_dispatch_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub worktree_key: Option<String>,
    #[serde(default)]
    pub assigned_author: EngineTarget,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assigned_reviewer: Option<EngineTarget>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct OrchestrationDispatch {
    pub id: String,
    pub run_id: String,
    pub task_id: String,
    pub role: DispatchRole,
    pub attempt: u32,
    pub engine: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<String>,
    pub permission_mode: String,
    pub workbench_thread_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workbench_run_id: Option<String>,
    pub worktree_key: String,
    pub status: DispatchStatus,
    pub base_sha: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub diff_digest: Option<String>,
    #[serde(default)]
    pub diff_stats: DiffStats,
    #[serde(default)]
    pub usage: UsageRecord,
    #[serde(default)]
    pub checks: Vec<CheckResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    pub started_at: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ReviewFinding {
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    pub severity: String,
    #[serde(default)]
    pub category: String,
    pub comment: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suggestion: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ReviewArtifact {
    pub id: String,
    pub run_id: String,
    pub task_id: String,
    pub target_dispatch_id: String,
    pub reviewer_dispatch_id: String,
    pub round: u32,
    pub verdict: ReviewVerdict,
    pub summary: String,
    #[serde(default)]
    pub findings: Vec<ReviewFinding>,
    pub created_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct DiffAnnotation {
    pub id: String,
    pub run_id: String,
    pub task_id: String,
    pub dispatch_id: String,
    pub path: String,
    pub line: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub hunk_id: Option<String>,
    pub body: String,
    #[serde(default)]
    pub resolved: bool,
    pub created_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PlanTaskDraft {
    pub key: String,
    pub title: String,
    pub spec: String,
    #[serde(default)]
    pub depends_on: Vec<String>,
    #[serde(default)]
    pub owned_paths: Vec<String>,
    #[serde(default)]
    pub acceptance_commands: Vec<String>,
    #[serde(default)]
    pub assigned_author: Option<EngineTarget>,
    #[serde(default)]
    pub assigned_reviewer: Option<EngineTarget>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct CreateRunRequest {
    pub project_id: String,
    #[serde(default)]
    pub title: Option<String>,
    pub goal: String,
    #[serde(default = "default_mode")]
    pub mode: OrchestrationMode,
    #[serde(default)]
    pub policy: OrchestrationPolicy,
    /// Optional explicit tasks when the caller bypasses the LLM planner.
    #[serde(default)]
    pub tasks: Vec<PlanTaskDraft>,
}

fn default_mode() -> OrchestrationMode {
    OrchestrationMode::WriteReview
}

/// Validate a task DAG via Kahn's topological sort; returns task IDs in topological order.
pub fn topological_order(tasks: &[OrchestrationTask]) -> Result<Vec<String>> {
    let ids: HashSet<&str> = tasks.iter().map(|t| t.id.as_str()).collect();
    let mut in_degree: HashMap<&str, usize> = HashMap::new();
    let mut dependents: HashMap<&str, Vec<&str>> = HashMap::new();

    for task in tasks {
        in_degree.entry(task.id.as_str()).or_insert(0);
        for dep in &task.depends_on {
            ensure!(
                ids.contains(dep.as_str()),
                "任务 `{}` 依赖不存在的任务 `{dep}`",
                task.title
            );
            ensure!(dep != &task.id, "任务 `{}` 不能依赖自身", task.title);
            *in_degree.entry(task.id.as_str()).or_insert(0) += 1;
            dependents
                .entry(dep.as_str())
                .or_default()
                .push(task.id.as_str());
        }
    }

    let mut queue: VecDeque<&str> = tasks
        .iter()
        .filter(|t| in_degree.get(t.id.as_str()).copied().unwrap_or(0) == 0)
        .map(|t| t.id.as_str())
        .collect();
    let mut order = Vec::with_capacity(tasks.len());

    while let Some(curr) = queue.pop_front() {
        order.push(curr.to_string());
        if let Some(children) = dependents.get(curr) {
            for &child in children {
                let deg = in_degree.get_mut(child).unwrap();
                *deg -= 1;
                if *deg == 0 {
                    queue.push_back(child);
                }
            }
        }
    }

    ensure!(
        order.len() == tasks.len(),
        "任务依赖图存在循环依赖，请检查并调整依赖关系"
    );
    Ok(order)
}

fn is_ancestor(
    ancestor: &str,
    node: &str,
    dep_map: &HashMap<&str, &[String]>,
    visited: &mut HashSet<String>,
) -> bool {
    let Some(deps) = dep_map.get(node) else {
        return false;
    };
    for dep in *deps {
        if dep == ancestor {
            return true;
        }
        if visited.insert(dep.clone()) && is_ancestor(ancestor, dep, dep_map, visited) {
            return true;
        }
    }
    false
}

fn patterns_may_overlap(a: &str, b: &str) -> bool {
    let a = a.trim().trim_start_matches("./");
    let b = b.trim().trim_start_matches("./");
    if a.is_empty() || b.is_empty() {
        return false;
    }
    if a == b || a == "**" || b == "**" || a == "*" || b == "*" {
        return true;
    }
    let prefix_a = a.split(['*', '?', '[']).next().unwrap_or("").trim_end_matches('/');
    let prefix_b = b.split(['*', '?', '[']).next().unwrap_or("").trim_end_matches('/');
    if !prefix_a.is_empty() && !prefix_b.is_empty() {
        if prefix_a == prefix_b
            || prefix_a.starts_with(&format!("{prefix_b}/"))
            || prefix_b.starts_with(&format!("{prefix_a}/"))
        {
            return true;
        }
    }
    if let (Ok(ga), Ok(gb)) = (Glob::new(a), Glob::new(b)) {
        let ma = ga.compile_matcher();
        let mb = gb.compile_matcher();
        if ma.is_match(b) || mb.is_match(a) {
            return true;
        }
    }
    false
}

/// Detect overlapping `owned_paths` between tasks that can run in parallel (neither depends on the other).
pub fn detect_parallel_path_overlaps(tasks: &[OrchestrationTask]) -> Vec<PathOverlapWarning> {
    let dep_map: HashMap<&str, &[String]> = tasks
        .iter()
        .map(|t| (t.id.as_str(), t.depends_on.as_slice()))
        .collect();
    let mut warnings = Vec::new();
    for i in 0..tasks.len() {
        for j in (i + 1)..tasks.len() {
            let ta = &tasks[i];
            let tb = &tasks[j];
            let ordered = is_ancestor(&ta.id, &tb.id, &dep_map, &mut HashSet::new())
                || is_ancestor(&tb.id, &ta.id, &dep_map, &mut HashSet::new());
            if ordered {
                continue;
            }
            'pair: for pa in &ta.owned_paths {
                for pb in &tb.owned_paths {
                    if patterns_may_overlap(pa, pb) {
                        warnings.push(PathOverlapWarning {
                            task_a: ta.id.clone(),
                            task_b: tb.id.clone(),
                            pattern_a: pa.clone(),
                            pattern_b: pb.clone(),
                        });
                        break 'pair;
                    }
                }
            }
        }
    }
    warnings
}

/// Parse unified diff statistics (file count, added lines, deleted lines).
pub fn parse_diff_stats(diff: &str) -> DiffStats {
    let mut stats = DiffStats::default();
    for line in diff.lines() {
        if line.starts_with("diff --git ") {
            stats.files += 1;
        } else if line.starts_with('+') && !line.starts_with("+++") {
            stats.additions += 1;
        } else if line.starts_with('-') && !line.starts_with("---") {
            stats.deletions += 1;
        }
    }
    stats
}

pub fn extract_json_block(raw: &str) -> Option<Value> {
    let trimmed = raw.trim();
    if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
        return Some(v);
    }
    // Look for ```json ... ``` or ``` ... ``` fences (prefer the last block).
    let mut best = None;
    let mut rest = trimmed;
    while let Some(start) = rest.find("```") {
        let after = &rest[start + 3..];
        let body = if let Some(nl) = after.find('\n') {
            &after[nl + 1..]
        } else {
            break;
        };
        if let Some(end) = body.find("```") {
            let candidate = body[..end].trim();
            if let Ok(v) = serde_json::from_str::<Value>(candidate) {
                best = Some(v);
            }
            rest = &body[end + 3..];
        } else {
            break;
        }
    }
    if best.is_some() {
        return best;
    }
    // Fallback: slice outermost `{ ... }`
    let first = trimmed.find('{')?;
    let last = trimmed.rfind('}')?;
    if last > first {
        serde_json::from_str::<Value>(&trimmed[first..=last]).ok()
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_task(id: &str, deps: &[&str], paths: &[&str]) -> OrchestrationTask {
        OrchestrationTask {
            id: id.into(),
            run_id: "orun_1".into(),
            key: id.into(),
            title: id.into(),
            spec: "spec".into(),
            kind: TaskKind::Implement,
            depends_on: deps.iter().map(|s| (*s).to_string()).collect(),
            owned_paths: paths.iter().map(|s| (*s).to_string()).collect(),
            acceptance_commands: Vec::new(),
            status: TaskStatus::Pending,
            review_round: 0,
            max_review_rounds: 2,
            active_dispatch_id: None,
            accepted_dispatch_id: None,
            worktree_key: None,
            assigned_author: EngineTarget::default(),
            assigned_reviewer: None,
            error: None,
            created_at: "2026-01-01T00:00:00Z".into(),
            updated_at: "2026-01-01T00:00:00Z".into(),
        }
    }

    #[test]
    fn validates_dag_order_and_rejects_cycles() {
        let a = sample_task("a", &[], &["src/a/**"]);
        let b = sample_task("b", &["a"], &["src/b/**"]);
        let c = sample_task("c", &["a"], &["src/c/**"]);
        let d = sample_task("d", &["b", "c"], &["src/d/**"]);
        let order = topological_order(&[d, b, c, a]).expect("valid dag");
        assert_eq!(order[0], "a");
        assert_eq!(order[3], "d");

        let x = sample_task("x", &["y"], &[]);
        let y = sample_task("y", &["x"], &[]);
        assert!(topological_order(&[x, y]).is_err());
    }

    #[test]
    fn detects_parallel_owned_paths_overlap_but_ignores_sequential() {
        let a = sample_task("a", &[], &["src/api/**"]);
        let b = sample_task("b", &[], &["src/api/auth.rs"]);
        let c = sample_task("c", &["a", "b"], &["src/api/auth.rs"]);
        let overlaps = detect_parallel_path_overlaps(&[a, b, c]);
        assert_eq!(overlaps.len(), 1);
        assert_eq!(overlaps[0].task_a, "a");
        assert_eq!(overlaps[0].task_b, "b");
    }

    #[test]
    fn extracts_fenced_and_raw_json_blocks() {
        let text = "Here is the verdict:\n```json\n{\"verdict\":\"approved\",\"summary\":\"ok\",\"findings\":[]}\n```";
        let v = extract_json_block(text).expect("json");
        assert_eq!(v["verdict"], "approved");
    }
}
