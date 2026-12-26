import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Control, verifyAuditChain } from '../core.mjs';
import { appliedMigrations, connect, migrate, readControl, rollback, syncControl, verifyMirror } from '../pg-migrate.mjs';

const url = process.env.SOVEREIGN_PG_URL;
const skip = url ? false : 'SOVEREIGN_PG_URL is not set; the PostgreSQL mirror test needs a real server';
const ALL = ['001_control_tables', '002_control_indexes', '003_sync_state'];

const spec = (project = 'demo') => ({ project, repository: 'owner/repo', commit: 'a'.repeat(40), module: 'coding', prompt: 'Fix the test', capabilities: ['read', 'edit', 'test'], network: 'deny', budgetSeconds: 300 });

function controlFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sovereign-pg-'));
  const c = new Control(dir);
  t.after(() => { try { c.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });
  return { c, sqlite: join(dir, 'control.sqlite'), dir };
}

async function reset(client) {
  await client.query('DROP TABLE IF EXISTS sovereign_audit, sovereign_artifacts, sovereign_tasks, sovereign_sync_state, sovereign_migrations CASCADE');
}

test('postgres migrations apply, roll back with a guard and re-apply', { skip }, async t => {
  const client = await connect(url);
  t.after(() => client.end());
  await reset(client);
  assert.deepEqual(await migrate(client), ALL);
  assert.deepEqual(await appliedMigrations(client), ALL);
  assert.deepEqual(await migrate(client), [], 'a second migrate is a no-op');
  await assert.rejects(() => rollback(client, 1), /Refusing to drop mirrored data \(003_sync_state\) without allowDestructive/, 'the sync-state table carries fencing history');
  assert.deepEqual(await rollback(client, 1, { allowDestructive: true }), ['003_sync_state']);
  assert.deepEqual(await rollback(client, 1), ['002_control_indexes']);
  const { rows: indexes } = await client.query("SELECT indexname FROM pg_indexes WHERE indexname = 'sovereign_tasks_state'");
  assert.equal(indexes.length, 0, 'rolling back the index migration drops the indexes');
  await assert.rejects(() => rollback(client, 1), /Refusing to drop mirrored data \(001_control_tables\) without allowDestructive/);
  assert.deepEqual(await appliedMigrations(client), ['001_control_tables'], 'the guarded rollback changed nothing');
  assert.deepEqual(await rollback(client, 1, { allowDestructive: true }), ['001_control_tables']);
  const { rows: tables } = await client.query("SELECT tablename FROM pg_tables WHERE tablename LIKE 'sovereign_%' AND tablename <> 'sovereign_migrations'");
  assert.equal(tables.length, 0, 'rolling back the table migration drops the control tables');
  assert.deepEqual(await migrate(client), ALL);
  await assert.rejects(() => rollback(client, 0), /positive integer/);
});

test('concurrent migrations serialise through the shared advisory lock', { skip }, async t => {
  const clients = await Promise.all([connect(url), connect(url), connect(url)]);
  t.after(() => Promise.all(clients.map(c => c.end())));
  await reset(clients[0]);
  const results = await Promise.all(clients.map(c => migrate(c)));
  assert.deepEqual(results.flat().sort(), [...ALL].sort(), 'each migration is applied exactly once');
  assert.deepEqual(await appliedMigrations(clients[0]), ALL);
});

test('control state mirrors into postgres with content-level verification', { skip }, async t => {
  const client = await connect(url);
  t.after(() => client.end());
  await reset(client);
  await migrate(client);
  const { c, sqlite } = controlFixture(t);
  const first = c.create(spec('alpha'));
  const claim = c.claim(['coding'], ['test']);
  c.finish(claim.id, claim.lease, { outcome: 'succeeded', artifacts: [{ name: 'test.txt', content: 'ok' }] });
  c.create(spec('beta'));
  const result = await syncControl(client, sqlite);
  assert.deepEqual(result.counts, { tasks: { source: 2, mirror: 2 }, artifacts: { source: 1, mirror: 1 }, audit: { source: 4, mirror: 4 } });
  const { rows: tasks } = await client.query('SELECT id, state, spec FROM sovereign_tasks ORDER BY created, id');
  assert.equal(tasks[0].id, first.id);
  assert.equal(tasks[0].spec.project, 'alpha');
  assert.equal(tasks[0].state, 'awaiting_approval');
  const { rows: audit } = await client.query('SELECT seq, at, task, event, previous, hash FROM sovereign_audit ORDER BY seq');
  assert.equal(verifyAuditChain(audit).ok, true);
  assert.equal(audit.at(-1).hash, c.audit().at(-1).hash, 'the mirrored audit head matches the source');
  assert.deepEqual(await verifyMirror(client, sqlite), result);
  const again = await syncControl(client, sqlite);
  assert.deepEqual(again.counts.tasks, { source: 2, mirror: 2 }, 'sync is idempotent');
});

