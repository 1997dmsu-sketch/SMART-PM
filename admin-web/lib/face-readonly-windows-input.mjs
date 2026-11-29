import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { types } from 'node:util';
import { parseReadonlyInput } from './face-readonly-command.mjs';

// The installed CLI never installs these ports. Real Forms code and synthetic
// control automation share a fixed helper; neither IPC is human authentication.
export const WINDOWS_INPUT_CODES = Object.freeze(['WINDOWS_INPUT_INVALID', 'WINDOWS_INPUT_PLATFORM',
  'WINDOWS_INPUT_USED', 'WINDOWS_INPUT_PROTOCOL', 'WINDOWS_INPUT_START', 'WINDOWS_INPUT_PROCESS',
  'WINDOWS_INPUT_TIMEOUT', 'WINDOWS_INPUT_INTERRUPTED', 'WINDOWS_INPUT_NO_DECISION', 'WINDOWS_INPUT_BINDING',
  'WINDOWS_INPUT_UTF8', 'WINDOWS_INPUT_SIZE', 'WINDOWS_INPUT_EXPECTATIONS', 'WINDOWS_INPUT_JSON',
  'WINDOWS_INPUT_LIFECYCLE', 'WINDOWS_INPUT_IO', 'WINDOWS_INPUT_RUNTIME', 'WINDOWS_INPUT_BOOTSTRAP',
  'WINDOWS_INPUT_TOO_LARGE', 'WINDOWS_INPUT_REVIEW', 'WINDOWS_INPUT_STATE', 'WINDOWS_INPUT_FAILURE', 'WINDOWS_INPUT_INCOMPLETE',
  'WINDOWS_INPUT_CANCELLED', 'WINDOWS_INPUT_UI', 'WINDOWS_INPUT_SEED', 'WINDOWS_INPUT_MANUAL_MISMATCH',
  'WINDOWS_INPUT_TRACE_PROTOCOL', 'WINDOWS_INPUT_TRACE_BINDING', 'WINDOWS_INPUT_TRACE_LIMIT']);
const known = new Set(WINDOWS_INPUT_CODES), adapters = new WeakMap(), events = new WeakMap();
const helper = fileURLToPath(new URL('../../tools/hikvision-readonly-input/Invoke-WindowsReadonlyInput.ps1', import.meta.url));
const interactiveHelper = fileURLToPath(new URL('../../tools/hikvision-readonly-interactive/Invoke-WindowsReadonlyInteractive.ps1', import.meta.url));
const actions = new Set(['approve', 'reject', 'unchecked-approve', 'check-uncheck', 'review-cancel', 'review-close',
  'review-none', 'capture-cancel', 'capture-close', 'double-approve']);
const byteLength = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength').get;
const setBytes = Uint8Array.prototype.set;
const expectationKeys = ['expectedSpkiPin', 'expectedSerialNumber', 'expectedPlanFingerprint', 'expectedCount', 'targetEmployeeNo', 'targetFDID'];
const seedKeys = ['origin', 'username', 'password', 'certificateBase64', 'expectedModel', 'planTemplateNo',
  'expectedSpkiPin', 'expectedSerialNumber', 'expectedPlanFingerprint', 'expectedCount', 'targetEmployeeNo', 'targetFDID', 'developmentTls'];
const exitSignals = new Set(['SIGABRT', 'SIGALRM', 'SIGBREAK', 'SIGHUP', 'SIGINT', 'SIGKILL', 'SIGTERM', 'SIGQUIT',
  'SIGPIPE', 'SIGUSR1', 'SIGUSR2', 'SIGWINCH', 'SIGSTOP', 'SIGCONT', 'SIGSEGV', 'SIGILL', 'SIGFPE', 'SIGBUS']);
