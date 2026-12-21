#![forbid(unsafe_code)]

//! Unified security primitives for Arc Harness 0.8.0:
//! - UTF-16 escaped surrogate pair normalization (`decode_escaped_utf16_surrogates`)
//! - Fail-closed R007 secret scrubbing + universal 13..19-digit Luhn `6+4` PAN masking (`redact_secrets`, `redact_text`)
//! - Audited equal-length constant-time byte/string equality via `subtle::ConstantTimeEq` (`constant_time_eq`, `constant_time_eq_str`)
//! - 256-bit OS CSPRNG 64-char hex token generation (`generate_random_hex_token`, behind `csprng` feature)

use subtle::ConstantTimeEq;

/// Audited constant-time byte comparison for equal-length non-empty secrets (`subtle::ConstantTimeEq`).
/// Rejects empty slices and mismatched slice lengths (length is checked explicitly and is not hidden;
/// byte comparison of equal-length tokens runs in constant time via `subtle`).
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.is_empty() || b.is_empty() {
        return false;
    }
    bool::from(a.ct_eq(b))
}

/// Constant-time comparison of two UTF-8 strings; rejects empty strings.
pub fn constant_time_eq_str(a: &str, b: &str) -> bool {
    constant_time_eq(a.as_bytes(), b.as_bytes())
}

/// Generate a 256-bit OS CSPRNG hex token (64 lowercase hex characters).
#[cfg(feature = "csprng")]
pub fn generate_random_hex_token() -> Result<String, String> {
    let mut bytes = [0_u8; 32];
    getrandom::getrandom(&mut bytes).map_err(|err| format!("Random generator failed: {err}"))?;
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut hex = String::with_capacity(64);
    for &b in &bytes {
        hex.push(HEX[(b >> 4) as usize] as char);
        hex.push(HEX[(b & 0x0f) as usize] as char);
    }
    Ok(hex)
}

/// Decode raw `\uXXXX` and paired `\uD800..=DBFF\uDC00..=DFFF` UTF-16 surrogate escapes in text.
pub fn decode_escaped_utf16_surrogates(input: &str) -> String {
    if !input.contains("\\u") {
        return input.to_string();
    }
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len());
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'\\' && i + 6 <= bytes.len() && bytes[i + 1] == b'u' {
            if let Some(u1) = parse_hex4(&bytes[i + 2..i + 6]) {
                if (0xD800..=0xDBFF).contains(&u1)
                    && i + 12 <= bytes.len()
                    && bytes[i + 6] == b'\\'
                    && bytes[i + 7] == b'u'
                {
                    if let Some(u2) = parse_hex4(&bytes[i + 8..i + 12]) {
                        if (0xDC00..=0xDFFF).contains(&u2) {
                            let cp = 0x1_0000
                                + ((((u1 as u32) - 0xD800) << 10) | ((u2 as u32) - 0xDC00));
                            out.push(char::from_u32(cp).unwrap_or(char::REPLACEMENT_CHARACTER));
                            i += 12;
                            continue;
                        }
                    }
                }
                out.push(char::from_u32(u1 as u32).unwrap_or(char::REPLACEMENT_CHARACTER));
                i += 6;
                continue;
            }
        }
        if let Some(ch) = input[i..].chars().next() {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }
    out
}

fn parse_hex4(slice: &[u8]) -> Option<u16> {
    if slice.len() != 4 || !slice.iter().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let s = std::str::from_utf8(slice).ok()?;
    u16::from_str_radix(s, 16).ok()
}

fn luhn_valid_pan(digits: &[u8]) -> bool {
    if !(13..=19).contains(&digits.len()) {
        return false;
    }
    if digits.iter().all(|&d| d == digits[0]) {
        return false;
    }
    let mut sum = 0u32;
    let mut double = false;
    for &b in digits.iter().rev() {
        let mut d = (b - b'0') as u32;
        if double {
            d *= 2;
            if d > 9 {
                d -= 9;
            }
        }
        sum += d;
        double = !double;
    }
    sum % 10 == 0
}

