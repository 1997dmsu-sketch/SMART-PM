#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { MANUAL_SYNTHETIC_CASE_IDS, createManualSyntheticRun, runManualSynthetic, createPublicManualSyntheticCard } from './manual-synthetic-core.mjs';

const failure = code => ({ schemaVersion: 1, kind: 'manual-synthetic-launcher', mode: 'manual-synthetic',
  exitCode: 5, code, artifactSet: 'INCOMPLETE', runtimeExpectationMet: false, operatorObservation: 'PENDING', manualPass: false,
  publicOutput: { protocolVersion: 1, mode: 'readonly', execution: 'manual-synthetic', operation: 'list',
    outcome: 'stopped', siteVerification: 'NOT_EXECUTED', deleteAllowed: false, error: { code } } });
export async function manualSyntheticMain(argv) {
  if (!Array.isArray(argv) || argv.some(value => typeof value !== 'string')) return failure('MANUAL_SYNTHETIC_ARGUMENTS');
  if (argv.length === 1 && argv[0] === '--card') return { card: await createPublicManualSyntheticCard(), exitCode: 0 };
  if (argv.length !== 2 || argv.filter(value => value.startsWith('--case=')).length !== 1
    || argv.filter(value => value.startsWith('--evidence-root=')).length !== 1) return failure('MANUAL_SYNTHETIC_ARGUMENTS');
  const caseId = argv.find(value => value.startsWith('--case=')).slice('--case='.length);
  const baseDirectory = argv.find(value => value.startsWith('--evidence-root=')).slice('--evidence-root='.length);
  if (!MANUAL_SYNTHETIC_CASE_IDS.includes(caseId)) return failure('MANUAL_SYNTHETIC_ARGUMENTS');
  try { return await runManualSynthetic(createManualSyntheticRun({ caseId, baseDirectory })); }
  catch { return failure('MANUAL_SYNTHETIC_RUN_FAILED'); }
}
const entryPath = typeof process.argv[1] === 'string' ? path.resolve(process.argv[1]) : '';
const modulePath = fileURLToPath(import.meta.url);
const isEntrypoint = process.platform === 'win32' ? entryPath.toLowerCase() === modulePath.toLowerCase() : entryPath === modulePath;
if (isEntrypoint) {
  // Keep both listeners installed through process exit: a delayed EPIPE must
  // remain a fixed nonzero result, even after a successful write callback.
  let outputFailed = false;
  const failOutput = () => { outputFailed = true; process.exitCode = 5; };
  process.stdout.on('error', failOutput);
  process.stderr.on('error', failOutput);
  const writePublicLine = async (sink, line) => {
    let timer;
    try {
      const written = await new Promise(resolve => {
        let invoking = true, callbackSeen = false, callbackFailed = false, settled = false;
        const finish = value => { if (!settled) { settled = true; resolve(value); } };
        const done = error => {
          callbackSeen = true;
          if (error) { callbackFailed = true; failOutput(); }
          if (!invoking) finish(!callbackFailed);
        };
        try { sink.write(line, done); }
        catch { callbackFailed = true; failOutput(); }
        // A synchronous callback is provisional until write returns normally.
        invoking = false;
        if (callbackFailed || callbackSeen) finish(!callbackFailed);
        else timer = setTimeout(() => { failOutput(); finish(false); }, 1000);
      });
      await new Promise(resolve => setImmediate(resolve));
      return written && !outputFailed;
    } catch { failOutput(); return false; }
    finally { clearTimeout(timer); }
  };
  let result;
  try { result = await manualSyntheticMain(process.argv.slice(2)); }
  catch { result = failure('MANUAL_SYNTHETIC_RUN_FAILED'); }
  let stdoutOk = false;
  try { stdoutOk = await writePublicLine(process.stdout, `${JSON.stringify(result.card ?? result)}\n`); }
  catch { failOutput(); }
  if (!stdoutOk || outputFailed) await writePublicLine(process.stderr, 'MANUAL_SYNTHETIC_OUTPUT_FAILED\n');
  else if (result.exitCode !== 0) await writePublicLine(process.stderr, `${result.code ?? 'MANUAL_SYNTHETIC_STOPPED'}\n`);
  process.exitCode = outputFailed ? 5 : result.exitCode;
}
