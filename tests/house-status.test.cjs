const { test } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');

const listing = require('../cloudfunctions/getHouses/listing-scope.js');
const { migrateHouse, migrateHouses, versionOf } = require('../tools/house-status-migrate/migrate.cjs');

// ---- listing-scope 状态口径 ----

test('four canonical statuses and legacy mapping are the single source of truth', () => {
  assert.deepEqual(listing.CANONICAL_STATUSES, ['空房', '已租', '维修', '暂用']);
  assert.equal(listing.normalizeStatus('空房'), '空房');
  assert.equal(listing.normalizeStatus('已租'), '已租');
  assert.equal(listing.normalizeStatus('维修'), '维修');
  assert.equal(listing.normalizeStatus('暂用'), '暂用');
  assert.equal(listing.normalizeStatus('在租'), '空房');
  assert.equal(listing.normalizeStatus('占用'), '暂用');
});

test('unrecognized statuses stay conservative and never guessed', () => {
  for (const value of [undefined, null, '', '待售', '已售', 42, {}, '下架']) {
    assert.equal(listing.normalizeStatus(value), null, String(value));
  }
});

test('rentable statuses keep legacy 在租 and publish state is orthogonal', () => {
  assert.deepEqual(listing.rentableStatuses(), ['空房', '在租']);
  assert.equal(listing.isRentable('空房'), true);
  assert.equal(listing.isRentable('在租'), true);
  assert.equal(listing.isRentable('已租'), false);
  assert.equal(listing.isRentable('维修'), false);
  assert.equal(listing.isRentable('暂用'), false);
  assert.equal(listing.isPublishedForRent({ status: '空房' }), false, 'availableForRent 缺失不视为已上架');
  assert.equal(listing.isPublishedForRent({ status: '空房', availableForRent: true }), true);
  assert.equal(listing.isPublishedForRent({ status: '空房', availableForRent: true, listingPublished: false }), false);
  assert.equal(listing.isPublishedForRent({ status: '已租', availableForRent: true }), false);
});

test('publish eligibility aligns with getHouses visibility and protects hidden rooms', () => {
  const base = { status: '空房', availableForRent: true };
  assert.equal(listing.isPublishable(base), true);
  assert.equal(listing.isPublishable({ ...base, status: '已租' }), false);
  assert.equal(listing.isPublishable({ ...base, status: '维修' }), false);
  assert.equal(listing.isPublishable({ ...base, status: '暂用' }), false);
  assert.equal(listing.isPublishable({ ...base, status: '占用' }), false);
  assert.equal(listing.isPublishable({ ...base, availableForRent: false }), false);
  assert.equal(listing.isPublishable({ ...base, availableForRent: undefined }), false);
  assert.equal(listing.isPublishable({ ...base, isPublic: true }), false);
  assert.equal(listing.isPublishable({ ...base, isTestPreset: true }), false);
  // 严格布尔：null/字符串/数字等脏值一律不具备资格
  assert.equal(listing.isPublishable({ ...base, isPublic: null }), false);
  assert.equal(listing.isPublishable({ ...base, isPublic: 'yes' }), false);
  assert.equal(listing.isPublishable({ ...base, isPublic: 1 }), false);
  assert.equal(listing.isPublishable({ ...base, isTestPreset: null }), false);
  assert.equal(listing.isPublishable({ ...base, isTestPreset: 'true' }), false);
});

test('published-for-rent count matches getHouses strict boolean semantics', () => {
  const ok = { status: '空房', availableForRent: true };
  // availableForRent 严格 === true
  assert.equal(listing.isPublishedForRent(ok), true);
  assert.equal(listing.isPublishedForRent({ ...ok, availableForRent: undefined }), false);
  assert.equal(listing.isPublishedForRent({ ...ok, availableForRent: 1 }), false);
  // isPublic / isTestPreset 缺失或严格 false 才可见
  assert.equal(listing.isPublishedForRent({ ...ok, isPublic: false }), true);
  assert.equal(listing.isPublishedForRent({ ...ok, isPublic: true }), false);
  assert.equal(listing.isPublishedForRent({ ...ok, isPublic: null }), false);
  assert.equal(listing.isPublishedForRent({ ...ok, isTestPreset: false }), true);
  assert.equal(listing.isPublishedForRent({ ...ok, isTestPreset: true }), false);
  assert.equal(listing.isPublishedForRent({ ...ok, isTestPreset: 'yes' }), false);
  // listingPublished 缺失或严格 true 才视为已上架
  assert.equal(listing.isPublishedForRent({ ...ok, listingPublished: true }), true);
  assert.equal(listing.isPublishedForRent({ ...ok, listingPublished: false }), false);
  assert.equal(listing.isPublishedForRent({ ...ok, listingPublished: null }), false);
  assert.equal(listing.isPublishedForRent({ ...ok, listingPublished: 1 }), false);
});

test('resolveListingPublished never preserves an illegal merge and never returns undefined', () => {
  const publishable = { status: '空房', availableForRent: true };
  // 未提交发布位：旧已租/待核转空房 不得保留可见位
  const rentedOld = { status: '已租', availableForRent: false, listingPublished: true };
  const vacantMerged = { status: '空房', availableForRent: true, listingPublished: true };
  assert.equal(listing.resolveListingPublished(undefined, rentedOld, vacantMerged), false);
  const pendingOld = { status: '下架', listingPublished: true };
  assert.equal(listing.resolveListingPublished(undefined, pendingOld, vacantMerged), false);
  // 未提交发布位：旧发布位为 true 且旧/合并均具备资格时才保留
  assert.equal(listing.resolveListingPublished(undefined, { ...publishable, listingPublished: true }, { ...publishable, listingPublished: true }), true);
  // 未提交发布位：旧发布位缺失时返回 false，绝不返回 undefined
  assert.equal(listing.resolveListingPublished(undefined, publishable, publishable), false);
  // 新建：一律下架
  assert.equal(listing.resolveListingPublished(undefined, null, {}), false);
  // 显式上架：旧记录不具备资格则下架
  assert.equal(listing.resolveListingPublished(true, rentedOld, vacantMerged), false);
});

