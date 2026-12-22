use super::*;
use crate::types::{RunRequest, sha};
use base64::{Engine as _, engine::general_purpose::STANDARD as B64_STD};
use std::{
    collections::HashMap,
    sync::{Mutex, OnceLock, Weak},
    time::{Duration, Instant},
};

const MAX_STAGED_UPLOADS: usize = 16;
const MAX_UPLOAD_CHUNKS: usize = 120;
const MAX_CHUNK_BYTES: usize = 65_536;
const MAX_UPLOAD_TOTAL_BYTES: usize = 5_000_000;
const STAGED_UPLOAD_TTL: Duration = Duration::from_secs(300);

struct StagedUpload {
    project_id: String,
    thread_id: String,
    name: String,
    total_chunks: usize,
    chunks: Vec<Option<Vec<u8>>>,
    total_bytes: usize,
    updated_at: Instant,
}

fn staged_uploads() -> &'static Mutex<HashMap<String, StagedUpload>> {
    static STORE: OnceLock<Mutex<HashMap<String, StagedUpload>>> = OnceLock::new();
    STORE.get_or_init(|| Mutex::new(HashMap::new()))
}

fn sweep_staged(map: &mut HashMap<String, StagedUpload>) {
    let now = Instant::now();
    map.retain(|_, v| now.duration_since(v.updated_at) <= STAGED_UPLOAD_TTL);
}

fn attachment_summary(item: &Value) -> Value {
    json!({
        "id": item["id"],
        "name": item["name"],
        "kind": item["kind"],
        "mime_type": item["mime_type"],
        "size": item["size"],
    })
}

fn attachment_views(app: &Workbench, raw: &Value) -> Vec<Value> {
    let Some(arr) = raw.as_array() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for entry in arr {
        let Some(id) = entry["id"].as_str() else {
            continue;
        };
        if let Ok(Some(item)) = app.store.entity("attachment", id) {
            out.push(attachment_summary(&item));
        }
    }
    out
}

fn encode_preview_jpeg(raw: &[u8], requested_max_dim: u32) -> Result<Vec<u8>> {
    let mut reader = image::ImageReader::new(std::io::Cursor::new(raw))
        .with_guessed_format()
        .context("无法识别图片格式")?;
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(8192);
    limits.max_image_height = Some(8192);
    limits.max_alloc = Some(64_000_000);
    reader.limits(limits);
    let img = reader.decode().context("图片解码失败")?;
    let clamped = requested_max_dim.clamp(128, 960);
    let attempts = [
        (clamped, 80u8),
        (clamped, 65u8),
        (clamped.min(480), 60u8),
        (320u32, 55u8),
        (240u32, 50u8),
    ];
    for (dim, quality) in attempts {
        let resized = if img.width().max(img.height()) > dim {
            img.resize(dim, dim, image::imageops::FilterType::Triangle)
        } else {
            img.clone()
        };
        let rgb = resized.to_rgb8();
        let mut out = Vec::new();
        let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, quality);
        encoder.encode_image(&rgb).context("缩略图编码失败")?;
        if out.len() <= 75_000 {
            return Ok(out);
        }
    }
    anyhow::bail!("图片预览过大，无法通过中转传输")
}

async fn finalize_staged_upload(
    app: &Arc<Workbench>,
    staged: StagedUpload,
    expected_sha256: Option<&str>,
) -> Result<Value> {
    let mut assembled = Vec::with_capacity(staged.total_bytes);
    for (idx, slot) in staged.chunks.into_iter().enumerate() {
        let bytes = slot.with_context(|| format!("附件分片缺失（第 {} 片）", idx + 1))?;
        assembled.extend_from_slice(&bytes);
    }
    ensure!(assembled.len() <= MAX_UPLOAD_TOTAL_BYTES, "附件总大小不能超过 5 MB");
    if let Some(expected) = expected_sha256.filter(|s| !s.is_empty()) {
        let actual = sha(&assembled);
        ensure!(
            actual.eq_ignore_ascii_case(expected),
            "附件校验失败，请重新上传"
        );
    }
    let scope = Scope::resolve(app, &staged.project_id, &staged.thread_id)?;
    let created = crate::attachments::create(
        app,
        &scope,
        &json!({
            "files": [{
                "name": staged.name,
                "data": B64_STD.encode(&assembled),
            }]
        }),
    )
    .await?;
    let item = created["attachments"]
        .as_array()
        .and_then(|a| a.first())
        .context("创建附件失败")?;
    Ok(json!({
        "ok": true,
        "attachment": attachment_summary(item),
    }))
}

pub(super) async fn listen(app: Weak<Workbench>, link: Arc<Link>, announcement: String) {
    loop {
        let poll = tokio::select! {
            _=link.cancel.cancelled()=>return,
            answer=link.wire.post("poll",json!({"announcement":announcement}))=>answer,
        };
        if let Some(app) = app.upgrade() {
            let mut error = app.nexus_tasks.error.write().await;
            if link.cancel.is_cancelled() {
                return;
            }
            *error = poll.as_ref().err().map(ToString::to_string);
        }
        let Ok(envelope) = poll else {
            tokio::time::sleep(Duration::from_secs(3)).await;
            continue;
        };
        if envelope.is_null() {
            continue;
        }
        let Some(id) = envelope["id"].as_str() else {
            continue;
        };
        let Ok((purpose, action)) = link.wire.request(&envelope) else {
            continue;
        };
        let Some(app) = app.upgrade() else { return };
        let response = {
            let _gate = app.nexus_tasks.gate.lock().await;
            if link.cancel.is_cancelled() {
                return;
            }
            handle(&app, &link, &action).await.unwrap_or_else(|err| {
                tracing::warn!(
                    action = action["action"].as_str().unwrap_or("unknown"),
                    error = %err,
                    "nexus_tasks receiver handle failed"
                );
                let detail = if link.config.grant.as_ref().is_some_and(|g| g.all_projects) {
                    truncate_text(&err.to_string(), 240)
                } else {
                    "请在 B 端核对项目权限、模型配置及运行记录，勿重复派发".to_string()
                };
                json!({"status": "unavailable", "detail": detail})
            })
        };
        let _ = link.wire.reply(id, &purpose, response).await;
    }
}

fn truncate_text(text: &str, max_chars: usize) -> String {
    let mut chars = text.chars();
    let head: String = chars.by_ref().take(max_chars).collect();
    if chars.next().is_some() {
        format!("{head}…")
    } else {
        head
    }
}

fn summarize_steps(app: &Workbench, run_id: &str) -> Vec<Value> {
    let Ok(events) = app.store.events(run_id, -1) else {
        return Vec::new();
    };
    let mut steps = Vec::new();
    for event in events {
        let seq = event["seq"].as_i64().unwrap_or(0);
        let payload = if event.get("payload").is_some_and(Value::is_object) {
            &event["payload"]
        } else {
            &event
        };
        let Some(kind) = payload["kind"].as_str() else {
            continue;
        };
        let entry = match kind {
            "run_started" => Some(json!({
                "seq": seq,
                "kind": "status",
                "title": "任务已启动"
            })),
            "status" => payload["label"].as_str().map(|label| {
                json!({
                    "seq": seq,
                    "kind": "status",
                    "title": truncate_text(label, 120)
                })
            }),
            "tool_call" => {
                let tool = payload["tool"].as_str().unwrap_or("tool");
                let summary = payload["summary"]
                    .as_str()
                    .unwrap_or(tool);
                Some(json!({
                    "seq": seq,
                    "kind": "tool_call",
                    "title": truncate_text(tool, 64),
                    "detail": truncate_text(summary, 200)
                }))
            }
            "tool_result" => {
                let tool = payload["tool"].as_str().unwrap_or("tool");
                let ok = payload["ok"].as_bool().unwrap_or(true);
                Some(json!({
                    "seq": seq,
                    "kind": "tool_result",
                    "title": truncate_text(tool, 64),
                    "ok": ok
                }))
            }
            "approval_required" => {
                let tool = payload["tool"].as_str().unwrap_or("操作");
                let summary = payload["summary"].as_str().unwrap_or(tool);
                Some(json!({
                    "seq": seq,
                    "kind": "approval_required",
                    "title": format!("等待审批 · {}", truncate_text(tool, 48)),
                    "detail": truncate_text(summary, 180)
                }))
            }
            "approval_resolved" => {
                let approved = payload["approved"] == true;
                Some(json!({
                    "seq": seq,
                    "kind": "approval_resolved",
                    "title": if approved { "已批准操作" } else { "已拒绝操作" },
                    "ok": approved
                }))
            }
            "user_question_required" => Some(json!({
                "seq": seq,
                "kind": "question_required",
                "title": "等待回答问题"
            })),
            "plan_update" => {
                let count = payload["items"].as_array().map(|a| a.len()).unwrap_or(0);
                let detail = payload["explanation"]
                    .as_str()
                    .map(|s| truncate_text(s, 160));
                let mut obj = json!({
                    "seq": seq,
                    "kind": "plan",
                    "title": format!("更新计划（{count} 项）")
                });
                if let Some(detail) = detail {
                    obj["detail"] = json!(detail);
                }
                Some(obj)
            }
            "artifact_generated" => payload["file"].as_str().map(|file| {
                json!({
                    "seq": seq,
                    "kind": "artifact",
                    "title": "生成文件",
                    "detail": truncate_text(file, 160)
                })
            }),
            "error" => payload["message"].as_str().map(|msg| {
                json!({
                    "seq": seq,
                    "kind": "error",
                    "title": "运行异常",
                    "detail": truncate_text(msg, 200),
                    "ok": false
                })
            }),
            _ => None,
        };
        if let Some(entry) = entry {
            steps.push(entry);
        }
    }
    if steps.len() > 20 {
        steps.drain(0..steps.len() - 20);
    }
    steps
}

fn pending_interaction_view(app: &Workbench, run_id: &str) -> Result<Option<Value>> {
    let interactions = app.store.entities("interaction")?;
    let Some(item) = interactions
        .into_iter()
        .find(|i| i["run_id"] == run_id && i["status"] == "pending")
    else {
        return Ok(None);
    };
    let id = item["id"].as_str().unwrap_or_default();
    let kind = item["kind"].as_str().unwrap_or_default();
    let payload = &item["payload"];
    let expires_at = &item["expires_at"];
    let view = match kind {
        "approval_request" => {
            let mut obj = json!({
                "id": id,
                "kind": "approval_request",
                "tool": payload["tool"].as_str().unwrap_or("tool"),
                "risk": payload["risk"].as_str().unwrap_or("command"),
                "summary": truncate_text(payload["summary"].as_str().unwrap_or_default(), 800),
                "permission_request": payload["permission_request"] == true,
                "expires_at": expires_at,
            });
            if let Some(diff) = payload["diff"].as_str() {
                obj["diff"] = json!(truncate_text(diff, 2400));
            }
            if payload["permission_request"] == true {
                obj["permission_paths"] = payload["permission_paths"].clone();
                obj["network"] = payload["network"].clone();
            }
            obj
        }
        "user_question" => json!({
            "id": id,
            "kind": "user_question",
            "questions": payload["questions"],
            "expires_at": expires_at,
        }),
        _ => json!({
            "id": id,
            "kind": kind,
            "summary": "此任务有待处理的交互，请在电脑端确认。",
            "expires_at": expires_at,
        }),
    };
    Ok(Some(view))
}

fn owned_run(
    app: &Workbench,
    link: &Link,
    grant: &Grant,
    task: &str,
) -> Result<(String, Value)> {
    let key = format!(
        "nexus-{}",
        sha(format!("{}:{task}", link.wire.channel).as_bytes())
    );
    let saved = app
        .store
        .entity("run_request", &key)?
        .context("原任务不存在")?;
    ensure!(
        saved["thread_id"] == key && app.store.entity("deleted_thread", &key)?.is_none(),
        "原任务不可用"
    );
    let run_id = saved["run_id"].as_str().context("运行不存在")?.to_string();
    let run = app.store.run(&run_id)?;
    ensure!(
        run["thread_id"] == key
            && (grant.all_projects || run["request"]["workspace_id"] == grant.project),
        "任务不属于此配对"
    );
    Ok((run_id, run))
}

