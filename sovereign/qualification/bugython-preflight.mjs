// Offline evidence verification only. Never an execution credential or admission API.
// All trust values are provisioned independently of the reviewed record.
import { createHash, createPublicKey, verify } from 'node:crypto';

const fail = () => { throw new Error('invalid preflight evidence or independent pin'); };
const hex = (v, n=64) => typeof v === 'string' && v.length === n && /^[0-9a-f]+$/.test(v);
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const int = v => Number.isSafeInteger(v) && v >= 0;
const exact = (v, keys) => object(v) && Object.keys(v).length === keys.length && keys.every(k=>Object.hasOwn(v,k));
function canonical(v, depth=0) {
  if (depth > 32) fail();
  if (v === null || typeof v === 'boolean' || typeof v === 'string') return JSON.stringify(v);
  if (Number.isSafeInteger(v)) return JSON.stringify(v);
  if (Array.isArray(v)) return '['+v.map(x=>canonical(x,depth+1)).join(',')+']';
  if (object(v)) return '{'+Object.keys(v).sort().map(k=>JSON.stringify(k)+':'+canonical(v[k],depth+1)).join(',')+'}';
  return fail();
}
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const digest = v => hash(canonical(v));
const same = (a,b) => canonical(a) === canonical(b);
function signed(r, keys) {
  if (!exact(r, ['payload','sha256','signature','signing']) || r.signing !== 'Ed25519' ||
      !hex(r.sha256) || !hex(r.signature,128) || !object(r.payload) ||
      r.payload.v !== 2 || !hex(r.payload.kid,16)) fail();
  const bytes = Buffer.from(canonical(r.payload));
  if (hash(bytes) !== r.sha256) fail();
  if (!keys.some(k => k.startsWith(r.payload.kid) && verify(null, bytes,
    createPublicKey({key: Buffer.concat([Buffer.from('302a300506032b6570032100','hex'),Buffer.from(k,'hex')]),
      type:'spki',format:'der'}), Buffer.from(r.signature,'hex')))) fail();
  return r.payload;
}

export function verifyPreflightEvidence(bundle, trust, now = Math.floor(Date.now()/1000)) {
  if (!exact(bundle,['request','approval','catalog','files']) ||
      !exact(trust,['tenant','project','catalog_sha256','runtime_commit','runtime_public_key_sha256','bugython_public_keys']) ||
      typeof trust.tenant !== 'string' || !trust.tenant || typeof trust.project !== 'string' ||
      !/^bugython-[a-zA-Z0-9_.-]{1,60}$/.test(trust.project) ||
      !hex(trust.catalog_sha256) || !hex(trust.runtime_commit,40) || !hex(trust.runtime_public_key_sha256) ||
      !Array.isArray(trust.bugython_public_keys) || !trust.bugython_public_keys.length ||
      trust.bugython_public_keys.length > 20 || !trust.bugython_public_keys.every(k=>hex(k)) || !int(now)) fail();
  const r = signed(bundle.request,trust.bugython_public_keys);
  const a = signed(bundle.approval,trust.bugython_public_keys);
  if (r.schema !== 'bugython.workload-request.v2' || a.schema !== 'bugython.workload-approval.v2' ||
      a.type !== 'workload_authorization' || a.purpose !== 'authorization_preflight_only' || a.executionEnabled !== false ||
      !hex(r.id,32) || r.id !== a.id || r.tenant !== trust.tenant || a.tenant !== trust.tenant ||
      !int(r.requester_id) || !int(a.approver_id) || r.requester_id <= 0 || a.approver_id <= 0 ||
      r.requester_id !== a.requester_id || r.requester_id === a.approver_id ||
      a.request_sha256 !== bundle.request.sha256 || !same(a.binding,r.binding) ||
      ![r.requested_at,r.expires_at,a.approved_at,a.expires_at].every(int) ||
      r.requested_at > a.approved_at || a.approved_at >= r.expires_at ||
      r.expires_at > r.requested_at + 600 || a.approved_at > now || now >= a.expires_at ||
      a.expires_at > a.approved_at + 300) fail();
  const b = a.binding, c = bundle.catalog;
  if (!object(b) || b.scope !== 'rc23-fixture.invalid' || typeof b.challenge_id !== 'string' ||
      !int(b.challenge_deadline) || a.expires_at > b.challenge_deadline || r.expires_at > b.challenge_deadline ||
      !hex(b.challenge_authorization_sha256) || !hex(b.scope_policy_sha256) ||
      !exact(c,['schema','workloads']) || c.schema !== 'bugython.workloads.v1' ||
      !Array.isArray(c.workloads) || c.workloads.length > 32 || digest(c) !== trust.catalog_sha256 ||
      b.catalog_sha256 !== trust.catalog_sha256) fail();
  const matches=c.workloads.filter(w=>w.id===b.workload_id);
  if (matches.length !== 1 || !same(matches[0],b.workload)) fail();
  const w=matches[0];
  if (w.network !== 'deny' || !int(w.budget_seconds) || w.budget_seconds<=0 ||
      !Array.isArray(w.capabilities) || !w.capabilities.every(x=>['read','test','local-security-check'].includes(x)) ||
      !Array.isArray(w.files) || !w.files.length || w.files.length>256 || !hex(w.source_digest) ||
      !same(b.runtime,{project:trust.project,repository:'CodesbyFebin/HackAsandboX',commit_algorithm:'sha1',
        commit:trust.runtime_commit,public_key_sha256:trust.runtime_public_key_sha256})) fail();
  const policy={network:'deny',filesystem:'read-only',cpu_seconds:2,memory_bytes:67108864,max_processes:8,
    wall_seconds:Math.min(10,w.budget_seconds),output_bytes:4096,capabilities:w.capabilities};
  if (!same(b.execution_policy,policy)||b.execution_policy_sha256!==digest(policy) ||
      b.source_digest!==w.source_digest || digest(w.files)!==w.source_digest ||
      !Array.isArray(bundle.files)||bundle.files.length!==w.files.length) fail();
  let total=0;
  const seen=new Set();
  for(const f of bundle.files) {
    if(!exact(f,['path','base64'])||typeof f.path!=='string'||seen.has(f.path)||
       typeof f.base64!=='string'||f.base64.length>1400000) fail();
    seen.add(f.path);
    const expected=w.files.filter(x=>x.path===f.path);
    const bytes=Buffer.from(f.base64,'base64');
    total+=bytes.length;
    if(expected.length!==1||total>1048576||bytes.toString('base64')!==f.base64||
       !hex(expected[0].sha256)||hash(bytes)!==expected[0].sha256) fail();
  }
  // No live actor / revocation / single-use state is available in this offline
  // verifier. Even a valid pair must never be accepted as current authorization.
  return {schema:'hackasandbox.bugython-preflight-evidence.v1',signatureVerified:true,
    sourceBytesVerified:true,policyBindingVerified:true,requestSha256:bundle.request.sha256,
    approvalSha256:bundle.approval.sha256,validAt:now,currentAuthorizationVerified:false,
    executionEnabled:false,admissionEnabled:false};
}
