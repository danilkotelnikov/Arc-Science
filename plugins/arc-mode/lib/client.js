/**
 * arc-mode 0.2.0 (2026-11-10): the browser half. The Advanced section of Settings: the Arc Harness mode switch,
 * the list of what the mode contains, and the measured results. Data: POST api/arc-mode/state (lib/index.js).
 * Colours come from currentColor and the app's own surfaces, so the page follows the paper theme in light and dark.
 */
window.__ModuleLoader__.load({ id: 'arc-mode', factory: (require) => {
  const React = require('react');
  const h = React.createElement;
  const NS = 'arc-mode';
  const en = {
    nav: 'Advanced',
    'mode.label': 'Arc Harness mode',
    'contents.title': 'What the mode contains',
    'contents.count': '{hooks} hooks, {skills} skills, {rules} rules file',
    'group.rules': 'Written rules',
    'group.policy': 'Session system prompt generator',
    'group.routing': 'Direct tool routing policy',
    'group.artex': 'ARTEX platform',
    'group.security': 'Security tools and threat feeds',
    'group.hooks': 'Claude Code hooks',
    'group.skills': 'Claude Code skills',
    'scope.always': 'Always active across all models',
    'scope.follows': 'Follows this switch',
    'scope.fixed': 'Runs in Claude Code and is not changed here',
    'artex.on': 'Enabled by default (--artex)',
    'artex.off': 'Disabled by flag (--no-artex)',
    'artex.installed': 'V0.6.5 bundle inventory indexed',
    'artex.noinventory': 'V0.6.5 bundle not indexed yet',
    'pack.counts': '{installed} installed, {web} web sources, {missing} missing',
    missing: 'Missing',
    'hooks.unread': 'Could not read the hook list.',
    'rules.missing': 'The rules file is missing, so the switch adds nothing.',
    loading: 'Loading…',
    'error.load': 'Could not read the mode state.',
    'error.save': 'Could not save the switch.',
  };

  const MONO = '"Geist Mono", ui-monospace, SFMono-Regular, Consolas, monospace';
  const line = '1px solid color-mix(in srgb, currentColor 14%, transparent)';
  const muted = { opacity: 0.65 };
  const codeStyle = { display: 'inline-block', maxWidth: '100%', boxSizing: 'border-box', fontFamily: MONO, fontSize: '0.86em', padding: '1px 6px', borderRadius: 6, border: line, background: 'color-mix(in srgb, currentColor 7%, transparent)', overflowWrap: 'anywhere' };

  const Code = ({ children }) => h('code', { style: codeStyle }, children);
  const Head = ({ children }) => h('h3', { style: { fontSize: 13, fontWeight: 600, margin: 0 } }, children);
  const Note = ({ children }) => h('p', { style: { ...muted, fontSize: 12, margin: '2px 0 0' } }, children);

  function Switch({ on, busy, label, onChange }) {
    return h('button', {
      type: 'button', role: 'switch', 'aria-checked': on, 'aria-label': label, disabled: busy, onClick: () => onChange(!on),
      style: { color: 'inherit', width: 36, height: 20, padding: 2, border: 0, borderRadius: 10, cursor: busy ? 'wait' : 'pointer', flex: 'none', display: 'flex', justifyContent: on ? 'flex-end' : 'flex-start', background: on ? 'currentColor' : 'color-mix(in srgb, currentColor 20%, transparent)' },
    }, h('span', { style: { width: 16, height: 16, borderRadius: 8, background: 'var(--dsw-alias-bg-layer-1, Canvas)' } }));
  }

  function Group({ title, scope, children }) {
    return h('section', { 'aria-label': title, style: { padding: '10px 0', borderTop: line } },
      h('div', { style: { display: 'flex', gap: 8, alignItems: 'baseline', flexWrap: 'wrap' } }, h(Head, null, title), h('span', { style: { ...muted, fontSize: 12 } }, scope)),
      h('div', { style: { marginTop: 6 } }, children));
  }

  function Contents({ inv, t }) {
    const scoped = t('scope.fixed');
    const pack = inv.redteamPack;
    const artex = inv.artex;
    const routing = inv.routingPolicy;
    const sessionPol = inv.sessionPolicy;
    return h('details', { style: { border: line, borderRadius: 8, padding: '8px 12px' } },
      h('summary', { style: { cursor: 'pointer', fontWeight: 600 } }, t('contents.title'),
        h('span', { style: { ...muted, fontWeight: 400, marginLeft: 8, fontVariantNumeric: 'tabular-nums' } }, t('contents.count', { hooks: inv.hooks.length, skills: inv.skills.length, rules: inv.rules.installed ? 1 : 0 }))),
      h('div', { style: { marginTop: 8 } },
        h(Group, { title: t('group.rules'), scope: t('scope.follows') }, h(Code, null, inv.rules.file), inv.rules.installed ? null : h(Note, null, t('missing'))),
        sessionPol ? h(Group, { title: t('group.policy'), scope: t('scope.always') },
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' } },
            h(Code, null, sessionPol.dir),
            h(Code, null, sessionPol.tool),
            h(Code, null, sessionPol.cli),
            (sessionPol.modes || []).map((m) => h(Code, { key: m }, `mode:${m}`)))) : null,
        routing ? h(Group, { title: t('group.routing'), scope: t('scope.always') },
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' } },
            (routing.sources || []).map((u) => h(Code, { key: u }, u)),
            (routing.tools || []).map((tool) => h(Code, { key: tool }, tool)))) : null,
        artex ? h(Group, { title: t('group.artex'), scope: t('scope.follows') },
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' } },
            h(Code, null, artex.file),
            h(Code, null, `${artex.name || 'artex-platform'} ${artex.version || ''}`),
            artex.runtime ? h(Code, null, artex.runtime) : null,
            artex.llmBridge?.baseUrl ? h(Code, null, artex.llmBridge.baseUrl) : null,
            (artex.flags || []).map((fl) => h(Code, { key: fl }, fl)),
            h('span', { style: { ...muted, fontSize: 12 } }, artex.enabled ? t('artex.on') : t('artex.off'))),
          artex.installed ? h(Note, null, t('artex.installed')) : h(Note, null, t('artex.noinventory'))) : null,
        pack ? h(Group, { title: t('group.security'), scope: t('scope.follows') },
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' } },
            h(Code, null, pack.file),
            h(Code, null, pack.reference),
            h(Code, null, pack.iocFeed),
            pack.installed
              ? h('span', { style: { ...muted, fontSize: 12, fontVariantNumeric: 'tabular-nums' } }, t('pack.counts', pack.states))
              : h(Note, null, t('missing'))),
          pack.tools && pack.tools.length > 0
            ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', marginTop: 6 } },
              pack.tools.map((row) => h(Code, { key: row.id }, `${row.id}:${row.state}`)))
            : null) : null,
        h(Group, { title: t('group.hooks'), scope: scoped },
          inv.hooksRead ? null : h(Note, null, t('hooks.unread')),
          h('ul', { style: { margin: 0, padding: 0, listStyle: 'none', display: 'grid', gap: 6 } }, inv.hooks.map((k) => h('li', { key: k.name, style: { display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', padding: '2px 0' } },
            h(Code, null, k.name), h(Code, null, k.file), k.installed ? null : h('span', { style: { fontWeight: 600 } }, t('missing')),
            k.events.map((e) => h(Code, { key: e }, e)))))),
        h(Group, { title: t('group.skills'), scope: scoped },
          h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center', maxHeight: 220, overflowY: 'auto' } }, inv.skills.map((s) => h(Code, { key: s }, s))))));
  }

  /** The page. Pure: every value arrives in props. */
  function View({ data, error, busy, onToggle, t }) {
    return h('div', { style: { display: 'grid', gap: 20, maxWidth: 720, fontSize: 13, lineHeight: 1.45 } },
      h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 16 } },
        h('span', { style: { fontWeight: 600 } }, t('mode.label')),
        data ? h(Switch, { on: data.on, busy, label: t('mode.label'), onChange: onToggle }) : null),
      !data && !error ? h('p', { style: { ...muted, margin: 0 } }, t('loading')) : null,
      error ? h('p', { role: 'alert', style: { margin: 0, fontWeight: 600 } }, t(error)) : null,
      data && data.on && !data.inventory.rules.installed ? h('p', { role: 'alert', style: { margin: 0, fontWeight: 600 } }, t('rules.missing')) : null,
      data ? h(Contents, { inv: data.inventory, t }) : null);
  }

  function makeSection(t) {
    return function AdvancedSection() {
      const [data, setData] = React.useState(null);
      const [error, setError] = React.useState(null);
      const [busy, setBusy] = React.useState(false);
      const post = async (body, failure) => {
        setBusy(true);
        try {
          const r = await fetch('api/arc-mode/state', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
          const j = r.ok ? await r.json() : null;
          if (j && j.ok) { setData(j); setError(null); } else setError(failure);
        } catch { setError(failure); }
        setBusy(false);
      };
      React.useEffect(() => { post({}, 'error.load'); }, []);
      return h(View, { data, error, busy, t, onToggle: (on) => post({ on }, 'error.save') });
    };
  }

  function apply(ctx) {
    ctx.effect(() => ctx.locale.register(NS, { en, 'en-US': en }), 'arc-mode: dictionaries');
    const t = ctx.locale.bind(NS);
    const Section = makeSection(t);
    ctx.slots.inject('settings.section', () => ctx.slots.register({ name: 'settings.section', id: 'advanced', order: 20, label: () => t('nav'), locale: NS }, Section));
  }

  return { name: 'arc-mode', inject: ['slots', 'locale'], apply, View, Code, en };
} });