fn match_pan_6_plus_4(bytes: &[u8], start: usize) -> Option<(usize, String)> {
    if !bytes.get(start)?.is_ascii_digit() {
        return None;
    }
    if start > 0 && (bytes[start - 1].is_ascii_alphanumeric() || bytes[start - 1] == b'*') {
        return None;
    }
    let mut end = start;
    let mut digits = Vec::with_capacity(19);
    let mut checkpoints: Vec<(usize, usize)> = Vec::new();
    while end < bytes.len() {
        let b = bytes[end];
        if b.is_ascii_digit() {
            if digits.len() == 19 {
                // Contiguous 20th digit invalidates the whole run unless separated by space/hyphen earlier
                digits.clear();
                break;
            }
            digits.push(b);
            end += 1;
            if (13..=19).contains(&digits.len())
                && (end == bytes.len()
                    || (!bytes[end].is_ascii_alphanumeric() && bytes[end] != b'*'))
            {
                checkpoints.push((end, digits.len()));
            }
        } else if (b == b' ' || b == b'-')
            && end + 1 < bytes.len()
            && bytes[end + 1].is_ascii_digit()
        {
            if digits.len() == 19 {
                break;
            }
            end += 1;
        } else {
            break;
        }
    }
    for &(cp_end, cp_len) in checkpoints.iter().rev() {
        let cand = &digits[..cp_len];
        if luhn_valid_pan(cand) {
            let mut masked = String::with_capacity(cp_len);
            for &b in &cand[..6] {
                masked.push(b as char);
            }
            for _ in 0..(cp_len - 10) {
                masked.push('*');
            }
            for &b in &cand[cp_len - 4..] {
                masked.push(b as char);
            }
            return Some((cp_end, masked));
        }
    }
    None
}

fn is_normalized_secret_key(norm: &[u8]) -> (bool, bool) {
    let is_auth = norm == b"authorization" || norm == b"proxyauthorization";
    if is_auth {
        return (true, true);
    }
    let is_secret = matches!(
        norm,
        b"xapikey"
            | b"xarcgatewaytoken"
            | b"xarcdonuttoken"
            | b"xarcuitoken"
            | b"secure1psid"
            | b"secure3psid"
            | b"sapisid"
            | b"hsid"
            | b"ssid"
            | b"password"
            | b"passwd"
            | b"pwd"
            | b"passphrase"
            | b"clientsecret"
            | b"privatekey"
            | b"identitytoken"
            | b"devicecode"
            | b"secret"
            | b"apikey"
            | b"accesstoken"
            | b"refreshtoken"
            | b"idtoken"
            | b"token"
    );
    (is_secret, false)
}

fn match_kv_secret(bytes: &[u8], start: usize) -> Option<usize> {
    let len = bytes.len();
    if start >= len {
        return None;
    }
    let quote = match bytes[start] {
        b'"' | b'\'' => Some(bytes[start]),
        _ => None,
    };
    let key_start = if quote.is_some() { start + 1 } else { start };
    if key_start >= len {
        return None;
    }
    let mut pos = key_start;
    let mut norm = Vec::with_capacity(24);
    while pos < len && norm.len() <= 32 {
        let b = bytes[pos];
        if b.is_ascii_alphanumeric() {
            norm.push(b.to_ascii_lowercase());
            pos += 1;
        } else if b == b'_' || b == b'-' {
            pos += 1;
        } else {
            break;
        }
    }
    if pos == key_start {
        return None;
    }
    let (is_secret, is_auth_header) = is_normalized_secret_key(&norm);
    if !is_secret {
        return None;
    }
    if let Some(q) = quote {
        if bytes.get(pos).copied() != Some(q) {
            return None;
        }
        pos += 1;
    }
    while pos < len && (bytes[pos] == b' ' || bytes[pos] == b'\t') {
        pos += 1;
    }
    let sep = bytes.get(pos).copied()?;
    if sep != b'=' && sep != b':' {
        return None;
    }
    // Skip URI schemes like `token://`
    if sep == b':' && bytes.get(pos + 1..pos + 3) == Some(b"//") {
        return None;
    }
    pos += 1;
    while pos < len && (bytes[pos] == b' ' || bytes[pos] == b'\t') {
        pos += 1;
    }
    if pos >= len {
        return None;
    }
    if bytes[pos] == b'"' || bytes[pos] == b'\'' {
        let vq = bytes[pos];
        pos += 1;
        let val_start = pos;
        while pos < len {
            if bytes[pos] == b'\\' && pos + 1 < len {
                pos += 2;
                continue;
            }
            if bytes[pos] == vq {
                return if pos > val_start { Some(pos + 1) } else { None };
            }
            if matches!(bytes[pos], b'\r' | b'\n') {
                break;
            }
            pos += 1;
        }
        // Unterminated/truncated quoted secret value: fail closed and scrub up to line/input end
        return if pos > val_start { Some(pos) } else { None };
    }
    if is_auth_header {
        let val_start = pos;
        let mut in_dquote = false;
        while pos < len {
            let b = bytes[pos];
            if in_dquote && b == b'\\' && pos + 1 < len {
                pos += 2;
                continue;
            }
            if b == b'"' {
                in_dquote = !in_dquote;
                pos += 1;
                continue;
            }
            if matches!(b, b'\r' | b'\n') || (!in_dquote && matches!(b, b';' | b'}')) {
                break;
            }
            pos += 1;
        }
        while pos > val_start && (bytes[pos - 1] == b' ' || bytes[pos - 1] == b'\t') {
            pos -= 1;
        }
        return if pos > val_start { Some(pos) } else { None };
    }
    let val_start = pos;
    while pos < len
        && !bytes[pos].is_ascii_whitespace()
        && !matches!(bytes[pos], b';' | b'&' | b',' | b'"' | b'\'' | b'}' | b')')
    {
        pos += 1;
    }
    if pos > val_start {
        Some(pos)
    } else {
        None
    }
}

