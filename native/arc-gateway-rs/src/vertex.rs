use serde_json::{Map, Value};
use std::env;
use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Default)]
pub struct VertexAuth {
    token: String,
    expires_at: Option<Instant>,
}

impl VertexAuth {
    pub fn new() -> Self {
        Self {
            token: String::new(),
            expires_at: None,
        }
    }

    pub fn token(&mut self) -> Result<String, String> {
        if !self.token.is_empty() {
            if let Some(exp) = self.expires_at {
                if Instant::now() < exp {
                    return Ok(self.token.clone());
                }
            }
        }

        let creds_path = credentials_path();
        let (client_id, client_secret, refresh_token) = read_refresh_credentials(&creds_path)?;

        let form_body = format!(
            "grant_type=refresh_token&client_id={}&client_secret={}&refresh_token={}",
            form_urlencode(&client_id),
            form_urlencode(&client_secret),
            form_urlencode(&refresh_token),
        );

        let mut stream =
            crate::tls::connect_tls("oauth2.googleapis.com", 443, Duration::from_secs(15))?;

        let request = format!(
            "POST /token HTTP/1.1\r\n\
             Host: oauth2.googleapis.com\r\n\
             Content-Type: application/x-www-form-urlencoded\r\n\
             Content-Length: {}\r\n\
             Connection: close\r\n\
             \r\n\
             {}",
            form_body.len(),
            form_body
        );

        stream
            .write_all(request.as_bytes())
            .map_err(|e| format!("vertex oauth write: {e}"))?;
        let _ = stream.flush();

        let mut raw_resp = Vec::new();
        if let Err(e) = stream.read_to_end(&mut raw_resp) {
            if e.kind() != std::io::ErrorKind::UnexpectedEof || raw_resp.is_empty() {
                return Err(format!("vertex oauth read: {e}"));
            }
        }

        let (access_token, expires_in) = parse_oauth_token_response(&raw_resp)?;
        let ttl = expires_in.saturating_sub(120).max(1);
        self.token = access_token;
        self.expires_at = Some(Instant::now() + Duration::from_secs(ttl));
        Ok(self.token.clone())
    }
}

pub fn credentials_path() -> PathBuf {
    let gac = env::var("GOOGLE_APPLICATION_CREDENTIALS").ok();
    let appdata = env::var("APPDATA").ok();
    let home = env::var("HOME").ok();
    credentials_path_with(
        gac.as_deref(),
        appdata.as_deref(),
        home.as_deref(),
        cfg!(windows),
    )
}

fn credentials_path_with(
    gac: Option<&str>,
    appdata: Option<&str>,
    home: Option<&str>,
    is_windows: bool,
) -> PathBuf {
    if let Some(p) = gac.map(str::trim).filter(|s| !s.is_empty()) {
        return PathBuf::from(p);
    }
    if is_windows {
        let base = appdata
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| {
                home.map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|h| PathBuf::from(h).join("AppData").join("Roaming"))
                    .unwrap_or_default()
            });
        base.join("gcloud")
            .join("application_default_credentials.json")
    } else {
        let base = home
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_default();
        base.join(".config")
            .join("gcloud")
            .join("application_default_credentials.json")
    }
}

pub fn read_refresh_credentials(path: &Path) -> Result<(String, String, String), String> {
    let raw = fs::read_to_string(path)
        .map_err(|e| format!("read vertex credentials {}: {e}", path.display()))?;
    let val: Value = serde_json::from_str(&raw)
        .map_err(|e| format!("parse vertex credentials {}: {e}", path.display()))?;
    let obj = val
        .as_object()
        .ok_or_else(|| "vertex credentials JSON must be an object".to_string())?;

    let client_id = extract_non_empty(obj, "client_id")?;
    let client_secret = extract_non_empty(obj, "client_secret")?;
    let refresh_token = extract_non_empty(obj, "refresh_token")?;
    Ok((client_id, client_secret, refresh_token))
}

fn extract_non_empty(obj: &Map<String, Value>, field: &str) -> Result<String, String> {
    obj.get(field)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .ok_or_else(|| format!("vertex credentials missing or empty {field}"))
}

fn form_urlencode(input: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut out = String::with_capacity(input.len());
    for &b in input.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push('%');
            out.push(HEX[(b >> 4) as usize] as char);
            out.push(HEX[(b & 0x0f) as usize] as char);
        }
    }
    out
}

