//! Built-in standalone Rust Agent Loop for NEXUS.
//!
//! Runs directly against any configured OpenAI-compatible Chat Completions endpoint,
//! Responses API endpoint, or OpenAI native auth (`chatgpt.com/backend-api/codex/responses` /
//! `api.openai.com/v1/responses`) with full streaming deltas, tool calling, approvals,
//! multi-turn history, attachments, and live steering — requiring ZERO external CLI (`codex` / `agy`).

use super::RunContext;
use anyhow::{Result, ensure};
use base64::Engine;
use futures::StreamExt;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;
use tokio::sync::mpsc;

const MAX_TOOL_ROUNDS: usize = 64;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(300);

#[derive(Default)]
struct PendingToolCall {
    id: String,
    name: String,
    arguments: String,
}

#[derive(Default)]
struct TurnOutput {
    text: String,
    reasoning: String,
    tool_calls: Vec<PendingToolCall>,
    input_tokens: u64,
    output_tokens: u64,
    total_tokens: u64,
}

pub(crate) async fn steer(
    ctx: &Arc<RunContext>,
    text: &str,
    attachments: &[crate::attachments::AttachmentRef],
) -> Result<bool> {
    let enriched = format_user_text_with_attachments(ctx, text, attachments)?;
    let guard = ctx.app.runtime.native_steers.lock().await;
    if let Some(tx) = guard.get(&ctx.rid) {
        return Ok(tx.send(enriched).is_ok());
    }
    Ok(false)
}

