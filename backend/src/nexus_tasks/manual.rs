//! Desktop-only routing. No local model, prompts from history, plugins or local tools.
use super::*;
use crate::types::{RunRequest, now, sha, valid_id};
use std::time::Duration;

pub(super) async fn handle(app: &Arc<Workbench>, action: &str, body: &Value) -> Result<Value> {
    let service = &app.nexus_tasks;
    let thread = body["thread_id"].as_str().unwrap_or_default();
    let project = body["workspace_id"].as_str().context("缺少项目")?;
    let current = service.current.read().await.clone();
    let sender = current.filter(|l| l.config.grant.is_none() && !l.cancel.is_cancelled());
    let available = if service.error.read().await.is_none() {
        sender
    } else {
        None
    };
    let online = available.as_ref().map(|l| l.view());
    if action == "devices" {
        let selected = app.store.entity("nexus_destination", thread)?;
        return Ok(json!({"online":online,"selected":selected}));
    }
    ensure!(
        valid_id(thread) && !thread.starts_with("nexus-"),
        "接单任务不能转发"
    );
    let _guard = app.configuration_gate.acquire().await?;
    let existing = app.store.entity("thread", thread)?;
    ensure!(
        app.store.entity("deleted_thread", thread)?.is_none()
            && existing
                .as_ref()
                .is_none_or(|t| t["workspace_id"] == project),
        "聊天与项目不匹配"
    );
    let selected = app.store.entity("nexus_destination", thread)?;
    if action == "select" {
        ensure!(existing.is_some(), "聊天不存在");
        ensure!(
            !app.store
                .active_runs()?
                .iter()
                .any(|r| r["thread_id"] == thread),
            "任务运行中，无法更换设备"
        );
        ensure!(
            selected
                .as_ref()
                .map(|s| &s["pair_id"])
                .unwrap_or(&Value::Null)
                == &body["previous"],
            "设备选择已改变，请刷新"
        );
        if body.get("pair_id") == Some(&Value::Null) {
            app.store.delete("nexus_destination", thread)?;
            return Ok(json!({"online":online,"selected":null}));
        }
    }
    let link = available.context("接单电脑离线，请检查连接")?;
    ensure!(body["pair_id"] == link.id(), "设备授权已更换，请重新选择");
    let mut binding = link.view();
    binding["thread_id"] = json!(thread);
    if action == "select" {
        app.store.put("nexus_destination", thread, binding)?;
        return Ok(json!({"online":online,"selected":link.view()}));
    }
    ensure!(
        body["reviewed"] == true && body["target"] == link.view()["target"],
        "请核对远程设备与权限"
    );
    ensure!(
        body.get("attachments")
            .is_none_or(|v| v.as_array().is_some_and(Vec::is_empty)),
        "跨电脑任务仅支持文字"
    );
    let prompt = body["prompt"].as_str().context("缺少消息")?;
    ensure!(prompt.chars().count() <= 4000, "远程消息最多 4000 个字符");
    let key = body["client_request_id"].as_str().context("请求编号无效")?;
    uuid::Uuid::parse_str(key)?;
    let request: RunRequest = serde_json::from_value(json!({
        "thread_id":thread,"workspace_id":project,"prompt":prompt,"client_request_id":key,
        "permission_mode":"read-only","isolation":existing.as_ref().and_then(|t|t["isolation"].as_str()).unwrap_or("shared")
    }))?;
    request.validate()?;
    let fingerprint = sha(&serde_json::to_vec(&json!([
        "manual-v1",
        link.id(),
        request
    ]))?);
    if let Some(saved) = app.store.entity("run_request", key)? {
        ensure!(saved["fingerprint"] == fingerprint, "请求编号已被使用");
        return Ok(json!({"run_id":saved["run_id"]}));
    }
    ensure!(
        existing.is_none() || selected.as_ref().is_some_and(|s| s["pair_id"] == link.id()),
        "设备选择已改变，请重新选择"
    );
    ensure!(
        app.store
            .entity("project", project)?
            .is_some_and(|p| p["closed"] != true),
        "项目不可用"
    );
    // A stale lease must not admit a message. Ping contains no prompt.
    let ping = tokio::select! {
        _=link.cancel.cancelled()=>anyhow::bail!("设备授权已失效"),
        r=tokio::time::timeout(Duration::from_secs(5), link.wire.ask(json!({"action":"ping"})))=>r.ok().and_then(Result::ok)
    };
    ensure!(
        ping.is_some_and(|p| p["target"] == body["target"]),
        "设备离线或授权已变更，消息未发送"
    );
    let mut record=existing.unwrap_or_else(||json!({"id":thread,"created_at":now(),"workspace_id":project,"pending_title":true,"pinned":false,"archived":false,"isolation":"shared"}));
    if record["pending_title"] == true {
        record["title"] = json!(prompt.chars().take(40).collect::<String>());
        record["pending_title"] = json!(false);
    }
    record["updated_at"] = json!(now());
    app.store.put("nexus_destination", thread, binding)?;
    app.store.put("thread", thread, record)?;
    let rid = app
        .store
        .create_run_idempotent(&request, None, Some(&fingerprint))?;
    let task = sha(format!("{}:{rid}:{key}", link.wire.channel).as_bytes());
    let cancel = CancellationToken::new();
    service
        .pending
        .lock()
        .await
        .insert(rid.clone(), cancel.clone());
    let result = json!({"run_id":rid});
    let app = app.clone();
    app.runtime
        .events
        .publish_domain("runs_changed", Some(&rid));
    app.runtime.events.publish_domain("threads_changed", None);
    tokio::spawn(async move {
        let thread = &request.thread_id;
        let label = link.label();
        let exchange = async {
            app.store.put(
                "nexus_outbox",
                &rid,
                json!({"thread_id":thread,"task_id":task,"pair_id":link.id(),"at":now()}),
            )?;
            exchange(&app, &link, &rid, &task, &request.prompt).await
        };
        let (status, answer) = tokio::select! {
            _=cancel.cancelled()=>("cancelled","已停止等待，远端任务可能仍在运行。".to_string()),
            _=link.cancel.cancelled()=>("interrupted","连接已中断，请在接单电脑查看原任务，避免重复发送。".into()),
            r=tokio::time::timeout(Duration::from_secs(3600),exchange)=>match r{
                Ok(Ok(text))=>("completed",text),
                Ok(Err(e))=>("failed",e.to_string()),
                Err(_)=>("interrupted","等待超时，请在接单电脑查看原任务。".into())
            }
        };
        let text = format!("【{}】\n\n{answer}", label);
        if let Ok(done) = app
            .store
            .finalize(&rid, status, &text, json!({"thread_id":thread}))
        {
            app.runtime.events.publish_run_event(&rid, done);
        }
        app.nexus_tasks.pending.lock().await.remove(&rid);
        app.runtime.events.close_run(&rid);
        app.runtime
            .events
            .publish_domain("runs_changed", Some(&rid));
    });
    Ok(result)
}

