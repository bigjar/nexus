//! End-to-end authenticated envelopes. The relay only sees routing metadata.
use anyhow::{Context, Result, ensure};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use chacha20poly1305::{
    KeyInit, XChaCha20Poly1305, XNonce,
    aead::{Aead, AeadCore, OsRng, Payload},
};
use serde_json::{Value, json};
use std::time::Duration;

pub(super) fn new_secret() -> String {
    B64.encode(XChaCha20Poly1305::generate_key(&mut OsRng))
}

pub(super) struct Wire {
    cipher: XChaCha20Poly1305,
    pub channel: String,
    client: reqwest::Client,
    origin: String,
    token: String,
}

impl Wire {
    fn origin(origin: &str) -> Result<url::Url> {
        let url = url::Url::parse(origin)
            .ok()
            .context("请输入中转 HTTPS 根地址")?;
        ensure!(
            (url.scheme() == "https"
                || (url.scheme() == "http" && url.host_str() == Some("127.0.0.1")))
                && origin.trim_end_matches('/') == url.origin().ascii_serialization()
                && url.host_str().is_some(),
            "中转必须使用 HTTPS 根地址，只有本机 127.0.0.1 可用 HTTP"
        );
        Ok(url)
    }

    pub async fn authenticate(origin: &str, action: &str, body: Value) -> Result<Value> {
        let url = Self::origin(origin)?;
        ensure!(matches!(action, "register" | "login"), "无效的登录操作");
        let response = Self::client()?
            .post(url.join(&format!("/v1/{action}"))?)
            .json(&body)
            .send()
            .await
            .ok()
            .context("账号服务连接失败，请核对中转地址和证书")?;
        Self::read(response).await
    }

    pub fn new(origin: &str, token: &str, secret: &str) -> Result<Self> {
        let url = Self::origin(origin)?;
        ensure!(
            (32..=128).contains(&token.len())
                && token
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_')),
            "中转访问令牌格式无效"
        );
        let key = B64.decode(secret).ok().context("配对密钥格式无效")?;
        let cipher = XChaCha20Poly1305::new_from_slice(&key)
            .map_err(|_| anyhow::anyhow!("配对密钥长度无效"))?;
        let client = Self::client()?;
        Ok(Self {
            cipher,
            channel: crate::types::sha(&key),
            client,
            origin: url.origin().ascii_serialization(),
            token: token.into(),
        })
    }

    fn client() -> Result<reqwest::Client> {
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(28))
            .build()?;
        Ok(client)
    }
    pub fn seal(&self, value: &Value, purpose: &str) -> Result<String> {
        let nonce = XChaCha20Poly1305::generate_nonce(&mut OsRng);
        let bytes = serde_json::to_vec(value)?;
        let encrypted = self
            .cipher
            .encrypt(
                &nonce,
                Payload {
                    msg: &bytes,
                    aad: purpose.as_bytes(),
                },
            )
            .map_err(|_| anyhow::anyhow!("任务加密失败"))?;
        Ok(B64.encode([nonce.as_slice(), &encrypted].concat()))
    }

    pub fn open(&self, data: &Value, purpose: &str) -> Result<Value> {
        let bytes = B64
            .decode(data.as_str().unwrap_or_default())
            .ok()
            .filter(|v| v.len() >= 40)
            .context("任务信封无效")?;
        let (nonce, body) = bytes.split_at(24);
        let clear = self
            .cipher
            .decrypt(
                XNonce::from_slice(nonce),
                Payload {
                    msg: body,
                    aad: purpose.as_bytes(),
                },
            )
            .map_err(|_| anyhow::anyhow!("任务密文验证失败"))?;
        Ok(serde_json::from_slice(&clear)?)
    }

    pub async fn post(&self, path: &str, mut body: Value) -> Result<Value> {
        body["channel"] = json!(self.channel);
        let response = self
            .client
            .post(format!("{}/v1/{path}", self.origin))
            .bearer_auth(&self.token)
            .json(&body)
            .send()
            .await
            .ok()
            .context("中转连接失败，请检查网络与 HTTPS 证书")?;
        Self::read(response).await
    }

    async fn read(mut response: reqwest::Response) -> Result<Value> {
        match response.status().as_u16() {
            204 => return Ok(Value::Null),
            401 => anyhow::bail!("账号或密码错误，或登录已过期，请重新登录"),
            403 => anyhow::bail!("服务未开放注册或本设备无权限"),
            409 => anyhow::bail!("账号已注册，或已有另一台电脑接单"),
            429 => anyhow::bail!("请求过于频繁，请稍后重试"),
            503 => anyhow::bail!("当前没有在线的接单电脑"),
            504 => anyhow::bail!("对方未响应，请核对接单端在线状态和系统时间"),
            200 => (),
            _ => anyhow::bail!("中转请求失败，请核对服务地址与状态"),
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.ok().context("中转连接中断")? {
            ensure!(bytes.len() + chunk.len() <= 131072, "中转响应过大");
            bytes.extend(chunk);
        }
        serde_json::from_slice(&bytes)
            .ok()
            .context("中转响应格式无效")
    }

    pub async fn ask(&self, action: Value) -> Result<Value> {
        let nonce = uuid::Uuid::new_v4().to_string();
        let data = self.seal(
            &json!({"at":chrono::Utc::now().timestamp(),"nonce":nonce,"action":action}),
            "nexus-task-v1",
        )?;
        let reply = self.post("ask", json!({"data":data})).await?;
        self.open(&reply["data"], &format!("nexus-reply-v1:{nonce}"))
    }

    pub fn request(&self, envelope: &Value) -> Result<(String, Value)> {
        let mut msg = self.open(&envelope["data"], "nexus-task-v1")?;
        let timestamp = msg["at"].as_i64().context("任务时间无效")?;
        ensure!(
            timestamp.abs_diff(chrono::Utc::now().timestamp()) <= 60,
            "任务已失效"
        );
        let nonce = msg["nonce"].as_str().context("请求标识无效")?;
        uuid::Uuid::parse_str(nonce)?;
        Ok((format!("nexus-reply-v1:{nonce}"), msg["action"].take()))
    }

    pub async fn reply(&self, id: &str, purpose: &str, value: Value) -> Result<()> {
        let data = self.seal(&value, purpose)?;
        self.post("reply", json!({"id":id,"data":data})).await?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn authenticated_and_bound_to_request() -> Result<()> {
        let token = new_secret();
        let make = |url: &str| Wire::new(url, &token, &new_secret());
        for bad in [
            "http://host.test",
            "https://user@host.test",
            "https://host.test/?q=x",
            "https://host.test/path",
        ] {
            assert!(make(bad).is_err());
        }
        let a = make("https://host.test")?;
        let b = make("https://host.test")?;
        let msg = json!({"at":chrono::Utc::now().timestamp(),"nonce":uuid::Uuid::new_v4(),"action":{"prompt":"test"}} );
        let data = json!(a.seal(&msg, "nexus-task-v1")?);
        assert_eq!(a.request(&json!({"data":data}))?.1, msg["action"]);
        assert!(b.open(&data, "nexus-task-v1").is_err());
        assert!(a.open(&data, "nexus-reply-v1:other").is_err());
        let expired = a.seal(
            &json!({"at":1,"nonce":uuid::Uuid::new_v4()}),
            "nexus-task-v1",
        )?;
        assert!(a.request(&json!({"data":expired})).is_err());
        Ok(())
    }
}
