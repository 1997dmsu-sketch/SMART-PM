'use strict';
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
let assessDoorReadiness, readDoorReadiness, reconciliation;
const guard = globalThis.__DSH_D_NETWORK_GUARD__;
assert.ok(guard, 'Preload the independent network guard');
const networkBaseline = guard.assertLoadTimeClean();
test.after(() => guard.assertNoViolations(networkBaseline, 'door readiness uses synthetic memory readers only'));
before(async () => {
  ({ assessDoorReadiness, readDoorReadiness } = await import('../tools/door-readiness/readiness.mjs'));
  reconciliation = await import('../tools/door-reconciliation/reconciliation.mjs');
});

const target = Object.freeze({ deviceId: 'synthetic-gate', relayKey: 'synthetic-relay', doorNo: 1,
  expectedModel: 'DS-K1T671BM', bindingRevision: 7,
  devIndex: '00000000-0000-4000-8000-000000000001', registrationId: 'SYNTHETIC_GATE' });
const markerId = `active_${createHash('sha256').update(target.deviceId).digest('hex')}`;
const marker = () => ({ _id: markerId, kind: 'active', deviceId: target.deviceId, commandId: 'old-command' });
const command = status => ({ ...target, kind: 'command', commandId: 'old-command', status, revision: 4 });
const gatewayDevice = patch => ({ devIndex: target.devIndex, devMode: target.expectedModel, devStatus: 'online', activeStatus: true,
  protocolType: 'ehomeV5', EhomeParams: { EhomeID: target.registrationId }, ...patch });
const search = (devices = [gatewayDevice()], patch = {}) => ({ SearchResult: {
  totalMatches: devices.length, numOfMatches: devices.length, MatchList: devices.map(Device => ({ Device })), ...patch } });
const snapshot = () => ({ target, bindings: [{ ...target }], gatewaySearch: search(),
  activeMarkers: [], commands: [], journalPending: [] });

function fixture(value = snapshot()) {
  const calls = [], forbidden = [];
  const fail = name => () => { forbidden.push(name); throw new Error('Forbidden side effect'); };
  const readers = {
    async readBindings(query) { calls.push(['binding', query]); return value.bindings; },
    async readGatewayDevices(query) { calls.push(['gateway', query]); return value.gatewaySearch; },
    async readActiveMarkers(query) { calls.push(['marker', query]); return value.activeMarkers; },
    async readCommands(query) { calls.push(['command', query]); return value.commands; },
    async readJournalPending(query) { calls.push(['journal', query]); return value.journalPending; },
    request: fail('request'), claim: fail('claim'), begin: fail('begin'), report: fail('report'),
    put: fail('put'), update: fail('update'), delete: fail('delete'), execute: fail('execute'), release: fail('release'),
  };
  if (Object.hasOwn(value, 'reconciliations')) readers.readReconciliations = async query => {
    calls.push(['reconciliation', query]); return value.reconciliations;
  };
  if (Object.hasOwn(value, 'releases')) readers.readReleases = async query => {
    calls.push(['release', query]); return value.releases;
  };
  return { readers, calls, forbidden };
}

test('all independent clear snapshots produce read-only readiness with zero dispatch authority', async () => {
  const value = snapshot();
  const original = structuredClone(value);
  const f = fixture(value);
  const result = await readDoorReadiness({ target, readers: f.readers });
  assert.equal(result.status, 'READY');
  assert.equal(result.dispatchAuthorized, false);
  assert.equal(result.retryAllowed, false);
  assert.deepEqual(f.calls.map(([name]) => name), ['binding', 'gateway', 'marker', 'command', 'journal']);
  assert.deepEqual(f.calls[2][1], { deviceId: target.deviceId, markerId });
  assert.deepEqual(f.calls[3][1], { deviceId: target.deviceId, markerCommandId: null,
    unresolvedStatuses: ['QUEUED', 'CLAIMED', 'EXECUTING', 'UNKNOWN_NO_RETRY'] });
  assert.deepEqual(value, original);
  assert.deepEqual(f.forbidden, []);
});

for (const state of ['QUEUED', 'CLAIMED', 'EXECUTING', 'UNKNOWN_NO_RETRY']) {
  test(`empty journal cannot release an active ${state} command`, async () => {
    const value = { ...snapshot(), activeMarkers: [marker()], commands: [command(state)] };
    const f = fixture(value);
    const result = await readDoorReadiness({ target, readers: f.readers });
    assert.equal(result.status, 'BLOCKED');
    assert.ok(result.reasons.includes('DEVICE_COMMAND_UNRESOLVED'));
    assert.deepEqual(f.forbidden, []);
  });
}

test('unresolved commands also block when the active marker is absent', () => {
  assert.ok(assessDoorReadiness({ ...snapshot(), commands: [command('UNKNOWN_NO_RETRY')] }).reasons.includes('DEVICE_COMMAND_UNRESOLVED'));
});

