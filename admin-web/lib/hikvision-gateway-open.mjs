import { TextDecoder } from 'node:util';
import { HikvisionClient } from './hikvision-client.mjs';

// Device Gateway REST ordinary-open provider (abstraction).
//
// The target gate (栖山苑大门 / QSYGate01) is an ISUP 5.0 device reached through
// a Device Gateway, NOT a direct ISAPI device. The gateway's REST open contract
// was retrieved on 2026-12-08 and is implemented as the concrete functions below
// (buildGatewayOrdinaryOpenRequest / parseGatewayOrdinaryAcceptance). The generic
// provider here stays injectable (buildRequest / parseAcceptance) so synthetic
// tests never need the real HTTPS/Digest client, and never guesses a contract.
//
// Three distinct facts are recorded separately and never conflated:
//   1. httpStatus             transport   — the HTTP request reached the gateway.
//   2. gatewayAccepted        business    — the gateway acknowledged the command
//                                           (true = accepted, false = rejected,
//                                           null/undefined = unconfirmed).
//   3. physicalReleaseVerified physical   — the door actually released. Always
//                                           false here; verified only on site.
// An HTTP 200 never implies gateway acceptance, and gateway acceptance never
// implies physical release.

const CLOSE_TIMEOUT_MS = 50;

function configurationError() {
  const error = new Error('Invalid Hikvision gateway ordinary-open configuration.');
  error.code = 'HIKVISION_GATEWAY_CONFIGURATION';
  return error;
}

function validDoorNo(value) { return Number.isSafeInteger(value) && value >= 1 && value <= 65535; }
function validModel(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 128
    && value.trim() === value && !/[\x00-\x1f\x7f]/.test(value);
}

function isPlainRequest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return typeof value.method === 'string' && typeof value.path === 'string'
    && (value.body === undefined || Buffer.isBuffer(value.body) || typeof value.body === 'string');
}

function matchesJob(job, doorNo, expectedModel) {
  try {
    return Boolean(job && typeof job === 'object' && !Array.isArray(job)
      && job.action === 'ordinary-open' && job.doorNo === doorNo && job.expectedModel === expectedModel);
  } catch { return false; }
}

function classify(httpStatus, gatewayAccepted) {
  const transportOk = httpStatus !== null && httpStatus >= 200 && httpStatus < 300;
  if (!transportOk) return 'UNKNOWN_NO_RETRY';
  if (gatewayAccepted === true) return 'DEVICE_ACCEPTED';
  if (gatewayAccepted === false) return 'REJECTED';
  return 'UNKNOWN_NO_RETRY';
}

function reasonFor(outcome, gatewayAccepted) {
  if (outcome === 'DEVICE_ACCEPTED') return 'GATEWAY_ACCEPTED';
  if (outcome === 'REJECTED') return 'GATEWAY_REJECTED';
  if (gatewayAccepted === null || gatewayAccepted === undefined) return 'GATEWAY_RESPONSE_UNCONFIRMED';
  return 'GATEWAY_RESPONSE_UNCONFIRMED';
}

