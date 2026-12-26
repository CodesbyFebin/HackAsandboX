#!/usr/bin/env node
// Reproducible micro-benchmarks for the Sovereign control plane. Prints measured timings as JSON.
// Usage: node scripts/bench.mjs [--tasks 200] [--out bench.json]
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Control, verifyReceipt } from '../sovereign/core.mjs';

const args = process.argv.slice(2);
const flag = (name, fallback) => { const i = args.indexOf(name); return i === -1 ? fallback : Number(args[i + 1]); };
const tasks = flag('--tasks', 200);
const out = flag('--out', null);
const spec = i => ({ project: 'bench', repository: 'owner/repo', commit: 'a'.repeat(40), module: 'coding', prompt: 'benchmark ' + i, capabilities: ['read', 'edit', 'test'], network: 'deny', budgetSeconds: 300 });

const dir = mkdtempSync(join(tmpdir(), 'sovereign-bench-'));
const control = new Control(dir);
const measure = async (name, fn) => {
  const started = performance.now();
  const result = await fn();
  const ms = performance.now() - started;
  return { name, ms: Math.round(ms * 10) / 10, perSecond: Math.round((typeof result === 'number' ? result : 0) / (ms / 1000) * 10) / 10 };
};
const payload = 'x'.repeat(4096);
const results = [];
try {
  results.push(await measure('create task', () => { for (let i = 0; i < tasks; i++) control.create(spec(i)); return tasks; }));
  results.push(await measure('claim + finish with 4 KB artifact', () => {
    let done = 0;
    for (let i = 0; i < tasks; i++) { const claim = control.claim(['coding'], ['test']); control.finish(claim.id, claim.lease, { outcome: 'succeeded', artifacts: [{ name: 'out.txt', content: payload }] }); done++; }
    return done;
  }));
  const finished = control.list().filter(t => t.receipt);
  results.push(await measure('artifact decrypt (4 KB)', () => { for (const t of finished) control.artifacts(t.id); return finished.length; }));
  results.push(await measure('receipt verify', () => { for (const t of finished) verifyReceipt(t.receipt, control.registry()); return finished.length; }));
  results.push(await measure('audit checkpoint', () => { control.checkpoint(); return 1; }));
  results.push(await measure('backup (VACUUM INTO)', async () => { const { backup } = await import('../sovereign/backup.mjs'); backup(dir, join(dir, '..', 'sovereign-bench-' + process.pid + '.sqlite'), { passphrase: 'benchmark-passphrase' }); return 1; }));
} finally {
  for (const file of [join(dir, '..', 'sovereign-bench-' + process.pid + '.sqlite'), join(dir, '..', 'sovereign-bench-' + process.pid + '.sqlite.manifest.json'), join(dir, '..', 'sovereign-bench-' + process.pid + '.sqlite.signing.enc.json'), join(dir, '..', 'sovereign-bench-' + process.pid + '.sqlite.keys.json'), join(dir, '..', 'sovereign-bench-' + process.pid + '.sqlite.artifact-keys.json')]) rmSync(file, { force: true });
  control.close();
  rmSync(dir, { recursive: true, force: true });
}
const report = { schema: 'hackasandbox.benchmark.v1', node: process.version, tasks, results };
const text = JSON.stringify(report, null, 2) + '\n';
if (out) writeFileSync(out, text);
console.log(text);
