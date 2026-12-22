//! Persistence and cross-engine affinity checks for Antigravity ACP sessions.

use crate::Workbench;
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::path::Path;

pub(crate) const ENTITY_KIND: &str = "antigravity_thread";

#[derive(Clone, Debug, Serialize, Deserialize)]
pub(crate) struct AntigravitySessionRecord {
    pub thread_id: String,
    pub session_id: String,
    pub cwd: String,
    pub workspace_id: String,
    pub updated_at: String,
}

pub(crate) fn load(app: &Workbench, thread_id: &str) -> Result<Option<AntigravitySessionRecord>> {
    let Some(value) = app.store.entity(ENTITY_KIND, thread_id)? else {
        return Ok(None);
    };
    Ok(serde_json::from_value(value).ok())
}

pub(crate) fn save(
    app: &Workbench,
    thread_id: &str,
    session_id: &str,
    cwd: &Path,
    workspace_id: &str,
) -> Result<()> {
    let record = AntigravitySessionRecord {
        thread_id: thread_id.to_string(),
        session_id: session_id.to_string(),
        cwd: cwd.to_string_lossy().into_owned(),
        workspace_id: workspace_id.to_string(),
        updated_at: crate::types::now(),
    };
    app.store
        .put(ENTITY_KIND, thread_id, serde_json::to_value(record)?)?;
    if let Some(mut thread) = app.store.entity("thread", thread_id)? {
        thread["engine_affinity"] = json!("antigravity_acp");
        app.store.put("thread", thread_id, thread)?;
    }
    Ok(())
}

/// Prevent silently mixing Codex and Antigravity histories inside the same thread.
pub(crate) fn ensure_engine_affinity(
    app: &Workbench,
    thread_id: &str,
    is_antigravity: bool,
) -> Result<()> {
    let has_codex = app.store.entity("kernel_thread", thread_id)?.is_some();
    let has_acp = app.store.entity(ENTITY_KIND, thread_id)?.is_some();
    if is_antigravity {
        ensure!(
            !has_codex || has_acp,
            "当前聊天已绑定 Codex 会话上下文，暂不支持在同一聊天内直接切换到 Antigravity 引擎；请新建聊天后再选择 Antigravity 模型。"
        );
    } else {
        ensure!(
            !has_acp || has_codex,
            "当前聊天已绑定 Antigravity 会话上下文，暂不支持在同一聊天内直接切换到其他引擎；请新建聊天后再切换模型。"
        );
    }
    Ok(())
}
