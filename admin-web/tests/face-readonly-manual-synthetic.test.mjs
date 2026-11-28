import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  createWindowsManualSyntheticInputAdapter,
  inspectWindowsPrivateInputAdapter, windowsPrivateInputIsInteractive, closeWindowsPrivateInput,
} from '../lib/face-readonly-windows-input.mjs';
import { createWindowsPrivateInputPorts } from '../lib/face-readonly-local-bootstrap.mjs';
import { sessionInput } from './fixtures/face-readonly-session-synthetic.mjs';
import {
  assertOpaque, assertPublicSafe, manualSeedBytes, runScenario, runLauncher,
  runPublicProcess, productionPath, AUTOMATED_ACTIONS,
} from './fixtures/face-readonly-manual-synthetic-fixture.mjs';

// IMPORTANT: a real manual adapter is only constructed/claimed/closed here.
// Its capture/read/review/run operations are never called by automated tests.
// All native GUI execution below is the separate, hidden synthetic-ui mode in
// isolated child processes. A synthetic success never records a human pass.
const inputError = error => {
  assertPublicSafe({ code: error?.code, message: error?.message });
  return /^WINDOWS_INPUT_[A-Z0-9_]+$/.test(error?.code ?? '');
};
const untouched = adapter => {
  assertOpaque(adapter);
  const state = inspectWindowsPrivateInputAdapter(adapter);
  assert.equal(state.captureCalls, 0); assert.equal(state.reviewCalls, 0);
  assert.equal(state.processExit, null); assert.equal(state.closed, false);
  return state;
};
function automatic(response) {
  const snapshot = response.report.inspection;
  assert.equal(snapshot.mode, 'automated-synthetic-test');
  assert.equal(snapshot.operatorObservation, 'NOT_APPLICABLE');
  assert.equal(snapshot.manualPass, false);
  assert.equal(snapshot.state, 'FINISHED');
  assert.equal(snapshot.artifactSet, 'COMPLETE');
  assert.equal(response.exitCode, snapshot.exitCode);
  assert.deepEqual(response.output, snapshot);
  assert.equal(snapshot.network.realNetworkAttempts, 0);
  assert.equal(snapshot.network.earlyFakeHttpRequests, 0);
  assert.equal(snapshot.network.allFakeSocketsDestroyed, true);
  assert.equal(response.report.afterSettlingHttpDelta, 0);
  assert.equal(response.report.replayHttpDelta, 0);
  assert.equal(snapshot.directoryLease.opened, true);
  assert.equal(snapshot.directoryLease.closed, true);
  assert.deepEqual(snapshot.directoryLease.processExit, { code: 0, signal: null });
  assert.equal(snapshot.directoryLease.failureCode, null);
  const artifacts = response.report.artifacts;
  assert.equal(artifacts.finalRecordAbsent, true);
  assert.equal(artifacts.candidateRecordPresent, true);
  assert.equal(artifacts.candidateRecordHashMatches, true);
  assert.equal(artifacts.runtimeExitMatches, true);
  assert.deepEqual(artifacts.names, ['launch-ready.json', 'public-synthetic-card.json', 'candidate-public-output.json',
    'source-version.json', 'candidate-runtime-exit.txt', 'candidate-run-result.json',
    ...(response.report.disk.created ? [snapshot.reference] : [])].sort());
  const candidate = artifacts.candidate;
  assert.equal(candidate.state, 'AWAITING_DIRECTORY_LEASE_EXIT');
  assert.equal(candidate.artifactSet, 'CANDIDATE_AWAITING_LEASE_EXIT');
  assert.equal(candidate.exitCode, null);
  assert.equal(candidate.runtimeExpectationMet, false);
  assert.equal(candidate.candidateExitCode, snapshot.exitCode);
  assert.equal(candidate.candidateRuntimeExpectationMet, snapshot.runtimeExpectationMet);
  assert.equal(candidate.manualPass, false);
  assert.equal(candidate.directoryLease.closed, false);
  assert.deepEqual(candidate.runtime, snapshot.runtime);
  assertPublicSafe(response.report);
  return snapshot;
}
function noHttp(response) {
  const snapshot = automatic(response);
  assert.equal(snapshot.network.fakeHttpRequests, 0);
  assert.notEqual(snapshot.runtime.exitCode, 0);
  assert.equal(response.report.disk.candidateSeal, false);
  return snapshot;
}

