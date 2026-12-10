import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AUTHORIZATION, OUTCOMES, exact, own, identifier, revision, bounded, fixedError } from './protocol.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
function validateIdentity(relayKey, token) {
  return identifier(relayKey) && typeof token === 'string' && token.length >= 32 && token.length <= 256 && !/[\x00-\x20\x7f]/.test(token);
}
export function createDoorCloudClient({ transport, relayKey, token, functionName = 'doorCommand' } = {}) {
  if (!transport || typeof transport.callFunction !== 'function' || !validateIdentity(relayKey, token) || !identifier(functionName)) throw fixedError('DOOR_CLOUD_CONFIGURATION');
  const call = transport.callFunction;
  async function invoke(action, data) {
    try {
      const response = await bounded(() => Reflect.apply(call, transport, [{ name: functionName, data: { action, relayKey, token, ...data } }]), 5000);
      const result = own(response, 'result') ?? response;
      if (own(result, 'code') !== 0 || !own(result, 'data') || typeof own(result, 'data') !== 'object') throw fixedError('DOOR_CLOUD_CALL_FAILED');
      return own(result, 'data');
    } catch { throw fixedError('DOOR_CLOUD_CALL_FAILED'); }
  }
  const envelope = value => exact(value, ['commandId', 'claimId', 'revision']) && identifier(own(value, 'commandId'))
    && identifier(own(value, 'claimId')) && revision(own(value, 'revision'));
  return Object.freeze({
    claim() { return invoke('claim', {}); },
    begin(data) {
      if (!envelope(data)) return Promise.reject(fixedError('DOOR_CLOUD_PAYLOAD'));
      return invoke('begin', { commandId: data.commandId, claimId: data.claimId, revision: data.revision });
    },
    report(data) {
      const keys = ['commandId', 'claimId', 'revision', 'outcome'];
      if (own(data, 'httpStatus') !== undefined) keys.push('httpStatus');
      if (own(data, 'deviceStatusCode') !== undefined) keys.push('deviceStatusCode');
      if (own(data, 'subStatusCode') !== undefined) keys.push('subStatusCode');
      if (!exact(data, keys) || !identifier(own(data, 'commandId')) || !identifier(own(data, 'claimId'))
        || !revision(own(data, 'revision')) || !OUTCOMES.includes(own(data, 'outcome'))
        || (own(data, 'httpStatus') !== undefined && (!Number.isInteger(data.httpStatus) || data.httpStatus < 100 || data.httpStatus > 599))
        || (own(data, 'deviceStatusCode') !== undefined && (!Number.isInteger(data.deviceStatusCode) || data.deviceStatusCode < 0 || data.deviceStatusCode > 9999))
        || (own(data, 'subStatusCode') !== undefined && (typeof data.subStatusCode !== 'string' || data.subStatusCode.length < 1 || data.subStatusCode.length > 128 || /[\x00-\x1f\x7f]/.test(data.subStatusCode)))) {
        return Promise.reject(fixedError('DOOR_CLOUD_PAYLOAD'));
      }
      return invoke('report', Object.fromEntries(keys.map(key => [key, data[key]])));
    },
  });
}

/** No SDK resolution, initialization or credential access before the explicit gate. */
export async function createSdkDoorCloudClient(options = {}) {
  if (own(options, 'authorization') !== AUTHORIZATION) throw fixedError('DOOR_WORKER_LOCKED');
  try {
    const config = own(options, 'cloud'), relayKey = own(options, 'relayKey'), token = own(options, 'token');
    const secretId = own(options, 'secretId'), secretKey = own(options, 'secretKey');
    const base = own(config, 'sdkModulePath') || HERE;
    if (typeof base !== 'string' || !isAbsolute(base) || !identifier(own(config, 'envId'))
      || !validateIdentity(relayKey, token) || typeof secretId !== 'string' || !secretId || typeof secretKey !== 'string' || !secretKey) throw fixedError('DOOR_CLOUD_CONFIGURATION');
    const requireFrom = createRequire(join(base, 'noop.js'));
    const candidate = join(base, 'node_modules', '@cloudbase', 'node-sdk');
    const manifest = JSON.parse(readFileSync(join(candidate, 'package.json'), 'utf8'));
    if (manifest.version !== '3.18.7') throw fixedError('DOOR_CLOUD_SDK_VERSION');
    const entry = requireFrom.resolve(candidate);
    const loaded = await import(pathToFileURL(entry).href);
    const sdk = loaded.default || loaded;
    const transport = sdk.init({ env: own(config, 'envId'), secretId, secretKey });
    return createDoorCloudClient({ transport, relayKey, token, functionName: own(config, 'functionName') || 'doorCommand' });
  } catch { throw fixedError('DOOR_CLOUD_INITIALIZATION_FAILED'); }
}
