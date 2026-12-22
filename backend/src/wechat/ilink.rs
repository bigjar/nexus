//! HTTP/JSON client for the official WeChat iLink (ClawBot) Bot protocol.
//!
//! Protocol fields and headers mirror `@tencent-weixin/openclaw-weixin` 2.4.10:
//! - QR login: `POST ilink/bot/get_bot_qrcode?bot_type=3`, `GET ilink/bot/get_qrcode_status`
//! - Long-poll inbound: `POST ilink/bot/getupdates`
//! - Outbound text: `POST ilink/bot/sendmessage`
//! - Optional lifecycle & typing: `getconfig`, `sendtyping`, `msg/notifystart`, `msg/notifystop`

use super::crypto::{
    aes_ecb_padded_size, aes128_ecb_decrypt_pkcs7, aes128_ecb_encrypt_pkcs7, hex_decode_16,
    hex_encode, md5_hex, parse_ilink_aes_key,
};
use anyhow::{Context, Result, bail, ensure};
use base64::{Engine as _, engine::general_purpose::STANDARD as B64_STD};
use reqwest::header::{AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderName, HeaderValue};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{Value, json};
use std::time::Duration;
use url::Url;

pub const DEFAULT_BASE_URL: &str = "https://ilinkai.weixin.qq.com";
pub const DEFAULT_CDN_BASE_URL: &str = "https://novac2c.cdn.weixin.qq.com/c2c";
pub const DEFAULT_BOT_TYPE: &str = "3";
pub const CHANNEL_VERSION: &str = "2.4.10";
pub const ILINK_APP_ID: &str = "bot";
/// `(2 << 16) | (4 << 8) | 10 = 132106`, matching `0x00MMNNPP` for 2.4.10.
pub const ILINK_APP_CLIENT_VERSION: &str = "132106";
pub const STALE_TOKEN_ERRCODE: i64 = -14;
pub const DEFAULT_LONG_POLL_TIMEOUT_MS: u64 = 35_000;
pub const DEFAULT_API_TIMEOUT_MS: u64 = 15_000;
pub const DEFAULT_MEDIA_TIMEOUT_MS: u64 = 60_000;
pub const DEFAULT_CONFIG_TIMEOUT_MS: u64 = 10_000;
/// Safe character limit per WeChat text bubble before splitting into chunks.
pub const MAX_TEXT_CHUNK_CHARS: usize = 3500;
/// Maximum file/image bytes for WeChat media upload or download.
pub const MAX_MEDIA_BYTES: usize = 20 * 1024 * 1024;
const CDN_UPLOAD_MAX_RETRIES: usize = 3;

pub const MESSAGE_TYPE_USER: i32 = 1;
pub const MESSAGE_TYPE_BOT: i32 = 2;
pub const MESSAGE_ITEM_TEXT: i32 = 1;
pub const MESSAGE_ITEM_IMAGE: i32 = 2;
pub const MESSAGE_ITEM_VOICE: i32 = 3;
pub const MESSAGE_ITEM_FILE: i32 = 4;
pub const MESSAGE_STATE_FINISH: i32 = 2;
pub const UPLOAD_MEDIA_IMAGE: i32 = 1;
pub const UPLOAD_MEDIA_FILE: i32 = 3;
pub const TYPING_START: i32 = 1;
pub const TYPING_CANCEL: i32 = 2;

fn bot_agent() -> String {
    format!("Nexus/{}", env!("CARGO_PKG_VERSION"))
}

fn base_info() -> Value {
    json!({
        "channel_version": CHANNEL_VERSION,
        "bot_agent": bot_agent(),
    })
}

/// Validate and normalize an iLink base URL.
/// Allows `https://` for any host and `http://` strictly for loopback test servers.
pub fn validate_base_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    let candidate = if trimmed.is_empty() {
        DEFAULT_BASE_URL
    } else {
        trimmed
    };
    let parsed = Url::parse(candidate).context("微信通道服务地址无效")?;
    let host = parsed
        .host_str()
        .ok_or_else(|| anyhow::anyhow!("微信通道服务地址缺少主机名"))?;
    let loopback = matches!(host, "127.0.0.1" | "localhost" | "::1" | "[::1]");
    ensure!(
        parsed.scheme() == "https" || (parsed.scheme() == "http" && loopback),
        "微信通道服务地址必须使用 HTTPS"
    );
    ensure!(
        parsed.username().is_empty() && parsed.password().is_none(),
        "微信通道服务地址不能包含内嵌凭据"
    );
    Ok(parsed.as_str().trim_end_matches('/').to_string())
}

pub fn validate_cdn_base_url(raw: &str) -> Result<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(DEFAULT_CDN_BASE_URL.to_string());
    }
    validate_base_url(trimmed)
}

