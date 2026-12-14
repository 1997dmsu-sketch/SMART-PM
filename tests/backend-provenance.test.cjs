'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const guard = globalThis.__DSH_D_NETWORK_GUARD__;
assert.ok(guard, 'Preload the independent network guard');
const baseline = guard.assertLoadTimeClean();
test.after(() => guard.assertNoViolations(baseline, 'backend provenance tests use synthetic files only'));
const hash = value => createHash('sha256').update(value).digest('hex');
const filename = 'cloudfunctions/synthetic/index.js';
const original = "module.exports = { synthetic: 'original' };\n";
const changed = "module.exports = { synthetic: 'documented-patch' };\n";

function fixture(t, { patched = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'smartpm-backend-provenance-'));
  t.after(() => {
    assert.equal(path.dirname(root), path.resolve(tmpdir()));
    assert.match(path.basename(root), /^smartpm-backend-provenance-/);
    rmSync(root, { recursive: true, force: true });
  });
  for (const dir of ['scripts', 'docs', 'cloudfunctions/synthetic', 'design']) mkdirSync(path.join(root, dir), { recursive: true });
  writeFileSync(path.join(root, 'scripts/verify-import.mjs'), readFileSync(path.join(__dirname, '../scripts/verify-import.mjs')));
  writeFileSync(path.join(root, filename), patched ? changed : original);
  writeFileSync(path.join(root, 'cloudfunctions/synthetic/package.json'), '{"name":"synthetic-import","dependencies":{}}');
  writeFileSync(path.join(root, 'design/asset-manifest.json'), '[]');
  const provenance = { repository: 'synthetic-offline', commit: 'a'.repeat(40), files: { [filename]: hash(original) } };
  const changes = patched ? { [filename]: { originalSha256: hash(original), sha256: hash(changed), reason: 'Documented synthetic patch' } } : {};
  return { root, provenance, changes, run() {
    writeFileSync(path.join(root, 'docs/backend-provenance.json'), JSON.stringify(provenance));
    writeFileSync(path.join(root, 'docs/backend-changes.json'), JSON.stringify(changes));
    return spawnSync(process.execPath, [path.join(root, 'scripts/verify-import.mjs')], { cwd: root, encoding: 'utf8', env: { ...process.env } });
  } };
}

test('unchanged original bytes pass the complete synthetic verifier', t => {
  const f = fixture(t);
  const r = f.run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Verified 1 backend files/);
});

test('a documented patch preserves and verifies its immutable original hash', t => {
  const f = fixture(t, { patched: true });
  const immutable = structuredClone(f.provenance);
  const r = f.run();
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.provenance, immutable);
});

test('unregistered content drift remains a failure', t => {
  const f = fixture(t);
  writeFileSync(path.join(f.root, filename), changed);
  const r = f.run();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Imported file differs from source/);
});

test('content changed after patch registration remains a failure', t => {
  const f = fixture(t, { patched: true });
  writeFileSync(path.join(f.root, filename), "module.exports = 'unregistered';\n");
  const r = f.run();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Imported file differs from source/);
});

test('a patch cannot introduce a file without original provenance', t => {
  const f = fixture(t);
  f.changes['cloudfunctions/other/index.js'] = { sha256: hash(changed), reason: 'Not an imported original' };
  const r = f.run();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Patch has no original provenance/);
});

test('a patch cannot replace its immutable original hash', t => {
  const f = fixture(t, { patched: true });
  f.changes[filename].originalSha256 = hash('different upstream');
  const r = f.run();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Invalid original hash/);
});

for (const sha256 of [undefined, '', null, 'malformed']) {
  test(`missing or malformed patch hash ${String(sha256)} fails instead of falling back`, t => {
    const f = fixture(t, { patched: true });
    f.changes[filename].sha256 = sha256;
    const r = f.run();
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Invalid patch hash/);
  });
}

for (const reason of ['', '   ', 7]) {
  test(`invalid patch reason ${JSON.stringify(reason)} fails`, t => {
    const f = fixture(t, { patched: true });
    f.changes[filename].reason = reason;
    const r = f.run();
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /Missing change reason/);
  });
}

test('provenance paths cannot leave the imported cloudfunction tree', t => {
  const f = fixture(t);
  f.provenance.files = { '../outside.js': hash(original) };
  const r = f.run();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Invalid imported path/);
});

test('syntax checking stays mandatory after a matching source hash', t => {
  const f = fixture(t);
  const invalid = 'module.exports = ;\n';
  writeFileSync(path.join(f.root, filename), invalid);
  f.provenance.files[filename] = hash(invalid);
  const r = f.run();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /SyntaxError/);
});

test('dependency loading remains mandatory after successful source and syntax checks', t => {
  const f = fixture(t);
  writeFileSync(path.join(f.root, 'cloudfunctions/synthetic/package.json'),
    '{"name":"synthetic-import","dependencies":{"synthetic-never-installed-backend-module":"0.0.0"}}');
  const r = f.run();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /MODULE_NOT_FOUND/);
});

test('asset hashes remain mandatory after backend source verification', t => {
  const f = fixture(t);
  writeFileSync(path.join(f.root, 'design/synthetic.bin'), 'changed synthetic asset');
  writeFileSync(path.join(f.root, 'design/asset-manifest.json'),
    JSON.stringify([{ file: 'design/synthetic.bin', sha256: hash('original synthetic asset') }]));
  const r = f.run();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /design\/synthetic\.bin/);
});
