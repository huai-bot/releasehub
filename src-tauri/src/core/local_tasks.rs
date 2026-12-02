//! User-run commands and selected files are separate from fixed assistant diagnostics.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs::{File, Metadata},
    path::{Path, PathBuf},
    time::Duration,
};
use tokio::sync::{watch, Mutex};
use uuid::Uuid;

const MAX_COMMAND_BYTES: usize = 16_000;
const MANUAL_TIMEOUT: Duration = Duration::from_secs(120);
const DIAGNOSTIC_TIMEOUT: Duration = Duration::from_secs(12);
#[cfg(not(windows))]
const NOT_WINDOWS: &str = "本机 PowerShell 仅在 Windows 桌面版可用。";

#[derive(Clone, Copy, PartialEq, Eq, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum FileKind {
    Script,
    Installer,
}

impl FileKind {
    pub(crate) fn extensions(self) -> &'static [&'static str] {
        match self {
            Self::Script => &["ps1"],
            Self::Installer => &["exe", "msi"],
        }
    }
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum ManualRequest {
    Powershell { command: String },
    Script { id: Uuid },
    ScriptPath { path: String },
    Installer { id: Uuid },
    InstallerPath { path: String },
}

#[derive(Serialize)]
pub(crate) struct FileChoice {
    id: Uuid,
    path: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
enum Status {
    Exited,
    Stopped,
    TimedOut,
    Launched,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ResultView {
    status: Status,
    exit_code: Option<i32>,
    stdout: String,
    stderr: String,
    truncated: bool,
}

struct Selection {
    id: Uuid,
    kind: FileKind,
    path: PathBuf,
    length: u64,
    modified: std::time::SystemTime,
}

#[derive(Default)]
pub(crate) struct LocalTasks {
    picked: Mutex<Option<Selection>>,
    active: Mutex<Option<watch::Sender<bool>>>,
    working: Mutex<()>,
}

impl LocalTasks {
    pub(crate) async fn choose(&self, kind: FileKind, path: PathBuf) -> Result<FileChoice, String> {
        let _working = self.working.try_lock().map_err(|_| "请等待正在运行的本机操作结束。")?;
        let (path, _, meta) = checked_file(&path, kind)?;
        let id = Uuid::new_v4();
        let choice = FileChoice { id, path: path.to_string_lossy().into_owned() };
        let item = Selection {
            id, kind, path, length: meta.len(),
            modified: meta.modified().map_err(|_| "无法识别所选文件的修改时间。")?,
        };
        *self.picked.lock().await = Some(item);
        Ok(choice)
    }

    async fn take(&self, kind: FileKind, id: Uuid) -> Result<(PathBuf, File), String> {
        let item = {
            let mut store = self.picked.lock().await;
            if store.as_ref().is_none_or(|p| p.kind != kind || p.id != id) {
                return Err("没有可运行的文件，请重新选择。".into());
            }
            store.take().ok_or("请重新选择本机文件。")?
        };
        let (path, lock, meta) = checked_file(&item.path, kind)?;
        if path != item.path || meta.len() != item.length || meta.modified().ok() != Some(item.modified) {
            return Err("文件在选择后已变化，请重新选择。".into());
        }
        Ok((path, lock))
    }

    pub(crate) async fn run(&self, request: ManualRequest, data: &Path) -> Result<ResultView, String> {
        let _working = self.working.try_lock().map_err(|_| "已有一项本机操作在运行。")?;
        match request {
            ManualRequest::Installer { id } => {
                let (path, lock) = self.take(FileKind::Installer, id).await?;
                launch_installer(path, lock).await
            }
            ManualRequest::InstallerPath { path } => {
                let (path, lock) = entered_file(&path, FileKind::Installer)?;
                launch_installer(path, lock).await
            }
            request => {
                let (tx, rx) = watch::channel(false);
                *self.active.lock().await = Some(tx);
                let result = async {
                    let (input, cwd, _file_lock) = match request {
                        ManualRequest::Powershell { command } => {
                            let command = command.trim();
                            if command.is_empty() || command.len() > MAX_COMMAND_BYTES || command.contains('\0') {
                                return Err("请输入有效的 PowerShell 命令（最多 16,000 字节）。".into());
                            }
                            let folder = data.join("local-work");
                            match std::fs::create_dir(&folder) {
                                Ok(()) => (),
                                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => (),
                                Err(_) => return Err("无法创建本机命令的工作目录。".into()),
                            }
                            let folder = launch_path(super::update::safe_existing(&folder, true)?);
                            (Input::Code(command.into()), folder, None)
                        }
                        ManualRequest::Script { id } => script_input(self.take(FileKind::Script, id).await?)?,
                        ManualRequest::ScriptPath { path } => script_input(entered_file(&path, FileKind::Script)?)?,
                        ManualRequest::Installer { .. } | ManualRequest::InstallerPath { .. } => unreachable!(),
                    };
                    execute(input, Some(cwd), MANUAL_TIMEOUT, rx, false).await
                }.await;
                self.active.lock().await.take();
                result
            }
        }
    }

