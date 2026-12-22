use axum::{
    Json, Router,
    extract::{Query, State},
    http::{HeaderMap, Request, StatusCode},
    routing::{get, post},
};
use base64::{Engine as _, engine::general_purpose::STANDARD as B64_STD};
use nexus::Workbench;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};
use tokio::sync::Mutex;
use tower::ServiceExt;

#[derive(Default)]
struct FakeIlinkState {
    qr_polls: AtomicUsize,
    qr_statuses: Mutex<VecDeque<Value>>,
    inbound_batches: Mutex<VecDeque<Value>>,
    sent_messages: Mutex<Vec<Value>>,
    seen_verify_codes: Mutex<Vec<String>>,
    notify_starts: AtomicUsize,
    notify_stops: AtomicUsize,
    last_headers: Mutex<Vec<(String, String)>>,
}

async fn start_fake_ilink() -> (String, Arc<FakeIlinkState>) {
    let state = Arc::new(FakeIlinkState::default());

    let app = Router::new()
        .route(
            "/ilink/bot/get_bot_qrcode",
            post(|State(s): State<Arc<FakeIlinkState>>, headers: HeaderMap, Json(_body): Json<Value>| async move {
                capture_headers(&s, &headers).await;
                Json(json!({
                    "qrcode": "qr-token-001",
                    "qrcode_img_content": "https://liteapp.weixin.qq.com/q/test-nexus-qr-001"
                }))
            }),
        )
        .route(
            "/ilink/bot/get_qrcode_status",
            get(|State(s): State<Arc<FakeIlinkState>>, Query(q): Query<HashMap<String, String>>| async move {
                s.qr_polls.fetch_add(1, Ordering::SeqCst);
                if let Some(code) = q.get("verify_code") {
                    s.seen_verify_codes.lock().await.push(code.clone());
                }
                let next = s
                    .qr_statuses
                    .lock()
                    .await
                    .pop_front()
                    .unwrap_or_else(|| json!({"status": "wait"}));
                Json(next)
            }),
        )
        .route(
            "/ilink/bot/getupdates",
            post(|State(s): State<Arc<FakeIlinkState>>, headers: HeaderMap, Json(_body): Json<Value>| async move {
                capture_headers(&s, &headers).await;
                if let Some(batch) = s.inbound_batches.lock().await.pop_front() {
                    return Json(batch);
                }
                tokio::time::sleep(Duration::from_millis(200)).await;
                Json(json!({"ret": 0, "msgs": [], "get_updates_buf": "cursor-idle"}))
            }),
        )
        .route(
            "/ilink/bot/sendmessage",
            post(|State(s): State<Arc<FakeIlinkState>>, headers: HeaderMap, Json(body): Json<Value>| async move {
                capture_headers(&s, &headers).await;
                s.sent_messages.lock().await.push(body);
                Json(json!({"ret": 0, "message_id": 9876543210u64}))
            }),
        )
        .route(
            "/ilink/bot/msg/notifystart",
            post(|State(s): State<Arc<FakeIlinkState>>| async move {
                s.notify_starts.fetch_add(1, Ordering::SeqCst);
                Json(json!({"ret": 0}))
            }),
        )
        .route(
            "/ilink/bot/msg/notifystop",
            post(|State(s): State<Arc<FakeIlinkState>>| async move {
                s.notify_stops.fetch_add(1, Ordering::SeqCst);
                Json(json!({"ret": 0}))
            }),
        )
        .with_state(state.clone());

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), state)
}

async fn capture_headers(state: &FakeIlinkState, headers: &HeaderMap) {
    let mut list = Vec::new();
    for (k, v) in headers {
        if let Ok(s) = v.to_str() {
            list.push((k.as_str().to_ascii_lowercase(), s.to_string()));
        }
    }
    *state.last_headers.lock().await = list;
}

