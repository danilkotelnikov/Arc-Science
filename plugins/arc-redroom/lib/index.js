/**
 * arc-redroom Cordis plugin for Arc Harness.
 * Exposes domain/risk classification, R007 hash/secret shielding, refusal detection,
 * neutral archive quarantine and OffSec scope guards, self-contained 35-tool redteam/blue-team
 * workflow tools, cybersec.report/1 trust-boundary gate, and local loopback status route
 * (/api/arc-redroom/status) for 127.0.0.1:7425.
 */
import { classify, domainOfModel } from './classify.mjs';
import { shield, redact as shieldRedact } from './shield.mjs';
import { detectRefusal, decide } from './refusal.mjs';
import { parseUsage, guardState, pickFamily } from './quota.mjs';
import {
  auditArchiveStream,
  detectStuckLoop,
  evaluateOffsecGuard,
} from './offsec-guard.mjs';
import {
  ARTEX_RELEASE,
  resolveArtexPlatformEnabled,
  syncArtexPlatformDescriptor,
} from '../../arc-core/lib/artex-policy.js';
import {
  CISA_KEV_JSON_URL,
  CVE_NOW_JSON_URL,
  DARKWEBINFORMER_IOC_FEED_URL,
  DARKWEBINFORMER_RSS_URL,
  OFFSITE_DARK_REFERENCE_IDS,
  OFFSITE_DARK_REFERENCE_URL,
  OFFSITE_DARK_TOOLS,
  auditDependencyManifest,
  auditHostProxyAndHookIntegrity,
  auditHttpSecurityHeaders,
  buildDwiNonce,
  classifyAndShieldPrompt,
  crc16Ccitt,
  getRedroomWorkflowStatus,
  getRedteamCatalog,
  inspectBinarySecurityHeaders,
  inspectIpaBundleReadOnly,
  parseThreatRssXml,
  queryThreatIntelAndIocFeed,
  readArcModeOn,
  registerRedteamTools,
  resolveDwiApiConfig,
  runBlueTeamTriage,
  syncRedteamPackDescriptor,
  validateTrustBoundaryReport,
  validateWebFuzzSafetyConfig,
  verifyRedteamEvidenceLedger,
  verifyTlvCrc16Packet,
} from './redteam-stack.mjs';

export const name = 'arc-redroom';
export const version = '1.0.0';

export {
  ARTEX_RELEASE,
  CISA_KEV_JSON_URL,
  CVE_NOW_JSON_URL,
  DARKWEBINFORMER_IOC_FEED_URL,
  DARKWEBINFORMER_RSS_URL,
  OFFSITE_DARK_REFERENCE_IDS,
  OFFSITE_DARK_REFERENCE_URL,
  OFFSITE_DARK_TOOLS,
  auditArchiveStream,
  auditDependencyManifest,
  auditHostProxyAndHookIntegrity,
  auditHttpSecurityHeaders,
  buildDwiNonce,
  classify,
  classifyAndShieldPrompt,
  crc16Ccitt,
  decide,
  detectRefusal,
  detectStuckLoop,
  domainOfModel,
  evaluateOffsecGuard,
  getRedroomWorkflowStatus,
  getRedteamCatalog,
  guardState,
  inspectBinarySecurityHeaders,
  inspectIpaBundleReadOnly,
  parseThreatRssXml,
  parseUsage,
  pickFamily,
  queryThreatIntelAndIocFeed,
  readArcModeOn,
  registerRedteamTools,
  resolveArtexPlatformEnabled,
  resolveDwiApiConfig,
  runBlueTeamTriage,
  shield,
  shieldRedact,
  syncArtexPlatformDescriptor,
  syncRedteamPackDescriptor,
  validateTrustBoundaryReport,
  validateWebFuzzSafetyConfig,
  verifyRedteamEvidenceLedger,
  verifyTlvCrc16Packet,
};

export function apply(ctx, config = {}) {
  const host = typeof config.host === 'string' && config.host.trim() ? config.host.trim() : '127.0.0.1';
  const port = Number.isInteger(config.port) && config.port > 0 ? config.port : 7425;
  const toolOpts = { host, port, arcHome: config.arcHome, fetchImpl: config.fetch };

  if (typeof ctx?.inject === 'function') {
    ctx.inject(['tools'], (scope) => {
      registerRedteamTools(scope?.tools || scope?.get?.('tools', true), toolOpts);
    });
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
    return;
  }

  if (ctx?.tools) {
    registerRedteamTools(ctx.tools, toolOpts);
  }
}
