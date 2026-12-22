//! Standalone core protocol types for external Codex CLI & Nexus host boundaries.
use crate::path::AbsolutePathBuf;
use anyhow::Result;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fmt;
use std::path::PathBuf;
use uuid::Uuid;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct ThreadId(Uuid);

impl ThreadId {
    pub fn new() -> Self {
        Self(Uuid::new_v4())
    }

    pub fn from_string(s: &str) -> Result<Self> {
        let uuid = Uuid::parse_str(s.trim())
            .map_err(|err| anyhow::anyhow!("无效的会话 UUID ({s}): {err}"))?;
        Ok(Self(uuid))
    }

    pub fn as_uuid(&self) -> Uuid {
        self.0
    }
}

impl Default for ThreadId {
    fn default() -> Self {
        Self::new()
    }
}

impl fmt::Display for ThreadId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.0)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct ToolName {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub namespace: Option<String>,
    pub name: String,
}

impl ToolName {
    pub fn plain(name: impl Into<String>) -> Self {
        Self {
            namespace: None,
            name: name.into(),
        }
    }

    pub fn namespaced(namespace: impl Into<String>, name: impl Into<String>) -> Self {
        Self {
            namespace: Some(namespace.into()),
            name: name.into(),
        }
    }
}

impl fmt::Display for ToolName {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.namespace {
            Some(ns) if !ns.is_empty() => write!(f, "{ns}:{}", self.name),
            _ => f.write_str(&self.name),
        }
    }
}

pub mod auth {
    use super::*;

    #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum AuthMode {
        ApiKey,
        Chatgpt,
        ChatgptAuthTokens,
        Headers,
        AgentIdentity,
        PersonalAccessToken,
        BedrockApiKey,
        BedrockAccessKeys,
    }
}

pub mod config_types {
    use super::*;

    #[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "kebab-case")]
    pub enum WindowsSandboxLevel {
        #[default]
        Disabled,
        RestrictedToken,
        Elevated,
    }
}

pub mod dynamic_tools {
    use super::*;

    #[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
    #[serde(rename_all = "camelCase")]
    pub struct DynamicToolFunctionSpec {
        pub name: String,
        pub description: String,
        pub input_schema: Value,
        #[serde(default)]
        pub defer_loading: bool,
    }

    #[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
    #[serde(tag = "type", rename_all = "snake_case")]
    pub enum DynamicToolSpec {
        Function(DynamicToolFunctionSpec),
    }

    impl DynamicToolSpec {
        pub fn name(&self) -> &str {
            match self {
                Self::Function(f) => &f.name,
            }
        }
    }
}

pub mod permissions {
    use super::*;

    #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "kebab-case")]
    pub enum FileSystemAccessMode {
        Read,
        Write,
        None,
        Deny,
    }

    #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "kebab-case")]
    pub enum FileSystemSpecialPath {
        Minimal,
        Root,
    }

    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(tag = "type", rename_all = "snake_case")]
    pub enum FileSystemPath {
        Path { path: AbsolutePathBuf },
        Special { value: FileSystemSpecialPath },
        GlobPattern { pattern: String },
    }

    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    pub struct FileSystemSandboxEntry {
        pub path: FileSystemPath,
        pub access: FileSystemAccessMode,
    }

    impl FileSystemSandboxEntry {
        pub fn new(path: FileSystemPath, access: FileSystemAccessMode) -> Self {
            Self { path, access }
        }
    }

    #[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
    pub struct FileSystemSandboxPolicy {
        pub entries: Vec<FileSystemSandboxEntry>,
        pub full_access: bool,
    }

    impl FileSystemSandboxPolicy {
        pub fn restricted(entries: Vec<FileSystemSandboxEntry>) -> Self {
            Self {
                entries,
                full_access: false,
            }
        }

        pub fn unrestricted() -> Self {
            Self {
                entries: Vec::new(),
                full_access: true,
            }
        }

        pub fn get_readable_roots_with_cwd(&self, _cwd: &std::path::Path) -> Vec<AbsolutePathBuf> {
            self.entries
                .iter()
                .filter(|e| {
                    matches!(
                        e.access,
                        FileSystemAccessMode::Read | FileSystemAccessMode::Write
                    )
                })
                .filter_map(|e| match &e.path {
                    FileSystemPath::Path { path } => Some(path.clone()),
                    _ => None,
                })
                .collect()
        }

        pub fn can_read_local_path_with_cwd(
            &self,
            target: &std::path::Path,
            cwd: &std::path::Path,
        ) -> bool {
            if self.full_access {
                return true;
            }
            let denied = self.entries.iter().any(|e| {
                matches!(
                    e.access,
                    FileSystemAccessMode::Deny | FileSystemAccessMode::None
                ) && matches!(&e.path, FileSystemPath::Path { path } if target.starts_with(path.as_path()))
            });
            if denied {
                return false;
            }
            self.get_readable_roots_with_cwd(cwd)
                .iter()
                .any(|root| target.starts_with(root.as_path()))
        }
    }

    #[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "kebab-case")]
    pub enum NetworkSandboxPolicy {
        #[default]
        Restricted,
        Enabled,
    }
}

