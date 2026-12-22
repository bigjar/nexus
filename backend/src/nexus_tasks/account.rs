//! Passwords and device announcement keys stay on the two clients.
use super::*;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use ring::{digest, pbkdf2};
use std::{num::NonZeroU32, time::Duration};

#[derive(Clone, Serialize, Deserialize)]
pub(super) struct Account {
    pub username: String,
    pub origin: String,
    pub token: String,
    key: String,
    pub receiver: Option<Config>,
    #[serde(skip)]
    pub cancel: CancellationToken,
}

impl Account {
    pub async fn login(action: &str, body: &Value) -> Result<Self> {
        let origin = body["origin"]
            .as_str()
            .unwrap_or_default()
            .trim()
            .trim_end_matches('/')
            .to_string();
        ensure!(origin.len() <= 512, "地址过长");
        let username = body["username"]
            .as_str()
            .unwrap_or_default()
            .trim()
            .to_ascii_lowercase();
        ensure!(
            (3..=48).contains(&username.len())
                && username
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-')),
            "账号需为 3 至 48 位英文字母、数字、下划线或短横线"
        );
        let password = body["password"]
            .as_str()
            .filter(|s| s.chars().count() >= 12 && s.len() <= 512)
            .context("密码至少 12 个字符，最多 512 字节")?
            .to_owned();
        let salt = format!("nexus-account-v1:{origin}:{username}");
        let (proof, key) = tokio::task::spawn_blocking(move || {
            let mut master = [0u8; 32];
            pbkdf2::derive(
                pbkdf2::PBKDF2_HMAC_SHA256,
                NonZeroU32::new(600_000).expect("nonzero"),
                salt.as_bytes(),
                password.as_bytes(),
                &mut master,
            );
            let derive = |label: &[u8]| {
                B64.encode(digest::digest(&digest::SHA256, &[label, &master].concat()))
            };
            (derive(b"auth-v1"), derive(b"device-v1"))
        })
        .await?;
        let response =
            Wire::authenticate(&origin, action, json!({"username":username,"proof":proof})).await?;
        let token = response["token"]
            .as_str()
            .filter(|s| s.len() == 43)
            .context("账号服务响应无效")?
            .to_string();
        Ok(Self {
            username,
            origin,
            token,
            key,
            receiver: None,
            cancel: CancellationToken::new(),
        })
    }

    pub fn wire(&self) -> Result<Wire> {
        Wire::new(&self.origin, &self.token, &self.key)
    }

    pub fn id(&self) -> String {
        crate::types::sha(self.token.as_bytes())[..24].to_string()
    }

    pub fn announce(&self, config: &Config) -> Result<String> {
        self.wire()?.seal(
            &json!({"secret":config.secret,"target":config.target}),
            "nexus-device-v1",
        )
    }

    async fn discover(&self, wire: &Wire) -> Result<Option<Arc<Link>>> {
        let reply = wire.post("device", json!({})).await?;
        if reply.is_null() {
            return Ok(None);
        }
        let mut info = wire.open(&reply["announcement"], "nexus-device-v1")?;
        let target = serde_json::from_value(info["target"].take())?;
        let config = Config {
            origin: self.origin.clone(),
            token: self.token.clone(),
            secret: info["secret"].as_str().context("接单端密钥无效")?.into(),
            target,
            grant: None,
        };
        Ok(Some(Link::new(config)?))
    }
}

pub(super) async fn follow(app: std::sync::Weak<Workbench>, account: Arc<Account>, wire: Wire) {
    loop {
        let response = tokio::select! {
            _=account.cancel.cancelled()=>return,
            r=account.discover(&wire)=>r,
        };
        {
            let Some(app) = app.upgrade() else { return };
            let mut current = app.nexus_tasks.current.write().await;
            if account.cancel.is_cancelled() {
                return;
            }
            let mut error = app.nexus_tasks.error.write().await;
            match response {
                Ok(next) => {
                    *error = None;
                    if current.as_ref().map(|l| l.id()) != next.as_ref().map(|l| l.id()) {
                        if let Some(old) = current.take() {
                            old.cancel.cancel()
                        }
                        *current = next;
                    }
                }
                Err(e) => {
                    *error = Some(e.to_string());
                }
            }
        }
        tokio::select! {_=account.cancel.cancelled()=>return,_=tokio::time::sleep(Duration::from_secs(6))=>{}}
    }
}