describe('manual synthetic adapters are code-only opaque capabilities', { concurrency: false }, () => {
  test('manual seed factory is opaque and interactive without starting capture', async () => {
    const adapter = createWindowsManualSyntheticInputAdapter({ seedBytes: await manualSeedBytes() });
    untouched(adapter); assert.equal(windowsPrivateInputIsInteractive(adapter), true);
    const bytes = new Uint8Array(await manualSeedBytes());
    const copied = createWindowsManualSyntheticInputAdapter({ seedBytes: bytes });
    bytes.fill(0); untouched(copied);
    assertPublicSafe(inspectWindowsPrivateInputAdapter(copied));
  });
  test('manual factory refuses action approval config transport callback and path injection', async () => {
    const seedBytes = await manualSeedBytes();
    for (const extra of [{ action: 'approve' }, { approved: true }, { decision: 'approve' }, { config: {} },
      { inputBytes: Buffer.from('{}') }, { expectations: {} }, { helper: 'SYNTHETIC_OTHER.ps1' },
      { outputDir: 'SYNTHETIC_OTHER' }, { module: 'SYNTHETIC_OTHER.mjs' }, { allowLive: true },
      { read() {} }, { request() {} }, { confirmationEvent: {} }, { FACE_READONLY_APPROVED: 'true' }]) {
      assert.throws(() => createWindowsManualSyntheticInputAdapter({ seedBytes, ...extra }), inputError);
    }
  });
  test('manual factory refuses primitive inherited and nonplain option bags', async () => {
    for (const options of [undefined, null, true, 'approve', [], new Date(), Object.create({ seedBytes: await manualSeedBytes() })]) {
      assert.throws(() => createWindowsManualSyntheticInputAdapter(options), inputError);
    }
  });
  test('manual factory refuses getters and Proxy traps without running caller code', async () => {
    let touched = 0;
    const getter = Object.defineProperty({}, 'seedBytes', { get() { touched++; throw new Error('SYNTHETIC_GETTER'); } });
    const proxy = new Proxy({}, { ownKeys() { touched++; throw new Error('SYNTHETIC_PROXY'); }, getPrototypeOf() { touched++; return Object.prototype; } });
    const actionGetter = Object.defineProperty({ seedBytes: await manualSeedBytes() }, 'action', { get() { touched++; return 'approve'; } });
    for (const options of [getter, proxy, actionGetter]) assert.throws(() => createWindowsManualSyntheticInputAdapter(options), inputError);
    assert.equal(touched, 0);
  });
  test('manual factory requires bounded actual byte arrays and rejects other views and proxied bytes', () => {
    for (const seedBytes of ['{}', {}, null, new DataView(new ArrayBuffer(4)), new Uint16Array(4), new Proxy(new Uint8Array(2), {})]) {
      assert.throws(() => createWindowsManualSyntheticInputAdapter({ seedBytes }), inputError);
    }
    assert.throws(() => createWindowsManualSyntheticInputAdapter({ seedBytes: Buffer.alloc(49153, 0x20) }), error => {
      assert.equal(error.code, 'WINDOWS_INPUT_SIZE'); return inputError(error);
    });
  });
  test('copied and fabricated manual handles cannot inspect or mint private input ports', async () => {
    const adapter = createWindowsManualSyntheticInputAdapter({ seedBytes: await manualSeedBytes() });
    for (const forged of [{}, structuredClone(adapter), null, true]) {
      assert.throws(() => inspectWindowsPrivateInputAdapter(forged), inputError);
      assert.throws(() => createWindowsPrivateInputPorts({ adapter: forged }), inputError);
    }
    untouched(adapter);
  });
  test('manual adapter can be claimed only once and closed without opening a form', async () => {
    const adapter = createWindowsManualSyntheticInputAdapter({ seedBytes: await manualSeedBytes() });
    createWindowsPrivateInputPorts({ adapter });
    assert.throws(() => createWindowsPrivateInputPorts({ adapter }), inputError);
    await closeWindowsPrivateInput(adapter); await closeWindowsPrivateInput(adapter);
    const state = inspectWindowsPrivateInputAdapter(adapter);
    assert.equal(state.claimed, true); assert.equal(state.closed, true);
    assert.equal(state.captureCalls, 0); assert.equal(state.reviewCalls, 0); assert.equal(state.processExit, null);
  });
});

