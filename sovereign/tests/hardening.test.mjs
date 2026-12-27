import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, readdirSync, statSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Control, Fault, keyId, verifyReceipt, verifyAuditChain, validateTrustRegistry } from '../core.mjs';
import { server } from '../server.mjs';
import { backup, restore, verifyBackup } from '../backup.mjs';
import { reapOrphanContainers, containerLabels, OWNER_LABEL } from '../worker.mjs';

const spec = (project = 'demo') => ({ project, repository: 'owner/repo', commit: 'a'.repeat(40), module: 'coding', prompt: 'Fix the test', capabilities: ['read', 'edit', 'test'], network: 'deny', budgetSeconds: 300 });
function fixture(t) { const dir = mkdtempSync(join(tmpdir(), 'sovereign-')); const c = new Control(dir); t.after(() => { try { c.close(); } catch {} rmSync(dir, { recursive: true, force: true }); }); return { c, dir }; }
function evidence(c, project = 'demo') { const task = c.create(spec(project)); const claim = c.claim(['coding'], ['test']); c.finish(task.id, claim.lease, { outcome: 'succeeded', artifacts: [{ name: 'test.txt', content: 'ok' }] }); return c.get(task.id); }

test('key rotation retires the old key, keeps old receipts verifiable and revocation fails them', t => {
  const { c } = fixture(t);
  const first = evidence(c);
  const oldKeyId = c.keyId, oldPublicKey = c.publicKey;
  assert.equal(first.receipt.keyId, oldKeyId);
  assert.ok(verifyReceipt(first.receipt, c.registry()));
  const rotated = c.rotateKey({ reason: 'scheduled rotation' });
  assert.equal(c.keyId, rotated.keyId);
  assert.notEqual(c.keyId, oldKeyId);
  assert.equal(c.registry().keys.find(k => k.keyId === oldKeyId).status, 'retired');
  assert.equal(c.registry().keys.find(k => k.keyId === c.keyId).status, 'active');
  assert.ok(verifyReceipt(first.receipt, c.registry()), 'a receipt from a retired key still verifies');
  assert.ok(verifyReceipt(first.receipt, oldPublicKey), 'the old public key alone still verifies its own receipt');
  assert.equal(verifyReceipt(first.receipt, c.publicKey), false, 'the new key does not verify an old receipt');
  assert.equal(verifyReceipt({ ...first.receipt, keyId: c.keyId }, c.registry()), false, 'a receipt cannot claim the new key id');
  const second = evidence(c);
  assert.equal(second.receipt.keyId, c.keyId);
  assert.equal(verifyReceipt(second.receipt, c.registry()), true);
  assert.throws(() => c.revokeKey(c.keyId), /Rotate to a new active key/);
  c.revokeKey(oldKeyId, { reason: 'compromise' });
  assert.equal(verifyReceipt(first.receipt, c.registry()), false);
  assert.equal(verifyReceipt(second.receipt, c.registry()), true);
  assert.equal(verifyReceipt(first.receipt, c.registry().keys.find(k => k.keyId === oldKeyId).publicKey), true, 'a caller that bypasses the registry still needs the revoked key itself');
  assert.equal(verifyReceipt(first.receipt, c.registry().keys), false);
});

test('tampered trust registry and unsigned rotation state are rejected', t => {
  const { c, dir } = fixture(t);
  const first = evidence(c);
  const registry = c.registry();
  registry.keys[0].publicKey = registry.keys[0].publicKey.replace('A', 'B');
  assert.equal(verifyReceipt(first.receipt, registry), false, 'a swapped key does not match its key id');
  writeFileSync(join(dir, 'keys.json'), JSON.stringify(registry));
  assert.throws(() => new Control(dir), /Trust registry key identity mismatch/);
});

test('signed audit checkpoint detects a rewritten audit chain', t => {
  const { c, dir } = fixture(t);
  const task = evidence(c);
  const checkpoint = c.checkpoint();
  assert.equal(checkpoint.keyId, c.keyId);
  assert.deepEqual(c.verifyCheckpoint(checkpoint), { ok: true, seq: checkpoint.seq, head: checkpoint.hash, length: 3 });
  assert.equal(verifyAuditChain(c.audit()).ok, true);
  const other = new Control(mkdtempSync(join(tmpdir(), 'sovereign-other-')));
  t.after(() => other.close());
  assert.equal(c.verifyCheckpoint({ ...checkpoint, seq: 999 }).reason, 'bad_signature');
  assert.equal(c.verifyCheckpoint(other.checkpoint()).reason, 'untrusted_or_revoked_key');
  c.db.prepare('UPDATE audit SET event=? WHERE seq=2').run('forged');
  assert.equal(c.verifyCheckpoint(checkpoint).reason, 'audit_chain_broken');
  assert.equal(verifyAuditChain(c.audit()).ok, false);
  assert.equal(existsSync(join(dir, 'control.sqlite')), true);
  assert.equal(task.state, 'awaiting_approval');
});

const PASS = 'correct horse battery staple';
const cleanBackup = (t, target) => t.after(() => { for (const f of [target, target + '.manifest.json', target + '.signing.enc.json', target + '.keys.json', target + '.artifact.key', target + '.artifact-keys.json', target + '.artifact-keys.enc.json']) rmSync(f, { force: true }); });

