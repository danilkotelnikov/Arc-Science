#![forbid(unsafe_code)]

use serde_json::{json, Value};

use crate::browser::DonutClient;
use crate::desktop;
use crate::policy::{decide_capture, validate_action, Permissions};
use crate::research::{crawler_command_payload, plan_research, ResearchRequest};
use crate::scheduler::ResearchScheduler;
use crate::toolpacks;
use crate::vision::{models_json, validate_grounding};
use crate::vision_client::VisionClient;

pub fn status() -> Value {
    json!({
        "ok": true,
        "name": "archer",
        "version": crate::VERSION,
        "donut": { "api": "http://127.0.0.1:10108", "embeddedFork": true },
        "permissions": Permissions::default().to_json(),
        "models": models_json(),
        "toolpacks": toolpacks::summary()["count"],
    })
}

pub fn research_scheduler() -> Result<ResearchScheduler, String> {
    let home = std::env::var("ARC_HOME").ok().filter(|s| !s.trim().is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| std::env::var("USERPROFILE").ok().or_else(|| std::env::var("HOME").ok()).map(|h| std::path::PathBuf::from(h).join(".arc")))
        .ok_or_else(|| "cannot resolve ARC_HOME".to_string())?;
    ResearchScheduler::open(&home.join("archer-research-jobs.json"))
}

