#!/usr/bin/env node
// PostgreSQL mirror for the Sovereign control store: versioned migrations, guarded rollback and a fenced,
// content-verified copy of the SQLite control database (tasks, artifacts, audit chain). SQLite stays the source of truth.
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { canonical, verifyAuditChain } from './core.mjs';

pg.types.setTypeParser(20, value => Number(value));

// One advisory lock serialises schema changes and mirror syncs against each other (PG04, PG08).
const CONTROL_LOCK = 'sovereign-control';

export const MIGRATIONS = [
  {
    id: '001_control_tables',
    destructive: true,
    up: `CREATE TABLE IF NOT EXISTS sovereign_tasks(id text PRIMARY KEY, spec jsonb NOT NULL, state text NOT NULL, created bigint NOT NULL, deadline bigint NOT NULL, lease text, lease_until bigint, receipt jsonb, approval jsonb);
         CREATE TABLE IF NOT EXISTS sovereign_artifacts(task text NOT NULL REFERENCES sovereign_tasks(id) ON DELETE CASCADE, name text NOT NULL, content text NOT NULL, PRIMARY KEY(task, name));
         CREATE TABLE IF NOT EXISTS sovereign_audit(seq bigint PRIMARY KEY, at bigint NOT NULL, task text NOT NULL, event text NOT NULL, previous text NOT NULL, hash text NOT NULL);`,
    down: `DROP TABLE IF EXISTS sovereign_audit; DROP TABLE IF EXISTS sovereign_artifacts; DROP TABLE IF EXISTS sovereign_tasks;`,
  },
  {
    id: '002_control_indexes',
    up: `CREATE INDEX IF NOT EXISTS sovereign_tasks_state ON sovereign_tasks(state);
         CREATE INDEX IF NOT EXISTS sovereign_audit_task ON sovereign_audit(task);`,
    down: `DROP INDEX IF EXISTS sovereign_audit_task; DROP INDEX IF EXISTS sovereign_tasks_state;`,
  },
  {
    id: '003_sync_state',
    destructive: true,
    up: `CREATE TABLE IF NOT EXISTS sovereign_sync_state(id text PRIMARY KEY, source_head_seq bigint NOT NULL, source_head_hash text NOT NULL, synced_at timestamptz NOT NULL DEFAULT now());`,
    down: `DROP TABLE IF EXISTS sovereign_sync_state;`,
  },
];

async function ensureLedger(client) {
  await client.query('CREATE TABLE IF NOT EXISTS sovereign_migrations(id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
}

export async function appliedMigrations(client) {
  await ensureLedger(client);
  const { rows } = await client.query('SELECT id FROM sovereign_migrations ORDER BY id');
  return rows.map(r => r.id);
}

// One transaction, one advisory lock: concurrent migrate calls serialise and never apply a migration twice.
export async function migrate(client) {
  await client.query('BEGIN');
  try {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [CONTROL_LOCK]);
    const applied = new Set(await appliedMigrations(client));
    const done = [];
    for (const migration of MIGRATIONS) {
      if (applied.has(migration.id)) continue;
      await client.query(migration.up);
      await client.query('INSERT INTO sovereign_migrations(id) VALUES ($1)', [migration.id]);
      done.push(migration.id);
    }
    await client.query('COMMIT');
    return done;
  } catch (e) { await client.query('ROLLBACK'); throw e; }
}

// Reverting a migration that drops mirrored data needs an explicit confirmation; everything else is refused.
export async function rollback(client, steps = 1, { allowDestructive = false } = {}) {
  if (!Number.isSafeInteger(steps) || steps < 1) throw Error('steps must be a positive integer');
  await client.query('BEGIN');
  try {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [CONTROL_LOCK]);
    const applied = await appliedMigrations(client);
    const pending = applied.slice(-steps).reverse();
    const destructive = pending.map(id => MIGRATIONS.find(m => m.id === id)).filter(m => m?.destructive);
    if (destructive.length && !allowDestructive) throw Error('Refusing to drop mirrored data (' + destructive.map(m => m.id).join(', ') + ') without allowDestructive');
    const reverted = [];
    for (const id of pending) {
      const migration = MIGRATIONS.find(m => m.id === id);
      if (!migration) throw Error('Unknown applied migration: ' + id);
      await client.query(migration.down);
      await client.query('DELETE FROM sovereign_migrations WHERE id = $1', [id]);
      reverted.push(id);
    }
    await client.query('COMMIT');
    return reverted;
  } catch (e) { await client.query('ROLLBACK'); throw e; }
}

