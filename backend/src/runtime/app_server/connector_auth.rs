//! OAuth is explicit and isolated from the user's CLI credential namespace.
use super::{native_plugins::private_home, sessions::Connection};
use crate::Workbench;
use anyhow::{Result, ensure};
use nexus_compat::app_server_protocol::*;
use serde_json::{Value, json};
use std::time::Duration;
fn save_record(store: &crate::store::Store, id: &str, record: Value) -> Result<()> {
    let mut changes = vec![("connector_oauth".into(), id.into(), record.clone())];
    if let Some(operation) = record["operation_id"].as_str() {
        changes.push(("integration_operation".into(), operation.into(), record));
    }
    store.put_entities(&changes)
}

pub(crate) async fn start(app: &Workbench, id: &str) -> Result<Value> {
    let _gate = app.configuration_gate.acquire().await?;
    let mut captured = app
        .store
        .entity("connector", id)?
        .ok_or_else(|| anyhow::anyhow!("连接不存在"))?;
    ensure!(
        captured["auth_mode"] == "oauth" && captured["transport"] != "stdio",
        "请先保存 HTTP OAuth 配置"
    );
    crate::integrations::validate_service(captured["url"].as_str().unwrap_or(""))?;
    if let Some(previous) = app.store.entity("connector_oauth", id)? {
        ensure!(
            !matches!(
                previous["status"].as_str(),
                Some("starting" | "waiting" | "clearing" | "unknown")
            ),
            "授权结果未确认；请先核对或明确清除本机授权记录"
        );
    }
    let operation = crate::types::id("oauth");
    let mut record = json!({"id":id,"connector_id":id,"action":"oauth-login","url":captured["url"],"operation_id":operation,"status":"starting","created_at":crate::types::now()});
    captured["connected"] = json!(false);
    captured["revision"] = json!(crate::types::id("revision"));
    record["connector_revision"] = captured["revision"].clone();
    app.store.put_entities(&[
        ("connector".into(), id.into(), captured.clone()),
        ("connector_oauth".into(), id.into(), record.clone()),
        (
            "integration_operation".into(),
            operation.clone(),
            record.clone(),
        ),
    ])?;
    let prepared = async {
        let home = private_home(app, &format!("oauth-{id}"))?;
        let connection = Connection::open(app, &home, None).await?;
        Ok::<_, anyhow::Error>((home, connection))
    }
    .await;
    let (home, mut connection) = match prepared {
        Ok(value) => value,
        Err(error) => {
            record["status"] = json!("unknown");
            save_record(&app.store, id, record)?;
            return Err(error);
        }
    };
    let result = async {
        let _: ConfigWriteResponse = connection
            .rpc
            .call(ClientRequest::ConfigValueWrite {
                request_id: RequestId::Integer(0),
                params: ConfigValueWriteParams {
                    key_path: "mcp_oauth_credentials_store".into(),
                    value: json!("file"),
                    merge_strategy: MergeStrategy::Replace,
                    file_path: Some(home.join("config.toml").to_string_lossy().into()),
                    expected_version: None,
                },
            })
            .await?;
        let _: ConfigWriteResponse = connection
            .rpc
            .call(ClientRequest::ConfigValueWrite {
                request_id: RequestId::Integer(0),
                params: ConfigValueWriteParams {
                    key_path: "mcp_servers.connector".into(),
                    value: json!({"url":captured["url"]}),
                    merge_strategy: MergeStrategy::Replace,
                    file_path: Some(home.join("config.toml").to_string_lossy().into()),
                    expected_version: None,
                },
            })
            .await?;
        let response: McpServerOauthLoginResponse = connection
            .rpc
            .call(ClientRequest::McpServerOauthLogin {
                request_id: RequestId::Integer(0),
                params: McpServerOauthLoginParams {
                    name: "connector".into(),
                    thread_id: None,
                    client_registration: Some(McpServerOauthClientRegistration::Auto),
                    scopes: None,
                    timeout_secs: Some(180),
                },
            })
            .await?;
        let url = url::Url::parse(&response.authorization_url)?;
        ensure!(
            (url.scheme() == "https"
                || url.scheme() == "http"
                    && matches!(url.host_str(), Some("127.0.0.1" | "localhost")))
                && url.username().is_empty()
                && url.password().is_none(),
            "授权地址不符合要求"
        );
        Ok::<_, anyhow::Error>(response)
    }
    .await;
    let response = match result {
        Ok(response) => response,
        Err(error) => {
            let _ = connection.close().await;
            record["status"] = json!("unknown");
            save_record(&app.store, id, record)?;
            return Err(error);
        }
    };
    record["status"] = json!("waiting");
    record["authorization_issued_at"] = json!(crate::types::now());
    record["authorization_url"] = json!(response.authorization_url);
    record["login_id"] = json!(response.login_id);
    save_record(&app.store, id, record.clone())?;
    let public = json!({"id":id,"connector_id":id,"connector_revision":record["connector_revision"],"authorization_url":response.authorization_url,"authorization_issued_at":record["authorization_issued_at"],"status":"waiting","operation_id":operation});
    let store = app.store.clone();
    let id = id.to_owned();
    tokio::spawn(async move {
        let result = tokio::time::timeout(Duration::from_secs(190), async {
            loop {
                ensure!(
                    store.entity("connector", &id)?.as_ref() == Some(&captured),
                    "连接配置或授权已变化"
                );
                ensure!(
                    store
                        .entity("connector_oauth", &id)?
                        .is_some_and(|now| now["operation_id"] == record["operation_id"]
                            && now["status"] == "waiting"),
                    "授权等待已取消"
                );
                let event = {
                    let mut events = connection
                        .notifications
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    events.pop()
                };
                if let Some(event) = event {
                    if event["method"] == "workbench/transportClosed" {
                        anyhow::bail!("授权连接中断");
                    }
                    if event["params"]["loginId"] == record["login_id"] {
                        ensure!(event["params"]["success"] == true, "授权未完成");
                        ensure!(
                            store.entity("connector", &id)?.as_ref() == Some(&captured),
                            "连接配置或授权已变化"
                        );
                        return Ok::<_, anyhow::Error>(());
                    }
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await;
        let closed = connection.close().await;
        record["status"] = json!(if matches!(result, Ok(Ok(()))) && closed.is_ok() {
            "authorized"
        } else {
            "unknown"
        });
        record
            .as_object_mut()
            .map(|object| object.remove("authorization_url"));
        if store
            .entity("connector_oauth", &id)
            .ok()
            .flatten()
            .is_some_and(|now| now["operation_id"] == record["operation_id"])
            && let Ok(Some(mut now)) = store.entity("connector_oauth", &id)
        {
            if now["status"] == "clearing" {
                now["stage"] = json!("stopped");
                let _ = save_record(&store, &id, now);
            } else {
                let _ = save_record(&store, &id, record);
            }
        }
    });
    Ok(public)
}

pub(crate) async fn credentials(app: &Workbench, connector: &Value, action: &str) -> Result<Value> {
    let id = connector["id"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("连接身份缺失"))?;
    let home = private_home(app, &format!("oauth-{id}"))?;
    let url = connector["url"].as_str().unwrap_or("");
    if action == "logout" {
        nexus_compat::mcp_client::delete_oauth_tokens_at(&home, "connector", url)?;
        return Ok(json!({"cleared": true}));
    }
    ensure!(action == "token", "不支持的凭据操作");
    let creds = nexus_compat::mcp_client::stored_oauth_credentials_at(&home, "connector", url)?
        .ok_or_else(|| anyhow::anyhow!("OAuth 凭据不可用或已过期，请重新授权"))?;
    let token = creds.token_response.access_token;
    ensure!(!token.is_empty(), "OAuth 没有访问令牌");
    Ok(json!({"token": token}))
}
pub(crate) async fn logout(app: &Workbench, id: &str) -> Result<Value> {
    let _gate = app.configuration_gate.acquire().await?;
    let connector = app
        .store
        .entity("connector", id)?
        .ok_or_else(|| anyhow::anyhow!("连接不存在"))?;
    let mut disconnected = connector.clone();
    disconnected["connected"] = json!(false);
    disconnected["revision"] = json!(crate::types::id("revision"));
    app.store.put("connector", id, disconnected)?;
    if let Some(mut operation) = app.store.entity("connector_oauth", id)?
        && matches!(operation["status"].as_str(), Some("waiting" | "clearing"))
    {
        operation["status"] = json!("clearing");
        app.store.put("connector_oauth", id, operation)?;
        tokio::time::timeout(Duration::from_secs(16), async {
            loop {
                if app
                    .store
                    .entity("connector_oauth", id)?
                    .is_some_and(|now| now["stage"] == "stopped")
                {
                    return Ok::<_, anyhow::Error>(());
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        })
        .await??;
    }
    let mut urls = std::collections::HashSet::new();
    if let Some(url) = connector["url"].as_str().filter(|url| !url.is_empty()) {
        urls.insert(url.to_owned());
    }
    for record in app.store.entities("integration_operation")? {
        if record["connector_id"] == id
            && let Some(url) = record["url"].as_str()
        {
            urls.insert(url.into());
        }
    }
    for url in &urls {
        let mut scoped = connector.clone();
        scoped["url"] = json!(url);
        credentials(app, &scoped, "logout").await?;
    }
    let operation = crate::types::id("oauth-clear");
    save_record(
        &app.store,
        id,
        json!({"id":id,"connector_id":id,"operation_id":operation,"action":"oauth-clear","status":"cleared","urls":urls,"created_at":crate::types::now()}),
    )?;
    Ok(json!({"connector_id":id,"cleared":true,"status":"cleared","operation_id":operation}))
}

fn relay_receipt(record: &Value) -> Value {
    json!({"id":record["id"],"connector_id":record["connector_id"],"operation_id":record["operation_id"],"connector_revision":record["connector_revision"],"status":record["status"],"query_digest":record["query_digest"],"claimed_at":record["claimed_at"],"finished_at":record["finished_at"],"no_replay":true})
}
pub(crate) fn status(app: &Workbench, id: &str) -> Result<Value> {
    let mut status = app
        .store
        .entity("connector_oauth", id)?
        .unwrap_or(json!({"status":"none"}));
    status["connector_id"] = json!(id);
    if let Some(operation) = status["operation_id"].as_str() {
        let key = crate::types::sha(json!([id, operation]).to_string().as_bytes());
        if let Some(record) = app.store.entity("connector_oauth_relay", &key)? {
            status["callback_relay"] = relay_receipt(&record);
            status
                .as_object_mut()
                .map(|value| value.remove("authorization_url"));
        }
    }
    Ok(status)
}
struct CallbackClaim {
    store: crate::store::Store,
    key: String,
    active: bool,
}
impl Drop for CallbackClaim {
    fn drop(&mut self) {
        if self.active
            && let Ok(Some(mut record)) = self.store.entity("connector_oauth_relay", &self.key)
            && record["status"] == "claimed"
        {
            record["status"] = json!("unknown");
            record["finished_at"] = json!(crate::types::now());
            let _ = self.store.put("connector_oauth_relay", &self.key, record);
        }
    }
}
/// A fixed connector-owned delivery endpoint, not a general localhost proxy.
/// A claim is durable before the only outbound GET; unknown calls are inspected,
/// never resent. Only digests are stored, never code/state/query request bodies.
pub(crate) async fn callback(app: &Workbench, id: &str, body: &Value) -> Result<Value> {
    ensure!(crate::types::valid_id(id), "OAuth连接标识无效");
    let operation = body["operation_id"]
        .as_str()
        .filter(|value| crate::types::valid_id(value))
        .ok_or_else(|| anyhow::anyhow!("OAuth操作标识无效"))?;
    let revision = body["connector_revision"]
        .as_str()
        .filter(|value| crate::types::valid_id(value))
        .ok_or_else(|| anyhow::anyhow!("OAuth连接修订无效"))?;
    let raw = body["query"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("OAuth回调查询缺失"))?;
    let digest = crate::oauth_callback::query_digest(raw)?;
    let key = crate::types::sha(json!([id, operation]).to_string().as_bytes());
    let gate = app.configuration_gate.acquire().await?;
    if let Some(record) = app.store.entity("connector_oauth_relay", &key)? {
        ensure!(
            record["query_digest"] == digest && record["connector_revision"] == revision,
            "OAuth回调已被其他内容认领，拒绝重复投递"
        );
        return Ok(relay_receipt(&record));
    }
    let connector = app
        .store
        .entity("connector", id)?
        .ok_or_else(|| anyhow::anyhow!("OAuth连接不存在"))?;
    let oauth = app
        .store
        .entity("connector_oauth", id)?
        .ok_or_else(|| anyhow::anyhow!("OAuth操作不存在"))?;
    ensure!(
        connector["auth_mode"] == "oauth"
            && connector["transport"] != "stdio"
            && connector["revision"] == revision
            && oauth["connector_revision"] == revision
            && oauth["operation_id"] == operation
            && oauth["status"] == "waiting",
        "OAuth操作或连接身份已变化，拒绝回调"
    );
    let issued = oauth["authorization_issued_at"]
        .as_str()
        .or_else(|| oauth["created_at"].as_str())
        .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
        .ok_or_else(|| anyhow::anyhow!("OAuth操作时效无效"))?;
    ensure!(
        (0..=180).contains(
            &chrono::Utc::now()
                .signed_duration_since(issued)
                .num_seconds()
        ),
        "OAuth回调已过期"
    );
    let authorization = oauth["authorization_url"]
        .as_str()
        .ok_or_else(|| anyhow::anyhow!("OAuth授权地址已失效"))?;
    let callback = crate::oauth_callback::Callback::from_authorization(authorization)?;
    ensure!(callback.query_digest(raw)? == digest, "OAuth回调指纹无效");
    let target = callback.with_query(raw)?;
    let client = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(3))
        .build()?;
    let mut record = json!({"id":key,"connector_id":id,"operation_id":operation,"connector_revision":revision,"status":"claimed","query_digest":digest,"authorization_digest":callback.authorization_digest,"redirect_digest":crate::types::sha(callback.target.as_str().as_bytes()),"claimed_at":crate::types::now()});
    app.store
        .put("connector_oauth_relay", &key, record.clone())?;
    let mut claim = CallbackClaim {
        store: app.store.clone(),
        key: key.clone(),
        active: true,
    };
    drop(gate);
    let response = tokio::time::timeout(
        Duration::from_secs(10),
        client.get(target).header("accept", "text/html").send(),
    )
    .await;
    // Do not format reqwest errors: they may contain the callback's secret query.
    record["status"] = json!(
        if matches!(response,Ok(Ok(ref response)) if response.status().is_success()) {
            "delivered"
        } else {
            "unknown"
        }
    );
    record["finished_at"] = json!(crate::types::now());
    app.store
        .put("connector_oauth_relay", &key, record.clone())?;
    claim.active = false;
    Ok(relay_receipt(&record))
}
