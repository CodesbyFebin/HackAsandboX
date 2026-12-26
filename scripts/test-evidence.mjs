#!/usr/bin/env node
// Runs the JS/TS suites and records the measured counts in docs/test-evidence.json.
// --check also fails when README.md, sovereign/README.md or docs/wiki/AUDIT.md state counts that differ from the run.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const evidencePath = join(root, 'docs', 'test-evidence.json');
const list = dir => readdirSync(join(root, dir)).filter(f => f.endsWith('.test.mjs')).sort().map(f => dir + '/' + f);
const suites = { portal: list('tests'), sovereign: list('sovereign/tests') };

function run(files) {
  let output;
  try { output = execFileSync(process.execPath, ['--experimental-strip-types', '--test', '--test-reporter=tap', ...files], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }); }
  catch (e) { output = (e.stdout ?? '') + (e.stderr ?? ''); }
  const count = key => Number(output.match(new RegExp('^# ' + key + ' (\\d+)$', 'm'))?.[1] ?? NaN);
  return { tests: count('tests'), pass: count('pass'), fail: count('fail') };
}

const measured = {
  schema: 'hackasandbox.test-evidence.v1',
  generatedAt: new Date().toISOString(),
  node: process.version,
  command: 'node --experimental-strip-types --test tests/*.test.mjs sovereign/tests/*.test.mjs',
  portal: run(suites.portal),
  sovereign: run(suites.sovereign),
};
measured.total = { tests: measured.portal.tests + measured.sovereign.tests, pass: measured.portal.pass + measured.sovereign.pass, fail: measured.portal.fail + measured.sovereign.fail };
const combined = run([...suites.portal, ...suites.sovereign]);
if (combined.tests !== measured.total.tests || combined.fail !== measured.total.fail) throw Error('Combined run disagrees with per-suite counts: ' + JSON.stringify(combined));

const claims = [
  { file: 'README.md', claims: [
    { label: 'total JS/TS tests', re: /\*\*(\d+) JS\/TS tests\*\*/, value: measured.total.tests },
    { label: 'Sovereign tests', re: /\*\*(\d+) Sovereign tests\*\*/, value: measured.sovereign.tests }] },
  { file: 'sovereign/README.md', claims: [
    { label: 'Sovereign tests', re: /^(\d+) Sovereign tests cover/m, value: measured.sovereign.tests }] },
  { file: 'docs/wiki/AUDIT.md', claims: [
    { label: 'total JS/TS tests', re: /contains (\d+) JS\/TS tests/, value: measured.total.tests },
    { label: 'Sovereign tests', re: /tests: (\d+) Sovereign tests/, value: measured.sovereign.tests },
    { label: 'application tests', re: /Sovereign tests and (\d+) application/, value: measured.portal.tests }] },
];
const mismatches = [];
for (const { file, claims: fileClaims } of claims) {
  const text = readFileSync(join(root, file), 'utf8');
  for (const claim of fileClaims) {
    const found = text.match(claim.re);
    if (!found) mismatches.push(`${file}: no ${claim.label} claim found (${claim.re})`);
    else if (Number(found[1]) !== claim.value) mismatches.push(`${file}: states ${found[1]} ${claim.label} but the run measured ${claim.value}`);
  }
}

const args = new Set(process.argv.slice(2));
if (args.has('--write')) writeFileSync(evidencePath, JSON.stringify(measured, null, 2) + '\n');
if (args.has('--check') && existsSync(evidencePath)) {
  const recorded = JSON.parse(readFileSync(evidencePath, 'utf8'));
  if (recorded.total?.tests !== measured.total.tests || recorded.sovereign?.tests !== measured.sovereign.tests) mismatches.push(`docs/test-evidence.json records ${recorded.total?.tests}/${recorded.sovereign?.tests} but the run measured ${measured.total.tests}/${measured.sovereign.tests}; regenerate with --write`);
}
console.log(JSON.stringify(measured, null, 2));
if (args.has('--check') && mismatches.length) { console.error('Documentation count mismatch:\n' + mismatches.map(m => ' - ' + m).join('\n')); process.exitCode = 1; }
else if (measured.total.fail > 0) process.exitCode = 1;
