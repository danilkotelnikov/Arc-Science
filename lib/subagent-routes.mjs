/**
 * Collect every configured provider model from a Cordis profile and write
 * subagent allowedModels so the settings list matches the registry.
 * Cross-provider calls still use dynamicProviders; this list is the visible catalog.
 */

export function collectProfileModels(yaml) {
  const routes = [];
  const providerRe = /^      ([a-z0-9-]+):\n(?:        .*\n)*?        models:\n((?:          - id: .*\n(?:            .*\n)*)+)/gm;
  let match;
  while ((match = providerRe.exec(String(yaml || '')))) {
    const provider = match[1];
    const ids = [...match[2].matchAll(/- id: ([^\n]+)/g)].map((row) => row[1].trim()).filter(Boolean);
    for (const model of ids) routes.push({ provider, model });
  }
  return routes;
}

export function renderAllowedModels(routes) {
  return routes.map((row) => `      - provider: ${row.provider}\n        model: ${row.model}`).join('\n');
}

export function syncAllowedModels(yaml) {
  const routes = collectProfileModels(yaml);
  if (routes.length === 0) throw new Error('no configured provider models found for subagent routes');
  const allowedRe = /(    allowedModels:\n)([\s\S]*?)(\n- id: )/;
  if (!allowedRe.test(yaml)) throw new Error('allowedModels block not found');
  return {
    yaml: String(yaml).replace(allowedRe, (_, head, _old, tail) => `${head}${renderAllowedModels(routes)}${tail}`),
    routes,
  };
}
