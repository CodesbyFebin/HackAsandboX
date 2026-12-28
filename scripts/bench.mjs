#!/usr/bin/env node
// Local, synthetic control-plane microbenchmark; never launches a worker or model.
// Usage: node scripts/bench.mjs [--tasks 200] [--out bench.json]
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Control, verifyReceipt, verifyAuditChain } from '../sovereign/core.mjs';

const args = process.argv.slice(2);
const options = { tasks: 200, out: null };
const seen = new Set();
for (let i = 0; i < args.length; i += 2) {
  const name = args[i], value = args[i + 1];
  if (!['--tasks', '--out'].includes(name) || !value || value.startsWith('--') || seen.has(name)) {
    throw new Error('Usage: bench.mjs [--tasks 1..1000] [--out path]');
  }
  seen.add(name);
  options[name.slice(2)] = name === '--tasks' ? Number(value) : value;
}
const { tasks, out } = options;
assert(Number.isSafeInteger(tasks) && tasks >= 1 && tasks <= 1000, 'tasks must be an integer from 1 through 1000');
const batchSize = 50; // Below the unchanged 100-active-task quota.
const spec = i => ({ project: 'bench', repository: 'owner/repo', commit: 'a'.repeat(40), module: 'coding', prompt: 'benchmark ' + i, capabilities: ['read', 'edit', 'test'], network: 'deny', budgetSeconds: 300 });

const dir = mkdtempSync(join(tmpdir(), 'sovereign-bench-'));
const control = new Control(join(dir, 'db'));
const measure = async (name, fn) => {
  const started = performance.now();
  const count = await fn();
  return metric(name, performance.now() - started, count);
};
const metric = (name, ms, count) => ({ name, count, ms: Math.round(ms * 10) / 10, perSecond: Math.round(count / Math.max(ms / 1000, Number.EPSILON) * 10) / 10 });
const payload = 'x'.repeat(4096);
const results = [], ids = [];
const phase = { create: 0, finish: 0, export: 0 };
const elapsed = (fn, key) => {
  const start = performance.now();
  const value = fn();
  phase[key] += performance.now() - start;
  return value;
};
let maxQueued = 0;
try {
  for (let start = 0; start < tasks; start += batchSize) {
    const batch = new Set();
    elapsed(() => {
      for (let i = start; i < Math.min(start + batchSize, tasks); i++) {
        const id = control.create(spec(i)).id;
        batch.add(id);
        ids.push(id);
      }
    }, 'create');
    maxQueued = Math.max(maxQueued, batch.size);
    for (let i = 0, n = batch.size; i < n; i++) {
      const finished = elapsed(() => {
        const claim = control.claim(['coding'], ['test']);
        assert(claim && batch.delete(claim.id), 'unexpected or repeated claim');
        return control.finish(claim.id, claim.lease, { outcome: 'succeeded', artifacts: [{ name: 'out.txt', content: payload }] });
      }, 'finish');
      // Explicit synthetic evidence review and one-time export in this isolated fixture.
      // Finishing alone leaves awaiting_approval active and does not drain the quota.
      elapsed(() => {
        const approved = control.approve(finished.id, { decision: 'approve', manifestDigest: finished.receipt.manifestDigest });
        const exported = control.consume(finished.id, approved.approval);
        assert(exported.approval.consumed);
        assert.equal(exported.artifacts[0].content, payload);
        assert.equal(control.get(finished.id).state, 'completed');
      }, 'export');
    }
    assert.equal(batch.size, 0);
  }
  assert.equal(new Set(ids).size, tasks);
  assert.equal(control.claim(['coding'], ['test']), null);
  results.push(metric('create task', phase.create, tasks));
  results.push(metric('claim + finish with 4 KB artifact', phase.finish, tasks));
  results.push(metric('fixture approve + consume evidence', phase.export, tasks));
  // The public list is limited to 100. Read every recorded ID, not list().
  const finished = ids.map(id => control.get(id));
  assert(finished.every(t => t.state === 'completed' && t.receipt));
  results.push(await measure('artifact decrypt (4 KB)', () => {
    for (const t of finished) assert.equal(control.artifacts(t.id)[0].content, payload);
    return finished.length;
  }));
  results.push(await measure('receipt verify', () => {
    const registry = control.registry();
    for (const t of finished) assert.equal(verifyReceipt(t.receipt, registry), true);
    return finished.length;
  }));
  assert.equal(verifyAuditChain(control.audit()).ok, true);
  results.push(await measure('audit checkpoint', () => {
    assert.equal(control.verifyCheckpoint(control.checkpoint()).ok, true);
    return 1;
  }));
  results.push(await measure('backup (VACUUM INTO)', async () => {
    const { backup } = await import('../sovereign/backup.mjs');
    backup(join(dir, 'db'), join(dir, 'snapshot.sqlite'), { passphrase: 'benchmark-passphrase' });
    return 1;
  }));
} finally {
  control.close();
  rmSync(dir, { recursive: true, force: true });
}
const report = {
  schema: 'hackasandbox.benchmark.v1', node: process.version, tasks, results,
  qualification: 'synthetic local control-plane only; not model inference or independent approval',
  coverage: { completed: ids.length, artifactsVerified: ids.length, receiptsVerified: ids.length, maxQueued, batchSize, auditChainVerified: true },
};
const text = JSON.stringify(report, null, 2) + '\n';
if (out) writeFileSync(out, text);
console.log(text);
