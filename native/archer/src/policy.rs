#![forbid(unsafe_code)]

use serde_json::json;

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
            observe: true,
            input: false,
            clipboard_read: false,
            clipboard_write: false,
            screenshot_export: false,
            desktop_capture: false,
        }
    }
}

impl Permissions {
    pub fn to_json(&self) -> serde_json::Value {
        json!({
            "observe": self.observe,
            "input": self.input,
            "clipboardRead": self.clipboard_read,
            "clipboardWrite": self.clipboard_write,
            "screenshotExport": self.screenshot_export,
            "desktopCapture": self.desktop_capture,
        })
    }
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
        "1password", "bitwarden", "keepass", "lastpass", "dashlane", "proton pass",
        "windows security", "credential manager", "password", "private key",
    ];
    SENSITIVE.iter().any(|needle| t.contains(needle))
}

/// Default-deny capture guard. Even with permission, sensitive windows stay protected.
pub fn decide_capture(perms: &Permissions, explicitly_approved: bool, sensitive_window: bool) -> CaptureDecision {
    if sensitive_window {
        return CaptureDecision::Deny("sensitive window is excluded from capture");
    }
    if !explicitly_approved {
        return CaptureDecision::Deny("capture requires explicit approval");
    }
    if !perms.desktop_capture && !perms.observe {
        return CaptureDecision::Deny("capture is not permitted in this session");
    }
    CaptureDecision::Allow
}

/// Redact common secret forms before sending text to a model or audit log.
pub fn redact_text(input: &str) -> String {
    let mut out = input.to_string();
    let keys = ["authorization:", "password=", "passwd=", "token=", "secret=", "api_key=", "apikey="];
    let mut search_from = 0usize;
    loop {
        let lower = out.to_ascii_lowercase();
        let mut found = None;
        for key in keys {
            if let Some(rel) = lower[search_from..].find(key) {
                let pos = search_from + rel;
                if found.map_or(true, |(p, _)| pos < p) {
                    found = Some((pos, key));
                }
            }
        }
        let Some((pos, key)) = found else { break };
        let mut start = pos + key.len();
        while let Some(b) = out.as_bytes().get(start) {
            if b.is_ascii_whitespace() {
                start += 1;
            } else {
                break;
            }
        }
        if key == "authorization:" {
            if out[start..].to_ascii_lowercase().starts_with("bearer ") {
                start += 7;
            }
        }
        let rest = &out[start..];
        let end_rel = rest
            .find(|c: char| c.is_whitespace() || matches!(c, '&' | ';' | ',' | '"' | '\''))
            .unwrap_or(rest.len());
        if end_rel > 0 {
            let end = start + end_rel;
            out.replace_range(pos..end, "[REDACTED]");
            search_from = pos + 10;
        } else {
            search_from = start + 1;
        }
        if search_from >= out.len() {
            break;
        }
    }
    out
}

pub fn validate_action(kind: &str, x: Option<f64>, y: Option<f64>, bounds: Option<(u32, u32)>, frame_age_ms: u64) -> Result<(), String> {
    if !matches!(kind, "click" | "move" | "type" | "key" | "scroll" | "drag" | "capture") {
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
    fn capture_is_default_deny_and_sensitive_windows_always_deny() {
        let mut perms = Permissions::default();
        assert_eq!(decide_capture(&perms, false, false), CaptureDecision::Deny("capture requires explicit approval"));
        perms.desktop_capture = true;
        assert_eq!(decide_capture(&perms, true, true), CaptureDecision::Deny("sensitive window is excluded from capture"));
        assert_eq!(decide_capture(&perms, true, false), CaptureDecision::Allow);
    }

    #[test]
    fn recognizes_sensitive_window_titles() {
        assert!(is_sensitive_window_title("1Password - Vault"));
        assert!(is_sensitive_window_title("Bitwarden — Vault"));
        assert!(is_sensitive_window_title("Windows Security"));
        assert!(!is_sensitive_window_title("Arc Harness"));
    }

    #[test]
    fn redacts_common_secret_pairs() {
        let text = "url?token=abc123&x=1 Authorization: Bearer sk-secret password=hunter2";
        let out = redact_text(text);
        assert!(!out.contains("abc123"));
        assert!(!out.contains("sk-secret"));
        assert!(!out.contains("hunter2"));
        assert!(out.contains("[REDACTED]"));
    }

    #[test]
    fn validates_actions_and_stale_frames() {
        assert!(validate_action("click", Some(10.0), Some(20.0), Some((800, 600)), 100).is_ok());
        assert!(validate_action("click", Some(900.0), Some(20.0), Some((800, 600)), 100).is_err());
        assert!(validate_action("click", Some(10.0), Some(20.0), None, 5000).is_err());
        assert!(validate_action("rm -rf", None, None, None, 0).is_err());
    }
}
