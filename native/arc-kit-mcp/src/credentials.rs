#![forbid(unsafe_code)]

use std::io::Read;
use std::process::{Child, Command, Output, Stdio};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;

const MAX_NAME_LEN: usize = 128;
const MAX_SECRET_BYTES: usize = 2560;
pub const SUBPROCESS_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_SUBPROCESS_OUTPUT_BYTES: u64 = 65_536;

fn terminate_child_tree(child: &mut Child) {
    #[cfg(windows)]
    {
        let pid = child.id().to_string();
        let mut tk = Command::new("taskkill");
        tk.args(["/PID", &pid, "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(0x0800_0000);
        let _ = tk.status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

pub(crate) fn wait_child_with_timeout(
    mut child: Child,
    timeout: Duration,
    err_context: &str,
) -> Result<Output, String> {
    let stdout_handle = child.stdout.take().map(|out| {
        thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = out.take(MAX_SUBPROCESS_OUTPUT_BYTES).read_to_end(&mut buf);
            buf
        })
    });
    let stderr_handle = child.stderr.take().map(|err| {
        thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = err.take(MAX_SUBPROCESS_OUTPUT_BYTES).read_to_end(&mut buf);
            buf
        })
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    terminate_child_tree(&mut child);
                    return Err(format!(
                        "{err_context}: credential subprocess timed out after {}ms",
                        timeout.as_millis()
                    ));
                }
                thread::sleep(Duration::from_millis(15));
            }
            Err(err) => {
                terminate_child_tree(&mut child);
                return Err(format!("{err_context}: failed polling subprocess: {err}"));
            }
        }
    };

    let stdout = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let stderr = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();

    Ok(Output {
        status,
        stdout,
        stderr,
    })
}

pub fn backend_name() -> &'static str {
    #[cfg(windows)]
    {
        "windows-credential-manager"
    }
    #[cfg(target_os = "linux")]
    {
        "linux-secret-service"
    }
    #[cfg(target_os = "macos")]
    {
        "macos-keychain"
    }
    #[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
    {
        "memory"
    }
}

pub fn validate_inputs(service: &str, key: &str, value: Option<&str>) -> Result<(), String> {
    validate_name("service", service)?;
    validate_name("key", key)?;
    if let Some(secret) = value {
        validate_secret(secret)?;
    }
    Ok(())
}

pub fn set_secret(service: &str, key: &str, value: &str) -> Result<(), String> {
    validate_name("service", service)?;
    validate_name("key", key)?;
    validate_secret(value)?;
    let hex = hex_encode(value.as_bytes());
    platform::set_secret(service, key, &hex)
}

pub fn get_secret(service: &str, key: &str) -> Result<Option<String>, String> {
    validate_name("service", service)?;
    validate_name("key", key)?;
    let hex = platform::get_secret(service, key)?;
    match hex {
        None => Ok(None),
        Some(hex) => {
            let bytes = hex_decode(&hex)
                .map_err(|_| "OS credential store returned invalid hex data".to_string())?;
            let secret = String::from_utf8(bytes)
                .map_err(|_| "OS credential store returned invalid UTF-8 data".to_string())?;
            Ok(Some(secret))
        }
    }
}

pub fn delete_secret(service: &str, key: &str) -> Result<bool, String> {
    validate_name("service", service)?;
    validate_name("key", key)?;
    platform::delete_secret(service, key)
}

fn validate_name(field: &str, value: &str) -> Result<(), String> {
    if value.is_empty() || value.trim().len() != value.len() {
        return Err(format!(
            "{field} must be non-empty without leading or trailing whitespace"
        ));
    }
    if value.len() > MAX_NAME_LEN {
        return Err(format!("{field} must be at most {MAX_NAME_LEN} characters"));
    }
    let bytes = value.as_bytes();
    if !bytes[0].is_ascii_alphanumeric() {
        return Err(format!(
            "{field} must start with an ASCII letter or digit"
        ));
    }
    if !bytes
        .iter()
        .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b'-'))
    {
        return Err(format!(
            "{field} must contain only ASCII [A-Za-z0-9_.-]"
        ));
    }
    Ok(())
}

