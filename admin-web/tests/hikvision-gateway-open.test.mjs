import test from 'node:test';
import assert from 'node:assert/strict';
import { createGatewayOpenProvider } from '../lib/hikvision-gateway-open.mjs';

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