describe('manual run brands and factories cannot install caller capabilities', { concurrency: false }, () => {
  test('manual run is only constructed and reports human observation pending', async () => {
    const response = await runScenario('create-manual');
    assert.equal(response.report.inspection.mode, 'manual-synthetic');
    assert.equal(response.report.inspection.operatorObservation, 'PENDING');
    assert.equal(response.report.inspection.manualPass, false);
    assert.equal(response.report.inspection.state, 'CREATED');
    assert.equal(response.report.inspection.input, null);
    assert.equal(response.report.disk.created, false);
  });
  test('automated run construction declares that no operator observation exists', async () => {
    const response = await runScenario('create-automated');
    assert.equal(response.report.inspection.mode, 'automated-synthetic-test');
    assert.equal(response.report.inspection.operatorObservation, 'NOT_APPLICABLE');
    assert.equal(response.report.inspection.manualPass, false);
    assert.equal(response.report.inspection.state, 'CREATED');
    assert.equal(response.report.inspection.input, null);
    assert.equal(response.report.disk.created, false);
  });
  test('both run factories reject unknown configuration capabilities and destinations', async () => {
    const response = await runScenario('factory-injection');
    assert(response.report.rejections >= 20);
    assert.equal(response.report.touched, 0);
    assert.equal(response.report.disk.created, false);
  });
  test('run factories reject invalid cases action values and directory shapes', async () => {
    const response = await runScenario('factory-values');
    assert(response.report.rejections >= 12);
    assert.equal(response.report.disk.created, false);
  });
  test('directory lease factory rejects UNC ADS and capability injection without helper IO', async () => {
    const response = await runScenario('directory-factory');
    assert.equal(response.report.rejections, 12);
    assert.equal(response.report.touched, 0);
    assert.deepEqual(response.report.initial, { opened: false, closed: false, processExit: null, failureCode: null });
    assert.equal(response.report.disk.created, false);
  });
  test('run brands reject plain cloned foreign and invalid handles before capture', async () => {
    const response = await runScenario('run-brand');
    assert.equal(response.report.inspectionRejections, 4);
    assert.equal(response.report.runRejections, 4);
    assert.equal(response.report.inspection.input, null);
    assert.equal(response.report.disk.created, false);
  });
  test('invalid automated run options cannot consume a handle or invoke caller code', async () => {
    const response = await runScenario('run-options');
    assert.equal(response.report.rejections, 9);
    assert.equal(response.report.touched, 0);
    assert.equal(response.report.inspection.state, 'CREATED');
    assert.equal(response.report.inspection.input, null);
    assert.equal(response.report.inspection.network, null);
    assert.equal(response.report.disk.created, false);
  });
});

describe('independent process guard blocks before network side effects', { concurrency: false }, () => {
  for (const category of ['net', 'dns', 'udp', 'tls-https']) test(`${category} primitives deny with inert receivers and numeric test addresses`, async () => {
    const response = await runScenario(`guard-${category}`);
    assert(response.report.blockedCalls >= 2);
    assert.equal(response.report.touched, 0);
    assert.equal(response.report.guard.realNetworkAttempts, response.report.blockedCalls);
    assert.equal(response.report.guard.fakeHttpRequests, 0);
    assert.equal(response.report.guard.fakeTlsConnections, 0);
    assert.equal(response.report.guard.tripped, true);
  });
  test('guard brands reject forgery and fake closure retains process-level denial', async () => {
    const response = await runScenario('guard-brand');
    assert.equal(response.report.rejections, 5);
    assert.equal(response.report.guard.realNetworkAttempts, 0);
    const lifecycle = await runScenario('guard-lifecycle');
    assert.equal(lifecycle.report.absentGuardRejected, true);
    assert.equal(lifecycle.report.installed, true);
    assert.equal(lifecycle.report.closedReady, false);
    assert.equal(lifecycle.report.noRestoreCapability, true);
    assert.equal(lifecycle.report.postCloseDenied, true);
    assert.equal(lifecycle.report.guard.fakeHttpRequests, 0);
  });
});

