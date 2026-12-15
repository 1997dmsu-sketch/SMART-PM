import test from 'node:test';
import assert from 'node:assert/strict';
import { createGatewayOpenProvider, buildGatewayOrdinaryOpenRequest, parseGatewayOrdinaryAcceptance, createOfficialGatewayOpenProvider } from '../lib/hikvision-gateway-open.mjs';

const doorNo = 1;
const expectedModel = 'DS-K1T671BM';
const job = { action: 'ordinary-open', doorNo, expectedModel };
const buildRequest = () => ({ method: 'POST', path: '/gateway/ordinary-open', body: Buffer.from('{}'), contentType: 'application/json' });

function fakeClient(handler, { close = async () => {} } = {}) {
  return { async request(req) { return handler(req); }, close };
}
function provider(overrides = {}) {
  return createGatewayOpenProvider({ client: fakeClient(async () => ({ status: 200, body: Buffer.alloc(0) })),
    buildRequest, parseAcceptance: () => true, doorNo, expectedModel, ...overrides });
}

test('three facts are recorded separately and never conflated', async () => {
  // HTTP 200 + gateway accepted → accepted, but physical release still unverified
  const accepted = await provider().execute(job);
  assert.equal(accepted.outcome, 'DEVICE_ACCEPTED');
  assert.equal(accepted.httpStatus, 200);
  assert.equal(accepted.gatewayAccepted, true);
  assert.equal(accepted.physicalReleaseVerified, false);

  // HTTP 200 + gateway rejected → rejected (not accepted, not unknown)
  const rejected = await provider({ parseAcceptance: () => false }).execute(job);
  assert.equal(rejected.outcome, 'REJECTED');
  assert.equal(rejected.gatewayAccepted, false);
  assert.equal(rejected.physicalReleaseVerified, false);

  // HTTP 200 + unconfirmed acceptance → unknown (never upgraded to accepted)
  const unconfirmed = await provider({ parseAcceptance: () => null }).execute(job);
  assert.equal(unconfirmed.outcome, 'UNKNOWN_NO_RETRY');
  assert.equal(unconfirmed.gatewayAccepted, null);
  assert.equal(unconfirmed.physicalReleaseVerified, false);

  // transport failure (500) → unknown, no gateway acceptance inferred
  const transport = await provider({ client: fakeClient(async () => ({ status: 500, body: Buffer.alloc(0) })) }).execute(job);
  assert.equal(transport.outcome, 'UNKNOWN_NO_RETRY');
  assert.equal(transport.httpStatus, 500);
  assert.equal(transport.gatewayAccepted, null);
});

test('the open contract is injected, never guessed', async () => {
  const calls = [];
  const p = provider({
    client: fakeClient(async (req) => { calls.push(req); return { status: 200, body: Buffer.alloc(0) }; }),
    buildRequest: (no) => ({ method: 'PUT', path: `/site/defined/open/${no}`, body: Buffer.from('site-body') }),
    parseAcceptance: (resp) => resp.status === 200,
  });
  const result = await p.execute(job);
  assert.equal(result.outcome, 'DEVICE_ACCEPTED');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/site/defined/open/1');
  // The provider itself must not impose any ISAPI path or command code.
});

test('a provider is single-use and validates its job', async () => {
  const p = provider();
  await p.execute(job);
  const replay = await p.execute(job);
  assert.equal(replay.outcome, 'REPLAY');
  assert.equal(replay.cleanupStatus, 'NOT_REQUIRED');

  const wrongDoor = await provider().execute({ ...job, doorNo: 2 });
  assert.equal(wrongDoor.outcome, 'REJECTED');
  assert.equal(wrongDoor.reason, 'INVALID_JOB');
});

test('an ill-formed injected request fails closed without a transport call', async () => {
  let called = 0;
  const p = provider({ client: fakeClient(async () => { called += 1; return { status: 200, body: Buffer.alloc(0) }; }),
    buildRequest: () => ({ method: 'POST' }) });
  const result = await p.execute(job);
  assert.equal(result.outcome, 'UNKNOWN_NO_RETRY');
  assert.equal(result.reason, 'INVALID_GATEWAY_REQUEST');
  assert.equal(called, 0);
});

