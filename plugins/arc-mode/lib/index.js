/**
 * arc-mode 0.1.0 (2026-11-07)
 * Host half. While the mode is on, the written rules go into every system prompt of this app.
 * POST /api/arc-mode/state reads the mode, the installed list and the measured results, and a boolean "on" sets the mode.
 * The hooks and skills of Claude Code stay as they are: this plugin reads their list and never writes their settings.
 */
import { homes, promptText, serve } from './mode.js';
import { buildPolicyToolDefinitions } from '../../arc-core/lib/session-policy.js';

export const name = 'arc-mode';
export const version = '1.0.0';

const ALLOWED_LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

function isTrustedLoopbackRequest(request) {
  const hostHeader = request?.headers?.get?.('host') || '';
  if (hostHeader) {
    const hostOnly = hostHeader.startsWith('[')
      ? hostHeader.slice(0, hostHeader.indexOf(']') + 1).toLowerCase()
      : hostHeader.split(':')[0].trim().toLowerCase();
    if (!ALLOWED_LOCAL_HOSTS.has(hostOnly)) return false;
  }
  const origin = request?.headers?.get?.('origin') || '';
  if (!origin || origin === 'null' || origin.startsWith('file:') || origin.startsWith('app:')) return true;
  try {
    const parsed = new URL(origin);
    return ALLOWED_LOCAL_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function apply(ctx) {
  const h = homes();
  ctx.inject(['systemPrompt'], (c) => {
    if (!c?.systemPrompt) return;
    c.systemPrompt.variable('arc_mode_rules', () => promptText(h));
    c.systemPrompt.section({ name: 'arc-mode:rules', order: 9400, text: '{{arc_mode_rules}}' });
  });
  ctx.inject(['tools'], (c) => {
    const toolsSvc = c?.tools || c?.get?.('tools', true);
    if (!toolsSvc || typeof toolsSvc.register !== 'function') return;
    for (const def of buildPolicyToolDefinitions({ arcHome: h.arc })) {
      toolsSvc.register(def);
    }
  });
  ctx.inject(['connection'], (c) => {
    const register = c.get('connection')?.fetch?.register;
    if (typeof register !== 'function') return;
    c.effect(() => register.call(c.get('connection').fetch, {
      path: '/api/arc-mode/state', methods: ['POST'], requestBody: 'buffered',
      fetch: async (request) => {
        if (!isTrustedLoopbackRequest(request)) {
          return Response.json({ ok: false, error: 'forbidden_origin' }, { status: 403, headers: { 'cache-control': 'no-store' } });
        }
        try { return Response.json(await serve(request, h), { headers: { 'cache-control': 'no-store' } }); }
        catch (err) { return Response.json({ ok: false, error: String(err?.code ?? 'failed') }, { headers: { 'cache-control': 'no-store' } }); }
      },
    }), 'arc-mode: state route');
  });
}
