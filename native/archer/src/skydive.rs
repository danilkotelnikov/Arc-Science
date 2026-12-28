#![forbid(unsafe_code)]

//! Skydive-grade native computer-use engine for Archer (`0.8.0`).
//!
//! Combines OpenSkydive / OpenAI Skydive background window targeting with Agent JIT
//! multi-step compiled plans (`arXiv:2605.21470`) and MCP-ARIA accessibility trees (`arXiv:2608.24898`):
//! - One `observe` call produces a compact ARIA/Win32 control tree with monotonic snapshot-scoped
//!   tokens (`c1:0`, `c1:1`, ...), R007/`6+4` PAN redaction, and a fast 64-bit FNV-1a structure+frame hash.
//! - One `act` call runs an entire multi-step plan (`click`, `invoke`, `type`, `key`, `scroll`,
//!   `wait_text`, `wait_text_gone`, `wait_hash_change`, `close_window`, `sleep`) locally in Rust
//!   with zero LLM round-trips per step, per-process (`pid`) concurrency lanes, stale `capture_id`
//!   refusal, sensitive-window hard-exclusion, human cursor-takeover detection, and emergency stop.

use crate::desktop::{
    self, fast_frame_hash, BackgroundInputOutcome, WindowNode,
};
use crate::policy::{decide_capture, decide_input, is_sensitive_window_title, redact_text, CaptureDecision, Permissions};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

const MAX_CACHED_SNAPSHOTS: usize = 32;
const MAX_ACT_STEPS: usize = 32;
const MAX_WAIT_MS: u64 = 15_000;
const MAX_SLEEP_MS: u64 = 5_000;
const CURSOR_TAKEOVER_PX: f64 = 24.0;

static GLOBAL_EMERGENCY_STOP: OnceLock<Arc<AtomicBool>> = OnceLock::new();
static CAPTURE_SEQ: AtomicU64 = AtomicU64::new(0);

fn global_stop_arc() -> &'static Arc<AtomicBool> {
    GLOBAL_EMERGENCY_STOP.get_or_init(|| Arc::new(AtomicBool::new(false)))
}

pub fn trigger_emergency_stop() {
    global_stop_arc().store(true, Ordering::SeqCst);
}

pub fn clear_emergency_stop() {
    global_stop_arc().store(false, Ordering::SeqCst);
}

pub fn is_emergency_stopped() -> bool {
    global_stop_arc().load(Ordering::SeqCst)
}

pub fn is_sensitive_process(process_name: &str) -> bool {
    let p = process_name.trim().to_ascii_lowercase();
    matches!(
        p.as_str(),
        "1password.exe"
            | "bitwarden.exe"
            | "keepass.exe"
            | "keepassxc.exe"
            | "dashlane.exe"
            | "protonpass.exe"
            | "credentialuibroker.exe"
            | "lsass.exe"
    )
}

pub fn is_node_sensitive(node: &WindowNode) -> bool {
    is_sensitive_process(&node.process_name) || is_sensitive_window_title(&node.title)
}

#[derive(Debug, Clone)]
pub struct SnapshotElement {
    pub index: usize,
    pub token: String,
    pub hwnd: isize,
    pub pid: u32,
    pub role: String,
    pub label: String,
    pub ctrl_id: i32,
    pub enabled: bool,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub center_x: i32,
    pub center_y: i32,
    pub depth: u32,
}

#[derive(Debug, Clone)]
pub struct WindowSnapshot {
    pub capture_id: String,
    pub seq: u64,
    pub root_hwnd: isize,
    pub pid: u32,
    pub title: String,
    pub process_name: String,
    pub tree_hash: String,
    pub frame_hash: Option<String>,
    pub ax_text: String,
    pub elements: Vec<SnapshotElement>,
}

impl WindowSnapshot {
    pub fn to_json(&self) -> Value {
        let els: Vec<Value> = self
            .elements
            .iter()
            .map(|e| {
                json!({
                    "index": e.index,
                    "token": e.token,
                    "hwnd": e.hwnd,
                    "role": e.role,
                    "label": e.label,
                    "ctrlId": e.ctrl_id,
                    "enabled": e.enabled,
                    "rect": { "x": e.x, "y": e.y, "w": e.width, "h": e.height },
                    "center": { "x": e.center_x, "y": e.center_y },
                    "depth": e.depth,
                })
            })
            .collect();
        json!({
            "ok": true,
            "captureId": self.capture_id,
            "rootHwnd": self.root_hwnd,
            "pid": self.pid,
            "title": self.title,
            "app": self.process_name,
            "treeHash": self.tree_hash,
            "frameHash": self.frame_hash,
            "elementCount": self.elements.len(),
            "axText": self.ax_text,
            "elements": els,
        })
    }
}

pub trait DesktopBackend: Send + Sync {
    fn list_windows(&self) -> Result<Vec<WindowNode>, String>;
    fn foreground_hwnd(&self) -> Option<isize>;
    fn inspect_tree(&self, root_hwnd: isize, max_elements: usize) -> Result<Vec<WindowNode>, String>;
    fn capture_window(&self, root_hwnd: isize) -> Result<(u32, u32, Vec<u8>), String>;
    fn cursor_pos(&self) -> Result<(i32, i32), String>;
    fn bg_click(&self, hwnd: isize, x: i32, y: i32, button: &str) -> Result<BackgroundInputOutcome, String>;
    fn bg_type(&self, hwnd: isize, text: &str) -> Result<BackgroundInputOutcome, String>;
    fn bg_key(&self, hwnd: isize, key: &str) -> Result<BackgroundInputOutcome, String>;
    fn bg_scroll(&self, hwnd: isize, x: i32, y: i32, delta: i32) -> Result<BackgroundInputOutcome, String>;
    fn bg_close(&self, hwnd: isize, process_name: &str) -> Result<BackgroundInputOutcome, String>;
    fn foreground_click(&self, x: i32, y: i32, button: &str) -> Result<(), String>;
    fn foreground_type(&self, text: &str) -> Result<(), String>;
    fn move_cursor(&self, x: i32, y: i32) -> Result<(), String>;
}

pub struct LiveWindowsBackend;

