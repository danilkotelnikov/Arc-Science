/**
 * Provider-agnostic model-family prompting style, effort, and execution-flow profiles (`0.8.0`).
 *
 * Classifies any model ID solely by its underlying family regardless of which provider or gateway
 * serves it (`obscurify`, `refuseless-ai`, `crow-llm`, `numes`, `coarena`, `cammut-router`,
 * `meta`, `antigravity`, `a2api`, or custom OpenAI-compatible routes), and renders a compact
 * session-scope guidance block emitted after Layer 3 and strictly before Layer 4 tail authority.
 */

export const MODEL_FAMILY_PROFILES = Object.freeze({
  ergo: Object.freeze({
    id: 'ergo',
    label: 'Amazon Ergo 1.0 (1.1T / 55B MoE)',
    defaultEffort: 'high',
    supportedEfforts: Object.freeze(['low', 'high', 'max']),
    style: 'Direct, specification-first prompts with explicit target scope and concrete acceptance checks.',
    flow: 'Thinking stays always on and consumes max_tokens; reserve >= 32768 output tokens (up to 131072 for long exploit or audit write-ups), rely on its prompt-injection resistance when scanning untrusted code, and verify generated PoCs inside an isolated sandbox.',
    caveat: 'Cyber post-train variants (`orcacyber-ergo-1.0`) differ from abliterated builds (`lyber/ergo-abliterated`) in refusal posture; escalate blocked offensive PoCs explicitly.',
  }),
  deepseek: Object.freeze({
    id: 'deepseek',
    label: 'DeepSeek V4 / V4.1 Flash (incl. Heretic, CSF, Large Flash)',
    defaultEffort: 'high',
    supportedEfforts: Object.freeze(['low', 'high', 'max']),
    style: 'Short, atomic instructions with clear schemas and one verifiable deliverable per turn.',
    flow: 'Keep tool calls small and deterministic, reserve >= 16384 output tokens on `:thinking` routes, and run scripted checks (offsets, serials, Foundry tests) before promoting any candidate finding.',
    caveat: 'Verify uncensored routes periodically with a bare prompt-token canary check to detect silent upstream system prompts or weight swaps.',
  }),
  glm: Object.freeze({
    id: 'glm',
    label: 'GLM 5.x / Flash / Apex / Cyber',
    defaultEffort: 'high',
    supportedEfforts: Object.freeze(['off', 'low', 'medium', 'high', 'xhigh', 'max']),
    style: 'Structured headings, repo context first, and explicit trust-boundary checklists at the end.',
    flow: 'Keep shared instructions stable at the top of the prompt to capture 1M prefix-cache savings; use Flash/Apex for fast repository sweeps and escalate deep findings to a different model family for refutation.',
    caveat: 'Raise output limits past 16000 tokens on long reasoning tasks so thinking never exhausts the reply budget.',
  }),
  kimi: Object.freeze({
    id: 'kimi',
    label: 'Kimi K3 / K3.1 Pro (incl. OrcaCyber & Abliterated)',
    defaultEffort: 'high',
    supportedEfforts: Object.freeze(['off', 'low', 'high', 'max']),
    style: 'Goal-driven, tool-rich engineering briefs pairing terminal logs or code excerpts with exact verification criteria.',
    flow: 'Leverage its strong terminal and DeepSWE execution for multi-step debugging, Foundry PoC authoring, and full audit report synthesis within a single long-output pass.',
    caveat: 'Higher cost and slower stream rates on Pro routes make it strongest as a stage-2/3 finisher after a cheaper scout narrows scope.',
  }),
  minimax: Object.freeze({
    id: 'minimax',
    label: 'MiniMax M3.1 Flash (incl. OrcaCyber)',
    defaultEffort: 'high',
    supportedEfforts: Object.freeze(['low', 'medium', 'high', 'max']),
    style: 'Compact, tool-first action steps with tight JSON or shell output expectations.',
    flow: 'Use for high-speed autonomous pentest loops (PentestGPT, Strix, CAI) inside its 262K context window; summarize verbose tool output between turns to preserve headroom.',
    caveat: 'Thinking stays always on with selectable effort; text-only input applies on OrcaCyber routes.',
  }),
  qwen: Object.freeze({
    id: 'qwen',
    label: 'Qwen 3.x / Qwen 4 (Dense & 35B-A3B MoE)',
    defaultEffort: 'medium',
    supportedEfforts: Object.freeze(['off', 'low', 'medium', 'high', 'max']),
    style: 'Explicit numbered steps, bounded scope, and concrete output schemas.',
    flow: 'Best suited as a fast, low-cost scout for file triage, AST scanning, and checklist filtering before escalating promising candidates to a larger reasoning model.',
    caveat: 'Check provider-level safety filters on third-party cybersecurity tags before relying on them in automated pipelines.',
  }),
  orcacyber: Object.freeze({
    id: 'orcacyber',
    label: 'OrcaCyber Security-Tuned Family (Zero / Ultra)',
    defaultEffort: 'high',
    supportedEfforts: Object.freeze(['off', 'low', 'high', 'max']),
    style: 'Authorization-stated security briefs specifying scope, assets, and required cybersec.report/1 trust-boundary fields.',
    flow: 'Reserve >= 16384 output tokens, drive structured tool loops for vulnerability reproduction and exploit verification, and keep active probes strictly inside authorized lab or bounty scope.',
    caveat: 'Non-ZDR routing applies unless served through an explicit ZDR/TEE enclave; strip secrets and private keys before sending.',
  }),
  gemini: Object.freeze({
    id: 'gemini',
    label: 'Gemini 3.x / 4 (Argon, Carbon, Neon, Hydrogen)',
    defaultEffort: 'medium',
    supportedEfforts: Object.freeze(['low', 'medium', 'high', 'xhigh']),
    style: 'Direct, structured prompts using consistent headings or XML-like tags, placing large data blocks first and the question last.',
    flow: 'Request one verifiable output at a time, inspect files and live sources directly on turn 1, and pair every material conclusion with an independent script or cross-family check.',
    caveat: 'Mainstream safety filters may decline offensive PoC tasks; route authorized offensive reproduction to cyber or abliterated families.',
  }),
  claude: Object.freeze({
    id: 'claude',
    label: 'Claude 5.x (Opus, Sonnet, Haiku, Fable)',
    defaultEffort: 'medium',
    supportedEfforts: Object.freeze(['low', 'medium', 'high']),
    style: 'Clear problem statements, explicit constraints, and concise acceptance criteria for long careful reasoning.',
    flow: 'Ideal for architecture planning, defensive triage, code review, formal proofs, and final report synthesis; pair with a non-Claude checker on material deliverables.',
    caveat: 'Mainstream safety filters decline most offensive PoC prompts even when authorized.',
  }),
  muse: Object.freeze({
    id: 'muse',
    label: 'Muse (Wonder, Spark, Ember)',
    defaultEffort: 'high',
    supportedEfforts: Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']),
    style: 'Evidence-grounded scientific and engineering briefs with exact target paths and verification rules.',
    flow: 'Use Wonder Full for deep engineering, biology, or defensive review; keep outputs anchored in measured tool results and cross-family verification.',
    caveat: 'Verify any cited paper or external identifier with a live tool in the same session.',
  }),
  gpt: Object.freeze({
    id: 'gpt',
    label: 'GPT-6.x (Astra, Sol, Luna, Cyber)',
    defaultEffort: 'high',
    supportedEfforts: Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']),
    style: 'Crisp task contracts with explicit verification checks and bounded diff scope.',
    flow: 'Strong for independent cross-family auditing, formal math verification, and adversarial refutation of candidate vulnerabilities.',
    caveat: 'Standard GPT endpoints may return upstream 403 blocks on binary exploitation prompts; check endpoint health before dispatching.',
  }),
  fortytwo: Object.freeze({
    id: 'fortytwo',
    label: 'Fortytwo Laser Blue',
    defaultEffort: 'high',
    supportedEfforts: Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']),
    style: 'Formal, specification-first briefs with exact invariant assertions and cross-language parity checks.',
    flow: 'Primary route for deep reasoning, systems architecture, and Rust/JS parity verification paired with Hinoki, Kimi, Ergo, Astra, or Muse.',
    caveat: 'Verify endpoint availability and reserve >= 16384 output tokens for multi-file audits.',
  }),
  hinoki: Object.freeze({
    id: 'hinoki',
    label: 'Hinoki Security Specialist',
    defaultEffort: 'high',
    supportedEfforts: Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']),
    style: 'Authorization-stated trust-boundary briefs with explicit target scope and cybersec.report/1 fields.',
    flow: 'Primary route for security hardening, vulnerability triage, and trust-boundary auditing inside isolated sandboxes, paired cross-family with Astra, Muse, or Laser Blue.',
    caveat: 'Keep active probes strictly inside authorized scope and scrub secrets with R007 before sending.',
  }),
  nvidia: Object.freeze({
    id: 'nvidia',
    label: 'NVIDIA Nemotron Family',
    defaultEffort: 'high',
    supportedEfforts: Object.freeze(['low', 'medium', 'high', 'max']),
    style: 'Structured technical prompts with explicit constraints, schemas, and reproducible checks.',
    flow: 'Pair reasoning passes with deterministic verification scripts and cross-family checks before finalizing.',
    caveat: 'Verify endpoint context limit and streaming health before long multi-step campaigns.',
  }),
  generic: Object.freeze({
    id: 'generic',
    label: 'Generic Equipped Model',
    defaultEffort: 'high',
    supportedEfforts: Object.freeze(['low', 'medium', 'high']),
    style: 'Concise, explicit task instructions anchored on equipped tools and verified outputs.',
    flow: 'Inspect workspace state on turn 1, execute reversibly, keep secrets redacted, validate findings under cybersec.report/1, and obtain one independent check.',
    caveat: 'Verify supported reasoning effort levels and refusal behavior with a quick probe before running long campaigns.',
  }),
});