// One SQLite read transaction = one consistent snapshot, even while another connection is writing.
export function readControl(sqlitePath) {
  const db = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    db.exec('BEGIN');
    try {
      return {
        tasks: db.prepare('SELECT * FROM tasks ORDER BY id').all(),
        artifacts: db.prepare('SELECT * FROM artifacts ORDER BY task, name').all(),
        audit: db.prepare('SELECT * FROM audit ORDER BY seq').all(),
      };
    } finally { db.exec('COMMIT'); }
  } finally { db.close(); }
}

const sha256 = value => createHash('sha256').update(value).digest('hex');
const asJson = value => typeof value === 'string' ? JSON.parse(value) : value;
const taskDigest = t => sha256(canonical({ id: t.id, spec: asJson(t.spec), state: t.state, created: t.created, deadline: t.deadline, lease: t.lease, lease_until: t.lease_until ?? t.leaseUntil ?? null, receipt: asJson(t.receipt), approval: asJson(t.approval) }));
const auditDigest = a => sha256(canonical({ seq: a.seq, at: a.at, task: a.task, event: a.event, previous: a.previous, hash: a.hash }));

// Idempotent mirror. The advisory lock is taken before the SQLite snapshot, so an older snapshot can never be
// applied after a newer one, and rows deleted in the source are removed from the mirror.
export async function syncControl(client, sqlitePath) {
  await client.query('BEGIN');
  try {
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [CONTROL_LOCK]);
    const source = readControl(sqlitePath);
    if (!verifyAuditChain(source.audit).ok) throw Error('Source audit chain is broken; refusing to mirror it');
    const head = source.audit.at(-1) ?? { seq: 0, hash: '0'.repeat(64) };
    const { rows: stateRows } = await client.query("SELECT source_head_seq, source_head_hash FROM sovereign_sync_state WHERE id = 'control'");
    const state = stateRows[0];
    if (state) {
      if (head.seq < state.source_head_seq) throw Error(`Stale snapshot: source audit seq ${head.seq} is behind the mirrored seq ${state.source_head_seq}`);
      // A longer chain is only accepted when it still contains the head that was mirrored last time.
      const anchor = source.audit.find(entry => entry.seq === state.source_head_seq);
      if (!anchor || anchor.hash !== state.source_head_hash) throw Error(`Diverged snapshot: the previously mirrored audit head (seq ${state.source_head_seq}) is not in the incoming chain`);
    }
    for (const t of source.tasks) {
      await client.query(`INSERT INTO sovereign_tasks(id, spec, state, created, deadline, lease, lease_until, receipt, approval)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
        ON CONFLICT(id) DO UPDATE SET spec=EXCLUDED.spec, state=EXCLUDED.state, created=EXCLUDED.created, deadline=EXCLUDED.deadline,
          lease=EXCLUDED.lease, lease_until=EXCLUDED.lease_until, receipt=EXCLUDED.receipt, approval=EXCLUDED.approval`,
        [t.id, t.spec, t.state, t.created, t.deadline, t.lease, t.leaseUntil, t.receipt, t.approval]);
    }
    for (const a of source.artifacts) {
      await client.query(`INSERT INTO sovereign_artifacts(task, name, content) VALUES ($1,$2,$3)
        ON CONFLICT(task, name) DO UPDATE SET content=EXCLUDED.content`, [a.task, a.name, a.content]);
    }
    for (const row of source.audit) {
      await client.query(`INSERT INTO sovereign_audit(seq, at, task, event, previous, hash) VALUES ($1,$2,$3,$4,$5,$6)
        ON CONFLICT(seq) DO UPDATE SET at=EXCLUDED.at, task=EXCLUDED.task, event=EXCLUDED.event, previous=EXCLUDED.previous, hash=EXCLUDED.hash`, [row.seq, row.at, row.task, row.event, row.previous, row.hash]);
    }
    // Reconcile deletions: the mirror keeps exactly the rows the source has.
    await client.query('DELETE FROM sovereign_artifacts WHERE (task, name) NOT IN (SELECT * FROM unnest($1::text[], $2::text[]))', [source.artifacts.map(a => a.task), source.artifacts.map(a => a.name)]);
    await client.query('DELETE FROM sovereign_tasks WHERE id <> ALL($1::text[])', [source.tasks.map(t => t.id)]);
    await client.query('DELETE FROM sovereign_audit WHERE seq <> ALL($1::bigint[])', [source.audit.map(a => a.seq)]);
    await client.query(`INSERT INTO sovereign_sync_state(id, source_head_seq, source_head_hash, synced_at) VALUES ('control',$1,$2,now())
      ON CONFLICT(id) DO UPDATE SET source_head_seq=EXCLUDED.source_head_seq, source_head_hash=EXCLUDED.source_head_hash, synced_at=now()`, [head.seq, head.hash]);
    const result = await verifyAgainst(client, source);
    await client.query('COMMIT');
    return result;
  } catch (e) { await client.query('ROLLBACK'); throw e; }
}

