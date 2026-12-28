#![forbid(unsafe_code)]

//! Pi Roam capability acquisitions for `arc-runtime`:
//! - `CodeMode` lazy `api(namespace)` discovery and bounded tool composition broker
//! - Hierarchical `Places`, `Things`, `Ticks` no-existence-oracle RBAC, timed `Elevations`, and `Kept` IDs
//! - Isolated `SessionWorkerSupervisor`, persistent `TerminalKeeper`, and transactional `PluginApplyEngine`

use arc_validators::security::redact_text;
use arc_validators::sha256::sha256_hex;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet, VecDeque};
use std::process::{Command, Stdio};

pub const DEFAULT_MAX_NESTED_CALLS: usize = 32;
pub const DEFAULT_MAX_RETURN_BYTES: usize = 65_536;
pub const DEFAULT_MAX_INTERMEDIATE_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_TAINT_RANK: u8 = 4;

// ---- 1. CodeMode lazy namespace api() & sandboxed composition broker ----

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolDescriptor {
    pub namespace: String,
    pub tool: String,
    pub description: String,
    pub taint_rank: u8,
    pub input_schema: Value,
}

#[derive(Debug, Default, Clone)]
pub struct NamespaceCatalog {
    entries: BTreeMap<String, BTreeMap<String, ToolDescriptor>>,
}

impl NamespaceCatalog {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn register_tool(&mut self, descriptor: ToolDescriptor) {
        self.entries
            .entry(descriptor.namespace.clone())
            .or_default()
            .insert(descriptor.tool.clone(), descriptor);
    }

    /// Lazy schema lookup returning identical `Err("denied")` for absent or unauthorized namespaces.
    pub fn api_namespace(
        &self,
        namespace: &str,
        allowed: &[String],
    ) -> Result<Vec<ToolDescriptor>, &'static str> {
        if !allowed.iter().any(|item| item == namespace) {
            return Err("denied");
        }
        let Some(tools) = self.entries.get(namespace) else {
            return Err("denied");
        };
        Ok(tools.values().cloned().collect())
    }

    pub fn get_authorized(
        &self,
        namespace: &str,
        tool: &str,
        allowed: &[String],
    ) -> Result<&ToolDescriptor, &'static str> {
        if !allowed.iter().any(|item| item == namespace) {
            return Err("denied");
        }
        self.entries
            .get(namespace)
            .and_then(|ns| ns.get(tool))
            .ok_or("denied")
    }
}

#[derive(Debug, Clone)]
pub struct CodeModeLimits {
    pub max_nested_calls: usize,
    pub max_return_bytes: usize,
    pub max_intermediate_bytes: usize,
}

impl Default for CodeModeLimits {
    fn default() -> Self {
        Self {
            max_nested_calls: DEFAULT_MAX_NESTED_CALLS,
            max_return_bytes: DEFAULT_MAX_RETURN_BYTES,
            max_intermediate_bytes: DEFAULT_MAX_INTERMEDIATE_BYTES,
        }
    }
}

