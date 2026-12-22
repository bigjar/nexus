//! Unified upstream request helper for auxiliary Workbench model calls.
//!
//! Bridges standard OpenAI-compatible HTTP endpoints (API Key / custom gateways)
//! and Codex native OpenAI authentication (`chatgpt.com/backend-api/codex/responses`
//! SSE contract with singleflight 401 token refresh, or `api.openai.com/v1/responses`
//! when the native auth source holds an OpenAI API key).

use crate::Workbench;
use crate::config::{ModelSettings, OpenAiAuthSource};
use crate::openai_auth::ResolvedOpenAiAuth;
use anyhow::{Result, ensure};
use futures::StreamExt;
use serde_json::{Value, json};
use std::time::Duration;
use tokio_util::sync::CancellationToken;

#[derive(Clone, Debug)]
pub struct ResponsesResult {
    pub text: String,
    pub response: Value,
    pub usage: Value,
    pub status: reqwest::StatusCode,
    pub raw_sse: Option<Vec<u8>>,
}

/// Normalize a Responses API request body so it satisfies the ChatGPT Codex backend contract:
/// - `store = false`
/// - `stream = true`
/// - `instructions` present (empty string fallback)
/// - `input` normalized to a message item array if provided as a bare string
/// - `max_output_tokens` stripped (rejected by `chatgpt.com/backend-api/codex/responses`)
pub fn normalize_chatgpt_codex_payload(mut payload: Value) -> Value {
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("store".into(), json!(false));
        obj.insert("stream".into(), json!(true));
        obj.remove("max_output_tokens");
        obj.remove("max_tokens");
        obj.remove("max_completion_tokens");
        if !obj.get("instructions").is_some_and(Value::is_string) {
            obj.insert("instructions".into(), json!(""));
        }
        if let Some(text) = obj.get("input").and_then(Value::as_str).map(str::to_owned) {
            obj.insert(
                "input".into(),
                json!([{
                    "type": "message",
                    "role": "user",
                    "content": [{"type": "input_text", "text": text}]
                }]),
            );
        }
    }
    payload
}

/// Parse an OpenAI Responses SSE byte stream into extracted output text, the final
/// `response.completed` (or `response.incomplete`) object, and usage summary.
pub fn parse_responses_sse(bytes: &[u8]) -> Result<(String, Value, Value)> {
    let raw = String::from_utf8_lossy(bytes);
    let mut delta_text = String::new();
    let mut final_response = Value::Null;
    let mut error_message: Option<String> = None;

    for block in raw.split("\n\n") {
        let mut data_lines = Vec::new();
        for line in block.lines() {
            let line = line.trim_end_matches('\r');
            if let Some(rest) = line.strip_prefix("data:") {
                data_lines.push(rest.trim_start());
            }
        }
        if data_lines.is_empty() {
            continue;
        }
        let joined = data_lines.join("\n");
        if joined.trim() == "[DONE]" {
            continue;
        }
        let Ok(event) = serde_json::from_str::<Value>(&joined) else {
            continue;
        };
        match event["type"].as_str().unwrap_or("") {
            "response.output_text.delta" => {
                if let Some(delta) = event["delta"].as_str() {
                    delta_text.push_str(delta);
                }
            }
            "response.completed" | "response.incomplete" | "response.failed" => {
                if event["response"].is_object() {
                    final_response = event["response"].clone();
                } else {
                    final_response = event.clone();
                }
                if event["type"] == "response.failed" {
                    error_message = final_response["error"]["message"]
                        .as_str()
                        .map(str::to_owned)
                        .or_else(|| Some("OpenAI 模型请求失败".into()));
                }
            }
            "error" => {
                error_message = event["error"]["message"]
                    .as_str()
                    .or_else(|| event["message"].as_str())
                    .map(str::to_owned)
                    .or_else(|| Some("OpenAI 模型流返回错误".into()));
            }
            _ => {}
        }
    }

    if let Some(msg) = error_message {
        anyhow::bail!("{msg}");
    }

    let extracted = if !delta_text.is_empty() {
        delta_text
    } else {
        extract_responses_text(&final_response)
    };
    let usage = final_response
        .get("usage")
        .cloned()
        .unwrap_or(Value::Null);
    Ok((extracted, final_response, usage))
}

pub fn extract_responses_text(response: &Value) -> String {
    response["output"]
        .as_array()
        .into_iter()
        .flatten()
        .flat_map(|item| item["content"].as_array().into_iter().flatten())
        .filter_map(|part| part["text"].as_str())
        .collect::<Vec<_>>()
        .join("")
}

