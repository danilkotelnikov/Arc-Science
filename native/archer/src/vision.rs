#![forbid(unsafe_code)]

use serde_json::{json, Value};

use crate::policy::validate_action;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ModelSpec {
    pub id: &'static str,
    pub family: &'static str,
    pub quantization: &'static str,
    pub approx_bytes: u64,
    pub license: &'static str,
    pub role: &'static str,
}

pub const DEIXIS_0_8B: ModelSpec = ModelSpec {
    id: "Deixis-0.8B-Q6_K",
    family: "Deixis-0.8B",
    quantization: "Q6_K",
    approx_bytes: 630 * 1024 * 1024,
    license: "Apache-2.0",
    role: "primary grounding",
};

pub const GUI_ACTOR_2B: ModelSpec = ModelSpec {
    id: "GUI-Actor-2B-Qwen2-VL",
    family: "GUI-Actor-2B",
    quantization: "BF16/ONNX optional",
    approx_bytes: 4_000_000_000,
    license: "MIT model card",
    role: "fallback grounding",
};

pub fn model_registry() -> Vec<ModelSpec> {
    vec![DEIXIS_0_8B, GUI_ACTOR_2B]
}

/// Choose the fast default; a larger fallback is opt-in for weak or ambiguous cases.
pub fn choose_model(low_end: bool, allow_fallback: bool) -> ModelSpec {
    if allow_fallback && !low_end {
        GUI_ACTOR_2B
    } else {
        DEIXIS_0_8B
    }
}

/// Grounding result must be explicit about absence, confidence, and freshness.
pub fn validate_grounding(point: Option<(f64, f64)>, confidence: f64, absent: bool, frame_age_ms: u64, bounds: Option<(u32, u32)>) -> Result<(), String> {
    if absent {
        if point.is_some() {
            return Err("model returned both absent and a coordinate".to_string());
        }
        return Ok(());
    }
    if !(0.0..=1.0).contains(&confidence) || confidence < 0.45 {
        return Err("grounding confidence is too low; ask for clarification".to_string());
    }
    let Some((x, y)) = point else {
        return Err("grounding returned no target".to_string());
    };
    validate_action("click", Some(x), Some(y), bounds, frame_age_ms)
}

/// Exact Deixis-0.8B click prompt with refusal line (character-for-character template).
/// The model answers on a 0..1000 grid, or {"not_found": true}.
pub fn grounding_prompt(instruction: &str) -> String {
    const SCHEMA: &str = "{'anyOf': [{'properties': {'x': {'description': 'X coordinate as integer in [0, 1000]', 'maximum': 1000, 'minimum': 0, 'title': 'X', 'type': 'integer'}, 'y': {'description': 'Y coordinate as integer in [0, 1000]', 'maximum': 1000, 'minimum': 0, 'title': 'Y', 'type': 'integer'}}, 'required': ['x', 'y'], 'title': 'VisualLocalizerOutput', 'type': 'object'}, {'properties': {'not_found': {'const': True, 'title': 'Not Found', 'type': 'boolean'}}, 'required': ['not_found'], 'title': 'NotFound', 'type': 'object'}]}";
    format!(
        "Localize an element on the GUI image according to the provided target and output a click position.\n * You must output a valid JSON following the format: {}\n * If the target is not visible on the screen, output {{\"not_found\": true}} instead.\n Your target is:\n{}",
        SCHEMA,
        instruction.trim()
    )
}

#[derive(Debug, Clone, PartialEq)]
pub struct GroundingResult {
    pub absent: bool,
    pub x: Option<f64>,
    pub y: Option<f64>,
    pub confidence: f64,
}

