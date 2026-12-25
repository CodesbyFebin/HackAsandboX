#!/usr/bin/env node
// Builds a CycloneDX 1.5 software bill of materials from pnpm-lock.yaml, with the dependency graph
// parsed from the lockfile snapshots. Parsing fails closed: an entry it cannot read is an error, never a silent gap.
// --check regenerates the BOM in memory and fails when docs/sbom.cdx.json is stale.
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const lockPath = join(root, 'pnpm-lock.yaml');
const outPath = join(root, 'docs', 'sbom.cdx.json');

function section(text, name) {
  const marker = '\n' + name + ':\n';
  const start = text.indexOf(marker);
  if (start === -1) throw Error(`pnpm-lock.yaml has no ${name} section`);
  const rest = text.slice(start + marker.length);
  const end = rest.search(/\n[a-z][a-zA-Z]*:/);
  return end === -1 ? rest : rest.slice(0, end);
}

function blocks(text) {
  return text.split(/\n(?= {2}\S)/).map(b => b.replace(/^\n+/, '')).filter(Boolean);
}

function splitKey(key) {
  const base = key.split('(')[0];
  const at = base.lastIndexOf('@');
  if (at <= 0) throw Error('Unreadable lockfile key: ' + key);
  return { name: base.slice(0, at), version: base.slice(at + 1) };
}

export function purlOf(name, version) {
  const encoded = name.startsWith('@') ? '%40' + name.slice(1).replace('/', '%2F') : encodeURIComponent(name);
  return `pkg:npm/${encoded}@${version}`;
}

export function parseLockfile(text) {
  const packages = [];
  for (const block of blocks(section(text, 'packages'))) {
    const header = /^ {2}'?([^'\n]+?)'?:\s*$/m.exec(block.split('\n')[0]);
    if (!header) throw Error('Unreadable lockfile entry: ' + block.split('\n')[0].trim());
    const integrity = /resolution: \{integrity: (sha\d+)-([A-Za-z0-9+/=]+)\}/.exec(block);
    if (!integrity) throw Error('Lockfile entry has no integrity hash: ' + header[1]);
    packages.push({ ...splitKey(header[1]), alg: integrity[1], integrity: integrity[2] });
  }
  if (!packages.length) throw Error('No packages were parsed from the lockfile');
  return packages;
}

export function parseSnapshots(text) {
  const edges = new Map();
  for (const block of blocks(section(text, 'snapshots'))) {
    const lines = block.split('\n');
    const header = /^ {2}'?([^'\n]+?)'?:\s*(\{\})?\s*$/.exec(lines[0]);
    if (!header) throw Error('Unreadable lockfile snapshot: ' + lines[0].trim());
    const key = splitKey(header[1]);
    const deps = [];
    let inside = false;
    for (const line of lines.slice(1)) {
      if (/^ {4}dependencies:$/.test(line)) { inside = true; continue; }
      if (inside && /^ {6}\S/.test(line)) {
        const match = /^ {6}'?([^':]+?)'?: (.+)$/.exec(line);
        if (!match) throw Error('Unreadable snapshot dependency: ' + line.trim());
        deps.push(splitKey(match[1] + '@' + match[2].replace(/\(.*$/, '')));
      } else if (inside) inside = false;
    }
    edges.set(key.name + '@' + key.version, deps);
  }
  return edges;
}