    pub(crate) async fn stop(&self) {
        if let Some(run) = self.active.lock().await.as_ref() { run.send_replace(true); }
    }
}

async fn launch_installer(path: PathBuf, file: File) -> Result<ResultView, String> {
    tokio::task::spawn_blocking(move || {
        let _keep_file = file;
        super::windows_probe::launch_in(&path, path.parent()).map_err(|e| e.message)?;
        Ok(ResultView {
            status: Status::Launched, exit_code: None, stdout: String::new(),
            stderr: String::new(), truncated: false,
        })
    }).await.map_err(|_| "无法打开安装向导。")?
}

fn script_input((path, file): (PathBuf, File)) -> Result<(Input, PathBuf, Option<File>), String> {
    let folder = path.parent().ok_or("无法读取脚本所在的目录。")?.to_owned();
    Ok((Input::File(path), folder, Some(file)))
}

fn entered_file(value: &str, kind: FileKind) -> Result<(PathBuf, File), String> {
    let value = value.trim();
    // Windows Explorer's Copy as path wraps the full path in double quotes.
    let path = value.strip_prefix('"').and_then(|inner| inner.strip_suffix('"')).unwrap_or(value);
    if path.is_empty() || path.len() > 4096 || path.contains('"') || path.chars().any(char::is_control) {
        return Err("请粘贴一个完整的本机文件路径，不要带运行参数。".into());
    }
    let (path, file, _) = checked_file(Path::new(path), kind)?;
    Ok((path, file))
}

fn launch_path(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    if let Some(path) = path.to_str().and_then(|s| s.strip_prefix(r"\\?\")) { return PathBuf::from(path); }
    path
}

fn checked_file(path: &Path, kind: FileKind) -> Result<(PathBuf, File, Metadata), String> {
    use std::io::Read;
    if !kind.extensions().iter().any(|ext| path.extension().and_then(|p| p.to_str()).is_some_and(|p| p.eq_ignore_ascii_case(ext))) {
        return Err(match kind { FileKind::Script => "请选择 .ps1 脚本。", FileKind::Installer => "请选择 .exe 或 .msi 安装器。" }.into());
    }
    if !super::windows_probe::local_executable_path(path) { return Err("请选择本机磁盘上的文件，不支持网络路径。".into()); }
    let path = launch_path(super::update::safe_existing(path, false)?);
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options.share_mode(1); // Permit readers; pin the selected content against writes and deletion while starting it.
    }
    let mut file = options.open(&path).map_err(|_| "无法读取所选文件，请检查文件和访问权限。")?;
    let meta = file.metadata().map_err(|_| "无法读取所选文件。")?;
    if !meta.is_file() || meta.len() == 0 || super::update::linked(&meta) { return Err("所选文件为空、是链接或不是普通文件。".into()); }
    if kind == FileKind::Installer {
        let msi = path.extension().and_then(|p| p.to_str()).is_some_and(|s| s.eq_ignore_ascii_case("msi"));
        let signature: &[u8] = if msi { &[0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] } else { b"MZ" };
        let mut bytes = [0u8; 8];
        if file.read_exact(&mut bytes[..signature.len()]).is_err() || &bytes[..signature.len()] != signature {
            return Err("文件内容不是可识别的 Windows 安装包。".into());
        }
    }
    Ok((path, file, meta))
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Diagnostic {
    PowershellVersion,
    WindowsVersion,
    SystemDiskSpace,
}

impl Diagnostic {
    pub(crate) fn title(self) -> &'static str {
        match self {
            Self::PowershellVersion => "查询 Windows PowerShell 版本",
            Self::WindowsVersion => "查询 Windows 系统版本",
            Self::SystemDiskSpace => "查询系统盘可用空间",
        }
    }

    fn code(self) -> &'static str {
        match self {
            Self::PowershellVersion => "[Console]::WriteLine($PSVersionTable.PSVersion.ToString())",
            Self::WindowsVersion => r"$k = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SOFTWARE\Microsoft\Windows NT\CurrentVersion'); [Console]::WriteLine(('{0}.{1}.{2}.{3}' -f $k.GetValue('CurrentMajorVersionNumber'), $k.GetValue('CurrentMinorVersionNumber'), $k.GetValue('CurrentBuildNumber'), $k.GetValue('UBR'))); $k.Dispose()",
            Self::SystemDiskSpace => "$d = [IO.DriveInfo]::new([IO.Path]::GetPathRoot([Environment]::SystemDirectory)); [Console]::WriteLine($d.AvailableFreeSpace.ToString([Globalization.CultureInfo]::InvariantCulture)); [Console]::WriteLine($d.TotalSize.ToString([Globalization.CultureInfo]::InvariantCulture))",
        }
    }

    fn result(self, s: &str) -> Option<(String, Value)> {
        let s = s.trim();
        match self {
            Self::PowershellVersion | Self::WindowsVersion => {
                let parts = s.split('.').collect::<Vec<_>>();
                if !(2..=4).contains(&parts.len()) || parts.iter().any(|v| v.is_empty() || !v.bytes().all(|b| b.is_ascii_digit()) || v.parse::<u32>().is_err()) { return None; }
                Some((format!("版本：{s}"), json!({"version":s})))
            }
            Self::SystemDiskSpace => {
                let mut lines = s.lines();
                let free = lines.next()?.parse::<u64>().ok()?;
                let total = lines.next()?.parse::<u64>().ok()?;
                if lines.next().is_some() || free > total || total == 0 { return None; }
                let gib = 1024f64.powi(3);
                Some((format!("可用 {:.1} GiB，总计 {:.1} GiB。", free as f64 / gib, total as f64 / gib), json!({"freeBytes":free,"totalBytes":total})))
            }
        }
    }

    pub(crate) async fn run(self) -> Result<(String, Value), String> {
        // The model can choose an enum value, never code, arguments, a path, a process, or an endpoint.
        let (_keep, stop) = watch::channel(false);
        let view = execute(Input::Code(self.code().into()), None, DIAGNOSTIC_TIMEOUT, stop, true).await?;
        if view.status != Status::Exited || view.exit_code != Some(0) || view.truncated {
            return Err("本机诊断未完成。".into());
        }
        self.result(&view.stdout).ok_or_else(|| "本机诊断没有返回可识别的结果。".into())
    }
}

// The manual and diagnostic paths share pipes and process handling, but no user text ever enters the diagnostic path.
enum Input { Code(String), File(PathBuf) }

#[cfg(not(windows))]
async fn execute(_input: Input, _: Option<PathBuf>, _: Duration, _: watch::Receiver<bool>, _: bool) -> Result<ResultView, String> {
    Err(NOT_WINDOWS.into())
}

#[cfg(windows)]
async fn execute(input: Input, cwd: Option<PathBuf>, deadline: Duration, mut stop: watch::Receiver<bool>, diagnostic: bool) -> Result<ResultView, String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use std::process::Stdio;
    use tokio::{io::{AsyncRead, AsyncReadExt}, time::{timeout_at, Instant}};
    use windows_sys::Win32::{Globalization::{MultiByteToWideChar, CP_OEMCP}, System::SystemInformation::GetSystemDirectoryW};

