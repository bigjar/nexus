//! Standalone project skills discovery and YAML frontmatter parsing (zero codex-skills-extension dep).
use crate::Workbench;
use anyhow::Result;
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

pub const MAX_CONTENT_BYTES: usize = 240_000;
const PROJECT_ROOTS: [&str; 3] = [".agents/skills", ".codex/skills", "skills"];

#[derive(Default)]
pub struct Catalog {
    pub skills: Vec<Value>,
    pub errors: Vec<Value>,
}

fn find_skill_files(base: &Path, root: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    if !base.is_dir() {
        return found;
    }
    for entry in walkdir::WalkDir::new(base)
        .max_depth(6)
        .follow_links(false)
        .into_iter()
        .flatten()
    {
        if !entry.file_type().is_file() {
            continue;
        }
        if entry.file_name().to_str() != Some("SKILL.md") {
            continue;
        }
        if let Ok(canon) = entry.path().canonicalize()
            && canon.starts_with(root)
        {
            found.push(canon);
        }
    }
    found.sort();
    found
}

pub async fn local_catalog(app: &Workbench, workspace: &str) -> Result<Catalog> {
    let root = app
        .store
        .entity("project", workspace)?
        .and_then(|p| p["path"].as_str().map(PathBuf::from))
        .unwrap_or_else(|| app.default_workspace.clone())
        .canonicalize()?;

    let mut catalog = Catalog::default();
    let mut candidates: Vec<(usize, PathBuf)> = Vec::new();
    for (rank, dir) in PROJECT_ROOTS.iter().enumerate() {
        let base = root.join(dir);
        for file in find_skill_files(&base, &root) {
            candidates.push((rank, file));
        }
    }
    candidates.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));

    for (_, path) in candidates {
        let meta = match std::fs::symlink_metadata(&path) {
            Ok(m) => m,
            Err(error) => {
                catalog
                    .errors
                    .push(json!({"path": path, "error": error.to_string()}));
                continue;
            }
        };
        if !meta.file_type().is_file() || meta.len() > MAX_CONTENT_BYTES as u64 {
            catalog.errors.push(json!({
                "path": path,
                "error": format!("技能文件不是普通文件或超过{MAX_CONTENT_BYTES}字节")
            }));
            continue;
        }
        let content = match std::fs::read_to_string(&path) {
            Ok(c) if c.len() <= MAX_CONTENT_BYTES => c,
            Ok(_) => {
                catalog.errors.push(json!({
                    "path": path,
                    "error": format!("技能文件超过{MAX_CONTENT_BYTES}字节")
                }));
                continue;
            }
            Err(error) => {
                catalog
                    .errors
                    .push(json!({"path": path, "error": error.to_string()}));
                continue;
            }
        };
        let fallback_name = path
            .parent()
            .and_then(Path::file_name)
            .and_then(|s| s.to_str())
            .unwrap_or("skill")
            .to_owned();
        let parsed = match nexus_compat::skills::parse_skill_frontmatter_metadata(&content, || {
            fallback_name.clone()
        }) {
            Ok(p) => p,
            Err(error) => {
                catalog
                    .errors
                    .push(json!({"path": path, "error": error.to_string()}));
                continue;
            }
        };
        let id = format!("local:{}", parsed.name);
        if catalog.skills.iter().any(|s| s["id"] == id) {
            continue;
        }
        let enabled = app
            .store
            .entity("skill_state", &format!("{workspace}:{id}"))?
            .is_none_or(|v| v != false);
        catalog.skills.push(json!({
            "id": id,
            "name": parsed.name,
            "description": parsed.description,
            "short_description": parsed.short_description,
            "path": path,
            "source": "local",
            "scope": "project",
            "workspace_id": workspace,
            "enabled": enabled,
            "parent_enabled": true,
            "removable": false,
            "content": content
        }));
    }
    Ok(catalog)
}

pub fn metadata(content: &str, fallback: &str) -> Result<(String, String)> {
    if content
        .lines()
        .next()
        .is_none_or(|line| line.trim() != "---")
    {
        return Ok((
            fallback.into(),
            content
                .lines()
                .find(|line| !line.is_empty())
                .unwrap_or("")
                .chars()
                .take(500)
                .collect(),
        ));
    }
    let parsed = nexus_compat::skills::parse_skill_frontmatter_metadata(content, || fallback.into())?;
    Ok((parsed.name, parsed.description.chars().take(500).collect()))
}
