import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { syntheticBase } from './fixtures/face-readonly-windows-evidence-synthetic.mjs';

// All child processes start under fixed local Windows environment values.
// Pollution happens only after startup; an intercept replaces spawn before
// importing the adapter and never calls the original function. No helper,
// GUI, mapped drive, network request, capture response or approval runs.
const inputUrl = new URL('../lib/face-readonly-windows-input.mjs', import.meta.url).href;
const helperUrl = new URL('../../tools/hikvision-readonly-interactive/Invoke-WindowsReadonlyInteractive.ps1', import.meta.url).href;
const guardUrl = new URL('./fixtures/face-readonly-cli-network-guard.mjs', import.meta.url).href;
const cases = [
  { id: 'mapped', title: 'mapped-drive SystemRoot cannot redirect the manual helper or environment', value: 'Z:\\SYNTHETIC_WINDOWS' },
  { id: 'unc', title: 'UNC SystemRoot cannot redirect the manual helper or environment', value: '\\\\SYNTHETIC_INVALID\\WINDOWS' },
  { id: 'empty', title: 'empty SystemRoot cannot remove the fixed manual host', value: '' },
  { id: 'missing', title: 'missing SystemRoot cannot remove the fixed manual host' },
  { id: 'legacy', title: 'legacy synthetic-ui retains its caller system directory behavior', value: 'Z:\\SYNTHETIC_WINDOWS', legacy: true },
];

function childSource(scenario) {
  return `
import cp from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncBuiltinESMExports } from 'node:module';
const scenario = ${JSON.stringify(scenario)};
let calls = 0, interception = null, code = null, handle, api;
try {
  if (scenario.id === 'missing') delete process.env.SystemRoot;
  else process.env.SystemRoot = scenario.value;
  process.env.windir = 'Z:\\\\SYNTHETIC_WINDIR';
  process.env.TEMP = '\\\\\\\\SYNTHETIC_INVALID\\\\TEMP';
  process.env.TMP = '\\\\\\\\SYNTHETIC_INVALID\\\\TMP';
  process.env.PSModulePath = 'Z:\\\\SYNTHETIC_MODULES';
  process.env.Path = 'Z:\\\\SYNTHETIC_PATH';
  process.env.SYNTHETIC_UNEXPECTED_ENV = 'MUST_NOT_BE_FORWARDED';
  cp.spawn = (file, args, options) => {
    calls++;
    const fixed = 'C:\\\\Windows';
    const expectedEnv = { SystemRoot: fixed, windir: fixed,
      TEMP: path.join(fixed, 'Temp'), TMP: path.join(fixed, 'Temp'),
      PSModulePath: path.join(fixed, 'System32/WindowsPowerShell/v1.0/Modules'),
      Path: path.join(fixed, 'System32') };
    const environment = options?.env ?? {};
    interception = {
      executableFixed: file === path.join(fixed, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      environmentFixed: Object.keys(expectedEnv).every(key => environment[key] === expectedEnv[key]),
      environmentKeysExact: Object.keys(environment).sort().join('|') === Object.keys(expectedEnv).sort().join('|'),
      helperFixed: Array.isArray(args) && args.at(-1) === fileURLToPath(${JSON.stringify(helperUrl)}),
      hidden: options?.windowsHide === true,
      privatePipes: JSON.stringify(options?.stdio) === JSON.stringify(['pipe', 'pipe', 'pipe']),
      noShell: options?.shell !== true,
      legacyCallerPathPreserved: file === path.join(scenario.value ?? '', 'System32/WindowsPowerShell/v1.0/powershell.exe'),
      legacyEnvironmentPreserved: environment.SystemRoot === scenario.value && environment.windir === scenario.value,
    };
    // This is the only spawn implementation reachable by the adapter. No
    // original function is retained, called or exposed to the probe.
    throw Object.assign(new Error('Synthetic helper startup intercepted.'), { code: 'WINDOWS_INPUT_START' });
  };
  syncBuiltinESMExports();
  api = await import(${JSON.stringify(inputUrl)});
  handle = scenario.legacy
    ? api.createSyntheticWindowsInteractiveInputAdapter({ seedBytes: Buffer.from('{}'), action: 'reject' })
    : api.createWindowsManualSyntheticInputAdapter({ seedBytes: Buffer.from('{}') });
  api.claimWindowsPrivateInputAdapter(handle);
  try { await api.readWindowsPrivateInput(handle); }
  catch (error) { code = error?.code === 'WINDOWS_INPUT_START' ? error.code : 'UNEXPECTED_FIXED_CODE'; }
  await api.closeWindowsPrivateInput(handle);
  const state = api.inspectWindowsPrivateInputAdapter(handle);
  const report = { kind: 'manual-systemroot-spawn-test', scenario: scenario.id, calls, interception, code,
    claimed: state.claimed, captured: state.captured, reviewed: state.reviewed,
    captureCalls: state.captureCalls, reviewCalls: state.reviewCalls, closed: state.closed,
    processExit: state.processExit, noRealSpawn: true, manualPass: false, operatorObservation: 'NOT_APPLICABLE' };
  process.stdout.write(JSON.stringify(report) + '\\n');
  if (process.connected) process.send(report);
} catch {
  process.stdout.write('{"fixtureError":"SYNTHETIC_SYSTEMROOT_FIXTURE_FAILED"}\\n');
  process.exitCode = 2;
}
`;
}

