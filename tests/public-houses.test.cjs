const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

function harness(rows) {
  const command = {
    neq: expected => value => value !== expected,
    in: choices => value => choices.includes(value),
    eq: expected => value => value === expected,
    exists: expected => ({
      or: alternative => value => (value !== undefined) === expected || alternative(value),
    }),
    and: groups => row => groups.every(group => Object.entries(group).every(([field, rule]) =>
      typeof rule === 'function' ? rule(row[field]) : row[field] === rule)),
  };
  const db = {
    command,
    collection(name) {
      assert.equal(name, 'houses');
      let matches = rows;
      let offset = 0;
      let limit = 20;
      return {
        where(predicate) { matches = rows.filter(predicate); return this; },
        orderBy(field, direction) {
          assert.equal(field, '_id');
          assert.equal(direction, 'asc');
          matches.sort((a, b) => a._id.localeCompare(b._id));
          return this;
        },
        skip(n) { offset = n; return this; },
        limit(n) { limit = n; return this; },
        async count() { return { total: matches.length }; },
        async get() { return { data: matches.slice(offset, offset + limit) }; },
      };
    },
  };
  const cloud = { init() {}, database: () => db };
  const listingScope = require('../cloudfunctions/getHouses/listing-scope.js');
  const exports = {};
  vm.runInNewContext(fs.readFileSync(require.resolve('../cloudfunctions/getHouses/index.js'), 'utf8'),
    {
      exports,
      require: (id) => {
        if (id === 'wx-server-sdk') return cloud;
        if (id === './listing-scope') return listingScope;
        throw new Error(`unexpected require in getHouses: ${id}`);
      },
      console,
    });
  return exports.main;
}

const base = { community: '栖山苑', floor: 8, availableForRent: true, status: '在租' };
const hidden = [
  { _id: 'public' }, { _id: 'common', isPublic: true }, { _id: 'offline', status: '已租' },
  { _id: 'repair', status: '维修' }, { _id: 'occupied', status: '占用' }, { _id: 'temporary', status: '暂用' },
  { _id: 'private', listingPublished: false }, { _id: 'preset', isTestPreset: true },
  { _id: 'other', community: '其他' }, { _id: 'floor', floor: 9 }, { _id: 'blocked', availableForRent: false },
];
const rows = [...hidden, { _id: 'normal', id: 'stale', status: '空房', floor: '8楼', isPublic: false },
  { _id: 'legacy' }].map(row => ({ ...base, ...row }));
const run = harness(rows);

test('visibility filters apply before count and pagination', async () => {
  const first = await run({ pageSize: 1 });
  assert.equal(first.data.total, 2);
  assert.equal(first.data.houses[0]._id, 'legacy');
  assert.equal(first.data.totalPages, 2);
  assert.equal((await run({ pageSize: 1, page: 2 })).data.houses[0]._id, 'normal');
});

test('old and scoped routes reject hidden and unknown IDs without fallback', async () => {
  for (const listingScope of [undefined, 'qsy-floor8']) {
    for (const id of [...hidden.map(row => row._id), 'missing', '', null, {}]) {
      const response = await run({ listingScope, id, pageSize: 1 });
      assert.equal(response.data.total, 0, String(id));
      assert.equal(response.data.houses.length, 0);
    }
  }
});

test('exact ID replaces stale alias and status follows client version without mutating storage', async () => {
  for (const id of ['normal', 'legacy']) {
    for (const houseStatusVersion of [undefined, 2]) {
      const { data } = await run({ id, houseStatusVersion, pageSize: 1 });
      assert.equal(data.total, 1);
      assert.equal(data.houses[0]._id, id);
      assert.equal(data.houses[0].id, id);
      assert.equal(data.houses[0].status, houseStatusVersion === 2 ? '空房' : '在租');
    }
  }
  assert.equal(rows.find(row => row._id === 'normal').status, '空房');
});

test('invalid scope and pagination cannot broaden the query', async () => {
  assert.equal((await run({ listingScope: 'unknown' })).data.total, 0);
  assert.equal((await run({ page: 0 })).code, 400);
  assert.equal((await run({ pageSize: 101 })).code, 400);
});