test('backup and restore round-trips tasks, evidence, signing identity and audit head', t => {
  const { c, dir } = fixture(t);
  const task = evidence(c);
  const before = { tasks: c.list(), audit: c.audit(), keyId: c.keyId, publicKey: c.publicKey };
  const target = join(dir, '..', 'sovereign-backup-' + Date.now() + '.sqlite');
  cleanBackup(t, target);
  const manifest = backup(dir, target, { passphrase: PASS });
  assert.equal(manifest.schema, 'hackasandbox.backup.v3');
  assert.equal(manifest.sealed, true);
  assert.deepEqual(manifest.counts, { tasks: 1, artifacts: 1, audit: 3 });
  assert.equal(manifest.keyId, before.keyId);
  assert.ok(manifest.files.some(f => f.role === 'trust-registry') && manifest.files.some(f => f.role === 'signing-key' && f.sealed));
  assert.throws(() => backup(dir, target, { passphrase: PASS }), /already exists/);
  assert.equal(verifyBackup(target + '.manifest.json', { trusted: before.publicKey }).keyId, before.keyId);
  c.close();
  rmSync(dir, { recursive: true, force: true });
  const restored = restore(target + '.manifest.json', dir, { trusted: before.publicKey, passphrase: PASS });
  assert.deepEqual(restored.auditHead, manifest.auditHead);
  assert.equal(restored.keyId, before.keyId);
  const reopened = new Control(dir);
  t.after(() => reopened.close());
  assert.equal(reopened.keyId, before.keyId);
  assert.equal(reopened.publicKey, before.publicKey);
  assert.deepEqual(reopened.list(), before.tasks);
  assert.deepEqual(reopened.audit(), before.audit);
  assert.ok(verifyReceipt(reopened.get(task.id).receipt, reopened.registry()));
  assert.equal(verifyAuditChain(reopened.audit()).ok, true);
  assert.equal(reopened.verifyCheckpoint(reopened.checkpoint()).ok, true);
  assert.equal(reopened.artifacts(task.id)[0].content, 'ok', 'restored artifacts decrypt with the restored artifact key');
  assert.equal(existsSync(join(dir, 'keys.json')), true);
});

test('backup seals the signing key and never trusts the key it carries', t => {
  const { c, dir } = fixture(t);
  evidence(c);
  const target = join(dir, '..', 'sovereign-backup-sealed-' + Date.now() + '.sqlite');
  cleanBackup(t, target);
  assert.throws(() => backup(dir, target), /passphrase/i);
  assert.equal(existsSync(target), false);
  const manifest = backup(dir, target, { passphrase: PASS });
  const sealed = readFileSync(target + '.signing.enc.json', 'utf8');
  assert.ok(!sealed.includes('PRIVATE KEY'), 'the private key is never written in clear text');
  assert.equal(existsSync(target + '.key.pem'), false);
  assert.equal(JSON.parse(sealed).schema, 'hackasandbox.sealed.v1');
  assert.throws(() => verifyBackup(target + '.manifest.json'), /trusted public key or trust registry is required/);
  const other = new Control(mkdtempSync(join(tmpdir(), 'sovereign-other-')));
  t.after(() => other.close());
  assert.throws(() => verifyBackup(target + '.manifest.json', { trusted: other.publicKey }), /different key than the trusted key/);
  assert.throws(() => verifyBackup(target + '.manifest.json', { trusted: other.registry() }), /not in the trusted registry/);
  assert.throws(() => verifyBackup(target + '.manifest.json', { trusted: { keys: [{ ...c.registry().keys[0], keyId: manifest.keyId, publicKey: other.publicKey }] } }), /does not match its fingerprint/);
  assert.equal(verifyBackup(target + '.manifest.json', { trusted: c.registry() }).keyId, manifest.keyId);
  const revoked = c.registry();
  revoked.keys[0].status = 'revoked';
  assert.throws(() => verifyBackup(target + '.manifest.json', { trusted: revoked }), /revoked/);
  assert.throws(() => restore(target + '.manifest.json', join(dir, '..', 'restore-no-anchor-' + Date.now()), { passphrase: PASS }), /trusted public key or trust registry is required/);
  assert.throws(() => restore(target + '.manifest.json', join(dir, '..', 'restore-wrong-pass-' + Date.now()), { trusted: c.publicKey, passphrase: 'wrong passphrase here' }), /passphrase is wrong|tampered/);
});

test('restore validates the staged copy before replacing a live database', async t => {
  const { canonical } = await import('../core.mjs');
  const { sign } = await import('node:crypto');
  const { c, dir } = fixture(t);
  evidence(c);
  const target = join(dir, '..', 'sovereign-backup-stage-' + Date.now() + '.sqlite');
  cleanBackup(t, target);
  backup(dir, target, { passphrase: PASS });
  const destination = mkdtempSync(join(tmpdir(), 'sovereign-dest-'));
  const live = new Control(destination);
  t.after(() => { try { live.close(); } catch {} rmSync(destination, { recursive: true, force: true }); });
  const liveTask = live.create(spec('live-project'));
  const manifestPath = target + '.manifest.json';
  const original = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const body = { ...original };
  delete body.signature;
  const forged = { ...body, auditHead: { seq: 99, hash: 'f'.repeat(64) } };
  writeFileSync(manifestPath, JSON.stringify({ ...forged, signature: sign(null, Buffer.from(canonical(forged)), c.key).toString('base64') }));
  assert.throws(() => restore(manifestPath, destination, { trusted: c.publicKey, passphrase: PASS, force: true }), /audit head does not match/);
  assert.equal(live.get(liveTask.id).spec.project, 'live-project', 'the destination database survives a failed restore');
  assert.equal(live.list().length, 1);
  writeFileSync(manifestPath, JSON.stringify(original));
  assert.equal(restore(manifestPath, destination, { trusted: c.publicKey, passphrase: PASS, force: true }).counts.tasks, 1);
});

