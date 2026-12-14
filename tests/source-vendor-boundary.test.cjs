'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');

const verifierPath = path.resolve(__dirname, '../scripts/verify-checkin-face-sources.mjs');
const verifierSource = fs.readFileSync(verifierPath, 'utf8');
const staticSource = fs.readFileSync(path.resolve(__dirname, '../scripts/checkin-face-static-check.mjs'), 'utf8');
const declaredCloudScope = verifierSource.match(/const CLOUD_DIRS = (\[[\s\S]*?\]);/);
assert.ok(declaredCloudScope, 'The verifier must declare its cloud source scope');
const cloudDirs = [...declaredCloudScope[1].matchAll(/'(cloudfunctions\/[^']+)'/g)].map(match => match[1]);
assert.ok(cloudDirs.length > 0);
const guard = globalThis.__DSH_D_NETWORK_GUARD__;
let networkBaseline;
test.before(() => {
  assert.ok(guard, 'Preload the independent network guard');
  guard.assertLoadTimeClean();
  networkBaseline = guard.snapshot();
});
test.after(() => guard.assertNoViolations(networkBaseline, 'synthetic source/vendor boundary fixtures'));

const hash = value => createHash('sha256').update(value).digest('hex');
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpm-source-vendor-'));
  t.after(() => {
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert.match(path.basename(root), /^smartpm-source-vendor-/);
    fs.rmSync(root, { recursive: true, force: true });
  });
  const entries = [];
  const write = (relative, source, registered = false) => {
    const file = path.join(root, ...relative.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
    if (registered) entries.push({ path: relative, sha256: hash(source), baselineSha256: null, purpose: 'Synthetic owned source' });
  };
  for (const dir of cloudDirs) fs.mkdirSync(path.join(root, ...dir.split('/')), { recursive: true });
  write('scripts/verify-checkin-face-sources.mjs', verifierSource);
  write('scripts/checkin-face-static-check.mjs', staticSource);
  write('cloudfunctions/checkinFaceTest/index.js', "module.exports = 'synthetic';\n", true);
  const identity = "module.exports = Object.freeze({ synthetic: true });\n";
  for (const fn of ['accountLogin', 'login', 'phoneLogin', 'adminLogin']) {
    write(`cloudfunctions/${fn}/lib/identity-core.js`, identity, true);
  }
  fs.mkdirSync(path.join(root, 'miniprogram/pages/checkin'), { recursive: true });
  fs.mkdirSync(path.join(root, 'miniprogram/pages/face-enroll'), { recursive: true });
  write('miniprogram/config/runtime.js', 'module.exports = { allowDeviceOperations: false };\n');
  write('miniprogram/services/api.js', '// 入住＋人脸登记体验版：严格客户端字段白名单\nfunction normalizeHouse() {}\n');
  write('tools/checkin-face-worker/worker-runtime.mjs', "const request = { mode: 'device', validityMode: 'fixed', consent: true };\n");
  write('tools/checkin-face-worker/claim-and-enroll.mjs', '// Synthetic inert worker\n');
  write('.gitignore', 'tools/checkin-face-worker/*.local.json\ntools/checkin-face-worker/.data/\ntools/checkin-face-worker/.cache/\n');
  const run = () => {
    write('docs/checkin-face-experience-source-hashes.json', JSON.stringify({
      schema: 'checkin-face-experience-source-hashes/v1', baselineCommit: 'a'.repeat(40), branch: 'synthetic-source-vendor', files: entries,
    }));
    return spawnSync(process.execPath, [path.join(root, 'scripts/verify-checkin-face-sources.mjs')], {
      cwd: root, encoding: 'utf8', timeout: 10000,
    });
  };
  const runStatic = () => spawnSync(process.execPath, [path.join(root, 'scripts/checkin-face-static-check.mjs')], {
    cwd: root, encoding: 'utf8', timeout: 10000,
  });
  return { root, entries, write, run, runStatic };
}

test('source boundary accepts a minimal fully registered owned tree', t => {
  const f = fixture(t); const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /entries hash-verified/);
});

test('static boundary accepts the same minimal synthetic owned tree', t => {
  const f = fixture(t); const result = f.runStatic();
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /0 violations/);
});

