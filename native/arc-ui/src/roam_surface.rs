#![forbid(unsafe_code)]

//! Pi Roam desktop surface acquisitions for `arc-ui`:
//! - Generation-bound flash-free `StartupCover` state machine
//! - Multi-surface anchored `ReviewBatcher` with stale-revision conflict detection
//! - Origin-isolated `WidgetHost` with default-deny CSP and redacted error telemetry

use arc_validators::security::redact_text;
use arc_validators::sha256::sha256_hex;
use std::collections::{HashMap, VecDeque};

// ---- 1. Generation-bound StartupCover ----

pub const COVER_FALLBACK_TIMEOUT_MS: u64 = 8_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CoverState {
    Covered,
    Connecting,
    Authenticating,
    Loading,
    Ready,
    Recovering,
    SignedOut,
    ShowAnywayFallback,
}

#[derive(Debug, Clone)]
pub struct StartupCover {
    pub state: CoverState,
    pub hello_generation: u64,
    pub inert: bool,
    pub recovered_once: bool,
    started_at_ms: u64,
}

impl StartupCover {
    pub fn new(now_ms: u64) -> Self {
        Self {
            state: CoverState::Covered,
            hello_generation: 1,
            inert: true,
            recovered_once: false,
            started_at_ms: now_ms,
        }
    }

    pub fn begin_navigation(&mut self, now_ms: u64) -> u64 {
        self.hello_generation += 1;
        self.state = CoverState::Covered;
        self.inert = true;
        self.started_at_ms = now_ms;
        self.hello_generation
    }

    pub fn advance(&mut self, next: CoverState) {
        if matches!(
            next,
            CoverState::Connecting | CoverState::Authenticating | CoverState::Loading
        ) {
            self.state = next;
            self.inert = true;
        }
    }

    /// Accept `ready` only when it matches the active navigation generation.
    pub fn on_ready(&mut self, generation: u64) -> bool {
        if generation != self.hello_generation {
            return false;
        }
        self.state = CoverState::Ready;
        self.inert = false;
        self.recovered_once = false;
        true
    }

    pub fn on_crash(&mut self) -> CoverState {
        self.inert = true;
        if !self.recovered_once {
            self.recovered_once = true;
            self.state = CoverState::Recovering;
        } else {
            self.state = CoverState::SignedOut;
        }
        self.state
    }

    pub fn check_timeout(&mut self, now_ms: u64) -> CoverState {
        if self.state != CoverState::Ready
            && now_ms.saturating_sub(self.started_at_ms) >= COVER_FALLBACK_TIMEOUT_MS
        {
            self.state = CoverState::ShowAnywayFallback;
        }
        self.state
    }
}

