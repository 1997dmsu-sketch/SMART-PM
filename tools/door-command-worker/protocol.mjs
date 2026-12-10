export const AUTHORIZATION = 'EXECUTE_ONE_ISSUED_COMMAND';
export const JOB_FIELDS = Object.freeze(['commandId', 'deviceId', 'relayKey', 'doorNo', 'expectedModel', 'bindingRevision', 'action', 'expiresAt']);
export const BINDING_FIELDS = Object.freeze(['deviceId', 'relayKey', 'doorNo', 'expectedModel', 'bindingRevision']);
export const OUTCOMES = Object.freeze(['COMMAND_ACCEPTED', 'DEVICE_REJECTED', 'UNKNOWN_NO_RETRY', 'REPLAY_REJECTED', 'INVALID_COMMAND']);
export const identifier = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
export const revision = value => Number.isSafeInteger(value) && value >= 0;
export function own(value, key) {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
  } catch { return undefined; }
}
export function exact(value, keys) {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const observed = Reflect.ownKeys(value);
    return observed.length === keys.length && observed.every(key => typeof key === 'string' && keys.includes(key)
      && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key), 'value'));
  } catch { return false; }
}
export function bindingSnapshot(value) {
  try {
    const copy = Object.fromEntries(BINDING_FIELDS.map(key => [key, own(value, key)]));
    if (!identifier(copy.deviceId) || !identifier(copy.relayKey) || !Number.isSafeInteger(copy.doorNo)
      || copy.doorNo < 1 || copy.doorNo > 65535 || typeof copy.expectedModel !== 'string'
      || !/^[A-Za-z0-9_.()-]{1,64}$/.test(copy.expectedModel)
      || !(revision(copy.bindingRevision) || identifier(copy.bindingRevision))) return null;
    return Object.freeze(copy);
  } catch { return null; }
}
export function jobSnapshot(value) {
  if (!exact(value, JOB_FIELDS)) return null;
  try {
    const copy = Object.fromEntries(JOB_FIELDS.map(key => [key, own(value, key)]));
    if (!bindingSnapshot(copy) || !identifier(copy.commandId) || copy.action !== 'ordinary-open'
      || !Number.isSafeInteger(copy.expiresAt) || copy.expiresAt <= 0) return null;
    return Object.freeze(copy);
  } catch { return null; }
}
export const sameBinding = (left, right) => Boolean(left && right && BINDING_FIELDS.every(key => left[key] === right[key]));
export const sameJob = (left, right) => Boolean(left && right && JOB_FIELDS.every(key => left[key] === right[key]));
export function safeResult(value) {
  try {
    const outcome = own(value, 'outcome');
    if (!OUTCOMES.includes(outcome)) return null;
    const result = { outcome, physicalStateVerified: false, retryAllowed: false };
    const status = own(value, 'httpStatus');
    const deviceStatus = own(value, 'deviceStatusCode');
    if (status !== undefined && status !== null) {
      if (!Number.isSafeInteger(status) || status < 100 || status > 599) return null;
      result.httpStatus = status;
    }
    if (deviceStatus !== undefined && deviceStatus !== null) {
      if (!Number.isSafeInteger(deviceStatus) || deviceStatus < 0 || deviceStatus > 9999) return null;
      result.deviceStatusCode = deviceStatus;
    }
    const subStatus = own(value, 'subStatusCode');
    if (subStatus !== undefined && subStatus !== null) {
      if (typeof subStatus !== 'string' || subStatus.length < 1 || subStatus.length > 128 || /[\x00-\x1f\x7f]/.test(subStatus)) return null;
      result.subStatusCode = subStatus;
    }
    const cleanup = own(value, 'cleanupStatus');
    if (cleanup === 'OK' || cleanup === 'FAILED') result.cleanupStatus = cleanup;
    return Object.freeze(result);
  } catch { return null; }
}
export const unknown = () => Object.freeze({ outcome: 'UNKNOWN_NO_RETRY', physicalStateVerified: false, retryAllowed: false });
export function fixedError(code) { const error = new Error(code); error.code = code; return error; }
export async function bounded(operation, milliseconds) {
  let timer;
  try {
    return await Promise.race([Promise.resolve().then(operation), new Promise((_resolve, reject) => {
      timer = setTimeout(() => reject(fixedError('DOOR_OPERATION_TIMEOUT')), milliseconds);
    })]);
  } finally { clearTimeout(timer); }
}