test('both checkers exclude installed vendor while retaining the same owned-source coverage', t => {
  const f = fixture(t); const beforeSource = f.run(); const beforeStatic = f.runStatic();
  assert.equal(beforeSource.status, 0, beforeSource.stderr);
  assert.equal(beforeStatic.status, 0, beforeStatic.stderr);
  for (const directory of [
    'cloudfunctions/checkinFaceTest/node_modules/@synthetic/sdk',
    'cloudfunctions/checkinFaceTest/lib/node_modules/first/node_modules/second',
    'miniprogram/node_modules/synthetic',
  ]) {
    f.write(`${directory}/index.js`, "const accessToken = 'synthetic-vendor-only'; console.log('synthetic vendor log');\n");
    f.write(`${directory}/package.json`, '{"name":"synthetic-vendor"}');
  }
  const afterSource = f.run(); const afterStatic = f.runStatic();
  assert.equal(afterSource.status, 0, afterSource.stderr);
  assert.equal(afterStatic.status, 0, afterStatic.stderr);
  assert.equal(afterSource.stdout.match(/covered (\d+) source files/)[1], beforeSource.stdout.match(/covered (\d+) source files/)[1]);
  assert.equal(afterStatic.stdout.match(/(\d+) source files scanned/)[1], beforeStatic.stdout.match(/(\d+) source files scanned/)[1]);
});

for (const relative of [
  'cloudfunctions/checkinFaceTest/owned-log.js',
  'cloudfunctions/checkinFaceTest/node_modules_backup/owned-log.js',
  'cloudfunctions/checkinFaceTest/vendor/owned-log.js',
]) {
  test(`both gates still reject owned source with logging outside exact vendor boundary: ${relative}`, t => {
    const f = fixture(t); f.write(relative, "console.log('synthetic owned request body');\n");
    const sourceResult = f.run(); const staticResult = f.runStatic();
    assert.equal(sourceResult.status, 1, sourceResult.stdout);
    assert.match(sourceResult.stderr, /闭合缺口/);
    assert.equal(staticResult.status, 1, staticResult.stdout);
    assert.match(staticResult.stderr, /云函数不得输出请求体/);
    assert.ok(staticResult.stderr.includes(relative), staticResult.stderr);
  });
}

test('installed node_modules at direct and nested cloud levels never enter owned source coverage', t => {
  const f = fixture(t); const baseline = f.run();
  assert.equal(baseline.status, 0, baseline.stderr);
  for (const directory of [
    'cloudfunctions/checkinFaceTest/node_modules/@synthetic/package',
    'cloudfunctions/doorCommand/lib/node_modules/synthetic-package',
    'cloudfunctions/residentFaceAccess/node_modules/first/node_modules/second',
  ]) {
    f.write(`${directory}/index.js`, "throw new Error('Synthetic vendor code must not be executed');\n");
    f.write(`${directory}/package.json`, '{"name":"synthetic-vendor"}');
    f.write(`${directory}/README.md`, 'Synthetic installed dependency');
  }
  const result = f.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.match(/covered (\d+) source files/)[1], baseline.stdout.match(/covered (\d+) source files/)[1]);
});

for (const relative of [
  'cloudfunctions/checkinFaceTest/lib/unregistered.js',
  'cloudfunctions/doorCommand/node_modules_backup/unregistered.js',
  'cloudfunctions/residentFaceAccess/vendor/unregistered.json',
  'cloudfunctions/familyService/cache/unregistered.md',
]) {
  test(`unregistered owned source is still rejected: ${relative}`, t => {
    const f = fixture(t); f.write(relative, 'Synthetic unregistered owned source');
    const result = f.run();
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /闭合缺口/);
    assert.ok(result.stderr.includes(relative), result.stderr);
  });
}

for (const relative of [
  'cloudfunctions/checkinFaceTest/node_modules/synthetic/index.js',
  'cloudfunctions/checkinFaceTest/NODE_MODULES/synthetic/index.js',
  'cloudfunctions/doorCommand/lib/node_modules/synthetic/package.json',
  'tools/resident-face-access/node_modules/synthetic/index.js',
]) {
  test(`manifest cannot register installed vendor as owned source: ${relative}`, t => {
    const f = fixture(t); f.write(relative, 'Synthetic vendor registration attempt', true);
    const result = f.run();
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /清单路径非法/);
    assert.ok(result.stderr.includes(relative), result.stderr);
  });
}

test('relative imports into installed dependencies cannot bypass the owned-source import closure', t => {
  const f = fixture(t);
  const requireWord = 'requ' + 'ire';
  const owned = `${requireWord}('./node_modules/synthetic/index.js');\n`;
  f.write('cloudfunctions/checkinFaceTest/index.js', owned);
  f.entries.find(entry => entry.path === 'cloudfunctions/checkinFaceTest/index.js').sha256 = hash(owned);
  f.write('cloudfunctions/checkinFaceTest/node_modules/synthetic/index.js', 'module.exports = 1;\n');
  const result = f.run();
  assert.equal(result.status, 1, result.stdout);
  assert.match(result.stderr, /本地导入闭包未登记/);
});
