#!/usr/bin/env node
// PostgreSQL mirror for the Sovereign control store: versioned migrations, rollback and a verified copy of
// the SQLite control database (tasks, artifacts, audit chain). The SQLite file stays the source of truth.
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { verifyAuditChain } from './core.mjs';

pg.types.setTypeParser(20, value => Number(value));

export const MIGRATIONS = [
  {
    id: '001_control_tables',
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
];

async function ensureLedger(client) {
  await client.query('CREATE TABLE IF NOT EXISTS sovereign_migrations(id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
}

export async function appliedMigrations(client) {
  await ensureLedger(client);
  const { rows } = await client.query('SELECT id FROM sovereign_migrations ORDER BY id');
  return rows.map(r => r.id);
}

export async function migrate(client) {
  const applied = new Set(await appliedMigrations(client));
  const done = [];
  for (const migration of MIGRATIONS) {
    if (applied.has(migration.id)) continue;
    await client.query('BEGIN');
    try {
      await client.query(migration.up);
      await client.query('INSERT INTO sovereign_migrations(id) VALUES ($1)', [migration.id]);
      await client.query('COMMIT');
      done.push(migration.id);
    } catch (e) { await client.query('ROLLBACK'); throw e; }
  }
  return done;
}

export async function rollback(client, steps = 1) {
  if (!Number.isSafeInteger(steps) || steps < 1) throw Error('steps must be a positive integer');
  const applied = await appliedMigrations(client);
  const pending = applied.slice(-steps).reverse();
  const reverted = [];
  for (const id of pending) {
    const migration = MIGRATIONS.find(m => m.id === id);
    if (!migration) throw Error('Unknown applied migration: ' + id);
    await client.query('BEGIN');
    try {
      await client.query(migration.down);
      await client.query('DELETE FROM sovereign_migrations WHERE id = $1', [id]);
      await client.query('COMMIT');
      reverted.push(id);
    } catch (e) { await client.query('ROLLBACK'); throw e; }
  }
  return reverted;
}

export function readControl(sqlitePath) {
  const db = new DatabaseSync(sqlitePath, { readOnly: true });
  try {
    return {
      tasks: db.prepare('SELECT * FROM tasks ORDER BY id').all(),
      artifacts: db.prepare('SELECT * FROM artifacts ORDER BY task, name').all(),
      audit: db.prepare('SELECT * FROM audit ORDER BY seq').all(),
    };
  } finally { db.close(); }
}

// Idempotent mirror. An advisory transaction lock serialises concurrent synchronisers.
export async function syncControl(client, sqlitePath) {
  const source = readControl(sqlitePath);
  if (!verifyAuditChain(source.audit).ok) throw Error('Source audit chain is broken; refusing to mirror it');
  await client.query('BEGIN');
  try {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('sovereign-control-sync'))");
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
        ON CONFLICT(seq) DO NOTHING`, [row.seq, row.at, row.task, row.event, row.previous, row.hash]);
    }
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK'); throw e; }
  return verifyMirror(client, sqlitePath);
}

export async function verifyMirror(client, sqlitePath) {
  const source = readControl(sqlitePath);
  const counts = {};
  for (const [name, table] of [['tasks', 'sovereign_tasks'], ['artifacts', 'sovereign_artifacts'], ['audit', 'sovereign_audit']]) {
    const { rows } = await client.query(`SELECT count(*)::int AS n FROM ${table}`);
    counts[name] = { source: source[name].length, mirror: rows[0].n };
    if (counts[name].source !== counts[name].mirror) throw Error(`Mirror count mismatch for ${name}: ${rows[0].n} != ${source[name].length}`);
  }
  const { rows: audit } = await client.query('SELECT seq, at, task, event, previous, hash FROM sovereign_audit ORDER BY seq');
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
  if (!url) { console.error('Usage: node sovereign/pg-migrate.mjs migrate|rollback|sync|verify --url <postgres-url> [--sqlite control.sqlite] [--steps N]'); process.exitCode = 2; }
  else {
    let client;
    try {
      client = await connect(url);
      if (command === 'migrate') console.log(JSON.stringify({ applied: await migrate(client), current: await appliedMigrations(client) }));
      else if (command === 'rollback') console.log(JSON.stringify({ reverted: await rollback(client, Number(flag('--steps') ?? 1)), current: await appliedMigrations(client) }));
      else if (command === 'sync') console.log(JSON.stringify(await syncControl(client, sqlite)));
      else if (command === 'verify') console.log(JSON.stringify(await verifyMirror(client, sqlite)));
      else { console.error('Unknown command'); process.exitCode = 2; }
    } catch (e) { console.error(e.message); process.exitCode = 1; }
    finally { if (client) await client.end(); }
  }
}