pub(crate) async fn run(ctx: Arc<RunContext>, feedback: Option<String>) -> Result<String> {
    ensure!(!ctx.cancel.is_cancelled(), "运行已取消");
    ensure!(
        ctx.model.configured(),
        "尚未配置模型，请先在右上角「模型设置」中填写模型地址与密钥"
    );

    let (steer_tx, mut steer_rx) = mpsc::unbounded_channel::<String>();
    ctx.app
        .runtime
        .native_steers
        .lock()
        .await
        .insert(ctx.rid.clone(), steer_tx);

    struct SteerCleanup {
        app: Arc<crate::Workbench>,
        rid: String,
    }
    impl Drop for SteerCleanup {
        fn drop(&mut self) {
            let app = self.app.clone();
            let rid = self.rid.clone();
            tokio::spawn(async move {
                app.runtime.native_steers.lock().await.remove(&rid);
            });
        }
    }
    let _cleanup = SteerCleanup {
        app: ctx.app.clone(),
        rid: ctx.rid.clone(),
    };

    ctx.emit(json!({
        "kind": "kernel_process_started",
        "engine": "nexus-native",
        "pid": std::process::id(),
    }))?;

    let system_prompt = crate::tools::instructions(&ctx).await?;
    let schemas = crate::tools::schemas(&ctx).await?;
    let chat_tools: Vec<Value> = schemas
        .iter()
        .map(|s| {
            json!({
                "type": "function",
                "function": {
                    "name": s["name"],
                    "description": s["description"],
                    "parameters": s["parameters"],
                }
            })
        })
        .collect();
    let responses_tools: Vec<Value> = schemas
        .iter()
        .map(|s| {
            json!({
                "type": "function",
                "name": s["name"],
                "description": s["description"],
                "parameters": s["parameters"],
            })
        })
        .collect();

    let mut messages = build_initial_messages(&ctx, &system_prompt, feedback.as_deref())?;
    let mut final_text = String::new();
    let use_responses = ctx.model.is_openai_native() || ctx.model.protocol == "responses";

    for round in 0..MAX_TOOL_ROUNDS {
        ensure!(!ctx.cancel.is_cancelled(), "任务已取消");
        if let Some(rem) = ctx.remaining_time()
            && rem.is_zero()
        {
            anyhow::bail!("已达到本轮运行时间上限");
        }

        // Drain any live follow-up steering messages before each model call.
        while let Ok(steered) = steer_rx.try_recv() {
            if !steered.trim().is_empty() {
                messages.push(json!({"role": "user", "content": steered}));
            }
        }

        let item_id = crate::types::id("msg");
        let turn_id = format!("{}-r{}", ctx.rid, round + 1);
        ctx.emit(json!({
            "kind": "status",
            "message": if round == 0 { "思考中…" } else { "继续推理中…" }
        }))?;

        let turn = if use_responses {
            call_responses_api(
                &ctx,
                &system_prompt,
                &messages,
                &responses_tools,
                &item_id,
                &turn_id,
            )
            .await?
        } else {
            call_chat_completions_api(&ctx, &messages, &chat_tools, &item_id, &turn_id).await?
        };

        if turn.total_tokens > 0 || turn.input_tokens > 0 || turn.output_tokens > 0 {
            let total = if turn.total_tokens > 0 {
                turn.total_tokens
            } else {
                turn.input_tokens.saturating_add(turn.output_tokens)
            };
            ctx.used_tokens
                .fetch_add(total, std::sync::atomic::Ordering::Relaxed);
            ctx.emit(json!({
                "kind": "model_usage",
                "input_tokens": turn.input_tokens,
                "output_tokens": turn.output_tokens,
                "total_tokens": total,
            }))?;
        }

        if !turn.text.is_empty() {
            ctx.emit(json!({
                "kind": "assistant_message_completed",
                "item_id": item_id,
                "turn_id": turn_id,
                "phase": if turn.tool_calls.is_empty() { "final_answer" } else { "commentary" },
                "text": turn.text,
            }))?;
            final_text = turn.text.clone();
        }

        if turn.tool_calls.is_empty() {
            // Check once more if a steering message arrived while the model was generating.
            let mut extra = Vec::new();
            while let Ok(steered) = steer_rx.try_recv() {
                if !steered.trim().is_empty() {
                    extra.push(steered);
                }
            }
            if extra.is_empty() {
                break;
            }
            if !turn.text.is_empty() {
                messages.push(json!({"role": "assistant", "content": turn.text}));
            }
            for msg in extra {
                messages.push(json!({"role": "user", "content": msg}));
            }
            continue;
        }

        // Record assistant message with tool calls in history.
        let mut assistant_msg = json!({
            "role": "assistant",
            "content": if turn.text.is_empty() { Value::Null } else { json!(turn.text) },
            "tool_calls": turn.tool_calls.iter().map(|tc| json!({
                "id": tc.id,
                "type": "function",
                "function": {
                    "name": tc.name,
                    "arguments": tc.arguments,
                }
            })).collect::<Vec<_>>()
        });
        if !turn.reasoning.is_empty() {
            assistant_msg["reasoning_content"] = json!(turn.reasoning);
        }
        messages.push(assistant_msg);

        // Execute each requested tool through Nexus's own host dispatch (with approvals, sandbox, receipts).
        for tc in turn.tool_calls {
            ensure!(!ctx.cancel.is_cancelled(), "任务已取消");
            let call_id = if tc.id.is_empty() {
                crate::types::id("call")
            } else {
                tc.id.clone()
            };
            let parsed_args: Value = if tc.arguments.trim().is_empty() {
                json!({})
            } else {
                serde_json::from_str(&tc.arguments).unwrap_or_else(|_| json!({"raw": tc.arguments}))
            };

            let tool_output = match crate::tools::dispatch(
                ctx.clone(),
                &tc.name,
                parsed_args,
                &call_id,
                None,
            )
            .await
            {
                Ok(val) => val,
                Err(err) => json!({
                    "ok": false,
                    "error": err.to_string(),
                }),
            };

            let serialized = serde_json::to_string(&tool_output)
                .unwrap_or_else(|_| "{\"ok\":false,\"error\":\"serialization failed\"}".into());
            let bounded = if serialized.len() > 120_000 {
                let mut truncated: String = serialized.chars().take(119_500).collect();
                truncated.push_str("\n…[truncated]");
                truncated
            } else {
                serialized
            };
            messages.push(json!({
                "role": "tool",
                "tool_call_id": call_id,
                "name": tc.name,
                "content": bounded,
            }));
        }
    }

    Ok(final_text)
}