test('transport errors are recorded without leaking details', async () => {
  const p = provider({ client: fakeClient(async () => { throw new Error('secret gateway detail'); }) });
  const result = await p.execute(job);
  assert.equal(result.outcome, 'UNKNOWN_NO_RETRY');
  assert.equal(result.reason, 'TRANSPORT_OR_PROTOCOL_ERROR');
  assert.doesNotMatch(JSON.stringify(result), /secret gateway detail/);
});

// ---- Official Device Gateway contract (retrieved 2026-12-08) ----

const DEV_INDEX = 'D31B2485-32A0-424D-8ED0-47F1602E6904';

test('official request contract: PUT + JSON body + devIndex query', () => {
  const req = buildGatewayOrdinaryOpenRequest({ doorNo: 1, devIndex: DEV_INDEX });
  assert.equal(req.method, 'PUT');
  assert.equal(req.path, `/ISAPI/AccessControl/RemoteControl/door/1?format=json&devIndex=${DEV_INDEX}`);
  assert.equal(req.contentType, 'application/json');
  assert.equal(req.body.toString('utf8'), '{"RemoteControlDoor":{"cmd":"open"}}');
  assert.throws(() => buildGatewayOrdinaryOpenRequest({ doorNo: 0, devIndex: DEV_INDEX }), { code: 'HIKVISION_GATEWAY_CONFIGURATION' });
  assert.throws(() => buildGatewayOrdinaryOpenRequest({ doorNo: 1, devIndex: 'not-a-uuid' }), { code: 'HIKVISION_GATEWAY_CONFIGURATION' });
});

test('official acceptance distinguishes ok from riskPassword under StatusCode=1', () => {
  const ok = parseGatewayOrdinaryAcceptance({ body: Buffer.from(JSON.stringify({ statusCode: 1, statusString: 'OK', subStatusCode: 'ok' })) });
  assert.equal(ok.accepted, true);
  assert.equal(ok.statusCode, 1);
  assert.equal(ok.subStatusCode, 'ok');
  // The historical R6/R7 predicate (statusCode===1 only) reported accepted here;
  // the fixed parser must reject riskPassword (a StatusCode=1 failure).
  const risk = parseGatewayOrdinaryAcceptance({ body: Buffer.from(JSON.stringify({ statusCode: 1, statusString: 'risk password', subStatusCode: 'riskPassword', errorCode: 268435458 })) });
  assert.equal(risk.accepted, false);
  assert.equal(risk.statusCode, 1);
  assert.equal(risk.subStatusCode, 'riskPassword');
});

test('official acceptance rejects other status codes and stays unknown otherwise', () => {
  assert.equal(parseGatewayOrdinaryAcceptance({ body: Buffer.from(JSON.stringify({ statusCode: 2, statusString: 'busy', subStatusCode: 'busy' })) }).accepted, false);
  assert.equal(parseGatewayOrdinaryAcceptance({ body: Buffer.from(JSON.stringify({ statusCode: 1, statusString: '', subStatusCode: 'unrecognized' })) }).accepted, null);
  assert.equal(parseGatewayOrdinaryAcceptance({ body: Buffer.from('not-json') }).accepted, null);
  assert.equal(parseGatewayOrdinaryAcceptance({ body: Buffer.alloc(0) }).accepted, null);
  assert.equal(parseGatewayOrdinaryAcceptance({ body: Buffer.from(JSON.stringify({ statusCode: '1', subStatusCode: 'ok' })) }).accepted, null);
});

test('official provider wires the contract and records the three levels separately', async () => {
  const calls = [];
  const p = createOfficialGatewayOpenProvider({
    client: fakeClient(async (req) => { calls.push(req); return { status: 200, body: Buffer.from(JSON.stringify({ statusCode: 1, statusString: 'OK', subStatusCode: 'ok' })) }; }),
    doorNo: 1, expectedModel, devIndex: DEV_INDEX,
  });
  const result = await p.execute(job);
  assert.equal(result.outcome, 'DEVICE_ACCEPTED');
  assert.equal(result.httpStatus, 200);
  assert.equal(result.gatewayAccepted, true);
  assert.equal(result.deviceStatusCode, 1);
  assert.equal(result.subStatusCode, 'ok');
  assert.equal(result.physicalReleaseVerified, false);
  assert.equal(calls[0].path, `/ISAPI/AccessControl/RemoteControl/door/1?format=json&devIndex=${DEV_INDEX}`);
  assert.equal(calls[0].body.toString('utf8'), '{"RemoteControlDoor":{"cmd":"open"}}');
});

