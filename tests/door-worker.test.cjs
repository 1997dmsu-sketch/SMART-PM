'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const guard = globalThis.__DSH_D_NETWORK_GUARD__;
assert.ok(guard, 'Preload the independent network guard before business imports');
let baseline, before, runtime, cloudApi, cli, configApi, pinned, preflight, syntheticCertificate;
test.before(async () => {
  guard.assertLoadTimeClean(); assert.equal(guard.selfTest().ok, true);
  assert.equal((await guard.verifyNamedBindings()).ok, true); baseline = guard.snapshot();
  runtime = await import('../tools/door-command-worker/worker-runtime.mjs');
  cloudApi = await import('../tools/door-command-worker/cloud-client.mjs');
  cli = await import('../tools/door-command-worker/bin.mjs');
  configApi = await import('../tools/door-command-worker/configuration.mjs');
  pinned = await import('../admin-web/lib/hikvision-door-open.mjs');
  preflight = await import('../tools/door-command-worker/gateway-preflight.mjs');
  ({ SYNTHETIC_CERT: syntheticCertificate } = await import('../admin-web/tests/fixtures/hikvision-synthetic-certificates.mjs'));
  guard.assertNoViolations(baseline, 'worker imports');
});
test.beforeEach(() => { before = guard.snapshot(); });
test.afterEach(() => guard.assertNoViolations(before, 'individual worker case'));
test.after(() => guard.assertNoViolations(baseline, 'door worker synthetic transport only'));
const AUTH = 'EXECUTE_ONE_ISSUED_COMMAND';
const TOKEN = 'S'.repeat(32);
const binding = () => ({ deviceId: 'synthetic-gate', relayKey: 'synthetic-open-relay', doorNo: 1,
  expectedModel: 'SYNTHETIC-HK-MODEL', bindingRevision: 'synthetic-r1' });
const job = extra => ({ commandId: 'synthetic-command', ...binding(), action: 'ordinary-open', expiresAt: 1030000, ...extra });
const accepted = () => ({ outcome: 'DEVICE_ACCEPTED', httpStatus: 200, deviceStatusCode: 1, cleanupStatus: 'OK', physicalStateVerified: false });
function memoryJournal(seed = []) {
  const entries = new Map(seed.map(entry => [entry.job.commandId, structuredClone(entry)]));
  const events = [];
  return { entries, events,
    pending() { events.push('pending'); return [...entries.values()].filter(entry => !entry.reported).map(entry => structuredClone(entry)); },
    claim(command, context) {
      events.push('SEND_STARTED_FSYNC');
      if (entries.has(command.commandId)) return structuredClone(entries.get(command.commandId));
      entries.set(command.commandId, { job: structuredClone(command), context: structuredClone(context), status: 'UNKNOWN',
        result: { outcome: 'UNKNOWN_NO_RETRY', physicalStateVerified: false, retryAllowed: false } });
      return { status: 'CLAIMED' };
    },
    complete(command, result) { events.push('RESULT_FSYNC'); Object.assign(entries.get(command.commandId), { status: 'RESULT', result: structuredClone(result) }); return { status: 'RESULT', result }; },
    markReported(command) { events.push('REPORTED_FSYNC'); entries.get(command.commandId).reported = true; },
  };
}
function fixture(overrides = {}) {
  const state = { now: 1000000, calls: [], providers: 0, sends: 0, ...overrides.state };
  const journal = overrides.journal || memoryJournal();
  const cloud = {
    async claim() { state.calls.push(['claim']); return { job: job(), claimId: 'synthetic-claim', revision: 1, claimExpiresAt: 1015000 }; },
    async begin(payload) { state.calls.push(['begin', payload]); return { job: job(), claimId: 'synthetic-claim', revision: 2 }; },
    async report(payload) { state.calls.push(['report', payload]); return { commandId: payload.commandId, status: payload.outcome, revision: payload.revision + 1, physicalStateVerified: false, retryAllowed: false }; },
    ...overrides.cloud,
  };
  const providerFactory = overrides.providerFactory || (command => {
    state.providers++; assert.equal(journal.entries.get(command.commandId).status, 'UNKNOWN', 'durable SEND_STARTED must precede provider construction');
    return { async execute(actual) { state.sends++; assert.deepEqual(actual, job()); return accepted(); } };
  });
  const options = { authorization: AUTH, binding: binding(), cloud, journal, providerFactory, now: () => state.now, operationTimeoutMs: 100,
    ...overrides.options };
  return { state, journal, cloud, options, run: () => runtime.runDoorWorkerOnce(options) };
}
const count = (f, action) => f.state.calls.filter(call => call[0] === action).length;