fn validate_secret(value: &str) -> Result<(), String> {
    if value.len() > MAX_SECRET_BYTES {
        return Err(format!(
            "secret must be at most {MAX_SECRET_BYTES} bytes"
        ));
    }
    Ok(())
}

fn target_name(service: &str, key: &str) -> String {
    format!("arc-harness:{service}:{key}")
}

fn hex_encode(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        out.push(HEX[(byte >> 4) as usize] as char);
        out.push(HEX[(byte & 0x0f) as usize] as char);
    }
    out
}

fn hex_decode(hex: &str) -> Result<Vec<u8>, String> {
    if hex.len() % 2 != 0 {
        return Err("invalid hex payload length".to_string());
    }
    let mut out = Vec::with_capacity(hex.len() / 2);
    let bytes = hex.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let hi = hex_nibble(bytes[i])?;
        let lo = hex_nibble(bytes[i + 1])?;
        out.push((hi << 4) | lo);
        i += 2;
    }
    Ok(out)
}

fn hex_nibble(byte: u8) -> Result<u8, String> {
    match byte {
        b'0'..=b'9' => Ok(byte - b'0'),
        b'a'..=b'f' => Ok(byte - b'a' + 10),
        b'A'..=b'F' => Ok(byte - b'A' + 10),
        _ => Err("invalid hex digit".to_string()),
    }
}

