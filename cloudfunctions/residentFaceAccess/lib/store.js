'use strict';
// No SDK is imported here. Transactions expose point operations only, matching
// the existing CloudBase transaction contract rather than emulating a serial DB.
const clone = value => value === undefined ? undefined : structuredClone(value);
function missing(error) {
  if (!error) return false;
  const code = error.code || error.errCode;
  if (['NOT_FOUND', 'DOCUMENT_NOT_EXISTS', 'DATABASE_DOCUMENT_NOT_EXIST', 'DOCUMENT_NOT_FOUND'].includes(code)) return true;
  const message = typeof error.message === 'string' ? error.message : '';
  return /does not exist|document not exist|not found/i.test(message);
}
function createCloudStore(db) {
  if (!db || typeof db.collection !== 'function' || typeof db.runTransaction !== 'function') throw Error('TRANSACTION_UNAVAILABLE');
  function points(context) {
    return {
      async get(collection, documentId) {
        try { const value = await context.collection(collection).doc(documentId).get(); return value && value.data ? value.data : null; }
        catch (error) { if (missing(error)) return null; throw error; }
      },
      async put(collection, documentId, value) {
        const { _id, ...fields } = value;
        await context.collection(collection).doc(documentId).set({ data: fields });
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
        return work(points(tx));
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