test('default runtime lock accesses no dependency getter and makes zero calls', async () => {
  let touched = 0; const options = {};
  Object.defineProperty(options, 'cloud', { get() { touched++; throw new Error('SYNTHETIC_SECRET'); } });
  const result = await runtime.runDoorWorkerOnce(options);
  assert.equal(result.outcome, 'LOCKED'); assert.equal(touched, 0);
});

test('default CLI is locked without reading configuration/env/SDK even with a supplied path', async () => {
  let touched = 0; const dependencies = new Proxy({}, { get() { touched++; throw new Error('SYNTHETIC_SECRET'); } });
  assert.equal((await cli.runCli([], dependencies)).outcome, 'LOCKED');
  assert.equal((await cli.runCli(['--config', 'synthetic-never-read.local.json'], dependencies)).outcome, 'LOCKED');
  assert.equal(touched, 0);
  const env = new Proxy({}, { get() { touched++; throw new Error('SYNTHETIC_SECRET'); } });
  assert.throws(() => configApi.loadWorkerConfiguration({ env }), { code: 'DOOR_WORKER_LOCKED' });
  await assert.rejects(cloudApi.createSdkDoorCloudClient({ env }), { code: 'DOOR_WORKER_LOCKED' });
  assert.equal(touched, 0);
});

