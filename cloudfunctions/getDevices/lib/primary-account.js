'use strict';
// Shared by the two independently packaged functions. A reserved gate OR relay
// never falls through to ordinary multi-resident dispatch when its rule is absent.
const { createHash } = require('node:crypto');
const { types } = require('node:util');
const DEVICE = 'qsy-gate-01';
const RELAY = 'qsy-relay-01';
const COMMON = ['deviceId', 'relayKey', 'doorNo', 'bindingRevision', 'userDocId', 'openid', 'appId'];
const PILOT = [...COMMON, 'startsAt', 'endsAt'];
const ACCOUNT = ['deviceId', 'deviceDocId', 'relayKey', 'doorNo', 'bindingRevision', 'expectedModel',
  'userDocId', 'openid', 'appId', 'startsAt', 'revision'];
const id = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
const revision = value => Number.isSafeInteger(value) && value >= 0 || id(value);
const reserved = target => target.deviceId === DEVICE || target.relayKey === RELAY;

function record(value) {
  return value && typeof value === 'object' && !Array.isArray(value) && !types.isProxy(value)
    && Object.getPrototypeOf(value) === Object.prototype
    && Reflect.ownKeys(value).every(key => {
      const desc = Object.getOwnPropertyDescriptor(value, key);
      return typeof key === 'string' && desc.enumerable && Object.hasOwn(desc, 'value');
    });
}
function fieldsOf(rule, fields, fail) {
  if (!record(rule) || Reflect.ownKeys(rule).length !== fields.length || !fields.every(key => Object.hasOwn(rule, key))
    || !['deviceId', 'relayKey', 'userDocId', 'openid', 'appId'].every(key => id(rule[key]))
    || !Number.isSafeInteger(rule.doorNo) || rule.doorNo < 1 || rule.doorNo > 65535 || !revision(rule.bindingRevision)
    || !Number.isSafeInteger(rule.startsAt) || rule.startsAt < 0) fail('CONFIGURATION_INVALID');
  return Object.fromEntries(fields.map(key => [key, rule[key]]));
}
function digest(fields) { return createHash('sha256').update(JSON.stringify(fields)).digest('hex'); }
function pilotFor(document, target, now, fail) {
  if (!Object.hasOwn(document, 'primaryPilot')) return null;
  const pilot = Object.getOwnPropertyDescriptor(document, 'primaryPilot').value;
  if (!record(pilot)) fail('CONFIGURATION_INVALID');
  if (id(pilot.relayKey) && target.relayKey !== pilot.relayKey
    && (target.deviceId === undefined || id(pilot.deviceId) && target.deviceId !== pilot.deviceId)) return null;
  const fields = fieldsOf(pilot, PILOT, fail);
  if (!Number.isSafeInteger(fields.endsAt) || fields.endsAt <= fields.startsAt
    || fields.endsAt - fields.startsAt > 1800000) fail('CONFIGURATION_INVALID');
  if (now < fields.startsAt || now >= fields.endsAt) fail('EXECUTION_DISABLED');
  return Object.freeze({ ...fields, pilotId: 'primary_pilot_' + digest(fields) });
}
function primaryScope(document, target, now, fail) {
  if (!document || !Number.isSafeInteger(now) || now < 0) fail('CONFIGURATION_INVALID');
  // A claim carries only the relay. Check the reserved device too, so a
  // conflicting pilot pointing that device at another relay cannot be missed.
  const pilotTarget = target.relayKey === RELAY && target.deviceId === undefined
    ? { relayKey: RELAY, deviceId: DEVICE } : target;
  const pilot = pilotFor(document, pilotTarget, now, fail);
  const hasAccount = Object.hasOwn(document, 'primaryAccount');
  const rule = hasAccount && Object.getOwnPropertyDescriptor(document, 'primaryAccount').value;
  if (!reserved(target)) {
    // A renamed document must not re-enter generic dispatch under a new pair.
    if (record(rule) && id(target.deviceDocId) && target.deviceDocId === rule.deviceDocId) fail('BINDING_CHANGED');
    return { pilot, account: null };
  }
  if (target.relayKey !== RELAY || target.deviceId !== undefined && target.deviceId !== DEVICE
    || target.doorNo !== undefined && target.doorNo !== 1
    || target.expectedModel !== undefined && target.expectedModel !== 'DS-K1T671BM') fail('BINDING_CHANGED');
  if (pilot) {
    if (hasAccount || pilot.deviceId !== DEVICE || pilot.relayKey !== RELAY || pilot.doorNo !== 1) fail('CONFIGURATION_INVALID');
    return { pilot, account: null };
  }
  if (!hasAccount) fail('EXECUTION_DISABLED');
  const fields = fieldsOf(rule, ACCOUNT, fail);
  if (fields.deviceId !== DEVICE || fields.relayKey !== RELAY || !id(fields.deviceDocId)
    || fields.doorNo !== 1 || fields.expectedModel !== 'DS-K1T671BM'
    || fields.startsAt < 1 || !Number.isSafeInteger(fields.revision) || fields.revision < 1
    || fields.revision !== document.revision) fail('CONFIGURATION_INVALID');
  if (now < fields.startsAt) fail('EXECUTION_DISABLED');
  return { pilot: null, account: Object.freeze({ ...fields, accountId: 'primary_account_' + digest(fields) }) };
}
function eligible(scope, user, device) {
  const rule = scope.account || scope.pilot;
  return !rule || (rule.userDocId === user._id && rule.openid === user._openid && rule.appId === user.wechatAppId
    && rule.deviceId === device.deviceId && rule.relayKey === device.relayKey
    && rule.doorNo === device.doorNo && rule.bindingRevision === device.bindingRevision
    && (!scope.account || rule.deviceDocId === device._id && rule.expectedModel === device.expectedModel));
}
module.exports = { primaryScope, eligible, reserved };