#[derive(Debug, Clone)]
pub enum CodeModeStep {
    Call {
        bind: String,
        namespace: String,
        tool: String,
        args: Value,
    },
    FilterFieldEq {
        bind: String,
        source: String,
        field: String,
        expected: Value,
    },
    PluckField {
        bind: String,
        source: String,
        field: String,
    },
    ReturnVar {
        source: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodeModeReceipt {
    pub step_index: usize,
    pub namespace: String,
    pub tool: String,
    pub args_sha256: String,
    pub output_sha256: String,
    pub taint_rank: u8,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CodeModeOutcome {
    pub returned_text: String,
    pub final_taint_rank: u8,
    pub call_count: usize,
    pub omitted_intermediate_bytes: usize,
    pub receipts: Vec<CodeModeReceipt>,
}

pub struct CodeModeBroker {
    pub catalog: NamespaceCatalog,
    pub limits: CodeModeLimits,
}

impl CodeModeBroker {
    pub fn new(catalog: NamespaceCatalog, limits: CodeModeLimits) -> Self {
        Self { catalog, limits }
    }

    pub fn execute_plan<F>(
        &self,
        steps: &[CodeModeStep],
        allowed_namespaces: &[String],
        initial_taint_rank: u8,
        mut invoker: F,
    ) -> Result<CodeModeOutcome, &'static str>
    where
        F: FnMut(&str, &str, &Value) -> Result<(Value, u8), &'static str>,
    {
        if steps.is_empty() {
            return Err("missing_return");
        }
        let max_steps = self.limits.max_nested_calls.saturating_mul(4).max(64);
        if steps.len() > max_steps {
            return Err("step_budget_exceeded");
        }
        let mut vars: HashMap<String, Value> = HashMap::new();
        let mut taint = initial_taint_rank.min(MAX_TAINT_RANK);
        let mut call_count = 0usize;
        let mut intermediate_bytes = 0usize;
        let mut receipts: Vec<CodeModeReceipt> = Vec::new();
        let mut returned: Option<Value> = None;

        for (step_index, step) in steps.iter().enumerate() {
            match step {
                CodeModeStep::Call {
                    bind,
                    namespace,
                    tool,
                    args,
                } => {
                    let descriptor = self
                        .catalog
                        .get_authorized(namespace, tool, allowed_namespaces)?;
                    if call_count >= self.limits.max_nested_calls {
                        return Err("call_budget_exceeded");
                    }
                    let args_bytes = serde_json::to_vec(args).map_err(|_| "invalid_args")?;
                    intermediate_bytes = intermediate_bytes.saturating_add(args_bytes.len());
                    if intermediate_bytes > self.limits.max_intermediate_bytes {
                        return Err("intermediate_budget_exceeded");
                    }
                    call_count += 1;
                    let (output, runtime_taint) = invoker(namespace, tool, args)?;
                    let out_bytes = serde_json::to_vec(&output).map_err(|_| "invalid_output")?;
                    intermediate_bytes = intermediate_bytes.saturating_add(out_bytes.len());
                    if intermediate_bytes > self.limits.max_intermediate_bytes {
                        return Err("intermediate_budget_exceeded");
                    }
                    let step_taint = taint
                        .max(descriptor.taint_rank)
                        .max(runtime_taint)
                        .min(MAX_TAINT_RANK);
                    taint = step_taint;
                    receipts.push(CodeModeReceipt {
                        step_index,
                        namespace: namespace.clone(),
                        tool: tool.clone(),
                        args_sha256: sha256_hex(&args_bytes),
                        output_sha256: sha256_hex(&out_bytes),
                        taint_rank: step_taint,
                    });
                    vars.insert(bind.clone(), output);
                }
                CodeModeStep::FilterFieldEq {
                    bind,
                    source,
                    field,
                    expected,
                } => {
                    let src = vars.get(source).ok_or("missing_binding")?;
                    let items = src.as_array().ok_or("expected_array")?;
                    let filtered = Value::Array(
                        items
                            .iter()
                            .filter(|item| item.get(field) == Some(expected))
                            .cloned()
                            .collect(),
                    );
                    let f_bytes = serde_json::to_vec(&filtered).map_err(|_| "invalid_output")?;
                    intermediate_bytes = intermediate_bytes.saturating_add(f_bytes.len());
                    if intermediate_bytes > self.limits.max_intermediate_bytes {
                        return Err("intermediate_budget_exceeded");
                    }
                    vars.insert(bind.clone(), filtered);
                }
                CodeModeStep::PluckField {
                    bind,
                    source,
                    field,
                } => {
                    let src = vars.get(source).ok_or("missing_binding")?;
                    let items = src.as_array().ok_or("expected_array")?;
                    let plucked = Value::Array(
                        items
                            .iter()
                            .filter_map(|item| item.get(field).cloned())
                            .collect(),
                    );
                    let p_bytes = serde_json::to_vec(&plucked).map_err(|_| "invalid_output")?;
                    intermediate_bytes = intermediate_bytes.saturating_add(p_bytes.len());
                    if intermediate_bytes > self.limits.max_intermediate_bytes {
                        return Err("intermediate_budget_exceeded");
                    }
                    vars.insert(bind.clone(), plucked);
                }
                CodeModeStep::ReturnVar { source } => {
                    returned = Some(vars.get(source).ok_or("missing_binding")?.clone());
                    break;
                }
            }
        }

        let final_value = returned.ok_or("missing_return")?;
        let raw_return = serde_json::to_string(&final_value).map_err(|_| "invalid_output")?;
        let mut redacted = redact_text(&raw_return);
        if redacted.len() > self.limits.max_return_bytes {
            let mut cut = self.limits.max_return_bytes;
            while cut > 0 && !redacted.is_char_boundary(cut) {
                cut -= 1;
            }
            redacted.truncate(cut);
        }
        let omitted = intermediate_bytes.saturating_sub(redacted.len());

        Ok(CodeModeOutcome {
            returned_text: redacted,
            final_taint_rank: taint,
            call_count,
            omitted_intermediate_bytes: omitted,
            receipts,
        })
    }
}

// ---- 2. Places, Things, Ticks RBAC, Timed Elevations & Kept IDs ----

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum RoleRung {
    None = 0,
    Viewer = 1,
    Participant = 2,
    Editor = 3,
    Admin = 4,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum Tick {
    Read,
    Use,
    Write,
    Share,
    Manage,
}

impl RoleRung {
    pub fn grants(self, tick: Tick) -> bool {
        match tick {
            Tick::Read => self >= RoleRung::Viewer,
            Tick::Use => self >= RoleRung::Participant,
            Tick::Write => self >= RoleRung::Editor,
            Tick::Share | Tick::Manage => self >= RoleRung::Admin,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlaceKind {
    Global,
    Workspace,
    Project,
    Session,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeptLayer {
    DevicePolicy,
    ProjectConfig,
    UserConfig,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Principal {
    Owner(String),
    User(String),
    SessionAgent {
        agent_id: String,
        session_place_id: String,
    },
}

#[derive(Debug, Clone)]
pub struct PlaceNode {
    pub id: String,
    pub parent_id: Option<String>,
    pub kind: PlaceKind,
    pub private: bool,
}

#[derive(Debug, Clone)]
pub struct ThingRecord {
    pub id: String,
    pub place_id: String,
    pub kind: String,
    pub kept_layer: Option<KeptLayer>,
}

#[derive(Debug, Clone)]
pub struct ElevationGrant {
    pub id: String,
    pub principal: Principal,
    pub place_id: String,
    pub rung: RoleRung,
    pub expires_at_ms: u64,
    pub revoked: bool,
    pub receipt_id: String,
}

/// Deterministic domain-separated resource identity (analogous to Pi Roam UUIDv5 keyed makes).
pub fn derive_kept_thing_id(instance_ns: &str, kind: &str, key: &str) -> String {
    let payload = format!(
        "arc.kept.v1\0{}:{instance_ns}\0{}:{kind}\0{}:{key}",
        instance_ns.len(),
        kind.len(),
        key.len()
    );
    format!("thing-{}", &sha256_hex(payload.as_bytes())[..32])
}

#[derive(Debug, Default)]
pub struct PlacesAuthority {
    places: HashMap<String, PlaceNode>,
    things: HashMap<String, ThingRecord>,
    grants: HashMap<(String, Principal), RoleRung>,
    denials: HashSet<(String, Principal)>,
    elevations: HashMap<String, ElevationGrant>,
}

impl PlacesAuthority {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn try_add_place(&mut self, node: PlaceNode) -> Result<(), &'static str> {
        if node.parent_id.as_deref() == Some(node.id.as_str()) {
            return Err("place_cycle");
        }
        let mut seen: HashSet<&str> = HashSet::new();
        seen.insert(node.id.as_str());
        let mut cursor = node.parent_id.as_deref();
        let mut hops = 0usize;
        while let Some(pid) = cursor {
            if seen.contains(pid) || hops >= 16 {
                return Err("place_cycle");
            }
            seen.insert(pid);
            let Some(parent) = self.places.get(pid) else {
                break;
            };
            cursor = parent.parent_id.as_deref();
            hops += 1;
        }
        self.places.insert(node.id.clone(), node);
        Ok(())
    }

    pub fn add_place(&mut self, node: PlaceNode) {
        let _ = self.try_add_place(node);
    }

    pub fn put_thing(&mut self, record: ThingRecord) -> Result<(), &'static str> {
        if let Some(existing) = self.things.get(&record.id) {
            if existing.kept_layer == Some(KeptLayer::DevicePolicy) {
                return Err("kept_stays");
            }
        }
        self.things.insert(record.id.clone(), record);
        Ok(())
    }

    pub fn remove_thing(&mut self, thing_id: &str) -> Result<(), &'static str> {
        let Some(existing) = self.things.get(thing_id) else {
            return Err("denied");
        };
        if existing.kept_layer == Some(KeptLayer::DevicePolicy) {
            return Err("kept_stays");
        }
        self.things.remove(thing_id);
        Ok(())
    }

    /// Trusted host setup method; use `set_role_as` for caller-authorized mutations.
    pub fn set_role(&mut self, place_id: &str, principal: Principal, rung: RoleRung) {
        if rung == RoleRung::None {
            self.grants.remove(&(place_id.to_string(), principal.clone()));
            self.denials.insert((place_id.to_string(), principal));
        } else {
            self.denials.remove(&(place_id.to_string(), principal.clone()));
            self.grants.insert((place_id.to_string(), principal), rung);
        }
    }

    pub fn set_role_as(
        &mut self,
        actor: &Principal,
        place_id: &str,
        target: Principal,
        rung: RoleRung,
        now_ms: u64,
    ) -> Result<(), &'static str> {
        if !self.effective_rung(actor, place_id, now_ms).grants(Tick::Manage) {
            return Err("denied");
        }
        self.set_role(place_id, target, rung);
        Ok(())
    }

    pub fn deny(&mut self, place_id: &str, principal: Principal) {
        self.denials.insert((place_id.to_string(), principal));
    }

    pub fn grant_elevation(&mut self, grant: ElevationGrant) {
        self.elevations.insert(grant.id.clone(), grant);
    }

    pub fn take_back_elevation(&mut self, elevation_id: &str) -> bool {
        if let Some(grant) = self.elevations.get_mut(elevation_id) {
            grant.revoked = true;
            return true;
        }
        false
    }

    fn effective_rung(&self, principal: &Principal, place_id: &str, now_ms: u64) -> RoleRung {
        if matches!(principal, Principal::Owner(_)) {
            return RoleRung::Admin;
        }
        let mut cursor = Some(place_id);
        let mut base_rung = RoleRung::None;
        let mut elevation_rung = RoleRung::None;
        let mut depth = 0usize;
        let mut crossed_private = false;
        let mut visited: HashSet<&str> = HashSet::new();
        while let Some(pid) = cursor {
            if visited.contains(pid) || depth >= 16 {
                return RoleRung::None;
            }
            visited.insert(pid);
            if self.denials.contains(&(pid.to_string(), principal.clone())) {
                return RoleRung::None;
            }
            if !crossed_private {
                if let Some(&rung) = self.grants.get(&(pid.to_string(), principal.clone())) {
                    let effective_grant = match principal {
                        Principal::SessionAgent {
                            session_place_id, ..
                        } if pid != session_place_id => rung.min(RoleRung::Participant),
                        _ => rung,
                    };
                    base_rung = base_rung.max(effective_grant);
                }
                if let Principal::SessionAgent {
                    session_place_id, ..
                } = principal
                {
                    if pid == session_place_id {
                        base_rung = base_rung.max(RoleRung::Editor);
                    }
                }
                for ev in self.elevations.values() {
                    if !ev.revoked
                        && now_ms < ev.expires_at_ms
                        && ev.place_id == pid
                        && &ev.principal == principal
                    {
                        elevation_rung = elevation_rung.max(ev.rung);
                    }
                }
            }
            let Some(node) = self.places.get(pid) else {
                break;
            };
            if node.private {
                crossed_private = true;
            }
            depth += 1;
            cursor = node.parent_id.as_deref();
        }
        base_rung.max(elevation_rung)
    }

    pub fn authorize_place(
        &self,
        principal: &Principal,
        place_id: &str,
        required_tick: Tick,
        now_ms: u64,
    ) -> Result<(), &'static str> {
        if self.effective_rung(principal, place_id, now_ms).grants(required_tick) {
            Ok(())
        } else {
            Err("denied")
        }
    }

    /// Authorize a tick on a thing with no existence oracle: missing, hidden, and forbidden all return `Err("denied")`.
    pub fn authorize_thing(
        &self,
        principal: &Principal,
        thing_id: &str,
        required_tick: Tick,
        now_ms: u64,
    ) -> Result<(), &'static str> {
        let Some(thing) = self.things.get(thing_id) else {
            return Err("denied");
        };
        let rung = self.effective_rung(principal, &thing.place_id, now_ms);
        if rung.grants(required_tick) {
            Ok(())
        } else {
            Err("denied")
        }
    }
}

// ---- 3. Isolated SessionWorkerSupervisor ----

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkerState {
    Running,
    IdleHibernated,
    Crashed,
    Stopped,
}

#[derive(Debug, Clone)]
pub struct WorkerEntry {
    pub session_id: String,
    pub state: WorkerState,
    pub restarts: u32,
    pub last_activity_ms: u64,
    pub generation: u64,
}

pub struct SessionWorkerSupervisor {
    workers: BTreeMap<String, WorkerEntry>,
    pub max_restarts: u32,
}

impl SessionWorkerSupervisor {
    pub fn new(max_restarts: u32) -> Self {
        Self {
            workers: BTreeMap::new(),
            max_restarts,
        }
    }

    pub fn spawn_or_attach(&mut self, session_id: &str, now_ms: u64) -> &WorkerEntry {
        let entry = self
            .workers
            .entry(session_id.to_string())
            .or_insert_with(|| WorkerEntry {
                session_id: session_id.to_string(),
                state: WorkerState::Running,
                restarts: 0,
                last_activity_ms: now_ms,
                generation: 1,
            });
        if entry.state == WorkerState::IdleHibernated {
            entry.state = WorkerState::Running;
            entry.generation += 1;
        }
        if entry.state != WorkerState::Crashed {
            entry.last_activity_ms = now_ms;
        }
        entry
    }

    pub fn record_crash(&mut self, session_id: &str) -> Result<WorkerState, &'static str> {
        let entry = self.workers.get_mut(session_id).ok_or("unknown_session")?;
        entry.state = WorkerState::Crashed;
        Ok(entry.state)
    }

    pub fn stop_session(&mut self, session_id: &str) -> Result<WorkerState, &'static str> {
        let entry = self.workers.get_mut(session_id).ok_or("unknown_session")?;
        entry.state = WorkerState::Stopped;
        Ok(entry.state)
    }

    pub fn retry_session(&mut self, session_id: &str, now_ms: u64) -> Result<&WorkerEntry, &'static str> {
        let entry = self.workers.get_mut(session_id).ok_or("unknown_session")?;
        if entry.state == WorkerState::Running {
            return Err("already_running");
        }
        if entry.restarts >= self.max_restarts {
            return Err("restart_limit_exceeded");
        }
        entry.restarts += 1;
        entry.state = WorkerState::Running;
        entry.generation += 1;
        entry.last_activity_ms = now_ms;
        Ok(entry)
    }