test('mirror verification detects changed task and artifact content', { skip }, async t => {
  const client = await connect(url);
  t.after(() => client.end());
  await reset(client);
  await migrate(client);
  const { c, sqlite } = controlFixture(t);
  c.create(spec());
  const claim = c.claim(['coding'], ['test']);
  c.finish(claim.id, claim.lease, { outcome: 'succeeded', artifacts: [{ name: 'test.txt', content: 'ok' }] });
  await syncControl(client, sqlite);
  await client.query("UPDATE sovereign_artifacts SET content = 'tampered'");
  await assert.rejects(() => verifyMirror(client, sqlite), /Mirror content mismatch in artifacts/);
  await syncControl(client, sqlite);
  await client.query("UPDATE sovereign_tasks SET state = 'cancelled'");
  await assert.rejects(() => verifyMirror(client, sqlite), /Mirror content mismatch in tasks/);
  await syncControl(client, sqlite);
  await client.query("UPDATE sovereign_audit SET event = 'forged' WHERE seq = 1");
  await assert.rejects(() => verifyMirror(client, sqlite), /Mirror content mismatch in audit|audit chain is broken/);
  await syncControl(client, sqlite);
  assert.deepEqual((await verifyMirror(client, sqlite)).counts.tasks, { source: 1, mirror: 1 });
});

test('an older snapshot is refused after a newer one was mirrored', { skip }, async t => {
  const client = await connect(url);
  t.after(() => client.end());
  await reset(client);
  await migrate(client);
  const { c, sqlite, dir } = controlFixture(t);
  c.create(spec('first'));
  const older = join(dir, 'older.sqlite');
  c.db.exec(`VACUUM INTO '${older}'`);
  c.create(spec('second'));
  await syncControl(client, sqlite);
  assert.equal((await client.query('SELECT count(*)::int AS n FROM sovereign_tasks')).rows[0].n, 2);
  await assert.rejects(() => syncControl(client, older), /Stale snapshot: source audit seq \d+ is behind the mirrored seq \d+/);
  assert.equal((await client.query('SELECT count(*)::int AS n FROM sovereign_tasks')).rows[0].n, 2, 'the stale snapshot did not change the mirror');
  const { rows: state } = await client.query("SELECT source_head_seq, source_head_hash FROM sovereign_sync_state WHERE id = 'control'");
  assert.equal(state[0].source_head_seq, c.audit().at(-1).seq);
  assert.equal(state[0].source_head_hash, c.audit().at(-1).hash);
});

test('rows deleted in the source are reconciled out of the mirror', { skip }, async t => {
  const client = await connect(url);
  t.after(() => client.end());
  await reset(client);
  await migrate(client);
  const { c, sqlite } = controlFixture(t);
  c.create(spec());
  const claim = c.claim(['coding'], ['test']);
  c.finish(claim.id, claim.lease, { outcome: 'succeeded', artifacts: [{ name: 'a.txt', content: 'a' }, { name: 'b.txt', content: 'b' }] });
  await syncControl(client, sqlite);
  assert.equal((await client.query('SELECT count(*)::int AS n FROM sovereign_artifacts')).rows[0].n, 2);
  c.db.prepare('DELETE FROM artifacts WHERE name = ?').run('b.txt');
  const result = await syncControl(client, sqlite);
  assert.deepEqual(result.counts.artifacts, { source: 1, mirror: 1 });
  const { rows } = await client.query('SELECT name FROM sovereign_artifacts');
  assert.deepEqual(rows.map(r => r.name), ['a.txt']);
  c.db.prepare('DELETE FROM artifacts').run();
  c.db.prepare('DELETE FROM tasks').run();
  const empty = await syncControl(client, sqlite);
  assert.deepEqual(empty.counts.tasks, { source: 0, mirror: 0 });
  assert.equal((await client.query('SELECT count(*)::int AS n FROM sovereign_audit')).rows[0].n, 3, 'audit history is preserved');
});

test('the source snapshot is one consistent SQLite read transaction', { skip }, async t => {
  const { c, sqlite } = controlFixture(t);
  c.create(spec('committed'));
  const writer = new DatabaseSync(sqlite);
  t.after(() => { try { writer.close(); } catch {} });
  writer.exec('BEGIN IMMEDIATE');
  writer.prepare("INSERT INTO tasks(id,spec,state,created,deadline) VALUES (?,?,?,?,?)").run('00000000-0000-4000-8000-000000000000', JSON.stringify(spec('uncommitted')), 'queued', Date.now(), Date.now() + 1000);
  const snapshot = readControl(sqlite);
  assert.deepEqual(snapshot.tasks.map(x => JSON.parse(x.spec).project), ['committed'], 'an uncommitted write is not part of the snapshot');
  writer.exec('ROLLBACK');
  assert.equal(readControl(sqlite).tasks.length, 1);
});

