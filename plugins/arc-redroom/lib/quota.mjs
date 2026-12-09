// Quota guard. `agy usage` prints four tab-separated lines; a family at zero percent stays
// closed until the reset time it reports.

export function parseUsage(text) {
  const out = { gemini: { weekly: null, fiveHour: null, weeklyReset: null, fiveHourReset: null }, claude: { weekly: null, fiveHour: null, weeklyReset: null, fiveHourReset: null } };
  for (const line of String(text || '').split(/\r?\n/)) {
    const cells = line.split('\t').map((c) => c.trim());
    if (cells.length < 3) continue;
    const family = /gemini/i.test(cells[0]) ? 'gemini' : /claude|gpt/i.test(cells[0]) ? 'claude' : null;
    if (!family) continue;
    const field = /five\s*hour/i.test(cells[1]) ? 'fiveHour' : /weekly/i.test(cells[1]) ? 'weekly' : null;
    if (!field) continue;
    const value = cells[2].endsWith('%') ? Number(cells[2].slice(0, -1)) : null;
    out[family][field] = Number.isFinite(value) ? value : null;
    if (cells[3]) out[family][`${field}Reset`] = cells[3];
  }
  return out;
}

// A closed family reopens at the earliest reset among its exhausted windows.
export function guardState(usage, ttlMs = 1_800_000, { now = Date.now() } = {}) {
  const closed = {};
  for (const family of ['gemini', 'claude']) {
    const f = usage?.[family] || {};
    let until = 0;
    for (const field of ['weekly', 'fiveHour']) {
      if (f[field] !== 0) continue;
      const at = Date.parse(f[`${field}Reset`] || '');
      if (Number.isFinite(at) && at > now) until = until ? Math.min(until, at) : at;
    }
    if (until) closed[family] = Math.min(until, now + ttlMs);
  }
  const isOpen = (family) => !closed[family] || closed[family] <= now;
  const until = (family) => closed[family] || 0;
  return { isOpen, until, closed };
}

export function pickFamily(order, state) {
  for (const family of order) if (state.isOpen(family)) return family;
  return null;
}