    pub fn hibernate_idle(&mut self, now_ms: u64, idle_timeout_ms: u64) -> Vec<String> {
        let mut hibernated = Vec::new();
        for (id, entry) in &mut self.workers {
            if entry.state == WorkerState::Running
                && now_ms.saturating_sub(entry.last_activity_ms) >= idle_timeout_ms
            {
                entry.state = WorkerState::IdleHibernated;
                hibernated.push(id.clone());
            }
        }
        hibernated
    }

    pub fn state_of(&self, session_id: &str) -> Option<WorkerState> {
        self.workers.get(session_id).map(|w| w.state)
    }
}

// ---- 4. Persistent Daemonized TerminalKeeper ----

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TerminalChunk {
    pub seq: u64,
    pub text: String,
}

const MAX_TERMINAL_CHUNK_BYTES: usize = 16_384;
const TERMINAL_REDACT_TAIL_BYTES: usize = 96;

#[derive(Debug)]
struct TerminalBuffer {
    place_id: String,
    next_seq: u64,
    max_chunks: usize,
    raw_tail: String,
    chunks: VecDeque<TerminalChunk>,
}

fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

fn tail_utf8_bytes(s: &str, max_bytes: usize) -> String {
    if s.len() <= max_bytes {
        return s.to_string();
    }
    let mut start = s.len() - max_bytes;
    while start < s.len() && !s.is_char_boundary(start) {
        start += 1;
    }
    s[start..].to_string()
}

