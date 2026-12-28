/**
 * Obscurify and multi-provider model catalog helpers.
 * Display labels keep the model name and the average of input and output price.
 * Parenthetical settings such as host, ZDR, tok/s, and score stay out of the list.
 */

export const FAMILY_ORDER = Object.freeze([
  'hinoki',
  'fortytwo',
  'orcacyber',
  'cyber',
  'glm',
  'deepseek',
  'qwen',
  'kimi',
  'minimax',
  'ergo',
  'abliteration',
  'gemma',
  'claude',
  'gpt',
  'gemini',
  'muse',
  'other',
]);

export const FAMILY_LABELS = Object.freeze({
  hinoki: 'Hinoki',
  fortytwo: 'Laser Blue',
  orcacyber: 'OrcaCyber',
  cyber: 'Cyber',
  glm: 'GLM',
  deepseek: 'DeepSeek',
  qwen: 'Qwen',
  kimi: 'Kimi',
  minimax: 'MiniMax',
  ergo: 'Ergo',
  abliteration: 'Abliteration',
  gemma: 'Gemma',
  claude: 'Claude',
  gpt: 'GPT',
  gemini: 'Gemini',
  muse: 'Muse',
  other: 'Other',
});

const FEATURED_ID = /uncensor|abliterat|cyber|orca|heretic|heabsy|apex|csf|large-flash|ergo|hinoki|laser/i;
const ROLEPLAY_SKIP = /aion|mythomax|cydonia|wicked|styletune|giftige|dark-thoughts|dolphin|venice/i;

