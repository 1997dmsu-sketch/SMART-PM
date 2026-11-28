import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sessionInput, sessionExpectations, SESSION_MODEL } from './face-readonly-session-synthetic.mjs';
import { SYNTHETIC_OTHER_CERT } from './hikvision-synthetic-certificates.mjs';
import { guardSnapshot } from './face-readonly-cli-network-guard.mjs';

// This is an AUTOMATED_PROTOCOL_STUB, never manual UI evidence. The copied
// adapter's helper is replaced before importing it. No original helper, C#,
// WinForms, approval callback, review operation, or visible window is used.
const scenario = process.argv[2], artifactDirectory = process.argv[3];
const cases = new Set(['matching', 'input-username', 'input-password', 'input-origin', 'input-certificate',
  'input-development-tls', 'input-model', 'input-plan', 'input-budget', 'expectation-count',
  'expectation-serial', 'expectation-pin', 'expectation-plan', 'expectation-target', 'expectation-fdid',
  'expectation-duplicate', 'seed-extra', 'input-utf8']);
const sourceRoot = fileURLToPath(new URL('../../../', import.meta.url));
const inputRelative = 'admin-web/lib/face-readonly-windows-input.mjs';
const helperRelative = 'tools/hikvision-readonly-interactive/Invoke-WindowsReadonlyInteractive.ps1';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
let phase = 'VALIDATION';
let material, inputBytes, expectationBytes, seedBytes;

function contained(root, relative) {
  assert.equal(typeof relative, 'string');
  assert.equal(path.isAbsolute(relative), false);
  const resolved = path.resolve(root, relative), back = path.relative(root, resolved);
  assert.equal(back === '..' || back.startsWith(`..${path.sep}`) || path.isAbsolute(back), false);
  return resolved;
}
function copyModules(relative, rows, visited = new Set()) {
  const normalized = relative.replaceAll('\\', '/');
  if (visited.has(normalized)) return;
  visited.add(normalized);
  const original = contained(sourceRoot, normalized), destination = contained(artifactDirectory, normalized);
  assert.equal(path.extname(original), '.mjs');
  const bytes = fs.readFileSync(original), text = bytes.toString('utf8');
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, bytes, { flag: 'wx' });
  rows.push({ file: normalized, sha256: digest(bytes) });
  // Only literal relative module dependencies are copied, preserving their
  // repository layout. Builtins stay builtins; no package or network install.
  const imports = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s*)['"]([^'"]+\.mjs)['"]/g;
  for (const match of text.matchAll(imports)) {
    if (!match[1].startsWith('./') && !match[1].startsWith('../')) continue;
    const dependency = path.relative(sourceRoot, fileURLToPath(new URL(match[1], pathToFileURL(original))));
    copyModules(dependency, rows, visited);
  }
}
function protocolStub(captured, expected) {
  // The stub never decodes or compares seedBase64. Its fabricated response is
  // independent of the seed privately held by the copied Node adapter.
  return `# AUTOMATED_PROTOCOL_STUB_ONLY_NO_GUI_NO_APPROVAL
$ErrorActionPreference='Stop'
try {
  $line=[Console]::In.ReadLine()
  $capture=$line | ConvertFrom-Json
  if($null -eq $capture -or $capture.op -cne 'capture' -or $capture.mode -cne 'manual-synthetic' -or
     [int]$capture.id -ne 1 -or [string]$capture.captureId -cnotmatch '^[a-f0-9]{32}$' -or
     @($capture.PSObject.Properties.Name) -ccontains 'action'){exit 2}
  $reply=@{id=[int]$capture.id;ok=$true;captureId=[string]$capture.captureId;
    inputBase64='${captured.toString('base64')}';expectationsBase64='${expected.toString('base64')}'}
  [Console]::Out.Write(($reply | ConvertTo-Json -Compress -Depth 4)+[char]10)
  [Console]::Out.Flush()
  $close=[Console]::In.ReadLine() | ConvertFrom-Json
  if($null -eq $close -or $close.op -cne 'close' -or [int]$close.id -ne 2){exit 2}
  [Console]::Out.Write('{"id":2,"ok":true}'+[char]10)
  [Console]::Out.Flush()
  exit 0
} catch {
  [Console]::Error.Write('BINDING_STUB_FAILURE'+[char]10)
  exit 2
}
`;
}

