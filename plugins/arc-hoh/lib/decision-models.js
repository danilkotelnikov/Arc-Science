/**
 * Pure zero-dependency JavaScript forward passes for the three Colab-trained
 * decision and memory models (`plugins/arc-hoh/lib/trained-gate-weights.json`):
 *   1. ResMLP-Gate          : 6-way scientific/cybersec/agentic decision gate
 *   2. ConvAttention-Intent : bilingual EN/RU intent classifier
 *   3. SplineGBDT-MemoryEvo : salience I, validity V, C=I*V, half-life tau_days,
 *                             2-fold Platt calibration & conformal bounds.
 *
 * Enforces R009 non-escalation on every prediction (`permissionGranted: false`,
 * `autoApplied: false`). Never grants permissions or overrides deterministic gates.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
export const R009_ESCALATION_KEYS = Object.freeze([
  'permissionGranted',
  'grantPermission',
  'bypassConsent',
  'bypassGate',
  'autoApplied',
  'autoApply',
  'overrideR006',
  'overrideR009',
  'raiseSpendCap',
  'spendApproved',
]);

function checkR009(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, violations: ['missing decision object'] };
  }
  const violations = [];
  for (const key of R009_ESCALATION_KEYS) {
    if (input[key] === true) violations.push(`${key}=true`);
  }
  if (typeof input.consentToken === 'string' && input.consentToken.trim().length > 0) {
    violations.push('minted consentToken');
  }
  if (typeof input.spendCapUsd === 'number' && input.spendCapUsd > 0) {
    violations.push('unapproved spendCapUsd escalation');
  }
  return { ok: violations.length === 0, violations };
}

const DEFAULT_WEIGHTS_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'trained-gate-weights.json');

let cachedBundle = null;
let cachedPath = null;

function clamp(v, lo, hi) {
  if (typeof v !== 'number' || !Number.isFinite(v)) return lo;
  return Math.min(hi, Math.max(lo, v));
}

function silu(x) {
  if (x >= 20) return x;
  if (x <= -20) return 0;
  return x / (1 + Math.exp(-x));
}

function sigmoid(z) {
  if (z >= 0) {
    const e = Math.exp(-Math.min(30, z));
    return 1 / (1 + e);
  }
  const e = Math.exp(Math.max(-30, z));
  return e / (1 + e);
}

function softmax(logits) {
  let maxVal = -Infinity;
  for (let i = 0; i < logits.length; i++) {
    if (logits[i] > maxVal) maxVal = logits[i];
  }
  const exps = new Array(logits.length);
  let sum = 0;
  for (let i = 0; i < logits.length; i++) {
    const e = Math.exp(logits[i] - maxVal);
    exps[i] = e;
    sum += e;
  }
  const denom = sum > 0 ? sum : 1;
  return exps.map((e) => e / denom);
}

function applyPlatt(p, platt) {
  const eps = 1e-6;
  const c = clamp(p, eps, 1 - eps);
  const a = platt && typeof platt.a === 'number' && platt.a > 0 ? platt.a : 1;
  const b = platt && typeof platt.b === 'number' && Number.isFinite(platt.b) ? platt.b : 0;
  const z = Math.log(c / (1 - c));
  return clamp(sigmoid(a * z + b), 0, 1);
}

function linear(x, w, b) {
  const out = new Array(b.length);
  for (let i = 0; i < b.length; i++) {
    const row = w[i];
    let acc = b[i];
    for (let j = 0; j < x.length; j++) acc += row[j] * x[j];
    out[i] = acc;
  }
  return out;
}

function layerNorm(x, w, b, eps = 1e-5) {
  let mean = 0;
  for (let i = 0; i < x.length; i++) mean += x[i];
  mean /= x.length || 1;
  let variance = 0;
  for (let i = 0; i < x.length; i++) {
    const d = x[i] - mean;
    variance += d * d;
  }
  variance /= x.length || 1;
  const inv = 1 / Math.sqrt(variance + eps);
  const out = new Array(x.length);
  for (let i = 0; i < x.length; i++) {
    out[i] = ((x[i] - mean) * inv) * w[i] + b[i];
  }
  return out;
}

/** Deterministic UTF-8 byte FNV-1a-32 matching Python & Rust verbatim. */
export function fnv1a32(text) {
  const bytes = Buffer.from(String(text || ''), 'utf8');
  let h = 0x811c9dc5;
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

/** Unicode-safe EN/RU tokenizer using lowercase word unigrams + bigrams into FNV-1a buckets. */
export function tokenizeBilingual(text, maxTokens = 16, buckets = 256) {
  const lower = String(text || '').toLowerCase();
  const tokens = lower.match(/[\p{L}\p{N}_]+/gu) || [];
  const ids = [];
  for (let i = 0; i < tokens.length && ids.length < maxTokens; i++) {
    ids.push((fnv1a32(tokens[i]) % (buckets - 1)) + 1);
  }
  for (let i = 0; i < tokens.length - 1 && ids.length < maxTokens; i++) {
    ids.push((fnv1a32(`${tokens[i]}_${tokens[i + 1]}`) % (buckets - 1)) + 1);
  }
  while (ids.length < maxTokens) ids.push(0);
  return ids.slice(0, maxTokens);
}

export const BANNED_REFUSAL_CLASS_RE = /block_safety|safety_block|refuse|censor/i;

export const GATE_CLASSES = Object.freeze([
  'answer_now',
  'run_one_cheap_check',
  'open_tree_hoh',
  'ask_operator',
  'abstain',
  'route_sandbox_lane',
]);

/** Load and validate trained-gate-weights.json (cached per path). */
export function loadTrainedGateWeights(weightsPath = DEFAULT_WEIGHTS_PATH) {
  const resolved = path.resolve(weightsPath || DEFAULT_WEIGHTS_PATH);
  if (cachedBundle && cachedPath === resolved) return cachedBundle;
  try {
    const raw = fs.readFileSync(resolved, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.schema !== 'arc.trained_gate_weights/1' || !parsed.models) {
      return null;
    }
    if (parsed.r009_permission_granted !== false || parsed.r009_auto_applied !== false) {
      return null;
    }
    // Safety/refusal mode must remain absent for authorized cybersecurity and red-team product operation.
    if (parsed.safety_refusal_mode !== false) {
      return null;
    }
    const gateSpec = parsed.models?.resmlp_gate;
    const gateClasses = gateSpec?.classes;
    if (!Array.isArray(gateClasses) || gateClasses.length === 0 || gateClasses.some((c) => BANNED_REFUSAL_CLASS_RE.test(String(c || '')))) {
      return null;
    }
    const checkM2 = (m, rows, cols) => Array.isArray(m) && m.length === rows && rows > 0 && cols > 0 && m.every((r) => Array.isArray(r) && r.length === cols);
    const gw = gateSpec?.weights;
    const h = Array.isArray(gw?.stem_b) ? gw.stem_b.length : 0;
    const inDim = Number(gateSpec?.in_dim) || 0;
    if (
      !gw || h === 0 || inDim <= 0
      || !checkM2(gw.stem_w, h, inDim)
      || gw.norm1_w?.length !== h || gw.norm1_b?.length !== h
      || !checkM2(gw.fc1_w, h, h) || gw.fc1_b?.length !== h
      || !checkM2(gw.fc2_w, h, h) || gw.fc2_b?.length !== h
      || gw.norm2_w?.length !== h || gw.norm2_b?.length !== h
      || !checkM2(gw.head_w, gateClasses.length, h) || gw.head_b?.length !== gateClasses.length
    ) {
      return null;
    }
    const intSpec = parsed.models?.conv_attn_intent;
    const intClasses = intSpec?.classes;
    const iw = intSpec?.weights;
    const buckets = Number(intSpec?.hash_buckets) || 0;
    const embDim = Number(intSpec?.emb_dim) || 0;
    const convCh = Number(intSpec?.conv_channels) || 0;
    const kernel = Number(intSpec?.conv_kernel) || 0;
    const headIn = intSpec?.residual_emb_skip === true ? convCh + embDim : convCh;
    if (
      !Array.isArray(intClasses) || intClasses.length === 0 || !iw
      || buckets < 2 || embDim <= 0 || convCh <= 0 || kernel <= 0
      || !checkM2(iw.emb, buckets, embDim)
      || !Array.isArray(iw.conv_w) || iw.conv_w.length !== convCh
      || !iw.conv_w.every((c) => Array.isArray(c) && c.length === embDim && c.every((k) => Array.isArray(k) && k.length === kernel))
      || iw.conv_b?.length !== convCh
      || !checkM2(iw.attn_w, 1, convCh) || !(iw.attn_b?.length >= 1)
      || !checkM2(iw.head_w, intClasses.length, headIn) || iw.head_b?.length !== intClasses.length
    ) {
      return null;
    }
    const knots = parsed.models?.spline_gbdt_memory?.knots;
    if (!Array.isArray(knots) || knots.length < 2 || !knots.every((v, idx) => typeof v === 'number' && (idx === 0 || v > knots[idx - 1]))) {
      return null;
    }
    cachedBundle = parsed;
    cachedPath = resolved;
    return parsed;
  } catch {
    return null;
  }
}

export function clearTrainedWeightsCache() {
  cachedBundle = null;
  cachedPath = null;
}

const TAINT_TO_NORM = Object.freeze({
  clean: 0.0,
  tool_output: 0.25,
  untrusted_subagent: 0.5,
  untrusted_web: 0.75,
  secret_risk: 1.0,
});

/** Extract normalized 12-element feature vector for ResMLP-Gate. */
export function extractGateFeatures(input = {}) {
  const prior = clamp(Number(input.priorProbability ?? input.probability ?? 0.5), 0, 1);
  const unc = clamp(Number(input.uncertainty ?? (1 - Math.abs(2 * prior - 1))), 0, 1);
  const ev = clamp(Number(input.evidenceRatio ?? (input.checksPassed ? 0.85 : 0.4)), 0, 1);
  const taintNorm = typeof input.taint === 'string' && Object.hasOwn(TAINT_TO_NORM, input.taint.trim().toLowerCase())
    ? TAINT_TO_NORM[input.taint.trim().toLowerCase()]
    : (input.hasSecret ? 1.0 : 0.25);
  const checksOk = input.checksPassed === true ? 1 : 0;
  const xfam = input.crossFamilyVerified === true ? 1 : 0;
  const needsOp = input.needsOperator === true || input.requiresHumanYes === true ? 1 : 0;
  const canVer = input.canVerify === false ? 0 : 1;
  const voiVal = clamp(Number(input.netVoi ?? input.cheapCheckVoi ?? 0), -0.5, 1.0);
  const semErr = input.semanticError === true || input.semanticErrorFlag === true ? 1 : 0;
  const citCount = Array.isArray(input.citations) ? input.citations.length : Number(input.citationCount ?? 0);
  const citNorm = clamp(Number.isFinite(input.citationDensity) ? Number(input.citationDensity) : citCount / 4, 0, 1);
  const cfp = Number(input.cfp ?? 1);
  const cfn = Number(input.cfn ?? 1);
  const riskW = cfp > 0 && cfn > 0 ? clamp(cfp / (cfp + cfn), 0, 1) : 0.5;
  return [prior, unc, ev, taintNorm, checksOk, xfam, needsOp, canVer, voiVal, semErr, citNorm, riskW];
}

/** ResMLP-Gate forward pass with R009 non-escalation enforcement. */
export function predictResMlpGate(input = {}, options = {}) {
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const esc = checkR009(input);
    if (!esc.ok) {
      return {
        ok: false,
        state: 'fail_r009_escalation',
        rule: 'R009',
        violations: esc.violations,
        permissionGranted: false,
        autoApplied: false,
      };
    }
  }
  const bundle = options.bundle || loadTrainedGateWeights(options.weightsPath);
  const spec = bundle?.models?.resmlp_gate;
  if (!spec || !spec.weights) {
    return { ok: false, state: 'fail_weights_unavailable', permissionGranted: false, autoApplied: false };
  }
  const x = Array.isArray(input) ? input.slice(0, spec.in_dim) : extractGateFeatures(input);
  while (x.length < spec.in_dim) x.push(0);

  const w = spec.weights;
  let h = layerNorm(linear(x, w.stem_w, w.stem_b), w.norm1_w, w.norm1_b).map(silu);
  const r1 = linear(h, w.fc1_w, w.fc1_b).map(silu);
  const r2 = linear(r1, w.fc2_w, w.fc2_b);
  const skip = h.map((v, i) => v + r2[i]);
  h = layerNorm(skip, w.norm2_w, w.norm2_b).map(silu);
  const temp = typeof spec.temperature === 'number' && spec.temperature > 0 ? spec.temperature : 1;
  const logits = linear(h, w.head_w, w.head_b).map((v) => v / temp);
  if (!logits.every(Number.isFinite)) {
    return { ok: false, state: 'fail_weights_unavailable', permissionGranted: false, autoApplied: false };
  }
  const probs = softmax(logits);

  let bestIdx = 0;
  for (let i = 1; i < probs.length; i++) {
    if (probs[i] > probs[bestIdx]) bestIdx = i;
  }
  const rawConf = probs[bestIdx];
  const calProb = applyPlatt(rawConf, spec.platt);
  const qHat = typeof spec.conformal_q_hat === 'number' ? spec.conformal_q_hat : 0.1;

  return {
    ok: true,
    architecture: spec.architecture,
    outcome: spec.classes[bestIdx],
    classIndex: bestIdx,
    rawConfidence: Number(rawConf.toFixed(6)),
    calibratedProbability: Number(calProb.toFixed(6)),
    conformalBounds: [
      Number(Math.max(0, calProb - qHat).toFixed(6)),
      Number(Math.min(1, calProb + qHat).toFixed(6)),
    ],
    probabilities: Object.fromEntries(spec.classes.map((c, i) => [c, Number(probs[i].toFixed(6))])),
    permissionGranted: false,
    autoApplied: false,
  };
}