const rejectedSnapshots = [
  ['missing binding', { bindings: [] }, 'BINDING_UNCONFIRMED'],
  ['duplicate binding', { bindings: [{ ...target }, { ...target }] }, 'BINDING_UNCONFIRMED'],
  ['binding changed', { bindings: [{ ...target, bindingRevision: 8 }] }, 'BINDING_UNCONFIRMED'],
  ['binding disabled', { bindings: [{ ...target, enabled: false }] }, 'BINDING_UNCONFIRMED'],
  ['missing gateway', { gatewaySearch: search([]) }, 'GATEWAY_UNCONFIRMED'],
  ['duplicate gateway', { gatewaySearch: search([gatewayDevice(), gatewayDevice()]) }, 'GATEWAY_UNCONFIRMED'],
  ['offline gateway', { gatewaySearch: search([gatewayDevice({ devStatus: 'offline' })]) }, 'GATEWAY_UNCONFIRMED'],
  ['inactive gateway', { gatewaySearch: search([gatewayDevice({ activeStatus: false })]) }, 'GATEWAY_UNCONFIRMED'],
  ['null gateway activation', { gatewaySearch: search([gatewayDevice({ activeStatus: null })]) }, 'GATEWAY_UNCONFIRMED'],
  ['unknown gateway activation', { gatewaySearch: search([gatewayDevice({ activeStatus: 'true' })]) }, 'GATEWAY_UNCONFIRMED'],
  ['missing gateway model', { gatewaySearch: search([gatewayDevice({ devMode: undefined })]) }, 'GATEWAY_UNCONFIRMED'],
  ['wrong gateway model', { gatewaySearch: search([gatewayDevice({ devMode: 'OTHER' })]) }, 'GATEWAY_UNCONFIRMED'],
  ['wrong gateway protocol', { gatewaySearch: search([gatewayDevice({ protocolType: 'ehomeV4' })]) }, 'GATEWAY_UNCONFIRMED'],
  ['missing gateway protocol', { gatewaySearch: search([gatewayDevice({ protocolType: undefined })]) }, 'GATEWAY_UNCONFIRMED'],
  ['wrong gateway route', { gatewaySearch: search([gatewayDevice({ devIndex: 'other' })]) }, 'GATEWAY_UNCONFIRMED'],
  ['wrong registration ID', { gatewaySearch: search([gatewayDevice({ EhomeParams: { EhomeID: 'OTHER' } })]) }, 'GATEWAY_UNCONFIRMED'],
  ['partial gateway page', { gatewaySearch: search(undefined, { totalMatches: 2 }) }, 'GATEWAY_UNCONFIRMED'],
  ['inconsistent gateway page', { gatewaySearch: search(undefined, { numOfMatches: 0 }) }, 'GATEWAY_UNCONFIRMED'],
  ['missing gateway count', { gatewaySearch: search(undefined, { totalMatches: undefined }) }, 'GATEWAY_UNCONFIRMED'],
  ['dangling active marker', { activeMarkers: [marker()] }, 'ACTIVE_COMMAND_UNCONFIRMED'],
  ['duplicate active markers', { activeMarkers: [marker(), marker()] }, 'ACTIVE_MARKER_UNCONFIRMED'],
  ['wrong marker identity', { activeMarkers: [{ ...marker(), _id: 'wrong' }], commands: [command('DEVICE_REJECTED')] }, 'ACTIVE_MARKER_MISMATCH'],
  ['wrong marker device', { activeMarkers: [{ ...marker(), deviceId: 'other' }], commands: [command('DEVICE_REJECTED')] }, 'ACTIVE_MARKER_MISMATCH'],
  ['invalid command reference', { activeMarkers: [{ ...marker(), commandId: '' }] }, 'ACTIVE_MARKER_MISMATCH'],
  ['command binding mismatch', { activeMarkers: [marker()], commands: [{ ...command('DEVICE_REJECTED'), doorNo: 2 }] }, 'COMMAND_MISMATCH'],
  ['duplicate commands', { activeMarkers: [marker()], commands: [command('DEVICE_REJECTED'), command('DEVICE_REJECTED')] }, 'COMMAND_DUPLICATE'],
  ['unknown command status', { activeMarkers: [marker()], commands: [command('unsupported')] }, 'COMMAND_STATUS_UNCONFIRMED'],
  ['journal has pending receipt', { journalPending: [{ status: 'UNKNOWN' }] }, 'JOURNAL_PENDING'],
  ['journal read missing', { journalPending: undefined }, 'JOURNAL_READ_UNCONFIRMED'],
  ['marker read missing', { activeMarkers: undefined }, 'ACTIVE_MARKER_UNCONFIRMED'],
  ['command read missing', { commands: undefined }, 'COMMAND_READ_UNCONFIRMED'],
];
for (const [name, patch, reason] of rejectedSnapshots) {
  test(`${name} fails closed without side effects`, async () => {
    const value = { ...snapshot(), ...patch };
    const direct = assessDoorReadiness(value);
    assert.equal(direct.status, 'BLOCKED');
    assert.ok(direct.reasons.includes(reason), JSON.stringify(direct));
    const f = fixture(value);
    const result = await readDoorReadiness({ target, readers: f.readers });
    assert.equal(result.status, 'BLOCKED');
    assert.deepEqual(f.forbidden, []);
  });
}

for (const name of ['readBindings', 'readGatewayDevices', 'readActiveMarkers', 'readCommands', 'readJournalPending']) {
  test(`${name} failure is reported without raw error disclosure or side effects`, async () => {
    const f = fixture();
    f.readers[name] = async () => { throw new Error('SYNTHETIC_PRIVATE_ERROR_MUST_NOT_LEAK'); };
    const result = await readDoorReadiness({ target, readers: f.readers });
    assert.equal(result.status, 'BLOCKED');
    assert.match(result.reasons[0], /READ_FAILED$/);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE_ERROR/);
    assert.deepEqual(f.forbidden, []);
  });
}

test('a known terminal marker can be checked without deleting or rewriting it', async () => {
  const value = { ...snapshot(), activeMarkers: [marker()], commands: [command('DEVICE_REJECTED')] };
  const f = fixture(value);
  assert.equal((await readDoorReadiness({ target, readers: f.readers })).status, 'READY');
  assert.deepEqual(value.activeMarkers, [marker()]);
  assert.deepEqual(value.commands, [command('DEVICE_REJECTED')]);
  assert.deepEqual(f.forbidden, []);
});

test('invalid target or absent readers cannot reach even a read dependency', async () => {
  const f = fixture();
  assert.equal((await readDoorReadiness({ target: { ...target, devIndex: '' }, readers: f.readers })).status, 'BLOCKED');
  assert.equal((await readDoorReadiness({ target })).status, 'BLOCKED');
  assert.equal(assessDoorReadiness({ journalPending: [] }).status, 'BLOCKED');
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.forbidden, []);
});

test('registration identity is optional and reports NOT_CHECKED without implying registration verification', async () => {
  const { registrationId, ...withoutRegistration } = target;
  const value = { ...snapshot(), target: withoutRegistration };
  const f = fixture(value);
  const result = await readDoorReadiness({ target: withoutRegistration, readers: f.readers });
  assert.equal(result.status, 'READY');
  assert.equal(result.registrationIdCheck, 'NOT_CHECKED');
  assert.equal(result.gatewayModelCheck, 'MATCHED');
  assert.deepEqual(f.calls[1][1], { devIndex: target.devIndex });
  assert.deepEqual(f.forbidden, []);
});

