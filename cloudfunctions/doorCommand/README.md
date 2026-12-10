# Separate ordinary-open command service (offline candidate)

This function does not connect to a device. It issues and tracks one ordinary-open command per explicit authorized request. No deployment, configured relay, real identity or network compatibility is implied by the source or its synthetic tests.

## Entry and store

`createMain({cloud, store, now, randomId})` is the injectable entry. The production entry lazily loads `wx-server-sdk`. `createDoorService({store, now, randomId}).handle(event, trustedWxContext)` accepts a WX context supplied by that entry; the event cannot carry caller/openid/role claims. `createCloudStore(db)` requires real `runTransaction`; `createMemoryStore(seed)` is an isolated, serializable synthetic fixture, not a production database.

Collections are `devices`, `users`, `door_command_config`, `door_relays`, `door_commands`, and `unlockRecords`. The new service does not import the face-enrollment workflow or reuse its token/actions/configuration.

- `door_command_config/main`: default absent/disabled. Execution requires BOTH `enabled:true` and `dispatchEnabled:true`, integer `revision`, optional `ttlMs` (1000..60000, default15000) and `claimTtlMs` (1000..ttlMs, default min(15000,ttlMs)). No source automatically creates or enables this document.
- `door_relays/{relayKey}`: `{relayKey, enabled, tokenHash, credentialRevision, deviceIds}`. tokenHash is a lower-case SHA-256 digest of a separate 32..256-character relay token, compared in constant time. It must never be logged/exported. The registry maps the authenticated relay to explicit deviceIds, not a caller-selected worker identity.
- A gate device must be a unique `devices.deviceId`, `platform:'hikvision'`, `type:'main'`, `houseId:'public'`, with explicit `relayKey`, bounded integer `doorNo`, `expectedModel`, and `bindingRevision`. No name inference or face-worker deviceKey substitution exists. Users must have one unambiguous server-owned user record and current permission; disabled/deleted users fail closed.
- `door_commands` contains command documents plus deterministic request-id and per-device active-slot records. Request deduplication, the active slot, state changes and `unlockRecords` audit use the same transaction.

## Protocol

The event is a closed field set including `action`.

- `request {deviceId,requestId}` and `getStatus {commandId}` trust only the WX context's OPENID. IDs use `[A-Za-z0-9_-]{1,128}`. The safe reply is `{commandId,status,expiresAt,physicalStateVerified:false,retryAllowed:false}`.
- `claim {relayKey,token}` yields `{job,claimId,revision,claimExpiresAt}` or `{job:null}`.
- `begin {relayKey,token,commandId,claimId,revision}` performs a second current identity/configuration/relay/binding/TTL check and returns `{job,claimId,revision}` with exactly one revision advance. It does not extend job or claim expiry and cannot be called twice.
- `report` adds only `outcome` and optional integer `httpStatus`/`deviceStatusCode` to the begin identity fields. Outcomes are COMMAND_ACCEPTED, DEVICE_REJECTED, UNKNOWN_NO_RETRY, REPLAY_REJECTED, INVALID_COMMAND. COMMAND_ACCEPTED requires a reported 2xx HTTP and device status1; it is still not physical-opening proof. Identical original-claim/original-begin-revision receipts are idempotent; conflicting receipts fail closed.
- `job` is exactly eight data fields: commandId, deviceId, relayKey, doorNo, expectedModel, bindingRevision, action='ordinary-open', expiresAt. Claim metadata is outside this object.

Statuses are QUEUED/CLAIMED/EXECUTING and the five result enums, plus EXPIRED/INVALIDATED. Expired QUEUED commands become EXPIRED. Claimed/executing expiry becomes UNKNOWN_NO_RETRY, never queued. A device slot with an unresolved UNKNOWN blocks fresh requests pending separately authorized reconciliation; this service provides no automatic clear/requeue API. A late receipt for an expired executing claim may record an already known result without another execution, and records `lateReceipt`; the historical expiry flag remains. Previously recorded receipts cannot be rewritten.

Audit status uses the corresponding lower-case enum; success is true only for command_accepted, null for pending/executing/unknown and false for other terminal results. Source is miniprogram, method remote, and the original trusted OPENID remains the audit owner.

The internal command preserves only a server-owned display-name snapshot of at most 80 characters without controls (otherwise the generic 门禁 label). Audit uses that snapshot; it is display metadata, never target identity or an extra executable-job field.

## Deployment and remaining boundaries

The source remains default closed. The mini-program runtime false guard is not changed here. Real CloudBase deployment, database rules/unique indexes, relay provisioning, cloud-worker private material, durable SEND_STARTED journal, VPN and device verification require separate implementation/review. This function alone cannot open a device.

CloudBase transaction callbacks use point reads/writes only. Device/user uniqueness is observed with a bounded query before the transaction, then the selected document and binding/identity are rechecked by point read. Enforce unique database indexes on `devices.deviceId` and canonical user identity before real dispatch: concurrent creation of a second record between the outer observation and commit is not made atomic by this module. This is an explicit remaining cross-document TOCTOU/deployment condition, not claimed resolved by the synthetic store. The authoritative begin-to-device-send interval is also not a distributed atomic transaction.

Never put device origin, account/password, certificate/pin, raw response, face photo or token plaintext in a command or audit. Server configuration/relay token setup is not exposed as an application action by this function. No real device, credential, cloud or network is used by the focused tests.
