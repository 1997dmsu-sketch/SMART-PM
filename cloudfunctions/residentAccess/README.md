# Resident access authority — offline implementation, not deployed

`residentAccess` is a new independently deployable function. `index.js` lazily
loads the SDK; `createMain({cloud, store, now})` and the pure policy permit guarded
offline tests. No seed, live configuration, network, worker, or hardware is run
by importing these modules. Deployment, exact resolved SDK compatibility and
CloudBase permissions/indexes remain external prerequisites.

Current product scope is **TTLock unit doors and Hikvision main gates only**.
Tuya products fail closed as unsupported; no existing records are migrated or
deleted, and this function does not maintain a Tuya configuration/model entry.

## Server authority

All actions require **trusted WX context** APPID and OPENID, a unique enabled
`users` row, matching `wechatAppId`, and its deterministic
`tenant_auth_identities` point mapping. Ignore reserved platform event metadata;
never accept identity/role from the event. Writes additionally reread an enabled
`role=admin` actor in the same transaction. `editor` and `viewer` have no writes.
All errors are fail-closed. No account password or door password is accepted here.

Residents must already have `phoneBoundAt` and a server-verified phone. Registration
does not call this function or grant any right. `users.houses` is only a compatible
display projection. Old house arrays, a public gate, admin role and a photo never
substitute for a live contract, lease and device binding at an execution boundary.

## Collections

| Collection | Deterministic key / purpose |
|---|---|
| `tenancy_contracts` | contractId; admin confirmation of qualification, actual evidence reference and UTC window; one contract per lease |
| `resident_leases` | leaseId; resident/room/house/community/contract snapshot and revision |
| `resident_access_heads` | userId; revision plus at most 32 active/future lease IDs; terminal leases leave this index, not the history collection |
| `resident_device_bindings` | device document `_id`; approved route snapshot, community, room and revision |
| `resident_access_audit` | hash(adminId, requestId); request fingerprint, minimal result and audit |
| `resident_access_outbox` | hash(leaseId, newRevision); durable external cleanup intent, never hardware proof |

Existing server collections `users`, `rooms`, `devices`, `property_catalog` and
`tenant_auth_identities` must exist with legitimate records. No local admin demo
file is read or written. All transactional operations are point reads/writes;
queries occur only outside a transaction for identity uniqueness.

## Public methods

Every write requires a unique `requestId`. Repeating the exact request replays its
original result without a second mutation; reusing the ID with different fields
fails `REQUEST_ID_CONFLICT`. Expected revisions are mandatory (0 only for absent
records); stale writers fail rather than overwrite. Input fields are closed and
hidden/symbol/accessor/proxy objects are rejected.

- `setDeviceBinding`: `deviceDocId`, `enabled`, `expectedRevision`; unit devices
  supply `roomId` only, main gates `communityId` only. Server reads the actual
  device and room/community; TTLock `lockId` and Hikvision
  relay/door/model/revision are snapshotted, never supplied by a resident. Main
  gate bindings are Hikvision/public and community-scoped, not universal.
- `confirmResidency`: `leaseId`, `contractId`, `userId`, `roomId`,
  `qualification` (`signed` or `checked_in`), `signedAt`, `evidenceRef`,
  `validFrom`, `validTo`, `expectedLeaseRevision`, `expectedContractRevision`,
  `expectedHeadRevision`. Admin records a factual qualification attestation and
  evidence reference. This is **not** contract generation, cryptographic signature
  verification or a legal-effect determination. Contract, lease, index, house
  projection and audit commit together. Terminal IDs cannot be reactivated.
- `revoke` / `end`: `leaseId`, `expectedLeaseRevision`, `expectedHeadRevision`,
  `reason`. Do not undo the historical contract; revoke the access lease and
  remove only its managed projection if no other valid lease still needs it.
- `expire`: explicit `leaseIds` array, maximum 16, no timer installation. Due
  active records become expired. Access already denies at the boundary even if
  this maintenance action has not run. Future/nonactive records are unchanged.
- `getMyResidencies`: no extra fields. Returns only the caller's current indexed
  lease summaries; no device credential or claim material is returned.

Times are positive, safe-integer UTC epoch milliseconds. The canonical window is
`validFrom <= now < validTo`. A business-inclusive final calendar day must be
converted by the separately agreed contract-date rule into its exclusive end
instant; this function does not invent dates, timezones or anniversary policies.

## Shared policy integration contract

`authorizeAccess({store, user, device, now, expected?})` in `lib/policy.js` rereads
the live user, route, binding, head, lease, contract and room. It returns an exact
14-field frozen grant or throws a safe `AccessError`. Passing a prior grant as
`expected` requires all revisions and identities to match exactly; it cannot
silently switch to another lease. Caller boundaries must bind APPID as described
above and must recheck a **fresh clock** after awaited preparation and immediately
before mutation/provider dispatch. Authorizing a snapshot is not an irrevocable
capability.

The canonical file is copied byte-for-byte into independently deployed functions;
never require another function's directory in a deployment artifact. The main
delivery's source check verifies copy equality. This file has no SDK/network IO.

## Revocation facts and limitations

Revoke/end/expire, and revisions of an existing lease, write an outbox record:
`kind=resident-access-revocation`, `status=PENDING_EXTERNAL`, lease/resident/room
IDs, `leaseRevision` (new version), `revokedGrantRevision` (old version),
`actions=[face-revoke, lock-password-revoke]`. A downstream controller resolves
actual face/credential references. Secrets and photos are not stored here.

Updating any existing device binding also atomically emits a device-scoped
`resident-device-revocation` job with `status=PENDING_EXTERNAL`, device document
and stable IDs, old room/house/community, `revokedBindingRevision`,
`oldBindingRevision` and `newBindingRevision`. This does not enumerate affected
residents within a transaction. The cleanup controller must match the original
provisioning task's device and old binding revision; it must not delete a new
generation's credentials. If that controller has not been configured/run, the
device-scoped cleanup remains pending, including after a binding is disabled.

New online opens/password actions/face provisioning are denied immediately by
current server facts. Previously provisioned hardware may remain effective until
its fixed validity ends or explicit external cleanup is confirmed. An outbox
commit is not a successful deletion, face revocation, physical opening, or
relocking. No claim is reset, retried or reused by this function. No external
cleanup is performed by the model.

## Offline check

```
node --require ./tests/support/d-network-guard.cjs --test tests/resident-access-model.test.cjs
```

Only synthetic identities, devices and in-memory transactional records are used.
See the consolidated delivery for actual command results and unverified scope.