test('restore replaces the destination trust registry and rejects a backup without one', async t => {
  const { canonical } = await import('../core.mjs');
  const { sign } = await import('node:crypto');
  const { c, dir } = fixture(t);
  evidence(c);
  const target = join(dir, '..', 'sovereign-backup-registry-' + Date.now() + '.sqlite');
  cleanBackup(t, target);
  backup(dir, target, { passphrase: PASS });
  const destination = mkdtempSync(join(tmpdir(), 'sovereign-registry-'));
  const other = new Control(destination);
  const otherKeyId = other.keyId;
  other.close();
  t.after(() => rmSync(destination, { recursive: true, force: true }));
  assert.equal(JSON.parse(readFileSync(join(destination, 'keys.json'), 'utf8')).keys[0].keyId, otherKeyId);
  restore(target + '.manifest.json', destination, { trusted: c.publicKey, passphrase: PASS, force: true });
  const registry = JSON.parse(readFileSync(join(destination, 'keys.json'), 'utf8'));
  assert.equal(registry.keys[0].keyId, c.keyId, 'the stale destination registry is replaced, not left in place');
  const reopened = new Control(destination);
  t.after(() => reopened.close());
  assert.equal(reopened.keyId, c.keyId);
  const manifestPath = target + '.manifest.json';
  const original = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const body = { ...original };
  delete body.signature;
  const stripped = { ...body, files: body.files.filter(f => f.role !== 'trust-registry') };
  writeFileSync(manifestPath, JSON.stringify({ ...stripped, signature: sign(null, Buffer.from(canonical(stripped)), c.key).toString('base64') }));
  assert.throws(() => restore(manifestPath, destination, { trusted: c.publicKey, passphrase: PASS, force: true }), /trust registry/);
});

test('restore rejects tampered bytes and requires force to replace a live database', t => {
  const { c, dir } = fixture(t);
  evidence(c);
  const target = join(dir, '..', 'sovereign-backup-tamper-' + Date.now() + '.sqlite');
  cleanBackup(t, target);
  backup(dir, target, { passphrase: PASS });
  const bytes = readFileSync(target);
  bytes[bytes.length - 1] ^= 0xff;
  writeFileSync(target, bytes);
  assert.throws(() => verifyBackup(target + '.manifest.json', { trusted: c.publicKey }), /do not match the manifest/);
  assert.throws(() => restore(target + '.manifest.json', dir, { trusted: c.publicKey, passphrase: PASS, force: true }), /do not match the manifest/);
  assert.equal(c.get(c.list()[0].id).state, 'awaiting_approval', 'the live database is untouched by a failed restore');
  const clean = join(dir, '..', 'sovereign-backup-clean-' + Date.now() + '.sqlite');
  cleanBackup(t, clean);
  backup(dir, clean, { passphrase: PASS });
  assert.throws(() => restore(clean + '.manifest.json', dir, { trusted: c.publicKey, passphrase: PASS }), /pass --force/);
  assert.equal(restore(clean + '.manifest.json', dir, { trusted: c.publicKey, passphrase: PASS, force: true }).counts.tasks, 1);
});

test('artifact bytes are encrypted at rest with authenticated encryption', t => {
  const { c } = fixture(t);
  const task = c.create(spec());
  const claim = c.claim(['coding'], ['test']);
  c.finish(task.id, claim.lease, { outcome: 'succeeded', artifacts: [{ name: 'secret.txt', content: 'plain text evidence' }] });
  const stored = c.db.prepare('SELECT content FROM artifacts WHERE task=?').get(task.id).content;
  assert.ok(stored.startsWith('enc:v2:'), 'artifact rows are stored as AES-256-GCM ciphertext');
  assert.ok(!stored.includes('plain text evidence'), 'the plaintext is not present at rest');
  assert.equal(c.artifacts(task.id)[0].content, 'plain text evidence');
  const parts = stored.split(':');
  const flipped = Buffer.from(parts[5], 'base64'); flipped[0] ^= 0xff;
  c.db.prepare('UPDATE artifacts SET content=? WHERE task=?').run([...parts.slice(0, 5), flipped.toString('base64')].join(':'), task.id);
  assert.throws(() => c.artifacts(task.id), (e) => e instanceof Fault && e.status === 409 && /authenticated decryption/.test(e.message));
});

test('orphan reconciliation inspects immutable IDs, ownership, age and lease status', async () => {
  const ids=['a','b','c'].map(c=>c.repeat(64)), task='a'.repeat(8)+'-aaaa-aaaa-aaaa-'+'a'.repeat(12), lease='b'.repeat(8)+'-bbbb-bbbb-bbbb-'+'b'.repeat(12);
  const calls=[];
  const fake=async(cmd,args)=>{
    calls.push([cmd,...args]);
    if(args[0]==='ps') return {stdout:ids.join('\n')};
    if(args[0]==='inspect'){
      const i=ids.indexOf(args[3]);
      return {stdout:JSON.stringify([{Id:ids[i],Created:new Date(Date.now()-(i===0?3*3600000:0)).toISOString(),Config:{Labels:i===2?{'hackasandbox.owner':'different'}:{'hackasandbox.owner':'sovereign-os',...(i===1?{'hackasandbox.task':task,'hackasandbox.lease':lease}:{})}}}])};
    }
    return {stdout:''};
  };
  assert.deepEqual(await reapOrphanContainers(fake,{isActive:async()=>true}),[ids[0]]);
  assert.deepEqual(await reapOrphanContainers(fake,{isActive:async()=>false}),[ids[0],ids[1]]);
  assert.deepEqual(calls[0],['docker','ps','-a','--no-trunc','--quiet','--filter','label='+OWNER_LABEL]);
  assert.ok(!calls.some(c=>c[1]==='rm'&&c.at(-1)===ids[2]));
  await assert.rejects(()=>reapOrphanContainers(fake,{graceMinutes:5}),/at least 60 minutes/);
  await assert.rejects(()=>reapOrphanContainers(async()=>{throw Error('docker missing');}),/docker missing/);
  assert.deepEqual(containerLabels(task,'worker-1',lease),['--label',OWNER_LABEL,'--label','hackasandbox.task='+task,'--label','hackasandbox.worker=worker-1','--label','hackasandbox.lease='+lease]);
});

