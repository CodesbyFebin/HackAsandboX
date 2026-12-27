import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync,readFileSync} from 'node:fs';
import {tmpdir,platform,arch,cpus,totalmem} from 'node:os';
import {join} from 'node:path';
import {randomBytes} from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {Control,verifyReceipt,verifyAuditChain,digest} from '../../sovereign/core.mjs';
import {backup,restore,verifyBackup} from '../../sovereign/backup.mjs';

const path=mkdtempSync(join(tmpdir(),'sovereign-recovery-'));
const source=join(path,'source'), destination=join(path,'restored'), target=join(path,'snapshot.sqlite');
const passphrase=randomBytes(32).toString('hex'), count=50, bytes=4096;
const durations=[],start=performance.now();let control;
try{
  control=new Control(source);
  for(let i=0;i<count;i++){
    const before=performance.now();
    const t=control.create({project:'repeatable-drill',repository:'owner/repo',commit:'a'.repeat(40),module:'coding',prompt:'qualification fixture '+i,capabilities:['test'],network:'deny',budgetSeconds:3600});
    const claim=control.claim();assert.equal(claim.id,t.id);
    control.finish(t.id,claim.lease,{outcome:'succeeded',artifacts:[{name:'output.txt',content:String(i).padStart(4,'0')+'x'.repeat(bytes-4)}]});
    durations.push(performance.now()-before);
  }
  control.rotateArtifactKey();control.rotateKey({reason:'recovery drill'});
  const trusted=structuredClone(control.registry()),checkpoint=control.checkpoint();
  const before=digest(control.list().map(t=>[t,control.artifacts(t.id)]));
  assert.equal(verifyAuditChain(control.audit()).ok,true);
  control.close();control=null;
  const t1=performance.now();const manifest=backup(source,target,{passphrase});const backupMs=performance.now()-t1;
  const manifestPath=target+'.manifest.json';verifyBackup(manifestPath,{trusted});
  assert.equal(manifest.schema,'hackasandbox.backup.v3');
  // Recovery from total disappearance of original data (temporary isolated drill only).
  rmSync(source,{recursive:true,force:true});
  const t2=performance.now();restore(manifestPath,destination,{trusted,passphrase});const restoreMs=performance.now()-t2;
  control=new Control(destination);
  assert.equal(digest(control.list().map(t=>[t,control.artifacts(t.id)])),before);
  assert.equal(control.verifyCheckpoint(checkpoint).ok,true);
  for(const t of control.list())assert.equal(verifyReceipt(t.receipt,trusted),true);
  const original=readFileSync(target+'.artifact-keys.enc.json');
  writeFileSync(target+'.artifact-keys.enc.json',Buffer.concat([original,Buffer.from('tampered')]));
  assert.throws(()=>restore(manifestPath,destination,{trusted,passphrase,force:true}),/bytes do not match/);
  assert.equal(digest(control.list().map(t=>[t,control.artifacts(t.id)])),before);
  const sorted=durations.sort((a,b)=>a-b);
  const report={schema:'hackasandbox.qualification.recovery.v1',node:process.version,platform:platform(),architecture:arch(),logicalCpus:cpus().length,memoryBytes:totalmem(),workload:{tasks:count,artifactBytes:bytes,operationsPerTask:['create','claim','finish'],rotations:['artifact','signing']},metrics:{createClaimFinishP50Ms:sorted[Math.floor(count*.5)],createClaimFinishP95Ms:sorted[Math.ceil(count*.95)-1],backupMs,restoreMs,totalMs:performance.now()-start},checks:{sourceDeleted:true,independentTrust:true,checkpointVerified:true,everyReceiptVerified:true,everyArtifactMatched:true,tamperedBackupRejected:true},rpoMeasuredRecordsLost:0,qualification:'isolated local SQLite drill; not a production SLA'};
  if(process.argv[2])writeFileSync(process.argv[2],JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify(report,null,2));
}finally{control?.close();rmSync(path,{recursive:true,force:true});}
