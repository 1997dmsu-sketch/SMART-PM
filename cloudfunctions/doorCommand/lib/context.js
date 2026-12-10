'use strict';
const { createHash, timingSafeEqual } = require('node:crypto');
const { types } = require('node:util');
const ID = /^[A-Za-z0-9_-]{1,128}$/;
class DoorError extends Error {
  constructor(code) { super(code); this.name = 'DoorError'; this.code = code; }
}
const SAFE_ERROR_CODES = new Set(['INVALID_INPUT', 'WX_IDENTITY_REQUIRED', 'RELAY_UNAUTHORIZED', 'INVALID_OUTCOME',
  'DEVICE_BINDING_INVALID', 'EXECUTION_DISABLED', 'CONFIGURATION_INVALID', 'CLOCK_UNAVAILABLE', 'COMMAND_ID_UNAVAILABLE',
  'DEVICE_NOT_UNIQUE', 'USER_NOT_UNIQUE', 'PERMISSION_DENIED', 'CONFIGURATION_CHANGED', 'AUTHORIZATION_UNVERIFIED',
  'BINDING_CHANGED', 'RELAY_REVOKED', 'RELAY_UNAVAILABLE', 'REQUEST_ID_CONFLICT', 'COMMAND_STATE_INVALID', 'COMMAND_ID_COLLISION',
  'DEVICE_COMMAND_UNRESOLVED', 'COMMAND_NOT_FOUND', 'CLAIM_MISMATCH', 'COMMAND_NOT_CLAIMED', 'COMMAND_EXPIRED',
  'AUTHORIZATION_CHANGED', 'REPORT_CONFLICT', 'COMMAND_NOT_EXECUTING']);
function safeDoorCode(error) { return error instanceof DoorError && SAFE_ERROR_CODES.has(error.code) ? error.code : null; }
function fail(code) { throw new DoorError(code); }
function id(value) { return typeof value === 'string' && ID.test(value); }
function data(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || types.isProxy(value)) fail('INVALID_INPUT');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const result = Object.create(null);
  for (const key of Reflect.ownKeys(descriptors)) {
    if (typeof key !== 'string' || !Object.hasOwn(descriptors[key], 'value')) fail('INVALID_INPUT');
    Object.defineProperty(result, key, { value: descriptors[key].value, enumerable: true });
  }
  return result;
}
const FIELDS = Object.freeze({
  request: ['action', 'deviceId', 'requestId'], getStatus: ['action', 'commandId'],
  claim: ['action', 'relayKey', 'token'],
  begin: ['action', 'relayKey', 'token', 'commandId', 'claimId', 'revision'],
  report: ['action', 'relayKey', 'token', 'commandId', 'claimId', 'revision', 'outcome', 'httpStatus', 'deviceStatusCode', 'subStatusCode'],
});
function input(event) {
  const result = data(event);
  // CloudBase SDK invocations inject platform metadata; it never establishes
  // identity for this function and must not be treated as request fields.
  const platform = ['userInfo', 'tcbContext'];
  if (!Object.hasOwn(FIELDS, result.action)
    || Object.keys(result).some(key => !FIELDS[result.action].includes(key) && !platform.includes(key))) fail('INVALID_INPUT');
  for (const key of ['deviceId', 'requestId', 'commandId', 'claimId', 'relayKey']) {
    if (Object.hasOwn(result, key) && !id(result[key])) fail('INVALID_INPUT');
  }
  const required = FIELDS[result.action].filter(key => !['httpStatus', 'deviceStatusCode', 'subStatusCode'].includes(key));
  if (required.some(key => !Object.hasOwn(result, key))) fail('INVALID_INPUT');
  if (Object.hasOwn(result, 'revision') && (!Number.isSafeInteger(result.revision) || result.revision < 1)) fail('INVALID_INPUT');
  return result;
}
function wxIdentity(context) {
  const source = data(context);
  if (!id(source.OPENID) || !id(source.APPID)) fail('WX_IDENTITY_REQUIRED');
  return { kind: 'wx', openid: source.OPENID, appId: source.APPID };
}
function sha256(value) { return createHash('sha256').update(value, 'utf8').digest('hex'); }
function validRelay(record, relayKey) {
  return Boolean(record && record.relayKey === relayKey && record.enabled === true
    && typeof record.tokenHash === 'string' && /^[a-f0-9]{64}$/.test(record.tokenHash)
    && Number.isSafeInteger(record.credentialRevision) && record.credentialRevision >= 0
    && Array.isArray(record.deviceIds) && record.deviceIds.length >= 1 && record.deviceIds.length <= 64
    && record.deviceIds.every(value => id(value)) && new Set(record.deviceIds).size === record.deviceIds.length);
}
function relayIdentity(event, record) {
  if (typeof event.token !== 'string' || event.token.length < 32 || event.token.length > 256 || /[\x00-\x20\x7f]/.test(event.token)) fail('RELAY_UNAUTHORIZED');
  if (!validRelay(record, event.relayKey)) fail('RELAY_UNAUTHORIZED');
  const actual = Buffer.from(sha256(event.token), 'hex');
  const expected = Buffer.from(record.tokenHash, 'hex');
  if (!timingSafeEqual(actual, expected)) fail('RELAY_UNAUTHORIZED');
  return { kind: 'relay', relayKey: record.relayKey, credentialRevision: record.credentialRevision };
}
module.exports = { DoorError, safeDoorCode, fail, id, input, wxIdentity, relayIdentity, validRelay, sha256 };