test('scoped tokens limit roles, scopes and projects over HTTP', async t => {
  const { c } = fixture(t);
  const operatorToken = 'o'.repeat(32), workerToken = 'w'.repeat(32);
  const tokens = [
    { id: 'acme-writer', token: 'a'.repeat(32), role: 'operator', scopes: ['read', 'write'], projects: ['demo'] },
    { id: 'reader', token: 'r'.repeat(32), role: 'operator', scopes: ['read'] },
  ];
  const app = server(c, { operatorToken, workerToken, tokens });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => app.close(resolve)));
  const url = 'http://127.0.0.1:' + app.address().port;
  const req = (path, token, body) => fetch(url + path, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  assert.equal((await req('/v1/tasks', 'a'.repeat(32), spec('other'))).status, 403);
  const allowed = await req('/v1/tasks', 'a'.repeat(32), spec('demo'));
  assert.equal(allowed.status, 201);
  const demoTasks = (await (await req('/v1/status', 'a'.repeat(32))).json()).tasks;
  assert.deepEqual(demoTasks.map(x => x.spec.project), ['demo']);
  const otherTask = await (await req('/v1/tasks', operatorToken, spec('other'))).json();
  assert.equal((await req('/v1/tasks/' + otherTask.id, 'a'.repeat(32))).status, 403);
  assert.equal((await req('/v1/tasks/' + otherTask.id, operatorToken)).status, 200);
  assert.equal((await req('/v1/tasks', 'r'.repeat(32), spec('demo'))).status, 403, 'a read-only token cannot create tasks');
  assert.equal((await req('/v1/tasks/' + otherTask.id, 'r'.repeat(32))).status, 200, 'an unscoped reader sees every project');
  assert.equal((await req('/v1/workspaces', 'a'.repeat(32))).status, 403, 'project-scoped tokens cannot use installation routes');
  assert.equal((await req('/v1/keys/rotate', 'a'.repeat(32), {})).status, 403, 'rotation needs the approve scope');
  assert.equal((await req('/v1/status', 'x'.repeat(32))).status, 401);
  assert.throws(() => server(c, { operatorToken, workerToken, tokens: [{ id: 'bad', token: operatorToken, role: 'operator', scopes: ['read'] }] }), /distinct/);
  assert.throws(() => server(c, { operatorToken, workerToken, tokens: [{ id: 'bad', token: 'z'.repeat(32), role: 'operator', scopes: ['root'] }] }), /known scopes/);
  assert.throws(() => server(c, { operatorToken, workerToken, tokens: [{ id: 'bad', token: 'z'.repeat(32), role: 'operator', scopes: ['worker'] }] }), /worker scope/);
});

test('key rotation, revocation and audit checkpoints are exposed on authenticated routes', async t => {
  const { c } = fixture(t);
  const operatorToken = 'o'.repeat(32), workerToken = 'w'.repeat(32);
  const app = server(c, { operatorToken, workerToken });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => app.close(resolve)));
  const url = 'http://127.0.0.1:' + app.address().port;
  const req = (path, token, body) => fetch(url + path, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const before = await (await req('/v1/keys', operatorToken)).json();
  assert.equal(before.keyId, c.keyId);
  assert.equal(before.registry.keys.length, 1);
  const rotated = await (await req('/v1/keys/rotate', operatorToken, { reason: 'rc1 test' })).json();
  assert.equal(rotated.keyId, c.keyId);
  assert.notEqual(rotated.keyId, before.keyId);
  const revoked = await req('/v1/keys/revoke', operatorToken, { keyId: before.keyId, reason: 'rc1 test' });
  assert.equal(revoked.status, 200);
  assert.equal((await req('/v1/keys/revoke', operatorToken, { keyId: c.keyId })).status, 409);
  const checkpoint = await (await req('/v1/audit/checkpoint', operatorToken)).json();
  assert.equal(checkpoint.keyId, c.keyId);
  const verified = await (await req('/v1/audit/verify', operatorToken, checkpoint)).json();
  assert.equal(verified.ok, true);
  const forged = await (await req('/v1/audit/verify', operatorToken, { ...checkpoint, hash: 'f'.repeat(64) })).json();
  assert.equal(forged.ok, false);
  assert.equal(forged.reason, 'bad_signature');
  assert.equal((await req('/v1/keys/rotate', workerToken, {})).status, 403);
  const rotatedArtifacts = await (await req('/v1/artifact-keys/rotate', operatorToken, {})).json();
  assert.equal(rotatedArtifacts.keyId, c.artifactKeys.active);
  assert.notEqual(rotatedArtifacts.keyId, rotatedArtifacts.previousKeyId);
  assert.equal(keyId(c.publicKey), c.keyId);
  assert.ok(c.registry().keys.every(k => k.keyId === keyId(k.publicKey)));
});

test('revoked signing key blocks evidence export of an approved task', t => {
  const { c } = fixture(t);
  const task = evidence(c);
  const oldKeyId = c.keyId;
  c.approve(task.id, { manifestDigest: task.receipt.manifestDigest, decision: 'approve' });
  c.rotateKey();
  const approval = c.get(task.id).approval;
  assert.equal(c.consume(task.id, approval).receipt.keyId, oldKeyId);
  const second = evidence(c);
  const oldKeyId2 = c.keyId;
  c.approve(second.id, { manifestDigest: second.receipt.manifestDigest, decision: 'approve' });
  c.rotateKey();
  c.revokeKey(oldKeyId2);
  assert.throws(() => c.consume(second.id, c.get(second.id).approval), /Stored evidence is incomplete or changed/);
  assert.throws(() => c.revokeKey('ed25519:0000000000000000'), (e) => e instanceof Fault && e.status === 404);
});

