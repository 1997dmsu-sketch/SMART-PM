'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const path = require('node:path');
const guard = globalThis.__DSH_D_NETWORK_GUARD__;
assert.ok(guard, 'Preload the existing independent network guard');
let baseline, createControlledDoorCommand;
test.before(async () => {
  baseline = guard.assertLoadTimeClean();
  ({ createControlledDoorCommand } = await import(pathToFileURL(path.resolve(__dirname, '../tools/door-command-adapter/controlled-open.mjs')).href));
});
test.after(() => guard.assertNoViolations(baseline, 'controlled door commands use only synthetic providers'));
const copy = value => structuredClone(value);
function fixture(options = {}) {
  const state = { time: 100000, binding: { deviceId: 'synthetic-gate', relayKey: 'synthetic-relay', doorNo: 1,
    expectedModel: 'DS-K1T671BM', bindingRevision: 3 } };
  const calls = [];
  const provider = { async execute(job) { calls.push(job); return options.result || { outcome: 'COMMAND_ACCEPTED', httpStatus: 200, deviceStatusCode: 1, cleanupStatus: 'OK' }; } };
  const runtime = createControlledDoorCommand({ binding: state.binding, provider: options.provider || provider,
    readCurrentBinding: options.read || (async () => copy(state.binding)), now: () => state.time });
  const job = extra => ({ commandId: 'synthetic-command', ...copy(state.binding), action: 'ordinary-open', expiresAt: state.time + 5000, ...extra });
  const approve = value => { const prepared = runtime.prepare(value || job()); assert.equal(prepared.outcome, 'PREPARED');
    const approval = runtime.approve(prepared.context, true); assert.equal(approval.outcome, 'APPROVED_IN_MEMORY'); return approval.token; };
  return { state, calls, provider, runtime, job, approve };
}
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }

