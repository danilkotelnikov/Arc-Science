#![forbid(unsafe_code)]

//! Pi Roam relay, Windows named-pipe HMAC proof, and default-private port forward guards
//! for `arc-gateway-rs`.

use arc_validators::security::{constant_time_eq_str, generate_random_hex_token};
use arc_validators::sha256::sha256_bytes;
use std::collections::{BTreeSet, HashMap, HashSet};

pub const RESERVED_CONTROL_PORTS: [u16; 3] = [7423, 7424, 7430];

fn to_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// Pure-Rust RFC 2104 HMAC-SHA256 using `arc_validators::sha256::sha256_bytes`.
pub fn hmac_sha256_hex(key: &[u8], message: &[u8]) -> String {
    let mut key_block = [0u8; 64];
    if key.len() > 64 {
        let hashed = sha256_bytes(key);
        key_block[..32].copy_from_slice(&hashed);
    } else {
        key_block[..key.len()].copy_from_slice(key);
    }
    let mut inner = Vec::with_capacity(64 + message.len());
    for b in key_block {
        inner.push(b ^ 0x36);
    }
    inner.extend_from_slice(message);
    let inner_hash = sha256_bytes(&inner);

    let mut outer = [0u8; 64 + 32];
    for (i, b) in key_block.iter().enumerate() {
        outer[i] = b ^ 0x5c;
    }
    outer[64..].copy_from_slice(&inner_hash);
    to_hex(&sha256_bytes(&outer))
}

#[derive(Debug, Default)]
pub struct PipeKeyProof {
    used_nonces: HashSet<String>,
}