#[derive(Debug, Default)]
pub struct TerminalKeeper {
    terminals: HashMap<String, TerminalBuffer>,
}

impl TerminalKeeper {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn open_terminal(&mut self, id: &str, place_id: &str, max_chunks: usize) {
        self.terminals
            .entry(id.to_string())
            .or_insert_with(|| TerminalBuffer {
                place_id: place_id.to_string(),
                next_seq: 1,
                max_chunks: max_chunks.max(1),
                raw_tail: String::new(),
                chunks: VecDeque::new(),
            });
    }

    pub fn append_output(&mut self, id: &str, raw_chunk: &str) -> Result<u64, &'static str> {
        let term = self.terminals.get_mut(id).ok_or("unknown_terminal")?;
        let was_truncated = raw_chunk.len() > MAX_TERMINAL_CHUNK_BYTES;
        let bounded = truncate_utf8_bytes(raw_chunk, MAX_TERMINAL_CHUNK_BYTES);
        let chunk_redacted = redact_text(bounded);
        let combined = format!("{}{}", term.raw_tail, bounded);
        let combined_redacted = redact_text(&combined);
        let seq = term.next_seq;
        term.next_seq += 1;

        let mut final_text = if combined_redacted != format!("{}{}", term.raw_tail, chunk_redacted) {
            if let Some(prev) = term.chunks.back_mut() {
                let tail_len = term.raw_tail.len();
                if prev.text.ends_with(&term.raw_tail) && prev.text.len() >= tail_len {
                    prev.text.truncate(prev.text.len() - tail_len);
                }
            }
            term.raw_tail.clear();
            combined_redacted
        } else {
            term.raw_tail = tail_utf8_bytes(&chunk_redacted, TERMINAL_REDACT_TAIL_BYTES);
            chunk_redacted
        };
        if was_truncated {
            final_text.push_str("\n[...truncated]");
        }

