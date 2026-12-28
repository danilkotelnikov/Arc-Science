/**
 * Cookie-free channel-bound Roam Relay controller for Arc Harness Wizard (28.XII.2026).
 *
 * Implements Pi Roam's host-authoritative access model without ambient cookies:
 * - Rule 1: versioned access snapshot with durable acknowledgement/retry state
 * - Rule 2: bearer tokens bound strictly to the authenticated channel principal
 * - GET-safe path-carried invite links (preview never consumes uses; POST redeems)
 * - Default-private scoped port forwards rejecting reserved control ports (7423, 7424, 7430)
 */
import crypto from 'node:crypto';

export const RESERVED_CONTROL_PORTS = Object.freeze(new Set([7423, 7424, 7430]));

function safeEqual(a, b) {
  const ab = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (ab.length === 0 || ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

const ALLOWED_PRINCIPAL_KINDS = Object.freeze(new Set(['user', 'admission']));

function sha256Hex(value) {
  return crypto.createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');
}

function principalKey(kind, id) {
  return JSON.stringify([String(kind || 'user'), String(id || '')]);
}

export function createRoamRelayController({ publicBase = null, now = () => Date.now() } = {}) {
  let revision = 0;
  let ackedRevision = 0;
  const users = new Set();
  const admissions = new Set();
  const tokens = new Map();
  const invites = new Map();
  const forwards = new Map();

  function issueChannelToken({
    principalKind = 'user',
    principalId,
    workspaceId = 'default',
    role = 'participant',
    ttlMs = 3_600_000,
  } = {}) {
    if (!ALLOWED_PRINCIPAL_KINDS.has(principalKind)) throw new Error('invalid_principal_kind');
    if (!principalId || typeof principalId !== 'string') throw new Error('principalId is required');
    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = sha256Hex(token);
    const expiresAtMs = now() + Math.max(1000, Number(ttlMs) || 3_600_000);
    if (principalKind === 'user') {
      users.add(principalId);
      revision += 1;
    } else if (principalKind === 'admission') {
      admissions.add(principalId);
      revision += 1;
    }
    tokens.set(tokenHash, {
      principalKind,
      principalId,
      workspaceId: String(workspaceId || 'default'),
      role: String(role || 'participant'),
      key: principalKey(principalKind, principalId),
      expiresAtMs,
    });
    return { token, principalKind, principalId, workspaceId: String(workspaceId || 'default'), role: String(role || 'participant'), expiresAtMs };
  }

  function verifyChannelRequest({ token, channelPrincipalKind, channelPrincipalId, workspaceId = null } = {}) {
    if (!token || typeof token !== 'string') return false;
    const tokenHash = sha256Hex(token);
    const entry = tokens.get(tokenHash);
    if (!entry) return false;
    if (now() >= entry.expiresAtMs) {
      tokens.delete(tokenHash);
      return false;
    }
    if (entry.principalKind !== channelPrincipalKind || entry.principalId !== channelPrincipalId) return false;
    if (workspaceId !== null && workspaceId !== undefined && entry.workspaceId !== String(workspaceId)) return false;
    if (entry.principalKind === 'user' && !users.has(entry.principalId)) return false;
    if (entry.principalKind === 'admission' && !admissions.has(entry.principalId)) return false;
    return true;
  }

  function revokePrincipal({ principalKind = 'user', principalId } = {}) {
    const target = principalKey(principalKind, principalId);
    for (const [tok, entry] of tokens.entries()) {
      if (entry.key === target) tokens.delete(tok);
    }
    if (principalKind === 'user') users.delete(principalId);
    if (principalKind === 'admission') admissions.delete(principalId);
    revision += 1;
    return getAccessSnapshot();
  }

  function getAccessSnapshot() {
    return {
      revision,
      ackedRevision,
      needsRetry: ackedRevision < revision,
      users: [...users].sort(),
      admissions: [...admissions].sort(),
    };
  }

  function acknowledgeSnapshot(rev) {
    const n = Number(rev);
    if (Number.isInteger(n) && n <= revision && n > ackedRevision) ackedRevision = n;
    return getAccessSnapshot();
  }

  function createInvite({ workspaceId = 'default', role = 'participant', maxUses = 1, ttlMs = 86_400_000 } = {}) {
    const id = crypto.randomBytes(8).toString('hex');
    const secret = crypto.randomBytes(24).toString('hex');
    const expiresAtMs = now() + Math.max(60_000, Number(ttlMs) || 86_400_000);
    const uses = Math.max(1, Math.min(1000, Number(maxUses) || 1));
    invites.set(id, {
      id,
      secret,
      workspaceId: String(workspaceId),
      role: String(role),
      remainingUses: uses,
      expiresAtMs,
      revoked: false,
    });
    const relPath = `/_arc-roam/invite/${id}.${secret}`;
    const base = publicBase ? String(publicBase).replace(/\/+$/, '') : '';
    return {
      id,
      path: relPath,
      url: base ? `${base}${relPath}` : relPath,
      loopbackOnly: !base,
      expiresAtMs,
      remainingUses: uses,
    };
  }

  function parseInvite(pathToken) {
    const raw = String(pathToken || '');
    const dot = raw.indexOf('.');
    if (dot <= 0) return null;
    const id = raw.slice(0, dot);
    const secret = raw.slice(dot + 1);
    const inv = invites.get(id);
    if (!inv || inv.revoked || inv.remainingUses <= 0 || now() >= inv.expiresAtMs) return null;
    if (!safeEqual(inv.secret, secret)) return null;
    return inv;
  }

  function previewInvite(pathToken) {
    const inv = parseInvite(pathToken);
    if (!inv) return { ok: false, code: 'invalid_invite' };
    return {
      ok: true,
      id: inv.id,
      workspaceId: inv.workspaceId,
      role: inv.role,
      remainingUses: inv.remainingUses,
      expiresAtMs: inv.expiresAtMs,
    };
  }

  function redeemInvite(pathToken, { principalKind = 'admission', principalId } = {}) {
    const inv = parseInvite(pathToken);
    if (!inv) return { ok: false, code: 'invalid_invite' };
    if (!ALLOWED_PRINCIPAL_KINDS.has(principalKind)) return { ok: false, code: 'invalid_principal_kind' };
    const pid = principalId || `adm_${crypto.randomBytes(6).toString('hex')}`;
    inv.remainingUses -= 1;
    const issued = issueChannelToken({
      principalKind,
      principalId: pid,
      workspaceId: inv.workspaceId,
      role: inv.role,
    });
    return {
      ok: true,
      ...issued,
    };
  }

  function revokeInvite(inviteId) {
    const inv = invites.get(String(inviteId || ''));
    if (!inv) return false;
    inv.revoked = true;
    return true;
  }

  function registerPortForward({ port, label = '', visibility = 'private' } = {}) {
    const num = Number(port);
    if (!Number.isInteger(num) || num <= 0 || num > 65535 || RESERVED_CONTROL_PORTS.has(num)) {
      return { ok: false, code: 'reserved_control_port' };
    }
    const vis = visibility === 'public' ? 'public' : 'private';
    const entry = Object.freeze({ port: num, label: String(label || ''), visibility: vis });
    forwards.set(num, entry);
    return { ok: true, forward: Object.freeze({ ...entry }) };
  }

  function listPortForwards() {
    return [...forwards.values()].map((f) => Object.freeze({ ...f })).sort((a, b) => a.port - b.port);
  }

  return {
    issueChannelToken,
    verifyChannelRequest,
    revokePrincipal,
    getAccessSnapshot,
    acknowledgeSnapshot,
    createInvite,
    previewInvite,
    redeemInvite,
    revokeInvite,
    registerPortForward,
    listPortForwards,
  };
}