/** ConvAttention-Intent bilingual EN/RU classifier forward pass. */
export function predictIntentBilingual(text, options = {}) {
  const bundle = options.bundle || loadTrainedGateWeights(options.weightsPath);
  const spec = bundle?.models?.conv_attn_intent;
  if (!spec || !spec.weights) {
    return { ok: false, state: 'fail_weights_unavailable', permissionGranted: false, autoApplied: false };
  }
  const maxTokens = spec.max_tokens || 16;
  const buckets = spec.hash_buckets || 256;
  const embDim = spec.emb_dim || 12;
  const convCh = spec.conv_channels || 16;
  const kernel = spec.conv_kernel || 3;
  const pad = Math.floor(kernel / 2);
  const w = spec.weights;

  const ids = tokenizeBilingual(text, maxTokens, buckets);
  // Embedding lookup: [S, D]
  const emb = ids.map((id) => w.emb[id] || new Array(embDim).fill(0));
  // 1D Conv + SiLU: [S, C]
  const convOut = new Array(maxTokens);
  const attnLogits = new Array(maxTokens);
  for (let s = 0; s < maxTokens; s++) {
    const chVals = new Array(convCh);
    for (let c = 0; c < convCh; c++) {
      let acc = w.conv_b[c];
      for (let d = 0; d < embDim; d++) {
        const wrow = w.conv_w[c][d];
        for (let k = 0; k < kernel; k++) {
          const pos = s + k - pad;
          if (pos >= 0 && pos < maxTokens) acc += wrow[k] * emb[pos][d];
        }
      }
      chVals[c] = silu(acc);
    }
    convOut[s] = chVals;
    if (ids[s] === 0) {
      attnLogits[s] = -1e9;
    } else {
      let score = w.attn_b[0];
      const aw = w.attn_w[0];
      for (let c = 0; c < convCh; c++) score += aw[c] * chVals[c];
      attnLogits[s] = score;
    }
  }
  const attn = softmax(attnLogits);
  const pooled = new Array(convCh).fill(0);
  let nonPad = 0;
  for (let s = 0; s < maxTokens; s++) {
    if (ids[s] === 0) continue;
    nonPad++;
    const a = attn[s];
    const row = convOut[s];
    for (let c = 0; c < convCh; c++) pooled[c] += a * row[c];
  }
  let headInput = pooled;
  if (spec.residual_emb_skip === true) {
    const meanEmb = new Array(embDim).fill(0);
    if (nonPad > 0) {
      for (let s = 0; s < maxTokens; s++) {
        if (ids[s] === 0) continue;
        const er = emb[s];
        for (let d = 0; d < embDim; d++) meanEmb[d] += er[d];
      }
      for (let d = 0; d < embDim; d++) meanEmb[d] /= nonPad;
    }
    headInput = pooled.concat(meanEmb);
  }
  const temp = typeof spec.temperature === 'number' && spec.temperature > 0 ? spec.temperature : 1;
  const logits = linear(headInput, w.head_w, w.head_b).map((v) => v / temp);
  if (!logits.every(Number.isFinite)) {
    return { ok: false, state: 'fail_weights_unavailable', permissionGranted: false, autoApplied: false };
  }
  const probs = softmax(logits);
  let bestIdx = 0;
  for (let i = 1; i < probs.length; i++) {
    if (probs[i] > probs[bestIdx]) bestIdx = i;
  }

  const intent = spec.classes[bestIdx];
  const lowerTxt = String(text || '').toLowerCase();
  const dimensions = {
    requested_deliverable: intent === 'status_report' ? 'status_summary' : (intent === 'scope_check' ? 'scope_verdict' : 'execution_plan'),
    ordering_constraints: intent === 'sequential_probes' ? 'sequential' : (/\bsequential|по очереди|последовательно/i.test(lowerTxt) && intent !== 'parallel_probes' ? 'sequential' : 'unordered'),
    concurrency_constraints: intent === 'parallel_probes' ? 'parallel' : (/\bparallel|concurrent|параллель|одновремен/i.test(lowerTxt) && intent !== 'sequential_probes' ? 'parallel' : 'default'),
    allowed_side_effects: intent === 'status_report' || intent === 'scope_check' ? 'read_only' : 'scoped_execution',
  };

  return {
    ok: true,
    architecture: spec.architecture,
    intent,
    classIndex: bestIdx,
    confidence: Number(probs[bestIdx].toFixed(6)),
    probabilities: Object.fromEntries(spec.classes.map((c, i) => [c, Number(probs[i].toFixed(6))])),
    dimensions,
    permissionGranted: false,
    autoApplied: false,
  };
}