        if term.chunks.len() >= term.max_chunks {
            term.chunks.pop_front();
        }
        term.chunks.push_back(TerminalChunk {
            seq,
            text: final_text,
        });
        Ok(seq)
    }

    pub fn reconnect_since(&self, id: &str, last_seq: u64) -> Result<(String, Vec<TerminalChunk>), &'static str> {
        let term = self.terminals.get(id).ok_or("unknown_terminal")?;
        let missed: Vec<TerminalChunk> = term
            .chunks
            .iter()
            .filter(|c| c.seq > last_seq)
            .cloned()
            .collect();
        Ok((term.place_id.clone(), missed))
    }

    pub fn reconnect_authorized(
        &self,
        auth: &PlacesAuthority,
        principal: &Principal,
        id: &str,
        last_seq: u64,
        now_ms: u64,
    ) -> Result<(Vec<TerminalChunk>, bool), &'static str> {
        let term = self.terminals.get(id).ok_or("denied")?;
        auth.authorize_place(principal, &term.place_id, Tick::Read, now_ms)?;
        let gap_detected = term
            .chunks
            .front()
            .map(|c| c.seq > last_seq.saturating_add(1))
            .unwrap_or(false);
        let missed: Vec<TerminalChunk> = term
            .chunks
            .iter()
            .filter(|c| c.seq > last_seq)
            .cloned()
            .collect();
        Ok((missed, gap_detected))
    }
}

// ---- 4b. RuntimeProcessBridge (child output -> TerminalKeeper + crash receipts) ----

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkerCrashReceipt {
    pub session_id: String,
    pub terminal_id: String,
    pub exit_code: i32,
    pub generation: u64,
    pub restarts: u32,
    pub state: WorkerState,
    pub redacted_tail: String,
}

/// Binds SessionWorkerSupervisor and TerminalKeeper to child-process output chunks
/// (CREATE_NO_WINDOW on Windows, 16 KiB cap, cross-chunk secret redaction, crash receipts).
pub struct RuntimeProcessBridge {
    pub supervisor: SessionWorkerSupervisor,
    pub keeper: TerminalKeeper,
    receipts: Vec<WorkerCrashReceipt>,
}

impl Default for RuntimeProcessBridge {
    fn default() -> Self {
        Self::new(3)
    }
}

impl RuntimeProcessBridge {
    pub fn new(max_restarts: u32) -> Self {
        Self {
            supervisor: SessionWorkerSupervisor::new(max_restarts),
            keeper: TerminalKeeper::new(),
            receipts: Vec::new(),
        }
    }

    pub fn open_bound(
        &mut self,
        session_id: &str,
        terminal_id: &str,
        place_id: &str,
        max_chunks: usize,
        now_ms: u64,
    ) {
        self.supervisor.spawn_or_attach(session_id, now_ms);
        self.keeper.open_terminal(terminal_id, place_id, max_chunks);
    }

