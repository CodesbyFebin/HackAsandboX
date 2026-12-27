// Synthetic signed test records; no runtime admission or execution.
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync, sign} from 'node:crypto';
import {verifyPreflightEvidence} from './bugython-preflight.mjs';

const canonical = x => Array.isArray(x) ? '['+x.map(canonical).join(',')+']' :
  x !== null && typeof x === 'object' ? '{'+Object.keys(x).sort().map(k=>JSON.stringify(k)+':'+canonical(x[k])).join(',')+'}' : JSON.stringify(x);
const sha = x => createHash('sha256').update(x).digest('hex');
const digest = x=>sha(canonical(x));
function fixture(change = ()=>{}) {
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const pub=publicKey.export({type:'spki',format:'der'}).subarray(-32).toString('hex');
  const envelope=p=>{
    p={...p,v:2,kid:pub.slice(0,16)};
    return {payload:p,sha256:digest(p),signing:'Ed25519',signature:sign(null,Buffer.from(canonical(p)),privateKey).toString('hex')};
  };
  const bytes=Buffer.from('harmless educational test data');
  const files=[{path:'fixture.txt',sha256:sha(bytes)}];
  const w={id:'fixture',network:'deny',budget_seconds:120,capabilities:['read','test'],files,source_digest:digest(files)};
  const catalog={schema:'bugython.workloads.v1',workloads:[w]};
  const trust={tenant:'tenant-test',project:'bugython-education',catalog_sha256:digest(catalog),
    runtime_commit:'a'.repeat(40),runtime_public_key_sha256:'b'.repeat(64),bugython_public_keys:[pub]};
  const policy={network:'deny',filesystem:'read-only',cpu_seconds:2,memory_bytes:67108864,
    max_processes:8,wall_seconds:10,output_bytes:4096,capabilities:w.capabilities};
  const b={scope:'rc23-fixture.invalid',challenge_id:'EDU',challenge_deadline:2000,
    challenge_authorization_sha256:'c'.repeat(64),scope_policy_sha256:'d'.repeat(64),
    catalog_sha256:trust.catalog_sha256,workload_id:w.id,workload:w,source_digest:w.source_digest,
    execution_policy:policy,execution_policy_sha256:digest(policy),runtime:{project:trust.project,
      repository:'CodesbyFebin/HackAsandboX',commit_algorithm:'sha1',commit:trust.runtime_commit,
      public_key_sha256:trust.runtime_public_key_sha256}};
  const r={schema:'bugython.workload-request.v2',id:'e'.repeat(32),tenant:trust.tenant,requester_id:1,
    binding:b,requested_at:1000,expires_at:1600};
  const a={schema:'bugython.workload-approval.v2',id:r.id,tenant:trust.tenant,requester_id:1,approver_id:2,
    binding:b,type:'workload_authorization',purpose:'authorization_preflight_only',executionEnabled:false,
    approved_at:1100,expires_at:1400};
  change(r,a,b);
  const request=envelope(r);
  const approval=envelope({...a,request_sha256:request.sha256});
  return {bundle:{request,approval,catalog,files:[{path:'fixture.txt',base64:bytes.toString('base64')}]},trust};
}
test('real Ed25519 and bytes; repeat verification is not admission',()=>{
  const {bundle,trust}=fixture();
  for(let i=0;i<2;i++){
    const result=verifyPreflightEvidence(bundle,trust,1200);
    assert.equal(result.signatureVerified,true);
    assert.equal(result.sourceBytesVerified,true);
    assert.equal(result.policyBindingVerified,true);
    assert.equal(result.currentAuthorizationVerified,false);
    assert.equal(result.executionEnabled,false);
    assert.equal(result.admissionEnabled,false);
  }
});
const cases={
  'signature alteration':(b)=>b.approval.signature='0'.repeat(128),
  'wrong key':(_b,t)=>t.bugython_public_keys=['0'.repeat(64)],
  'wrong tenant':(_b,t)=>t.tenant='different',
  'wrong runtime commit':(_b,t)=>t.runtime_commit='f'.repeat(40),
  'wrong runtime key':(_b,t)=>t.runtime_public_key_sha256='f'.repeat(64),
  'altered source':b=>b.files[0].base64=Buffer.from('changed').toString('base64'),
  'missing source':b=>b.files=[],
  'altered catalog':b=>b.catalog.workloads[0].budget_seconds++,
  'unexpected envelope key':b=>b.request.extra=true,
};
for(const [name,change] of Object.entries(cases)) test(name,()=>{
  const {bundle,trust}=fixture(); change(bundle,trust);
  assert.throws(()=>verifyPreflightEvidence(bundle,trust,1200));
});
for(const [name,change] of Object.entries({
  'signed policy escalation':(_r,_a,b)=>{b.execution_policy.memory_bytes++;b.execution_policy_sha256=digest(b.execution_policy);},
  'signed execution claim':(_r,a)=>a.executionEnabled=true,
  'same actor':(_r,a)=>a.approver_id=1,
  'signed noneducational scope':(_r,_a,b)=>b.scope='outside.invalid',
  'historical v1 schema':r=>r.schema='bugython.workload-request.v1',
  'approval before request':(r,a)=>a.approved_at=r.requested_at-1,
})) test(name,()=>{
  const {bundle,trust}=fixture(change);
  assert.throws(()=>verifyPreflightEvidence(bundle,trust,1200));
});
test('expired and future evidence rejected',()=>{
  const {bundle,trust}=fixture();
  assert.throws(()=>verifyPreflightEvidence(bundle,trust,1400));
  assert.throws(()=>verifyPreflightEvidence(bundle,trust,1099));
});