test('configuration requires a complete binding, provider and current binding reader', () => {
  assert.throws(() => createControlledDoorCommand(), /INVALID_DOOR_ADAPTER_CONFIGURATION/);
  assert.throws(() => createControlledDoorCommand({ binding: {}, provider: { execute() {} }, readCurrentBinding() {} }), /INVALID_DOOR_ADAPTER_CONFIGURATION/);
});
test('prepare exposes only a frozen review summary and never dispatches', () => {
  const f = fixture(); const result = f.runtime.prepare(f.job());
  assert.equal(result.outcome, 'PREPARED'); assert.equal(result.executionEnabled, false);
  assert.equal(Object.isFrozen(result.context), true); assert.equal(f.calls.length, 0);
  assert.deepEqual(Object.keys(result.context).sort(), ['commandId', 'deviceId', 'doorNo', 'expectedModel', 'expiresAt'].sort());
});
test('arbitrary command, path, HTTP fields and connection data are rejected before approval', () => {
  for (const extra of [{ action: 'alwaysOpen' }, { path: '/synthetic' }, { method: 'PUT' }, { body: 'synthetic' },
    { origin: 'SYNTHETIC_PRIVATE' }, { password: 'SYNTHETIC_PRIVATE' }, { username: 'SYNTHETIC_PRIVATE' }]) {
    const f = fixture(); assert.equal(f.runtime.prepare(f.job(extra)).outcome, 'BLOCKED'); assert.equal(f.calls.length, 0);
  }
});
test('all target and binding revision fields must match the private snapshot', () => {
  for (const extra of [{ deviceId: 'other' }, { relayKey: 'other' }, { doorNo: 2 }, { expectedModel: 'OTHER' }, { bindingRevision: '3' }]) {
    const f = fixture(); assert.equal(f.runtime.prepare(f.job(extra)).outcome, 'BLOCKED'); assert.equal(f.calls.length, 0);
  }
});
test('expired, excessive TTL and invalid time inputs produce no dispatch', () => {
  for (const expiresAt of [99999, 100000, 160001, NaN, Infinity, '105000']) {
    const f = fixture(); assert.equal(f.runtime.prepare(f.job({ expiresAt })).outcome, 'BLOCKED'); assert.equal(f.calls.length, 0);
  }
});
test('foreign or forged review context cannot obtain a token', () => {
  const f = fixture(), other = fixture(); const foreign = other.runtime.prepare(other.job()).context;
  assert.equal(f.runtime.approve({}, true).outcome, 'BLOCKED'); assert.equal(f.runtime.approve(foreign, true).outcome, 'BLOCKED');
});
test('a declined review is consumed and cannot later be approved', () => {
  const f = fixture(); const context = f.runtime.prepare(f.job()).context;
  assert.equal(f.runtime.approve(context, false).code, 'REVIEW_DECLINED');
  assert.equal(f.runtime.approve(context, true).outcome, 'BLOCKED'); assert.equal(f.calls.length, 0);
});
test('one reviewed context yields at most one independent execution token', () => {
  const f = fixture(); const context = f.runtime.prepare(f.job()).context;
  assert.equal(f.runtime.approve(context, true).outcome, 'APPROVED_IN_MEMORY');
  assert.equal(f.runtime.approve(context, true).outcome, 'BLOCKED');
});
test('forged and cross-runtime tokens result in zero provider calls', async () => {
  const f = fixture(), other = fixture();
  assert.equal((await f.runtime.executeOnce({})).outcome, 'BLOCKED');
  assert.equal((await f.runtime.executeOnce(other.approve())).outcome, 'BLOCKED'); assert.equal(f.calls.length, 0);
});
test('a successful command is an acknowledgement, never physical door verification', async () => {
  const f = fixture(); const result = await f.runtime.executeOnce(f.approve());
  assert.equal(result.outcome, 'COMMAND_ACCEPTED'); assert.equal(result.physicalStateVerified, false);
  assert.equal(result.retryAllowed, false); assert.equal(f.calls.length, 1); assert.equal(Object.isFrozen(f.calls[0]), true);
});
test('concurrent calls consume the token before the awaited binding read', async () => {
  const check = deferred(); const f = fixture({ read: () => check.promise }); const token = f.approve();
  const first = f.runtime.executeOnce(token); assert.equal((await f.runtime.executeOnce(token)).outcome, 'BLOCKED');
  check.resolve(copy(f.state.binding)); assert.equal((await first).outcome, 'COMMAND_ACCEPTED'); assert.equal(f.calls.length, 1);
});
test('every changed binding field blocks the subsequent provider dispatch', async () => {
  for (const extra of [{ deviceId: 'other' }, { relayKey: 'other' }, { doorNo: 2 }, { expectedModel: 'OTHER' }, { bindingRevision: 4 }]) {
    const f = fixture(); const token = f.approve(); Object.assign(f.state.binding, extra);
    assert.equal((await f.runtime.executeOnce(token)).code, 'BINDING_CHANGED'); assert.equal(f.calls.length, 0);
    assert.equal((await f.runtime.executeOnce(token)).outcome, 'BLOCKED');
  }
});
test('binding read failure exposes no exception reason and never dispatches', async () => {
  const f = fixture({ read: async () => { throw Error('SYNTHETIC_SENSITIVE_REASON'); } });
  const result = await f.runtime.executeOnce(f.approve()); assert.equal(result.code, 'BINDING_RECHECK_UNAVAILABLE');
  assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_SENSITIVE_REASON/); assert.equal(f.calls.length, 0);
});
test('an already cancelled command never reaches the binding reader or provider', async () => {
  let reads = 0; const f = fixture({ read: async () => { reads++; return {}; } }); const signal = AbortSignal.abort();
  assert.equal((await f.runtime.executeOnce(f.approve(), { signal })).code, 'CANCELLED_BEFORE_DISPATCH');
  assert.equal(reads, 0); assert.equal(f.calls.length, 0);
});
test('cancellation while awaiting binding recheck prevents all later provider calls', async () => {
  const check = deferred(); const f = fixture({ read: () => check.promise }); const controller = new AbortController();
  const pending = f.runtime.executeOnce(f.approve(), { signal: controller.signal }); controller.abort(); check.resolve(copy(f.state.binding));
  assert.equal((await pending).code, 'CANCELLED_BEFORE_DISPATCH'); assert.equal(f.calls.length, 0);
});
test('expiry while awaiting binding recheck prevents dispatch and token reuse', async () => {
  const check = deferred(); const f = fixture({ read: () => check.promise }); const token = f.approve();
  const pending = f.runtime.executeOnce(token); f.state.time += 6000; check.resolve(copy(f.state.binding));
  assert.equal((await pending).code, 'COMMAND_EXPIRED'); assert.equal(f.calls.length, 0);
});
test('clock rollback cannot extend a pending approval or execution', async () => {
  const f = fixture(); const context = f.runtime.prepare(f.job()).context; f.state.time--;
  assert.equal(f.runtime.approve(context, true).code, 'COMMAND_EXPIRED');
  const g = fixture(); const token = g.approve(); g.state.time--;
  assert.equal((await g.runtime.executeOnce(token)).code, 'COMMAND_EXPIRED'); assert.equal(g.calls.length, 0);
});
test('a provider exception is unknown, redacted and never automatically retried', async () => {
  let sends = 0; const f = fixture({ provider: { async execute() { sends++; throw Error('SYNTHETIC_SENSITIVE_REASON'); } } }); const token = f.approve();
  const result = await f.runtime.executeOnce(token); assert.equal(result.outcome, 'UNKNOWN_NO_RETRY');
  assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_SENSITIVE_REASON/); assert.equal((await f.runtime.executeOnce(token)).outcome, 'BLOCKED'); assert.equal(sends, 1);
});
test('malformed provider results are unknown and raw fields never enter the report', async () => {
  const f = fixture({ result: { outcome: 'OPENED_PHYSICALLY', password: 'SYNTHETIC_PRIVATE' } });
  const result = await f.runtime.executeOnce(f.approve()); assert.equal(result.outcome, 'UNKNOWN_NO_RETRY');
  assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_PRIVATE|OPENED_PHYSICALLY/); assert.equal(f.calls.length, 1);
});
test('acknowledged device result survives cleanup failure without permission to retry', async () => {
  const f = fixture({ result: { outcome: 'COMMAND_ACCEPTED', cleanupStatus: 'FAILED', physicalStateVerified: true, retryAllowed: true, password: 'SYNTHETIC_PRIVATE' } });
  const result = await f.runtime.executeOnce(f.approve()); assert.equal(result.outcome, 'COMMAND_ACCEPTED');
  assert.equal(result.cleanupStatus, 'FAILED'); assert.equal(result.physicalStateVerified, false); assert.equal(result.retryAllowed, false);
  assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_PRIVATE/);
});
test('late cancellation preserves an already acknowledged send instead of suggesting a retry', async () => {
  const response = deferred(); let sends = 0; const f = fixture({ provider: { async execute() { sends++; return response.promise; } } });
  const controller = new AbortController(); const pending = f.runtime.executeOnce(f.approve(), { signal: controller.signal });
  await new Promise(resolve => setImmediate(resolve)); controller.abort(); response.resolve({ outcome: 'COMMAND_ACCEPTED' });
  const result = await pending; assert.equal(result.outcome, 'COMMAND_ACCEPTED'); assert.equal(result.cancelledAfterDispatch, true); assert.equal(sends, 1);
});
test('closing the in-memory runtime invalidates outstanding contexts and tokens', async () => {
  const f = fixture(); const token = f.approve(); f.runtime.close();
  assert.equal((await f.runtime.executeOnce(token)).outcome, 'BLOCKED'); assert.equal(f.runtime.prepare(f.job()).outcome, 'BLOCKED'); assert.equal(f.calls.length, 0);
});
test('external job mutation cannot change the frozen approved provider command', async () => {
  const f = fixture(); const job = f.job(); const token = f.approve(job); job.doorNo = 2; job.action = 'alwaysOpen';
  assert.equal((await f.runtime.executeOnce(token)).outcome, 'COMMAND_ACCEPTED'); assert.equal(f.calls[0].doorNo, 1); assert.equal(f.calls[0].action, 'ordinary-open');
});
test('a seen commandId cannot be prepared again even after the token was consumed', async () => {
  const f = fixture(); await f.runtime.executeOnce(f.approve());
  assert.equal(f.runtime.prepare(f.job()).code, 'COMMAND_ALREADY_SEEN'); assert.equal(f.calls.length, 1);
});
test('throwing and nonnumeric clocks fail closed without exposing reasons', () => {
  const f = fixture();
  for (const now of [() => NaN, () => { throw Error('SYNTHETIC_SENSITIVE_CLOCK'); }]) {
    const runtime = createControlledDoorCommand({ binding: f.state.binding, provider: f.provider, readCurrentBinding: async () => f.state.binding, now });
    const result = runtime.prepare(f.job()); assert.equal(result.outcome, 'BLOCKED'); assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_SENSITIVE/);
  }
});