test('actual locked CLI subprocess exits2 with safe JSON and no supplied config read', () => {
  const file = path.resolve(__dirname, '../tools/door-command-worker/bin.mjs');
  const child = spawnSync(process.execPath, [file, '--config', 'synthetic-missing.local.json'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  assert.equal(child.status, 2); assert.equal(child.stderr, '');
  assert.equal(JSON.parse(child.stdout).outcome, 'LOCKED');
  assert.doesNotMatch(child.stdout, /synthetic-missing|password|secretKey|origin|certificate/);
});

test('one issued job goes claim begin fsync provider result report with no physical claim', async () => {
  const f = fixture(); const result = await f.run();
  assert.equal(result.exitCode, 0); assert.equal(result.outcome, 'COMMAND_ACCEPTED');
  assert.equal(result.physicalStateVerified, false); assert.equal(result.retryAllowed, false);
  assert.equal(result.reportStatus, 'ACKNOWLEDGED'); assert.equal(f.state.providers, 1); assert.equal(f.state.sends, 1);
  assert.deepEqual(f.state.calls.map(call => call[0]), ['claim', 'begin', 'report']);
  assert.deepEqual(f.journal.events, ['pending', 'SEND_STARTED_FSYNC', 'RESULT_FSYNC', 'REPORTED_FSYNC']);
  assert.equal(f.state.calls[2][1].revision, 2); assert.equal(f.state.calls[2][1].httpStatus, 200); assert.equal(f.state.calls[2][1].deviceStatusCode, 1);
});

test('worker logs preserve a validated offline substatus already stored in journal and cloud report', async () => {
  const f = fixture({ providerFactory: () => ({ async execute() {
    return { outcome: 'REJECTED', httpStatus: 403, deviceStatusCode: 3,
      subStatusCode: 'theDeviceIsOffline', physicalStateVerified: false };
  } }) });
  const result = await f.run();
  assert.equal(result.outcome, 'DEVICE_REJECTED');
  assert.equal(result.subStatusCode, 'theDeviceIsOffline');
  assert.equal(f.journal.entries.get('synthetic-command').result.subStatusCode, 'theDeviceIsOffline');
  assert.equal(f.state.calls.find(call => call[0] === 'report')[1].subStatusCode, 'theDeviceIsOffline');
});

test('claim job:null is idle and constructs no provider', async () => {
  const f = fixture({ cloud: { async claim() { return { job: null }; } } });
  assert.equal((await f.run()).outcome, 'IDLE'); assert.equal(f.state.providers, 0); assert.equal(count(f, 'begin'), 0);
});

test('claim envelope rejects missing identity, expiry, unsafe fields and mismatched target', async () => {
  const good = { job: job(), claimId: 'synthetic-claim', revision: 1, claimExpiresAt: 1015000 };
  for (const envelope of [{ ...good, claimId: '' }, { ...good, revision: '1' }, { ...good, claimExpiresAt: 999999 },
    { ...good, claimExpiresAt: 1030001 }, { ...good, method: 'PUT' }, { ...good, job: job({ doorNo: 2 }) },
    { ...good, job: { ...job(), body: 'SYNTHETIC_SECRET' } }]) {
    const f = fixture({ cloud: { async claim() { return envelope; } } });
    assert.equal((await f.run()).code, 'INVALID_CLAIM_ENVELOPE'); assert.equal(f.state.sends, 0); assert.equal(count(f, 'begin'), 0);
  }
});

test('begin must retain all eight claimed fields, exact claim and incremented revision', async () => {
  const mutations = { commandId: 'other-command', deviceId: 'other-device', relayKey: 'other-relay', doorNo: 2,
    expectedModel: 'OTHER', bindingRevision: 'other-r', action: 'always-open', expiresAt: 1030001 };
  for (const [key, value] of Object.entries(mutations)) {
    const f = fixture({ cloud: { async begin() { return { job: job({ [key]: value }), claimId: 'synthetic-claim', revision: 2 }; } } });
    assert.equal((await f.run()).code, 'INVALID_BEGIN_ENVELOPE'); assert.equal(f.state.providers, 0); assert.equal(f.journal.events.includes('SEND_STARTED_FSYNC'), false);
  }
  for (const fields of [{ claimId: 'other-claim', revision: 2 }, { claimId: 'synthetic-claim', revision: 1 }, { claimId: 'synthetic-claim', revision: 3 }]) {
    const f = fixture({ cloud: { async begin() { return { job: job(), ...fields }; } } });
    assert.equal((await f.run()).code, 'INVALID_BEGIN_ENVELOPE'); assert.equal(f.state.providers, 0);
  }
});

test('begin failure, expired lease or unavailable clock sends nothing', async () => {
  const failed = fixture({ cloud: { async begin() { throw new Error('SYNTHETIC_CLOUD_SECRET'); } } });
  assert.equal((await failed.run()).code, 'BEGIN_UNAVAILABLE'); assert.equal(failed.state.sends, 0);
  const expired = fixture(); expired.cloud.begin = async () => { expired.state.now = 1015000; return { job: job(), claimId: 'synthetic-claim', revision: 2 }; };
  assert.equal((await expired.run()).code, 'INVALID_BEGIN_ENVELOPE'); assert.equal(expired.state.providers, 0);
  const badClock = fixture({ options: { now: () => NaN } }); assert.equal((await badClock.run()).code, 'INVALID_WORKER_CONFIGURATION');
});

test('journal exclusive write/fsync failure permits zero provider construction or send', async () => {
  const f = fixture(); f.journal.claim = () => { throw new Error('SYNTHETIC_FS_REASON'); };
  const result = await f.run(); assert.equal(result.code, 'SEND_JOURNAL_UNCONFIRMED');
  assert.equal(f.state.providers, 0); assert.equal(f.state.sends, 0); assert.equal(count(f, 'report'), 0);
});

test('TTL is rechecked after durable journal delay and after provider construction', async () => {
  const f = fixture(); const original = f.journal.claim;
  f.journal.claim = (...args) => { const result = original(...args); f.state.now = 1030000; return result; };
  assert.equal((await f.run()).outcome, 'INVALID_COMMAND'); assert.equal(f.state.providers, 0);
  const next = fixture(); next.options.providerFactory = () => { next.state.now = 1030000; return { async execute() { next.state.sends++; return accepted(); } }; };
  assert.equal((await next.run()).outcome, 'INVALID_COMMAND'); assert.equal(next.state.sends, 0);
});

test('clock rollback during journal or provider construction cannot extend the dispatch window', async () => {
  const f = fixture(); const original = f.journal.claim;
  f.journal.claim = (...args) => { const result = original(...args); f.state.now--; return result; };
  assert.equal((await f.run()).outcome, 'INVALID_COMMAND'); assert.equal(f.state.providers, 0); assert.equal(f.state.sends, 0);
  const next = fixture(); next.options.providerFactory = () => { next.state.now--; return { async execute() { next.state.sends++; return accepted(); } }; };
  assert.equal((await next.run()).outcome, 'INVALID_COMMAND'); assert.equal(next.state.sends, 0);
});

test('provider constructor or execute rejection is sanitized and becomes durable UNKNOWN_NO_RETRY', async () => {
  for (const factory of [() => { throw new Error('SYNTHETIC_PASSWORD_SECRET'); }, () => ({ async execute() { throw new Error('SYNTHETIC_PASSWORD_SECRET'); } })]) {
    const f = fixture({ providerFactory: factory }); const result = await f.run();
    assert.equal(result.outcome, 'UNKNOWN_NO_RETRY'); assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_PASSWORD|stack|Error/);
    assert.equal(f.journal.entries.get('synthetic-command').result.outcome, 'UNKNOWN_NO_RETRY');
    assert.equal(count(f, 'report'), 1);
  }
});

test('provider timeout never causes replay and journal retains SEND_STARTED for recovery', async () => {
  const f = fixture({ providerFactory: () => ({ execute: () => new Promise(() => {}) }), options: { operationTimeoutMs: 10 } });
  const goodReport = f.cloud.report;
  f.cloud.report = async () => { throw new Error('SYNTHETIC_REPORT_UNAVAILABLE'); };
  const result = await f.run(); assert.equal(result.outcome, 'UNKNOWN_NO_RETRY');
  assert.equal(f.journal.entries.size, 1); assert.equal(count(f, 'begin'), 1);
  f.cloud.report = goodReport;
  const recovered = await f.run(); assert.equal(recovered.recovery, true); assert.equal(count(f, 'begin'), 1);
});

test('timed-out provider construction cannot send after a late factory resolution', async () => {
  let resolveFactory, lateSends = 0;
  const f = fixture({ providerFactory: () => new Promise(resolve => { resolveFactory = resolve; }), options: { operationTimeoutMs: 10 } });
  assert.equal((await f.run()).outcome, 'UNKNOWN_NO_RETRY');
  resolveFactory({ async execute() { lateSends++; return accepted(); } });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(lateSends, 0); assert.equal(count(f, 'begin'), 1);
});

test('crash SEND_STARTED recovery reports unknown without claim, begin or provider even after expiry', async () => {
  const journal = memoryJournal([{ job: job({ expiresAt: 1 }), context: { claimId: 'synthetic-claim', revision: 2 }, status: 'UNKNOWN' }]);
  const f = fixture({ journal }); const result = await f.run();
  assert.equal(result.outcome, 'UNKNOWN_NO_RETRY'); assert.equal(result.recovery, true); assert.equal(f.state.providers, 0);
  assert.deepEqual(f.state.calls.map(call => call[0]), ['report']);
});

test('failed report preserves accepted result; next invocation only repeats the identical report', async () => {
  const f = fixture(); const good = f.cloud.report;
  f.cloud.report = async payload => { f.state.calls.push(['report', payload]); throw new Error('SYNTHETIC_TOKEN_SECRET'); };
  const first = await f.run(); assert.equal(first.outcome, 'COMMAND_ACCEPTED'); assert.equal(first.reportStatus, 'PENDING');
  const original = f.state.calls.find(call => call[0] === 'report')[1];
  f.cloud.report = good; const second = await f.run();
  assert.equal(second.recovery, true); assert.equal(second.outcome, 'COMMAND_ACCEPTED'); assert.equal(f.state.sends, 1);
  assert.deepEqual(f.state.calls.at(-1)[1], original); assert.equal(count(f, 'claim'), 1); assert.equal(count(f, 'begin'), 1);
});

test('unconfirmed or wrong report receipt is never marked delivered', async () => {
  for (const response of [{ commandId: 'other', status: 'COMMAND_ACCEPTED', revision: 3, physicalStateVerified: false, retryAllowed: false },
    { commandId: 'synthetic-command', status: 'COMMAND_ACCEPTED', revision: 2, physicalStateVerified: false, retryAllowed: false },
    { commandId: 'synthetic-command', status: 'UNKNOWN_NO_RETRY', revision: 3, physicalStateVerified: false, retryAllowed: false },
    { commandId: 'synthetic-command', status: 'COMMAND_ACCEPTED', revision: 3, physicalStateVerified: true, retryAllowed: false }]) {
    const f = fixture({ cloud: { async report() { return response; } } }); const result = await f.run();
    assert.equal(result.reportStatus, 'PENDING'); assert.equal(f.journal.entries.get('synthetic-command').reported, undefined);
  }
});

test('result-journal or report-marker failure preserves acknowledged command fact without another send', async () => {
  const f = fixture(); f.journal.complete = () => { throw new Error('SYNTHETIC_DISK_SECRET'); };
  const result = await f.run(); assert.equal(result.outcome, 'COMMAND_ACCEPTED'); assert.equal(result.journalStatus, 'FAILED'); assert.equal(f.state.sends, 1);
  const next = fixture(); next.journal.markReported = () => { throw new Error('SYNTHETIC_DISK_SECRET'); };
  const other = await next.run(); assert.equal(other.outcome, 'COMMAND_ACCEPTED'); assert.equal(other.reportStatus, 'ACKNOWLEDGED'); assert.equal(other.exitCode, 6);
});

test('journal unknown/corrupt recovery blocks new cloud claiming and sends zero', async () => {
  const f = fixture(); f.journal.pending = () => { throw new Error('SYNTHETIC_CORRUPTION'); };
  assert.equal((await f.run()).code, 'JOURNAL_RECOVERY_UNAVAILABLE'); assert.deepEqual(f.state.calls, []); assert.equal(f.state.sends, 0);
  const wrong = fixture({ journal: memoryJournal([{ job: job({ relayKey: 'other-relay' }), context: { claimId: 'synthetic-claim', revision: 2 }, status: 'UNKNOWN' }]) });
  assert.equal((await wrong.run()).code, 'JOURNAL_RECOVERY_INVALID'); assert.deepEqual(wrong.state.calls, []);
});

test('runtime uses validated BEGIN snapshot with real adapter and real provider against fake HTTP only', async () => {
  const f = fixture(); const requests = [];
  f.options.providerFactory = command => pinned.createHikvisionDoorProvider({ doorNo: command.doorNo, expectedModel: command.expectedModel,
    client: { async request(request) { requests.push(request); return { status: 200, body: Buffer.from('<ResponseStatus><statusCode>1</statusCode><statusString>OK</statusString></ResponseStatus>') }; }, close() {} } });
  const result = await f.run(); assert.equal(result.outcome, 'COMMAND_ACCEPTED'); assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'PUT'); assert.equal(requests[0].path, '/ISAPI/AccessControl/RemoteControl/door/1');
  assert.match(requests[0].body.toString(), /<cmd>open<\/cmd>/);
});

