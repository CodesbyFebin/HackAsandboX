import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtemp, writeFile, rm, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, createHash, verify } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import { Control, canonical } from '../../sovereign/core.mjs';
import { server } from '../../sovereign/server.mjs';
import { Client, DockerExecutor, runOnce, reapOrphanContainers, OWNER_LABEL } from '../../sovereign/worker.mjs';
const exec=promisify(execFile);
const docker=(...args)=>exec('docker',args,{timeout:120000,maxBuffer:2000000});
const image=process.env.SOVEREIGN_IMAGE;
const path=await mkdtemp(join(tmpdir(),'rootless-qualification-')), repo=join(path,'repo');
await mkdir(repo);
const git=async(...args)=>(await exec('git',['-C',repo,...args])).stdout.trim();
await git('init','-q');await git('config','user.email','qualification@example.invalid');await git('config','user.name','Qualification');
async function commit(contents){
  await writeFile(join(repo,'isolation.test.mjs'),contents);
  await git('add','.');await git('commit','-qm','qualification fixture');return git('rev-parse','HEAD');
}
const isolated=await commit(`
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {networkInterfaces} from 'node:os';
test('actual kernel enforcement',()=>{
  assert.equal(process.getuid(),65534);
  assert.deepEqual(Object.keys(networkInterfaces()).filter(n=>n!=='lo'),[]);
  assert.throws(()=>writeFileSync('/rootless-probe','forbidden'),/EROFS|EACCES/);
  assert.throws(()=>readFileSync('/run/rootless-probe'),/ENOENT/);
  assert.throws(()=>writeFileSync('/source.tar','forbidden'),/EROFS|EACCES/);
  writeFileSync('/workspace/allowed','ok');
  const status=readFileSync('/proc/self/status','utf8');
  assert.match(status,/CapEff:\\s+0+\\n/);
  assert.match(status,/NoNewPrivs:\\s+1/);
  assert.match(status,/Seccomp:\\s+2/);
  assert.equal(readFileSync('/sys/fs/cgroup/memory.max','utf8').trim(),'268435456');
  assert.equal(readFileSync('/sys/fs/cgroup/pids.max','utf8').trim(),'64');
  const [quota,period]=readFileSync('/sys/fs/cgroup/cpu.max','utf8').trim().split(' ').map(Number);
  assert.equal(quota/period,1);
});
`);
const hanging=await commit("import {test} from 'node:test'; test('hold until lease expiry',()=>new Promise(resolve=>setTimeout(resolve,120000)));\n");
const directory=join(path,'data'), control=new Control(directory);
const pinnedPublicKey=control.publicKey;
const operatorToken=randomBytes(32).toString('hex'), workerToken=randomBytes(32).toString('hex');
const app=server(control,{operatorToken,workerToken});
await new Promise(resolve=>app.listen(0,'127.0.0.1',resolve));
const origin='http://127.0.0.1:'+app.address().port, client=new Client(origin,workerToken);
const repositories={'owner/repo':repo}, executor=new DockerExecutor({image,repositories});
const task=(commit,budgetSeconds)=>control.create({project:'qualification',repository:'owner/repo',commit,module:'coding',prompt:'Run actual test',capabilities:['test'],network:'deny',budgetSeconds});
const ids=async id=>(await docker('ps','-a','--no-trunc','--quiet','--filter','label='+OWNER_LABEL,'--filter','label=hackasandbox.task='+id)).stdout.trim().split('\n').filter(Boolean);
let child, crashTask;
try{
  await executor.ready();
  const normal=task(isolated,120);
  assert.equal(await runOnce(client,executor.execute.bind(executor)),true);
  const actual=control.artifacts(normal.id);
  console.log(actual.find(a=>a.name==='test-output.txt')?.content);
  const receipt=control.get(normal.id).receipt;
  assert.equal(receipt.manifest.outcome,'succeeded');
  assert.equal(receipt.manifest.taskId,normal.id);
  assert.equal(receipt.manifest.commit,isolated);
  const manifestBytes=Buffer.from(canonical(receipt.manifest));
  assert.equal(createHash('sha256').update(manifestBytes).digest('hex'),receipt.manifestDigest);
  assert.equal(receipt.keyId,'ed25519:'+createHash('sha256').update(pinnedPublicKey).digest('hex'));
  assert.equal(verify(null,manifestBytes,pinnedPublicKey,Buffer.from(receipt.signature,'base64')),true);
  assert.ok(actual.length>0);
  assert.deepEqual(actual.map(a=>({name:a.name,bytes:Buffer.byteLength(a.content),
    sha256:createHash('sha256').update(a.content).digest('hex')})).sort((a,b)=>a.name.localeCompare(b.name)),
    [...receipt.manifest.artifacts].sort((a,b)=>a.name.localeCompare(b.name)));
  console.log(JSON.stringify({actualArtifactBytesVerified:true,receiptSignatureVerified:true,
    fixtureCommit:isolated,manifestDigest:receipt.manifestDigest,
    assurance:'test-local pinned key; worker-reported outcome, not external attestation'}));
  assert.equal((await ids(normal.id)).length,0);
  crashTask=task(hanging,35);
  const repoFile=join(path,'repositories.json');await writeFile(repoFile,JSON.stringify(repositories));
  child=spawn(process.execPath,['sovereign/worker.mjs'],{
    env:{...process.env,SOVEREIGN_ORIGIN:origin,SOVEREIGN_WORKER_TOKEN:workerToken,SOVEREIGN_IMAGE:image,SOVEREIGN_REPOSITORIES:repoFile,SOVEREIGN_MODE:'test'},
    stdio:['ignore','inherit','inherit']
  });
  let containers=[];
  while(Date.now()<crashTask.deadline-10000){
    containers=await ids(crashTask.id);
    if(containers.length&&(await docker('inspect','--format','{{.State.Running}}',containers[0])).stdout.trim()==='true')break;
    await sleep(250);
  }
  assert.equal(containers.length,1,'real worker must create a container');
  assert.equal((await docker('inspect','--format','{{.State.Running}}',containers[0])).stdout.trim(),'true');
  const lease=control.row(crashTask.id).lease;
  assert.ok(lease);
  const exited=once(child,'exit');child.kill('SIGKILL');await exited;child=null;
  const isActive=async(id,lease)=>(await client.call('/v1/worker/tasks/'+id+'/lease-status',{lease})).active;
  assert.equal(await isActive(crashTask.id,lease),true);
  assert.deepEqual(await reapOrphanContainers(exec,{isActive}),[],'active orphan must not be removed yet');
  await sleep(Math.max(0,crashTask.deadline-Date.now())+250);
  assert.equal(await isActive(crashTask.id,lease),false);
  assert.deepEqual(await reapOrphanContainers(exec,{isActive}),containers);
  assert.equal((await ids(crashTask.id)).length,0);
  control.transaction(()=>control.expire());
  assert.equal(control.get(crashTask.id).state,'failed');
  await assert.rejects(()=>client.call('/v1/worker/tasks/'+crashTask.id+'/finish',{lease,outcome:'succeeded',artifacts:[]}),e=>e.status===409);
  console.log(JSON.stringify({image,rootless:true,kernelQuotas:true,networkNone:true,readOnlyRoot:true,workerSigkill:true,expiredLeaseReaped:true,staleCompletionRejected:true}));
}finally{
  if(child){const exiting=once(child,'exit');child.kill('SIGKILL');await exiting;}
  if(crashTask)for(const id of await ids(crashTask.id))await docker('rm','-f',id);
  await new Promise(resolve=>app.close(resolve));control.close();await rm(path,{recursive:true,force:true});
}