test('project-scoped tokens are denied on every other-project and installation route', async t => {
  const { c } = fixture(t);
  const operatorToken = 'o'.repeat(32), workerToken = 'w'.repeat(32), acme = 'a'.repeat(32);
  const app = server(c, { operatorToken, workerToken, tokens: [{ id: 'acme', token: acme, role: 'operator', scopes: ['read', 'write', 'approve', 'export'], projects: ['demo'] }] });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => app.close(resolve)));
  const url = 'http://127.0.0.1:' + app.address().port;
  const req = (path, token, body) => fetch(url + path, { method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const demoTask = await (await req('/v1/tasks', operatorToken, spec('demo'))).json();
  const otherTask = await (await req('/v1/tasks', operatorToken, spec('other'))).json();
  for (let i = 0; i < 2; i++) { const claim = c.claim(['coding'], ['test']); c.finish(claim.id, claim.lease, { outcome: 'succeeded', artifacts: [{ name: 'test.txt', content: 'ok' }] }); }
  const other = await (await req('/v1/tasks/' + otherTask.id, operatorToken)).json();
  const own = await (await req('/v1/tasks/' + demoTask.id, acme)).json();
  const denied = [
    ['GET', '/v1/tasks/' + otherTask.id],
    ['GET', '/v1/tasks/' + otherTask.id + '/artifacts'],
    ['POST', '/v1/tasks/' + otherTask.id + '/cancel', {}],
    ['POST', '/v1/tasks/' + otherTask.id + '/approve', { manifestDigest: other.receipt.manifestDigest, decision: 'approve' }],
    ['POST', '/v1/tasks/' + otherTask.id + '/export', { manifestDigest: other.receipt.manifestDigest, nonce: 'n' }],
    ['GET', '/v1/keys'],
    ['POST', '/v1/keys/rotate', {}],
    ['GET', '/v1/audit/checkpoint'],
    ['POST', '/v1/audit/verify', {}],
    ['GET', '/v1/workspaces'],
    ['GET', '/v1/business'],
    ['GET', '/v1/integrations'],
    ['POST', '/v1/inference', { prompt: 'hello' }],
  ];
  for (const [method, path, body] of denied) {
    const response = await fetch(url + path, { method, headers: { Authorization: 'Bearer ' + acme, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    assert.equal(response.status, 403, method + ' ' + path + ' must deny a cross-project or installation route');
  }
  const status = await (await req('/v1/status', acme)).json();
  assert.deepEqual(status.tasks.map(x => x.spec.project), ['demo'], 'status is filtered to the token projects');
  const audit = await (await req('/v1/audit', acme)).json();
  assert.ok(audit.length >= 3 && audit.every(r => r.task !== otherTask.id), 'a project-scoped token sees only its own audit rows');
  assert.equal((await req('/v1/tasks/' + otherTask.id, operatorToken)).status, 200, 'the installation token still reaches the other project');
  assert.equal((await req('/v1/tasks/' + demoTask.id + '/artifacts', acme)).status, 200);
  const approved = await req('/v1/tasks/' + demoTask.id + '/approve', acme, { manifestDigest: own.receipt.manifestDigest, decision: 'approve' });
  assert.equal(approved.status, 200);
  const approval = (await approved.json()).approval;
  const exported = await req('/v1/tasks/' + demoTask.id + '/export', acme, { manifestDigest: approval.manifestDigest, nonce: approval.nonce });
  assert.equal(exported.status, 200);
  assert.equal((await exported.json()).artifacts[0].content, 'ok');
});

test('artifact ciphertext is bound to its task id and file name', t => {
  const { c } = fixture(t);
  const first = c.create(spec()), firstClaim = c.claim(['coding'], ['test']);
  c.finish(first.id, firstClaim.lease, { outcome: 'succeeded', artifacts: [{ name: 'a.txt', content: 'alpha' }] });
  const second = c.create(spec()), secondClaim = c.claim(['coding'], ['test']);
  c.finish(second.id, secondClaim.lease, { outcome: 'succeeded', artifacts: [{ name: 'b.txt', content: 'beta' }] });
  const ciphertext = c.db.prepare('SELECT content FROM artifacts WHERE task=?').get(first.id).content;
  c.db.prepare('UPDATE artifacts SET content=? WHERE task=?').run(ciphertext, second.id);
  assert.throws(() => c.artifacts(second.id), (e) => e instanceof Fault && e.status === 409 && /authenticated decryption/.test(e.message), 'a ciphertext copied to another task fails authentication');
  c.db.prepare("INSERT INTO artifacts(task,name,content) VALUES(?,?,?)").run(first.id, 'other.txt', ciphertext);
  assert.throws(() => c.artifacts(first.id), (e) => e instanceof Fault && e.status === 409, 'the same ciphertext under another file name fails authentication');
});

test('plaintext and RC2 artifact rows migrate, and unencrypted content is rejected on read', async t => {
  const { createCipheriv, randomBytes } = await import('node:crypto');
  const { c } = fixture(t);
  const task = evidence(c);
  c.db.prepare('UPDATE artifacts SET content=? WHERE task=?').run('legacy plaintext evidence', task.id);
  assert.throws(() => c.artifacts(task.id), (e) => e instanceof Fault && e.status === 409 && /Unencrypted artifact content rejected/.test(e.message));
  assert.equal(c.migrateArtifacts(), 1);
  assert.ok(c.db.prepare('SELECT content FROM artifacts WHERE task=?').get(task.id).content.startsWith('enc:v2:'));
  assert.equal(c.artifacts(task.id)[0].content, 'legacy plaintext evidence');
  const key = Buffer.from(c.artifactKeys.keys.find(k => k.status === 'active').key, 'base64');
  const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
  const sealed = Buffer.concat([cipher.update('rc2 v1 evidence', 'utf8'), cipher.final()]);
  const v1 = 'enc:v1:' + iv.toString('base64') + ':' + cipher.getAuthTag().toString('base64') + ':' + sealed.toString('base64');
  c.db.prepare('UPDATE artifacts SET content=? WHERE task=?').run(v1, task.id);
  assert.equal(c.artifacts(task.id)[0].content, 'rc2 v1 evidence');
  assert.equal(c.migrateArtifacts(), 1);
  assert.ok(c.db.prepare('SELECT content FROM artifacts WHERE task=?').get(task.id).content.startsWith('enc:v2:'));
  assert.equal(c.migrateArtifacts(), 0);
});

test('reopening the control plane migrates leftover plaintext artifact rows', t => {
  const { c, dir } = fixture(t);
  const task = evidence(c);
  c.db.prepare('UPDATE artifacts SET content=? WHERE task=?').run('leftover plaintext', task.id);
  c.close();
  const reopened = new Control(dir);
  t.after(() => reopened.close());
  assert.ok(reopened.db.prepare('SELECT content FROM artifacts WHERE task=?').get(task.id).content.startsWith('enc:v2:'));
  assert.equal(reopened.artifacts(task.id)[0].content, 'leftover plaintext');
});

test('artifact key rotation re-encrypts rows and retires the previous key', t => {
  const { c } = fixture(t);
  const task = evidence(c);
  const before = c.db.prepare('SELECT content FROM artifacts WHERE task=?').get(task.id).content;
  const previous = c.artifactKeys.active;
  const rotated = c.rotateArtifactKey();
  assert.notEqual(rotated.keyId, previous);
  assert.equal(rotated.previousKeyId, previous);
  assert.equal(rotated.reencrypted, 1);
  const after = c.db.prepare('SELECT content FROM artifacts WHERE task=?').get(task.id).content;
  assert.ok(after.startsWith('enc:v2:' + rotated.keyId + ':'));
  assert.notEqual(after, before);
  assert.equal(c.artifacts(task.id)[0].content, 'ok');
  assert.equal(c.artifactKeyEntry(previous).status, 'retired');
  assert.equal(c.artifactKeys.keys.length, 2);
  assert.equal(c.artifactKeys.active, rotated.keyId);
  assert.equal(c.rotateArtifactKey().reencrypted, 1);
});

test('signing key rotation recovers from an interrupted swap', async t => {
  const { generateKeyPairSync, createPublicKey } = await import('node:crypto');
  const { c, dir } = fixture(t);
  const before = c.keyId;
  const pem = generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' });
  const publicKey = createPublicKey(pem).export({ type: 'spki', format: 'pem' });
  const registry = c.registry();
  registry.keys[0].status = 'retired'; registry.keys[0].retiredAt = 1; registry.keys[0].reason = 'rotation';
  registry.keys.push({ keyId: keyId(publicKey), publicKey, status: 'active', addedAt: 1 });
  writeFileSync(join(dir, 'signing.pem.next'), pem);
  writeFileSync(join(dir, 'keys.json.next'), JSON.stringify(registry));
  const rolledForward = new Control(dir);
  t.after(() => rolledForward.close());
  assert.equal(rolledForward.keyId, keyId(publicKey));
  assert.equal(existsSync(join(dir, 'signing.pem.next')), false);
  assert.equal(existsSync(join(dir, 'keys.json.next')), false);
  assert.equal(rolledForward.registry().keys.find(k => k.keyId === keyId(publicKey)).status, 'active');
  assert.equal(rolledForward.registry().keys.find(k => k.keyId === before).status, 'retired');
  const second = fixture(t);
  writeFileSync(join(second.dir, 'signing.pem.next'), pem);
  const rolledBack = new Control(second.dir);
  t.after(() => rolledBack.close());
  assert.equal(rolledBack.keyId, second.c.keyId, 'an uncommitted key file is discarded');
  assert.equal(existsSync(join(second.dir, 'signing.pem.next')), false);
});

test('retired signing private keys are not retained on disk', t => {
  const { c, dir } = fixture(t);
  c.rotateKey({ reason: 'rotation' });
  assert.deepEqual(readdirSync(dir).filter(name => name.startsWith('retired-')), []);
  writeFileSync(join(dir, 'retired-ed25519-old.pem'), 'stale private key');
  const reopened = new Control(dir);
  t.after(() => reopened.close());
  assert.equal(existsSync(join(dir, 'retired-ed25519-old.pem')), false);
});

test('trust registry accepts only active, retired and revoked statuses', async t => {
  const { generateKeyPairSync } = await import('node:crypto');
  const { c } = fixture(t);
  const registry = c.registry();
  const pending = JSON.parse(JSON.stringify(registry));
  pending.keys[0].status = 'pending';
  assert.throws(() => validateTrustRegistry(pending), /invalid key id, public key or status/);
  const extra = generateKeyPairSync('ed25519').publicKey.export({ type: 'spki', format: 'pem' });
  const twoActive = JSON.parse(JSON.stringify(registry));
  twoActive.keys.push({ keyId: keyId(extra), publicKey: extra, status: 'active', addedAt: 1 });
  assert.throws(() => validateTrustRegistry(twoActive), /more than one active key/);
  const noTimestamp = JSON.parse(JSON.stringify(registry));
  noTimestamp.keys[0].status = 'retired';
  assert.throws(() => validateTrustRegistry(noTimestamp), /retirement timestamp/);
  const receipt = evidence(c).receipt;
  assert.equal(verifyReceipt(receipt, pending), false, 'an unknown status never verifies');
  assert.equal(verifyReceipt(receipt, registry), true);
});

test('key ids carry the full fingerprint and legacy short ids still resolve', t => {
  const { c } = fixture(t);
  assert.match(c.keyId, /^ed25519:[0-9a-f]{64}$/);
  const receipt = evidence(c).receipt;
  const short = c.keyId.slice(0, 24);
  assert.equal(keyId(c.publicKey), c.keyId);
  const legacyRegistry = { schema: 'hackasandbox.trust.v1', keys: [{ ...c.registry().keys[0], keyId: short }] };
  assert.ok(validateTrustRegistry(legacyRegistry));
  assert.equal(verifyReceipt({ ...receipt, keyId: short }, legacyRegistry), true);
  assert.equal(verifyReceipt({ ...receipt, keyId: short }, c.registry()), true);
  assert.equal(verifyReceipt({ ...receipt, keyId: 'ed25519:0000000000000000' }, c.registry()), false);
});

test('interrupted artifact migration rolls back and resumes', t => {
  const { c } = fixture(t);
  const task = c.create(spec()), claim = c.claim(['coding'], ['test']);
  c.finish(task.id, claim.lease, { outcome: 'succeeded', artifacts: [{ name: 'a.txt', content: 'alpha' }, { name: 'b.txt', content: 'beta' }] });
  c.db.prepare('UPDATE artifacts SET content=? WHERE name=?').run('plain a', 'a.txt');
  c.db.prepare('UPDATE artifacts SET content=? WHERE name=?').run('plain b', 'b.txt');
  const real = c.sealArtifact.bind(c);
  let calls = 0;
  c.sealArtifact = (...args) => { if (++calls === 2) throw Error('simulated crash'); return real(...args); };
  assert.throws(() => c.migrateArtifacts(), /simulated crash/);
  const rows = c.db.prepare('SELECT content FROM artifacts ORDER BY name').all();
  assert.ok(rows.every(r => !r.content.startsWith('enc:v2:')), 'a failed migration leaves every row unchanged');
  c.sealArtifact = real;
  assert.equal(c.migrateArtifacts(), 2);
  assert.deepEqual(c.artifacts(task.id).map(x => x.content), ['plain a', 'plain b']);
});

test('an uncommitted migration write leaves the database consistent on reopen', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const { c, dir } = fixture(t);
  const task = evidence(c);
  c.db.prepare('UPDATE artifacts SET content=? WHERE task=?').run('plain before crash', task.id);
  c.close();
  const raw = new DatabaseSync(join(dir, 'control.sqlite'));
  raw.exec('BEGIN IMMEDIATE');
  raw.prepare('UPDATE artifacts SET content=? WHERE task=?').run('half written', task.id);
  raw.close();
  const reopened = new Control(dir);
  t.after(() => reopened.close());
  assert.equal(reopened.artifacts(task.id)[0].content, 'plain before crash');
  assert.ok(reopened.db.prepare('SELECT content FROM artifacts WHERE task=?').get(task.id).content.startsWith('enc:v2:'));
});

test('an interrupted artifact key rotation leaves rows readable and re-encrypts on retry', t => {
  const { c } = fixture(t);
  const task = evidence(c);
  const original = c.db.prepare('SELECT content FROM artifacts WHERE task=?').get(task.id).content;
  const previous = c.artifacts.active;
  const real = c.sealArtifact.bind(c);
  let calls = 0;
  c.sealArtifact = (...args) => { if (++calls === 1) throw Error('simulated crash'); return real(...args); };
  assert.throws(() => c.rotateArtifactKey(), /simulated crash/);
  c.sealArtifact = real;
  assert.equal(c.artifactKeys.active === previous, false, 'the new key is active after the crash');
  assert.equal(c.db.prepare('SELECT content FROM artifacts WHERE task=?').get(task.id).content, original, 'the re-encryption transaction rolled back');
  assert.equal(c.artifacts(task.id)[0].content, 'ok', 'rows sealed with the retired key remain readable');
  const retried = c.rotateArtifactKey();
  assert.equal(retried.reencrypted, 1);
  assert.ok(c.db.prepare('SELECT content FROM artifacts WHERE task=?').get(task.id).content.startsWith('enc:v2:' + retried.keyId + ':'));
});

test('a row written under a retired artifact key stays readable and is re-encrypted', t => {
  const { c } = fixture(t);
  const task = evidence(c);
  const oldCiphertext = c.db.prepare('SELECT content FROM artifacts WHERE task=?').get(task.id).content;
  const rotated = c.rotateArtifactKey();
  c.db.prepare('UPDATE artifacts SET content=? WHERE task=?').run(oldCiphertext, task.id);
  assert.ok(oldCiphertext.startsWith('enc:v2:' + rotated.previousKeyId + ':'));
  assert.equal(c.artifacts(task.id)[0].content, 'ok');
  assert.equal(c.reencryptArtifacts(), 1);
  assert.ok(c.db.prepare('SELECT content FROM artifacts WHERE task=?').get(task.id).content.startsWith('enc:v2:' + rotated.keyId + ':'));
});

test('a backup taken after several key rotations restores and decrypts', t => {
  const { c, dir } = fixture(t);
  const task = evidence(c);
  c.rotateKey(); c.rotateKey();
  c.rotateArtifactKey(); c.rotateArtifactKey();
  const target = join(dir, '..', 'sovereign-backup-rotated-' + Date.now() + '.sqlite');
  cleanBackup(t, target);
  const manifest = backup(dir, target, { passphrase: PASS });
  const pinned = c.publicKey;
  assert.equal(manifest.keyId, c.keyId);
  c.close();
  rmSync(dir, { recursive: true, force: true });
  restore(target + '.manifest.json', dir, { trusted: pinned, passphrase: PASS });
  const reopened = new Control(dir);
  t.after(() => reopened.close());
  assert.equal(reopened.keyId, manifest.keyId);
  assert.equal(reopened.artifacts(task.id)[0].content, 'ok');
  assert.ok(verifyReceipt(reopened.get(task.id).receipt, reopened.registry()));
  assert.equal(reopened.registry().keys.filter(k => k.status === 'retired').length, 2);
  assert.equal(reopened.artifactKeys.keys.length, 3);
  assert.equal(reopened.verifyCheckpoint(reopened.checkpoint()).ok, true);
});

test('a backup verifies only against the pinned key that signed it', t => {
  const { c, dir } = fixture(t);
  evidence(c);
  const oldKey = c.publicKey;
  const first = join(dir, '..', 'sovereign-backup-pin-a-' + Date.now() + '.sqlite');
  cleanBackup(t, first);
  backup(dir, first, { passphrase: PASS });
  const rotated = c.rotateKey();
  const second = join(dir, '..', 'sovereign-backup-pin-b-' + Date.now() + '.sqlite');
  cleanBackup(t, second);
  backup(dir, second, { passphrase: PASS });
  assert.equal(verifyBackup(first + '.manifest.json', { trusted: oldKey }).keyId, keyId(oldKey));
  assert.throws(() => verifyBackup(first + '.manifest.json', { trusted: c.publicKey }), /different key than the trusted key/);
  assert.throws(() => verifyBackup(second + '.manifest.json', { trusted: oldKey }), /different key than the trusted key/);
  assert.equal(verifyBackup(second + '.manifest.json', { trusted: c.publicKey }).keyId, rotated.keyId);
  assert.equal(verifyBackup(first + '.manifest.json', { trusted: c.registry() }).keyId, keyId(oldKey));
  assert.equal(verifyBackup(second + '.manifest.json', { trusted: c.registry() }).keyId, rotated.keyId);
});

test('artifact identifiers and malformed ciphertext are rejected', t => {
  const { c } = fixture(t);
  const task = evidence(c);
  assert.throws(() => c.sealArtifact(task.id, 'a|b', 'x'), /not safe for authenticated binding/);
  assert.throws(() => c.sealArtifact('not-a-uuid', 'a.txt', 'x'), /not safe for authenticated binding/);
  for (const bad of ['enc:v2', 'enc:v2:', 'enc:v2:::', 'enc:v2:aes256-x:a:b:c', 'enc:v3:abc', 'plaintext', '']) {
    assert.throws(() => c.openArtifact(task.id, 'test.txt', bad), (e) => e instanceof Fault && e.status === 409, bad);
  }
  const next = c.create(spec()), claim = c.claim(['coding'], ['test']);
  assert.throws(() => c.finish(next.id, claim.lease, { outcome: 'succeeded', artifacts: [{ name: 'a|b', content: 'x' }] }), /Invalid artifact name/);
});

test('key files and backups are written with restrictive permissions', t => {
  const { dir } = fixture(t);
  const mode = path => statSync(path).mode & 0o777;
  assert.equal(mode(join(dir, 'signing.pem')), 0o600);
  assert.equal(mode(join(dir, 'keys.json')), 0o600);
  assert.equal(mode(join(dir, 'artifact-keys.json')), 0o600);
  chmodSync(join(dir, 'signing.pem'), 0o644);
  const reopened = new Control(dir);
  t.after(() => reopened.close());
  assert.equal(mode(join(dir, 'signing.pem')), 0o600, 'a loose key mode is tightened when the control plane opens');
  const target = join(dir, '..', 'sovereign-backup-perm-' + Date.now() + '.sqlite');
  cleanBackup(t, target);
  backup(dir, target, { passphrase: PASS });
  for (const file of [target, target + '.manifest.json', target + '.signing.enc.json', target + '.keys.json', target + '.artifact-keys.enc.json']) assert.equal(mode(file), 0o600, file);
});

test('revoked, malformed and substituted trust registries fail closed', t => {
  const { c, dir } = fixture(t);
  const receipt = evidence(c).receipt;
  const registry = c.registry();
  const revoked = JSON.parse(JSON.stringify(registry));
  revoked.keys[0].status = 'revoked'; revoked.keys[0].revokedAt = 1;
  assert.equal(verifyReceipt(receipt, revoked), false);
  assert.equal(c.verifyCheckpoint(c.checkpoint(), revoked).reason, 'untrusted_or_revoked_key');
  const substituted = JSON.parse(JSON.stringify(registry));
  substituted.keys[0].publicKey = registry.keys[0].publicKey.replace('A', 'B');
  assert.equal(verifyReceipt(receipt, substituted), false);
  for (const bad of [null, {}, { schema: 'hackasandbox.trust.v1', keys: 'x' }, { schema: 'other', keys: [] }]) assert.throws(() => validateTrustRegistry(bad), /Trust registry/);
  writeFileSync(join(dir, 'keys.json'), JSON.stringify({ schema: 'hackasandbox.trust.v1', keys: [{ keyId: registry.keys[0].keyId, publicKey: registry.keys[0].publicKey, status: 'weird' }] }));
  assert.throws(() => new Control(dir), /invalid key id, public key or status/);
});

test('v3 backups seal artifact keys, reject missing roles and preserve v2 restore compatibility', async t => {
  const { c, dir } = fixture(t);
  const task=evidence(c);
  const target=join(dir,'backup.sqlite');
  const manifest=backup(dir,target,{passphrase:PASS});
  const keyBytes=readFileSync(join(dir,'artifact-keys.json'));
  const actualKey=JSON.parse(keyBytes).keys[0].key;
  const artifactSidecar=target+'.artifact-keys.enc.json';
  assert.equal(JSON.parse(readFileSync(artifactSidecar)).schema,'hackasandbox.sealed.v1');
  assert.ok(!readFileSync(artifactSidecar,'utf8').includes(actualKey));
  assert.equal(existsSync(target+'.artifact-keys.json'),false);
  const {createHash,sign}=await import('node:crypto');
  const {canonical}=await import('../core.mjs');
  const {signature,...body}=manifest;
  assert.ok(signature);
  const manifestPath=target+'.manifest.json';
  const writeManifest=body=>writeFileSync(manifestPath,JSON.stringify({...body,signature:sign(null,Buffer.from(canonical(body)),c.key).toString('base64')}));
  writeManifest({...body,files:body.files.filter(f=>f.role!=='artifact-keys')});
  assert.throws(()=>verifyBackup(manifestPath,{trusted:c.publicKey}),/must contain/);
  writeManifest({...body,files:[...body.files,body.files[0]]});
  assert.throws(()=>verifyBackup(manifestPath,{trusted:c.publicKey}),/duplicate file role/);
  // Legacy-format fixture is the actual RC2/RC3 sidecar representation; never generate it in production.
  const legacy=target+'.artifact-keys.json';
  writeFileSync(legacy,keyBytes,{mode:0o600});
  writeManifest({...body,schema:'hackasandbox.backup.v2',files:body.files.map(f=>f.role==='artifact-keys'?{role:f.role,name:'backup.sqlite.artifact-keys.json',bytes:keyBytes.length,sha256:createHash('sha256').update(keyBytes).digest('hex')}:f)});
  const restored=join(dir,'legacy-restored');
  restore(manifestPath,restored,{trusted:c.publicKey,passphrase:PASS});
  const reopened=new Control(restored);
  try{assert.equal(reopened.artifacts(task.id)[0].content,'ok');}finally{reopened.close();}
});
