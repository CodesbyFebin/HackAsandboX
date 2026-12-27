import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildBom, parseLockfile, parseSnapshots, validateBom, repositoryInventory } from '../scripts/sbom.mjs';

const lockfile = readFileSync('pnpm-lock.yaml', 'utf8');
const packageJson = JSON.parse(readFileSync('package.json', 'utf8'));
const nextRef = 'pkg:npm/next@' + packageJson.dependencies.next;

test('the lockfile parses into name, version and integrity for every package', () => {
  const packages = parseLockfile(lockfile);
  assert.ok(packages.length > 500, `expected hundreds of packages, parsed ${packages.length}`);
  assert.ok(packages.every(p => p.name && p.version && /^sha\d+$/.test(p.alg) && /^[A-Za-z0-9+/=]+$/.test(p.integrity)));
  assert.ok(packages.some(p => p.name === 'next' && p.version === packageJson.dependencies.next), 'a known direct dependency is present');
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
  const sorted = [...bom.components].sort((a, b) => a.purl < b.purl ? -1 : a.purl > b.purl ? 1 : 0);
  assert.deepEqual(bom.components.map(c => c.purl), sorted.map(c => c.purl), 'components are sorted deterministically');
});

test('docs/sbom.cdx.json matches the lockfile', () => {
  const committed = readFileSync('docs/sbom.cdx.json', 'utf8');
  const regenerated = JSON.stringify(buildBom({ lockfile, packageJson, additional: repositoryInventory() }), null, 2) + '\n';
  assert.equal(committed, regenerated, 'run node scripts/sbom.mjs --write after changing dependencies');
});

test('the BOM carries a dependency graph that only references listed components', () => {
  const bom = buildBom({ lockfile, packageJson });
  assert.equal(bom.dependencies.length, bom.components.length + 1, 'every component has a dependency entry');
  const refs = new Set([bom.metadata.component['bom-ref'], ...bom.components.map(c => c.purl)]);
  for (const d of bom.dependencies) {
    assert.ok(refs.has(d.ref));
    for (const dep of d.dependsOn) assert.ok(refs.has(dep), 'dependsOn must be a listed component: ' + dep);
  }
  const next = bom.dependencies.find(d => d.ref === nextRef);
  assert.ok(next, 'the exact pinned Next package is listed');
  assert.ok(next.dependsOn.length >= 5, 'a known package lists its dependencies');
  assert.ok(bom.dependencies.some(d => d.dependsOn.length > 0), 'the graph is not empty');
  assert.equal(validateBom(bom), true);
});

test('lockfile parsing fails closed on entries it cannot read', () => {
  const broken = lockfile.replace(/^( {2}'?@alloc\/quick-lru@5\.2\.0'?:)\n(?: {4}.*\n)*? {4}resolution: \{integrity: [^}]+\}\n/m, '$1\n');
  assert.throws(() => parseLockfile(broken), /no integrity hash/);
  assert.throws(() => parseLockfile('\npackages:\n  not-a-valid-key:\n    resolution: {integrity: sha512-AAAA}\n'), /Unreadable lockfile key|no integrity hash|Incomplete pnpm lockfile/);
  assert.throws(() => parseLockfile('lockfileVersion: 9\n'), /Incomplete pnpm lockfile/);
  const badSnapshot = lockfile.replace(/^snapshots:\n/m, 'snapshots:\n  broken-entry\n');
  assert.throws(() => parseSnapshots(badSnapshot), /Unreadable lockfile snapshot|Implicit keys|Missing|Unexpected|nested mappings/i);
});

test('the CycloneDX validator rejects malformed BOMs', () => {
  const bom = buildBom({ lockfile, packageJson });
  const clone = () => JSON.parse(JSON.stringify(bom));
  assert.throws(() => validateBom({ ...clone(), specVersion: '1.4' }), /specVersion/);
  assert.throws(() => validateBom({ ...clone(), bomFormat: 'SPDX' }), /bomFormat/);
  const badPurl = clone(); badPurl.components[0].purl = 'pkg:generic/foo@1';
  assert.throws(() => validateBom(badPurl), /bad purl/);
  const badHash = clone(); badHash.components[0].hashes[0].content = 'zz';
  assert.throws(() => validateBom(badHash), /hash content|official CycloneDX/);
  const dup = clone(); dup.components.push({ ...dup.components[0] });
  assert.throws(() => validateBom(dup), /duplicate or missing bom-ref|official CycloneDX/);
  const missingDep = clone(); missingDep.dependencies[0].dependsOn = ['pkg:npm/not-a-component@1.0.0'];
  assert.throws(() => validateBom(missingDep), /dependsOn ref is not a component/);
  const shortDeps = clone(); shortDeps.dependencies.pop();
  assert.throws(() => validateBom(shortDeps), /dependencies must list every component/);
});

test('official schema rejects unknown fields, duplicate dependency refs, and verifies multi-ecosystem inventory', () => {
  const bom=buildBom({lockfile,packageJson,additional:repositoryInventory()});
  const refs=bom.components.map(c=>c['bom-ref']);
  assert.ok(refs.some(r=>r.startsWith('source:public/hacksandbox/')));
  assert.equal(refs.filter(r=>r.startsWith('source:public/starter-workspaces/')).length,11);
  assert.ok(refs.some(r=>r.startsWith('source:vendor/cyclonedx-1.5/')));
  assert.ok(refs.some(r=>r.startsWith('action:actions/checkout@')));
  assert.ok(bom.dependencies[0].dependsOn.includes(nextRef));
  assert.throws(()=>validateBom({...bom,unrecognized:true}),/official CycloneDX/);
  const copy=structuredClone(bom);copy.dependencies[1]=structuredClone(copy.dependencies[0]);
  assert.throws(()=>validateBom(copy),/duplicate or unknown|official CycloneDX/);
});

test('dependency edges preserve optional packages and union all peer contexts', () => {
  const sample=`importers:
  .: {}
packages:
  foo@1.0.0: {}
snapshots:
  foo@1.0.0(bar@1.0.0):
    dependencies:
      bar: 1.0.0
  foo@1.0.0(bar@2.0.0):
    dependencies:
      bar: 2.0.0
    optionalDependencies:
      baz: 3.0.0
`;
  assert.deepEqual(parseSnapshots(sample).get('foo@1.0.0'),[{name:'bar',version:'1.0.0'},{name:'bar',version:'2.0.0'},{name:'baz',version:'3.0.0'}]);
});
