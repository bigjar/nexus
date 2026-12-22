use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use std::fmt;
use std::ops::Deref;
use std::path::{Path, PathBuf};
use url::Url;

/// A `PathBuf` guaranteed to be absolute.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct AbsolutePathBuf(PathBuf);

impl AbsolutePathBuf {
    pub fn from_absolute_path(path: impl AsRef<Path>) -> Result<Self> {
        let p = path.as_ref();
        ensure!(
            p.is_absolute(),
            "path must be absolute: {}",
            p.display()
        );
        Ok(Self(p.to_path_buf()))
    }

    pub fn try_from(path: PathBuf) -> Result<Self> {
        Self::from_absolute_path(path)
    }

    pub fn as_path(&self) -> &Path {
        &self.0
    }

    pub fn into_path_buf(self) -> PathBuf {
        self.0
    }

    pub fn join(&self, path: impl AsRef<Path>) -> Self {
        Self(self.0.join(path))
    }

    pub fn parent(&self) -> Option<Self> {
        self.0.parent().map(|p| Self(p.to_path_buf()))
    }

    pub fn to_path_buf(&self) -> PathBuf {
        self.0.clone()
    }
}

impl Deref for AbsolutePathBuf {
    type Target = Path;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl AsRef<Path> for AbsolutePathBuf {
    fn as_ref(&self) -> &Path {
        &self.0
    }
}

impl From<AbsolutePathBuf> for PathBuf {
    fn from(value: AbsolutePathBuf) -> Self {
        value.0
    }
}

impl TryFrom<PathBuf> for AbsolutePathBuf {
    type Error = anyhow::Error;

    fn try_from(value: PathBuf) -> Result<Self> {
        Self::from_absolute_path(value)
    }
}

impl fmt::Display for AbsolutePathBuf {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.0.display())
    }
}

/// Canonical `file://` URI wrapper over an absolute filesystem path.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(transparent)]
pub struct PathUri(String);

impl PathUri {
    pub fn from_abs_path(path: &AbsolutePathBuf) -> Self {
        let uri = Url::from_file_path(path.as_path())
            .map(|u| u.to_string())
            .unwrap_or_else(|()| format!("file://{}", path.as_path().display()));
        Self(uri)
    }

    pub fn from_host_native_path(path: impl AsRef<Path>) -> Result<Self> {
        let abs = AbsolutePathBuf::from_absolute_path(path)?;
        Ok(Self::from_abs_path(&abs))
    }

    pub fn to_abs_path(&self) -> Result<AbsolutePathBuf> {
        let url = Url::parse(&self.0)
            .map_err(|err| anyhow::anyhow!("invalid path URI {}: {err}", self.0))?;
        let path = url
            .to_file_path()
            .map_err(|()| anyhow::anyhow!("URI is not a local file path: {}", self.0))?;
        AbsolutePathBuf::from_absolute_path(path)
    }

    pub fn join(&self, rel: impl AsRef<Path>) -> Result<Self> {
        let base = self.to_abs_path()?;
        Ok(Self::from_abs_path(&base.join(rel)))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl fmt::Display for PathUri {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}
