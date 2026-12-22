import { TextDecoder } from 'node:util';
import { HikvisionClient } from '../../admin-web/lib/hikvision-client.mjs';
import { createOfficialGatewayOpenProvider } from '../../admin-web/lib/hikvision-gateway-open.mjs';
import { bindingSnapshot, jobSnapshot, sameBinding, bounded, fixedError } from './protocol.mjs';

const deviceIndex = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const deviceListPath = '/ISAPI/ContentMgmt/DeviceMgmt/deviceList?format=json';
const failure = reason => ({ outcome: 'INVALID_COMMAND', reason,
  physicalStateVerified: false, retryAllowed: false });

export function parseUniqueJson(text) {
  const value = JSON.parse(text);
  let position = 0;
  const whitespace = () => { while (/\s/.test(text[position] ?? '')) position++; };
  const string = () => {
    const start = position++;
    while (text[position] !== '"') position += text[position] === '\\' ? 2 : 1;
    position++;
    return JSON.parse(text.slice(start, position));
  };
  function scan(depth) {
    if (depth > 64) throw fixedError('GATEWAY_PREFLIGHT_JSON_DEPTH');
    whitespace();
    const opening = text[position];
    if (opening === '{' || opening === '[') {
      const closing = opening === '{' ? '}' : ']';
      const keys = new Set();
      position++;
      whitespace();
      while (text[position] !== closing) {
        if (opening === '{') {
          const key = string();
          if (keys.has(key)) throw fixedError('GATEWAY_PREFLIGHT_DUPLICATE_JSON_KEY');
          keys.add(key);
          whitespace();
          position++;
        }
        scan(depth + 1);
        whitespace();
        if (text[position] === ',') { position++; whitespace(); }
      }
      position++;
    } else if (opening === '"') {
      string();
    } else {
      while (position < text.length && !/[,\]}\s]/.test(text[position])) position++;
    }
  }
  scan(0);
  return value;
}

function consistentBusinessStatus(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && (!Object.hasOwn(value, 'statusCode') || value.statusCode === 1)
    && (!Object.hasOwn(value, 'subStatusCode') || value.subStatusCode === 'ok')
    && (!Object.hasOwn(value, 'statusString') || value.statusString === 'OK')
    // The observed deviceList envelope has no errorCode. Its meaning cannot be
    // inferred from another endpoint's ResponseStatus contract.
    && !Object.hasOwn(value, 'errorCode')
    && !['responseStatusStrg', 'responseStatus', 'progress'].some(key => Object.hasOwn(value, key))
    && (!Object.hasOwn(value, 'errorMsg') || value.errorMsg === '');
}

export function checkGatewayDeviceList(response, { devIndex, expectedModel }) {
  if (response?.status !== 200 || !Buffer.isBuffer(response.body) || !response.body.length
    || response.body.length > 65536) return 'GATEWAY_PREFLIGHT_RESPONSE_UNCONFIRMED';
  try {
    const body = parseUniqueJson(new TextDecoder('utf-8', { fatal: true }).decode(response.body));
    if (!consistentBusinessStatus(body)) return 'GATEWAY_PREFLIGHT_BUSINESS_UNCONFIRMED';
    const result = body?.SearchResult;
    if (!Number.isSafeInteger(result?.totalMatches) || result.totalMatches < 0 || result.totalMatches > 20
      || result.totalMatches !== result.numOfMatches || !Array.isArray(result.MatchList)
      || result.MatchList.length !== result.totalMatches
      || result.MatchList.some(row => !row?.Device || typeof row.Device !== 'object' || Array.isArray(row.Device))) {
      return 'GATEWAY_PREFLIGHT_INCOMPLETE_LIST';
    }
    if (!consistentBusinessStatus(result)) return 'GATEWAY_PREFLIGHT_BUSINESS_UNCONFIRMED';
    const matches = result.MatchList.map(row => row.Device).filter(device =>
      typeof device.devIndex === 'string' && device.devIndex.toUpperCase() === devIndex.toUpperCase());
    if (matches.length !== 1) return 'GATEWAY_PREFLIGHT_TARGET_NOT_UNIQUE';
    const device = matches[0];
    if (!consistentBusinessStatus(device)) return 'GATEWAY_PREFLIGHT_BUSINESS_UNCONFIRMED';
    if (device.devMode !== expectedModel || device.protocolType !== 'ehomeV5') return 'GATEWAY_PREFLIGHT_BINDING_MISMATCH';
    if (device.devStatus !== 'online' || Object.hasOwn(device, 'activeStatus') && device.activeStatus !== true) {
      return 'GATEWAY_PREFLIGHT_NOT_ONLINE';
    }
    return 'READY';
  } catch {
    return 'GATEWAY_PREFLIGHT_RESPONSE_UNCONFIRMED';
  }
}

