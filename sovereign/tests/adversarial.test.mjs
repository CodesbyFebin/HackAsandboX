import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Control, Fault, validateTask } from '../core.mjs';
import { server } from '../server.mjs';

const spec = (patch = {}) => ({ project: 'demo', repository: 'owner/repo', commit: 'a'.repeat(40), module: 'coding', prompt: 'Fix the test', capabilities: ['read', 'edit', 'test'], network: 'deny', budgetSeconds: 300, ...patch });
function fixture(t) { const dir = mkdtempSync(join(tmpdir(), 'sovereign-adv-')); const c = new Control(dir); t.after(() => { try { c.close(); } catch {} rmSync(dir, { recursive: true, force: true }); }); return { c, dir }; }
function evidence(c, name = 'test.txt', content = 'ok') { const task = c.create(spec()); const claim = c.claim(['coding'], ['test']); c.finish(task.id, claim.lease, { outcome: 'succeeded', artifacts: [{ name, content }] }); return c.get(task.id); }

test('task specs reject ref escalation, mutable refs, network access and bad identities', () => {
  const bad = [
    { commit: 'main' }, { commit: 'HEAD' }, { commit: 'a'.repeat(39) }, { commit: 'a'.repeat(41) },
    { repository: '../etc/passwd' }, { repository: 'owner/repo/extra' }, { repository: '/abs/repo' },
    { network: 'allow' }, { capabilities: ['shell'] }, { capabilities: [] }, { capabilities: ['read', 'read'] },
    { module: 'unknown' }, { module: 'security' }, { budgetSeconds: 0 }, { budgetSeconds: 3601 }, { budgetSeconds: 1.5 },
    { prompt: '' }, { project: '' }, { project: 'x'.repeat(81) },
  ];
  for (const patch of bad) assert.throws(() => validateTask(spec(patch)), Fault, JSON.stringify(patch));
  assert.ok(validateTask(spec()));
});

test('artifact names cannot escape the store or break the authenticated binding', t => {
  const { c } = fixture(t);
  const task = c.create(spec()), claim = c.claim(['coding'], ['test']);
  for (const name of ['../escape', '..', '.', 'a/b', 'a\\b', 'a|b', 'a:b', 'x'.repeat(121), 'name with space', 'nul\u0000byte']) {
    assert.throws(() => c.finish(task.id, claim.lease, { outcome: 'succeeded', artifacts: [{ name, content: 'x' }] }), /Invalid artifact name/, name);
  }
  assert.equal(c.finish(task.id, claim.lease, { outcome: 'succeeded', artifacts: [{ name: 'ok.txt', content: 'x' }] }).state, 'awaiting_approval');
});

test('oversized artifacts, duplicate names and extra artifacts are refused', t => {
  const { c } = fixture(t);
  const task = c.create(spec()), claim = c.claim(['coding'], ['test']);
  assert.throws(() => c.finish(task.id, claim.lease, { outcome: 'succeeded', artifacts: [{ name: 'big.txt', content: 'x'.repeat(200001) }] }), /UTF-8 artifact content required/);
  assert.throws(() => c.finish(task.id, claim.lease, { outcome: 'succeeded', artifacts: [{ name: 'a.txt', content: 'x' }, { name: 'a.txt', content: 'y' }] }), /Duplicate names/);
  assert.throws(() => c.finish(task.id, claim.lease, { outcome: 'succeeded', artifacts: Array.from({ length: 21 }, (_, i) => ({ name: `f${i}.txt`, content: 'x' })) }), /Up to 20 artifacts/);
  assert.throws(() => c.finish(task.id, claim.lease, { outcome: 'succeeded', artifacts: [{ name: 'a.txt', content: 'x'.repeat(300000) }] }), /UTF-8 artifact content required/);
});

test('leases fence a stale or replayed worker', t => {
  const { c } = fixture(t);
  c.create(spec());
  const claim = c.claim(['coding'], ['test']);
  assert.throws(() => c.heartbeat(claim.id, 'wrong-lease'), (e) => e instanceof Fault && e.status === 409);
  assert.throws(() => c.finish(claim.id, 'wrong-lease', { outcome: 'succeeded', artifacts: [] }), (e) => e.status === 409);
  assert.equal(c.finish(claim.id, claim.lease, { outcome: 'succeeded', artifacts: [] }).state, 'awaiting_approval');
  assert.throws(() => c.finish(claim.id, claim.lease, { outcome: 'succeeded', artifacts: [] }), (e) => e.status === 409, 'a finished task cannot be finished again');
  assert.equal(c.claim(['coding'], ['test']), null);
});