/// Parse the strict JSON answer from the grounding model, tolerating code fences.
pub fn parse_grounding_json(raw: &str) -> Result<GroundingResult, String> {
    let trimmed = raw.trim();
    let json_text = if trimmed.starts_with("```") {
        trimmed.trim_start_matches("```json").trim_start_matches("```")
            .trim_end_matches("```").trim()
    } else {
        trimmed
    };
    let start = json_text.find('{').ok_or("grounding answer has no JSON object")?;
    let end = json_text.rfind('}').ok_or("grounding answer has no closing brace")?;
    if end < start {
        return Err("grounding answer JSON is malformed".to_string());
    }
    let value: Value = serde_json::from_str(&json_text[start..=end])
        .map_err(|e| format!("grounding answer JSON is invalid: {e}"))?;
    let absent = value.get("absent").and_then(Value::as_bool).unwrap_or(false)
        || value.get("not_found").and_then(Value::as_bool).unwrap_or(false);
    let confidence = value.get("confidence").and_then(Value::as_f64).unwrap_or(1.0);
    let (x, y) = if let Some(point) = value.get("point").and_then(Value::as_array) {
        if point.len() == 2 {
            (point[0].as_f64(), point[1].as_f64())
        } else {
            (None, None)
        }
    } else if let Some(unit) = value.get("unit").and_then(Value::as_array) {
        if unit.len() == 2 {
            (unit[0].as_f64(), unit[1].as_f64())
        } else {
            (None, None)
        }
    } else if let Some(box_) = value.get("box").and_then(Value::as_array) {
        if box_.len() == 4 {
            let nums: Vec<f64> = box_.iter().filter_map(Value::as_f64).collect();
            if nums.len() == 4 {
                (Some((nums[0] + nums[2]) / 2.0), Some((nums[1] + nums[3]) / 2.0))
            } else {
                (None, None)
            }
        } else {
            (None, None)
        }
    } else {
        (value.get("x").and_then(Value::as_f64), value.get("y").and_then(Value::as_f64))
    };
    if absent {
        if x.is_some() || y.is_some() {
            return Err("grounding answer returned both absent and a coordinate".to_string());
        }
        return Ok(GroundingResult { absent: true, x: None, y: None, confidence });
    }
    let (Some(x), Some(y)) = (x, y) else {
        return Err("grounding answer has no executable target".to_string());
    };
    if !x.is_finite() || !y.is_finite() {
        return Err("grounding coordinates are not finite".to_string());
    }
    Ok(GroundingResult { absent: false, x: Some(x), y: Some(y), confidence })
}

/// Parse and validate a model answer against the current frame bounds and freshness.
/// Deixis answers on a 0..1000 grid; with known frame bounds the point is converted to pixels.
pub fn ground_from_text(raw: &str, frame_age_ms: u64, bounds: Option<(u32, u32)>) -> Result<GroundingResult, String> {
    let mut result = parse_grounding_json(raw)?;
    if let (Some((w, h)), Some(x), Some(y)) = (bounds, result.x, result.y) {
        let px = (x / 1000.0) * w as f64;
        let py = (y / 1000.0) * h as f64;
        result.x = Some(px);
        result.y = Some(py);
    }
    validate_grounding(
        if result.absent { None } else { Some((result.x.unwrap_or(0.0), result.y.unwrap_or(0.0))) },
        result.confidence,
        result.absent,
        frame_age_ms,
        bounds,
    )?;
    Ok(result)
}

pub fn models_json() -> Value {
    json!({
        "primary": DEIXIS_0_8B.id,
        "fallback": GUI_ACTOR_2B.id,
        "models": model_registry().iter().map(|m| json!({
            "id": m.id,
            "family": m.family,
            "quantization": m.quantization,
            "approxBytes": m.approx_bytes,
            "license": m.license,
            "role": m.role,
        })).collect::<Vec<_>>()
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_model_is_fast_sub_billion() {
        let m = choose_model(true, true);
        assert_eq!(m.id, DEIXIS_0_8B.id);
        assert!(m.approx_bytes < 700_000_000);
    }

    #[test]
    fn grounding_rejects_low_confidence_and_stale_frames() {
        assert!(validate_grounding(Some((10.0, 10.0)), 0.9, false, 100, Some((800, 600))).is_ok());
        assert!(validate_grounding(Some((10.0, 10.0)), 0.2, false, 100, None).is_err());
        assert!(validate_grounding(Some((10.0, 10.0)), 0.9, false, 4000, None).is_err());
        assert!(validate_grounding(None, 0.99, true, 0, None).is_ok());
        assert!(validate_grounding(Some((1.0, 1.0)), 0.99, true, 0, None).is_err());
    }

    #[test]
    fn parses_strict_model_answer_and_rejects_bad_values() {
        let ok = parse_grounding_json("```json\n{\"x\":120,\"y\":80}\n```").unwrap();
        assert_eq!(ok.x, Some(120.0));
        assert_eq!(ok.y, Some(80.0));
        assert!(!ok.absent);
        assert!(parse_grounding_json("{\"not_found\":true}").unwrap().absent);
        assert!(parse_grounding_json("{\"absent\":true,\"x\":1}").is_err());
        assert!(parse_grounding_json("not json").is_err());
        assert!(ground_from_text("{\"x\":500,\"y\":500}", 100, Some((800, 600))).is_ok());
        assert!(ground_from_text("{\"x\":1200,\"y\":80}", 100, Some((800, 600))).is_err());
        assert!(ground_from_text("{\"not_found\":true}", 100, Some((800, 600))).unwrap().absent);
    }
}