const syntheticDevIndex = '00000000-0000-4000-8000-000000000001';
const onlineDevice = extra => ({ devIndex: syntheticDevIndex, devMode: binding().expectedModel,
  protocolType: 'ehomeV5', devStatus: 'online', activeStatus: true, ...extra });
const deviceListReply = devices => ({ status: 200, body: Buffer.from(JSON.stringify({ SearchResult: {
  totalMatches: devices.length, numOfMatches: devices.length, MatchList: devices.map(Device => ({ Device })),
} })) });

test('preflight permits only a complete unique online Gateway target before one PUT', async () => {
  for (const activeStatus of [true, undefined]) {
    const f = fixture();
    const requests = [];
    let closes = 0;
    f.options.providerFactory = (command, { canSend }) => preflight.createGatewayPreflightProvider({
      binding: binding(), devIndex: syntheticDevIndex, now: () => f.state.now, canSend,
      client: { async request(request) {
        requests.push(request);
        return request.method === 'POST' ? deviceListReply([onlineDevice({ activeStatus,
          metadata: { caption: 'A string can contain "devStatus":"offline" without creating another key.' } })]) :
          { status: 200, body: Buffer.from('{"statusCode":1,"statusString":"OK","subStatusCode":"ok"}') };
      }, close() { closes++; } },
    });
    const result = await f.run();
    assert.equal(result.outcome, 'COMMAND_ACCEPTED');
    assert.deepEqual(requests.map(request => request.method), ['POST', 'PUT']);
    assert.equal(requests[0].path, '/ISAPI/ContentMgmt/DeviceMgmt/deviceList?format=json');
    assert.equal(requests[0].contentType, 'application/json');
    assert.deepEqual(JSON.parse(requests[0].body), { SearchDescription: { position: 0, maxResult: 20 } });
    assert.equal(requests[1].path, `/ISAPI/AccessControl/RemoteControl/door/1?format=json&devIndex=${syntheticDevIndex}`);
    assert.equal(closes, 1);
    await f.run();
    assert.equal(requests.length, 2, 'a consumed command cannot query or write again');
  }
});

