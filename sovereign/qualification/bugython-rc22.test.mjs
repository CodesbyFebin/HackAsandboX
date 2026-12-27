import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash, sign} from 'node:crypto';
import {Control, canonical, digest} from '../core.mjs';
import {server} from '../server.mjs';

const taskSpec = project => ({project,repository:'fixture/education',commit:'a'.repeat(40),
  module:'coding',prompt:'Harmless fixture only',capabilities:['read','test'],network:'deny',budgetSeconds:30});

test('RC22: generic worker cannot claim a Bugython project without signed policy binding', t=>{
  const dir=mkdtempSync(join(tmpdir(),'bugython-claim-gate-'));
  const c=new Control(dir);
  t.after(()=>{c.close();rmSync(dir,{recursive:true,force:true});});
  const blocked=c.create(taskSpec('bugython-tenant1'));
  assert.equal(c.claim(['coding'],['test']),null);
  assert.equal(c.get(blocked.id).state,'queued');
  const allowed=c.create(taskSpec('fixture-unrelated'));
  const lease=c.claim(['coding'],['test']);
  assert.equal(lease.id,allowed.id);
  assert.equal(c.get(blocked.id).state,'queued');
});

test('RC22: read-only artifact bytes are scoped, authenticated and never exposed via status', async t=>{
  const dir=mkdtempSync(join(tmpdir(),'bugython-evidence-'));
  const c=new Control(dir);
  const token='i'.repeat(40);
  const spec=taskSpec('bugython-a'), task=c.create(spec), content='harmless controlled evidence\n';
  // A historical completed-receipt fixture is created directly, not by bypassing the
  // new Bugython worker-execution guard. No workload is executed in this test.
  const artifacts=[{name:'fixture.txt',bytes:Buffer.byteLength(content),
    sha256:createHash('sha256').update(content).digest('hex')}];
  const manifest={schema:'hackasandbox.evidence.v1',taskId:task.id,taskDigest:digest(spec),
    commit:spec.commit,outcome:'succeeded',artifacts,recordedAt:Date.now(),
    assurance:'worker-reported; content hashes verified by control plane',zkProof:{status:'not_generated'}};
  const receipt={manifest,manifestDigest:digest(manifest),signature:sign(null,Buffer.from(canonical(manifest)),c.key).toString('base64'),keyId:c.keyId};
  c.db.prepare('INSERT INTO artifacts(task,name,content) VALUES(?,?,?)').run(task.id,'fixture.txt',c.sealArtifact(task.id,'fixture.txt',content));
  c.db.prepare('UPDATE tasks SET receipt=?,state=? WHERE id=?').run(canonical(receipt),'awaiting_approval',task.id);
  const other=c.create(taskSpec('bugython-b'));
  const app=server(c,{operatorToken:'o'.repeat(40),workerToken:'w'.repeat(40),bugython:{token,project:'bugython-a'}});
  await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
  t.after(async()=>{await new Promise(resolve=>app.close(resolve));c.close();rmSync(dir,{recursive:true,force:true});});
  const base='http://127.0.0.1:'+app.address().port;
  const get=(path,secret=token,method='GET')=>fetch(base+path,{method,headers:{Authorization:'Bearer '+secret}});
  const status=await get('/v1/status/bugython');
  assert.equal(status.status,200);
  assert.equal(JSON.stringify(await status.json()).includes(content),false);
  const ok=await get('/v1/evidence/bugython/'+task.id);
  assert.equal(ok.status,200);
  const body=await ok.json();
  assert.equal(body.schema,'hackasandbox.bugython.artifacts.v1');
  assert.equal(body.project,'bugython-a');
  assert.equal(body.manifestDigest,receipt.manifestDigest);
  assert.deepEqual(body.artifacts,[{name:'fixture.txt',content}]);
  assert.equal((await get('/v1/evidence/bugython/'+other.id)).status,403);
  assert.equal((await get('/v1/evidence/bugython/'+task.id,'bad')).status,401);
  assert.equal((await get('/v1/evidence/bugython/'+task.id,token,'POST')).status,403);
  assert.equal((await get('/v1/tasks/'+task.id+'/artifacts')).status,403);
  assert.equal((await get('/v1/worker/claim',token,'POST')).status,403);
});