fn endpoint_url(base_url: &str, endpoint: &str) -> Result<Url> {
    let normalized = format!("{}/", base_url.trim_end_matches('/'));
    let base = Url::parse(&normalized).context("微信通道基础地址无效")?;
    base.join(endpoint).context("微信通道接口路径无效")
}

/// `X-WECHAT-UIN`: random uint32 formatted as decimal ASCII, then base64-encoded.
pub fn random_wechat_uin() -> String {
    let bytes = *uuid::Uuid::new_v4().as_bytes();
    let value = u32::from_be_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
    B64_STD.encode(value.to_string().as_bytes())
}

fn common_headers() -> Result<HeaderMap> {
    let mut headers = HeaderMap::new();
    headers.insert(
        HeaderName::from_static("ilink-app-id"),
        HeaderValue::from_static(ILINK_APP_ID),
    );
    headers.insert(
        HeaderName::from_static("ilink-app-clientversion"),
        HeaderValue::from_static(ILINK_APP_CLIENT_VERSION),
    );
    Ok(headers)
}

fn post_headers(token: Option<&str>) -> Result<HeaderMap> {
    let mut headers = common_headers()?;
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    headers.insert(
        HeaderName::from_static("authorizationtype"),
        HeaderValue::from_static("ilink_bot_token"),
    );
    headers.insert(
        HeaderName::from_static("x-wechat-uin"),
        HeaderValue::from_str(&random_wechat_uin()).context("生成 X-WECHAT-UIN 失败")?,
    );
    if let Some(tok) = token.map(str::trim).filter(|s| !s.is_empty()) {
        headers.insert(
            AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {tok}")).context("微信 Bot Token 包含非法字符")?,
        );
    }
    Ok(headers)
}