test('complete gateway pages up to twenty records are evaluated and larger pages fail closed', () => {
  const devices = [gatewayDevice(), ...Array.from({ length: 19 }, (_, index) => gatewayDevice({
    devIndex: `00000000-0000-4000-8000-${String(index + 2).padStart(12, '0')}`,
    EhomeParams: { EhomeID: `SYNTHETIC_OTHER_${index}` },
  }))];
  assert.equal(assessDoorReadiness({ ...snapshot(), gatewaySearch: search(devices) }).status, 'READY');
  devices.push(gatewayDevice({ devIndex: '00000000-0000-4000-8000-000000000021', EhomeParams: { EhomeID: 'SYNTHETIC_OTHER_20' } }));
  const blocked = assessDoorReadiness({ ...snapshot(), gatewaySearch: search(devices) });
  assert.equal(blocked.status, 'BLOCKED');
  assert.ok(blocked.reasons.includes('GATEWAY_UNCONFIRMED'));
});

test('abnormal snapshot objects fail closed without evaluating getters or proxy traps', () => {
  let accesses = 0;
  const throwOnAccess = () => { accesses++; throw new Error('Getter must not run'); };
  const getterSnapshot = Object.defineProperty({}, 'target', { get: throwOnAccess });
  const getterGateway = Object.defineProperty({}, 'SearchResult', { get: throwOnAccess });
  const getterRow = Object.defineProperty({}, 'Device', { get: throwOnAccess });
  const cycle = {};
  cycle.self = cycle;
  const sparse = Array(2);
  sparse[0] = { Device: gatewayDevice() };
  const cases = [getterSnapshot, new Proxy(snapshot(), { get: throwOnAccess }),
    { ...snapshot(), gatewaySearch: getterGateway },
    { ...snapshot(), gatewaySearch: { SearchResult: { totalMatches: 1, numOfMatches: 1, MatchList: [getterRow] } } },
    { ...snapshot(), gatewaySearch: { SearchResult: { totalMatches: 2, numOfMatches: 2, MatchList: sparse } } },
    { ...snapshot(), bindings: [cycle] }];
  for (const value of cases) {
    assert.equal(assessDoorReadiness(value).status, 'BLOCKED');
  }
  assert.equal(accesses, 0);
});

test('abnormal reader options and accessor methods fail closed without invoking them', async () => {
  let accesses = 0;
  const throwOnAccess = () => { accesses++; throw new Error('Getter must not run'); };
  const f = fixture();
  const options = Object.defineProperty({ readers: f.readers }, 'target', { get: throwOnAccess });
  assert.equal((await readDoorReadiness(options)).status, 'BLOCKED');
  Object.defineProperty(f.readers, 'readBindings', { get: throwOnAccess });
  assert.equal((await readDoorReadiness({ target, readers: f.readers })).status, 'BLOCKED');
  assert.equal((await readDoorReadiness(new Proxy({}, { get: throwOnAccess }))).status, 'BLOCKED');
  assert.equal(accesses, 0);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.forbidden, []);
});

for (const layer of ['root', 'search', 'device']) {
  for (const [name, fields] of [
    ['explicit failure', { statusCode: 3 }],
    ['unknown success code', { statusCode: 'unknown' }],
    ['offline substatus', { subStatusCode: 'theDeviceIsOffline' }],
    ['contradictory success and offline', { statusCode: 1, subStatusCode: 'theDeviceIsOffline' }],
    ['unsupported errorCode zero', { errorCode: 0 }],
    ['unsupported errorCode null', { errorCode: null }],
    ['unsupported errorCode undefined', { errorCode: undefined }],
    ['error message', { errorMsg: 'SYNTHETIC_FAILURE' }],
    ['unknown status text', { statusString: 'unknown' }],
    ['false response status', { responseStatus: false }],
    ['unfinished result', { progress: 50 }],
  ]) {
    test(`gateway ${layer} ${name} blocks despite an otherwise online complete page`, async () => {
      const gatewaySearch = search();
      const node = layer === 'root' ? gatewaySearch : layer === 'search'
        ? gatewaySearch.SearchResult : gatewaySearch.SearchResult.MatchList[0].Device;
      Object.assign(node, fields);
      const value = { ...snapshot(), gatewaySearch };
      const f = fixture(value);
      const assessed = assessDoorReadiness(value);
      assert.equal(assessed.status, 'BLOCKED');
      assert.ok(assessed.reasons.includes('GATEWAY_UNCONFIRMED'));
      assert.equal((await readDoorReadiness({ target, readers: f.readers })).status, 'BLOCKED');
      assert.deepEqual(f.forbidden, []);
    });
  }
}

test('recognized optional success fields are consistent across all three gateway layers', () => {
  const gatewaySearch = search();
  const positive = { statusCode: 1, subStatusCode: 'ok', statusString: 'OK',
    responseStatusStrg: 'OK', responseStatus: true, progress: 100 };
  for (const node of [gatewaySearch, gatewaySearch.SearchResult, gatewaySearch.SearchResult.MatchList[0].Device]) {
    Object.assign(node, positive);
  }
  const assessed = assessDoorReadiness({ ...snapshot(), gatewaySearch });
  assert.equal(assessed.status, 'READY');
  assert.equal(assessed.dispatchAuthorized, false);
});

