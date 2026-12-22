# Resident face access — implementation / offline contract only
> Gateway worker 和 807 试点请以仓库 docs/tasks/QSY-029-GATEWAY-807-HANDOFF.md 为准。下文仅保留原阶段范围。

This general-resident namespace is separate from the historical room-102 test
workflow. It reuses the canonical resident-access policy; it does not create a
lease, attach a house, confirm a contract, or require a face before remote open.

## Public tenant actions

All identities come from SDK `APPID` + `OPENID`; the unique canonical user must
have the same `wechatAppId`. Client-supplied user/room/lease/dates/plan/credentials
are rejected. The policy point-reads the live user, device, head, binding, lease,
contract and room inside the same transaction.

- `prepare({deviceId})`: require a valid current lease and a main Hikvision gate
  binding in the same community. Return a server task, storage namespace and
  exact `resident-face/<user hash>/<taskId>/portrait.jpg` upload path while in
  `AWAITING_UPLOAD` only. Repeated prepare uses the same generation task.
- `create({taskId,fileId,consent:true})`: exact server namespace/path only;
  queue once. Repeated identical create never duplicates a task.
- `get({taskId})`: owner only; returns state, fixed lease epochs, expiry,
  `dailyHours:'24x7'`, `siteVerification:'PENDING'`, `retryAllowed:false`, and
  `biometricIdentityVerified:false`. An expired/revoked queued claim cannot
  become a device-execution job.

The file ID restriction proves only logical namespace/task association. It does
**not** independently prove the object exists, storage ACL ownership or that the
photo is biologically the resident. Private upload ACLs, authoritative object
metadata/content rules, consent and actual identity verification remain external
admission/real-environment checks. Do not enable this service until those storage
conditions are established. No real photo was read by the offline tests.

## Configuration is explicit and defaults to denied

`resident_face_config/main` requires `enabled:true`, integer `revision`, a
validated `storageNamespace`, and explicit operational `taskTtlMs` (1s–1h) /
`claimTtlMs` (1s–60s). Dispatch additionally requires `dispatchEnabled:true`.
Missing values are never seeded or interpreted as successful configuration.

The actual server device must supply `doorNo`, `relayKey`, `bindingRevision`,
`expectedModel`, `planTemplateNo`, `accessPlanFingerprint` (64 lowercase hex) and
`timeZoneOffsetMinutes`. No default plan, timezone or real device value is
invented. Remote-open eligibility remains independent of missing face materials.

`resident_face_workers/<workerId>` requires enabled status, integer revision,
one-way token hash and an explicit unique deviceId allowlist. No worker token is
stored in tasks, logs or tenant replies. All worker mutations re-read the registry
inside their transaction.

## Worker contract and replay boundaries

`claim` atomically selects one queued job. `begin` binds the exact claim/revision
and rechecks the current lease/contract/room/device/config. `consumeExecution`
atomically persists a once-only execution permit; a restarted bridge cannot
consume it again. `verifyExecution` requires that permit and rechecks the same
facts immediately before each device request. `report` requires the executing
claim/revision/permit and accepts only confirmed API receipt, failed or unknown.
Unknown is never requeued or automatically retried. A known late receipt can be
recorded without pretending the old permission is still active.

`tools/resident-face-access/bridge.mjs` is an explicit library, not a worker CLI.
It requires server-backed consume/verify callbacks, a local binding matching the
job and explicit local device authorization. It calls the existing in-memory
enrollment adapter with the existing `FaceEnrollmentService`,
`HikvisionFaceProvider` and `HikvisionClient`; the provider client's actual
request path is wrapped in the fresh authorization check. It never downloads
photos, loads credentials, polls cloud functions or starts automatically.

UTC lease epochs are converted to the **explicit device offset**, never the host
timezone. Existing ISAPI strings use local second precision: begin rounds up;
the device's inclusive end is the last whole second strictly below the exclusive
lease end. This conservative mapping never expands the lease. Actual device
clock/offset/end-point semantics still require model/firmware confirmation.

A revocation can occur after a fresh authorization reply has left the server;
this distributed interval is not claimed to be an atomic server/device
transaction. In-flight or partially applied work must be treated as unknown and
scheduled for cleanup. There is no pretend rollback of a physical effect.

## Durable cleanup is pending external execution

`prepareCleanup({outboxId,taskId})` is worker-authenticated and bridges the central
`resident_access_outbox` to `resident_face_cleanup`. Lease-scoped records require
the exact revoked grant revision; device-scoped records require the exact
revoked binding revision. Employee numbers are generation-specific, so cleanup
of an old lease/binding does not alias the newly enrolled generation. Cleanup
records preserve the old device snapshot.

Both source and face cleanup records remain `PENDING_EXTERNAL`. This code does
not send deletion/revocation requests or report physical removal verified. A
lease change discovered after a confirmed API receipt preserves that receipt and
adds pending cleanup. Site verification is always pending. Provider removal,
its receipts and a deployed worker assembly are external execution work, not
completed by the synthetic tests.

## Offline verification

From the repository root:

```sh
node --require ./tests/support/d-network-guard.cjs --test tests/resident-face-access.test.cjs
```

The guard is installed before imports. Tests use only synthetic memory data and
injected fake provider calls; no actual cloud SDK, real credentials, real media,
network, device registration, physical access or production deployment is tested.
The function is self-contained: `lib/access-policy.js` is a byte-identical vendor
copy of the canonical policy and must be synchronized by the root delivery step.
