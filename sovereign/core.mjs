import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID, generateKeyPairSync, createPublicKey, sign, verify, randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync, lstatSync, chmodSync, renameSync, rmSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

export function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical(value[k])).join(',') + '}';
}
export const digest = value => createHash('sha256').update(canonical(value)).digest('hex');
export class Fault extends Error { constructor(status, message) { super(message); this.status = status; } }
const requireThat = (ok, message, status = 400) => { if (!ok) throw new Fault(status, message); };
const text = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max;
export function validateTask(x) {
  requireThat(x && typeof x === 'object' && !Array.isArray(x), 'Task object required');
  requireThat(text(x.project, 80) && text(x.prompt, 8000), 'Project and prompt required');
  requireThat(['coding', 'business', 'security'].includes(x.module), 'Unsupported module');
  requireThat(/^[0-9a-f]{40}$/.test(x.commit), 'Exact 40-character Git commit required');
  requireThat(text(x.repository, 200) && /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$/.test(x.repository), 'Use owner/repository identity');
  requireThat(Number.isSafeInteger(x.budgetSeconds) && x.budgetSeconds >= 1 && x.budgetSeconds <= 3600, 'Budget must be 1–3600 seconds');
  requireThat(Array.isArray(x.capabilities) && x.capabilities.length >= 1 && x.capabilities.length <= 4 && new Set(x.capabilities).size === x.capabilities.length && x.capabilities.every(v => ['read', 'edit', 'test', 'local-security-check'].includes(v)), 'Unsupported capability');
  requireThat(x.execution===undefined||['test','agent'].includes(x.execution),'Unknown execution mode');
  requireThat(x.execution!=='agent'||(x.module==='coding'&&['read','edit','test'].every(c=>x.capabilities.includes(c))&&x.budgetSeconds>=30),'Agent tasks require coding read/edit/test and at least 30 seconds');
  requireThat(x.network === 'deny', 'This release supports network-deny workspaces only');
  requireThat(x.module !== 'security' || text(x.authorization, 2000), 'Security tasks require an authorization statement');
  return Object.fromEntries(['project','prompt','module','repository','commit','budgetSeconds','capabilities','network','authorization','execution'].filter(k => x[k] !== undefined).map(k => [k,x[k]]));
}
export const keyId = publicKeyPem => 'ed25519:' + createHash('sha256').update(publicKeyPem).digest('hex');
// RC1/RC2 registry entries used the first 16 hex digits ('ed25519:' + 16). New ids carry the full SHA-256 fingerprint.
export const keyIdMatches = (id, publicKeyPem) => typeof id === 'string' && (id === keyId(publicKeyPem) || (id.length === 24 && id.startsWith('ed25519:') && keyId(publicKeyPem).startsWith(id)));
export const KEY_STATUSES = ['active', 'retired', 'revoked'];
export function validateTrustRegistry(registry) {
  if (!registry || registry.schema !== 'hackasandbox.trust.v1' || !Array.isArray(registry.keys)) throw new Fault(400, 'Trust registry schema is invalid');
  for (const k of registry.keys) {
    if (!k || typeof k.keyId !== 'string' || typeof k.publicKey !== 'string' || !KEY_STATUSES.includes(k.status)) throw new Fault(400, 'Trust registry entry has an invalid key id, public key or status');
    if (!keyIdMatches(k.keyId, k.publicKey)) throw new Fault(400, 'Trust registry key identity mismatch');
    if (k.status !== 'active' && !Number.isFinite(k.retiredAt ?? k.revokedAt)) throw new Fault(400, 'Retired or revoked keys require a retirement timestamp');
  }
  if (registry.keys.filter(k => k.status === 'active').length > 1) throw new Fault(400, 'Trust registry has more than one active key');
  return registry;
}
// A trusted key is a PEM public key string, a trust registry ({keys:[...]}) or a bare array of registry entries.
// Registry entries are matched by keyId, so a swapped key for the same id fails the keyId === keyId(publicKey) check.
function registryEntry(entries, id) {
  if (typeof id !== 'string' || id.length < 24) return null;
  return entries.find(k => k.keyId === id) ?? entries.find(k => typeof k.keyId === 'string' && k.keyId.length >= 24 && (k.keyId.startsWith(id) || id.startsWith(k.keyId)));
}
function trustedKeyFor(receipt, trusted) {
  const entries = Array.isArray(trusted) ? trusted : Array.isArray(trusted?.keys) ? trusted.keys : null;
  if (!entries) return trusted;
  const entry = registryEntry(entries, receipt?.keyId);
  if (!entry || !['active', 'retired'].includes(entry.status) || !keyIdMatches(entry.keyId, entry.publicKey)) return null;
  return entry.publicKey;
}
export function verifyReceipt(receipt, trustedKey) {
  try {
    const key = trustedKeyFor(receipt, trustedKey);
    if (!key) return false;
    return receipt.manifest.schema === 'hackasandbox.evidence.v1' && receipt.manifestDigest === digest(receipt.manifest) &&
      verify(null, Buffer.from(canonical(receipt.manifest)), key, Buffer.from(receipt.signature, 'base64'));
  } catch { return false; }
}
export function verifyAuditChain(events) {
  let previous = '0'.repeat(64);
  for (const e of events) {
    if (e.previous !== previous || e.hash !== digest({ at: e.at, task: e.task, event: e.event, previous })) return { ok: false, seq: e.seq, head: null, length: events.length };
    previous = e.hash;
  }
  return { ok: true, seq: events.at(-1)?.seq ?? 0, head: previous, length: events.length };
}
export class Control {
  constructor(directory, { now = () => Date.now(), maxActive = 4 } = {}) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    requireThat(!lstatSync(directory).isSymbolicLink(), 'Data directory must not be a symlink');
    chmodSync(directory, 0o700);
    requireThat(Number.isSafeInteger(maxActive) && maxActive >= 1 && maxActive <= 32, 'Invalid concurrency limit');
    this.now = now; this.maxActive = maxActive;
    this.directory = directory;
    this.registryPath = join(directory, 'keys.json');
    this.recoverKeyState();
    this.purgeRetiredPrivateKeys();
    const path = join(directory, 'signing.pem');
    if (!existsSync(path)) writeFileSync(path, generateKeyPairSync('ed25519').privateKey.export({ type:'pkcs8',format:'pem' }), { mode:0o600,flag:'wx' });
    requireThat(lstatSync(path).isFile() && !lstatSync(path).isSymbolicLink(), 'Signing key must be a regular file');
    chmodSync(path, 0o600);
    this.key = readFileSync(path); this.publicKey = createPublicKey(this.key).export({ type:'spki',format:'pem' });
    this.keyId = keyId(this.publicKey);
    if (existsSync(this.registryPath)) requireThat(lstatSync(this.registryPath).isFile() && !lstatSync(this.registryPath).isSymbolicLink(), 'Trust registry must be a regular file');
    const registry = validateTrustRegistry(this.registry());
    if (!registry.keys.some(k => keyIdMatches(k.keyId, this.publicKey))) { registry.keys.push({ keyId: this.keyId, publicKey: this.publicKey, status: 'active', addedAt: this.now() }); this.writeRegistry(registry); }
    requireThat(registry.keys.find(k => keyIdMatches(k.keyId, this.publicKey)).status === 'active', 'Signing key is not active in the trust registry');
    this.artifactKeysPath = join(directory, 'artifact-keys.json');
    this.loadArtifactKeys();
    this.db = new DatabaseSync(join(directory, 'control.sqlite'));
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY,spec TEXT NOT NULL,state TEXT NOT NULL,created INTEGER NOT NULL,deadline INTEGER NOT NULL,lease TEXT,leaseUntil INTEGER,receipt TEXT,approval TEXT);
      CREATE TABLE IF NOT EXISTS artifacts(task TEXT NOT NULL,name TEXT NOT NULL,content TEXT NOT NULL,PRIMARY KEY(task,name));
      CREATE TABLE IF NOT EXISTS audit(seq INTEGER PRIMARY KEY AUTOINCREMENT,at INTEGER NOT NULL,task TEXT NOT NULL,event TEXT NOT NULL,previous TEXT NOT NULL,hash TEXT NOT NULL);`);
    this.migrateArtifacts();
  }
  transaction(fn) { this.db.exec('BEGIN IMMEDIATE'); try { const r=fn();this.db.exec('COMMIT');return r; } catch(e){this.db.exec('ROLLBACK');throw e;} }
  event(id,event) {
    const previous=this.db.prepare('SELECT hash FROM audit ORDER BY seq DESC LIMIT 1').get()?.hash ?? '0'.repeat(64);
    const at=this.now();const hash=digest({at,task:id,event,previous});
    this.db.prepare('INSERT INTO audit(at,task,event,previous,hash) VALUES(?,?,?,?,?)').run(at,id,event,previous,hash);
  }
  row(id) { const r=this.db.prepare('SELECT * FROM tasks WHERE id=?').get(id);requireThat(r,'Task not found',404);return r; }
  view(r) { return {id:r.id,spec:JSON.parse(r.spec),state:r.state,created:r.created,deadline:r.deadline,leaseUntil:r.leaseUntil,receipt:r.receipt?JSON.parse(r.receipt):null,approval:r.approval?JSON.parse(r.approval):null}; }
  list() { return this.db.prepare('SELECT * FROM tasks ORDER BY created DESC LIMIT 100').all().map(r=>this.view(r)); }
  listProject(project) { return this.db.prepare("SELECT * FROM tasks WHERE json_extract(spec, '$.project')=? ORDER BY created DESC,id LIMIT 100").all(project).map(r=>this.view(r)); }
  get(id) { return this.view(this.row(id)); }
  create(input) {
    const spec=validateTask(input),id=randomUUID(),now=this.now();
    return this.transaction(()=>{this.expire();requireThat(this.db.prepare('SELECT count(*) AS n FROM tasks').get().n<1000,'Retained task limit reached; archive the database',429);requireThat(this.db.prepare("SELECT count(*) AS n FROM tasks WHERE state IN ('queued','running','awaiting_approval','approved')").get().n<100,'Active task quota reached',429);
      this.db.prepare('INSERT INTO tasks(id,spec,state,created,deadline) VALUES(?,?,?,?,?)').run(id,canonical(spec),'queued',now,now+spec.budgetSeconds*1000);this.event(id,'created');return this.get(id);});
  }
  expire() {
    const now=this.now();
    for(const r of this.db.prepare("SELECT * FROM tasks WHERE state='approved'").all()) {
      if(JSON.parse(r.approval).expiresAt<=now){this.db.prepare("UPDATE tasks SET state='awaiting_approval',approval=NULL WHERE id=?").run(r.id);this.event(r.id,'approval_expired');}
    }
    for(const r of this.db.prepare("SELECT * FROM tasks WHERE (state IN ('queued','running') AND deadline<=?) OR (state='running' AND leaseUntil<=?)").all(now,now)) {
      this.db.prepare("UPDATE tasks SET state='failed',lease=NULL,leaseUntil=NULL WHERE id=?").run(r.id);this.event(r.id,'expired');
    }
  }
  claim(modules = ['coding','business','security'], modes = ['test','agent']) {
    requireThat(Array.isArray(modules)&&modules.length>0&&modules.every(m=>['coding','business','security'].includes(m)),'Supported worker modules required');
    requireThat(Array.isArray(modes)&&modes.length>0&&modes.every(m=>['test','agent'].includes(m)),'Supported execution modes required');
    return this.transaction(()=>{this.expire();
    requireThat(this.db.prepare("SELECT count(*) AS n FROM tasks WHERE state='running'").get().n<this.maxActive,'Worker slots full',429);
    const r=this.db.prepare("SELECT * FROM tasks WHERE state='queued' ORDER BY created,id").all().find(r=>!JSON.parse(r.spec).project.startsWith('bugython-')&&modules.includes(JSON.parse(r.spec).module)&&modes.includes(JSON.parse(r.spec).execution??'test'));if(!r)return null;
    const lease=randomUUID(),until=Math.min(r.deadline,this.now()+60000);
    this.db.prepare("UPDATE tasks SET state='running',lease=?,leaseUntil=? WHERE id=?").run(lease,until,r.id);this.event(r.id,'claimed');return {...this.get(r.id),lease};});}
  lease(id,lease) {const r=this.row(id);requireThat(r.state==='running'&&r.lease===lease&&r.leaseUntil>this.now()&&r.deadline>this.now(),'Lease invalid or expired',409);return r;}
  heartbeat(id,lease) {return this.transaction(()=>{const r=this.lease(id,lease);this.db.prepare('UPDATE tasks SET leaseUntil=? WHERE id=?').run(Math.min(r.deadline,this.now()+60000),id);return this.get(id);});}
  finish(id,lease,input) {
    requireThat(input && ['succeeded','failed'].includes(input.outcome),'Outcome required');
    requireThat(Array.isArray(input.artifacts)&&input.artifacts.length<=20,'Up to 20 artifacts allowed');
    let total=0;const artifacts=input.artifacts.map(a=>{requireThat(a&&text(a.name,120)&&a.name!=='.'&&a.name!=='..'&&/^[a-zA-Z0-9_.-]+$/.test(a.name),'Invalid artifact name');
      requireThat(typeof a.content==='string'&&a.content.length<=200000,'UTF-8 artifact content required');const bytes=Buffer.from(a.content);total+=bytes.length;
      return {name:a.name,bytes:bytes.length,sha256:createHash('sha256').update(bytes).digest('hex')};});
    requireThat(total<=500000&&new Set(artifacts.map(a=>a.name)).size===artifacts.length,'Duplicate names or artifact budget exceeded');
    return this.transaction(()=>{const r=this.lease(id,lease);const manifest={schema:'hackasandbox.evidence.v1',taskId:id,taskDigest:digest(JSON.parse(r.spec)),commit:JSON.parse(r.spec).commit,outcome:input.outcome,artifacts,recordedAt:this.now(),assurance:'worker-reported; content hashes verified by control plane',zkProof:{status:'not_generated'}};
      for(const a of input.artifacts)this.db.prepare('INSERT INTO artifacts(task,name,content) VALUES(?,?,?)').run(id,a.name,this.sealArtifact(id,a.name,a.content));
      const receipt={manifest,manifestDigest:digest(manifest),signature:sign(null,Buffer.from(canonical(manifest)),this.key).toString('base64'),keyId:this.keyId};
      this.db.prepare('UPDATE tasks SET state=?,receipt=?,lease=NULL,leaseUntil=NULL WHERE id=?').run(input.outcome==='succeeded'?'awaiting_approval':'failed',canonical(receipt),id);this.event(id,'evidence_recorded');return this.get(id);});
  }
  artifactKeyId(key) {return 'aes256-'+createHash('sha256').update(key).digest('hex').slice(0,16);}
  loadArtifactKeys() {
    if (existsSync(this.artifactKeysPath)) {
      requireThat(lstatSync(this.artifactKeysPath).isFile() && !lstatSync(this.artifactKeysPath).isSymbolicLink(), 'Artifact key registry must be a regular file');
      this.artifactKeys = JSON.parse(readFileSync(this.artifactKeysPath,'utf8'));
      requireThat(this.artifactKeys.schema==='hackasandbox.artifact-keys.v1' && Array.isArray(this.artifactKeys.keys) && this.artifactKeys.keys.length>0, 'Artifact key registry is invalid');
      for (const k of this.artifactKeys.keys) { const raw=Buffer.from(k.key,'base64'); requireThat(raw.length===32 && this.artifactKeyId(raw)===k.keyId && ['active','retired'].includes(k.status), 'Artifact key entry is invalid'); }
      requireThat(this.artifactKeys.keys.filter(k=>k.status==='active').length===1 && this.artifactKeys.active===this.artifactKeys.keys.find(k=>k.status==='active').keyId, 'Artifact key registry must have exactly one active key');
      return;
    }
    // Migrate an RC2 single-key file into a versioned registry.
    const legacy = join(this.directory,'artifact.key');
    const raw = existsSync(legacy) ? Buffer.from(readFileSync(legacy,'utf8').trim(),'base64') : randomBytes(32);
    requireThat(raw.length===32, 'Artifact key must be 32 bytes');
    const id = this.artifactKeyId(raw);
    this.artifactKeys = { schema:'hackasandbox.artifact-keys.v1', active:id, keys:[{keyId:id,key:raw.toString('base64'),status:'active',createdAt:this.now()}] };
    this.writeArtifactKeys();
    if (existsSync(legacy)) rmSync(legacy);
  }
  writeArtifactKeys() {const tmp=this.artifactKeysPath+'.tmp';writeFileSync(tmp,JSON.stringify(this.artifactKeys,null,2)+'\n',{mode:0o600});renameSync(tmp,this.artifactKeysPath);}
  artifactKeyEntry(id) {return this.artifactKeys.keys.find(k=>k.keyId===id);}
  sealArtifact(task,name,content) {
    requireThat(/^[0-9a-f-]{36}$/.test(task)&&/^[a-zA-Z0-9_.-]{1,120}$/.test(name),'Artifact identifier is not safe for authenticated binding');
    const entry=this.artifactKeyEntry(this.artifactKeys.active),key=Buffer.from(entry.key,'base64'),iv=randomBytes(12);
    const aad=Buffer.from('hackasandbox.artifact.v2|'+task+'|'+name+'|'+entry.keyId);
    const cipher=createCipheriv('aes-256-gcm',key,iv);cipher.setAAD(aad);
    const sealed=Buffer.concat([cipher.update(content,'utf8'),cipher.final()]);
    return 'enc:v2:'+entry.keyId+':'+iv.toString('base64')+':'+cipher.getAuthTag().toString('base64')+':'+sealed.toString('base64');
  }
  openArtifact(task,name,stored) {
    if (typeof stored!=='string'||typeof task!=='string'||typeof name!=='string') throw new Fault(409,'Stored artifact failed authenticated decryption');
    if (stored.startsWith('enc:v1:')) return this.openLegacyArtifact(stored);
    if (!stored.startsWith('enc:v2:')) throw new Fault(409,'Unencrypted artifact content rejected; run the artifact migration');
    if (!/^[0-9a-f-]{36}$/.test(task)||!/^[a-zA-Z0-9_.-]{1,120}$/.test(name)||stored.split(':').length!==6) throw new Fault(409,'Stored artifact failed authenticated decryption');
    try {
      const [keyRef,iv,tag,data]=stored.slice(7).split(':');
      const entry=this.artifactKeyEntry(keyRef); if(!entry) throw Error('unknown artifact key');
      const decipher=createDecipheriv('aes-256-gcm',Buffer.from(entry.key,'base64'),Buffer.from(iv,'base64'));
      decipher.setAAD(Buffer.from('hackasandbox.artifact.v2|'+task+'|'+name+'|'+keyRef));decipher.setAuthTag(Buffer.from(tag,'base64'));
      return Buffer.concat([decipher.update(Buffer.from(data,'base64')),decipher.final()]).toString('utf8');
    } catch { throw new Fault(409,'Stored artifact failed authenticated decryption'); }
  }
  openLegacyArtifact(stored) {const [iv,tag,data]=stored.slice(7).split(':');for(const entry of this.artifactKeys.keys){try{const decipher=createDecipheriv('aes-256-gcm',Buffer.from(entry.key,'base64'),Buffer.from(iv,'base64'));decipher.setAuthTag(Buffer.from(tag,'base64'));return Buffer.concat([decipher.update(Buffer.from(data,'base64')),decipher.final()]).toString('utf8');}catch{}}throw new Fault(409,'Stored artifact failed authenticated decryption');}
  migrateArtifacts() {
    const rows=this.db.prepare('SELECT task,name,content FROM artifacts').all();
    const pending=rows.filter(r=>!r.content.startsWith('enc:v2:'));
    if(!pending.length)return 0;
    this.transaction(()=>{const update=this.db.prepare('UPDATE artifacts SET content=? WHERE task=? AND name=?');
      for(const row of pending){const plain=row.content.startsWith('enc:v1:')?this.openLegacyArtifact(row.content):row.content;update.run(this.sealArtifact(row.task,row.name,plain),row.task,row.name);}});
    return pending.length;
  }
  reencryptArtifacts() {
    return this.transaction(()=>{const rows=this.db.prepare('SELECT task,name,content FROM artifacts').all();const update=this.db.prepare('UPDATE artifacts SET content=? WHERE task=? AND name=?');
      for(const row of rows){const plain=this.openArtifact(row.task,row.name,row.content);const sealed=this.sealArtifact(row.task,row.name,plain);if(sealed!==row.content)update.run(sealed,row.task,row.name);}
      return rows.length;});
  }
  rotateArtifactKey() {
    const previousKeyId=this.artifactKeys.active,raw=randomBytes(32),id=this.artifactKeyId(raw);
    requireThat(!this.artifactKeyEntry(id),'Generated artifact key already registered');
    for(const k of this.artifactKeys.keys)if(k.status==='active'){k.status='retired';k.retiredAt=this.now();}
    this.artifactKeys.keys.push({keyId:id,key:raw.toString('base64'),status:'active',createdAt:this.now()});
    this.artifactKeys.active=id;this.writeArtifactKeys();
    const reencrypted=this.reencryptArtifacts();
    return {previousKeyId,keyId:id,reencrypted};
  }
  artifacts(id) {this.row(id);return this.db.prepare('SELECT name,content FROM artifacts WHERE task=? ORDER BY name').all(id).map(r=>({name:r.name,content:this.openArtifact(id,r.name,r.content)}));}
  taskProjects() {return Object.fromEntries(this.db.prepare('SELECT id,spec FROM tasks').all().map(r=>[r.id,JSON.parse(r.spec).project]));}
  cancel(id) {return this.transaction(()=>{const r=this.row(id);requireThat(['queued','running','awaiting_approval','approved'].includes(r.state),'Task cannot be cancelled',409);this.db.prepare("UPDATE tasks SET state='cancelled',lease=NULL,leaseUntil=NULL,approval=NULL WHERE id=?").run(id);this.event(id,'cancelled');return this.get(id);});}
  approve(id,input) {return this.transaction(()=>{const r=this.row(id);requireThat(r.state==='awaiting_approval','Task is not awaiting approval',409);
    const receipt=JSON.parse(r.receipt);requireThat(input.manifestDigest===receipt.manifestDigest,'Approval must bind the current manifest',409);
    requireThat(['approve','reject'].includes(input.decision),'Decision required');
    const approval={manifestDigest:receipt.manifestDigest,nonce:randomUUID(),expiresAt:this.now()+300000,scope:'export-evidence',decision:input.decision,consumed:false};
    this.db.prepare('UPDATE tasks SET state=?,approval=? WHERE id=?').run(input.decision==='approve'?'approved':'rejected',canonical(approval),id);this.event(id,input.decision);return this.get(id);});}
  consume(id,input) {return this.transaction(()=>{const r=this.row(id),a=r.approval?JSON.parse(r.approval):{};
    requireThat(r.state==='approved'&&!a.consumed&&a.expiresAt>this.now()&&a.nonce===input.nonce&&a.manifestDigest===input.manifestDigest,'Approval expired, consumed or mismatched',409);
    const receipt=JSON.parse(r.receipt);let stored;try{stored=this.artifacts(id);}catch{throw new Fault(409,'Stored evidence is incomplete or changed');}
    requireThat(verifyReceipt(receipt,this.registry())&&stored.length===receipt.manifest.artifacts.length&&receipt.manifest.artifacts.every(item=>stored.some(a=>a.name===item.name&&Buffer.byteLength(a.content)===item.bytes&&createHash('sha256').update(a.content).digest('hex')===item.sha256)),'Stored evidence is incomplete or changed',409);
    a.consumed=true;this.db.prepare("UPDATE tasks SET state='completed',approval=? WHERE id=?").run(canonical(a),id);this.event(id,'evidence_exported');return {receipt:JSON.parse(r.receipt),approval:a,artifacts:this.artifacts(id)};});}
  audit() {return this.db.prepare('SELECT * FROM audit ORDER BY seq').all();}
  registry() {return existsSync(this.registryPath) ? validateTrustRegistry(JSON.parse(readFileSync(this.registryPath,'utf8'))) : validateTrustRegistry({ schema:'hackasandbox.trust.v1', keys:[] });}
  writeRegistry(registry) {const tmp=this.registryPath+'.tmp';writeFileSync(tmp,JSON.stringify(registry,null,2)+'\n',{mode:0o600});renameSync(tmp,this.registryPath);return registry;}
  recoverKeyState() {
    const nextKey=join(this.directory,'signing.pem.next'),nextRegistry=this.registryPath+'.next';
    if(existsSync(nextRegistry)){if(existsSync(nextKey))renameSync(nextKey,join(this.directory,'signing.pem'));renameSync(nextRegistry,this.registryPath);return 'rolled_forward';}
    if(existsSync(nextKey)){rmSync(nextKey);return 'rolled_back';}
    return null;
  }
  purgeRetiredPrivateKeys() {
    let removed=0;
    for(const name of readdirSync(this.directory))if(/^retired-.*\.pem$/.test(name)){rmSync(join(this.directory,name));removed++;}
    return removed;
  }
  rotateKey({reason='operator rotation'}={}) {
    const registry=validateTrustRegistry(this.registry()),current=registry.keys.find(k=>keyIdMatches(k.keyId,this.publicKey));
    const pem=generateKeyPairSync('ed25519').privateKey.export({type:'pkcs8',format:'pem'});
    const publicKey=createPublicKey(pem).export({type:'spki',format:'pem'}),next=keyId(publicKey);
    requireThat(!registry.keys.some(k=>k.keyId===next),'Generated key already registered');
    const previousKeyId=this.keyId;
    current.status='retired';current.retiredAt=this.now();current.reason=reason;
    registry.keys.push({keyId:next,publicKey,status:'active',addedAt:this.now()});
    validateTrustRegistry(registry);
    // Two-phase swap: both next files exist before either is moved, so a crash can only roll forward or back.
    const nextKey=join(this.directory,'signing.pem.next'),nextRegistry=this.registryPath+'.next';
    writeFileSync(nextKey,pem,{mode:0o600});writeFileSync(nextRegistry,JSON.stringify(registry,null,2)+'\n',{mode:0o600});
    renameSync(nextKey,join(this.directory,'signing.pem'));
    renameSync(nextRegistry,this.registryPath);
    this.key=Buffer.from(pem);this.publicKey=publicKey;this.keyId=next;
    return {previousKeyId,keyId:next,registry};
  }
  revokeKey(id,{reason='operator revocation'}={}) {
    const registry=this.registry(),entry=registry.keys.find(k=>k.keyId===id);
    requireThat(entry,'Unknown key id',404);
    requireThat(id!==this.keyId,'Rotate to a new active key before revoking the signing key',409);
    entry.status='revoked';entry.revokedAt=this.now();entry.reason=reason;
    return this.writeRegistry(registry);
  }
  checkpoint() {
    const head=this.db.prepare('SELECT seq,hash FROM audit ORDER BY seq DESC LIMIT 1').get();
    const body={schema:'hackasandbox.checkpoint.v1',seq:head?.seq??0,hash:head?.hash??'0'.repeat(64),at:this.now(),keyId:this.keyId};
    return {...body,signature:sign(null,Buffer.from(canonical(body)),this.key).toString('base64')};
  }
  verifyCheckpoint(checkpoint,trusted=this.registry()) {
    const {signature,...body}=checkpoint??{};
    if(body.schema!=='hackasandbox.checkpoint.v1'||typeof signature!=='string')return {ok:false,reason:'malformed_checkpoint'};
    const key=trustedKeyFor({keyId:body.keyId},trusted);
    if(!key)return {ok:false,reason:'untrusted_or_revoked_key'};
    let signed=false;try{signed=verify(null,Buffer.from(canonical(body)),key,Buffer.from(signature,'base64'));}catch{signed=false;}
    if(!signed)return {ok:false,reason:'bad_signature'};
    const chain=verifyAuditChain(this.audit());
    if(!chain.ok)return {ok:false,reason:'audit_chain_broken',seq:chain.seq};
    if(body.seq>chain.seq)return {ok:false,reason:'checkpoint_ahead_of_chain'};
    const entry=this.db.prepare('SELECT hash FROM audit WHERE seq=?').get(body.seq);
    if(body.seq===0?body.hash!=='0'.repeat(64):entry?.hash!==body.hash)return {ok:false,reason:'checkpoint_mismatch'};
    return {ok:true,seq:body.seq,head:chain.head,length:chain.length};
  }
  close(){this.db.close();}
}