describe('only hidden automated fixtures execute during automatic validation', { concurrency: false }, () => {
  for (const action of AUTOMATED_ACTIONS) test(`hidden ${action} records synthetic observations and never a manual pass`, async () => {
    const response = await runScenario('automated', [action]);
    const approved = ['approve', 'double-approve'].includes(action);
    const snapshot = approved ? automatic(response) : noHttp(response);
    assert.equal(snapshot.input.captureCalls, 1);
    assert.equal(snapshot.input.reviewCalls, action.startsWith('capture-') ? 0 : 1);
    assert.equal(snapshot.input.closed, true);
    assert.equal(response.report.replayRejected, true);
    if (approved) {
      assert.equal(snapshot.runtime.exitCode, 0);
      assert.equal(snapshot.network.fakeHttpRequests, 36);
      assert.equal(snapshot.runtime.evidenceStatus, 'COMPLETE');
      assert.equal(snapshot.input.processExit, 0);
      assert.equal(snapshot.evidence.closed, true);
      assert.equal(snapshot.evidence.sealed, true);
      assert.equal(response.report.disk.candidateSeal, true);
      assert.equal(response.report.disk.manifestHashesValid, true);
      assert.equal(response.report.disk.privateAcl, true);
      assert.equal(response.report.disk.regularSingleLinkFiles, true);
    }
    if (['unchecked-approve', 'check-uncheck'].includes(action)) {
      const caseId = action === 'unchecked-approve' ? 'MC05_UNCHECKED' : 'MC06_REVOKED';
      const ending = action === 'unchecked-approve' ? 'reject' : 'review-cancel';
      const terminated = noHttp(await runScenario('safe-review-end', [caseId, ending]));
      assert.equal(terminated.runtimeExpectationMet, true);
      assert.equal(terminated.manualPass, false);
      assert.equal(terminated.operatorObservation, 'NOT_APPLICABLE');
    }
  });
  test('an approval case label cannot select an automatic approval action', async () => {
    const response = await runScenario('automated-default');
    const snapshot = noHttp(response);
    assert.equal(snapshot.caseId, 'MC01_APPROVE');
    assert.equal(snapshot.runtime.code, 'LOCAL_APPROVAL_DENIED');
    assert.equal(snapshot.runtimeExpectationMet, false);
    assert.equal(snapshot.input.captureCalls, 1);
    assert.equal(snapshot.input.reviewCalls, 1);
  });
  test('pre-cancellation consumes an automated run without capture native evidence or HTTP', async () => {
    const response = await runScenario('pre-cancel');
    const snapshot = noHttp(response);
    assert.equal(snapshot.input.captureCalls, 0);
    assert.equal(snapshot.input.reviewCalls, 0);
    assert.equal(response.report.disk.created, false);
    assert.equal(response.report.replayRejected, true);
  });
  test('concurrent calls on one automated handle cannot duplicate capture or HTTP', async () => {
    const response = await runScenario('concurrent');
    const snapshot = automatic(response);
    assert.equal(response.report.successfulRuns, 1);
    assert.equal(response.report.rejectedRuns, 1);
    assert.equal(snapshot.input.captureCalls, 1);
    assert.equal(snapshot.input.reviewCalls, 1);
    assert.equal(snapshot.network.fakeHttpRequests, 36);
  });
  test('a local junction ancestor is rejected while its synthetic local target remains untouched', async () => {
    const response = await runScenario('directory-junction');
    const snapshot = response.report.inspection;
    assert.equal(response.exitCode, 5);
    assert.equal(response.output.artifactSet, 'INCOMPLETE');
    assert.equal(snapshot.runtimeExpectationMet, false);
    assert.equal(snapshot.manualPass, false);
    assert.equal(snapshot.input, null);
    assert.equal(snapshot.runtime.observed, false);
    assert.equal(snapshot.network.realNetworkAttempts, 0);
    assert.equal(snapshot.network.fakeHttpRequests, 0);
    assert.match(snapshot.directoryLease.failureCode, /^MANUAL_DIRECTORY_/);
    assert.equal(response.report.junctionIsSymbolicLink, true);
    assert.equal(response.report.targetPreserved, true);
    assert.equal(response.report.rejectedBaseAbsent, true);
  });
  test('directory helper startup failure cannot capture input or create a passing artifact set', async () => {
    const response = await runScenario('directory-helper-failure');
    const snapshot = response.report.inspection;
    assert.equal(response.report.helperFailures, 1);
    assert.equal(response.exitCode, 5);
    assert.equal(snapshot.artifactSet, 'INCOMPLETE');
    assert.equal(snapshot.runtimeExpectationMet, false);
    assert.equal(snapshot.manualPass, false);
    assert.equal(snapshot.input, null);
    assert.equal(snapshot.runtime.observed, false);
    assert.equal(snapshot.network.fakeHttpRequests, 0);
    assert.equal(snapshot.network.realNetworkAttempts, 0);
    assert.equal(response.report.artifacts.candidateRecordPresent, false);
    assert.equal(snapshot.candidateRecordSha256, undefined);
    assert.equal(response.report.disk.created, false);
  });
  test('candidate record write failure overrides a successful runtime before outer process completion', async () => {
    const response = await runScenario('candidate-write-failure');
    const snapshot = response.report.inspection;
    assert.equal(response.report.candidateWriteFailures, 1);
    assert.equal(response.exitCode, 5);
    assert.equal(response.output.exitCode, 5);
    assert.equal(response.output.artifactSet, 'INCOMPLETE');
    assert.equal(snapshot.code, 'MANUAL_SYNTHETIC_EVIDENCE_WRITE');
    assert.equal(snapshot.runtime.exitCode, 0);
    assert.equal(snapshot.runtime.mainExitCode, 0);
    assert.equal(snapshot.network.fakeHttpRequests, 36);
    assert.equal(snapshot.runtimeExpectationMet, false);
    assert.equal(snapshot.manualPass, false);
    assert.equal(snapshot.publicOutput.error.code, 'MANUAL_SYNTHETIC_EVIDENCE_WRITE');
    assert.equal(snapshot.directoryLease.closed, true);
    assert.deepEqual(snapshot.directoryLease.processExit, { code: 0, signal: null });
    assert.equal(response.report.artifacts.candidateRecordPresent, false);
    assert.equal(snapshot.candidateRecordSha256, undefined);
    assert.equal(response.report.artifacts.finalRecordAbsent, true);
    assert.equal(response.report.artifacts.candidatePublicOutput.outcome, 'controlled-readonly-completed');
    assert.equal(response.report.disk.candidateSeal, true);
  });
  test('replacement of the guarded fake before running blocks capture and all HTTP', async () => {
    const response = await runScenario('replace-fake');
    assert.equal(response.report.mode, 'automated-synthetic-test');
    assert.equal(response.report.operatorObservation, 'NOT_APPLICABLE');
    assert.equal(response.report.manualPass, false);
    assert.equal(response.report.touched, 0);
    assert.equal(response.report.input.captureCalls, 0);
    assert.equal(response.report.guard.guardIntegrityFailures > 0, true);
    assert.equal(response.report.guard.fakeHttpRequests, 0);
    assert.equal(response.report.runtime.code, 'LIVE_EXECUTION_LOCKED');
  });
  test('a missing guarded fake blocks capture before any hidden form is created', async () => {
    const response = await runScenario('missing-fake');
    assert.equal(response.report.mode, 'automated-synthetic-test');
    assert.equal(response.report.operatorObservation, 'NOT_APPLICABLE');
    assert.equal(response.report.manualPass, false);
    assert.equal(response.report.input.captureCalls, 0);
    assert.equal(response.report.guard.fakeHttpsCalls, 0);
    assert.equal(response.report.guard.fakeHttpRequests, 0);
    assert.equal(response.report.runtime.code, 'LIVE_EXECUTION_LOCKED');
  });
  test('absence of the independent guard cannot reach capture or transport', async () => {
    const response = await runScenario('missing-guard');
    assert.equal(response.report.mode, 'automated-synthetic-test');
    assert.equal(response.report.operatorObservation, 'NOT_APPLICABLE');
    assert.equal(response.report.manualPass, false);
    assert.equal(response.report.guard.installed, false);
    assert.equal(response.report.input.captureCalls, 0);
    assert.equal(response.report.guard.realNetworkAttempts, 0);
    assert.equal(response.report.guard.fakeHttpRequests, 0);
    assert.equal(response.report.runtime.code, 'LIVE_EXECUTION_LOCKED');
    assert.equal(response.report.disk.created, false);
  });
  test('fixed wrong pin fixture cannot send a first HTTP request', async () => {
    const response = await runScenario('wrong-pin');
    assert.equal(response.report.mode, 'automated-synthetic-test');
    assert.equal(response.report.operatorObservation, 'NOT_APPLICABLE');
    assert.equal(response.report.manualPass, false);
    assert.notEqual(response.report.runtime.exitCode, 0);
    assert.equal(response.report.runtime.code, 'SESSION_PIN_MISMATCH');
    assert.equal(response.report.guard.realNetworkAttempts, 0);
    assert.equal(response.report.guard.fakeHttpRequests, 0);
    assert.equal(response.report.guard.earlyFakeHttpRequests, 0);
    assert.equal(response.report.guard.allFakeSocketsDestroyed, true);
    assert.equal(response.report.input.closed, true);
    assert.equal(response.report.disk.candidateSeal, false);
  });
});