try {
  assert.equal(process.platform, 'win32');
  assert(cases.has(scenario));
  assert.match(artifactDirectory, /^[A-Za-z]:[\\/]/);
  assert.equal(fs.existsSync(artifactDirectory), false);
  phase = 'MATERIAL';
  const sourceInput = sessionInput(), expected = await sessionExpectations();
  const seed = { origin: sourceInput.config.origin, username: sourceInput.config.username, password: sourceInput.config.password,
    certificateBase64: sourceInput.config.certificateBase64, expectedModel: SESSION_MODEL, planTemplateNo: '1',
    expectedSpkiPin: expected.expectedSpkiPin, expectedSerialNumber: expected.expectedSerialNumber,
    expectedPlanFingerprint: expected.expectedPlanFingerprint, expectedCount: String(expected.expectedCount),
    targetEmployeeNo: expected.targetEmployeeNo, targetFDID: expected.targetFDID, developmentTls: String(sourceInput.config.developmentTls) };
  const input = { operation: 'list', mode: 'offline', config: { mode: 'device', origin: seed.origin,
    username: seed.username, password: seed.password, certificateBase64: seed.certificateBase64,
    developmentTls: seed.developmentTls === 'true', planTemplateNo: seed.planTemplateNo },
    options: { expectedModel: seed.expectedModel, planTemplateNo: seed.planTemplateNo,
      maxRequests: 256, totalTimeoutMs: 120000, requestTimeoutMs: 5000 } };
  const baseInputBytes = Buffer.from(JSON.stringify(input)), baseExpected = { ...expected };
  switch (scenario) {
    case 'input-username': input.config.username += '_DIFFERENT'; break;
    case 'input-password': input.config.password = ` ${input.config.password} `; break;
    case 'input-origin': input.config.origin = 'https://different-synthetic.invalid:8443'; break;
    case 'input-certificate': input.config.certificateBase64 = Buffer.from(SYNTHETIC_OTHER_CERT).toString('base64'); break;
    case 'input-development-tls': input.config.developmentTls = !input.config.developmentTls; break;
    case 'input-model': input.options.expectedModel = 'SYNTHETIC_DIFFERENT_MODEL'; break;
    case 'input-plan': input.config.planTemplateNo = '2'; input.options.planTemplateNo = '2'; break;
    case 'input-budget': input.options.maxRequests = 255; input.options.totalTimeoutMs = 119999; input.options.requestTimeoutMs = 4999; break;
    case 'expectation-count': expected.expectedCount += 1; break;
    case 'expectation-serial': expected.expectedSerialNumber += '_DIFFERENT'; break;
    case 'expectation-pin': expected.expectedSpkiPin = '0'.repeat(64); break;
    case 'expectation-plan': expected.expectedPlanFingerprint = '0'.repeat(64); break;
    case 'expectation-target': expected.targetEmployeeNo = 'SYNTHDIFFERENT'; break;
    case 'expectation-fdid': expected.targetFDID = '2'; break;
  }
  inputBytes = scenario === 'input-utf8' ? Buffer.from([0xc0, 0xaf]) : Buffer.from(JSON.stringify(input));
  expectationBytes = Buffer.from(JSON.stringify(expected));
  seedBytes = Buffer.from(JSON.stringify(seed));
  if (scenario === 'expectation-duplicate') {
    expectationBytes = Buffer.from(`{"expected\\u0043ount":${expected.expectedCount},${JSON.stringify(expected).slice(1)}`);
  } else if (scenario === 'seed-extra') {
    seedBytes = Buffer.from(JSON.stringify({ ...seed, approved: 'true' }));
  }

  phase = 'COPY';
  fs.mkdirSync(artifactDirectory);
  const sources = [];
  copyModules(inputRelative, sources);
  sources.sort((a, b) => a.file.localeCompare(b.file));
  const originalHelper = contained(sourceRoot, helperRelative), copiedHelper = contained(artifactDirectory, helperRelative);
  const helperSourceHash = digest(fs.readFileSync(originalHelper));
  fs.mkdirSync(path.dirname(copiedHelper), { recursive: true });
  fs.copyFileSync(originalHelper, copiedHelper, fs.constants.COPYFILE_EXCL);
  const stubText = protocolStub(inputBytes, expectationBytes);
  fs.writeFileSync(copiedHelper, stubText, { encoding: 'utf8', flag: 'w' });
  const manifest = { schemaVersion: 1, kind: 'AUTOMATED_PROTOCOL_STUB_ARTIFACT', scenario,
    adapter: inputRelative, helper: helperRelative, sources, helperSourceSha256: helperSourceHash, stubSha256: digest(Buffer.from(stubText)) };
  fs.writeFileSync(path.join(artifactDirectory, 'artifact-copy-manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { flag: 'wx' });

  phase = 'IMPORT';
  const copied = await import(pathToFileURL(contained(artifactDirectory, inputRelative)).href);
  const adapter = copied.createWindowsManualSyntheticInputAdapter({ seedBytes });
  copied.claimWindowsPrivateInputAdapter(adapter);
  let code = null, closeCode = null, materialMatched = false, returnedAnyBytes = false;
  phase = 'CAPTURE';
  try {
    material = await copied.readWindowsPrivateInput(adapter);
    returnedAnyBytes = true;
    materialMatched = material.inputBytes.equals(baseInputBytes)
      && JSON.stringify(material.expectations) === JSON.stringify(baseExpected);
  } catch (error) { code = error?.code ?? 'BINDING_UNCATEGORIZED'; }
  phase = 'CLOSE';
  try { await copied.closeWindowsPrivateInput(adapter); }
  catch (error) { closeCode = error?.code ?? 'BINDING_UNCATEGORIZED'; }
  const inspection = copied.inspectWindowsPrivateInputAdapter(adapter);
  phase = 'MANIFEST';
  const sourceUnchanged = sources.every(row => digest(fs.readFileSync(contained(sourceRoot, row.file))) === row.sha256)
    && digest(fs.readFileSync(originalHelper)) === helperSourceHash;
  const copiedModulesMatch = sources.every(row => digest(fs.readFileSync(contained(artifactDirectory, row.file))) === row.sha256);
  const stubHashMatches = digest(fs.readFileSync(copiedHelper)) === manifest.stubSha256;
  const report = { kind: 'manual-binding-protocol-test', evidenceKind: 'AUTOMATED_PROTOCOL_STUB', scenario,
    operatorObservation: 'NOT_APPLICABLE', manualPass: false, noApprovalCapability: true, code, closeCode,
    materialMatched, returnedAnyBytes, ...(returnedAnyBytes ? {} : { returnedByteCount: 0 }),
    inspection, guard: guardSnapshot(), sourceUnchanged, copiedModulesMatch, stubHashMatches,
    sourceFileCount: sources.length, manifestSha256: digest(fs.readFileSync(path.join(artifactDirectory, 'artifact-copy-manifest.json'))) };
  process.stdout.write(`${JSON.stringify(report)}\n`);
  if (process.connected) await new Promise((resolve, reject) => process.send(report, error => error ? reject(error) : resolve()));
  process.disconnect?.();
  baseInputBytes.fill(0);
} catch {
  process.stdout.write(`${JSON.stringify({ kind: 'manual-binding-protocol-test', evidenceKind: 'AUTOMATED_PROTOCOL_STUB', scenario,
    operatorObservation: 'NOT_APPLICABLE', manualPass: false, fixtureError: 'BINDING_FIXTURE_FAILURE', phase, guard: guardSnapshot() })}\n`);
  process.stderr.write('BINDING_FIXTURE_FAILURE\n');
  process.disconnect?.(); process.exitCode = 1;
} finally {
  material?.inputBytes?.fill(0); inputBytes?.fill(0); expectationBytes?.fill(0); seedBytes?.fill(0);
}
