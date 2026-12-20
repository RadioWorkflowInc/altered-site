import crypto from 'node:crypto';

export const MACHINE_KEY_NAMESPACE = 'altered';
export const MACHINE_KEY_PREFIX = 'alt_int_';
export const MACHINE_KEY_DIGEST_ALG = 'sha256-v1';
export const CURRENT_SHOW_READ_SCOPE = 'current_show:read';

const BEARER_RE = /^Bearer\s+(\S+)$/i;
const TOKEN_RE = /^alt_int_([a-z0-9][a-z0-9_-]{3,63})\.([A-Za-z0-9_-]{32,128})$/;
const HEX64_RE = /^[0-9a-f]{64}$/;
const DUMMY_DIGEST = crypto.createHash('sha256').update('altered:machine-key:dummy').digest();

export function digestMachineKeySecret(keyId, secret) {
  return crypto
    .createHash('sha256')
    .update(`altered:machine-key:v1:${keyId}:${secret}`)
    .digest('hex');
}

export function parseMachineBearerHeader(headerValue) {
  if (typeof headerValue !== 'string') return null;
  const trimmed = headerValue.trim();
  const bearerMatch = BEARER_RE.exec(trimmed);
  if (!bearerMatch) return null;
  const rawToken = bearerMatch[1];
  const tokenMatch = TOKEN_RE.exec(rawToken);
  if (!tokenMatch) return null;
  return { keyId: tokenMatch[1], secret: tokenMatch[2] };
}

function timingSafeHexEqual(candidateHex, storedHex) {
  const candidateBuf = Buffer.from(candidateHex, 'hex');
  if (typeof storedHex !== 'string' || !HEX64_RE.test(storedHex)) {
    crypto.timingSafeEqual(candidateBuf, DUMMY_DIGEST);
    return false;
  }
  const storedBuf = Buffer.from(storedHex, 'hex');
  if (candidateBuf.length !== storedBuf.length) {
    crypto.timingSafeEqual(candidateBuf, DUMMY_DIGEST);
    return false;
  }
  return crypto.timingSafeEqual(candidateBuf, storedBuf);
}

const ISO_TZ_RE = /(?:Z|[+-]\d{2}:\d{2})$/i;

function isExpired(expiresAt, nowMs) {
  if (expiresAt == null || expiresAt === '') return false;
  if (typeof expiresAt === 'object' && typeof expiresAt.toMillis === 'function') {
    const ms = expiresAt.toMillis();
    return typeof ms !== 'number' || !Number.isFinite(ms) || ms <= nowMs;
  }
  if (typeof expiresAt !== 'string' || !ISO_TZ_RE.test(expiresAt.trim())) return true;
  const parsed = Date.parse(expiresAt.trim());
  return !Number.isFinite(parsed) || parsed <= nowMs;
}

// Authenticates a private internal Altered machine bearer key against fresh store state.
// Default deny when no keys are provisioned. Never falls back to cookies, session tokens,
// FTP credentials, or staff accounts.
export async function authenticateMachineRequest(req, { store, requiredScope = CURRENT_SHOW_READ_SCOPE, clock = Date.now }) {
  const parsed = parseMachineBearerHeader(req.headers.authorization);
  if (!parsed) {
    return { ok: false, status: 401, code: 'unauthorized' };
  }

  const candidateDigest = digestMachineKeySecret(parsed.keyId, parsed.secret);

  if (!store || typeof store.getMachineKey !== 'function') {
    crypto.timingSafeEqual(Buffer.from(candidateDigest, 'hex'), DUMMY_DIGEST);
    return { ok: false, status: 401, code: 'unauthorized' };
  }

  let record;
  try {
    record = await store.getMachineKey(parsed.keyId);
  } catch {
    return { ok: false, status: 503, code: 'auth_unavailable' };
  }

  const digestOk = timingSafeHexEqual(candidateDigest, record && record.key_digest);
  if (!record || typeof record !== 'object' || Array.isArray(record) || !digestOk) {
    return { ok: false, status: 401, code: 'unauthorized' };
  }

  if (record.digest_alg !== MACHINE_KEY_DIGEST_ALG) {
    return { ok: false, status: 401, code: 'unauthorized' };
  }
  if (record.namespace !== MACHINE_KEY_NAMESPACE) {
    return { ok: false, status: 401, code: 'unauthorized' };
  }
  if (typeof record.integration_id !== 'string' || record.integration_id.trim().length === 0) {
    return { ok: false, status: 401, code: 'unauthorized' };
  }
  if (record.status !== 'approved') {
    return { ok: false, status: 401, code: 'unauthorized' };
  }
  if ((record.revoked !== undefined && record.revoked !== false) || record.revoked_at != null) {
    return { ok: false, status: 401, code: 'unauthorized' };
  }
  const nowMs = clock();
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs) || isExpired(record.expires_at, nowMs)) {
    return { ok: false, status: 401, code: 'unauthorized' };
  }

  const scopes = Array.isArray(record.scopes) ? record.scopes : [];
  const hasExplicitScope = scopes.some((s) => typeof s === 'string' && s === requiredScope);
  if (!hasExplicitScope) {
    return { ok: false, status: 403, code: 'insufficient_scope' };
  }

  return {
    ok: true,
    principal: {
      keyId: parsed.keyId,
      integrationId: record.integration_id.trim(),
      scope: requiredScope
    }
  };
}
