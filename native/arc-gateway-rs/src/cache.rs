use serde_json::{json, Map, Value};

const MAX_BREAKPOINTS: usize = 4;

fn build_marker(ttl: &str) -> Value {
    if ttl == "1h" {
        json!({ "type": "ephemeral", "ttl": "1h" })
    } else {
        json!({ "type": "ephemeral" })
    }
}

fn has_cache_control(obj: &Value) -> bool {
    let Some(map) = obj.as_object() else {
        return false;
    };
    if let Some(cc) = map.get("cache_control") {
        if !cc.is_null() {
            return true;
        }
    }
    if let Some(func) = map.get("function").and_then(|f| f.as_object()) {
        if let Some(cc) = func.get("cache_control") {
            if !cc.is_null() {
                return true;
            }
        }
    }
    false
}

fn count_existing_breakpoints(obj: &Map<String, Value>) -> usize {
    let mut count = 0usize;

    if let Some(tools) = obj.get("tools").and_then(|v| v.as_array()) {
        for tool in tools {
            if has_cache_control(tool) {
                count += 1;
            }
        }
    }

    if let Some(system_arr) = obj.get("system").and_then(|v| v.as_array()) {
        for block in system_arr {
            if has_cache_control(block) {
                count += 1;
            }
        }
    }

    if let Some(messages) = obj.get("messages").and_then(|v| v.as_array()) {
        for msg in messages {
            if has_cache_control(msg) {
                count += 1;
            }
            if let Some(content_arr) = msg.get("content").and_then(|v| v.as_array()) {
                for block in content_arr {
                    if has_cache_control(block) {
                        count += 1;
                    }
                }
            }
        }
    }

    count
}

fn mark_content(content: &mut Value, allow_media: bool, marker: &Value) -> bool {
    match content {
        Value::String(s) => {
            if s.is_empty() {
                return false;
            }
            let text_val = s.clone();
            *content = json!([{
                "type": "text",
                "text": text_val,
                "cache_control": marker.clone()
            }]);
            true
        }
        Value::Array(arr) => {
            for idx in (0..arr.len()).rev() {
                let Some(item_obj) = arr[idx].as_object_mut() else {
                    continue;
                };
                if item_obj
                    .get("cache_control")
                    .map(|v| !v.is_null())
                    .unwrap_or(false)
                {
                    continue;
                }
                let block_type = item_obj
                    .get("type")
                    .and_then(|t| t.as_str())
                    .unwrap_or("");
                if block_type == "text" {
                    let has_text = item_obj
                        .get("text")
                        .and_then(|t| t.as_str())
                        .map(|t| !t.is_empty())
                        .unwrap_or(false);
                    if has_text {
                        item_obj.insert("cache_control".to_string(), marker.clone());
                        return true;
                    }
                } else if allow_media
                    && matches!(block_type, "tool_result" | "image" | "document")
                {
                    item_obj.insert("cache_control".to_string(), marker.clone());
                    return true;
                }
            }
            false
        }
        _ => false,
    }
}

