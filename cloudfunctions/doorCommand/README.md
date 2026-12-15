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
- `report` adds `outcome` and optional `httpStatus`, `deviceStatusCode`, and `subStatusCode` to the begin identity fields. COMMAND_ACCEPTED requires HTTP 2xx, device status 1 and substatus ok. It does not establish physical movement. Duplicate receipts must match every field including substatus and its presence.
- `job` is exactly eight data fields: commandId, deviceId, relayKey, doorNo, expectedModel, bindingRevision, action='ordinary-open', expiresAt. Claim metadata is outside this object.

Statuses are QUEUED/CLAIMED/EXECUTING and the five result enums, plus EXPIRED/INVALIDATED. Expired QUEUED commands become EXPIRED. Claimed/executing expiry becomes UNKNOWN_NO_RETRY, never queued. A device slot with an unresolved UNKNOWN blocks fresh requests pending separately authorized reconciliation; this service provides no automatic clear/requeue API. A late receipt for an expired executing claim may record an already known result without another execution, and records `lateReceipt`; the historical expiry flag remains. Previously recorded receipts cannot be rewritten.

Audit status uses the corresponding lower-case enum; success is true only for command_accepted, null for pending/executing/unknown and false for other terminal results. Source is miniprogram, method remote, and the original trusted OPENID remains the audit owner.

The internal command preserves only a server-owned display-name snapshot of at most 80 characters without controls (otherwise the generic 门禁 label). Audit uses that snapshot; it is display metadata, never target identity or an extra executable-job field.

## 占用回收与历史保留

每扇门只有一个当前占用。领取和执行前都核对它是否属于当前任务。请求号用于去重，主账户试点标记用于限制一次请求，两者均不随当前占用释放而删除。

1. 下一次请求、查询状态或领取任务时，事务内检查时间。排队且未领取的任务超期后记为 EXPIRED。新请求与过期任务竞争同一扇门时，原任务归档和占用交接在同一事务完成。时间回退、状态异常或占用与命令不符时拒绝替换。
2. 授权在执行前失效、明确的预检未发送结果、网关明确受理或明确拒绝时，任务与平台记录同事务保存。只删除指向本任务的占用，微信云函数 SDK 的删除回执须明确为一条。HTTP 403 须由原厂解析器确认离线并报告 DEVICE_REJECTED、设备码 3、子码 theDeviceIsOffline。只有状态码不足以释放。
3. 领取后超期、执行后超时、无法验证的回执与重放疑点不按时长解除。已开始执行的超时任务可以接收一次原执行版本的迟到回执。补报不重发，不能清除别的任务。未知结果保存、回收、审计均不触发开门。
4. 试点只能处理自身单次标记对应的请求。过期前先核对该请求已结束且没有在途或待补报，再撤回配置。切换或移除试点不能让旧任务转到普通队列。若窗口已到期且遗留任务未决，应停机复核。两条原来没有占用的未知记录另见 [独立历史观察审计](../../tools/door-readiness/history-audit.md)。

## Optional primary-account pilot scope

An operator may add this server-owned `door_command_config/main.primaryPilot` object, without changing the existing protocol or command TTL:

`{deviceId, relayKey, doorNo, bindingRevision, userDocId, openid, appId, startsAt, endsAt}`

These are exact internal identifiers and epoch-millisecond times, not client input. All nine fields are required, no extra field is accepted, `endsAt > startsAt`, and the window is at most 30 minutes. The original `enabled`, `dispatchEnabled`, configuration revision, relay identity, current trusted WX identity, phone binding, lease, contract and device-binding checks remain mandatory. A pilot does not create a resident qualification or inherit an administrator bypass. Nothing automatically writes/enables this configuration.

The scope narrows both the named device and its dedicated relay. Only the exact user document, OPENID and APPID may create the first new request in that window. A deterministic `primary_pilot_…` document with `kind:'primary-pilot'` is written in the same transaction as that request, its request-id marker and active marker. It remains consumed after a result, expiry or failure, so another new requestId cannot issue a second command. Repeating the same requestId returns the original command without new writes; an older requestId retains its old UNKNOWN result and does not consume the trial. The internal pilot ID is absent from the safe reply, executable job and device request.

