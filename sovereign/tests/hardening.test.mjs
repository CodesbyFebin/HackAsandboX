import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Control, Fault, keyId, verifyReceipt, verifyAuditChain } from '../core.mjs';
import { server } from '../server.mjs';
import { backup, restore, verifyBackup } from '../backup.mjs';
import { reapOrphanContainers, containerLabels, OWNER_LABEL, ORPHAN_GRACE_MINUTES } from '../worker.mjs';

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
  writeFileSync(join(dir, 'keys.json'), JSON.stringify(registry));
  assert.equal(verifyReceipt(first.receipt, c.registry()), false, 'a swapped key does not match its key id');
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

test('backup and restore round-trips tasks, evidence, signing identity and audit head', t => {
  const { c, dir } = fixture(t);
  const task = evidence(c);
  const before = { tasks: c.list(), audit: c.audit(), keyId: c.keyId, publicKey: c.publicKey };
  const target = join(dir, '..', 'sovereign-backup-' + Date.now() + '.sqlite');
  t.after(() => { for (const f of [target, target + '.manifest.json', target + '.key.pem', target + '.keys.json']) rmSync(f, { force: true }); });
  const manifest = backup(dir, target);
  assert.equal(manifest.schema, 'hackasandbox.backup.v1');
  assert.deepEqual(manifest.counts, { tasks: 1, artifacts: 1, audit: 3 });
  assert.equal(manifest.keyId, before.keyId);
  assert.throws(() => backup(dir, target), /already exists/);
  assert.equal(verifyBackup(target + '.manifest.json').keyId, before.keyId);
  c.close();
  rmSync(dir, { recursive: true, force: true });
  const restored = restore(target + '.manifest.json', dir);
  assert.deepEqual(restored.auditHead, manifest.auditHead);
  const reopened = new Control(dir);
  t.after(() => reopened.close());
  assert.equal(reopened.keyId, before.keyId);
  assert.equal(reopened.publicKey, before.publicKey);
  assert.deepEqual(reopened.list(), before.tasks);
  assert.deepEqual(reopened.audit(), before.audit);
  assert.ok(verifyReceipt(reopened.get(task.id).receipt, reopened.registry()));
  assert.equal(verifyAuditChain(reopened.audit()).ok, true);
  assert.equal(reopened.verifyCheckpoint(reopened.checkpoint()).ok, true);
  assert.equal(reopened.artifacts(task.id)[0].content, 'ok');
  assert.equal(existsSync(join(dir, 'keys.json')), true);
});

test('restore rejects tampered bytes and requires force to replace a live database', t => {
  const { c, dir } = fixture(t);
  evidence(c);
  const target = join(dir, '..', 'sovereign-backup-tamper-' + Date.now() + '.sqlite');
  t.after(() => { for (const f of [target, target + '.manifest.json', target + '.key.pem', target + '.keys.json']) rmSync(f, { force: true }); });
  backup(dir, target);
  const bytes = readFileSync(target);
  bytes[bytes.length - 1] ^= 0xff;
  writeFileSync(target, bytes);
  assert.throws(() => verifyBackup(target + '.manifest.json'), /do not match the manifest/);
  assert.throws(() => restore(target + '.manifest.json', dir, { force: true }), /do not match the manifest/);
  assert.equal(c.get(c.list()[0].id).state, 'awaiting_approval', 'the live database is untouched by a failed restore');
  const clean = join(dir, '..', 'sovereign-backup-clean-' + Date.now() + '.sqlite');
  t.after(() => { for (const f of [clean, clean + '.manifest.json', clean + '.key.pem', clean + '.keys.json']) rmSync(f, { force: true }); });
  backup(dir, clean);
  assert.throws(() => restore(clean + '.manifest.json', dir), /pass --force/);
  assert.equal(restore(clean + '.manifest.json', dir, { force: true }).counts.tasks, 1);
});

test('orphan containers from an interrupted worker are reconciled by label and age', async () => {
  const calls = [];
  const fake = async (cmd, args) => { calls.push([cmd, ...args]); return args[0] === 'ps' ? { stdout: 'abc123\ndef456\n' } : { stdout: '' }; };
  const reaped = await reapOrphanContainers(fake);
  assert.deepEqual(reaped, ['abc123', 'def456']);
  assert.deepEqual(calls[0], ['docker', 'ps', '-a', '--quiet', '--filter', 'label=' + OWNER_LABEL, '--filter', 'until=' + ORPHAN_GRACE_MINUTES + 'm']);
  assert.deepEqual(calls[1], ['docker', 'rm', '-f', 'abc123']);
  assert.deepEqual(calls[2], ['docker', 'rm', '-f', 'def456']);
  assert.equal(calls.length, 3);
  await assert.rejects(() => reapOrphanContainers(fake, { graceMinutes: 5 }), /at least 60 minutes/);
  await assert.rejects(() => reapOrphanContainers(async () => { throw Error('docker missing'); }), /docker missing/);
  const labels = containerLabels('task-1', 'worker-1');
  assert.deepEqual(labels, ['--label', OWNER_LABEL, '--label', 'hackasandbox.task=task-1', '--label', 'hackasandbox.worker=worker-1']);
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