test('the controlled runtime dispatches the actual Hikvision adapter contract through fake HTTP once', async () => {
  const { createHikvisionDoorProvider } = await import(pathToFileURL(path.resolve(__dirname, '../admin-web/lib/hikvision-door-open.mjs')).href);
  const requests = []; let closes = 0;
  const client = { async request(request) { requests.push(request); return { status: 200,
    body: Buffer.from('<ResponseStatus version="2.0"><statusCode>1</statusCode><statusString>OK</statusString></ResponseStatus>') }; }, close() { closes++; } };
  const provider = createHikvisionDoorProvider({ client, doorNo: 1, expectedModel: 'DS-K1T671BM' });
  const f = fixture({ provider }); const token = f.approve(); const result = await f.runtime.executeOnce(token);
  assert.equal(result.outcome, 'COMMAND_ACCEPTED'); assert.equal(result.physicalStateVerified, false);
  assert.equal(requests.length, 1); assert.equal(requests[0].method, 'PUT');
  assert.equal(requests[0].path, '/ISAPI/AccessControl/RemoteControl/door/1');
  assert.match(String(requests[0].body), /<cmd>open<\/cmd>/); assert.doesNotMatch(String(requests[0].body), /alwaysOpen/);
  assert.equal((await f.runtime.executeOnce(token)).outcome, 'BLOCKED'); assert.equal(requests.length, 1); assert.equal(closes, 1);
});

test('a changed binding prevents even the actual Hikvision adapter fake HTTP operation', async () => {
  const { createHikvisionDoorProvider } = await import(pathToFileURL(path.resolve(__dirname, '../admin-web/lib/hikvision-door-open.mjs')).href);
  let requests = 0;
  const provider = createHikvisionDoorProvider({ client: { async request() { requests++; throw Error('must not be called'); }, close() {} }, doorNo: 1, expectedModel: 'DS-K1T671BM' });
  const f = fixture({ provider }); const token = f.approve(); f.state.binding.bindingRevision++;
  assert.equal((await f.runtime.executeOnce(token)).code, 'BINDING_CHANGED'); assert.equal(requests, 0);
});
