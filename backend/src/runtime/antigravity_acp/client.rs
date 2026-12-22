//! JSON-RPC 2.0 over stdio transport for `agy acp`.
//!
//! Unlike the short-lived RPC timeout used by control-plane calls, `session/prompt`
//! can run for minutes while streaming `session/update` notifications and interactive
//! `session/request_permission` server requests concurrently.

use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};
use std::fmt;
use std::sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
};
use std::time::Duration;
use tokio::{
    io::{AsyncBufRead, AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::Child,
    sync::{Mutex, mpsc, oneshot},
};

const MAX_FRAME_BYTES: usize = 32_000_000;
const STDERR_RING_LIMIT: usize = 40;

#[derive(Debug, Clone)]
pub(crate) struct AcpRpcError {
    pub code: i64,
    pub message: String,
}

impl fmt::Display for AcpRpcError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "ACP 错误（{}）：{}", self.code, self.message)
    }
}

impl std::error::Error for AcpRpcError {}

fn id_key(id: &Value) -> Option<String> {
    if let Some(s) = id.as_str() {
        Some(format!("s:{s}"))
    } else if let Some(n) = id.as_i64() {
        Some(format!("i:{n}"))
    } else if let Some(n) = id.as_u64() {
        Some(format!("i:{n}"))
    } else {
        None
    }
}

pub(crate) async fn read_json_line(
    reader: &mut (impl AsyncBufRead + Unpin),
) -> Result<Option<Value>> {
    loop {
        let mut bytes: Vec<u8> = Vec::new();
        loop {
            let chunk = reader.fill_buf().await?;
            if chunk.is_empty() {
                if bytes.iter().all(|b| b.is_ascii_whitespace()) {
                    return Ok(None);
                }
                return Ok(Some(serde_json::from_slice(&bytes)?));
            }
            let end = chunk.iter().position(|b| *b == b'\n');
            let count = end.map_or(chunk.len(), |n| n + 1);
            ensure!(
                bytes.len() + count <= MAX_FRAME_BYTES,
                "agy acp 输出帧超限"
            );
            bytes.extend_from_slice(&chunk[..count]);
            reader.consume(count);
            if end.is_some() {
                break;
            }
        }
        if bytes.iter().all(|b| b.is_ascii_whitespace()) {
            continue;
        }
        return Ok(Some(serde_json::from_slice(&bytes)?));
    }
}

type Reply = oneshot::Sender<Result<Value>>;
type WriteMsg = (Option<Vec<u8>>, oneshot::Sender<Result<()>>);

pub(crate) struct AcpRpc {
    writer: Mutex<Option<mpsc::Sender<WriteMsg>>>,
    pending: Mutex<HashMap<String, Reply>>,
    sequence: AtomicU64,
    stderr_lines: Arc<Mutex<VecDeque<String>>>,
}

impl AcpRpc {
    pub(crate) fn new(mut child: Child) -> Result<(Arc<Self>, Child, mpsc::Receiver<Value>)> {
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| anyhow::anyhow!("agy acp stdin 缺失"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| anyhow::anyhow!("agy acp stdout 缺失"))?;
        let stderr = child.stderr.take();

        let stderr_lines = Arc::new(Mutex::new(VecDeque::with_capacity(STDERR_RING_LIMIT)));
        if let Some(stderr) = stderr {
            let ring = stderr_lines.clone();
            tokio::spawn(async move {
                let mut lines = BufReader::new(stderr).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let trimmed = line.trim();
                    if trimmed.is_empty() {
                        continue;
                    }
                    let mut guard = ring.lock().await;
                    if guard.len() >= STDERR_RING_LIMIT {
                        guard.pop_front();
                    }
                    guard.push_back(trimmed.to_string());
                }
            });
        }

        let (write_tx, mut write_rx) = mpsc::channel::<WriteMsg>(32);
        tokio::spawn(async move {
            while let Some((bytes, ack)) = write_rx.recv().await {
                let stop = bytes.is_none();
                let result = async {
                    if let Some(bytes) = bytes {
                        stdin.write_all(&bytes).await?;
                        stdin.flush().await?;
                    } else {
                        stdin.shutdown().await?;
                    }
                    Ok::<_, anyhow::Error>(())
                }
                .await;
                let failed = result.is_err();
                let _ = ack.send(result);
                if stop || failed {
                    break;
                }
            }
        });

        let rpc = Arc::new(Self {
            writer: Mutex::new(Some(write_tx)),
            pending: Mutex::new(HashMap::new()),
            sequence: AtomicU64::new(1),
            stderr_lines,
        });