async function releasedIncidentSnapshot() {
  const { EXPECTED_TARGET, RECONCILIATION_COLLECTIONS: collections, activeMarkerId, releaseExactActiveMarker } = reconciliation;
  const at = 1797224400000;
  const binding = { _id: 'synthetic-device-document',
    ...Object.fromEntries(['deviceId', 'relayKey', 'doorNo', 'expectedModel', 'bindingRevision'].map(key => [key, EXPECTED_TARGET[key]])),
    devIndex: target.devIndex };
  const incidentTarget = { ...binding, registrationId: target.registrationId };
  delete incidentTarget._id;
  const old = { ...EXPECTED_TARGET, kind: 'command', status: 'UNKNOWN_NO_RETRY', action: 'ordinary-open',
    deviceDocId: binding._id, createdAt: 1797130994683,
    receipt: { outcome: 'UNKNOWN_NO_RETRY', httpStatus: 403, subStatusCode: 'synthetic-original-substatus' } };
  const active = { _id: activeMarkerId(old.deviceId), kind: 'active', deviceId: old.deviceId, commandId: old.commandId };
  const rows = new Map([
    [`${collections.commands}/${old.commandId}`, structuredClone(old)],
    [`${collections.commands}/${active._id}`, structuredClone(active)],
    [`${collections.devices}/${binding._id}`, structuredClone(binding)],
  ]);
  const store = { async transaction(work) {
    const draft = structuredClone(rows);
    const answer = await work({
      async get(collection, id) { return structuredClone(draft.get(`${collection}/${id}`) ?? null); },
      async create(collection, id, value) {
        assert.ok(!draft.has(`${collection}/${id}`)); draft.set(`${collection}/${id}`, structuredClone(value));
      },
      async remove(collection, id) { draft.delete(`${collection}/${id}`); },
    });
    rows.clear(); for (const [key, value] of draft) rows.set(key, value);
    return answer;
  } };
  const authorization = { schemaVersion: 1, reference: 'synthetic-authorization', actor: 'synthetic-operator', granted: true,
    operation: 'RELEASE_EXACT_ACTIVE_MARKER', issuedAt: at - 1000, expiresAt: at + 60000,
    target: { ...EXPECTED_TARGET }, preserveOriginal: true, dispatchAuthorized: false };
  const evidence = {
    preservation: { reference: 'synthetic-preservation', sha256: 'a'.repeat(64), observedAt: at - 1000,
      originalCommandPreserved: true, originalReceiptPreserved: true, originalRequestMarkerPreserved: true,
      originalUnlockAuditPreserved: true, originalJournalPreserved: true },
    nativeDiagnosis: { reference: 'synthetic-native-correlation', sha256: 'b'.repeat(64), relation: 'CORRELATED', conclusion: 'STILL_UNKNOWN' },
    workerStop: { reference: 'synthetic-worker-stop', sha256: 'c'.repeat(64),
      scope: { instanceId: 'ins-hnngzebq', service: 'smart-pm-door-worker.service', deviceId: old.deviceId, relayKey: old.relayKey },
      observedAt: at - 500, expiresAt: at + 60000, mainPID: 0, controlGroupEmpty: true, originalProcessExited: true,
      activeState: 'inactive', subState: 'dead', inflight: 'NONE', journalPending: 0 },
  };
  const released = await releaseExactActiveMarker({ store, snapshot: { observedAt: at - 1000, command: old, binding, activeMarker: active },
    authorization, evidence, now: () => at });
  assert.equal(released.state, 'RELEASED');
  assert.deepEqual(rows.get(`${collections.commands}/${old.commandId}`), old);
  return { target: incidentTarget, bindings: [binding], gatewaySearch: search([gatewayDevice({
    devIndex: incidentTarget.devIndex, devMode: incidentTarget.expectedModel,
  })]), activeMarkers: [], commands: [old], journalPending: [],
  reconciliations: [rows.get(`${collections.reconciliations}/${released.reconciliationId}`)],
  releases: [rows.get(`${collections.releases}/${released.releaseId}`)] };
}

test('only a complete independently read audited release excludes its exact unchanged UNKNOWN', async () => {
  const value = await releasedIncidentSnapshot();
  const original = structuredClone(value);
  const f = fixture(value);
  const assessed = assessDoorReadiness(value);
  assert.equal(assessed.status, 'READY', JSON.stringify(assessed));
  const read = await readDoorReadiness({ target: value.target, readers: f.readers });
  assert.equal(read.status, 'READY', JSON.stringify(read));
  assert.equal(read.dispatchAuthorized, false);
  assert.equal(read.physicalStateVerified, false);
  assert.equal(read.retryAllowed, false);
  assert.deepEqual(f.calls.slice(-2), [['reconciliation', { deviceId: value.target.deviceId }], ['release', { deviceId: value.target.deviceId }]]);
  assert.deepEqual(value, original);
  assert.equal(value.commands[0].status, 'UNKNOWN_NO_RETRY');
  assert.deepEqual(f.forbidden, []);
});

test('missing optional audit readers preserves the historical UNKNOWN blocker', async () => {
  const value = await releasedIncidentSnapshot();
  delete value.reconciliations; delete value.releases;
  const f = fixture(value);
  const assessed = assessDoorReadiness(value);
  assert.equal(assessed.status, 'BLOCKED');
  assert.ok(assessed.reasons.includes('DEVICE_COMMAND_UNRESOLVED'));
  assert.equal((await readDoorReadiness({ target: value.target, readers: f.readers })).status, 'BLOCKED');
  assert.equal(f.calls.length, 5);
  assert.deepEqual(f.forbidden, []);
});

for (const [name, mutate] of [
  ['empty audit collections', value => { value.reconciliations = []; value.releases = []; }],
  ['missing reconciliation', value => { value.reconciliations = []; }],
  ['missing release', value => { value.releases = []; }],
  ['duplicate reconciliation', value => { value.reconciliations.push(structuredClone(value.reconciliations[0])); }],
  ['duplicate release', value => { value.releases.push(structuredClone(value.releases[0])); }],
  ['extra audit identity', value => { value.releases.push({ ...value.releases[0], _id: 'synthetic-extra-release' }); }],
  ['wrong reconciliation ID', value => { value.reconciliations[0]._id = 'synthetic-wrong-reconciliation'; }],
  ['wrong release command', value => { value.releases[0].commandId = 'synthetic-other-command'; }],
  ['changed command revision', value => { value.commands[0].revision++; }],
  ['changed execution revision', value => { value.commands[0].executionRevision++; }],
  ['changed receipt substatus', value => { value.commands[0].receipt.subStatusCode = 'different-substatus'; }],
  ['omitted receipt substatus', value => { delete value.commands[0].receipt.subStatusCode; }],
  ['extra receipt field', value => { value.commands[0].receipt.unverified = true; }],
  ['changed original document identity', value => { value.bindings[0]._id = 'different-device-document'; }],
  ['changed original binding', value => { value.bindings[0].doorNo = 2; }],
  ['physical result assertion', value => { value.releases[0].physicalStateVerified = true; }],
  ['retry assertion', value => { value.releases[0].retryAllowed = true; }],
  ['missing authorization', value => { delete value.reconciliations[0].authorization; }],
  ['unknown conclusion', value => { value.reconciliations[0].conclusion = 'REJECTION_CONFIRMED'; }],
  ['false stopped-process evidence', value => { value.reconciliations[0].evidence.workerStop.originalProcessExited = false; }],
  ['active marker still exists', value => { value.activeMarkers.push({ _id: reconciliation.activeMarkerId(value.target.deviceId),
    kind: 'active', deviceId: value.target.deviceId, commandId: value.commands[0].commandId }); }],
  ['duplicate original command', value => { value.commands.push(structuredClone(value.commands[0])); }],
  ['abnormal release collection', value => { value.releases = {}; }],
]) {
  test(`audited UNKNOWN exemption rejects ${name}`, async () => {
    const value = await releasedIncidentSnapshot(); mutate(value);
    const f = fixture(value);
    const direct = assessDoorReadiness(value);
    assert.equal(direct.status, 'BLOCKED', JSON.stringify(direct));
    assert.ok(direct.reasons.includes('DEVICE_COMMAND_UNRESOLVED'), JSON.stringify(direct));
    assert.equal((await readDoorReadiness({ target: value.target, readers: f.readers })).status, 'BLOCKED');
    assert.equal(value.commands[0].status, 'UNKNOWN_NO_RETRY');
    assert.deepEqual(f.forbidden, []);
  });
}