fn format_user_text_with_attachments(
    ctx: &RunContext,
    text: &str,
    attachments: &[crate::attachments::AttachmentRef],
) -> Result<String> {
    if attachments.is_empty() {
        return Ok(text.to_owned());
    }
    let items = crate::attachments::for_run(
        &ctx.app,
        &ctx.request,
        attachments,
        ctx.model.supports_images,
    )?;
    let mut parts = vec![if text.trim().is_empty() {
        "请分析所附文件。".to_owned()
    } else {
        text.to_owned()
    }];
    for item in items {
        if item["kind"] != "image" {
            let name = item["name"].as_str().unwrap_or("attachment");
            if let Some(content) = item["text"].as_str() {
                parts.push(format!("\n[附件 {name}]\n{content}"));
            }
        }
    }
    Ok(parts.join("\n"))
}

fn build_user_content(
    ctx: &RunContext,
    text: &str,
    attachments: &[crate::attachments::AttachmentRef],
) -> Result<Value> {
    if attachments.is_empty() {
        return Ok(json!(text));
    }
    let items = crate::attachments::for_run(
        &ctx.app,
        &ctx.request,
        attachments,
        ctx.model.supports_images,
    )?;
    let mut has_image = false;
    let mut blocks = Vec::new();
    let prompt = if text.trim().is_empty() {
        "请分析所附文件。"
    } else {
        text
    };
    blocks.push(json!({"type": "text", "text": prompt}));
    for item in items {
        let name = item["name"].as_str().unwrap_or("attachment");
        if item["kind"] == "image" && ctx.model.supports_images {
            if let Some(data_url) = item["data_url"].as_str() {
                has_image = true;
                blocks.push(json!({
                    "type": "image_url",
                    "image_url": { "url": data_url }
                }));
            } else if let Some(b64) = item["bytes_base64"].as_str() {
                let mime = item["mime_type"].as_str().unwrap_or("image/png");
                has_image = true;
                blocks.push(json!({
                    "type": "image_url",
                    "image_url": { "url": format!("data:{mime};base64,{b64}") }
                }));
            } else if let Some(path) = item["path"].as_str()
                && let Ok(bytes) = std::fs::read(path)
            {
                let mime = item["mime_type"].as_str().unwrap_or("image/png");
                let b64 = base64::engine::general_purpose::STANDARD.encode(&bytes);
                has_image = true;
                blocks.push(json!({
                    "type": "image_url",
                    "image_url": { "url": format!("data:{mime};base64,{b64}") }
                }));
            }
        } else if let Some(content) = item["text"].as_str() {
            blocks.push(json!({
                "type": "text",
                "text": format!("[附件 {name}]\n{content}")
            }));
        }
    }
    if has_image {
        Ok(Value::Array(blocks))
    } else {
        let joined = blocks
            .iter()
            .filter_map(|b| b["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n\n");
        Ok(json!(joined))
    }
}

fn build_initial_messages(
    ctx: &RunContext,
    system_prompt: &str,
    feedback: Option<&str>,
) -> Result<Vec<Value>> {
    let mut messages = vec![json!({
        "role": "system",
        "content": system_prompt,
    })];

    // Replay recent completed runs in the same thread for multi-turn continuity.
    let mut prior_runs = ctx.app.store.runs(Some(&ctx.request.thread_id))?;
    prior_runs.retain(|r| r["id"].as_str() != Some(ctx.rid.as_str()));
    prior_runs.reverse();
    let keep_from = prior_runs.len().saturating_sub(16);
    for run in &prior_runs[keep_from..] {
        let user_msg = run["request"]["prompt"]
            .as_str()
            .or_else(|| run["request"]["message"].as_str())
            .unwrap_or("")
            .trim();
        let answer = run["result"]
            .as_str()
            .or_else(|| run["answer"].as_str())
            .unwrap_or("")
            .trim();
        if !user_msg.is_empty() {
            messages.push(json!({"role": "user", "content": user_msg}));
        }
        if !answer.is_empty() {
            messages.push(json!({"role": "assistant", "content": answer}));
        }
    }

    if let Some(fb) = feedback {
        if !ctx.request.prompt.trim().is_empty() {
            messages.push(json!({"role": "user", "content": ctx.request.prompt}));
        }
        messages.push(json!({"role": "user", "content": fb}));
    } else {
        let content = build_user_content(ctx, &ctx.request.prompt, &ctx.request.attachments)?;
        messages.push(json!({"role": "user", "content": content}));
    }
    Ok(messages)
}

async fn call_chat_completions_api(
    ctx: &RunContext,
    messages: &[Value],
    tools: &[Value],
    item_id: &str,
    turn_id: &str,
) -> Result<TurnOutput> {
    let client = reqwest::Client::builder()
        .timeout(REQUEST_TIMEOUT)
        .build()?;
    let url = ctx.model.endpoint()?;
    let streaming = ctx.model.streaming;

    let mut payload = json!({
        "model": ctx.model.model,
        "messages": messages,
        "stream": streaming,
    });
    if !tools.is_empty() {
        payload["tools"] = Value::Array(tools.to_vec());
        payload["tool_choice"] = json!("auto");
    }
    if ctx.model.output_tokens > 0 {
        let field = ctx.model.chat_output_tokens_field.as_str();
        let key = if field.is_empty() { "max_tokens" } else { field };
        payload[key] = json!(ctx.model.output_tokens);
    }
    if streaming && ctx.model.stream_usage {
        payload["stream_options"] = json!({"include_usage": true});
    }
    if let Some(effort) = ctx
        .model
        .reasoning_effort
        .as_deref()
        .filter(|s| !s.is_empty())
    {
        payload["reasoning_effort"] = json!(effort);
    }

    let mut req = client.post(&url).json(&payload);
    if !ctx.model.api_key.trim().is_empty() {
        req = req.bearer_auth(ctx.model.api_key.trim());
    }

    let response = tokio::select! {
        biased;
        _ = ctx.cancel.cancelled() => anyhow::bail!("任务已取消"),
        res = req.send() => res?,
    };
    let status = response.status();
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        anyhow::bail!(
            "模型接口返回错误（HTTP {}）：{}",
            status.as_u16(),
            body.chars().take(400).collect::<String>()
        );
    }

    let is_sse = streaming
        && response
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|ct| ct.to_ascii_lowercase().contains("text/event-stream"));

    if !is_sse {
        let body: Value = tokio::select! {
            biased;
            _ = ctx.cancel.cancelled() => anyhow::bail!("任务已取消"),
            res = response.json() => res?,
        };
        let mut out = TurnOutput::default();
        let message = &body["choices"][0]["message"];
        if let Some(text) = message["content"].as_str()
            && !text.is_empty()
        {
            emit_started_and_delta(ctx, item_id, turn_id, text, &mut false)?;
            out.text.push_str(text);
        }
        if let Some(reasoning) = message["reasoning_content"].as_str() {
            out.reasoning.push_str(reasoning);
        }
        for tc in message["tool_calls"].as_array().into_iter().flatten() {
            out.tool_calls.push(PendingToolCall {
                id: tc["id"]
                    .as_str()
                    .map(str::to_owned)
                    .unwrap_or_else(|| crate::types::id("call")),
                name: tc["function"]["name"].as_str().unwrap_or("").to_owned(),
                arguments: tc["function"]["arguments"]
                    .as_str()
                    .unwrap_or("{}")
                    .to_owned(),
            });
        }
        if let Some(usage) = body.get("usage") {
            out.input_tokens = usage["prompt_tokens"].as_u64().unwrap_or(0);
            out.output_tokens = usage["completion_tokens"].as_u64().unwrap_or(0);
            out.total_tokens = usage["total_tokens"].as_u64().unwrap_or(0);
        }
        return Ok(out);
    }

    // Stream SSE chunks incrementally using a raw byte buffer so multi-byte UTF-8
    // characters split across TCP frames are never corrupted.
    let mut out = TurnOutput::default();
    let mut started = false;
    let mut tool_map: BTreeMap<usize, PendingToolCall> = BTreeMap::new();
    let mut buffer: Vec<u8> = Vec::new();
    let mut stream = response.bytes_stream();

    while let Some(chunk) = tokio::select! {
        biased;
        _ = ctx.cancel.cancelled() => anyhow::bail!("任务已取消"),
        next = stream.next() => next,
    } {
        let chunk = chunk?;
        buffer.extend_from_slice(&chunk);
        while let Some(pos) = buffer.iter().position(|&b| b == b'\n') {
            let raw_line: Vec<u8> = buffer.drain(..=pos).collect();
            let line = String::from_utf8_lossy(&raw_line)
                .trim_end_matches(['\r', '\n'])
                .to_owned();
            let Some(data) = line.strip_prefix("data:") else {
                continue;
            };
            let data = data.trim();
            if data.is_empty() || data == "[DONE]" {
                continue;
            }
            let Ok(event) = serde_json::from_str::<Value>(data) else {
                continue;
            };
            if let Some(usage) = event.get("usage").filter(|u| u.is_object()) {
                out.input_tokens = usage["prompt_tokens"].as_u64().unwrap_or(out.input_tokens);
                out.output_tokens = usage["completion_tokens"]
                    .as_u64()
                    .unwrap_or(out.output_tokens);
                out.total_tokens = usage["total_tokens"].as_u64().unwrap_or(out.total_tokens);
            }
            let delta = &event["choices"][0]["delta"];
            if let Some(content) = delta["content"].as_str()
                && !content.is_empty()
            {
                emit_started_and_delta(ctx, item_id, turn_id, content, &mut started)?;
                out.text.push_str(content);
            }
            if let Some(reasoning) = delta["reasoning_content"]
                .as_str()
                .or_else(|| delta["reasoning"].as_str())
                && !reasoning.is_empty()
            {
                out.reasoning.push_str(reasoning);
            }
            for tc in delta["tool_calls"].as_array().into_iter().flatten() {
                let idx = tc["index"].as_u64().unwrap_or(0) as usize;
                let entry = tool_map.entry(idx).or_default();
                if let Some(id) = tc["id"].as_str().filter(|s| !s.is_empty()) {
                    entry.id = id.to_owned();
                }
                if let Some(name) = tc["function"]["name"].as_str().filter(|s| !s.is_empty()) {
                    entry.name.push_str(name);
                }
                if let Some(args) = tc["function"]["arguments"].as_str() {
                    entry.arguments.push_str(args);
                }
            }
        }
    }
    out.tool_calls = tool_map.into_values().collect();
    Ok(out)
}

