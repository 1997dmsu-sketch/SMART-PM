import { types } from 'node:util';
import { EXPECTED_TARGET, RECONCILIATION_COLLECTIONS as C, activeMarkerId, auditedReleaseIds } from './reconciliation.mjs';

// The caller supplies an already authenticated native CloudBase database and
// independently measures quiescence. This file never loads an SDK or identity.
const errors = new WeakSet();
function fail(code) { const error = Object.assign(new Error(code), { code }); errors.add(error); throw error; }
function record(value, code) {
  if (!value || types.isProxy(value) || Object.getPrototypeOf(value) !== Object.prototype
    || Object.getOwnPropertySymbols(value).length) fail(code);
  if (Object.values(Object.getOwnPropertyDescriptors(value)).some(d => !Object.hasOwn(d, 'value'))) fail(code);
  return value;
}
function copy(value, seen = new Set(), depth = 0, budget = { nodes: 0 }) {
  if (++budget.nodes > 5000 || depth > 24) fail('CLOUDBASE_DOCUMENT_INVALID');
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (types.isProxy(value) || seen.has(value)) fail('CLOUDBASE_DOCUMENT_INVALID');
  const array = Array.isArray(value);
  if (array) {
    if (Object.getPrototypeOf(value) !== Array.prototype || Object.getOwnPropertySymbols(value).length
      || value.length > 5000 || Object.keys(value).length !== value.length
      || Object.keys(value).some((key, index) => key !== String(index))
      || Object.values(Object.getOwnPropertyDescriptors(value)).some(d => !Object.hasOwn(d, 'value'))) fail('CLOUDBASE_DOCUMENT_INVALID');
  } else record(value, 'CLOUDBASE_DOCUMENT_INVALID');
  seen.add(value);
  const result = array ? Array.prototype.map.call(value, v => copy(v, seen, depth + 1, budget))
    : Object.fromEntries(Object.keys(value).map(key => [key, copy(value[key], seen, depth + 1, budget)]));
  seen.delete(value); return result;
}
function isDocumentMissing(error) {
  if (!error || (typeof error !== 'object' && typeof error !== 'function') || types.isProxy(error)) return false;
  const codes = ['code', 'errCode'].map(key => Object.getOwnPropertyDescriptor(error, key))
    .filter(Boolean);
  const known = new Set(['DOCUMENT_NOT_EXISTS', 'DATABASE_DOCUMENT_NOT_EXIST', 'DOCUMENT_NOT_FOUND']);
  return codes.length > 0 && codes.every(d => Object.hasOwn(d, 'value') && known.has(d.value));
}
function writeAcknowledgement(value, id, deletion = false) {
  const allowed = deletion ? ['deleted', 'requestId'] : ['updated', 'upserted', 'requestId'];
  const raw = record(value, 'CLOUDBASE_WRITE_ACK_INVALID');
  if (Object.getOwnPropertyNames(raw).some(key => !allowed.includes(key))) fail('CLOUDBASE_WRITE_ACK_INVALID');
  const acknowledgement = copy(raw);
  if (Object.keys(acknowledgement).some(key => !allowed.includes(key))
    || typeof acknowledgement.requestId !== 'string' || !acknowledgement.requestId.trim()
    || acknowledgement.requestId.length > 512 || /[\x00-\x1f\x7f]/.test(acknowledgement.requestId)) fail('CLOUDBASE_WRITE_ACK_INVALID');
  if (deletion) {
    if (acknowledgement.deleted !== 1) fail('CLOUDBASE_DELETE_NOT_CONFIRMED');
  } else {
    if (acknowledgement.updated !== 0 || !Array.isArray(acknowledgement.upserted) || acknowledgement.upserted.length !== 1
      || Object.keys(record(acknowledgement.upserted[0], 'CLOUDBASE_WRITE_ACK_INVALID')).length !== 1
      || acknowledgement.upserted[0]._id !== id) fail('CLOUDBASE_CREATE_NOT_CONFIRMED');
  }
}