impl DesktopBackend for LiveWindowsBackend {
    fn list_windows(&self) -> Result<Vec<WindowNode>, String> {
        desktop::list_top_level_windows()
    }
    fn foreground_hwnd(&self) -> Option<isize> {
        desktop::foreground_window_handle()
    }
    fn inspect_tree(&self, root_hwnd: isize, max_elements: usize) -> Result<Vec<WindowNode>, String> {
        desktop::inspect_window_tree(root_hwnd, max_elements)
    }
    fn capture_window(&self, root_hwnd: isize) -> Result<(u32, u32, Vec<u8>), String> {
        desktop::capture_window_bmp(root_hwnd)
    }
    fn cursor_pos(&self) -> Result<(i32, i32), String> {
        desktop::cursor_position()
    }
    fn bg_click(&self, hwnd: isize, x: i32, y: i32, button: &str) -> Result<BackgroundInputOutcome, String> {
        desktop::background_click_window(hwnd, x, y, button)
    }
    fn bg_type(&self, hwnd: isize, text: &str) -> Result<BackgroundInputOutcome, String> {
        desktop::background_type_window(hwnd, text)
    }
    fn bg_key(&self, hwnd: isize, key: &str) -> Result<BackgroundInputOutcome, String> {
        desktop::background_key_window(hwnd, key)
    }
    fn bg_scroll(&self, hwnd: isize, x: i32, y: i32, delta: i32) -> Result<BackgroundInputOutcome, String> {
        desktop::background_scroll_window(hwnd, x, y, delta)
    }
    fn bg_close(&self, hwnd: isize, process_name: &str) -> Result<BackgroundInputOutcome, String> {
        desktop::background_close_window(hwnd, process_name)
    }
    fn foreground_click(&self, x: i32, y: i32, button: &str) -> Result<(), String> {
        desktop::click(x, y, button)
    }
    fn foreground_type(&self, text: &str) -> Result<(), String> {
        desktop::type_text(text)
    }
    fn move_cursor(&self, x: i32, y: i32) -> Result<(), String> {
        desktop::move_pointer(x, y)
    }
}

#[derive(Default)]
struct SnapshotStore {
    by_id: HashMap<String, WindowSnapshot>,
    latest_for_window: HashMap<isize, String>,
    order: Vec<String>,
}

impl SnapshotStore {
    fn insert(&mut self, snap: WindowSnapshot) {
        let id = snap.capture_id.clone();
        self.latest_for_window.insert(snap.root_hwnd, id.clone());
        self.by_id.insert(id.clone(), snap);
        self.order.retain(|x| x != &id);
        self.order.push(id);
        while self.order.len() > MAX_CACHED_SNAPSHOTS {
            let evicted = self.order.remove(0);
            if let Some(removed) = self.by_id.remove(&evicted) {
                if self.latest_for_window.get(&removed.root_hwnd) == Some(&evicted) {
                    self.latest_for_window.remove(&removed.root_hwnd);
                }
            }
        }
    }

    fn resolve_token(
        &self,
        expected_root_hwnd: isize,
        expected_pid: u32,
        token: &str,
    ) -> Result<(isize, SnapshotElement), String> {
        let (cap_id, idx_str) = token
            .trim()
            .split_once(':')
            .ok_or_else(|| format!("element token must be '<capture_id>:<index>', got '{token}'"))?;
        let idx: usize = idx_str
            .parse()
            .map_err(|_| format!("invalid element index in token '{token}'"))?;
        let Some(snap) = self.by_id.get(cap_id) else {
            return Err(format!("unknown or expired capture_id '{cap_id}'; call observe first"));
        };
        if snap.root_hwnd != expected_root_hwnd || snap.pid != expected_pid {
            return Err(format!(
                "cross_window_token: token '{token}' belongs to HWND {} (PID {}), expected target HWND {} (PID {})",
                snap.root_hwnd, snap.pid, expected_root_hwnd, expected_pid
            ));
        }
        if let Some(latest_id) = self.latest_for_window.get(&snap.root_hwnd) {
            if latest_id != cap_id {
                return Err(format!(
                    "stale_capture_id: '{cap_id}' was superseded by '{latest_id}'; call observe again"
                ));
            }
        }
        let el = snap
            .elements
            .get(idx)
            .cloned()
            .ok_or_else(|| format!("element index {idx} out of range for capture '{cap_id}'"))?;
        Ok((snap.root_hwnd, el))
    }
}

fn validate_skydive_steps(steps: &[Value]) -> Result<(), String> {
    for (idx, step) in steps.iter().enumerate() {
        let n = idx + 1;
        let op = step
            .get("op")
            .or_else(|| step.get("kind"))
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_ascii_lowercase();
        match op.as_str() {
            "click" | "invoke" => {
                let has_tok = step.get("token").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty());
                let has_lbl = step.get("label").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty());
                let has_xy = step.get("x").and_then(Value::as_i64).is_some()
                    && step.get("y").and_then(Value::as_i64).is_some();
                if !has_tok && !has_lbl && !has_xy {
                    return Err(format!("step {n}: {op} requires token, label, or x/y coordinates"));
                }
            }
            "type" => {
                if step.get("text").and_then(Value::as_str).is_none() {
                    return Err(format!("step {n}: type requires 'text'"));
                }
            }
            "key" => {
                let Some(k) = step.get("key").and_then(Value::as_str) else {
                    return Err(format!("step {n}: key requires 'key'"));
                };
                if desktop::virtual_key_for_name(k).is_none() {
                    return Err(format!("step {n}: unsupported key name '{k}'"));
                }
            }
            "scroll" | "wait_hash_change" | "close_window" | "sleep" => {}
            "wait_text" | "wait_text_gone" => {
                if !step.get("text").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty()) {
                    return Err(format!("step {n}: {op} requires non-empty 'text'"));
                }
            }
            "locate_click" => {
                if !step.get("instruction").and_then(Value::as_str).is_some_and(|s| !s.trim().is_empty()) {
                    return Err(format!("step {n}: locate_click requires non-empty 'instruction'"));
                }
            }
            other => return Err(format!("step {n}: unsupported Skydive op '{other}'")),
        }
    }
    Ok(())
}

pub struct SkydiveEngine {
    backend: Arc<dyn DesktopBackend>,
    snapshots: Mutex<SnapshotStore>,
    app_lanes: Mutex<HashMap<u32, Arc<Mutex<()>>>>,
    emergency_stop: Arc<AtomicBool>,
}

impl SkydiveEngine {
    pub fn new(backend: Arc<dyn DesktopBackend>) -> Self {
        Self::with_stop_flag(backend, Arc::new(AtomicBool::new(false)))
    }

    pub fn with_stop_flag(backend: Arc<dyn DesktopBackend>, emergency_stop: Arc<AtomicBool>) -> Self {
        Self {
            backend,
            snapshots: Mutex::new(SnapshotStore::default()),
            app_lanes: Mutex::new(HashMap::new()),
            emergency_stop,
        }
    }

    pub fn trigger_stop(&self) {
        self.emergency_stop.store(true, Ordering::SeqCst);
    }

    pub fn clear_stop(&self) {
        self.emergency_stop.store(false, Ordering::SeqCst);
    }

    pub fn is_stopped(&self) -> bool {
        self.emergency_stop.load(Ordering::SeqCst)
    }

