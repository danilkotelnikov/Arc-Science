#![forbid(unsafe_code)]

use serde_json::{json, Value};
use std::path::{Path, PathBuf};

use crate::browser::DonutClient;
use crate::desktop;
use crate::policy::{
    decide_capture, decide_clipboard_read, decide_clipboard_write, decide_input, default_arc_home,
    permissions_file, redact_text, validate_action, verify_admin_token, CaptureDecision,
    Permissions,
};
use crate::research::{crawler_command_payload, plan_research, ResearchRequest};
use crate::scheduler::ResearchScheduler;
use crate::toolpacks;
use crate::vision::{models_json, validate_grounding};
use crate::vision_client::VisionClient;

fn load_persisted_permissions(arc_home: Option<&Path>) -> Permissions {
    match arc_home
        .map(Path::to_path_buf)
        .or_else(default_arc_home)
    {
        Some(home) => Permissions::load_from(&permissions_file(&home)),
        None => Permissions::default(),
    }
}

pub fn status() -> Value {
    status_with_home(None)
}

pub fn status_with_home(arc_home: Option<&Path>) -> Value {
    let perms = load_persisted_permissions(arc_home);
    json!({
        "ok": true,
        "name": "archer",
        "version": crate::VERSION,
        "skydive": {
            "enabled": true,
            "backgroundDelivery": true,
            "jitCompiledPlans": true,
            "emergencyStop": crate::skydive::is_emergency_stopped(),
        },
        "donut": { "api": "http://127.0.0.1:10108", "embeddedFork": true, "cdpEngine": true },
        "permissions": perms.to_json(),
        "models": models_json(),
        "toolpacks": toolpacks::summary()["count"],
    })
}

pub fn research_scheduler_with_home(arc_home: Option<&Path>) -> Result<ResearchScheduler, String> {
    let home: PathBuf = arc_home
        .map(Path::to_path_buf)
        .or_else(default_arc_home)
        .ok_or_else(|| "cannot resolve ARC_HOME".to_string())?;
    ResearchScheduler::open(&home.join("archer-research-jobs.json"))
}

pub fn research_scheduler() -> Result<ResearchScheduler, String> {
    research_scheduler_with_home(None)
}

fn combine_foreground_sensitivity(params: &Value, os_title: Option<&str>) -> bool {
    let caller_flagged = params
        .get("sensitiveWindow")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let os_foreground_sensitive = os_title.is_some_and(crate::policy::is_sensitive_window_title);
    caller_flagged || os_foreground_sensitive
}

fn is_foreground_sensitive(params: &Value) -> bool {
    combine_foreground_sensitivity(params, desktop::foreground_window_title().as_deref())
}

fn is_explicitly_approved(params: &Value) -> bool {
    params
        .get("explicitlyApproved")
        .or_else(|| params.get("explicitly_approved"))
        .and_then(Value::as_bool)
        .unwrap_or(false)
}

/// JSON-RPC-like local command dispatcher for Archer UI and IPC adapters.
pub fn handle_command(message: &Value) -> Value {
    handle_command_with_home(message, None)
}