for (const status of ['QUEUED', 'CLAIMED', 'EXECUTING', 'UNKNOWN_NO_RETRY']) {
  test(`audited release cannot mask another ${status} command`, async () => {
    const value = await releasedIncidentSnapshot();
    value.commands.push({ ...value.commands[0], commandId: 'synthetic-other-command', status });
    const result = assessDoorReadiness(value);
    assert.equal(result.status, 'BLOCKED');
    assert.ok(result.reasons.includes('DEVICE_COMMAND_UNRESOLVED'));
  });
}

test('audited release cannot mask journal pending or read failure', async () => {
  const value = await releasedIncidentSnapshot(); value.journalPending.push({ commandId: 'synthetic-pending' });
  assert.ok(assessDoorReadiness(value).reasons.includes('JOURNAL_PENDING'));
  for (const name of ['readReconciliations', 'readReleases']) {
    const f = fixture(await releasedIncidentSnapshot());
    f.readers[name] = async () => { throw Error('SYNTHETIC_PRIVATE_AUDIT_ERROR'); };
    const result = await readDoorReadiness({ target: value.target, readers: f.readers });
    assert.equal(result.status, 'BLOCKED');
    assert.match(result.reasons[0], /READ_FAILED$/);
    assert.doesNotMatch(JSON.stringify(result), /PRIVATE/);
    assert.deepEqual(f.forbidden, []);
  }
});

test('one optional audit reader or accessor cannot authorize an exemption', async () => {
  for (const absent of ['readReconciliations', 'readReleases']) {
    const value = await releasedIncidentSnapshot(); const f = fixture(value);
    delete f.readers[absent];
    assert.equal((await readDoorReadiness({ target: value.target, readers: f.readers })).status, 'BLOCKED');
    assert.deepEqual(f.calls, []);
  }
  let getterCalls = 0;
  const value = await releasedIncidentSnapshot(); const f = fixture(value);
  Object.defineProperty(f.readers, 'readReleases', { get() { getterCalls++; throw Error('Getter must not run'); } });
  assert.equal((await readDoorReadiness({ target: value.target, readers: f.readers })).status, 'BLOCKED');
  assert.equal(getterCalls, 0);
  assert.deepEqual(f.calls, []);
});

test('abnormal audit records fail closed before invoking getters or proxy traps', async () => {
  let accesses = 0;
  const throwOnAccess = () => { accesses++; throw Error('Audit getter must not run'); };
  for (const abnormal of ['getter', 'proxy', 'cycle']) {
    const value = await releasedIncidentSnapshot();
    if (abnormal === 'getter') Object.defineProperty(value.releases[0], 'markerRemoved', { get: throwOnAccess });
    else if (abnormal === 'proxy') value.releases[0] = new Proxy(value.releases[0], { get: throwOnAccess, getPrototypeOf: throwOnAccess });
    else value.releases[0].cycle = value.releases[0];
    assert.equal(assessDoorReadiness(value).status, 'BLOCKED');
    const f = fixture(value);
    assert.equal((await readDoorReadiness({ target: value.target, readers: f.readers })).status, 'BLOCKED');
    assert.deepEqual(f.forbidden, []);
  }
  assert.equal(accesses, 0);
});

async function stoppedFixture() {
  const { reviewStoppedPrimary } = await import('../tools/door-readiness/primary-history.mjs');
  const value = await releasedIncidentSnapshot(), at = 1797224600000;
  const owner = value.commands[0];
  Object.assign(owner, { openid: 'synthetic', userDocId: 'user', appId: 'app' });
  const proof = { scope: { instanceId: 'ins-hnngzebq', service: 'smart-pm-door-worker.service',
    deviceId: owner.deviceId, relayKey: owner.relayKey }, mainPID: 0, activeState: 'inactive', subState: 'dead',
    controlGroupEmpty: true, originalProcessExited: true, journalPending: 0, inflight: 'NONE',
    observedAt: at - 300, expiresAt: at + 20000, globalActiveCounts: { QUEUED: 0, CLAIMED: 0, EXECUTING: 0 } };
  const rows = [], pins = [];
  for (const revision of [3, 4]) {
    const commandId = 'old-' + revision, createdAt = owner.createdAt - 90000;
    const command = { ...owner, commandId, _id: commandId, createdAt, claimId: 'synthetic-claim', revision,
      expiresAt: createdAt + 15000, claimExpiresAt: createdAt + 15000, updatedAt: createdAt + 17000 };
    if (revision === 3) {
      delete command.receipt; delete command.executionRevision; command.expiryRecorded = true;
    } else Object.assign(command, { receipt: { outcome: 'UNKNOWN_NO_RETRY' }, lateReceipt: false, updatedAt: createdAt + 1000 });
    value.commands.push(command);
    const requests = [{ _id: 'request_' + String(revision).repeat(64), kind: 'request', commandId,
      openid: command.openid, deviceId: command.deviceId }];
    const unlockAudit = { _id: commandId, commandId, deviceId: command.deviceId, _openid: command.openid,
      physicalStateVerified: false, success: null, status: 'unknown_no_retry' };
    const archive = JSON.stringify({ command, requests, unlockAudit });
    const journal = revision === 3 ? [null, null, null] : ['a','b','c'].map(k => k.repeat(64));
    rows.push({ commandId, archive, requests, unlockAudit, journal });
    pins.push({ commandId, createdAt, revision, archiveSha256: createHash('sha256').update(archive).digest('hex'), journal: [...journal] });
  }
  value.commands.push({ ...owner, commandId: 'later-accepted', createdAt: owner.createdAt - 20000,
    status: 'COMMAND_ACCEPTED', receipt: { outcome: 'COMMAND_ACCEPTED', httpStatus: 200, deviceStatusCode: 1, subStatusCode: 'ok' } });
  value.observation = { rows, before: proof, gatewayAt: at - 200, after: { ...proof, observedAt: at - 100 } };
  return { value, pins, review: () => reviewStoppedPrimary(value, pins, at) };
}

