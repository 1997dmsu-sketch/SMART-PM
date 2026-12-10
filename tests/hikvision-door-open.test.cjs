'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const guard = globalThis.__DSH_D_NETWORK_GUARD__;
assert.ok(guard, 'Preload the independent network guard');
let baseline;
let api;
test.before(async () => {
  baseline = guard.assertLoadTimeClean();
  api = await import('../admin-web/lib/hikvision-door-open.mjs');
});
test.after(() => guard.assertNoViolations(baseline, 'ordinary-open adapter synthetic tests'));

const MODEL = 'SYNTHETIC-HK-MODEL';
const job = extra => ({ action: 'ordinary-open', doorNo: 1, expectedModel: MODEL, ...extra });
const xml = text => Buffer.from(text, 'utf8');
const status = (code = '1', label = 'OK') => ({ status: 200,
  body: xml(`<ResponseStatus version="2.0" xmlns="http://www.isapi.org/ver20/XMLSchema"><statusCode>${code}</statusCode><statusString>${label}</statusString></ResponseStatus>`) });
function fixture({ response = status(), request, close } = {}) {
  const calls = { requests: [], closes: 0 };
  const client = {
    async request(value) { calls.requests.push(value); return request ? request(value) : response; },
    close() { calls.closes++; return close?.(); },
  };
  const provider = api.createHikvisionDoorProvider({ client, doorNo: 1, expectedModel: MODEL });
  return { calls, client, provider };
}

test('ordinary-open request reproduces the public verified protocol bytes and fixed PUT route', () => {
  const request = api.buildOrdinaryOpenRequest(1);
  assert.equal(request.method, 'PUT'); assert.equal(request.path, '/ISAPI/AccessControl/RemoteControl/door/1');
  assert.equal(request.contentType, 'application/xml');
  assert.equal(request.body.length, 153);
  assert.equal(createHash('sha256').update(request.body).digest('hex'), '1c0d0202814128bd8d53980f29f4464d1b62d7f2cfb6e8a983b2e75aaf6588c6');
  assert.match(request.body.toString(), /<cmd>open<\/cmd>/); assert.doesNotMatch(request.body.toString(), /alwaysOpen|close|password|employeeNo/);
});

test('door number is bounded integer only and each prepared body is independent', () => {
  for (const value of [undefined, null, '1', 0, 65536, -1, 1.5, NaN, Infinity]) assert.throws(() => api.buildOrdinaryOpenRequest(value), { code: 'HIKVISION_DOOR_CONFIGURATION' });
  assert.match(api.buildOrdinaryOpenRequest(65535).path, /\/65535$/);
  const first = api.buildOrdinaryOpenRequest(1); first.body.fill(0);
  assert.match(api.buildOrdinaryOpenRequest(1).body.toString(), /<cmd>open<\/cmd>/);
});

test('valid XML code1 and OK acknowledges the device only, never physical opening', async () => {
  const f = fixture(); const result = await f.provider.execute(job());
  assert.equal(result.outcome, 'DEVICE_ACCEPTED'); assert.equal(result.deviceStatusCode, 1);
  assert.equal(result.physicalStateVerified, false); assert.equal(result.cleanupStatus, 'OK');
  assert.equal(f.calls.requests.length, 1); assert.equal(f.calls.closes, 1);
});

test('valid unnamespaced XML status1 without a statusString is accepted only with 2xx', async () => {
  const f = fixture({ response: { status: 204, body: xml('<ResponseStatus><statusCode>1</statusCode></ResponseStatus>') } });
  assert.equal((await f.provider.execute(job())).outcome, 'DEVICE_ACCEPTED');
});

test('concurrent/repeated execute calls consume before the first await and never resend', async () => {
  let finish; const f = fixture({ request: () => new Promise(resolve => { finish = resolve; }) });
  const first = f.provider.execute(job());
  const replay = await f.provider.execute(job());
  assert.equal(replay.outcome, 'REPLAY'); assert.equal(f.calls.requests.length, 1);
  finish(status()); assert.equal((await first).outcome, 'DEVICE_ACCEPTED');
  assert.equal((await f.provider.execute(job())).outcome, 'REPLAY');
  assert.equal(f.calls.requests.length, 1); assert.equal(f.calls.closes, 1);
});