export function stripProviderPrefix(modelId) {
  let s = String(modelId || '').trim().toLowerCase();
  if (!s) return '';
  if (s.startsWith('agy:')) s = s.slice(4);
  return s.replace(/^(boundless|obscurify|refuseless-ai|crow-llm|numes|coarena|cammut-router|openrouter|litellm|meta|antigravity|a2api|subq|fortytwo|hinoki|aq|astorias|lyber|tee)\//, '');
}

export function resolveCatalogFamily(modelId) {
  const raw = stripProviderPrefix(modelId);
  if (!raw) return 'other';
  if (/hinoki|\bho1\b/.test(raw)) return 'hinoki';
  if (/laser[-_]?blue|\blaser\b|fortytwo/.test(raw)) return 'fortytwo';
  if (/orcacyber/.test(raw)) return 'orcacyber';
  if (/cyber-v1|cyberheabsy|cybersecurity/.test(raw)) return 'cyber';
  if (/abliterat/.test(raw) && !/deepseek|kimi|qwen|glm|ergo/.test(raw)) return 'abliteration';
  if (/\bergo\b|ergo-1/.test(raw)) return 'ergo';
  if (/deepseek|large-flash|lossless-csf/.test(raw)) return 'deepseek';
  if (/\bglm\b|glm-5|glm-4|apex/.test(raw)) return 'glm';
  if (/kimi|k3\.1|k3-1/.test(raw)) return 'kimi';
  if (/minimax|m3\.1|m4/.test(raw)) return 'minimax';
  if (/qwen/.test(raw)) return 'qwen';
  if (/gemma/.test(raw)) return 'gemma';
  if (/gemini/.test(raw)) return 'gemini';
  if (/claude|sonnet|opus|haiku|fable/.test(raw)) return 'claude';
  if (/muse|wonder|spark|ember/.test(raw)) return 'muse';
  if (/gpt-|openai/.test(raw)) return 'gpt';
  return 'other';
}

export function familyLabel(family) {
  return FAMILY_LABELS[family] || FAMILY_LABELS.other;
}

/** Drop every parenthetical setting from a display name. */
export function stripSettingsParens(name) {
  return String(name || '')
    .replace(/\s*\((?![^)]*\bThinking\b)[^)]*\)/gi, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export function averagePricePerMillion(promptPerToken, completionPerToken) {
  const inn = Number(promptPerToken);
  const out = Number(completionPerToken);
  if (!Number.isFinite(inn) && !Number.isFinite(out)) return null;
  const a = Number.isFinite(inn) ? inn : 0;
  const b = Number.isFinite(out) ? out : a;
  return ((a + b) / 2) * 1e6;
}

export function formatAverage(average) {
  if (average === null || average === undefined || !Number.isFinite(Number(average))) return '';
  const n = Number(average);
  const digits = n >= 10 ? 2 : n >= 1 ? 2 : 3;
  return `$${n.toFixed(digits).replace(/0+$/, '').replace(/\.$/, '')}`;
}

export function formatModelLabel(name, average) {
  const clean = stripSettingsParens(name);
  const avg = formatAverage(average);
  if (!clean) return avg;
  return avg ? `${clean}, ${avg}` : clean;
}

export function isFeaturedUncensoredOrCyber(row) {
  const blob = `${row?.id || ''} ${row?.name || ''} ${(row?.categories || []).join(' ')}`;
  if (ROLEPLAY_SKIP.test(blob)) return false;
  if (row?.tools === false) return false;
  return FEATURED_ID.test(blob) || (Array.isArray(row?.categories) && row.categories.some((c) => /security|uncensor/i.test(String(c))));
}

export function catalogRowFromApi(raw) {
  const id = String(raw?.id || '').trim();
  if (!id) return null;
  const prompt = raw?.pricing?.prompt;
  const completion = raw?.pricing?.completion;
  const average = averagePricePerMillion(prompt, completion);
  const family = resolveCatalogFamily(id);
  const images = raw?.images === true;
  return {
    id,
    name: formatModelLabel(raw?.name || id, average),
    family,
    familyLabel: familyLabel(family),
    average,
    contextWindow: Number(raw?.context_length) > 0 ? Number(raw.context_length) : 131072,
    maxTokens: family === 'ergo' || family === 'kimi' ? 131072 : 65536,
    input: images ? ['text', 'image'] : ['text'],
    available: raw?.available !== false,
    tools: raw?.tools !== false,
  };
}

export function selectFeaturedCatalog(apiBody) {
  const rows = Array.isArray(apiBody?.data) ? apiBody.data : Array.isArray(apiBody?.models) ? apiBody.models : [];
  return rows
    .filter((raw) => raw && raw.available !== false && !ROLEPLAY_SKIP.test(`${raw.id || ''} ${raw.name || ''}`))
    .filter((raw) => isFeaturedUncensoredOrCyber(raw))
    .map(catalogRowFromApi)
    .filter(Boolean);
}

export function groupModelsByFamily(models) {
  const buckets = new Map();
  for (const model of models || []) {
    const family = model.family || resolveCatalogFamily(model.id);
    if (!buckets.has(family)) buckets.set(family, []);
    buckets.get(family).push(model);
  }
  return FAMILY_ORDER.filter((id) => buckets.has(id)).map((id) => ({
    id,
    label: familyLabel(id),
    models: buckets.get(id),
  }));
}

export function defaultEfforts(family) {
  if (family === 'glm') return { off: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' };
  if (family === 'deepseek' || family === 'kimi' || family === 'ergo' || family === 'orcacyber' || family === 'cyber' || family === 'hinoki' || family === 'fortytwo') {
    return { off: null, low: 'low', high: 'high', max: 'max' };
  }
  return { low: 'low', medium: 'medium', high: 'high', max: 'max' };
}

export function renderProfileModelYaml(row) {
  const efforts = defaultEfforts(row.family);
  const lines = [
    `          - id: ${row.id}`,
    `            name: ${row.name}`,
    `            contextWindow: ${row.contextWindow}`,
    `            maxTokens: ${row.maxTokens}`,
    '            input:',
    ...row.input.map((item) => `              - ${item}`),
    '            reasoningEfforts:',
    ...Object.entries(efforts).map(([k, v]) => (v === null ? `              ${k}: null` : `              ${k}: ${v}`)),
  ];
  return lines.join('\n');
}