const offlineReceipt = {
  errorCode: 805339143, errorMsg: 'The device is offline.', statusCode: 3,
  statusString: 'Device Error', subStatusCode: 'theDeviceIsOffline',
};

function officialResponseProvider(status, body) {
  const calls = { requests: 0, closes: 0 };
  const instance = createOfficialGatewayOpenProvider({ doorNo, expectedModel, devIndex: DEV_INDEX,
    client: fakeClient(async () => { calls.requests++; return { status, body }; },
      { close: async () => { calls.closes++; } }),
  });
  return { instance, calls };
}

test('observed HTTP403 offline receipt is an explicit rejection consumed once', async () => {
  const f = officialResponseProvider(403, Buffer.from(JSON.stringify(offlineReceipt)));
  const result = await f.instance.execute(job);
  assert.equal(result.outcome, 'REJECTED');
  assert.equal(result.httpStatus, 403);
  assert.equal(result.gatewayAccepted, false);
  assert.equal(result.deviceStatusCode, 3);
  assert.equal(result.subStatusCode, 'theDeviceIsOffline');
  assert.equal(result.physicalReleaseVerified, false);
  assert.doesNotMatch(JSON.stringify(result), /errorMsg|The device is offline/);
  assert.equal((await f.instance.execute(job)).outcome, 'REPLAY');
  assert.deepEqual(f.calls, { requests: 1, closes: 1 });
});

test('unknown, malformed, incomplete and contradictory HTTP403 responses stay unknown', async () => {
  const text = JSON.stringify(offlineReceipt);
  const missingErrorCode = { ...offlineReceipt };
  delete missingErrorCode.errorCode;
  const contradictory = [
    { statusCode: 1 }, { statusString: 'OK' }, { subStatusCode: 'ok' },
    { errorCode: 805339144 }, { errorCode: '805339143' }, { errorMsg: 'Different response' },
    { extra: true },
  ].map(change => Buffer.from(JSON.stringify({ ...offlineReceipt, ...change })));
  const bodies = [
    Buffer.alloc(0), Buffer.from('<html>Forbidden</html>'), Buffer.from('invalid-json'),
    Buffer.from(text + ' trailing'), Buffer.from(JSON.stringify([offlineReceipt])),
    Buffer.from(JSON.stringify(missingErrorCode)), Buffer.from([0xff]), Buffer.alloc(65537, 65),
    'not-a-buffer',
    Buffer.from(text.replace('{', '{"statusCode":1,')),
    Buffer.from(text.replace('{', '{"status\\u0043ode":1,')),
    Buffer.from(JSON.stringify({ statusCode: 4, subStatusCode: 'notAuthorized' })),
    ...contradictory,
  ];
  for (const body of bodies) {
    const f = officialResponseProvider(403, body);
    const result = await f.instance.execute(job);
    assert.equal(result.outcome, 'UNKNOWN_NO_RETRY');
    assert.equal(result.gatewayAccepted, null);
    assert.equal(result.physicalReleaseVerified, false);
    assert.equal((await f.instance.execute(job)).outcome, 'REPLAY');
    assert.deepEqual(f.calls, { requests: 1, closes: 1 });
  }
});

test('non-2xx never accepts a positive device body and only 403 permits the observed offline rejection', async () => {
  for (const status of [401, 403, 404, 500, 503]) {
    const success = officialResponseProvider(status, Buffer.from(JSON.stringify({ statusCode: 1, statusString: 'OK', subStatusCode: 'ok' })));
    const result = await success.instance.execute(job);
    assert.equal(result.outcome, 'UNKNOWN_NO_RETRY');
    assert.equal(result.gatewayAccepted, null);
    assert.equal(result.deviceStatusCode, 1);
    if (status !== 403) {
      const offline = officialResponseProvider(status, Buffer.from(JSON.stringify(offlineReceipt)));
      const result = await offline.instance.execute(job);
      assert.equal(result.outcome, 'UNKNOWN_NO_RETRY');
      assert.equal(result.gatewayAccepted, null);
      assert.equal(result.deviceStatusCode, 3);
      assert.equal(result.subStatusCode, 'theDeviceIsOffline');
    }
  }
});

