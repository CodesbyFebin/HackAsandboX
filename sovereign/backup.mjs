#!/usr/bin/env node
// Consistent backup and restore of a Sovereign OS data directory.
// The manifest is signed by the source control key and verified against an externally supplied trust anchor,
// never against the key carried inside the backup itself. The signing key is sealed with a passphrase.
import { DatabaseSync } from 'node:sqlite';
import { createHash, createPublicKey, sign, verify, randomBytes, scryptSync, createCipheriv, createDecipheriv } from 'node:crypto';
import { readFileSync, writeFileSync, existsSync, lstatSync, statSync, mkdirSync, renameSync, rmSync, copyFileSync, chmodSync, mkdtempSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonical, keyId, keyIdMatches, verifyAuditChain, validateTrustRegistry, Control } from './core.mjs';

export const BACKUP_SCHEMA = 'hackasandbox.backup.v3';
const LEGACY_SCHEMA = 'hackasandbox.backup.v2';
export const SEALED_SCHEMA = 'hackasandbox.sealed.v1';
const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const sha256 = file => createHash('sha256').update(readFileSync(file)).digest('hex');
const emptyHead = { seq: 0, hash: '0'.repeat(64) };
const readHead = db => db.prepare('SELECT seq,hash FROM audit ORDER BY seq DESC LIMIT 1').get() ?? emptyHead;
const passphraseOf = (options, env = process.env) => options.passphrase ?? env.SOVEREIGN_BACKUP_PASSPHRASE;

export function seal(plaintext, passphrase) {
  if (typeof passphrase !== 'string' || passphrase.length < 12) throw Error('Backup passphrase must be at least 12 characters');
  const salt = randomBytes(16), iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32, SCRYPT);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { schema: SEALED_SCHEMA, kdf: 'scrypt', N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, salt: salt.toString('base64'), iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') };
}

export function unseal(sealed, passphrase) {
  if (sealed?.schema !== SEALED_SCHEMA || sealed.kdf !== 'scrypt' || sealed.N!==SCRYPT.N || sealed.r!==SCRYPT.r || sealed.p!==SCRYPT.p || typeof passphrase !== 'string' || passphrase.length < 12) throw Error('Sealed backup key or passphrase is invalid');
  try {
    const key = scryptSync(passphrase, Buffer.from(sealed.salt, 'base64'), 32, { N: sealed.N, r: sealed.r, p: sealed.p, maxmem: SCRYPT.maxmem });
    const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext, 'base64')), decipher.final()]);
  } catch { throw Error('Backup passphrase is wrong or the sealed key was tampered with'); }
}

// The backup key itself is never a trust anchor: the caller must supply a public key or registry obtained elsewhere.
function anchorFor(manifest, trusted) {
  if (!trusted) throw Error('A trusted public key or trust registry is required; the backup cannot vouch for itself');
  const entries = Array.isArray(trusted) ? trusted : Array.isArray(trusted?.keys) ? trusted.keys : null;
  if (entries) {
    const entry = entries.find(k => k.keyId === manifest.keyId);
    if (!entry) throw Error('Backup key is not in the trusted registry');
    if (!['active','retired'].includes(entry.status)) throw Error('Backup key is revoked or has invalid status in the trusted registry');
    if (entry.keyId !== keyId(entry.publicKey)) throw Error('Trusted registry key does not match its fingerprint');
    return entry.publicKey;
  }
  if (typeof trusted !== 'string') throw Error('Trusted anchor must be a PEM public key or a trust registry');
  if (keyId(trusted) !== manifest.keyId) throw Error('Backup was signed by a different key than the trusted key');
  return trusted;
}

