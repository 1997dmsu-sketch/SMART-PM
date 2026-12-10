#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { runFaceWorkerOnce } from './worker.mjs';

const ID = /^[A-Za-z0-9_-]{1,128}$/;
function loadJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}
function loadConfig(configPath) {
  const file = loadJson(resolve(configPath));
  const env = process.env;
  const token = env.FACE_RELAY_TOKEN, username = env.FACE_DEVICE_USERNAME, password = env.FACE_DEVICE_PASSWORD;
  const secretId = env.TENCENTCLOUD_SECRETID, secretKey = env.TENCENTCLOUD_SECRETKEY;
  if (!file || typeof file.workerId !== 'string' || !ID.test(file.workerId)
    || !file.cloud || typeof file.cloud.envId !== 'string' || !ID.test(file.cloud.envId)
    || typeof file.cloud.functionName !== 'string' || !ID.test(file.cloud.functionName)
    || !file.device || typeof file.device.origin !== 'string' || !file.device.origin
    || typeof file.device.certificatePath !== 'string' || !file.device.certificatePath
    || typeof file.device.developmentTls !== 'boolean'
    || typeof token !== 'string' || token.length < 32 || token.length > 256 || /[\x00-\x20\x7f]/.test(token)
    || typeof username !== 'string' || !username || typeof password !== 'string' || !password
    || typeof secretId !== 'string' || !secretId || typeof secretKey !== 'string' || !secretKey) {
    throw new Error('FACE_WORKER_CONFIGURATION');
  }
  return {
    workerId: file.workerId,
    cloud: { envId: file.cloud.envId, functionName: file.cloud.functionName },
    local: { origin: file.device.origin, username, password,
      certificatePath: resolve(configPath, '..', file.device.certificatePath),
      developmentTls: file.device.developmentTls },
    token, secretId, secretKey,
  };
}
async function loadCloud(envId, secretId, secretKey) {
  const requireFrom = createRequire(resolve(process.cwd(), 'noop.js'));
  const candidate = resolve(process.cwd(), 'node_modules', '@cloudbase', 'node-sdk');
  const manifest = JSON.parse(readFileSync(resolve(candidate, 'package.json'), 'utf8'));
  if (manifest.version !== '3.18.7') throw new Error('FACE_WORKER_SDK_VERSION');
  const loaded = await import(pathToFileURL(requireFrom.resolve(candidate)).href);
  const sdk = loaded.default || loaded;
  const app = sdk.init({ env: envId, secretId, secretKey });
  return {
    async callFunction(name, data) { return app.callFunction({ name, data }); },
    async downloadFile(options) { return app.downloadFile(options); },
  };
}

const args = process.argv.slice(2);
if (args.length !== 2 || args[0] !== '--config' || !args[1]) {
  process.stderr.write('usage: node bin.mjs --config <worker.local.json>\n');
  process.exit(2);
}
const config = loadConfig(args[1]);
const cloud = await loadCloud(config.cloud.envId, config.secretId, config.secretKey);

async function tick() {
  const result = await runFaceWorkerOnce({ cloud, workerId: config.workerId, token: config.token, local: config.local });
  process.stdout.write(JSON.stringify(result) + '\n');
}

// Poll loop with a short cadence; no command is ever retried inside a tick.
const intervalMs = Number(process.env.FACE_POLL_MS) || 3000;
for (;;) {
  await tick();
  await new Promise(done => setTimeout(done, intervalMs));
}