/** Read the complete bounded device list before this single-use provider can PUT. */
export function createGatewayPreflightProvider({ client, binding, devIndex, now = Date.now,
  canSend = () => true, preflightTimeoutMs = 1000 } = {}) {
  const snapshot = bindingSnapshot(binding);
  if (!snapshot || typeof devIndex !== 'string' || !deviceIndex.test(devIndex)
    || typeof now !== 'function' || typeof canSend !== 'function'
    || !Number.isSafeInteger(preflightTimeoutMs) || preflightTimeoutMs < 1 || preflightTimeoutMs > 1000
    || typeof client?.request !== 'function' || typeof client.close !== 'function') throw fixedError('GATEWAY_PREFLIGHT_CONFIGURATION');
  let consumed = false;
  return Object.freeze({ async execute(rawJob) {
    if (consumed) return { outcome: 'REPLAY', reason: 'ALREADY_CONSUMED', physicalStateVerified: false, retryAllowed: false };
    consumed = true;
    let delegated = false, result;
    try {
      const job = jobSnapshot(rawJob);
      const startedAt = now();
      const current = () => {
        const time = now();
        return canSend() === true && Number.isSafeInteger(time) && time >= startedAt && time < job.expiresAt;
      };
      if (!job || !sameBinding(snapshot, job) || !Number.isSafeInteger(startedAt) || startedAt < 0 || !current()) {
        result = failure('GATEWAY_PREFLIGHT_BINDING_MISMATCH');
      } else {
        const response = await bounded(() => client.request({ method: 'POST', path: deviceListPath,
          contentType: 'application/json', body: Buffer.from(JSON.stringify({ SearchDescription: { position: 0, maxResult: 20 } })) }),
        Math.min(preflightTimeoutMs, job.expiresAt - startedAt));
        const code = checkGatewayDeviceList(response, { devIndex, expectedModel: snapshot.expectedModel });
        if (code !== 'READY') result = failure(code);
        else if (!current()) result = failure('GATEWAY_PREFLIGHT_EXPIRED');
        else {
          const provider = createOfficialGatewayOpenProvider({ client, doorNo: snapshot.doorNo,
            expectedModel: snapshot.expectedModel, devIndex });
          delegated = true;
          result = await provider.execute(job);
        }
      }
    } catch {
      result = delegated
        ? { outcome: 'UNKNOWN_NO_RETRY', reason: 'GATEWAY_RESULT_UNCONFIRMED', physicalStateVerified: false, retryAllowed: false }
        : failure('GATEWAY_PREFLIGHT_UNAVAILABLE');
    } finally {
      if (!delegated) {
        try {
          await bounded(() => client.close(), 50);
          result = { ...result, cleanupStatus: 'OK' };
        } catch {
          result = { ...result, cleanupStatus: 'FAILED' };
        }
      }
    }
    return result;
  } });
}

export function createPinnedPreflightGatewayOpenProvider(connection, options) {
  const canSend = options?.canSend ?? (() => true);
  const beforeHttpSend = async () => {
    if (canSend() !== true) throw fixedError('GATEWAY_PREFLIGHT_EXPIRED');
    await connection?.beforeHttpSend?.();
    if (canSend() !== true) throw fixedError('GATEWAY_PREFLIGHT_EXPIRED');
  };
  const client = new HikvisionClient({ ...connection, beforeHttpSend });
  try {
    return createGatewayPreflightProvider({ ...options, client, canSend });
  } catch (error) {
    client.close();
    throw error;
  }
}