function fault(code) { return Object.assign(new Error('Windows private input stopped.'), { code: known.has(code) ? code : 'WINDOWS_INPUT_PROTOCOL' }); }
function fields(value, allowed, required = []) {
  if (!value || typeof value !== 'object' || types.isProxy(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw fault('WINDOWS_INPUT_INVALID');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(descriptors).some(key => typeof key !== 'string' || !allowed.includes(key) || !Object.hasOwn(descriptors[key], 'value'))
    || required.some(key => !Object.hasOwn(descriptors, key))) throw fault('WINDOWS_INPUT_INVALID');
  return Object.fromEntries(Object.entries(descriptors).map(([key, d]) => [key, d.value]));
}
function copy(source, maximum) {
  if (!source || types.isProxy(source) || !types.isUint8Array(source)) throw fault('WINDOWS_INPUT_INVALID');
  const length = Reflect.apply(byteLength, source, []);
  if (length > maximum) throw fault('WINDOWS_INPUT_SIZE');
  const bytes = Buffer.alloc(length); Reflect.apply(setBytes, bytes, [source]); return bytes;
}
function stateFor(handle) { const state = adapters.get(handle); if (!state) throw fault('WINDOWS_INPUT_INVALID'); return state; }
export function createSyntheticWindowsConfirmation(options = {}) {
  const data = fields(options, ['decision']); const decision = data.decision ?? 'reject';
  if (!['approve', 'reject', 'cancel', 'none'].includes(decision)) throw fault('WINDOWS_INPUT_INVALID');
  const handle = Object.freeze(Object.create(null)); events.set(handle, decision); return handle;
}
export function createWindowsPrivateInputAdapter(options) {
  if (process.platform !== 'win32') throw fault('WINDOWS_INPUT_PLATFORM');
  const data = fields(options, ['inputBytes', 'expectationsBytes', 'confirmationEvent'], ['inputBytes', 'expectationsBytes']);
  if (data.confirmationEvent !== undefined && !events.has(data.confirmationEvent)) throw fault('WINDOWS_INPUT_INVALID');
  const input = copy(data.inputBytes, 32768), expected = copy(data.expectationsBytes, 8192);
  return adapterState(input, expected, { kind: 'private', event: data.confirmationEvent === undefined ? 'reject' : events.get(data.confirmationEvent) });
}
export function createWindowsInteractiveInputAdapter(options = {}) {
  if (process.platform !== 'win32') throw fault('WINDOWS_INPUT_PLATFORM');
  fields(options, []);
  return adapterState(Buffer.alloc(0), Buffer.alloc(0), { kind: 'interactive' });
}
export function createSyntheticWindowsInteractiveInputAdapter(options) {
  if (process.platform !== 'win32') throw fault('WINDOWS_INPUT_PLATFORM');
  const data = fields(options, ['seedBytes', 'action'], ['seedBytes']);
  const action = data.action === undefined ? 'reject' : data.action;
  if (!actions.has(action)) throw fault('WINDOWS_INPUT_INVALID');
  const seed = copy(data.seedBytes, 49152);
  return adapterState(Buffer.alloc(0), Buffer.alloc(0), { kind: 'synthetic-ui', seed, action });
}
export function createWindowsManualSyntheticInputAdapter(options) {
  if (process.platform !== 'win32') throw fault('WINDOWS_INPUT_PLATFORM');
  const data = fields(options, ['seedBytes'], ['seedBytes']);
  const seed = copy(data.seedBytes, 49152);
  return adapterState(Buffer.alloc(0), Buffer.alloc(0), { kind: 'manual-synthetic', seed });
}
function referencedAdapter(options, synthetic) {
  if (process.platform !== 'win32') throw fault('WINDOWS_INPUT_PLATFORM');
  const data = fields(options, synthetic ? ['seedBytes', 'reference', 'action'] : ['seedBytes', 'reference'], ['seedBytes', 'reference']);
  if (typeof data.reference !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(data.reference)) throw fault('WINDOWS_INPUT_TRACE_BINDING');
  const action = synthetic ? data.action ?? 'reject' : undefined;
  if (synthetic && !actions.has(action)) throw fault('WINDOWS_INPUT_INVALID');
  const seed = copy(data.seedBytes, 49152);
  const trace = { reference: data.reference, presentation: synthetic ? 'synthetic-test' : 'manual', parentPid: process.pid,
    helperPid: null, identity: null, events: [], phase: 'NEW', terminalOutcome: null, bytes: 0,
    helperExit: { observed: false, code: null, signal: null } };
  return adapterState(Buffer.alloc(0), Buffer.alloc(0), { kind: synthetic ? 'synthetic-ui' : 'manual-synthetic', seed, action, trace });
}
export function createReferencedWindowsManualSyntheticInputAdapter(options) { return referencedAdapter(options, false); }
export function createReferencedSyntheticWindowsInteractiveInputAdapter(options) { return referencedAdapter(options, true); }
function adapterState(input, expected, selected) {
  const handle = Object.freeze(Object.create(null));
  adapters.set(handle, { input, expected, ...selected,
    captureId: randomBytes(16).toString('hex'), challenge: null, claimed: false, readUsed: false, reviewUsed: false,
    captureCalls: 0, reviewCalls: 0, captured: false, reviewed: false, child: null, closed: false, closing: false,
    pending: null, nextId: 0, carry: '', failureCode: null, controller: new AbortController(), processExit: null }); return handle;
}
export function windowsPrivateInputIsInteractive(handle) { return ['interactive', 'manual-synthetic'].includes(stateFor(handle).kind); }
export function claimWindowsPrivateInputAdapter(handle) {
  const state = stateFor(handle);
  if (state.claimed || state.closed || state.readUsed) throw fault('WINDOWS_INPUT_USED'); state.claimed = true;
}
function fail(state, code) {
  if (!state.failureCode) state.failureCode = known.has(code) ? code : 'WINDOWS_INPUT_PROTOCOL';
  if (state.pending) { const p = state.pending; state.pending = null; clearTimeout(p.timer); p.reject(fault(state.failureCode)); }
  if (!state.controller.signal.aborted) state.controller.abort();
}
function kill(state, code) { fail(state, code); if (state.child && !state.closed) state.child.kill(); }
function start(state) {
  // Referenced modes and visible manual synthetic input share the fixed local
  // directory host bound, including synthetic tests. Unreferenced legacy
  // adapters keep their existing host behavior.
  const fixedLocalHost = state.kind === 'manual-synthetic' || Boolean(state.trace);
  const systemRoot = fixedLocalHost ? 'C:\\Windows' : process.env.SystemRoot;
  if (typeof systemRoot !== 'string' || !/^[A-Za-z]:[\\/]/.test(systemRoot)) throw fault('WINDOWS_INPUT_START');
  const child = spawn(path.join(systemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', ...(state.kind === 'private' ? [] : ['-STA']), '-File',
      state.kind === 'private' ? helper : interactiveHelper], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      env: fixedLocalHost ? {
        SystemRoot: systemRoot, windir: systemRoot,
        TEMP: path.join(systemRoot, 'Temp'), TMP: path.join(systemRoot, 'Temp'),
        PSModulePath: path.join(systemRoot, 'System32/WindowsPowerShell/v1.0/Modules'),
        Path: path.join(systemRoot, 'System32'),
      } : { SystemRoot: systemRoot, windir: systemRoot, ...(process.env.TEMP ? { TEMP: process.env.TEMP, TMP: process.env.TEMP } : {}) } });
  state.child = child;
  if (state.trace) state.trace.helperPid = Number.isSafeInteger(child.pid) ? child.pid : null;
  state.exitPromise = new Promise(resolve => {
    child.once('error', () => fail(state, 'WINDOWS_INPUT_START'));
    child.once('close', (exitCode, signal) => { state.closed = true; state.processExit = exitCode;
      if (state.trace) state.trace.helperExit = { observed: true, code: Number.isSafeInteger(exitCode) ? exitCode : null,
        signal: signal === null || exitSignals.has(signal) ? signal : 'UNKNOWN_SIGNAL' };
      if (signal || exitCode !== 0 || !state.closing || state.pending || state.carry !== '') fail(state, 'WINDOWS_INPUT_PROCESS');
      resolve({ exitCode, signal }); });
  });
  child.stdin.on('error', () => kill(state, 'WINDOWS_INPUT_PROCESS'));
  child.stderr.on('data', () => kill(state, 'WINDOWS_INPUT_PROCESS'));
  child.stdout.on('data', bytes => {
    if ([...bytes].some(byte => byte > 127) || state.carry.length + bytes.length > 131072) { kill(state, 'WINDOWS_INPUT_PROTOCOL'); return; }
    state.carry += bytes.toString('ascii'); let newline;
    while ((newline = state.carry.indexOf('\n')) !== -1) {
      const rawLine = state.carry.slice(0, newline), line = rawLine.replace(/\r$/, ''); state.carry = state.carry.slice(newline + 1);
      const p = state.pending; let response;
      try {
        const parsed = JSON.parse(line);
        if (state.trace && parsed && Object.hasOwn(parsed, 'type')) {
          acceptTrace(state, line, rawLine.length + 1); continue;
        }
        response = fields(parsed, ['id', 'ok', 'code', 'captureId', 'inputBase64', 'expectationsBase64', 'challenge', 'reference', 'viewBase64', 'decision']);
      }
      catch { kill(state, 'WINDOWS_INPUT_PROTOCOL'); return; }
      if (!p || response.id !== p.id || typeof response.ok !== 'boolean') { kill(state, 'WINDOWS_INPUT_PROTOCOL'); return; }
      state.pending = null; clearTimeout(p.timer);
      if (!response.ok) {
        if (Reflect.ownKeys(response).some(key => !['id', 'ok', 'code'].includes(key)) || typeof response.code !== 'string') { fail(state, 'WINDOWS_INPUT_PROTOCOL'); p.reject(fault(state.failureCode)); }
        else { fail(state, response.code); p.reject(fault(state.failureCode)); }
      } else p.resolve(response);
    }
  });
}
function request(state, op, body = {}, closing = false) {
  if (!state.child || state.closed || state.pending || (!closing && state.failureCode)) { fail(state, 'WINDOWS_INPUT_LIFECYCLE'); return Promise.reject(fault(state.failureCode)); }
  const id = ++state.nextId, wire = Buffer.from(JSON.stringify({ id, op, ...body }) + '\n');
  if (id > 4 || wire.length > 131072) { fail(state, 'WINDOWS_INPUT_SIZE'); return Promise.reject(fault(state.failureCode)); }
  const timeoutMs = closing ? 2000 : ['interactive', 'manual-synthetic'].includes(state.kind) ? op === 'capture' ? 250000 : 30000 : 4500;
  return new Promise((resolve, reject) => { const timer = setTimeout(() => kill(state, 'WINDOWS_INPUT_TIMEOUT'), timeoutMs);
    state.pending = { id, op, resolve, reject, timer }; state.child.stdin.write(wire, error => { wire.fill(0); if (error) kill(state, 'WINDOWS_INPUT_PROCESS'); }); });
}
const traceKeys = ['type', 'schemaVersion', 'reference', 'seq', 'event', 'utc', 'elapsedMs', 'helperPid',
  'helperStartedAtUtc', 'sessionId', 'hwnd', 'windowPid', 'windowThreadId', 'visible', 'foreground', 'presentation', 'referenceDisplayed'];
