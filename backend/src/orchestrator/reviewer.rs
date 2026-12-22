//! Heterogeneous blind reviewer: extracts the exact private-index diff from a task's
//! worktree and dispatches a clean, read-only review run with structured JSON findings.

use super::executor::{execute_dispatch, extract_worktree_patch, resolve_worktree_path};
use super::model::{
    DispatchRole, EngineTarget, KIND_REVIEW, OrchestrationDispatch, OrchestrationRun,
    OrchestrationTask, ReviewArtifact, ReviewFinding, ReviewVerdict, extract_json_block,
};
use crate::Workbench;
use crate::types::{Permission, id, now};
use anyhow::Result;
use serde_json::Value;
use std::path::PathBuf;
use std::sync::Arc;
use tokio_util::sync::CancellationToken;

const MAX_REVIEW_DIFF_CHARS: usize = 60_000;

pub(crate) fn parse_review_verdict(raw: &str) -> (ReviewVerdict, String, Vec<ReviewFinding>) {
    if let Some(val) = extract_json_block(raw) {
        let verdict = match val["verdict"]
            .as_str()
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase()
            .as_str()
        {
            "approved" | "approve" | "pass" | "passed" | "satisfied" => ReviewVerdict::Approved,
            "blocked" | "reject" | "rejected" => ReviewVerdict::Blocked,
            _ => ReviewVerdict::NeedsRevision,
        };
        let summary = val["summary"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("异构盲审完成")
            .to_string();
        let findings: Vec<ReviewFinding> = val["findings"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|item| parse_finding(item))
            .collect();
        // Guardrail: never treat a review with blocker findings as approved.
        let effective_verdict = if verdict == ReviewVerdict::Approved
            && findings
                .iter()
                .any(|f| f.severity.eq_ignore_ascii_case("blocker"))
        {
            ReviewVerdict::NeedsRevision
        } else {
            verdict
        };
        return (effective_verdict, summary, findings);
    }

    let summary: String = raw.trim().chars().take(600).collect();
    (
        ReviewVerdict::NeedsRevision,
        if summary.is_empty() {
            "审稿引擎未返回结构化 JSON 结论，请人工核对".into()
        } else {
            summary
        },
        Vec::new(),
    )
}

fn parse_finding(item: &Value) -> Option<ReviewFinding> {
    let comment = item["comment"].as_str()?.trim();
    if comment.is_empty() {
        return None;
    }
    Some(ReviewFinding {
        path: item["path"].as_str().unwrap_or("(general)").to_string(),
        line: item["line"].as_u64().map(|n| n as u32),
        severity: item["severity"]
            .as_str()
            .unwrap_or("major")
            .to_ascii_lowercase(),
        category: item["category"].as_str().unwrap_or("correctness").to_string(),
        comment: comment.to_string(),
        suggestion: item["suggestion"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
    })
}

/// Run a clean-context, read-only blind review against `author_dispatch`.
pub(crate) async fn run_blind_review(
    app: &Arc<Workbench>,
    run: &OrchestrationRun,
    task: &OrchestrationTask,
    author_dispatch: &OrchestrationDispatch,
    reviewer_target: &EngineTarget,
    round: u32,
    cancel: CancellationToken,
) -> Result<(ReviewArtifact, OrchestrationDispatch)> {
    let source = PathBuf::from(&run.workspace_source).canonicalize()?;
    let wt_root = resolve_worktree_path(app, &source, &author_dispatch.worktree_key).await?;
    let (patch, _digest) = extract_worktree_patch(app, &wt_root, &run.base_sha).await?;

    let diff_excerpt: String = if patch.len() > MAX_REVIEW_DIFF_CHARS {
        let head: String = patch.chars().take(MAX_REVIEW_DIFF_CHARS).collect();
        format!("{head}\n\n... [Diff truncated at {MAX_REVIEW_DIFF_CHARS} chars] ...")
    } else if patch.trim().is_empty() {
        "(无文件变更)".into()
    } else {
        patch
    };

    let checks_report = if author_dispatch.checks.is_empty() {
        "未配置自动验收命令".to_string()
    } else {
        author_dispatch
            .checks
            .iter()
            .map(|c| {
                format!(
                    "- `{}` -> {} (exit={}, {}ms)\n{}",
                    c.command,
                    if c.passed { "PASS" } else { "FAIL" },
                    c.exit_code,
                    c.duration_ms,
                    c.output_tail
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
    };

    let owned_note = if task.owned_paths.is_empty() {
        "未限定目录边界".to_string()
    } else {
        task.owned_paths.join(", ")
    };

    let prompt = format!(
        "你是独立的异构代码审查员（盲审模式，严禁修改任何文件）。请严格审查以下任务实现，重点检查：正确性、边界条件、安全隐患、并发/幂等问题、越界修改以及验收测试是否通过。\n\
        你的最终回答必须包含一个合法的 ```json ... ``` 代码块：\n\
        ```json\n\
        {{\n  \"verdict\": \"approved | needs_revision | blocked\",\n  \"summary\": \"一句话总结审查结论\",\n  \"findings\": [\n    {{\n      \"path\": \"相对文件路径\",\n      \"line\": 42,\n      \"severity\": \"blocker | major | minor\",\n      \"category\": \"correctness | security | scope | test\",\n      \"comment\": \"精确问题描述\",\n      \"suggestion\": \"可执行修改建议\"\n    }}\n  ]\n}}\n\
        ```\n\
        判定原则：\n\
        - 如果存在验收命令失败、功能遗漏、明显 bug 或安全漏洞，必须给 `needs_revision`。\n\
        - 只有实现满足任务规格且无 blocker/major 问题时才给 `approved`。\n\n\
        ## 任务标题\n{title}\n\n\
        ## 任务规格\n{spec}\n\n\
        ## 允许修改路径范围\n{owned_note}\n\n\
        ## 自动验收结果\n{checks_report}\n\n\
        ## 完整 Git Diff（相对 {base_sha}）\n```diff\n{diff_excerpt}\n```",
        title = task.title,
        spec = task.spec,
        base_sha = run.base_sha,
    );

    let (rev_dispatch, raw_reply) = execute_dispatch(
        app,
        run,
        task,
        DispatchRole::Reviewer,
        round,
        reviewer_target,
        Permission::ReadOnly,
        prompt,
        author_dispatch.worktree_key.clone(),
        cancel,
    )
    .await?;

    let (mut verdict, summary, findings) = parse_review_verdict(&raw_reply);
    // Hard gate: if automated acceptance commands failed, override an accidental approve.
    if author_dispatch.checks.iter().any(|c| !c.passed) && verdict == ReviewVerdict::Approved {
        verdict = ReviewVerdict::NeedsRevision;
    }

    let artifact = ReviewArtifact {
        id: id("orev"),
        run_id: run.id.clone(),
        task_id: task.id.clone(),
        target_dispatch_id: author_dispatch.id.clone(),
        reviewer_dispatch_id: rev_dispatch.id.clone(),
        round,
        verdict,
        summary,
        findings,
        created_at: now(),
    };
    app.store
        .put(KIND_REVIEW, &artifact.id, serde_json::to_value(&artifact)?)?;
    app.runtime
        .events
        .publish_domain("orchestrations_changed", Some(&run.id));
    Ok((artifact, rev_dispatch))
}

/// Format structured review findings + human annotations into a focused rework prompt.
pub(crate) fn build_rework_prompt(
    task: &OrchestrationTask,
    review: Option<&ReviewArtifact>,
    annotations: &[super::model::DiffAnnotation],
    extra_note: Option<&str>,
) -> String {
    let mut sections = vec![format!(
        "请基于当前工作区现有修改进行定向修订（不要回退已完成的正确部分）。\n\n## 原任务目标：{}\n{}",
        task.title, task.spec
    )];

    if let Some(rev) = review {
        let mut lines = vec![format!("## 异构盲审结论（第 {} 轮）：{}", rev.round, rev.summary)];
        for (i, f) in rev.findings.iter().enumerate() {
            let loc = match f.line {
                Some(line) => format!("{}:{line}", f.path),
                None => f.path.clone(),
            };
            let sug = f
                .suggestion
                .as_deref()
                .map(|s| format!(" 建议：{s}"))
                .unwrap_or_default();
            lines.push(format!(
                "{}. [{}][{}] {} — {}{}",
                i + 1,
                f.severity,
                f.category,
                loc,
                f.comment,
                sug
            ));
        }
        sections.push(lines.join("\n"));
    }

    if !annotations.is_empty() {
        let mut lines = vec!["## 人工行级代码批注（必须逐条处理）".to_string()];
        for (i, ann) in annotations.iter().enumerate() {
            lines.push(format!("{}. {}:{} — {}", i + 1, ann.path, ann.line, ann.body));
        }
        sections.push(lines.join("\n"));
    }

    if let Some(note) = extra_note.map(str::trim).filter(|s| !s.is_empty()) {
        sections.push(format!("## 补充指示\n{note}"));
    }

    sections.push("修订完成后请运行相关检查并简述修改内容。".into());
    sections.join("\n\n")
}
