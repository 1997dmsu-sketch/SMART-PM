'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const guard = globalThis.__DSH_D_NETWORK_GUARD__;
assert.ok(guard, 'Preload the independent network guard');
const baseline = guard.assertLoadTimeClean();
const { createMain } = require('../cloudfunctions/doorCommand');
const { createMemoryStore } = require('../cloudfunctions/doorCommand/lib/store');
const { sha256 } = require('../cloudfunctions/doorCommand/lib/context');
const { accessSeed, trustedResidentFields } = require('./support/resident-access-fixtures.cjs');
test.after(() => guard.assertNoViolations(baseline, 'primary pilot uses synthetic in-memory records only'));
const clone = value => structuredClone(value);
const TOKEN = 'SYNTHETIC_PRIMARY_RELAY_TOKEN_0000000000';
const C = 'door_commands';

function fixture({ pilot = true } = {}) {
  const state = { time: 100000, actor: 'synthetic-primary-openid', appId: 'synthetic-app', serial: 0 };
  const device = { _id: 'synthetic-device-doc', deviceId: 'synthetic-gate', relayKey: 'synthetic-relay',
    doorNo: 1, bindingRevision: 1, expectedModel: 'DS-K1T671BM', platform: 'hikvision', type: 'main', houseId: 'public' };
  const scope = { deviceId: device.deviceId, relayKey: device.relayKey, doorNo: 1, bindingRevision: 1,
    userDocId: 'synthetic-primary-user', openid: state.actor, appId: state.appId, startsAt: 99000, endsAt: 160000 };
  const config = { _id: 'main', enabled: true, dispatchEnabled: true, revision: 1, ttlMs: 10000, claimTtlMs: 5000,
    ...(pilot ? { primaryPilot: clone(scope) } : {}) };
  const access = accessSeed(scope.userDocId, device);
  access.resident_access_heads.push({ ...access.resident_access_heads[0], _id: 'synthetic-other-user', userId: 'synthetic-other-user', leaseIds: ['synthetic-other-lease'] });
  access.resident_leases.push({ ...access.resident_leases[0], _id: 'synthetic-other-lease', userId: 'synthetic-other-user', contractId: 'synthetic-other-contract' });
  access.tenancy_contracts.push({ ...access.tenancy_contracts[0], _id: 'synthetic-other-contract', userId: 'synthetic-other-user', leaseId: 'synthetic-other-lease' });
  const store = createMemoryStore({ ...access, devices: [device], door_command_config: [config],
    users: [{ _id: scope.userDocId, _openid: scope.openid, ...trustedResidentFields, role: 'user' },
      { _id: 'synthetic-other-user', _openid: 'synthetic-other-openid', ...trustedResidentFields, role: 'admin' }],
    door_relays: [{ _id: scope.relayKey, relayKey: scope.relayKey, enabled: true, tokenHash: sha256(TOKEN), credentialRevision: 1, deviceIds: [device.deviceId] }] });
  const writes = [], attempted = [];
  const transaction = store.transaction.bind(store);
  const hooks = {};
  store.transaction = async work => {
    if (hooks.beforeTransaction) { const hook = hooks.beforeTransaction; delete hooks.beforeTransaction; await hook(); }
    const committed = [];
    const answer = await transaction(tx => work({ ...tx, async put(collection, id, value) {
      attempted.push({ collection, id }); committed.push({ collection, id }); return tx.put(collection, id, value);
    } }));
    writes.push(...committed); return answer;
  };
  const main = createMain({ store, cloud: { getWXContext: () => ({ OPENID: state.actor, APPID: state.appId }) },
    now: () => state.time, randomId: () => `synthetic-new-command-${++state.serial}` });
  const call = (action, fields = {}) => main({ action, ...fields });
  const relay = extra => ({ relayKey: scope.relayKey, token: TOKEN, ...extra });
  const request = (requestId = 'synthetic-new-request', extra = {}) => call('request', { deviceId: device.deviceId, requestId, ...extra });
  const claim = extra => call('claim', relay(extra));
  const begin = claimed => call('begin', relay({ commandId: claimed.job.commandId, claimId: claimed.claimId, revision: claimed.revision }));
  const report = begun => call('report', relay({ commandId: begun.job.commandId, claimId: begun.claimId, revision: begun.revision,
    outcome: 'COMMAND_ACCEPTED', httpStatus: 200, deviceStatusCode: 1, subStatusCode: 'ok' }));
  async function change(collection, id, patch) { await store.put(collection, id, { ...await store.get(collection, id), ...patch }); }
  async function setPilot(value) { const next = { ...await store.get('door_command_config', 'main') }; if (value === undefined) delete next.primaryPilot; else next.primaryPilot = clone(value); await store.put('door_command_config', 'main', next); }
  const records = async () => ({ commands: await store.find(C, {}), audit: await store.find('unlockRecords', {}) });
  const resetWrites = () => { writes.length = 0; attempted.length = 0; };
  const slotId = `active_${sha256(device.deviceId)}`;
  return { state, device, scope, config, store, writes, attempted, hooks, call, relay, request, claim, begin, report, change, setPilot, records, resetWrites, slotId };
}