/// JSON-RPC-like local command dispatcher for Archer UI and IPC adapters.
pub fn handle_command(message: &Value) -> Value {
    let id = message.get("id").cloned().unwrap_or(Value::Null);
    let method = message.get("method").and_then(Value::as_str).unwrap_or("");
    let params = message.get("params").cloned().unwrap_or_else(|| json!({}));
    let result = match method {
        "status" => Ok(status()),
        "permissions" => Ok(Permissions::default().to_json()),
        "tools.list" => Ok(toolpacks::summary()),
        "vision.models" => Ok(models_json()),
        "vision.locate" => vision_locate(&params),
        "vision.parse" => vision_parse(&params),
        "capture.decide" => {
            let explicit = params.get("explicitlyApproved").and_then(Value::as_bool).unwrap_or(false);
            let sensitive = params.get("sensitiveWindow").and_then(Value::as_bool).unwrap_or_else(|| {
                desktop::foreground_window_title()
                    .as_deref()
                    .is_some_and(crate::policy::is_sensitive_window_title)
            });
            let decision = decide_capture(&Permissions::default(), explicit, sensitive);
            Ok(json!({ "decision": match decision {
                crate::policy::CaptureDecision::Allow => "allow",
                crate::policy::CaptureDecision::Deny(reason) => reason,
            }, "foregroundSensitive": sensitive }))
        }
        "action.validate" => {
            let kind = params.get("kind").and_then(Value::as_str).unwrap_or("");
            let x = params.get("x").and_then(Value::as_f64);
            let y = params.get("y").and_then(Value::as_f64);
            let bounds = params.get("bounds").and_then(|v| {
                let w = v.get("w").and_then(Value::as_u64)? as u32;
                let h = v.get("h").and_then(Value::as_u64)? as u32;
                Some((w, h))
            });
            let age = params.get("frameAgeMs").and_then(Value::as_u64).unwrap_or(u64::MAX);
            validate_action(kind, x, y, bounds, age).map(|_| json!({ "ok": true }))
        }
        "vision.ground" => {
            let point = params.get("point").and_then(|p| {
                Some((p.get("x")?.as_f64()?, p.get("y")?.as_f64()?))
            });
            let confidence = params.get("confidence").and_then(Value::as_f64).unwrap_or(0.0);
            let absent = params.get("absent").and_then(Value::as_bool).unwrap_or(false);
            let age = params.get("frameAgeMs").and_then(Value::as_u64).unwrap_or(u64::MAX);
            let bounds = params.get("bounds").and_then(|v| {
                let w = v.get("w").and_then(Value::as_u64)? as u32;
                let h = v.get("h").and_then(Value::as_u64)? as u32;
                Some((w, h))
            });
            validate_grounding(point, confidence, absent, age, bounds).map(|_| json!({ "accepted": true }))
        }
        "desktop.screen" => desktop_screen(),
        "desktop.foreground" => desktop_foreground(),
        "desktop.protect" => desktop_protect(&params),
        "desktop.move" => desktop_move(&params),
        "desktop.click" => desktop_click(&params),
        "desktop.type" => desktop_type(&params),
        "desktop.capture" => desktop_capture(),
        "clipboard.read" => clipboard_read(&params),
        "clipboard.write" => clipboard_write(&params),
        "browser.profiles" => DonutClient::default().list_profiles(),
        "browser.storageState" => {
            let profile = params.get("profile").and_then(Value::as_str).unwrap_or("a2api");
            browser_storage_state(profile)
        }
        "browser.run" => {
            let profile_id = params.get("profileId").and_then(Value::as_str).unwrap_or("");
            if let Some(url) = params.get("url").and_then(Value::as_str) {
                let headless = params.get("headless").and_then(Value::as_bool).unwrap_or(false);
                DonutClient::default().run_profile_at(profile_id, url, headless)
            } else {
                DonutClient::default().run_profile(profile_id)
            }
        }
        "browser.openUrl" => {
            let profile_id = params.get("profileId").and_then(Value::as_str).unwrap_or("");
            let url = params.get("url").and_then(Value::as_str).unwrap_or("");
            DonutClient::default().open_url(profile_id, url)
        }
        "research.plan" => {
            let query = params.get("query").and_then(Value::as_str).unwrap_or("");
            let max_results = params.get("maxResults").and_then(Value::as_u64).unwrap_or(8) as usize;
            let urls: Vec<String> = params
                .get("urls")
                .and_then(Value::as_array)
                .map(|a| a.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
                .unwrap_or_default();
            let plan = plan_research(&ResearchRequest { query: query.to_string(), max_results: max_results.min(100), urls });
            Ok(json!({ "queries": plan.queries, "targets": plan.targets, "rejected": plan.rejected }))
        }
        "research.crawlerPayload" => {
            let command = params.get("command").and_then(Value::as_str).unwrap_or("web_search");
            let query = params.get("query").and_then(Value::as_str).unwrap_or("");
            let max_results = params.get("maxResults").and_then(Value::as_u64).unwrap_or(8) as usize;
            Ok(crawler_command_payload(command, query, max_results.min(100)))
        }
        "research.enqueue" => research_enqueue(&params),
        "research.list" => research_list(),
        "research.claim" => research_claim(&params),
        "research.complete" => research_complete(&params),
        "research.fail" => research_fail(&params),
        "research.cancel" => research_cancel(&params),
        other => Err(format!("unknown method: {other}")),
    };
    match result {
        Ok(value) => json!({ "jsonrpc": "2.0", "id": id, "result": value }),
        Err(error) => json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": error } }),
    }
}

fn browser_storage_state(profile_name: &str) -> Result<Value, String> {
    let client = DonutClient::default();
    let id = client.find_profile_id(profile_name)?.ok_or_else(|| format!("Donut profile not found: {profile_name}"))?;
    let state = client.storage_state(&id)?;
    let cookies = state.get("cookies").and_then(Value::as_array).cloned().unwrap_or_default();
    let google_names: Vec<String> = cookies
        .iter()
        .filter(|c| c.get("domain").and_then(Value::as_str).is_some_and(|d| d.contains("google.com")))
        .filter_map(|c| c.get("name").and_then(Value::as_str).map(str::to_string))
        .collect();
    let has_session = ["SID", "__Secure-1PSID", "__Secure-3PSID", "HSID", "SSID", "SAPISID"]
        .iter()
        .any(|n| google_names.iter().any(|got| got == n));
    Ok(json!({
        "profileId": id,
        "totalCookies": cookies.len(),
        "googleCookieNames": google_names,
        "hasGoogleSession": has_session,
    }))
}

fn desktop_screen() -> Result<Value, String> {
    let size = desktop::screen_size()?;
    Ok(json!({ "width": size.width, "height": size.height }))
}

fn desktop_foreground() -> Result<Value, String> {
    Ok(json!({ "title": desktop::foreground_window_title() }))
}

fn desktop_protect(params: &Value) -> Result<Value, String> {
    let hwnd = params.get("hwnd").and_then(Value::as_i64).unwrap_or(0);
    if hwnd <= 0 || hwnd > isize::MAX as i64 {
        return Err("valid window handle required".to_string());
    }
    desktop::set_content_protection(hwnd as isize)?;
    Ok(json!({ "protected": true }))
}

fn desktop_coords(params: &Value) -> Result<(i32, i32), String> {
    let x = params.get("x").and_then(Value::as_i64).ok_or("x is required")?;
    let y = params.get("y").and_then(Value::as_i64).ok_or("y is required")?;
    if x < i32::MIN as i64 || x > i32::MAX as i64 || y < i32::MIN as i64 || y > i32::MAX as i64 {
        return Err("coordinate out of range".to_string());
    }
    Ok((x as i32, y as i32))
}

fn desktop_move(params: &Value) -> Result<Value, String> {
    let (x, y) = desktop_coords(params)?;
    desktop::move_pointer(x, y)?;
    Ok(json!({ "ok": true }))
}

fn desktop_click(params: &Value) -> Result<Value, String> {
    let (x, y) = desktop_coords(params)?;
    let button = params.get("button").and_then(Value::as_str).unwrap_or("left");
    desktop::click(x, y, button)?;
    Ok(json!({ "ok": true }))
}

fn vision_parse(params: &Value) -> Result<Value, String> {
    let raw = params.get("raw").and_then(Value::as_str).ok_or("raw model answer is required")?;
    let age = params.get("frameAgeMs").and_then(Value::as_u64).unwrap_or(0);
    let bounds = params.get("bounds").and_then(|v| {
        let w = v.get("w").and_then(Value::as_u64)? as u32;
        let h = v.get("h").and_then(Value::as_u64)? as u32;
        Some((w, h))
    });
    let result = crate::vision::ground_from_text(raw, age, bounds)?;
    Ok(json!({
        "absent": result.absent,
        "x": result.x,
        "y": result.y,
        "confidence": result.confidence,
    }))
}

fn vision_locate(params: &Value) -> Result<Value, String> {
    let instruction = params.get("instruction").and_then(Value::as_str).unwrap_or("").trim();
    if instruction.is_empty() {
        return Err("instruction is required".to_string());
    }
    let explicit = params.get("explicitlyApproved").and_then(Value::as_bool).unwrap_or(false);
    let title = desktop::foreground_window_title();
    let sensitive = title.as_deref().is_some_and(crate::policy::is_sensitive_window_title);
    match decide_capture(&Permissions::default(), explicit, sensitive) {
        crate::policy::CaptureDecision::Allow => {}
        crate::policy::CaptureDecision::Deny(reason) => return Err(reason.to_string()),
    }
    let bmp = desktop::capture_screen_bmp()?;
    let bounds = desktop::screen_size().ok().map(|s| (s.width, s.height));
    let age = params.get("frameAgeMs").and_then(Value::as_u64).unwrap_or(0);
    let result = VisionClient::default().ground_image(&bmp, instruction, age, bounds)?;
    Ok(json!({
        "absent": result.absent,
        "x": result.x,
        "y": result.y,
        "confidence": result.confidence,
        "bounds": bounds.map(|(w, h)| json!({ "w": w, "h": h })),
        "model": VisionClient::default().model,
    }))
}

fn clipboard_read(params: &Value) -> Result<Value, String> {
    if params.get("explicitlyApproved").and_then(Value::as_bool) != Some(true) {
        return Err("clipboard read requires explicit approval".to_string());
    }
    let text = desktop::clipboard_get_text()?;
    Ok(json!({ "text": text, "chars": text.chars().count() }))
}

fn clipboard_write(params: &Value) -> Result<Value, String> {
    let text = params.get("text").and_then(Value::as_str).ok_or("text is required")?;
    desktop::clipboard_set_text(text)?;
    Ok(json!({ "ok": true }))
}

fn desktop_capture() -> Result<Value, String> {
    let title = desktop::foreground_window_title();
    let sensitive = title.as_deref().is_some_and(crate::policy::is_sensitive_window_title);
    match crate::policy::decide_capture(&Permissions::default(), true, sensitive) {
        crate::policy::CaptureDecision::Allow => {
            let bmp = desktop::capture_screen_bmp()?;
            Ok(json!({ "format": "bmp", "bytes": bmp.len(), "foregroundSensitive": sensitive }))
        }
        crate::policy::CaptureDecision::Deny(reason) => Err(reason.to_string()),
    }
}

fn desktop_type(params: &Value) -> Result<Value, String> {
    let text = params.get("text").and_then(Value::as_str).unwrap_or("");
    desktop::type_text(text)?;
    Ok(json!({ "ok": true }))
}

fn research_enqueue(params: &Value) -> Result<Value, String> {
    let mut scheduler = research_scheduler()?;
    let kind = params.get("kind").and_then(Value::as_str).unwrap_or("web_search");
    let query = params.get("query").and_then(Value::as_str).unwrap_or("");
    let url = params.get("url").and_then(Value::as_str);
    scheduler.enqueue(kind, query, url)
}

fn research_list() -> Result<Value, String> {
    let scheduler = research_scheduler()?;
    Ok(json!({ "jobs": scheduler.list() }))
}

fn research_claim(params: &Value) -> Result<Value, String> {
    let mut scheduler = research_scheduler()?;
    let now = params.get("now").and_then(Value::as_u64).unwrap_or(u64::MAX);
    Ok(json!({ "job": scheduler.claim(now)? }))
}

fn research_complete(params: &Value) -> Result<Value, String> {
    let mut scheduler = research_scheduler()?;
    let id = params.get("id").and_then(Value::as_str).unwrap_or("");
    let result = params.get("result").cloned().unwrap_or(Value::Null);
    scheduler.complete(id, result)?;
    Ok(json!({ "ok": true }))
}

fn research_fail(params: &Value) -> Result<Value, String> {
    let mut scheduler = research_scheduler()?;
    let id = params.get("id").and_then(Value::as_str).unwrap_or("");
    let error = params.get("error").and_then(Value::as_str).unwrap_or("unknown error");
    scheduler.fail(id, error)?;
    Ok(json!({ "ok": true }))
}

fn research_cancel(params: &Value) -> Result<Value, String> {
    let mut scheduler = research_scheduler()?;
    let id = params.get("id").and_then(Value::as_str).unwrap_or("");
    scheduler.cancel(id)?;
    Ok(json!({ "ok": true }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dispatches_policy_and_tool_commands() {
        let r = handle_command(&json!({"id":1,"method":"tools.list","params":{}}));
        assert_eq!(r["result"]["count"], 13);
        let r = handle_command(&json!({"id":2,"method":"capture.decide","params":{"explicitlyApproved":false}}));
        assert!(r["result"]["decision"].as_str().unwrap().contains("approval"));
        let r = handle_command(&json!({"id":3,"method":"research.plan","params":{"query":"q","maxResults":20,"urls":["https://example.com/a"]}}));
        assert_eq!(r["result"]["targets"][0], "https://example.com/a");
        let r = handle_command(&json!({"id":4,"method":"vision.parse","params":{"raw":"{\"x\":500,\"y\":500}","bounds":{"w":800,"h":600},"frameAgeMs":10}}));
        assert_eq!(r["result"]["x"], 400.0);
        assert_eq!(r["result"]["y"], 300.0);
    }
}
