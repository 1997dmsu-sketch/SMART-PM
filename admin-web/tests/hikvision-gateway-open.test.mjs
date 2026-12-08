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
