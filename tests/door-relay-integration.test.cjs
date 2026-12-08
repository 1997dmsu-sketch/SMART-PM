'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { accessSeed, trustedResidentFields } = require('./support/resident-access-fixtures.cjs');
const guard = globalThis.__DSH_D_NETWORK_GUARD__;
assert.ok(guard, 'Preload the independent network guard before all business modules');
guard.assertLoadTimeClean();
assert.equal(guard.selfTest().ok, true);
const baseline = guard.snapshot();
const { createMain } = require('../cloudfunctions/doorCommand');
const { createMemoryStore, } = require('../cloudfunctions/doorCommand/lib/store');
const { COLLECTIONS } = require('../cloudfunctions/doorCommand/lib/service');
const { sha256 } = require('../cloudfunctions/doorCommand/lib/context');
let runDoorWorkerOnce, createDoorCloudClient, createDoorJournal, createGatewayOpenProvider, buildGatewayOrdinaryOpenRequest, parseGatewayOrdinaryAcceptance;
test.before(async () => {
  const load = file => import(pathToFileURL(path.resolve(__dirname, '..', file)).href);
  ({ runDoorWorkerOnce } = await load('tools/door-command-worker/worker-runtime.mjs'));
  ({ createDoorCloudClient } = await load('tools/door-command-worker/cloud-client.mjs'));
  ({ createDoorJournal } = await load('tools/door-command-worker/journal.mjs'));
  ({ createGatewayOpenProvider, buildGatewayOrdinaryOpenRequest, parseGatewayOrdinaryAcceptance } = await load('admin-web/lib/hikvision-gateway-open.mjs'));
  guard.assertNoViolations(baseline, 'integrated cloud/worker/provider imports');
});
test.after(() => guard.assertNoViolations(baseline, 'integrated synthetic cloud and fake device only'));
const TOKEN = 'SYNTHETIC_INTEGRATION_TOKEN_ONLY_123456';
const RELAY = 'synthetic-integration-relay';
const DEVICE = 'synthetic-integration-gate';
const OWNER = 'synthetic-integration-owner';
function fixture({ bindingRevision = 1 } = {}) {
  const state = { now: 1000000, serial: 0, failDevice: false, loseReportOnce: false, beforeBegin: null };
  const calls = { cloud: [], device: [], factories: 0 };
  const binding = { deviceId: DEVICE, relayKey: RELAY, doorNo: 1, expectedModel: 'DS-K1T671BM', bindingRevision };
  const device = { _id: 'synthetic-device-document', ...binding, platform: 'hikvision', type: 'main', houseId: 'public', deviceName: '合成大门' };
  const store = createMemoryStore({
    ...accessSeed('synthetic-owner-document', device),
    [COLLECTIONS.config]: [{ _id: 'main', enabled: true, dispatchEnabled: true, revision: 1, ttlMs: 15000, claimTtlMs: 10000 }],
    [COLLECTIONS.devices]: [{ _id: 'synthetic-device-document', ...binding, platform: 'hikvision', type: 'main', houseId: 'public', deviceName: '合成大门' }],
    [COLLECTIONS.users]: [{ _id: 'synthetic-owner-document', _openid: OWNER, ...trustedResidentFields, role: 'user', houses: [] }],
    [COLLECTIONS.relays]: [{ _id: RELAY, relayKey: RELAY, enabled: true, credentialRevision: 1, tokenHash: sha256(TOKEN), deviceIds: [DEVICE] }],
  });
  const main = createMain({ store, cloud: { getWXContext: () => ({ OPENID: OWNER, APPID: 'synthetic-app' }) },
    now: () => state.now, randomId: () => `synthetic-command-${++state.serial}` });
  const transport = { async callFunction({ name, data }) {
    assert.equal(name, 'doorCommand'); calls.cloud.push(data.action);
    if (data.action === 'begin' && state.beforeBegin) await state.beforeBegin();
    const result = await main(data);
    if (data.action === 'report' && state.loseReportOnce) { state.loseReportOnce = false; throw Error('SYNTHETIC_LOST_REPORT_REPLY'); }
    return { result };
  } };
  const cloud = createDoorCloudClient({ transport, relayKey: RELAY, token: TOKEN });
  const parent = process.env.DOOR_RELAY_FIXTURE_ROOT || os.tmpdir();
  const directory = path.join(parent, `door-relay-e2e-${randomUUID()}`);
  fs.mkdirSync(directory, { recursive: false });
  // File IO is native. Directory-handle fsync is explicitly simulated here;
  // these Windows tests do not prove Linux crash durability or real CloudBase.
  const dirs = new Map(); let serial = -100;
  const io = Object.assign(Object.create(fs), {
    openSync(name, flags, mode) {
      if (name === directory || name === path.dirname(directory)) { const fd = serial--; dirs.set(fd, name); return fd; }
      return fs.openSync(name, flags, mode);
    },
    fstatSync(fd, options) { return dirs.has(fd) ? fs.lstatSync(dirs.get(fd), options) : fs.fstatSync(fd, options); },
    fsyncSync(fd) { if (!dirs.has(fd)) fs.fsyncSync(fd); },
    closeSync(fd) { if (dirs.has(fd)) dirs.delete(fd); else fs.closeSync(fd); },
  });
  const journal = createDoorJournal({ directory, fs: io });
  const providerFactory = job => {
    calls.factories++;
    assert.equal(journal.read(job).status, 'UNKNOWN', 'permanent SEND_STARTED exists before provider construction');
    return createGatewayOpenProvider({ doorNo: job.doorNo, expectedModel: job.expectedModel,
      buildRequest: (no) => buildGatewayOrdinaryOpenRequest({ doorNo: no, devIndex: 'D31B2485-32A0-424D-8ED0-47F1602E6904' }),
      parseAcceptance: parseGatewayOrdinaryAcceptance,
      client: { async request(request) {
        calls.device.push({ method: request.method, path: request.path, body: request.body.toString('utf8') });
        if (state.failDevice) throw Error('SYNTHETIC_DEVICE_RESULT_UNCONFIRMED');
        return { status: 200, body: Buffer.from(JSON.stringify({ statusCode: 1, statusString: 'OK', subStatusCode: 'ok' })) };
      }, close() {} } });
  };
  const run = (changes = {}) => runDoorWorkerOnce({ authorization: 'EXECUTE_ONE_ISSUED_COMMAND', binding, cloud,
    journal, providerFactory, now: () => state.now, ...changes });
  const request = (requestId = 'synthetic-integration-request') => main({ action: 'request', deviceId: DEVICE, requestId });
  return { state, calls, store, binding, main, cloud, journal, directory, io, run, request };
}
test('queued request traverses actual service, client, worker, adapter, journal and provider exactly once', async () => {
  const f = fixture(); const queued = await f.request(); assert.equal(queued.code, 0); assert.equal(queued.data.status, 'QUEUED');
  const result = await f.run(); assert.equal(result.exitCode, 0); assert.equal(result.outcome, 'COMMAND_ACCEPTED');
  assert.equal(result.physicalStateVerified, false); assert.equal(result.retryAllowed, false);
  assert.equal(f.calls.device.length, 1); assert.equal(f.calls.device[0].method, 'PUT');
  assert.equal(f.calls.device[0].path, '/ISAPI/AccessControl/RemoteControl/door/1?format=json&devIndex=D31B2485-32A0-424D-8ED0-47F1602E6904');
  assert.equal(f.calls.device[0].body, '{"RemoteControlDoor":{"cmd":"open"}}'); assert.equal(f.calls.factories, 1);
  const final = await f.main({ action: 'getStatus', commandId: queued.data.commandId });
  assert.equal(final.data.status, 'COMMAND_ACCEPTED'); assert.equal(final.data.physicalStateVerified, false);
  const audit = await f.store.find(COLLECTIONS.audit, {});
  assert.equal(audit.length, 1); assert.equal(audit[0].status, 'command_accepted'); assert.equal(audit[0].source, 'miniprogram');
  assert.equal(f.journal.pending().length, 0); assert.equal((await f.run()).outcome, 'IDLE'); assert.equal(f.calls.device.length, 1);
});
test('safe string binding revision remains exact through every composed layer', async () => {
  const f = fixture({ bindingRevision: 'synthetic-revision-v1' }); await f.request();
  const result = await f.run(); assert.equal(result.outcome, 'COMMAND_ACCEPTED'); assert.equal(result.exitCode, 0);
  assert.equal(f.calls.device.length, 1);
});
test('permission revocation at begin stops before journal reservation and device construction', async () => {
  const f = fixture(); await f.request();
  f.state.beforeBegin = async () => { const user = await f.store.get(COLLECTIONS.users, 'synthetic-owner-document');
    await f.store.put(COLLECTIONS.users, user._id, { ...user, disabled: true }); };
  const result = await f.run(); assert.notEqual(result.exitCode, 0); assert.equal(f.calls.factories, 0);
  assert.equal(f.calls.device.length, 0); assert.deepEqual(fs.readdirSync(f.directory), []);
});
test('lost report acknowledgement recovers only the receipt, never repeats a device request', async () => {
  const f = fixture(); await f.request(); f.state.loseReportOnce = true;
  const first = await f.run(); assert.equal(first.reportStatus, 'PENDING'); assert.equal(f.calls.device.length, 1);
  const reopened = createDoorJournal({ directory: f.directory, fs: f.io });
  const second = await f.run({ journal: reopened }); assert.equal(second.reportStatus, 'ACKNOWLEDGED'); assert.equal(second.recovery, true);
  assert.equal(f.calls.device.length, 1); assert.equal(f.calls.factories, 1);
  assert.deepEqual(f.calls.cloud, ['claim','begin','report','report']);
});
test('unknown device result is retained and blocks new cloud commands without auto-retry', async () => {
  const f = fixture(); await f.request(); f.state.failDevice = true;
  const first = await f.run(); assert.equal(first.outcome, 'UNKNOWN_NO_RETRY'); assert.equal(f.calls.device.length, 1);
  const next = await f.request('synthetic-second-request'); assert.equal(next.code, 'DEVICE_COMMAND_UNRESOLVED');
  const restarted = await f.run(); assert.equal(restarted.outcome, 'IDLE'); assert.equal(f.calls.device.length, 1);
});
test('concurrent workers share the authoritative claim and cannot both send', async () => {
  const f = fixture(); await f.request(); const results = await Promise.all([f.run(), f.run()]);
  assert.equal(results.filter(value => value.outcome === 'COMMAND_ACCEPTED').length, 1);
  assert.equal(f.calls.device.length, 1); assert.equal(f.calls.factories, 1);
});
test('disabled service creates no job and worker never constructs a provider', async () => {
  const f = fixture(); const config = await f.store.get(COLLECTIONS.config, 'main');
  await f.store.put(COLLECTIONS.config, 'main', { ...config, dispatchEnabled: false });
  assert.equal((await f.request()).code, 'EXECUTION_DISABLED'); assert.notEqual((await f.run()).exitCode, 0);
  assert.equal(f.calls.device.length, 0); assert.equal(f.calls.factories, 0);
});
