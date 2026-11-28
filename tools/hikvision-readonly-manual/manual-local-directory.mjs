import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { types } from 'node:util';

// This fixed metadata-only helper owns the ancestor/base handles. No caller
// can supply an executable, script, command, environment or transport.
const systemRoot = 'C:\\Windows';
const executable = `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
const systemTemp = `${systemRoot}\\Temp`;
const helper = fileURLToPath(new URL('./Invoke-ManualLocalDirectory.ps1', import.meta.url));
const leases = new WeakMap();
const knownCodes = new Set(['INPUT', 'PLATFORM', 'STATE', 'START', 'TIMEOUT', 'PROTOCOL',
  'PROCESS', 'RUNTIME', 'BOOTSTRAP', 'PATH', 'FILE_SYSTEM', 'IDENTITY', 'REPARSE',
  'ACL', 'EXISTS', 'IO', 'CLOSE'].map(value => `MANUAL_DIRECTORY_${value}`));
const fault = code => Object.assign(new Error('Manual local directory operation stopped.'), { code });
function stateFor(handle) {
  const state = leases.get(handle);
  if (!state) throw fault('MANUAL_DIRECTORY_INPUT');
  return state;
}
function inputDirectory(options) {
  if (!options || typeof options !== 'object' || types.isProxy(options) || Array.isArray(options)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(options))) throw fault('MANUAL_DIRECTORY_INPUT');
  const fields = Object.getOwnPropertyDescriptors(options), keys = Reflect.ownKeys(fields);
  if (keys.length !== 1 || keys[0] !== 'baseDirectory' || !Object.hasOwn(fields.baseDirectory, 'value')) throw fault('MANUAL_DIRECTORY_INPUT');
  const value = fields.baseDirectory.value;
  if (typeof value !== 'string' || value !== value.trim() || value.length < 4 || value.length > 155
    || !/^[A-Za-z]:[\\/]/.test(value) || /[\x00-\x1f\x7f<>"|?*]/.test(value)
    || value.slice(2).includes(':')) throw fault('MANUAL_DIRECTORY_INPUT');
  const parts = value.slice(3).split(/[\\/]/);
  if (parts.some(part => !part || part === '.' || part === '..' || /[. ]$/.test(part)
    || /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])(?:\.|$)/i.test(part))) throw fault('MANUAL_DIRECTORY_INPUT');
  const normalized = value.replaceAll('/', '\\');
  if (path.win32.resolve(normalized).toLowerCase() !== normalized.toLowerCase()) throw fault('MANUAL_DIRECTORY_INPUT');
  return normalized;
}
export function createLocalManualDirectoryLease(options) {
  const baseDirectory = inputDirectory(options);
  const handle = Object.freeze(Object.create(null));
  leases.set(handle, { baseDirectory, claimed: false, opened: false, closed: false,
    processExit: null, failureCode: null, controller: new AbortController(), child: null,
    pending: null, carry: '', closeRequested: false, closeAck: false, closePromise: null,
    processClosed: false, processDone: null, resolveProcess: null });
  return handle;
}
function fail(state, suppliedCode) {
  if (!state.failureCode) {
    state.failureCode = knownCodes.has(suppliedCode) ? suppliedCode : 'MANUAL_DIRECTORY_PROCESS';
    state.controller.abort(fault(state.failureCode));
  }
  if (state.pending) {
    const pending = state.pending; state.pending = null;
    clearTimeout(pending.timer); pending.reject(fault(state.failureCode));
  }
  if (state.child && !state.processClosed) {
    try { state.child.kill(); } catch { /* Failure remains latched. */ }
  }
}
function expect(state, kind, timeout) {
  return new Promise((resolve, reject) => {
    state.pending = { kind, resolve, reject,
      timer: setTimeout(() => fail(state, 'MANUAL_DIRECTORY_TIMEOUT'), timeout) };
  });
}
function stdout(state, bytes) {
  if (state.failureCode) return;
  if (!Buffer.isBuffer(bytes) || bytes.some(value => value > 0x7f) || state.carry.length + bytes.length > 1024) {
    fail(state, 'MANUAL_DIRECTORY_PROTOCOL'); return;
  }
  state.carry += bytes.toString('ascii');
  const newline = state.carry.indexOf('\n');
  if (newline < 0) {
    if (!state.pending) fail(state, 'MANUAL_DIRECTORY_PROTOCOL');
    return;
  }
  // A response is exactly one fixed ASCII frame. Extra frames and even a
  // partial trailing frame fail before this chunk can acknowledge readiness.
  if (newline !== state.carry.length - 1 || !state.pending) { fail(state, 'MANUAL_DIRECTORY_PROTOCOL'); return; }
  const frame = state.carry.slice(0, -1); state.carry = '';
  const nativeFailure = /^\{"ok":false,"code":"(MANUAL_DIRECTORY_[A-Z_]+)"\}$/.exec(frame);
  if (nativeFailure) { fail(state, knownCodes.has(nativeFailure[1]) ? nativeFailure[1] : 'MANUAL_DIRECTORY_PROTOCOL'); return; }
  const pending = state.pending;
  const expected = pending.kind === 'open' ? '{"ok":true,"state":"READY"}' : '{"ok":true,"state":"closed"}';
  if (frame !== expected || pending.kind === 'close' && !state.closeRequested) { fail(state, 'MANUAL_DIRECTORY_PROTOCOL'); return; }
  state.pending = null; clearTimeout(pending.timer);
  if (pending.kind === 'open') state.opened = true;
  else state.closeAck = true;
  pending.resolve();
}
function write(state, frame) {
  const bytes = Buffer.from(frame, 'utf8');
  try {
    state.child.stdin.write(bytes, error => {
      bytes.fill(0);
      if (error) fail(state, 'MANUAL_DIRECTORY_PROCESS');
    });
  } catch {
    bytes.fill(0); fail(state, 'MANUAL_DIRECTORY_PROCESS');
  }
}
export async function openLocalManualDirectory(handle) {
  const state = stateFor(handle);
  if (state.claimed || state.closed || state.closePromise) { fail(state, 'MANUAL_DIRECTORY_STATE'); throw fault(state.failureCode); }
  state.claimed = true;
  if (process.platform !== 'win32') { fail(state, 'MANUAL_DIRECTORY_PLATFORM'); throw fault(state.failureCode); }
  const ready = expect(state, 'open', 5000);
  state.processDone = new Promise(resolve => { state.resolveProcess = resolve; });
  try {
    const child = spawn(executable, ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', helper], {
      windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'], cwd: path.dirname(helper),
      // Add-Type must not inherit a remote TEMP/TMP, PSModulePath, credentials
      // or other caller environment. A denied local temp write fails closed.
      env: { SystemRoot: systemRoot, windir: systemRoot, TEMP: systemTemp, TMP: systemTemp,
        PSModulePath: `${systemRoot}\\System32\\WindowsPowerShell\\v1.0\\Modules` },
    });
    state.child = child;
    child.once('error', () => fail(state, 'MANUAL_DIRECTORY_START'));
    child.stdin.on('error', () => fail(state, 'MANUAL_DIRECTORY_PROCESS'));
    child.stdout.on('error', () => fail(state, 'MANUAL_DIRECTORY_PROCESS'));
    child.stderr.on('error', () => fail(state, 'MANUAL_DIRECTORY_PROCESS'));
    child.stdout.on('data', bytes => stdout(state, bytes));
    child.stderr.on('data', () => fail(state, 'MANUAL_DIRECTORY_PROCESS'));
    child.once('exit', (code, signal) => {
      state.processExit = Object.freeze({ code, signal });
      // The exit event may precede the final stdout data. The close event
      // below checks the ACK after both private output pipes have drained.
      if (!state.closeRequested || code !== 0 || signal) fail(state, 'MANUAL_DIRECTORY_PROCESS');
    });
    child.once('close', (code, signal) => {
      state.processClosed = true; state.closed = true;
      if (!state.processExit) state.processExit = Object.freeze({ code, signal });
      if (!state.closeRequested || !state.closeAck || state.pending || state.carry !== ''
        || code !== 0 || signal) fail(state, 'MANUAL_DIRECTORY_PROCESS');
      state.resolveProcess();
    });
    write(state, `${JSON.stringify({ baseDirectory: state.baseDirectory })}\n`);
  } catch {
    fail(state, 'MANUAL_DIRECTORY_START');
    if (!state.child) { state.processClosed = true; state.closed = true; state.resolveProcess(); }
  }
  await ready;
  if (state.failureCode || !state.opened || state.closed) throw fault(state.failureCode ?? 'MANUAL_DIRECTORY_PROCESS');
}
async function finish(state) {
  if (!state.claimed || !state.opened || state.pending || state.processClosed) fail(state, 'MANUAL_DIRECTORY_STATE');
  if (!state.failureCode) {
    state.closeRequested = true;
    const ack = expect(state, 'close', 2000);
    write(state, '{"op":"close"}\n');
    try { await ack; } catch { /* Always await bounded process termination. */ }
    try { state.child.stdin.end(); } catch { fail(state, 'MANUAL_DIRECTORY_PROCESS'); }
  }
  if (state.processDone && !state.processClosed) {
    let timer;
    await Promise.race([state.processDone, new Promise(resolve => {
      timer = setTimeout(() => { fail(state, 'MANUAL_DIRECTORY_TIMEOUT'); resolve(); }, 1500);
    })]);
    clearTimeout(timer);
  }
  if (state.failureCode || !state.closeAck || !state.processClosed || state.processExit?.code !== 0
    || state.processExit?.signal || state.carry !== '') throw fault(state.failureCode ?? 'MANUAL_DIRECTORY_PROCESS');
}
export function closeLocalManualDirectory(handle) {
  const state = stateFor(handle);
  if (!state.closePromise) state.closePromise = finish(state);
  return state.closePromise;
}
export function inspectLocalManualDirectory(handle) {
  const state = stateFor(handle);
  return Object.freeze({ opened: state.opened, closed: state.closed,
    processExit: state.processExit ? Object.freeze({ ...state.processExit }) : null,
    failureCode: state.failureCode });
}
export function localManualDirectoryFailureSignal(handle) { return stateFor(handle).controller.signal; }