For this relay, ordinary `claim` uses the pilot marker and its one new QUEUED command, requires an accurate matching active marker and a unique QUEUED observation, and never scans/expires old CLAIMED or EXECUTING commands. Other queued records cause rejection without mutation. Old commands, missing/wrong/extra marker fields, owner changes, revoked qualifications, expired commands and changed/removed pilot configuration fail closed. `begin` rechecks the scope and markers transactionally before any state change; an already non-CLAIMED command cannot be rewritten by a later configuration-read error. Normal `report` remains available to preserve a result after the pilot window ends; no old command is requeued or retried.

The original command TTL is neither shortened nor extended. A new command is rejected if its normally computed expiry would outlive `endsAt`, allowing the existing worker expiry guard to bound device dispatch as well. Request/claim/begin reject before the start or at/after the end. A valid distinct relay/device keeps its previous behavior, even after this unrelated window expires. Missing `primaryPilot` preserves normal operation; malformed scope that cannot identify a distinct relay/device fails closed rather than guessing a scope. Pilot configuration must not be supplied or changed from a mini-program request.

The existing unique database index requirements still apply. QUEUED uniqueness is observed before the transaction; normal writers are serialized by the deterministic trial/active point records, which are reread inside the transaction. This does not promise isolation against arbitrary privileged database inserts that bypass those records. This scope adds no worker startup, polling, token distribution, alternate open action or physical-success claim. Pilot deployment/configuration and one observed foreground worker invocation require separate operational authorization; the source and synthetic tests do not perform them.

Offline regression: `node --require ./tests/support/d-network-guard.cjs --test tests/door-primary-scope.test.cjs tests/door-cloud.test.cjs tests/door-relay-integration.test.cjs`.

## Dedicated original account

The reserved gate and relay require a single server-owned scope. The optional
pilot remains single use. For ongoing operation `door_command_config/main`
must instead contain `primaryAccount` with exactly these fields.

- `deviceId`, `deviceDocId`, `relayKey`, `doorNo`, `bindingRevision`, `expectedModel`
- `userDocId`, `openid`, `appId` from the verified original account
- `startsAt` in positive epoch milliseconds and a positive integer `revision` matching the configuration revision

The server restricts this profile to the designated gate, dedicated relay,
model and door 1. It rechecks the binding, requester, current lease and
contract, authority and relay at the request, claim and begin stages.
A missing, malformed, revoked or conflicting scope prevents dispatch.
No operator or new resident receives an implicit grant. Keep identity values
out of the client, logs and source. Apply both cloud functions from the same
revision. The list is a hint and does not mint access.

Each new click uses a distinct request. The relay reads only the current
active marker, its command and the matching request marker. A prior pilot,
different configuration revision or unresolved result may block a new click.
Never remove that protection as a side effect of rollout or replay an old
command. Acknowledgement means the gateway accepted a command. No receipt
asserts physical release or relocking. Historical results are immutable
during this rollout. A separate audited decision is needed for an existing
unknown marker.

## Deployment and remaining boundaries

The server defaults to closed for the reserved gate when its scope is absent.
The remote-door package enables client requests and keeps face and PIN
changes disabled. Cloud deployment, database rules, relay configuration and
the durable journal remain separate release checks.

CloudBase transaction callbacks use point reads/writes only. Device/user uniqueness is observed with a bounded query before the transaction, then the selected document and binding/identity are rechecked by point read. Enforce unique database indexes on `devices.deviceId` and canonical user identity before real dispatch: concurrent creation of a second record between the outer observation and commit is not made atomic by this module. This is an explicit remaining cross-document TOCTOU/deployment condition, not claimed resolved by the synthetic store. The authoritative begin-to-device-send interval is also not a distributed atomic transaction.

Never put device origin, account/password, certificate/pin, raw response, face photo or token plaintext in a command or audit. Server configuration/relay token setup is not exposed as an application action by this function. No real device, credential, cloud or network is used by the focused tests.