export function backup(directory, target, { now = Date.now(), passphrase } = {}) {
  const source = join(directory, 'control.sqlite');
  const keyPath = join(directory, 'signing.pem');
  const registryPath = join(directory, 'keys.json');
  if (!existsSync(source) || lstatSync(source).isSymbolicLink()) throw Error('Control database not found in the data directory');
  if (!existsSync(keyPath) || lstatSync(keyPath).isSymbolicLink()) throw Error('Signing key not found in the data directory');
  if (!existsSync(registryPath) || lstatSync(registryPath).isSymbolicLink()) throw Error('Trust registry not found in the data directory; open the control service once before backing it up');
  if (existsSync(target)) throw Error('Backup target already exists; choose a new file');
  const secret = passphraseOf({ passphrase });
  if (typeof secret !== 'string' || secret.length < 12) throw Error('A backup passphrase of at least 12 characters is required; the signing key is never written unencrypted');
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
  const name = basename(target);
  const files = [{ role: 'database', name, bytes: statSync(target).size, sha256: sha256(target) }];
  const key = readFileSync(keyPath);
  const publicKey = createPublicKey(key).export({ type: 'spki', format: 'pem' });
  writeFileSync(target + '.signing.enc.json', JSON.stringify(seal(key, secret), null, 2) + '\n', { mode: 0o600 });
  files.push({ role: 'signing-key', name: name + '.signing.enc.json', bytes: statSync(target + '.signing.enc.json').size, sha256: sha256(target + '.signing.enc.json'), sealed: true });
  copyFileSync(registryPath, target + '.keys.json');
  chmodSync(target + '.keys.json', 0o600);
  files.push({ role: 'trust-registry', name: name + '.keys.json', bytes: statSync(target + '.keys.json').size, sha256: sha256(target + '.keys.json') });
  const artifactKeys = join(directory, 'artifact-keys.json');
  if (!existsSync(artifactKeys) || !lstatSync(artifactKeys).isFile() || lstatSync(artifactKeys).isSymbolicLink()) throw Error('Artifact key registry is required');
  const sealedArtifact = target + '.artifact-keys.enc.json';
  writeFileSync(sealedArtifact, JSON.stringify(seal(readFileSync(artifactKeys),secret),null,2)+'\n',{mode:0o600,flag:'wx'});
  files.push({role:'artifact-keys',name:basename(sealedArtifact),bytes:statSync(sealedArtifact).size,sha256:sha256(sealedArtifact),sealed:true});
  const body = { schema: BACKUP_SCHEMA, createdAt: now, files, counts, auditHead: head, keyId: keyId(publicKey), publicKey, sealed: true };
  const manifest = { ...body, signature: sign(null, Buffer.from(canonical(body)), key).toString('base64') };
  writeFileSync(target + '.manifest.json', JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 });
  return manifest;
}

const suffixes = {'signing-key':'.signing.enc.json','trust-registry':'.keys.json'};
const sidecar = (base, role, schema) => role === 'database' ? base : base + (role==='artifact-keys'?(schema===BACKUP_SCHEMA?'.artifact-keys.enc.json':'.artifact-keys.json'):suffixes[role]);

export function verifyBackup(manifestPath, { trusted } = {}) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  if (![BACKUP_SCHEMA,LEGACY_SCHEMA].includes(manifest.schema) || !Array.isArray(manifest.files)) throw Error('Unsupported backup manifest schema');
  if (manifest.keyId !== keyId(manifest.publicKey)) throw Error('Backup manifest key id does not match its public key');
  const anchor = anchorFor(manifest, trusted);
  const { signature, ...body } = manifest;
  if (!verify(null, Buffer.from(canonical(body)), anchor, Buffer.from(String(signature), 'base64'))) throw Error('Backup manifest signature is invalid for the trusted anchor');
  const base = manifestPath.replace(/\.manifest\.json$/, '');
  const seen=new Set();
  for (const file of manifest.files) {
    if(!['database','signing-key','trust-registry','artifact-keys'].includes(file.role)||seen.has(file.role))throw Error('Backup manifest has unknown or duplicate file role: '+file.role);
    seen.add(file.role);
    const path = sidecar(base, file.role,manifest.schema);
    if(file.name!==basename(path))throw Error('Backup manifest file name is invalid: '+file.role);
    if(manifest.schema===BACKUP_SCHEMA&&['signing-key','artifact-keys'].includes(file.role)&&file.sealed!==true)throw Error('Backup key is not sealed');
    if (!existsSync(path) || !lstatSync(path).isFile() || lstatSync(path).isSymbolicLink()) throw Error('Backup file missing: ' + file.role);
    if (statSync(path).size !== file.bytes || sha256(path) !== file.sha256) throw Error('Backup bytes do not match the manifest: ' + file.role);
  }
  if(seen.size!==4)throw Error('Backup must contain database, sealed signing key, trust registry and artifact keys');
  return manifest;
}

