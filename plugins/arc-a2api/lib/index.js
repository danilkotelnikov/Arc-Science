// Cordis plugin entry for arc-a2api: starts the local Gemini App gateway inside Arc Harness.
import { startGateway } from './server.mjs';

export const name = 'arc-a2api';
export const version = '1.0.0';
export const inject = [];

let gateway;
export function apply(ctx, config = {}) {
  const port = Number(config.port) > 0 ? Number(config.port) : 3065;
  const host = config.host || '127.0.0.1';
  if (config.autoStart === false) return;
  startGateway({ port, host }).then((started) => {
    gateway = started;
    console.log(`[arc-a2api] listening on ${started.url}`);
  }).catch((error) => {
    // A port clash must not stop the host app; the CLI can run the same gateway separately.
    console.warn(`[arc-a2api] gateway did not start on ${host}:${port}: ${error.message}`);
  });
  if (typeof ctx?.on === 'function') ctx.on('dispose', () => { gateway?.stop?.(); });
}