test('concurrent syncs serialise through the advisory lock and stay consistent', { skip }, async t => {
  const client = await connect(url);
  const [second, third] = await Promise.all([connect(url), connect(url)]);
  t.after(() => Promise.all([client.end(), second.end(), third.end()]));
  await reset(client);
  await migrate(client);
  const { c, sqlite } = controlFixture(t);
  for (let i = 0; i < 3; i++) c.create(spec('p' + i));
  const results = await Promise.all([syncControl(client, sqlite), syncControl(second, sqlite), syncControl(third, sqlite)]);
  for (const r of results) assert.equal(r.counts.audit.mirror, c.audit().length);
  const { rows } = await client.query('SELECT count(*)::int AS n FROM sovereign_tasks');
  assert.equal(rows[0].n, 3);
  const { rows: audit } = await client.query('SELECT seq, at, task, event, previous, hash FROM sovereign_audit ORDER BY seq');
  assert.equal(verifyAuditChain(audit).ok, true);
});

test('a broken source audit chain is refused and a rolled-back mirror fails verification', { skip }, async t => {
  const client = await connect(url);
  t.after(() => client.end());
  await reset(client);
  await migrate(client);
  const { c, sqlite } = controlFixture(t);
  c.create(spec());
  await syncControl(client, sqlite);
  c.db.prepare('UPDATE audit SET event=? WHERE seq=1').run('forged');
  await assert.rejects(() => syncControl(client, sqlite), /audit chain is broken/);
  c.close();
  const { c: clean, sqlite: cleanPath } = controlFixture(t);
  clean.create(spec());
  await reset(client);
  await migrate(client);
  await syncControl(client, cleanPath);
  await rollback(client, 3, { allowDestructive: true });
  await assert.rejects(() => verifyMirror(client, cleanPath), /does not exist/);
});

test('a longer but divergent audit chain is refused by the head anchor', { skip }, async t => {
  const client = await connect(url);
  t.after(() => client.end());
  await reset(client);
  await migrate(client);
  const first = controlFixture(t);
  first.c.create(spec('alpha'));
  await syncControl(client, first.sqlite);
  const second = controlFixture(t);
  for (let i = 0; i < 3; i++) second.c.create(spec('beta' + i));
  assert.ok(second.c.audit().at(-1).seq > first.c.audit().at(-1).seq, 'the second chain is longer');
  await assert.rejects(() => syncControl(client, second.sqlite), /Diverged snapshot: the previously mirrored audit head \(seq \d+\) is not in the incoming chain/);
  const { rows } = await client.query('SELECT count(*)::int AS n FROM sovereign_tasks');
  assert.equal(rows[0].n, 1, 'the divergent chain did not touch the mirror');
  const { rows: state } = await client.query("SELECT source_head_hash FROM sovereign_sync_state WHERE id = 'control'");
  assert.equal(state[0].source_head_hash, first.c.audit().at(-1).hash);
});

test('migrations and syncs share one advisory lock', { skip }, async t => {
  const holder = await connect(url);
  const worker = await connect(url);
  t.after(() => Promise.all([holder.end(), worker.end()]));
  await reset(holder);
  await migrate(holder);
  const { c, sqlite } = controlFixture(t);
  c.create(spec());
  await holder.query('BEGIN');
  await holder.query("SELECT pg_advisory_xact_lock(hashtext('sovereign-control'))");
  const pending = syncControl(worker, sqlite);
  const outcome = await Promise.race([pending.then(() => 'done'), new Promise(resolve => setTimeout(() => resolve('blocked'), 300))]);
  assert.equal(outcome, 'blocked', 'a sync waits while the shared lock is held by a schema transaction');
  await holder.query('COMMIT');
  const result = await pending;
  assert.equal(result.counts.tasks.mirror, 1);
});

test('a sync verifies the snapshot it applied while the source keeps changing', { skip }, async t => {
  const client = await connect(url);
  t.after(() => client.end());
  await reset(client);
  await migrate(client);
  const { c, sqlite } = controlFixture(t);
  c.create(spec('seed'));
  const writer = (async () => { for (let i = 0; i < 8; i++) { c.create(spec('w' + i)); await new Promise(resolve => setTimeout(resolve, 5)); } })();
  const result = await syncControl(client, sqlite);
  assert.deepEqual(result.counts.tasks, { source: result.counts.tasks.mirror, mirror: result.counts.tasks.mirror }, 'the verification matches the snapshot that was applied');
  await writer;
  const final = await syncControl(client, sqlite);
  assert.deepEqual(final.counts.tasks, { source: 9, mirror: 9 });
  assert.deepEqual(await verifyMirror(client, sqlite), final);
});
