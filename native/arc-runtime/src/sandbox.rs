use arc_validators::security::redact_secrets;
use std::env;
use std::fs;
use std::io::Read;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

#[cfg(unix)]
use std::os::unix::process::CommandExt;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
#[cfg(windows)]
const CREATE_SUSPENDED: u32 = 0x0000_0004;

const MAX_OUTPUT_BYTES: usize = 256 * 1024;
const ALLOWLIST_ENV_KEYS: [&str; 9] = [
    "PATH",
    "SYSTEMROOT",
    "WINDIR",
    "COMSPEC",
    "PATHEXT",
    "HOME",
    "USERPROFILE",
    "LANG",
    "LC_ALL",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SandboxProfile {
    pub platform: &'static str,
    pub mechanism: &'static str,
    pub restrictions: Vec<&'static str>,
}

pub fn current_profile() -> SandboxProfile {
    if cfg!(windows) {
        SandboxProfile {
            platform: "windows",
            mechanism: "env-allowlist+workspace-cwd+verified-scratch+win32-job-object+CREATE_NO_WINDOW",
            restrictions: vec![
                "allowlisted environment variables only",
                "workspace working directory and symlink-verified scratch temp",
                "no child window creation",
                "fail-closed win32 job-object process-tree termination",
                "R007 and 6+4 PAN output redaction",
            ],
        }
    } else if cfg!(unix) {
        SandboxProfile {
            platform: if cfg!(target_os = "linux") {
                "linux"
            } else if cfg!(target_os = "macos") {
                "macos"
            } else {
                "unix"
            },
            mechanism: "env-allowlist+workspace-cwd+verified-scratch+process-group",
            restrictions: vec![
                "allowlisted environment variables only",
                "workspace working directory and symlink-verified scratch temp",
                "isolated process group termination",
                "R007 and 6+4 PAN output redaction",
            ],
        }
    } else {
        SandboxProfile {
            platform: "generic",
            mechanism: "env-allowlist+workspace-cwd+verified-scratch",
            restrictions: vec![
                "allowlisted environment variables only",
                "workspace working directory and symlink-verified scratch temp",
                "R007 and 6+4 PAN output redaction",
            ],
        }
    }
}

pub fn validate_command(argv: &[String], workspace: &Path) -> Result<(), String> {
    if argv.is_empty() {
        return Err("empty argv".to_string());
    }
    if argv[0].trim().is_empty() {
        return Err("empty executable".to_string());
    }
    for arg in argv {
        if arg.contains('\0') {
            return Err("nul byte in command argument".to_string());
        }
    }
    if workspace.as_os_str().is_empty() {
        return Err("empty workspace path".to_string());
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SandboxExecResult {
    pub exit_code: i32,
    pub timed_out: bool,
    pub stdout: String,
    pub stderr: String,
    pub duration_ms: u64,
}

struct BoundedPipeReader {
    buf: Arc<Mutex<Vec<u8>>>,
    done_rx: mpsc::Receiver<()>,
}

fn spawn_bounded_reader<R: Read + Send + 'static>(mut reader: R) -> BoundedPipeReader {
    let buf = Arc::new(Mutex::new(Vec::new()));
    let buf_clone = Arc::clone(&buf);
    let (done_tx, done_rx) = mpsc::channel();
    thread::spawn(move || {
        let mut chunk = [0u8; 4096];
        while let Ok(n) = reader.read(&mut chunk) {
            if n == 0 {
                break;
            }
            if let Ok(mut guard) = buf_clone.lock() {
                let rem = MAX_OUTPUT_BYTES.saturating_sub(guard.len());
                if rem > 0 {
                    guard.extend_from_slice(&chunk[..n.min(rem)]);
                }
            }
        }
        let _ = done_tx.send(());
    });
    BoundedPipeReader { buf, done_rx }
}

impl BoundedPipeReader {
    fn collect_until(self, deadline: Instant) -> Vec<u8> {
        let rem = deadline.saturating_duration_since(Instant::now());
        if rem.is_zero() {
            let _ = self.done_rx.try_recv();
        } else {
            let _ = self.done_rx.recv_timeout(rem);
        }
        match self.buf.lock() {
            Ok(guard) => guard.clone(),
            Err(poisoned) => poisoned.into_inner().clone(),
        }
    }
}

#[cfg(windows)]
#[allow(unsafe_code)]
#[link(name = "ntdll")]
extern "system" {
    fn NtResumeProcess(process_handle: windows_sys::Win32::Foundation::HANDLE) -> i32;
}

#[cfg(windows)]
struct WinJobGuard {
    handle: windows_sys::Win32::Foundation::HANDLE,
}

#[cfg(windows)]
#[allow(unsafe_code)]
impl WinJobGuard {
    fn attach_child(child: &std::process::Child) -> Option<Self> {
        use std::os::windows::io::AsRawHandle;
        use windows_sys::Win32::System::JobObjects::{
            AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
            SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        unsafe {
            let job = CreateJobObjectW(std::ptr::null(), std::ptr::null());
            if job.is_null() {
                return None;
            }
            let guard = Self { handle: job };
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok_info = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                (&info as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if ok_info == 0 {
                return None;
            }
            let proc_handle = child.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE;
            if AssignProcessToJobObject(job, proc_handle) == 0 {
                return None;
            }
            Some(guard)
        }
    }

    fn resume_child(child: &std::process::Child) -> bool {
        use std::os::windows::io::AsRawHandle;
        let proc_handle = child.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE;
        unsafe { NtResumeProcess(proc_handle) >= 0 }
    }

    fn terminate(&self) {
        if !self.handle.is_null() {
            unsafe {
                let _ = windows_sys::Win32::System::JobObjects::TerminateJobObject(self.handle, 1);
            }
        }
    }
}

#[cfg(windows)]
#[allow(unsafe_code)]
impl Drop for WinJobGuard {
    fn drop(&mut self) {
        if !self.handle.is_null() {
            unsafe {
                let _ = windows_sys::Win32::Foundation::CloseHandle(self.handle);
            }
        }
    }
}

#[cfg(not(windows))]
struct WinJobGuard;

#[cfg(not(windows))]
impl WinJobGuard {
    fn attach_child(_child: &std::process::Child) -> Option<Self> {
        None
    }

    fn terminate(&self) {}
}

fn terminate_remaining_members(child_id: u32, job: Option<&WinJobGuard>) {
    if let Some(j) = job {
        j.terminate();
    }
    #[cfg(unix)]
    {
        let pgid = format!("-{}", child_id);
        let _ = Command::new("kill")
            .args(["-KILL", &pgid])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(windows)]
    if job.is_none() {
        let pid = child_id.to_string();
        let mut tk = Command::new("taskkill");
        tk.args(["/PID", &pid, "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW);
        let _ = tk.status();
    }
}

fn kill_child_tree(child: &mut std::process::Child, job: Option<&WinJobGuard>) {
    terminate_remaining_members(child.id(), job);
    let _ = child.kill();
    let _ = child.wait();
}

/// Execute a subprocess confined to `workspace`, with an empty allowlisted environment,
/// isolated `scratch/` temporary directory, Windows `CREATE_NO_WINDOW`, wall-clock timeout,
/// and fail-closed `R007` + `6+4` PAN redaction on stdout/stderr.
pub fn execute_sandboxed(
    argv: &[String],
    workspace: &Path,
    timeout: Duration,
) -> Result<SandboxExecResult, String> {
    validate_command(argv, workspace)?;
    let canon_ws = fs::canonicalize(workspace)
        .map_err(|e| format!("sandbox workspace does not exist ({}): {e}", workspace.display()))?;
    if !canon_ws.is_dir() {
        return Err("sandbox workspace must be a directory".to_string());
    }
    let scratch_dir = canon_ws.join("scratch");
    if let Ok(meta) = fs::symlink_metadata(&scratch_dir) {
        if meta.file_type().is_symlink() {
            return Err("sandbox scratch directory cannot be a symbolic link or junction".to_string());
        }
    }
    fs::create_dir_all(&scratch_dir)
        .map_err(|e| format!("failed to create sandbox scratch directory: {e}"))?;
    let scratch_meta = fs::symlink_metadata(&scratch_dir)
        .map_err(|e| format!("failed to inspect sandbox scratch directory: {e}"))?;
    if scratch_meta.file_type().is_symlink() {
        return Err("sandbox scratch directory cannot be a symbolic link or junction".to_string());
    }
    let canon_scratch = fs::canonicalize(&scratch_dir)
        .map_err(|e| format!("failed to canonicalize sandbox scratch directory: {e}"))?;
    if !canon_scratch.starts_with(&canon_ws) {
        return Err("sandbox scratch directory resolved outside workspace".to_string());
    }

    let mut cmd = Command::new(&argv[0]);
    if argv.len() > 1 {
        cmd.args(&argv[1..]);
    }
    cmd.current_dir(&canon_ws)
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    for key in ALLOWLIST_ENV_KEYS {
        if let Ok(val) = env::var(key) {
            cmd.env(key, val);
        }
    }
    cmd.env("TEMP", &canon_scratch);
    cmd.env("TMP", &canon_scratch);
    cmd.env("TMPDIR", &canon_scratch);
    cmd.env("ARC_SANDBOX_SCRATCH", &canon_scratch);
    cmd.env("ARC_SANDBOX", "1");

    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);

    #[cfg(unix)]
    cmd.process_group(0);

    let started = Instant::now();
    let deadline = started + timeout;
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("sandbox spawn failed for {}: {e}", argv[0]))?;
    let job_guard = WinJobGuard::attach_child(&child);
    #[cfg(windows)]
    if job_guard.is_none() {
        kill_child_tree(&mut child, None);
        return Err("failed to attach suspended sandbox process to Win32 Job Object".to_string());
    }
    let stdout_reader = child.stdout.take().map(spawn_bounded_reader);
    let stderr_reader = child.stderr.take().map(spawn_bounded_reader);

    #[cfg(windows)]
    if !WinJobGuard::resume_child(&child) {
        kill_child_tree(&mut child, job_guard.as_ref());
        return Err("failed to resume sandbox process after Win32 Job Object attachment".to_string());
    }

    let child_id = child.id();
    let mut timed_out = false;
    let exit_code = loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                // Terminate any remaining job/process-group descendants immediately so inherited stdout/stderr pipes close.
                terminate_remaining_members(child_id, job_guard.as_ref());
                break status.code().unwrap_or(-1);
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    timed_out = true;
                    kill_child_tree(&mut child, job_guard.as_ref());
                    break -1;
                }
                let rem = deadline.saturating_duration_since(Instant::now());
                thread::sleep(rem.min(Duration::from_millis(15)));
            }
            Err(e) => {
                kill_child_tree(&mut child, job_guard.as_ref());
                return Err(format!("sandbox wait failed: {e}"));
            }
        }
    };

    // Enforce one hard wall-clock deadline across child waiting AND reader collection.
    let out_bytes = stdout_reader
        .map(|r| r.collect_until(deadline))
        .unwrap_or_default();
    let err_bytes = stderr_reader
        .map(|r| r.collect_until(deadline))
        .unwrap_or_default();

    Ok(SandboxExecResult {
        exit_code,
        timed_out,
        stdout: redact_secrets(&String::from_utf8_lossy(&out_bytes)).0,
        stderr: redact_secrets(&String::from_utf8_lossy(&err_bytes)).0,
        duration_ms: started.elapsed().as_millis() as u64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn test_profile_non_empty() {
        let profile = current_profile();
        assert!(!profile.platform.is_empty());
        assert!(!profile.mechanism.is_empty());
        assert!(!profile.restrictions.is_empty());
    }

    #[test]
    fn test_validate_command_checks() {
        let ws = PathBuf::from(".");
        assert!(validate_command(&[], &ws).is_err());
        assert!(validate_command(&["echo\0hi".to_string()], &ws).is_err());
        assert!(validate_command(&["echo".to_string(), "ok".to_string()], &ws).is_ok());
    }

    #[test]
    fn test_execute_sandboxed_allowlists_env_and_redacts_secrets() {
        let tmp = { let p = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../build/test-tmp"); let _ = std::fs::create_dir_all(&p); p }.join(format!("arc-runtime-sbx-{}", std::process::id()));
        let _ = fs::create_dir_all(&tmp);
        env::set_var("ARC_TEST_UNLISTED_SECRET_VAR", "top-secret-env");

        let fake_sk = concat!("sk", "-proj-abcdefghijklmnopqrstuvwxyz123456");
        let argv = if cfg!(windows) {
            vec![
                "cmd".to_string(),
                "/C".to_string(),
                format!("echo tok={fake_sk} env=%ARC_TEST_UNLISTED_SECRET_VAR%"),
            ]
        } else {
            vec![
                "sh".to_string(),
                "-c".to_string(),
                format!("echo tok={fake_sk} env=$ARC_TEST_UNLISTED_SECRET_VAR"),
            ]
        };

        let res = execute_sandboxed(&argv, &tmp, Duration::from_secs(10)).expect("sandbox run");
        assert_eq!(res.exit_code, 0);
        assert!(!res.timed_out);
        assert!(res.stdout.contains("[REDACTED:R007]"));
        assert!(!res.stdout.contains(fake_sk));
        assert!(!res.stdout.contains("top-secret-env"));

        // Verify wall-clock timeout terminates the spawned command tree (including background child/grandchild) cleanly via Win32 Job Object
        let slow_argv = if cfg!(windows) {
            vec![
                "cmd".to_string(),
                "/C".to_string(),
                "start /B ping -n 15 127.0.0.1 > nul & ping -n 15 127.0.0.1 > nul".to_string(),
            ]
        } else {
            vec!["sh".to_string(), "-c".to_string(), "sleep 5 & sleep 5".to_string()]
        };
        let timed = execute_sandboxed(&slow_argv, &tmp, Duration::from_millis(180))
            .expect("sandbox timeout run");
        assert!(timed.timed_out);
        assert_eq!(timed.exit_code, -1);
        assert!(timed.duration_ms < 2500, "job-object tree termination took too long: {} ms", timed.duration_ms);

        // Verify immediate descendant spawned at t=0 inheriting stdout/stderr cannot escape pre-resume Job assignment or hang reader drain after direct child exit
        let detach_argv = if cfg!(windows) {
            vec![
                "cmd".to_string(),
                "/C".to_string(),
                "start /B ping -n 15 127.0.0.1 & echo parent-done".to_string(),
            ]
        } else {
            vec![
                "sh".to_string(),
                "-c".to_string(),
                "sleep 10 & echo parent-done".to_string(),
            ]
        };
        let detached = execute_sandboxed(&detach_argv, &tmp, Duration::from_millis(1800))
            .expect("sandbox immediate descendant run");
        assert!(!detached.timed_out);
        assert_eq!(detached.exit_code, 0);
        assert!(detached.stdout.contains("parent-done"));
        assert!(
            detached.duration_ms < 2000,
            "immediate descendant held pipes or escaped job: {} ms",
            detached.duration_ms
        );

        let _ = fs::remove_dir_all(&tmp);
    }
}