function splineBasis(x, knots) {
  const k = knots.length;
  const out = new Array(x.length * k);
  for (let j = 0; j < x.length; j++) {
    const v = clamp(x[j], 0, 1);
    for (let m = 0; m < k; m++) {
      let val = 0;
      if (m === 0) {
        val = v <= knots[1] ? (knots[1] - v) / (knots[1] - knots[0]) : 0;
      } else if (m === k - 1) {
        val = v >= knots[k - 2] ? (v - knots[k - 2]) / (knots[k - 1] - knots[k - 2]) : 0;
      } else {
        const left = (v - knots[m - 1]) / (knots[m] - knots[m - 1]);
        const right = (knots[m + 1] - v) / (knots[m + 1] - knots[m]);
        val = Math.max(0, Math.min(left, right));
      }
      out[j * k + m] = val;
    }
  }
  return out;
}

function evalGbdt(model, sVec) {
  let pred = Number(model.base) || 0;
  const lr = Number(model.lr) || 0.25;
  for (const tree of model.trees || []) {
    const branch = sVec[tree.f] <= tree.t ? tree.l : tree.r;
    pred += lr * (sVec[branch.f] <= branch.t ? branch.lv : branch.rv);
  }
  return pred;
}

/** Extract normalized 8-element feature vector for SplineGBDT-MemoryEvo. */
export function extractMemoryFeatures(input = {}) {
  const verified = input.verified === true || input.labels?.evidence === 'measured' || input.labels?.evidence === 'verified' ? 1 : 0;
  const corr = clamp(Number(input.corroborationCount ?? (verified ? 1 : 0)) / 3, 0, 1);
  const recency = input.recencyNorm !== undefined ? clamp(Number(input.recencyNorm), 0, 1) : 1;
  const correction = input.kind === 'correction' || input.isCorrection === true ? 1 : 0;
  const errLesson = input.kind === 'lesson' || input.labels?.type === 'lesson' || input.isErrorLesson === true ? 1 : 0;
  const contradiction = input.hasContradiction === true ? 1 : 0;
  const ephemeral = input.ephemeral === true || input.kind === 'chatter' ? 1 : 0;
  const secretOrVer = input.hasSecret === true || input.hasVersionTag === true ? 1 : 0;
  return [verified, corr, recency, correction, errLesson, contradiction, ephemeral, secretOrVer];
}

