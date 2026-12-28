import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';

const path = fileURLToPath(new URL('../../scripts/bench.mjs', import.meta.url));
test('benchmark drains the bounded queue and verifies every one of 200 retained tasks', () => {
  const result = spawnSync(process.execPath, [path, '--tasks', '200'], {encoding:'utf8', timeout:60000});
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.tasks, 200);
  assert.deepEqual(report.coverage, {completed:200, artifactsVerified:200, receiptsVerified:200, maxQueued:50, batchSize:50, auditChainVerified:true});
  for (const step of report.results.slice(0,5)) assert.equal(step.count,200);
  assert.match(report.qualification, /not model inference/);
});
test('invalid workload sizes fail instead of reporting qualification', () => {
  for (const size of ['0','-1','1001','1.5','NaN']) {
    const result=spawnSync(process.execPath,[path,'--tasks',size],{encoding:'utf8',timeout:5000});
    assert.notEqual(result.status,0);
    assert.equal(result.stdout,'');
  }
});