fn match_jwt(bytes: &[u8], start: usize) -> Option<usize> {
    if !bytes.get(start..)?.starts_with(b"eyJ") {
        return None;
    }
    let mut i = start;
    let mut dots = 0usize;
    let mut seg_len = 0usize;
    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_alphanumeric() || b == b'_' || b == b'-' {
            seg_len += 1;
            i += 1;
        } else if b == b'.' && dots < 2 && ((dots == 0 && seg_len >= 10) || (dots == 1 && seg_len >= 2)) {
            dots += 1;
            seg_len = 0;
            i += 1;
        } else {
            break;
        }
    }
    if dots == 2 && seg_len >= 10 {
        Some(i)
    } else {
        None
    }
}

/// Scrub secret tokens (`[REDACTED:R007]`) and mask Luhn-valid 13..19-digit PANs (`6+4`),
/// returning `(scrubbed_string, redaction_count)`.
pub fn redact_secrets(raw_text: &str) -> (String, usize) {
    let normalized = decode_escaped_utf16_surrogates(raw_text);
    let text = normalized.as_str();
    let bytes = text.as_bytes();
    let len = bytes.len();
    let mut out = String::with_capacity(len);
    let mut count = 0usize;
    let mut i = 0usize;

    while i < len {
        if let Some(end) = match_pem_private_key(bytes, i) {
            out.push_str("[REDACTED:R007]");
            count += 1;
            i = end;
            continue;
        }

        if let Some((end, masked_pan)) = match_pan_6_plus_4(bytes, i) {
            out.push_str(&masked_pan);
            count += 1;
            i = end;
            continue;
        }

        let at_boundary = i == 0 || !is_word_byte(bytes[i - 1]);
        if at_boundary {
            if let Some(end) = match_bearer(bytes, i)
                .or_else(|| match_kv_secret(bytes, i))
                .or_else(|| match_sk(bytes, i))
                .or_else(|| match_ghp(bytes, i))
                .or_else(|| match_aiza(bytes, i))
                .or_else(|| match_jwt(bytes, i))
                .or_else(|| match_prefixed(bytes, i, b"github_pat_", 16, b"_-"))
                .or_else(|| match_prefixed(bytes, i, b"gho_", 16, b""))
                .or_else(|| match_prefixed(bytes, i, b"ghu_", 16, b""))
                .or_else(|| match_prefixed(bytes, i, b"ghs_", 16, b""))
                .or_else(|| match_prefixed(bytes, i, b"ghr_", 16, b""))
                .or_else(|| match_prefixed(bytes, i, b"sk_live_", 16, b"_-"))
                .or_else(|| match_prefixed(bytes, i, b"sk_test_", 16, b"_-"))
                .or_else(|| match_prefixed(bytes, i, b"AKIA", 16, b""))
                .or_else(|| match_prefixed(bytes, i, b"ASIA", 16, b""))
                .or_else(|| match_prefixed(bytes, i, b"ya29.", 16, b"._-"))
                .or_else(|| match_prefixed(bytes, i, b"xoxb-", 12, b"-"))
                .or_else(|| match_prefixed(bytes, i, b"xoxp-", 12, b"-"))
                .or_else(|| match_prefixed(bytes, i, b"xoxa-", 12, b"-"))
                .or_else(|| match_prefixed(bytes, i, b"xoxr-", 12, b"-"))
                .or_else(|| match_prefixed(bytes, i, b"xoxs-", 12, b"-"))
                .or_else(|| match_prefixed(bytes, i, b"hf_", 16, b""))
                .or_else(|| match_prefixed(bytes, i, b"pplx-", 16, b"_-"))
                .or_else(|| match_prefixed(bytes, i, b"cm_", 14, b"_-"))
                .or_else(|| match_prefixed(bytes, i, b"ar_", 14, b"_-"))
                .or_else(|| match_prefixed(bytes, i, b"dpapi:", 16, b"+/=-_"))
                .or_else(|| match_prefixed(bytes, i, b"AQAAANCMnd8BFdERjHoAwE", 12, b"+/=-_"))
            {
                out.push_str("[REDACTED:R007]");
                count += 1;
                i = end;
                continue;
            }
        }

        if let Some(ch) = text[i..].chars().next() {
            out.push(ch);
            i += ch.len_utf8();
        } else {
            break;
        }
    }

    (out, count)
}