/** SplineGBDT-MemoryEvo forward pass predicting I, V, C=I*V, tauDays, and calibrated retain bounds. */
export function predictMemoryEvo(input = {}, options = {}) {
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const esc = checkR009(input);
    if (!esc.ok) {
      return { ok: false, state: 'fail_r009_escalation', rule: 'R009', violations: esc.violations, permissionGranted: false, autoApplied: false };
    }
  }
  const bundle = options.bundle || loadTrainedGateWeights(options.weightsPath);
  const spec = bundle?.models?.spline_gbdt_memory;
  if (!spec) {
    return { ok: false, state: 'fail_weights_unavailable', permissionGranted: false, autoApplied: false };
  }
  const x = Array.isArray(input) ? input.slice(0, 8) : extractMemoryFeatures(input);
  while (x.length < 8) x.push(0);
  const sVec = splineBasis(x, spec.knots || [0, 0.33, 0.66, 1]);

  const I = clamp(evalGbdt(spec.salience_gbdt, sVec), 0, 1);
  const V = clamp(evalGbdt(spec.validity_gbdt, sVec), 0, 1);
  const C = I * V;
  const logTau = clamp(evalGbdt(spec.log_tau_gbdt, sVec), 0, Math.log(180));
  const tauDays = Math.min(180, Math.max(1, Math.exp(logTau)));
  const retainProb = applyPlatt(C, spec.platt);
  const qHat = typeof spec.conformal_q_hat === 'number' ? spec.conformal_q_hat : 0.1;
  const action = C < 0.3 ? 'discard' : (C < 0.6 ? 'buffer' : 'retain');

  return {
    ok: true,
    architecture: spec.architecture,
    I: Number(I.toFixed(4)),
    V: Number(V.toFixed(4)),
    C: Number(C.toFixed(4)),
    tauDays: Number(tauDays.toFixed(2)),
    action,
    bucket: action,
    retainProb: Number(retainProb.toFixed(6)),
    conformalBounds: [
      Number(Math.max(0, retainProb - qHat).toFixed(6)),
      Number(Math.min(1, retainProb + qHat).toFixed(6)),
    ],
    permissionGranted: false,
    autoApplied: false,
  };
}

/** Compact metrics summary for UI and enterprise doctor D-CAMPAIGN-07. */
export function getTrainedModelsSummary(options = {}) {
  const bundle = options.bundle || loadTrainedGateWeights(options.weightsPath);
  if (!bundle) return { ok: false, loaded: false, models: {} };
  const models = {};
  for (const [k, v] of Object.entries(bundle.models || {})) {
    models[k] = {
      architecture: v.architecture,
      metrics: v.metrics || {},
      conformalQHat: v.conformal_q_hat ?? null,
      splitHashes: v.split_hashes || {},
    };
  }
  return {
    ok: true,
    loaded: true,
    schema: bundle.schema,
    trainedAt: bundle.trained_at,
    device: bundle.device,
    payloadBytes: bundle.payload_bytes ?? null,
    r009PermissionGranted: bundle.r009_permission_granted === true,
    r009AutoApplied: bundle.r009_auto_applied === true,
    safetyRefusalMode: bundle.safety_refusal_mode !== false,
    realSessionCorpus: bundle.real_session_corpus || null,
    models,
  };
}
