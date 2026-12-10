/** Vendor the one SDK-free policy into independently deployed functions. */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
const root = fileURLToPath(new URL('../../', import.meta.url));
const canonical = 'cloudfunctions/residentAccess/lib/policy.js';
const targets = ['doorCommand', 'unlock', 'getDevices', 'lockCredentials', 'residentFaceAccess']
  .map(name => `cloudfunctions/${name}/lib/access-policy.js`);
const args = process.argv.slice(2);
if (args.length > 1 || (args.length === 1 && args[0] !== '--write')) throw Error('USE_NO_ARGUMENTS_TO_CHECK_OR_EXPLICIT_WRITE');
const source = readFileSync(resolve(root, canonical));
const mismatches = [];
for (const target of targets) {
  if (args[0] === '--write') writeFileSync(resolve(root, target), source);
  let bytes;
  try { bytes = readFileSync(resolve(root, target)); } catch { mismatches.push(target); continue; }
  if (!bytes.equals(source)) mismatches.push(target);
}
if (mismatches.length) {
  process.stderr.write(`Resident policy copies differ: ${mismatches.join(', ')}\n`);
  process.exitCode = 1;
} else process.stdout.write(`Resident policy: ${targets.length} exact copies; sha256=${createHash('sha256').update(source).digest('hex')}\n`);
