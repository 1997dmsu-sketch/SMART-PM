#!/usr/bin/env node
import { pathToFileURL } from 'node:url';
import { AUTHORIZATION } from './protocol.mjs';

const locked = () => ({ exitCode: 2, outcome: 'LOCKED', code: 'EXPLICIT_AUTHORIZATION_REQUIRED', physicalStateVerified: false, retryAllowed: false });
export async function runCli(argv, dependencies = {}) {
  // Parse only argv before the gate. No config/env value, SDK or journal access.
  if (!Array.isArray(argv) || argv.length !== 4 || argv[0] !== '--execute-once'
    || argv[1] !== '--authorize-device-command-once' || argv[2] !== '--config'
    || typeof argv[3] !== 'string' || !argv[3]) return locked();
  let config;
  try {
    const { loadWorkerConfiguration } = await import('./configuration.mjs');
    const { createSdkDoorCloudClient } = await import('./cloud-client.mjs');
    const { createDoorJournal } = await import('./journal.mjs');
    const { runDoorWorkerOnce } = await import('./worker-runtime.mjs');
    const { createPinnedOfficialGatewayOpenProvider } = await import('../../admin-web/lib/hikvision-gateway-open.mjs');
    const load = dependencies.loadConfiguration || loadWorkerConfiguration;
    config = load({ authorization: AUTHORIZATION, configPath: argv[3] });
    const journal = (dependencies.createJournal || createDoorJournal)({ directory: config.journalDirectory });
    const cloud = await (dependencies.createCloud || createSdkDoorCloudClient)({ authorization: AUTHORIZATION,
      cloud: config.cloud, relayKey: config.relayKey, token: config.token, secretId: config.secretId, secretKey: config.secretKey });
    return await (dependencies.runOnce || runDoorWorkerOnce)({ authorization: AUTHORIZATION, binding: config.binding, cloud, journal,
      providerFactory: dependencies.providerFactory || (job => createPinnedOfficialGatewayOpenProvider(config.connection, { doorNo: job.doorNo, expectedModel: job.expectedModel, devIndex: config.devIndex })) });
  } catch { return { exitCode: 2, outcome: 'BLOCKED', code: 'WORKER_SETUP_FAILED', physicalStateVerified: false, retryAllowed: false }; }
  finally { try { config?.connection?.certificate?.fill(0); } catch {} }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await runCli(process.argv.slice(2));
  process.stdout.write(JSON.stringify(result) + '\n');
  process.exitCode = Number.isInteger(result.exitCode) ? result.exitCode : 2;
}