const identityKeys = ['helperPid', 'helperStartedAtUtc', 'sessionId', 'hwnd', 'windowPid', 'windowThreadId'];
function utc(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  const date = new Date(value); return Number.isFinite(date.getTime()) && date.toISOString() === value;
}
function acceptTrace(state, line, wireLength) {
  const trace = state.trace;
  const bad = code => { kill(state, code); throw fault(code); };
  if (!trace || state.failureCode || state.pending?.id !== 1 || state.pending?.op !== 'capture' || state.captured) bad('WINDOWS_INPUT_TRACE_PROTOCOL');
  if (wireLength > 4096 || trace.bytes + wireLength > 65536 || trace.events.length >= 32) bad('WINDOWS_INPUT_TRACE_LIMIT');
  let frame;
  try { frame = fields(flatRecord(Buffer.from(line, 'ascii'), true), traceKeys, traceKeys); }
  catch { bad('WINDOWS_INPUT_TRACE_PROTOCOL'); }
  if (frame.type !== 'input-trace' || frame.schemaVersion !== 1 || !Number.isSafeInteger(frame.seq)
    || frame.seq !== trace.events.length + 1 || !utc(frame.utc) || !utc(frame.helperStartedAtUtc)
    || !Number.isSafeInteger(frame.elapsedMs) || frame.elapsedMs < 0 || frame.elapsedMs > 2147483647
    || trace.events.length && frame.elapsedMs < trace.events.at(-1).elapsedMs
    || !Number.isSafeInteger(frame.helperPid) || frame.helperPid < 1
    || !Number.isSafeInteger(frame.sessionId) || frame.sessionId < 0 || frame.sessionId > 2147483647
    || !Number.isSafeInteger(frame.windowPid) || frame.windowPid < 1
    || !Number.isSafeInteger(frame.windowThreadId) || frame.windowThreadId < 1 || frame.windowThreadId > 4294967295
    || typeof frame.hwnd !== 'string' || !/^0x[0-9a-f]{1,16}$/.test(frame.hwnd) || /^0x0+$/.test(frame.hwnd)
    || typeof frame.visible !== 'boolean' || typeof frame.foreground !== 'boolean' || typeof frame.referenceDisplayed !== 'boolean') bad('WINDOWS_INPUT_TRACE_PROTOCOL');
  if (frame.reference !== trace.reference || frame.presentation !== trace.presentation || !frame.referenceDisplayed
    || frame.helperPid !== trace.helperPid || frame.windowPid !== trace.helperPid) bad('WINDOWS_INPUT_TRACE_BINDING');
  if (trace.identity && identityKeys.some(key => trace.identity[key] !== frame[key])) bad('WINDOWS_INPUT_TRACE_BINDING');
  const phase = trace.phase; let next, outcome = trace.terminalOutcome;
  if (frame.event === 'input-shown' && phase === 'NEW') next = 'READY';
  else if (frame.event === 'load-click' && phase === 'READY') next = 'LOADING';
  else if (frame.event === 'load-complete' && phase === 'LOADING') next = 'READY';
  else if (frame.event === 'submit-click' && phase === 'READY') next = 'SUBMITTING';
  else if (frame.event === 'submit-accepted' && phase === 'SUBMITTING') { next = 'ACCEPTED'; outcome = 'ACCEPTED'; }
  else if (frame.event === 'submit-rejected' && phase === 'SUBMITTING') { next = 'REJECTED'; outcome = 'REJECTED'; }
  else if (frame.event === 'input-timeout' && phase === 'READY') { next = 'TERMINATED'; outcome = 'TIMEOUT'; }
  else if (frame.event === 'input-cancel' && phase === 'READY') { next = 'TERMINATED'; outcome = 'CANCELLED'; }
  else if (frame.event === 'input-fault' && ['READY', 'LOADING', 'SUBMITTING'].includes(phase)) { next = 'TERMINATED'; outcome = 'FAULT'; }
  else if (frame.event === 'input-closed' && ['ACCEPTED', 'REJECTED', 'TERMINATED'].includes(phase)) next = 'CLOSED';
  else bad('WINDOWS_INPUT_TRACE_PROTOCOL');
  if (!trace.identity) trace.identity = Object.fromEntries(identityKeys.map(key => [key, frame[key]]));
  trace.events.push(Object.freeze({ seq: frame.seq, event: frame.event, utc: frame.utc, elapsedMs: frame.elapsedMs,
    visible: frame.visible, foreground: frame.foreground, referenceDisplayed: frame.referenceDisplayed }));
  trace.phase = next; trace.terminalOutcome = outcome; trace.bytes += wireLength;
}
function traceSnapshot(trace) {
  return Object.freeze({ schemaVersion: 1, reference: trace.reference, presentation: trace.presentation,
    parentPid: trace.parentPid, helperPid: trace.helperPid, phase: trace.phase, terminalOutcome: trace.terminalOutcome,
    captureTraceComplete: trace.phase === 'CLOSED', identity: trace.identity ? Object.freeze({ ...trace.identity }) : null,
    events: Object.freeze(trace.events.map(event => Object.freeze({ ...event }))), helperExit: Object.freeze({ ...trace.helperExit }),
    rawIpcRecorded: false, humanIdentity: 'NOT_VERIFIED' });
}
function exact(response, keys) { if (Object.keys(response).length !== keys.length || keys.some(key => !Object.hasOwn(response, key))) throw fault('WINDOWS_INPUT_PROTOCOL'); }
function decoded(source, maximum) {
  if (typeof source !== 'string' || source.length > Math.ceil(maximum / 3) * 4
    || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(source)) throw fault('WINDOWS_INPUT_PROTOCOL');
  const bytes = Buffer.from(source, 'base64');
  try { if (bytes.length > maximum || bytes.toString('base64') !== source) throw fault('WINDOWS_INPUT_SIZE');
    new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); return bytes;
  } catch (error) { bytes.fill(0); throw fault(known.has(error?.code) ? error.code : 'WINDOWS_INPUT_UTF8'); }
}
// The seed and expectations are flat private records. Preserve duplicate-key
// rejection here as well as in the helper, before comparing their exact values.
function flatRecord(bytes, allowBoolean = false) {
  const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  let offset = 0;
  const bad = () => { throw fault('WINDOWS_INPUT_MANUAL_MISMATCH'); };
  const space = () => { while (offset < source.length && /[ \t\r\n]/.test(source[offset])) offset++; };
  const string = () => {
    if (source[offset] !== '"') bad();
    const start = offset++;
    while (offset < source.length) {
      const character = source[offset++];
      if (character === '"') return JSON.parse(source.slice(start, offset));
      if (character.charCodeAt(0) < 32) bad();
      if (character === '\\') {
        const escaped = source[offset++];
        if (escaped === 'u') {
          if (!/^[0-9a-fA-F]{4}$/.test(source.slice(offset, offset + 4))) bad();
          offset += 4;
        } else if (typeof escaped !== 'string' || !'"\\/bfnrt'.includes(escaped)) bad();
      }
    }
    bad();
  };
  space(); if (source[offset++] !== '{') bad(); space();
  const record = Object.create(null);
  if (source[offset] !== '}') {
    while (offset < source.length) {
      const key = string(); if (Object.hasOwn(record, key)) bad();
      space(); if (source[offset++] !== ':') bad(); space();
      if (source[offset] === '"') record[key] = string();
      else if (allowBoolean && source.slice(offset, offset + 4) === 'true') { record[key] = true; offset += 4; }
      else if (allowBoolean && source.slice(offset, offset + 5) === 'false') { record[key] = false; offset += 5; }
      else {
        const number = /^(?:0|[1-9][0-9]*)/.exec(source.slice(offset));
        if (!number) bad(); offset += number[0].length; record[key] = Number(number[0]);
      }
      space(); const separator = source[offset++];
      if (separator === '}') { space(); if (offset !== source.length) bad(); return record; }
      if (separator !== ',') bad(); space();
    }
    bad();
  }
  offset++; space(); if (offset !== source.length) bad(); return record;
}
function canonical(value) {
  return value && typeof value === 'object'
    ? '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}'
    : JSON.stringify(value);
}
function verifyManualCapture(state, input, expectations) {
  let fixedInput;
  try {
    const seed = fields(flatRecord(state.seed), seedKeys, seedKeys);
    if (seedKeys.some(key => typeof seed[key] !== 'string') || !['true', 'false'].includes(seed.developmentTls)
      || !/^[1-9][0-9]{0,3}$/.test(seed.expectedCount) || Number(seed.expectedCount) > 1000) throw fault('WINDOWS_INPUT_MANUAL_MISMATCH');
    fixedInput = Buffer.from(JSON.stringify({ operation: 'list', mode: 'offline', config: {
      mode: 'device', origin: seed.origin, username: seed.username, password: seed.password,
      certificateBase64: seed.certificateBase64, developmentTls: seed.developmentTls === 'true', planTemplateNo: seed.planTemplateNo,
    }, options: { expectedModel: seed.expectedModel, planTemplateNo: seed.planTemplateNo,
      maxRequests: 256, totalTimeoutMs: 120000, requestTimeoutMs: 5000 } }));
    if (canonical(parseReadonlyInput(input)) !== canonical(parseReadonlyInput(fixedInput))) throw fault('WINDOWS_INPUT_MANUAL_MISMATCH');
    const expected = fields(flatRecord(expectations), expectationKeys, expectationKeys);
    if (expectationKeys.some(key => expected[key] !== (key === 'expectedCount' ? Number(seed[key]) : seed[key]))) throw fault('WINDOWS_INPUT_MANUAL_MISMATCH');
  } catch { throw fault('WINDOWS_INPUT_MANUAL_MISMATCH'); }
  finally { fixedInput?.fill(0); }
}
export async function readWindowsPrivateInput(handle) {
  const state = stateFor(handle); if (!state.claimed || state.readUsed || state.closed || state.failureCode) { fail(state, 'WINDOWS_INPUT_USED'); throw fault(state.failureCode); }
  state.readUsed = true; state.captureCalls++;
  try {
    start(state);
    const inputBase64 = state.input.toString('base64'), expectationsBase64 = state.expected.toString('base64');
    const response = await request(state, 'capture', state.kind === 'private'
      ? { captureId: state.captureId, inputBase64, expectationsBase64, event: state.event }
      : { captureId: state.captureId, mode: state.trace ? state.kind === 'manual-synthetic' ? 'manual-synthetic-traced' : 'synthetic-ui-traced' : state.kind,
        ...(state.trace ? { reference: state.trace.reference } : {}),
        ...(state.kind === 'synthetic-ui' ? { seedBase64: state.seed.toString('base64'), action: state.action }
          : state.kind === 'manual-synthetic' ? { seedBase64: state.seed.toString('base64') } : {}) });
    exact(response, ['id', 'ok', 'captureId', 'inputBase64', 'expectationsBase64']);
    if (state.failureCode) throw fault(state.failureCode);
    if (state.trace && (state.trace.phase !== 'CLOSED' || state.trace.terminalOutcome !== 'ACCEPTED')) throw fault('WINDOWS_INPUT_TRACE_PROTOCOL');
    if (response.captureId !== state.captureId || state.kind === 'private'
      && (response.inputBase64 !== inputBase64 || response.expectationsBase64 !== expectationsBase64)) throw fault('WINDOWS_INPUT_BINDING');
    if (state.kind !== 'private') {
      let captured, expected;
      try {
        captured = decoded(response.inputBase64, 32768); expected = decoded(response.expectationsBase64, 8192);
        if (state.kind === 'manual-synthetic' || state.trace) verifyManualCapture(state, captured, expected);
      } catch (error) {
        captured?.fill(0); expected?.fill(0);
        throw state.kind === 'manual-synthetic' ? fault('WINDOWS_INPUT_MANUAL_MISMATCH') : error;
      }
      state.input.fill(0); state.expected.fill(0); state.input = captured; state.expected = expected;
    }
    let expectations;
    try { expectations = fields(JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(state.expected)), expectationKeys, expectationKeys); }
    catch { throw fault('WINDOWS_INPUT_EXPECTATIONS'); }
    state.captured = true; state.returnedBytes = Buffer.from(state.input);
    return { inputBytes: state.returnedBytes, expectations };
  } catch (error) { fail(state, error?.code); throw fault(state.failureCode); }
}
export async function reviewWindowsPrivateInput(handle, binding) {
  const state = stateFor(handle);
  if (!state.claimed || !state.captured || state.reviewUsed || state.closed || state.failureCode) { fail(state, 'WINDOWS_INPUT_USED'); throw fault(state.failureCode); }
  state.reviewUsed = true; state.reviewCalls++;
  try {
    const data = fields(binding, ['viewBytes', 'reference'], ['viewBytes', 'reference']), view = copy(data.viewBytes, 8192);
    if (typeof data.reference !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(data.reference)) throw fault('WINDOWS_INPUT_BINDING');
    if (state.trace && data.reference !== state.trace.reference) { view.fill(0); throw fault('WINDOWS_INPUT_TRACE_BINDING'); }
    state.challenge = randomBytes(16).toString('hex'); const viewBase64 = view.toString('base64'); view.fill(0);
    const response = await request(state, 'review', { captureId: state.captureId, challenge: state.challenge, reference: data.reference, viewBase64 });
    exact(response, ['id', 'ok', 'captureId', 'challenge', 'reference', 'viewBase64', 'decision']);
    if (response.captureId !== state.captureId || response.challenge !== state.challenge || response.reference !== data.reference
      || response.viewBase64 !== viewBase64 || !['approve', 'reject', 'cancel', 'none'].includes(response.decision)) throw fault('WINDOWS_INPUT_BINDING');
    state.reviewed = true;
    // A successful response is only a candidate until the private helper has
    // acknowledged close and exited cleanly, including all late pipe output.
    await closeWindowsPrivateInput(handle); return response.decision;
  } catch (error) { fail(state, error?.code); throw fault(state.failureCode); }
}
export function closeWindowsPrivateInput(handle) {
  const state = stateFor(handle); if (!state.closePromise) state.closePromise = close(state); return state.closePromise;
}
async function close(state) {
  state.closing = true; state.readUsed = true;
  try {
    if (!state.child) { state.closed = true; return; }
    if (state.pending) kill(state, 'WINDOWS_INPUT_INTERRUPTED');
    else if (!state.closed) {
      try { const r = await request(state, 'close', {}, true); exact(r, ['id', 'ok']); }
      catch (error) { fail(state, error?.code); if (!state.closed) state.child.kill(); }
      state.child.stdin.end();
    }
    let timer; const ended = await Promise.race([state.exitPromise, new Promise(resolve => { timer = setTimeout(() => { kill(state, 'WINDOWS_INPUT_TIMEOUT'); resolve(null); }, 1500); })]);clearTimeout(timer);
    if (!ended || ended.exitCode !== 0 || ended.signal || state.failureCode) throw fault(state.failureCode ?? 'WINDOWS_INPUT_PROCESS');
  } finally { state.input.fill(0); state.expected.fill(0); state.seed?.fill(0); state.returnedBytes?.fill(0); state.captureId = null; state.challenge = null; state.carry = ''; }
}
export function windowsPrivateInputFailureSignal(handle) { return stateFor(handle).controller.signal; }
export function inspectWindowsPrivateInputAdapter(handle) {
  const s = stateFor(handle);return Object.freeze({ claimed: s.claimed, captured: s.captured, reviewed: s.reviewed,
    captureCalls: s.captureCalls, reviewCalls: s.reviewCalls, closed: s.closed, processExit: s.processExit,
    ...(s.failureCode ? { failureCode: s.failureCode } : {}), ...(s.trace ? { trace: traceSnapshot(s.trace) } : {}) });
}