test('offline, nonunique, malformed, mismatched and timed-out preflights send zero PUT without retry', async () => {
  const incomplete = deviceListReply([onlineDevice()]);
  incomplete.body = Buffer.from(JSON.stringify({ SearchResult: { totalMatches: 21, numOfMatches: 1, MatchList: [{ Device: onlineDevice() }] } }));
  const cases = [
    deviceListReply([onlineDevice({ devStatus: 'offline', activeStatus: undefined })]),
    deviceListReply([]),
    deviceListReply([onlineDevice(), onlineDevice()]),
    deviceListReply([onlineDevice({ devIndex: '00000000-0000-4000-8000-000000000002' })]),
    deviceListReply([onlineDevice({ devMode: 'OTHER-MODEL' })]),
    deviceListReply([onlineDevice({ protocolType: 'ehomeV4' })]),
    ...[false, null, 'true', 'unknown'].map(activeStatus => deviceListReply([onlineDevice({ activeStatus })])),
    incomplete,
    { status: 200, body: Buffer.from('{"SearchResult":{"totalMatches":0,"numOfMatches":0,"MatchList":{}}}') },
    { status: 403, body: Buffer.from('{"statusCode":3}') },
    { status: 200, body: Buffer.from('invalid-json') },
    null,
  ];
  for (const response of cases) {
    const f = fixture();
    const methods = [];
    let closes = 0;
    f.options.providerFactory = (command, { canSend }) => preflight.createGatewayPreflightProvider({
      binding: binding(), devIndex: syntheticDevIndex, now: () => f.state.now, canSend, preflightTimeoutMs: 5,
      client: { request(request) { methods.push(request.method); return response === null ? new Promise(() => {}) : Promise.resolve(response); },
        close() { closes++; } },
    });
    const result = await f.run();
    assert.equal(result.outcome, 'INVALID_COMMAND');
    assert.equal(result.retryAllowed, false);
    assert.equal(Object.hasOwn(result, 'httpStatus'), false, 'query HTTP status is separate from a door response');
    assert.deepEqual(methods, ['POST']);
    assert.equal(closes, 1);
    await f.run();
    assert.deepEqual(methods, ['POST']);
  }
});

