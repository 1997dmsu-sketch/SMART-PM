import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  createReferencedWindowsManualSyntheticInputAdapter,
  createReferencedSyntheticWindowsInteractiveInputAdapter,
  inspectWindowsPrivateInputAdapter, claimWindowsPrivateInputAdapter,
  closeWindowsPrivateInput, windowsPrivateInputIsInteractive,
} from '../lib/face-readonly-windows-input.mjs';
import { syntheticBase } from './fixtures/face-readonly-windows-evidence-synthetic.mjs';
import { interactiveSeed, safeInteractiveInput } from './fixtures/face-readonly-windows-interactive-synthetic.mjs';
import { sessionInput, sessionExpectations } from './fixtures/face-readonly-session-synthetic.mjs';
import { runPublicProcess, productionPath } from './fixtures/face-readonly-manual-synthetic-fixture.mjs';

// No original manual adapter is captured or reviewed. Native calls are the
// separately branded hidden synthetic driver; malformed wire cases use only a
// copied module graph and a PS capture/close stub without C# or Forms.
const root = fileURLToPath(new URL('../../', import.meta.url));
const childFile = fileURLToPath(new URL('./fixtures/face-readonly-input-events-child.mjs', import.meta.url));
const denyUrl = new URL('./fixtures/face-readonly-cli-network-guard.mjs', import.meta.url).href;
const inputUrl = new URL('../lib/face-readonly-windows-input.mjs', import.meta.url).href;
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const bindingFailures = new Set(['wrong-reference', 'wrong-pid', 'wrong-owner', 'changed-hwnd', 'changed-start',
  'changed-session', 'changed-thread', 'reference-not-displayed', 'wrong-presentation']);
const limitFailures = new Set(['frame-limit', 'total-byte-limit', 'event-limit']);
const protocolFailures = new Set(['zero-hwnd', 'bad-start', 'replayed-sequence', 'skipped-sequence',
  'negative-elapsed', 'backward-elapsed', 'extra-sensitive-key', 'sensitive-event', 'missing-shown',
  'missing-accepted', 'missing-closed', 'duplicate-reference-key', 'bad-utc', 'bad-visible']);
const observedStops = new Map([['timeout-reported', ['WINDOWS_INPUT_TIMEOUT', 'TIMEOUT']],
  ['cancel-reported', ['WINDOWS_INPUT_CANCELLED', 'CANCELLED']], ['fault-reported', ['WINDOWS_INPUT_UI', 'FAULT']],
  ['submit-rejected', ['WINDOWS_INPUT_MANUAL_MISMATCH', 'REJECTED']], ['error-then-success', ['WINDOWS_INPUT_UI', 'FAULT']]]);
const protocolCases = ['matching', 'matching-no-load', ...bindingFailures, ...limitFailures, ...protocolFailures,
  ...observedStops.keys(), 'late-trace', 'late-private-stderr'];