async function queued(f) { const result = await f.request(); assert.equal(result.code, 0, JSON.stringify(result)); return result.data; }
async function claimed(f) { const q = await queued(f); const result = await f.claim(); assert.equal(result.code, 0, JSON.stringify(result)); assert.equal(result.data.job.commandId, q.commandId); return result.data; }
async function rejectedWithoutWrites(f, run) {
  const before = await f.records(); f.resetWrites(); const result = await run();
  assert.notEqual(result.code, 0, JSON.stringify(result)); assert.deepEqual(await f.records(), before);
  assert.deepEqual(f.attempted, []); return result;
}

test('primary account follows the original request/claim/begin/report path once without exposing pilot identity', async () => {
  const f = fixture(); const q = await queued(f);
  assert.equal(q.expiresAt, 110000, 'unchanged original command TTL');
  const commands = await f.store.find(C, {}); const trial = commands.filter(row => row.kind === 'primary-pilot');
  assert.equal(trial.length, 1); assert.equal(trial[0].commandId, q.commandId);
  const c = await f.claim(); assert.equal(c.code, 0); assert.equal(c.data.job.commandId, q.commandId);
  assert.deepEqual(Object.keys(c.data.job).sort(), ['commandId', 'deviceId', 'relayKey', 'doorNo', 'expectedModel', 'bindingRevision', 'action', 'expiresAt'].sort());
  const b = await f.begin(c.data); assert.equal(b.code, 0); assert.equal((await f.report(b.data)).code, 0);
  assert.equal((await f.claim()).data.job, null);
  assert.doesNotMatch(JSON.stringify([q, c.data, b.data]), /primaryPilot|primary-pilot|synthetic-primary-openid|synthetic-primary-user/);
  await rejectedWithoutWrites(f, () => f.request('synthetic-second-new-request'));
});

test('same requestId is idempotent before and after a result, including near the pilot end', async () => {
  const f = fixture(); const q = await queued(f); f.resetWrites();
  assert.deepEqual((await f.request()).data, q); assert.deepEqual(f.attempted, []);
  const c = (await f.claim()).data; const b = (await f.begin(c)).data; await f.report(b);
  f.state.time = f.scope.endsAt - 1; f.resetWrites();
  const replay = await f.request(); assert.equal(replay.code, 0); assert.equal(replay.data.commandId, q.commandId);
  assert.equal(replay.data.status, 'COMMAND_ACCEPTED'); assert.deepEqual(f.attempted, []);
});

test('concurrent distinct new requests consume one deterministic trial marker', async () => {
  const f = fixture(); const result = await Promise.all([f.request('synthetic-one'), f.request('synthetic-two'), f.request('synthetic-three')]);
  assert.equal(result.filter(row => row.code === 0).length, 1);
  assert.equal((await f.store.find(C, { kind: 'command' })).length, 1);
  assert.equal((await f.store.find(C, { kind: 'primary-pilot' })).length, 1);
});

test('concurrent workers claim the primary task once without selecting a second task', async () => {
  const f = fixture(); await queued(f); const result = await Promise.all([f.claim(), f.claim()]);
  assert.equal(result.filter(row => row.code === 0 && row.data.job).length, 1);
  assert.equal(result.filter(row => row.code === 0 && row.data.job === null).length, 1);
});

test('another fully qualified resident/admin is not the configured primary account', async () => {
  const f = fixture(); f.state.actor = 'synthetic-other-openid'; await rejectedWithoutWrites(f, () => f.request());
  const g = fixture({ pilot: false }); g.state.actor = 'synthetic-other-openid'; assert.equal((await g.request()).code, 0, 'negative control: other account has real synthetic access');
});

