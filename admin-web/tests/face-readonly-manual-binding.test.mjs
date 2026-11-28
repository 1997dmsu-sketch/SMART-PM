import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { syntheticBase } from './fixtures/face-readonly-windows-evidence-synthetic.mjs';
import { safeInteractiveInput } from './fixtures/face-readonly-windows-interactive-synthetic.mjs';
import { sessionExpectations } from './fixtures/face-readonly-session-synthetic.mjs';

// These cases prove the Node manual-seed binding using an artifact copy and a
// protocol stub. They do not constitute manual UI, consent, or site evidence.
// Every copied helper handles only capture/close; no review or approval runs.
const sourceRoot = fileURLToPath(new URL('../../', import.meta.url));
const childPath = fileURLToPath(new URL('./fixtures/face-readonly-manual-binding-child.mjs', import.meta.url));
const guardUrl = new URL('./fixtures/face-readonly-cli-network-guard.mjs', import.meta.url).href;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const cases = [
  ['matching', 'matching fixed card returns material before a clean protocol-only close'],
  ['input-username', 'changed username cannot cross the Node seed boundary'],
  ['input-password', 'password whitespace changes cannot cross the Node seed boundary'],
  ['input-origin', 'changed origin cannot cross the Node seed boundary'],
  ['input-certificate', 'a different valid synthetic certificate cannot cross the Node seed boundary'],
  ['input-development-tls', 'changed TLS development flag cannot cross the Node seed boundary'],
  ['input-model', 'changed model cannot cross the Node seed boundary'],
  ['input-plan', 'consistent but different config and option plan numbers cannot cross the Node seed boundary'],
  ['input-budget', 'different valid option budgets cannot cross the Node seed boundary'],
  ['expectation-count', 'independent expected count cannot be replaced'],
  ['expectation-serial', 'independent expected serial cannot be replaced'],
  ['expectation-pin', 'independent expected pin cannot be replaced'],
  ['expectation-plan', 'independent plan fingerprint cannot be replaced'],
  ['expectation-target', 'independent target employee cannot be replaced'],
  ['expectation-fdid', 'independent target library cannot be replaced'],
  ['expectation-duplicate', 'decoded duplicate expectation keys are rejected before returning bytes'],
  ['seed-extra', 'an extra seed approval key cannot weaken capture binding'],
  ['input-utf8', 'illegal captured UTF8 never returns material'],
];
function safe(value, expected) {
  safeInteractiveInput(value, expected);
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  assert.doesNotMatch(text, /[A-Za-z]:[\\/]|S-\d-\d+(?:-\d+)+|BEGIN (?:CERTIFICATE|PRIVATE KEY)|\n\s+at /);
}
function contained(root, relative) {
  assert.equal(typeof relative, 'string');
  assert.equal(path.isAbsolute(relative), false);
  const resolved = path.resolve(root, relative), back = path.relative(root, resolved);
  assert.equal(back === '..' || back.startsWith(`..${path.sep}`) || path.isAbsolute(back), false);
  return resolved;
}
function checkArtifact(artifactDirectory, report) {
  const manifestBytes = fs.readFileSync(path.join(artifactDirectory, 'artifact-copy-manifest.json'));
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  assert.equal(manifest.kind, 'AUTOMATED_PROTOCOL_STUB_ARTIFACT');
  assert.equal(manifest.schemaVersion, 1);
  assert.equal(manifest.scenario, report.scenario);
  assert.equal(digest(manifestBytes), report.manifestSha256);
  assert.equal(manifest.adapter, 'admin-web/lib/face-readonly-windows-input.mjs');
  assert.equal(manifest.helper, 'tools/hikvision-readonly-interactive/Invoke-WindowsReadonlyInteractive.ps1');
  assert.equal(manifest.sources.length, report.sourceFileCount);
  assert(manifest.sources.length > 1, 'The parser dependency graph must accompany the copied adapter');
  assert.equal(new Set(manifest.sources.map(row => row.file)).size, manifest.sources.length);
  for (const row of manifest.sources) {
    assert.match(row.sha256, /^[a-f0-9]{64}$/);
    assert.equal(path.extname(row.file), '.mjs');
    assert.equal(digest(fs.readFileSync(contained(sourceRoot, row.file))), row.sha256);
    assert.equal(digest(fs.readFileSync(contained(artifactDirectory, row.file))), row.sha256);
  }
  assert.equal(digest(fs.readFileSync(contained(sourceRoot, manifest.helper))), manifest.helperSourceSha256);
  const stub = fs.readFileSync(contained(artifactDirectory, manifest.helper));
  assert.equal(digest(stub), manifest.stubSha256);
  assert.equal(fs.existsSync(path.join(path.dirname(contained(artifactDirectory, manifest.helper)), 'WindowsReadonlyInteractive.cs')), false);
  assert(stub.toString('utf8').startsWith('# AUTOMATED_PROTOCOL_STUB_ONLY_NO_GUI_NO_APPROVAL\n'));
  assert.doesNotMatch(stub.toString('utf8'), /ShowDialog|System\.Windows\.Forms|Add-Type|WindowsReadonlyInteractive\.cs/);
}
async function runBinding(scenario) {
  const expected = await sessionExpectations(), directory = syntheticBase(), artifactDirectory = path.join(directory, 'A');
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', guardUrl, childPath, scenario, artifactDirectory], {
      windowsHide: true, env: { SystemRoot: process.env.SystemRoot, windir: process.env.SystemRoot,
        ...(process.env.TEMP ? { TEMP: process.env.TEMP, TMP: process.env.TEMP } : {}) },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let stdout = '', stderr = '', settled = false;
    const reports = [];
    const finish = (error, result) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      error ? reject(error) : resolve(result);
    };
    const timer = setTimeout(() => { child.kill(); finish(new Error('Synthetic binding public child exceeded its deadline')); }, 20000);
    for (const [stream, role] of [[child.stdout, 'stdout'], [child.stderr, 'stderr']]) stream.on('data', bytes => {
      if (role === 'stdout') stdout += bytes; else stderr += bytes;
      if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > 131072) {
        child.kill(); finish(new Error('Synthetic binding public output exceeded its bound'));
      }
    });
    child.on('message', value => reports.push(value));
    child.once('error', error => finish(error));
    child.once('close', (exitCode, signal) => {
      if (settled) return;
      try {
        assert.equal(signal, null);
        safe({ stdout, stderr, reports }, expected);
        // Retain only outer public process output. The adapter exclusively owns
        // its private helper pipes; the test never attaches to or logs them.
        fs.writeFileSync(path.join(directory, 'public-stdout.txt'), stdout, { flag: 'wx' });
        fs.writeFileSync(path.join(directory, 'public-stderr.txt'), stderr, { flag: 'wx' });
        fs.writeFileSync(path.join(directory, 'public-exit.txt'), `${exitCode}\n`, { flag: 'wx' });
        fs.writeFileSync(path.join(directory, 'public-ipc.json'), JSON.stringify(reports, null, 2) + '\n', { flag: 'wx' });
        assert.equal(stdout.split('\n').length, 2);
        const report = JSON.parse(stdout);
        assert.equal(report.fixtureError, undefined, `Protocol fixture must complete its fixed ${report.phase ?? 'unknown'} phase`);
        assert.equal(exitCode, 0); assert.equal(stderr, '');
        assert.deepEqual(reports.find(row => row.kind === 'manual-binding-protocol-test'), report);
        checkArtifact(artifactDirectory, report);
        finish(undefined, { report, directory, artifactDirectory });
      } catch (error) { finish(error); }
    });
  });
}

