'use strict';

// Provider I/O is injected and never runs during import. A product/firmware
// compatibility check remains required before enabling the production gate.
// Timed resident generation is a distinct vendor capability: type 3 is the
// periodic keyboard password. The existing type 2 add path is unchanged.
const TIMED_ADD_CONTRACT = 'ttlock-keyboardpwd-add-timed-v3';
function fail(code) { throw Object.assign(new Error(code), { code }); }
function ttlockCredentialId(value) {
  return (Number.isSafeInteger(value) && value > 0)
    || (typeof value === 'string' && /^[1-9][0-9]{0,15}$/.test(value) && Number.isSafeInteger(Number(value)));
}
function buildTTLockRequest(job, credentials, timestamp) {
  if (!job || !['add', 'change', 'delete'].includes(job.operation)
    || !Number.isSafeInteger(job.device?.lockId) || job.device.lockId < 1
    || !Number.isSafeInteger(timestamp) || timestamp < 1) fail('PROVIDER_CONFIGURATION_REQUIRED');
  if (job.timed !== undefined && job.timed !== true) fail('PROVIDER_CONFIGURATION_REQUIRED');
  if (job.timed === true && !['add', 'change'].includes(job.operation)) fail('PROVIDER_CONFIGURATION_REQUIRED');
  if (!credentials || typeof credentials.clientId !== 'string' || !credentials.clientId
    || typeof credentials.accessToken !== 'string' || !credentials.accessToken) fail('PROVIDER_CONFIGURATION_REQUIRED');
  const fields = { clientId: credentials.clientId, accessToken: credentials.accessToken,
    lockId: String(job.device.lockId), date: String(timestamp) };
  if (job.operation !== 'delete') {
    if (typeof job.pin !== 'string' || !/^\d{6,10}$/.test(job.pin)) fail('INVALID_PIN');
    if (!Number.isSafeInteger(job.validFrom) || !Number.isSafeInteger(job.validTo)
      || job.validFrom >= job.validTo || timestamp >= job.validTo) fail('ACCESS_EXPIRED');
    fields[job.operation === 'change' ? 'newKeyboardPwd' : 'keyboardPwd'] = job.pin;
    if (job.timed === true) {
      // TTLock only accepts minute precision here. Round the start up and the
      // exclusive end down so the device window is entirely inside the lease.
      const start = Math.ceil(job.validFrom / 60000) * 60000;
      const end = Math.floor(job.validTo / 60000) * 60000;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start >= end || timestamp >= end) {
        fail('ACCESS_EXPIRED');
      }
      fields.startDate = String(start);
      fields.endDate = String(end - 1);
    } else {
      fields.startDate = String(job.validFrom);
      // Our lease upper bound is exclusive; never extend the device validity.
      fields.endDate = String(job.validTo - 1);
    }
  }
  if (job.operation === 'add') Object.assign(fields, { keyboardPwdType: job.timed === true ? '3' : '2', addType: '2' });
  else {
    if (!ttlockCredentialId(job.providerCredentialId)) fail('CREDENTIAL_STATE_INVALID');
    fields.keyboardPwdId = String(job.providerCredentialId);
    fields[job.operation === 'change' ? 'changeType' : 'deleteType'] = '2';
  }
  return { method: 'POST', url: `https://cnapi.ttlock.com/v3/keyboardPwd/${job.operation}`,
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(fields).toString() };
}

function normalizeTTLock(response, operation, existingId, expectedLockId) {
  if (!response || !Number.isInteger(response.status) || response.status < 200 || response.status >= 300
    || !response.body || typeof response.body !== 'object' || Array.isArray(response.body)
    || !Number.isInteger(response.body.errcode)) return { outcome: 'UNKNOWN_NO_RETRY' };
  if (response.body.errcode !== 0) return { outcome: 'DEVICE_REJECTED' };
  if (Object.hasOwn(response.body, 'lockId') && expectedLockId !== undefined
    && (!ttlockCredentialId(response.body.lockId) || String(response.body.lockId) !== String(expectedLockId))) return { outcome: 'UNKNOWN_NO_RETRY' };
  const value = operation === 'add' ? response.body.keyboardPwdId : existingId;
  if (!ttlockCredentialId(value)) return { outcome: 'UNKNOWN_NO_RETRY' };
  return { outcome: 'COMMAND_ACCEPTED', providerCredentialId: String(value) };
}

function createTTLockAdapter({ transport, tokenProvider, now = Date.now, readiness } = {}) {
  if (typeof transport !== 'function' || typeof tokenProvider !== 'function') fail('PROVIDER_CONFIGURATION_REQUIRED');
  return Object.freeze({
    contractVersion: 'ttlock-keyboardpwd-v3-gateway-v1',
    timedKeyboardPwd: Object.freeze({ contractVersion: TIMED_ADD_CONTRACT, keyboardPwdType: '3' }),
    validatePin: pin => typeof pin === 'string' && /^\d{6,10}$/.test(pin),
    async writeReady() {
      if (typeof readiness !== 'function') return true;
      try { return (await readiness()) === true; } catch { return false; }
    },
    async execute(job, { beforeSend }) {
      const lockId = job?.device?.lockId;
      if (!Number.isSafeInteger(lockId) || lockId < 1) fail('DEVICE_BINDING_INVALID');
      const credentials = await tokenProvider(lockId);
      if (job.device.lockId !== lockId) fail('DEVICE_BINDING_CHANGED');
      const request = buildTTLockRequest(job, credentials, now());
      await beforeSend();
      const response = await transport(request); // one mutation, no automatic retry
      return normalizeTTLock(response, job.operation, job.providerCredentialId, lockId);
    },
  });
}

module.exports = { TIMED_ADD_CONTRACT, buildTTLockRequest, normalizeTTLock, createTTLockAdapter };