for (const [label, mutate] of [
  ['newly registered identity', f => { f.state.actor = 'synthetic-new-registration'; }],
  ['wrong trusted app ID', f => { f.state.appId = 'synthetic-other-app'; }],
  ['disabled primary user', f => f.change('users', f.scope.userDocId, { disabled: true })],
  ['revoked contract', f => f.change('tenancy_contracts', 'synthetic-contract', { status: 'revoked' })],
  ['changed device binding', f => f.change('devices', f.device._id, { bindingRevision: 2 })],
]) {
  test(`${label} cannot create a pilot task`, async () => { const f = fixture(); await mutate(f); await rejectedWithoutWrites(f, () => f.request()); });
}

test('forged pilot/user fields in client payload cannot replace trusted identity', async () => {
  for (const extra of [{ openid: 'synthetic-primary-openid' }, { userDocId: 'synthetic-primary-user' }, { primaryPilot: {} }, { primaryPilotId: 'fake' }]) {
    const f = fixture(); f.state.actor = 'synthetic-other-openid';
    assert.equal((await rejectedWithoutWrites(f, () => f.request('synthetic-request', extra))).code, 'INVALID_INPUT');
  }
});

for (const [label, patch] of [
  ['null configuration', null], ['boolean configuration', false], ['missing fields', {}],
  ['unknown fields', { extra: true }], ['zero-length window', { endsAt: 99000 }],
  ['window over thirty minutes', { endsAt: 1899001 }], ['string time', { startsAt: '99000' }],
  ['wrong door', { doorNo: 2 }], ['wrong binding revision', { bindingRevision: 2 }],
  ['wrong primary user document', { userDocId: 'synthetic-other-user' }],
  ['wrong primary openid', { openid: 'synthetic-other-openid' }],
]) {
  test(`invalid or mismatched pilot ${label} rejects without writes`, async () => {
    const f = fixture(); await f.setPilot(patch === null || patch === false ? patch : label === 'missing fields' ? patch : { ...f.scope, ...patch });
    await rejectedWithoutWrites(f, () => f.request()); await rejectedWithoutWrites(f, () => f.claim());
  });
}

test('before start and expired windows reject request/claim/begin without changing existing records', async () => {
  const f = fixture(); f.state.time = f.scope.startsAt - 1;
  await rejectedWithoutWrites(f, () => f.request()); await rejectedWithoutWrites(f, () => f.claim());
  const g = fixture(); const c = await claimed(g); g.state.time = g.scope.endsAt;
  await rejectedWithoutWrites(g, () => g.request('synthetic-second')); await rejectedWithoutWrites(g, () => g.claim()); await rejectedWithoutWrites(g, () => g.begin(c));
});

test('new request whose original TTL would outlive the window is rejected rather than shortened', async () => {
  const f = fixture(); f.state.time = f.scope.endsAt - 5000; await rejectedWithoutWrites(f, () => f.request());
});

test('old request replay preserves original UNKNOWN and does not consume this window', async () => {
  const f = fixture(); const old = { _id: 'synthetic-old-command', kind: 'command', commandId: 'synthetic-old-command',
    deviceId: f.device.deviceId, status: 'UNKNOWN_NO_RETRY', revision: 4, expiresAt: 1, receipt: { outcome: 'UNKNOWN_NO_RETRY' } };
  await f.store.put(C, old._id, old);
  const markerId = `request_${sha256(`${f.scope.openid}\0synthetic-old-request`)}`;
  await f.store.put(C, markerId, { kind: 'request', openid: f.scope.openid, deviceId: f.device.deviceId, commandId: old.commandId });
  const before = await f.records(); f.resetWrites(); const replay = await f.request('synthetic-old-request');
  assert.equal(replay.code, 0); assert.equal(replay.data.commandId, old.commandId); assert.equal(replay.data.status, 'UNKNOWN_NO_RETRY');
  assert.deepEqual(await f.records(), before); assert.deepEqual(f.attempted, []); assert.equal((await f.store.find(C, { kind: 'primary-pilot' })).length, 0);
  assert.equal((await f.request()).code, 0);
});

test('pilot claim never scans or expires old/other-account CLAIMED/EXECUTING/UNKNOWN records', async () => {
  const f = fixture(); await queued(f); const old = [];
  for (const status of ['CLAIMED', 'EXECUTING', 'UNKNOWN_NO_RETRY']) {
    const row = { _id: `synthetic-old-${status}`, kind: 'command', commandId: `synthetic-old-${status}`, relayKey: f.scope.relayKey,
      deviceId: f.device.deviceId, status, revision: 4, createdAt: 1, expiresAt: 2, claimExpiresAt: 2, openid: 'synthetic-other-openid' };
    old.push(row); await f.store.put(C, row._id, row);
  }
  const queries = []; const find = f.store.find.bind(f.store);
  f.store.find = (...args) => { queries.push(args); return find(...args); };
  assert.equal((await f.claim()).code, 0);
  for (const row of old) assert.deepEqual(await f.store.get(C, row._id), row);
  assert.equal(queries.some(([collection, filter]) => collection === C && ['CLAIMED', 'EXECUTING'].includes(filter.status)), false);
});

