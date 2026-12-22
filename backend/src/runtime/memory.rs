//! Standalone host-owned local memory persistence and consolidation (zero codex-memories-write / codex-core dep).
use crate::{
    Workbench,
    local_memory::{MemorySettings, MemoryVersion},
    memory_worker::ModelJob,
};
use anyhow::{Result, ensure};
use nexus_compat::protocol::protocol::ThreadMemoryMode;
use serde_json::{Value, json};
use std::sync::Arc;

pub async fn with_generation_state(
    app: &Workbench,
    thread: &str,
    mut view: Value,
) -> Result<Value> {
    if let Some(binding) = app.store.entity("local_memory_binding", thread)? {
        let enabled = binding["generate_memories"] != false && binding["polluted"] != true;
        view["chat"]["memory_mode"] = json!(if enabled { "enabled" } else { "disabled" });
        view["chat"]["generate_memories"] = json!(enabled);
    }
    Ok(view)
}

pub async fn set_generation(app: &Workbench, thread: &str, enabled: bool) -> Result<()> {
    let mode = if enabled {
        ThreadMemoryMode::Enabled
    } else {
        ThreadMemoryMode::Disabled
    };
    let mut binding = app
        .store
        .entity("local_memory_binding", thread)?
        .unwrap_or_else(|| json!({"id": thread}));
    binding["generate_memories"] = json!(enabled);
    binding["memory_mode"] = json!(if enabled { "enabled" } else { "disabled" });
    binding["updated_at"] = json!(crate::types::now());
    app.store.put("local_memory_binding", thread, binding)?;

    let active: Vec<_> = app.runtime.active.lock().await.values().cloned().collect();
    for ctx in active {
        if ctx.request.thread_id == thread {
            let control = ctx.control.lock().await.clone();
            if let Some(control) = control {
                let _ = super::app_server::set_memory_mode(&control, mode).await;
            }
        }
    }
    Ok(())
}

/// Mark a thread's memory generation polluted when untrusted external context enters the run.
pub async fn external_context(ctx: &super::RunContext) -> Result<()> {
    external_context_impl(ctx, false).await
}

/// Explicit history use never grants automatic learning, even when generic external exclusion is off.
pub async fn history_context(ctx: &super::RunContext) -> Result<()> {
    external_context_impl(ctx, true).await
}

async fn external_context_impl(ctx: &super::RunContext, force: bool) -> Result<()> {
    if crate::plugin_hooks::asynchronous::is_scope(ctx)
        || ctx.capabilities["hook_native_no_context"] == true
        || (!force && ctx.capabilities["local_memory"]["disable_on_external_context"] != true)
    {
        return Ok(());
    }
    if matches!(
        ctx.request.operation,
        Some(crate::types::RunOperation::McpApp { .. })
    ) {
        return Ok(());
    }
    let mut binding = ctx
        .app
        .store
        .entity("local_memory_binding", &ctx.request.thread_id)?
        .unwrap_or_else(|| json!({"id": ctx.request.thread_id}));
    binding["polluted"] = json!(true);
    binding["generate_memories"] = json!(false);
    binding["memory_mode"] = json!("disabled");
    binding["updated_at"] = json!(crate::types::now());
    ctx.app
        .store
        .put("local_memory_binding", &ctx.request.thread_id, binding)?;
    Ok(())
}

pub async fn reset(app: &Workbench) -> Result<()> {
    for version in [MemoryVersion::V1, MemoryVersion::V2] {
        let home = crate::local_memory::isolated_home(app, version)?;
        let dir = home.join(version.directory());
        if dir.is_dir() {
            for entry in std::fs::read_dir(&dir)? {
                let path = entry?.path();
                if path.is_dir() {
                    let _ = std::fs::remove_dir_all(&path);
                } else {
                    let _ = std::fs::remove_file(&path);
                }
            }
        }
    }
    for binding in app.store.entities("local_memory_binding")? {
        if let Some(id) = binding["id"].as_str() {
            let mut cleared = binding.clone();
            cleared["last_consolidated_at"] = Value::Null;
            app.store.put("local_memory_binding", id, cleared)?;
        }
    }
    Ok(())
}

