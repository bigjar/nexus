//! Host path/byte policy around standalone async filesystem operations (zero codex-exec-server dep).
use crate::{runtime::RunContext, types::Permission, workspace::TEXT_LIMIT};
use anyhow::{Result, ensure};
use std::{
    io,
    path::{Path, PathBuf},
};
use tokio::io::AsyncReadExt;

pub(crate) struct Files<'a>(&'a RunContext);

impl<'a> Files<'a> {
    pub fn new(ctx: &'a RunContext) -> Self {
        Self(ctx)
    }

    fn checked(&self, path: &Path, write: bool) -> Result<PathBuf> {
        ensure!(
            !write || self.0.request.permission_mode != Permission::ReadOnly,
            "只读模式禁止修改"
        );
        crate::workspace::project_roots::tool_path_for(
            self.0,
            path.to_str()
                .ok_or_else(|| anyhow::anyhow!("路径不是 UTF-8"))?,
            write,
        )
    }

    pub async fn read(&self, path: &Path) -> Result<Vec<u8>> {
        self.read_limit(path, TEXT_LIMIT).await
    }

    pub async fn read_artifact(&self, path: &Path) -> Result<Vec<u8>> {
        self.read_limit(path, crate::artifacts::FILE_LIMIT).await
    }

    async fn read_limit(&self, path: &Path, limit: usize) -> Result<Vec<u8>> {
        let resolved = self.checked(path, false)?;
        let metadata = tokio::fs::symlink_metadata(&resolved).await?;
        ensure!(
            metadata.file_type().is_file() && metadata.len() <= limit as u64,
            "不是普通文件或文件超过{limit}字节"
        );
        let mut file = tokio::select! {
            biased;
            _ = self.0.cancel.cancelled() => anyhow::bail!("任务已取消"),
            opened = tokio::fs::File::open(&resolved) => opened?,
        };
        let mut bytes = Vec::with_capacity((metadata.len() as usize).min(limit));
        let mut buf = [0u8; 16_384];
        loop {
            let n = tokio::select! {
                biased;
                _ = self.0.cancel.cancelled() => anyhow::bail!("任务已取消"),
                res = file.read(&mut buf) => res?,
            };
            if n == 0 {
                break;
            }
            ensure!(
                bytes.len().saturating_add(n) <= limit,
                "文件超过{limit}字节"
            );
            bytes.extend_from_slice(&buf[..n]);
        }
        Ok(bytes)
    }

    pub async fn read_optional(&self, path: &Path) -> Result<Option<Vec<u8>>> {
        match self.read(path).await {
            Ok(bytes) => Ok(Some(bytes)),
            Err(error)
                if error
                    .downcast_ref::<io::Error>()
                    .is_some_and(|e| e.kind() == io::ErrorKind::NotFound) =>
            {
                Ok(None)
            }
            Err(error) => Err(error),
        }
    }

    pub async fn read_text(&self, path: &Path) -> Result<String> {
        Ok(String::from_utf8(self.read(path).await?)?)
    }

    pub async fn remove(&self, path: &Path) -> Result<()> {
        let resolved = self.checked(path, true)?;
        let metadata = tokio::fs::symlink_metadata(&resolved).await?;
        ensure!(metadata.file_type().is_file(), "只能删除普通文件");
        tokio::fs::remove_file(&resolved).await?;
        Ok(())
    }

    pub async fn create_directory(&self, path: &Path) -> Result<()> {
        let resolved = self.checked(path, true)?;
        tokio::fs::create_dir_all(&resolved).await?;
        Ok(())
    }

    pub fn replace(&self, path: &Path, bytes: &[u8]) -> Result<()> {
        ensure!(bytes.len() <= TEXT_LIMIT, "文件超过 {TEXT_LIMIT} 字节");
        crate::config::atomic_write(&self.checked(path, true)?, bytes, false)
    }

    pub fn rename(&self, source: &Path, destination: &Path) -> Result<()> {
        std::fs::rename(
            self.checked(source, true)?,
            self.checked(destination, true)?,
        )?;
        Ok(())
    }
}
