import fs from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { TextDecoder } from 'node:util';
import { X509Certificate } from 'node:crypto';
import { AUTHORIZATION, bindingSnapshot, exact, own, identifier, fixedError } from './protocol.mjs';

function localPath(value, base) {
  if (typeof value !== 'string' || !value || /[\x00-\x1f\x7f]/.test(value)) throw fixedError('DOOR_CONFIGURATION');
  return isAbsolute(value) ? value : resolve(base, value);
}
function regularFile(path, limit) {
  const stat = fs.lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 1 || stat.size > limit) throw fixedError('DOOR_CONFIGURATION');
  return fs.readFileSync(path);
}
/** Explicit CLI gate must be satisfied before reading either files or env fields. */
export function loadWorkerConfiguration(options = {}) {
  if (own(options, 'authorization') !== AUTHORIZATION) throw fixedError('DOOR_WORKER_LOCKED');
  try {
    const configPath = localPath(own(options, 'configPath'), process.cwd());
    const file = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(regularFile(configPath, 65536)));
    if (!exact(file, ['relayKey', 'cloud', 'binding', 'device', 'journalDirectory'])) throw fixedError('DOOR_CONFIGURATION');
    const base = dirname(configPath), binding = bindingSnapshot(file.binding);
    if (!binding || !exact(file.binding, ['deviceId', 'relayKey', 'doorNo', 'expectedModel', 'bindingRevision'])
      || file.relayKey !== binding.relayKey || !identifier(file.relayKey)) throw fixedError('DOOR_CONFIGURATION');
    const cloudFields = ['envId', 'functionName'];
    if (own(file.cloud, 'sdkModulePath') !== undefined) cloudFields.push('sdkModulePath');
    if (!exact(file.cloud, cloudFields) || !identifier(file.cloud.envId) || !identifier(file.cloud.functionName)) throw fixedError('DOOR_CONFIGURATION');
    if (!exact(file.device, ['origin', 'certificatePath', 'developmentTls', 'devIndex']) || typeof file.device.origin !== 'string'
      || typeof file.device.developmentTls !== 'boolean'
      || typeof file.device.devIndex !== 'string' || !/^[0-9A-Fa-f]{8}(?:-[0-9A-Fa-f]{4}){3}-[0-9A-Fa-f]{12}$/.test(file.device.devIndex)) throw fixedError('DOOR_CONFIGURATION');
    const origin = new URL(file.device.origin);
    if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) throw fixedError('DOOR_CONFIGURATION');
    const env = own(options, 'env') || process.env;
    const token = env.DOOR_COMMAND_RELAY_TOKEN, username = env.DOOR_DEVICE_USERNAME, password = env.DOOR_DEVICE_PASSWORD;
    const secretId = env.TENCENTCLOUD_SECRETID, secretKey = env.TENCENTCLOUD_SECRETKEY;
    if (typeof token !== 'string' || token.length < 32 || token.length > 256 || /[\x00-\x20\x7f]/.test(token)
      || typeof username !== 'string' || !username || /[:\x00-\x1f\x7f]/.test(username) || typeof password !== 'string' || !password
      || typeof secretId !== 'string' || !secretId || typeof secretKey !== 'string' || !secretKey) throw fixedError('DOOR_CONFIGURATION');
    const certificate = regularFile(localPath(file.device.certificatePath, base), 1048576);
    new X509Certificate(certificate); // Validate the public material locally, never trust-on-first-use.
    return Object.freeze({ relayKey: file.relayKey, binding, devIndex: file.device.devIndex,
      cloud: Object.freeze({ envId: file.cloud.envId, functionName: file.cloud.functionName,
        ...(file.cloud.sdkModulePath ? { sdkModulePath: localPath(file.cloud.sdkModulePath, base) } : {}) }),
      journalDirectory: localPath(file.journalDirectory, base), token, secretId, secretKey,
      connection: Object.freeze({ origin: file.device.origin, username, password, certificate,
        developmentTls: file.device.developmentTls, timeoutMs: 4000, maxResponseBytes: 65536 }),
    });
  } catch { throw fixedError('DOOR_CONFIGURATION'); }
}
