import { TextDecoder } from 'node:util';
import { HikvisionClient } from './hikvision-client.mjs';

// Protocol: ISAPI section 8.26.2 / RemoteControlDoor XML schema. This is a
// single-use primitive, not a cloud claim, permission grant or unlocked CLI.
const ORDINARY_OPEN_XML = '<?xml version="1.0" encoding="UTF-8"?>\n'
  + '<RemoteControlDoor xmlns="http://www.isapi.org/ver20/XMLSchema" version="2.0"><cmd>open</cmd></RemoteControlDoor>\n';
const JOB_FIELDS = new Set(['action', 'doorNo', 'expectedModel', 'commandId', 'deviceId', 'relayKey',
  'bindingRevision', 'claimId', 'revision', 'issuedAt', 'expiresAt', 'siteKey']);
const CLOSE_TIMEOUT_MS = 50;
const RESPONSE_LIMIT = 65536;

function configurationError() {
  const error = new Error('Invalid Hikvision ordinary-open configuration.');
  error.code = 'HIKVISION_DOOR_CONFIGURATION';
  return error;
}

function validDoorNo(value) { return Number.isSafeInteger(value) && value >= 1 && value <= 65535; }
function validModel(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128
    && value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);
}

export function buildOrdinaryOpenRequest(doorNo) {
  if (!validDoorNo(doorNo)) throw configurationError();
  return { method: 'PUT', path: `/ISAPI/AccessControl/RemoteControl/door/${doorNo}`,
    body: Buffer.from(ORDINARY_OPEN_XML, 'utf8'), contentType: 'application/xml' };
}

function ownValue(object, key) {
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
}

function matchesJob(job, doorNo, expectedModel) {
  try {
    if (!job || typeof job !== 'object' || Array.isArray(job)) return false;
    const keys = Reflect.ownKeys(job);
    if (keys.some(key => typeof key !== 'string' || !JOB_FIELDS.has(key))) return false;
    // Inspect data properties only: a caller cannot supply an operation getter.
    if (keys.some(key => !Object.hasOwn(Object.getOwnPropertyDescriptor(job, key), 'value'))) return false;
    return ownValue(job, 'action') === 'ordinary-open' && ownValue(job, 'doorNo') === doorNo
      && ownValue(job, 'expectedModel') === expectedModel;
  } catch { return false; }
}

function xmlText(raw) {
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]/.test(raw) || raw.includes(']]>')) return null;
  let valid = true;
  const decoded = raw.replace(/&([^;]*);/g, (_entity, value) => {
    const known = { amp: '&', lt: '<', gt: '>', apos: "'", quot: '"' };
    if (Object.hasOwn(known, value)) return known[value];
    const numeric = /^#(?:[0-9]+|x[0-9A-Fa-f]+)$/.test(value)
      ? Number.parseInt(value.slice(value[1] === 'x' ? 2 : 1), value[1] === 'x' ? 16 : 10) : NaN;
    if (!Number.isSafeInteger(numeric) || !(numeric === 9 || numeric === 10 || numeric === 13
      || (numeric >= 0x20 && numeric <= 0xd7ff) || (numeric >= 0xe000 && numeric <= 0xfffd)
      || (numeric >= 0x10000 && numeric <= 0x10ffff))) { valid = false; return ''; }
    return String.fromCodePoint(numeric);
  });
  // An ampersand that is not part of one whole XML entity is invalid.
  if (raw.replace(/&[^;]*;/g, '').includes('&')) valid = false;
  return valid ? decoded : null;
}