async fn call_responses_api(
    ctx: &RunContext,
    system_prompt: &str,
    messages: &[Value],
    tools: &[Value],
    item_id: &str,
    turn_id: &str,
) -> Result<TurnOutput> {
    let input_items = messages_to_responses_input(messages);
    let mut payload = json!({
        "model": ctx.model.model,
        "instructions": system_prompt,
        "input": input_items,
        "stream": true,
    });
    if !tools.is_empty() {
        payload["tools"] = Value::Array(tools.to_vec());
    }
    if let Some(effort) = ctx
        .model
        .reasoning_effort
        .as_deref()
        .filter(|s| !s.is_empty())
    {
        payload["reasoning"] = json!({"effort": effort});
    }

    let response = if ctx.model.is_openai_native() {
        crate::openai_upstream::send_native_stream(
            &ctx.app,
            ctx.model.effective_openai_auth_source(),
            payload,
            REQUEST_TIMEOUT,
            Some(&ctx.cancel),
        )
        .await?
    } else {
        let client = reqwest::Client::builder()
            .timeout(REQUEST_TIMEOUT)
            .build()?;
        let url = ctx.model.endpoint()?;
        let mut req = client
            .post(&url)
            .header(reqwest::header::ACCEPT, "text/event-stream")
            .json(&payload);
        if !ctx.model.api_key.trim().is_empty() {
            req = req.bearer_auth(ctx.model.api_key.trim());
        }
        tokio::select! {
            biased;
            _ = ctx.cancel.cancelled() => anyhow::bail!("任务已取消"),
            res = req.send() => res?,
        }
    };

    let status = response.status();
    if !status.is_success() {
        let body = response.text().await.unwrap_or_default();
        anyhow::bail!(
            "Responses 模型接口返回错误（HTTP {}）：{}",
            status.as_u16(),
            body.chars().take(400).collect::<String>()
        );
    }

    let is_json = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|ct| ct.to_ascii_lowercase().contains("application/json"));

    if is_json {
        let resp: Value = tokio::select! {
            biased;
            _ = ctx.cancel.cancelled() => anyhow::bail!("任务已取消"),
            res = response.json() => res?,
        };
        let mut out = TurnOutput::default();
        let mut started = false;
        if let Some(usage) = resp.get("usage") {
            out.input_tokens = usage["input_tokens"].as_u64().unwrap_or(0);
            out.output_tokens = usage["output_tokens"].as_u64().unwrap_or(0);
            out.total_tokens = usage["total_tokens"].as_u64().unwrap_or(0);
        }
        for item in resp["output"].as_array().into_iter().flatten() {
            match item["type"].as_str().unwrap_or("") {
                "message" => {
                    for content in item["content"].as_array().into_iter().flatten() {
                        if let Some(t) = content["text"].as_str()
                            && !t.is_empty()
                        {
                            emit_started_and_delta(ctx, item_id, turn_id, t, &mut started)?;
                            out.text.push_str(t);
                        }
                    }
                }
                "function_call" => {
                    let name = item["name"].as_str().unwrap_or("").to_owned();
                    if !name.is_empty() {
                        out.tool_calls.push(PendingToolCall {
                            id: item["call_id"]
                                .as_str()
                                .or_else(|| item["id"].as_str())
                                .map(str::to_owned)
                                .unwrap_or_else(|| crate::types::id("call")),
                            name,
                            arguments: item["arguments"].as_str().unwrap_or("{}").to_owned(),
                        });
                    }
                }
                _ => {}
            }
        }
        return Ok(out);
    }

    let mut out = TurnOutput::default();
    let mut started = false;
    let mut tool_calls_by_id: BTreeMap<String, PendingToolCall> = BTreeMap::new();
    let mut buffer: Vec<u8> = Vec::new();
    let mut stream = response.bytes_stream();

    while let Some(chunk) = tokio::select! {
        biased;
        _ = ctx.cancel.cancelled() => anyhow::bail!("任务已取消"),
        next = stream.next() => next,
    } {
        let chunk = chunk?;
        buffer.extend_from_slice(&chunk);
        while let Some(pos) = buffer.iter().position(|&b| b == b'\n') {
            let raw_line: Vec<u8> = buffer.drain(..=pos).collect();
            let line = String::from_utf8_lossy(&raw_line)
                .trim_end_matches(['\r', '\n'])
                .to_owned();
            let Some(data) = line.strip_prefix("data:") else {
                continue;
            };
            let data = data.trim();
            if data.is_empty() || data == "[DONE]" {
                continue;
            }
            let Ok(event) = serde_json::from_str::<Value>(data) else {
                continue;
            };
            match event["type"].as_str().unwrap_or("") {
                "response.output_text.delta" => {
                    if let Some(delta) = event["delta"].as_str()
                        && !delta.is_empty()
                    {
                        emit_started_and_delta(ctx, item_id, turn_id, delta, &mut started)?;
                        out.text.push_str(delta);
                    }
                }
                "response.output_item.added" | "response.output_item.done" => {
                    let item = &event["item"];
                    if item["type"] == "function_call" {
                        let key = item["id"]
                            .as_str()
                            .or_else(|| item["call_id"].as_str())
                            .unwrap_or("fc")
                            .to_owned();
                        let entry = tool_calls_by_id.entry(key).or_default();
                        if let Some(cid) = item["call_id"].as_str().filter(|s| !s.is_empty()) {
                            entry.id = cid.to_owned();
                        }
                        if let Some(name) = item["name"].as_str().filter(|s| !s.is_empty()) {
                            entry.name = name.to_owned();
                        }
                        if let Some(args) = item["arguments"].as_str().filter(|s| !s.is_empty()) {
                            entry.arguments = args.to_owned();
                        }
                    }
                }
                "response.function_call_arguments.delta" => {
                    let key = event["item_id"].as_str().unwrap_or("fc").to_owned();
                    let entry = tool_calls_by_id.entry(key).or_default();
                    if let Some(delta) = event["delta"].as_str() {
                        entry.arguments.push_str(delta);
                    }
                }
                "response.completed" => {
                    let resp = &event["response"];
                    if let Some(usage) = resp.get("usage") {
                        out.input_tokens = usage["input_tokens"].as_u64().unwrap_or(0);
                        out.output_tokens = usage["output_tokens"].as_u64().unwrap_or(0);
                        out.total_tokens = usage["total_tokens"].as_u64().unwrap_or(0);
                    }
                    if out.text.is_empty() {
                        for item in resp["output"].as_array().into_iter().flatten() {
                            if item["type"] == "message" {
                                for content in item["content"].as_array().into_iter().flatten() {
                                    if let Some(t) = content["text"].as_str()
                                        && !t.is_empty()
                                    {
                                        emit_started_and_delta(
                                            ctx,
                                            item_id,
                                            turn_id,
                                            t,
                                            &mut started,
                                        )?;
                                        out.text.push_str(t);
                                    }
                                }
                            }
                        }
                    }
                }
                "response.failed" | "error" => {
                    let msg = event["response"]["error"]["message"]
                        .as_str()
                        .or_else(|| event["error"]["message"].as_str())
                        .or_else(|| event["message"].as_str())
                        .unwrap_or("Responses 接口返回失败");
                    anyhow::bail!("{msg}");
                }
                _ => {}
            }
        }
    }

    out.tool_calls = tool_calls_by_id
        .into_values()
        .filter(|tc| !tc.name.is_empty())
        .collect();
    Ok(out)
}