test('generic parsers cannot make an HTTP403 response accepted or definitively rejected', async () => {
  for (const answer of [true, false, { accepted: false, statusCode: 3, subStatusCode: 'theDeviceIsOffline' }]) {
    let parses = 0;
    const p = provider({ client: fakeClient(async () => ({ status: 403, body: Buffer.from(JSON.stringify(offlineReceipt)) })),
      parseAcceptance: () => { parses++; return answer; } });
    const result = await p.execute(job);
    assert.equal(result.outcome, 'UNKNOWN_NO_RETRY');
    assert.equal(result.gatewayAccepted, null);
    assert.equal(result.deviceStatusCode, null);
    assert.equal(parses, 0);
  }
});

test('HTTP403 diagnostics retain only bounded status fields', async () => {
  const f = officialResponseProvider(403, Buffer.from(JSON.stringify({
    statusCode: 4, subStatusCode: 'notAuthorized', errorMsg: 'SYNTHETIC_PRIVATE_DETAIL',
  })));
  const result = await f.instance.execute(job);
  assert.equal(result.outcome, 'UNKNOWN_NO_RETRY');
  assert.equal(result.deviceStatusCode, 4);
  assert.equal(result.subStatusCode, 'notAuthorized');
  assert.doesNotMatch(JSON.stringify(result), /SYNTHETIC_PRIVATE_DETAIL/);
  const invalid = officialResponseProvider(403, Buffer.from(JSON.stringify({ statusCode: 10000, subStatusCode: 'SYNTHETIC PRIVATE DETAIL' })));
  const safe = await invalid.instance.execute(job);
  assert.equal(safe.deviceStatusCode, null);
  assert.equal(safe.subStatusCode, null);
});

test('documented normal completion requires all three status fields', async () => {
  for (const body of [
    { statusCode: 1, statusString: 'OK', subStatusCode: 'ok' },
    { statusCode: 1, statusString: 'OK', subStatusCode: 'ok', errorCode: 1, errorMsg: '' },
    { statusCode: 1, statusString: 'OK', subStatusCode: 'ok', errorCode: 1, requestURL: '/synthetic/request', rebootRequired: 0 },
  ]) {
    const f = officialResponseProvider(200, Buffer.from(JSON.stringify(body)));
    const result = await f.instance.execute(job);
    assert.equal(result.outcome, 'DEVICE_ACCEPTED');
    assert.equal(result.gatewayAccepted, true);
    assert.equal(result.physicalReleaseVerified, false);
  }
});

const observedCompletion = {
  statusCode: 1, subStatusCode: 'ok', statusString: 'OK', errorCode: 1, errorMsg: 'Operation completed.',
};

test('exact HTTP 200 completion message acknowledges once without exporting the message or inferring release', async () => {
  const f = officialResponseProvider(200, Buffer.from(JSON.stringify(observedCompletion)));
  assert.deepEqual(await f.instance.execute(job), {
    outcome: 'DEVICE_ACCEPTED', reason: 'GATEWAY_ACCEPTED', httpStatus: 200, gatewayAccepted: true,
    deviceStatusCode: 1, subStatusCode: 'ok', physicalReleaseVerified: false, cleanupStatus: 'OK',
  });
  assert.equal((await f.instance.execute(job)).outcome, 'REPLAY');
  assert.deepEqual(f.calls, { requests: 1, closes: 1 });
});

