import net from 'node:net';
import tls from 'node:tls';
import http from 'node:http';
import https from 'node:https';
import http2 from 'node:http2';
import dns from 'node:dns';
import dgram from 'node:dgram';
import { syncBuiltinESMExports } from 'node:module';
import { installFakeTransport } from '../../admin-web/tests/fixtures/face-readonly-fake-transport.mjs';
import { sessionResponses } from '../../admin-web/tests/fixtures/face-readonly-session-synthetic.mjs';

// This guard deliberately has no restore operation and retains no real network
// function. A process that has installed it must exit to regain networking.
const guards = new WeakMap();
let processGuard;
const blocked = () => Object.assign(new Error('Manual synthetic network operation stopped.'), { code: 'MANUAL_SYNTHETIC_NETWORK_BLOCKED' });
function stateFor(handle) {
  const state = guards.get(handle);
  if (!state) throw blocked();
  return state;
}
function identitiesMatch(state, includeFake = true) {
  for (const item of state.denials) {
    if (state.fake && !state.fakeClosed && (item.target === tls && item.key === 'connect' || item.target === https && item.key === 'request')) continue;
    if (item.target[item.key] !== item.value) return false;
  }
  return !includeFake || !state.fake || tls.connect === state.fakeTls && https.request === state.fakeHttps;
}
function closeFake(state) {
  if (!state.fake || state.fakeClosed) return;
  state.fakeClosed = true;
  state.closeFake(); // The fixture restores the deny functions it captured.
  syncBuiltinESMExports();
}
function trip(state, label, realAttempt) {
  if (realAttempt) state.denied[label] = (state.denied[label] ?? 0) + 1;
  else state.integrityFailures += 1;
  state.tripped = true;
  // Abort synchronously before destroying any queued fake requests.
  if (!state.controller.signal.aborted) state.controller.abort();
  closeFake(state);
}
export function installManualNetworkGuard() {
  if (processGuard) throw blocked();
  const handle = Object.freeze(Object.create(null));
  const state = { denials: [], denied: Object.create(null), integrityFailures: 0,
    controller: new AbortController(), fake: null, fakeClosed: false, tripped: false, closeFake: null };
  guards.set(handle, state);
  processGuard = handle;
  const replace = (target, key, label) => {
    if (!target || typeof target[key] !== 'function') return;
    const value = function manualSyntheticDeny() { trip(state, label, true); throw blocked(); };
    target[key] = value;
    state.denials.push({ target, key, value });
  };
  for (const key of ['connect', 'createConnection', 'createServer']) replace(net, key, `net.${key}`);
  replace(net.Socket.prototype, 'connect', 'net.Socket.connect');
  replace(net.Server.prototype, 'listen', 'net.Server.listen');
  for (const key of ['connect', 'createServer']) replace(tls, key, `tls.${key}`);
  for (const [module, label] of [[http, 'http'], [https, 'https']]) {
    for (const key of ['request', 'get', 'createServer']) replace(module, key, `${label}.${key}`);
    replace(module.Agent?.prototype, 'createConnection', `${label}.Agent.createConnection`);
  }
  for (const key of ['connect', 'createServer', 'createSecureServer']) replace(http2, key, `http2.${key}`);
  const dnsKeys = ['lookup', 'lookupService', 'resolve', 'resolve4', 'resolve6', 'resolveAny', 'resolveCaa', 'resolveCname',
    'resolveMx', 'resolveNaptr', 'resolveNs', 'resolvePtr', 'resolveSoa', 'resolveSrv', 'resolveTxt', 'reverse', 'setServers'];
  for (const key of dnsKeys) {
    replace(dns, key, `dns.${key}`);
    replace(dns.promises, key, `dns.promises.${key}`);
    replace(dns.Resolver?.prototype, key, `dns.Resolver.${key}`);
    replace(dns.promises?.Resolver?.prototype, key, `dns.promises.Resolver.${key}`);
  }
  replace(dgram, 'createSocket', 'dgram.createSocket');
  for (const key of ['connect', 'send', 'bind', 'addMembership', 'addSourceSpecificMembership']) replace(dgram.Socket.prototype, key, `dgram.Socket.${key}`);
  replace(globalThis, 'fetch', 'global.fetch');
  replace(globalThis, 'WebSocket', 'global.WebSocket');
  syncBuiltinESMExports();
  return handle;
}
export function installGuardedFakeTransport(handle) {
  const state = stateFor(handle);
  if (state.fake || state.tripped || !identitiesMatch(state)) { trip(state, 'guard.install', false); throw blocked(); }
  state.fake = installFakeTransport({ after(cleanup) { state.closeFake = cleanup; } }, { responses: sessionResponses() });
  const fakeTls = tls.connect, fakeHttps = https.request;
  const ensure = () => {
    if (state.tripped || state.fakeClosed || !identitiesMatch(state)) {
      if (!state.tripped && !state.fakeClosed) trip(state, 'guard.identity', false);
      throw blocked();
    }
  };
  state.fakeTls = function guardedSyntheticTls(...args) { ensure(); return Reflect.apply(fakeTls, tls, args); };
  state.fakeHttps = function guardedSyntheticHttps(...args) { ensure(); return Reflect.apply(fakeHttps, https, args); };
  tls.connect = state.fakeTls;
  https.request = state.fakeHttps;
  syncBuiltinESMExports();
}
export function manualNetworkGuardInstalled(handle) {
  const state = stateFor(handle);
  if (!state.fake || state.fakeClosed || state.tripped) return false;
  if (!identitiesMatch(state)) { trip(state, 'guard.identity', false); return false; }
  return Object.values(state.denied).every(value => value === 0);
}
export function manualNetworkFailureSignal(handle) { return stateFor(handle).controller.signal; }
export function closeGuardedFakeTransport(handle) { closeFake(stateFor(handle)); }
export function inspectManualNetworkGuard(handle) {
  const state = stateFor(handle), fake = state.fake;
  return Object.freeze({ installed: true, fakeInstalled: Boolean(fake), fakeClosed: state.fakeClosed,
    tripped: state.tripped, guardIdentitiesIntact: identitiesMatch(state, !state.fakeClosed),
    realNetworkAttempts: Object.values(state.denied).reduce((sum, value) => sum + value, 0),
    denied: Object.freeze({ ...state.denied }), guardIntegrityFailures: state.integrityFailures,
    fakeHttpRequests: fake?.httpRequests ?? 0, fakeTlsConnections: fake?.tlsConnections ?? 0,
    fakeHttpsCalls: fake?.httpsCalls ?? 0, earlyFakeHttpRequests: fake?.earlyHttpRequests ?? 0,
    allFakeSocketsDestroyed: fake ? fake.sockets.every(socket => socket.destroyed) : true });
}