test('action, door and model must match; rejection consumes the instance with zero requests', async () => {
  for (const input of [null, [], {}, job({ action: 'always-open' }), job({ doorNo: '1' }), job({ doorNo: 2 }), job({ expectedModel: 'SYNTHETIC-OTHER-MODEL' })]) {
    const f = fixture(); assert.equal((await f.provider.execute(input)).outcome, 'REJECTED');
    assert.equal((await f.provider.execute(job())).outcome, 'REPLAY');
    assert.equal(f.calls.requests.length, 0); assert.equal(f.calls.closes, 1);
  }
});

test('caller operation or connection overrides are rejected rather than forwarded', async () => {
  for (const [key, value] of Object.entries({ method: 'DELETE', path: '/synthetic/other', body: 'synthetic-command', contentType: 'application/json', headers: {}, origin: 'SYNTHETIC_ORIGIN', password: 'SYNTHETIC_PASSWORD' })) {
    const f = fixture(); assert.equal((await f.provider.execute(job({ [key]: value }))).outcome, 'REJECTED');
    assert.equal(f.calls.requests.length, 0);
  }
});

test('job accessors are not invoked and allowed routing metadata never reaches request bytes', async () => {
  let touched = 0; const input = job(); Object.defineProperty(input, 'action', { get() { touched++; throw new Error('SYNTHETIC_SECRET_REASON'); } });
  const f = fixture(); assert.equal((await f.provider.execute(input)).outcome, 'REJECTED'); assert.equal(touched, 0);
  const next = fixture(); await next.provider.execute(job({ commandId: 'synthetic-command', relayKey: 'synthetic-relay', bindingRevision: 'synthetic-r1' }));
  assert.doesNotMatch(JSON.stringify(next.calls.requests), /synthetic-command|synthetic-relay|synthetic-r1/);
});

test('valid device-negative XML is rejected and never triggers a retry', async () => {
  const f = fixture({ response: { ...status('4', 'Invalid Operation'), status: 403 } });
  const result = await f.provider.execute(job());
  assert.equal(result.outcome, 'REJECTED'); assert.equal(result.deviceStatusCode, 4); assert.equal(result.httpStatus, 403);
  assert.equal(f.calls.requests.length, 1); assert.equal((await f.provider.execute(job())).outcome, 'REPLAY');
});

test('HTTP200 without a device status is UNKNOWN, preserving the historical no-retry boundary', async () => {
  const f = fixture({ response: { status: 200, body: xml('<ResponseStatus><statusString>OK</statusString></ResponseStatus>') } });
  const result = await f.provider.execute(job());
  assert.equal(result.outcome, 'UNKNOWN_NO_RETRY'); assert.equal(result.deviceStatusCode, null); assert.equal(f.calls.requests.length, 1);
});

test('non-2xx with a positive device code is never accepted', async () => {
  for (const httpStatus of [301, 401, 500, undefined, '200']) {
    const f = fixture({ response: { ...status(), status: httpStatus } });
    assert.equal((await f.provider.execute(job())).outcome, 'UNKNOWN_NO_RETRY'); assert.equal(f.calls.requests.length, 1);
  }
});

test('duplicate, malformed, alternate-root and contradictory XML cannot acknowledge opening', async () => {
  for (const text of [
    '<ResponseStatus><statusCode>1</statusCode><statusCode>1</statusCode></ResponseStatus>',
    '<ResponseStatus><statusCode>1</statusCode><statusString>ERROR</statusString></ResponseStatus>',
    '<ResponseStatus><statusCode>1</other></ResponseStatus>', '<Other><statusCode>1</statusCode></Other>',
    '<!DOCTYPE x [<!ENTITY secret "SYNTHETIC_SECRET">]><ResponseStatus><statusCode>1</statusCode></ResponseStatus>',
    '<ResponseStatus><nested><statusCode>1</statusCode></nested></ResponseStatus>',
    '<ResponseStatus><statusCode>1</statusCode><statusString>OK&invalid;</statusString></ResponseStatus>',
    '<ResponseStatus xmlns="synthetic:other"><statusCode>1</statusCode></ResponseStatus>',
    '<ResponseStatus><statusCode>01</statusCode></ResponseStatus>',
  ]) {
    const f = fixture({ response: { status: 200, body: xml(text) } });
    assert.equal((await f.provider.execute(job())).outcome, 'UNKNOWN_NO_RETRY'); assert.equal(f.calls.requests.length, 1);
  }
});