// ---- getHouses 四状态可见性 ----

function harness(rows) {
  const command = {
    neq: (expected) => (value) => value !== expected,
    in: (choices) => (value) => choices.includes(value),
    eq: (expected) => (value) => value === expected,
    exists: (expected) => ({
      or: (alternative) => (value) => (value !== undefined) === expected || alternative(value),
    }),
    and: (groups) => (row) => groups.every((group) => Object.entries(group).every(([field, rule]) =>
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
        orderBy(field, direction) { assert.equal(field, '_id'); assert.equal(direction, 'asc'); matches.sort((a, b) => a._id.localeCompare(b._id)); return this; },
        skip(n) { offset = n; return this; },
        limit(n) { limit = n; return this; },
        async count() { return { total: matches.length }; },
        async get() { return { data: matches.slice(offset, offset + limit) }; },
      };
    },
  };
  const cloud = { init() {}, database: () => db };
  const exports = {};
  vm.runInNewContext(fs.readFileSync(require.resolve('../cloudfunctions/getHouses/index.js'), 'utf8'),
    {
      exports,
      require: (id) => {
        if (id === 'wx-server-sdk') return cloud;
        if (id === './listing-scope') return listing;
        throw new Error(`unexpected require: ${id}`);
      },
      console,
    });
  return exports.main;
}

test('getHouses exposes only rentable (空房 + legacy 在租) houses and protects the other four states', async () => {
  const base = { community: '栖山苑', floor: 8, availableForRent: true };
  const rows = [
    { _id: 'vacant', status: '空房' },
    { _id: 'legacy-rent', status: '在租' },
    { _id: 'rented', status: '已租' },
    { _id: 'repair', status: '维修' },
    { _id: 'occupied', status: '占用' },
    { _id: 'temporary', status: '暂用' },
    { _id: 'delisted', status: '空房', listingPublished: false },
    { _id: 'public', status: '空房', isPublic: true },
    { _id: 'preset', status: '空房', isTestPreset: true },
  ].map((row) => ({ ...base, ...row }));
  const run = harness(rows);
  const { data } = await run({ pageSize: 50 });
  assert.deepEqual(data.houses.map((h) => h._id).sort(), ['legacy-rent', 'vacant']);
  assert.equal(data.total, 2);
});

test('getHouses returns client-versioned status without mutating stored rows', async () => {
  const rows = [{ _id: 'v', community: '栖山苑', floor: 8, availableForRent: true, status: '在租' }];
  const run = harness(rows);
  assert.equal((await run({ id: 'v', houseStatusVersion: 2, pageSize: 1 })).data.houses[0].status, '空房');
  assert.equal((await run({ id: 'v', pageSize: 1 })).data.houses[0].status, '在租');
  assert.equal(rows[0].status, '在租');
});

// ---- dry-run 迁移 ----

test('migration maps legacy statuses and treats 下架 as publish state, never deletion', () => {
  const result = migrateHouses([
    { _id: 'a', status: '在租', listingPublished: true },
    { _id: 'b', status: '占用' },
    { _id: 'c', status: '下架' },
    { _id: 'd', status: '已租' },
    { _id: 'e', status: '维修' },
  ]);
  assert.equal(result.changed, 3);
  assert.equal(result.needsReview, 1);
  const a = result.items.find((i) => i.before._id === 'a');
  assert.equal(a.after.status, '空房');
  assert.equal(a.after.listingPublished, true);
  const b = result.items.find((i) => i.before._id === 'b');
  assert.equal(b.after.status, '暂用');
  const c = result.items.find((i) => i.before._id === 'c');
  assert.equal(c.after.listingPublished, false);
  assert.ok(c.needsReview);
  // 绝不删除：after 仍保留整条记录。
  assert.equal(c.after._id, 'c');
});

test('migration is idempotent and leaves unrecognized rows untouched', () => {
  const rows = [
    { _id: 'a', status: '在租' },
    { _id: 'c', status: '下架' },
    { _id: 'u', status: '待售' },
    { _id: 'm', status: undefined },
  ];
  const first = migrateHouses(rows);
  const second = migrateHouses(first.items.map((i) => i.after));
  assert.equal(second.changed, 0, 'already-migrated rows must not change again');
  const u = first.items.find((i) => i.before._id === 'u');
  assert.equal(u.after.status, '待售');
  assert.equal(u.changes.length, 0);
  assert.ok(u.needsReview);
});

test('migration never mutates its input and never writes', () => {
  const input = [{ _id: 'a', status: '在租' }];
  migrateHouses(input);
  assert.equal(input[0].status, '在租');
  // migrateHouse 是纯函数：多次调用输出一致。
  assert.deepEqual(migrateHouse({ _id: 'x', status: '在租' }), migrateHouse({ _id: 'x', status: '在租' }));
});

test('migration preserves version conflict info for optimistic locking', () => {
  const row = { _id: 'v', status: '在租', revision: 7, updatedAt: 1700000000000 };
  const result = migrateHouse(row);
  assert.equal(result.before.revision, 7);
  assert.equal(result.after.revision, 7);
  assert.equal(result.after.updatedAt, 1700000000000);
  assert.equal(versionOf(row), 7);
  assert.equal(versionOf({ _id: 'u', updatedAt: 99 }), 99);
  assert.equal(versionOf({ _id: 'n' }), null);
});
