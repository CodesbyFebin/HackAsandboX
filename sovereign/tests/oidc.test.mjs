import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Control, Fault } from '../core.mjs';
import { server } from '../server.mjs';
import { createJwks, principalFromClaims, verifyIdToken } from '../oidc.mjs';

const ISSUER = 'https://idp.example.invalid';
const AUDIENCE = 'hackasandbox-sovereign';

function keypair(kind = 'ec') {
  const { privateKey, publicKey } = kind === 'rsa' ? generateKeyPairSync('rsa', { modulusLength: 2048 }) : generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: kind + '-1', use: 'sig', alg: kind === 'rsa' ? 'RS256' : 'ES256' };
  return { privateKey, jwk, alg: kind === 'rsa' ? 'RS256' : 'ES256' };
}

function token({ privateKey, jwk, alg }, claims = {}, header = {}) {
  const head = { alg, typ: 'JWT', kid: jwk.kid, ...header };
  const body = { iss: ISSUER, aud: AUDIENCE, sub: 'user-1', iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300, ...claims };
  const input = Buffer.from(JSON.stringify(head)).toString('base64url') + '.' + Buffer.from(JSON.stringify(body)).toString('base64url');
  const signature = alg === 'ES256' ? cryptoSign('sha256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' }) : cryptoSign('RSA-SHA256', Buffer.from(input), privateKey);
  return input + '.' + signature.toString('base64url');
}

const staticJwks = keys => ({ keys: async () => keys });
const options = keys => ({ issuer: ISSUER, audience: AUDIENCE, jwks: staticJwks(keys) });

test('ES256 and RS256 ID tokens verify and return their claims', async () => {
  for (const kind of ['ec', 'rsa']) {
    const key = keypair(kind);
    const claims = await verifyIdToken(token(key, { email: 'a@b.invalid' }), options([key.jwk]));
    assert.equal(claims.sub, 'user-1');
    assert.equal(claims.email, 'a@b.invalid');
  }
});

test('invalid, expired and misdirected tokens are refused with 401', async () => {
  const key = keypair('ec');
  const other = keypair('ec');
  const now = Math.floor(Date.now() / 1000);
  const opts = options([key.jwk]);
  await assert.rejects(() => verifyIdToken(token(key, { aud: 'someone-else' }), opts), (e) => e instanceof Fault && e.status === 401 && /audience/.test(e.message));
  await assert.rejects(() => verifyIdToken(token(key, { iss: 'https://evil.invalid' }), opts), /issuer/);
  await assert.rejects(() => verifyIdToken(token(key, { exp: now - 3600 }), opts), /expired/);
  await assert.rejects(() => verifyIdToken(token(key, { nbf: now + 3600 }), opts), /not yet valid/);
  await assert.rejects(() => verifyIdToken(token(key, { iat: now + 3600 }), opts), /issued in the future/);
  await assert.rejects(() => verifyIdToken(token(key, { sub: '' }), opts), /subject/);
  await assert.rejects(() => verifyIdToken(token(other), opts), /signature/);
  const forged = token(key).split('.');
  forged[1] = Buffer.from(JSON.stringify({ iss: ISSUER, aud: AUDIENCE, sub: 'admin', exp: now + 300 })).toString('base64url');
  await assert.rejects(() => verifyIdToken(forged.join('.'), opts), /signature/);
  await assert.rejects(() => verifyIdToken(token(key, {}, { alg: 'none' }), opts), /algorithm/);
  await assert.rejects(() => verifyIdToken(token(key, {}, { kid: 'unknown-key' }), opts), /signing key/);
  await assert.rejects(() => verifyIdToken('not-a-jwt', opts), /Malformed/);
  await assert.rejects(() => verifyIdToken(token(key, { aud: [AUDIENCE, 'other'], azp: 'other' }), opts), /authorized party/);
});

