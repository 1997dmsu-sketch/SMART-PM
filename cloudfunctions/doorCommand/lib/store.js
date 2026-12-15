'use strict';
// No SDK is imported here. Transactions expose point operations only, matching
// the existing CloudBase transaction contract rather than emulating a serial DB.
const clone = value => value === undefined ? undefined : structuredClone(value);
function missing(error, documentId) {
  if (!error) return false;
  const code = error.code || error.errCode;
  if (['DOCUMENT_NOT_EXISTS', 'DATABASE_DOCUMENT_NOT_EXIST', 'DOCUMENT_NOT_FOUND'].includes(code)) return true;
  // The bundled wx-server-sdk can wrap this precise missing-document message.
  // A collection, network or permission error must never masquerade as a free slot.
  const message = typeof error === 'string' ? error : error.message || error.errMsg;
  if (code === 'NOT_FOUND' && !message && !error.errMsg) return true;
  return typeof message === 'string' && message.endsWith('document with _id ' + documentId + ' does not exist');
}
function assertActiveId(documentId) {
  if (typeof documentId !== 'string' || !/^active_[a-f0-9]{64}$/.test(documentId)) throw Error('INVALID_ACTIVE_ID');
}
function createCloudStore(db) {
  if (!db || typeof db.collection !== 'function' || typeof db.runTransaction !== 'function') throw Error('TRANSACTION_UNAVAILABLE');
  function points(context, transaction = false) {
    return {
      async get(collection, documentId) {
        let value;
        try { value = await context.collection(collection).doc(documentId).get(); }
        catch (error) { if (missing(error, documentId)) return null; throw error; }
        if (!value || value.code || value.errCode || !Object.hasOwn(value, 'data')
          || (value.data !== null && (typeof value.data !== 'object' || Array.isArray(value.data)))) throw Error('DATABASE_RESULT_INVALID');
        return value.data;
      },
      ...(transaction ? { async removeActive(documentId) {
        assertActiveId(documentId);
        const result = await context.collection('door_commands').doc(documentId).remove();
        if (result?.stats?.removed !== 1 || result.code || result.errCode) throw Error('ACTIVE_RELEASE_UNCONFIRMED');
      } } : {}),
      async put(collection, documentId, value) {
        const { _id, ...fields } = value;
        const result = await context.collection(collection).doc(documentId).set({ data: fields });
        if (!result || result.code || result.errCode || result._id !== documentId) throw Error('DATABASE_WRITE_UNCONFIRMED');
      },
    };
  }
  return Object.freeze({
    ...points(db),
    async find(collection, filter, limit = 20) {
      // CloudBase rejects an empty where({}); an empty filter means all rows.
      let query = db.collection(collection);
      if (filter && Object.keys(filter).length) query = query.where(filter);
      const result = await query.limit(limit).get();
      if (!result || !Array.isArray(result.data)) throw Error('DATABASE_RESULT_INVALID');
      return result.data;
    },
    async transaction(work) {
      return db.runTransaction(tx => {
        if (!tx || typeof tx.collection !== 'function') throw Error('TRANSACTION_UNAVAILABLE');
        return work(points(tx, true));
      });
    },
  });
}

function createMemoryStore(seed = {}) {
  let state = new Map();
  for (const [collection, rows] of Object.entries(seed)) {
    state.set(collection, new Map(rows.map(row => [row._id, clone(row)])));
  }
  let queue = Promise.resolve();
  function points(target) {
    return {
      async removeActive(documentId) {
        assertActiveId(documentId);
        if (!target.get('door_commands')?.delete(documentId)) throw Error('ACTIVE_RELEASE_UNCONFIRMED');
      },
      async get(collection, documentId) { return clone(target.get(collection)?.get(documentId) || null); },
      async put(collection, documentId, value) {
        if (!target.has(collection)) target.set(collection, new Map());
        target.get(collection).set(documentId, clone({ ...value, _id: documentId }));
      },
    };
  }
  return {
    async get(...args) { return points(state).get(...args); },
    async put(...args) { return points(state).put(...args); },
    async find(collection, filter, limit = 20) {
      return [...(state.get(collection)?.values() || [])].filter(row => Object.entries(filter).every(([key, value]) => row[key] === value)).slice(0, limit).map(clone);
    },
    async transaction(work) {
      const result = queue.then(async () => {
        const draft = clone(state);
        const answer = await work(points(draft));
        state = draft;
        return answer;
      });
      queue = result.catch(() => {});
      return result;
    },
  };
}
module.exports = { createCloudStore, createMemoryStore };