export function createCloudBaseReconciliationStore({ db, expectedDeviceDocId, assertQuiescent } = {}) {
  if (!db || typeof db.runTransaction !== 'function') fail('NATIVE_TRANSACTION_REQUIRED');
  if (typeof expectedDeviceDocId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(expectedDeviceDocId)) fail('EXPECTED_DEVICE_DOCUMENT_REQUIRED');
  if (typeof assertQuiescent !== 'function') fail('QUIESCENCE_ASSERTION_REQUIRED');
  const ids = auditedReleaseIds(EXPECTED_TARGET.commandId, 4, 3);
  const markerId = activeMarkerId(EXPECTED_TARGET.deviceId);
  const key = (collection, id) => `${collection}\0${id}`;
  const readable = new Set([
    key(C.commands, EXPECTED_TARGET.commandId), key(C.commands, markerId), key(C.devices, expectedDeviceDocId),
    key(C.reconciliations, ids.reconciliationId), key(C.releases, ids.releaseId),
  ]);
  const creatable = new Set([key(C.reconciliations, ids.reconciliationId), key(C.releases, ids.releaseId)]);
  // Fixed physical placement inside the existing protected command collection.
  // No caller-provided collection mapping or collection/ACL creation exists.
  const physicalCollection = collection => collection === C.reconciliations || collection === C.releases ? C.commands : collection;
  const scope = Object.freeze({ instanceId: 'ins-hnngzebq', service: 'smart-pm-door-worker.service',
    deviceId: EXPECTED_TARGET.deviceId, relayKey: EXPECTED_TARGET.relayKey });
  const nativeTransaction = db.runTransaction.bind(db);
  return Object.freeze({
    async transaction(work) {
      if (typeof work !== 'function') fail('TRANSACTION_CALLBACK_REQUIRED');
      try {
        return await nativeTransaction(async native => {
          if (!native || typeof native.collection !== 'function') fail('NATIVE_TRANSACTION_POINTS_REQUIRED');
          let pointsOpen = true; let writesStarted = false; let fault = null; let pending = 0;
          const cache = new Map(); const created = new Set(); let removed = false;
          const abort = code => { if (!fault) { try { fail(code); } catch (error) { fault = error; } } throw fault; };
          const healthy = () => { if (fault) throw fault; };
          const pointsHealthy = () => { if (!pointsOpen) abort('TRANSACTION_CLOSED'); healthy(); };
          const integrity = () => {
            healthy(); if (pending !== 0) abort('TRANSACTION_OPERATION_NOT_AWAITED');
            if (writesStarted && (created.size !== 2 || !removed)) abort('INCOMPLETE_RELEASE_TRANSACTION');
          };
          const point = (collection, id) => {
            if (typeof collection !== 'string' || typeof id !== 'string' || !readable.has(key(collection, id))) abort('TRANSACTION_SCOPE_DENIED');
            const collectionRef = native.collection(physicalCollection(collection));
            if (!collectionRef || typeof collectionRef.doc !== 'function') abort('NATIVE_TRANSACTION_POINTS_REQUIRED');
            const ref = collectionRef.doc(id);
            if (!ref || typeof ref !== 'object') abort('NATIVE_TRANSACTION_POINTS_REQUIRED');
            return ref;
          };
          const operation = async fn => {
            pointsHealthy(); pending++;
            try { const answer = await fn(); healthy(); return answer; }
            catch (error) {
              if (!fault) fault = errors.has(error) ? error : (() => { try { fail('CLOUDBASE_TRANSACTION_OPERATION_FAILED'); } catch (safe) { return safe; } })();
              throw fault;
            } finally { pending--; }
          };
          const quiescent = async phase => {
            healthy();
            try {
              if (await assertQuiescent(Object.freeze({ phase, scope })) !== true) abort('QUIESCENCE_NOT_CONFIRMED');
            } catch (error) {
              if (errors.has(error)) throw error;
              abort('QUIESCENCE_CHECK_FAILED');
            }
          };
          const points = Object.freeze({
            get: (collection, id) => operation(async () => {
              if (writesStarted) abort('TRANSACTION_READ_AFTER_WRITE');
              const ref = point(collection, id);
              if (typeof ref.get !== 'function') abort('NATIVE_TRANSACTION_POINTS_REQUIRED');
              if (cache.has(key(collection, id))) return copy(cache.get(key(collection, id)));
              let result;
              try { result = await ref.get(); }
              catch (error) {
                if (!isDocumentMissing(error)) abort('CLOUDBASE_DOCUMENT_READ_FAILED');
                cache.set(key(collection, id), null); return null;
              }
              record(result, 'CLOUDBASE_DOCUMENT_RESULT_INVALID');
              if (['code', 'errCode', 'errorCode', 'error'].some(key => Object.hasOwn(result, key))) abort('CLOUDBASE_DOCUMENT_RESULT_INVALID');
              if (!Object.hasOwn(result, 'data')) abort('CLOUDBASE_DOCUMENT_RESULT_INVALID');
              // Controlled native-SDK probe on this account (2026-12-14) saw
              // tx.doc.get() return data:null for an absent document. Ordinary
              // db.doc.get() returned arrays and is deliberately unsupported.
              if (result.data === null) { cache.set(key(collection, id), null); return null; }
              const document = record(result.data, 'CLOUDBASE_DOCUMENT_RESULT_INVALID');
              if (document._id !== id) abort('CLOUDBASE_DOCUMENT_ID_MISMATCH');
              const snapshot = copy(document); cache.set(key(collection, id), snapshot); return copy(snapshot);
            }),
            create: (collection, id, value) => operation(async () => {
              if (typeof collection !== 'string' || typeof id !== 'string') abort('TRANSACTION_CREATE_SCOPE_DENIED');
              const k = key(collection, id);
              if (!creatable.has(k)) abort('TRANSACTION_CREATE_SCOPE_DENIED');
              if (!cache.has(k)) abort('TRANSACTION_CREATE_NOT_READ');
              if (cache.get(k) !== null || created.has(k)) abort('TRANSACTION_CREATE_EXISTS');
              const document = copy(record(value, 'CLOUDBASE_DOCUMENT_INVALID'));
              if (document._id !== id) abort('CLOUDBASE_DOCUMENT_ID_MISMATCH');
              const kind = collection === C.reconciliations ? 'door-command-reconciliation' : 'door-command-active-release';
              if (document.schemaVersion !== 1 || document.kind !== kind || document.commandId !== EXPECTED_TARGET.commandId
                || document.deviceId !== EXPECTED_TARGET.deviceId) abort('TRANSACTION_AUDIT_DOCUMENT_INVALID');
              const { _id, ...data } = document;
              const ref = point(collection, id); if (typeof ref.set !== 'function') abort('NATIVE_TRANSACTION_POINTS_REQUIRED');
              // @cloudbase/node-sdk 3.18.7 native TransactionDocument.set(data)
              // serializes the argument directly, unlike wx-server-sdk.
              writesStarted = true; created.add(k);
              writeAcknowledgement(await ref.set(data), id);
            }),
            remove: (collection, id) => operation(async () => {
              if (collection !== C.commands || id !== markerId) abort('TRANSACTION_REMOVE_SCOPE_DENIED');
              const k = key(collection, id); const marker = cache.get(k);
              if (removed || !marker || marker._id !== markerId || marker.kind !== 'active'
                || marker.deviceId !== EXPECTED_TARGET.deviceId || marker.commandId !== EXPECTED_TARGET.commandId
                || Object.keys(marker).length !== 4) abort('TRANSACTION_REMOVE_NOT_CONFIRMED');
              if (created.size !== 2) abort('TRANSACTION_AUDITS_NOT_CREATED');
              const ref = point(collection, id); if (typeof ref.remove !== 'function') abort('NATIVE_TRANSACTION_POINTS_REQUIRED');
              writesStarted = true; removed = true;
              writeAcknowledgement(await ref.remove(), id, true);
            }),
          });
          try {
            await quiescent('BEFORE_TRANSACTION_WORK');
            let answer;
            try { answer = await work(points); } finally { pointsOpen = false; }
            integrity();
            await quiescent('BEFORE_TRANSACTION_COMMIT');
            // A late attempted point operation during quiescence poisons the
            // transaction even if its rejected Promise was caught elsewhere.
            integrity();
            return answer;
          } finally { pointsOpen = false; }
        });
      } catch (error) {
        if (errors.has(error)) throw error;
        fail('CLOUDBASE_NATIVE_TRANSACTION_FAILED');
      }
    },
  });
}
