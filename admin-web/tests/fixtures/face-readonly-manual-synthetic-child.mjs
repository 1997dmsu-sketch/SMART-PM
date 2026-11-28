import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import https from 'node:https';
import dns from 'node:dns';
import dgram from 'node:dgram';
import { createHash } from 'node:crypto';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import {
  createManualSyntheticRun, createAutomatedManualSyntheticTestRun, runManualSynthetic,
  inspectManualSynthetic, createPublicManualSyntheticCard,
} from '../../../tools/hikvision-readonly-manual/manual-synthetic-core.mjs';
import * as guardApi from '../../../tools/hikvision-readonly-manual/manual-network-guard.mjs';
import {
  createLocalManualDirectoryLease, inspectLocalManualDirectory,
} from '../../../tools/hikvision-readonly-manual/manual-local-directory.mjs';
import {
  createSyntheticWindowsInteractiveInputAdapter, inspectWindowsPrivateInputAdapter,
} from '../../lib/face-readonly-windows-input.mjs';
import {
  createWindowsPrivateInputPorts, createWindowsEvidenceReceiver, createOfflineLocalBootstrap,
  runLocalBootstrap,
} from '../../lib/face-readonly-local-bootstrap.mjs';
import { inspectPrivateAcl } from './face-readonly-windows-evidence-synthetic.mjs';
import { guardSnapshot as outerDenySnapshot } from './face-readonly-cli-network-guard.mjs';

const scenario = process.argv[2], baseDirectory = process.argv[3], actionArgument = process.argv[4];
const scenarios = new Set(['create-manual', 'create-automated', 'factory-injection', 'factory-values', 'run-brand', 'run-options', 'directory-factory',
  'guard-net', 'guard-dns', 'guard-udp', 'guard-tls-https', 'guard-brand', 'guard-lifecycle',
  'automated', 'automated-default', 'safe-review-end', 'pre-cancel', 'concurrent', 'replace-fake', 'missing-fake', 'missing-guard', 'wrong-pin',
  'directory-junction', 'directory-helper-failure', 'candidate-write-failure']);
