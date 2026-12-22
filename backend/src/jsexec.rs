//! Optional JS execution host stub (V8 / codex-code-mode removed in standalone Nexus).
//! Use `node_repl` or Rust PTC (`wb_run_code`) for sandboxed code execution.
use crate::runtime::RunContext;
use anyhow::Result;
use serde_json::Value;
use std::{path::PathBuf, sync::Arc};

#[derive(Default)]
pub struct Service;

impl Service {
    pub fn with_host_program(_: PathBuf) -> Self {
        Self
    }

    pub fn available(&self) -> bool {
        false
    }

    pub fn status(&self) -> Value {
        serde_json::json!({
            "available": false,
            "reason": "Nexus standalone build uses node_repl / Rust PTC instead of V8 code-mode"
        })
    }

    pub async fn shutdown(&self) {}
}

pub async fn run(_: Arc<RunContext>, _: Value, _: &str) -> Result<Value> {
    anyhow::bail!("Nexus 独立构建已移除 V8 code-mode，请改用 node_repl 或 PTC")
}
