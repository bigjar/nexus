//! Standalone HTTP & credential store abstraction types replacing codex-exec-server / codex-config / codex-http-client.
use futures::{Stream, future::BoxFuture};
use serde::{Deserialize, Serialize};
use std::pin::Pin;
use std::task::{Context, Poll};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OAuthCredentialsStoreMode {
    #[default]
    File,
    Keyring,
    Auto,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthKeyringBackendKind {
    #[default]
    Auto,
    File,
    Os,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum OutboundProxyPolicy {
    #[default]
    RespectSystemProxy,
    NoProxy,
}

#[derive(Clone, Debug, Default)]
pub struct HttpClientFactory {
    policy: OutboundProxyPolicy,
}

impl HttpClientFactory {
    pub fn new(policy: OutboundProxyPolicy) -> Self {
        Self { policy }
    }

    pub fn build(&self) -> Result<reqwest::Client, reqwest::Error> {
        let mut builder = reqwest::Client::builder();
        if matches!(self.policy, OutboundProxyPolicy::NoProxy) {
            builder = builder.no_proxy();
        }
        builder.build()
    }
}

#[derive(Debug)]
pub enum ExecServerError {
    HttpRequest(String),
    Protocol(String),
    Io(std::io::Error),
}

impl std::fmt::Display for ExecServerError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::HttpRequest(msg) => write!(f, "http request error: {msg}"),
            Self::Protocol(msg) => write!(f, "protocol error: {msg}"),
            Self::Io(err) => write!(f, "io error: {err}"),
        }
    }
}

impl std::error::Error for ExecServerError {}

impl From<std::io::Error> for ExecServerError {
    fn from(value: std::io::Error) -> Self {
        Self::Io(value)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HttpHeader {
    pub name: String,
    pub value: String,
    #[serde(default)]
    pub value_env_var: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub struct HttpRequestBody(pub Vec<u8>);

impl HttpRequestBody {
    pub fn into_inner(self) -> Vec<u8> {
        self.0
    }
}

impl From<Vec<u8>> for HttpRequestBody {
    fn from(value: Vec<u8>) -> Self {
        Self(value)
    }
}

#[derive(Clone, Debug)]
pub struct HttpRequestParams {
    pub method: String,
    pub url: String,
    pub headers: Vec<HttpHeader>,
    pub body: Option<HttpRequestBody>,
    pub timeout_ms: Option<u64>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(untagged)]
pub enum McpServerTransportConfig {
    Stdio {
        command: String,
        #[serde(default)]
        args: Vec<String>,
        #[serde(default)]
        env: Option<std::collections::HashMap<String, String>>,
        #[serde(default)]
        cwd: Option<std::path::PathBuf>,
    },
    StreamableHttp {
        url: String,
        #[serde(default)]
        bearer_token_env_var: Option<String>,
        #[serde(default)]
        http_headers: Option<std::collections::HashMap<String, String>>,
    },
}

pub struct HttpResponseBodyStream {
    inner: Pin<Box<dyn Stream<Item = Result<Vec<u8>, ExecServerError>> + Send>>,
}

impl HttpResponseBodyStream {
    pub fn from_stream<S, B, E>(stream: S) -> Self
    where
        S: Stream<Item = Result<B, E>> + Send + 'static,
        B: Into<Vec<u8>> + 'static,
        E: Into<ExecServerError> + 'static,
    {
        use futures::StreamExt;
        Self {
            inner: Box::pin(stream.map(|res| res.map(Into::into).map_err(Into::into))),
        }
    }

    pub fn from_chunks(chunks: Vec<Vec<u8>>) -> Self {
        Self {
            inner: Box::pin(futures::stream::iter(chunks.into_iter().map(Ok))),
        }
    }

    pub async fn recv(&mut self) -> Result<Option<Vec<u8>>, ExecServerError> {
        use futures::StreamExt;
        self.inner.next().await.transpose()
    }

    pub async fn collect_bytes(mut self) -> Result<Vec<u8>, ExecServerError> {
        let mut out = Vec::new();
        while let Some(chunk) = self.recv().await? {
            out.extend_from_slice(&chunk);
        }
        Ok(out)
    }
}

impl Stream for HttpResponseBodyStream {
    type Item = Result<Vec<u8>, ExecServerError>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        self.inner.as_mut().poll_next(cx)
    }
}

pub struct HttpRequestResponse {
    pub status: u16,
    pub headers: Vec<HttpHeader>,
    pub body: HttpRequestBody,
}

pub trait HttpClient: Send + Sync {
    fn http_request(
        &self,
        params: HttpRequestParams,
    ) -> BoxFuture<'_, Result<HttpRequestResponse, ExecServerError>>;

    fn http_request_stream(
        &self,
        params: HttpRequestParams,
    ) -> BoxFuture<'_, Result<(HttpRequestResponse, HttpResponseBodyStream), ExecServerError>>;
}