assert(scenarios.has(scenario), 'Only named fixed synthetic scenarios are available');
assert.equal(typeof baseDirectory, 'string');
assert.equal(process.platform, 'win32', 'Native hidden fixture cases require actual Windows');
const {
  installManualNetworkGuard, installGuardedFakeTransport, inspectManualNetworkGuard,
  manualNetworkGuardInstalled, manualNetworkFailureSignal, closeGuardedFakeTransport,
} = guardApi;
const options = { caseId: 'MC01_APPROVE', baseDirectory };
const opaque = handle => {
  assert.equal(Object.isFrozen(handle), true);
  assert.equal(Object.getPrototypeOf(handle), null);
  assert.deepEqual(Reflect.ownKeys(handle), []);
};
const errorCode = expected => error => error?.code === expected;
const optionsError = error => errorCode('MANUAL_SYNTHETIC_OPTIONS')(error);
const blockedError = errorCode('MANUAL_SYNTHETIC_NETWORK_BLOCKED');
// Refuse to invoke an unguarded primitive at all. Numeric documentation IPs
// and inert receivers add a second boundary; a missing wrapper cannot cause
// this verification code to try a real connection or DNS/UDP operation.
function checkedDeny(fn, args, receiver = null) {
  assert.equal(fn.name, 'manualSyntheticDeny');
  return Reflect.apply(fn, receiver, args);
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function disk(reference) {
  const directory = reference ? path.join(baseDirectory, reference) : null;
  const created = Boolean(directory && fs.existsSync(directory));
  const candidateSeal = created && fs.existsSync(path.join(directory, 'candidate-seal.json'));
  const result = { created, candidateSeal };
  if (!candidateSeal) return result;
  const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'candidate-seal.json'), 'utf8'));
  const expectedRoles = ['stdout', 'stderr', 'main-exit'];
  const expectedNames = ['stdout.jsonl', 'stderr.txt', 'main-exit.txt', 'candidate-seal.json'];
  assert.equal(manifest.kind, 'candidate-only');
  assert.equal(manifest.finalResultRequired, true);
  assert.equal(manifest.reference, reference);
  assert.deepEqual(manifest.files.map(row => row.role), expectedRoles);
  assert.deepEqual(fs.readdirSync(directory).sort(), expectedNames.toSorted());
  result.manifestHashesValid = manifest.files.every(row => {
    const bytes = fs.readFileSync(path.join(directory, row.file));
    return bytes.length === row.bytes && digest(bytes) === row.sha256;
  });
  result.regularSingleLinkFiles = expectedNames.every(name => {
    const stat = fs.lstatSync(path.join(directory, name));
    return stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1;
  });
  result.privateAcl = inspectPrivateAcl(directory).rows.every(row => row.ownerCurrent && row.protected && row.allowedExactly && row.ruleCount === 2);
  return result;
}
function artifacts(result) {
  if (!fs.existsSync(baseDirectory)) return { created: false, candidateRecordPresent: false, finalRecordAbsent: true };
  const names = fs.readdirSync(baseDirectory).sort();
  const candidatePath = path.join(baseDirectory, 'candidate-run-result.json');
  const candidateRecordPresent = fs.existsSync(candidatePath);
  const summary = { created: true, names, candidateRecordPresent,
    finalRecordAbsent: !names.some(name => ['run-result.json', 'exit.txt', 'public-output.json'].includes(name)) };
  if (candidateRecordPresent) {
    const bytes = fs.readFileSync(candidatePath);
    summary.candidate = JSON.parse(bytes.toString('utf8'));
    summary.candidateRecordHashMatches = digest(bytes) === result.candidateRecordSha256;
  }
  const runtimePath = path.join(baseDirectory, 'candidate-runtime-exit.txt');
  summary.runtimeExitMatches = fs.existsSync(runtimePath)
    && fs.readFileSync(runtimePath, 'utf8') === `${result.runtime.exitCode === null ? 'UNOBSERVED' : result.runtime.exitCode}\n`;
  const outputPath = path.join(baseDirectory, 'candidate-public-output.json');
  if (fs.existsSync(outputPath)) summary.candidatePublicOutput = JSON.parse(fs.readFileSync(outputPath, 'utf8'));
  return summary;
}
async function rejectedReplay(handle) {
  await assert.rejects(runManualSynthetic(handle), errorCode('MANUAL_SYNTHETIC_USED'));
  return true;
}
let report = { kind: 'manual-synthetic-test', scenario };

