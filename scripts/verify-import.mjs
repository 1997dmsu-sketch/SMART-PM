import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const provenance = JSON.parse(readFileSync(resolve(root, 'docs/backend-provenance.json')));
const changes = JSON.parse(readFileSync(resolve(root, 'docs/backend-changes.json')));
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const sha256 = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const importedPath = name => name.startsWith('cloudfunctions/')
  && name.split('/').every(part => part && part !== '.' && part !== '..' && !/[\\:\x00-\x1f]/.test(part));
assert.ok(record(provenance) && record(provenance.files) && Object.keys(provenance.files).length, 'Invalid original provenance');
assert.ok(record(changes), 'Invalid backend change registry');
for (const [name, hash] of Object.entries(provenance.files)) {
  assert.ok(importedPath(name), `Invalid imported path: ${name}`);
  assert.ok(sha256(hash), `Invalid original source hash: ${name}`);
}
for (const [name, change] of Object.entries(changes)) {
  assert.ok(Object.hasOwn(provenance.files, name), `Patch has no original provenance: ${name}`);
  assert.ok(record(change), `Invalid patch registration: ${name}`);
  assert.ok(sha256(change.originalSha256) && sha256(change.sha256), `Invalid patch hash: ${name}`);
  assert.equal(change.originalSha256, provenance.files[name], `Invalid original hash: ${name}`);
  assert.ok(typeof change.reason === 'string' && change.reason.trim(), `Missing change reason: ${name}`);
}
for (const [name, expected] of Object.entries(provenance.files)) {
  const file = resolve(root, name);
  const hash = createHash('sha256').update(readFileSync(file)).digest('hex');
  assert.equal(hash, Object.hasOwn(changes, name) ? changes[name].sha256 : expected, `Imported file differs from source: ${name}`);
  if (name.endsWith('.js')) {
    const check = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
  }
}
const names = readdirSync(resolve(root, 'cloudfunctions'));
for (const name of names) {
  const require = createRequire(resolve(root, 'cloudfunctions', name, 'package.json'));
  const manifest = JSON.parse(readFileSync(resolve(root, 'cloudfunctions', name, 'package.json'), 'utf8'));
  for (const dependency of Object.keys(manifest.dependencies || {})) require(dependency);
}
const assets = JSON.parse(readFileSync(resolve(root, 'design/asset-manifest.json')));
for (const {file, sha256} of assets) {
  assert.equal(createHash('sha256').update(readFileSync(resolve(root, file))).digest('hex'), sha256, file);
}
console.log(`Verified ${Object.keys(provenance.files).length} backend files against original provenance plus documented patches, syntax and dependency loading for ${names.length} functions, and ${assets.length} assets.`);
console.log('These checks do not invoke cloud functions or validate live WeChat services.');