        let (tx, rx) = mpsc::channel(256);
        let connection = rpc.clone();
        tokio::spawn(async move {
            let mut reader = BufReader::new(stdout);
            let result = async {
                while let Some(value) = read_json_line(&mut reader).await? {
                    if value.get("method").is_some() {
                        // Incoming notification or server->client JSON-RPC request.
                        if tx.send(value).await.is_err() {
                            break;
                        }
                    } else if let Some(key) = value.get("id").and_then(id_key) {
                        if let Some(reply) = connection.pending.lock().await.remove(&key) {
                            let res = if let Some(err_obj) = value.get("error")
                                && !err_obj.is_null()
                            {
                                let code = err_obj["code"].as_i64().unwrap_or(-32000);
                                let message = err_obj["message"]
                                    .as_str()
                                    .unwrap_or("未知 ACP 错误")
                                    .to_string();
                                Err(anyhow::Error::new(AcpRpcError { code, message }))
                            } else {
                                Ok(value.get("result").cloned().unwrap_or(Value::Null))
                            };
                            let _ = reply.send(res);
                        }
                    }
                }
                Ok::<_, anyhow::Error>(())
            }
            .await;

            for (_, reply) in connection.pending.lock().await.drain() {
                let _ = reply.send(Err(anyhow::anyhow!("agy acp 连接已结束")));
            }
            let _ = tx
                .send(json!({
                    "method": "workbench/acpTransportClosed",
                    "params": {
                        "error": result
                            .err()
                            .map(|e| e.to_string())
                            .unwrap_or_else(|| "agy acp 进程已退出".into())
                    }
                }))
                .await;
        });

        Ok((rpc, child, rx))
    }

    pub(crate) async fn recent_stderr(&self) -> String {
        let guard = self.stderr_lines.lock().await;
        guard.iter().cloned().collect::<Vec<_>>().join("\n")
    }

    async fn send_raw(&self, value: Value) -> Result<()> {
        let mut bytes = serde_json::to_vec(&value)?;
        bytes.push(b'\n');
        ensure!(bytes.len() <= MAX_FRAME_BYTES, "agy acp 输入帧超限");
        let writer = self
            .writer
            .lock()
            .await
            .clone()
            .ok_or_else(|| anyhow::anyhow!("agy acp 连接已关闭"))?;
        let (tx, rx) = oneshot::channel();
        tokio::time::timeout(Duration::from_secs(10), async {
            writer
                .send((Some(bytes), tx))
                .await
                .map_err(|_| anyhow::anyhow!("agy acp 写入通道已关闭"))?;
            rx.await
                .map_err(|_| anyhow::anyhow!("agy acp 写入未确认"))?
        })
        .await
        .map_err(|_| anyhow::anyhow!("agy acp 写入超时"))?
    }

    pub(crate) async fn call(
        &self,
        method: &str,
        params: Value,
        timeout: Option<Duration>,
    ) -> Result<Value> {
        let seq = self.sequence.fetch_add(1, Ordering::Relaxed);
        let id_val = json!(seq);
        let key = format!("i:{seq}");
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(key.clone(), tx);
        if let Err(err) = self
            .send_raw(json!({
                "jsonrpc": "2.0",
                "id": id_val,
                "method": method,
                "params": params,
            }))
            .await
        {
            self.pending.lock().await.remove(&key);
            return Err(err);
        }
        let outcome = match timeout {
            Some(limit) => match tokio::time::timeout(limit, rx).await {
                Ok(res) => res,
                Err(_) => {
                    self.pending.lock().await.remove(&key);
                    anyhow::bail!("agy acp 请求 `{method}` 超时");
                }
            },
            None => rx.await,
        };
        self.pending.lock().await.remove(&key);
        outcome.map_err(|_| anyhow::anyhow!("agy acp 请求 `{method}` 通道中断"))?
    }

    pub(crate) async fn notify(&self, method: &str, params: Value) -> Result<()> {
        self.send_raw(json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        }))
        .await
    }

    pub(crate) async fn respond(&self, id: Value, result: Value) -> Result<()> {
        self.send_raw(json!({
            "jsonrpc": "2.0",
            "id": id,
            "result": result,
        }))
        .await
    }

    pub(crate) async fn respond_error(&self, id: Value, code: i64, message: &str) -> Result<()> {
        self.send_raw(json!({
            "jsonrpc": "2.0",
            "id": id,
            "error": {
                "code": code,
                "message": message,
            },
        }))
        .await
    }

    pub(crate) async fn close(&self) {
        let writer = self.writer.lock().await.take();
        if let Some(writer) = writer {
            let (tx, rx) = oneshot::channel();
            let _ = tokio::time::timeout(Duration::from_secs(2), async {
                if writer.send((None, tx)).await.is_ok() {
                    let _ = rx.await;
                }
            })
            .await;
        }
    }
}