    pub fn ingest_chunk(
        &mut self,
        session_id: &str,
        terminal_id: &str,
        raw_chunk: &str,
        now_ms: u64,
    ) -> Result<u64, &'static str> {
        self.supervisor.spawn_or_attach(session_id, now_ms);
        self.keeper.append_output(terminal_id, raw_chunk)
    }

    pub fn record_exit(
        &mut self,
        session_id: &str,
        terminal_id: &str,
        exit_code: i32,
    ) -> Result<Option<WorkerCrashReceipt>, &'static str> {
        if exit_code == 0 {
            self.supervisor.stop_session(session_id)?;
            return Ok(None);
        }
        let state = self.supervisor.record_crash(session_id)?;
        let (generation, restarts) = self
            .supervisor
            .workers
            .get(session_id)
            .map(|w| (w.generation, w.restarts))
            .unwrap_or((1, 0));
        let redacted_tail = self
            .keeper
            .reconnect_since(terminal_id, 0)
            .map(|(_, chunks)| {
                let mut combined = String::new();
                for c in chunks.iter().rev().take(4).rev() {
                    combined.push_str(&c.text);
                }
                redact_text(&tail_utf8_bytes(&combined, 512))
            })
            .unwrap_or_default();
        let receipt = WorkerCrashReceipt {
            session_id: session_id.to_string(),
            terminal_id: terminal_id.to_string(),
            exit_code,
            generation,
            restarts,
            state,
            redacted_tail,
        };
        self.receipts.push(receipt.clone());
        Ok(Some(receipt))
    }

    pub fn receipts(&self) -> &[WorkerCrashReceipt] {
        &self.receipts
    }

    pub fn run_captured(
        &mut self,
        session_id: &str,
        terminal_id: &str,
        place_id: &str,
        program: &str,
        args: &[&str],
        now_ms: u64,
    ) -> Result<(i32, Option<WorkerCrashReceipt>), String> {
        self.open_bound(session_id, terminal_id, place_id, 128, now_ms);
        let mut cmd = Command::new(program);
        cmd.args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000);
        }
        let output = match cmd.output() {
            Ok(out) => out,
            Err(err) => {
                let msg = format!("spawn failed: {err}");
                let _ = self.ingest_chunk(session_id, terminal_id, &msg, now_ms);
                let rcpt = self
                    .record_exit(session_id, terminal_id, 127)
                    .map_err(|e| e.to_string())?;
                return Ok((127, rcpt));
            }
        };
        for stream_bytes in [&output.stdout, &output.stderr] {
            if stream_bytes.is_empty() {
                continue;
            }
            for slice in stream_bytes.chunks(MAX_TERMINAL_CHUNK_BYTES) {
                let text = String::from_utf8_lossy(slice);
                self.ingest_chunk(session_id, terminal_id, &text, now_ms)
                    .map_err(|e| e.to_string())?;
            }
        }
        let code = output.status.code().unwrap_or(1);
        let rcpt = self
            .record_exit(session_id, terminal_id, code)
            .map_err(|e| e.to_string())?;
        Ok((code, rcpt))
    }
}

// ---- 5. Transactional PluginApplyEngine ----

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApplyOutcome {
    pub committed: bool,
    pub active_generation: u64,
    pub restart_needed: bool,
    pub restart_needed_files: Vec<String>,
    pub rolled_back_from: Option<u64>,
    pub pinned_sessions: BTreeMap<String, u64>,
}

#[derive(Debug)]
pub struct PluginApplyEngine {
    active_generation: u64,
    generations: BTreeMap<u64, BTreeSet<String>>,
    pinned_sessions: BTreeMap<String, u64>,
}

impl PluginApplyEngine {
    pub fn new(initial_plugins: impl IntoIterator<Item = String>) -> Self {
        let mut generations = BTreeMap::new();
        generations.insert(1, initial_plugins.into_iter().collect());
        Self {
            active_generation: 1,
            generations,
            pinned_sessions: BTreeMap::new(),
        }
    }

    pub fn pin_session(&mut self, session_id: &str) -> u64 {
        let gen_id = self.active_generation;
        self.pinned_sessions.insert(session_id.to_string(), gen_id);
        gen_id
    }

    pub fn plugins_for_session(&self, session_id: &str) -> Option<&BTreeSet<String>> {
        let gen_id = self
            .pinned_sessions
            .get(session_id)
            .copied()
            .unwrap_or(self.active_generation);
        self.generations.get(&gen_id)
    }