if (scenario === 'create-manual' || scenario === 'create-automated') {
  const factory = scenario === 'create-manual' ? createManualSyntheticRun : createAutomatedManualSyntheticTestRun;
  const handle = factory(options); opaque(handle);
  // Deliberately never run the real manual handle: no visible Form can open.
  report.inspection = inspectManualSynthetic(handle);
  report.disk = disk(report.inspection.reference);
} else if (scenario === 'factory-injection') {
  let rejections = 0, touched = 0;
  const injected = [{ config: {} }, { seedBytes: Buffer.from('{}') }, { inputBytes: Buffer.from('{}') },
    { approved: true }, { decision: 'approve' }, { helper: 'SYNTHETIC_OTHER.ps1' }, { transport: {} },
    { request() { touched++; } }, { adapter: {} }, { outputDir: 'SYNTHETIC_OTHER' }, { allowLive: true }];
  for (const factory of [createManualSyntheticRun, createAutomatedManualSyntheticTestRun]) {
    for (const extra of injected) { assert.throws(() => factory({ ...options, ...extra }), optionsError); rejections++; }
    const getter = Object.defineProperty({ ...options }, 'approved', { get() { touched++; return true; } });
    const proxy = new Proxy({}, { ownKeys() { touched++; throw new Error('SYNTHETIC_PROXY'); }, getPrototypeOf() { touched++; return Object.prototype; } });
    for (const candidate of [getter, proxy]) { assert.throws(() => factory(candidate), optionsError); rejections++; }
  }
  assert.throws(() => createManualSyntheticRun({ ...options, action: 'approve' }), optionsError); rejections++;
  report = { ...report, rejections, touched, disk: { created: fs.existsSync(baseDirectory), candidateSeal: false } };
} else if (scenario === 'factory-values') {
  let rejections = 0;
  const invalid = [null, true, [], Object.create(options), {}, { caseId: options.caseId },
    { ...options, caseId: 'MC99_UNKNOWN' }, { ...options, caseId: 'approve' },
    { ...options, baseDirectory: 'SYNTHETIC_RELATIVE' }, { ...options, baseDirectory: '' },
    { ...options, baseDirectory: `${baseDirectory} ` }, { ...options, baseDirectory: `${baseDirectory}\\..\\OTHER` },
    { ...options, baseDirectory: `${baseDirectory}\\NUL` }, { ...options, baseDirectory: '\\\\SYNTHETIC_INVALID\\share\\case' },
    { ...options, baseDirectory: '\\\\?\\C:\\SYNTHETIC_INVALID' }, { ...options, baseDirectory: `${baseDirectory}:SYNTHETIC_ADS` }];
  for (const factory of [createManualSyntheticRun, createAutomatedManualSyntheticTestRun]) {
    for (const candidate of invalid) { assert.throws(() => factory(candidate), optionsError); rejections++; }
  }
  for (const action of ['', true, 'APPROVE', 'approve ', 'click', { decision: 'approve' }]) {
    assert.throws(() => createAutomatedManualSyntheticTestRun({ ...options, action }), optionsError); rejections++;
  }
  report = { ...report, rejections, disk: { created: fs.existsSync(baseDirectory), candidateSeal: false } };
} else if (scenario === 'run-brand') {
  const handle = createAutomatedManualSyntheticTestRun(options); opaque(handle);
  const bytes = Buffer.from(JSON.stringify(await createPublicManualSyntheticCard()));
  const foreign = createSyntheticWindowsInteractiveInputAdapter({ seedBytes: bytes }); bytes.fill(0);
  let inspectionRejections = 0, runRejections = 0;
  for (const candidate of [{}, structuredClone(handle), foreign, null]) {
    assert.throws(() => inspectManualSynthetic(candidate), errorCode('MANUAL_SYNTHETIC_HANDLE')); inspectionRejections++;
    await assert.rejects(runManualSynthetic(candidate), errorCode('MANUAL_SYNTHETIC_HANDLE')); runRejections++;
  }
  report = { ...report, inspectionRejections, runRejections, inspection: inspectManualSynthetic(handle), disk: disk(inspectManualSynthetic(handle).reference) };
} else if (scenario === 'directory-factory') {
  const lease = createLocalManualDirectoryLease({ baseDirectory }); opaque(lease);
  const initial = inspectLocalManualDirectory(lease);
  let rejections = 0, touched = 0;
  const rejected = [null, true, [], {}, { baseDirectory: 'SYNTHETIC_RELATIVE' },
    { baseDirectory: '\\\\SYNTHETIC_INVALID\\share\\case' }, { baseDirectory: '\\\\?\\C:\\SYNTHETIC_INVALID' },
    { baseDirectory: `${baseDirectory}:SYNTHETIC_ADS` }, { baseDirectory, helper: 'SYNTHETIC_OTHER.ps1' },
    { baseDirectory, read() { touched++; } },
    Object.defineProperty({}, 'baseDirectory', { get() { touched++; return baseDirectory; } }),
    new Proxy({}, { getPrototypeOf() { touched++; return Object.prototype; }, ownKeys() { touched++; return []; } })];
  for (const value of rejected) {
    assert.throws(() => createLocalManualDirectoryLease(value), errorCode('MANUAL_DIRECTORY_INPUT')); rejections++;
  }
  report = { ...report, initial, rejections, touched, disk: { created: fs.existsSync(baseDirectory), candidateSeal: false } };
} else if (scenario === 'run-options') {
  const handle = createAutomatedManualSyntheticTestRun(options);
  let touched = 0, rejections = 0;
  const getter = Object.defineProperty({}, 'signal', { get() { touched++; return new AbortController().signal; } });
  const proxy = new Proxy({}, { ownKeys() { touched++; return []; }, getPrototypeOf() { touched++; return Object.prototype; } });
  const signalProxy = new Proxy(new AbortController().signal, { get() { touched++; return false; } });
  for (const candidate of [null, true, [], { action: 'approve' }, { signal: {} }, { signal: { aborted: false } }, { signal: signalProxy }, getter, proxy]) {
    await assert.rejects(runManualSynthetic(handle, candidate), optionsError); rejections++;
  }
  report = { ...report, touched, rejections, inspection: inspectManualSynthetic(handle), disk: disk(inspectManualSynthetic(handle).reference) };
} else if (['guard-net', 'guard-dns', 'guard-udp', 'guard-tls-https'].includes(scenario)) {
  const token = installManualNetworkGuard(); opaque(token);
  let touched = 0, blockedCalls = 0;
  // These objects cannot contain real OS socket handles. If a deny wrapper
  // regresses, tests fail before a receiver could send or bind anything.
  const inert = new Proxy(Object.create(null), { get() { touched++; throw new Error('SYNTHETIC_INERT_RECEIVER'); } });
  const category = scenario.slice('guard-'.length);
  const probes = category === 'net' ? [
    () => checkedDeny(net.connect, [{ host: '192.0.2.1', port: 9 }]),
    () => checkedDeny(net.createConnection, [{ host: '192.0.2.1', port: 9 }]),
    () => checkedDeny(net.Socket.prototype.connect, [{ host: '192.0.2.1', port: 9 }], inert),
  ] : category === 'dns' ? [
    () => checkedDeny(dns.lookup, ['192.0.2.1', () => { touched++; }]),
    () => checkedDeny(dns.promises.resolve4, ['192.0.2.1']),
    () => checkedDeny(dns.Resolver.prototype.resolve4, ['192.0.2.1', () => { touched++; }], inert),
  ] : category === 'udp' ? [
    () => checkedDeny(dgram.Socket.prototype.send, [Buffer.from('SYNTHETIC'), 9, '192.0.2.1'], inert),
    () => checkedDeny(dgram.Socket.prototype.connect, [9, '192.0.2.1'], inert),
    () => checkedDeny(dgram.Socket.prototype.bind, [0, '127.0.0.1'], inert),
    () => checkedDeny(dgram.createSocket, ['udp4']),
  ] : [
    () => checkedDeny(tls.connect, [{ host: '192.0.2.1', port: 9 }]),
    () => checkedDeny(https.get, ['https://192.0.2.1:9/']),
    () => checkedDeny(https.request, [{ hostname: '192.0.2.1', port: 9, path: '/' }]),
  ];
  for (const probe of probes) { assert.throws(probe, blockedError); blockedCalls++; }
  report = { ...report, touched, blockedCalls, guard: inspectManualNetworkGuard(token) };
} else if (scenario === 'guard-brand') {
  const token = installManualNetworkGuard(); opaque(token);
  let rejections = 0;
  for (const probe of [() => inspectManualNetworkGuard({}), () => installGuardedFakeTransport({}),
    () => manualNetworkGuardInstalled(structuredClone(token)), () => manualNetworkFailureSignal(null), () => installManualNetworkGuard()]) {
    assert.throws(probe, blockedError); rejections++;
  }
  report = { ...report, rejections, guard: inspectManualNetworkGuard(token) };
} else if (scenario === 'guard-lifecycle') {
  assert.throws(() => installGuardedFakeTransport({}), blockedError);
  const token = installManualNetworkGuard(); installGuardedFakeTransport(token);
  const installed = manualNetworkGuardInstalled(token);
  const noRestoreCapability = !Object.keys(guardApi).some(key => /restore|original/i.test(key)) && Reflect.ownKeys(token).length === 0;
  closeGuardedFakeTransport(token); closeGuardedFakeTransport(token);
  const closedReady = manualNetworkGuardInstalled(token);
  assert.throws(() => checkedDeny(net.connect, [{ host: '192.0.2.1', port: 9 }]), blockedError);
  report = { ...report, absentGuardRejected: true, installed, closedReady, noRestoreCapability, postCloseDenied: true,
    guard: inspectManualNetworkGuard(token) };
} else if (['replace-fake', 'missing-fake', 'missing-guard', 'wrong-pin'].includes(scenario)) {
  const token = scenario === 'missing-guard' ? null : installManualNetworkGuard();
  if (token && scenario !== 'missing-fake') installGuardedFakeTransport(token);
  let touched = 0;
  if (scenario === 'replace-fake') https.request = () => { touched++; throw new Error('SYNTHETIC_REPLACED_FAKE'); };
  // This fixed fixture uses only the OLD HIDDEN synthetic-ui adapter. It is
  // intentionally separate from the real manual adapter and offers no caller
  // supplied configuration, helper, transport, path, or action capability.
  const card = await createPublicManualSyntheticCard();
  const seed = scenario === 'wrong-pin' ? { ...card, expectedSpkiPin: '0'.repeat(64) } : card;
  const bytes = Buffer.from(JSON.stringify(seed));
  const adapter = createSyntheticWindowsInteractiveInputAdapter({ seedBytes: bytes, action: 'approve' }); bytes.fill(0);
  fs.mkdirSync(baseDirectory);
  const reference = 'SYNTHETIC_FIXED_GUARD_BOUNDARY';
  const receiver = createWindowsEvidenceReceiver({ baseDirectory, reference });
  const handle = createOfflineLocalBootstrap({ ...createWindowsPrivateInputPorts({ adapter }), evidenceReceiver: receiver,
    isTransportInstalled: () => manualNetworkGuardInstalled(token) });
  const snapshotGuard = () => token ? inspectManualNetworkGuard(token) : {
    installed: false, realNetworkAttempts: outerDenySnapshot().attempts, fakeHttpRequests: 0, fakeHttpsCalls: 0,
    fakeTlsConnections: 0, earlyFakeHttpRequests: 0, allFakeSocketsDestroyed: true,
  };
  const runtime = await runLocalBootstrap(handle), atReturn = snapshotGuard().fakeHttpRequests;
  await tick();
  const input = inspectWindowsPrivateInputAdapter(adapter);
  if (token) closeGuardedFakeTransport(token);
  report = { ...report, mode: 'automated-synthetic-test', operatorObservation: 'NOT_APPLICABLE', manualPass: false,
    touched, runtime: { exitCode: runtime.exitCode, code: runtime.code, mainExitCode: runtime.mainExitCode, evidenceStatus: runtime.evidence.status },
    input, guard: snapshotGuard(), disk: disk(reference),
    afterSettlingHttpDelta: snapshotGuard().fakeHttpRequests - atReturn };
} else if (scenario === 'directory-junction') {
  const parent = path.dirname(baseDirectory), target = path.join(parent, 'T'), junction = path.join(parent, 'J');
  assert.match(parent, /^[A-Za-z]:[\\/]/);
  assert.equal(path.parse(parent).root, path.parse(target).root);
  fs.mkdirSync(target);
  fs.writeFileSync(path.join(target, 'sentinel.txt'), 'SYNTHETIC_LOCAL_JUNCTION_TARGET_PRESERVED', { flag: 'wx' });
  // Only this newly created local directory is the junction target. No UNC
  // junction, mapped drive, supplied share, or real external path is created.
  fs.symlinkSync(target, junction, 'junction');
  const handle = createAutomatedManualSyntheticTestRun({ caseId: 'MC01_APPROVE', baseDirectory: path.join(junction, 'R'), action: 'approve' });
  const result = await runManualSynthetic(handle);
  report = { ...report, inspection: inspectManualSynthetic(handle),
    junctionIsSymbolicLink: fs.lstatSync(junction).isSymbolicLink(),
    targetPreserved: fs.readFileSync(path.join(target, 'sentinel.txt'), 'utf8') === 'SYNTHETIC_LOCAL_JUNCTION_TARGET_PRESERVED'
      && JSON.stringify(fs.readdirSync(target)) === JSON.stringify(['sentinel.txt']),
    rejectedBaseAbsent: !fs.existsSync(path.join(target, 'R')) };
  assert.deepEqual(report.inspection, result);
} else {
  const validActions = new Set(['approve', 'double-approve', 'reject', 'capture-cancel', 'review-cancel', 'unchecked-approve', 'check-uncheck', 'review-none', 'capture-close']);
  const action = scenario === 'automated' ? actionArgument : scenario === 'safe-review-end' ? process.argv[5] : 'approve';
  assert(validActions.has(action), 'Only fixed hidden synthetic actions are available');
  if (scenario === 'safe-review-end') {
    assert(['MC05_UNCHECKED', 'MC06_REVOKED'].includes(actionArgument));
    assert(['reject', 'review-cancel'].includes(action));
  }
  const caseIds = { approve: 'MC01_APPROVE', 'double-approve': 'MC01_APPROVE', reject: 'MC02_REJECT',
    'capture-cancel': 'MC03_INPUT_CANCEL', 'review-cancel': 'MC04_REVIEW_CANCEL', 'unchecked-approve': 'MC05_UNCHECKED',
    'check-uncheck': 'MC06_REVOKED', 'review-none': 'MC07_REVIEW_TIMEOUT', 'capture-close': 'MC08_INPUT_TIMEOUT' };
  const handle = createAutomatedManualSyntheticTestRun({ ...options, caseId: scenario === 'safe-review-end' ? actionArgument : caseIds[action],
    ...(scenario === 'automated-default' ? {} : { action }) }); opaque(handle);
  const controller = new AbortController(); if (scenario === 'pre-cancel') controller.abort();
  let helperFailures = 0, candidateWriteFailures = 0;
  if (scenario === 'directory-helper-failure') {
    // A fixed test-only startup fault. No dynamic helper path or callback is
    // accepted by production APIs, and no helper process is started here.
    childProcess.spawn = () => { helperFailures++; throw new Error('SYNTHETIC_DIRECTORY_HELPER_FAILURE'); };
    syncBuiltinESMExports();
  }
  if (scenario === 'candidate-write-failure') {
    const write = fs.writeFileSync;
    fs.writeFileSync = (file, ...args) => {
      if (typeof file === 'string' && path.basename(file) === 'candidate-run-result.json') {
        candidateWriteFailures++; throw new Error('SYNTHETIC_CANDIDATE_WRITE_FAILURE');
      }
      return Reflect.apply(write, fs, [file, ...args]);
    };
  }
  let result, successfulRuns, rejectedRuns;
  if (scenario === 'concurrent') {
    const runs = await Promise.allSettled([runManualSynthetic(handle), runManualSynthetic(handle)]);
    successfulRuns = runs.filter(item => item.status === 'fulfilled' && item.value.exitCode === 0).length;
    rejectedRuns = runs.filter(item => item.status === 'rejected' && item.reason?.code === 'MANUAL_SYNTHETIC_USED').length;
    result = runs.find(item => item.status === 'fulfilled')?.value;
  } else result = await runManualSynthetic(handle, scenario === 'pre-cancel' ? { signal: controller.signal } : {});
  assert(result);
  const atReturn = inspectManualSynthetic(handle).network.fakeHttpRequests;
  await tick();
  const afterSettlingHttpDelta = inspectManualSynthetic(handle).network.fakeHttpRequests - atReturn;
  const replayRejected = await rejectedReplay(handle);
  const inspection = inspectManualSynthetic(handle);
  assert.deepEqual(inspection, result);
  report = { ...report, inspection, successfulRuns, rejectedRuns, helperFailures, candidateWriteFailures,
    replayRejected, afterSettlingHttpDelta, replayHttpDelta: inspection.network.fakeHttpRequests - atReturn,
    disk: disk(inspection.reference), artifacts: artifacts(inspection) };
}

// No raw private helper bytes, seed, captured material, absolute paths, HTTP
// bodies, or native errors enter these outer public streams or IPC.
process.stdout.write(`${JSON.stringify(report.inspection ?? { kind: 'manual-synthetic-test-output', scenario, completed: true })}\n`);
if (process.connected) await new Promise((resolve, reject) => process.send(report, error => error ? reject(error) : resolve()));
process.disconnect?.();
process.exitCode = report.inspection?.exitCode ?? report.runtime?.exitCode ?? 0;
