/**
 * arc-redroom Cordis plugin for Arc Harness.
 * Exposes domain/risk classification, R007 hash/secret shielding, refusal detection,
 * and local loopback status route (/api/arc-redroom/status) for 127.0.0.1:7425.
 */
import { classify, domainOfModel } from './classify.mjs';
import { shield, redact as shieldRedact } from './shield.mjs';
import { detectRefusal, decide } from './refusal.mjs';
import { parseUsage, guardState, pickFamily } from './quota.mjs';

export const name = 'arc-redroom';
export const version = '0.8.0-alpha.1';

export {
  classify,
  domainOfModel,
  shield,
  shieldRedact,
  detectRefusal,
  decide,
  parseUsage,
  guardState,
  pickFamily,
};

export function apply(ctx, config = {}) {
  const host = typeof config.host === 'string' && config.host.trim() ? config.host.trim() : '127.0.0.1';
  const port = Number.isInteger(config.port) && config.port > 0 ? config.port : 7425;

  if (typeof ctx?.inject === 'function') {
    ctx.inject(['connection'], (c) => {
      const register = c.get?.('connection')?.fetch?.register;
      if (typeof register !== 'function') return;
      c.effect(() => register.call(c.get('connection').fetch, {
        path: '/api/arc-redroom/status',
        methods: ['GET'],
        fetch: async () => {
          try {
            const res = await fetch(`http://${host}:${port}/health`, { signal: AbortSignal.timeout(1500) });
            const body = await res.json();
            return Response.json({ ok: res.ok, host, port, door: body }, { headers: { 'cache-control': 'no-store' } });
          } catch {
            return Response.json({ ok: false, host, port, door: null }, { headers: { 'cache-control': 'no-store' } });
          }
        },
      }), 'arc-redroom: status route');
    });
  }
}
