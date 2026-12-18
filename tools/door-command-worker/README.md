# Separate door-command worker: locked by default

This worker is separate from the face-enrollment worker, its token, package,
actions and dispatch settings. It performs one issued ordinary-open command OR
one pending result report per explicit invocation. It never polls, requeues,
changes a route or starts itself on boot. Importing its modules does not read
credentials, initialize an SDK, create a journal or connect anywhere.

`node tools/door-command-worker/bin.mjs` returns LOCKED. An actual invocation
requires both explicit flags, in this exact order, before any configuration,
environment credential, SDK or device material is read:

```
node tools/door-command-worker/bin.mjs --execute-once --authorize-device-command-once --config /absolute/path/worker.local.json
```

This syntax is documentation, not authority to run a real command. A valid
issued cloud job and execution envelope are also mandatory. No actual credentials,
cloud calls, VPN changes or device requests are part of the offline verification.
Do not install/start it or enable cloud dispatch merely because files exist.

## Configuration and deployment dependencies

Use `worker.example.json` only as a synthetic shape. Configure the real file
outside source/release packages, accessible only to the execution account. Keep
origin, certificate material/path and device credentials on the trusted host.
Only these process environment fields are read after explicit authorization:

- DOOR_COMMAND_RELAY_TOKEN (new independent relay token, never the face token;
  32–256 characters, no ASCII whitespace/control characters, matching the server)
- DOOR_DEVICE_USERNAME / DOOR_DEVICE_PASSWORD
- TENCENTCLOUD_SECRETID / TENCENTCLOUD_SECRETKEY

The cloud job has exactly commandId/deviceId/relayKey/doorNo/expectedModel/
bindingRevision/action/expiresAt. The command action is only `ordinary-open`.
Claim and begin identities/revisions are checked; begin must retain all eight
claimed fields and increment revision exactly once without extending expiry.
The current-binding check comes from the validated cloud BEGIN response, not
from presenting the initial local configuration as a new cloud observation.

The SDK is loaded only after authorization, exclusively from this package's
node_modules or an explicit absolute sdkModulePath base. Its manifest must be
3.18.7, matching the existing admin-web lock. There is no install in this change;
no package-lock was fabricated. Linux installation/dependency verification and
actual ECS deployment remain separate work. No face-worker directory is reused.

The existing pinned Hikvision client is reused with a bounded 4s transport deadline.
developmentTls has the existing meaning: explicit development CA/name exception,
with public-key pin still required. There is no TLS-insecure flag. One logical
request can include the client's definite 401 Digest challenge exchange; it is
not a claim of exactly one HTTP transmission. HTTP/device acknowledgement never
proves the physical lock opened.

## Durable single-send boundary

Before constructing/calling a command's provider, the journal exclusively creates
its permanent SEND_STARTED record, flushes the file and its directory, and checks
identity. Failure grants no send permission. Completed safe results and reported
markers are separately exclusive and flushed. Old files/claims are never removed,
expired for retry, overwritten or automatically repaired. Unknown entries,
corruption, symlinks, mismatched bindings or unsupported fsync fail closed.

Every command gets a new single-use provider. A crash, timeout or disconnect after
SEND_STARTED is UNKNOWN_NO_RETRY, including a crash before the first actual HTTP
byte: the safe side can lose an operation but cannot authorize its replay. On
restart the worker reports stored results (or unknown) before considering a new
claim; it never invokes begin/provider again for that record. Report acknowledgement
must match the same command and result. Only report delivery can be repeated on a
later explicit invocation; device execution is never repeated. A cloud acknowledgement
plus local marker failure remains a reporting/evidence failure, not another send.

This does not make physical device effects transactional or exactly-once across
hardware/network faults. Directory fsync is required for the Linux ECS target.
Node on Windows may not support it: actual Windows failure must remain blocked.
Windows positive tests explicitly simulate directory-handle durability while
using new real journal files; they are not native Linux crash durability proof.

## Offline verification

Run only under the independent network guard, before business imports:

```
node --require ./tests/support/d-network-guard.cjs --test tests/door-worker.test.cjs tests/door-journal.test.cjs
```

Tests use synthetic identities, fake cloud/provider transport and new synthetic
files. Guard self-test and ESM binding checks precede business imports. Fixtures
are retained. The real CLI stays unrun; no real input/configuration is used.

## Primary supervisor (process guardrails)

`primary-supervisor.mjs` adds the missing process-level guardrails around this
worker: exclusive single-instance lock (never auto-removed), a device-free
journal self-check, consumption reconciliation, and a report-only recovery that
structurally forbids claim/begin/provider during recovery. See
[PRIMARY-SUPERVISOR.md](./PRIMARY-SUPERVISOR.md). It has no CLI and never starts
the worker. Offline regression (single file, in-process on the guarded Windows
sandbox where child-process spawning is disallowed):

```
node --require ./tests/support/d-network-guard.cjs --test-isolation=none --test tests/door-primary-supervisor.test.cjs
```