    fn lane_for_pid(&self, pid: u32) -> Arc<Mutex<()>> {
        let mut guard = self.app_lanes.lock().unwrap_or_else(|e| e.into_inner());
        Arc::clone(guard.entry(pid).or_insert_with(|| Arc::new(Mutex::new(()))))
    }

    pub fn list_windows_summary(&self, perms: &Permissions) -> Result<Value, String> {
        if !perms.observe && !perms.desktop_capture {
            return Err("window enumeration requires observe or desktopCapture permission".to_string());
        }
        let windows = self.backend.list_windows()?;
        let items: Vec<Value> = windows
            .into_iter()
            .filter(|w| {
                w.width > 8
                    && w.height > 8
                    && w.title != "PopupHost"
                    && !w.class_name.contains("PopupWindowSiteBridge")
            })
            .map(|w| {
                let sensitive = is_node_sensitive(&w);
                json!({
                    "hwnd": w.hwnd,
                    "pid": w.pid,
                    "app": w.process_name,
                    "title": if sensitive { "[EXCLUDED:SENSITIVE]".to_string() } else { redact_text(&w.title) },
                    "className": w.class_name,
                    "role": w.role,
                    "minimized": w.minimized,
                    "sensitive": sensitive,
                    "rect": { "x": w.x, "y": w.y, "w": w.width, "h": w.height },
                })
            })
            .collect();
        Ok(json!({ "ok": true, "count": items.len(), "windows": items }))
    }

    pub fn resolve_target_window(&self, params: &Value) -> Result<WindowNode, String> {
        let windows = self.backend.list_windows()?;
        if let Some(raw_hwnd) = params.get("hwnd") {
            let hwnd = raw_hwnd
                .as_i64()
                .ok_or_else(|| "hwnd must be an integer".to_string())?;
            if let Some(found) = windows.iter().find(|w| w.hwnd == hwnd as isize) {
                return Ok(found.clone());
            }
            let tree = self.backend.inspect_tree(hwnd as isize, 1)?;
            if let Some(root) = tree.into_iter().next() {
                return Ok(root);
            }
            return Err(format!("target window HWND {hwnd} was not found"));
        }
        if let Some(raw_pid) = params.get("pid") {
            let pid = raw_pid
                .as_u64()
                .ok_or_else(|| "pid must be a positive integer".to_string())? as u32;
            if let Some(found) = windows.iter().find(|w| w.pid == pid) {
                return Ok(found.clone());
            }
            return Err(format!("no visible top-level window found for PID {pid}"));
        }
        if let Some(app) = params.get("app").or_else(|| params.get("window")).and_then(Value::as_str) {
            let needle = app.trim().to_ascii_lowercase();
            if !needle.is_empty() {
                let needle_no_exe = needle.trim_end_matches(".exe");
                let exact_matches: Vec<&WindowNode> = windows
                    .iter()
                    .filter(|w| {
                        let proc_low = w.process_name.to_ascii_lowercase();
                        proc_low == needle || proc_low.trim_end_matches(".exe") == needle_no_exe
                    })
                    .collect();
                let usable: Vec<&WindowNode> = exact_matches
                    .iter()
                    .copied()
                    .filter(|w| w.title != "PopupHost" && !w.class_name.contains("PopupWindowSiteBridge"))
                    .collect();
                let chosen = if !usable.is_empty() { usable } else { exact_matches };
                if chosen.len() == 1 {
                    return Ok(chosen[0].clone());
                }
                if chosen.len() > 1 {
                    return Ok(chosen[0].clone());
                }
                let title_matches: Vec<&WindowNode> = windows
                    .iter()
                    .filter(|w| w.title.to_ascii_lowercase().contains(&needle))
                    .collect();
                if title_matches.len() == 1 {
                    return Ok(title_matches[0].clone());
                }
                if title_matches.len() > 1 {
                    let candidates: Vec<String> = title_matches
                        .iter()
                        .take(5)
                        .map(|w| format!("{} (HWND {}, PID {})", redact_text(&w.title), w.hwnd, w.pid))
                        .collect();
                    return Err(format!(
                        "ambiguous target window '{app}'; specify hwnd or pid among: {}",
                        candidates.join("; ")
                    ));
                }
                return Err(format!("target window '{app}' is not open in the current desktop session"));
            }
        }
        if let Some(fg) = self.backend.foreground_hwnd() {
            if let Some(found) = windows.iter().find(|w| w.hwnd == fg) {
                return Ok(found.clone());
            }
            if let Ok(tree) = self.backend.inspect_tree(fg, 1) {
                if let Some(root) = tree.into_iter().next() {
                    return Ok(root);
                }
            }
        }
        windows
            .into_iter()
            .next()
            .ok_or_else(|| "no visible desktop windows found".to_string())
    }