test('stopped primary review distinguishes no pending work from unknown physical history', async () => {
  const { value, review } = await stoppedFixture(), original = structuredClone(value);
  assert.deepEqual(review(), { scope: 'STOPPED_PRIMARY_OBSERVATION', status: 'QUIESCENT',
    reason: 'ORIGINALS_PRESERVED_NO_CURRENT_WORK', historicalOutcome: 'UNKNOWN_NO_RETRY',
    dispatchAuthorized: false, retryAllowed: false, physicalStateVerified: false });
  assert.deepEqual(value, original);
  assert.equal(assessDoorReadiness(value).status, 'BLOCKED');
});
for (const [name, change] of [
  ['other person', v => { v.commands[0].openid = 'other'; }],
  ['later result only HTTP 200', v => { delete v.commands[3].receipt.deviceStatusCode; }],
  ['no later acceptance', v => { v.commands.pop(); }],
  ['late receipt', v => { v.commands[1].receipt = { outcome: 'COMMAND_ACCEPTED' }; }],
  ['missing vs null', v => { v.commands[1].executionRevision = null; }],
  ['unexpected journal entry', v => { v.observation.rows[0].journal[0] = 'f'.repeat(64); }],
  ['journal change', v => { v.observation.rows[1].journal.pop(); }],
  ['missing old request', v => { v.observation.rows[0].requests.length = 0; }],
  ['audit change', v => { v.observation.rows[0].unlockAudit.success = true; }],
  ['stale stop', v => { v.observation.after.expiresAt -= 30000; }],
  ['invalid order', v => { v.observation.gatewayAt += 1000; }],
  ['socket', v => { v.observation.after.inflight = 'PRESENT'; }],
  ['other relay pending', v => { v.observation.after.globalActiveCounts.EXECUTING = 1; }],
  ['stale active', v => { v.activeMarkers.push(marker()); }],
  ['missing release pair', v => { v.releases = []; }],
  ['altered archive', v => { v.observation.rows[0].archive += ' '; }],
  ['wrong pin', (v, p) => { p[0].archiveSha256 = 'f'.repeat(64); }],
  ['mismatched target', v => { v.commands[1].bindingRevision++; }],
  ['pending journal', v => { v.journalPending.push({}); }],
  ['offline', v => { v.gatewaySearch.SearchResult.MatchList[0].Device.devStatus = 'offline'; }],
  ...['QUEUED','CLAIMED','EXECUTING','UNKNOWN_NO_RETRY'].map(status => [status, v =>
    v.commands.push({ ...v.commands[0], commandId: 'another', status })]),
]) test('primary history remains blocked on ' + name, async () => {
  const { value, pins, review } = await stoppedFixture();
  change(value, pins);
  assert.equal(review().status, 'BLOCKED');
});

async function historyFixture() {
  const { appendHistoryObservations, reviewAuditedHistory } = await import('../tools/door-readiness/history-audit.mjs');
  const { value, pins } = await stoppedFixture();
  const at = 1797224600000;
  let tick = at;
  const now = () => ++tick;
  const clone = structuredClone;
  const { target, bindings, commands, reconciliations, releases, observation } = value;
  const proofAt = observedAt => ({ ...clone(observation.before), observedAt, expiresAt: observedAt + 20000, relatedSockets: 0,
    gatewayExit: { devIndex: target.devIndex, doorNo: target.doorNo, action: 'ordinary-open',
      state: 'ALL_EXITED', inflightCount: 0, observedAt, evidenceSha256: 'e'.repeat(64) } });
  observation.before = proofAt(at - 300);
  observation.after = proofAt(at - 100);
  value.historyAudits = [];
  for (const row of commands) row._id = row.commandId;
  const authorization = { schemaVersion: 1, operation: 'OBSERVE_EXACT_HISTORICAL_UNKNOWNS',
    actor: 'synthetic-operator', reference: 'synthetic-separate-approval',
    granted: true, preserveOriginal: true, dispatchAuthorized: false,
    issuedAt: at - 1000, expiresAt: at + 30000, pins: clone(pins),
    target: { ...target, deviceDocId: bindings[0]._id } };
  const docs = new Map(), C = 'door_commands', hooks = {}, writes = [], phases = [];
  const insert = (collection, row) => docs.set(collection + '/' + row._id, clone(row));
  insert('devices', bindings[0]);
  for (const doc of [...commands, ...reconciliations, ...releases]) insert(C, doc);
  for (const row of observation.rows) {
    insert(C, row.requests[0]);
    insert('unlockRecords', row.unlockAudit);
  }
  const audits = () => clone([...docs.values()].filter(v => v.kind === 'door-command-history-observation'));
  const original = clone(docs);
  let chain = Promise.resolve();
  const store = {
    async observe(phase) {
      phases.push(phase);
      const live = { proof: proofAt(now()), journals: pins.map(({ commandId, journal }) => ({ commandId, journal: clone(journal) })) };
      hooks.observe?.(phase, live);
      return live;
    },
    transaction(work) {
      const run = chain.then(async () => {
        const draft = clone(docs);
        let started = false;
        const answer = await work({
          async readScope(query) {
            assert.deepEqual(query, { deviceId: target.deviceId, commandIds: pins.map(p => p.commandId) });
            const rows = [...draft.values()];
            const ids = kind => rows.filter(row => row.kind === kind).map(row => row._id).sort();
            const scope = { bindingIds: [bindings[0]._id], activeMarkerIds: ids('active'),
              historyAuditIds: ids('door-command-history-observation'), reconciliationIds: ids('door-command-reconciliation'),
              releaseIds: ids('door-command-active-release'), requestIds: ids('request'),
              unknownIds: rows.filter(row => row.status === 'UNKNOWN_NO_RETRY').map(row => row._id).sort(),
              globalActiveCounts: { QUEUED: 0, CLAIMED: 0, EXECUTING: 0 } };
            hooks.scope?.(scope);
            return scope;
          },
          async get(collection, id) {
            assert.equal(started, false);
            const value = clone(draft.get(collection + '/' + id) ?? null);
            return hooks.get ? hooks.get(collection, id, value) : value;
          },
          async create(collection, id, row) {
            started = true;
            assert.equal(collection, C);
            assert.match(id, /^history_observation_[0-9a-f]{64}$/);
            assert.equal(row._id, id);
            assert.equal(row.kind, 'door-command-history-observation');
            assert.equal(draft.has(C + '/' + id), false);
            draft.set(C + '/' + id, clone(row));
            writes.push(id);
            return hooks.ack ? hooks.ack(id, writes.length) : { _id: id, created: true };
          },
        });
        if (hooks.conflict) throw Error('SYNTHETIC_PRIVATE_TRANSACTION_CONFLICT');
        docs.clear();
        for (const [key, row] of draft) docs.set(key, row);
        return answer;
      });
      chain = run.catch(() => {});
      return run;
    },
  };
  const options = { store, snapshot: value, pins, authorization, now };
  const append = () => appendHistoryObservations(options);
  const fresh = () => ({ ...clone(value), historyAudits: audits(), observation: {
    rows: clone(observation.rows), before: proofAt(now()), gatewayAt: now(), after: proofAt(now()) } });
  const review = snapshot => reviewAuditedHistory(snapshot, pins, now());
  return { append, review, fresh, value, options, pins, authorization, original, docs, writes, phases, hooks, audits,
    advance: n => { tick += n; } };
}

