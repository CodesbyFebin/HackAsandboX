#!/usr/bin/env node
// Consistent backup and restore of a Sovereign OS data directory, with a signed manifest.
// A backup contains the control database, the signing key and the trust registry: protect it like the data directory itself.
import { DatabaseSync } from 'node:sqlite';
import { createHash, createPublicKey, sign, verify } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, lstatSync, statSync, mkdirSync, renameSync, rmSync, copyFileSync, chmodSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonical, keyId } from './core.mjs';

export const BACKUP_SCHEMA = 'hackasandbox.backup.v1';
const sha256 = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const emptyHead = { seq: 0, hash: '0'.repeat(64) };
const readHead = db => db.prepare('SELECT seq,hash FROM audit ORDER BY seq DESC LIMIT 1').get() ?? emptyHead;

export function backup(directory, target, { now = Date.now() } = {}) {
  const source = join(directory, 'control.sqlite');
  if (!existsSync(source) || lstatSync(source).isSymbolicLink()) throw Error('Control database not found in the data directory');
  const keyPath = join(directory, 'signing.pem');
  if (!existsSync(keyPath) || lstatSync(keyPath).isSymbolicLink()) throw Error('Signing key not found in the data directory');
  if (existsSync(target)) throw Error('Backup target already exists; choose a new file');
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(source);
  try { db.exec(`VACUUM INTO '${target.replaceAll("'", "''")}'`); } finally { db.close(); }
  chmodSync(target, 0o600);
  const copy = new DatabaseSync(target, { readOnly: true });
  let integrity, counts, head;
  try {
    integrity = Object.values(copy.prepare('PRAGMA integrity_check').get())[0];
    counts = { tasks: copy.prepare('SELECT count(*) AS n FROM tasks').get().n, artifacts: copy.prepare('SELECT count(*) AS n FROM artifacts').get().n, audit: copy.prepare('SELECT count(*) AS n FROM audit').get().n };
    head = readHead(copy);
  } finally { copy.close(); }
  if (integrity !== 'ok') throw Error('Backup integrity check failed');
  const files = [{ role: 'database', name: target.split('/').pop(), bytes: statSync(target).size, sha256: sha256(target) }];
  const key = readFileSync(keyPath);
  const publicKey = createPublicKey(key).export({ type: 'spki', format: 'pem' });
  writeFileSync(target + '.key.pem', key, { mode: 0o600 });
  files.push({ role: 'signing-key', name: target.split('/').pop() + '.key.pem', bytes: statSync(target + '.key.pem').size, sha256: sha256(target + '.key.pem') });
  const registry = join(directory, 'keys.json');
  if (existsSync(registry)) {
    copyFileSync(registry, target + '.keys.json');
    chmodSync(target + '.keys.json', 0o600);
    files.push({ role: 'trust-registry', name: target.split('/').pop() + '.keys.json', bytes: statSync(target + '.keys.json').size, sha256: sha256(target + '.keys.json') });
  }
  const body = { schema: BACKUP_SCHEMA, createdAt: now, files, counts, auditHead: head, keyId: keyId(publicKey), publicKey };
  const manifest = { ...body, signature: sign(null, Buffer.from(canonical(body)), key).toString('base64') };
  writeFileSync(target + '.manifest.json', JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
  return manifest;
}

export function verifyBackup(manifestPath) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (manifest.schema !== BACKUP_SCHEMA || !Array.isArray(manifest.files)) throw Error('Unsupported backup manifest schema');
  const { signature, ...body } = manifest;
  if (manifest.keyId !== keyId(manifest.publicKey) || !verify(null, Buffer.from(canonical(body)), manifest.publicKey, Buffer.from(String(signature), 'base64'))) throw Error('Backup manifest signature is invalid');
  const base = manifestPath.replace(/\.manifest\.json$/, '');
  for (const file of manifest.files) {
    const path = file.role === 'database' ? base : join(base + (file.role === 'signing-key' ? '.key.pem' : '.keys.json'));
    if (!existsSync(path) || lstatSync(path).isSymbolicLink()) throw Error('Backup file missing: ' + file.role);
    if (statSync(path).size !== file.bytes || sha256(path) !== file.sha256) throw Error('Backup bytes do not match the manifest: ' + file.role);
  }
  return manifest;
}

export function restore(manifestPath, directory, { force = false } = {}) {
  const manifest = verifyBackup(manifestPath);
  const base = manifestPath.replace(/\.manifest\.json$/, '');
  const target = join(directory, 'control.sqlite');
  if (existsSync(target) && !force) throw Error('Target already contains a control database; pass --force to replace it');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const staging = join(directory, '.restore-' + process.pid + '.sqlite');
  copyFileSync(base, staging);
  for (const suffix of ['-wal', '-shm']) rmSync(target + suffix, { force: true });
  renameSync(staging, target);
  chmodSync(target, 0o600);
  copyFileSync(base + '.key.pem', join(directory, 'signing.pem'));
  chmodSync(join(directory, 'signing.pem'), 0o600);
  if (manifest.files.some(f => f.role === 'trust-registry')) { copyFileSync(base + '.keys.json', join(directory, 'keys.json')); chmodSync(join(directory, 'keys.json'), 0o600); }
  const db = new DatabaseSync(target);
  try {
    if (Object.values(db.prepare('PRAGMA integrity_check').get())[0] !== 'ok') throw Error('Restored database failed integrity check');
    const head = readHead(db);
    if (head.seq !== manifest.auditHead.seq || head.hash !== manifest.auditHead.hash) throw Error('Restored audit head does not match the manifest');
    return { database: target, counts: manifest.counts, auditHead: head };
  } finally { db.close(); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, first, second, ...rest] = process.argv.slice(2);
  try {
    if (command === 'backup' && first && second) { const manifest = backup(first, second); console.log(JSON.stringify({ target: second, counts: manifest.counts, auditHead: manifest.auditHead, keyId: manifest.keyId })); }
    else if (command === 'restore' && first && second) { const result = restore(first, second, { force: rest.includes('--force') }); console.log(JSON.stringify(result)); }
    else if (command === 'verify' && first) { const manifest = verifyBackup(first); console.log(JSON.stringify({ ok: true, counts: manifest.counts, auditHead: manifest.auditHead })); }
    else { console.error('Usage: node sovereign/backup.mjs backup <data-dir> <target-file> | restore <backup.manifest.json> <data-dir> [--force] | verify <backup.manifest.json>'); process.exitCode = 2; }
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
