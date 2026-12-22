//! Standalone PTY process spawner backed by `portable-pty` + `libc`.
use anyhow::Result;
use portable_pty::{CommandBuilder, MasterPty, PtySize, native_pty_system};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::{mpsc, oneshot};

pub mod process_group {
    pub fn kill_process_group_by_pid(pid: u32) -> std::io::Result<()> {
        #[cfg(unix)]
        {
            let pgid = unsafe { libc::getpgid(pid as libc::pid_t) };
            let target = if pgid > 1 { pgid } else { pid as libc::pid_t };
            let rc = unsafe { libc::kill(-target, libc::SIGKILL) };
            if rc != 0 {
                let _ = unsafe { libc::kill(pid as libc::pid_t, libc::SIGKILL) };
            }
            Ok(())
        }
        #[cfg(not(unix))]
        {
            let _ = pid;
            Ok(())
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TerminalSize {
    pub rows: u16,
    pub cols: u16,
}

#[derive(Clone, Copy, Debug)]
pub enum ChildFds<'a> {
    Attached(&'a [i32]),
}

pub struct ProcessHandle {
    writer_tx: mpsc::Sender<Vec<u8>>,
    master: Arc<Mutex<Box<dyn MasterPty + Send>>>,
    killer: Arc<Mutex<Option<Box<dyn portable_pty::ChildKiller + Send + Sync>>>>,
    exited: Arc<AtomicBool>,
    exit_code: Arc<AtomicI32>,
    has_code: Arc<AtomicBool>,
    child_pid: Option<u32>,
}

impl ProcessHandle {
    pub fn writer_sender(&self) -> mpsc::Sender<Vec<u8>> {
        self.writer_tx.clone()
    }

    pub fn has_exited(&self) -> bool {
        self.exited.load(Ordering::SeqCst)
    }

    pub fn exit_code(&self) -> Option<i32> {
        self.has_code
            .load(Ordering::SeqCst)
            .then(|| self.exit_code.load(Ordering::SeqCst))
    }

    pub fn resize(&self, size: TerminalSize) -> Result<()> {
        let master = self
            .master
            .lock()
            .map_err(|_| anyhow::anyhow!("PTY master lock poisoned"))?;
        master.resize(PtySize {
            rows: size.rows,
            cols: size.cols,
            pixel_width: 0,
            pixel_height: 0,
        })?;
        Ok(())
    }

    pub fn terminate(&self) {
        if let Some(pid) = self.child_pid {
            let _ = process_group::kill_process_group_by_pid(pid);
        }
        if let Ok(mut guard) = self.killer.lock()
            && let Some(mut killer) = guard.take()
        {
            let _ = killer.kill();
        }
    }
}

pub struct SpawnedPty {
    pub session: ProcessHandle,
    pub stdout_rx: mpsc::Receiver<Vec<u8>>,
    pub stderr_rx: mpsc::Receiver<Vec<u8>>,
    pub exit_rx: oneshot::Receiver<Option<i32>>,
}

pub async fn spawn_pty_process(
    program: &str,
    args: &[String],
    cwd: &Path,
    env: &HashMap<String, String>,
    _arg0: &Option<String>,
    size: TerminalSize,
    _fds: ChildFds<'_>,
) -> Result<SpawnedPty> {
    let pty_system = native_pty_system();
    let pair = pty_system.openpty(PtySize {
        rows: size.rows,
        cols: size.cols,
        pixel_width: 0,
        pixel_height: 0,
    })?;

    let mut cmd = CommandBuilder::new(program);
    cmd.args(args);
    cmd.cwd(cwd);
    cmd.env_clear();
    for (k, v) in env {
        cmd.env(k, v);
    }

    let mut child = pair.slave.spawn_command(cmd)?;
    let child_pid = child.process_id();
    let killer = child.clone_killer();
    drop(pair.slave);

    let mut reader = pair.master.try_clone_reader()?;
    let mut writer = pair.master.take_writer()?;

    let (stdout_tx, stdout_rx) = mpsc::channel::<Vec<u8>>(128);
    let (_stderr_tx, stderr_rx) = mpsc::channel::<Vec<u8>>(1);
    let (writer_tx, mut writer_rx) = mpsc::channel::<Vec<u8>>(128);
    let (exit_tx, exit_rx) = oneshot::channel::<Option<i32>>();

    let exited = Arc::new(AtomicBool::new(false));
    let exit_code = Arc::new(AtomicI32::new(0));
    let has_code = Arc::new(AtomicBool::new(false));

    // Reader thread (blocking read on PTY master)
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if stdout_tx.blocking_send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
                Err(_) => break,
            }
        }
    });

    // Writer thread
    std::thread::spawn(move || {
        while let Some(bytes) = writer_rx.blocking_recv() {
            if writer.write_all(&bytes).is_err() {
                break;
            }
            let _ = writer.flush();
        }
    });

    // Waiter thread
    let exited_wait = exited.clone();
    let exit_code_wait = exit_code.clone();
    let has_code_wait = has_code.clone();
    std::thread::spawn(move || {
        let code = child
            .wait()
            .ok()
            .map(|status| status.exit_code() as i32);
        if let Some(c) = code {
            exit_code_wait.store(c, Ordering::SeqCst);
            has_code_wait.store(true, Ordering::SeqCst);
        }
        exited_wait.store(true, Ordering::SeqCst);
        let _ = exit_tx.send(code);
    });

    Ok(SpawnedPty {
        session: ProcessHandle {
            writer_tx,
            master: Arc::new(Mutex::new(pair.master)),
            killer: Arc::new(Mutex::new(Some(killer))),
            exited,
            exit_code,
            has_code,
            child_pid,
        },
        stdout_rx,
        stderr_rx,
        exit_rx,
    })
}