/// Convenience wrapper returning only the scrubbed text.
pub fn redact_text(raw_text: &str) -> String {
    redact_secrets(raw_text).0
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric()
}

fn find_subslice(bytes: &[u8], needle: &[u8]) -> Option<usize> {
    if needle.is_empty() || bytes.len() < needle.len() {
        return None;
    }
    bytes.windows(needle.len()).position(|window| window == needle)
}

fn match_pem_private_key(bytes: &[u8], start: usize) -> Option<usize> {
    const BEGIN_PREFIX: &[u8] = b"-----BEGIN ";
    const END_PREFIX: &[u8] = b"-----END ";
    const KEY_MARKER: &[u8] = b"PRIVATE KEY";

    if !bytes.get(start..)?.starts_with(BEGIN_PREFIX) {
        return None;
    }
    let header_start = start + BEGIN_PREFIX.len();
    let close_rel = find_subslice(&bytes[header_start..], b"-----")?;
    let header_end = header_start + close_rel;
    if find_subslice(&bytes[header_start..header_end], KEY_MARKER).is_none() {
        return None;
    }
    let marker_end = header_end + 5;
    let mut pos = marker_end;
    while pos + END_PREFIX.len() <= bytes.len() {
        if bytes[pos..].starts_with(END_PREFIX) {
            let end_body_start = pos + END_PREFIX.len();
            let Some(end_close_rel) = find_subslice(&bytes[end_body_start..], b"-----") else {
                return Some(bytes.len());
            };
            let end_body_end = end_body_start + end_close_rel;
            if find_subslice(&bytes[end_body_start..end_body_end], KEY_MARKER).is_some() {
                return Some(end_body_end + 5);
            }
            pos = end_body_end + 5;
        } else {
            pos += 1;
        }
    }
    Some(bytes.len())
}

fn match_prefixed(
    bytes: &[u8],
    start: usize,
    prefix: &[u8],
    min_len: usize,
    extra: &[u8],
) -> Option<usize> {
    if !bytes.get(start..)?.starts_with(prefix) {
        return None;
    }
    let body_start = start + prefix.len();
    let mut end = body_start;
    while end < bytes.len() && (bytes[end].is_ascii_alphanumeric() || extra.contains(&bytes[end])) {
        end += 1;
    }
    if end - body_start >= min_len {
        Some(end)
    } else {
        None
    }
}

fn match_sk(bytes: &[u8], start: usize) -> Option<usize> {
    if !bytes.get(start..)?.starts_with(b"sk-") {
        return None;
    }
    let body_start = start + 3;
    let mut end = body_start;
    while end < bytes.len()
        && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_' || bytes[end] == b'-')
    {
        end += 1;
    }
    if end - body_start >= 12 {
        Some(end)
    } else {
        None
    }
}

fn match_ghp(bytes: &[u8], start: usize) -> Option<usize> {
    if !bytes.get(start..)?.starts_with(b"ghp_") {
        return None;
    }
    let body_start = start + 4;
    let mut end = body_start;
    while end < bytes.len() && bytes[end].is_ascii_alphanumeric() {
        end += 1;
    }
    if end - body_start >= 16 {
        Some(end)
    } else {
        None
    }
}