// Content-level check: every task row, every artifact body and every audit row must match the source exactly.
export async function verifyMirror(client, sqlitePath) {
  return verifyAgainst(client, readControl(sqlitePath));
}

// Same check against an already captured snapshot, so a sync verifies exactly the state it applied.
export async function verifyAgainst(client, source) {
  const counts = {};
  for (const [name, table] of [['tasks', 'sovereign_tasks'], ['artifacts', 'sovereign_artifacts'], ['audit', 'sovereign_audit']]) {
    const { rows } = await client.query(`SELECT count(*)::int AS n FROM ${table}`);
    counts[name] = { source: source[name].length, mirror: rows[0].n };
    if (counts[name].source !== counts[name].mirror) throw Error(`Mirror count mismatch for ${name}: ${rows[0].n} != ${source[name].length}`);
  }
  const { rows: tasks } = await client.query('SELECT id, spec, state, created, deadline, lease, lease_until, receipt, approval FROM sovereign_tasks ORDER BY id');
  const { rows: artifacts } = await client.query('SELECT task, name, content FROM sovereign_artifacts ORDER BY task, name');
  const { rows: audit } = await client.query('SELECT seq, at, task, event, previous, hash FROM sovereign_audit ORDER BY seq');
  const compare = (label, sourceRows, mirrorRows, digestOf) => {
    const expected = new Map(sourceRows.map(r => [digestOf(r), r]));
    const actual = new Map(mirrorRows.map(r => [digestOf(r), r]));
    for (const [digest, row] of actual) if (!expected.has(digest)) throw Error(`Mirror content mismatch in ${label} at ${row.id ?? row.seq ?? row.name}`);
    for (const [digest] of expected) if (!actual.has(digest)) throw Error(`Mirror is missing a ${label} row present in the source`);
  };
  compare('tasks', source.tasks, tasks, taskDigest);
  compare('artifacts', source.artifacts, artifacts, a => sha256(canonical({ task: a.task, name: a.name, content: a.content })));
  compare('audit', source.audit, audit, auditDigest);
  const chain = verifyAuditChain(audit);
  if (!chain.ok) throw Error('Mirrored audit chain is broken at seq ' + chain.seq);
  const head = source.audit.at(-1);
  if ((head?.hash ?? '0'.repeat(64)) !== chain.head) throw Error('Mirrored audit head does not match the source');
  return { counts, auditHead: { seq: chain.seq, hash: chain.head } };
}

export async function connect(url) {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  return client;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const flag = name => { const i = args.indexOf(name); return i === -1 ? null : args[i + 1]; };
  const [command] = args;
  const url = flag('--url') ?? process.env.SOVEREIGN_PG_URL;
  const sqlite = flag('--sqlite') ?? 'sovereign/data/control.sqlite';
  if (!url) { console.error('Usage: node sovereign/pg-migrate.mjs migrate|rollback|sync|verify --url <postgres-url> [--sqlite control.sqlite] [--steps N] [--allow-destructive]'); process.exitCode = 2; }
  else {
    let client;
    try {
      client = await connect(url);
      if (command === 'migrate') console.log(JSON.stringify({ applied: await migrate(client), current: await appliedMigrations(client) }));
      else if (command === 'rollback') console.log(JSON.stringify({ reverted: await rollback(client, Number(flag('--steps') ?? 1), { allowDestructive: args.includes('--allow-destructive') }), current: await appliedMigrations(client) }));
      else if (command === 'sync') console.log(JSON.stringify(await syncControl(client, sqlite)));
      else if (command === 'verify') console.log(JSON.stringify(await verifyMirror(client, sqlite)));
      else { console.error('Unknown command'); process.exitCode = 2; }
    } catch (e) { console.error(e.message); process.exitCode = 1; }
    finally { if (client) await client.end(); }
  }
}