    pub fn apply_generation(
        &mut self,
        next_gen_id: u64,
        plugins: impl IntoIterator<Item = String>,
        base_changed_files: Vec<String>,
        health_ok: bool,
    ) -> ApplyOutcome {
        if next_gen_id <= self.active_generation || self.generations.contains_key(&next_gen_id) {
            return ApplyOutcome {
                committed: false,
                active_generation: self.active_generation,
                restart_needed: false,
                restart_needed_files: Vec::new(),
                rolled_back_from: None,
                pinned_sessions: self.pinned_sessions.clone(),
            };
        }
        if !base_changed_files.is_empty() {
            return ApplyOutcome {
                committed: false,
                active_generation: self.active_generation,
                restart_needed: true,
                restart_needed_files: base_changed_files,
                rolled_back_from: None,
                pinned_sessions: self.pinned_sessions.clone(),
            };
        }
        if !health_ok {
            return ApplyOutcome {
                committed: false,
                active_generation: self.active_generation,
                restart_needed: false,
                restart_needed_files: Vec::new(),
                rolled_back_from: Some(next_gen_id),
                pinned_sessions: self.pinned_sessions.clone(),
            };
        }
        self.generations
            .insert(next_gen_id, plugins.into_iter().collect());
        self.active_generation = next_gen_id;
        ApplyOutcome {
            committed: true,
            active_generation: self.active_generation,
            restart_needed: false,
            restart_needed_files: Vec::new(),
            rolled_back_from: None,
            pinned_sessions: self.pinned_sessions.clone(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn codemode_filters_intermediates_redacts_and_propagates_taint() {
        let mut catalog = NamespaceCatalog::new();
        catalog.register_tool(ToolDescriptor {
            namespace: "library".to_string(),
            tool: "search".to_string(),
            description: "Search papers".to_string(),
            taint_rank: 3,
            input_schema: json!({"type": "object"}),
        });
        assert_eq!(catalog.api_namespace("secret", &["library".to_string()]), Err("denied"));
        assert_eq!(catalog.api_namespace("missing", &["library".to_string()]), Err("denied"));

        let broker = CodeModeBroker::new(catalog, CodeModeLimits::default());
        let steps = vec![
            CodeModeStep::Call {
                bind: "rows".to_string(),
                namespace: "library".to_string(),
                tool: "search".to_string(),
                args: json!({"q": "conformal"}),
            },
            CodeModeStep::FilterFieldEq {
                bind: "kept".to_string(),
                source: "rows".to_string(),
                field: "ok".to_string(),
                expected: json!(true),
            },
            CodeModeStep::PluckField {
                bind: "ids".to_string(),
                source: "kept".to_string(),
                field: "id".to_string(),
            },
            CodeModeStep::ReturnVar {
                source: "ids".to_string(),
            },
        ];
        let fake_key = ["sk", "-TEST1234567890abcdefghijklmnop"].join("");
        let out = broker
            .execute_plan(&steps, &["library".to_string()], 1, |_ns, _tool, _args| {
                Ok((
                    json!([
                        {"id": "p1", "ok": true, "blob": "x".repeat(200)},
                        {"id": "p2", "ok": false, "secret": fake_key}
                    ]),
                    2,
                ))
            })
            .expect("codemode ok");
        assert_eq!(out.returned_text, "[\"p1\"]");
        assert_eq!(out.final_taint_rank, 3);
        assert_eq!(out.call_count, 1);
        assert!(out.omitted_intermediate_bytes > 200);
        assert_eq!(out.receipts.len(), 1);
    }

    #[test]
    fn places_authority_enforces_no_oracle_elevation_ttl_and_kept_locks() {
        let mut auth = PlacesAuthority::new();
        auth.add_place(PlaceNode {
            id: "global".to_string(),
            parent_id: None,
            kind: PlaceKind::Global,
            private: false,
        });
        auth.add_place(PlaceNode {
            id: "proj".to_string(),
            parent_id: Some("global".to_string()),
            kind: PlaceKind::Project,
            private: false,
        });
        auth.add_place(PlaceNode {
            id: "sess".to_string(),
            parent_id: Some("proj".to_string()),
            kind: PlaceKind::Session,
            private: false,
        });
        let policy_id = derive_kept_thing_id("default", "policy", "r007");
        assert_eq!(policy_id, derive_kept_thing_id("default", "policy", "r007"));
        auth.put_thing(ThingRecord {
            id: policy_id.clone(),
            place_id: "global".to_string(),
            kind: "policy".to_string(),
            kept_layer: Some(KeptLayer::DevicePolicy),
        })
        .unwrap();
        assert_eq!(auth.remove_thing(&policy_id), Err("kept_stays"));

        let agent = Principal::SessionAgent {
            agent_id: "a1".to_string(),
            session_place_id: "sess".to_string(),
        };
        let proj_doc = "doc-proj";
        let sess_doc = "doc-sess";
        auth.put_thing(ThingRecord {
            id: proj_doc.to_string(),
            place_id: "proj".to_string(),
            kind: "doc".to_string(),
            kept_layer: None,
        })
        .unwrap();
        auth.put_thing(ThingRecord {
            id: sess_doc.to_string(),
            place_id: "sess".to_string(),
            kind: "doc".to_string(),
            kept_layer: None,
        })
        .unwrap();

        assert!(auth.authorize_thing(&agent, sess_doc, Tick::Write, 100).is_ok());
        assert_eq!(auth.authorize_thing(&agent, proj_doc, Tick::Write, 100), Err("denied"));
        assert_eq!(auth.authorize_thing(&agent, "does-not-exist", Tick::Write, 100), Err("denied"));

        auth.grant_elevation(ElevationGrant {
            id: "ev-1".to_string(),
            principal: agent.clone(),
            place_id: "proj".to_string(),
            rung: RoleRung::Admin,
            expires_at_ms: 500,
            revoked: false,
            receipt_id: "rcpt-1".to_string(),
        });
        assert!(auth.authorize_thing(&agent, proj_doc, Tick::Manage, 200).is_ok());
        assert_eq!(auth.authorize_thing(&agent, proj_doc, Tick::Manage, 500), Err("denied"));
        assert!(auth.take_back_elevation("ev-1"));
        assert_eq!(auth.authorize_thing(&agent, proj_doc, Tick::Manage, 200), Err("denied"));

        auth.deny("proj", agent.clone());
        assert_eq!(auth.authorize_thing(&agent, sess_doc, Tick::Read, 200), Err("denied"));

        // S-M2: Private leaf blocks ancestor grants/elevations at depth 0.
        auth.add_place(PlaceNode {
            id: "priv-sess".to_string(),
            parent_id: Some("proj".to_string()),
            kind: PlaceKind::Session,
            private: true,
        });
        auth.put_thing(ThingRecord {
            id: "doc-priv".to_string(),
            place_id: "priv-sess".to_string(),
            kind: "doc".to_string(),
            kept_layer: None,
        })
        .unwrap();
        let peer = Principal::User("u-peer".to_string());
        auth.set_role("global", peer.clone(), RoleRung::Editor);
        assert_eq!(auth.authorize_thing(&peer, "doc-priv", Tick::Read, 200), Err("denied"));

        // S-M3: Cycle rejection prevents hangs.
        assert_eq!(
            auth.try_add_place(PlaceNode {
                id: "global".to_string(),
                parent_id: Some("proj".to_string()),
                kind: PlaceKind::Global,
                private: false,
            }),
            Err("place_cycle")
        );

        // S-M4: DevicePolicy overwrite rejected even when incoming layer is DevicePolicy.
        assert_eq!(
            auth.put_thing(ThingRecord {
                id: policy_id,
                place_id: "proj".to_string(),
                kind: "policy".to_string(),
                kept_layer: Some(KeptLayer::DevicePolicy),
            }),
            Err("kept_stays")
        );
        assert_eq!(
            auth.set_role_as(&peer, "priv-sess", peer.clone(), RoleRung::Admin, 200),
            Err("denied")
        );
    }

    #[test]
    fn workers_terminals_and_plugin_apply_isolate_failures() {
        let mut sup = SessionWorkerSupervisor::new(1);
        sup.spawn_or_attach("s1", 10);
        sup.spawn_or_attach("s2", 10);
        assert_eq!(sup.retry_session("s2", 15).unwrap_err(), "already_running");
        assert_eq!(sup.record_crash("s1").unwrap(), WorkerState::Crashed);
        assert_eq!(sup.state_of("s2"), Some(WorkerState::Running));
        assert!(sup.retry_session("s1", 20).is_ok());
        assert_eq!(sup.record_crash("s1").unwrap(), WorkerState::Crashed);
        assert_eq!(sup.retry_session("s1", 30).unwrap_err(), "restart_limit_exceeded");
        assert_eq!(sup.hibernate_idle(1000, 500), vec!["s2"]);

        let mut keeper = TerminalKeeper::new();
        keeper.open_terminal("t1", "sess", 2);
        let secret_prefix = ["sk", "-ABCD"].join("");
        let secret_suffix = "EF1234567890abcd";
        let full_secret = format!("{secret_prefix}{secret_suffix}");
        keeper.append_output("t1", &format!("tok={secret_prefix}")).unwrap();
        keeper.append_output("t1", secret_suffix).unwrap();
        let (_place, missed) = keeper.reconnect_since("t1", 0).unwrap();
        assert_eq!(missed.len(), 2);
        let joined = format!("{}{}", missed[0].text, missed[1].text);
        assert!(!joined.contains(&full_secret));

        let mut auth = PlacesAuthority::new();
        auth.add_place(PlaceNode {
            id: "sess".to_string(),
            parent_id: None,
            kind: PlaceKind::Session,
            private: true,
        });
        let reader = Principal::User("viewer-a".to_string());
        assert_eq!(keeper.reconnect_authorized(&auth, &reader, "t1", 0, 100), Err("denied"));
        keeper.append_output("t1", "line-3").unwrap();
        let agent = Principal::SessionAgent {
            agent_id: "a1".to_string(),
            session_place_id: "sess".to_string(),
        };
        let (auth_chunks, gap) = keeper.reconnect_authorized(&auth, &agent, "t1", 0, 100).unwrap();
        assert!(gap);
        assert_eq!(auth_chunks.len(), 2);

        let mut apply = PluginApplyEngine::new(vec!["arc-core".to_string()]);
        let pinned = apply.pin_session("s1");
        let base_res = apply.apply_generation(2, vec!["arc-core".to_string()], vec!["native/arc-runtime/src/lib.rs".to_string()], true);
        assert!(!base_res.committed && base_res.restart_needed);
        let fail_res = apply.apply_generation(2, vec!["arc-core".to_string()], vec![], false);
        assert!(!fail_res.committed && fail_res.rolled_back_from == Some(2));
        let ok_res = apply.apply_generation(3, vec!["arc-core".to_string()], vec![], true);
        assert!(ok_res.committed && ok_res.active_generation == 3);
        let regressive = apply.apply_generation(2, vec!["evil".to_string()], vec![], true);
        assert!(!regressive.committed && regressive.active_generation == 3);
        assert_eq!(ok_res.pinned_sessions.get("s1"), Some(&pinned));
        assert!(apply.plugins_for_session("s1").unwrap().contains("arc-core"));
    }

    #[test]
    fn runtime_process_bridge_redacts_cross_chunk_and_emits_crash_receipt() {
        let mut bridge = RuntimeProcessBridge::new(2);
        bridge.open_bound("s-bridge", "t-bridge", "sess", 8, 100);
        let pfx = ["sk", "-BRDG"].join("");
        let sfx = "1234567890abcdef";
        let full = format!("{pfx}{sfx}");
        bridge.ingest_chunk("s-bridge", "t-bridge", &format!("k={pfx}"), 110).unwrap();
        bridge.ingest_chunk("s-bridge", "t-bridge", sfx, 120).unwrap();
        let rcpt = bridge
            .record_exit("s-bridge", "t-bridge", 42)
            .unwrap()
            .expect("non-zero exit emits crash receipt");
        assert_eq!(rcpt.session_id, "s-bridge");
        assert_eq!(rcpt.exit_code, 42);
        assert_eq!(rcpt.state, WorkerState::Crashed);
        assert!(!rcpt.redacted_tail.contains(&full));
        assert_eq!(bridge.receipts().len(), 1);

        let big = "a".repeat(MAX_TERMINAL_CHUNK_BYTES + 256);
        bridge.ingest_chunk("s-bridge", "t-bridge", &big, 130).unwrap();
        let (_, chunks) = bridge.keeper.reconnect_since("t-bridge", 0).unwrap();
        assert!(chunks.last().unwrap().text.ends_with("\n[...truncated]"));
    }
}