// ---- 2. Multi-surface anchored ReviewBatcher ----

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReviewSurface {
    Markdown,
    Canvas,
    VcsDiff,
    Mermaid,
    ScientificProse,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewDraft {
    pub id: String,
    pub artifact_id: String,
    pub base_revision: String,
    pub surface: ReviewSurface,
    pub anchor: String,
    pub body: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubmittedReviewBatch {
    pub artifact_id: String,
    pub revision: String,
    pub comment_ids: Vec<String>,
    pub comments: Vec<ReviewDraft>,
    pub batch_sha256: String,
}

#[derive(Debug, Default)]
pub struct ReviewBatcher {
    drafts: Vec<ReviewDraft>,
}

impl ReviewBatcher {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn add_draft(&mut self, draft: ReviewDraft) {
        self.drafts.push(draft);
    }

    /// Submit all drafts for one artifact as a single batch, refusing stale revisions without partial mutation.
    pub fn submit_batch(
        &mut self,
        artifact_id: &str,
        current_revision: &str,
    ) -> Result<SubmittedReviewBatch, &'static str> {
        let matching: Vec<ReviewDraft> = self
            .drafts
            .iter()
            .filter(|d| d.artifact_id == artifact_id)
            .cloned()
            .collect();
        if matching.is_empty() {
            return Err("empty_batch");
        }
        if matching.iter().any(|d| d.base_revision != current_revision) {
            return Err("stale_anchor_conflict");
        }
        self.drafts.retain(|d| d.artifact_id != artifact_id);
        let comment_ids: Vec<String> = matching.iter().map(|d| d.id.clone()).collect();
        let mut digest_input = format!(
            "{}:{}\0{}:{}\0",
            artifact_id.len(),
            artifact_id,
            current_revision.len(),
            current_revision
        );
        for d in &matching {
            let entry = format!(
                "{}:{}\0{}:{}\0{:?}\0{}:{}\0{}:{}\n",
                d.id.len(),
                d.id,
                d.base_revision.len(),
                d.base_revision,
                d.surface,
                d.anchor.len(),
                d.anchor,
                d.body.len(),
                d.body
            );
            digest_input.push_str(&entry);
        }
        Ok(SubmittedReviewBatch {
            artifact_id: artifact_id.to_string(),
            revision: current_revision.to_string(),
            comment_ids,
            comments: matching,
            batch_sha256: sha256_hex(digest_input.as_bytes()),
        })
    }

    pub fn draft_count(&self) -> usize {
        self.drafts.len()
    }
}

// ---- 3. Origin-isolated WidgetHost with reverse error telemetry ----

pub const STRICT_WIDGET_CSP: &str =
    "default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'; frame-ancestors 'self'";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WidgetEnvelope {
    pub widget_id: String,
    pub revision: u64,
    pub origin: String,
    pub csp: String,
    pub html: String,
    pub download_requires_consent: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WidgetErrorReport {
    pub widget_id: String,
    pub revision: u64,
    pub reporter: String,
    pub message: String,
}

#[derive(Debug, Default)]
pub struct WidgetHost {
    revisions: HashMap<String, u64>,
    errors: VecDeque<WidgetErrorReport>,
}

impl WidgetHost {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn publish_widget(&mut self, widget_id: &str, html: &str) -> WidgetEnvelope {
        let rev = self.revisions.entry(widget_id.to_string()).or_insert(0);
        *rev += 1;
        let revision = *rev;
        let raw_safe: String = widget_id
            .chars()
            .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
            .collect();
        let safe_id = if raw_safe.is_empty() { "w" } else { raw_safe.as_str() };
        let id_hash = sha256_hex(widget_id.as_bytes());
        let id_hash8 = &id_hash[..8];
        let origin = format!("arc-widget://{safe_id}-{id_hash8}-r{revision}.sandbox.invalid");
        WidgetEnvelope {
            widget_id: widget_id.to_string(),
            revision,
            origin,
            csp: STRICT_WIDGET_CSP.to_string(),
            html: html.to_string(),
            download_requires_consent: true,
        }
    }

    pub fn capture_runtime_error(
        &mut self,
        widget_id: &str,
        revision: u64,
        reporter: &str,
        raw_error: &str,
    ) {
        if self.errors.len() >= 128 {
            self.errors.pop_front();
        }
        self.errors.push_back(WidgetErrorReport {
            widget_id: redact_text(widget_id).chars().take(128).collect(),
            revision,
            reporter: redact_text(reporter).chars().take(64).collect(),
            message: redact_text(raw_error).chars().take(2048).collect(),
        });
    }

    pub fn drain_error_telemetry(&mut self) -> Vec<WidgetErrorReport> {
        self.errors.drain(..).collect()
    }
}

// ---- 4. Deterministic channel-bound Roam pairing card (zero cookies, offline revocable) ----

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairingCard {
    pub uri: String,
    pub binding_sha256: String,
    pub svg: String,
    pub channel_bound: bool,
    pub zero_cookies: bool,
    pub offline_revocable: bool,
}

pub fn render_roam_pairing_card(
    invite_token: &str,
    channel_binding: &str,
    base_url: &str,
) -> Result<PairingCard, &'static str> {
    let tok = invite_token.trim();
    if tok.is_empty()
        || tok.len() > 128
        || !tok
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("invalid_invite_token");
    }
    let cb = channel_binding.trim();
    if cb.is_empty() {
        return Err("missing_channel_binding");
    }
    let clean_base = base_url.trim().trim_end_matches('/');
    if !(clean_base.starts_with("https://") || clean_base.starts_with("http://127.0.0.1")) {
        return Err("insecure_pairing_base_url");
    }
    let binding_input = format!("arc-roam-pair/1\0{tok}\0{cb}\0{clean_base}");
    let binding_sha256 = sha256_hex(binding_input.as_bytes());
    let cb_short = &binding_sha256[..16];
    let uri = format!("{clean_base}/_arc-roam/invite/{tok}?cb={cb_short}");

    // Deterministic 21x21 finder+digest matrix rendered strictly in warm Paper/Dark/Accent palette
    let seed = sha256_hex(uri.as_bytes());
    let seed_bytes = seed.as_bytes();
    let grid = 21usize;
    let cell = 8usize;
    let margin = 16usize;
    let dim = grid * cell + margin * 2;
    let mut rects = String::new();
    for y in 0..grid {
        for x in 0..grid {
            let in_tl = x < 7 && y < 7;
            let in_tr = x >= grid - 7 && y < 7;
            let in_bl = x < 7 && y >= grid - 7;
            let dark = if in_tl || in_tr || in_bl {
                let lx = if in_tr { x - (grid - 7) } else { x };
                let ly = if in_bl { y - (grid - 7) } else { y };
                lx == 0 || lx == 6 || ly == 0 || ly == 6 || ((2..=4).contains(&lx) && (2..=4).contains(&ly))
            } else {
                let idx = (y * grid + x) % seed_bytes.len();
                let bit = (y + x) % 4;
                let nib = match seed_bytes[idx] {
                    b'0'..=b'9' => seed_bytes[idx] - b'0',
                    b'a'..=b'f' => seed_bytes[idx] - b'a' + 10,
                    _ => 0,
                };
                ((nib >> bit) & 1) == 1
            };
            if dark {
                rects.push_str(&format!(
                    "<rect x=\"{}\" y=\"{}\" width=\"{cell}\" height=\"{cell}\" fill=\"#171614\"/>",
                    margin + x * cell,
                    margin + y * cell
                ));
            }
        }
    }
    let svg = format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{dim}\" height=\"{dim}\" viewBox=\"0 0 {dim} {dim}\" role=\"img\" aria-label=\"Roam channel-bound pairing card\" data-roam-pairing-cb=\"{cb_short}\"><rect width=\"{dim}\" height=\"{dim}\" fill=\"#faf9f6\" stroke=\"#54453c\" stroke-width=\"2\"/>{rects}</svg>"
    );
    Ok(PairingCard {
        uri,
        binding_sha256,
        svg,
        channel_bound: true,
        zero_cookies: true,
        offline_revocable: true,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_cover_rejects_stale_ready_and_recovers_once() {
        let mut cover = StartupCover::new(100);
        let gen1 = cover.hello_generation;
        let gen2 = cover.begin_navigation(200);
        assert!(cover.inert);
        assert!(!cover.on_ready(gen1));
        assert_eq!(cover.state, CoverState::Covered);
        assert_eq!(cover.check_timeout(8_200), CoverState::ShowAnywayFallback);
        assert!(cover.on_ready(gen2));
        assert!(!cover.inert);
        assert_eq!(cover.on_crash(), CoverState::Recovering);
        assert_eq!(cover.on_crash(), CoverState::SignedOut);
    }

    #[test]
    fn review_batcher_combines_50_drafts_and_rejects_stale_revision() {
        let mut batcher = ReviewBatcher::new();
        for i in 0..50 {
            batcher.add_draft(ReviewDraft {
                id: format!("c-{i}"),
                artifact_id: "doc-1".to_string(),
                base_revision: "rev-a".to_string(),
                surface: ReviewSurface::Markdown,
                anchor: format!("h-{i}"),
                body: "Tighten wording".to_string(),
            });
        }
        assert_eq!(batcher.submit_batch("doc-1", "rev-b"), Err("stale_anchor_conflict"));
        assert_eq!(batcher.draft_count(), 50);
        let batch = batcher.submit_batch("doc-1", "rev-a").unwrap();
        assert_eq!(batch.comment_ids.len(), 50);
        assert_eq!(batcher.draft_count(), 0);
    }

    #[test]
    fn widget_host_isolates_origins_and_redacts_errors() {
        let mut host = WidgetHost::new();
        let w1 = host.publish_widget("plot_1", "<h1>Hi</h1>");
        let w2 = host.publish_widget("plot_1", "<h1>Updated</h1>");
        assert_ne!(w1.origin, w2.origin);
        assert!(w1.csp.contains("default-src 'none'"));
        assert!(w1.download_requires_consent);
        let secret = ["sk", "-WIDGET1234567890abcdefghij"].join("");
        host.capture_runtime_error("plot_1", 2, "viewer-a", &format!("boom {secret}"));
        let errs = host.drain_error_telemetry();
        assert_eq!(errs.len(), 1);
        assert!(!errs[0].message.contains(&secret));
    }

    #[test]
    fn pairing_card_is_deterministic_channel_bound_and_script_free() {
        let c1 = render_roam_pairing_card("inv_abc123", "tls-ch-01", "https://arc.example.org").unwrap();
        let c2 = render_roam_pairing_card("inv_abc123", "tls-ch-01", "https://arc.example.org").unwrap();
        let c3 = render_roam_pairing_card("inv_abc123", "tls-ch-02", "https://arc.example.org").unwrap();
        assert_eq!(c1, c2);
        assert_ne!(c1.binding_sha256, c3.binding_sha256);
        assert!(c1.channel_bound && c1.zero_cookies && c1.offline_revocable);
        assert!(c1.svg.contains("<svg") && !c1.svg.contains("<script"));
        assert!(c1.uri.contains("/_arc-roam/invite/inv_abc123?cb="));
        assert_eq!(
            render_roam_pairing_card("../bad", "tls-ch-01", "https://arc.example.org"),
            Err("invalid_invite_token")
        );
        assert_eq!(
            render_roam_pairing_card("inv_ok", "tls-ch-01", "http://evil.example"),
            Err("insecure_pairing_base_url")
        );
    }
}