    pub fn observe(&self, params: &Value, perms: &Permissions) -> Result<WindowSnapshot, String> {
        if self.is_stopped() {
            return Err("emergency_stop_active: Archer execution is halted; call skydive.resume to re-enable".to_string());
        }
        if !perms.observe && !perms.desktop_capture {
            return Err("window observation is not permitted in this session".to_string());
        }
        let target = self.resolve_target_window(params)?;
        if is_node_sensitive(&target) {
            return Err("sensitive window is excluded from Skydive observation".to_string());
        }
        let max_elements = params
            .get("maxElements")
            .and_then(Value::as_u64)
            .unwrap_or(250)
            .clamp(1, 1000) as usize;
        let include_frame = params
            .get("includeFrameHash")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let raw_nodes = self.backend.inspect_tree(target.hwnd, max_elements)?;
        let seq = CAPTURE_SEQ.fetch_add(1, Ordering::SeqCst) + 1;
        let capture_id = format!("c{seq}");

        let root_title = redact_text(&target.title);
        let proc_name = target.process_name.clone();
        let mut elements = Vec::with_capacity(raw_nodes.len());
        let mut ax_lines = Vec::with_capacity(raw_nodes.len() + 1);
        let mut canonical_lines = Vec::with_capacity(raw_nodes.len() + 1);
        ax_lines.push(format!(
            "Window: \"{}\", App: {}, HWND: {}, Capture: {}",
            root_title, proc_name, target.hwnd, capture_id
        ));
        canonical_lines.push(format!("root|{root_title}|{proc_name}|{}", target.hwnd));

        for (index, node) in raw_nodes.into_iter().enumerate() {
            if index == 0 && is_node_sensitive(&node) {
                return Err("sensitive window is excluded from Skydive observation".to_string());
            }
            let clean_label = if index > 0 && is_node_sensitive(&node) {
                "[REDACTED:SENSITIVE_CONTROL]".to_string()
            } else {
                redact_text(node.title.trim())
            };
            let token = format!("{capture_id}:{index}");
            let center_x = node.x.saturating_add(node.width / 2);
            let center_y = node.y.saturating_add(node.height / 2);
            let indent = "\t".repeat((node.depth as usize).min(12));
            let id_part = if node.ctrl_id != 0 {
                format!(", ID: {}", node.ctrl_id)
            } else {
                String::new()
            };
            let state_part = if !node.enabled { ", State: disabled" } else { "" };
            let label_part = if clean_label.is_empty() {
                String::new()
            } else {
                format!(" {}", clean_label.replace(['\r', '\n'], " "))
            };
            ax_lines.push(format!(
                "{indent}{index} {role}{label_part}{id_part}{state_part} [{token}]",
                role = node.role,
            ));
            canonical_lines.push(format!(
                "{}|{}|{}|{}|{}|{},{}x{},{}",
                node.depth, node.role, clean_label, node.ctrl_id, node.enabled, node.x, node.y, node.width, node.height
            ));
            elements.push(SnapshotElement {
                index,
                token,
                hwnd: node.hwnd,
                pid: node.pid,
                role: node.role.to_string(),
                label: clean_label,
                ctrl_id: node.ctrl_id,
                enabled: node.enabled,
                x: node.x,
                y: node.y,
                width: node.width,
                height: node.height,
                center_x,
                center_y,
                depth: node.depth,
            });
        }

        let ax_text = ax_lines.join("\n");
        let canonical_blob = canonical_lines.join("\n");
        let tree_hash = format!(
            "{:016x}",
            fast_frame_hash(elements.len() as u32, 1, canonical_blob.as_bytes())
        );
        let frame_hash = if include_frame {
            let explicit = params
                .get("explicitlyApproved")
                .or_else(|| params.get("explicitly_approved"))
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if decide_capture(perms, explicit, false) == CaptureDecision::Allow {
                self.backend
                    .capture_window(target.hwnd)
                    .ok()
                    .map(|(w, h, bmp)| format!("{:016x}", fast_frame_hash(w, h, &bmp)))
            } else {
                None
            }
        } else {
            None
        };

        let snapshot = WindowSnapshot {
            capture_id,
            seq,
            root_hwnd: target.hwnd,
            pid: target.pid,
            title: root_title,
            process_name: proc_name,
            tree_hash,
            frame_hash,
            ax_text,
            elements,
        };
        let mut store = self.snapshots.lock().unwrap_or_else(|e| e.into_inner());
        store.insert(snapshot.clone());
        Ok(snapshot)
    }

    fn resolve_step_element(
        &self,
        step: &Value,
        default_root_hwnd: isize,
        expected_pid: u32,
        perms: &Permissions,
    ) -> Result<(isize, Option<SnapshotElement>), String> {
        if let Some(tok) = step.get("token").and_then(Value::as_str) {
            let store = self.snapshots.lock().unwrap_or_else(|e| e.into_inner());
            let (root, el) = store.resolve_token(default_root_hwnd, expected_pid, tok)?;
            return Ok((root, Some(el)));
        }
        if let Some(label) = step.get("label").and_then(Value::as_str) {
            let want = label.trim().to_ascii_lowercase();
            if want.is_empty() {
                return Err("step label selector cannot be empty".to_string());
            }
            let snap = self.observe(&json!({ "hwnd": default_root_hwnd }), perms)?;
            let found = snap
                .elements
                .iter()
                .find(|e| e.label.to_ascii_lowercase() == want)
                .or_else(|| {
                    snap.elements
                        .iter()
                        .find(|e| e.label.to_ascii_lowercase().starts_with(&want))
                })
                .or_else(|| {
                    snap.elements
                        .iter()
                        .find(|e| e.label.to_ascii_lowercase().contains(&want))
                })
                .cloned()
                .ok_or_else(|| format!("element with label '{label}' not found in target window"))?;
            return Ok((snap.root_hwnd, Some(found)));
        }
        Ok((default_root_hwnd, None))
    }