function outcome(httpStatus, gatewayAccepted, deviceStatusCode = null, subStatusCode = null) {
  const state = classify(httpStatus, gatewayAccepted);
  return {
    outcome: state,
    reason: reasonFor(state, gatewayAccepted),
    httpStatus,
    gatewayAccepted: gatewayAccepted === true || gatewayAccepted === false ? gatewayAccepted : null,
    deviceStatusCode,
    subStatusCode,
    physicalReleaseVerified: false,
  };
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

/**
 * Device Gateway REST ordinary-open provider. The open contract is injected:
 *   buildRequest(doorNo)  -> { method, path, body?, contentType? }  (site contract)
 *   parseAcceptance(resp) -> true | false | null                    (site contract)
 * No path, command code or success code is hardcoded or guessed here.
 */
export function createGatewayOpenProvider({ client, buildRequest, parseAcceptance, doorNo, expectedModel } = {}) {
  let requestMethod, closeMethod;
  try {
    if (!validDoorNo(doorNo) || !validModel(expectedModel) || !client || typeof client !== 'object'
      || typeof buildRequest !== 'function' || typeof parseAcceptance !== 'function') throw configurationError();
    requestMethod = client.request; closeMethod = client.close;
    if (typeof requestMethod !== 'function' || typeof closeMethod !== 'function') throw configurationError();
  } catch { throw configurationError(); }

  let consumed = false;
  return Object.freeze({
    async execute(job) {
      if (consumed) return { ...outcome(null, null), outcome: 'REPLAY', reason: 'ALREADY_CONSUMED', cleanupStatus: 'NOT_REQUIRED' };
      consumed = true;
      let result;
      try {
        if (!matchesJob(job, doorNo, expectedModel)) {
          result = { ...outcome(null, null), outcome: 'REJECTED', reason: 'INVALID_JOB' };
        } else {
          const request = buildRequest(doorNo);
          if (!isPlainRequest(request)) {
            result = { ...outcome(null, null), reason: 'INVALID_GATEWAY_REQUEST' };
          } else {
            const response = await Reflect.apply(requestMethod, client, [request]);
            const httpStatus = Number.isInteger(response?.status) && response.status >= 100 && response.status <= 599 ? response.status : null;
            // Gateway acceptance is only meaningful on a transport success (HTTP 2xx).
            // A non-2xx response is transport-level: acceptance stays unknown.
            const raw = (httpStatus !== null && httpStatus >= 200 && httpStatus < 300)
              ? parseAcceptance(response) : null;
            // Accept a boolean/null (generic) or a rich {accepted,statusCode,subStatusCode} (official).
            const parsed = (typeof raw === 'boolean' || raw === null || raw === undefined)
              ? { accepted: raw, statusCode: null, subStatusCode: null } : raw;
            const accepted = parsed?.accepted === true || parsed?.accepted === false ? parsed.accepted : null;
            const statusCode = Number.isInteger(parsed?.statusCode) ? parsed.statusCode : null;
            const subStatusCode = typeof parsed?.subStatusCode === 'string' ? parsed.subStatusCode : null;
            result = outcome(httpStatus, accepted, statusCode, subStatusCode);
          }
        }
      } catch {
        result = { ...outcome(null, null), reason: 'TRANSPORT_OR_PROTOCOL_ERROR' };
      }
      const cleanupStatus = await closeOnce(client, closeMethod);
      return { ...result, cleanupStatus };
    },
  });
}

/** Explicit future local factory; no CLI, cloud job, TLS bypass or automatic execution. */
export function createPinnedGatewayOpenProvider(connection, { doorNo, expectedModel, buildRequest, parseAcceptance } = {}) {
  if (!validDoorNo(doorNo) || !validModel(expectedModel)
    || typeof buildRequest !== 'function' || typeof parseAcceptance !== 'function') throw configurationError();
  return createGatewayOpenProvider({ client: new HikvisionClient(connection), buildRequest, parseAcceptance, doorNo, expectedModel });
}

/** Official-contract pinned factory (synchronous, for the relay worker). */
export function createPinnedOfficialGatewayOpenProvider(connection, { doorNo, expectedModel, devIndex } = {}) {
  if (!validDoorNo(doorNo) || !validModel(expectedModel)
    || typeof devIndex !== 'string' || !DEV_INDEX.test(devIndex)) throw configurationError();
  return createGatewayOpenProvider({
    client: new HikvisionClient(connection), doorNo, expectedModel,
    buildRequest: (no) => buildGatewayOrdinaryOpenRequest({ doorNo: no, devIndex }),
    parseAcceptance: parseGatewayOrdinaryAcceptance,
  });
}

// ---------------------------------------------------------------------------
// Official Device Gateway ordinary-open contract (retrieved 2026-12-08 from the
// Hik Device Gateway API guide V1.8.1; see gateway-contract-materials).
//
//   Request : PUT /ISAPI/AccessControl/RemoteControl/door/<doorNo>?format=json&devIndex=<devIndex>
//             body {"RemoteControlDoor":{"cmd":"open"}}  (JSON, not direct-device XML)
//             headers Accept/Content-Type: application/json
//   Response: JSON root { statusCode:int, statusString:string, subStatusCode:string, errorCode?, errorMsg? }
//
// StatusCode=1 has TWO sub-status codes: "ok" (0x1, completed) and "riskPassword"
// (0x10000002, failed). The historical R6/R7 predicate (statusCode===1 only) could
// NOT distinguish these; acceptance therefore REQUIRES statusCode===1 AND
// subStatusCode==="ok". Neither HTTP 200 alone nor statusCode===1 alone suffices,
// and neither proves physical release/relock.
// ---------------------------------------------------------------------------

const DEV_INDEX = /^[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$/;

export function buildGatewayOrdinaryOpenRequest({ doorNo, devIndex }) {
  if (!validDoorNo(doorNo) || typeof devIndex !== 'string' || !DEV_INDEX.test(devIndex)) throw configurationError();
  return {
    method: 'PUT',
    path: `/ISAPI/AccessControl/RemoteControl/door/${doorNo}?format=json&devIndex=${devIndex}`,
    body: Buffer.from(JSON.stringify({ RemoteControlDoor: { cmd: 'open' } }), 'utf8'),
    contentType: 'application/json',
  };
}

export function parseGatewayOrdinaryAcceptance(response) {
  const none = { accepted: null, statusCode: null, subStatusCode: null };
  try {
    if (!response || !Buffer.isBuffer(response.body) || response.body.length === 0 || response.body.length > 65536) return none;
    const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(response.body));
    if (!body || typeof body !== 'object' || Array.isArray(body)) return none;
    const statusCode = body.statusCode;
    const subStatusCode = typeof body.subStatusCode === 'string' ? body.subStatusCode : null;
    if (!Number.isInteger(statusCode)) return none;
    if (statusCode === 1 && subStatusCode === 'ok') return { accepted: true, statusCode, subStatusCode };
    if (statusCode === 1 && subStatusCode === 'riskPassword') return { accepted: false, statusCode, subStatusCode };
    if (statusCode !== 1) return { accepted: false, statusCode, subStatusCode }; // StatusCode 2-7 device busy/error/invalid ...
    return { accepted: null, statusCode, subStatusCode }; // statusCode 1, unrecognised subStatusCode
  } catch { return none; }
}

/** Official-contract provider: injects the retrieved request/response contract. */
export function createOfficialGatewayOpenProvider({ client, doorNo, expectedModel, devIndex } = {}) {
  if (typeof devIndex !== 'string' || !DEV_INDEX.test(devIndex)) throw configurationError();
  return createGatewayOpenProvider({
    client, doorNo, expectedModel,
    buildRequest: (no) => buildGatewayOrdinaryOpenRequest({ doorNo: no, devIndex }),
    parseAcceptance: parseGatewayOrdinaryAcceptance,
  });
}