    fn system_dir() -> Result<PathBuf, String> {
        use std::{ffi::OsString, os::windows::ffi::OsStringExt};
        let mut path = [0u16; 32768];
        let n = unsafe { GetSystemDirectoryW(path.as_mut_ptr(), path.len() as u32) } as usize;
        if n == 0 || n >= path.len() { return Err("无法定位 Windows 的系统目录。".into()); }
        Ok(PathBuf::from(OsString::from_wide(&path[..n])))
    }

    const CAPACITY: usize = 24 * 1024;
    async fn drain<I: AsyncRead + Unpin>(mut pipe: I) -> (Vec<u8>, bool) {
        let mut out = Vec::new();
        let mut buf = [0u8; 4096];
        let mut cut = false;
        loop {
            let n = match pipe.read(&mut buf).await { Ok(0) => break, Ok(n) => n, Err(_) => return (out, true) };
            let take = n.min(CAPACITY - out.len());
            out.extend_from_slice(&buf[..take]);
            cut |= n != take;
        }
        (out, cut)
    }

    async fn receive(task: tokio::task::JoinHandle<(Vec<u8>, bool)>, by: Instant) -> (Vec<u8>, bool) {
        let mut task = task;
        match timeout_at(by, &mut task).await {
            Ok(Ok(result)) => result,
            _ => { task.abort(); (Vec::new(), true) }
        }
    }