test('incomplete, contradictory, non-200 or near-match completion messages cannot confirm success', async () => {
  const changes = [
    ...[undefined, 2, '1'].map(statusCode => ({ statusCode })),
    ...[undefined, 'OK', 'riskPassword'].map(subStatusCode => ({ subStatusCode })),
    ...[undefined, '', 'ok', 'OK ', 'Device Error'].map(statusString => ({ statusString })),
    ...[undefined, 0, 2, '1', null].map(errorCode => ({ errorCode })),
    ...['operation completed.', 'Operation completed', 'Operation completed!', 'Operation completed. ',
      'Operation completed.\n', 'Operation completed. extra', null].map(errorMsg => ({ errorMsg })),
    { rebootRequired: 0 }, { rebootRequired: 1 }, { unexpected: true },
    { requestURL: '/synthetic/request' }, { requestURL: null },
  ];
  const cases = [
    ...changes.map(change => [200, JSON.stringify({ ...observedCompletion, ...change })]),
    ...[201, 202, 204, 403, 500].map(status => [status, JSON.stringify(observedCompletion)]),
    [200, JSON.stringify(observedCompletion).replace('{', '{"error\\u004dsg":"conflict",')],
  ];
  for (const [status, text] of cases) {
    const f = officialResponseProvider(status, Buffer.from(text));
    const result = await f.instance.execute(job);
    assert.equal(result.outcome, 'UNKNOWN_NO_RETRY');
    assert.equal(result.gatewayAccepted, null);
    assert.equal(result.physicalReleaseVerified, false);
    assert.doesNotMatch(JSON.stringify(result), /errorMsg|Operation completed/);
    assert.equal((await f.instance.execute(job)).outcome, 'REPLAY');
    assert.deepEqual(f.calls, { requests: 1, closes: 1 });
  }
});

test('contradictory, unknown or malformed normal-completion fields remain unconfirmed', async () => {
  const normal = { statusCode: 1, subStatusCode: 'ok', statusString: 'OK' };
  const objects = [
    { statusCode: 1, subStatusCode: 'ok' },
    { ...normal, statusString: 'Device Error', errorCode: 805339143, errorMsg: 'The device is offline.' },
    ...[0, 805339143, '1', null].map(errorCode => ({ ...normal, errorCode })),
    ...['Device Error', 'unknown', null, false, {}].map(statusString => ({ ...normal, statusString })),
    ...['The device is offline.', false, null].map(errorMsg => ({ ...normal, errorMsg })),
    { ...normal, requestURL: null },
    ...[1, 2, -1].map(rebootRequired => ({ ...normal, rebootRequired })),
    { ...normal, rebootRequired: '0' }, { ...normal, unrecognized: true },
    { statusCode: 3, statusString: 'OK', subStatusCode: 'theDeviceIsOffline' },
    { statusCode: 3, subStatusCode: 'ok' },
    { statusCode: 3, subStatusCode: 'theDeviceIsOffline', errorCode: 1 },
    { statusCode: 1, subStatusCode: 'riskPassword', errorCode: 1 },
    { statusCode: 9, subStatusCode: 'unknown' }, { statusCode: 3 },
    { statusCode: 3, subStatusCode: 'theDeviceIsOffline', unknownField: true },
    { statusCode: 3, subStatusCode: 'theDeviceIsOffline', errorMsg: {} },
  ];
  for (const body of objects) {
    const f = officialResponseProvider(200, Buffer.from(JSON.stringify(body)));
    const result = await f.instance.execute(job);
    assert.equal(result.outcome, 'UNKNOWN_NO_RETRY', JSON.stringify(body));
    assert.equal(result.gatewayAccepted, null);
    assert.equal(result.physicalReleaseVerified, false);
    assert.equal((await f.instance.execute(job)).outcome, 'REPLAY');
    assert.equal(f.calls.requests, 1);
  }
});

test('duplicate JSON fields cannot acknowledge a command at any HTTP status', async () => {
  const duplicateBodies = [
    '{"statusCode":3,"subStatusCode":"theDeviceIsOffline","statusCode":1,"subStatusCode":"ok"}',
    '{"statusCode":1,"subStatusCode":"ok","status\\u0043ode":1}',
    '{"statusCode":1,"subStatusCode":"ok","statusString":"Device Error","statusString":"OK"}',
    '{"statusCode":1,"subStatusCode":"ok","errorCode":805339143,"errorCode":1}',
  ];
  for (const status of [200, 403, 500]) {
    for (const text of duplicateBodies) {
      const f = officialResponseProvider(status, Buffer.from(text));
      const result = await f.instance.execute(job);
      assert.equal(result.outcome, 'UNKNOWN_NO_RETRY');
      assert.equal(result.gatewayAccepted, null);
      assert.equal(result.deviceStatusCode, null);
      assert.equal((await f.instance.execute(job)).outcome, 'REPLAY');
      assert.equal(f.calls.requests, 1);
    }
  }
});