#[cfg(windows)]
mod platform {
    use super::{target_name, wait_child_with_timeout, SUBPROCESS_TIMEOUT};
    use std::io::Write;
    use std::os::windows::process::CommandExt;
    use std::path::{Path, PathBuf};
    use std::process::{Command, Stdio};

    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    const CRED_TYPE_CSHARP: &str = r#"
Add-Type -TypeDefinition @"
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class ArcCredNative {
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    public struct CREDENTIAL {
        public uint Flags;
        public uint Type;
        public string TargetName;
        public string Comment;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
        public uint CredentialBlobSize;
        public IntPtr CredentialBlob;
        public uint Persist;
        public uint AttributeCount;
        public IntPtr Attributes;
        public string TargetAlias;
        public string UserName;
    }

    [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool CredWrite([In] ref CREDENTIAL userCredential, [In] uint flags);

    [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool CredRead(string target, uint type, uint reservedFlag, out IntPtr credentialPtr);

    [DllImport("advapi32.dll", EntryPoint = "CredDeleteW", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern bool CredDelete(string target, uint type, uint flags);

    [DllImport("advapi32.dll", EntryPoint = "CredFree", SetLastError = true)]
    public static extern void CredFree([In] IntPtr cred);

    public static void WriteGeneric(string target, string userName, byte[] blob) {
        IntPtr blobPtr = IntPtr.Zero;
        try {
            if (blob.Length > 0) {
                blobPtr = Marshal.AllocHGlobal(blob.Length);
                Marshal.Copy(blob, 0, blobPtr, blob.Length);
            }
            CREDENTIAL cred = new CREDENTIAL {
                Flags = 0,
                Type = 1,
                TargetName = target,
                Comment = null,
                CredentialBlobSize = (uint)blob.Length,
                CredentialBlob = blobPtr,
                Persist = 2,
                AttributeCount = 0,
                Attributes = IntPtr.Zero,
                TargetAlias = null,
                UserName = userName
            };
            if (!CredWrite(ref cred, 0)) {
                throw new Win32Exception(Marshal.GetLastWin32Error());
            }
        } finally {
            if (blobPtr != IntPtr.Zero) {
                if (blob.Length > 0) {
                    Marshal.Copy(new byte[blob.Length], 0, blobPtr, blob.Length);
                }
                Marshal.FreeHGlobal(blobPtr);
            }
        }
    }

    public static byte[] ReadGeneric(string target) {
        IntPtr credPtr;
        if (!CredRead(target, 1, 0, out credPtr)) {
            int err = Marshal.GetLastWin32Error();
            if (err == 1168) {
                return null;
            }
            throw new Win32Exception(err);
        }
        try {
            CREDENTIAL cred = (CREDENTIAL)Marshal.PtrToStructure(credPtr, typeof(CREDENTIAL));
            byte[] blob = new byte[cred.CredentialBlobSize];
            if (cred.CredentialBlobSize > 0 && cred.CredentialBlob != IntPtr.Zero) {
                Marshal.Copy(cred.CredentialBlob, blob, 0, (int)cred.CredentialBlobSize);
            }
            return blob;
        } finally {
            CredFree(credPtr);
        }
    }

    public static bool DeleteGeneric(string target) {
        if (!CredDelete(target, 1, 0)) {
            int err = Marshal.GetLastWin32Error();
            if (err == 1168) {
                return false;
            }
            throw new Win32Exception(err);
        }
        return true;
    }
}
"@
"#;

    fn powershell_path() -> PathBuf {
        if let Some(root) = std::env::var_os("SystemRoot") {
            let candidate = Path::new(&root)
                .join("System32")
                .join("WindowsPowerShell")
                .join("v1.0")
                .join("powershell.exe");
            if candidate.exists() {
                return candidate;
            }
        }
        PathBuf::from("powershell.exe")
    }

    fn run_powershell(
        script: &str,
        stdin_text: Option<&str>,
        target: &str,
        user: Option<&str>,
        err_context: &str,
    ) -> Result<String, String> {
        let mut command = Command::new(powershell_path());
        command
            .creation_flags(CREATE_NO_WINDOW)
            .args(["-NoProfile", "-NonInteractive", "-Command", script])
            .env("ARC_CRED_TARGET", target)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(user) = user {
            command.env("ARC_CRED_USER", user);
        }
        if stdin_text.is_some() {
            command.stdin(Stdio::piped());
        } else {
            command.stdin(Stdio::null());
        }
        let mut child = command
            .spawn()
            .map_err(|err| format!("{err_context}: failed to spawn powershell: {err}"))?;
        if let Some(text) = stdin_text {
            if let Some(mut stdin) = child.stdin.take() {
                let _ = stdin.write_all(text.as_bytes());
            }
        }
        let output = wait_child_with_timeout(child, SUBPROCESS_TIMEOUT, err_context)?;
        if !output.status.success() {
            return Err(format!(
                "{err_context}: credential operation failed with exit code {}",
                output.status.code().unwrap_or(-1)
            ));
        }
        let stdout = String::from_utf8(output.stdout)
            .map_err(|_| format!("{err_context}: invalid output encoding"))?;
        Ok(stdout.trim_end_matches(&['\r', '\n'][..]).to_string())
    }

    pub fn set_secret(service: &str, key: &str, hex: &str) -> Result<(), String> {
        let target = target_name(service, key);
        let script = format!(
            "$ErrorActionPreference = 'Stop';\n\
             {CRED_TYPE_CSHARP}\n\
             $target = $env:ARC_CRED_TARGET;\n\
             $user = $env:ARC_CRED_USER;\n\
             $hex = [Console]::In.ReadToEnd().Trim();\n\
             if ($hex.Length % 2 -ne 0) {{ throw 'invalid hex input' }}\n\
             $bytes = New-Object byte[] ($hex.Length / 2);\n\
             for ($i = 0; $i -lt $bytes.Length; $i++) {{\n\
                 $bytes[$i] = [Convert]::ToByte($hex.Substring($i * 2, 2), 16);\n\
             }}\n\
             [ArcCredNative]::WriteGeneric($target, $user, $bytes);\n"
        );
        run_powershell(
            &script,
            Some(hex),
            &target,
            Some(key),
            "Windows Credential Manager write",
        )?;
        Ok(())
    }

    pub fn get_secret(service: &str, key: &str) -> Result<Option<String>, String> {
        let target = target_name(service, key);
        let script = format!(
            "$ErrorActionPreference = 'Stop';\n\
             {CRED_TYPE_CSHARP}\n\
             $target = $env:ARC_CRED_TARGET;\n\
             $blob = [ArcCredNative]::ReadGeneric($target);\n\
             if ($null -eq $blob) {{\n\
                 [Console]::Out.Write('NOT_FOUND');\n\
             }} else {{\n\
                 $hex = ([System.BitConverter]::ToString($blob)).Replace('-', '').ToLowerInvariant();\n\
                 [Console]::Out.Write('FOUND:' + $hex);\n\
             }}\n"
        );
        let stdout = run_powershell(
            &script,
            None,
            &target,
            None,
            "Windows Credential Manager read",
        )?;
        if stdout == "NOT_FOUND" {
            return Ok(None);
        }
        if let Some(hex) = stdout.strip_prefix("FOUND:") {
            return Ok(Some(hex.to_string()));
        }
        Err("Windows Credential Manager read: unexpected response".to_string())
    }

    pub fn delete_secret(service: &str, key: &str) -> Result<bool, String> {
        let target = target_name(service, key);
        let script = format!(
            "$ErrorActionPreference = 'Stop';\n\
             {CRED_TYPE_CSHARP}\n\
             $target = $env:ARC_CRED_TARGET;\n\
             $deleted = [ArcCredNative]::DeleteGeneric($target);\n\
             if ($deleted) {{ [Console]::Out.Write('DELETED'); }} else {{ [Console]::Out.Write('NOT_FOUND'); }}\n"
        );
        let stdout = run_powershell(
            &script,
            None,
            &target,
            None,
            "Windows Credential Manager delete",
        )?;
        match stdout.as_str() {
            "DELETED" => Ok(true),
            "NOT_FOUND" => Ok(false),
            _ => Err("Windows Credential Manager delete: unexpected response".to_string()),
        }
    }
}

#[cfg(target_os = "linux")]
mod platform {
    use super::{wait_child_with_timeout, SUBPROCESS_TIMEOUT};
    use std::io::Write;
    use std::process::{Command, Stdio};

    pub fn set_secret(service: &str, key: &str, hex: &str) -> Result<(), String> {
        let mut child = Command::new("secret-tool")
            .args([
                "store",
                "--label=Arc Harness",
                "--",
                "service",
                service,
                "key",
                key,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|err| format!("Linux Secret Service: failed to spawn secret-tool: {err}"))?;
        let write_result = if let Some(mut stdin) = child.stdin.take() {
            stdin.write_all(hex.as_bytes())
        } else {
            Ok(())
        };
        let output = wait_child_with_timeout(child, SUBPROCESS_TIMEOUT, "Linux Secret Service")?;
        if !output.status.success() {
            return Err(
                "Linux Secret Service: secret-tool store failed".to_string(),
            );
        }
        let _ = write_result;
        Ok(())
    }

    pub fn get_secret(service: &str, key: &str) -> Result<Option<String>, String> {
        let child = Command::new("secret-tool")
            .args(["lookup", "--", "service", service, "key", key])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|err| format!("Linux Secret Service: failed to spawn secret-tool: {err}"))?;
        let output = wait_child_with_timeout(child, SUBPROCESS_TIMEOUT, "Linux Secret Service")?;
        if output.status.success() {
            let mut text = String::from_utf8(output.stdout)
                .map_err(|_| "Linux Secret Service: invalid UTF-8 hex output".to_string())?;
            if text.ends_with('\n') {
                text.pop();
                if text.ends_with('\r') {
                    text.pop();
                }
            }
            return Ok(Some(text));
        }
        if output.status.code() == Some(1) && output.stderr.is_empty() {
            return Ok(None);
        }
        Err(format!(
            "Linux Secret Service: secret-tool lookup failed with exit code {}",
            output.status.code().unwrap_or(-1)
        ))
    }

    pub fn delete_secret(service: &str, key: &str) -> Result<bool, String> {
        let child = Command::new("secret-tool")
            .args(["clear", "--", "service", service, "key", key])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|err| format!("Linux Secret Service: failed to spawn secret-tool: {err}"))?;
        let output = wait_child_with_timeout(child, SUBPROCESS_TIMEOUT, "Linux Secret Service")?;
        if output.status.success() {
            return Ok(true);
        }
        if output.status.code() == Some(1) && output.stderr.is_empty() {
            return Ok(false);
        }
        Err(format!(
            "Linux Secret Service: secret-tool clear failed with exit code {}",
            output.status.code().unwrap_or(-1)
        ))
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::{wait_child_with_timeout, SUBPROCESS_TIMEOUT};
    use std::io::Write;
    use std::process::{Command, Stdio};

    const ERR_SEC_ITEM_NOT_FOUND: i32 = 44;

    pub fn set_secret(service: &str, key: &str, hex: &str) -> Result<(), String> {
        let command_line = format!(
            "add-generic-password -U -a {key} -s {service} -w {hex}\n"
        );
        let mut child = Command::new("security")
            .arg("-i")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|err| format!("macOS Keychain: failed to spawn security: {err}"))?;
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(command_line.as_bytes());
        }
        let output = wait_child_with_timeout(child, SUBPROCESS_TIMEOUT, "macOS Keychain")?;
        if output.status.success() {
            Ok(())
        } else {
            Err("macOS Keychain: add-generic-password failed".to_string())
        }
    }

    pub fn get_secret(service: &str, key: &str) -> Result<Option<String>, String> {
        let child = Command::new("security")
            .args(["find-generic-password", "-a", key, "-s", service, "-w"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|err| format!("macOS Keychain: failed to spawn security: {err}"))?;
        let output = wait_child_with_timeout(child, SUBPROCESS_TIMEOUT, "macOS Keychain")?;
        if output.status.success() {
            let mut text = String::from_utf8(output.stdout)
                .map_err(|_| "macOS Keychain: invalid UTF-8 hex output".to_string())?;
            if text.ends_with('\n') {
                text.pop();
            }
            return Ok(Some(text));
        }
        if output.status.code() == Some(ERR_SEC_ITEM_NOT_FOUND) {
            return Ok(None);
        }
        Err(format!(
            "macOS Keychain: find-generic-password failed with exit code {}",
            output.status.code().unwrap_or(-1)
        ))
    }

    pub fn delete_secret(service: &str, key: &str) -> Result<bool, String> {
        let child = Command::new("security")
            .args(["delete-generic-password", "-a", key, "-s", service])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|err| format!("macOS Keychain: failed to spawn security: {err}"))?;
        let output = wait_child_with_timeout(child, SUBPROCESS_TIMEOUT, "macOS Keychain")?;
        if output.status.success() {
            return Ok(true);
        }
        if output.status.code() == Some(ERR_SEC_ITEM_NOT_FOUND) {
            return Ok(false);
        }
        Err(format!(
            "macOS Keychain: delete-generic-password failed with exit code {}",
            output.status.code().unwrap_or(-1)
        ))
    }
}

#[cfg(not(any(windows, target_os = "linux", target_os = "macos")))]
mod platform {
    pub fn set_secret(_service: &str, _key: &str, _hex: &str) -> Result<(), String> {
        Err("OS credential store is not available on this target".to_string())
    }

    pub fn get_secret(_service: &str, _key: &str) -> Result<Option<String>, String> {
        Err("OS credential store is not available on this target".to_string())
    }

    pub fn delete_secret(_service: &str, _key: &str) -> Result<bool, String> {
        Err("OS credential store is not available on this target".to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validate_name_accepts_valid_identifiers() {
        assert!(validate_name("service", "arc-harness").is_ok());
        assert!(validate_name("key", "ssh_key.prod-01").is_ok());
        assert!(validate_name("service", &"a".repeat(MAX_NAME_LEN)).is_ok());
    }

    #[test]
    fn validate_name_rejects_empty_whitespace_too_long_and_bad_chars() {
        assert!(validate_name("service", "").is_err());
        assert!(validate_name("service", "   ").is_err());
        assert!(validate_name("service", " leading").is_err());
        assert!(validate_name("service", "trailing ").is_err());
        assert!(validate_name("service", "has space").is_err());
        assert!(validate_name("service", &"x".repeat(MAX_NAME_LEN + 1)).is_err());
        assert!(validate_name("key", "line\nbreak").is_err());
        assert!(validate_name("key", "carriage\rreturn").is_err());
        assert!(validate_name("key", "tab\tchar").is_err());
        assert!(validate_name("key", "null\0byte").is_err());
        assert!(validate_name("key", "bad/slash").is_err());
        assert!(validate_name("key", "non_ascii_é").is_err());
        assert!(validate_name("key", "-leading-dash").is_err());
        assert!(validate_name("key", "colon:name").is_err());
        assert!(validate_name("key", "'quote'").is_err());
    }

    #[test]
    fn validate_secret_enforces_byte_limit() {
        assert!(validate_secret("").is_ok());
        assert!(validate_secret(&"s".repeat(MAX_SECRET_BYTES)).is_ok());
        assert!(validate_secret(&"s".repeat(MAX_SECRET_BYTES + 1)).is_err());
    }

    #[test]
    fn target_name_formats_expected_prefix() {
        assert_eq!(
            target_name("postgres", "admin-pass"),
            "arc-harness:postgres:admin-pass"
        );
    }

    #[test]
    fn hex_encode_decode_roundtrip() {
        let samples: &[&[u8]] = &[
            b"",
            b"hello world",
            "p@ssw0rd!🔑\n\0".as_bytes(),
            &[0x00, 0x0f, 0x10, 0x7f, 0x80, 0xfe, 0xff],
        ];
        for sample in samples {
            let encoded = hex_encode(sample);
            assert_eq!(encoded.len(), sample.len() * 2);
            let decoded = hex_decode(&encoded).expect("valid hex should decode");
            assert_eq!(decoded.as_slice(), *sample);
        }
        assert!(hex_decode("abc").is_err());
        assert!(hex_decode("zz").is_err());
    }

    #[test]
    fn public_api_rejects_invalid_inputs_before_os_call() {
        assert!(set_secret("", "key", "secret").is_err());
        assert!(set_secret("svc", "bad\nkey", "secret").is_err());
        assert!(set_secret("svc", "key", &"a".repeat(MAX_SECRET_BYTES + 1)).is_err());
        assert!(get_secret(" svc", "key").is_err());
        assert!(delete_secret("svc", "").is_err());
    }

    #[test]
    fn subprocess_wall_clock_timeout_kills_hanging_child() {
        use std::process::{Command, Stdio};
        #[cfg(windows)]
        let child = {
            use std::os::windows::process::CommandExt;
            Command::new("cmd.exe")
                .creation_flags(0x0800_0000)
                .args(["/C", "ping", "-n", "6", "127.0.0.1"])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .expect("spawn ping")
        };
        #[cfg(not(windows))]
        let child = Command::new("sleep")
            .arg("5")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn sleep");

        let err = wait_child_with_timeout(child, Duration::from_millis(80), "test-timeout")
            .expect_err("expected subprocess timeout");
        assert!(err.contains("timed out"), "unexpected error: {err}");
    }

    #[test]
    #[ignore]
    fn os_roundtrip() {
        let svc = "arc-harness-test";
        let samples = [
            ("r2b2b-roundtrip", "s3cr3t-v@lue-123"),
            ("r2b2b-empty", ""),
            ("r2b2b-utf8", "Ключ🔑\nline\r"),
        ];
        for (key, secret) in samples {
            set_secret(svc, key, secret).expect("set_secret should succeed");
            let fetched = get_secret(svc, key).expect("get_secret should succeed");
            assert_eq!(fetched.as_deref(), Some(secret));
            let deleted = delete_secret(svc, key).expect("delete_secret should succeed");
            assert!(deleted);
            let after_delete = get_secret(svc, key).expect("get_secret after delete should succeed");
            assert_eq!(after_delete, None);
            let deleted_again = delete_secret(svc, key).expect("second delete should succeed");
            assert!(!deleted_again);
        }
    }
}