test('another queued record causes a closed rejection with zero writes instead of being claimed or expired', async () => {
  const f = fixture(); await queued(f);
  await f.store.put(C, 'synthetic-other-queued', { kind: 'command', commandId: 'synthetic-other-queued', relayKey: f.scope.relayKey,
    deviceId: f.device.deviceId, status: 'QUEUED', createdAt: 1, expiresAt: 2, openid: 'synthetic-other-openid' });
  await rejectedWithoutWrites(f, () => f.claim());
});

for (const patch of [{ commandId: 'synthetic-other-command' }, { kind: 'request' }, { deviceId: 'synthetic-other-gate' }, { extra: true }]) {
  test(`an inaccurate active marker blocks claim (${Object.keys(patch)[0]})`, async () => {
    const f = fixture(); await queued(f); await f.change(C, f.slotId, patch); await rejectedWithoutWrites(f, () => f.claim());
  });
}

test('a preexisting slot is never overwritten or used to expire an old task by a new pilot request', async () => {
  const f = fixture(); await f.store.put(C, f.slotId, { kind: 'active', deviceId: f.device.deviceId, commandId: 'synthetic-old-command' });
  await f.store.put(C, 'synthetic-old-command', { kind: 'command', commandId: 'synthetic-old-command', status: 'QUEUED', createdAt: 1, expiresAt: 2 });
  await rejectedWithoutWrites(f, () => f.request());
});

for (const stage of ['request', 'claim', 'begin']) {
  for (const mode of ['removed', 'changed']) {
    test(`pilot ${mode} inside the ${stage} transaction cannot fall back to generic dispatch`, async () => {
      const f = fixture(); let c;
      if (stage === 'claim') await queued(f); else if (stage === 'begin') c = await claimed(f);
      const before = await f.records(); f.resetWrites();
      f.hooks.beforeTransaction = () => f.setPilot(mode === 'removed' ? undefined : { ...f.scope, endsAt: f.scope.endsAt + 1000 });
      const result = await (stage === 'request' ? f.request() : stage === 'claim' ? f.claim() : f.begin(c));
      assert.notEqual(result.code, 0); assert.deepEqual(await f.records(), before); assert.deepEqual(f.attempted, []);
    });
  }
}

test('a pilot introduced during generic stale scan prevents writes and generic selection', async () => {
  const f = fixture({ pilot: false });
  await f.store.put(C, 'synthetic-old-executing', { kind: 'command', commandId: 'synthetic-old-executing', relayKey: f.scope.relayKey,
    deviceId: f.device.deviceId, status: 'EXECUTING', createdAt: 1, expiresAt: 2, claimExpiresAt: 2, revision: 3 });
  const find = f.store.find.bind(f.store); let added = false;
  f.store.find = async (...args) => { const rows = await find(...args); if (!added && args[0] === C && ['CLAIMED', 'EXECUTING'].includes(args[1].status)) { added = true; await f.setPilot(f.scope); } return rows; };
  await rejectedWithoutWrites(f, () => f.claim());
});

test('a removed pilot does not let its old tagged task reenter generic claim', async () => {
  const f = fixture(); await queued(f); await f.setPilot(undefined); await rejectedWithoutWrites(f, () => f.claim());
});

test('revocation after request or claim closes the new primary task without broadening eligibility', async () => {
  const f = fixture(); await queued(f); await f.change('users', f.scope.userDocId, { disabled: true }); await rejectedWithoutWrites(f, () => f.claim());
  const g = fixture(); const c = await claimed(g); await g.change('tenancy_contracts', 'synthetic-contract', { status: 'revoked' });
  const result = await g.begin(c); assert.notEqual(result.code, 0);
  assert.notEqual((await g.store.get(C, c.job.commandId)).status, 'EXECUTING');
});

test('without a pilot the normal chain remains available to other qualified residents', async () => {
  const f = fixture({ pilot: false }); f.state.actor = 'synthetic-other-openid';
  const c = await claimed(f); const b = await f.begin(c); assert.equal(b.code, 0); assert.equal((await f.report(b.data)).code, 0);
  assert.equal((await f.store.find(C, { kind: 'primary-pilot' })).length, 0);
});