describe('Node manual capture binding with an AUTOMATED_PROTOCOL_STUB artifact copy', { concurrency: false }, () => {
  for (const [scenario, title] of cases) test(title, async () => {
    const { report } = await runBinding(scenario);
    assert.equal(report.scenario, scenario);
    assert.equal(report.evidenceKind, 'AUTOMATED_PROTOCOL_STUB');
    assert.equal(report.operatorObservation, 'NOT_APPLICABLE');
    assert.equal(report.manualPass, false);
    assert.equal(report.noApprovalCapability, true);
    assert.equal(report.inspection.claimed, true);
    assert.equal(report.inspection.captureCalls, 1);
    assert.equal(report.inspection.reviewCalls, 0);
    assert.equal(report.inspection.reviewed, false);
    assert.equal(report.inspection.closed, true);
    assert.equal(report.inspection.processExit, 0);
    assert.equal(report.guard.attempts, 0);
    assert.equal(report.sourceUnchanged, true);
    assert.equal(report.copiedModulesMatch, true);
    assert.equal(report.stubHashMatches, true);
    if (scenario === 'matching') {
      assert.equal(report.code, null);
      assert.equal(report.closeCode, null);
      assert.equal(report.inspection.failureCode, undefined);
      assert.equal(report.inspection.captured, true);
      assert.equal(report.materialMatched, true);
      assert.equal(report.returnedAnyBytes, true);
    } else {
      const codes = scenario === 'input-utf8' ? ['WINDOWS_INPUT_MANUAL_MISMATCH', 'WINDOWS_INPUT_UTF8'] : ['WINDOWS_INPUT_MANUAL_MISMATCH'];
      assert(codes.includes(report.code));
      assert.equal(report.closeCode, report.code);
      assert.equal(report.inspection.failureCode, report.code);
      assert.equal(report.inspection.captured, false);
      assert.equal(report.materialMatched, false);
      assert.equal(report.returnedAnyBytes, false);
      assert.equal(report.returnedByteCount, 0);
    }
  });
});