test('approvals are single-use, bound to the manifest and expire', () => {
  let now = 1_000_000;
  const dir = mkdtempSync(join(tmpdir(), 'sovereign-adv-'));
  const c = new Control(dir, { now: () => now });
  try {
    const task = evidence(c);
    assert.throws(() => c.approve(task.id, { manifestDigest: 'f'.repeat(64), decision: 'approve' }), /bind the current manifest/);
    assert.throws(() => c.approve(task.id, { manifestDigest: task.receipt.manifestDigest, decision: 'maybe' }), /Decision required/);
    const approved = c.approve(task.id, { manifestDigest: task.receipt.manifestDigest, decision: 'approve' });
    const { nonce, manifestDigest } = approved.approval;
    assert.throws(() => c.consume(task.id, { nonce: 'wrong', manifestDigest }), /Approval expired, consumed or mismatched/);
    assert.throws(() => c.consume(task.id, { nonce, manifestDigest: 'f'.repeat(64) }), /Approval expired, consumed or mismatched/);
    const exported = c.consume(task.id, { nonce, manifestDigest });
    assert.equal(exported.artifacts[0].content, 'ok');
    assert.throws(() => c.consume(task.id, { nonce, manifestDigest }), /Approval expired, consumed or mismatched/, 'a replayed approval is refused');
    const second = evidence(c);
    const again = c.approve(second.id, { manifestDigest: second.receipt.manifestDigest, decision: 'approve' });
    now += 301000;
    assert.throws(() => c.consume(second.id, again.approval), /Approval expired, consumed or mismatched/);
  } finally { c.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('the data directory refuses symlinks and foreign files', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sovereign-adv-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const real = mkdtempSync(join(tmpdir(), 'sovereign-adv-real-'));
  t.after(() => rmSync(real, { recursive: true, force: true }));
  const link = join(dir, 'linked');
  symlinkSync(real, link);
  assert.throws(() => new Control(link), /must not be a symlink/);
  const c = new Control(dir);
  c.close();
  rmSync(join(dir, 'signing.pem'));
  symlinkSync(join(real, 'elsewhere.pem'), join(dir, 'signing.pem'));
  writeFileSync(join(real, 'elsewhere.pem'), 'not a key');
  assert.throws(() => new Control(dir), /Signing key must be a regular file/);
});

test('the HTTP surface refuses token confusion, cross-origin writes and prototype pollution', async t => {
  const { c } = fixture(t);
  const operatorToken = 'o'.repeat(32), workerToken = 'w'.repeat(32);
  const app = server(c, { operatorToken, workerToken });
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => app.close(resolve)));
  const url = 'http://127.0.0.1:' + app.address().port;
  const post = (path, token, body, origin) => fetch(url + path, { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json', ...(origin ? { Origin: origin } : {}) }, body: JSON.stringify(body) });
  assert.equal((await post('/v1/tasks', workerToken, spec())).status, 403, 'a worker token cannot create tasks');
  assert.equal((await post('/v1/worker/claim', operatorToken, {})).status, 403, 'an operator token cannot claim work');
  assert.equal((await post('/v1/tasks', operatorToken, spec(), 'http://evil.invalid')).status, 403, 'cross-origin writes are refused');
  assert.equal((await fetch(url + '/v1/status')).status, 401, 'no token means no access');
  const polluted = await post('/v1/tasks', operatorToken, JSON.parse('{"__proto__":{"admin":true},"project":"demo","repository":"owner/repo","commit":"' + 'a'.repeat(40) + '","module":"coding","prompt":"x","capabilities":["test"],"network":"deny","budgetSeconds":10}'));
  assert.equal(polluted.status, 201, 'an unknown property is ignored, not merged into the prototype');
  assert.equal({}.admin, undefined, 'the server process prototype is untouched');
  const wrongType = await post('/v1/tasks', operatorToken, { ...spec(), commit: 12345 });
  assert.equal(wrongType.status, 400);
  const huge = await fetch(url + '/v1/tasks', { method: 'POST', headers: { Authorization: 'Bearer ' + operatorToken, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...spec(), prompt: 'x'.repeat(800001) }) });
  assert.equal(huge.status, 413, 'an oversized body is refused');
});

test('evidence export is refused when stored bytes no longer match the manifest', t => {
  const { c } = fixture(t);
  const task = evidence(c);
  const approved = c.approve(task.id, { manifestDigest: task.receipt.manifestDigest, decision: 'approve' });
  c.db.prepare('UPDATE artifacts SET content = ? WHERE task = ?').run('tampered', task.id);
  assert.throws(() => c.consume(task.id, approved.approval), /Stored evidence is incomplete or changed/);
  assert.equal(c.get(task.id).state, 'approved', 'the approval is not consumed by a failed export');
});
