#![forbid(unsafe_code)]

use arc_validators::security::constant_time_eq;
pub use arc_validators::security::redact_text;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Permissions {
    pub observe: bool,
    pub input: bool,
    pub clipboard_read: bool,
    pub clipboard_write: bool,
    pub screenshot_export: bool,
    pub desktop_capture: bool,
}

impl Default for Permissions {
    fn default() -> Self {
        Self {
            observe: false,
            input: false,
            clipboard_read: false,
            clipboard_write: false,
            screenshot_export: false,
            desktop_capture: false,
        }
    }
}

impl Permissions {
    pub fn to_json(&self) -> Value {
        json!({
            "observe": self.observe,
            "input": self.input,
            "clipboardRead": self.clipboard_read,
            "clipboardWrite": self.clipboard_write,
            "screenshotExport": self.screenshot_export,
            "desktopCapture": self.desktop_capture,
        })
    }

    pub fn from_json(val: &Value) -> Self {
        let mut perms = Self::default();
        let Some(obj) = val.as_object() else {
            return perms;
        };
        if let Some(v) = obj.get("observe").and_then(Value::as_bool) {
            perms.observe = v;
        }
        if let Some(v) = obj.get("input").and_then(Value::as_bool) {
            perms.input = v;
        }
        if let Some(v) = obj
            .get("clipboardRead")
            .or_else(|| obj.get("clipboard_read"))
            .and_then(Value::as_bool)
        {
            perms.clipboard_read = v;
        }
        if let Some(v) = obj
            .get("clipboardWrite")
            .or_else(|| obj.get("clipboard_write"))
            .and_then(Value::as_bool)
        {
            perms.clipboard_write = v;
        }
        if let Some(v) = obj
            .get("screenshotExport")
            .or_else(|| obj.get("screenshot_export"))
            .and_then(Value::as_bool)
        {
            perms.screenshot_export = v;
        }
        if let Some(v) = obj
            .get("desktopCapture")
            .or_else(|| obj.get("desktop_capture"))
            .and_then(Value::as_bool)
        {
            perms.desktop_capture = v;
        }
        perms
    }

    /// Load persisted permissions from `archer-permissions.json`, failing closed to default-deny.
    pub fn load_from(path: &Path) -> Self {
        let Ok(raw) = fs::read_to_string(path) else {
            return Self::default();
        };
        let Ok(parsed) = serde_json::from_str::<Value>(&raw) else {
            return Self::default();
        };
        Self::from_json(&parsed)
    }

    /// Atomically persist permissions to `archer-permissions.json`.
    pub fn save_to(&self, path: &Path) -> Result<(), String> {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)
                    .map_err(|e| format!("failed to create permissions directory: {e}"))?;
            }
        }
        let body = serde_json::to_string_pretty(&self.to_json())
            .map_err(|e| format!("failed to serialize permissions: {e}"))?;
        let tmp = path.with_extension(format!("json.{}.tmp", std::process::id()));
        fs::write(&tmp, format!("{body}\n"))
            .map_err(|e| format!("failed to write temporary permissions file: {e}"))?;
        if let Err(e) = fs::rename(&tmp, path) {
            let _ = fs::remove_file(&tmp);
            return Err(format!("failed to persist permissions file: {e}"));
        }
        Ok(())
    }
}

pub fn default_arc_home() -> Option<PathBuf> {
    std::env::var("ARC_HOME")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var("USERPROFILE")
                .ok()
                .or_else(|| std::env::var("HOME").ok())
                .filter(|s| !s.trim().is_empty())
                .map(|h| PathBuf::from(h).join(".arc"))
        })
}

pub fn permissions_file(arc_home: &Path) -> PathBuf {
    arc_home.join("archer-permissions.json")
}

pub fn admin_token_file(arc_home: &Path) -> PathBuf {
    arc_home.join(".archer-admin-token")
}