pub fn apply_anthropic_cache(body: &[u8], native: bool, ttl: &str) -> Option<Vec<u8>> {
    if body.is_empty() {
        return None;
    }

    let mut root: Value = serde_json::from_slice(body).ok()?;
    let obj = root.as_object_mut()?;

    let model = obj.get("model").and_then(|m| m.as_str()).unwrap_or("");
    if !native {
        let model_lower = model.trim().to_ascii_lowercase();
        if !(model_lower.starts_with("anthropic/") || model_lower.starts_with("claude-")) {
            return None;
        }
    }

    let existing = count_existing_breakpoints(obj);
    if existing >= MAX_BREAKPOINTS {
        return None;
    }

    let marker = build_marker(ttl);
    let mut total = existing;
    let mut added = 0usize;

    // (a) tools: if any and none has cache_control, pick last index and walk back while defer_loading == true
    if total < MAX_BREAKPOINTS {
        let any_tool_has_cc = obj
            .get("tools")
            .and_then(|v| v.as_array())
            .map(|arr| arr.iter().any(has_cache_control))
            .unwrap_or(false);

        if !any_tool_has_cc {
            if let Some(tools_arr) = obj.get_mut("tools").and_then(|v| v.as_array_mut()) {
                if !tools_arr.is_empty() {
                    let mut idx = tools_arr.len() - 1;
                    while idx > 0 {
                        let is_deferred = tools_arr[idx]
                            .get("defer_loading")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                        if !is_deferred {
                            break;
                        }
                        idx -= 1;
                    }
                    if let Some(tool_obj) = tools_arr[idx].as_object_mut() {
                        tool_obj.insert("cache_control".to_string(), marker.clone());
                        added += 1;
                        total += 1;
                    }
                }
            }
        }
    }

    // (b) native system
    if native && total < MAX_BREAKPOINTS {
        let sys_clone = obj.get("system").cloned();
        match sys_clone {
            Some(Value::String(s)) if !s.is_empty() => {
                obj.insert(
                    "system".to_string(),
                    json!([{
                        "type": "text",
                        "text": s,
                        "cache_control": marker.clone()
                    }]),
                );
                added += 1;
                total += 1;
            }
            Some(Value::Array(_)) => {
                let any_sys_cc = obj
                    .get("system")
                    .and_then(|v| v.as_array())
                    .map(|arr| arr.iter().any(has_cache_control))
                    .unwrap_or(false);
                if !any_sys_cc {
                    if let Some(sys_arr) = obj.get_mut("system").and_then(|v| v.as_array_mut()) {
                        for idx in (0..sys_arr.len()).rev() {
                            if let Some(block) = sys_arr[idx].as_object_mut() {
                                let btype = block.get("type").and_then(|t| t.as_str()).unwrap_or("");
                                let non_empty = block
                                    .get("text")
                                    .and_then(|t| t.as_str())
                                    .map(|t| !t.is_empty())
                                    .unwrap_or(false);
                                if btype == "text" && non_empty {
                                    block.insert("cache_control".to_string(), marker.clone());
                                    added += 1;
                                    total += 1;
                                    break;
                                }
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }

    // (c) non-native system/developer message content
    if !native && total < MAX_BREAKPOINTS {
        if let Some(messages_arr) = obj.get_mut("messages").and_then(|v| v.as_array_mut()) {
            for msg in messages_arr.iter_mut() {
                if total >= MAX_BREAKPOINTS {
                    break;
                }
                let role = msg
                    .get("role")
                    .and_then(|r| r.as_str())
                    .unwrap_or("");
                if matches!(role, "system" | "developer") {
                    if let Some(content) = msg.get_mut("content") {
                        if mark_content(content, false, &marker) {
                            added += 1;
                            total += 1;
                        }
                    }
                }
            }
        }
    }

    // (d) messages: last two user messages marked if no cache_control
    if total < MAX_BREAKPOINTS {
        if let Some(messages_arr) = obj.get_mut("messages").and_then(|v| v.as_array_mut()) {
            let mut user_indices = Vec::new();
            for (idx, msg) in messages_arr.iter().enumerate().rev() {
                if msg.get("role").and_then(|r| r.as_str()) == Some("user") {
                    user_indices.push(idx);
                    if user_indices.len() == 2 {
                        break;
                    }
                }
            }

            for idx in user_indices {
                if total >= MAX_BREAKPOINTS {
                    break;
                }
                let already_marked = has_cache_control(&messages_arr[idx])
                    || messages_arr[idx]
                        .get("content")
                        .and_then(|c| c.as_array())
                        .map(|arr| arr.iter().any(has_cache_control))
                        .unwrap_or(false);
                if already_marked {
                    continue;
                }
                if let Some(content) = messages_arr[idx].get_mut("content") {
                    if mark_content(content, native, &marker) {
                        added += 1;
                        total += 1;
                    }
                }
            }
        }
    }

    if added == 0 {
        return None;
    }

    serde_json::to_vec(&root).ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn count_cc_in_value(v: &Value) -> usize {
        match v {
            Value::Object(map) => {
                let mut c = if map.get("cache_control").map(|x| !x.is_null()).unwrap_or(false) {
                    1
                } else {
                    0
                };
                for val in map.values() {
                    c += count_cc_in_value(val);
                }
                c
            }
            Value::Array(arr) => arr.iter().map(count_cc_in_value).sum(),
            _ => 0,
        }
    }

    #[test]
    fn test_native_two_tools_second_defer_loading_system_and_two_user_turns() {
        let req = json!({
            "model": "claude-sonnet-4-20250514",
            "system": "You are helpful.",
            "tools": [
                { "name": "search", "input_schema": { "type": "object" }, "defer_loading": false },
                { "name": "calc", "input_schema": { "type": "object" }, "defer_loading": true }
            ],
            "messages": [
                { "role": "user", "content": "First question" },
                { "role": "assistant", "content": "First answer" },
                { "role": "user", "content": "Second question" }
            ]
        });
        let bytes = serde_json::to_vec(&req).unwrap();
        let out_bytes = apply_anthropic_cache(&bytes, true, "").expect("should add cache breakpoints");
        let out: Value = serde_json::from_slice(&out_bytes).unwrap();

        assert_eq!(count_cc_in_value(&out), 4);
        assert!(out["tools"][0].get("cache_control").is_some());
        assert!(out["tools"][1].get("cache_control").is_none());
    }

    #[test]
    fn test_non_anthropic_model_untouched() {
        let req = json!({
            "model": "gpt-4o",
            "messages": [
                { "role": "system", "content": "Sys" },
                { "role": "user", "content": "Hi" }
            ]
        });
        let bytes = serde_json::to_vec(&req).unwrap();
        assert!(apply_anthropic_cache(&bytes, false, "").is_none());
    }

    #[test]
    fn test_openai_compatible_anthropic_model_with_system_and_1h_ttl() {
        let req = json!({
            "model": "anthropic/claude",
            "messages": [
                { "role": "system", "content": "System prompt" },
                { "role": "user", "content": "Hello" }
            ]
        });
        let bytes = serde_json::to_vec(&req).unwrap();
        let out_bytes = apply_anthropic_cache(&bytes, false, "1h").expect("should add 2 markers");
        let out: Value = serde_json::from_slice(&out_bytes).unwrap();

        assert_eq!(count_cc_in_value(&out), 2);
        assert_eq!(out["messages"][0]["content"][0]["cache_control"]["ttl"], "1h");
        assert_eq!(out["messages"][1]["content"][0]["cache_control"]["ttl"], "1h");
    }

    #[test]
    fn test_already_four_markers_returns_none() {
        let marker = json!({ "type": "ephemeral" });
        let req = json!({
            "model": "claude-sonnet-4-20250514",
            "system": [{ "type": "text", "text": "S", "cache_control": marker.clone() }],
            "tools": [{ "name": "t", "input_schema": {}, "cache_control": marker.clone() }],
            "messages": [
                { "role": "user", "content": [{ "type": "text", "text": "U1", "cache_control": marker.clone() }] },
                { "role": "user", "content": [{ "type": "text", "text": "U2", "cache_control": marker }] }
            ]
        });
        let bytes = serde_json::to_vec(&req).unwrap();
        assert!(apply_anthropic_cache(&bytes, true, "").is_none());
    }
}