describe('launchers reject automatic approval and real-connection options', { concurrency: false }, () => {
  // No rejection probe supplies a valid manual case. Even a parser regression
  // therefore cannot route these automatic tests into a visible manual form.
  const rejectedArguments = [
    ['unknown flag', ['--unknown=SYNTHETIC']],
    ['automatic approval', ['--approve', '--action=approve', '--approved=true']],
    ['real connection', ['--origin=https://192.0.2.1', '--username=SYNTHETIC', '--password=SYNTHETIC']],
    ['caller files', ['--input=SYNTHETIC.json', '--config=SYNTHETIC.json', '--helper=SYNTHETIC.ps1']],
    ['transport injection', ['--transport=SYNTHETIC.mjs', '--adapter=SYNTHETIC.mjs', '--allow-live']],
    ['invalid case', ['--case=MC99_NOT_A_CASE']],
  ];
  for (const [label, args] of rejectedArguments) test(`${label} is rejected without constructing an input form`, async () => {
    const response = await runLauncher(args);
    assert.equal(response.exitCode, 5);
    const output = JSON.parse(response.stdout);
    assert.equal(output.code, 'MANUAL_SYNTHETIC_ARGUMENTS');
    assert.equal(output.operatorObservation, 'PENDING');
    assert.equal(output.manualPass, false);
    assert.equal(response.stderr, 'MANUAL_SYNTHETIC_ARGUMENTS\n');
    assertPublicSafe({ stdout: response.stdout, stderr: response.stderr, reports: response.reports });
    assert.equal(response.stdout.includes('"captureCalls":1'), false);
    assert.equal(response.stdout.includes('"manualPass":true'), false);
    const guard = response.reports.find(row => row.kind === 'synthetic-network-guard');
    assert(guard); assert.equal(guard.guard.attempts, 0);
  });
  test('production CLI remains locked despite approval and interactive environment flags', async () => {
    const response = await runPublicProcess({ executable: productionPath, args: [], input: Buffer.from(JSON.stringify(sessionInput())),
      env: { FACE_READONLY_APPROVED: 'true', FACE_READONLY_INTERACTIVE: 'true', FACE_READONLY_WINDOWS_INTERACTIVE: 'true',
        FACE_READONLY_WINDOWS_INPUT: 'true', FACE_READONLY_ALLOW_LIVE: 'true', FACE_READONLY_MANUAL_SYNTHETIC: 'true' } });
    assert.equal(response.exitCode, 5);
    const output = JSON.parse(response.stdout);
    assert.equal(output.error.code, 'LIVE_EXECUTION_LOCKED');
    assert.equal(output.deleteAllowed, false);
    assert.equal(output.siteVerification, 'NOT_EXECUTED');
    assert.equal(response.stderr, 'LIVE_EXECUTION_LOCKED\n');
    const report = response.reports.find(row => row.kind === 'synthetic-network-guard');
    assert(report); assert.equal(report.guard.attempts, 0);
    for (const file of ['public-stdout.txt', 'public-stderr.txt', 'public-exit.txt', 'public-ipc.json']) {
      assert.equal(fs.statSync(path.join(response.directory, file)).isFile(), true);
    }
  });
});