test('duplicate JSON keys and contradictory business status cannot pass an online preflight', async () => {
  const validText = deviceListReply([onlineDevice()]).body.toString('utf8');
  assert.equal(preflight.checkGatewayDeviceList(deviceListReply([onlineDevice()]),
    { devIndex: syntheticDevIndex, expectedModel: binding().expectedModel }), 'READY');
  const duplicateStatus = validText.replace('"devStatus":', '"devStatus":"offline","devStatus":');
  const escapedDuplicate = validText.replace('"devStatus":', '"devSt\\u0061tus":"offline","devStatus":');
  const duplicateTopLevel = validText.replace('{', '{"statusCode":3,"statusCode":1,');
  const nestedDuplicate = validText.slice(0, -1) + ',"extra":{"value":1,"value":2}}';
  const responses = [duplicateStatus, escapedDuplicate, duplicateTopLevel, nestedDuplicate].map(text => ({ status: 200, body: Buffer.from(text) }));
  for (const status of [
    { statusCode: 3, subStatusCode: 'theDeviceIsOffline' },
    { statusCode: 1, subStatusCode: 'ok', statusString: 'Device Error' },
    { statusCode: 1, subStatusCode: 'ok', errorCode: 805339143 },
    { statusCode: 1, subStatusCode: 'ok', errorMsg: 'The device is offline.' },
    { statusCode: null }, { statusCode: '1' }, { subStatusCode: null },
    { errorCode: 0 }, { errorCode: 1 },
    ...['MORE', 'PROCESSING', 'OK'].map(responseStatusStrg => ({ responseStatusStrg })),
    ...[false, true, null].map(responseStatus => ({ responseStatus })),
    ...[50, 100, null].map(progress => ({ progress })),
  ]) {
    const body = JSON.parse(validText);
    Object.assign(body, status);
    responses.push({ status: 200, body: Buffer.from(JSON.stringify(body)) });
    const nested = JSON.parse(validText);
    Object.assign(nested.SearchResult, status);
    responses.push({ status: 200, body: Buffer.from(JSON.stringify(nested)) });
    responses.push(deviceListReply([onlineDevice(status)]));
  }
  for (const response of responses) {
    const f = fixture(), methods = [];
    f.options.providerFactory = (command, { canSend }) => preflight.createGatewayPreflightProvider({
      binding: binding(), devIndex: syntheticDevIndex, now: () => f.state.now, canSend,
      client: { async request(request) { methods.push(request.method); return response; }, close() {} },
    });
    const result = await f.run();
    assert.equal(result.outcome, 'INVALID_COMMAND');
    assert.equal(result.retryAllowed, false);
    assert.equal(Object.hasOwn(result, 'httpStatus'), false);
    assert.deepEqual(methods, ['POST']);
    await f.run();
    assert.deepEqual(methods, ['POST']);
  }
});