fn parse_oauth_token_response(raw: &[u8]) -> Result<(String, u64), String> {
    let (header_bytes, body_bytes) = split_http_headers(raw)?;
    let header_str = std::str::from_utf8(header_bytes)
        .map_err(|_| "vertex oauth invalid UTF-8 response headers".to_string())?;
    let mut lines = header_str.lines();
    let status_line = lines
        .next()
        .ok_or_else(|| "vertex oauth empty response".to_string())?;
    let status_code: u16 = status_line
        .split_whitespace()
        .nth(1)
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| "vertex oauth malformed status line".to_string())?;
    if status_code != 200 {
        return Err(format!("vertex oauth HTTP status {status_code}"));
    }

    let is_chunked = lines.any(|line| {
        if let Some((k, v)) = line.split_once(':') {
            k.trim().eq_ignore_ascii_case("transfer-encoding")
                && v.to_ascii_lowercase().contains("chunked")
        } else {
            false
        }
    });

    let decoded_body;
    let json_bytes = if is_chunked {
        decoded_body = decode_chunked(body_bytes)?;
        decoded_body.as_slice()
    } else {
        body_bytes
    };

    let val: Value = serde_json::from_slice(json_bytes)
        .map_err(|e| format!("vertex oauth invalid JSON response: {e}"))?;
    let access_token = val
        .get("access_token")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "vertex oauth response missing access_token".to_string())?
        .to_string();
    let expires_in = val
        .get("expires_in")
        .and_then(|v| {
            v.as_u64()
                .or_else(|| v.as_i64().and_then(|n| u64::try_from(n).ok()))
        })
        .unwrap_or(3600);

    Ok((access_token, expires_in))
}

fn split_http_headers(raw: &[u8]) -> Result<(&[u8], &[u8]), String> {
    if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
        return Ok((&raw[..pos], &raw[pos + 4..]));
    }
    if let Some(pos) = raw.windows(2).position(|w| w == b"\n\n") {
        return Ok((&raw[..pos], &raw[pos + 2..]));
    }
    Err("vertex oauth incomplete HTTP response".to_string())
}

fn decode_chunked(mut input: &[u8]) -> Result<Vec<u8>, String> {
    let mut out = Vec::new();
    loop {
        let Some(crlf) = input.windows(2).position(|w| w == b"\r\n") else {
            return Err("vertex oauth invalid chunked encoding".to_string());
        };
        let size_line = std::str::from_utf8(&input[..crlf])
            .map_err(|_| "vertex oauth invalid chunk header".to_string())?;
        let hex_part = size_line.split(';').next().unwrap_or("").trim();
        let chunk_size = usize::from_str_radix(hex_part, 16)
            .map_err(|_| "vertex oauth invalid chunk size".to_string())?;
        input = &input[crlf + 2..];
        if chunk_size == 0 {
            break;
        }
        if input.len() < chunk_size + 2 {
            return Err("vertex oauth truncated chunk".to_string());
        }
        out.extend_from_slice(&input[..chunk_size]);
        input = &input[chunk_size + 2..];
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn temp_dir(name: &str) -> PathBuf {
        static TEST_SEQ: AtomicU64 = AtomicU64::new(0);
        let n = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = { let p = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../build/test-tmp"); let _ = std::fs::create_dir_all(&p); p }.join(format!(
            "arc_gateway_vertex_{name}_{}_{n}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn read_refresh_credentials_valid_and_invalid() {
        let dir = temp_dir("creds");

        let valid_path = dir.join("adc.json");
        fs::write(
            &valid_path,
            r#"{
                "client_id": "cid-123",
                "client_secret": "sec-456",
                "refresh_token": "1//0refresh-token",
                "type": "authorized_user"
            }"#,
        )
        .unwrap();
        let (cid, sec, rt) = read_refresh_credentials(&valid_path).unwrap();
        assert_eq!(cid, "cid-123");
        assert_eq!(sec, "sec-456");
        assert_eq!(rt, "1//0refresh-token");

        let missing_field = dir.join("missing_field.json");
        fs::write(&missing_field, r#"{"client_id":"cid","client_secret":""}"#).unwrap();
        let err = read_refresh_credentials(&missing_field).unwrap_err();
        assert!(err.contains("client_secret"));

        let missing_file = dir.join("does_not_exist.json");
        assert!(read_refresh_credentials(&missing_file).is_err());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn credentials_path_resolution() {
        assert_eq!(
            credentials_path_with(
                Some("/custom/creds.json"),
                Some("C:\\Users\\a\\AppData\\Roaming"), // privacy-scan: allow
                Some("/home/a"), // privacy-scan: allow
                false
            ),
            PathBuf::from("/custom/creds.json")
        );

        assert_eq!(
            credentials_path_with(None, None, Some("/home/alice"), false), // privacy-scan: allow
            PathBuf::from("/home/alice/.config/gcloud/application_default_credentials.json") // privacy-scan: allow
        );

        assert_eq!(
            credentials_path_with(
                Some("  "),
                Some("C:\\Users\\alice\\AppData\\Roaming"), // privacy-scan: allow
                None,
                true
            ),
            PathBuf::from("C:\\Users\\alice\\AppData\\Roaming") // privacy-scan: allow
                .join("gcloud")
                .join("application_default_credentials.json")
        );
    }

    #[test]
    fn parse_oauth_response_and_memory_cache() {
        let raw = b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"access_token\":\"ya29.test\",\"expires_in\":3600}";
        let (tok, exp) = parse_oauth_token_response(raw).unwrap();
        assert_eq!(tok, "ya29.test");
        assert_eq!(exp, 3600);

        let err_raw = b"HTTP/1.1 401 Unauthorized\r\n\r\n{\"error\":\"invalid_grant\"}";
        assert!(parse_oauth_token_response(err_raw).is_err());

        let mut auth = VertexAuth {
            token: "cached-token".to_string(),
            expires_at: Some(Instant::now() + Duration::from_secs(600)),
        };
        assert_eq!(auth.token().unwrap(), "cached-token");
    }
}