pub fn handle_command_with_home(message: &Value, arc_home: Option<&Path>) -> Value {
    let id = message.get("id").cloned().unwrap_or(Value::Null);
    let method = message.get("method").and_then(Value::as_str).unwrap_or("");
    let params = message.get("params").cloned().unwrap_or_else(|| json!({}));
    let perms = load_persisted_permissions(arc_home);

    let result = match method {
        "status" => Ok(status_with_home(arc_home)),
        "permissions" => Ok(perms.to_json()),
        "permissions.set" => permissions_set(&params, arc_home),
        "tools.list" => Ok(toolpacks::summary()),
        "vision.models" => Ok(models_json()),
        "vision.locate" => vision_locate(&params, &perms),
        "vision.parse" => vision_parse(&params),
        "capture.decide" => {
            let explicit = is_explicitly_approved(&params);
            let sensitive = is_foreground_sensitive(&params);
            let decision = decide_capture(&perms, explicit, sensitive);
            Ok(json!({
                "decision": match decision {
                    CaptureDecision::Allow => "allow",
                    CaptureDecision::Deny(reason) => reason,
                },
                "foregroundSensitive": sensitive,
            }))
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
            let age = params
                .get("frameAgeMs")
                .and_then(Value::as_u64)
                .unwrap_or(u64::MAX);
            validate_action(kind, x, y, bounds, age).map(|_| json!({ "ok": true }))
        }
        "vision.ground" => {
            let point = params
                .get("point")
                .and_then(|p| Some((p.get("x")?.as_f64()?, p.get("y")?.as_f64()?)));
            let confidence = params
                .get("confidence")
                .and_then(Value::as_f64)
                .unwrap_or(0.0);
            let absent = params
                .get("absent")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let age = params
                .get("frameAgeMs")
                .and_then(Value::as_u64)
                .unwrap_or(u64::MAX);
            let bounds = params.get("bounds").and_then(|v| {
                let w = v.get("w").and_then(Value::as_u64)? as u32;
                let h = v.get("h").and_then(Value::as_u64)? as u32;
                Some((w, h))
            });
            validate_grounding(point, confidence, absent, age, bounds)
                .map(|_| json!({ "accepted": true }))
        }
        "desktop.screen" => {
            if !perms.observe && !perms.desktop_capture {
                Err("screen metadata observation is not permitted in this session".to_string())
            } else {
                desktop_screen()
            }
        }
        "desktop.foreground" => {
            if !perms.observe && !perms.desktop_capture {
                Err("foreground window observation is not permitted in this session".to_string())
            } else {
                desktop_foreground()
            }
        }
        "desktop.protect" => desktop_protect(&params),
        "desktop.move" => desktop_move(&params, &perms),
        "desktop.click" => desktop_click(&params, &perms),
        "desktop.type" => desktop_type(&params, &perms),
        "desktop.capture" => desktop_capture(&params, &perms),
        "desktop.launch" => desktop_launch(&params, &perms),
        "clipboard.read" => clipboard_read(&params, &perms),
        "clipboard.write" => clipboard_write(&params, &perms),
        "skydive.windows" => crate::skydive::global_engine().list_windows_summary(&perms),
        "skydive.observe" => crate::skydive::global_engine()
            .observe(&params, &perms)
            .map(|s| s.to_json()),
        "skydive.act" => crate::skydive::global_engine().act(&params, &perms),
        "skydive.stop" => {
            crate::skydive::trigger_emergency_stop();
            Ok(json!({ "ok": true, "emergencyStop": true }))
        }
        "skydive.resume" => {
            if !is_explicitly_approved(&params) {
                Err("resuming after emergency stop requires explicitlyApproved: true".to_string())
            } else {
                crate::skydive::clear_emergency_stop();
                Ok(json!({ "ok": true, "emergencyStop": false }))
            }
        }
        "browser.profiles" => DonutClient::default().list_profiles(),
        "browser.storageState" => {
            let profile = params
                .get("profile")
                .and_then(Value::as_str)
                .unwrap_or("a2api");
            browser_storage_state(profile)
        }
        "browser.run" => browser_run(&params, &perms),
        "browser.openUrl" => {
            let profile_id = params
                .get("profileId")
                .and_then(Value::as_str)
                .unwrap_or("");
            let url = params.get("url").and_then(Value::as_str).unwrap_or("");
            DonutClient::default().open_url(profile_id, url)
        }
        "browser.observe" => browser_observe(&params, &perms, arc_home),
        "browser.act" => browser_act(&params, &perms, arc_home),
        "browser.stop" => browser_stop(&params, &perms),
        "research.plan" => {
            let query = params.get("query").and_then(Value::as_str).unwrap_or("");
            let max_results = params
                .get("maxResults")
                .and_then(Value::as_u64)
                .unwrap_or(8) as usize;
            let urls: Vec<String> = params
                .get("urls")
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default();
            let plan = plan_research(&ResearchRequest {
                query: query.to_string(),
                max_results: max_results.min(100),
                urls,
            });
            Ok(json!({ "queries": plan.queries, "targets": plan.targets, "rejected": plan.rejected }))
        }
        "research.crawlerPayload" => {
            let command = params
                .get("command")
                .and_then(Value::as_str)
                .unwrap_or("web_search");
            let query = params.get("query").and_then(Value::as_str).unwrap_or("");
            let max_results = params
                .get("maxResults")
                .and_then(Value::as_u64)
                .unwrap_or(8) as usize;
            Ok(crawler_command_payload(
                command,
                query,
                max_results.min(100),
            ))
        }
        "research.enqueue" => research_enqueue(&params, arc_home),
        "research.list" => research_list(arc_home),
        "research.claim" => research_claim(&params, arc_home),
        "research.complete" => research_complete(&params, arc_home),
        "research.fail" => research_fail(&params, arc_home),
        "research.cancel" => research_cancel(&params, arc_home),
        other => Err(format!("unknown method: {other}")),
    };
    match result {
        Ok(value) => json!({ "jsonrpc": "2.0", "id": id, "result": value }),
        Err(error) => json!({ "jsonrpc": "2.0", "id": id, "error": { "code": -32000, "message": error } }),
    }
}