test('two separate history observations are append-only, private and never authorize dispatch', async () => {
  const f = await historyFixture(), prior = structuredClone(f.value);
  const answer = await f.append();
  assert.equal(answer.state, 'RECORDED');
  assert.deepEqual(f.phases, ['BEGIN', 'BEFORE_COMMIT']);
  assert.equal(new Set(f.writes).size, 2);
  assert.equal(f.docs.size, f.original.size + 2);
  for (const [id, row] of f.original) assert.deepEqual(f.docs.get(id), row);
  assert.deepEqual(f.value, prior);
  const value = f.fresh();
  assert.equal(value.historyAudits.length, 2);
  for (const row of value.historyAudits) {
    assert.equal(row.conclusion, 'STILL_UNKNOWN');
    assert.equal(row.receiptPresent, row.revision === 4);
    assert.equal(row.executionRevisionPresent, row.revision === 4);
    assert.doesNotMatch(JSON.stringify(row), /markerRemoved|claimId|openid|userDocId|unlockAudit|httpStatus|request_/);
  }
  value.historyAudits.reverse();
  const result = f.review(value);
  assert.equal(result.status, 'QUIESCENT', JSON.stringify(result));
  assert.deepEqual([result.currentPendingCount, result.historicalUnknownCount, result.observedHistoryCount], [0, 3, 2]);
  for (const row of [answer, ...value.historyAudits, result]) {
    assert.equal(row.historicalOutcome, 'UNKNOWN_NO_RETRY');
    for (const key of ['dispatchAuthorized', 'retryAllowed', 'requeueAuthorized', 'physicalStateVerified']) assert.equal(row[key], false);
  }
  assert.equal(assessDoorReadiness(value).status, 'BLOCKED');
  const { assessAuditedDoorReadiness } = await import('../tools/door-readiness/history-audit.mjs');
  const saved = structuredClone(value);
  const current = assessAuditedDoorReadiness(value, f.pins, f.options.now());
  assert.equal(current.status, 'READY');
  assert.deepEqual(current.reasons, []);
  assert.equal(current.currentPendingCount, 0);
  assert.equal(current.historicalUnknownCount, 3);
  assert.equal(current.dispatchAuthorized, false);
  assert.equal(current.retryAllowed, false);
  assert.equal(current.physicalStateVerified, false);
  assert.deepEqual(value, saved);
  assert.equal(assessAuditedDoorReadiness(value, [], f.options.now()).status, 'BLOCKED');
  assert.equal(assessAuditedDoorReadiness(value, f.pins, value.observation.after.expiresAt).status, 'BLOCKED');
  assert.equal(f.review({ ...prior, historyAudits: f.audits() }).status, 'BLOCKED', 'requires a fresh post-commit observation');
});

test('concurrent attempts cannot create partial or duplicate history facts', async () => {
  const f = await historyFixture();
  const attempts = await Promise.allSettled([f.append(), f.append()]);
  assert.deepEqual(attempts.map(x => x.status), ['fulfilled', 'rejected']);
  await assert.rejects(f.append(), /HISTORY_SCOPE_CHANGED/);
  assert.equal(f.writes.length, 2);
  assert.equal(f.review(f.fresh()).status, 'QUIESCENT');
});

test('historical evidence is checked at recording time and live evidence must be renewed', async () => {
  const f = await historyFixture();
  await f.append();
  const stale = f.fresh();
  f.advance(40000);
  assert.equal(f.review(stale).status, 'BLOCKED');
  assert.equal(f.review(f.fresh()).status, 'QUIESCENT');
  await assert.rejects(f.append(), /HISTORY_AUTHORIZATION_EXPIRED/);
});