    fn readable(bytes: &[u8]) -> String {
        let bytes = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes);
        if let Ok(s) = std::str::from_utf8(bytes) { return s.into(); }
        let mut text = vec![0u16; bytes.len()];
        let len = unsafe { MultiByteToWideChar(CP_OEMCP, 0, bytes.as_ptr(), bytes.len() as i32, text.as_mut_ptr(), text.len() as i32) };
        if len > 0 { String::from_utf16_lossy(&text[..len as usize]) } else { String::from_utf8_lossy(bytes).into_owned() }
    }

    let system = system_dir()?;
    let shell = system.join(r"WindowsPowerShell\v1.0\powershell.exe");
    let working_dir = cwd.as_deref().unwrap_or(&system);
    let mut child = tokio::process::Command::new(shell);
    child.current_dir(working_dir).args(["-NoLogo", "-NoProfile", "-NonInteractive", "-OutputFormat", "Text"])
        .creation_flags(0x08000000).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    if diagnostic {
        let windows = system.parent().ok_or("Windows 系统目录无效。")?;
        child.env_clear().env("SystemRoot", windows).env("WINDIR", windows).env("PATH", &system);
    }
    match input {
        Input::Code(code) => {
            let header = "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n$ErrorActionPreference = 'Stop'\n";
            let unicode: Vec<u8> = header.encode_utf16().chain(code.encode_utf16()).flat_map(u16::to_le_bytes).collect();
            let encoded = STANDARD.encode(unicode);
            if encoded.len() >= 30_000 { return Err("命令太长，请保存为 .ps1 后选择脚本运行。".into()); }
            child.arg("-EncodedCommand").arg(encoded);
        }
        Input::File(path) => { child.arg("-File").arg(path); }
    }
    if *stop.borrow() {
        return Ok(ResultView { status: Status::Stopped, exit_code: None, stdout: String::new(), stderr: String::new(), truncated: false });
    }
    let mut child = child.spawn().map_err(|_| "无法启动 Windows PowerShell，请检查系统组件。")?;
    let stdout = tokio::spawn(drain(child.stdout.take().ok_or("无法读取 PowerShell 输出。")?));
    let stderr = tokio::spawn(drain(child.stderr.take().ok_or("无法读取 PowerShell 错误输出。")?));
    let (status, exit_code) = tokio::select! {
        biased;
        _ = stop.wait_for(|value| *value) => (Status::Stopped, None),
        _ = tokio::time::sleep(deadline) => (Status::TimedOut, None),
        result = child.wait() => (Status::Exited, result.map_err(|_| "无法读取 PowerShell 退出状态。")?.code()),
    };
    if status != Status::Exited {
        child.kill().await.map_err(|_| "无法停止这次 PowerShell 进程。")?;
    }
    let by = Instant::now() + Duration::from_secs(1);
    let ((stdout, first), (stderr, second)) = tokio::join!(receive(stdout, by), receive(stderr, by));
    Ok(ResultView { status, exit_code, stdout: readable(&stdout), stderr: readable(&stderr), truncated: first || second })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn diagnostic_results_are_only_bounded_facts() {
        for value in ["5.1\nother", "5.1.1.2.3", "C:\\private", "5.1.bad", "５.１"] {
            assert!(Diagnostic::PowershellVersion.result(value).is_none());
        }
        assert_eq!(Diagnostic::WindowsVersion.result("10.0.26100.6000\n").unwrap().1, json!({"version":"10.0.26100.6000"}));
        assert_eq!(Diagnostic::SystemDiskSpace.result("99\r\n100\r\n").unwrap().1, json!({"freeBytes":99,"totalBytes":100}));
        assert!(Diagnostic::SystemDiskSpace.result("101\n100").is_none());
    }