fn match_aiza(bytes: &[u8], start: usize) -> Option<usize> {
    if !bytes.get(start..)?.starts_with(b"AIza") {
        return None;
    }
    let body_start = start + 4;
    let mut end = body_start;
    while end < bytes.len()
        && (bytes[end].is_ascii_alphanumeric() || bytes[end] == b'_' || bytes[end] == b'-')
    {
        end += 1;
    }
    if end - body_start >= 16 {
        Some(end)
    } else {
        None
    }
}

fn match_bearer(bytes: &[u8], start: usize) -> Option<usize> {
    let prefix = bytes.get(start..start + 6)?;
    if !prefix.eq_ignore_ascii_case(b"bearer") {
        return None;
    }
    let mut pos = start + 6;
    while pos < bytes.len() && bytes[pos].is_ascii_whitespace() {
        pos += 1;
    }
    if pos == start + 6 {
        return None;
    }
    let body_start = pos;
    let mut end = pos;
    while end < bytes.len() && is_bearer_token_byte(bytes[end]) {
        end += 1;
    }
    if end - body_start >= 12 {
        Some(end)
    } else {
        None
    }
}

fn is_bearer_token_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'~' | b'+' | b'/' | b'-' | b'=')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn constant_time_eq_rejects_empty_and_mismatched_lengths() {
        assert!(!constant_time_eq(b"", b""));
        assert!(!constant_time_eq_str("", ""));
        assert!(!constant_time_eq_str("abc", "abcd"));
        assert!(!constant_time_eq_str("abc", "abd"));
        assert!(constant_time_eq_str("arc-secret-token-01", "arc-secret-token-01"));
    }

    #[test]
    fn redacts_all_secret_classes_and_6_plus_4_pans_across_issuers() {
        let visa = concat!("4111", " 1111", " 1111", " 1111");
        let jcb = concat!("3530", " 1113", " 3330", " 0000");
        let sk = concat!("sk", "-proj-1234567890abcdef");
        let dp = concat!("dpapi:", "ABCDEFGHIJKLMNOPQRSTUVWXYZ123456");
        let sample = format!(
            "Visa {visa} JCB {jcb} key {sk} blob {dp} {{\"identity_token\":\"id_secret_999\"}} \\uD83D\\uDD11"
        );
        let (clean, count) = redact_secrets(&sample);
        assert!(count >= 5);
        assert!(clean.contains("411111******1111"));
        assert!(clean.contains("353011******0000"));
        assert!(!clean.contains(sk));
        assert!(!clean.contains(dp));
        assert!(!clean.contains("id_secret_999"));
        assert!(clean.contains("🔑"));
    }

    #[test]
    fn redacts_yaml_camel_kebab_negotiate_truncated_pan_prefix_and_short_jwt() {
        let visa = concat!("4111", " 1111", " 1111", " 1111");
        let sample = format!(
            "password: yaml_secret_1\nprivateKey=camel_secret_2 api-key=kebab_secret_3 passphrase=phrase_4 pwd=pwd_5\nAuthorization: Negotiate YIIK0wYGKwYBBQUCoIIKxz\nProxy-Authorization: Bearer\ttab_secret_token_7\ncard {visa} 7 jwt eyJhbGciOiJIUzI1NiJ9.e30.signature1234567890\ntrunc password=\"unterminated_secret_9"
        );
        let (clean, count) = redact_secrets(&sample);
        assert!(count >= 9, "expected >= 9 redactions, got {count}: {clean}");
        for leaked in [
            "yaml_secret_1",
            "camel_secret_2",
            "kebab_secret_3",
            "phrase_4",
            "pwd_5",
            "YIIK0wYGKwYBBQUCoIIKxz",
            "tab_secret_token_7",
            "signature1234567890",
            "unterminated_secret_9",
        ] {
            assert!(!clean.contains(leaked), "leaked {leaked} in {clean}");
        }
        assert!(clean.contains("411111******1111 7"), "PAN prefix + trailing digit: {clean}");
    }

    #[cfg(feature = "csprng")]
    #[test]
    fn csprng_generates_distinct_64_hex_tokens() {
        let a = generate_random_hex_token().expect("token a");
        let b = generate_random_hex_token().expect("token b");
        assert_eq!(a.len(), 64);
        assert_eq!(b.len(), 64);
        assert_ne!(a, b);
        assert!(a.bytes().all(|c| c.is_ascii_hexdigit()));
    }
}
