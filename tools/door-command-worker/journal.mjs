import nativeFs from 'node:fs';
import path from 'node:path';

const JOB_FIELDS = ['commandId', 'deviceId', 'relayKey', 'doorNo', 'expectedModel', 'bindingRevision', 'action', 'expiresAt'];
const OUTCOMES = ['COMMAND_ACCEPTED', 'DEVICE_REJECTED', 'UNKNOWN_NO_RETRY', 'REPLAY_REJECTED', 'INVALID_COMMAND'];
const UNKNOWN = Object.freeze({ outcome: 'UNKNOWN_NO_RETRY', physicalStateVerified: false, retryAllowed: false });
const MAX_RECORD_BYTES = 8192;
const fail = code => { throw new Error(code); };
const integer = value => Number.isSafeInteger(value) && value >= 0;
const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const target = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\x00-\x20\x7f/\\]/.test(value);
function fields(value, allowed, required = allowed) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail('JOURNAL_INVALID_RECORD');
  const keys = Reflect.ownKeys(value);
  if (keys.some(key => typeof key !== 'string' || !allowed.includes(key))
      || required.some(key => !keys.includes(key))) fail('JOURNAL_INVALID_RECORD');
  const copy = {};
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !Object.hasOwn(descriptor, 'value')) fail('JOURNAL_INVALID_RECORD');
    copy[key] = descriptor.value;
  }
  return copy;
}
function jobSnapshot(value) {
  const input = fields(value, JOB_FIELDS);
  if (!identifier(input.commandId) || !target(input.deviceId) || !target(input.relayKey)
      || !Number.isSafeInteger(input.doorNo) || input.doorNo < 1 || input.doorNo > 65535
      || !target(input.expectedModel) || !(integer(input.bindingRevision) || identifier(input.bindingRevision))
      || input.action !== 'ordinary-open' || !Number.isSafeInteger(input.expiresAt) || input.expiresAt <= 0) fail('JOURNAL_INVALID_COMMAND');
  return Object.freeze(Object.fromEntries(JOB_FIELDS.map(key => [key, input[key]])));
}
function contextSnapshot(value) {
  const input = fields(value, ['claimId', 'revision']);
  if (!identifier(input.claimId) || !integer(input.revision)) fail('JOURNAL_INVALID_CONTEXT');
  return Object.freeze({ claimId: input.claimId, revision: input.revision });
}
function resultSnapshot(value) {
  const input = fields(value, ['outcome', 'httpStatus', 'deviceStatusCode', 'subStatusCode', 'cleanupStatus', 'physicalStateVerified', 'retryAllowed'], ['outcome']);
  if (!OUTCOMES.includes(input.outcome)
      || (Object.hasOwn(input, 'httpStatus') && (!Number.isInteger(input.httpStatus) || input.httpStatus < 100 || input.httpStatus > 599))
      || (Object.hasOwn(input, 'deviceStatusCode') && (!Number.isInteger(input.deviceStatusCode) || input.deviceStatusCode < 0 || input.deviceStatusCode > 9999))
      || (Object.hasOwn(input, 'subStatusCode') && (typeof input.subStatusCode !== 'string' || input.subStatusCode.length < 1 || input.subStatusCode.length > 128 || /[\x00-\x1f\x7f]/.test(input.subStatusCode)))
      || (Object.hasOwn(input, 'cleanupStatus') && !['OK', 'FAILED'].includes(input.cleanupStatus))
      || (Object.hasOwn(input, 'physicalStateVerified') && input.physicalStateVerified !== false)
      || (Object.hasOwn(input, 'retryAllowed') && input.retryAllowed !== false)) fail('JOURNAL_INVALID_RESULT');
  const safe = { outcome: input.outcome };
  for (const key of ['httpStatus', 'deviceStatusCode', 'subStatusCode', 'cleanupStatus']) if (Object.hasOwn(input, key)) safe[key] = input[key];
  return Object.freeze({ ...safe, physicalStateVerified: false, retryAllowed: false });
}
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// An unfinished or damaged record is never a lease that can expire and be reclaimed.
// This journal intentionally retains claims, results, markers and partial writes.
// It assumes a trusted local directory; it does not assert Windows ACL or atomic
// transactions with the device/cloud service, nor protection against a local admin.
export function createDoorJournal({ directory, fs = nativeFs } = {}) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory) || /[\x00-\x1f\x7f]/.test(directory)) fail('JOURNAL_INVALID_DIRECTORY');
  const root = path.resolve(directory);
  let created = false;
  try { fs.mkdirSync(root, { recursive: false, mode: 0o700 }); created = true; }
  catch (error) { if (!error || error.code !== 'EEXIST') fail('JOURNAL_DIRECTORY_UNAVAILABLE'); }
  // File identifiers can exceed Number.MAX_SAFE_INTEGER (notably on Windows).
  // Request exact metadata and reject adapters that silently return rounded IDs.
  const statOptions = Object.freeze({ bigint: true });
  function preciseMetadata(metadata) {
    for (const key of ['dev', 'ino', 'nlink', 'size', 'mtimeNs']) {
      if (typeof metadata[key] !== 'bigint') fail('JOURNAL_INVALID_FILE_METADATA');
    }
    return metadata;
  }
  const lstat = name => preciseMetadata(fs.lstatSync(name, statOptions));
  const fstat = fd => preciseMetadata(fs.fstatSync(fd, statOptions));
  let originalDirectory;
  try {
    originalDirectory = lstat(root);
    if (originalDirectory.isSymbolicLink() || !originalDirectory.isDirectory()) fail('JOURNAL_DIRECTORY_UNAVAILABLE');
  } catch { fail('JOURNAL_DIRECTORY_UNAVAILABLE'); }
  function checkDirectory() {
    try {
      const current = lstat(root);
      if (current.isSymbolicLink() || !current.isDirectory() || current.dev !== originalDirectory.dev || current.ino !== originalDirectory.ino) fail('JOURNAL_DIRECTORY_CHANGED');
    } catch { fail('JOURNAL_DIRECTORY_CHANGED'); }
  }
  function syncDirectory(name, expected) {
    let fd;
    try {
      const before = lstat(name);
      if (before.isSymbolicLink() || !before.isDirectory()
          || (expected && (before.dev !== expected.dev || before.ino !== expected.ino))) fail('JOURNAL_DIRECTORY_SYNC_FAILED');
      fd = fs.openSync(name, fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY || 0) | (fs.constants.O_NOFOLLOW || 0));
      const opened = fstat(fd);
      if (!opened.isDirectory() || opened.dev !== before.dev || opened.ino !== before.ino) fail('JOURNAL_DIRECTORY_SYNC_FAILED');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
    } catch { fail('JOURNAL_DIRECTORY_SYNC_FAILED'); }
    finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* Remain failed closed. */ } } }
  }
  // The directory entry for a newly-created journal must also survive a crash.
  // Unsupported directory fsync fails closed; it is never silently skipped.
  if (created) { syncDirectory(root, originalDirectory); syncDirectory(path.dirname(root)); }
  const filename = (id, kind) => path.join(root, `${id}.${kind}.json`);
  function load(id, kind) {
    checkDirectory();
    const name = filename(id, kind);
    let fd;
    try {
      let before;
      try { before = lstat(name); }
      catch (error) { if (error && error.code === 'ENOENT') return null; throw error; }
      if (before.isSymbolicLink() || !before.isFile() || before.nlink !== 1n || before.size <= 0n || before.size > BigInt(MAX_RECORD_BYTES)) fail('JOURNAL_UNREADABLE_RECORD');
      fd = fs.openSync(name, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
      const opened = fstat(fd);
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino || opened.nlink !== 1n || opened.size !== before.size) fail('JOURNAL_UNREADABLE_RECORD');
      // The exact size is bounded above before conversion for Buffer allocation.
      const bytes = Buffer.alloc(Number(opened.size));
      let position = 0;
      while (position < bytes.length) {
        const count = fs.readSync(fd, bytes, position, bytes.length - position, position);
        if (!count) fail('JOURNAL_UNREADABLE_RECORD');
        position += count;
      }
      const after = fstat(fd);
      if (after.size !== opened.size || after.mtimeNs !== opened.mtimeNs) fail('JOURNAL_UNREADABLE_RECORD');
      // Fatal decoding avoids accepting damaged UTF-8 by replacement.
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    } catch { fail('JOURNAL_UNREADABLE_RECORD'); }
    finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch { fail('JOURNAL_UNREADABLE_RECORD'); } } }
  }
  function appendExclusive(id, kind, value) {
    checkDirectory();
    const bytes = Buffer.from(`${JSON.stringify(value)}\n`, 'utf8');
    if (bytes.length > MAX_RECORD_BYTES) fail('JOURNAL_INVALID_RECORD');
    let fd;
    try {
      fd = fs.openSync(filename(id, kind), fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
      const opened = fstat(fd);
      if (!opened.isFile() || opened.nlink !== 1n) fail('JOURNAL_WRITE_FAILED');
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
      const written = fstat(fd), named = lstat(filename(id, kind));
      if (written.nlink !== 1n || written.size !== BigInt(bytes.length) || named.isSymbolicLink() || !named.isFile()
          || named.dev !== opened.dev || named.ino !== opened.ino) fail('JOURNAL_WRITE_FAILED');
      fs.closeSync(fd);
      fd = undefined;
      syncDirectory(root, originalDirectory);
      checkDirectory();
      const durable = lstat(filename(id, kind));
      if (durable.isSymbolicLink() || !durable.isFile() || durable.dev !== opened.dev || durable.ino !== opened.ino
          || durable.nlink !== 1n || durable.size !== BigInt(bytes.length)) fail('JOURNAL_WRITE_FAILED');
      return true;
    } catch (error) {
      if (error && error.code === 'EEXIST') return false;
      fail('JOURNAL_WRITE_FAILED');
    } finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* Retained claim still forbids replay. */ } } }
  }
  function decode(raw, job, state) {
    const item = fields(raw, state === 'RESULT' ? ['version', 'state', 'job', 'context', 'result'] : ['version', 'state', 'job', 'context']);
    if (item.version !== 1 || item.state !== state || !equal(jobSnapshot(item.job), job)) fail('JOURNAL_BINDING_MISMATCH');
    const context = contextSnapshot(item.context);
    return { context, ...(state === 'RESULT' ? { result: resultSnapshot(item.result) } : {}) };
  }
  function read(value) {
    const job = jobSnapshot(value);
    const claimRaw = load(job.commandId, 'claim');
    const resultRaw = load(job.commandId, 'result');
    const reportedRaw = load(job.commandId, 'reported');
    if (!claimRaw) {
      if (resultRaw || reportedRaw) fail('JOURNAL_ORPHAN_RECORD');
      return Object.freeze({ status: 'NOT_FOUND' });
    }
    const claim = decode(claimRaw, job, 'SEND_STARTED');
    let result = UNKNOWN;
    if (resultRaw) {
      const completed = decode(resultRaw, job, 'RESULT');
      if (!equal(completed.context, claim.context)) fail('JOURNAL_BINDING_MISMATCH');
      result = completed.result;
    }
    if (reportedRaw) {
      const reported = decode(reportedRaw, job, 'REPORTED');
      if (!equal(reported.context, claim.context)) fail('JOURNAL_BINDING_MISMATCH');
    }
    return Object.freeze({ status: resultRaw ? 'RESULT' : 'UNKNOWN', job, context: claim.context, result, reported: Boolean(reportedRaw) });
  }
  function knownIds() {
    checkDirectory();
    let entries;
    try { entries = fs.readdirSync(root, { withFileTypes: true }); }
    catch { fail('JOURNAL_DIRECTORY_UNAVAILABLE'); }
    const ids = new Set();
    for (const entry of entries) {
      const match = /^([A-Za-z0-9_-]{1,128})\.(claim|result|reported)\.json$/.exec(entry.name);
      if (!match || entry.isSymbolicLink() || !entry.isFile()) fail('JOURNAL_UNKNOWN_ENTRY');
      ids.add(match[1]);
    }
    return [...ids].sort();
  }
  // Reject an unknown entry before accepting any new command in this journal.
  function pending() {
    const records = [];
    for (const id of knownIds()) {
      const raw = load(id, 'claim');
      if (!raw || !raw.job || raw.job.commandId !== id) fail('JOURNAL_ORPHAN_RECORD');
      const record = read(raw.job);
      if (!record.reported) records.push(record);
    }
    return records;
  }
  function claim(value, claimContext) {
    const job = jobSnapshot(value), context = contextSnapshot(claimContext);
    pending();
    const previous = read(job);
    if (previous.status !== 'NOT_FOUND') {
      if (!equal(previous.context, context)) fail('JOURNAL_CONTEXT_MISMATCH');
      return previous;
    }
    if (!appendExclusive(job.commandId, 'claim', { version: 1, state: 'SEND_STARTED', job, context })) {
      const raced = read(job);
      if (raced.status === 'NOT_FOUND' || !equal(raced.context, context)) fail('JOURNAL_CONTEXT_MISMATCH');
      return raced;
    }
    return Object.freeze({ status: 'CLAIMED', job, context });
  }
  function complete(value, valueResult) {
    const job = jobSnapshot(value), result = resultSnapshot(valueResult);
    const previous = read(job);
    if (previous.status === 'NOT_FOUND') fail('JOURNAL_CLAIM_REQUIRED');
    if (previous.status === 'RESULT') {
      if (!equal(previous.result, result)) fail('JOURNAL_RESULT_CONFLICT');
      return previous;
    }
    if (previous.reported) fail('JOURNAL_ALREADY_REPORTED');
    appendExclusive(job.commandId, 'result', { version: 1, state: 'RESULT', job, context: previous.context, result });
    const completed = read(job);
    if (completed.status !== 'RESULT' || !equal(completed.result, result)) fail('JOURNAL_RESULT_CONFLICT');
    return completed;
  }
  function markReported(value) {
    const job = jobSnapshot(value), previous = read(job);
    if (previous.status === 'NOT_FOUND') fail('JOURNAL_CLAIM_REQUIRED');
    if (!previous.reported) appendExclusive(job.commandId, 'reported', { version: 1, state: 'REPORTED', job, context: previous.context });
    const current = read(job);
    if (!current.reported) fail('JOURNAL_WRITE_FAILED');
    return current;
  }
  pending();
  return Object.freeze({ claim, read, complete, pending, markReported });
}
