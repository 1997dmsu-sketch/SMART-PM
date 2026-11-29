import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';
import { types } from 'node:util';
import { addAbortListener } from 'node:events';
import {
  createReferencedWindowsManualSyntheticInputAdapter, createReferencedSyntheticWindowsInteractiveInputAdapter,
  inspectWindowsPrivateInputAdapter, closeWindowsPrivateInput,
} from '../../admin-web/lib/face-readonly-windows-input.mjs';
import {
  createWindowsPrivateInputPorts, createWindowsEvidenceReceiver, createOfflineLocalBootstrap,
  runLocalBootstrap, inspectWindowsEvidenceReceiver,
} from '../../admin-web/lib/face-readonly-local-bootstrap.mjs';
import { sessionInput, sessionExpectations, SESSION_MODEL } from '../../admin-web/tests/fixtures/face-readonly-session-synthetic.mjs';
import {
  installManualNetworkGuard, installGuardedFakeTransport, manualNetworkGuardInstalled,
  manualNetworkFailureSignal, inspectManualNetworkGuard, closeGuardedFakeTransport,
} from './manual-network-guard.mjs';
import {
  createLocalManualDirectoryLease, openLocalManualDirectory, closeLocalManualDirectory,
  inspectLocalManualDirectory, localManualDirectoryFailureSignal,
} from './manual-local-directory.mjs';

export const MANUAL_SYNTHETIC_CASE_IDS = Object.freeze([
  'MC01_APPROVE', 'MC02_REJECT', 'MC03_INPUT_CANCEL', 'MC04_REVIEW_CANCEL',
  'MC05_UNCHECKED', 'MC06_REVOKED', 'MC07_REVIEW_TIMEOUT', 'MC08_INPUT_TIMEOUT',
]);
const actions = new Set(['approve', 'reject', 'unchecked-approve', 'check-uncheck', 'review-cancel',
  'review-close', 'review-none', 'capture-cancel', 'capture-close', 'double-approve']);