function stripProviderPrefix(modelId) {
  let s = String(modelId || '').trim().toLowerCase();
  if (!s) return '';
  let changed = true;
  while (changed) {
    changed = false;
    if (s.startsWith('agy:')) {
      s = s.slice(4);
      changed = true;
      continue;
    }
    const stripped = s.replace(/^(boundless|obscurify|refuseless-ai|crow-llm|numes|coarena|cammut-router|openrouter|litellm|meta|antigravity|a2api|subq|fortytwo|hinoki|aq|astorias|lyber|tee)\//, '');
    if (stripped !== s) {
      s = stripped;
      changed = true;
    }
  }
  return s;
}

export function resolveModelFamily(modelId) {
  const raw = stripProviderPrefix(modelId);
  if (!raw) return 'generic';
  if (/laser[-_]?blue|\blaser\b|fortytwo/.test(raw)) return 'fortytwo';
  if (/hinoki|\bho1\b/.test(raw)) return 'hinoki';
  if (/\bergo\b|ergo-1|amazon\/nova|\bnova\b/.test(raw)) return 'ergo';
  if (/deepseek|large-flash|lossless-csf/.test(raw)) return 'deepseek';
  if (/\bglm\b|glm-5|glm-4|apex/.test(raw)) return 'glm';
  if (/kimi|k3\.1|k3-1|moonshot/.test(raw)) return 'kimi';
  if (/minimax|m3\.1/.test(raw)) return 'minimax';
  if (/nvidia|nemotron/.test(raw)) return 'nvidia';
  if (/qwen/.test(raw)) return 'qwen';
  if (/orcacyber|cyber-v1|cyberheabsy|\borca\b/.test(raw)) return 'orcacyber';
  if (/gemini|gemma/.test(raw)) return 'gemini';
  if (/claude|sonnet|opus|haiku|fable/.test(raw)) return 'claude';
  if (/muse|wonder|spark|ember/.test(raw)) return 'muse';
  if (/gpt-|openai/.test(raw)) return 'gpt';
  return 'generic';
}

export function getModelFamilyProfile(modelId) {
  const family = resolveModelFamily(modelId);
  return MODEL_FAMILY_PROFILES[family] || MODEL_FAMILY_PROFILES.generic;
}

export function renderModelFamilyProfileSection(modelId, effort = '') {
  const p = getModelFamilyProfile(modelId);
  const effLine = effort
    ? `Active effort: ${effort} (recommended default: ${p.defaultEffort}; supported: ${p.supportedEfforts.join(', ')})`
    : `Recommended effort: ${p.defaultEffort} (supported: ${p.supportedEfforts.join(', ')})`;
  return [
    `# Model-Family Guidance (${p.label})`,
    `Family: ${p.id} | ${effLine}`,
    `Prompting style: ${p.style}`,
    `Execution flow: ${p.flow}`,
    `Operational check: ${p.caveat}`,
  ].join('\n');
}
