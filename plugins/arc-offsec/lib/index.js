/**
 * arc-offsec Cordis plugin for Arc Harness.
 * Registers the integrated OffSec router tools over RedRoom, ArXloit, Strix, ARTEX V0.6.5 and Decepticon.
 */
import {
  ARTEX_DOMAIN_SKILLS,
  ARTEX_RELEASE,
  ARTEX_SKILLS,
  ARTEX_TOOLS,
} from '../../arc-core/lib/artex-policy.js';
import {
  ARTEX_INVENTORY_SCHEMA,
  buildArtexCampaignPlan,
  buildArtexDeployPlan,
  getArtexStatus,
  inspectArtexBundle,
  inventoryPathFor,
  probeArtexHealth,
  readStoredArtexInventory,
  registerArtexTools,
  runtimePathFor,
  searchArtexCapabilities,
} from './artex-stack.js';
import {
  OFFSEC_PLANES,
  OFFSEC_ROUTES,
  REPO_ROOT,
  buildStrixLaunch,
  checkOffsecPreflight,
  doorTokenInfo,
  getOffsecStatus,
  listOffsecSkills,
  matchOffsecRoutes,
  probeDecepticon,
  probeStrix,
  readCatalogStates,
  readLibraryManifest,
  registerOffsecTools,
  resolveArcHome,
  resolveDoorToken,
  scopeCovers,
  targetHost,
} from './offsec-stack.js';

export const name = 'arc-offsec';
export const version = '1.0.0';

export {
  ARTEX_DOMAIN_SKILLS,
  ARTEX_INVENTORY_SCHEMA,
  ARTEX_RELEASE,
  ARTEX_SKILLS,
  ARTEX_TOOLS,
  OFFSEC_PLANES,
  OFFSEC_ROUTES,
  REPO_ROOT,
  buildArtexCampaignPlan,
  buildArtexDeployPlan,
  buildStrixLaunch,
  checkOffsecPreflight,
  doorTokenInfo,
  getArtexStatus,
  getOffsecStatus,
  inspectArtexBundle,
  inventoryPathFor,
  listOffsecSkills,
  matchOffsecRoutes,
  probeArtexHealth,
  probeDecepticon,
  probeStrix,
  readCatalogStates,
  readLibraryManifest,
  readStoredArtexInventory,
  registerArtexTools,
  registerOffsecTools,
  resolveArcHome,
  resolveDoorToken,
  runtimePathFor,
  scopeCovers,
  searchArtexCapabilities,
  targetHost,
};

export function apply(ctx, config = {}) {
  const toolOpts = {
    arcHome: config.arcHome,
    host: config.host,
    port: config.port,
    fetchImpl: config.fetch,
    env: config.env,
    home: config.home,
    repoRoot: config.repoRoot,
    servicesFile: config.servicesFile,
    probeArtexHealth: config.probeArtexHealth,
    healthTimeoutMs: config.healthTimeoutMs,
  };
  if (typeof ctx?.inject === 'function') {
    ctx.inject(['tools'], (scope) => {
      registerOffsecTools(scope?.tools || scope?.get?.('tools', true), toolOpts);
    });
    return;
  }
  if (ctx?.tools) {
    registerOffsecTools(ctx.tools, toolOpts);
  }
}