/// Verify an out-of-band operator admin token (`.archer-admin-token` in `ARC_HOME` or `ARC_ARCHER_ADMIN_TOKEN`)
/// before permitting `permissions.set` mutations over JSON-RPC. Fails closed when unprovisioned.
pub fn verify_admin_token(arc_home: &Path, candidate: &str) -> bool {
    let trimmed_cand = candidate.trim();
    if trimmed_cand.len() < 16 || trimmed_cand.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return false;
    }
    let expected = fs::read_to_string(admin_token_file(arc_home))
        .ok()
        .or_else(|| std::env::var("ARC_ARCHER_ADMIN_TOKEN").ok())
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    if expected.len() < 16 || expected.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return false;
    }
    constant_time_eq(trimmed_cand.as_bytes(), expected.as_bytes())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CaptureDecision {
    Allow,
    Deny(&'static str),
}

/// A conservative title check for windows that should never be captured casually.
pub fn is_sensitive_window_title(title: &str) -> bool {
    let t = title.to_ascii_lowercase();
    const SENSITIVE: &[&str] = &[
        "1password",
        "bitwarden",
        "keepass",
        "lastpass",
        "dashlane",
        "proton pass",
        "windows security",
        "credential manager",
        "password",
        "private key",
    ];
    SENSITIVE.iter().any(|needle| t.contains(needle))
}

/// Default-deny capture guard. Requires persisted `desktop_capture` permission,
/// per-call explicit capture consent, and a non-sensitive foreground window.
pub fn decide_capture(
    perms: &Permissions,
    explicitly_approved: bool,
    sensitive_window: bool,
) -> CaptureDecision {
    if sensitive_window {
        return CaptureDecision::Deny("sensitive window is excluded from capture");
    }
    if !explicitly_approved {
        return CaptureDecision::Deny("capture requires explicit approval");
    }
    if !perms.desktop_capture {
        return CaptureDecision::Deny("capture is not permitted in this session");
    }
    CaptureDecision::Allow
}

pub fn decide_input(
    perms: &Permissions,
    explicitly_approved: bool,
    sensitive_window: bool,
) -> Result<(), &'static str> {
    if sensitive_window {
        return Err("sensitive window is excluded from input automation");
    }
    if !explicitly_approved {
        return Err("desktop input requires explicit approval");
    }
    if !perms.input {
        return Err("desktop input is not permitted in this session");
    }
    Ok(())
}

pub fn decide_clipboard_read(
    perms: &Permissions,
    explicitly_approved: bool,
) -> Result<(), &'static str> {
    if !explicitly_approved {
        return Err("clipboard read requires explicit approval");
    }
    if !perms.clipboard_read {
        return Err("clipboard read is not permitted in this session");
    }
    Ok(())
}

pub fn decide_clipboard_write(
    perms: &Permissions,
    explicitly_approved: bool,
) -> Result<(), &'static str> {
    if !explicitly_approved {
        return Err("clipboard write requires explicit approval");
    }
    if !perms.clipboard_write {
        return Err("clipboard write is not permitted in this session");
    }
    Ok(())
}