test('a distinct relay/device retains the normal chain even after the unrelated pilot window expires', async () => {
  const f = fixture(); const other = { ...f.device, _id: 'synthetic-device-two', deviceId: 'synthetic-gate-two', relayKey: 'synthetic-relay-two' };
  await f.store.put('devices', other._id, other);
  for (const row of accessSeed(f.scope.userDocId, other).resident_device_bindings) await f.store.put('resident_device_bindings', row._id, row);
  await f.store.put('door_relays', other.relayKey, { _id: other.relayKey, relayKey: other.relayKey, enabled: true, tokenHash: sha256(TOKEN), credentialRevision: 1, deviceIds: [other.deviceId] });
  f.state.time = f.scope.endsAt + 1000;
  const q = await f.request('synthetic-other-relay-request', { deviceId: other.deviceId }); assert.equal(q.code, 0);
  const fields = { relayKey: other.relayKey, token: TOKEN };
  const c = await f.call('claim', fields); assert.equal(c.code, 0); assert.equal(c.data.job.deviceId, other.deviceId);
  const b = await f.call('begin', { ...fields, commandId: c.data.job.commandId, claimId: c.data.claimId, revision: c.data.revision }); assert.equal(b.code, 0);
});

for (const status of ['UNKNOWN_NO_RETRY', 'COMMAND_ACCEPTED', 'DEVICE_REJECTED', 'EXPIRED', 'INVALIDATED', 'QUEUED', 'EXECUTING']) {
  test(`begin cannot rewrite ${status} on a later configuration read failure`, async () => {
    const f = fixture({ pilot: false }); const c = await claimed(f);
    await f.change(C, c.job.commandId, { status });
    const transaction = f.store.transaction.bind(f.store);
    f.store.transaction = work => transaction(tx => work({ ...tx, async get(collection, id) {
      if (collection === 'door_command_config') throw Error('SYNTHETIC_PRIVATE_CONFIG_FAILURE');
      return tx.get(collection, id);
    } }));
    const result = await rejectedWithoutWrites(f, () => f.begin(c));
    assert.equal(result.code, 'COMMAND_NOT_CLAIMED');
    assert.equal((await f.store.get(C, c.job.commandId)).status, status);
  });
}

test('a completed pilot retires its active slot while the pilot and original request remain consumed', async () => {
  const f = fixture(); const c = await claimed(f); const b = (await f.begin(c)).data;
  assert.equal((await f.report(b)).code, 0);
  assert.equal(await f.store.get(C, f.slotId), null);
  assert.equal((await f.store.find(C, { kind: 'primary-pilot' })).length, 1);
  assert.equal((await f.store.find(C, { kind: 'request' })).length, 1);
  await rejectedWithoutWrites(f, () => f.request('synthetic-second'));
  assert.deepEqual((await f.claim()).data, { job: null });
  const oldId = b.job.commandId;
  const original = await f.store.get(C, oldId);
  f.state.time = f.scope.endsAt + 1;
  await f.setPilot({ ...f.scope, startsAt: f.state.time, endsAt: f.state.time + 30000 });
  const next = await f.request('separate-authorized-window');
  assert.equal(next.code, 0);
  assert.notEqual(next.data.commandId, oldId);
  assert.equal((await f.report(b)).code, 0);
  assert.equal((await f.store.get(C, f.slotId)).commandId, next.data.commandId);
  assert.deepEqual(await f.store.get(C, oldId), original);
});
test('an expired unclaimed pilot is recorded but never refreshed in the same window', async () => {
  const f = fixture(); const q = await queued(f);
  f.state.time = q.expiresAt;
  assert.deepEqual((await f.claim()).data, { job:null });
  assert.equal((await f.store.get(C, q.commandId)).status, 'EXPIRED');
  assert.equal(await f.store.get(C, f.slotId), null);
  assert.equal((await f.request()).data.status, 'EXPIRED');
  await rejectedWithoutWrites(f, () => f.request('second'));
});
test('a new pilot does not clear an unresolved previous execution even after its window expires', async () => {
  const f = fixture(); const c = await claimed(f); const b = (await f.begin(c)).data;
  f.state.time = f.scope.endsAt + 1;
  await f.call('getStatus', { commandId: b.job.commandId });
  assert.equal((await f.store.get(C, b.job.commandId)).status, 'UNKNOWN_NO_RETRY');
  await f.setPilot({ ...f.scope, startsAt:f.state.time, endsAt:f.state.time + 30000 });
  await rejectedWithoutWrites(f, () => f.request('second'));
  assert.equal((await f.store.get(C, f.slotId)).commandId, b.job.commandId);
});