#[tokio::test]
async fn wechat_qr_login_verify_code_commands_and_disconnect_flow() -> anyhow::Result<()> {
    let (base_url, fake) = start_fake_ilink().await;

    let dir = tempfile::tempdir()?;
    let data = dir.path().join("data");
    let workspace = dir.path().join("workspace");
    let web = dir.path().join("web");
    std::fs::create_dir_all(&workspace)?;
    std::fs::create_dir_all(&web)?;
    let app = Workbench::open(data.clone(), workspace.clone())?;
    let router = nexus::api::router(app.clone(), web);

    // 1. Remote relay headers must be rejected.
    let forbidden = router
        .clone()
        .oneshot(
            Request::builder()
                .uri("/api/wechat-channel")
                .header("x-nexus-relay-ancestors", "relay-1")
                .body(axum::body::Body::empty())?,
        )
        .await?;
    assert_eq!(forbidden.status(), StatusCode::FORBIDDEN);

    // 2. Queue QR status transitions: need_verifycode -> confirmed.
    {
        let mut q = fake.qr_statuses.lock().await;
        q.push_back(json!({"status": "need_verifycode"}));
        q.push_back(json!({
            "status": "confirmed",
            "bot_token": "secret-bot-token-xyz",
            "ilink_bot_id": "bot-nexus-001",
            "baseurl": base_url,
            "ilink_user_id": "owner-wx-001"
        }));
    }

    // 3. Start login via settings API.
    let started = nexus::wechat::settings(
        app.clone(),
        json!({"action": "start_login", "base_url": base_url}),
    )
    .await?;
    assert_eq!(started["connected"], false);
    assert_eq!(
        started["login"]["qrcode_url"],
        "https://liteapp.weixin.qq.com/q/test-nexus-qr-001"
    );
    let session_id = started["login"]["session_id"]
        .as_str()
        .unwrap()
        .to_string();

    // Verify protocol headers on POST get_bot_qrcode.
    {
        let hdrs = fake.last_headers.lock().await;
        assert!(hdrs.iter().any(|(k, v)| k == "ilink-app-id" && v == "bot"));
        assert!(hdrs.iter().any(|(k, v)| k == "authorizationtype" && v == "ilink_bot_token"));
        let uin = hdrs
            .iter()
            .find(|(k, _)| k == "x-wechat-uin")
            .map(|(_, v)| v.clone())
            .expect("X-WECHAT-UIN header must be sent");
        let decoded = String::from_utf8(B64_STD.decode(uin)?)?;
        decoded.parse::<u32>()?;
    }

    // 4. Wait until poller enters need_verifycode, then submit verify code.
    for _ in 0..30 {
        let view = nexus::wechat::settings(app.clone(), json!({})).await?;
        if view["login"]["status"] == "need_verifycode" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    nexus::wechat::settings(
        app.clone(),
        json!({
            "action": "submit_verify_code",
            "session_id": session_id,
            "verify_code": "4829"
        }),
    )
    .await?;

    // 5. Wait until confirmed and connected.
    let mut connected_view = Value::Null;
    for _ in 0..40 {
        let view = nexus::wechat::settings(app.clone(), json!({})).await?;
        if view["connected"] == true {
            connected_view = view;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    assert_eq!(connected_view["connected"], true);
    assert_eq!(connected_view["account_id"], "bot-nexus-001");
    assert_eq!(connected_view["owner_user_id"], "owner-wx-001");
    // Ensure bot_token is never leaked in API view.
    assert!(!connected_view.to_string().contains("secret-bot-token-xyz"));
    assert_eq!(
        fake.seen_verify_codes.lock().await.as_slice(),
        &["4829".to_string()]
    );
    assert!(nexus::wechat::tool_available(&app));

    // Check file permissions (0600 on Unix).
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(data.join("wechat-channel.json"))?
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
    }

    // 6. FullAccess must be rejected by configure.
    let full_err = nexus::wechat::settings(
        app.clone(),
        json!({"action": "configure", "permission": "full-access"}),
    )
    .await;
    assert!(full_err.is_err());

    // 7. Queue inbound messages: one from unauthorized stranger (ignored) + one `/help` from owner.
    fake.inbound_batches.lock().await.push_back(json!({
        "ret": 0,
        "get_updates_buf": "cursor-1",
        "msgs": [
            {
                "message_id": 1001,
                "from_user_id": "stranger-wx-999",
                "message_type": 1,
                "context_token": "stranger-ctx",
                "item_list": [{"type": 1, "text_item": {"text": "/help"}}]
            },
            {
                "message_id": 1002,
                "from_user_id": "owner-wx-001",
                "message_type": 1,
                "context_token": "owner-ctx-fresh",
                "item_list": [{"type": 1, "text_item": {"text": "/help"}}]
            }
        ]
    }));

    // Wait for `/help` reply to be sent.
    for _ in 0..40 {
        if !fake.sent_messages.lock().await.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    {
        let sent = fake.sent_messages.lock().await;
        assert_eq!(sent.len(), 1, "only owner message should receive a reply");
        assert_eq!(sent[0]["msg"]["to_user_id"], "owner-wx-001");
        assert_eq!(sent[0]["msg"]["context_token"], "owner-ctx-fresh");
        assert_eq!(sent[0]["msg"]["message_type"], 2);
        assert_eq!(sent[0]["msg"]["message_state"], 2);
        let text = sent[0]["msg"]["item_list"][0]["text_item"]["text"]
            .as_str()
            .unwrap();
        assert!(text.contains("/new") && text.contains("/project"));
    }

    // 8. Test proactive `test_send` reuses persisted `context_token`.
    let test_view = nexus::wechat::settings(
        app.clone(),
        json!({"action": "test_send", "message": "主动推送测试"}),
    )
    .await?;
    assert_eq!(test_view["test_sent"], true);
    assert_eq!(test_view["has_context_token"], true);
    {
        let sent = fake.sent_messages.lock().await;
        assert_eq!(sent.len(), 2);
        assert_eq!(sent[1]["msg"]["context_token"], "owner-ctx-fresh");
        assert_eq!(
            sent[1]["msg"]["item_list"][0]["text_item"]["text"],
            "主动推送测试"
        );
    }

    // 9. Toggling `allow_agent_send` and `require_tool_approval` updates synchronous flags.
    nexus::wechat::settings(
        app.clone(),
        json!({"action": "configure", "allow_agent_send": false, "require_tool_approval": true}),
    )
    .await?;
    assert!(!nexus::wechat::tool_available(&app));
    assert!(nexus::wechat::requires_tool_approval(&app));

    // 10. Disconnect wipes config file, calls notifyStop, and disables tool.
    let disconnected =
        nexus::wechat::settings(app.clone(), json!({"action": "disconnect"})).await?;
    assert_eq!(disconnected["connected"], false);
    assert!(!data.join("wechat-channel.json").exists());
    assert!(!nexus::wechat::tool_available(&app));
    assert!(fake.notify_stops.load(Ordering::SeqCst) >= 1);

    nexus::wechat::shutdown(&app).await;
    Ok(())
}
