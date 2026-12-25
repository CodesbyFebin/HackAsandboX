#!/usr/bin/env node
// Builds a CycloneDX 1.5 software bill of materials from pnpm-lock.yaml.
// --check regenerates the BOM in memory and fails when docs/sbom.cdx.json is stale.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const lockPath = join(root, 'pnpm-lock.yaml');
const outPath = join(root, 'docs', 'sbom.cdx.json');

export function parseLockfile(text) {
  const start = text.indexOf('\npackages:\n');
  if (start === -1) throw Error('pnpm-lock.yaml has no packages section');
  const rest = text.slice(start + '\npackages:\n'.length);
  const end = rest.search(/\n[a-z][a-zA-Z]*:/);
  const section = end === -1 ? rest : rest.slice(0, end);
  const packages = [];
  const pattern = /^ {2}'?((?:@[^/']+\/)?[^@'\s]+)@([^'(:\s]+)(?:\([^)]*\))*'?:\n(?: {4}.*\n)*? {4}resolution: \{integrity: (sha\d+)-([A-Za-z0-9+/=]+)\}/gm;
  for (const match of section.matchAll(pattern)) packages.push({ name: match[1], version: match[2], alg: match[3], integrity: match[4] });
  return packages;
}

export function buildBom({ lockfile, packageJson }) {
  const packages = parseLockfile(lockfile);
  if (!packages.length) throw Error('No packages were parsed from the lockfile');
  const seen = new Set();
  const components = [];
  for (const pkg of packages) {
    const key = pkg.name + '@' + pkg.version;
    if (seen.has(key)) continue;
    seen.add(key);
    components.push({
      type: 'library',
      name: pkg.name,
      version: pkg.version,
      purl: `pkg:npm/${pkg.name.startsWith('@') ? '%40' + pkg.name.slice(1).replace('/', '%2F') : pkg.name}@${pkg.version}`,
      hashes: [{ alg: pkg.alg.toUpperCase().replace('SHA', 'SHA-'), content: Buffer.from(pkg.integrity, 'base64').toString('hex') }],
    });
  }
  components.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  return {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    version: 1,
    metadata: {
      tools: [{ vendor: 'HackaSandbox', name: 'scripts/sbom.mjs', version: '1' }],
      component: { type: 'application', name: packageJson.name, version: packageJson.version },
    },
    components,
  };
}

const args = new Set(process.argv.slice(2));
const bom = buildBom({ lockfile: readFileSync(lockPath, 'utf8'), packageJson: JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) });
const serialised = JSON.stringify(bom, null, 2) + '\n';
const digest = createHash('sha256').update(serialised).digest('hex');
if (args.has('--check')) {
  const current = existsSync(outPath) ? readFileSync(outPath, 'utf8') : '';
  if (current !== serialised) { console.error('docs/sbom.cdx.json is stale; run node scripts/sbom.mjs'); process.exitCode = 1; }
  else console.log(`SBOM is current: ${bom.components.length} components, sha256 ${digest}`);
} else if (args.has('--write')) {
  writeFileSync(outPath, serialised);
  console.log(`Wrote docs/sbom.cdx.json: ${bom.components.length} components, sha256 ${digest}`);
} else {
  console.log(serialised);
}