    /// Execute a multi-step compiled Skydive intent plan (`arXiv:2605.21470`) with local machine waits,
    /// per-app (`pid`) lane serialization, background Win32 delivery, and cursor-takeover protection.
    pub fn act(&self, params: &Value, perms: &Permissions) -> Result<Value, String> {
        if self.is_stopped() {
            return Err("emergency_stop_active: Archer execution is halted; call skydive.resume to re-enable".to_string());
        }
        let explicit = params
            .get("explicitlyApproved")
            .or_else(|| params.get("explicitly_approved"))
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let caller_sensitive = params
            .get("sensitiveWindow")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let steps = params
            .get("steps")
            .and_then(Value::as_array)
            .ok_or_else(|| "act requires a non-empty 'steps' array".to_string())?;
        if steps.is_empty() || steps.len() > MAX_ACT_STEPS {
            return Err(format!("act steps count must be in 1..={MAX_ACT_STEPS}"));
        }
        validate_skydive_steps(steps)?;

        let target = self.resolve_target_window(params)?;
        let target_sensitive = caller_sensitive || is_node_sensitive(&target);
        decide_input(perms, explicit, target_sensitive).map_err(str::to_string)?;

        let allow_brief_focus = params
            .get("allowBriefFocus")
            .and_then(Value::as_bool)
            .unwrap_or(false);

        let lane = self.lane_for_pid(target.pid);
        let _lane_guard = lane.lock().unwrap_or_else(|e| e.into_inner());

        // Re-verify live root window handle still belongs to target.pid before mutating (HWND reuse guard).
        let live_root = self
            .backend
            .inspect_tree(target.hwnd, 1)?
            .into_iter()
            .next()
            .ok_or_else(|| "target window closed before plan execution".to_string())?;
        if live_root.pid != target.pid || is_node_sensitive(&live_root) {
            return Err("target window handle changed owner or became sensitive before plan execution".to_string());
        }

        let initial_cursor = self.backend.cursor_pos().ok();
        let mut expected_cursor = initial_cursor;
        let plan_start = Instant::now();
        let mut receipts: Vec<Value> = Vec::with_capacity(steps.len());

        for (step_idx, step) in steps.iter().enumerate() {
            if self.is_stopped() {
                return Err(format!(
                    "emergency_stop_active: halted before step {} (after {} completed step(s))",
                    step_idx + 1,
                    step_idx
                ));
            }
            if step_idx > 0 {
                if let (Some((ex, ey)), Ok((cx, cy))) = (expected_cursor, self.backend.cursor_pos()) {
                    let dx = (cx - ex) as f64;
                    let dy = (cy - ey) as f64;
                    if (dx * dx + dy * dy).sqrt() > CURSOR_TAKEOVER_PX {
                        return Err(format!(
                            "cursor_takeover: operator moved mouse during step {} (delta {:.1}px; after {} completed step(s))",
                            step_idx + 1,
                            (dx * dx + dy * dy).sqrt(),
                            step_idx
                        ));
                    }
                }
            }

            let step_start = Instant::now();
            let op = step
                .get("op")
                .or_else(|| step.get("kind"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();

            let receipt = match op.as_str() {
                "click" | "invoke" => {
                    let (root_hwnd, maybe_el) =
                        self.resolve_step_element(step, target.hwnd, target.pid, perms)
                            .map_err(|e| format!("{e} (after {step_idx} completed step(s))"))?;
                    let button = step.get("button").and_then(Value::as_str).unwrap_or("left");
                    let (click_hwnd, x, y) = if let Some(ref el) = maybe_el {
                        (el.hwnd, el.center_x, el.center_y)
                    } else {
                        let sx = step
                            .get("x")
                            .and_then(Value::as_i64)
                            .ok_or_else(|| format!("step {}: click requires token, label, or x/y", step_idx + 1))?
                            as i32;
                        let sy = step
                            .get("y")
                            .and_then(Value::as_i64)
                            .ok_or_else(|| format!("step {}: click requires y coordinate", step_idx + 1))?
                            as i32;
                        (root_hwnd, sx, sy)
                    };
                    let mut outcome = self.backend.bg_click(click_hwnd, x, y, button)?;
                    if outcome.effect == "needs_focus" && allow_brief_focus {
                        let saved = self.backend.cursor_pos().ok();
                        self.backend.foreground_click(x, y, button)?;
                        if let Some((ox, oy)) = saved {
                            let _ = self.backend.move_cursor(ox, oy);
                            expected_cursor = Some((ox, oy));
                        }
                        outcome.effect = "confirmed";
                        outcome.route = "brief-focus";
                        outcome.focus_taken = true;
                        outcome.cursor_restored = saved.is_some();
                    } else if outcome.effect == "needs_focus" {
                        return Err(format!("needs-focus: {} (after {step_idx} completed step(s))", outcome.note));
                    }
                    json!({
                        "step": step_idx + 1,
                        "op": op,
                        "effect": outcome.effect,
                        "route": outcome.route,
                        "targetHwnd": outcome.target_hwnd,
                        "focusTaken": outcome.focus_taken,
                        "cursorRestored": outcome.cursor_restored,
                        "elapsedUs": step_start.elapsed().as_micros() as u64,
                    })
                }
                "type" => {
                    let text = step
                        .get("text")
                        .and_then(Value::as_str)
                        .ok_or_else(|| format!("step {}: type requires 'text'", step_idx + 1))?;
                    let (root_hwnd, maybe_el) =
                        self.resolve_step_element(step, target.hwnd, target.pid, perms)
                            .map_err(|e| format!("{e} (after {step_idx} completed step(s))"))?;
                    let (type_hwnd, focus_x, focus_y) = if let Some(ref el) = maybe_el {
                        (el.hwnd, el.center_x, el.center_y)
                    } else {
                        (root_hwnd, target.x + target.width / 2, target.y + target.height / 2)
                    };
                    let mut outcome = self.backend.bg_type(type_hwnd, text)?;
                    if outcome.effect == "needs_focus" && allow_brief_focus {
                        let saved = self.backend.cursor_pos().ok();
                        self.backend.foreground_click(focus_x, focus_y, "left")?;
                        if let Some((ox, oy)) = saved {
                            let _ = self.backend.move_cursor(ox, oy);
                            expected_cursor = Some((ox, oy));
                        }
                        if self.backend.foreground_hwnd() != Some(target.hwnd) {
                            return Err(format!(
                                "brief-focus failed to focus target HWND {}; refusing foreground_type (after {step_idx} completed step(s))",
                                target.hwnd
                            ));
                        }
                        self.backend.foreground_type(text)?;
                        outcome.effect = "confirmed";
                        outcome.route = "brief-focus";
                        outcome.focus_taken = true;
                        outcome.cursor_restored = saved.is_some();
                    } else if outcome.effect == "needs_focus" {
                        return Err(format!("needs-focus: {} (after {step_idx} completed step(s))", outcome.note));
                    }
                    json!({
                        "step": step_idx + 1,
                        "op": "type",
                        "chars": text.chars().count(),
                        "effect": outcome.effect,
                        "route": outcome.route,
                        "focusTaken": outcome.focus_taken,
                        "elapsedUs": step_start.elapsed().as_micros() as u64,
                    })
                }
                "key" => {
                    let key_name = step
                        .get("key")
                        .and_then(Value::as_str)
                        .ok_or_else(|| format!("step {}: key requires 'key'", step_idx + 1))?;
                    let (root_hwnd, maybe_el) =
                        self.resolve_step_element(step, target.hwnd, target.pid, perms)
                            .map_err(|e| format!("{e} (after {step_idx} completed step(s))"))?;
                    let key_hwnd = maybe_el.map(|e| e.hwnd).unwrap_or(root_hwnd);
                    let outcome = self.backend.bg_key(key_hwnd, key_name)?;
                    if outcome.effect == "needs_focus" {
                        return Err(format!("needs-focus: {} (after {step_idx} completed step(s))", outcome.note));
                    }
                    json!({
                        "step": step_idx + 1,
                        "op": "key",
                        "key": key_name,
                        "effect": outcome.effect,
                        "route": outcome.route,
                        "elapsedUs": step_start.elapsed().as_micros() as u64,
                    })
                }
                "scroll" => {
                    let delta = step.get("delta").and_then(Value::as_i64).unwrap_or(-3) as i32;
                    let (root_hwnd, maybe_el) =
                        self.resolve_step_element(step, target.hwnd, target.pid, perms)
                            .map_err(|e| format!("{e} (after {step_idx} completed step(s))"))?;
                    let (scroll_hwnd, x, y) = if let Some(el) = maybe_el {
                        (el.hwnd, el.center_x, el.center_y)
                    } else {
                        let sx = step.get("x").and_then(Value::as_i64).unwrap_or((target.x + target.width / 2) as i64) as i32;
                        let sy = step.get("y").and_then(Value::as_i64).unwrap_or((target.y + target.height / 2) as i64) as i32;
                        (root_hwnd, sx, sy)
                    };
                    let outcome = self.backend.bg_scroll(scroll_hwnd, x, y, delta)?;
                    if outcome.effect == "needs_focus" {
                        return Err(format!("needs-focus: {} (after {step_idx} completed step(s))", outcome.note));
                    }
                    json!({
                        "step": step_idx + 1,
                        "op": "scroll",
                        "delta": delta,
                        "effect": outcome.effect,
                        "route": outcome.route,
                        "elapsedUs": step_start.elapsed().as_micros() as u64,
                    })
                }
                "wait_text" | "wait_text_gone" => {
                    let needle = step
                        .get("text")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| format!("step {}: {op} requires non-empty 'text'", step_idx + 1))?
                        .to_ascii_lowercase();
                    let want_present = op == "wait_text";
                    let timeout_ms = step
                        .get("timeoutMs")
                        .and_then(Value::as_u64)
                        .unwrap_or(3000)
                        .min(MAX_WAIT_MS);
                    let poll_ms = step.get("pollMs").and_then(Value::as_u64).unwrap_or(40).clamp(10, 500);
                    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
                    let mut polls = 0u32;
                    let mut matched = false;
                    loop {
                        if self.is_stopped() {
                            return Err("emergency_stop_active: halted during local wait".to_string());
                        }
                        polls += 1;
                        let nodes = self.backend.inspect_tree(target.hwnd, 300)?;
                        let present = nodes.iter().any(|n| n.title.to_ascii_lowercase().contains(&needle));
                        if present == want_present {
                            matched = true;
                            break;
                        }
                        if Instant::now() >= deadline {
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(poll_ms));
                    }
                    if !matched {
                        return Err(format!(
                            "step {}: local {op} timed out after {timeout_ms}ms waiting for '{needle}'",
                            step_idx + 1
                        ));
                    }
                    json!({
                        "step": step_idx + 1,
                        "op": op,
                        "polls": polls,
                        "effect": "confirmed",
                        "route": "local-ax-wait",
                        "elapsedUs": step_start.elapsed().as_micros() as u64,
                    })
                }
                "wait_hash_change" => {
                    let baseline = if let Some(h) = step.get("fromHash").and_then(Value::as_str) {
                        h.trim().to_string()
                    } else {
                        self.observe(&json!({ "hwnd": target.hwnd }), perms)?.tree_hash
                    };
                    let timeout_ms = step
                        .get("timeoutMs")
                        .and_then(Value::as_u64)
                        .unwrap_or(3000)
                        .min(MAX_WAIT_MS);
                    let poll_ms = step.get("pollMs").and_then(Value::as_u64).unwrap_or(40).clamp(10, 500);
                    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
                    let mut polls = 0u32;
                    let mut next_hash;
                    let mut changed = false;
                    loop {
                        if self.is_stopped() {
                            return Err("emergency_stop_active: halted during hash wait".to_string());
                        }
                        polls += 1;
                        let snap = self.observe(&json!({ "hwnd": target.hwnd }), perms)?;
                        next_hash = snap.tree_hash;
                        if next_hash != baseline {
                            changed = true;
                            break;
                        }
                        if Instant::now() >= deadline {
                            break;
                        }
                        std::thread::sleep(Duration::from_millis(poll_ms));
                    }
                    if !changed {
                        return Err(format!(
                            "step {}: wait_hash_change timed out after {timeout_ms}ms (hash stayed {baseline})",
                            step_idx + 1
                        ));
                    }
                    json!({
                        "step": step_idx + 1,
                        "op": "wait_hash_change",
                        "fromHash": baseline,
                        "toHash": next_hash,
                        "polls": polls,
                        "effect": "confirmed",
                        "route": "local-hash-wait",
                        "elapsedUs": step_start.elapsed().as_micros() as u64,
                    })
                }
                "locate_click" => {
                    let raw_instruction = step
                        .get("instruction")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    let instruction = desktop::decode_escaped_utf16_surrogates(raw_instruction);
                    let instruction = instruction.trim();
                    if instruction.is_empty() {
                        return Err(format!("step {}: locate_click requires 'instruction'", step_idx + 1));
                    }
                    match decide_capture(perms, explicit, target_sensitive) {
                        CaptureDecision::Allow => {}
                        CaptureDecision::Deny(reason) => return Err(reason.to_string()),
                    }
                    let (w, h, bmp) = self.backend.capture_window(target.hwnd)?;
                    let grounded = crate::vision_client::VisionClient::default()
                        .ground_image(&bmp, instruction, 0, Some((w, h)))?;
                    if grounded.absent {
                        return Err(format!(
                            "step {}: vision target '{}' reported absent",
                            step_idx + 1,
                            instruction
                        ));
                    }
                    let gx = grounded.x.ok_or_else(|| "vision grounding missing x".to_string())?;
                    let gy = grounded.y.ok_or_else(|| "vision grounding missing y".to_string())?;
                    let screen_x = target.x.saturating_add(gx.round() as i32);
                    let screen_y = target.y.saturating_add(gy.round() as i32);
                    let button = step.get("button").and_then(Value::as_str).unwrap_or("left");
                    let mut outcome = self.backend.bg_click(target.hwnd, screen_x, screen_y, button)?;
                    if outcome.effect == "needs_focus" && allow_brief_focus {
                        let saved = self.backend.cursor_pos().ok();
                        self.backend.foreground_click(screen_x, screen_y, button)?;
                        if let Some((ox, oy)) = saved {
                            let _ = self.backend.move_cursor(ox, oy);
                            expected_cursor = Some((ox, oy));
                        }
                        outcome.effect = "confirmed";
                        outcome.route = "vision-brief-focus";
                        outcome.focus_taken = true;
                        outcome.cursor_restored = saved.is_some();
                    } else if outcome.effect == "needs_focus" {
                        return Err(format!("needs-focus: {}", outcome.note));
                    }
                    json!({
                        "step": step_idx + 1,
                        "op": "locate_click",
                        "x": screen_x,
                        "y": screen_y,
                        "confidence": grounded.confidence,
                        "effect": outcome.effect,
                        "route": outcome.route,
                        "focusTaken": outcome.focus_taken,
                        "elapsedUs": step_start.elapsed().as_micros() as u64,
                    })
                }
                "close_window" => {
                    let outcome = self.backend.bg_close(target.hwnd, &target.process_name)?;
                    json!({
                        "step": step_idx + 1,
                        "op": "close_window",
                        "effect": outcome.effect,
                        "route": outcome.route,
                        "elapsedUs": step_start.elapsed().as_micros() as u64,
                    })
                }
                "sleep" => {
                    let ms = step.get("ms").and_then(Value::as_u64).unwrap_or(50).min(MAX_SLEEP_MS);
                    std::thread::sleep(Duration::from_millis(ms));
                    json!({
                        "step": step_idx + 1,
                        "op": "sleep",
                        "ms": ms,
                        "effect": "confirmed",
                        "route": "local-timer",
                        "elapsedUs": step_start.elapsed().as_micros() as u64,
                    })
                }
                other => {
                    return Err(format!("step {}: unsupported Skydive op '{other}'", step_idx + 1));
                }
            };
            receipts.push(receipt);
        }

        let final_obs = if perms.observe || perms.desktop_capture {
            self.observe(&json!({ "hwnd": target.hwnd }), perms)
                .ok()
                .map(|s| s.to_json())
        } else {
            None
        };

        Ok(json!({
            "ok": true,
            "targetHwnd": target.hwnd,
            "app": target.process_name,
            "stepsCompleted": receipts.len(),
            "totalSteps": steps.len(),
            "elapsedMs": plan_start.elapsed().as_millis() as u64,
            "stepReceipts": receipts,
            "finalObservation": final_obs,
        }))
    }
}

static GLOBAL_SKYDIVE: OnceLock<SkydiveEngine> = OnceLock::new();

pub fn global_engine() -> &'static SkydiveEngine {
    GLOBAL_SKYDIVE.get_or_init(|| {
        SkydiveEngine::with_stop_flag(
            Arc::new(LiveWindowsBackend),
            Arc::clone(global_stop_arc()),
        )
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicI32;

    struct MockBackend {
        display_text: Mutex<String>,
        cursor_x: AtomicI32,
        cursor_y: AtomicI32,
        clicks: Mutex<Vec<(isize, i32, i32, String)>>,
        typed: Mutex<Vec<(isize, String)>>,
        chromium_mode: AtomicBool,
        nudge_cursor_on_click: AtomicBool,
    }

    impl MockBackend {
        fn new() -> Self {
            Self {
                display_text: Mutex::new("Display is 0".to_string()),
                cursor_x: AtomicI32::new(500),
                cursor_y: AtomicI32::new(500),
                clicks: Mutex::new(Vec::new()),
                typed: Mutex::new(Vec::new()),
                chromium_mode: AtomicBool::new(false),
                nudge_cursor_on_click: AtomicBool::new(false),
            }
        }
    }

    impl DesktopBackend for MockBackend {
        fn list_windows(&self) -> Result<Vec<WindowNode>, String> {
            Ok(vec![
                WindowNode {
                    hwnd: 1001,
                    parent_hwnd: 0,
                    pid: 4242,
                    title: "Calculator".to_string(),
                    class_name: "CalcFrame".to_string(),
                    role: "window",
                    ctrl_id: 0,
                    enabled: true,
                    visible: true,
                    minimized: false,
                    x: 100,
                    y: 100,
                    width: 400,
                    height: 500,
                    depth: 0,
                    process_name: "calc.exe".to_string(),
                },
                WindowNode {
                    hwnd: 9999,
                    parent_hwnd: 0,
                    pid: 7777,
                    title: "1Password - Personal Vault".to_string(),
                    class_name: "VaultWnd".to_string(),
                    role: "window",
                    ctrl_id: 0,
                    enabled: true,
                    visible: true,
                    minimized: false,
                    x: 0,
                    y: 0,
                    width: 800,
                    height: 600,
                    depth: 0,
                    process_name: "1password.exe".to_string(),
                },
            ])
        }
        fn foreground_hwnd(&self) -> Option<isize> {
            Some(1001)
        }
        fn inspect_tree(&self, root_hwnd: isize, _max_elements: usize) -> Result<Vec<WindowNode>, String> {
            if root_hwnd == 9999 {
                return Ok(vec![self.list_windows()?[1].clone()]);
            }
            let disp = self.display_text.lock().unwrap().clone();
            Ok(vec![
                self.list_windows()?[0].clone(),
                WindowNode {
                    hwnd: 1002,
                    parent_hwnd: 1001,
                    pid: 4242,
                    title: disp,
                    class_name: "Static".to_string(),
                    role: "text",
                    ctrl_id: 150,
                    enabled: true,
                    visible: true,
                    minimized: false,
                    x: 120,
                    y: 140,
                    width: 360,
                    height: 50,
                    depth: 1,
                    process_name: "calc.exe".to_string(),
                },
                WindowNode {
                    hwnd: 1003,
                    parent_hwnd: 1001,
                    pid: 4242,
                    title: "Five".to_string(),
                    class_name: "Button".to_string(),
                    role: "button",
                    ctrl_id: 135,
                    enabled: true,
                    visible: true,
                    minimized: false,
                    x: 200,
                    y: 300,
                    width: 60,
                    height: 40,
                    depth: 1,
                    process_name: "calc.exe".to_string(),
                },
                WindowNode {
                    hwnd: 1004,
                    parent_hwnd: 1001,
                    pid: 4242,
                    title: "Edit input".to_string(),
                    class_name: "Edit".to_string(),
                    role: "edit",
                    ctrl_id: 200,
                    enabled: true,
                    visible: true,
                    minimized: false,
                    x: 120,
                    y: 220,
                    width: 300,
                    height: 30,
                    depth: 1,
                    process_name: "calc.exe".to_string(),
                },
            ])
        }
        fn capture_window(&self, _root_hwnd: isize) -> Result<(u32, u32, Vec<u8>), String> {
            Ok((4, 4, vec![0x77; 54 + 64]))
        }
        fn cursor_pos(&self) -> Result<(i32, i32), String> {
            Ok((self.cursor_x.load(Ordering::SeqCst), self.cursor_y.load(Ordering::SeqCst)))
        }
        fn bg_click(&self, hwnd: isize, x: i32, y: i32, button: &str) -> Result<BackgroundInputOutcome, String> {
            if self.chromium_mode.load(Ordering::SeqCst) {
                return Ok(BackgroundInputOutcome {
                    effect: "needs_focus",
                    route: "chromium-surface",
                    target_hwnd: hwnd,
                    focus_taken: false,
                    cursor_restored: true,
                    note: "Chromium surface needs CDP or brief focus".to_string(),
                });
            }
            self.clicks.lock().unwrap().push((hwnd, x, y, button.to_string()));
            if self.nudge_cursor_on_click.load(Ordering::SeqCst) {
                self.cursor_x.store(612, Ordering::SeqCst);
            }
            if hwnd == 1003 {
                *self.display_text.lock().unwrap() = "Display is 56".to_string();
            }
            Ok(BackgroundInputOutcome {
                effect: "confirmed",
                route: "bm-click",
                target_hwnd: hwnd,
                focus_taken: false,
                cursor_restored: true,
                note: String::new(),
            })
        }
        fn bg_type(&self, hwnd: isize, text: &str) -> Result<BackgroundInputOutcome, String> {
            self.typed.lock().unwrap().push((hwnd, text.to_string()));
            Ok(BackgroundInputOutcome {
                effect: "confirmed",
                route: "wm-char",
                target_hwnd: hwnd,
                focus_taken: false,
                cursor_restored: true,
                note: String::new(),
            })
        }
        fn bg_key(&self, hwnd: isize, _key: &str) -> Result<BackgroundInputOutcome, String> {
            Ok(BackgroundInputOutcome {
                effect: "confirmed",
                route: "wm-key",
                target_hwnd: hwnd,
                focus_taken: false,
                cursor_restored: true,
                note: String::new(),
            })
        }
        fn bg_scroll(&self, hwnd: isize, _x: i32, _y: i32, _delta: i32) -> Result<BackgroundInputOutcome, String> {
            Ok(BackgroundInputOutcome {
                effect: "confirmed",
                route: "wm-mousewheel",
                target_hwnd: hwnd,
                focus_taken: false,
                cursor_restored: true,
                note: String::new(),
            })
        }
        fn bg_close(&self, hwnd: isize, process_name: &str) -> Result<BackgroundInputOutcome, String> {
            if process_name.eq_ignore_ascii_case("explorer.exe") {
                return Err("refusing to close protected host process".to_string());
            }
            Ok(BackgroundInputOutcome {
                effect: "posted",
                route: "wm-close",
                target_hwnd: hwnd,
                focus_taken: false,
                cursor_restored: true,
                note: String::new(),
            })
        }
        fn foreground_click(&self, x: i32, y: i32, button: &str) -> Result<(), String> {
            self.clicks.lock().unwrap().push((1001, x, y, format!("fg:{button}")));
            Ok(())
        }
        fn foreground_type(&self, text: &str) -> Result<(), String> {
            self.typed.lock().unwrap().push((1001, format!("fg:{text}")));
            Ok(())
        }
        fn move_cursor(&self, x: i32, y: i32) -> Result<(), String> {
            self.cursor_x.store(x, Ordering::SeqCst);
            self.cursor_y.store(y, Ordering::SeqCst);
            Ok(())
        }
    }

    fn granted_perms() -> Permissions {
        Permissions {
            observe: true,
            input: true,
            clipboard_read: false,
            clipboard_write: false,
            screenshot_export: false,
            desktop_capture: true,
        }
    }

    #[test]
    fn skydive_executes_multi_step_background_plan_with_local_waits_and_zero_cursor_move() {
        let mock = Arc::new(MockBackend::new());
        let engine = SkydiveEngine::new(mock.clone());
        let perms = granted_perms();

        let snap_prev = engine.observe(&json!({ "app": "calc" }), &perms).unwrap();
        let snap1 = engine.observe(&json!({ "app": "calc" }), &perms).unwrap();
        assert_ne!(snap_prev.capture_id, snap1.capture_id);
        assert_eq!(
            snap_prev.tree_hash, snap1.tree_hash,
            "tree_hash must stay invariant across consecutive observations of an unchanged window"
        );
        assert!(snap1.ax_text.contains("button Five, ID: 135"));
        let btn_tok = format!("{}:2", snap1.capture_id);
        let edit_tok = format!("{}:3", snap1.capture_id);

        let res = engine
            .act(
                &json!({
                    "app": "calc",
                    "explicitlyApproved": true,
                    "steps": [
                        { "op": "click", "token": btn_tok },
                        { "op": "wait_text", "text": "Display is 56", "timeoutMs": 500, "pollMs": 10 },
                        { "op": "type", "token": edit_tok, "text": "A🧬" },
                        { "op": "key", "key": "Return" }
                    ]
                }),
                &perms,
            )
            .unwrap();
        assert_eq!(res["ok"], true);
        assert_eq!(res["stepsCompleted"], 4);
        assert_eq!(res["stepReceipts"][0]["route"], "bm-click");
        assert_eq!(res["stepReceipts"][0]["focusTaken"], false);
        assert_eq!(res["stepReceipts"][1]["route"], "local-ax-wait");
        assert_eq!(mock.cursor_pos().unwrap(), (500, 500), "background execution never moves cursor");

        // Stale capture_id token after finalObservation created a newer snapshot must be refused!
        let stale_err = engine
            .act(
                &json!({
                    "app": "calc",
                    "explicitlyApproved": true,
                    "steps": [{ "op": "click", "token": format!("{}:2", snap1.capture_id) }]
                }),
                &perms,
            )
            .unwrap_err();
        assert!(stale_err.contains("stale_capture_id"), "unexpected error: {stale_err}");
    }

    #[test]
    fn skydive_excludes_sensitive_windows_and_halts_on_cursor_takeover_or_emergency_stop() {
        let mock = Arc::new(MockBackend::new());
        let engine = SkydiveEngine::new(mock.clone());
        let perms = granted_perms();

        // 1. Sensitive window (1Password) is hard-blocked on both observe and act
        let obs_err = engine.observe(&json!({ "app": "1password" }), &perms).unwrap_err();
        assert!(obs_err.contains("sensitive"));
        let act_err = engine
            .act(
                &json!({
                    "app": "1password",
                    "explicitlyApproved": true,
                    "steps": [{ "op": "click", "x": 50, "y": 50 }]
                }),
                &perms,
            )
            .unwrap_err();
        assert!(act_err.contains("sensitive"));

        // 2. Cursor takeover halts brief-focus foreground fallback immediately
        mock.chromium_mode.store(true, Ordering::SeqCst);
        mock.cursor_x.store(750, Ordering::SeqCst); // simulate human moving cursor between steps
        let snap = engine.observe(&json!({ "app": "calc" }), &perms).unwrap();
        mock.cursor_x.store(500, Ordering::SeqCst);
        // First click uses brief focus; simulate human moving mouse before step 2
        let needs_focus_err = engine
            .act(
                &json!({
                    "app": "calc",
                    "explicitlyApproved": true,
                    "allowBriefFocus": false,
                    "steps": [{ "op": "click", "token": format!("{}:2", snap.capture_id) }]
                }),
                &perms,
            )
            .unwrap_err();
        assert!(needs_focus_err.contains("needs-focus"));

        // 3. Emergency stop halts immediately until resumed
        engine.trigger_stop();
        let stop_err = engine.observe(&json!({ "app": "calc" }), &perms).unwrap_err();
        assert!(stop_err.contains("emergency_stop_active"));
        engine.clear_stop();
        assert!(engine.observe(&json!({ "app": "calc" }), &perms).is_ok());

        // 4. Operator cursor movement between steps triggers cursor_takeover even in default background mode,
        //    and cross-window tokens fail closed with cross_window_token.
        mock.chromium_mode.store(false, Ordering::SeqCst);
        let snap_ok = engine.observe(&json!({ "app": "calc" }), &perms).unwrap();
        let cross_err = engine
            .snapshots
            .lock()
            .unwrap()
            .resolve_token(2222, 8888, &format!("{}:2", snap_ok.capture_id))
            .unwrap_err();
        assert!(cross_err.contains("cross_window_token"), "got: {cross_err}");

        mock.nudge_cursor_on_click.store(true, Ordering::SeqCst);
        let takeover_err = engine
            .act(
                &json!({
                    "app": "calc",
                    "explicitlyApproved": true,
                    "steps": [
                        { "op": "click", "token": format!("{}:2", snap_ok.capture_id) },
                        { "op": "key", "key": "Return" }
                    ]
                }),
                &perms,
            )
            .unwrap_err();
        assert!(takeover_err.contains("cursor_takeover"), "expected cursor_takeover, got: {takeover_err}");
    }
}
