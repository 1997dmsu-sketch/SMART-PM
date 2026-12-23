'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const GUARD = globalThis.__DSH_D_NETWORK_GUARD__;
assert.ok(GUARD, 'Preload tests/support/d-network-guard.cjs before static gate tests');

test('resident static gates permit only the reviewed identity mask and keep secret controls active', async (t) => {
  GUARD.assertLoadTimeClean();
  const networkWindow = GUARD.snapshot();
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'smartpm-resident-gates-'));
  t.after(() => {
    fs.rmSync(temporary, { recursive: true, force: true });
    GUARD.assertNoViolations(networkWindow, 'resident static gate fixtures');
  });
  for (const rel of ['miniprogram', 'cloudfunctions/checkinFaceTest', 'tools/checkin-face-worker', '.gitignore', 'scripts/checkin-face-static-check.mjs']) {
    const target = path.join(temporary, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.cpSync(path.join(ROOT, rel), target, { recursive: true });
  }
  const familyFile = 'miniprogram/pages/family/index.wxml';
  const familySource = fs.readFileSync(path.join(temporary, familyFile), 'utf8');
  const identityInput = familySource.match(/<input\b[^>]*\bvalue="\{\{idNumber\}\}"[^>]*\/>/)?.[0];
  assert.ok(identityInput, 'the real family identity input must exist');
  assert.match(identityInput, /password="\{\{true\}\}"/);
  assert.match(identityInput, /bindinput="idInput"/);
  const runtime = require(path.join(temporary, 'miniprogram/config/runtime.js'));
  const profile = runtime.allowDeviceOperations === true ? ['--remote-door', ...(runtime.allowResidentFaceOperations === true ? ['--resident-face'] : []), ...(runtime.allowLockCredentialOperations === true ? ['--resident-pin'] : [])] : [];
  const run = () => spawnSync(process.execPath, ['scripts/checkin-face-static-check.mjs', ...profile], {
    cwd: temporary, encoding: 'utf8', env: process.env,
  });
  function passes(result) {
    assert.ifError(result.error);
    assert.equal(result.signal, null);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /0 violations/);
  }
  await t.test('real family identity mask and existing tenant password operations pass together', () => passes(run()));

  const passwordMessage = /设备密码\/硬编码密码/;
  const controls = [
    ['literal password in identity input', familyFile, source => source.replace(identityInput, identityInput.replace('password="{{true}}"', 'password="synthetic-embedded-value"')), passwordMessage],
    ['identity binding changed to another value', familyFile, source => source.replace(identityInput, identityInput.replace('value="{{idNumber}}"', 'value="{{doorPassword}}"')), passwordMessage],
    ['identity input handler changed', familyFile, source => source.replace(identityInput, identityInput.replace('bindinput="idInput"', 'bindinput="otherInput"')), passwordMessage],
    ['identity input type changed', familyFile, source => source.replace(identityInput, identityInput.replace('type="text"', 'type="number"')), passwordMessage],
    ['identity input length changed', familyFile, source => source.replace(identityInput, identityInput.replace('maxlength="18"', 'maxlength="128"')), passwordMessage],
    ['identity input tag changed', familyFile, source => source.replace(identityInput, identityInput.replace('<input ', '<view ')), passwordMessage],
    ['duplicate password attribute', familyFile, source => source.replace(identityInput, identityInput.replace(' />', ' password="synthetic-embedded-value" />')), passwordMessage],
    ['same-line password beside the accepted input', familyFile, source => source.replace(identityInput, identityInput + '<input password="synthetic-embedded-value" />'), passwordMessage],
    ['same-line private key beside the accepted input', familyFile, source => source.replace(identityInput, identityInput + '<view privateKey="synthetic-embedded-value" />'), /设备\/凭据秘密关键字/],
    ['same-line device URL beside the accepted input', familyFile, source => source.replace(identityInput, identityInput + '<view data-origin="https://device.invalid/synthetic" />'), /源码不得硬编码设备\/服务端主机地址/],
    ['reviewed input copied to another file', 'miniprogram/pages/family/other.wxml', () => identityInput + '\n', passwordMessage],
    ['family script literal password', 'miniprogram/pages/family/index.js', source => source + "\nconst password = 'synthetic-embedded-value';\n", passwordMessage],
    ['cloud function literal password', 'cloudfunctions/checkinFaceTest/index.js', source => source + "\nconst password = 'synthetic-embedded-value';\n", passwordMessage],
    ['public-source URL comment remains rejected in production source', 'miniprogram/config/community.js', source => source + '\n// Source: https://www.amap.com/place/B0FFF5TXKO\n', /源码不得硬编码设备\/服务端主机地址/],
    ['device URL assignment remains rejected', 'miniprogram/config/community.js', source => source + "\nconst origin = 'https://device.invalid/synthetic';\n", /设备 origin 主机/],
  ];
  for (const [label, rel, mutate, message] of controls) {
    await t.test(label, () => {
      const file = path.join(temporary, rel);
      const existed = fs.existsSync(file);
      const original = existed ? fs.readFileSync(file, 'utf8') : '';
      const changed = mutate(original);
      assert.notEqual(changed, original, 'negative control must change the fixture');
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, changed);
        const result = run();
        assert.ifError(result.error);
        assert.equal(result.signal, null);
        assert.equal(result.status, 1, result.stdout + result.stderr);
        assert.ok(result.stderr.includes(`${rel}:`), result.stderr);
        assert.match(result.stderr, message);
      } finally {
        if (existed) fs.writeFileSync(file, original);
        else fs.rmSync(file);
      }
      passes(run());
    });
  }
  t.diagnostic(`${controls.length} separate secret controls rejected; each restored baseline passed`);
});
