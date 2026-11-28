import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { interactiveSeed, safeInteractiveInput } from './face-readonly-windows-interactive-synthetic.mjs';
import { sessionExpectations } from './face-readonly-session-synthetic.mjs';
import { syntheticBase } from './face-readonly-windows-evidence-synthetic.mjs';

export const MANUAL_CASES = Object.freeze(['MC01_APPROVE', 'MC02_REJECT', 'MC03_INPUT_CANCEL',
  'MC04_REVIEW_CANCEL', 'MC05_UNCHECKED', 'MC06_REVOKED', 'MC07_REVIEW_TIMEOUT', 'MC08_INPUT_TIMEOUT']);
export const AUTOMATED_ACTIONS = Object.freeze(['approve', 'double-approve', 'reject', 'capture-cancel', 'review-cancel',
  'unchecked-approve', 'check-uncheck', 'review-none', 'capture-close']);
export const manualSeedBytes = async () => Buffer.from(JSON.stringify(await interactiveSeed()));
// Leave room for uniquely named phase/case parents within the production
// directory bound; fixture labels must not consume the entire path budget.
export const newRunDirectory = () => path.join(syntheticBase(), 'R');
export const launcherPath = fileURLToPath(new URL('../../../tools/hikvision-readonly-manual/manual-synthetic.mjs', import.meta.url));
export const productionPath = fileURLToPath(new URL('../../face-readonly.mjs', import.meta.url));
const childPath = fileURLToPath(new URL('./face-readonly-manual-synthetic-child.mjs', import.meta.url));
const productionGuard = new URL('./face-readonly-cli-network-guard.mjs', import.meta.url).href;

export function assertOpaque(handle) {
  assert.equal(Object.isFrozen(handle), true);
  assert.equal(Object.getPrototypeOf(handle), null);
  assert.deepEqual(Reflect.ownKeys(handle), []);
}

export function assertPublicSafe(value, expected) {
  safeInteractiveInput(value, expected);
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  assert.doesNotMatch(text, /[A-Za-z]:[\\/]|S-\d-\d+(?:-\d+)+|BEGIN (?:CERTIFICATE|PRIVATE KEY)/);
}

function environment(extra = {}) {
  return { SystemRoot: process.env.SystemRoot, windir: process.env.SystemRoot,
    ...(process.env.TEMP ? { TEMP: process.env.TEMP, TMP: process.env.TEMP } : {}),
    ...(process.env.SMART_PM_SYNTHETIC_EVIDENCE_ROOT
      ? { SMART_PM_SYNTHETIC_EVIDENCE_ROOT: process.env.SMART_PM_SYNTHETIC_EVIDENCE_ROOT } : {}), ...extra };
}

// Every process-level deny guard lives in a separate child. Only the child's
// outer public streams and sanitized IPC are retained; no listener or log file
// is ever attached to the private PowerShell helper pipes.
export async function runPublicProcess({ executable, args, input, env = {}, timeoutMs = 30000 }) {
  const expected = await sessionExpectations(), directory = syntheticBase();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', productionGuard, executable, ...args],
      { windowsHide: true, env: environment(env), stdio: ['pipe', 'pipe', 'pipe', 'ipc'] });
    let stdout = '', stderr = '', settled = false;
    const reports = [];
    const finish = (error, result) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      error ? reject(error) : resolve(result);
    };
    const timer = setTimeout(() => { child.kill(); finish(new Error('Synthetic manual public child exceeded its deadline')); }, timeoutMs);
    for (const [stream, role] of [[child.stdout, 'stdout'], [child.stderr, 'stderr']]) stream.on('data', bytes => {
      if (role === 'stdout') stdout += bytes; else stderr += bytes;
      if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > 262144) {
        child.kill(); finish(new Error('Synthetic manual public output exceeded its bound'));
      }
    });
    child.on('message', value => reports.push(value));
    child.once('error', error => finish(error));
    child.once('close', (exitCode, signal) => {
      if (settled) return;
      try {
        assert.equal(signal, null);
        assertPublicSafe({ stdout, stderr, reports }, expected);
        fs.writeFileSync(path.join(directory, 'public-stdout.txt'), stdout, { flag: 'wx' });
        fs.writeFileSync(path.join(directory, 'public-stderr.txt'), stderr, { flag: 'wx' });
        fs.writeFileSync(path.join(directory, 'public-exit.txt'), `${exitCode}\n`, { flag: 'wx' });
        fs.writeFileSync(path.join(directory, 'public-ipc.json'), JSON.stringify(reports, null, 2) + '\n', { flag: 'wx' });
        finish(undefined, { stdout, stderr, reports, exitCode, directory });
      } catch (error) { finish(error); return; }
    });
    child.stdin.on('error', error => { if (error.code !== 'EPIPE') finish(error); });
    child.stdin.end(input);
  });
}

export async function runScenario(scenario, args = []) {
  const baseDirectory = newRunDirectory();
  const response = await runPublicProcess({ executable: childPath, args: [scenario, baseDirectory, ...args] });
  assert.equal(response.stdout.split('\n').length, 2);
  const output = JSON.parse(response.stdout);
  const report = response.reports.find(row => row.kind === 'manual-synthetic-test');
  assert(report, 'The isolated child must return sanitized test telemetry');
  assert.equal(report.scenario, scenario);
  return { ...response, output, report, baseDirectory };
}

export function runLauncher(args, env = {}) {
  return runPublicProcess({ executable: launcherPath, args, env });
}