test('invalid UTF8, empty, nonbuffer and oversized response bodies remain unknown', async () => {
  for (const body of [Buffer.from([0xe4, 0xb8]), Buffer.alloc(0), 'SYNTHETIC_BODY', Buffer.alloc(65537, 65)]) {
    const f = fixture({ response: { status: 200, body } });
    assert.equal((await f.provider.execute(job())).outcome, 'UNKNOWN_NO_RETRY');
  }
});

test('timeout or sensitive transport exception is sanitized and never retried', async () => {
  for (const code of ['HIKVISION_TIMEOUT', 'HIKVISION_TLS_PIN', 'SYNTHETIC_TRANSPORT']) {
    const f = fixture({ request: () => { throw Object.assign(new Error('SYNTHETIC_PASSWORD_ORIGIN_RAW_BODY'), { code }); } });
    const result = await f.provider.execute(job());
    assert.equal(result.outcome, 'UNKNOWN_NO_RETRY'); assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_PASSWORD|ORIGIN|RAW_BODY|stack/);
    assert.equal((await f.provider.execute(job())).outcome, 'REPLAY'); assert.equal(f.calls.requests.length, 1); assert.equal(f.calls.closes, 1);
  }
});

test('cleanup throw/rejection preserves an acknowledged result and closes only once', async () => {
  for (const close of [() => { throw new Error('SYNTHETIC_CLEANUP_SECRET'); }, () => Promise.reject(new Error('SYNTHETIC_CLEANUP_SECRET'))]) {
    const f = fixture({ close }); const result = await f.provider.execute(job());
    assert.equal(result.outcome, 'DEVICE_ACCEPTED'); assert.equal(result.cleanupStatus, 'FAILED');
    assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_CLEANUP_SECRET/);
    await f.provider.execute(job()); assert.equal(f.calls.closes, 1); assert.equal(f.calls.requests.length, 1);
  }
});

test('cleanup that never settles is bounded without repeating device execution', async () => {
  const f = fixture({ close: () => new Promise(() => {}) }); const result = await f.provider.execute(job());
  assert.equal(result.outcome, 'DEVICE_ACCEPTED'); assert.equal(result.cleanupStatus, 'FAILED');
  assert.equal(f.calls.requests.length, 1); assert.equal(f.calls.closes, 1);
});

test('captured client methods cannot be replaced after provider construction', async () => {
  const f = fixture(); f.client.request = () => { throw new Error('SYNTHETIC_REPLACEMENT'); };
  f.client.close = () => { throw new Error('SYNTHETIC_REPLACEMENT'); };
  assert.equal((await f.provider.execute(job())).outcome, 'DEVICE_ACCEPTED'); assert.equal(f.calls.closes, 1);
});

test('real pinned factory rejects missing certificate locally; no request or TLS is started', () => {
  assert.throws(() => api.createPinnedHikvisionDoorProvider({ origin: 'https://127.0.0.1', username: 'synthetic-user', password: 'SYNTHETIC_PASSWORD' }, { doorNo: 1, expectedModel: MODEL }), { code: 'HIKVISION_CONFIGURATION' });
  assert.throws(() => api.createHikvisionDoorProvider({ client: { request() {} }, doorNo: 1, expectedModel: MODEL }), { code: 'HIKVISION_DOOR_CONFIGURATION' });
  assert.throws(() => api.createHikvisionDoorProvider({ client: { request() {}, close() {} }, doorNo: 1, expectedModel: ' ' }), { code: 'HIKVISION_DOOR_CONFIGURATION' });
});