pub mod models {
    use super::permissions::{FileSystemSandboxPolicy, NetworkSandboxPolicy};
    use super::*;

    #[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
    pub enum PermissionProfile {
        #[default]
        Disabled,
        Restricted {
            file_system: FileSystemSandboxPolicy,
            network: NetworkSandboxPolicy,
        },
    }

    impl PermissionProfile {
        pub fn from_runtime_permissions(
            fs: &FileSystemSandboxPolicy,
            network: NetworkSandboxPolicy,
        ) -> Self {
            if fs.full_access && network == NetworkSandboxPolicy::Enabled {
                Self::Disabled
            } else {
                Self::Restricted {
                    file_system: fs.clone(),
                    network,
                }
            }
        }

        pub fn file_system_sandbox_policy(&self) -> FileSystemSandboxPolicy {
            match self {
                Self::Disabled => FileSystemSandboxPolicy::unrestricted(),
                Self::Restricted { file_system, .. } => file_system.clone(),
            }
        }

        pub fn network_sandbox_policy(&self) -> NetworkSandboxPolicy {
            match self {
                Self::Disabled => NetworkSandboxPolicy::Enabled,
                Self::Restricted { network, .. } => *network,
            }
        }
    }
}

pub mod request_permissions {
    use super::permissions::{FileSystemAccessMode, FileSystemPath, FileSystemSandboxEntry};
    use super::*;

    #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum PermissionGrantScope {
        Turn,
        Session,
    }

    #[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
    pub struct NetworkPermissionRequest {
        #[serde(default)]
        pub enabled: Option<bool>,
    }

    #[derive(Clone, Debug, Default, PartialEq, Eq)]
    pub struct FileSystemPermissionRequest {
        pub entries: Vec<FileSystemSandboxEntry>,
    }

    impl<'de> Deserialize<'de> for FileSystemPermissionRequest {
        fn deserialize<D>(deserializer: D) -> std::result::Result<Self, D::Error>
        where
            D: serde::Deserializer<'de>,
        {
            let value = Value::deserialize(deserializer)?;
            let mut entries = Vec::new();
            if let Some(arr) = value.get("entries").and_then(Value::as_array) {
                for item in arr {
                    let entry: FileSystemSandboxEntry =
                        serde_json::from_value(item.clone()).map_err(serde::de::Error::custom)?;
                    entries.push(entry);
                }
            }
            for (field, mode) in [
                ("read", FileSystemAccessMode::Read),
                ("write", FileSystemAccessMode::Write),
            ] {
                if let Some(arr) = value.get(field).and_then(Value::as_array) {
                    for p in arr {
                        let s = p
                            .as_str()
                            .ok_or_else(|| serde::de::Error::custom("path must be a string"))?;
                        let abs = AbsolutePathBuf::from_absolute_path(s)
                            .map_err(serde::de::Error::custom)?;
                        entries.push(FileSystemSandboxEntry::new(
                            FileSystemPath::Path { path: abs },
                            mode,
                        ));
                    }
                }
            }
            Ok(Self { entries })
        }
    }

    #[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
    pub struct RequestedPermissions {
        #[serde(default)]
        pub file_system: Option<FileSystemPermissionRequest>,
        #[serde(default)]
        pub network: Option<NetworkPermissionRequest>,
    }

    #[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
    pub struct RequestPermissionsArgs {
        #[serde(default)]
        pub reason: Option<String>,
        pub permissions: RequestedPermissions,
    }
}

pub mod plan_tool {
    use super::*;

    #[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum StepStatus {
        Pending,
        InProgress,
        Completed,
    }

    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    pub struct PlanItemArg {
        pub step: String,
        pub status: StepStatus,
    }

    #[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
    pub struct UpdatePlanArgs {
        #[serde(default)]
        pub explanation: Option<String>,
        #[serde(default)]
        pub plan: Vec<PlanItemArg>,
    }
}

pub mod request_user_input {
    use super::*;

    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    pub struct RequestUserInputQuestionOption {
        pub label: String,
        pub description: String,
    }

    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    pub struct RequestUserInputQuestion {
        pub id: String,
        pub header: String,
        pub question: String,
        #[serde(default)]
        pub is_other: bool,
        #[serde(default)]
        pub is_secret: bool,
        #[serde(default)]
        pub options: Option<Vec<RequestUserInputQuestionOption>>,
    }

    #[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
    pub struct RequestUserInputArgs {
        #[serde(default)]
        pub questions: Vec<RequestUserInputQuestion>,
    }

    #[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
    pub struct RequestUserInputAnswer {
        #[serde(default)]
        pub answers: Vec<String>,
    }

