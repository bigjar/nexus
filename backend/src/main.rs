#![recursion_limit = "256"]

use anyhow::{Result, ensure};
use fs2::FileExt;
use std::path::PathBuf;

fn main() -> Result<()> {
    tokio::runtime::Builder::new_multi_thread()
        .thread_stack_size(8 * 1024 * 1024)
        .enable_all()
        .build()?
        .block_on(serve())
}
async fn serve() -> Result<()> {
    let mut data = PathBuf::from("nexus-data");
    let mut workspace = std::env::current_dir()?;
    let mut web = PathBuf::from("../web/dist");
    let mut port = 8001u16;
    let mut align_integrations = false;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--align-integrations" => align_integrations = true,
            "--data" => {
                data = PathBuf::from(
                    args.next()
                        .ok_or_else(|| anyhow::anyhow!("--data 缺少参数"))?,
                )
            }
            "--workspace" => {
                workspace = PathBuf::from(
                    args.next()
                        .ok_or_else(|| anyhow::anyhow!("--workspace 缺少参数"))?,
                )
            }
            "--web" => {
                web = PathBuf::from(
                    args.next()
                        .ok_or_else(|| anyhow::anyhow!("--web 缺少参数"))?,
                )
            }
            "--port" => {
                port = args
                    .next()
                    .ok_or_else(|| anyhow::anyhow!("--port 缺少参数"))?
                    .parse()?
            }
            "--help" => {
                println!(
                    "nexus [--data DIR] [--workspace DIR] [--web DIST] [--port 8001] [--align-integrations]"
                );
                return Ok(());
            }
            "--build-info" => {
                println!(
                    "{}",
                    serde_json::json!({"name":"nexus","version":env!("CARGO_PKG_VERSION"),"embedded":false,"app_server":cfg!(feature="app-server"),"external_codex_cli":true,"js_runtime":false,"node_repl":cfg!(target_os="macos"),"node_repl_worker_sha256":nexus::node_repl::worker_sha256(),"bundled_js_host":false,"engine":"external-app-server","desktop_host":true})
                );
                return Ok(());
            }
            _ => anyhow::bail!("未知参数 {arg}"),
        }
    }
    let desktop_token = std::env::var("WORKBENCH_DESKTOP_TOKEN").ok();
    ensure!(
        std::env::var_os("WORKBENCH_PUBLIC_ORIGIN").is_none() || desktop_token.is_some(),
        "公开HTTPS源必须同时配置私有 WORKBENCH_DESKTOP_TOKEN"
    );
    if let Some(token) = &desktop_token {
        ensure!(
            (32..=256).contains(&token.len()) && token.is_ascii(),
            "桌面凭据无效"
        );
    }
    nexus::enable_boot_stage_reporting();
    nexus::emit_boot_stage("lock");
    std::fs::create_dir_all(&data)?;
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(data.join("worker.lock"))?;
    ensure!(
        lock.try_lock_exclusive().is_ok(),
        "工作台已启动，请勿使用多个 worker"
    );
    let app = nexus::Workbench::open(data, workspace)?;
    if align_integrations {
        println!(
            "{}",
            nexus::runtime::reconcile_integrations(&app).await?
        );
        return Ok(());
    }
    init_tracing();
    tracing::info!(
        sqlite_ms = app.boot_timings.sqlite_ms,
        recovery_ms = app.boot_timings.recovery_ms,
        subsystems_ms = app.boot_timings.subsystems_ms,
        total_open_ms = app.boot_timings.total_open_ms,
        "workbench boot timings"
    );
    let desktop_mode = if let Some(token) = desktop_token {
        app.desktop_token
            .set(token)
            .map_err(|_| anyhow::anyhow!("桌面凭据重复初始化"))?;
        true
    } else {
        false
    };
    let (parent_closed_tx, parent_closed_rx) = tokio::sync::oneshot::channel();
    if desktop_mode {
        std::thread::spawn(move || {
            let _ = std::io::copy(&mut std::io::stdin().lock(), &mut std::io::sink());
            let _ = parent_closed_tx.send(());
        });
    }
    let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port)).await?;
    *app.runtime.address.lock().await = listener.local_addr()?.to_string();
    tokio::spawn(nexus::api::scheduler(app.clone()));
    if nexus::nexus_tasks::restore(&app).await.is_err() {
        tracing::warn!("跨电脑任务配对不可用，请重新配置");
    }
    if nexus::wechat::restore(&app).await.is_err() {
        tracing::warn!("微信 Bot 通道配置不可用，请重新绑定");
    }
    let queue_worker = tokio::spawn(nexus::messaging::worker(app.clone()));
    let memory_worker = tokio::spawn(nexus::memory_worker::worker(
        std::sync::Arc::downgrade(&app),
    ));
    nexus::computer_history::start_maintenance(&app)?;
    nexus::emit_boot_stage("listening");
    println!("Codex 工作台：http://{}", listener.local_addr()?);
    axum::serve(listener, nexus::api::router(app.clone(), web))
        .with_graceful_shutdown(async move {
            tokio::select! {
                _=tokio::signal::ctrl_c()=>{},
                _=async {if desktop_mode {let _=parent_closed_rx.await;}else{std::future::pending::<()>().await;}}=>{},
            }
            nexus::nexus_tasks::shutdown(&app).await;
            nexus::wechat::shutdown(&app).await;
            while let Err(error)=app.computer_history.shutdown(&app).await {eprintln!("本地历史后台停止尚未确认：{error}");tokio::time::sleep(std::time::Duration::from_secs(1)).await;}
            queue_worker.abort();
            while let Err(error)=app.memory_worker.shutdown().await {eprintln!("记忆后台停止失败，保留进程并重试：{error}");tokio::time::sleep(std::time::Duration::from_secs(1)).await;}
            memory_worker.abort();
            let runs: Vec<_> = app.runtime.active.lock().await.values().cloned().collect();
            for ctx in &runs {
                ctx.cancel.cancel();
            }
            for job in app.runtime.jobs.lock().await.values() {
                job.cancel.cancel();
            }
            for _ in 0..100 {
                if app.runtime.active.lock().await.is_empty() {
                    break;
                }
                tokio::time::sleep(std::time::Duration::from_millis(50)).await;
            }
            app.browser.shutdown().await;
            app.runtime.js.shutdown().await;
            app.runtime.node_repl.shutdown().await;
            nexus::model_capabilities::shutdown(&app).await;
            nexus::composer_predictions::shutdown(&app).await;
            nexus::mcp_apps::shutdown_devices(&app).await;
            while let Err(error)=nexus::artifacts::latex::shutdown(&app).await {eprintln!("本地产物任务尚未收束，保留进程并重试：{error}");tokio::time::sleep(std::time::Duration::from_secs(1)).await;}
            nexus::remote_hosts::shutdown(&app).await;
            app.computer.shutdown().await;
            app.terminals.shutdown().await;
        })
        .await?;
    drop(lock);
    Ok(())
}

fn init_tracing() {
    use tracing_subscriber::{EnvFilter, fmt};
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| {
        EnvFilter::new(
            "codex_workbench=info,nexus_store=info,nexus_events=info,warn",
        )
    });
    let _ = fmt()
        .with_env_filter(filter)
        .with_writer(std::io::stderr)
        .with_target(true)
        .compact()
        .try_init();
}