fn messages_to_responses_input(messages: &[Value]) -> Vec<Value> {
    let mut items = Vec::new();
    for msg in messages {
        match msg["role"].as_str().unwrap_or("") {
            "system" => {}
            "user" => {
                if let Some(text) = msg["content"].as_str() {
                    items.push(json!({
                        "type": "message",
                        "role": "user",
                        "content": [{"type": "input_text", "text": text}]
                    }));
                } else if let Some(arr) = msg["content"].as_array() {
                    let mut content = Vec::new();
                    for block in arr {
                        if let Some(t) = block["text"].as_str() {
                            content.push(json!({"type": "input_text", "text": t}));
                        } else if let Some(url) = block["image_url"]["url"].as_str() {
                            content.push(json!({"type": "input_image", "image_url": url}));
                        }
                    }
                    items.push(json!({"type": "message", "role": "user", "content": content}));
                }
            }
            "assistant" => {
                if let Some(text) = msg["content"].as_str().filter(|s| !s.is_empty()) {
                    items.push(json!({
                        "type": "message",
                        "role": "assistant",
                        "content": [{"type": "output_text", "text": text}]
                    }));
                }
                for tc in msg["tool_calls"].as_array().into_iter().flatten() {
                    items.push(json!({
                        "type": "function_call",
                        "call_id": tc["id"],
                        "name": tc["function"]["name"],
                        "arguments": tc["function"]["arguments"],
                    }));
                }
            }
            "tool" => {
                items.push(json!({
                    "type": "function_call_output",
                    "call_id": msg["tool_call_id"],
                    "output": msg["content"].as_str().unwrap_or(""),
                }));
            }
            _ => {}
        }
    }
    items
}