fn deserialize_opt_string_or_u64<'de, D>(deserializer: D) -> std::result::Result<Option<String>, D::Error>
where
    D: Deserializer<'de>,
{
    let value = Option::<Value>::deserialize(deserializer)?;
    match value {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s)),
        Some(Value::Number(n)) => Ok(Some(n.to_string())),
        Some(other) => Ok(Some(other.to_string())),
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct QrCodeResponse {
    pub qrcode: String,
    pub qrcode_img_content: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct QrStatusResponse {
    pub status: String,
    pub bot_token: Option<String>,
    pub ilink_bot_id: Option<String>,
    pub baseurl: Option<String>,
    pub ilink_user_id: Option<String>,
    pub redirect_host: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct TextItem {
    pub text: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct VoiceItem {
    pub text: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct RefMessage {
    pub title: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[allow(dead_code)]
pub struct CdnMedia {
    pub encrypt_query_param: Option<String>,
    pub aes_key: Option<String>,
    pub encrypt_type: Option<i32>,
    pub full_url: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[allow(dead_code)]
pub struct ImageItem {
    pub media: Option<CdnMedia>,
    pub aeskey: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[allow(dead_code)]
pub struct FileItem {
    pub media: Option<CdnMedia>,
    pub file_name: Option<String>,
    pub md5: Option<String>,
    pub len: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct MessageItem {
    #[serde(rename = "type")]
    pub item_type: Option<i32>,
    pub text_item: Option<TextItem>,
    pub image_item: Option<ImageItem>,
    pub voice_item: Option<VoiceItem>,
    pub file_item: Option<FileItem>,
    pub ref_msg: Option<RefMessage>,
}

#[derive(Debug, Clone, Deserialize)]
#[allow(dead_code)]
pub struct GetUploadUrlResponse {
    pub upload_param: Option<String>,
    pub thumb_upload_param: Option<String>,
    pub upload_full_url: Option<String>,
    pub ret: Option<i64>,
    pub errmsg: Option<String>,
}

#[derive(Debug, Clone)]
pub struct UploadedMedia {
    pub download_encrypted_query_param: String,
    pub aeskey_hex: String,
    pub plaintext_size: usize,
    pub ciphertext_size: usize,
}

#[derive(Debug, Clone)]
pub struct InboundMediaItem {
    pub is_image: bool,
    pub file_name: Option<String>,
    pub encrypt_query_param: Option<String>,
    pub full_url: Option<String>,
    /// Either raw 16-byte key (from `image_item.aeskey` hex) or `media.aes_key` base64.
    pub aes_key_raw: Option<[u8; 16]>,
    pub aes_key_b64: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[allow(dead_code)]
pub struct WeixinMessage {
    #[serde(default, deserialize_with = "deserialize_opt_string_or_u64")]
    pub message_id: Option<String>,
    pub from_user_id: Option<String>,
    pub to_user_id: Option<String>,
    pub client_id: Option<String>,
    pub create_time_ms: Option<i64>,
    pub message_type: Option<i32>,
    pub message_state: Option<i32>,
    pub item_list: Option<Vec<MessageItem>>,
    pub context_token: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GetUpdatesResponse {
    pub ret: Option<i64>,
    pub errcode: Option<i64>,
    pub errmsg: Option<String>,
    pub msgs: Option<Vec<WeixinMessage>>,
    pub get_updates_buf: Option<String>,
    pub longpolling_timeout_ms: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct SendMessageResponse {
    #[serde(default, deserialize_with = "deserialize_opt_string_or_u64")]
    pub message_id: Option<String>,
    pub ret: Option<i64>,
    pub errmsg: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[allow(dead_code)]
pub struct GetConfigResponse {
    pub ret: Option<i64>,
    pub errmsg: Option<String>,
    pub typing_ticket: Option<String>,
}

#[derive(Clone)]
pub struct IlinkClient {
    http: reqwest::Client,
}

impl Default for IlinkClient {
    fn default() -> Self {
        Self::new()
    }
}

impl IlinkClient {
    pub fn new() -> Self {
        let http = reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(10))
            .build()
            .expect("reqwest client builder should succeed");
        Self { http }
    }

    pub async fn fetch_qr_code(
        &self,
        base_url: &str,
        bot_type: &str,
        local_tokens: &[String],
    ) -> Result<QrCodeResponse> {
        let encoded_type =
            percent_encoding::utf8_percent_encode(bot_type, percent_encoding::NON_ALPHANUMERIC);
        let url = endpoint_url(base_url, &format!("ilink/bot/get_bot_qrcode?bot_type={encoded_type}"))?;
        let resp = self
            .http
            .post(url)
            .headers(post_headers(None)?)
            .timeout(Duration::from_millis(DEFAULT_API_TIMEOUT_MS))
            .json(&json!({ "local_token_list": local_tokens }))
            .send()
            .await
            .context("请求微信扫码二维码失败")?;
        let status = resp.status();
        let raw = resp.text().await.context("读取微信二维码响应失败")?;
        if !status.is_success() {
            bail!("获取微信二维码失败（HTTP {status}）：{}", preview(&raw, 200));
        }
        let parsed: QrCodeResponse =
            serde_json::from_str(&raw).context("解析微信二维码响应失败")?;
        ensure!(
            !parsed.qrcode.trim().is_empty() && !parsed.qrcode_img_content.trim().is_empty(),
            "微信服务未返回有效二维码"
        );
        Ok(parsed)
    }

    pub async fn poll_qr_status(
        &self,
        base_url: &str,
        qrcode: &str,
        verify_code: Option<&str>,
    ) -> Result<QrStatusResponse> {
        let encoded_qr =
            percent_encoding::utf8_percent_encode(qrcode, percent_encoding::NON_ALPHANUMERIC);
        let mut endpoint = format!("ilink/bot/get_qrcode_status?qrcode={encoded_qr}");
        if let Some(code) = verify_code.map(str::trim).filter(|s| !s.is_empty()) {
            let encoded_code =
                percent_encoding::utf8_percent_encode(code, percent_encoding::NON_ALPHANUMERIC);
            endpoint.push_str(&format!("&verify_code={encoded_code}"));
        }
        let url = endpoint_url(base_url, &endpoint)?;
        let res = self
            .http
            .get(url)
            .headers(common_headers()?)
            .timeout(Duration::from_millis(DEFAULT_LONG_POLL_TIMEOUT_MS))
            .send()
            .await;
        let resp = match res {
            Ok(resp) => resp,
            Err(err) if err.is_timeout() => {
                return Ok(QrStatusResponse {
                    status: "wait".into(),
                    bot_token: None,
                    ilink_bot_id: None,
                    baseurl: None,
                    ilink_user_id: None,
                    redirect_host: None,
                });
            }
            Err(err) => return Err(err).context("查询微信扫码状态失败"),
        };
        let status = resp.status();
        let raw = resp.text().await.context("读取微信扫码状态响应失败")?;
        if !status.is_success() {
            bail!("查询微信扫码状态失败（HTTP {status}）：{}", preview(&raw, 200));
        }
        serde_json::from_str(&raw).context("解析微信扫码状态失败")
    }

    pub async fn get_updates(
        &self,
        base_url: &str,
        token: &str,
        get_updates_buf: &str,
        timeout_ms: u64,
    ) -> Result<GetUpdatesResponse> {
        let url = endpoint_url(base_url, "ilink/bot/getupdates")?;
        let res = self
            .http
            .post(url)
            .headers(post_headers(Some(token))?)
            .timeout(Duration::from_millis(timeout_ms.clamp(5_000, 120_000)))
            .json(&json!({
                "get_updates_buf": get_updates_buf,
                "base_info": base_info(),
            }))
            .send()
            .await;
        let resp = match res {
            Ok(resp) => resp,
            Err(err) if err.is_timeout() => {
                return Ok(GetUpdatesResponse {
                    ret: Some(0),
                    errcode: None,
                    errmsg: None,
                    msgs: Some(Vec::new()),
                    get_updates_buf: Some(get_updates_buf.to_string()),
                    longpolling_timeout_ms: None,
                });
            }
            Err(err) => return Err(err).context("拉取微信消息失败"),
        };
        let status = resp.status();
        let raw = resp.text().await.context("读取微信消息响应失败")?;
        if !status.is_success() {
            bail!("拉取微信消息失败（HTTP {status}）：{}", preview(&raw, 200));
        }
        serde_json::from_str(&raw).context("解析微信消息响应失败")
    }

    pub async fn send_text_message(
        &self,
        base_url: &str,
        token: &str,
        to_user_id: &str,
        text: &str,
        context_token: Option<&str>,
        run_id: Option<&str>,
    ) -> Result<Vec<String>> {
        let chunks = split_text_chunks(text, MAX_TEXT_CHUNK_CHARS);
        ensure!(!chunks.is_empty(), "发送给微信的消息内容不能为空");
        let url = endpoint_url(base_url, "ilink/bot/sendmessage")?;
        let mut sent_ids = Vec::with_capacity(chunks.len());
        for chunk in chunks {
            let client_id = format!("nexus-weixin-{}", uuid::Uuid::new_v4());
            let mut msg = json!({
                "from_user_id": "",
                "to_user_id": to_user_id,
                "client_id": client_id,
                "message_type": MESSAGE_TYPE_BOT,
                "message_state": MESSAGE_STATE_FINISH,
                "item_list": [{
                    "type": MESSAGE_ITEM_TEXT,
                    "text_item": { "text": chunk },
                }],
            });
            if let Some(ctx) = context_token.map(str::trim).filter(|s| !s.is_empty()) {
                msg["context_token"] = json!(ctx);
            }
            if let Some(rid) = run_id.map(str::trim).filter(|s| !s.is_empty()) {
                msg["run_id"] = json!(rid);
            }
            let resp = self
                .http
                .post(url.clone())
                .headers(post_headers(Some(token))?)
                .timeout(Duration::from_millis(DEFAULT_API_TIMEOUT_MS))
                .json(&json!({
                    "msg": msg,
                    "base_info": base_info(),
                }))
                .send()
                .await
                .context("发送微信消息请求失败")?;
            let status = resp.status();
            let raw = resp.text().await.context("读取微信发送响应失败")?;
            if !status.is_success() {
                bail!("发送微信消息失败（HTTP {status}）：{}", preview(&raw, 200));
            }
            let parsed: SendMessageResponse = if raw.trim().is_empty() {
                SendMessageResponse {
                    message_id: None,
                    ret: Some(0),
                    errmsg: None,
                }
            } else {
                serde_json::from_str(&raw).context("解析微信发送响应失败")?
            };
            if let Some(ret) = parsed.ret
                && ret != 0
            {
                let errmsg = parsed.errmsg.unwrap_or_default();
                if ret == -2 {
                    bail!(
                        "微信拒收消息（ret=-2，会话上下文已失效或限流；请先在微信里向 Bot 发送一条消息后重试）"
                    );
                }
                if ret == STALE_TOKEN_ERRCODE {
                    bail!("微信登录态已过期（ret=-14），请重新扫码绑定");
                }
                bail!("发送微信消息失败（ret={ret} {errmsg}）");
            }
            sent_ids.push(parsed.message_id.unwrap_or(client_id));
        }
        Ok(sent_ids)
    }

    async fn send_item_message(
        &self,
        base_url: &str,
        token: &str,
        to_user_id: &str,
        item: Value,
        context_token: Option<&str>,
        run_id: Option<&str>,
    ) -> Result<String> {
        let url = endpoint_url(base_url, "ilink/bot/sendmessage")?;
        let client_id = format!("nexus-weixin-{}", uuid::Uuid::new_v4());
        let mut msg = json!({
            "from_user_id": "",
            "to_user_id": to_user_id,
            "client_id": client_id,
            "message_type": MESSAGE_TYPE_BOT,
            "message_state": MESSAGE_STATE_FINISH,
            "item_list": [item],
        });
        if let Some(ctx) = context_token.map(str::trim).filter(|s| !s.is_empty()) {
            msg["context_token"] = json!(ctx);
        }
        if let Some(rid) = run_id.map(str::trim).filter(|s| !s.is_empty()) {
            msg["run_id"] = json!(rid);
        }
        let resp = self
            .http
            .post(url)
            .headers(post_headers(Some(token))?)
            .timeout(Duration::from_millis(DEFAULT_API_TIMEOUT_MS))
            .json(&json!({
                "msg": msg,
                "base_info": base_info(),
            }))
            .send()
            .await
            .context("发送微信媒体消息请求失败")?;
        let status = resp.status();
        let raw = resp.text().await.context("读取微信发送响应失败")?;
        if !status.is_success() {
            bail!("发送微信媒体消息失败（HTTP {status}）：{}", preview(&raw, 200));
        }
        let parsed: SendMessageResponse = if raw.trim().is_empty() {
            SendMessageResponse {
                message_id: None,
                ret: Some(0),
                errmsg: None,
            }
        } else {
            serde_json::from_str(&raw).context("解析微信发送响应失败")?
        };
        if let Some(ret) = parsed.ret
            && ret != 0
        {
            let errmsg = parsed.errmsg.unwrap_or_default();
            if ret == -2 {
                bail!(
                    "微信拒收消息（ret=-2，会话上下文已失效或限流；请先在微信里向 Bot 发送一条消息后重试）"
                );
            }
            if ret == STALE_TOKEN_ERRCODE {
                bail!("微信登录态已过期（ret=-14），请重新扫码绑定");
            }
            bail!("发送微信媒体消息失败（ret={ret} {errmsg}）");
        }
        Ok(parsed.message_id.unwrap_or(client_id))
    }

    pub async fn upload_media_to_cdn(
        &self,
        base_url: &str,
        cdn_base_url: &str,
        token: &str,
        to_user_id: &str,
        media_type: i32,
        plaintext: &[u8],
    ) -> Result<UploadedMedia> {
        ensure!(!plaintext.is_empty(), "上传到微信的文件不能为空");
        ensure!(
            plaintext.len() <= MAX_MEDIA_BYTES,
            "单个文件不能超过 {} MB",
            MAX_MEDIA_BYTES / (1024 * 1024)
        );

        let rawsize = plaintext.len();
        let rawfilemd5 = md5_hex(plaintext);
        let filesize = aes_ecb_padded_size(rawsize);
        let filekey = hex_encode(uuid::Uuid::new_v4().as_bytes());
        let aeskey = *uuid::Uuid::new_v4().as_bytes();
        let aeskey_hex = hex_encode(&aeskey);

        let url = endpoint_url(base_url, "ilink/bot/getuploadurl")?;
        let resp = self
            .http
            .post(url)
            .headers(post_headers(Some(token))?)
            .timeout(Duration::from_millis(DEFAULT_API_TIMEOUT_MS))
            .json(&json!({
                "filekey": filekey,
                "media_type": media_type,
                "to_user_id": to_user_id,
                "rawsize": rawsize,
                "rawfilemd5": rawfilemd5,
                "filesize": filesize,
                "no_need_thumb": true,
                "aeskey": aeskey_hex,
                "base_info": base_info(),
            }))
            .send()
            .await
            .context("请求微信媒体上传地址失败")?;
        let status = resp.status();
        let raw = resp.text().await.context("读取微信上传地址响应失败")?;
        if !status.is_success() {
            bail!("获取微信媒体上传地址失败（HTTP {status}）：{}", preview(&raw, 200));
        }
        let upload_resp: GetUploadUrlResponse =
            serde_json::from_str(&raw).context("解析微信上传地址响应失败")?;
        if let Some(ret) = upload_resp.ret
            && ret != 0
        {
            let errmsg = upload_resp.errmsg.unwrap_or_default();
            bail!("获取微信媒体上传地址失败（ret={ret} {errmsg}）");
        }

        let cdn_url = if let Some(full) = upload_resp
            .upload_full_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            full.to_string()
        } else if let Some(param) = upload_resp
            .upload_param
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let ep = percent_encoding::utf8_percent_encode(param, percent_encoding::NON_ALPHANUMERIC);
            let fk = percent_encoding::utf8_percent_encode(&filekey, percent_encoding::NON_ALPHANUMERIC);
            format!(
                "{}/upload?encrypted_query_param={ep}&filekey={fk}",
                cdn_base_url.trim_end_matches('/')
            )
        } else {
            bail!("微信未返回可用的 CDN 上传地址");
        };

        let ciphertext = aes128_ecb_encrypt_pkcs7(plaintext, &aeskey);
        let mut last_err = None;
        for attempt in 1..=CDN_UPLOAD_MAX_RETRIES {
            let res = self
                .http
                .post(&cdn_url)
                .header(CONTENT_TYPE, "application/octet-stream")
                .timeout(Duration::from_millis(DEFAULT_MEDIA_TIMEOUT_MS))
                .body(ciphertext.clone())
                .send()
                .await;
            match res {
                Ok(r) if r.status() == reqwest::StatusCode::OK => {
                    let encrypted_param = r
                        .headers()
                        .get("x-encrypted-param")
                        .and_then(|v| v.to_str().ok())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(ToString::to_string);
                    if let Some(download_param) = encrypted_param {
                        return Ok(UploadedMedia {
                            download_encrypted_query_param: download_param,
                            aeskey_hex,
                            plaintext_size: rawsize,
                            ciphertext_size: ciphertext.len(),
                        });
                    }
                    last_err = Some(anyhow::anyhow!("微信 CDN 上传响应缺少 x-encrypted-param"));
                }
                Ok(r) if r.status().is_client_error() => {
                    let st = r.status();
                    let msg = r
                        .headers()
                        .get("x-error-message")
                        .and_then(|v| v.to_str().ok())
                        .map(ToString::to_string)
                        .unwrap_or_else(|| "客户端错误".into());
                    bail!("微信 CDN 拒绝上传（HTTP {st}）：{msg}");
                }
                Ok(r) => {
                    last_err = Some(anyhow::anyhow!("微信 CDN 上传失败（HTTP {}）", r.status()));
                }
                Err(err) => {
                    last_err = Some(err.into());
                }
            }
            if attempt < CDN_UPLOAD_MAX_RETRIES {
                tokio::time::sleep(Duration::from_millis(500 * attempt as u64)).await;
            }
        }
        Err(last_err.unwrap_or_else(|| anyhow::anyhow!("微信 CDN 上传失败")))
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn send_image_bytes(
        &self,
        base_url: &str,
        cdn_base_url: &str,
        token: &str,
        to_user_id: &str,
        bytes: &[u8],
        context_token: Option<&str>,
        run_id: Option<&str>,
    ) -> Result<String> {
        let uploaded = self
            .upload_media_to_cdn(
                base_url,
                cdn_base_url,
                token,
                to_user_id,
                UPLOAD_MEDIA_IMAGE,
                bytes,
            )
            .await?;
        let item = json!({
            "type": MESSAGE_ITEM_IMAGE,
            "image_item": {
                "media": {
                    "encrypt_query_param": uploaded.download_encrypted_query_param,
                    "aes_key": B64_STD.encode(uploaded.aeskey_hex.as_bytes()),
                    "encrypt_type": 1,
                },
                "mid_size": uploaded.ciphertext_size,
            }
        });
        self.send_item_message(base_url, token, to_user_id, item, context_token, run_id)
            .await
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn send_file_bytes(
        &self,
        base_url: &str,
        cdn_base_url: &str,
        token: &str,
        to_user_id: &str,
        file_name: &str,
        bytes: &[u8],
        context_token: Option<&str>,
        run_id: Option<&str>,
    ) -> Result<String> {
        let uploaded = self
            .upload_media_to_cdn(
                base_url,
                cdn_base_url,
                token,
                to_user_id,
                UPLOAD_MEDIA_FILE,
                bytes,
            )
            .await?;
        let item = json!({
            "type": MESSAGE_ITEM_FILE,
            "file_item": {
                "media": {
                    "encrypt_query_param": uploaded.download_encrypted_query_param,
                    "aes_key": B64_STD.encode(uploaded.aeskey_hex.as_bytes()),
                    "encrypt_type": 1,
                },
                "file_name": file_name,
                "len": uploaded.plaintext_size.to_string(),
            }
        });
        self.send_item_message(base_url, token, to_user_id, item, context_token, run_id)
            .await
    }

    pub async fn download_and_decrypt_media(
        &self,
        cdn_base_url: &str,
        media: &InboundMediaItem,
    ) -> Result<Vec<u8>> {
        let url = if let Some(full) = media
            .full_url
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            full.to_string()
        } else if let Some(param) = media
            .encrypt_query_param
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            let ep = percent_encoding::utf8_percent_encode(param, percent_encoding::NON_ALPHANUMERIC);
            format!(
                "{}/download?encrypted_query_param={ep}",
                cdn_base_url.trim_end_matches('/')
            )
        } else {
            bail!("微信媒体消息缺少下载地址");
        };

        let resp = self
            .http
            .get(&url)
            .timeout(Duration::from_millis(DEFAULT_MEDIA_TIMEOUT_MS))
            .send()
            .await
            .context("下载微信媒体文件失败")?;
        if !resp.status().is_success() {
            bail!("下载微信媒体文件失败（HTTP {}）", resp.status());
        }
        if let Some(len) = resp.content_length()
            && len as usize > MAX_MEDIA_BYTES + 64
        {
            bail!(
                "微信媒体文件过大（超过 {} MB 上限）",
                MAX_MEDIA_BYTES / (1024 * 1024)
            );
        }
        let raw = resp.bytes().await.context("读取微信媒体字节失败")?;
        ensure!(
            raw.len() <= MAX_MEDIA_BYTES + 64,
            "微信媒体文件过大（超过 {} MB 上限）",
            MAX_MEDIA_BYTES / (1024 * 1024)
        );

        let key = if let Some(k) = media.aes_key_raw {
            Some(k)
        } else if let Some(b64) = media.aes_key_b64.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(parse_ilink_aes_key(b64)?)
        } else {
            None
        };

        if let Some(key) = key {
            aes128_ecb_decrypt_pkcs7(&raw, &key)
        } else {
            Ok(raw.to_vec())
        }
    }

    pub async fn get_config(
        &self,
        base_url: &str,
        token: &str,
        ilink_user_id: &str,
        context_token: Option<&str>,
    ) -> Result<GetConfigResponse> {
        let url = endpoint_url(base_url, "ilink/bot/getconfig")?;
        let mut body = json!({
            "ilink_user_id": ilink_user_id,
            "base_info": base_info(),
        });
        if let Some(ctx) = context_token.map(str::trim).filter(|s| !s.is_empty()) {
            body["context_token"] = json!(ctx);
        }
        let resp = self
            .http
            .post(url)
            .headers(post_headers(Some(token))?)
            .timeout(Duration::from_millis(DEFAULT_CONFIG_TIMEOUT_MS))
            .json(&body)
            .send()
            .await
            .context("获取微信 Bot 配置失败")?;
        let status = resp.status();
        let raw = resp.text().await.context("读取微信 Bot 配置失败")?;
        if !status.is_success() {
            bail!("获取微信 Bot 配置失败（HTTP {status}）");
        }
        serde_json::from_str(&raw).context("解析微信 Bot 配置失败")
    }

    pub async fn send_typing(
        &self,
        base_url: &str,
        token: &str,
        ilink_user_id: &str,
        typing_ticket: &str,
        status_code: i32,
    ) -> Result<()> {
        let url = endpoint_url(base_url, "ilink/bot/sendtyping")?;
        let resp = self
            .http
            .post(url)
            .headers(post_headers(Some(token))?)
            .timeout(Duration::from_millis(DEFAULT_CONFIG_TIMEOUT_MS))
            .json(&json!({
                "ilink_user_id": ilink_user_id,
                "typing_ticket": typing_ticket,
                "status": status_code,
                "base_info": base_info(),
            }))
            .send()
            .await
            .context("发送微信输入状态失败")?;
        if !resp.status().is_success() {
            bail!("发送微信输入状态失败（HTTP {}）", resp.status());
        }
        Ok(())
    }

    pub async fn notify_start(&self, base_url: &str, token: &str) -> Result<()> {
        let url = endpoint_url(base_url, "ilink/bot/msg/notifystart")?;
        let _ = self
            .http
            .post(url)
            .headers(post_headers(Some(token))?)
            .timeout(Duration::from_millis(DEFAULT_CONFIG_TIMEOUT_MS))
            .json(&json!({ "base_info": base_info() }))
            .send()
            .await?;
        Ok(())
    }

    pub async fn notify_stop(&self, base_url: &str, token: &str) -> Result<()> {
        let url = endpoint_url(base_url, "ilink/bot/msg/notifystop")?;
        let _ = self
            .http
            .post(url)
            .headers(post_headers(Some(token))?)
            .timeout(Duration::from_millis(5_000))
            .json(&json!({ "base_info": base_info() }))
            .send()
            .await?;
        Ok(())
    }
}

/// Extract readable plain text from an inbound `WeixinMessage`.
pub fn extract_inbound_text(msg: &WeixinMessage) -> Option<String> {
    let items = msg.item_list.as_ref()?;
    let mut parts = Vec::new();
    for item in items {
        let item_type = item.item_type.unwrap_or(0);
        if item_type == MESSAGE_ITEM_TEXT {
            if let Some(text) = item
                .text_item
                .as_ref()
                .and_then(|t| t.text.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                if let Some(quoted) = item
                    .ref_msg
                    .as_ref()
                    .and_then(|r| r.title.as_deref())
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    parts.push(format!("[引用：{quoted}]\n{text}"));
                } else {
                    parts.push(text.to_string());
                }
            }
        } else if item_type == MESSAGE_ITEM_VOICE
            && let Some(text) = item
                .voice_item
                .as_ref()
                .and_then(|v| v.text.as_deref())
                .map(str::trim)
                .filter(|s| !s.is_empty())
        {
            parts.push(text.to_string());
        }
    }
    let joined = parts.join("\n").trim().to_string();
    if joined.is_empty() {
        None
    } else {
        Some(joined)
    }
}

/// Extract downloadable image/file items from an inbound `WeixinMessage`.
pub fn extract_inbound_media(msg: &WeixinMessage) -> Vec<InboundMediaItem> {
    let Some(items) = msg.item_list.as_ref() else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for item in items {
        let item_type = item.item_type.unwrap_or(0);
        if item_type == MESSAGE_ITEM_IMAGE
            && let Some(img) = item.image_item.as_ref()
            && let Some(media) = img.media.as_ref()
            && (media.encrypt_query_param.as_deref().is_some_and(|s| !s.trim().is_empty())
                || media.full_url.as_deref().is_some_and(|s| !s.trim().is_empty()))
        {
            let raw_key = img
                .aeskey
                .as_deref()
                .and_then(|hex| hex_decode_16(hex).ok());
            out.push(InboundMediaItem {
                is_image: true,
                file_name: None,
                encrypt_query_param: media.encrypt_query_param.clone(),
                full_url: media.full_url.clone(),
                aes_key_raw: raw_key,
                aes_key_b64: media.aes_key.clone(),
            });
        } else if item_type == MESSAGE_ITEM_FILE
            && let Some(file) = item.file_item.as_ref()
            && let Some(media) = file.media.as_ref()
            && (media.encrypt_query_param.as_deref().is_some_and(|s| !s.trim().is_empty())
                || media.full_url.as_deref().is_some_and(|s| !s.trim().is_empty()))
        {
            out.push(InboundMediaItem {
                is_image: false,
                file_name: file.file_name.clone(),
                encrypt_query_param: media.encrypt_query_param.clone(),
                full_url: media.full_url.clone(),
                aes_key_raw: None,
                aes_key_b64: media.aes_key.clone(),
            });
        }
    }
    out
}

/// Split long text into UTF-8 character-bounded chunks, preferring paragraph/line breaks.
pub fn split_text_chunks(text: &str, max_chars: usize) -> Vec<String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let limit = max_chars.max(64);
    let mut chunks = Vec::new();
    let mut remaining = trimmed;
    while !remaining.is_empty() {
        if remaining.chars().count() <= limit {
            chunks.push(remaining.to_string());
            break;
        }
        let end_byte = remaining
            .char_indices()
            .nth(limit)
            .map(|(idx, _)| idx)
            .unwrap_or(remaining.len());
        let window = &remaining[..end_byte];
        let split_at = window
            .rfind("\n\n")
            .filter(|&pos| pos >= end_byte / 2)
            .or_else(|| window.rfind('\n').filter(|&pos| pos >= end_byte / 2))
            .unwrap_or(end_byte);
        let head = remaining[..split_at].trim_end();
        if !head.is_empty() {
            chunks.push(head.to_string());
        }
        remaining = remaining[split_at..].trim_start();
    }
    chunks
}

fn preview(raw: &str, max_chars: usize) -> String {
    let mut out: String = raw.chars().take(max_chars).collect();
    if raw.chars().count() > max_chars {
        out.push('…');
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn random_uin_is_valid_base64_decimal_u32() {
        let uin = random_wechat_uin();
        let decoded = String::from_utf8(B64_STD.decode(uin).expect("valid base64")).expect("utf8");
        decoded.parse::<u32>().expect("valid u32 decimal");
    }

    #[test]
    fn validate_base_url_enforces_https_except_loopback() {
        assert_eq!(
            validate_base_url("").unwrap(),
            "https://ilinkai.weixin.qq.com"
        );
        assert_eq!(
            validate_base_url("https://ilinkai.weixin.qq.com/").unwrap(),
            "https://ilinkai.weixin.qq.com"
        );
        assert_eq!(
            validate_base_url("http://127.0.0.1:9999/").unwrap(),
            "http://127.0.0.1:9999"
        );
        assert!(validate_base_url("http://example.com").is_err());
    }

    #[test]
    fn split_text_chunks_preserves_utf8_and_line_breaks() {
        let text = format!("{}\n\n{}", "你好".repeat(40), "世界".repeat(40));
        let chunks = split_text_chunks(&text, 90);
        assert_eq!(chunks.len(), 2);
        assert_eq!(chunks[0], "你好".repeat(40));
        assert_eq!(chunks[1], "世界".repeat(40));
    }

    #[test]
    fn extract_inbound_text_handles_text_quote_and_voice() {
        let msg: WeixinMessage = serde_json::from_value(json!({
            "message_id": 1234567890123456789u64,
            "from_user_id": "u1",
            "message_type": 1,
            "item_list": [
                {
                    "type": 1,
                    "text_item": { "text": "帮我看下构建状态" },
                    "ref_msg": { "title": "上次报错日志" }
                },
                {
                    "type": 3,
                    "voice_item": { "text": "顺便跑一下测试" }
                }
            ]
        }))
        .unwrap();
        assert_eq!(msg.message_id.as_deref(), Some("1234567890123456789"));
        assert_eq!(
            extract_inbound_text(&msg).as_deref(),
            Some("[引用：上次报错日志]\n帮我看下构建状态\n顺便跑一下测试")
        );
    }
}
