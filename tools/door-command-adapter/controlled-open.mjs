// In-memory command preparation only. No cloud identity, queue, durable journal,
// worker startup or real-device authorization is created by this module.
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const FIELDS = ['commandId', 'deviceId', 'relayKey', 'doorNo', 'expectedModel', 'bindingRevision', 'action', 'expiresAt'];
const BINDING_FIELDS = ['deviceId', 'relayKey', 'doorNo', 'expectedModel', 'bindingRevision'];
const SAFE_OUTCOMES = new Set(['COMMAND_ACCEPTED', 'DEVICE_REJECTED', 'UNKNOWN_NO_RETRY', 'REPLAY_REJECTED', 'INVALID_COMMAND']);
const own = (value, key) => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const field = Object.getOwnPropertyDescriptor(value, key);
  return field && Object.hasOwn(field, 'value') ? field.value : undefined;
};
const identifier = value => typeof value === 'string' && ID.test(value);
const revision = value => Number.isSafeInteger(value) && value >= 0 || identifier(value);
const safeModel = value => typeof value === 'string' && /^[A-Za-z0-9_.()-]{1,64}$/.test(value);
function bindingSnapshot(value) {
  const result = Object.fromEntries(BINDING_FIELDS.map(key => [key, own(value, key)]));
  if (!identifier(result.deviceId) || !identifier(result.relayKey) || !Number.isSafeInteger(result.doorNo)
    || result.doorNo < 1 || result.doorNo > 65535 || !safeModel(result.expectedModel) || !revision(result.bindingRevision)) return null;
  return Object.freeze(result);
}
const blocked = code => Object.freeze({ outcome: 'BLOCKED', code, physicalStateVerified: false, retryAllowed: false });
function sameBinding(left, right) { return Boolean(left && right && BINDING_FIELDS.every(key => left[key] === right[key])); }