fn emit_started_and_delta(
    ctx: &RunContext,
    item_id: &str,
    turn_id: &str,
    delta: &str,
    started: &mut bool,
) -> Result<()> {
    if !*started {
        *started = true;
        ctx.emit(json!({
            "kind": "assistant_message_started",
            "item_id": item_id,
            "turn_id": turn_id,
            "phase": "final_answer",
            "text": "",
        }))?;
    }
    ctx.emit(json!({
        "kind": "assistant_message_delta",
        "item_id": item_id,
        "turn_id": turn_id,
        "text": delta,
    }))?;
    ctx.emit(json!({
        "kind": "model_delta",
        "item_id": item_id,
        "text": delta,
    }))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Json, Router, routing::post};
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn native_loop_runs_chat_and_tool_call_without_codex_cli() -> Result<()> {
        let calls = Arc::new(AtomicUsize::new(0));
        let calls_srv = calls.clone();
        let app_router = Router::new().route(
            "/v1/chat/completions",
            post(move |Json(_body): Json<Value>| {
                let calls_srv = calls_srv.clone();
                async move {
                    let n = calls_srv.fetch_add(1, Ordering::SeqCst);
                    if n == 0 {
                        Json(json!({
                            "id": "chatcmpl-1",
                            "choices": [{
                                "index": 0,
                                "message": {
                                    "role": "assistant",
                                    "content": null,
                                    "tool_calls": [{
                                        "id": "call_1",
                                        "type": "function",
                                        "function": {
                                            "name": "list_files",
                                            "arguments": "{\"path\":\".\"}"
                                        }
                                    }]
                                },
                                "finish_reason": "tool_calls"
                            }],
                            "usage": {"prompt_tokens": 20, "completion_tokens": 10, "total_tokens": 30}
                        }))
                    } else {
                        Json(json!({
                            "id": "chatcmpl-2",
                            "choices": [{
                                "index": 0,
                                "message": {
                                    "role": "assistant",
                                    "content": "你好！项目根目录包含 hello.txt。"
                                },
                                "finish_reason": "stop"
                            }],
                            "usage": {"prompt_tokens": 40, "completion_tokens": 15, "total_tokens": 55}
                        }))
                    }
                }
            }),
        );

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        let server = tokio::spawn(async move {
            let _ = axum::serve(listener, app_router).await;
        });

        let temp = tempfile::tempdir()?;
        let workspace = temp.path().join("ws");
        std::fs::create_dir_all(&workspace)?;
        std::fs::write(workspace.join("hello.txt"), "world")?;

        // Deliberately open Workbench with empty app_server_executable (NO codex CLI!)
        let wb = crate::Workbench::open_with_app_server(
            temp.path().join("data"),
            workspace.clone(),
            std::path::PathBuf::new(),
        )?;
        {
            let mut model = wb.model.lock().await;
            *model = model.updated(json!({
                "provider": "local-mock",
                "model": "mock-gpt",
                "base_url": format!("http://{addr}/v1"),
                "api_key": "test-key",
                "protocol": "chat",
                "streaming": false,
                "context_tokens": 32000,
                "output_tokens": 1024
            }))?;
        }

        let req: crate::types::RunRequest = serde_json::from_value(json!({
            "thread_id": "thread-native-1",
            "prompt": "看看目录里有什么文件"
        }))?;
        let rid = wb.start_run(req, None).await?;

        let mut run_record = Value::Null;
        for _ in 0..80 {
            let rec = wb.store.run(&rid)?;
            if matches!(
                rec["status"].as_str(),
                Some("completed" | "failed" | "cancelled")
            ) {
                run_record = rec;
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        server.abort();

        assert_eq!(run_record["status"], "completed", "run={run_record}");
        assert!(
            run_record["result"]
                .as_str()
                .unwrap_or("")
                .contains("hello.txt"),
            "result={}",
            run_record["result"]
        );
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        Ok(())
    }
}
