// OIDC ID-token verification for the Sovereign control plane: RS256/ES256 JWTs checked against a JWKS endpoint.
// No discovery, no session state: each request presents a bearer ID token that is verified from scratch.
import { createPublicKey, verify as cryptoVerify } from 'node:crypto';
import { Fault } from './core.mjs';

const ALGORITHMS = { RS256: { hash: 'RSA-SHA256', kty: 'RSA' }, ES256: { hash: 'sha256', kty: 'EC' } };

export function base64url(value) { return Buffer.from(value).toString('base64url'); }

export function parseJwt(token) {
  if (typeof token !== 'string') throw new Fault(401, 'Bearer token required');
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(p => !p)) throw new Fault(401, 'Malformed JWT');
  try {
    return { header: JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')), payload: JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')), signingInput: Buffer.from(parts[0] + '.' + parts[1]), signature: Buffer.from(parts[2], 'base64url') };
  } catch { throw new Fault(401, 'Malformed JWT'); }
}

export function createJwks({ uri, fetchImpl = fetch, ttlMs = 300000, now = () => Date.now() }) {
  let cache = { keys: null, expires: 0 };
  return {
    async keys(force = false) {
      if (!force && cache.keys && cache.expires > now()) return cache.keys;
      let response;
      try { response = await fetchImpl(uri, { redirect: 'error', signal: AbortSignal.timeout(5000) }); }
      catch { throw new Fault(401, 'OIDC key set unreachable'); }
      if (!response.ok) throw new Fault(401, 'OIDC key set unavailable');
      const body = await response.json().catch(() => null);
      if (!Array.isArray(body?.keys) || body.keys.length === 0) throw new Fault(401, 'OIDC key set is invalid');
      cache = { keys: body.keys, expires: now() + ttlMs };
      return cache.keys;
    },
    clear() { cache = { keys: null, expires: 0 }; },
  };
}

export async function verifyIdToken(token, { issuer, audience, jwks, now = Date.now(), clockSkew = 60 }) {
  const { header, payload, signingInput, signature } = parseJwt(token);
  const algorithm = ALGORITHMS[header.alg];
  if (!algorithm) throw new Fault(401, 'Unsupported JWT algorithm');
  if (header.typ && !/^(JWT|at\+jwt)$/i.test(header.typ)) throw new Fault(401, 'Unsupported JWT type');
  const keys = await jwks.keys();
  const candidates = keys.filter(k => k.kty === algorithm.kty && (!k.use || k.use === 'sig') && (!header.kid || k.kid === header.kid));
  if (candidates.length !== 1) throw new Fault(401, 'No unique signing key for this token');
  let key;
  try { key = createPublicKey({ key: candidates[0], format: 'jwk' }); } catch { throw new Fault(401, 'Unusable signing key'); }
  const options = header.alg === 'ES256' ? { key, dsaEncoding: 'ieee-p1363' } : key;
  let valid = false;
  try { valid = cryptoVerify(algorithm.hash, signingInput, options, signature); } catch { valid = false; }
  if (!valid) throw new Fault(401, 'Invalid token signature');
  if (payload.iss !== issuer) throw new Fault(401, 'Token issuer mismatch');
  const audiences = Array.isArray(payload.aud) ? payload.aud : typeof payload.aud === 'string' ? [payload.aud] : [];
  if (!audiences.includes(audience)) throw new Fault(401, 'Token audience mismatch');
  if (audiences.length > 1 && payload.azp !== undefined && payload.azp !== audience) throw new Fault(401, 'Token authorized party mismatch');
  const nowSeconds = Math.floor(now / 1000);
  if (!Number.isFinite(payload.exp) || payload.exp + clockSkew < nowSeconds) throw new Fault(401, 'Token expired');
  if (payload.iat !== undefined && (!Number.isFinite(payload.iat) || payload.iat - clockSkew > nowSeconds)) throw new Fault(401, 'Token issued in the future');
  if (payload.nbf !== undefined && (!Number.isFinite(payload.nbf) || payload.nbf - clockSkew > nowSeconds)) throw new Fault(401, 'Token not yet valid');
  if (typeof payload.sub !== 'string' || payload.sub.length === 0) throw new Fault(401, 'Token subject required');
  return payload;
}

const KNOWN_SCOPES = ['read', 'write', 'approve', 'export'];

// Maps verified claims to a principal. Least privilege: no scope or project claim means read-only and no project access.
export function principalFromClaims(claims) {
  const rawScopes = Array.isArray(claims.scope) ? claims.scope : typeof claims.scope === 'string' ? claims.scope.split(/\s+/) : Array.isArray(claims.scp) ? claims.scp : [];
  const scopes = rawScopes.filter(s => KNOWN_SCOPES.includes(s));
  const projects = Array.isArray(claims.projects) ? claims.projects.filter(p => typeof p === 'string' && p.length > 0 && p.length <= 80) : [];
  return { id: 'oidc:' + claims.sub, role: 'operator', scopes: new Set(scopes.length ? scopes : ['read']), projects, oidc: true };
}
