'use strict';
// No SDK is imported here. Transactions expose point operations only.
const clone = value => value === undefined ? undefined : structuredClone(value);
function compareSlots(a, b) {
  const byStart = Number(a.startAt) - Number(b.startAt);
  if (byStart) return byStart;
  const left = String(a._id);
  const right = String(b._id);
  return left < right ? -1 : (left > right ? 1 : 0);
}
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
      let query = db.collection(collection);
      if (filter && Object.keys(filter).length) query = query.where(filter);
      const result = await query.limit(limit).get();
      if (!result || !Array.isArray(result.data)) throw Error('DATABASE_RESULT_INVALID');
      return result.data;
    },
    // Enabled, not-yet-ended slots ordered by start time. Filtering and ordering
    // happen in the database query, before the per-read limit: historical
    // expired/disabled rows can never crowd out future availability. Cloud reads
    // are capped at 100 rows, so paging walks the ordered result up to `limit`.
    async findSlots(collection, houseId, now, limit = 200) {
      const command = db.command;
      if (!command || typeof command.gt !== 'function') throw Error('DATABASE_COMMAND_UNAVAILABLE');
      if (!Number.isSafeInteger(limit) || limit < 1) throw Error('DATABASE_QUERY_INVALID');
      const rows = [];
      while (rows.length < limit) {
        const take = Math.min(100, limit - rows.length);
        const result = await db.collection(collection)
          .where({ houseId, enabled: true, endAt: command.gt(now) })
          .orderBy('startAt', 'asc').orderBy('_id', 'asc')
          .skip(rows.length).limit(take).get();
        if (!result || !Array.isArray(result.data)) throw Error('DATABASE_RESULT_INVALID');
        rows.push(...result.data);
        if (result.data.length < take) break;
      }
      return rows.slice(0, limit).sort(compareSlots);
    },
    async transaction(work) { return db.runTransaction(tx => work(points(tx))); },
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
      const rows = [...(state.get(collection)?.values() || [])];
      const match = row => !filter || Object.entries(filter).every(([key, value]) => row[key] === value);
      return rows.filter(match).slice(0, limit).map(clone);
    },
    async findSlots(collection, houseId, now, limit = 200) {
      const rows = [...(state.get(collection)?.values() || [])];
      return rows.filter(row => row && row.houseId === houseId && row.enabled === true
        && typeof row.endAt === 'number' && Number.isFinite(row.endAt) && row.endAt > now)
        .sort(compareSlots).slice(0, limit).map(clone);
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