async fn exchange(
    app: &Workbench,
    link: &Link,
    rid: &str,
    task: &str,
    prompt: &str,
) -> Result<String> {
    let mut submit = Some(json!({"action":"submit","task_id":task,"prompt":prompt}));
    let mut answer = String::new();
    let mut offset = 0u64;
    let mut previous = String::new();
    let mut failures = 0;
    loop {
        // Consume the only submission before I/O. Even a lost acknowledgement leads only to status queries.
        let action = submit
            .take()
            .unwrap_or_else(|| json!({"action":"status","task_id":task,"offset":offset}));
        let reply = link.wire.ask(action).await.ok();
        let status = reply
            .as_ref()
            .and_then(|r| r["status"].as_str())
            .unwrap_or("unknown");
        let message = match status {
            "completed" => {
                let r = reply.as_ref().unwrap();
                let page = r["answer"].as_str().context("接单电脑未返回答复")?;
                ensure!(
                    page.chars().count() <= 1000 && answer.len() + page.len() <= 16_000_000,
                    "远端答复过长"
                );
                answer.push_str(page);
                let Some(next) = r["next_offset"].as_u64() else {
                    return Ok(answer);
                };
                ensure!(
                    next == offset + 1000 && page.chars().count() == 1000,
                    "远端答复分页异常"
                );
                offset = next;
                failures = 0;
                continue;
            }
            "running" => {
                failures = 0;
                match reply.as_ref().and_then(|r| r["round"].as_u64()) {
                    Some(n) if n > 0 => format!("远端执行中 · 第 {n} 轮"),
                    _ => "远端执行中".into(),
                }
            }
            "waiting" => {
                failures = 0;
                "请在接单电脑处理审批或提问".into()
            }
            "unknown" | "not_found" => {
                failures += 1;
                ensure!(
                    failures <= 6,
                    "未能确认执行结果，请在接单电脑核对，勿重复发送。"
                );
                "正在重新查询原任务…".into()
            }
            "busy" => anyhow::bail!("接单电脑正忙，本次未启动。"),
            "not_started" => anyhow::bail!("未启动，请检查接单电脑的模型配置和项目权限。"),
            _ => anyhow::bail!("远程任务未正常完成，请在接单电脑查看详情。"),
        };
        if message != previous {
            let event = app
                .store
                .event(rid, json!({"kind":"nexus_progress","message":message}))?;
            app.runtime.events.publish_run_event(rid, event);
            previous = message;
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn selection_survives_disconnect_and_cannot_fall_back() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().join("workspace");
        std::fs::create_dir(&root)?;
        let app = Workbench::open(tmp.path().join("data"), root)?;
        let thread = "manual-test";
        app.store.put(
            "thread",
            thread,
            json!({"id":thread,"workspace_id":"default"}),
        )?;
        let link = Link::new(Config {
            origin: "https://relay.test".into(),
            token: wire::new_secret(),
            secret: wire::new_secret(),
            grant: None,
            target: Target {
                device: "Office".into(),
                name: "Example".into(),
                permission: Permission::ReadOnly,
            },
        })?;
        *app.nexus_tasks.current.write().await = Some(link.clone());
        let mut body = json!({"thread_id":thread,"workspace_id":"default","pair_id":link.id()});
        let choice = handle(&app, "select", &body).await?;
        assert_eq!(choice["selected"]["pair_id"], link.id());
        assert!(handle(&app, "send", &body).await.is_err());
        assert!(handle(&app, "select", &body).await.is_err());
        body["target"] = json!(link.config.target);
        body["reviewed"] = json!(true);
        body["prompt"] = json!("task");
        body["client_request_id"] = json!(uuid::Uuid::new_v4().to_string());
        body["attachments"] = json!([{"id":"local"}]);
        assert!(handle(&app, "send", &body).await.is_err());
        clear(&app).await;
        let state = handle(&app, "devices", &body).await?;
        assert!(state["online"].is_null());
        assert_eq!(state["selected"]["pair_id"], link.id());
        body["attachments"] = json!([]);
        assert!(handle(&app, "send", &body).await.is_err());
        let request: RunRequest = serde_json::from_value(body.clone())?;
        assert!(
            app.start_run(request, None)
                .await
                .unwrap_err()
                .to_string()
                .contains("远程设备")
        );
        assert!(app.store.runs(Some(thread))?.is_empty());
        body["previous"] = json!(link.id());
        body["pair_id"] = Value::Null;
        assert!(handle(&app, "select", &body).await?["selected"].is_null());
        assert!(app.store.entity("nexus_destination", thread)?.is_none());
        Ok(())
    }
}