fn is_main_stream_event(payload: &Value) -> bool {
    payload["agent_id"].is_null()
        && matches!(payload["role"].as_str(), None | Some("main"))
}

fn streaming_text_from_events(events: &[Value]) -> String {
    let payloads: Vec<&Value> = events
        .iter()
        .map(|event| {
            if event.get("payload").is_some_and(Value::is_object) {
                &event["payload"]
            } else {
                event
            }
        })
        .filter(|p| is_main_stream_event(p))
        .collect();

    let canonical = payloads.iter().any(|p| {
        p["kind"]
            .as_str()
            .is_some_and(|k| k.starts_with("assistant_message_"))
    });

    if canonical {
        struct Segment {
            key: String,
            text: String,
            complete: bool,
            is_commentary: bool,
        }
        let mut segments: Vec<Segment> = Vec::new();
        for payload in payloads {
            let Some(kind) = payload["kind"].as_str() else {
                continue;
            };
            if !kind.starts_with("assistant_message_") {
                continue;
            }
            let key = format!(
                "{}:{}",
                payload["turn_id"].as_str().unwrap_or(""),
                payload["item_id"].as_str().unwrap_or("default")
            );
            let idx = if let Some(pos) = segments.iter().position(|s| s.key == key) {
                pos
            } else {
                segments.push(Segment {
                    key,
                    text: String::new(),
                    complete: false,
                    is_commentary: false,
                });
                segments.len() - 1
            };
            if let Some(phase) = payload["phase"].as_str() {
                segments[idx].is_commentary = phase == "commentary";
            }
            match kind {
                "assistant_message_delta" => {
                    if !segments[idx].complete
                        && let Some(delta) = payload["text"].as_str()
                    {
                        segments[idx].text.push_str(delta);
                    }
                }
                "assistant_message_completed" => {
                    if let Some(full) = payload["text"].as_str()
                        && !full.is_empty()
                    {
                        segments[idx].text = full.to_string();
                    }
                    segments[idx].complete = true;
                }
                _ => {}
            }
        }
        let chosen = segments
            .iter()
            .rev()
            .find(|s| !s.is_commentary && !s.text.is_empty())
            .or_else(|| segments.iter().rev().find(|s| !s.text.is_empty()));
        return chosen
            .map(|s| truncate_text(&s.text, 12000))
            .unwrap_or_default();
    }

    let mut text = String::new();
    let mut last_non_empty = String::new();
    for payload in payloads {
        match payload["kind"].as_str() {
            Some("model_delta") => {
                if let Some(delta) = payload["text"].as_str() {
                    text.push_str(delta);
                }
            }
            Some("model_token") => {
                if let Some(full) = payload["text"].as_str() {
                    text = full.to_string();
                }
            }
            Some("agent_round_started" | "model_call_started" | "tool_call") => {
                if !text.trim().is_empty() {
                    last_non_empty = std::mem::take(&mut text);
                } else {
                    text.clear();
                }
            }
            _ => {}
        }
    }
    let final_text = if !text.is_empty() {
        &text
    } else {
        &last_non_empty
    };
    truncate_text(final_text, 12000)
}

fn streaming_text(app: &Workbench, run_id: &str) -> String {
    let Ok(events) = app.store.events(run_id, -1) else {
        return String::new();
    };
    streaming_text_from_events(&events)
}

fn public_projects(app: &Workbench, grant: &Grant) -> Result<Value> {
    let list = super::projects(app)?;
    let threads = app.store.entities("thread").unwrap_or_default();
    let items = list
        .as_array()
        .cloned()
        .unwrap_or_default()
        .into_iter()
        .filter(|p| grant.all_projects || p["id"] == grant.project)
        .map(|p| {
            let pid = p["id"].as_str().unwrap_or_default();
            let count = threads
                .iter()
                .filter(|t| {
                    t["role"].is_null()
                        && t["archived"] != true
                        && t["workspace_id"].as_str() == Some(pid)
                })
                .count();
            json!({
                "id": p["id"],
                "name": p["name"],
                "path": p["path"],
                "folders": p["folders"],
                "primary_folder_id": p["primary_folder_id"],
                "thread_count": count,
                "permission_preset": crate::workspace::project_permissions::read(&p),
            })
        })
        .collect::<Vec<_>>();
    Ok(json!(items))
}

fn home_dir() -> Option<std::path::PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(std::path::PathBuf::from)
        .filter(|p| !p.as_os_str().is_empty())
}

fn expand_remote_path(raw: &str) -> Result<std::path::PathBuf> {
    let trimmed = raw.trim();
    ensure!(
        !trimmed.is_empty() && trimmed.len() <= 1024 && !trimmed.chars().any(char::is_control),
        "项目路径无效"
    );
    let expanded = if trimmed == "~" {
        home_dir().context("无法确定电脑端主目录")?
    } else if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        home_dir().context("无法确定电脑端主目录")?.join(rest)
    } else {
        std::path::PathBuf::from(trimmed)
    };
    ensure!(
        expanded.is_absolute()
            && !expanded
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir)),
        "项目路径必须为不含 .. 的绝对目录路径"
    );
    Ok(expanded)
}