async function runProbe(scenario) {
  const directory = syntheticBase();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', guardUrl, '--input-type=module', '--eval', childSource(scenario)], {
      windowsHide: true,
      env: { SystemRoot: 'C:\\Windows', windir: 'C:\\Windows', TEMP: 'C:\\Windows\\Temp', TMP: 'C:\\Windows\\Temp' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let stdout = '', stderr = '', settled = false;
    const reports = [];
    const finish = (error, value) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      error ? reject(error) : resolve(value);
    };
    const timer = setTimeout(() => { child.kill(); finish(new Error('Synthetic SystemRoot probe exceeded its deadline')); }, 10000);
    for (const [stream, role] of [[child.stdout, 'stdout'], [child.stderr, 'stderr']]) stream.on('data', bytes => {
      if (role === 'stdout') stdout += bytes; else stderr += bytes;
      if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > 65536) {
        child.kill(); finish(new Error('Synthetic SystemRoot public output exceeded its bound'));
      }
    });
    child.on('message', value => reports.push(value));
    child.once('error', () => finish(new Error('Synthetic SystemRoot process could not start')));
    child.once('close', (exitCode, signal) => {
      if (settled) return;
      try {
        // Preserve real public bytes/exit before parsing or making assertions.
        fs.writeFileSync(path.join(directory, 'public-stdout.txt'), stdout, { flag: 'wx' });
        fs.writeFileSync(path.join(directory, 'public-stderr.txt'), stderr, { flag: 'wx' });
        fs.writeFileSync(path.join(directory, 'public-exit.txt'), String(exitCode) + '\n', { flag: 'wx' });
        fs.writeFileSync(path.join(directory, 'public-ipc.json'), JSON.stringify(reports, null, 2) + '\n', { flag: 'wx' });
        finish(undefined, { exitCode, signal, stdout, stderr, reports });
      } catch { finish(new Error('Synthetic SystemRoot public evidence could not be saved')); }
    });
  });
}

describe('manual helper SystemRoot is a fixed local host choice', { concurrency: false }, () => {
  for (const scenario of cases) test(scenario.title, async () => {
    const response = await runProbe(scenario);
    assert.equal(response.exitCode, 0);
    assert.equal(response.signal, null);
    assert.equal(response.stderr, '');
    assert.equal(response.stdout.split('\n').length, 2);
    assert.doesNotMatch(response.stdout, /\b[A-Za-z]:[\\/]|\\\\SYNTHETIC|\n\s+at |S-\d-\d+(?:-\d+)+/);
    const report = JSON.parse(response.stdout);
    assert.equal(report.fixtureError, undefined);
    assert.equal(report.scenario, scenario.id);
    assert.deepEqual(response.reports.find(row => row.kind === 'manual-systemroot-spawn-test'), report);
    assert.equal(report.calls, 1);
    assert.equal(report.code, 'WINDOWS_INPUT_START');
    assert.equal(report.claimed, true);
    assert.equal(report.captured, false);
    assert.equal(report.reviewed, false);
    assert.equal(report.captureCalls, 1);
    assert.equal(report.reviewCalls, 0);
    assert.equal(report.closed, true);
    assert.equal(report.processExit, null);
    assert.equal(report.noRealSpawn, true);
    assert.equal(report.manualPass, false);
    assert.equal(report.operatorObservation, 'NOT_APPLICABLE');
    assert.equal(report.interception.helperFixed, true);
    assert.equal(report.interception.hidden, true);
    assert.equal(report.interception.privatePipes, true);
    assert.equal(report.interception.noShell, true);
    if (scenario.legacy) {
      assert.equal(report.interception.legacyCallerPathPreserved, true);
      assert.equal(report.interception.legacyEnvironmentPreserved, true);
    } else {
      assert.equal(report.interception.executableFixed, true, 'Manual helper executable must remain fixed and local');
      assert.equal(report.interception.environmentFixed, true, 'Manual child environment must remain fixed and local');
      assert.equal(report.interception.environmentKeysExact, true);
    }
    const guard = response.reports.find(row => row.kind === 'synthetic-network-guard');
    assert(guard);
    assert.equal(guard.guard.attempts, 0);
  });
});