test('an outer worker timeout prevents a late online query from releasing a PUT', async () => {
  const f = fixture({ options: { operationTimeoutMs: 10 } });
  const methods = [];
  let resolveQuery;
  f.options.providerFactory = (command, { canSend }) => preflight.createGatewayPreflightProvider({
    binding: binding(), devIndex: syntheticDevIndex, now: () => f.state.now, canSend, preflightTimeoutMs: 100,
    client: { request(request) { methods.push(request.method); return new Promise(resolve => { resolveQuery = resolve; }); }, close() {} },
  });
  const result = await f.run();
  assert.equal(result.outcome, 'UNKNOWN_NO_RETRY');
  assert.equal(typeof resolveQuery, 'function');
  resolveQuery(deviceListReply([onlineDevice()]));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(methods, ['POST']);
  assert.equal(f.journal.entries.get('synthetic-command').result.outcome, 'UNKNOWN_NO_RETRY');
});

test('expiry or clock rollback during preflight stops before PUT', async () => {
  for (const invalidTime of [999999, 1030000]) {
    const f = fixture(), methods = [];
    f.options.providerFactory = (command, { canSend }) => preflight.createGatewayPreflightProvider({
      binding: binding(), devIndex: syntheticDevIndex, now: () => f.state.now, canSend,
      client: { async request(request) {
        methods.push(request.method);
        f.state.now = invalidTime;
        return deviceListReply([onlineDevice()]);
      }, close() {} },
    });
    assert.equal((await f.run()).outcome, 'INVALID_COMMAND');
    assert.deepEqual(methods, ['POST']);
  }
});

test('cloud client wraps exactly claim/begin/report and keeps token out of returned values', async () => {
  const calls = []; const client = cloudApi.createDoorCloudClient({ relayKey: 'synthetic-open-relay', token: TOKEN,
    transport: { async callFunction(request) { calls.push(request); return { result: { code: 0, data: { job: null } } }; } } });
  assert.deepEqual(await client.claim(), { job: null });
  await client.begin({ commandId: 'synthetic-command', claimId: 'synthetic-claim', revision: 1 });
  await client.report({ commandId: 'synthetic-command', claimId: 'synthetic-claim', revision: 2, outcome: 'COMMAND_ACCEPTED', httpStatus: 200, deviceStatusCode: 1 });
  assert.deepEqual(calls.map(call => call.data.action), ['claim', 'begin', 'report']);
  assert.equal(calls[0].data.token, TOKEN); assert.equal(calls[0].name, 'doorCommand');
});

test('cloud client rejects payload overrides and sanitizes SDK/remote errors', async () => {
  let calls = 0; const client = cloudApi.createDoorCloudClient({ relayKey: 'synthetic-open-relay', token: TOKEN,
    transport: { async callFunction() { calls++; throw new Error('SYNTHETIC_TOKEN_SECRET'); } } });
  await assert.rejects(client.begin({ commandId: 'synthetic-command', claimId: 'synthetic-claim', revision: 1, token: 'synthetic-override' }), { code: 'DOOR_CLOUD_PAYLOAD' });
  assert.equal(calls, 0);
  await assert.rejects(client.claim(), error => error.code === 'DOOR_CLOUD_CALL_FAILED' && !/SYNTHETIC/.test(error.message));
  assert.equal(calls, 1);
});

test('explicit CLI can be assembled wholly from fakes without local configuration or SDK access', async () => {
  const f = fixture(); let loaded = 0;
  const result = await cli.runCli(['--execute-once', '--authorize-device-command-once', '--config', 'synthetic-unused.local.json'], {
    loadConfiguration() { loaded++; return { ...binding(), binding: binding(), cloud: {}, journalDirectory: 'synthetic-never-created',
      connection: { certificate: Buffer.from('synthetic-public-material') } }; },
    createJournal: () => f.journal, createCloud: () => f.cloud, providerFactory: f.options.providerFactory,
    runOnce: options => runtime.runDoorWorkerOnce({ ...options, now: () => f.state.now, operationTimeoutMs: 100 }),
  });
  assert.equal(loaded, 1); assert.equal(result.outcome, 'COMMAND_ACCEPTED'); assert.equal(f.state.sends, 1);
});