/// Standalone host consolidation pass: summarizes recent eligible Nexus chat transcripts
/// into `memory_summary.md` and `MEMORY.md` under the isolated memory root.
pub async fn run(
    app: &Arc<Workbench>,
    job: Arc<ModelJob>,
    settings: &MemorySettings,
) -> Result<()> {
    let home = crate::local_memory::isolated_home(app, settings.version)?;
    let root = home.join(settings.version.directory());
    std::fs::create_dir_all(&root)?;

    let mut excerpts = Vec::new();
    let threads = app.store.entities("thread")?;
    for thread in threads.into_iter().take(24) {
        if job.cancel.is_cancelled() {
            return Ok(());
        }
        let Some(tid) = thread["id"].as_str() else {
            continue;
        };
        if thread["archived"] == true {
            continue;
        }
        if let Some(binding) = app.store.entity("local_memory_binding", tid)?
            && (binding["polluted"] == true || binding["generate_memories"] == false)
        {
            continue;
        }
        let runs = app.store.runs(Some(tid))?;
        let mut snippets = Vec::new();
        for run in runs.into_iter().take(4) {
            let prompt = run["request"]["prompt"]
                .as_str()
                .or_else(|| run["request"]["message"].as_str())
                .unwrap_or("")
                .trim();
            let answer = run["result"]
                .as_str()
                .or_else(|| run["answer"].as_str())
                .unwrap_or("")
                .trim();
            if !prompt.is_empty() || !answer.is_empty() {
                snippets.push(format!(
                    "User: {}\nAssistant: {}",
                    prompt.chars().take(400).collect::<String>(),
                    answer.chars().take(600).collect::<String>()
                ));
            }
        }
        if !snippets.is_empty() {
            let title = thread["title"].as_str().unwrap_or(tid);
            excerpts.push(format!("### {title}\n{}", snippets.join("\n---\n")));
        }
    }

    if excerpts.is_empty() {
        job.update(|record| {
            record["pipeline"] = json!({"outputs": 0, "selected": 0, "errors": [], "jobs_running": 0});
            record["artifact_ready"] = json!(root.join("memory_summary.md").is_file());
            record["threads_stopped"] = json!(true);
        })?;
        return Ok(());
    }

    let existing = std::fs::read_to_string(root.join("MEMORY.md")).unwrap_or_default();
    let prompt = format!(
        "You maintain a concise developer memory summary for Nexus.\n\
         Consolidate durable preferences, architecture conventions, and recurring workflows from the transcripts below.\n\
         Output Markdown starting with a short bullet summary.\n\n\
         Existing memory:\n{}\n\nRecent transcripts:\n{}",
        existing.chars().take(4000).collect::<String>(),
        excerpts.join("\n\n").chars().take(16000).collect::<String>()
    );

    let response = complete_memory_text(
        app,
        &job.model,
        &job.consolidation_model,
        "You are a precise memory consolidation assistant.",
        &prompt,
        job.cancel.clone(),
    )
    .await;

    match response {
        Ok(text) => {
            let body = text.trim();
            ensure!(!body.is_empty(), "记忆整理返回内容为空");
            let summary = format!("v1\n\n{body}\n");
            crate::config::atomic_write(&root.join("MEMORY.md"), body.as_bytes(), false)?;
            crate::config::atomic_write(
                &root.join("memory_summary.md"),
                summary.as_bytes(),
                false,
            )?;
            job.update(|record| {
                record["pipeline"] = json!({"outputs": excerpts.len(), "selected": excerpts.len(), "errors": [], "jobs_running": 0});
                record["artifact_ready"] = json!(true);
                record["threads_stopped"] = json!(true);
            })?;
            Ok(())
        }
        Err(error) => {
            job.update(|record| {
                record["threads_stopped"] = json!(true);
            })?;
            Err(error)
        }
    }
}

async fn complete_memory_text(
    app: &Workbench,
    model: &crate::config::ModelSettings,
    model_name: &str,
    system: &str,
    prompt: &str,
    cancel: tokio_util::sync::CancellationToken,
) -> Result<String> {
    if model.is_openai_native() {
        let payload = json!({
            "model": model_name,
            "instructions": system,
            "input": prompt,
        });
        let res = crate::openai_upstream::send_native_responses(
            app,
            model,
            payload,
            2_000_000,
            std::time::Duration::from_secs(90),
            Some(&cancel),
        )
        .await?;
        ensure!(
            res.status.is_success(),
            "OpenAI 记忆整理请求失败（HTTP {}）",
            res.status
        );
        return Ok(res.text);
    }
    let client = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(90))
        .build()?;
    let url = model.endpoint()?;
    let mut req = client.post(&url);
    if !model.api_key.trim().is_empty() {
        req = req.bearer_auth(model.api_key.trim());
    }
    let body = if model.protocol == "responses" {
        json!({
            "model": model_name,
            "instructions": system,
            "input": prompt,
        })
    } else {
        json!({
            "model": model_name,
            "messages": [
                {"role": "system", "content": system},
                {"role": "user", "content": prompt}
            ],
            "stream": false
        })
    };
    let resp = tokio::select! {
        _ = cancel.cancelled() => anyhow::bail!("记忆整理已取消"),
        r = req.json(&body).send() => r?,
    };
    ensure!(
        resp.status().is_success(),
        "记忆整理请求失败（HTTP {}）",
        resp.status()
    );
    let val: Value = resp.json().await?;
    let text = val["choices"][0]["message"]["content"]
        .as_str()
        .or_else(|| val["output_text"].as_str())
        .or_else(|| val["output"][0]["content"][0]["text"].as_str())
        .unwrap_or("")
        .to_owned();
    Ok(text)
}