    #[tokio::test]
    async fn selected_file_cannot_be_reused_or_changed_after_the_picker() {
        let tmp = tempfile::tempdir().unwrap();
        let tasks = LocalTasks::default();
        let path = tmp.path().join("fixture.ps1");
        std::fs::write(&path, b"Write-Output 'ONE'").unwrap();
        let selected = tasks.choose(FileKind::Script, path.clone()).await.unwrap();
        assert!(tasks.take(FileKind::Installer, selected.id).await.is_err());
        std::fs::write(&path, b"Write-Output 'TWO-CHANGED'").unwrap();
        assert!(tasks.take(FileKind::Script, selected.id).await.err().unwrap().contains("已变化"));
        let selected = tasks.choose(FileKind::Script, path).await.unwrap();
        assert!(tasks.take(FileKind::Script, Uuid::new_v4()).await.is_err());
        assert!(tasks.take(FileKind::Script, selected.id).await.is_ok());
        assert!(tasks.take(FileKind::Script, selected.id).await.is_err());
    }

    #[test]
    fn pasted_paths_accept_explorer_quotes_but_not_arguments_or_relative_paths() {
        let tmp = tempfile::tempdir().unwrap();
        let expected = tmp.path().join("local script.ps1");
        std::fs::write(&expected, b"Write-Output 'OK'").unwrap();
        let displayed = expected.to_string_lossy();
        assert!(entered_file(&format!(" \"{displayed}\" "), FileKind::Script).is_ok());
        assert!(entered_file(&format!("\"{displayed}\" -Flag"), FileKind::Script).is_err());
        assert!(entered_file(&displayed, FileKind::Installer).is_err());
        assert!(entered_file("local script.ps1", FileKind::Script).is_err());
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn stopping_current_powershell_releases_the_runner() {
        let tmp = tempfile::tempdir().unwrap();
        let local = LocalTasks::default();
        let run = local.run(ManualRequest::Powershell { command: "Start-Sleep -Seconds 20".into() }, tmp.path());
        let cancel = async {
            let start = std::time::Instant::now();
            while local.active.lock().await.is_none() {
                assert!(start.elapsed() < Duration::from_secs(5));
                tokio::task::yield_now().await;
            }
            local.stop().await;
        };
        let (result, ()) = tokio::join!(run, cancel);
        assert_eq!(result.unwrap().status, Status::Stopped);
        assert!(local.active.lock().await.is_none());
        let (_keep, stop) = watch::channel(false);
        let result = execute(Input::Code("Start-Sleep -Seconds 20".into()), None, Duration::from_millis(200), stop, true).await.unwrap();
        assert_eq!(result.status, Status::TimedOut);
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn windows_runs_user_command_script_and_fixed_diagnostics() {
        let tmp = tempfile::tempdir().unwrap();
        let local = LocalTasks::default();
        let result = local.run(ManualRequest::Powershell { command: "Write-Output '追新 测试'; [Console]::Error.WriteLine('diagnostic')".into() }, tmp.path()).await.unwrap();
        assert_eq!(result.status, Status::Exited);
        assert_eq!(result.exit_code, Some(0));
        assert_eq!(result.stdout.trim(), "追新 测试");
        assert!(result.stderr.contains("diagnostic"));
        let script = tmp.path().join("benign script.ps1");
        std::fs::write(&script, b"Write-Output 'SCRIPT-OK'\r\n").unwrap();
        let file = local.choose(FileKind::Script, script).await.unwrap();
        let result = local.run(ManualRequest::Script { id:file.id }, tmp.path()).await.unwrap();
        // Respect a host execution policy that disables or requires signing scripts.
        if result.exit_code == Some(0) { assert_eq!(result.stdout.trim(), "SCRIPT-OK"); }
        else { assert!(!result.stderr.trim().is_empty()); }
        for task in [Diagnostic::PowershellVersion, Diagnostic::WindowsVersion, Diagnostic::SystemDiskSpace] { assert!(task.run().await.is_ok(), "{task:?}"); }
    }
}