function configurationFixture() {
  const directory = fs.mkdtempSync(path.join(process.env.DOOR_JOURNAL_FIXTURE_ROOT || os.tmpdir(), 'synthetic-worker-config-'));
  const configPath = path.join(directory, 'synthetic.local.json');
  const file = { relayKey: 'synthetic-open-relay', cloud: { envId: 'synthetic-environment', functionName: 'doorCommand' }, binding: binding(),
    device: { origin: 'https://synthetic.invalid', certificatePath: 'synthetic-public.pem', developmentTls: false, devIndex: 'D31B2485-32A0-424D-8ED0-47F1602E6904' }, journalDirectory: 'synthetic-journal' };
  const env = { DOOR_COMMAND_RELAY_TOKEN: TOKEN, DOOR_DEVICE_USERNAME: 'synthetic-user', DOOR_DEVICE_PASSWORD: 'SYNTHETIC_DEVICE_PASSWORD',
    TENCENTCLOUD_SECRETID: 'SYNTHETIC_CLOUD_ID', TENCENTCLOUD_SECRETKEY: 'SYNTHETIC_CLOUD_KEY' };
  fs.writeFileSync(configPath, JSON.stringify(file)); fs.writeFileSync(path.join(directory, 'synthetic-public.pem'), syntheticCertificate);
  return { directory, configPath, file, env };
}

test('authorized configuration uses only five synthetic env fields and leaves its new files unchanged', () => {
  const f = configurationFixture(), original = fs.readFileSync(f.configPath); const reads = [];
  const env = new Proxy(f.env, { get(target, key) { reads.push(key); return target[key]; }, ownKeys() { throw new Error('environment enumeration forbidden'); } });
  const loaded = configApi.loadWorkerConfiguration({ authorization: AUTH, configPath: f.configPath, env });
  assert.deepEqual(reads.sort(), Object.keys(f.env).sort());
  assert.equal(loaded.binding.bindingRevision, 'synthetic-r1'); assert.equal(loaded.connection.username, 'synthetic-user');
  assert.equal(loaded.connection.timeoutMs, 4000); assert.equal(loaded.cloud.functionName, 'doorCommand');
  assert.deepEqual(fs.readFileSync(f.configPath), original);
  assert.equal(fs.existsSync(loaded.journalDirectory), false, 'loading configuration must not create a journal');
});

test('invalid UTF8 config fails before env access and malformed certificate is sanitized', () => {
  const f = configurationFixture(); fs.appendFileSync(f.configPath, Buffer.from([0xe4, 0xb8]));
  let reads = 0; const env = new Proxy({}, { get() { reads++; throw new Error('SYNTHETIC_SECRET'); } });
  assert.throws(() => configApi.loadWorkerConfiguration({ authorization: AUTH, configPath: f.configPath, env }), { code: 'DOOR_CONFIGURATION' });
  assert.equal(reads, 0);
  const next = configurationFixture(); fs.writeFileSync(path.join(next.directory, 'synthetic-public.pem'), 'SYNTHETIC_BAD_CERTIFICATE');
  assert.throws(() => configApi.loadWorkerConfiguration({ authorization: AUTH, configPath: next.configPath, env: next.env }), error => error.code === 'DOOR_CONFIGURATION' && !/SYNTHETIC_BAD|PASSWORD|CLOUD_KEY/.test(error.message));
});

test('relay token cloud-client contract rejects16/31/257/4096 and accepts32/256', async () => {
  const transport = { async callFunction() { return { result: { code: 0, data: { job: null } } }; } };
  for (const size of [16, 31, 257, 4096]) assert.throws(() => cloudApi.createDoorCloudClient({ relayKey: 'synthetic-open-relay', token: 'S'.repeat(size), transport }), { code: 'DOOR_CLOUD_CONFIGURATION' });
  for (const size of [32, 256]) assert.deepEqual(await cloudApi.createDoorCloudClient({ relayKey: 'synthetic-open-relay', token: 'S'.repeat(size), transport }).claim(), { job: null });
  assert.throws(() => cloudApi.createDoorCloudClient({ relayKey: 'synthetic-open-relay', token: 'S'.repeat(31) + ' ', transport }), { code: 'DOOR_CLOUD_CONFIGURATION' });
});

test('relay token local-config contract has the same32..256 boundary as cloud', () => {
  const f = configurationFixture();
  for (const size of [16, 31, 257, 4096]) {
    f.env.DOOR_COMMAND_RELAY_TOKEN = 'S'.repeat(size);
    assert.throws(() => configApi.loadWorkerConfiguration({ authorization: AUTH, configPath: f.configPath, env: f.env }), { code: 'DOOR_CONFIGURATION' });
  }
  for (const size of [32, 256]) {
    f.env.DOOR_COMMAND_RELAY_TOKEN = 'S'.repeat(size);
    assert.equal(configApi.loadWorkerConfiguration({ authorization: AUTH, configPath: f.configPath, env: f.env }).token.length, size);
  }
});