    #[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
    pub struct RequestUserInputResponse {
        #[serde(default)]
        pub answers: std::collections::HashMap<String, RequestUserInputAnswer>,
    }
}

pub mod error {
    use super::*;

    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    pub struct CodexErrorDetails {
        pub message: String,
    }

    #[derive(Clone, Debug)]
    pub enum SandboxErr {
        Denied {
            output: String,
        },
        Timeout {
            duration: std::time::Duration,
        },
        Signal(i32),
        Other(String),
    }

    impl fmt::Display for SandboxErr {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            match self {
                Self::Denied { output } => write!(f, "sandbox denied: {output}"),
                Self::Timeout { duration } => write!(f, "command timed out after {duration:?}"),
                Self::Signal(sig) => write!(f, "terminated by signal {sig}"),
                Self::Other(msg) => f.write_str(msg),
            }
        }
    }

    impl std::error::Error for SandboxErr {}

    #[derive(Clone, Debug)]
    pub enum CodexErr {
        InvalidRequest(String),
        Sandbox(SandboxErr),
        Other(String),
    }

    impl fmt::Display for CodexErr {
        fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
            match self {
                Self::InvalidRequest(msg) => write!(f, "invalid request: {msg}"),
                Self::Sandbox(err) => write!(f, "{err}"),
                Self::Other(msg) => f.write_str(msg),
            }
        }
    }

    impl std::error::Error for CodexErr {}
}

pub mod protocol {
    use super::*;

    #[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum MemoryVersion {
        #[default]
        V1,
        V2,
    }

    #[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum ThreadMemoryMode {
        #[default]
        Enabled,
        Disabled,
    }

    #[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "SCREAMING_SNAKE_CASE")]
    pub enum Product {
        #[default]
        #[serde(alias = "codex", alias = "Codex")]
        Codex,
        #[serde(alias = "nexus", alias = "Nexus")]
        Nexus,
        #[serde(other)]
        Other,
    }

    #[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "kebab-case")]
    pub enum AskForApproval {
        #[default]
        OnRequest,
        Untrusted,
        Never,
    }

    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum SubAgentSource {
        ThreadSpawn {
            parent_thread_id: ThreadId,
            depth: i32,
            #[serde(default)]
            agent_nickname: Option<String>,
            #[serde(default)]
            agent_role: Option<String>,
        },
        Other(String),
    }

    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum SessionSource {
        Cli,
        VSCode,
        Exec,
        Mcp,
        Custom(String),
        SubAgent(SubAgentSource),
        #[serde(other)]
        Unknown,
    }

    #[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum HookRunStatus {
        #[default]
        Completed,
        Blocked,
        Stopped,
        Failed,
        Cancelled,
        Skipped,
    }

    #[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
    pub struct HookRunSummary {
        #[serde(default)]
        pub id: String,
        #[serde(default)]
        pub event_name: String,
        #[serde(default)]
        pub handler_type: String,
        #[serde(default)]
        pub status: HookRunStatus,
        #[serde(default)]
        pub status_message: Option<String>,
        #[serde(default)]
        pub duration_ms: i64,
        #[serde(default)]
        pub entries: Vec<Value>,
    }

    #[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
    pub struct HookCompletedEvent {
        #[serde(default)]
        pub turn_id: Option<String>,
        #[serde(default)]
        pub run: HookRunSummary,
    }

    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(rename_all = "snake_case")]
    pub enum CodexErrorInfo {
        ContextWindowExceeded,
        UsageLimitExceeded,
        RateLimitExceeded,
        HttpConnectionFailed { http_status_code: Option<u16> },
        ResponseStreamConnectionFailed { http_status_code: Option<u16> },
        InternalServerError,
        Unauthorized,
        BadRequest,
        SandboxError,
        ResponseStreamDisconnected { http_status_code: Option<u16> },
        ResponseTooManyFailedAttempts { http_status_code: Option<u16> },
        ServerOverloaded,
        Other,
    }

    #[derive(Clone, Debug, Serialize, Deserialize)]
    pub enum EventMsg {
        ExecCommandOutputDelta {
            call_id: String,
            stream: String,
            chunk: Vec<u8>,
        },
        Other(Value),
    }

    #[derive(Clone, Debug, Serialize, Deserialize)]
    pub struct Event {
        pub id: String,
        pub msg: EventMsg,
    }

    #[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
    #[serde(tag = "type", rename_all = "kebab-case")]
    pub enum SandboxPolicy {
        DangerFullAccess,
        ReadOnly {
            #[serde(default)]
            network_access: bool,
        },
        WorkspaceWrite {
            #[serde(default)]
            writable_roots: Vec<PathBuf>,
            #[serde(default)]
            network_access: bool,
        },
    }

    impl Default for SandboxPolicy {
        fn default() -> Self {
            Self::ReadOnly {
                network_access: false,
            }
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum SandboxType {
    #[default]
    None,
    MacosSeatbelt,
    LinuxSeccomp,
    WindowsRestrictedToken,
}
