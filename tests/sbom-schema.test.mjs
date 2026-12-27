import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';

const load = name => JSON.parse(readFileSync(`docs/schema/${name}`, 'utf8'));
const ajv = new Ajv({ allErrors: true, strict: false });
addFormats(ajv);
ajv.addFormat('iri-reference', ajv.formats['uri-reference']);
ajv.addFormat('idn-email', ajv.formats.email);
for (const file of ['spdx.schema.json', 'jsf-0.82.schema.json', 'bom-1.5.schema.json']) ajv.addSchema(load(file));
const validate = ajv.getSchema('http://cyclonedx.org/schema/bom-1.5.schema.json');

test('the committed SBOM validates against the official CycloneDX 1.5 JSON schema', () => {
  const bom = JSON.parse(readFileSync('docs/sbom.cdx.json', 'utf8'));
  const valid = validate(bom);
  assert.equal(valid, true, JSON.stringify((validate.errors ?? []).slice(0, 5)));
  assert.equal(bom.specVersion, '1.5');
  assert.ok(bom.components.length > 500);
});

test('the official schema rejects a malformed SBOM', () => {
  const bom = JSON.parse(readFileSync('docs/sbom.cdx.json', 'utf8'));
  const clone = () => JSON.parse(JSON.stringify(bom));
  const missingFormat = clone(); delete missingFormat.bomFormat;
  assert.equal(validate(missingFormat), false, 'bomFormat is required');
  const badComponentType = clone(); badComponentType.components[0].type = 'not-a-type';
  assert.equal(validate(badComponentType), false, 'component type is an enum');
  // The official schema types purl as a string; purl shape is enforced by validateBom in scripts/sbom.mjs.
  const stringPurl = clone(); stringPurl.components.find(c=>c.purl).purl = 'not a purl';
  assert.equal(validate(stringPurl), true, 'the official schema only requires a string purl');
  const badHash = clone(); badHash.components.find(c=>c.hashes?.length).hashes[0].content = 'xyz';
  assert.equal(validate(badHash), false, 'hash content must be hex');
  const badUrl = clone(); badUrl.components.find(c => c.externalReferences?.length).externalReferences[0].url = 'invalid URI with spaces';
  assert.equal(validate(badUrl), false, 'IRI-reference format is enforced, not ignored');
  const badEmail = clone(); badEmail.metadata.authors = [{name:'Test',email:'invalid email'}];
  assert.equal(validate(badEmail), false, 'email format is enforced, not ignored');
  // bom-ref values are plain strings in the official schema; reference consistency is checked by validateBom.
});