test('the key set is fetched from the JWKS endpoint and cached', async t => {
  const key = keypair('ec');
  let hits = 0;
  const http = createServer((req, res) => { hits++; res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ keys: [key.jwk] })); });
  await new Promise(resolve => http.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => http.close(resolve)));
  const jwks = createJwks({ uri: 'http://127.0.0.1:' + http.address().port + '/jwks.json' });
  const claims = await verifyIdToken(token(key), { issuer: ISSUER, audience: AUDIENCE, jwks });
  assert.equal(claims.sub, 'user-1');
  await verifyIdToken(token(key), { issuer: ISSUER, audience: AUDIENCE, jwks });
  assert.equal(hits, 1, 'the key set is cached between requests');
  await assert.rejects(() => verifyIdToken(token(key), { issuer: ISSUER, audience: AUDIENCE, jwks: createJwks({ uri: 'http://127.0.0.1:1/jwks.json' }) }), /unreachable|unavailable/);
});

test('claims map to a least-privilege principal', () => {
  assert.deepEqual([...principalFromClaims({ sub: 'u' }).scopes], ['read'], 'no scope claim means read only');
  assert.deepEqual(principalFromClaims({ sub: 'u' }).projects, [], 'no project claim means no project access');
  const p = principalFromClaims({ sub: 'u', scope: 'read write admin', projects: ['demo', '', 7] });
  assert.deepEqual([...p.scopes].sort(), ['read', 'write']);
  assert.deepEqual(p.projects, ['demo']);
  assert.equal(p.id, 'oidc:u');
  assert.equal(p.role, 'operator');
  assert.deepEqual([...principalFromClaims({ sub: 'u', scp: ['approve'] }).scopes], ['approve']);
});

test('the server accepts an OIDC bearer token and confines it to its claims', async t => {
  const key = keypair('ec');
  const dir = mkdtempSync(join(tmpdir(), 'sovereign-oidc-'));
  const control = new Control(dir);
  t.after(() => { try { control.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });
  const operatorToken = 'o'.repeat(32), workerToken = 'w'.repeat(32);
  const app = server(control, { operatorToken, workerToken, oidc: { issuer: ISSUER, audience: AUDIENCE, jwksUri: 'https://idp.example.invalid/jwks.json', fetchImpl: async () => ({ ok: true, json: async () => ({ keys: [key.jwk] }) }) } });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => app.close(resolve)));
  const url = 'http://127.0.0.1:' + app.address().port;
  const call = (path, token, body) => fetch(url + path, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const spec = project => ({ project, repository: 'owner/repo', commit: 'a'.repeat(40), module: 'coding', prompt: 'Fix the test', capabilities: ['read', 'edit', 'test'], network: 'deny', budgetSeconds: 300 });
  assert.equal((await call('/v1/tasks', operatorToken, spec('demo'))).status, 201);
  assert.equal((await call('/v1/tasks', operatorToken, spec('other'))).status, 201);
  const reader = token(key, { scope: 'read', projects: ['demo'] });
  assert.equal((await call('/v1/status', reader)).status, 200);
  const status = await (await call('/v1/status', reader)).json();
  assert.deepEqual(status.tasks.map(x => x.spec.project), ['demo'], 'the OIDC principal only sees its projects');
  assert.equal((await call('/v1/workspaces', reader)).status, 403, 'installation routes need an installation token');
  assert.equal((await call('/v1/tasks', reader, spec('demo'))).status, 403, 'a read-only scope cannot create tasks');
  assert.equal((await call('/v1/tasks', token(key, { scope: 'read write', projects: ['demo'] }), spec('demo'))).status, 201);
  assert.equal((await call('/v1/status', token(key, { exp: Math.floor(Date.now() / 1000) - 3600 }))).status, 401, 'an expired token is refused');
  assert.equal((await call('/v1/status', 'not-a-token')).status, 401);
  assert.equal((await call('/v1/status', token(keypair('ec')))).status, 401, 'a token from another key is refused');
  assert.equal((await call('/v1/status', operatorToken)).status, 200, 'static installation tokens still work');
});
