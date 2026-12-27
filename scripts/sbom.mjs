#!/usr/bin/env node
// Deterministic source-distribution BOM, validated offline against pinned CycloneDX 1.5 schemas.
import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { parse } from 'yaml';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { checkManifest } from './vendor-manifest.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const file = p => readFileSync(join(root, p));
const json = p => JSON.parse(file(p));
const schemaRoot = 'vendor/cyclonedx-1.5/';
// Draft-07 format assertions apply to the standard formats Ajv supports. The two
// internationalized optional formats are not used by this generated BOM except
// ASCII VCS URLs, which are validated as URI references.
const ajv = new Ajv({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addFormat('iri-reference',ajv.formats['uri-reference']);
// The generated inventory permits the conservative ASCII URI/email subset.
ajv.addFormat('idn-email',ajv.formats.email);
for (const name of ['spdx.schema.json','jsf-0.82.schema.json']) ajv.addSchema(json(schemaRoot + name));
const official = ajv.compile(json(schemaRoot + 'bom-1.5.schema.json'));
const lock = raw => {
  const data = parse(raw, { uniqueKeys: true });
  if (!data || !data.packages || !data.snapshots || !data.importers?.['.']) throw Error('Incomplete pnpm lockfile');
  return data;
};
function splitKey(key) {
  const base = key.split('(')[0], at = base.lastIndexOf('@');
  if (at <= 0 || !base.slice(at + 1)) throw Error('Unreadable lockfile key: ' + key);
  return { name: base.slice(0, at), version: base.slice(at + 1) };
}
export function purlOf(name, version) {
  return 'pkg:npm/' + name.split('/').map(encodeURIComponent).join('/') + '@' + encodeURIComponent(version);
}
export function parseLockfile(text) {
  return Object.entries(lock(text).packages).map(([key, entry]) => {
    const match = /^(sha(?:256|384|512))-([A-Za-z0-9+/=]+)$/.exec(entry?.resolution?.integrity ?? '');
    if (!match) throw Error('Lockfile entry has no integrity hash: ' + key);
    return { ...splitKey(key), alg: match[1], integrity: match[2] };
  });
}
function depKey(name, version) {
  if (typeof version !== 'string') throw Error('Unreadable dependency version: ' + name);
  if (version.startsWith('npm:')) return splitKey(version.slice(4));
  return splitKey(name + '@' + version);
}
export function parseSnapshots(text) {
  const edges = new Map();
  for (const [raw, entry] of Object.entries(lock(text).snapshots)) {
    const {name,version} = splitKey(raw), key = name + '@' + version;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw Error('Unreadable lockfile snapshot: ' + raw);
    // Same package bytes can have several peer contexts. Union all edges, including optional ones.
    const union = edges.get(key) ?? new Map();
    for (const group of [entry.dependencies ?? {}, entry.optionalDependencies ?? {}]) {
      for (const [dep, target] of Object.entries(group)) {
        const d = depKey(dep,target);
        union.set(d.name + '@' + d.version,d);
      }
    }
    edges.set(key,union);
  }
  return new Map([...edges].map(([k,v]) => [k,[...v.values()]]));
}
const hash = bytes => [{alg:'SHA-256',content:sha256(bytes)}];
const ref = c => c['bom-ref'];
const cmp = (a,b) => a < b ? -1 : a > b ? 1 : 0;
const prop = (name,value) => ({name:'hackasandbox:'+name,value:String(value)});
function fileComponent(type,name,version,path,extra={}) {
  return {type,name,version,'bom-ref':'source:'+path,hashes:hash(file(path)),properties:[prop('path',path)],...extra};
}
export function repositoryInventory() {
  const components = [];
  // The distributed Python kit uses only the standard library. The archive is a separate delivered artifact.
  const kit = json('public/hacksandbox/manifest.json');
  const archive = 'public/hacksandbox/' + kit.archive;
  if (sha256(file(archive)) !== kit.sha256) throw Error('Self-host archive digest mismatch');
  components.push(fileComponent('application','HackaSandbox Python self-host kit',kit.version,archive,{licenses:[{license:{id:'MIT'}}]}));
  const template = json('hacksandbox/template/package.json');
  if (Object.keys(template.dependencies ?? {}).length || Object.keys(template.devDependencies ?? {}).length) throw Error('Template has dependencies without a separately inventoried lockfile');
  components.push(fileComponent('application',template.name,template.version,'public/hacksandbox/template.json'));
  for (const vendor of checkManifest(root).entries) {
    for (const f of vendor.files) components.push(fileComponent('file',f.path,vendor.commitSha,f.path,{
      externalReferences:[{type:'vcs',url:vendor.source+'/blob/'+vendor.commitSha+'/'+f.upstreamPath}],
      licenses:[{license:{id:vendor.license}}]
    }));
  }
  // Retain independent schema copies from RC6C as historical evidence, with their actual bytes.
  for(const name of ['bom-1.5.schema.json','spdx.schema.json','jsf-0.82.schema.json'])components.push(fileComponent('file','RC6C '+name,'1.5','docs/schema/'+name,{properties:[prop('scope','historical upstream schema snapshot'),prop('path','docs/schema/'+name)]}));
  const snapshots = new Set();
  for (const starter of json('public/starter-sources/manifest.json')) {
    if (!starter.snapshot) continue;
    const path = 'public' + starter.snapshot;
    if (!/^public\/starter-workspaces\/[\w.-]+\.json$/.test(path) || snapshots.has(path)) throw Error('Invalid starter snapshot path');
    snapshots.add(path);
    if (sha256(file(path)) !== starter.snapshotSha256) throw Error('Starter snapshot digest mismatch: '+path);
    components.push(fileComponent('application',starter.repo,starter.commit,path,{
      externalReferences:[{type:'vcs',url:'https://github.com/'+starter.repo+'/tree/'+starter.commit}],
      properties:[prop('path',path),prop('declared-license',starter.license),prop('scope','source snapshot; dependencies not installed')]
    }));
  }
  if (snapshots.size !== readdirSync(join(root,'public/starter-workspaces')).filter(p=>p.endsWith('.json')).length) throw Error('Uninventoried starter snapshot');
  const actions = new Map(), images=new Map();
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if(typeof node.image==='string'){
      const image=node.image;
      const pinned=/^(.+)@sha256:([a-f0-9]{64})$/.exec(image);
      images.set(image,pinned?{type:'container',name:pinned[1],version:pinned[2],'bom-ref':'ci-image:'+image,scope:'optional',
        hashes:[{alg:'SHA-256',content:pinned[2]}],properties:[prop('scope','CI service only; OCI image index, OS package inventory not established')]}:
        {type:'container',name:image,'bom-ref':'ci-image:'+image,scope:'optional',properties:[prop('scope','CI service tag only; digest and OS inventory not established')]});
    }
    if (typeof node.uses === 'string') {
      const match = /^([\w.-]+\/[\w./-]+)@([a-f0-9]{40})$/.exec(node.uses);
      if (!match) throw Error('Unpinned workflow action: '+node.uses);
      const [,name,version] = match;
      actions.set(node.uses,{type:'application',name,version,'bom-ref':'action:'+node.uses,scope:'optional',externalReferences:[{type:'vcs',url:'https://github.com/'+name+'/tree/'+version}]});
    }
    for (const value of Object.values(node)) visit(value);
  }
  for (const path of readdirSync(join(root,'.github/workflows')).sort()) {
    if (/\.ya?ml$/.test(path)) visit(parse(file('.github/workflows/'+path).toString()));
  }
  // Qualification artifacts are not installed production dependencies.
  const workflow = file('.github/workflows/qualification.yml').toString();
  const worker = /image=(node:24-bookworm-slim)@sha256:([a-f0-9]{64})/.exec(workflow);
  if (!worker) throw Error('Qualification worker image must be digest-pinned');
  components.push({type:'container',name:worker[1],version:worker[2],'bom-ref':'qualification-worker:'+worker[2],scope:'excluded',
    hashes:[{alg:'SHA-256',content:worker[2]}],properties:[prop('scope','standalone qualification only; OCI image index, not OS package inventory')]});
  for (const [type,name,pattern,hashPattern] of [
    ['application','llama.cpp',/https:\/\/github.com\/ggml-org\/llama.cpp\/releases\/download\/([^/]+)\/[^\s"]+/,/echo "([a-f0-9]{64})  llama\.tar\.gz"/],
    ['machine-learning-model','SmolLM2-135M-Instruct-GGUF',/https:\/\/huggingface.co\/bartowski\/SmolLM2-135M-Instruct-GGUF\/resolve\/([^/]+)\/[^\s"]+/,/echo "([a-f0-9]{64})  model\.gguf"/]
  ]) {
    const artifact=pattern.exec(workflow), digest=hashPattern.exec(workflow);
    if(!artifact||!digest) throw Error('Missing qualification artifact pin: '+name);
    components.push({type,name,version:artifact[1],'bom-ref':'qualification-artifact:'+name,scope:'excluded',
      hashes:[{alg:'SHA-256',content:digest[1]}],externalReferences:[{type:'distribution',url:artifact[0]}],
      properties:[prop('scope','external qualification only, not shipped or an enabled runtime')]});
  }
  // External offline defensive qualification weights are not in the runtime bundle.
  const modelPins = json('scripts/qualification/defensive/models.json');
  const smol = modelPins.models.find(m => m.id === 'smollm2-135m');
  const existing = components.find(c => c.name === 'SmolLM2-135M-Instruct-GGUF');
  if (!smol || !existing || smol.sha256 !== existing.hashes[0].content || smol.revision !== existing.version)
    throw Error('Defensive model pins differ from the existing qualification pin');
  if (modelPins.models.length < 2 || new Set(modelPins.models.map(m => m.id)).size !== modelPins.models.length)
    throw Error('Missing distinct defensive qualification model pins');
  for (const m of modelPins.models.filter(m => m.id !== 'smollm2-135m')) {
    if (!/^[a-f0-9]{40}$/.test(m.revision) || !/^[a-f0-9]{64}$/.test(m.sha256) ||
        m.license !== 'Apache-2.0' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(m.repository) ||
        !/^[A-Za-z0-9_.-]+\.gguf$/.test(m.file)) throw Error('Invalid defensive model pin');
    components.push({type:'machine-learning-model',name:m.repository.split('/')[1],version:m.revision,
      'bom-ref':'qualification-artifact:'+m.id,scope:'excluded',
      hashes:[{alg:'SHA-256',content:m.sha256}],licenses:[{license:{id:m.license}}],
      externalReferences:[{type:'distribution',url:'https://huggingface.co/'+m.repository+'/resolve/'+m.revision+'/'+m.file}],
      properties:[prop('scope','external defensive qualification only; not shipped, not execution authority')]});
  }
  components.push(...actions.values(),...images.values());
  return components;
}
export function buildBom({lockfile,packageJson,additional=[]}) {
  const data = lock(lockfile), packages = parseLockfile(lockfile), edges = parseSnapshots(lockfile);
  const components = packages.map(pkg => {
    const purl=purlOf(pkg.name,pkg.version);
    return {type:'library',name:pkg.name,version:pkg.version,'bom-ref':purl,purl,
      hashes:[{alg:pkg.alg.toUpperCase().replace('SHA','SHA-'),content:Buffer.from(pkg.integrity,'base64').toString('hex')}]};
  });
  components.push(...additional);
  components.sort((a,b)=>cmp(ref(a),ref(b)));
  const app={type:'application',name:packageJson.name,version:packageJson.version,'bom-ref':purlOf(packageJson.name,packageJson.version)};
  const pkgRefs = new Set(components.filter(c=>c.purl).map(c=>c.purl));
  const importer = data.importers['.'];
  const direct = [];
  for (const group of ['dependencies','devDependencies','optionalDependencies']) {
    for (const [name,entry] of Object.entries(importer[group] ?? {})) {
      const d=depKey(name,entry.version);
      const purl=purlOf(d.name,d.version);
      if (!pkgRefs.has(purl)) throw Error('Direct dependency not inventoried: '+name);
      direct.push(purl);
    }
    if (Object.keys(packageJson[group]??{}).some(n=>!Object.hasOwn(importer[group]??{},n))) throw Error('Package manifest not covered by lockfile: '+group);
  }
  const dependencies = [{ref:ref(app),dependsOn:[...new Set([...direct,...additional.map(ref)])].sort(cmp)}];
  for (const c of components) {
    const deps = c.purl ? edges.get(c.name+'@'+c.version) : [];
    if (!deps) throw Error('Missing dependency snapshot: '+c.purl);
    dependencies.push({ref:ref(c),dependsOn:[...new Set(deps.map(d=>purlOf(d.name,d.version)))].sort(cmp)});
  }
  const bom={$schema:'http://cyclonedx.org/schema/bom-1.5.schema.json',bomFormat:'CycloneDX',specVersion:'1.5',version:2,
    metadata:{tools:[{vendor:'HackaSandbox',name:'scripts/sbom.mjs',version:'3'}],component:app,
      properties:[prop('scope','source distribution: npm lock, pinned actions, vendor files, Python archive and templates, starter snapshots'),
        prop('excluded','operator-provided model weights, container/base OS packages, runtime/browser binaries and external services require deployment-specific BOMs')]},
    components,dependencies};
  validateBom(bom);
  return bom;
}
export function validateBom(bom) {
  if (!official(bom)) throw Error('Invalid official CycloneDX 1.5 schema: '+ajv.errorsText(official.errors));
  if (bom.specVersion !== '1.5') throw Error('Invalid specVersion');
  const refs = new Set([ref(bom.metadata.component)]);
  for (const c of bom.components) {
    if (!ref(c) || refs.has(ref(c))) throw Error('duplicate or missing bom-ref: '+ref(c));
    refs.add(ref(c));
    if (c.purl && (c.purl !== purlOf(c.name,c.version) || c.purl !== ref(c))) throw Error('bad purl: '+c.purl);
    for (const h of c.hashes??[]) {
      const length = {'SHA-256':64,'SHA-384':96,'SHA-512':128}[h.alg];
      if (!length || !new RegExp('^[a-f0-9]{'+length+'}$').test(h.content)) throw Error('Invalid hash content: '+ref(c));
    }
  }
  const seen = new Set();
  for (const d of bom.dependencies) {
    if (!refs.has(d.ref) || seen.has(d.ref)) throw Error('duplicate or unknown dependency ref: '+d.ref);
    seen.add(d.ref);
    for (const dep of d.dependsOn??[]) if (!refs.has(dep)) throw Error('dependsOn ref is not a component: '+dep);
  }
  if (seen.size !== refs.size) throw Error('dependencies must list every component');
  return true;
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const bom=buildBom({lockfile:file('pnpm-lock.yaml').toString(),packageJson:json('package.json'),additional:repositoryInventory()});
  const output=JSON.stringify(bom,null,2)+'\n', outPath=join(root,'docs/sbom.cdx.json');
  if (process.argv.includes('--check')) {
    if (!existsSync(outPath) || readFileSync(outPath,'utf8')!==output) throw Error('SBOM stale; run node scripts/sbom.mjs --write');
  } else if (process.argv.includes('--write')) writeFileSync(outPath,output);
  else console.log(output);
  console.error('Official CycloneDX 1.5 schema and dependency graph verified:',bom.components.length,'components;',bom.dependencies.reduce((n,d)=>n+d.dependsOn.length,0),'edges; SHA-256',sha256(output));
}