async fn send_native_with_refresh(
    app: &Workbench,
    source: OpenAiAuthSource,
    payload: &Value,
    timeout: Duration,
    cancel: Option<&CancellationToken>,
) -> Result<(reqwest::Response, ResolvedOpenAiAuth)> {
    let client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(timeout)
        .build()?;

    let mut auth = app.openai_auth.resolve_auth(source).await?;
    let mut attempt = 0u8;
    loop {
        let url = auth.responses_endpoint(
            app.openai_auth.chatgpt_codex_base_url(),
            app.openai_auth.openai_api_base_url(),
        );
        let body = if auth.is_chatgpt_oauth() {
            normalize_chatgpt_codex_payload(payload.clone())
        } else {
            payload.clone()
        };
        let mut req = auth.apply_reqwest_headers(client.post(&url).json(&body));
        if body["stream"] == true {
            req = req.header(reqwest::header::ACCEPT, "text/event-stream");
        }
        let response = if let Some(token) = cancel {
            tokio::select! {
                _ = token.cancelled() => anyhow::bail!("模型请求已取消"),
                res = req.send() => res?,
            }
        } else {
            req.send().await?
        };

        if response.status() == reqwest::StatusCode::UNAUTHORIZED
            && auth.is_chatgpt_oauth()
            && attempt == 0
        {
            attempt = 1;
            auth = app
                .openai_auth
                .refresh_if_unauthorized(source, auth.bearer_token())
                .await?;
            continue;
        }
        return Ok((response, auth));
    }
}

/// Sends a streaming Responses API request through OpenAI native auth and returns
/// the raw `reqwest::Response` (used by `memory_worker` to forward SSE back to `codex_core`).
pub async fn send_native_stream(
    app: &Workbench,
    source: OpenAiAuthSource,
    mut payload: Value,
    timeout: Duration,
    cancel: Option<&CancellationToken>,
) -> Result<reqwest::Response> {
    if let Some(obj) = payload.as_object_mut() {
        obj.insert("stream".into(), json!(true));
    }
    let (response, _) = send_native_with_refresh(app, source, &payload, timeout, cancel).await?;
    Ok(response)
}

/// Sends a Responses API request through OpenAI native auth and collects the complete
/// text, final response JSON, and usage (transparently aggregating SSE for ChatGPT OAuth).
pub async fn send_native_responses(
    app: &Workbench,
    model: &ModelSettings,
    payload: Value,
    max_bytes: usize,
    timeout: Duration,
    cancel: Option<&CancellationToken>,
) -> Result<ResponsesResult> {
    ensure!(model.is_openai_native(), "当前模型未启用 OpenAI 原生账号模式");
    let source = model.effective_openai_auth_source();
    let (response, _auth) =
        send_native_with_refresh(app, source, &payload, timeout, cancel).await?;
    let status = response.status();
    let is_sse = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| {
            v.split(';')
                .next()
                .is_some_and(|part| part.trim().eq_ignore_ascii_case("text/event-stream"))
        });

    let mut bytes = Vec::new();
    let mut stream = response.bytes_stream();
    while let Some(chunk) = if let Some(token) = cancel {
        tokio::select! {
            _ = token.cancelled() => anyhow::bail!("模型请求已取消"),
            next = stream.next() => next,
        }
    } else {
        stream.next().await
    } {
        let chunk = chunk?;
        ensure!(
            bytes.len().saturating_add(chunk.len()) <= max_bytes,
            "OpenAI 响应体积超出上限"
        );
        bytes.extend_from_slice(&chunk);
    }

    if !status.is_success() {
        let parsed = serde_json::from_slice::<Value>(&bytes).unwrap_or(Value::Null);
        return Ok(ResponsesResult {
            text: String::new(),
            response: parsed,
            usage: Value::Null,
            status,
            raw_sse: None,
        });
    }

    if is_sse {
        let (text, final_response, usage) = parse_responses_sse(&bytes)?;
        Ok(ResponsesResult {
            text,
            response: final_response,
            usage,
            status,
            raw_sse: Some(bytes),
        })
    } else {
        let value: Value = serde_json::from_slice(&bytes)?;
        let text = extract_responses_text(&value);
        let usage = value.get("usage").cloned().unwrap_or(Value::Null);
        Ok(ResponsesResult {
            text,
            response: value,
            usage,
            status,
            raw_sse: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_chatgpt_codex_payload_contract() {
        let input = json!({
            "model": "gpt-5.4",
            "input": "hello",
            "stream": false,
            "max_output_tokens": 512
        });
        let normalized = normalize_chatgpt_codex_payload(input);
        assert_eq!(normalized["store"], false);
        assert_eq!(normalized["stream"], true);
        assert_eq!(normalized["instructions"], "");
        assert!(normalized.get("max_output_tokens").is_none());
        assert_eq!(normalized["input"][0]["type"], "message");
        assert_eq!(normalized["input"][0]["content"][0]["text"], "hello");
    }

    #[test]
    fn parses_sse_deltas_and_completed_usage() -> Result<()> {
        let sse = concat!(
            "event: response.output_text.delta\n",
            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"Hel\"}\n\n",
            "event: response.output_text.delta\n",
            "data: {\"type\":\"response.output_text.delta\",\"delta\":\"lo!\"}\n\n",
            "event: response.completed\n",
            "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"output\":[{\"type\":\"message\",\"content\":[{\"type\":\"output_text\",\"text\":\"Hello!\"}]}],\"usage\":{\"input_tokens\":12,\"output_tokens\":4,\"total_tokens\":16}}}\n\n",
            "data: [DONE]\n\n"
        );
        let (text, response, usage) = parse_responses_sse(sse.as_bytes())?;
        assert_eq!(text, "Hello!");
        assert_eq!(response["status"], "completed");
        assert_eq!(usage["input_tokens"], 12);
        assert_eq!(usage["output_tokens"], 4);
        Ok(())
    }
}