export function restore(manifestPath, directory, { trusted, passphrase, force = false } = {}) {
  const manifest = verifyBackup(manifestPath, { trusted });
  const base = manifestPath.replace(/\.manifest\.json$/, '');
  const roles = new Set(manifest.files.map(f => f.role));
  if (!roles.has('signing-key')) throw Error('Backup has no sealed signing key');
  if (!roles.has('trust-registry')) throw Error('Backup has no trust registry; refusing to restore an inconsistent key state');
  const secret = passphraseOf({ passphrase });
  if (typeof secret !== 'string') throw Error('The backup passphrase is required to unseal the signing key');
  const target = join(directory, 'control.sqlite');
  if (existsSync(target) && !force) throw Error('Target already contains a control database; pass --force to replace it');
  const signingKey = unseal(JSON.parse(readFileSync(sidecar(base, 'signing-key',manifest.schema), 'utf8')), secret);
  if (keyId(createPublicKey(signingKey).export({ type: 'spki', format: 'pem' })) !== manifest.keyId) throw Error('Unsealed signing key does not match the manifest key id');
  const registry = validateTrustRegistry(JSON.parse(readFileSync(sidecar(base, 'trust-registry',manifest.schema), 'utf8')));
  if (!registry.keys.every(k => keyIdMatches(k.keyId,k.publicKey))) throw Error('Backup trust registry is inconsistent with its key fingerprints');
  const entry = registry.keys.find(k => k.keyId === manifest.keyId);
  if (!entry || entry.status !== 'active') throw Error('Backup signing key is missing from, or revoked in, the backup trust registry');
  // Validate a staging copy first; the destination is only replaced after every check passes.
  mkdirSync(dirname(directory), { recursive: true, mode: 0o700 });
  const stage = mkdtempSync(join(dirname(directory), '.sovereign-restore-'));
  try {
    copyFileSync(base, join(stage, 'control.sqlite'));
    writeFileSync(join(stage, 'signing.pem'), signingKey, { mode: 0o600 });
    writeFileSync(join(stage, 'keys.json'), JSON.stringify(registry, null, 2) + '\n', { mode: 0o600 });
    const artifactBytes=readFileSync(sidecar(base,'artifact-keys',manifest.schema));
    const artifactPlain=manifest.schema===BACKUP_SCHEMA?unseal(JSON.parse(artifactBytes),secret):artifactBytes;
    writeFileSync(join(stage,'artifact-keys.json'),artifactPlain,{mode:0o600});
    const db = new DatabaseSync(join(stage, 'control.sqlite'), { readOnly: true });
    let counts, head, chain;
    try {
      if (Object.values(db.prepare('PRAGMA integrity_check').get())[0] !== 'ok') throw Error('Staged backup failed integrity check');
      counts = { tasks: db.prepare('SELECT count(*) AS n FROM tasks').get().n, artifacts: db.prepare('SELECT count(*) AS n FROM artifacts').get().n, audit: db.prepare('SELECT count(*) AS n FROM audit').get().n };
      head = readHead(db);
      chain = verifyAuditChain(db.prepare('SELECT * FROM audit ORDER BY seq').all());
      if(manifest.schema===BACKUP_SCHEMA&&db.prepare("SELECT count(*) AS n FROM artifacts WHERE content NOT LIKE 'enc:v2:%'").get().n)throw Error('Staged backup contains unencrypted or legacy artifacts');
    } finally { db.close(); }
    if (!chain.ok) throw Error('Staged backup audit chain is broken at seq ' + chain.seq);
    if (head.seq !== manifest.auditHead.seq || head.hash !== manifest.auditHead.hash) throw Error('Staged audit head does not match the manifest');
    for (const key of Object.keys(counts)) if (counts[key] !== manifest.counts[key]) throw Error('Staged row count does not match the manifest: ' + key);
    const staged=new Control(stage);
    try{
      for(const row of staged.db.prepare('SELECT task,name,content FROM artifacts').all()) staged.openArtifact(row.task,row.name,row.content);
      staged.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    }finally{staged.close();}
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const moved = [];
    try {
      for (const name of ['control.sqlite', 'signing.pem', 'keys.json', 'artifact-keys.json']) {
        const src = join(stage, name), dst = join(directory, name);
        if (!existsSync(src)) continue;
        if (existsSync(dst)) { const previous = dst + '.pre-restore'; rmSync(previous, { force: true }); renameSync(dst, previous); moved.push([dst, previous]); }
        renameSync(src, dst); chmodSync(dst, 0o600);
      }
      for (const suffix of ['-wal', '-shm']) rmSync(target + suffix, { force: true });
    } catch (e) {
      for (const [dst, previous] of moved.reverse()) { try { rmSync(dst, { force: true }); renameSync(previous, dst); } catch {} }
      throw e;
    }
    for (const [, previous] of moved) rmSync(previous, { force: true });
    return { database: target, counts, auditHead: head, keyId: manifest.keyId };
  } finally { rmSync(stage, { recursive: true, force: true }); }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const flag = name => { const i = args.indexOf(name); return i === -1 ? null : args[i + 1]; };
  const rest = args.filter((a, i) => !a.startsWith('--') && !(i > 0 && args[i - 1].startsWith('--')));
  const trustedPath = flag('--trusted');
  const trusted = trustedPath ? (() => { const raw = readFileSync(trustedPath, 'utf8'); return raw.trimStart().startsWith('{') ? JSON.parse(raw) : raw; })() : null;
  const [command, first, second] = rest;
  try {
    if (command === 'backup' && first && second) { const manifest = backup(first, second); console.log(JSON.stringify({ target: second, counts: manifest.counts, auditHead: manifest.auditHead, keyId: manifest.keyId, sealed: manifest.sealed })); }
    else if (command === 'restore' && first && second) { console.log(JSON.stringify(restore(first, second, { trusted, force: args.includes('--force') }))); }
    else if (command === 'verify' && first) { const manifest = verifyBackup(first, { trusted }); console.log(JSON.stringify({ ok: true, counts: manifest.counts, auditHead: manifest.auditHead, keyId: manifest.keyId })); }
    else { console.error('Usage: node sovereign/backup.mjs backup <data-dir> <target-file> (SOVEREIGN_BACKUP_PASSPHRASE) | verify <backup.manifest.json> --trusted <pem|registry.json> | restore <backup.manifest.json> <data-dir> --trusted <pem|registry.json> [--force]'); process.exitCode = 2; }
  } catch (e) { console.error(e.message); process.exitCode = 1; }
}