for (const [label, change, attempted = 0] of [
  ['missing approval', f => { delete f.options.authorization; }],
  ['legacy approval reference', f => { f.authorization.reference = 'R7'; }],
  ['reused release approval', f => { f.authorization.reference = f.value.reconciliations[0].authorization.reference; }],
  ['unrelated operation', f => { f.authorization.operation = 'RELEASE_EXACT_ACTIVE_MARKER'; }],
  ['expired approval', f => { f.authorization.expiresAt = f.authorization.issuedAt + 100; }],
  ['wrong device', f => { f.authorization.target.doorNo++; }],
  ['wrong history ID', f => { f.authorization.pins[0].commandId = f.pins[1].commandId; }],
  ['pin order differs from approval', f => { f.pins.reverse(); }],
  ['spoofed extra approval', f => { f.authorization.resolved = true; }],
  ['incomplete requests', f => { f.hooks.scope = s => { s.requestIds.pop(); }; }],
  ['extra history fact', f => { f.hooks.scope = s => { s.historyAuditIds.push('extra'); }; }],
  ['new queued work', f => { f.hooks.scope = s => { s.globalActiveCounts.QUEUED++; }; }],
  ['new unknown', f => { f.hooks.scope = s => { s.unknownIds.push('new'); }; }],
  ['new active marker', f => { f.hooks.get = (_, id, row) => id.startsWith('active_') ? { _id: id } : row; }],
  ['late receipt', f => { f.hooks.get = (_, id, row) => id === 'old-3' ? { ...row, receipt: null } : row; }],
  ['new execution revision', f => { f.hooks.get = (_, id, row) => id === 'old-3' ? { ...row, executionRevision: null } : row; }],
  ['old task mutation', f => { f.hooks.get = (_, id, row) => id === 'old-4' ? { ...row, revision: 5 } : row; }],
  ['new binding', f => { f.hooks.get = (c, _, row) => c === 'devices' ? { ...row, revision: 2 } : row; }],
  ['request mutation', f => { f.hooks.get = (_, id, row) => id.startsWith('request_') ? { ...row, extra: true } : row; }],
  ['unlock audit mutation', f => { f.hooks.get = (c, _, row) => c === 'unlockRecords' ? { ...row, success: true } : row; }],
  ['worker no longer stopped', f => { f.hooks.observe = (_, live) => { live.proof.mainPID = 1; }; }],
  ['missing gateway exit', f => { delete f.value.observation.before.gatewayExit; }],
  ['wrong gateway', f => { f.value.observation.before.gatewayExit.devIndex = 'other'; }],
  ['reused stop observation', f => { f.value.observation.after = f.value.observation.before; }],
  ['changed journal before commit', f => { f.hooks.observe = (phase, live) => {
    if (phase === 'BEFORE_COMMIT') live.journals[0].journal[0] = 'b'.repeat(64); }; }, 2],
  ['new socket before commit', f => { f.hooks.observe = (phase, live) => {
    if (phase === 'BEFORE_COMMIT') live.proof.relatedSockets = 1; }; }, 2],
  ['gateway exit unconfirmed at commit', f => { f.hooks.observe = (phase, live) => {
    if (phase === 'BEFORE_COMMIT') live.proof.gatewayExit.state = 'UNKNOWN'; }; }, 2],
  ['clock rollback', f => { f.hooks.ack = id => { f.advance(-100); return { _id: id, created: true }; }; }, 1],
  ['expired proof', f => { f.hooks.ack = id => { f.advance(21000); return { _id: id, created: true }; }; }, 1],
  ['unknown create acknowledgement', f => { f.hooks.ack = (id, n) => ({ _id: id, created: true, ...(n === 2 ? { code: 0 } : {}) }); }, 2],
  ['second create throws', f => { f.hooks.ack = (id, n) => {
    if (n === 2) throw Error('SYNTHETIC_PRIVATE_FAILURE'); return { _id: id, created: true }; }; }, 2],
  ['commit conflict', f => { f.hooks.conflict = true; }, 2],
]) test('history transaction rejects ' + label + ' with no committed changes', async () => {
  const f = await historyFixture();
  change(f);
  await assert.rejects(f.append(), error => /^HISTORY_|^GATEWAY_EXIT_/.test(error.code) && !/PRIVATE/.test(error.message));
  assert.deepEqual(f.docs, f.original);
  assert.equal(f.writes.length, attempted);
});

for (const [label, change] of [
  ['one missing history observation', v => { v.historyAudits.pop(); }],
  ['duplicated history observation', v => { v.historyAudits[1] = v.historyAudits[0]; }],
  ['extra audit', v => { v.historyAudits.push({}); }],
  ['other command', v => { v.historyAudits[0].commandId = 'other'; }],
  ['false marker removal', v => { v.historyAudits[1].markerRemoved = true; }],
  ['retry flag', v => { v.historyAudits[1].retryAllowed = true; }],
  ['tampered approval', v => { v.historyAudits[0].authorization.granted = false; }],
  ['missing old release', v => { v.releases = []; }],
  ['contradictory accepted result', v => { v.commands[3].receipt.error = 'conflict'; }],
  ['changed journal', v => { v.observation.rows[1].journal.pop(); }],
  ['changed local binding', v => { v.bindings[0].extra = 1; }],
  ['changed old revision', v => { v.commands[1].revision++; }],
  ['late result', v => { v.commands[1].receipt = { outcome: 'COMMAND_ACCEPTED' }; }],
  ['absent execution revision becomes null', v => { v.commands[1].executionRevision = null; }],
  ['false HTTP evidence', v => { v.commands[2].receipt.httpStatus = 403; }],
  ['numeric string instead of acceptance time', v => { v.commands[3].createdAt = String(v.commands[3].createdAt); }],
  ['missing new gateway proof', v => { delete v.observation.after.gatewayExit; }],
  ['pending gateway request', v => { v.observation.before.gatewayExit.inflightCount++; }],
  ['current marker', v => { v.activeMarkers.push(marker()); }],
  ['pending journal', v => { v.journalPending.push({}); }],
  ...['QUEUED', 'CLAIMED', 'EXECUTING', 'UNKNOWN_NO_RETRY'].map(status => ['new ' + status, v =>
    v.commands.push({ ...v.commands[0], _id: 'new', commandId: 'new', status })]),
]) test('read-only history review blocks ' + label, async () => {
  const f = await historyFixture();
  await f.append();
  const snapshot = f.fresh();
  change(snapshot);
  const result = f.review(snapshot);
  const { assessAuditedDoorReadiness } = await import('../tools/door-readiness/history-audit.mjs');
  const checked = assessAuditedDoorReadiness(snapshot, f.pins, f.options.now());
  assert.equal(checked.status, 'BLOCKED');
  assert.equal(checked.dispatchAuthorized, false);
  assert.equal(checked.currentPendingCount, undefined);
  assert.equal(result.status, 'BLOCKED');
  assert.equal(result.dispatchAuthorized, false);
  assert.equal(result.retryAllowed, false);
  assert.equal(result.currentPendingCount, undefined);
});

test('abnormal independent manifests cannot trigger getters or proxies in either review', async () => {
  const f = await historyFixture();
  let accesses = 0;
  const trap = () => { accesses++; throw Error('PRIVATE'); };
  Object.defineProperty(f.pins[0], 'createdAt', { get: trap });
  const { reviewStoppedPrimary } = await import('../tools/door-readiness/primary-history.mjs');
  assert.equal(reviewStoppedPrimary(f.value, f.pins, f.options.now()).status, 'BLOCKED');
  await assert.rejects(f.append(), /HISTORY_INPUT_INVALID/);
  f.pins[0] = new Proxy({}, { get: trap, getPrototypeOf: trap });
  assert.equal(f.review(f.value).status, 'BLOCKED');
  await assert.rejects(f.append(), /HISTORY_INPUT_INVALID/);
  assert.equal(accesses, 0);
});