fn list_remote_dirs(app: &Workbench, action: &Value) -> Result<Value> {
    let show_hidden = action["show_hidden"].as_bool().unwrap_or(false);
    let requested = action["path"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let raw_target = if let Some(path_str) = requested {
        expand_remote_path(path_str)?
    } else if let Some(default_parent) = super::default_project_parent(app) {
        std::path::PathBuf::from(default_parent)
    } else if let Some(home) = home_dir() {
        home
    } else {
        std::path::PathBuf::from("/")
    };

    ensure!(raw_target.exists(), "目标目录不存在");
    let root = std::fs::canonicalize(&raw_target).context("无法解析目标目录")?;
    ensure!(root.is_dir(), "目标路径不是文件夹");
    let data_canon = std::fs::canonicalize(&app.data).unwrap_or_else(|_| app.data.clone());
    ensure!(!root.starts_with(&data_canon), "不能浏览运行数据目录");

    let mut open_project_paths = std::collections::HashSet::new();
    let mut project_parents = Vec::new();
    if let Ok(projects) = app.store.entities("project") {
        for p in projects {
            if p["closed"] == true || p["projectless"] == true {
                continue;
            }
            if let Some(pstr) = p["path"].as_str().filter(|s| !s.is_empty()) {
                let pb = std::path::PathBuf::from(pstr);
                let canon = std::fs::canonicalize(&pb).unwrap_or(pb);
                if let Some(parent) = canon.parent() {
                    project_parents.push(parent.to_path_buf());
                }
                open_project_paths.insert(canon);
            }
        }
    }

    let mut shortcuts = Vec::new();
    let mut seen_shortcuts = std::collections::HashSet::new();
    let mut push_shortcut = |label: String, candidate: std::path::PathBuf, kind: &str| -> bool {
        if let Ok(canon) = std::fs::canonicalize(&candidate)
            && canon.is_dir()
            && !canon.starts_with(&data_canon)
            && seen_shortcuts.insert(canon.clone())
            && let Some(path_str) = canon.to_str()
        {
            shortcuts.push(json!({
                "label": label,
                "path": path_str,
                "kind": kind,
            }));
            return true;
        }
        false
    };

    if let Some(default_parent) = super::default_project_parent(app) {
        push_shortcut("默认工作区".to_string(), std::path::PathBuf::from(default_parent), "default");
    }
    let home = home_dir().and_then(|h| std::fs::canonicalize(h).ok());
    if let Some(ref h) = home {
        push_shortcut("桌面".to_string(), h.join("Desktop"), "desktop");
        push_shortcut("文稿".to_string(), h.join("Documents"), "documents");
        push_shortcut("下载".to_string(), h.join("Downloads"), "downloads");
        push_shortcut("主目录".to_string(), h.clone(), "home");
    }
    let mut extra_parents = 0usize;
    for parent in project_parents {
        if extra_parents >= 3 {
            break;
        }
        let label = parent
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("常用目录")
            .to_string();
        if push_shortcut(label, parent, "recent") {
            extra_parents += 1;
        }
    }

    let mut entries = Vec::new();
    let read_dir = std::fs::read_dir(&root).context("无法读取目录内容（请检查电脑端文件夹权限）")?;
    for entry in read_dir.flatten() {
        let os_name = entry.file_name();
        let Some(name) = os_name.to_str().map(ToString::to_string) else {
            continue;
        };
        if !show_hidden && name.starts_with('.') {
            continue;
        }
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        let canon = std::fs::canonicalize(&path).unwrap_or_else(|_| path.clone());
        if canon.starts_with(&data_canon) {
            continue;
        }
        let Some(path_str) = canon.to_str() else {
            continue;
        };
        let has_git = canon.join(".git").exists();
        let already_project = open_project_paths.contains(&canon);
        entries.push((
            name.to_lowercase(),
            json!({
                "name": name,
                "path": path_str,
                "has_git": has_git,
                "already_project": already_project,
            }),
        ));
    }
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    let truncated = entries.len() > 200;
    entries.truncate(200);
    let entry_values: Vec<Value> = entries.into_iter().map(|(_, v)| v).collect();

    let current_path = root.to_str().context("目录路径必须是有效 UTF-8")?.to_string();
    let current_name = root
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or(&current_path)
        .to_string();
    let parent_path = root
        .parent()
        .filter(|p| *p != root.as_path() && !p.starts_with(&data_canon))
        .and_then(|p| p.to_str())
        .map(ToString::to_string);
    let home_path = home.and_then(|h| h.to_str().map(ToString::to_string));

    Ok(json!({
        "current_path": current_path,
        "current_name": current_name,
        "parent_path": parent_path,
        "home_path": home_path,
        "already_project": open_project_paths.contains(&root),
        "shortcuts": shortcuts,
        "entries": entry_values,
        "truncated": truncated,
    }))
}

fn parse_remote_folders(raw: &Value) -> Result<Vec<std::path::PathBuf>> {
    let list = raw.as_array().context("folders 须为目录数组")?;
    ensure!(!list.is_empty() && list.len() <= 12, "项目支持 1–12 个目录");
    let mut parsed = Vec::with_capacity(list.len());
    for entry in list {
        let s = entry
            .as_str()
            .or_else(|| entry.get("path").and_then(Value::as_str))
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .context("项目目录路径不能为空")?;
        let p = expand_remote_path(s)?;
        ensure!(p.parent().is_some(), "项目路径必须为不含 .. 的绝对目录路径");
        parsed.push(p);
    }
    Ok(parsed)
}

async fn create_remote_project(app: &Workbench, action: &Value) -> Result<Value> {
    let _gate = app.configuration_gate.acquire().await?;
    let explicit_name = action["name"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    let create_dir = action["create_dir"].as_bool().unwrap_or(true);
    let requested_folders = action
        .get("folders")
        .filter(|v| !v.is_null())
        .map(parse_remote_folders)
        .transpose()?;
    let requested_primary_raw = action["primary_path"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| {
            let p = expand_remote_path(s)?;
            ensure!(p.parent().is_some(), "主目录路径必须为不含 .. 的绝对目录路径");
            Ok::<_, anyhow::Error>(p)
        })
        .transpose()?;
    let raw_path = if let Some(path_str) = action["path"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let p = expand_remote_path(path_str)?;
        ensure!(p.parent().is_some(), "项目路径必须为不含 .. 的绝对目录路径");
        p
    } else if let Some(ref p) = requested_primary_raw {
        p.clone()
    } else if let Some(first) = requested_folders.as_ref().and_then(|v| v.first()) {
        first.clone()
    } else {
        let name = explicit_name
            .as_deref()
            .context("请输入 1 至 80 个字符的项目名称")?;
        ensure!(
            !name.contains('/') && !name.contains('\\') && name != "." && name != "..",
            "未指定路径时，项目名不能包含路径分隔符"
        );
        let parent = super::default_project_parent(app).context("无法确定默认项目根目录")?;
        std::path::PathBuf::from(parent).join(name)
    };
    let name = match explicit_name {
        Some(n) => n,
        None => raw_path
            .file_name()
            .and_then(|n| n.to_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .context("请输入 1 至 80 个字符的项目名称")?
            .to_string(),
    };
    ensure!(
        !name.is_empty() && name.chars().count() <= 80 && !name.chars().any(char::is_control),
        "请输入 1 至 80 个字符的项目名称"
    );
    let requested_perm: Option<Permission> = action
        .get("permission_mode")
        .filter(|v| !v.is_null())
        .map(|v| serde_json::from_value(v.clone()))
        .transpose()?;
    let full_access_approved = action["full_access_approved"].as_bool().unwrap_or(false);
    if requested_perm == Some(Permission::FullAccess) {
        ensure!(full_access_approved, "完全访问需要明确确认");
    }

    let data_canon = std::fs::canonicalize(&app.data).unwrap_or_else(|_| app.data.clone());
    // Pre-validate additional folders and review flag before creating any directory on disk.
    let reviewed = action["reviewed"].as_bool().unwrap_or(false);
    let mut prevalidated_extras: Vec<(std::path::PathBuf, String)> = Vec::new();
    if let Some(ref folder_list) = requested_folders {
        for fp in folder_list {
            if *fp == raw_path && !fp.exists() {
                continue;
            }
            ensure!(fp.exists(), "附加目录不存在：{}", fp.display());
            let canon = std::fs::canonicalize(fp)
                .with_context(|| format!("无法解析目录：{}", fp.display()))?;
            ensure!(canon.is_dir(), "项目目录必须是文件夹：{}", fp.display());
            ensure!(!canon.starts_with(&data_canon), "不能将运行数据目录作为项目目录");
            let s = canon.to_str().context("项目路径必须是有效 UTF-8")?.to_string();
            prevalidated_extras.push((fp.clone(), s));
        }
        let distinct_count = {
            let mut set: std::collections::HashSet<&str> = prevalidated_extras
                .iter()
                .map(|(_, s)| s.as_str())
                .collect();
            if let Ok(c) = std::fs::canonicalize(&raw_path) {
                if let Some(s) = c.to_str() {
                    if !set.contains(s) {
                        set.insert("");
                    }
                }
            } else {
                set.insert("");
            }
            set.len()
        };
        if distinct_count > 1 {
            ensure!(reviewed, "请核对项目所有目录及读写授权");
        }
        ensure!(distinct_count <= 12, "项目支持 1–12 个目录");
    }

    if !raw_path.exists() {
        ensure!(create_dir, "目标目录不存在，请先创建或开启自动建目录");
        std::fs::create_dir_all(&raw_path).context("创建项目目录失败")?;
    }
    let root = std::fs::canonicalize(&raw_path).context("无法解析项目目录")?;
    ensure!(root.is_dir(), "项目路径必须是文件夹");
    ensure!(!root.starts_with(&data_canon), "不能将运行数据目录作为项目目录");
    let root_str = root.to_str().context("项目路径必须是有效 UTF-8")?.to_string();

    // Build final deduplicated canonical folder list if `folders` was specified.
    let mut final_folders: Option<Vec<String>> = None;
    let mut effective_primary_str = root_str.clone();
    if let Some(ref folder_list) = requested_folders {
        let mut ordered: Vec<String> = Vec::new();
        for fp in folder_list {
            let canon = std::fs::canonicalize(fp)
                .with_context(|| format!("无法解析目录：{}", fp.display()))?;
            ensure!(canon.is_dir(), "项目目录必须是文件夹：{}", fp.display());
            ensure!(!canon.starts_with(&data_canon), "不能将运行数据目录作为项目目录");
            let s = canon.to_str().context("项目路径必须是有效 UTF-8")?.to_string();
            ensure!(!ordered.contains(&s), "项目目录不能重复");
            ordered.push(s);
        }
        if !ordered.contains(&root_str) {
            ordered.insert(0, root_str.clone());
        }
        ensure!(!ordered.is_empty() && ordered.len() <= 12, "项目支持 1–12 个目录");
        if let Some(ref primary_raw) = requested_primary_raw {
            let p_canon = std::fs::canonicalize(primary_raw).context("无法解析主目录")?;
            let p_str = p_canon.to_str().context("主目录路径必须是有效 UTF-8")?.to_string();
            ensure!(ordered.contains(&p_str), "主目录不属于所选目录");
            effective_primary_str = p_str;
        }
        final_folders = Some(ordered);
    }

    let existing = app
        .store
        .entities("project")?
        .into_iter()
        .find(|v| v["path"].as_str() == Some(effective_primary_str.as_str()));
    let mut item = if let Some(mut ex) = existing {
        ex["closed"] = json!(false);
        ex["name"] = json!(name);
        ex["available"] = json!(true);
        ex
    } else {
        let id = crate::types::id("project");
        json!({
            "id": id,
            "name": name,
            "path": effective_primary_str,
            "folders": [{"id": "primary", "path": effective_primary_str}],
            "primary_folder_id": "primary",
            "description": "",
            "pinned": false,
            "section": "",
            "closed": false,
            "available": true
        })
    };

    if let Some(ordered) = final_folders {
        if ordered.len() > 1 {
            let cfg = json!({
                "folders": ordered.iter().map(|p| json!({"path": p})).collect::<Vec<_>>(),
                "primary_path": effective_primary_str,
                "reviewed": reviewed,
            });
            crate::workspace::project_roots::configure(app, &mut item, &cfg).await?;
        }
    }

    let id = item["id"].as_str().context("项目标识无效")?.to_string();
    app.store.put("project", &id, item.clone())?;
    let preset = if let Some(mode) = requested_perm {
        crate::workspace::project_permissions::save(
            app,
            &id,
            &json!({
                "permission_mode": mode,
                "full_access_approved": mode == Permission::FullAccess && full_access_approved,
            }),
        )?
    } else {
        crate::workspace::project_permissions::read(&item)
    };
    app.runtime.events.publish_domain("projects_changed", Some(&id));
    let returned_folders = item["folders"]
        .is_array()
        .then(|| item["folders"].clone())
        .unwrap_or_else(|| json!([{"id": "primary", "path": item["path"]}]));
    Ok(json!({
        "project": {
            "id": id,
            "name": item["name"],
            "path": item["path"],
            "folders": returned_folders,
            "primary_folder_id": item["primary_folder_id"],
            "permission_preset": preset,
        }
    }))
}

async fn update_remote_project_folders(app: &Workbench, action: &Value) -> Result<Value> {
    let _gate = app.configuration_gate.acquire().await?;
    let project_id = action["project_id"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .context("缺少项目标识")?;
    let mut item = app
        .store
        .entity("project", project_id)?
        .context("项目不存在")?;
    ensure!(item["projectless"] != true, "无项目聊天不能修改项目目录");
    let raw_folders = parse_remote_folders(
        action
            .get("folders")
            .filter(|v| !v.is_null())
            .context("缺少项目目录列表")?,
    )?;
    let data_canon = std::fs::canonicalize(&app.data).unwrap_or_else(|_| app.data.clone());
    let mut ordered: Vec<String> = Vec::with_capacity(raw_folders.len());
    for fp in &raw_folders {
        ensure!(fp.exists(), "目录不存在：{}", fp.display());
        let canon = std::fs::canonicalize(fp)
            .with_context(|| format!("无法解析目录：{}", fp.display()))?;
        ensure!(canon.is_dir(), "项目目录必须是文件夹：{}", fp.display());
        ensure!(!canon.starts_with(&data_canon), "不能将运行数据目录作为项目目录");
        let s = canon.to_str().context("项目路径必须是有效 UTF-8")?.to_string();
        ensure!(!ordered.contains(&s), "项目目录不能重复");
        ordered.push(s);
    }
    let primary_str = if let Some(p_raw) = action["primary_path"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let p = expand_remote_path(p_raw)?;
        let canon = std::fs::canonicalize(&p).context("无法解析主目录")?;
        canon.to_str().context("主目录路径必须是有效 UTF-8")?.to_string()
    } else {
        ordered[0].clone()
    };
    let cfg = json!({
        "folders": ordered.iter().map(|p| json!({"path": p})).collect::<Vec<_>>(),
        "primary_path": primary_str,
        "reviewed": action["reviewed"].as_bool().unwrap_or(false),
    });
    crate::workspace::project_roots::configure(app, &mut item, &cfg).await?;
    app.store.put("project", project_id, item.clone())?;
    app.runtime
        .events
        .publish_domain("projects_changed", Some(project_id));
    let threads = app.store.entities("thread").unwrap_or_default();
    let thread_count = threads
        .iter()
        .filter(|t| {
            t["role"].is_null()
                && t["archived"] != true
                && t["workspace_id"].as_str() == Some(project_id)
        })
        .count();
    Ok(json!({
        "project": {
            "id": item["id"],
            "name": item["name"],
            "path": item["path"],
            "folders": item["folders"],
            "primary_folder_id": item["primary_folder_id"],
            "thread_count": thread_count,
            "permission_preset": crate::workspace::project_permissions::read(&item),
        }
    }))
}

async fn handle(app: &Arc<Workbench>, link: &Link, action: &Value) -> Result<Value> {
    let grant = link.config.grant.as_ref().context("未启用接单")?;
    let op = action["action"].as_str().context("缺少操作")?;
    if op == "ping" {
        if !grant.all_projects {
            let scope = Scope::resolve(app, &grant.project, "")?;
            ensure!(
                project_roots::fingerprint(app, &grant.project, &scope.root)? == grant.fingerprint,
                "项目授权已变化"
            );
        }
        let mut capabilities = vec!["cancel", "approve", "question", "steps", "active", "projects"];
        if grant.all_projects {
            capabilities.extend([
                "create_project",
                "project_folders",
                "browse_dirs",
                "remote_control",
                "threads",
                "stream",
                "models",
                "attachments",
            ]);
        }
        let mut resp = json!({
            "target": link.config.target,
            "capabilities": capabilities,
            "all_projects": grant.all_projects,
        });
        if grant.all_projects {
            if let Some(root) = super::default_project_parent(app) {
                resp["default_root"] = json!(root);
            }
        }
        return Ok(resp);
    }
    if op == "list_models" {
        ensure!(grant.all_projects, "请先在电脑端开启手机远控");
        let settings = app.model.lock().await.clone();
        let providers = settings.effective_providers();
        let default_pid = settings
            .default_provider_id
            .clone()
            .or_else(|| providers.first().map(|p| p.id.clone()));
        let mut seen_plain = std::collections::HashSet::new();
        let mut items = Vec::new();
        for provider in &providers {
            let auth_mode = match provider.auth_mode {
                crate::config::ProviderAuthMode::OpenAiNative => "openai_native",
                crate::config::ProviderAuthMode::AntigravityAcp => "antigravity_acp",
                crate::config::ProviderAuthMode::ApiKey => "api_key",
            };
            let provider_name = if provider.is_openai_native() {
                "OpenAI · Codex 原生".to_string()
            } else if provider.is_antigravity_acp() {
                "Antigravity · ACP".to_string()
            } else if provider.name.trim().is_empty() {
                "自定义模型".to_string()
            } else {
                provider.name.clone()
            };
            for variant in &provider.models {
                let is_default = default_pid.as_deref() == Some(provider.id.as_str())
                    && variant.model == settings.model;
                let key = if is_default {
                    seen_plain.insert(variant.model.clone());
                    variant.model.clone()
                } else if !seen_plain.contains(&variant.model) && variant.model != settings.model {
                    seen_plain.insert(variant.model.clone());
                    variant.model.clone()
                } else {
                    format!("{}::{}", provider.id, variant.model)
                };
                let default_effort = variant
                    .reasoning_effort
                    .clone()
                    .or_else(|| provider.reasoning_effort.clone());
                let context_tokens = variant.context_tokens.unwrap_or(provider.context_tokens);
                items.push(json!({
                    "key": key,
                    "model": variant.model,
                    "provider_id": provider.id,
                    "provider_name": provider_name,
                    "auth_mode": auth_mode,
                    "is_default": is_default,
                    "default_reasoning_effort": default_effort,
                    "supported_reasoning_levels": variant.supported_reasoning_levels,
                    "context_tokens": context_tokens,
                }));
            }
        }
        return Ok(json!({
            "configured": settings.configured(),
            "default_model": settings.model,
            "default_provider_id": default_pid,
            "default_reasoning_effort": settings.reasoning_effort,
            "models": items,
        }));
    }
    if op == "list_projects" {
        let mut resp = json!({
            "projects": public_projects(app, grant)?,
            "all_projects": grant.all_projects,
        });
        if grant.all_projects {
            if let Some(root) = super::default_project_parent(app) {
                resp["default_root"] = json!(root);
            }
        }
        return Ok(resp);
    }
    if op == "list_dirs" {
        ensure!(grant.all_projects, "电脑端未开启全部项目授权，无法浏览目录");
        return list_remote_dirs(app, action);
    }
    if op == "create_project" {
        ensure!(grant.all_projects, "电脑端未开启全部项目授权，无法远程新建项目");
        return create_remote_project(app, action).await;
    }
    if op == "update_project_folders" {
        ensure!(grant.all_projects, "电脑端未开启全部项目授权，无法修改项目目录");
        return update_remote_project_folders(app, action).await;
    }
    if op == "set_project_permission" {
        ensure!(grant.all_projects, "请先在电脑端开启手机远控");
        let project_id = action["project_id"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .context("缺少项目标识")?;
        let mode: Permission = serde_json::from_value(action["permission_mode"].clone())?;
        let approved = action["full_access_approved"].as_bool().unwrap_or(false);
        let saved = crate::workspace::project_permissions::save(
            app,
            project_id,
            &json!({
                "permission_mode": mode,
                "full_access_approved": mode == Permission::FullAccess && approved
            }),
        )?;
        app.runtime
            .events
            .publish_domain("projects_changed", Some(project_id));
        return Ok(json!({"project_id": project_id, "permission_preset": saved}));
    }
    if op == "list_threads" {
        ensure!(grant.all_projects, "请先在电脑端开启手机远控");
        let filter_project = action["project_id"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let limit = action["limit"].as_u64().unwrap_or(50).clamp(1, 100) as usize;
        let project_names: std::collections::HashMap<String, String> = app
            .store
            .entities("project")?
            .into_iter()
            .filter_map(|p| {
                Some((
                    p["id"].as_str()?.to_string(),
                    p["name"].as_str().unwrap_or_default().to_string(),
                ))
            })
            .collect();
        let active_runs = app.store.active_runs()?;
        let pending_run_ids: std::collections::HashSet<String> = app
            .store
            .entities("interaction")?
            .into_iter()
            .filter(|i| i["status"] == "pending")
            .filter_map(|i| i["run_id"].as_str().map(ToString::to_string))
            .collect();
        let mut threads: Vec<Value> = app
            .store
            .entities("thread")?
            .into_iter()
            .filter(|t| t["role"].is_null() && t["archived"] != true)
            .filter(|t| {
                filter_project.is_none_or(|pid| t["workspace_id"].as_str() == Some(pid))
            })
            .collect();
        threads.sort_by(|a, b| {
            let ap = a["pinned"] == true;
            let bp = b["pinned"] == true;
            bp.cmp(&ap).then_with(|| {
                b["updated_at"]
                    .as_str()
                    .unwrap_or("")
                    .cmp(a["updated_at"].as_str().unwrap_or(""))
            })
        });
        threads.truncate(limit);
        let items: Vec<Value> = threads
            .into_iter()
            .map(|t| {
                let tid = t["id"].as_str().unwrap_or_default();
                let wid = t["workspace_id"].as_str().unwrap_or("default");
                let active = active_runs.iter().find(|r| r["thread_id"] == tid);
                let active_run_id = active.and_then(|r| r["id"].as_str());
                let active_status = active.and_then(|r| r["status"].as_str());
                let has_pending = active_run_id
                    .is_some_and(|rid| pending_run_ids.contains(rid));
                json!({
                    "id": tid,
                    "title": truncate_text(t["title"].as_str().unwrap_or("新聊天"), 80),
                    "workspace_id": wid,
                    "project_name": project_names.get(wid).cloned().unwrap_or_else(|| wid.to_string()),
                    "updated_at": t["updated_at"],
                    "pinned": t["pinned"] == true,
                    "active_status": active_status,
                    "active_run_id": active_run_id,
                    "has_pending_interaction": has_pending,
                })
            })
            .collect();
        return Ok(json!({"threads": items}));
    }
    if op == "upload_attachment_chunk" {
        ensure!(grant.all_projects, "请先在电脑端开启手机远控");
        let upload_id = action["upload_id"]
            .as_str()
            .filter(|s| crate::types::valid_id(s) && s.len() <= 128)
            .context("上传标识无效")?;
        let chunk_index = action["chunk_index"]
            .as_u64()
            .context("缺少分片序号")? as usize;
        let total_chunks = action["total_chunks"]
            .as_u64()
            .context("缺少分片总数")? as usize;
        ensure!(
            (1..=MAX_UPLOAD_CHUNKS).contains(&total_chunks),
            "附件分片数量超出限制"
        );
        ensure!(chunk_index < total_chunks, "附件分片序号越界");
        let raw_b64 = action["data"].as_str().context("缺少分片内容")?;
        ensure!(raw_b64.len() <= 96_000, "单个分片过大");
        let chunk_bytes = B64_STD.decode(raw_b64).context("分片编码无效")?;
        ensure!(
            !chunk_bytes.is_empty() && chunk_bytes.len() <= MAX_CHUNK_BYTES,
            "单个分片大小超出限制"
        );
        let key = format!("{}:{}", link.id(), upload_id);
        let commit_now = action["commit"] == true && total_chunks == 1;
        let expected_sha = action["sha256"].as_str().map(str::trim);

        let ready_staged = {
            let mut map = staged_uploads()
                .lock()
                .map_err(|_| anyhow::anyhow!("上传缓存不可用"))?;
            sweep_staged(&mut map);
            if !map.contains_key(&key) {
                ensure!(map.len() < MAX_STAGED_UPLOADS, "当前上传任务过多，请稍后重试");
                let project_id = action["project_id"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .unwrap_or("default")
                    .to_string();
                let thread_id = action["thread_id"]
                    .as_str()
                    .map(str::trim)
                    .unwrap_or("")
                    .to_string();
                if !thread_id.is_empty() {
                    ensure!(crate::types::valid_id(&thread_id), "对话标识无效");
                }
                let name = action["name"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| {
                        !s.is_empty()
                            && s.len() <= 255
                            && !s.contains(['/', '\\'])
                            && !s.chars().any(char::is_control)
                    })
                    .context("附件文件名无效")?
                    .to_string();
                map.insert(
                    key.clone(),
                    StagedUpload {
                        project_id,
                        thread_id,
                        name,
                        total_chunks,
                        chunks: vec![None; total_chunks],
                        total_bytes: 0,
                        updated_at: Instant::now(),
                    },
                );
            }
            let entry = map.get_mut(&key).context("上传任务不存在")?;
            ensure!(entry.total_chunks == total_chunks, "附件分片总数不一致");
            let prev_len = entry.chunks[chunk_index].as_ref().map_or(0, Vec::len);
            let next_total = entry.total_bytes - prev_len + chunk_bytes.len();
            ensure!(
                next_total <= MAX_UPLOAD_TOTAL_BYTES,
                "附件总大小不能超过 5 MB"
            );
            entry.chunks[chunk_index] = Some(chunk_bytes);
            entry.total_bytes = next_total;
            entry.updated_at = Instant::now();
            if commit_now {
                map.remove(&key)
            } else {
                let received = entry.chunks.iter().filter(|c| c.is_some()).count();
                return Ok(json!({
                    "ok": true,
                    "upload_id": upload_id,
                    "chunk_index": chunk_index,
                    "received": received,
                    "total_chunks": total_chunks,
                }));
            }
        };
        if let Some(staged) = ready_staged {
            return finalize_staged_upload(app, staged, expected_sha).await;
        }
    }
    if op == "commit_attachment" {
        ensure!(grant.all_projects, "请先在电脑端开启手机远控");
        let upload_id = action["upload_id"]
            .as_str()
            .filter(|s| crate::types::valid_id(s) && s.len() <= 128)
            .context("上传标识无效")?;
        let key = format!("{}:{}", link.id(), upload_id);
        let staged = {
            let mut map = staged_uploads()
                .lock()
                .map_err(|_| anyhow::anyhow!("上传缓存不可用"))?;
            sweep_staged(&mut map);
            map.remove(&key).context("上传会话已过期或不存在，请重新上传")?
        };
        let expected_sha = action["sha256"].as_str().map(str::trim);
        return finalize_staged_upload(app, staged, expected_sha).await;
    }
    if op == "get_attachment_preview" {
        ensure!(grant.all_projects, "请先在电脑端开启手机远控");
        let attachment_id = action["attachment_id"]
            .as_str()
            .filter(|s| crate::types::valid_id(s))
            .context("附件标识无效")?;
        let project_id = action["project_id"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("default");
        let thread_id = action["thread_id"]
            .as_str()
            .map(str::trim)
            .unwrap_or("");
        if !thread_id.is_empty() {
            ensure!(crate::types::valid_id(thread_id), "对话标识无效");
        }
        let max_dim = action["max_dim"].as_u64().unwrap_or(640).clamp(128, 960) as u32;
        let scope = Scope::resolve(app, project_id, thread_id)?;
        let preview = crate::attachments::preview(app, &scope, attachment_id)?;
        let data_url = preview["image_url"]
            .as_str()
            .context("此附件不是图片")?;
        let raw_b64 = data_url
            .split_once(",")
            .map(|(_, b)| b)
            .context("图片数据格式无效")?;
        let raw_bytes = B64_STD.decode(raw_b64).context("图片解码失败")?;
        let jpeg = encode_preview_jpeg(&raw_bytes, max_dim)?;
        return Ok(json!({
            "ok": true,
            "id": attachment_id,
            "mime_type": "image/jpeg",
            "data": B64_STD.encode(&jpeg),
        }));
    }
    if op == "get_thread" {
        ensure!(grant.all_projects, "请先在电脑端开启手机远控");
        let thread_id = action["thread_id"]
            .as_str()
            .filter(|id| crate::types::valid_id(id))
            .context("对话标识无效")?;
        let thread = app
            .store
            .entity("thread", thread_id)?
            .context("对话不存在")?;
        let wid = thread["workspace_id"].as_str().unwrap_or("default");
        let project_name = app
            .store
            .entity("project", wid)?
            .and_then(|p| p["name"].as_str().map(ToString::to_string))
            .unwrap_or_else(|| wid.to_string());
        let limit = action["limit"].as_u64().unwrap_or(20).clamp(1, 40) as usize;
        let all_runs = app.store.runs(Some(thread_id))?;
        let start = all_runs.len().saturating_sub(limit);
        let slice = &all_runs[start..];
        let mut out_runs = Vec::with_capacity(slice.len());
        for (idx, run) in slice.iter().enumerate() {
            let run_id = run["id"].as_str().unwrap_or_default();
            let status_str = run["status"].as_str().unwrap_or("unknown");
            let is_active = matches!(status_str, "running" | "waiting");
            let is_last = idx + 1 == slice.len();
            let mut item = json!({
                "id": run_id,
                "status": status_str,
                "prompt": truncate_text(run["request"]["prompt"].as_str().unwrap_or_default(), 2000),
                "permission_mode": run["request"]["permission_mode"].as_str().unwrap_or("workspace-write"),
                "model": run["request"]["model"],
                "reasoning_effort": run["request"]["reasoning_effort"],
                "created_at": run["created_at"],
                "updated_at": run["updated_at"],
                "round": run["runtime_snapshot"]["progress"]["round"],
            });
            let att_views = attachment_views(app, &run["request"]["attachments"]);
            if !att_views.is_empty() {
                item["attachments"] = json!(att_views);
            }
            if is_active {
                if let Some(active) = app.runtime.active.lock().await.get(run_id).cloned() {
                    let progress = active.progress.lock().await;
                    item["round"] = json!(progress.round);
                    item["elapsed_seconds"] = json!(active.started.elapsed().as_secs());
                }
                let partial = streaming_text(app, run_id);
                if !partial.is_empty() {
                    item["streaming_text"] = json!(partial);
                }
                if status_str == "waiting" {
                    if let Some(pending) = pending_interaction_view(app, run_id)? {
                        item["pending_interaction"] = pending;
                    }
                }
            }
            if is_active || is_last {
                let steps = summarize_steps(app, run_id);
                if !steps.is_empty() {
                    item["steps"] = json!(steps);
                }
            }
            if status_str == "completed" {
                let text = run["result"].as_str().unwrap_or_default();
                let mut chars = text.chars();
                let head: String = chars.by_ref().take(3000).collect();
                if chars.next().is_some() {
                    item["next_offset"] = json!(3000);
                }
                item["answer"] = json!(head);
            } else if matches!(status_str, "failed" | "cancelled" | "interrupted") {
                let detail = run["error"]
                    .as_str()
                    .filter(|s| !s.is_empty())
                    .or_else(|| run["result"].as_str().filter(|s| !s.is_empty()));
                if let Some(detail) = detail {
                    item["detail"] = json!(truncate_text(detail, 600));
                }
            }
            out_runs.push(item);
        }
        return Ok(json!({
            "thread": {
                "id": thread_id,
                "title": thread["title"].as_str().unwrap_or("新聊天"),
                "workspace_id": wid,
                "project_name": project_name,
                "updated_at": thread["updated_at"],
                "pinned": thread["pinned"] == true,
            },
            "runs": out_runs
        }));
    }
    if op == "send_message" {
        ensure!(grant.all_projects, "请先在电脑端开启手机远控");
        let attachment_refs = crate::attachments::refs(&action["attachments"])?;
        let prompt = action["prompt"].as_str().unwrap_or("");
        ensure!(
            prompt.len() <= 16000 && (!prompt.trim().is_empty() || !attachment_refs.is_empty()),
            "消息内容无效"
        );
        let fallback_title = if !prompt.trim().is_empty() {
            prompt.trim().chars().take(40).collect::<String>()
        } else {
            let views = attachment_views(app, &action["attachments"]);
            if let Some(first_name) = views.first().and_then(|v| v["name"].as_str()) {
                if views.len() > 1 {
                    format!("{} 等 {} 个附件", truncate_text(first_name, 26), views.len())
                } else {
                    format!("附件：{}", truncate_text(first_name, 34))
                }
            } else {
                "附件消息".to_string()
            }
        };
        let existing_tid = action["thread_id"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let (thread_id, existing_thread) = if let Some(tid) = existing_tid {
            ensure!(crate::types::valid_id(tid), "对话标识无效");
            ensure!(
                app.store.entity("deleted_thread", tid)?.is_none(),
                "对话已删除"
            );
            (tid.to_string(), app.store.entity("thread", tid)?)
        } else {
            (format!("thread-{}", uuid::Uuid::new_v4()), None)
        };
        if app
            .store
            .active_runs()?
            .iter()
            .any(|r| r["thread_id"] == thread_id)
        {
            return Ok(json!({"status": "busy", "detail": "当前对话正在执行中，请等待完成或先停止"}));
        }
        let requested_project = action["project_id"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(ToString::to_string);
        let workspace_id = existing_thread
            .as_ref()
            .and_then(|t| t["workspace_id"].as_str().map(ToString::to_string))
            .or(requested_project)
            .unwrap_or_else(|| "default".to_string());
        let scope = Scope::resolve(app, &workspace_id, "")?;
        let fingerprint = project_roots::fingerprint(app, &workspace_id, &scope.root)?;
        let requested_perm: Option<Permission> = action
            .get("permission_mode")
            .filter(|v| !v.is_null())
            .map(|v| serde_json::from_value(v.clone()))
            .transpose()?;
        let project_default_perm: Permission = app
            .store
            .entity("project", &workspace_id)?
            .and_then(|p| {
                serde_json::from_value(
                    crate::workspace::project_permissions::read(&p)["permission_mode"].clone(),
                )
                .ok()
            })
            .unwrap_or(Permission::WorkspaceWrite);
        let effective_perm = match (grant.all_projects, link.config.target.permission, requested_perm) {
            (true, _, Some(Permission::FullAccess)) => {
                ensure!(
                    action["full_access_approved"] == true
                        || project_default_perm == Permission::FullAccess,
                    "完全访问需要明确确认"
                );
                Permission::FullAccess
            }
            (true, _, Some(p)) => p,
            (true, _, None) => project_default_perm,
            (false, Permission::ReadOnly, _) => Permission::ReadOnly,
            (false, _, Some(Permission::ReadOnly)) => Permission::ReadOnly,
            (false, _, _) => Permission::WorkspaceWrite,
        };
        let full_access_approved = effective_perm == Permission::FullAccess;
        if let Some(mut thread_record) = existing_thread {
            if thread_record["pending_title"] == true
                || thread_record["title"].as_str().unwrap_or("").trim().is_empty()
                || thread_record["title"] == "新聊天"
            {
                thread_record["title"] = json!(fallback_title);
                thread_record["pending_title"] = json!(false);
            }
            thread_record["updated_at"] = json!(crate::types::now());
            thread_record["archived"] = json!(false);
            app.store.put("thread", &thread_id, thread_record)?;
        }
        let client_req_id = action["client_request_id"]
            .as_str()
            .filter(|s| crate::types::valid_id(s))
            .map(ToString::to_string)
            .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
        let requested_model = action["model"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 200 && !s.chars().any(char::is_control))
            .map(ToString::to_string);
        let requested_effort = action["reasoning_effort"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.len() <= 32)
            .map(ToString::to_string);
        let mut req_json = json!({
            "thread_id": thread_id,
            "client_request_id": client_req_id,
            "workspace_id": workspace_id,
            "expected_project_fingerprint": fingerprint,
            "execution_mode": "native",
            "permission_mode": effective_perm,
            "full_access_approved": full_access_approved,
            "prompt": prompt
        });
        if !attachment_refs.is_empty() {
            req_json["attachments"] = json!(attachment_refs);
        }
        if let Some(model) = &requested_model {
            req_json["model"] = json!(model);
        }
        if let Some(effort) = &requested_effort {
            req_json["reasoning_effort"] = json!(effort);
        }
        let request: RunRequest = serde_json::from_value(req_json)?;
        let rid = app.start_run(request, None).await?;
        let title = app
            .store
            .entity("thread", &thread_id)?
            .and_then(|t| t["title"].as_str().map(ToString::to_string))
            .unwrap_or(fallback_title);
        let att_views = attachment_views(app, &action["attachments"]);
        app.runtime.events.publish_domain("runs_changed", Some(&rid));
        app.runtime
            .events
            .publish_domain("threads_changed", Some(&thread_id));
        let mut resp = json!({
            "thread_id": thread_id,
            "run_id": rid,
            "status": "running",
            "title": title,
            "workspace_id": workspace_id,
            "permission_mode": effective_perm,
            "model": requested_model,
            "reasoning_effort": requested_effort,
        });
        if !att_views.is_empty() {
            resp["attachments"] = json!(att_views);
        }
        return Ok(resp);
    }
    if op == "poll_run" {
        ensure!(grant.all_projects, "请先在电脑端开启手机远控");
        let run_id = action["run_id"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 128)
            .context("运行标识无效")?;
        let run = app.store.run(run_id)?;
        let status_str = run["status"].as_str().unwrap_or("unknown");
        let mut resp = json!({
            "run_id": run_id,
            "thread_id": run["thread_id"],
            "status": status_str,
            "updated_at": run["updated_at"],
            "round": run["runtime_snapshot"]["progress"]["round"],
        });
        if let Some(active) = app.runtime.active.lock().await.get(run_id).cloned() {
            let progress = active.progress.lock().await;
            resp["round"] = json!(progress.round);
            resp["elapsed_seconds"] = json!(active.started.elapsed().as_secs());
            resp["checks_passed"] = json!(progress.passed_checks.len());
        }
        let steps = summarize_steps(app, run_id);
        if !steps.is_empty() {
            resp["steps"] = json!(steps);
        }
        if matches!(status_str, "running" | "waiting") {
            let partial = streaming_text(app, run_id);
            if !partial.is_empty() {
                resp["streaming_text"] = json!(partial);
            }
        }
        if status_str == "waiting" {
            if let Some(pending) = pending_interaction_view(app, run_id)? {
                resp["pending_interaction"] = pending;
            }
        }
        if matches!(status_str, "failed" | "cancelled" | "interrupted") {
            let detail = run["error"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| run["result"].as_str().filter(|s| !s.is_empty()));
            if let Some(detail) = detail {
                resp["detail"] = json!(truncate_text(detail, 600));
            }
        }
        if status_str == "completed" {
            let text = run["result"].as_str().unwrap_or_default();
            let offset = action["offset"].as_u64().unwrap_or(0) as usize;
            let mut chars = text.chars().skip(offset);
            let page: String = chars.by_ref().take(2000).collect();
            if chars.next().is_some() {
                resp["next_offset"] = json!(offset + 2000);
            }
            resp["answer"] = json!(page);
        }
        return Ok(resp);
    }
    if op == "cancel_run" {
        ensure!(grant.all_projects, "请先在电脑端开启手机远控");
        let run_id = action["run_id"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 128)
            .context("运行标识无效")?;
        let run = app.store.run(run_id)?;
        let active = matches!(run["status"].as_str(), Some("running" | "waiting"));
        if active {
            let _ = tokio::time::timeout(Duration::from_secs(4), app.cancel_run(run_id)).await;
        }
        let updated = app.store.run(run_id)?;
        return Ok(json!({
            "cancelled": active,
            "status": updated["status"],
            "updated_at": updated["updated_at"],
        }));
    }
    if op == "rename_thread" {
        ensure!(grant.all_projects, "请先在电脑端开启手机远控");
        let thread_id = action["thread_id"]
            .as_str()
            .filter(|id| crate::types::valid_id(id))
            .context("对话标识无效")?;
        let title = action["title"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty() && s.chars().count() <= 80 && !s.chars().any(char::is_control))
            .context("标题无效")?;
        let mut thread = app
            .store
            .entity("thread", thread_id)?
            .context("对话不存在")?;
        thread["title"] = json!(title);
        thread["pending_title"] = json!(false);
        thread["updated_at"] = json!(crate::types::now());
        app.store.put("thread", thread_id, thread)?;
        app.runtime
            .events
            .publish_domain("threads_changed", Some(thread_id));
        return Ok(json!({"ok": true}));
    }
    if op == "archive_thread" {
        ensure!(grant.all_projects, "请先在电脑端开启手机远控");
        let thread_id = action["thread_id"]
            .as_str()
            .filter(|id| crate::types::valid_id(id))
            .context("对话标识无效")?;
        let mut thread = app
            .store
            .entity("thread", thread_id)?
            .context("对话不存在")?;
        thread["archived"] = json!(true);
        thread["updated_at"] = json!(crate::types::now());
        app.store.put("thread", thread_id, thread)?;
        app.runtime
            .events
            .publish_domain("threads_changed", Some(thread_id));
        return Ok(json!({"ok": true}));
    }
    if op == "resolve_approval" || op == "resolve_question" {
        let run_id = if grant.all_projects
            && let Some(rid) = action["run_id"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 128)
        {
            let _ = app.store.run(rid)?;
            rid.to_string()
        } else {
            let task = action["task_id"]
                .as_str()
                .filter(|v| v.len() == 64 && v.bytes().all(|b| b.is_ascii_hexdigit()))
                .context("任务编号无效")?;
            owned_run(app, link, grant, task)?.0
        };
        let interaction_id = action["interaction_id"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 128)
            .context("交互编号无效")?;
        let interaction = app
            .store
            .entity("interaction", interaction_id)?
            .filter(|v| v["status"] == "pending" && v["run_id"] == run_id)
            .context("交互不存在或已结束")?;
        let expected_kind = if op == "resolve_question" {
            "user_question"
        } else {
            "approval_request"
        };
        ensure!(interaction["kind"] == expected_kind, "交互类型不匹配");
        let response_body = if op == "resolve_question" {
            let body = json!({"answers": action["answers"]});
            crate::interaction_tools::response(&interaction["payload"]["questions"], &body)?;
            body
        } else {
            let mut body = json!({"approved": action["approved"]});
            if let Some(scope) = action.get("scope").filter(|v| !v.is_null()) {
                body["scope"] = scope.clone();
            }
            crate::permissions::validate_response(&interaction, &body)?;
            body
        };
        let sender = app
            .runtime
            .interactions
            .lock()
            .await
            .remove(interaction_id)
            .context("交互已中断，请恢复任务")?;
        sender
            .send(response_body)
            .map_err(|_| anyhow::anyhow!("交互已结束"))?;
        app.runtime
            .events
            .publish_domain("attention_changed", Some(interaction_id));
        return Ok(json!({
            "resolved": true,
            "interaction_id": interaction_id
        }));
    }
    if op == "active" {
        for summary in app.store.active_runs()? {
            let Some(thread_id) = summary["thread_id"].as_str() else {
                continue;
            };
            let Some(run_id) = summary["id"].as_str() else {
                continue;
            };
            if !thread_id.starts_with("nexus-") {
                continue;
            }
            let Ok(run) = app.store.run(run_id) else {
                continue;
            };
            if !grant.all_projects && run["request"]["workspace_id"] != grant.project {
                continue;
            }
            let Some(inbox) = app.store.entity("nexus_inbox", thread_id)? else {
                continue;
            };
            if inbox["channel"] != link.wire.channel {
                continue;
            }
            let Some(task_id) = inbox["task_id"].as_str() else {
                continue;
            };
            let mut info = json!({
                "task_id": task_id,
                "status": run["status"],
                "prompt_preview": inbox["prompt_preview"].as_str().unwrap_or_default(),
                "project_id": run["request"]["workspace_id"],
                "project_name": inbox["project_name"].as_str().unwrap_or_default(),
                "updated_at": run["updated_at"],
                "round": run["runtime_snapshot"]["progress"]["round"],
            });
            if let Some(active) = app.runtime.active.lock().await.get(run_id).cloned() {
                let progress = active.progress.lock().await;
                info["round"] = json!(progress.round);
                info["elapsed_seconds"] = json!(active.started.elapsed().as_secs());
            }
            if run["status"] == "waiting" {
                if let Some(pending) = pending_interaction_view(app, run_id)? {
                    info["pending_interaction"] = pending;
                }
            }
            return Ok(json!({"active": info}));
        }
        return Ok(json!({"active": null}));
    }
    let task = action["task_id"]
        .as_str()
        .filter(|v| v.len() == 64 && v.bytes().all(|b| b.is_ascii_hexdigit()))
        .context("任务编号无效")?;
    if op == "cancel" {
        let (run_id, run) = owned_run(app, link, grant, task)?;
        let active = matches!(run["status"].as_str(), Some("running" | "waiting"));
        if active {
            let _ = tokio::time::timeout(Duration::from_secs(4), app.cancel_run(&run_id)).await;
        }
        let updated = app.store.run(&run_id)?;
        return Ok(json!({
            "cancelled": active,
            "status": updated["status"],
            "updated_at": updated["updated_at"],
        }));
    }
    let key = format!(
        "nexus-{}",
        sha(format!("{}:{task}", link.wire.channel).as_bytes())
    );
    let receipt = app.store.entity("run_request", &key)?;
    if op == "submit" && receipt.is_none() {
        let prompt = action["prompt"]
            .as_str()
            .filter(|s| !s.trim().is_empty() && s.len() <= 16000)
            .context("任务正文无效")?;
        let requested_project = action["project_id"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty());
        let (target_project, target_project_name, target_fingerprint) = if grant.all_projects {
            let list = super::projects(app)?;
            let projects_arr = list.as_array().context("没有可用的本机项目")?;
            let chosen = if let Some(pid) = requested_project {
                projects_arr
                    .iter()
                    .find(|p| p["id"].as_str() == Some(pid))
                    .context("指定的项目不存在或不可用")?
            } else {
                projects_arr
                    .iter()
                    .find(|p| p["id"].as_str() == Some("default"))
                    .or_else(|| projects_arr.first())
                    .context("没有可用的本机项目")?
            };
            let pid = chosen["id"].as_str().context("项目标识无效")?.to_string();
            let pname = chosen["name"].as_str().unwrap_or(&pid).to_string();
            let fp = chosen["fingerprint"]
                .as_str()
                .context("项目授权指纹无效")?
                .to_string();
            (pid, pname, fp)
        } else {
            ensure!(
                requested_project.is_none() || requested_project == Some(grant.project.as_str()),
                "当前仅授权指定项目"
            );
            (
                grant.project.clone(),
                link.config.target.name.clone(),
                grant.fingerprint.clone(),
            )
        };
        // Tombstone first. Even a failed, delayed or replayed submission cannot launch later.
        if app.store.entity("nexus_inbox", &key)?.is_some() {
            return Ok(json!({"status":"not_started"}));
        }
        app.store.put(
            "nexus_inbox",
            &key,
            json!({
                "at": crate::types::now(),
                "channel": link.wire.channel,
                "task_id": task,
                "project_id": target_project,
                "project_name": target_project_name,
                "prompt_preview": truncate_text(prompt.trim(), 120),
            }),
        )?;
        if app.store.active_runs()?.iter().any(|r| {
            r["thread_id"]
                .as_str()
                .is_some_and(|id| id.starts_with("nexus-"))
        }) {
            return Ok(json!({"status":"busy","detail":"B 正在执行其他跨电脑任务，本次未启动"}));
        }
        ensure!(
            app.store.entity("thread", &key)?.is_none(),
            "任务聊天已存在"
        );
        let request: RunRequest = serde_json::from_value(json!({
            "thread_id":key,"client_request_id":key,"workspace_id":target_project,
            "expected_project_fingerprint":target_fingerprint,"execution_mode":"native",
            "permission_mode":link.config.target.permission,
            "prompt":format!("【来自已配对 Nexus 的任务】\n{prompt}")
        }))?;
        if app.start_run(request, None).await.is_ok() {
            app.runtime.events.publish_domain("runs_changed", None);
            app.runtime.events.publish_domain("threads_changed", None);
        }
    } else {
        ensure!(matches!(op, "submit" | "status"), "不支持此操作")
    }
    let Some(saved) = app.store.entity("run_request", &key)? else {
        return Ok(if app.store.entity("nexus_inbox", &key)?.is_some() {
            json!({"status":"not_started","detail":"B 未启动任务，请检查项目授权、模型或正在运行的任务"})
        } else {
            json!({"status":"not_found","detail":"B 暂无回执，请稍后再查，勿重复派发"})
        });
    };
    ensure!(
        saved["thread_id"] == key && app.store.entity("deleted_thread", &key)?.is_none(),
        "原任务不可用"
    );
    let run_id = saved["run_id"].as_str().context("运行不存在")?;
    let run = app.store.run(run_id)?;
    ensure!(
        run["thread_id"] == key
            && (grant.all_projects || run["request"]["workspace_id"] == grant.project),
        "任务不属于此配对"
    );
    let mut status = json!({"status":run["status"],"updated_at":run["updated_at"],"round":run["runtime_snapshot"]["progress"]["round"]});
    let active = app.runtime.active.lock().await.get(run_id).cloned();
    if let Some(active) = active {
        let progress = active.progress.lock().await;
        status["round"] = json!(progress.round);
        status["elapsed_seconds"] = json!(active.started.elapsed().as_secs());
        status["checks_passed"] = json!(progress.passed_checks.len());
    }
    let steps = summarize_steps(app, run_id);
    if !steps.is_empty() {
        status["steps"] = json!(steps);
    }
    if run["status"] == "waiting" {
        if let Some(pending) = pending_interaction_view(app, run_id)? {
            status["pending_interaction"] = pending;
        }
    }
    if matches!(
        run["status"].as_str(),
        Some("failed" | "cancelled" | "interrupted")
    ) {
        let detail = run["error"]
            .as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| run["result"].as_str().filter(|s| !s.is_empty()));
        if let Some(detail) = detail {
            status["detail"] = json!(truncate_text(detail, 600));
        }
    }
    // Return only the original run's answer, not subsequent local chat or tool evidence.
    if run["status"] == "completed" {
        let text = run["result"].as_str().unwrap_or_default();
        let offset = action["offset"].as_u64().unwrap_or(0) as usize;
        let mut chars = text.chars().skip(offset);
        let page: String = chars.by_ref().take(1000).collect();
        if chars.next().is_some() {
            status["next_offset"] = json!(offset + 1000)
        }
        status["answer"] = json!(page);
        status["untrusted"] = json!(true);
    }
    Ok(status)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn bind_project_grants_and_page_only_the_owned_run() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().join("project");
        std::fs::create_dir(&root)?;
        let app = Workbench::open(temp.path().join("data"), root.clone())?;
        let grant = Grant {
            project: "default".into(),
            fingerprint: project_roots::fingerprint(&app, "default", &root.canonicalize()?)?,
            all_projects: false,
        };
        let link = Link::new(Config {
            origin: "https://relay.test".into(),
            token: wire::new_secret(),
            secret: wire::new_secret(),
            grant: Some(grant),
            target: Target {
                device: "B".into(),
                name: "fixture".into(),
                permission: Permission::ReadOnly,
            },
        })?;
        let ping = json!({"action":"ping"});
        let pong = handle(&app, &link, &ping).await?;
        assert_eq!(pong["target"]["device"], "B");
        assert!(
            pong["capabilities"]
                .as_array()
                .is_some_and(|c| c.iter().any(|v| v == "approve")
                    && c.iter().any(|v| v == "question")
                    && c.iter().any(|v| v == "cancel")
                    && c.iter().any(|v| v == "steps"))
        );
        assert!(
            handle(
                &app,
                &link,
                &json!({"action":"run","task_id":"a".repeat(64)})
            )
            .await
            .is_err()
        );
        let task = sha(b"example");
        let key = format!(
            "nexus-{}",
            sha(format!("{}:{task}", link.wire.channel).as_bytes())
        );
        let request: RunRequest = serde_json::from_value(
            json!({"thread_id":key,"client_request_id":key,"prompt":"task"}),
        )?;
        let rid = app
            .store
            .create_run_idempotent(&request, None, Some("fixture"))?;
        app.store
            .finish(&rid, "completed", &format!("{}end", "测".repeat(1000)))?;
        let mut query = json!({"action":"status","task_id":task});
        let first = handle(&app, &link, &query).await?;
        assert_eq!(first["next_offset"], 1000);
        assert_eq!(first["answer"], "测".repeat(1000));
        query["offset"] = json!(1000);
        assert_eq!(handle(&app, &link, &query).await?["answer"], "end");
        query["task_id"] = json!(sha(b"unrelated"));
        assert_eq!(handle(&app, &link, &query).await?["status"], "not_found");
        std::fs::rename(&root, temp.path().join("old"))?;
        std::fs::create_dir(&root)?;
        assert!(handle(&app, &link, &ping).await.is_err());
        Ok(())
    }

    #[tokio::test]
    async fn remote_control_steps_approvals_questions_active_and_cancel() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().join("project");
        std::fs::create_dir(&root)?;
        let app = Workbench::open(temp.path().join("data"), root.clone())?;
        let grant = Grant {
            project: "default".into(),
            fingerprint: project_roots::fingerprint(&app, "default", &root.canonicalize()?)?,
            all_projects: false,
        };
        let link = Link::new(Config {
            origin: "https://relay.test".into(),
            token: wire::new_secret(),
            secret: wire::new_secret(),
            grant: Some(grant),
            target: Target {
                device: "MacBook".into(),
                name: "demo".into(),
                permission: Permission::WorkspaceWrite,
            },
        })?;

        // An unrelated local run must never appear in `active`.
        let local_req: RunRequest = serde_json::from_value(
            json!({"thread_id":"local-thread","prompt":"secret local work"}),
        )?;
        let _local_rid = app.store.create_run_idempotent(&local_req, None, None)?;
        assert!(handle(&app, &link, &json!({"action":"active"})).await?["active"].is_null());

        // Create an owned remote task run.
        let task = sha(b"remote-control-task");
        let key = format!(
            "nexus-{}",
            sha(format!("{}:{task}", link.wire.channel).as_bytes())
        );
        app.store.put(
            "nexus_inbox",
            &key,
            json!({"at":crate::types::now(),"channel":link.wire.channel,"task_id":task,"prompt_preview":"fix tests"}),
        )?;
        let req: RunRequest = serde_json::from_value(
            json!({"thread_id":key,"client_request_id":key,"workspace_id":"default","prompt":"fix tests"}),
        )?;
        let rid = app.store.create_run_idempotent(&req, None, Some("fixture"))?;
        app.store.event(
            &rid,
            json!({"kind":"tool_call","call_id":"c1","tool":"shell","summary":"shell cargo test"}),
        )?;
        app.store.event(
            &rid,
            json!({"kind":"tool_result","call_id":"c1","tool":"shell","ok":true}),
        )?;

        // `active` finds our owned run.
        let active = handle(&app, &link, &json!({"action":"active"})).await?;
        assert_eq!(active["active"]["task_id"], task);
        assert_eq!(active["active"]["prompt_preview"], "fix tests");

        // Pending approval request appears in `status` and can be resolved remotely.
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.runtime
            .interactions
            .lock()
            .await
            .insert("appr-1".into(), tx);
        app.store.put(
            "interaction",
            "appr-1",
            json!({
                "id": "appr-1",
                "run_id": rid,
                "kind": "approval_request",
                "status": "pending",
                "payload": {
                    "tool": "apply_patch",
                    "risk": "write",
                    "summary": "apply_patch src/main.rs",
                    "diff": "+hello"
                }
            }),
        )?;
        app.store.waiting(&rid, true)?;

        let st = handle(&app, &link, &json!({"action":"status","task_id":task})).await?;
        assert_eq!(st["status"], "waiting");
        assert_eq!(st["steps"].as_array().map(|v| v.len()), Some(2));
        assert_eq!(st["pending_interaction"]["id"], "appr-1");
        assert_eq!(st["pending_interaction"]["tool"], "apply_patch");
        assert_eq!(st["pending_interaction"]["diff"], "+hello");

        // Reject wrong task_id attempting to resolve our approval.
        assert!(
            handle(
                &app,
                &link,
                &json!({"action":"resolve_approval","task_id":sha(b"other"),"interaction_id":"appr-1","approved":true})
            )
            .await
            .is_err()
        );
        // Reject invalid scope.
        assert!(
            handle(
                &app,
                &link,
                &json!({"action":"resolve_approval","task_id":task,"interaction_id":"appr-1","approved":true,"scope":"invalid"})
            )
            .await
            .is_err()
        );
        // Approve validly.
        let resolved = handle(
            &app,
            &link,
            &json!({"action":"resolve_approval","task_id":task,"interaction_id":"appr-1","approved":true,"scope":"once"}),
        )
        .await?;
        assert_eq!(resolved["resolved"], true);
        let decision = rx.await?;
        assert_eq!(decision["approved"], true);
        assert_eq!(decision["scope"], "once");

        // Pending user question appears in `status` and can be answered remotely.
        let (qtx, qrx) = tokio::sync::oneshot::channel();
        app.runtime
            .interactions
            .lock()
            .await
            .insert("q-1".into(), qtx);
        app.store.put(
            "interaction",
            "q-1",
            json!({
                "id": "q-1",
                "run_id": rid,
                "kind": "user_question",
                "status": "pending",
                "payload": {
                    "questions": [{
                        "id": "env",
                        "header": "Target",
                        "question": "Which environment?",
                        "options": [{"label":"Staging","description":"Test env"}]
                    }]
                }
            }),
        )?;
        // Mark approval answered so question is the active pending interaction.
        app.store.put(
            "interaction",
            "appr-1",
            json!({"id":"appr-1","run_id":rid,"kind":"approval_request","status":"answered","payload":{}}),
        )?;
        let st2 = handle(&app, &link, &json!({"action":"status","task_id":task})).await?;
        assert_eq!(st2["pending_interaction"]["kind"], "user_question");
        assert_eq!(st2["pending_interaction"]["questions"][0]["id"], "env");
        let qres = handle(
            &app,
            &link,
            &json!({"action":"resolve_question","task_id":task,"interaction_id":"q-1","answers":{"env":"Staging"}}),
        )
        .await?;
        assert_eq!(qres["resolved"], true);
        let qans = qrx.await?;
        assert_eq!(qans["answers"]["env"], "Staging");

        // Cancel owned task.
        let cancelled = handle(&app, &link, &json!({"action":"cancel","task_id":task})).await?;
        assert_eq!(cancelled["cancelled"], true);

        // Single-project mode must reject remote create_project and update_project_folders.
        assert!(
            handle(
                &app,
                &link,
                &json!({"action":"create_project","name":"forbidden"})
            )
            .await
            .is_err()
        );
        assert!(
            handle(
                &app,
                &link,
                &json!({"action":"update_project_folders","project_id":"default","folders":[root.to_string_lossy()],"reviewed":true})
            )
            .await
            .is_err()
        );

        Ok(())
    }

    #[tokio::test]
    async fn all_projects_list_create_and_safety_boundaries() -> Result<()> {
        let temp = tempfile::tempdir()?;
        let root = temp.path().join("workspace-main");
        std::fs::create_dir(&root)?;
        let app = Workbench::open(temp.path().join("data"), root.clone())?;
        let link = Link::new(Config {
            origin: "https://relay.test".into(),
            token: wire::new_secret(),
            secret: wire::new_secret(),
            grant: Some(Grant {
                project: "*".into(),
                fingerprint: String::new(),
                all_projects: true,
            }),
            target: Target {
                device: "MacBook".into(),
                name: "全部项目".into(),
                permission: Permission::WorkspaceWrite,
            },
        })?;

        let pong = handle(&app, &link, &json!({"action":"ping"})).await?;
        assert_eq!(pong["all_projects"], true);
        assert!(
            pong["capabilities"]
                .as_array()
                .is_some_and(|c| c.iter().any(|v| v == "create_project")
                    && c.iter().any(|v| v == "browse_dirs")
                    && c.iter().any(|v| v == "models"))
        );

        // `list_models` returns configured models without leaking API keys.
        {
            let mut m = app.model.lock().await;
            m.base_url = Some("https://api.example.test/v1".into());
            m.api_key = "sk-secret-do-not-leak".into();
            m.model = "deepseek-v4".into();
            m.variants.push(crate::config::ModelVariant {
                model: "gpt-6.3-astra".into(),
                reasoning_effort: Some("high".into()),
                context_tokens: Some(256_000),
                output_tokens: Some(32_000),
                supports_images: Some(true),
                provider_id: None,
                provider_name: None,
                supported_reasoning_levels: Some(vec![
                    "low".into(),
                    "medium".into(),
                    "high".into(),
                    "xhigh".into(),
                    "persistent".into(),
                ]),
            });
        }
        let models_resp = handle(&app, &link, &json!({"action":"list_models"})).await?;
        assert_eq!(models_resp["configured"], true);
        assert_eq!(models_resp["default_model"], "deepseek-v4");
        assert!(!models_resp.to_string().contains("sk-secret-do-not-leak"));
        let model_items = models_resp["models"].as_array().unwrap();
        assert_eq!(model_items.len(), 2);
        assert!(model_items.iter().any(|m| m["key"] == "deepseek-v4" && m["is_default"] == true));
        assert!(model_items.iter().any(|m| m["key"] == "gpt-6.3-astra" && m["default_reasoning_effort"] == "high"));
        // Reset model config to unconfigured for the later start_run validation test below.
        {
            let mut m = app.model.lock().await;
            m.base_url = None;
            m.api_key.clear();
            m.variants.clear();
        }

        // Create a new project inside default parent directory (auto-creating folder).
        let created = handle(
            &app,
            &link,
            &json!({"action":"create_project","name":"mobile-created-app"}),
        )
        .await?;
        let created_id = created["project"]["id"].as_str().unwrap().to_string();
        let created_path = std::path::PathBuf::from(created["project"]["path"].as_str().unwrap());
        assert!(created_path.is_dir());
        assert_eq!(created["project"]["name"], "mobile-created-app");

        // `list_projects` now includes both default and the newly created project.
        let listed = handle(&app, &link, &json!({"action":"list_projects"})).await?;
        let items = listed["projects"].as_array().unwrap();
        assert!(items.iter().any(|p| p["id"] == "default"));
        assert!(items.iter().any(|p| p["id"] == created_id));

        // `list_dirs` lists subdirectories, marks existing projects & git repos, and excludes `app.data`.
        let browse_root = temp.path().join("browse-root");
        let git_repo = browse_root.join("alpha-repo");
        std::fs::create_dir_all(git_repo.join(".git"))?;
        std::fs::create_dir_all(browse_root.join(".hidden-dir"))?;
        std::fs::write(browse_root.join("plain.txt"), "not a dir")?;

        let dir_listing = handle(
            &app,
            &link,
            &json!({"action":"list_dirs","path":browse_root.to_string_lossy()}),
        )
        .await?;
        let dir_entries = dir_listing["entries"].as_array().unwrap();
        assert_eq!(dir_entries.len(), 1);
        assert_eq!(dir_entries[0]["name"], "alpha-repo");
        assert_eq!(dir_entries[0]["has_git"], true);
        assert_eq!(dir_entries[0]["already_project"], false);
        assert!(dir_listing["shortcuts"].as_array().is_some_and(|s| !s.is_empty()));

        // Reject path traversal and app.data browsing in `list_dirs`.
        assert!(
            handle(
                &app,
                &link,
                &json!({"action":"list_dirs","path":format!("{}/../escape", temp.path().display())})
            )
            .await
            .is_err()
        );
        assert!(
            handle(
                &app,
                &link,
                &json!({"action":"list_dirs","path":app.data.to_string_lossy()})
            )
            .await
            .is_err()
        );

        // `create_project` can infer project name from path and save an initial permission preset.
        let imported = handle(
            &app,
            &link,
            &json!({
                "action":"create_project",
                "path":git_repo.to_string_lossy(),
                "create_dir":false,
                "permission_mode":"read-only"
            }),
        )
        .await?;
        assert_eq!(imported["project"]["name"], "alpha-repo");
        assert_eq!(imported["project"]["permission_preset"]["permission_mode"], "read-only");

        let dir_listing_after = handle(
            &app,
            &link,
            &json!({"action":"list_dirs","path":browse_root.to_string_lossy()}),
        )
        .await?;
        assert_eq!(dir_listing_after["entries"][0]["already_project"], true);

        // Reject path traversal and app.data directory.
        assert!(
            handle(
                &app,
                &link,
                &json!({"action":"create_project","name":"bad","path":format!("{}/../escape", temp.path().display())})
            )
            .await
            .is_err()
        );
        assert!(
            handle(
                &app,
                &link,
                &json!({"action":"create_project","name":"bad-data","path":app.data.to_string_lossy()})
            )
            .await
            .is_err()
        );

        // Verify remote `set_project_permission` supports read-only, workspace-write, and confirmed full-access.
        assert!(
            handle(
                &app,
                &link,
                &json!({"action":"set_project_permission","project_id":created_id,"permission_mode":"full-access","full_access_approved":false})
            )
            .await
            .is_err()
        );
        let saved_perm = handle(
            &app,
            &link,
            &json!({"action":"set_project_permission","project_id":created_id,"permission_mode":"full-access","full_access_approved":true}),
        )
        .await?;
        assert_eq!(saved_perm["permission_preset"]["permission_mode"], "full-access");
        assert_eq!(saved_perm["permission_preset"]["full_access_approved"], true);

        // Unapproved full-access on a non-full-access project must be rejected cleanly without creating an orphan thread.
        let threads_before = app.store.entities("thread")?.len();
        let unapproved = handle(
            &app,
            &link,
            &json!({
                "action": "send_message",
                "project_id": "default",
                "prompt": "test unapproved full access",
                "permission_mode": "full-access",
                "full_access_approved": false
            }),
        )
        .await;
        assert!(unapproved.is_err());
        assert_eq!(app.store.entities("thread")?.len(), threads_before);

        // Approved full-access must pass RunRequest validation (failing only later if no model is configured,
        // NOT with "完全访问需要明确确认"), and must not leave an orphan thread if start_run fails.
        let err = handle(
            &app,
            &link,
            &json!({
                "action": "send_message",
                "project_id": created_id,
                "prompt": "我电脑上下载目录有多少文件",
                "permission_mode": "full-access",
                "full_access_approved": true
            }),
        )
        .await
        .expect_err("unconfigured model fixture should fail after validation");
        assert!(
            !err.to_string().contains("完全访问需要明确确认"),
            "approved full-access should pass RunRequest::validate, got: {err}"
        );
        assert_eq!(app.store.entities("thread")?.len(), threads_before);

        // Multi-folder project creation & folder management via remote control.
        let extra_a = temp.path().join("extra-a");
        let extra_b = temp.path().join("extra-b");
        std::fs::create_dir_all(&extra_a)?;
        std::fs::create_dir_all(&extra_b)?;
        let multi_new_dir = temp.path().join("multi-new-app");

        // Creating a multi-folder project without `reviewed: true` must fail and NOT create the directory on disk.
        assert!(
            handle(
                &app,
                &link,
                &json!({
                    "action": "create_project",
                    "name": "multi-new-app",
                    "path": multi_new_dir.to_string_lossy(),
                    "create_dir": true,
                    "folders": [multi_new_dir.to_string_lossy(), extra_a.to_string_lossy()],
                    "reviewed": false
                })
            )
            .await
            .is_err()
        );
        assert!(!multi_new_dir.exists());

        // Creating a multi-folder project with `reviewed: true` creates primary dir and attaches extra dir.
        let multi_created = handle(
            &app,
            &link,
            &json!({
                "action": "create_project",
                "name": "multi-new-app",
                "path": multi_new_dir.to_string_lossy(),
                "create_dir": true,
                "folders": [multi_new_dir.to_string_lossy(), extra_a.to_string_lossy()],
                "reviewed": true
            }),
        )
        .await?;
        let multi_id = multi_created["project"]["id"].as_str().unwrap().to_string();
        assert!(multi_new_dir.is_dir());
        let multi_folders = multi_created["project"]["folders"].as_array().unwrap();
        assert_eq!(multi_folders.len(), 2);
        assert_eq!(
            multi_folders[0]["path"].as_str().unwrap(),
            std::fs::canonicalize(&multi_new_dir)?.to_string_lossy()
        );
        assert_eq!(
            multi_folders[1]["path"].as_str().unwrap(),
            std::fs::canonicalize(&extra_a)?.to_string_lossy()
        );

        // `update_project_folders` rejects unreviewed changes, and accepts adding/switching primary folder.
        assert!(
            handle(
                &app,
                &link,
                &json!({
                    "action": "update_project_folders",
                    "project_id": multi_id,
                    "folders": [extra_a.to_string_lossy(), extra_b.to_string_lossy()],
                    "primary_path": extra_b.to_string_lossy(),
                    "reviewed": false
                })
            )
            .await
            .is_err()
        );
        let updated_multi = handle(
            &app,
            &link,
            &json!({
                "action": "update_project_folders",
                "project_id": multi_id,
                "folders": [multi_new_dir.to_string_lossy(), extra_a.to_string_lossy(), extra_b.to_string_lossy()],
                "primary_path": extra_b.to_string_lossy(),
                "reviewed": true
            }),
        )
        .await?;
        assert_eq!(
            updated_multi["project"]["path"].as_str().unwrap(),
            std::fs::canonicalize(&extra_b)?.to_string_lossy()
        );
        assert_eq!(updated_multi["project"]["folders"].as_array().unwrap().len(), 3);

        // Ping capability advertises attachments in remote_control mode.
        assert!(
            pong["capabilities"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v == "attachments")
        );

        // Multi-chunk text attachment upload + SHA256 verification + commit.
        let sample = b"hello from mobile chunked upload!\nsecond line for verification.";
        let expected_digest = sha(sample);
        let split = 24;
        let c0 = handle(
            &app,
            &link,
            &json!({
                "action": "upload_attachment_chunk",
                "upload_id": "up-test-1",
                "project_id": "default",
                "name": "notes.txt",
                "chunk_index": 0,
                "total_chunks": 2,
                "data": B64_STD.encode(&sample[..split]),
            }),
        )
        .await?;
        assert_eq!(c0["received"], 1);
        let c1 = handle(
            &app,
            &link,
            &json!({
                "action": "upload_attachment_chunk",
                "upload_id": "up-test-1",
                "project_id": "default",
                "name": "notes.txt",
                "chunk_index": 1,
                "total_chunks": 2,
                "data": B64_STD.encode(&sample[split..]),
            }),
        )
        .await?;
        assert_eq!(c1["received"], 2);
        let committed = handle(
            &app,
            &link,
            &json!({
                "action": "commit_attachment",
                "upload_id": "up-test-1",
                "sha256": expected_digest,
            }),
        )
        .await?;
        let att_id = committed["attachment"]["id"].as_str().unwrap().to_string();
        assert_eq!(committed["attachment"]["name"], "notes.txt");
        assert_eq!(committed["attachment"]["kind"], "text");
        assert_eq!(committed["attachment"]["size"], sample.len());

        // Single-chunk fast-path commit with wrong sha256 must fail cleanly.
        let bad_sha = handle(
            &app,
            &link,
            &json!({
                "action": "upload_attachment_chunk",
                "upload_id": "up-test-bad",
                "project_id": "default",
                "name": "bad.txt",
                "chunk_index": 0,
                "total_chunks": 1,
                "data": B64_STD.encode(b"abc"),
                "commit": true,
                "sha256": "0000000000000000000000000000000000000000000000000000000000000000",
            }),
        )
        .await;
        assert!(bad_sha.is_err());

        // send_message with empty prompt + valid attachment must pass prompt validation
        // (failing only later because fixture has no model configured).
        let send_err = handle(
            &app,
            &link,
            &json!({
                "action": "send_message",
                "project_id": "default",
                "prompt": "",
                "attachments": [{"id": att_id}],
            }),
        )
        .await
        .expect_err("unconfigured model fixture should fail after validation");
        assert!(
            !send_err.to_string().contains("消息内容无效"),
            "attachment-only send_message must not fail empty prompt check, got: {send_err}"
        );

        // Upload a tiny valid PNG and verify get_attachment_preview returns a valid JPEG thumbnail.
        let mut png_buf = Vec::new();
        let img = image::RgbImage::from_pixel(32, 24, image::Rgb([30, 120, 220]));
        img.write_to(&mut std::io::Cursor::new(&mut png_buf), image::ImageFormat::Png)?;
        let img_uploaded = handle(
            &app,
            &link,
            &json!({
                "action": "upload_attachment_chunk",
                "upload_id": "up-test-img",
                "project_id": "default",
                "name": "photo.png",
                "chunk_index": 0,
                "total_chunks": 1,
                "data": B64_STD.encode(&png_buf),
                "commit": true,
                "sha256": sha(&png_buf),
            }),
        )
        .await?;
        let img_id = img_uploaded["attachment"]["id"].as_str().unwrap().to_string();
        assert_eq!(img_uploaded["attachment"]["kind"], "image");
        let thumb_resp = handle(
            &app,
            &link,
            &json!({
                "action": "get_attachment_preview",
                "attachment_id": img_id,
                "project_id": "default",
                "max_dim": 480,
            }),
        )
        .await?;
        assert_eq!(thumb_resp["ok"], true);
        assert_eq!(thumb_resp["mime_type"], "image/jpeg");
        let decoded_jpeg = B64_STD.decode(thumb_resp["data"].as_str().unwrap())?;
        assert!(decoded_jpeg.len() > 100 && decoded_jpeg.len() <= 75_000);
        assert_eq!(&decoded_jpeg[..2], &[0xFF, 0xD8]);

        Ok(())
    }

    #[test]
    fn streaming_text_deduplicates_canonical_and_legacy_deltas() {
        // Codex app-server emits BOTH assistant_message_delta and model_delta per token.
        let events = vec![
            json!({"payload": {"kind": "assistant_message_started", "turn_id": "t1", "item_id": "m1", "phase": "commentary"}}),
            json!({"payload": {"kind": "assistant_message_delta", "turn_id": "t1", "item_id": "m1", "text": "先看结构"}}),
            json!({"payload": {"kind": "model_delta", "item_id": "m1", "text": "先看结构"}}),
            json!({"payload": {"kind": "assistant_message_completed", "turn_id": "t1", "item_id": "m1", "phase": "commentary", "text": "先看结构"}}),
            json!({"payload": {"kind": "assistant_message_delta", "turn_id": "t1", "item_id": "sub1", "agent_id": "subagent-1", "text": "子代理噪音"}}),
            json!({"payload": {"kind": "assistant_message_started", "turn_id": "t1", "item_id": "m2", "phase": "final_answer"}}),
            json!({"payload": {"kind": "assistant_message_delta", "turn_id": "t1", "item_id": "m2", "text": "## 架构"}}),
            json!({"payload": {"kind": "model_delta", "item_id": "m2", "text": "## 架构"}}),
            json!({"payload": {"kind": "assistant_message_delta", "turn_id": "t1", "item_id": "m2", "text": "\n```mermaid\nflowchart TB\n```"}}),
            json!({"payload": {"kind": "model_delta", "item_id": "m2", "text": "\n```mermaid\nflowchart TB\n```"}}),
        ];
        assert_eq!(
            streaming_text_from_events(&events),
            "## 架构\n```mermaid\nflowchart TB\n```"
        );

        // Legacy providers emit only model_delta without assistant_message_* events.
        let legacy = vec![
            json!({"kind": "model_delta", "text": "Hello "}),
            json!({"kind": "model_delta", "text": "world"}),
        ];
        assert_eq!(streaming_text_from_events(&legacy), "Hello world");
    }
}
