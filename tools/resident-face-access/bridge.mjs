/** Explicit library bridge; importing never reads credentials, media, SDK or devices. */
import { runInMemoryEnrollment } from '../checkin-face-worker/enrollment-adapter.mjs';
import { FaceEnrollmentService, HikvisionFaceProvider } from '../../admin-web/lib/face-enrollment.mjs';
import { HikvisionClient } from '../../admin-web/lib/hikvision-client.mjs';

const fail = code => { const error = new Error(code); error.code = code; throw error; };
const integer = value => Number.isSafeInteger(value) && value > 0;
const localTime = (instant, offset) => new Date(instant + offset * 60000).toISOString().slice(0, 19);
const FACE_UPLOAD_TIMEOUT_MS = 20000;
const STANDARD_REQUEST_TIMEOUT_MS = 5000;

export function guardDeviceClient(client, verifyExecution, remainingTimeMs) {
  if (!client || typeof client.request !== 'function' || typeof client.close !== 'function' || typeof verifyExecution !== 'function') fail('FACE_BRIDGE_CONFIGURATION');
  return Object.freeze({
    async request(request) {
      await verifyExecution();
      if (remainingTimeMs === undefined) return client.request(request);
      const remaining = remainingTimeMs();
      if (!integer(remaining)) fail('FACE_EXECUTION_UNAUTHORIZED');
      const isFaceUpload = request.method === 'PUT'
        && request.path.split('?', 1)[0] === '/ISAPI/Intelligent/FDLib/FDSetUp';
      const budget = isFaceUpload ? FACE_UPLOAD_TIMEOUT_MS : STANDARD_REQUEST_TIMEOUT_MS;
      return client.request({ ...request, timeoutMs: Math.min(budget, remaining) });
    },
    close() { return client.close(); },
  });
}

export function buildEnrollmentInput(job, local, now) {
  if (!job || job.status !== 'EXECUTING' || !job.grant || !local || local.allowDeviceOperations !== true
    || !integer(now) || !integer(job.expiresAt) || !integer(job.claimExpiresAt)
    || now >= job.expiresAt || now >= job.claimExpiresAt
    || !integer(job.grant.validFrom) || !integer(job.grant.validTo)
    || now < job.grant.validFrom || now >= job.grant.validTo
    || job.validityMode !== 'fixed' || job.dailyHours !== '24x7') fail('FACE_EXECUTION_UNAUTHORIZED');
  const target = job.device;
  if (!target || !Number.isSafeInteger(target.timeZoneOffsetMinutes)
    || target.timeZoneOffsetMinutes < -720 || target.timeZoneOffsetMinutes > 840
    || typeof target.accessPlanFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(target.accessPlanFingerprint)
    || !['deviceId', 'relayKey', 'bindingRevision', 'doorNo', 'expectedModel', 'planTemplateNo', 'accessPlanFingerprint', 'timeZoneOffsetMinutes', 'devIndex']
      .every(key => Object.hasOwn(local, key) && target[key] === local[key])) fail('FACE_LOCAL_BINDING_MISMATCH');
  // Existing ISAPI service accepts second-resolution *local* times. Do not label
  // UTC text as local, and do not extend an exclusive lease end by rounding up.
  const start = Math.ceil(job.grant.validFrom / 1000) * 1000;
  const end = Math.floor((job.grant.validTo - 1) / 1000) * 1000;
  if (start > end || end <= now) fail('FACE_VALIDITY_UNREPRESENTABLE');
  return {
    mode: 'device', validityMode: 'fixed', consent: true,
    employeeNo: job.employeeNo, name: job.name, room: job.room,
    validFrom: localTime(start, target.timeZoneOffsetMinutes), validTo: localTime(end, target.timeZoneOffsetMinutes),
    doorNo: target.doorNo, expectedModel: target.expectedModel, planTemplateNo: target.planTemplateNo,
    accessPlanFingerprint: target.accessPlanFingerprint, devIndex: target.devIndex,
    origin: local.origin, username: local.username, password: local.password,
    certificatePath: local.certificatePath, developmentTls: local.developmentTls === true,
  };
}

/**
 * No CLI, polling, credentials loading or downloading is provided here. Caller
 * must possess a fresh server begin receipt and supply a controlled in-memory
 * photo. Server consumeExecution is mandatory and transactionally one-shot;
 * verifyExecution is called before every actual device request. No restart can
 * obtain a second permit for the same begin receipt. Device removal is pending.
 */