pub fn validate_action(
    kind: &str,
    x: Option<f64>,
    y: Option<f64>,
    bounds: Option<(u32, u32)>,
    frame_age_ms: u64,
) -> Result<(), String> {
    if !matches!(
        kind,
        "click" | "move" | "type" | "key" | "scroll" | "drag" | "capture"
    ) {
        return Err(format!("unsupported action: {kind}"));
    }
    if frame_age_ms > 1500 {
        return Err("stale observation frame".to_string());
    }
    if let (Some(x), Some(y)) = (x, y) {
        if !x.is_finite() || !y.is_finite() || x < 0.0 || y < 0.0 {
            return Err("coordinates must be finite non-negative numbers".to_string());
        }
        if let Some((w, h)) = bounds {
            if x > w as f64 || y > h as f64 {
                return Err("coordinates are outside the observed screen".to_string());
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capture_and_permissions_are_strictly_default_deny() {
        let mut perms = Permissions::default();
        assert!(!perms.observe);
        assert!(!perms.input);
        assert!(!perms.clipboard_read);
        assert!(!perms.clipboard_write);
        assert!(!perms.screenshot_export);
        assert!(!perms.desktop_capture);

        assert_eq!(
            decide_capture(&perms, false, false),
            CaptureDecision::Deny("capture requires explicit approval")
        );
        // Even with explicit per-call approval, default-deny permissions still block capture!
        assert_eq!(
            decide_capture(&perms, true, false),
            CaptureDecision::Deny("capture is not permitted in this session")
        );
        assert!(decide_input(&perms, true, false).is_err());
        assert!(decide_clipboard_read(&perms, true).is_err());
        assert!(decide_clipboard_write(&perms, true).is_err());

        perms.desktop_capture = true;
        assert_eq!(
            decide_capture(&perms, true, true),
            CaptureDecision::Deny("sensitive window is excluded from capture")
        );
        assert_eq!(decide_capture(&perms, true, false), CaptureDecision::Allow);
    }

    #[test]
    fn permissions_persist_and_fail_closed_on_corrupt_file() {
        let dir = { let p = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../build/test-tmp"); let _ = std::fs::create_dir_all(&p); p }.join(format!("archer-perms-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let file = permissions_file(&dir);

        assert_eq!(Permissions::load_from(&file), Permissions::default());
        let mut granted = Permissions::default();
        granted.desktop_capture = true;
        granted.clipboard_read = true;
        granted.save_to(&file).unwrap();
        assert_eq!(Permissions::load_from(&file), granted);

        // Second overwrite on the same target path must atomically replace existing file on Windows
        let mut updated = Permissions::default();
        updated.clipboard_write = true;
        updated.save_to(&file).unwrap();
        assert_eq!(Permissions::load_from(&file), updated);

        fs::write(&file, "{corrupt json").unwrap();
        assert_eq!(Permissions::load_from(&file), Permissions::default());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn recognizes_sensitive_window_titles() {
        assert!(is_sensitive_window_title("1Password - Vault"));
        assert!(is_sensitive_window_title("Bitwarden - Vault"));
        assert!(is_sensitive_window_title("Windows Security"));
        assert!(!is_sensitive_window_title("Arc Harness"));
    }

    #[test]
    fn redacts_secrets_and_6_plus_4_pans_with_astral_unicode() {
        let secret_tok = concat!("sk", "-secret1234567890");
        let standalone_sk = concat!("sk", "-proj-standalone12345678");
        let basic_b64 = concat!("dXNl", "cjpwYXNzMTIzNDU2");
        let digest_resp = concat!("digest_resp_", "9876543210");
        let json_pw = concat!("json_pw_", "987654321");
        let raw_pan = concat!("4111", " 1111", " 1111", " 1111");
        let text = format!(
            "🔑 url?token=abc123&x=1 Authorization: Bearer {secret_tok} Authorization: Basic {basic_b64} {{\"password\": \"{json_pw}\"}} standalone {standalone_sk} password=hunter2 card {raw_pan} 🧪\r\nAuthorization: Digest username=\"alice_digest\", realm=\"arc\", response=\"{digest_resp}\"\r\nHost: localhost"
        );
        let out = redact_text(&text);
        assert!(!out.contains("abc123"));
        assert!(!out.contains(secret_tok));
        assert!(!out.contains(basic_b64));
        assert!(!out.contains("alice_digest"), "Digest username leaked: {out}");
        assert!(!out.contains(digest_resp), "Digest response leaked: {out}");
        assert!(out.contains("Host: localhost"));
        assert!(!out.contains(json_pw));
        assert!(!out.contains(standalone_sk));
        assert!(!out.contains("hunter2"));
        assert!(!out.contains(raw_pan));
        assert!(out.contains("411111******1111"));
        assert!(out.contains("[REDACTED:R007]"));
        assert!(out.contains("🔑"));
        assert!(out.contains("🧪"));
    }

    #[test]
    fn validates_actions_and_stale_frames() {
        assert!(validate_action("click", Some(10.0), Some(20.0), Some((800, 600)), 100).is_ok());
        assert!(validate_action("click", Some(900.0), Some(20.0), Some((800, 600)), 100).is_err());
        assert!(validate_action("click", Some(10.0), Some(20.0), None, 5000).is_err());
        assert!(validate_action("rm -rf", None, None, None, 0).is_err());
    }
}
