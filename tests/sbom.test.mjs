import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildBom, parseLockfile } from '../scripts/sbom.mjs';

const lockfile = readFileSync('pnpm-lock.yaml', 'utf8');
const packageJson = JSON.parse(readFileSync('package.json', 'utf8'));

test('the lockfile parses into name, version and integrity for every package', () => {
  const packages = parseLockfile(lockfile);
  assert.ok(packages.length > 500, `expected hundreds of packages, parsed ${packages.length}`);
  assert.ok(packages.every(p => p.name && p.version && /^sha\d+$/.test(p.alg) && /^[A-Za-z0-9+/=]+$/.test(p.integrity)));
  assert.ok(packages.some(p => p.name === 'next' && p.version === '16.4.2'), 'a known direct dependency is present');
  assert.ok(packages.some(p => p.name.startsWith('@')), 'scoped packages are parsed');
});

test('the CycloneDX BOM lists every package with a purl and a decoded hash', () => {
  const bom = buildBom({ lockfile, packageJson });
  assert.equal(bom.bomFormat, 'CycloneDX');
  assert.equal(bom.specVersion, '1.5');
  assert.equal(bom.metadata.component.name, packageJson.name);
  assert.equal(bom.metadata.component.version, packageJson.version);
  assert.ok(bom.components.length > 500);
  const keys = new Set(bom.components.map(c => c.name + '@' + c.version));
  assert.equal(keys.size, bom.components.length, 'components are unique');
  for (const c of bom.components) {
    assert.equal(c.type, 'library');
    assert.ok(c.purl.startsWith('pkg:npm/') && c.purl.endsWith('@' + c.version));
    assert.equal(c.hashes[0].alg, 'SHA-512');
    assert.match(c.hashes[0].content, /^[0-9a-f]{128}$/, 'the integrity hash is hex-encoded SHA-512');
    if (c.name.startsWith('@')) assert.ok(c.purl.startsWith('pkg:npm/%40'), 'scoped names are percent-encoded in the purl');
  }
  const sorted = [...bom.components].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  assert.deepEqual(bom.components.map(c => c.purl), sorted.map(c => c.purl), 'components are sorted deterministically');
});

test('docs/sbom.cdx.json matches the lockfile', () => {
  const committed = readFileSync('docs/sbom.cdx.json', 'utf8');
  const regenerated = JSON.stringify(buildBom({ lockfile, packageJson }), null, 2) + '\n';
  assert.equal(committed, regenerated, 'run node scripts/sbom.mjs --write after changing dependencies');
});