function safe(value, expected) {
  safeInteractiveInput(value, expected);
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  assert.equal(/\b[A-Za-z]:[\\/]|\n\s+at |TRACE_WIRE_PRIVATE_MARKER|"fieldValue"|"seedBase64"/.test(text), false,
    'Public output must contain only approved metadata, never a source path or private marker');
}
function inputError(error) {
  safe({ code: error?.code, message: error?.message });
  return /^WINDOWS_INPUT_(?:TRACE_BINDING|INVALID|SIZE|USED)$/.test(error?.code ?? '');
}
function opaque(handle, reference, presentation) {
  assert.equal(Object.getPrototypeOf(handle), null); assert.equal(Object.isFrozen(handle), true);
  assert.deepEqual(Reflect.ownKeys(handle), []);
  const state = inspectWindowsPrivateInputAdapter(handle);
  assert.equal(state.captureCalls, 0); assert.equal(state.reviewCalls, 0); assert.equal(state.closed, false);
  const trace = state.trace;
  assert.equal(trace.schemaVersion, 1); assert.equal(trace.reference, reference); assert.equal(trace.presentation, presentation);
  assert.equal(trace.parentPid, process.pid); assert.equal(trace.helperPid, null); assert.equal(trace.identity, null);
  assert.equal(trace.phase, 'NEW'); assert.equal(trace.terminalOutcome, null); assert.equal(trace.captureTraceComplete, false);
  assert.deepEqual(trace.events, []); assert.deepEqual(trace.helperExit, { observed: false, code: null, signal: null });
  assert.equal(trace.rawIpcRecorded, false); assert.equal(trace.humanIdentity, 'NOT_VERIFIED'); safe(state);
  return trace;
}
function contained(base, relative) {
  assert.equal(path.isAbsolute(relative), false);
  const file = path.resolve(base, relative), back = path.relative(base, file);
  assert.equal(back === '..' || back.startsWith(`..${path.sep}`) || path.isAbsolute(back), false);
  return file;
}
function artifactMatches(artifactDirectory, report) {
  const bytes = fs.readFileSync(path.join(artifactDirectory, 'artifact-copy-manifest.json'));
  assert.equal(digest(bytes), report.manifestSha256);
  const manifest = JSON.parse(bytes);
  assert.equal(manifest.schemaVersion, 1); assert.equal(manifest.kind, 'AUTOMATED_INPUT_TRACE_PROTOCOL_STUB');
  assert.equal(manifest.scenario, report.scenario); assert.equal(manifest.noNativeForms, true); assert.equal(manifest.noApproval, true);
  assert.equal(manifest.sourceRows.length, report.sourceFileCount);
  assert.equal(new Set(manifest.sourceRows.map(row => row.file)).size, manifest.sourceRows.length);
  assert(manifest.sourceRows.length > 1);
  for (const row of manifest.sourceRows) {
    assert.equal(path.extname(row.file), '.mjs'); assert.match(row.sha256, /^[a-f0-9]{64}$/);
    assert.equal(digest(fs.readFileSync(contained(root, row.file))), row.sha256);
    assert.equal(digest(fs.readFileSync(contained(artifactDirectory, row.file))), row.sha256);
  }
  assert.equal(digest(fs.readFileSync(contained(root, manifest.helper))), manifest.helperSourceSha256);
  const stub = fs.readFileSync(contained(artifactDirectory, manifest.helper));
  assert.equal(digest(stub), manifest.stubSha256);
  assert(stub.toString('utf8').startsWith('# AUTOMATED_INPUT_TRACE_PROTOCOL_STUB_ONLY_NO_GUI_NO_APPROVAL\n'));
  assert.equal(/Add-Type|Windows\.Forms|ShowDialog|WindowsReadonlyInteractive\.cs/.test(stub.toString('utf8')), false);
  assert.equal(fs.existsSync(path.join(path.dirname(contained(artifactDirectory, manifest.helper)), 'WindowsReadonlyInteractive.cs')), false);
}
async function scenarioResult(scenario) {
  const directory = syntheticBase(), artifactDirectory = path.join(directory, 'R'), expected = await sessionExpectations();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--import', denyUrl, childFile, scenario, artifactDirectory], {
      windowsHide: true,
      env: { SystemRoot: 'C:\\Windows', windir: 'C:\\Windows', TEMP: 'C:\\Windows\\Temp', TMP: 'C:\\Windows\\Temp' },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let stdout = '', stderr = '', settled = false; const reports = [];
    const finish = (error, value) => { if (settled) return; settled = true; clearTimeout(timer); error ? reject(error) : resolve(value); };
    const timer = setTimeout(() => { child.kill(); finish(new Error('Synthetic input-event process exceeded its deadline')); }, 25000);
    for (const [stream, role] of [[child.stdout, 'stdout'], [child.stderr, 'stderr']]) stream.on('data', bytes => {
      if (role === 'stdout') stdout += bytes; else stderr += bytes;
      if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > 262144) { child.kill(); finish(new Error('Synthetic input-event public output exceeded its bound')); }
    });
    child.on('message', value => reports.push(value));
    child.once('error', () => finish(new Error('Synthetic input-event child could not start')));
    child.once('close', (exitCode, signal) => {
      if (settled) return;
      try {
        // Preserve actual public process output and code before parsing. The
        // private helper pipes belong only to the adapter and are not tapped.
        fs.writeFileSync(path.join(directory, 'public-stdout.txt'), stdout, { flag: 'wx' });
        fs.writeFileSync(path.join(directory, 'public-stderr.txt'), stderr, { flag: 'wx' });
        fs.writeFileSync(path.join(directory, 'public-exit.txt'), String(exitCode) + '\n', { flag: 'wx' });
        fs.writeFileSync(path.join(directory, 'public-ipc.json'), JSON.stringify(reports, null, 2) + '\n', { flag: 'wx' });
        safe({ stdout, stderr, reports }, expected);
        assert.equal(stdout.split('\n').length, 2); assert.equal(stderr, ''); assert.equal(signal, null); assert.equal(exitCode, 0);
        const report = JSON.parse(stdout);
        assert.equal(report.fixtureError, undefined, 'The fixed event fixture must reach its result phase');
        assert.equal(report.scenario, scenario); assert.equal(report.manualPass, false); assert.equal(report.operatorObservation, 'NOT_APPLICABLE');
        assert.deepEqual(reports.find(row => row.kind === 'input-events-test'), report);
        assert.equal(report.outerGuard.attempts, 0);
        finish(undefined, { report, directory, artifactDirectory, nodePid: child.pid });
      } catch (error) { finish(error); }
    });
  });
}
function traceValid(trace, reference, nodePid, presentation) {
  assert.equal(trace.schemaVersion, 1); assert.equal(trace.reference, reference); assert.equal(trace.presentation, presentation);
  assert.equal(trace.parentPid, nodePid); assert.equal(trace.rawIpcRecorded, false); assert.equal(trace.humanIdentity, 'NOT_VERIFIED');
  assert(Number.isSafeInteger(trace.helperPid) && trace.helperPid > 0 && trace.helperPid !== nodePid);
  assert(trace.events.length <= 32);
  if (trace.identity) {
    assert.deepEqual(Object.keys(trace.identity).sort(), ['helperPid', 'helperStartedAtUtc', 'sessionId', 'hwnd', 'windowPid', 'windowThreadId'].sort());
    assert.equal(trace.identity.helperPid, trace.helperPid); assert.equal(trace.identity.windowPid, trace.helperPid);
    assert.match(trace.identity.helperStartedAtUtc, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert(Number.isSafeInteger(trace.identity.sessionId) && trace.identity.sessionId >= 0);
    assert(Number.isSafeInteger(trace.identity.windowThreadId) && trace.identity.windowThreadId > 0);
    assert.match(trace.identity.hwnd, /^0x[0-9a-f]{1,16}$/); assert.equal(/^0x0+$/.test(trace.identity.hwnd), false);
  }
  for (const [index, event] of trace.events.entries()) {
    assert.deepEqual(Object.keys(event).sort(), ['seq', 'event', 'utc', 'elapsedMs', 'visible', 'foreground', 'referenceDisplayed'].sort());
    assert.equal(event.seq, index + 1); assert.match(event.utc, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
    assert(Number.isSafeInteger(event.elapsedMs) && event.elapsedMs >= 0);
    if (index) assert(event.elapsedMs >= trace.events[index - 1].elapsedMs);
    assert.equal(typeof event.visible, 'boolean'); assert.equal(typeof event.foreground, 'boolean'); assert.equal(event.referenceDisplayed, true);
  }
  assert.equal(typeof trace.helperExit.observed, 'boolean');
  safe(trace); return trace;
}
const seedBytes = async () => Buffer.from(JSON.stringify(await interactiveSeed()));

describe('reference-bound input adapters remain opaque and manual decisions stay absent', { concurrency: false }, () => {
  test('manual reference factory has only a fresh metadata context without native IO', async () => {
    const handle = createReferencedWindowsManualSyntheticInputAdapter({ seedBytes: await seedBytes(), reference: 'SYNTH_EVENT_FACTORY' });
    opaque(handle, 'SYNTH_EVENT_FACTORY', 'manual'); assert.equal(windowsPrivateInputIsInteractive(handle), true);
    await closeWindowsPrivateInput(handle); const state = inspectWindowsPrivateInputAdapter(handle);
    assert.equal(state.closed, true); assert.equal(state.captureCalls, 0); assert.equal(state.trace.helperExit.observed, false);
  });
  test('hidden synthetic reference factory construction remains unstarted and default-denied', async () => {
    const handle = createReferencedSyntheticWindowsInteractiveInputAdapter({ seedBytes: await seedBytes(), reference: 'SYNTH_EVENT_TEST_FACTORY' });
    opaque(handle, 'SYNTH_EVENT_TEST_FACTORY', 'synthetic-test'); await closeWindowsPrivateInput(handle);
  });
  test('both reference factories refuse blank unsafe overlong and nonstring references', async () => {
    const bytes = await seedBytes();
    for (const factory of [createReferencedWindowsManualSyntheticInputAdapter, createReferencedSyntheticWindowsInteractiveInputAdapter]) {
      for (const reference of ['', ' X', 'X ', '\nX', 'X\0Y', 'X/Y', 'X\\Y', 'X:Y', 'X'.repeat(65), 1, null, {}]) {
        assert.throws(() => factory({ seedBytes: bytes, reference }), inputError);
      }
    }
  });
  test('manual reference factory refuses actions and both factories refuse injection keys', async () => {
    const options = { seedBytes: await seedBytes(), reference: 'SYNTH_EVENT_INJECTION' };
    for (const extra of [{ action: 'approve' }, { approved: true }, { decision: 'approve' }, { confirmationEvent: {} }]) {
      assert.throws(() => createReferencedWindowsManualSyntheticInputAdapter({ ...options, ...extra }), inputError);
    }
    for (const factory of [createReferencedWindowsManualSyntheticInputAdapter, createReferencedSyntheticWindowsInteractiveInputAdapter]) {
      for (const extra of [{ trace: {} }, { onEvent() {} }, { helper: 'SYNTH_OTHER' }, { config: {} }, { pid: 1 }, { environment: {} }]) {
        assert.throws(() => factory({ ...options, ...extra }), inputError);
      }
    }
  });
  test('reference accessors and proxy traps are refused without calling supplied code', async () => {
    let touched = 0; const bytes = await seedBytes();
    const getter = Object.defineProperty({ seedBytes: bytes }, 'reference', { get() { touched++; throw new Error('SYNTHETIC_GETTER'); } });
    const proxy = new Proxy({}, { ownKeys() { touched++; return []; }, getPrototypeOf() { touched++; return Object.prototype; } });
    for (const factory of [createReferencedWindowsManualSyntheticInputAdapter, createReferencedSyntheticWindowsInteractiveInputAdapter]) {
      assert.throws(() => factory(getter), inputError); assert.throws(() => factory(proxy), inputError);
    }
    assert.equal(touched, 0);
  });
  test('referenced factories still require bounded real byte arrays and plain bags', async () => {
    for (const factory of [createReferencedWindowsManualSyntheticInputAdapter, createReferencedSyntheticWindowsInteractiveInputAdapter]) {
      for (const bag of [null, [], true, new Date(), Object.create({ reference: 'SYNTH_EVENT_X' })]) assert.throws(() => factory(bag), inputError);
      for (const bytes of ['{}', {}, new Uint16Array(2), Buffer.alloc(49153), new Proxy(new Uint8Array(2), {})]) {
        assert.throws(() => factory({ seedBytes: bytes, reference: 'SYNTH_EVENT_X' }), inputError);
      }
    }
  });
  test('inspection snapshots cannot mutate the private reference or metadata identity', async () => {
    const handle = createReferencedWindowsManualSyntheticInputAdapter({ seedBytes: await seedBytes(), reference: 'SYNTH_EVENT_FROZEN' });
    const trace = opaque(handle, 'SYNTH_EVENT_FROZEN', 'manual');
    assert.equal(Object.isFrozen(trace), true); assert.equal(Object.isFrozen(trace.events), true); assert.equal(Object.isFrozen(trace.helperExit), true);
    assert.throws(() => { trace.reference = 'SYNTH_EVENT_REPLACED'; }, TypeError);
    const clone = structuredClone(trace); clone.reference = 'SYNTH_EVENT_REPLACED';
    assert.equal(inspectWindowsPrivateInputAdapter(handle).trace.reference, 'SYNTH_EVENT_FROZEN'); await closeWindowsPrivateInput(handle);
  });
  test('fabricated and copied handles cannot inspect or claim a referenced context', async () => {
    const handle = createReferencedWindowsManualSyntheticInputAdapter({ seedBytes: await seedBytes(), reference: 'SYNTH_EVENT_BRAND' });
    for (const fake of [{}, structuredClone(handle), null]) {
      assert.throws(() => inspectWindowsPrivateInputAdapter(fake), inputError); assert.throws(() => claimWindowsPrivateInputAdapter(fake), inputError);
    }
    await closeWindowsPrivateInput(handle);
  });
});

for (const presentation of ['manual', 'synthetic-test']) test(`referenced ${presentation} spawn ignores inherited remote-shaped environment`, async () => {
  const source = `
import cp from 'node:child_process';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
process.env.SystemRoot='Z:\\\\SYNTHETIC_WINDOWS';
process.env.windir='Z:\\\\SYNTHETIC_WINDIR';
process.env.TEMP='\\\\\\\\SYNTHETIC_INVALID\\\\TEMP';
process.env.TMP='\\\\\\\\SYNTHETIC_INVALID\\\\TMP';
process.env.PSModulePath='Z:\\\\SYNTHETIC_MODULES';
process.env.Path='Z:\\\\SYNTHETIC_PATH';
let calls=0, code=null, executableFixed=false, environmentFixed=false, noShell=false;
cp.spawn=(file,args,options)=>{
  calls++; const fixed='C:\\\\Windows';
  const expected={SystemRoot:fixed,windir:fixed,TEMP:path.join(fixed,'Temp'),TMP:path.join(fixed,'Temp'),
    PSModulePath:path.join(fixed,'System32/WindowsPowerShell/v1.0/Modules'),Path:path.join(fixed,'System32')};
  executableFixed=file===path.join(fixed,'System32/WindowsPowerShell/v1.0/powershell.exe');
  environmentFixed=Object.keys(expected).sort().join('|')===Object.keys(options.env).sort().join('|')&&Object.keys(expected).every(k=>options.env[k]===expected[k]);
  noShell=options.shell!==true;
  throw Object.assign(new Error('Synthetic referenced spawn intercepted.'),{code:'WINDOWS_INPUT_START'});
};
syncBuiltinESMExports();
const api=await import(${JSON.stringify(inputUrl)});
const handle=api.${presentation === 'manual' ? 'createReferencedWindowsManualSyntheticInputAdapter' : 'createReferencedSyntheticWindowsInteractiveInputAdapter'}({seedBytes:Buffer.from('{}'),reference:'SYNTH_EVENT_FIXED_HOST'});
api.claimWindowsPrivateInputAdapter(handle);
try{await api.readWindowsPrivateInput(handle);}catch(e){code=e.code;}
await api.closeWindowsPrivateInput(handle);
const state=api.inspectWindowsPrivateInputAdapter(handle);
process.stdout.write(JSON.stringify({kind:'referenced-host-test',calls,code,executableFixed,environmentFixed,noShell,
  captureCalls:state.captureCalls,reviewCalls:state.reviewCalls,captured:state.captured,closed:state.closed,
  helperPid:state.trace.helperPid,helperExit:state.trace.helperExit})+'\\n');
`;
  const response = await runPublicProcess({ executable: '--input-type=module', args: ['--eval', source] });
  assert.equal(response.exitCode, 0); assert.equal(response.stderr, ''); safe(response.stdout);
  const report = JSON.parse(response.stdout);
  assert.equal(report.calls, 1); assert.equal(report.code, 'WINDOWS_INPUT_START');
  assert.equal(report.executableFixed, true); assert.equal(report.environmentFixed, true); assert.equal(report.noShell, true);
  assert.equal(report.captureCalls, 1); assert.equal(report.reviewCalls, 0); assert.equal(report.captured, false); assert.equal(report.closed, true);
  assert.equal(report.helperPid, null); assert.deepEqual(report.helperExit, { observed: false, code: null, signal: null });
  const guard = response.reports.find(r => r.kind === 'synthetic-network-guard'); assert(guard); assert.equal(guard.guard.attempts, 0);
});

describe('input trace protocol artifact checks do not constitute GUI or human evidence', { concurrency: false }, () => {
  for (const scenario of protocolCases) test(scenario, async () => {
    const response = await scenarioResult(scenario), report = response.report, trace = report.inspection.trace;
    assert.equal(report.evidenceKind, 'AUTOMATED_PROTOCOL_STUB'); artifactMatches(response.artifactDirectory, report);
    assert.equal(report.sourceUnchanged, true); assert.equal(report.copiedModulesMatch, true); assert.equal(report.stubHashMatches, true);
    assert.equal(report.seedSourceWipedBeforeCapture, true); assert.equal(report.parentPidMatches, true);
    assert.equal(report.inspection.claimed, true); assert.equal(report.inspection.captureCalls, 1); assert.equal(report.inspection.reviewCalls, 0);
    assert.equal(report.inspection.reviewed, false); assert.equal(report.inspection.closed, true);
    traceValid(trace, report.reference, response.nodePid, 'manual');
    if (scenario === 'matching' || scenario === 'matching-no-load') {
      assert.equal(report.code, null); assert.equal(report.closeCode, null); assert.equal(report.returnedAnyBytes, true); assert.equal(report.materialMatched, true);
      assert.equal(trace.phase, 'CLOSED'); assert.equal(trace.terminalOutcome, 'ACCEPTED'); assert.equal(trace.captureTraceComplete, true);
      assert.deepEqual(trace.events.map(e => e.event), scenario === 'matching'
        ? ['input-shown', 'load-click', 'load-complete', 'submit-click', 'submit-accepted', 'input-closed']
        : ['input-shown', 'submit-click', 'submit-accepted', 'input-closed']);
      assert.deepEqual(trace.helperExit, { observed: true, code: 0, signal: null }); assert.equal(report.inspection.processExit, 0);
    } else if (scenario === 'late-trace' || scenario === 'late-private-stderr') {
      assert.equal(report.code, null); assert.equal(report.returnedAnyBytes, true); assert.equal(report.materialMatched, true);
      assert.equal(report.closeCode, scenario === 'late-trace' ? 'WINDOWS_INPUT_TRACE_PROTOCOL' : 'WINDOWS_INPUT_PROCESS');
      assert.equal(report.inspection.failureCode, report.closeCode);
    } else if (observedStops.has(scenario)) {
      const [code, outcome] = observedStops.get(scenario);
      assert.equal(report.code, code); assert.equal(report.closeCode, code); assert.equal(report.inspection.failureCode, code);
      assert.equal(report.returnedAnyBytes, false); assert.equal(report.returnedBytes, 0); assert.equal(report.materialMatched, false);
      assert.equal(trace.phase, 'CLOSED'); assert.equal(trace.terminalOutcome, outcome);
    } else {
      const code = bindingFailures.has(scenario) ? 'WINDOWS_INPUT_TRACE_BINDING'
        : limitFailures.has(scenario) ? 'WINDOWS_INPUT_TRACE_LIMIT' : 'WINDOWS_INPUT_TRACE_PROTOCOL';
      assert.equal(report.code, code, 'INPUT_EVENT_METADATA_MUST_BE_REJECTED_BEFORE_CAPTURE');
      assert.equal(report.closeCode, code); assert.equal(report.inspection.failureCode, code);
      assert.equal(report.returnedAnyBytes, false); assert.equal(report.returnedBytes, 0); assert.equal(report.materialMatched, false);
      assert.equal(report.inspection.captured, false);
      if (scenario === 'missing-closed') {
        // The stub can exit normally while its trace is incomplete. The
        // adapter's trace failure must still dominate that real helper zero.
        assert.equal(trace.phase, 'ACCEPTED'); assert.equal(trace.captureTraceComplete, false);
        assert.deepEqual(trace.helperExit, { observed: true, code: 0, signal: null });
        assert.equal(report.inspection.processExit, 0);
      }
    }
  });
});

describe('hidden native controls and fixed fake core integrate reference-bound input traces', { concurrency: false }, () => {
  for (const scenario of ['native-approve', 'native-reject', 'native-capture-close', 'native-review-reference']) test(scenario, async () => {
    const response = await scenarioResult(scenario), report = response.report;
    assert.equal(report.evidenceKind, 'HIDDEN_SYNTHETIC_NATIVE_FORMS');
    assert.equal(report.seedSourceWipedBeforeCapture, true); assert.equal(report.parentPidMatches, true);
    if (scenario !== 'native-capture-close') assert.equal(report.code, null, 'INPUT_EVENT_NATIVE_REFERENCE_DISPLAY_MUST_ALLOW_CAPTURE');
    const trace = traceValid(report.inspection.trace, report.reference, response.nodePid, 'synthetic-test');
    assert.equal(trace.phase, 'CLOSED'); assert.equal(trace.captureTraceComplete, true);
    if (scenario === 'native-capture-close') {
      assert.equal(report.code, 'WINDOWS_INPUT_CANCELLED'); assert.equal(report.returnedAnyBytes, false);
      assert.equal(report.inspection.reviewCalls, 0); assert.equal(trace.terminalOutcome, 'CANCELLED');
      assert.deepEqual(trace.events.map(e => e.event), ['input-shown', 'input-cancel', 'input-closed']);
    } else {
      assert.equal(report.code, null); assert.equal(report.returnedAnyBytes, true); assert.equal(report.materialMatched, true);
      assert.equal(trace.terminalOutcome, 'ACCEPTED');
      assert.deepEqual(trace.events.map(e => e.event), ['input-shown', 'load-click', 'load-complete', 'submit-click', 'submit-accepted', 'input-closed']);
      if (scenario === 'native-review-reference') {
        assert.equal(report.reviewCode, 'WINDOWS_INPUT_TRACE_BINDING'); assert.equal(report.decision, null);
        assert.equal(report.inspection.reviewed, false); assert.equal(report.inspection.failureCode, 'WINDOWS_INPUT_TRACE_BINDING');
      } else {
        assert.equal(report.reviewCode, null); assert.equal(report.closeCode, null);
        assert.equal(report.decision, scenario === 'native-approve' ? 'approve' : 'reject');
        assert.equal(report.inspection.reviewed, true); assert.equal(report.inspection.processExit, 0);
        assert.deepEqual(trace.helperExit, { observed: true, code: 0, signal: null });
      }
    }
  });
  for (const scenario of ['integration-approve', 'integration-reject']) test(scenario, async () => {
    const response = await scenarioResult(scenario), report = response.report, out = report.result;
    assert.equal(report.evidenceKind, 'HIDDEN_SYNTHETIC_CORE_INTEGRATION'); assert.equal(report.sameSnapshot, true);
    assert.equal(out.mode, 'automated-synthetic-test'); assert.equal(out.operatorObservation, 'NOT_APPLICABLE'); assert.equal(out.manualPass, false);
    assert.equal(out.artifactSet, 'COMPLETE'); assert.equal(out.runtimeExpectationMet, true);
    traceValid(out.input.trace, out.reference, response.nodePid, 'synthetic-test');
    assert.equal(out.input.trace.terminalOutcome, 'ACCEPTED'); assert.equal(out.input.trace.captureTraceComplete, true);
    assert.equal(out.network.realNetworkAttempts, 0); assert.equal(out.network.guardIntegrityFailures, 0); assert.equal(out.network.earlyFakeHttpRequests, 0);
    assert.equal(out.network.allFakeSocketsDestroyed, true); assert.equal(out.directoryLease.closed, true);
    assert.deepEqual(out.directoryLease.processExit, { code: 0, signal: null });
    if (scenario === 'integration-approve') { assert.equal(out.exitCode, 0); assert.equal(out.runtime.mainExitCode, 0); assert.equal(out.network.fakeHttpRequests, 36); }
    else { assert.notEqual(out.exitCode, 0); assert.equal(out.code, 'LOCAL_APPROVAL_DENIED'); assert.equal(out.network.fakeHttpRequests, 0); }
  });
});

test('installed production CLI remains locked with reference and trace environment flags', async () => {
  const response = await runPublicProcess({ executable: productionPath, args: [], input: Buffer.from(JSON.stringify(sessionInput())),
    env: { FACE_READONLY_APPROVED: 'true', FACE_READONLY_INPUT_REFERENCE: 'SYNTH_EVENT_CLI', FACE_READONLY_INPUT_TRACE: 'true',
      FACE_READONLY_ALLOW_LIVE: 'true', FACE_READONLY_MANUAL_SYNTHETIC: 'true' } });
  assert.equal(response.exitCode, 5); assert.equal(response.stderr, 'LIVE_EXECUTION_LOCKED\n');
  const output = JSON.parse(response.stdout); assert.equal(output.error.code, 'LIVE_EXECUTION_LOCKED');
  assert.equal(output.deleteAllowed, false); assert.equal(output.siteVerification, 'NOT_EXECUTED');
  const guard = response.reports.find(r => r.kind === 'synthetic-network-guard'); assert(guard); assert.equal(guard.guard.attempts, 0);
});
