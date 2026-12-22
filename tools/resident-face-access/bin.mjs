import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { gateway } from './gateway.mjs';
import { createWorker } from './worker.mjs';

function requireValue(value) { if (!value) throw Error('CONFIGURATION_REQUIRED'); return value; }
export async function run(args) {
  const [mode, flag, file] = args;
  requireValue(args.length === 3 && ['--inspect-plan','--run-once','--serve'].includes(mode)
    && flag === '--config' && isAbsolute(file));
  const cfg = JSON.parse(readFileSync(file,'utf8'));
  requireValue(cfg.allowDeviceOperations === true && typeof cfg.registrationId === 'string'
    && /^[A-Za-z0-9]{1,31}$/.test(cfg.registrationId) && typeof cfg.expectedModel === 'string');
  if (mode !== '--inspect-plan') {
    requireValue(cfg.privacyChecksConfirmed === true && cfg.libraryVerified === true
      && ['staticFD','blackFD','infraredFD'].includes(cfg.faceLibType) && typeof cfg.enrollmentEnabled === 'boolean'
      && typeof cfg.envId === 'string' && /^[A-Za-z0-9_-]+$/.test(cfg.envId)
      && Number.isSafeInteger(cfg.pollMs) && cfg.pollMs >= 1000 && cfg.pollMs <= 300000);
    requireValue(process.env.RESIDENT_FACE_WORKER_TOKEN);
    requireValue(process.env.TENCENTCLOUD_SECRETID);
    requireValue(process.env.TENCENTCLOUD_SECRETKEY);
  }
  const local = { ...cfg, certificate:readFileSync(cfg.certificatePath),
    username:requireValue(process.env.RESIDENT_GATEWAY_USERNAME),
    password:requireValue(process.env.RESIDENT_GATEWAY_PASSWORD) };
  if (mode === '--inspect-plan' || cfg.enrollmentEnabled) {
    const probe = gateway(local,async () => {});
    try {
      const fingerprint = await probe.inspect();
      if (mode === '--inspect-plan') { console.log(JSON.stringify({ fingerprint })); return; }
      requireValue(fingerprint === cfg.accessPlanFingerprint);
    } finally { probe.close(); }
  }
  const sdk = await import('@cloudbase/node-sdk');
  const app = (sdk.default || sdk).init({ env:cfg.envId, secretId:requireValue(process.env.TENCENTCLOUD_SECRETID),
    secretKey:requireValue(process.env.TENCENTCLOUD_SECRETKEY) });
  const worker = createWorker({ local, app, token:process.env.RESIDENT_FACE_WORKER_TOKEN });
  let stop = false;
  const abort = () => { stop = true; };
  process.once('SIGTERM',abort);
  process.once('SIGINT',abort);
  while (!stop) {
    try { console.log(await worker.tick()); }
    catch {
      if (mode === '--run-once') throw Error('FACE_WORKER_STOPPED');
      console.error('FACE_WORKER_BLOCKED');
    }
    if (mode !== '--serve' || stop) break;
    await sleep(cfg.pollMs);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  run(process.argv.slice(2)).catch(() => { console.error('FACE_WORKER_STOPPED'); process.exitCode = 1; });
}
