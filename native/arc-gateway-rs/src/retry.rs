#![forbid(unsafe_code)]

use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

pub const MAX_RETRIES: u8 = 2;

const MAX_BACKOFF_MS: u64 = 5_000;
const MAX_RETRY_AFTER_SECS: u64 = 30;
const MAX_RETRY_AFTER_MS: u64 = MAX_RETRY_AFTER_SECS * 1_000;

static SEQUENCE: AtomicU64 = AtomicU64::new(0);

fn mix64(mut value: u64) -> u64 {
    value = value.wrapping_add(0x9e37_79b9_7f4a_7c15);
    value = (value ^ (value >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    value = (value ^ (value >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    value ^ (value >> 31)
}

pub fn should_retry_status(status: u16) -> bool {
    matches!(status, 429 | 503 | 529)
}

/// Backoff for a 0-indexed retry attempt (`0` is the first retry).
pub fn backoff_delay_ms(attempt: u8, base_ms: u64) -> u64 {
    if base_ms == 0 {
        return 0;
    }
    let shift = u32::from(attempt.min(5));
    let base = base_ms.saturating_mul(1u64 << shift);
    let upper = base.saturating_add(base / 2).min(MAX_BACKOFF_MS);
    let lower = base.min(upper.saturating_sub(upper / 3));
    let span = upper.saturating_sub(lower);
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| u64::from(d.subsec_nanos()))
        .unwrap_or(0);
    let seq = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let mixed = mix64(nanos ^ seq.wrapping_mul(0x9e37_79b9_7f4a_7c15));
    let jitter = if span == 0 { 0 } else { mixed % (span + 1) };
    lower.saturating_add(jitter).min(upper)
}

/// Retry delay from a numeric Retry-After header (delay-seconds) or exponential backoff.
pub fn retry_after_ms(header_value: Option<&str>, attempt: u8, base_ms: u64) -> u64 {
    if let Some(raw) = header_value {
        let trimmed = raw.trim_matches([' ', '\t']);
        if !trimmed.is_empty() && trimmed.bytes().all(|b| b.is_ascii_digit()) {
            let secs = trimmed
                .parse::<u64>()
                .unwrap_or(MAX_RETRY_AFTER_SECS)
                .min(MAX_RETRY_AFTER_SECS);
            return secs.saturating_mul(1_000).min(MAX_RETRY_AFTER_MS);
        }
    }
    backoff_delay_ms(attempt, base_ms).min(MAX_RETRY_AFTER_MS)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn should_retry_only_429_503_and_529() {
        assert!(should_retry_status(429));
        assert!(should_retry_status(503));
        assert!(should_retry_status(529));
        assert!(!should_retry_status(500));
        assert!(!should_retry_status(400));
        assert!(!should_retry_status(200));
    }

    #[test]
    fn backoff_grows_and_caps_at_5000ms() {
        let mut prev = 0;
        for attempt in 0..=5 {
            let delay = backoff_delay_ms(attempt, 100);
            assert!(delay <= 5_000, "delay {delay} exceeded 5000 ms cap");
            assert!(
                delay > prev,
                "expected attempt {attempt} delay ({delay}) > previous ({prev})"
            );
            prev = delay;
        }

        assert!(backoff_delay_ms(10, 1_000) <= 5_000);
        assert!(backoff_delay_ms(u8::MAX, u64::MAX) <= 5_000);
        assert_eq!(backoff_delay_ms(0, 0), 0);
        let high_a = backoff_delay_ms(10, 1_000);
        let high_b = backoff_delay_ms(10, 1_000);
        assert!((3_334..=5_000).contains(&high_a));
        assert!((3_334..=5_000).contains(&high_b));
        assert_ne!(high_a, high_b);
    }

    #[test]
    fn retry_after_parses_digits_and_enforces_cap() {
        assert_eq!(retry_after_ms(Some("2"), 0, 100), 2_000);
        assert_eq!(retry_after_ms(Some(" 5 "), 0, 100), 5_000);
        assert_eq!(retry_after_ms(Some("0"), 0, 100), 0);
        assert_eq!(retry_after_ms(Some("45"), 0, 100), 30_000);
        assert_eq!(
            retry_after_ms(Some("99999999999999999999999999999"), 0, 100),
            30_000
        );

        let fallback_abc = retry_after_ms(Some("abc"), 1, 100);
        assert!((200..=300).contains(&fallback_abc));

        let fallback_neg = retry_after_ms(Some("-3"), 1, 100);
        assert!((200..=300).contains(&fallback_neg));

        let fallback_none = retry_after_ms(None, 1, 100);
        assert!((200..=300).contains(&fallback_none));

        let fallback_crlf = retry_after_ms(Some("2\r\n"), 0, 100);
        assert!((100..=150).contains(&fallback_crlf));

        let fallback_nbsp = retry_after_ms(Some("\u{00a0}2"), 0, 100);
        assert!((100..=150).contains(&fallback_nbsp));
    }
}