fn permissions_set(params: &Value, arc_home: Option<&Path>) -> Result<Value, String> {
    if !is_explicitly_approved(params) {
        return Err("updating permissions requires explicit user approval".to_string());
    }
    let home = arc_home
        .map(Path::to_path_buf)
        .or_else(default_arc_home)
        .ok_or_else(|| "cannot resolve ARC_HOME".to_string())?;
    let admin_tok = params
        .get("adminToken")
        .or_else(|| params.get("admin_token"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if !verify_admin_token(&home, admin_tok) {
        return Err("updating permissions over RPC requires a valid .archer-admin-token".to_string());
    }
    let next_source = params.get("permissions").unwrap_or(params);
    let next = Permissions::from_json(next_source);
    next.save_to(&permissions_file(&home))?;
    Ok(json!({ "ok": true, "permissions": next.to_json() }))
}

fn browser_storage_state(profile_name: &str) -> Result<Value, String> {
    let client = DonutClient::default();
    let id = client
        .find_profile_id(profile_name)?
        .ok_or_else(|| format!("Donut profile not found: {profile_name}"))?;
    let state = client.storage_state(&id)?;
    let cookies = state
        .get("cookies")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let google_names: Vec<String> = cookies
        .iter()
        .filter(|c| {
            c.get("domain")
                .and_then(Value::as_str)
                .is_some_and(|d| d.contains("google.com"))
        })
        .filter_map(|c| c.get("name").and_then(Value::as_str).map(str::to_string))
        .collect();
    let has_session = [
        "SID",
        "__Secure-1PSID",
        "__Secure-3PSID",
        "HSID",
        "SSID",
        "SAPISID",
    ]
    .iter()
    .any(|n| google_names.iter().any(|got| got == n));
    Ok(json!({
        "profileId": id,
        "totalCookies": cookies.len(),
        "googleCookieNames": google_names,
        "hasGoogleSession": has_session,
    }))
}

fn browser_observe(params: &Value, perms: &Permissions, arc_home: Option<&Path>) -> Result<Value, String> {
    if !perms.observe && !perms.desktop_capture {
        return Err("Donut browser observation requires observe or desktopCapture permission".to_string());
    }
    let mut clean = params.clone();
    if let Some(obj) = clean.as_object_mut() {
        obj.remove("wsUrl");
    }
    let profile_id = clean
        .get("profileId")
        .or_else(|| clean.get("profile"))
        .and_then(Value::as_str)
        .unwrap_or("research");
    if !crate::donut_daemon::valid_id(profile_id) {
        return Err("invalid Donut profileId".to_string());
    }
    if let Ok(res) = DonutClient::default().observe_profile(profile_id, &clean) {
        return Ok(res);
    }
    let mut state = crate::donut_daemon::DonutState::open(arc_home);
    let data_dir = state.profile_data_dir(profile_id);
    let headless = clean
        .get("headless")
        .and_then(Value::as_bool)
        .unwrap_or(profile_id == "research");
    let url = clean.get("url").and_then(Value::as_str);
    let snap = crate::cdp::global_donut_engine().observe(
        profile_id,
        data_dir.as_deref(),
        headless,
        url,
        &clean,
    )?;
    if let Some(p) = state.profiles.iter_mut().find(|p| p.id == profile_id || p.name == profile_id) {
        p.running = true;
        p.headless = headless;
        if crate::donut_daemon::valid_http_url(&snap.url) {
            p.last_url = snap.url.clone();
        }
        let _ = state.persist();
    }
    Ok(snap.to_json())
}

fn browser_run(params: &Value, perms: &Permissions) -> Result<Value, String> {
    decide_input(perms, is_explicitly_approved(params), false).map_err(str::to_string)?;
    let profile_id = params
        .get("profileId")
        .or_else(|| params.get("profile"))
        .and_then(Value::as_str)
        .unwrap_or("research");
    let url = params.get("url").and_then(Value::as_str);
    let headless = params
        .get("headless")
        .and_then(Value::as_bool)
        .unwrap_or(profile_id == "research" || profile_id == "tor");
    let http = if let Some(target) = url {
        DonutClient::default().run_profile_at(profile_id, target, headless)
    } else {
        DonutClient::default().run_profile(profile_id)
    };
    if let Ok(res) = http {
        return Ok(res);
    }
    let snap = crate::cdp::global_donut_engine().observe(
        profile_id,
        None,
        headless,
        url,
        params,
    )?;
    Ok(json!({
        "ok": true,
        "profileId": profile_id,
        "running": true,
        "headless": headless,
        "url": snap.url,
        "engine": "cdp-fallback",
    }))
}

fn browser_stop(params: &Value, perms: &Permissions) -> Result<Value, String> {
    decide_input(perms, is_explicitly_approved(params), false).map_err(str::to_string)?;
    let profile_id = params
        .get("profileId")
        .or_else(|| params.get("profile"))
        .and_then(Value::as_str)
        .unwrap_or("research");
    DonutClient::default()
        .stop_profile(profile_id)
        .or_else(|_| {
            let stopped = crate::cdp::global_donut_engine().stop_profile(profile_id);
            Ok(json!({ "ok": true, "profileId": profile_id, "stopped": stopped }))
        })
}

fn browser_act(params: &Value, perms: &Permissions, arc_home: Option<&Path>) -> Result<Value, String> {
    decide_input(perms, is_explicitly_approved(params), false).map_err(str::to_string)?;
    let mut clean = params.clone();
    if let Some(obj) = clean.as_object_mut() {
        obj.remove("wsUrl");
    }
    let profile_id = clean
        .get("profileId")
        .or_else(|| clean.get("profile"))
        .and_then(Value::as_str)
        .unwrap_or("research");
    if !crate::donut_daemon::valid_id(profile_id) {
        return Err("invalid Donut profileId".to_string());
    }
    if let Ok(res) = DonutClient::default().act_profile(profile_id, &clean) {
        return Ok(res);
    }
    let mut state = crate::donut_daemon::DonutState::open(arc_home);
    let data_dir = state.profile_data_dir(profile_id);
    let headless = clean
        .get("headless")
        .and_then(Value::as_bool)
        .unwrap_or(profile_id == "research");
    let (summary, synced_cookies) = crate::cdp::global_donut_engine().act(
        profile_id,
        data_dir.as_deref(),
        headless,
        None,
        &clean,
    )?;
    if let Some(p) = state.profiles.iter_mut().find(|p| p.id == profile_id || p.name == profile_id) {
        p.running = true;
        p.headless = headless;
        if let Some(u) = summary
            .pointer("/finalObservation/url")
            .and_then(Value::as_str)
            .filter(|u| crate::donut_daemon::valid_http_url(u))
        {
            p.last_url = u.to_string();
        }
        if let Some(cookies) = synced_cookies {
            p.cookies = cookies;
        }
        let _ = state.persist();
    }
    Ok(summary)
}

fn desktop_launch(params: &Value, perms: &Permissions) -> Result<Value, String> {
    decide_input(perms, is_explicitly_approved(params), false).map_err(str::to_string)?;
    let app = params
        .get("app")
        .and_then(Value::as_str)
        .ok_or_else(|| "archer_run requires app".to_string())?;
    let args: Vec<String> = params
        .get("args")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|v| v.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let cwd = params.get("cwd").and_then(Value::as_str);
    desktop::launch_app(app, &args, cwd)
}

fn desktop_screen() -> Result<Value, String> {
    let size = desktop::screen_size()?;
    Ok(json!({ "width": size.width, "height": size.height }))
}

fn desktop_foreground() -> Result<Value, String> {
    let title = desktop::foreground_window_title().map(|t| redact_text(&t));
    Ok(json!({ "title": title }))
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
    let x = params
        .get("x")
        .and_then(Value::as_i64)
        .ok_or("x is required")?;
    let y = params
        .get("y")
        .and_then(Value::as_i64)
        .ok_or("y is required")?;
    if x < i32::MIN as i64 || x > i32::MAX as i64 || y < i32::MIN as i64 || y > i32::MAX as i64 {
        return Err("coordinate out of range".to_string());
    }
    Ok((x as i32, y as i32))
}

fn desktop_move(params: &Value, perms: &Permissions) -> Result<Value, String> {
    decide_input(perms, is_explicitly_approved(params), is_foreground_sensitive(params))
        .map_err(str::to_string)?;
    let (x, y) = desktop_coords(params)?;
    desktop::move_pointer(x, y)?;
    Ok(json!({ "ok": true }))
}

fn desktop_click(params: &Value, perms: &Permissions) -> Result<Value, String> {
    decide_input(perms, is_explicitly_approved(params), is_foreground_sensitive(params))
        .map_err(str::to_string)?;
    let (x, y) = desktop_coords(params)?;
    let button = params
        .get("button")
        .and_then(Value::as_str)
        .unwrap_or("left");
    desktop::click(x, y, button)?;
    Ok(json!({ "ok": true }))
}

fn vision_parse(params: &Value) -> Result<Value, String> {
    let raw = params
        .get("raw")
        .and_then(Value::as_str)
        .ok_or("raw model answer is required")?;
    let age = params
        .get("frameAgeMs")
        .and_then(Value::as_u64)
        .unwrap_or(0);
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

fn vision_locate(params: &Value, perms: &Permissions) -> Result<Value, String> {
    let raw_instruction = params
        .get("instruction")
        .and_then(Value::as_str)
        .unwrap_or("");
    let instruction = desktop::decode_escaped_utf16_surrogates(raw_instruction);
    let instruction = instruction.trim();
    if instruction.is_empty() {
        return Err("instruction is required".to_string());
    }
    let explicit = is_explicitly_approved(params);
    let sensitive = is_foreground_sensitive(params);
    match decide_capture(perms, explicit, sensitive) {
        CaptureDecision::Allow => {}
        CaptureDecision::Deny(reason) => return Err(reason.to_string()),
    }
    let bmp = desktop::capture_screen_bmp()?;
    let bounds = desktop::screen_size().ok().map(|s| (s.width, s.height));
    let age = params
        .get("frameAgeMs")
        .and_then(Value::as_u64)
        .unwrap_or(0);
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

fn clipboard_read(params: &Value, perms: &Permissions) -> Result<Value, String> {
    decide_clipboard_read(perms, is_explicitly_approved(params)).map_err(str::to_string)?;
    let raw = desktop::clipboard_get_text()?;
    let scrubbed = redact_text(&raw);
    Ok(json!({ "text": scrubbed, "chars": scrubbed.chars().count() }))
}

fn clipboard_write(params: &Value, perms: &Permissions) -> Result<Value, String> {
    decide_clipboard_write(perms, is_explicitly_approved(params)).map_err(str::to_string)?;
    let text = params
        .get("text")
        .and_then(Value::as_str)
        .ok_or("text is required")?;
    desktop::clipboard_set_text(text)?;
    Ok(json!({ "ok": true }))
}

fn desktop_capture(params: &Value, perms: &Permissions) -> Result<Value, String> {
    let explicit = is_explicitly_approved(params);
    let sensitive = is_foreground_sensitive(params);
    match decide_capture(perms, explicit, sensitive) {
        CaptureDecision::Allow => {
            let bmp = desktop::capture_screen_bmp()?;
            Ok(json!({ "format": "bmp", "bytes": bmp.len(), "foregroundSensitive": sensitive }))
        }
        CaptureDecision::Deny(reason) => Err(reason.to_string()),
    }
}

fn desktop_type(params: &Value, perms: &Permissions) -> Result<Value, String> {
    decide_input(perms, is_explicitly_approved(params), is_foreground_sensitive(params))
        .map_err(str::to_string)?;
    let text = params.get("text").and_then(Value::as_str).unwrap_or("");
    desktop::type_text(text)?;
    Ok(json!({ "ok": true }))
}

fn research_enqueue(params: &Value, arc_home: Option<&Path>) -> Result<Value, String> {
    let mut scheduler = research_scheduler_with_home(arc_home)?;
    let kind = params
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or("web_search");
    let query = params.get("query").and_then(Value::as_str).unwrap_or("");
    let url = params.get("url").and_then(Value::as_str);
    scheduler.enqueue(kind, query, url)
}

fn research_list(arc_home: Option<&Path>) -> Result<Value, String> {
    let scheduler = research_scheduler_with_home(arc_home)?;
    Ok(json!({ "jobs": scheduler.list() }))
}

fn research_claim(params: &Value, arc_home: Option<&Path>) -> Result<Value, String> {
    let mut scheduler = research_scheduler_with_home(arc_home)?;
    let now = params
        .get("now")
        .and_then(Value::as_u64)
        .unwrap_or(u64::MAX);
    Ok(json!({ "job": scheduler.claim(now)? }))
}

fn research_complete(params: &Value, arc_home: Option<&Path>) -> Result<Value, String> {
    let mut scheduler = research_scheduler_with_home(arc_home)?;
    let id = params.get("id").and_then(Value::as_str).unwrap_or("");
    let result = params.get("result").cloned().unwrap_or(Value::Null);
    scheduler.complete(id, result)?;
    Ok(json!({ "ok": true }))
}

fn research_fail(params: &Value, arc_home: Option<&Path>) -> Result<Value, String> {
    let mut scheduler = research_scheduler_with_home(arc_home)?;
    let id = params.get("id").and_then(Value::as_str).unwrap_or("");
    let error = params
        .get("error")
        .and_then(Value::as_str)
        .unwrap_or("unknown error");
    scheduler.fail(id, error)?;
    Ok(json!({ "ok": true }))
}

fn research_cancel(params: &Value, arc_home: Option<&Path>) -> Result<Value, String> {
    let mut scheduler = research_scheduler_with_home(arc_home)?;
    let id = params.get("id").and_then(Value::as_str).unwrap_or("");
    scheduler.cancel(id)?;
    Ok(json!({ "ok": true }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::policy::admin_token_file;
    use std::fs;

    fn temp_home(name: &str) -> PathBuf {
        let dir = { let p = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../build/test-tmp"); let _ = std::fs::create_dir_all(&p); p }.join(format!(
            "archer-server-test-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn dispatches_policy_and_tool_commands() {
        let home = temp_home("dispatch");
        let r = handle_command_with_home(&json!({"id":1,"method":"tools.list","params":{}}), Some(&home));
        assert_eq!(r["result"]["count"], 13);
        let r = handle_command_with_home(
            &json!({"id":2,"method":"capture.decide","params":{"explicitlyApproved":false}}),
            Some(&home),
        );
        assert!(r["result"]["decision"].as_str().unwrap().contains("approval"));
        let r = handle_command_with_home(
            &json!({"id":3,"method":"research.plan","params":{"query":"q","maxResults":20,"urls":["https://example.com/a"]}}),
            Some(&home),
        );
        assert_eq!(r["result"]["targets"][0], "https://example.com/a");
        let r = handle_command_with_home(
            &json!({"id":4,"method":"vision.parse","params":{"raw":"{\"x\":500,\"y\":500}","bounds":{"w":800,"h":600},"frameAgeMs":10}}),
            Some(&home),
        );
        assert_eq!(r["result"]["x"], 400.0);
        assert_eq!(r["result"]["y"], 300.0);
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn enforces_persisted_default_deny_permissions_and_explicit_consent_across_all_rpcs() {
        let home = temp_home("default-deny");

        // 1. Every sensitive desktop & clipboard RPC is denied by default even when explicitlyApproved: true
        for (method, params) in [
            ("desktop.capture", json!({"explicitlyApproved": false, "sensitiveWindow": false})),
            ("desktop.capture", json!({"explicitlyApproved": true, "sensitiveWindow": false})),
            ("desktop.click", json!({"x": 10, "y": 10, "explicitlyApproved": true, "sensitiveWindow": false})),
            ("desktop.move", json!({"x": 10, "y": 10, "explicitlyApproved": true, "sensitiveWindow": false})),
            ("desktop.type", json!({"text": "hello", "explicitlyApproved": true, "sensitiveWindow": false})),
            ("clipboard.read", json!({"explicitlyApproved": true})),
            ("clipboard.write", json!({"text": "hi", "explicitlyApproved": true})),
            ("skydive.windows", json!({})),
            ("skydive.observe", json!({"explicitlyApproved": true})),
            ("skydive.act", json!({"explicitlyApproved": true, "steps": [{"op": "click", "x": 10, "y": 10}]})),
            ("skydive.resume", json!({"explicitlyApproved": false})),
            ("browser.observe", json!({"profileId": "research"})),
            ("browser.act", json!({"profileId": "research", "explicitlyApproved": true, "steps": [{"op": "goto", "url": "https://arxiv.org"}]})),
        ] {
            let resp = handle_command_with_home(
                &json!({"id": 10, "method": method, "params": params}),
                Some(&home),
            );
            assert!(
                resp.get("error").is_some(),
                "expected {method} with {params} to be denied under default-deny permissions, got {resp}"
            );
        }

        // 2. Updating permissions without explicit user approval OR without .archer-admin-token is denied
        let unapproved_set = handle_command_with_home(
            &json!({
                "id": 11,
                "method": "permissions.set",
                "params": { "desktopCapture": true, "input": true }
            }),
            Some(&home),
        );
        assert!(unapproved_set.get("error").is_some());

        let untokened_self_grant = handle_command_with_home(
            &json!({
                "id": 110,
                "method": "permissions.set",
                "params": {
                    "explicitlyApproved": true,
                    "permissions": { "desktopCapture": true, "input": true }
                }
            }),
            Some(&home),
        );
        assert!(
            untokened_self_grant["error"]["message"]
                .as_str()
                .unwrap_or("")
                .contains(".archer-admin-token"),
            "RPC self-grant without operator .archer-admin-token must fail closed: {untokened_self_grant}"
        );

        // 3. Provisioning out-of-band .archer-admin-token + explicit user approval persists to disk,
        //    yet per-call RPC dispatch STILL denies calls lacking explicitlyApproved: true!
        let admin_secret = "archer-local-operator-token-0800";
        fs::write(admin_token_file(&home), format!("{admin_secret}\n")).unwrap();
        let approved_set = handle_command_with_home(
            &json!({
                "id": 12,
                "method": "permissions.set",
                "params": {
                    "explicitlyApproved": true,
                    "adminToken": admin_secret,
                    "permissions": {
                        "desktopCapture": true,
                        "input": true,
                        "clipboardRead": true,
                        "clipboardWrite": true
                    }
                }
            }),
            Some(&home),
        );
        assert_eq!(approved_set["result"]["ok"], true);
        assert!(permissions_file(&home).exists());

        for (method, params) in [
            ("desktop.capture", json!({"sensitiveWindow": false})),
            ("desktop.click", json!({"x": 10, "y": 10, "sensitiveWindow": false})),
            ("desktop.move", json!({"x": 10, "y": 10, "sensitiveWindow": false})),
            ("desktop.type", json!({"text": "hello", "sensitiveWindow": false})),
            ("clipboard.read", json!({})),
            ("clipboard.write", json!({"text": "hi"})),
        ] {
            let resp = handle_command_with_home(
                &json!({"id": 13, "method": method, "params": params}),
                Some(&home),
            );
            assert!(
                resp["error"]["message"].as_str().unwrap_or("").contains("approval"),
                "expected {method} without per-call explicitlyApproved to fail closed, got {resp}"
            );
        }

        // 4. Sensitive foreground windows remain blocked even with persisted permission + explicit approval
        let sens = handle_command_with_home(
            &json!({
                "id": 14,
                "method": "desktop.capture",
                "params": { "explicitlyApproved": true, "sensitiveWindow": true }
            }),
            Some(&home),
        );
        assert!(sens["error"]["message"].as_str().unwrap_or("").contains("sensitive"));

        // 5. Caller sensitiveWindow: false must never override a real sensitive OS foreground title
        assert!(combine_foreground_sensitivity(
            &json!({"sensitiveWindow": false}),
            Some("1Password - Vault")
        ));
        assert!(combine_foreground_sensitivity(
            &json!({"sensitiveWindow": false}),
            Some("Bitwarden - Vault")
        ));
        assert!(!combine_foreground_sensitivity(
            &json!({"sensitiveWindow": false}),
            Some("Arc Harness")
        ));

        let _ = fs::remove_dir_all(&home);
    }
}
