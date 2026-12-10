# Separate ordinary-open adapter (offline candidate)

This module prepares a private immutable command snapshot, binds its review to
one in-memory execution token, rechecks the binding immediately before dispatch,
and consumes the token before asynchronous work. It never starts a worker,
reads a local credential file, creates cloud jobs, changes a database, or opens
a device on import. The current mini-program remains `allowDeviceOperations=false`.

`prepare` and `approve` report `executionEnabled:false`: these are local test
capabilities, not evidence of a real operator identity or cloud permission. The
caller must supply the provider and current-binding reader. This candidate has
no deployed cloud entry and no CLI to load real connection material or execute
a real command. Tests supply only synthetic commands, bindings and providers.

The Hikvision provider reuses `admin-web/lib/hikvision-client.mjs` for HTTPS,
SPKI pin-before-send and Digest challenge handling. It admits ordinary `open`
only. A valid device acknowledgement is `COMMAND_ACCEPTED`, never proof that
the physical door opened. Timeout, disconnect, malformed response or unknown
status is `UNKNOWN_NO_RETRY`. There is no automatic retry or job requeue.

This is **in-memory** replay protection. A durable local send journal, separate
cloud claim/begin/report protocol, current permission/lease checks and relay
authentication must be reviewed before a real command can be dispatched. A
crash after sending cannot be made physically exactly-once by this module.
The face-enrollment worker and its token/actions stay separate and unchanged.

## Configuration still required

For room 901, the user supplied `S8503_197129`. That is an exact search label,
not a verified numeric `lockId`. Obtain the administrator's actual TTLock lock
list entry and the unique room/cloud device binding. TTLock's official FAQ says
the lock ID is visible in the app under the selected lock's **Basic information**,
or returned by its **Get lock list** API. Also establish the associated gateway
and remote-opening capability; do not infer either from the lock name.

For the Hikvision gate, obtain the unique server-owned device ID and independent
site relay mapping (`relayKey`, `doorNo`, `expectedModel`, `bindingRevision`). A
face-worker `deviceKey` is not a cloud `deviceId`. Device origin, account,
password and certificate stay at the site; they are never job or database fields.

The installed CloudBase CLI read on 2026-12-02 returned `AUTH_FAILED`; no device
or room record was obtained, and no new login was attempted. Restore the owner's
existing CloudBase login or have the authenticated backend owner export only
device/room identifiers, provider, `lockId`, `gatewayId`, `houseId` and uniqueness.
Never export account credentials, tokens, `lockData`, passwords or device origin.

Official TTLock references:

- <https://cnopen.ttlock.com/document-pages/en/example/FAQ>
- <https://cnopen.ttlock.com/document-pages/en/cloud/lock/list>
- <https://cnopen.ttlock.com/document-pages/en/cloud/gateway/listLock>

Hikvision request syntax was checked against local official ISAPI guide previews
(sections 8.26.2 and RemoteControlDoor XML) and historical protocol-only material.
This does not establish current device identity, reachability or acceptance.