export function createResidentFaceBridge({ local, consumeExecution, verifyExecution, now = Date.now, runner = runInMemoryEnrollment } = {}) {
  if (!local || typeof consumeExecution !== 'function' || typeof verifyExecution !== 'function' || typeof runner !== 'function') fail('FACE_BRIDGE_CONFIGURATION');
  local = Object.freeze({ ...local });
  const consumed = new Set();
  return Object.freeze({ async executeOnce(job, photoBytes) {
    if (!job || typeof job.taskId !== 'string' || typeof job.claimId !== 'string'
      || !integer(job.revision) || !Buffer.isBuffer(photoBytes) || photoBytes.length < 1) fail('FACE_EXECUTION_UNAUTHORIZED');
    const key = `${job.taskId}\0${job.claimId}\0${job.revision}`;
    if (consumed.has(key)) fail('FACE_EXECUTION_CONSUMED');
    consumed.add(key);
    // Local latch precedes await; server transaction protects across restarts.
    const consumedResult = await consumeExecution(job);
    const current = consumedResult && consumedResult.job;
    if (!current || typeof current.executionPermitId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(current.executionPermitId)) fail('FACE_EXECUTION_CHANGED');
    const { executionPermitId, ...withoutPermit } = current;
    if (JSON.stringify(withoutPermit) !== JSON.stringify(job)) fail('FACE_EXECUTION_CHANGED');
    const verify = async () => {
      const result = await verifyExecution(current);
      if (!result?.job || JSON.stringify(result.job) !== JSON.stringify(current)) fail('FACE_EXECUTION_CHANGED');
      buildEnrollmentInput(current, local, now());
    };
    await verify();
    const input = buildEnrollmentInput(current, local, now());
    // Existing adapter handles JPEG limits, TLS pin, all-day plan proof and
    // verification; there is no alternate provider implementation in this bridge.
    return runner(input, { photoBuffer: photoBytes, createService: () => new FaceEnrollmentService({
      providerFactory: config => {
        const client = new HikvisionClient({ ...config, beforeHttpSend: verify });
        const remainingTimeMs = () => Math.min(current.claimExpiresAt, current.expiresAt, current.grant.validTo) - now();
        return new HikvisionFaceProvider(guardDeviceClient(client, verify, remainingTimeMs),
          { planTemplateNo: config.planTemplateNo, devIndex: config.devIndex });
      },
    }) });
  } });
}

const consumedCleanups = new Set();

/**
 * Build the generation-specific deletion identifier from a cleanup record. The
 * employeeNo/FDID/faceLibType come from the OLD task's cleanup snapshot, never
 * from the current device/binding; deletion of an old generation must not alias
 * the newly enrolled generation. Missing identifiers fail closed rather than
 * being inferred from the live device.
 */
export function buildCleanupPerson(cleanup) {
  if (!cleanup || typeof cleanup.cleanupId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(cleanup.cleanupId)) fail('FACE_CLEANUP_CONFIGURATION');
  if (typeof cleanup.employeeNo !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(cleanup.employeeNo)) fail('FACE_CLEANUP_IDENTIFIER_MISSING');
  const snapshot = cleanup.deviceSnapshot;
  if (!snapshot || typeof snapshot.FDID !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(snapshot.FDID)
    || typeof snapshot.faceLibType !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(snapshot.faceLibType)) fail('FACE_CLEANUP_IDENTIFIER_MISSING');
  return { employeeNo: cleanup.employeeNo, FDID: snapshot.FDID, faceLibType: snapshot.faceLibType };
}

/**
 * One-shot device-deletion helper. No CLI, polling, credential loading,
 * downloading or automatic execution is provided. The caller supplies the
 * server-backed one-shot `consumeCleanup` and a `verifyExecution` that re-checks
 * the cleanup facts immediately before the sole device DELETE, plus a provider
 * whose client is wrapped in guardDeviceClient (as in the enrollment bridge).
 * Returns the provider receipt; the caller reports it via reportCleanup, which
 * is the only place externalRemovalVerified may become true.
 */
export async function executeCleanupOnce({ cleanup, consumeCleanup, verifyExecution, provider, local, now = Date.now } = {}) {
  if (!cleanup || typeof consumeCleanup !== 'function' || typeof verifyExecution !== 'function'
    || !provider || typeof provider.deleteFace !== 'function'
    || !local || local.allowDeviceOperations !== true) fail('FACE_BRIDGE_CONFIGURATION');
  const person = buildCleanupPerson(cleanup);
  if (consumedCleanups.has(cleanup.cleanupId)) fail('FACE_CLEANUP_CONSUMED');
  // Local latch precedes await; the server consumeCleanup transaction protects
  // the same claim across restarts.
  consumedCleanups.add(cleanup.cleanupId);
  await consumeCleanup(cleanup);
  await verifyExecution(cleanup);
  return provider.deleteFace(person);
}
