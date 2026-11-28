import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Only public output faults are injected. --card is a fixed PUBLIC synthetic
// artifact; every stderr probe uses invalid arguments. No run, UI, helper,
// transport, review or approval can be selected by these children.
const launcherUrl = new URL('../../tools/hikvision-readonly-manual/manual-synthetic.mjs', import.meta.url).href;
const launcherPath = fileURLToPath(launcherUrl);
const guardUrl = new URL('./fixtures/face-readonly-cli-network-guard.mjs', import.meta.url).href;
const reason = 'SYNTHETIC_OUTPUT_REASON_MUST_STAY_PRIVATE';
const scenarios = [
  'stdout-sync-throw', 'stdout-async-error', 'stdout-callback-then-error', 'stdout-timeout', 'closed-stdout',
  'stderr-sync-throw', 'stderr-async-error', 'stderr-callback-then-error', 'stderr-timeout', 'closed-stderr',
];

function childSource(scenario) {
  return `
const scenario = ${JSON.stringify(scenario)};
const reason = ${JSON.stringify(reason)};
const role = scenario.includes('stderr') ? 'stderr' : 'stdout';
const sink = process[role];
const originalWrite = sink.write.bind(sink);
let emitDelayedError;
process.argv = [process.execPath, ${JSON.stringify(launcherPath)}, role === 'stdout' ? '--card' : '--unknown=SYNTHETIC'];
if (scenario.startsWith('closed-')) {
  await new Promise(resolve => process.once('message', value => { if (value === 'SYNTHETIC_PIPE_CLOSED') resolve(); }));
} else if (scenario.endsWith('sync-throw')) {
  sink.write = () => { throw new Error(reason); };
} else if (scenario.endsWith('async-error')) {
  sink.write = (_line, done) => {
    setImmediate(() => { const error = new Error(reason); sink.emit('error', error); done?.(error); });
    return false;
  };
} else if (scenario.endsWith('callback-then-error')) {
  sink.write = (line, done) => originalWrite(line, () => {
    done?.();
    emitDelayedError = () => sink.emit('error', new Error(reason));
  });
} else if (scenario.endsWith('timeout')) {
  sink.write = () => false;
}
await import(${JSON.stringify(launcherUrl)});
if (process.connected) process.send({ kind: 'manual-output-import-returned', scenario, exitCode: process.exitCode });
// Only emit after the real launcher returns, so the earlier zero is observed.
if (emitDelayedError) setImmediate(emitDelayedError);
`;
}

function runOutputProbe(scenario) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', guardUrl, '--input-type=module', '--eval', childSource(scenario)], {
      windowsHide: true,
      env: { SystemRoot: 'C:\\Windows', windir: 'C:\\Windows', TEMP: 'C:\\Windows\\Temp', TMP: 'C:\\Windows\\Temp' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let stdout = '', stderr = '', settled = false;
    const reports = [];
    const finish = (error, result) => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      error ? reject(error) : resolve(result);
    };
    const timer = setTimeout(() => { child.kill(); finish(new Error('Synthetic output probe exceeded its deadline')); }, 10000);
    for (const [stream, role] of [[child.stdout, 'stdout'], [child.stderr, 'stderr']]) stream.on('data', bytes => {
      if (role === 'stdout') stdout += bytes; else stderr += bytes;
      if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > 131072) {
        child.kill(); finish(new Error('Synthetic output probe exceeded its public output bound'));
      }
    });
    child.on('message', value => reports.push(value));
    child.once('error', () => finish(new Error('Synthetic output probe could not start')));
    child.once('spawn', () => {
      if (!scenario.startsWith('closed-')) return;
      const pipe = scenario === 'closed-stdout' ? child.stdout : child.stderr;
      pipe.once('close', () => {
        child.send('SYNTHETIC_PIPE_CLOSED', error => {
          if (error) finish(new Error('Synthetic closed-pipe probe could not synchronize'));
        });
      });
      pipe.destroy();
    });
    child.once('close', (exitCode, signal) => finish(undefined, { exitCode, signal, stdout, stderr, reports }));
  });
}

describe('manual launcher public output failures remain fixed and nonzero', { concurrency: false }, () => {
  for (const scenario of scenarios) test(scenario, async () => {
    const response = await runOutputProbe(scenario);
    assert.equal(response.signal, null);
    assert.equal(response.exitCode, 5);
    const output = response.stdout + response.stderr;
    assert.equal(output.includes(reason), false, 'Raw output failure reasons must stay private');
    assert.equal(/\n\s+at |Unhandled ['"]error['"] event|\b[A-Za-z]:[\\/]|node:events/.test(output), false,
      'Public output must not contain a raw exception, stack or local path');
    const guard = response.reports.find(row => row.kind === 'synthetic-network-guard');
    assert(guard, 'The external deny guard must report its final counters');
    assert.equal(guard.guard.attempts, 0);
    const imported = response.reports.find(row => row.kind === 'manual-output-import-returned');
    assert(imported, 'The real launcher module must return normally');
    if (scenario === 'stdout-callback-then-error') {
      assert.equal(imported.exitCode, 0, 'The delayed stream error must override an earlier zero');
    }
    if (response.stderr) assert.match(response.stderr, /^(?:MANUAL_SYNTHETIC_(?:OUTPUT_FAILED|ARGUMENTS)\n)+$/);
  });
});