impl PipeKeyProof {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn compute_pipe_proof(
        pipe_secret: &str,
        instance_id: &str,
        client_nonce: &str,
    ) -> Result<String, &'static str> {
        if pipe_secret.is_empty() || instance_id.is_empty() || client_nonce.is_empty() {
            return Err("invalid_proof_input");
        }
        let msg = format!("arc.pipe.v1\0{instance_id}\0{client_nonce}");
        Ok(hmac_sha256_hex(pipe_secret.as_bytes(), msg.as_bytes()))
    }

    pub fn verify_pipe_proof(
        &mut self,
        pipe_secret: &str,
        instance_id: &str,
        client_nonce: &str,
        candidate_hex: &str,
    ) -> bool {
        if self.used_nonces.contains(client_nonce) {
            return false;
        }
        let Ok(expected) = Self::compute_pipe_proof(pipe_secret, instance_id, client_nonce) else {
            return false;
        };
        if !constant_time_eq_str(&expected, candidate_hex) {
            return false;
        }
        self.used_nonces.insert(client_nonce.to_string());
        true
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
pub enum ChannelPrincipal {
    Owner,
    RelayUser(String),
    Admission(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AccessSnapshot {
    pub revision: u64,
    pub users: Vec<String>,
    pub admissions: Vec<String>,
    pub acked_revision: u64,
}

#[derive(Debug, Clone)]
pub struct InviteRecord {
    pub id: String,
    pub secret_sha256: String,
    pub workspace_id: String,
    pub role: String,
    pub remaining_uses: u32,
    pub expires_at_ms: u64,
    pub revoked: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ForwardVisibility {
    Private,
    Public,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScopedPortForward {
    pub port: u16,
    pub label: String,
    pub visibility: ForwardVisibility,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PairingMetadata {
    pub invite_path: String,
    pub workspace_id: String,
    pub role: String,
    pub channel_hmac: String,
    pub expires_at_ms: u64,
    pub zero_cookies: bool,
    pub offline_revocable: bool,
}

#[derive(Debug, Default)]
pub struct RoamRelayState {
    revision: u64,
    acked_revision: u64,
    users: BTreeSet<String>,
    admissions: BTreeSet<String>,
    tokens: HashMap<String, ChannelPrincipal>,
    invites: HashMap<String, InviteRecord>,
    forwards: HashMap<u16, ScopedPortForward>,
}

fn hash_secret_hex(secret: &str) -> String {
    to_hex(&sha256_bytes(secret.as_bytes()))
}

pub fn is_allowed_forward_host(host: &str) -> bool {
    let trimmed = host.trim().trim_start_matches('[').trim_end_matches(']');
    trimmed == "127.0.0.1" || trimmed == "::1" || trimmed.eq_ignore_ascii_case("localhost")
}

impl RoamRelayState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn issue_channel_token(&mut self, principal: ChannelPrincipal) -> Result<String, String> {
        let token = generate_random_hex_token()?;
        match &principal {
            ChannelPrincipal::RelayUser(id) => {
                self.users.insert(id.clone());
                self.revision += 1;
            }
            ChannelPrincipal::Admission(id) => {
                self.admissions.insert(id.clone());
                self.revision += 1;
            }
            ChannelPrincipal::Owner => {}
        }
        self.tokens.insert(token.clone(), principal);
        Ok(token)
    }

    /// Rule 2: token is accepted strictly on the channel principal it was issued for (cookie-free).
    pub fn verify_channel_request(
        &self,
        token: &str,
        channel_principal: &ChannelPrincipal,
    ) -> bool {
        let Some(bound) = self.tokens.get(token) else {
            return false;
        };
        if bound != channel_principal {
            return false;
        }
        match bound {
            ChannelPrincipal::Owner => true,
            ChannelPrincipal::RelayUser(id) => self.users.contains(id),
            ChannelPrincipal::Admission(id) => self.admissions.contains(id),
        }
    }

    /// Rule 1: host-authoritative immediate revocation, effective offline before relay ACK.
    pub fn revoke_principal(&mut self, principal: &ChannelPrincipal) {
        self.tokens.retain(|_, p| p != principal);
        match principal {
            ChannelPrincipal::RelayUser(id) => {
                self.users.remove(id);
            }
            ChannelPrincipal::Admission(id) => {
                self.admissions.remove(id);
            }
            ChannelPrincipal::Owner => {}
        }
        self.revision += 1;
    }

    pub fn compute_access_snapshot(&self) -> AccessSnapshot {
        AccessSnapshot {
            revision: self.revision,
            users: self.users.iter().cloned().collect(),
            admissions: self.admissions.iter().cloned().collect(),
            acked_revision: self.acked_revision,
        }
    }

    pub fn mark_acknowledged(&mut self, revision: u64) {
        if revision <= self.revision && revision > self.acked_revision {
            self.acked_revision = revision;
        }
    }

    pub fn needs_retry(&self) -> bool {
        self.acked_revision < self.revision
    }

    pub fn create_invite(
        &mut self,
        id: &str,
        workspace_id: &str,
        role: &str,
        max_uses: u32,
        expires_at_ms: u64,
    ) -> Result<String, String> {
        let secret = generate_random_hex_token()?;
        let secret_sha256 = hash_secret_hex(&secret);
        self.invites.insert(
            id.to_string(),
            InviteRecord {
                id: id.to_string(),
                secret_sha256,
                workspace_id: workspace_id.to_string(),
                role: role.to_string(),
                remaining_uses: max_uses,
                expires_at_ms,
                revoked: false,
            },
        );
        Ok(format!("/_arc-roam/invite/{id}.{secret}"))
    }

    /// Side-effect-free GET preview so email and chat link scanners never consume an invite.
    pub fn preview_invite_get(&self, path_token: &str, now_ms: u64) -> Option<(String, String)> {
        let (id, secret) = path_token.split_once('.')?;
        let inv = self.invites.get(id)?;
        if inv.revoked || inv.remaining_uses == 0 || now_ms >= inv.expires_at_ms {
            return None;
        }
        let candidate_hash = hash_secret_hex(secret);
        if !constant_time_eq_str(&inv.secret_sha256, &candidate_hash) {
            return None;
        }
        Some((inv.workspace_id.clone(), inv.role.clone()))
    }

    /// POST redemption consumes one use and mints a channel-bound token.
    pub fn redeem_invite_post(
        &mut self,
        path_token: &str,
        principal: ChannelPrincipal,
        now_ms: u64,
    ) -> Result<String, &'static str> {
        let (id, secret) = path_token.split_once('.').ok_or("invalid_invite")?;
        let inv = self.invites.get_mut(id).ok_or("invalid_invite")?;
        if inv.revoked || inv.remaining_uses == 0 || now_ms >= inv.expires_at_ms {
            return Err("invalid_invite");
        }
        let candidate_hash = hash_secret_hex(secret);
        if !constant_time_eq_str(&inv.secret_sha256, &candidate_hash) {
            return Err("invalid_invite");
        }
        inv.remaining_uses -= 1;
        self.issue_channel_token(principal)
            .map_err(|_| "token_error")
    }

    pub fn register_forward_target(
        &mut self,
        host: &str,
        port: u16,
        label: &str,
        visibility: Option<ForwardVisibility>,
    ) -> Result<ScopedPortForward, &'static str> {
        if !is_allowed_forward_host(host) {
            return Err("disallowed_forward_host");
        }
        self.register_forward(port, label, visibility)
    }

    pub fn register_forward(
        &mut self,
        port: u16,
        label: &str,
        visibility: Option<ForwardVisibility>,
    ) -> Result<ScopedPortForward, &'static str> {
        if port == 0 || RESERVED_CONTROL_PORTS.contains(&port) {
            return Err("reserved_control_port");
        }
        let fwd = ScopedPortForward {
            port,
            label: label.to_string(),
            visibility: visibility.unwrap_or(ForwardVisibility::Private),
        };
        self.forwards.insert(port, fwd.clone());
        Ok(fwd)
    }

    pub fn list_forwards(&self) -> Vec<ScopedPortForward> {
        let mut items: Vec<ScopedPortForward> = self.forwards.values().cloned().collect();
        items.sort_by_key(|f| f.port);
        items
    }

    /// Create an invite plus channel-bound HMAC pairing metadata (zero cookies, offline revocable).
    pub fn create_pairing(
        &mut self,
        id: &str,
        workspace_id: &str,
        role: &str,
        max_uses: u32,
        expires_at_ms: u64,
    ) -> Result<PairingMetadata, String> {
        let invite_path = self.create_invite(id, workspace_id, role, max_uses, expires_at_ms)?;
        let secret = invite_path
            .split_once('.')
            .map(|(_, s)| s)
            .unwrap_or("");
        let msg = format!("arc.pair.v1\0{workspace_id}\0{role}\0{expires_at_ms}");
        let channel_hmac = hmac_sha256_hex(secret.as_bytes(), msg.as_bytes());
        Ok(PairingMetadata {
            invite_path,
            workspace_id: workspace_id.to_string(),
            role: role.to_string(),
            channel_hmac,
            expires_at_ms,
            zero_cookies: true,
            offline_revocable: true,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hmac_sha256_matches_rfc4231_vector_2() {
        let mac = hmac_sha256_hex(b"Jefe", b"what do ya want for nothing?");
        assert_eq!(
            mac,
            "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"
        );
    }

    #[test]
    fn pipe_key_proof_rejects_wrong_key_instance_and_replay() {
        let mut verifier = PipeKeyProof::new();
        let proof = PipeKeyProof::compute_pipe_proof("secret-key", "pi-default", "nonce-1").unwrap();
        assert!(!verifier.verify_pipe_proof("wrong-key", "pi-default", "nonce-1", &proof));
        assert!(!verifier.verify_pipe_proof("secret-key", "other-pi", "nonce-1", &proof));
        assert!(verifier.verify_pipe_proof("secret-key", "pi-default", "nonce-1", &proof));
        assert!(!verifier.verify_pipe_proof("secret-key", "pi-default", "nonce-1", &proof));
    }

    #[test]
    fn relay_enforces_channel_binding_offline_revocation_get_safety_and_private_forwards() {
        let mut relay = RoamRelayState::new();
        let link = relay.create_invite("inv1", "ws-1", "Participant", 1, 10_000).unwrap();
        let tok_part = link.trim_start_matches("/_arc-roam/invite/");
        assert!(relay.preview_invite_get(tok_part, 100).is_some());
        assert!(relay.preview_invite_get(tok_part, 100).is_some());

        let u1 = ChannelPrincipal::RelayUser("usr_1".to_string());
        let u2 = ChannelPrincipal::RelayUser("usr_2".to_string());
        let bearer = relay.redeem_invite_post(tok_part, u1.clone(), 200).unwrap();
        assert!(relay.preview_invite_get(tok_part, 200).is_none());
        assert!(relay.verify_channel_request(&bearer, &u1));
        assert!(!relay.verify_channel_request(&bearer, &u2));

        assert!(relay.needs_retry());
        relay.revoke_principal(&u1);
        assert!(!relay.verify_channel_request(&bearer, &u1));
        let snap = relay.compute_access_snapshot();
        assert!(snap.users.is_empty());
        relay.mark_acknowledged(snap.revision);
        assert!(!relay.needs_retry());

        assert_eq!(relay.register_forward(7424, "gw", None), Err("reserved_control_port"));
        assert_eq!(relay.register_forward(7423, "keeper", None), Err("reserved_control_port"));
        assert_eq!(relay.register_forward(7430, "wizard", None), Err("reserved_control_port"));
        let fwd = relay.register_forward(5173, "dev", None).unwrap();
        assert_eq!(fwd.visibility, ForwardVisibility::Private);
        assert_eq!(
            relay.register_forward_target("198.51.100.7", 5173, "ext", None),
            Err("disallowed_forward_host")
        );
        assert!(relay.register_forward_target("127.0.0.1", 5174, "local", None).is_ok());
    }
}