const runs = new WeakMap();
const aborted = Object.getOwnPropertyDescriptor(AbortSignal.prototype, 'aborted').get;
const sourceFiles = Object.freeze([
  './manual-synthetic.mjs', './manual-synthetic-core.mjs', './manual-network-guard.mjs', './manual-local-directory.mjs',
  './Invoke-ManualLocalDirectory.ps1', './ManualLocalDirectory.cs',
  '../../admin-web/lib/face-readonly-windows-input.mjs',
  '../hikvision-readonly-interactive/Invoke-WindowsReadonlyInteractive.ps1',
  '../hikvision-readonly-interactive/WindowsReadonlyInteractive.cs',
]);
const fault = code => Object.assign(new Error('Manual synthetic operation stopped.'), { code });
function fields(value, allowed, required = []) {
  if (!value || typeof value !== 'object' || types.isProxy(value) || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw fault('MANUAL_SYNTHETIC_OPTIONS');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(descriptors).some(key => typeof key !== 'string' || !allowed.includes(key)
    || !Object.hasOwn(descriptors[key], 'value')) || required.some(key => !Object.hasOwn(descriptors, key))) throw fault('MANUAL_SYNTHETIC_OPTIONS');
  return Object.fromEntries(Object.entries(descriptors).map(([key, descriptor]) => [key, descriptor.value]));
}
function directory(value) {
  if (typeof value !== 'string' || value !== value.trim() || value.length < 4 || value.length > 155
    || !/^[A-Za-z]:[\\/]/.test(value) || /[\x00-\x1f<>"|?*]/.test(value) || value.slice(2).includes(':')) throw fault('MANUAL_SYNTHETIC_OPTIONS');
  const parts = value.slice(3).split(/[\\/]/);
  if (parts.some(part => !part || part === '.' || part === '..' || /[. ]$/.test(part)
    || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part))) throw fault('MANUAL_SYNTHETIC_OPTIONS');
  return path.win32.resolve(value);
}
function stateFor(handle) {
  const state = runs.get(handle);
  if (!state) throw fault('MANUAL_SYNTHETIC_HANDLE');
  return state;
}
function create(options, automatic) {
  const data = fields(options, automatic ? ['caseId', 'baseDirectory', 'action'] : ['caseId', 'baseDirectory'], ['caseId', 'baseDirectory']);
  if (!MANUAL_SYNTHETIC_CASE_IDS.includes(data.caseId) || automatic && data.action !== undefined && !actions.has(data.action)) throw fault('MANUAL_SYNTHETIC_OPTIONS');
  const handle = Object.freeze(Object.create(null));
  runs.set(handle, { caseId: data.caseId, baseDirectory: directory(data.baseDirectory),
    mode: automatic ? 'automated-synthetic-test' : 'manual-synthetic', automatic,
    // caseId is a label and expectation only. It never selects a native action.
    action: automatic ? data.action ?? 'reject' : undefined,
    reference: `MANUAL_SYNTHETIC_${randomUUID().replaceAll('-', '')}`, state: 'CREATED',
    used: false, result: null, adapter: null, receiver: null, guard: null, directoryLease: null });
  return handle;
}
export function createManualSyntheticRun(options) { return create(options, false); }
// This factory is intentionally code-only. The executable cannot select it.
export function createAutomatedManualSyntheticTestRun(options) { return create(options, true); }

// Exactly thirteen fixed public synthetic fields. This deliberately does not
// import the interactive fixture, whose evidence fixture reads a root env var.
export async function createPublicManualSyntheticCard() {
  const input = sessionInput(), expected = await sessionExpectations();
  return Object.freeze({ origin: input.config.origin, username: input.config.username, password: input.config.password,
    certificateBase64: input.config.certificateBase64, expectedModel: SESSION_MODEL, planTemplateNo: '1',
    expectedSpkiPin: expected.expectedSpkiPin, expectedSerialNumber: expected.expectedSerialNumber,
    expectedPlanFingerprint: expected.expectedPlanFingerprint, expectedCount: String(expected.expectedCount),
    targetEmployeeNo: expected.targetEmployeeNo, targetFDID: expected.targetFDID, developmentTls: String(input.config.developmentTls) });
}
function provenance() {
  return { schemaVersion: 1, sourceBaseline: '1480e1d709a29193a7b1f156e9eac1101d116dcb', artifactCodeVersion: 'manual-synthetic-v2-input-events',
    sha256: Object.fromEntries(sourceFiles.map(relative => [relative, createHash('sha256')
      .update(fs.readFileSync(fileURLToPath(new URL(relative, import.meta.url)))).digest('hex')])) };
}
function evidenceSnapshot(state) {
  if (!state.receiver) return null;
  const value = inspectWindowsEvidenceReceiver(state.receiver);
  return { reference: state.reference, opened: value.opened, ready: value.ready, sealed: value.sealed,
    closed: value.closed, incomplete: value.incomplete, phases: value.phases, native: value.native };
}
function expectedRuntime(state, runtime, network, input) {
  if (!runtime.observed || network.realNetworkAttempts !== 0 || network.guardIntegrityFailures !== 0) return false;
  if (state.caseId === 'MC01_APPROVE') return runtime.exitCode === 0 && runtime.mainExitCode === 0
    && runtime.evidenceStatus === 'COMPLETE' && input?.closed === true && input.processExit === 0
    && network.fakeHttpRequests === 36 && network.earlyFakeHttpRequests === 0;
  if (runtime.exitCode === 0 || network.fakeHttpRequests !== 0) return false;
  if (state.caseId === 'MC02_REJECT') return input?.reviewCalls === 1 && input.reviewed === true && runtime.code === 'LOCAL_APPROVAL_DENIED';
  if (state.caseId === 'MC03_INPUT_CANCEL') return input?.captureCalls === 1 && input.captured === false && runtime.code === 'WINDOWS_INPUT_CANCELLED';
  if (state.caseId === 'MC04_REVIEW_CANCEL') return input?.reviewCalls === 1 && input.reviewed === true && runtime.code === 'COMMAND_CANCELLED';
  if (state.caseId === 'MC08_INPUT_TIMEOUT') return input?.captureCalls === 1 && input.captured === false
    && runtime.code === 'WINDOWS_INPUT_TIMEOUT';
  // MC05/06 only establish no authorization at runtime. The unchecked and
  // revoked-control observations can only be supplied by the human separately.
  return input?.reviewCalls === 1 && ['WINDOWS_INPUT_NO_DECISION', 'WINDOWS_INPUT_TIMEOUT', 'LOCAL_APPROVAL_TIMEOUT', 'LOCAL_APPROVAL_EXPIRED',
    ...(['MC05_UNCHECKED', 'MC06_REVOKED'].includes(state.caseId) ? ['LOCAL_APPROVAL_DENIED', 'COMMAND_CANCELLED'] : [])].includes(runtime.code);
}
function snapshot(state) {
  if (state.result) return structuredClone(state.result);
  return { schemaVersion: 1, kind: 'manual-synthetic-run', state: state.state, mode: state.mode,
    caseId: state.caseId, reference: state.reference, operatorObservation: state.automatic ? 'NOT_APPLICABLE' : 'PENDING',
    manualPass: false, runtimeExpectationMet: false,
    input: state.adapter ? inspectWindowsPrivateInputAdapter(state.adapter) : null,
    evidence: evidenceSnapshot(state), network: state.guard ? inspectManualNetworkGuard(state.guard) : null,
    directoryLease: state.directoryLease ? inspectLocalManualDirectory(state.directoryLease) : null };
}
export function inspectManualSynthetic(handle) { return snapshot(stateFor(handle)); }
function writeCandidate(state, name, value) {
  const lease = state.directoryLease ? inspectLocalManualDirectory(state.directoryLease) : null;
  if (!lease?.opened || lease.closed || lease.failureCode) throw fault('MANUAL_SYNTHETIC_DIRECTORY');
  fs.writeFileSync(path.join(state.baseDirectory, name), typeof value === 'string' ? value : `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
}
function stoppedOutput(code) {
  return { protocolVersion: 1, mode: 'readonly', execution: 'manual-synthetic', operation: 'list',
    outcome: 'stopped', siteVerification: 'NOT_EXECUTED', deleteAllowed: false, error: { code } };
}
function validateSignal(signal) {
  if (signal === undefined) return;
  try { if (!signal || typeof signal !== 'object' || types.isProxy(signal)) throw fault('MANUAL_SYNTHETIC_OPTIONS'); Reflect.apply(aborted, signal, []); }
  catch { throw fault('MANUAL_SYNTHETIC_OPTIONS'); }
}
export async function runManualSynthetic(handle, options = {}) {
  const state = stateFor(handle);
  if (state.used) throw fault('MANUAL_SYNTHETIC_USED');
  const { signal } = fields(options, ['signal']); validateSignal(signal);
  state.used = true; state.state = 'RUNNING';
  const controller = new AbortController();
  const subscriptions = [];
  let bootResult, output, leaseOpened = false, card, sourceVersion, outerCode, directorySubscription;
  try {
    // No transport, callback, helper, configuration or action comes from the
    // caller. Install denial first, then only the fixed fabricated responses.
    state.guard = installManualNetworkGuard();
    installGuardedFakeTransport(state.guard);
    subscriptions.push(addAbortListener(manualNetworkFailureSignal(state.guard), () => controller.abort()));
    if (signal) subscriptions.push(addAbortListener(signal, () => controller.abort()));
    if (signal && Reflect.apply(aborted, signal, [])) controller.abort();
    sourceVersion = provenance();
    card = await createPublicManualSyntheticCard();
    // A fixed native helper verifies a local fixed NTFS drive and holds every
    // non-reparse ancestor before atomically creating the private new base.
    // No Node filesystem access to this supplied path precedes that lease.
    state.directoryLease = createLocalManualDirectoryLease({ baseDirectory: state.baseDirectory });
    directorySubscription = addAbortListener(localManualDirectoryFailureSignal(state.directoryLease), () => controller.abort());
    await openLocalManualDirectory(state.directoryLease); leaseOpened = true;
    const bytes = Buffer.from(JSON.stringify(card));
    try {
      state.adapter = state.automatic ? createReferencedSyntheticWindowsInteractiveInputAdapter({ seedBytes: bytes, reference: state.reference, action: state.action })
        : createReferencedWindowsManualSyntheticInputAdapter({ seedBytes: bytes, reference: state.reference });
    } finally { bytes.fill(0); }
    const ports = createWindowsPrivateInputPorts({ adapter: state.adapter });
    state.receiver = createWindowsEvidenceReceiver({ baseDirectory: state.baseDirectory, reference: state.reference });
    const bootstrap = createOfflineLocalBootstrap({ ...ports, evidenceReceiver: state.receiver,
      isTransportInstalled: () => manualNetworkGuardInstalled(state.guard) });
    // Both this boundary and bootstrap verify transport before capture. The
    // bootstrap opens native evidence after capture and before showing review.
    if (!manualNetworkGuardInstalled(state.guard)) throw fault('MANUAL_SYNTHETIC_GUARD');
    writeCandidate(state, 'launch-ready.json', { schemaVersion: 1, kind: 'manual-synthetic-launch-ready',
      mode: state.mode, caseId: state.caseId, reference: state.reference, phase: 'GUARDED_INPUT_STARTING',
      operatorObservation: state.automatic ? 'NOT_APPLICABLE' : 'PENDING', manualPass: false,
      realNetworkAttempts: 0, fakeHttpRequests: 0 });
    bootResult = await runLocalBootstrap(bootstrap, { signal: controller.signal });
    output = bootResult.output;
    if (!manualNetworkGuardInstalled(state.guard)) outerCode = 'MANUAL_SYNTHETIC_NETWORK_BLOCKED';
  } catch {
    // Native errors, paths, arguments, input, IPC and rejection reasons never
    // become log text. An unobserved bootstrap can never yield zero.
    outerCode = 'MANUAL_SYNTHETIC_RUN_FAILED';
  } finally {
    controller.abort();
    // An observed bootstrap has already awaited the adapter's bounded close.
    // Its rejected close Promise is part of a cancellation/timeout result and
    // must not be relabelled as an unrelated outer launcher failure.
    if (state.adapter && !bootResult) { try { await closeWindowsPrivateInput(state.adapter); } catch { outerCode ??= 'MANUAL_SYNTHETIC_INPUT_CLOSE'; } }
    for (const subscription of subscriptions) { try { subscription[Symbol.dispose](); } catch { outerCode ??= 'MANUAL_SYNTHETIC_RUN_FAILED'; } }
    if (state.guard) { try { closeGuardedFakeTransport(state.guard); } catch { outerCode ??= 'MANUAL_SYNTHETIC_GUARD_CLOSE'; } }
  }
  const network = state.guard ? inspectManualNetworkGuard(state.guard) : null;
  const input = state.adapter ? inspectWindowsPrivateInputAdapter(state.adapter) : null;
  const evidence = evidenceSnapshot(state);
  const observed = Boolean(bootResult && Number.isInteger(bootResult.exitCode) && [0, 2, 4, 5].includes(bootResult.exitCode));
  if (network?.tripped || network && (network.realNetworkAttempts || network.guardIntegrityFailures)) outerCode = 'MANUAL_SYNTHETIC_NETWORK_BLOCKED';
  const runtime = { observed, exitCode: observed ? bootResult.exitCode : null,
    mainExitCode: observed ? bootResult.mainExitCode : null,
    ...(observed && bootResult.code ? { code: bootResult.code } : {}), evidenceStatus: observed ? bootResult.evidence.status : 'UNOBSERVED' };
  const exitCode = outerCode || !observed ? 5 : bootResult.exitCode;
  const candidateExpectationMet = !outerCode && network !== null && expectedRuntime(state, runtime, network, input);
  if (outerCode || !output) output = stoppedOutput(outerCode ?? 'MANUAL_SYNTHETIC_UNOBSERVED');
  state.state = 'FINALIZING';
  state.result = { schemaVersion: 1, kind: 'manual-synthetic-run', state: state.state, mode: state.mode,
    caseId: state.caseId, reference: state.reference, exitCode: null, ...(outerCode ? { code: outerCode } : bootResult?.code ? { code: bootResult.code } : {}),
    runtimeExpectationMet: false,
    operatorObservation: state.automatic ? 'NOT_APPLICABLE' : 'PENDING', manualPass: false,
    humanConfirmationRequired: !state.automatic, artifactSet: 'INCOMPLETE', runtime, network, input, evidence,
    publicOutput: output, directoryLease: state.directoryLease ? inspectLocalManualDirectory(state.directoryLease) : null,
    sourceVersion: sourceVersion ?? { sourceBaseline: '1480e1d709a29193a7b1f156e9eac1101d116dcb', artifactCodeVersion: 'manual-synthetic-v2-input-events' } };
  let candidatesWritten = false;
  if (leaseOpened) {
    try {
      // This is explicitly a PUBLIC fabricated card, the sole artifact allowed
      // to contain fixed synthetic credential/certificate fields.
      writeCandidate(state, 'public-synthetic-card.json', card);
      writeCandidate(state, 'candidate-public-output.json', output);
      writeCandidate(state, 'source-version.json', state.result.sourceVersion);
      // This file records only an observed bootstrap code, never the outer
      // process exit. A missing observation remains explicitly null.
      writeCandidate(state, 'candidate-runtime-exit.txt', `${runtime.exitCode === null ? 'UNOBSERVED' : runtime.exitCode}\n`);
      const candidate = { ...state.result, state: 'AWAITING_DIRECTORY_LEASE_EXIT',
        artifactSet: 'CANDIDATE_AWAITING_LEASE_EXIT', exitCode: null, runtimeExpectationMet: false,
        candidateExitCode: exitCode, candidateRuntimeExpectationMet: candidateExpectationMet };
      const candidateText = `${JSON.stringify(candidate, null, 2)}\n`;
      writeCandidate(state, 'candidate-run-result.json', candidateText);
      state.result.candidateRecordSha256 = createHash('sha256').update(candidateText).digest('hex');
      candidatesWritten = true;
    } catch {
      state.result.exitCode = 5; state.result.code = 'MANUAL_SYNTHETIC_EVIDENCE_WRITE'; state.result.runtimeExpectationMet = false;
      state.result.publicOutput = stoppedOutput(state.result.code);
    }
  }
  let leaseClosed = false;
  if (state.directoryLease) {
    try { await closeLocalManualDirectory(state.directoryLease); leaseClosed = true; }
    catch {
      state.result.exitCode = 5; state.result.code = 'MANUAL_SYNTHETIC_DIRECTORY_CLOSE'; state.result.runtimeExpectationMet = false;
      state.result.publicOutput = stoppedOutput(state.result.code);
    }
    state.result.directoryLease = inspectLocalManualDirectory(state.directoryLease);
  }
  // After the lease closes, never read, write, rename, or reopen the case path.
  // Only this in-memory envelope plus the parent's observed process exit may
  // establish final completion; every on-disk result remains a candidate.
  if (candidatesWritten && leaseClosed) {
    state.result.artifactSet = 'COMPLETE'; state.result.exitCode = exitCode; state.result.runtimeExpectationMet = candidateExpectationMet;
  }
  else {
    state.result.exitCode = 5; state.result.runtimeExpectationMet = false;
    state.result.code ??= 'MANUAL_SYNTHETIC_ARTIFACTS_INCOMPLETE';
    state.result.publicOutput = stoppedOutput(state.result.code);
  }
  if (directorySubscription) { try { directorySubscription[Symbol.dispose](); } catch {
    state.result.exitCode = 5; state.result.code = 'MANUAL_SYNTHETIC_DIRECTORY_CLOSE'; state.result.runtimeExpectationMet = false;
    state.result.artifactSet = 'INCOMPLETE'; state.result.publicOutput = stoppedOutput(state.result.code);
  } }
  state.state = 'FINISHED'; state.result.state = state.state;
  return snapshot(state);
}