export function createControlledDoorCommand({ binding, provider, readCurrentBinding, now = Date.now } = {}) {
  const snapshot = bindingSnapshot(binding);
  const execute = own(provider, 'execute');
  if (!snapshot || typeof execute !== 'function' || typeof readCurrentBinding !== 'function' || typeof now !== 'function') throw new Error('INVALID_DOOR_ADAPTER_CONFIGURATION');
  const contexts = new WeakMap();
  const tokens = new WeakMap();
  const commandIds = new Set();
  let closed = false;
  const time = () => { try { const value = now(); return Number.isSafeInteger(value) && value >= 0 ? value : null; } catch { return null; } };

  function prepare(job) {
    if (closed) return blocked('ADAPTER_CLOSED');
    try {
      if (!job || typeof job !== 'object' || Array.isArray(job)
        || Object.keys(job).some(key => !FIELDS.includes(key))) return blocked('INVALID_COMMAND');
      const copy = Object.fromEntries(FIELDS.map(key => [key, own(job, key)]));
      const currentTime = time();
      if (!identifier(copy.commandId) || copy.action !== 'ordinary-open' || !sameBinding(snapshot, bindingSnapshot(copy))
        || !Number.isSafeInteger(copy.expiresAt) || currentTime === null || copy.expiresAt <= currentTime
        || copy.expiresAt - currentTime > 60000) return blocked('INVALID_OR_EXPIRED_COMMAND');
      if (commandIds.has(copy.commandId)) return blocked('COMMAND_ALREADY_SEEN');
      commandIds.add(copy.commandId);
      const immutable = Object.freeze(copy);
      const context = Object.freeze({ commandId: copy.commandId, deviceId: copy.deviceId, doorNo: copy.doorNo,
        expectedModel: copy.expectedModel, expiresAt: copy.expiresAt });
      contexts.set(context, { job: immutable, createdAt: currentTime, approved: false });
      return Object.freeze({ outcome: 'PREPARED', context, executionEnabled: false });
    } catch { return blocked('INVALID_COMMAND'); }
  }

  function approve(context, confirmation) {
    if (closed || !context || typeof context !== 'object') return blocked('INVALID_REVIEW_CONTEXT');
    const review = contexts.get(context);
    if (!review || review.approved) return blocked('INVALID_REVIEW_CONTEXT');
    review.approved = true;
    if (confirmation !== true) return blocked('REVIEW_DECLINED');
    const currentTime = time();
    if (currentTime === null || currentTime < review.createdAt || currentTime >= review.job.expiresAt) return blocked('COMMAND_EXPIRED');
    const token = Object.freeze({});
    tokens.set(token, { job: review.job, createdAt: review.createdAt, consumed: false });
    return Object.freeze({ outcome: 'APPROVED_IN_MEMORY', token, executionEnabled: false });
  }

  async function executeOnce(token, { signal } = {}) {
    if (closed || !token || typeof token !== 'object') return blocked('INVALID_EXECUTION_TOKEN');
    const record = tokens.get(token);
    if (!record || record.consumed) return blocked('INVALID_EXECUTION_TOKEN');
    // Consume before the asynchronous recheck; concurrent or failed calls may
    // never reuse this token or commandId inside this runtime.
    record.consumed = true;
    const job = record.job;
    const canStart = () => { const currentTime = time(); return !closed && !(signal && signal.aborted)
      && currentTime !== null && currentTime >= record.createdAt && currentTime < job.expiresAt; };
    if (!canStart()) return blocked(signal && signal.aborted ? 'CANCELLED_BEFORE_DISPATCH' : 'COMMAND_EXPIRED');
    let currentBinding;
    try { currentBinding = bindingSnapshot(await readCurrentBinding()); }
    catch { return blocked('BINDING_RECHECK_UNAVAILABLE'); }
    if (!canStart()) return blocked(signal && signal.aborted ? 'CANCELLED_BEFORE_DISPATCH' : 'COMMAND_EXPIRED');
    if (!sameBinding(snapshot, currentBinding)) return blocked('BINDING_CHANGED');
    let result;
    try { result = await execute.call(provider, job); }
    catch { return Object.freeze({ outcome: 'UNKNOWN_NO_RETRY', code: 'PROVIDER_RESULT_UNCONFIRMED', physicalStateVerified: false, retryAllowed: false }); }
    const providerOutcome = own(result, 'outcome');
    const outcome = new Map([['DEVICE_ACCEPTED', 'COMMAND_ACCEPTED'], ['REJECTED', 'DEVICE_REJECTED'],
      ['REPLAY', 'REPLAY_REJECTED']]).get(providerOutcome) || providerOutcome;
    // Do not pass exception strings, raw responses, origins or credentials into
    // a report. A device acknowledgement still is not a physical-open proof.
    if (!SAFE_OUTCOMES.has(outcome)) return Object.freeze({ outcome: 'UNKNOWN_NO_RETRY', code: 'PROVIDER_RESULT_UNCONFIRMED', physicalStateVerified: false, retryAllowed: false });
    const clean = { outcome, physicalStateVerified: false, retryAllowed: false,
      cancelledAfterDispatch: Boolean(signal && signal.aborted) };
    const status = own(result, 'httpStatus');
    if (Number.isSafeInteger(status) && status >= 100 && status <= 599) clean.httpStatus = status;
    const deviceStatus = own(result, 'deviceStatusCode');
    if (Number.isSafeInteger(deviceStatus) && deviceStatus >= 0 && deviceStatus <= 9999) clean.deviceStatusCode = deviceStatus;
    const subStatus = own(result, 'subStatusCode');
    if (typeof subStatus === 'string' && subStatus.length > 0 && subStatus.length <= 128 && !/[\x00-\x1f\x7f]/.test(subStatus)) clean.subStatusCode = subStatus;
    const cleanup = own(result, 'cleanupStatus');
    if (cleanup === 'OK' || cleanup === 'FAILED') clean.cleanupStatus = cleanup;
    return Object.freeze(clean);
  }

  function close() { closed = true; }
  return Object.freeze({ prepare, approve, executeOnce, close });
}
