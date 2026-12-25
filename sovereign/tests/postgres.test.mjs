import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Control, verifyAuditChain } from '../core.mjs';
import { appliedMigrations, connect, migrate, rollback, syncControl, verifyMirror } from '../pg-migrate.mjs';

const url = process.env.SOVEREIGN_PG_URL;
const skip = url ? false : 'SOVEREIGN_PG_URL is not set; the PostgreSQL mirror test needs a real server';

const spec = (project = 'demo') => ({ project, repository: 'owner/repo', commit: 'a'.repeat(40), module: 'coding', prompt: 'Fix the test', capabilities: ['read', 'edit', 'test'], network: 'deny', budgetSeconds: 300 });

function controlFixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sovereign-pg-'));
  const c = new Control(dir);
  t.after(() => { try { c.close(); } catch {} rmSync(dir, { recursive: true, force: true }); });
  return { c, sqlite: join(dir, 'control.sqlite') };
}

async function reset(client) {
  await client.query('DROP TABLE IF EXISTS sovereign_audit, sovereign_artifacts, sovereign_tasks, sovereign_migrations CASCADE');
}

test('postgres migrations apply, roll back and re-apply', { skip }, async t => {
  const client = await connect(url);
  t.after(() => client.end());
  await reset(client);
  assert.deepEqual(await migrate(client), ['001_control_tables', '002_control_indexes']);
  assert.deepEqual(await appliedMigrations(client), ['001_control_tables', '002_control_indexes']);
  assert.deepEqual(await migrate(client), [], 'a second migrate is a no-op');
  assert.deepEqual(await rollback(client, 1), ['002_control_indexes']);
  const { rows: indexes } = await client.query("SELECT indexname FROM pg_indexes WHERE indexname = 'sovereign_tasks_state'");
  assert.equal(indexes.length, 0, 'rolling back the index migration drops the indexes');
  assert.deepEqual(await rollback(client, 5), ['001_control_tables']);
  const { rows: tables } = await client.query("SELECT tablename FROM pg_tables WHERE tablename LIKE 'sovereign_%' AND tablename <> 'sovereign_migrations'");
  assert.equal(tables.length, 0, 'rolling back the table migration drops the control tables');
  assert.deepEqual(await migrate(client), ['001_control_tables', '002_control_indexes']);
  await assert.rejects(() => rollback(client, 0), /positive integer/);
});

test('control state mirrors into postgres with a verified audit chain', { skip }, async t => {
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

test('concurrent syncs serialise through the advisory lock and stay consistent', { skip }, async t => {
  const client = await connect(url);
  const second = await connect(url);
  t.after(() => Promise.all([client.end(), second.end()]));
  await reset(client);
  await migrate(client);
  const { c, sqlite } = controlFixture(t);
  for (let i = 0; i < 3; i++) c.create(spec('p' + i));
  const results = await Promise.all([syncControl(client, sqlite), syncControl(second, sqlite), syncControl(client, sqlite)]);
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
  await rollback(client, 2);
  await assert.rejects(() => verifyMirror(client, cleanPath), /relation .* does not exist|does not exist/);
});
