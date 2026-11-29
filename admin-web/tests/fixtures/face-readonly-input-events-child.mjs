import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as actualApi from '../../lib/face-readonly-windows-input.mjs';
import { interactiveSeed } from './face-readonly-windows-interactive-synthetic.mjs';
import { sessionExpectations, SESSION_MODEL } from './face-readonly-session-synthetic.mjs';
import { guardSnapshot } from './face-readonly-cli-network-guard.mjs';
import {
  createAutomatedManualSyntheticTestRun, runManualSynthetic, inspectManualSynthetic,
} from '../../../tools/hikvision-readonly-manual/manual-synthetic-core.mjs';

// Original manual UI/helper processes are never started here. Captures use
// hidden fixed synthetic Forms or a copied adapter with a metadata-only PS
// protocol stub. The stub neither shows Forms nor requests any approval.
const scenario = process.argv[2], artifactDirectory = process.argv[3];
const sourceRoot = fileURLToPath(new URL('../../../', import.meta.url));
const inputRelative = 'admin-web/lib/face-readonly-windows-input.mjs';
const helperRelative = 'tools/hikvision-readonly-interactive/Invoke-WindowsReadonlyInteractive.ps1';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const stubCases = new Set(['matching', 'matching-no-load', 'wrong-reference', 'wrong-pid', 'wrong-owner',
  'zero-hwnd', 'changed-hwnd', 'changed-start', 'bad-start', 'changed-session', 'changed-thread',
  'replayed-sequence', 'skipped-sequence', 'negative-elapsed', 'backward-elapsed', 'extra-sensitive-key',
  'sensitive-event', 'missing-shown', 'missing-accepted', 'missing-closed', 'reference-not-displayed',
  'frame-limit', 'total-byte-limit', 'event-limit', 'timeout-reported', 'cancel-reported',
  'fault-reported', 'submit-rejected', 'late-trace', 'late-private-stderr', 'error-then-success',
  'duplicate-reference-key', 'bad-utc', 'bad-visible', 'wrong-presentation']);
const nativeCases = new Set(['native-approve', 'native-reject', 'native-capture-close', 'native-review-reference']);
const integrationCases = new Set(['integration-approve', 'integration-reject']);
const reference = `SYNTH_EVENT_${scenario.replaceAll('-', '_').toUpperCase()}`;
let phase = 'VALIDATION', material, seedBytes, inputBytes, expectedBytes;