export function buildBom({ lockfile, packageJson }) {
  const packages = parseLockfile(lockfile);
  const edges = parseSnapshots(lockfile);
  const components = [];
  const seen = new Set();
  for (const pkg of packages) {
    const key = pkg.name + '@' + pkg.version;
    if (seen.has(key)) continue;
    seen.add(key);
    components.push({
      type: 'library',
      name: pkg.name,
      version: pkg.version,
      purl: purlOf(pkg.name, pkg.version),
      hashes: [{ alg: pkg.alg.toUpperCase().replace('SHA', 'SHA-'), content: Buffer.from(pkg.integrity, 'base64').toString('hex') }],
    });
  }
  components.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
  const dependencies = components.map(c => {
    const deps = edges.get(c.name + '@' + c.version) ?? [];
    return { ref: c.purl, dependsOn: [...new Set(deps.map(d => purlOf(d.name, d.version)))].sort() };
  });
  const bom = {
    bomFormat: 'CycloneDX',
    specVersion: '1.5',
    version: 1,
    metadata: {
      tools: [{ vendor: 'HackaSandbox', name: 'scripts/sbom.mjs', version: '2' }],
      component: { type: 'application', name: packageJson.name, version: packageJson.version },
    },
    components,
    dependencies,
  };
  validateBom(bom);
  return bom;
}

// Structural CycloneDX 1.5 checks plus graph consistency; independent of the generator.
export function validateBom(bom) {
  const fail = message => { throw Error('Invalid CycloneDX BOM: ' + message); };
  if (!bom || bom.bomFormat !== 'CycloneDX') fail('bomFormat must be CycloneDX');
  if (bom.specVersion !== '1.5') fail('specVersion must be 1.5');
  if (!Number.isInteger(bom.version) || bom.version < 1) fail('version must be a positive integer');
  if (!bom.metadata?.component?.name || !bom.metadata?.component?.version || bom.metadata.component.type !== 'application') fail('metadata.component is incomplete');
  if (!Array.isArray(bom.components) || bom.components.length === 0) fail('components must be a non-empty array');
  const refs = new Set();
  for (const c of bom.components) {
    if (c.type !== 'library' || !c.name || !c.version) fail('component needs type library, name and version');
    if (!/^pkg:npm\/(%40[^/]+\/[^@]+|[^@]+)@[^@]+$/.test(c.purl ?? '')) fail('bad purl: ' + c.purl);
    if (refs.has(c.purl)) fail('duplicate purl: ' + c.purl);
    refs.add(c.purl);
    if (!Array.isArray(c.hashes) || c.hashes.length === 0) fail('component has no hashes: ' + c.purl);
    for (const h of c.hashes) {
      if (!/^SHA-(256|384|512)$/.test(h.alg ?? '')) fail('unsupported hash algorithm: ' + h.alg);
      const hex = h.alg === 'SHA-512' ? 128 : h.alg === 'SHA-384' ? 96 : 64;
      if (!new RegExp(`^[0-9a-f]{${hex}}$`).test(h.content ?? '')) fail('hash content is not hex of the right length: ' + c.purl);
    }
  }
  if (!Array.isArray(bom.dependencies) || bom.dependencies.length !== bom.components.length) fail('dependencies must list every component');
  for (const d of bom.dependencies) {
    if (!refs.has(d.ref)) fail('dependency ref is not a component: ' + d.ref);
    for (const dep of d.dependsOn ?? []) if (!refs.has(dep)) fail('dependsOn ref is not a component: ' + dep);
  }
  return true;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const args = new Set(process.argv.slice(2));
  const bom = buildBom({ lockfile: readFileSync(lockPath, 'utf8'), packageJson: JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) });
  const serialised = JSON.stringify(bom, null, 2) + '\n';
  const digest = createHash('sha256').update(serialised).digest('hex');
  const edges = bom.dependencies.reduce((n, d) => n + d.dependsOn.length, 0);
  if (args.has('--check')) {
    const current = existsSync(outPath) ? readFileSync(outPath, 'utf8') : '';
    if (current !== serialised) { console.error('docs/sbom.cdx.json is stale; run node scripts/sbom.mjs --write'); process.exitCode = 1; }
    else console.log(`SBOM is current: ${bom.components.length} components, ${edges} dependency edges, sha256 ${digest}`);
  } else if (args.has('--write')) {
    writeFileSync(outPath, serialised);
    console.log(`Wrote docs/sbom.cdx.json: ${bom.components.length} components, ${edges} dependency edges, sha256 ${digest}`);
  } else {
    console.log(serialised);
  }
}