function parseDeviceStatus(response) {
  try {
    if (!response || typeof response !== 'object' || !Buffer.isBuffer(response.body)
      || response.body.length === 0 || response.body.length > RESPONSE_LIMIT) return null;
    const text = new TextDecoder('utf-8', { fatal: true }).decode(response.body);
    // A deliberately bounded ResponseStatus subset: no DTD/entities, nested
    // markup, duplicate fields, comments or alternate document roots.
    const document = /^\s*(?:<\?xml\s+version="1\.0"(?:\s+encoding="UTF-8")?\s*\?>\s*)?<ResponseStatus\b([^<>]*)>([\s\S]*)<\/ResponseStatus>\s*$/.exec(text);
    if (!document) return null;
    const attributes = document[1];
    const attribute = /\s+([A-Za-z_][A-Za-z0-9_.-]*)\s*=\s*(?:"([^"<>]*)"|'([^'<>]*)')/gy;
    const seenAttributes = new Set();
    let position = 0;
    while (position < attributes.length) {
      if (!attributes.slice(position).trim()) break;
      attribute.lastIndex = position;
      const item = attribute.exec(attributes);
      if (!item || !['xmlns', 'version'].includes(item[1]) || seenAttributes.has(item[1])) return null;
      const value = xmlText(item[2] ?? item[3]);
      if (value === null || (item[1] === 'version' && !['1.0', '2.0'].includes(value))
        || (item[1] === 'xmlns' && !['http://www.isapi.org/ver20/XMLSchema', 'http://www.hikvision.com/ver20/XMLSchema'].includes(value))) return null;
      seenAttributes.add(item[1]); position = attribute.lastIndex;
    }
    const fields = new Map();
    const children = document[2];
    const child = /\s*<([A-Za-z_][A-Za-z0-9_.-]*)>([^<]*)<\/\1>/gy;
    position = 0;
    while (position < children.length) {
      if (!children.slice(position).trim()) break;
      child.lastIndex = position;
      const item = child.exec(children);
      if (!item || fields.has(item[1])) return null;
      const value = xmlText(item[2]);
      if (value === null) return null;
      fields.set(item[1], value.trim()); position = child.lastIndex;
    }
    const code = fields.get('statusCode');
    if (!/^(?:0|[1-9][0-9]{0,2})$/.test(code ?? '')) return null;
    if (code === '1' && fields.has('statusString') && fields.get('statusString') !== 'OK') return null;
    return Number(code);
  } catch { return null; }
}

function result(outcome, reason, httpStatus = null, deviceStatusCode = null) {
  return { outcome, reason, httpStatus, deviceStatusCode, physicalStateVerified: false };
}

async function closeOnce(client, closeMethod) {
  let timer;
  try {
    await Promise.race([
      Promise.resolve(Reflect.apply(closeMethod, client, [])),
      new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error('close timeout')), CLOSE_TIMEOUT_MS); }),
    ]);
    return 'OK';
  } catch { return 'FAILED'; }
  finally { clearTimeout(timer); }
}

/** Client injection is for synthetic tests; this primitive does not issue jobs. */
export function createHikvisionDoorProvider({ client, doorNo, expectedModel } = {}) {
  let requestMethod, closeMethod;
  try {
    if (!validDoorNo(doorNo) || !validModel(expectedModel) || !client || typeof client !== 'object') throw configurationError();
    requestMethod = client.request; closeMethod = client.close;
    if (typeof requestMethod !== 'function' || typeof closeMethod !== 'function') throw configurationError();
  } catch { throw configurationError(); }
  let consumed = false;
  return Object.freeze({
    async execute(job) {
      if (consumed) return { ...result('REPLAY', 'ALREADY_CONSUMED'), cleanupStatus: 'NOT_REQUIRED' };
      consumed = true;
      let outcome;
      try {
        if (!matchesJob(job, doorNo, expectedModel)) outcome = result('REJECTED', 'INVALID_JOB');
        else {
          const response = await Reflect.apply(requestMethod, client, [buildOrdinaryOpenRequest(doorNo)]);
          const httpStatus = Number.isInteger(response?.status) && response.status >= 100 && response.status <= 599 ? response.status : null;
          const code = parseDeviceStatus(response);
          if (httpStatus !== null && code !== null && code !== 1) outcome = result('REJECTED', 'DEVICE_REJECTED', httpStatus, code);
          else if (httpStatus !== null && httpStatus >= 200 && httpStatus < 300 && code === 1) outcome = result('DEVICE_ACCEPTED', 'DEVICE_STATUS_OK', httpStatus, code);
          else outcome = result('UNKNOWN_NO_RETRY', 'UNCONFIRMED_RESPONSE', httpStatus, code);
        }
      } catch { outcome = result('UNKNOWN_NO_RETRY', 'TRANSPORT_OR_PROTOCOL_ERROR'); }
      const cleanupStatus = await closeOnce(client, closeMethod);
      return { ...outcome, cleanupStatus };
    },
  });
}

/** Explicit future local factory; no CLI, cloud job, TLS bypass or automatic execution. */
export function createPinnedHikvisionDoorProvider(connection, { doorNo, expectedModel } = {}) {
  if (!validDoorNo(doorNo) || !validModel(expectedModel)) throw configurationError();
  return createHikvisionDoorProvider({ client: new HikvisionClient(connection), doorNo, expectedModel });
}