function contained(root, relative) {
  const target = path.resolve(root, relative), back = path.relative(root, target);
  if (path.isAbsolute(relative) || path.isAbsolute(back) || back === '..' || back.startsWith(`..${path.sep}`)) throw new Error('Fixed artifact path invalid');
  return target;
}
function copyModules(relative, rows, visited = new Set()) {
  const name = relative.replaceAll('\\', '/');
  if (visited.has(name)) return;
  visited.add(name);
  const original = contained(sourceRoot, name), target = contained(artifactDirectory, name), bytes = fs.readFileSync(original);
  if (path.extname(name) !== '.mjs') throw new Error('Only source modules may enter this copied graph');
  fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, bytes, { flag: 'wx' });
  rows.push({ file: name, sha256: digest(bytes) });
  const imports = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)['"]([^'"]+\.mjs)['"]/g;
  for (const match of bytes.toString('utf8').matchAll(imports)) {
    if (!match[1].startsWith('./') && !match[1].startsWith('../')) continue;
    copyModules(path.relative(sourceRoot, fileURLToPath(new URL(match[1], pathToFileURL(original)))), rows, visited);
  }
}
function protocolStub(input, expectations) {
  // HWND/thread metadata below is fabricated and explicitly belongs only to
  // AUTOMATED_PROTOCOL_STUB evidence. PID/start/session are from the actual
  // stub process, so the adapter's real child-PID binding is exercised.
  return `# AUTOMATED_INPUT_TRACE_PROTOCOL_STUB_ONLY_NO_GUI_NO_APPROVAL
$ErrorActionPreference='Stop'
try {
  $capture=[Console]::In.ReadLine() | ConvertFrom-Json
  if($capture.op -cne 'capture' -or $capture.mode -cne 'manual-synthetic-traced' -or [int]$capture.id -ne 1 -or
     [string]$capture.reference -cne '${reference}' -or @($capture.PSObject.Properties.Name) -ccontains 'action'){exit 2}
  $scenario='${scenario}'
  $helperProcess=[Diagnostics.Process]::GetCurrentProcess()
  $started=$helperProcess.StartTime.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ',[Globalization.CultureInfo]::InvariantCulture)
  $sequence=0
  $helperId=[int]$helperProcess.Id
  $sessionId=[int]$helperProcess.SessionId
  function Send-Frame($frame,$padding=0) {
    $json=$frame | ConvertTo-Json -Depth 4 -Compress
    if($scenario -ceq 'duplicate-reference-key' -and $script:sequence -eq 1){$json=$json.Substring(0,$json.Length-1)+',"reference":"'+[string]$capture.reference+'"}'}
    [Console]::Out.Write($json + (' ' * $padding) + [char]10)
    [Console]::Out.Flush()
  }
  function Send-Trace([string]$event) {
    $script:sequence++
    $frame=[ordered]@{type='input-trace';schemaVersion=1;reference=[string]$capture.reference;seq=$script:sequence;event=$event;
      utc=[DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ',[Globalization.CultureInfo]::InvariantCulture);
      elapsedMs=$script:sequence;helperPid=$helperId;helperStartedAtUtc=$started;sessionId=$sessionId;
      hwnd='0x1234';windowPid=$helperId;windowThreadId=1;visible=$false;foreground=$false;
      presentation='manual';referenceDisplayed=$true}
    if($scenario -ceq 'wrong-reference' -and $script:sequence -eq 1){$frame.reference='SYNTH_EVENT_FOREIGN_REFERENCE'}
    if($scenario -ceq 'wrong-pid' -and $script:sequence -eq 1){$frame.helperPid=$helperId+1;$frame.windowPid=$helperId+1}
    if($scenario -ceq 'wrong-owner' -and $script:sequence -eq 1){$frame.windowPid=$helperId+1}
    if($scenario -ceq 'zero-hwnd' -and $script:sequence -eq 1){$frame.hwnd='0x0'}
    if($scenario -ceq 'changed-hwnd' -and $script:sequence -eq 2){$frame.hwnd='0x5678'}
    if($scenario -ceq 'changed-start' -and $script:sequence -eq 2){$frame.helperStartedAtUtc='2001-01-01T00:00:00.000Z'}
    if($scenario -ceq 'bad-start' -and $script:sequence -eq 1){$frame.helperStartedAtUtc='INVALID_SYNTHETIC_TIME'}
    if($scenario -ceq 'changed-session' -and $script:sequence -eq 2){$frame.sessionId=$sessionId+1}
    if($scenario -ceq 'changed-thread' -and $script:sequence -eq 2){$frame.windowThreadId=2}
    if($scenario -ceq 'replayed-sequence' -and $script:sequence -eq 2){$frame.seq=1}
    if($scenario -ceq 'skipped-sequence' -and $script:sequence -eq 2){$frame.seq=3}
    if($scenario -ceq 'negative-elapsed' -and $script:sequence -eq 1){$frame.elapsedMs=-1}
    if($scenario -ceq 'backward-elapsed' -and $script:sequence -eq 2){$frame.elapsedMs=0}
    if($scenario -ceq 'extra-sensitive-key' -and $script:sequence -eq 1){$frame['fieldValue']='TRACE_WIRE_PRIVATE_MARKER_MUST_NOT_ESCAPE'}
    if($scenario -ceq 'sensitive-event' -and $script:sequence -eq 1){$frame.event='TRACE_WIRE_PRIVATE_MARKER_MUST_NOT_ESCAPE'}
    if($scenario -ceq 'reference-not-displayed' -and $script:sequence -eq 1){$frame.referenceDisplayed=$false}
    if($scenario -ceq 'bad-utc' -and $script:sequence -eq 1){$frame.utc='2026-99-99T00:00:00.000Z'}
    if($scenario -ceq 'bad-visible' -and $script:sequence -eq 1){$frame.visible=1}
    if($scenario -ceq 'wrong-presentation' -and $script:sequence -eq 1){$frame.presentation='synthetic-test'}
    $padding=if($scenario -ceq 'frame-limit'){6000}elseif($scenario -ceq 'total-byte-limit'){2300}else{0}
    Send-Frame $frame $padding
  }
  if($scenario -cne 'missing-shown'){Send-Trace 'input-shown'}
  if($scenario -ceq 'event-limit' -or $scenario -ceq 'total-byte-limit'){
    for($index=0;$index -lt 20;$index++){Send-Trace 'load-click';Send-Trace 'load-complete'}
  } elseif($scenario -ceq 'timeout-reported') {Send-Trace 'input-timeout';Send-Trace 'input-closed'}
  elseif($scenario -ceq 'cancel-reported') {Send-Trace 'input-cancel';Send-Trace 'input-closed'}
  elseif($scenario -ceq 'fault-reported' -or $scenario -ceq 'error-then-success') {Send-Trace 'input-fault';Send-Trace 'input-closed'}
  else {
    if($scenario -cne 'matching-no-load'){Send-Trace 'load-click';Send-Trace 'load-complete'}
    Send-Trace 'submit-click'
    if($scenario -ceq 'submit-rejected'){Send-Trace 'submit-rejected'}
    elseif($scenario -cne 'missing-accepted'){Send-Trace 'submit-accepted'}
    if($scenario -cne 'missing-closed'){Send-Trace 'input-closed'}
  }
  $errorCode=if($scenario -ceq 'timeout-reported'){'WINDOWS_INPUT_TIMEOUT'}elseif($scenario -ceq 'cancel-reported'){'WINDOWS_INPUT_CANCELLED'}elseif($scenario -ceq 'fault-reported' -or $scenario -ceq 'error-then-success'){'WINDOWS_INPUT_UI'}elseif($scenario -ceq 'submit-rejected'){'WINDOWS_INPUT_MANUAL_MISMATCH'}else{$null}
  if($null -ne $errorCode){Send-Frame @{id=1;ok=$false;code=$errorCode}}
  if($null -eq $errorCode -or $scenario -ceq 'error-then-success'){
    Send-Frame @{id=1;ok=$true;captureId=[string]$capture.captureId;inputBase64='${input.toString('base64')}';expectationsBase64='${expectations.toString('base64')}'}
  }
  $closeLine=[Console]::In.ReadLine()
  if($null -eq $closeLine){exit 0}
  $close=$closeLine | ConvertFrom-Json
  if($close.op -cne 'close' -or [int]$close.id -ne 2){exit 2}
  if($scenario -ceq 'late-trace'){Send-Trace 'load-click'}
  Send-Frame @{id=2;ok=$true}
  if($scenario -ceq 'late-private-stderr'){[Console]::Error.Write('TRACE_WIRE_PRIVATE_MARKER_MUST_NOT_ESCAPE'+[char]10);[Console]::Error.Flush();exit 1}
  exit 0
}catch{[Console]::Error.Write('INPUT_EVENT_STUB_FAILURE'+[char]10);exit 2}
`;
}
function reviewView(seed) {
  return Buffer.from(JSON.stringify({ protocolVersion: 1, mode: 'readonly', operation: 'list', expectedModel: seed.expectedModel,
    planTemplateNo: seed.planTemplateNo, expectedCount: Number(seed.expectedCount), targetEmployeeNo: seed.targetEmployeeNo,
    targetFaceLibType: 'blackFD', targetFDID: seed.targetFDID }));
}
let report;
try {
  if (process.platform !== 'win32' || ![...stubCases, ...nativeCases, ...integrationCases].includes(scenario)) throw new Error('Fixed scenario unavailable');
  if (integrationCases.has(scenario)) {
    phase = 'INTEGRATION';
    const action = scenario === 'integration-approve' ? 'approve' : 'reject';
    const handle = createAutomatedManualSyntheticTestRun({ caseId: action === 'approve' ? 'MC01_APPROVE' : 'MC02_REJECT', baseDirectory: artifactDirectory, action });
    const result = await runManualSynthetic(handle), inspection = inspectManualSynthetic(handle);
    report = { kind: 'input-events-test', evidenceKind: 'HIDDEN_SYNTHETIC_CORE_INTEGRATION', scenario, operatorObservation: 'NOT_APPLICABLE',
      manualPass: false, result, inspection, sameSnapshot: JSON.stringify(result) === JSON.stringify(inspection), outerGuard: guardSnapshot() };
  } else {
    const seed = await interactiveSeed(), expected = await sessionExpectations();
    seedBytes = Buffer.from(JSON.stringify(seed));
    const input = { operation: 'list', mode: 'offline', config: { mode: 'device', origin: seed.origin, username: seed.username,
      password: seed.password, certificateBase64: seed.certificateBase64, developmentTls: seed.developmentTls === 'true', planTemplateNo: seed.planTemplateNo },
      options: { expectedModel: SESSION_MODEL, planTemplateNo: '1', maxRequests: 256, totalTimeoutMs: 120000, requestTimeoutMs: 5000 } };
    inputBytes = Buffer.from(JSON.stringify(input)); expectedBytes = Buffer.from(JSON.stringify(expected));
    let api = actualApi, manifest, manifestBytes, sources, helperSourceHash, stubText;
    if (stubCases.has(scenario)) {
      phase = 'COPY'; fs.mkdirSync(artifactDirectory); sources = []; copyModules(inputRelative, sources);
      sources.sort((a, b) => a.file.localeCompare(b.file));
      const originalHelper = contained(sourceRoot, helperRelative), copiedHelper = contained(artifactDirectory, helperRelative);
      helperSourceHash = digest(fs.readFileSync(originalHelper)); stubText = protocolStub(inputBytes, expectedBytes);
      fs.mkdirSync(path.dirname(copiedHelper), { recursive: true }); fs.writeFileSync(copiedHelper, stubText, { flag: 'wx' });
      manifest = { schemaVersion: 1, kind: 'AUTOMATED_INPUT_TRACE_PROTOCOL_STUB', scenario, adapter: inputRelative, helper: helperRelative,
        sourceRows: sources, helperSourceSha256: helperSourceHash, stubSha256: digest(Buffer.from(stubText)), noNativeForms: true, noApproval: true };
      manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2) + '\n');
      fs.writeFileSync(path.join(artifactDirectory, 'artifact-copy-manifest.json'), manifestBytes, { flag: 'wx' });
      api = await import(pathToFileURL(contained(artifactDirectory, inputRelative)).href);
    }
    const adapter = stubCases.has(scenario)
      ? api.createReferencedWindowsManualSyntheticInputAdapter({ seedBytes, reference })
      : api.createReferencedSyntheticWindowsInteractiveInputAdapter({ seedBytes, reference,
        action: scenario === 'native-capture-close' ? 'capture-close' : scenario === 'native-approve' ? 'approve' : 'reject' });
    seedBytes.fill(0); // The factory must retain its private immutable copy.
    api.claimWindowsPrivateInputAdapter(adapter);
    let code = null, closeCode = null, reviewCode = null, decision = null, returnedAnyBytes = false, materialMatched = false;
    phase = 'CAPTURE';
    try { material = await api.readWindowsPrivateInput(adapter); returnedAnyBytes = true;
      materialMatched = material.inputBytes.equals(inputBytes) && JSON.stringify(material.expectations) === JSON.stringify(expected);
    } catch (error) { code = error?.code ?? 'INPUT_EVENT_UNCATEGORIZED'; }
    if (material && nativeCases.has(scenario)) {
      phase = 'REVIEW'; const view = reviewView(seed);
      try { decision = await api.reviewWindowsPrivateInput(adapter, { viewBytes: view,
        reference: scenario === 'native-review-reference' ? 'SYNTH_EVENT_OTHER_REFERENCE' : reference }); }
      catch (error) { reviewCode = error?.code ?? 'INPUT_EVENT_UNCATEGORIZED'; }
      finally { view.fill(0); }
    }
    phase = 'CLOSE'; try { await api.closeWindowsPrivateInput(adapter); } catch (error) { closeCode = error?.code ?? 'INPUT_EVENT_UNCATEGORIZED'; }
    const inspection = api.inspectWindowsPrivateInputAdapter(adapter);
    report = { kind: 'input-events-test', evidenceKind: stubCases.has(scenario) ? 'AUTOMATED_PROTOCOL_STUB' : 'HIDDEN_SYNTHETIC_NATIVE_FORMS',
      scenario, reference, operatorObservation: 'NOT_APPLICABLE', manualPass: false, code, closeCode, reviewCode, decision,
      returnedAnyBytes, materialMatched, returnedBytes: material?.inputBytes?.length ?? 0, seedSourceWipedBeforeCapture: true, inspection,
      parentPidMatches: inspection.trace?.parentPid === process.pid, outerGuard: guardSnapshot(),
      ...(manifest ? { manifestSha256: digest(manifestBytes), sourceFileCount: sources.length,
        sourceUnchanged: sources.every(row => digest(fs.readFileSync(contained(sourceRoot, row.file))) === row.sha256)
          && digest(fs.readFileSync(contained(sourceRoot, helperRelative))) === helperSourceHash,
        copiedModulesMatch: sources.every(row => digest(fs.readFileSync(contained(artifactDirectory, row.file))) === row.sha256),
        stubHashMatches: digest(fs.readFileSync(contained(artifactDirectory, helperRelative))) === manifest.stubSha256 } : {}) };
  }
  process.stdout.write(JSON.stringify(report) + '\n');
  if (process.connected) await new Promise((resolve, reject) => process.send(report, error => error ? reject(error) : resolve()));
  process.disconnect?.();
} catch {
  const failed = { kind: 'input-events-test', scenario, phase, fixtureError: 'INPUT_EVENT_FIXTURE_FAILURE', operatorObservation: 'NOT_APPLICABLE', manualPass: false, outerGuard: guardSnapshot() };
  process.stdout.write(JSON.stringify(failed) + '\n'); process.stderr.write('INPUT_EVENT_FIXTURE_FAILURE\n');
  if (process.connected) await new Promise(resolve => process.send(failed, resolve));
  process.disconnect?.(); process.exitCode = 1;
} finally { material?.inputBytes?.fill(0); seedBytes?.fill(0); inputBytes?.fill(0); expectedBytes?.fill(0); }
