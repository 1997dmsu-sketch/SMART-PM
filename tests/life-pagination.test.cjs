'use strict';

// 合成离线测试：life 列表分页、计数、去重与切筛选/返回后的旧回调保护。
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const runtime = require('../miniprogram/config/runtime');

let api;
beforeEach(() => {
  runtime.mode = 'demo';
  runtime.cloudEnv = '';
  runtime.allowDeviceOperations = false;
  delete runtime.testPropertyPreset;
  delete require.cache[require.resolve('../miniprogram/services/api')];
  api = require('../miniprogram/services/api');
  global.wx = {
    getStorageSync: () => null,
    setStorageSync: () => {},
    showToast: () => {},
    showModal: () => {},
    switchTab: () => {},
    navigateTo: () => {},
    stopPullDownRefresh() {},
    cloud: { callFunction: async () => { throw new Error('UNEXPECTED_CLOUD'); } },
  };
});

function page(name) {
  const file = path.resolve(__dirname, '../miniprogram/pages', name, 'index.js');
  let definition;
  vm.runInNewContext(fs.readFileSync(file, 'utf8'), {
    require: createRequire(file),
    Page: (d) => { definition = d; },
    wx: global.wx,
    getApp: () => ({ globalData: { statusBarHeight: 24 } }),
    getCurrentPages: () => [{}],
    console, Date, setTimeout, clearTimeout,
  });
  const p = {
    ...definition,
    data: structuredClone(definition.data),
    setData(values) {
      for (const [key, value] of Object.entries(values)) {
        const keys = key.split('.');
        let o = this.data;
        for (const k of keys.slice(0, -1)) o = o[k];
        o[keys.at(-1)] = value;
      }
    },
  };
  return p;
}

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

function syntheticList(total, pageSize) {
  const rows = Array.from({ length: total }, (_, i) => ({
    _id: `h-${i + 1}`,
    title: `房源${i + 1}`,
    price: 1000 + i,
    community: '栖山苑',
    floor: 8,
    availableForRent: true,
    status: '空房',
  }));
  return async (filters = {}) => {
    const page = filters.page || 1;
    const size = filters.pageSize || pageSize;
    return { houses: rows.slice((page - 1) * size, page * size), total, page, pageSize: size };
  };
}

test('life list paginates to reach all 150 rows with count and no duplicates', async () => {
  api.listHouses = syntheticList(150, 100);
  const life = page('life');
  await life.loadHouses();
  assert.equal(life.data.error, '');
  assert.equal(life.data.total, 150);
  assert.equal(life.houses.length, 100);
  assert.equal(life.data.hasMore, true);
  await life.loadMore();
  assert.equal(life.houses.length, 150, '后 50 条必须可达');
  assert.equal(life.data.hasMore, false);
  assert.equal(life.data.total, 150);
  assert.equal(new Set(life.houses.map((h) => h.id)).size, 150, '无重复卡片');
});

test('life loadMore dedups rows that overlap the previous page', async () => {
  const rows = Array.from({ length: 101 }, (_, i) => ({ _id: `h-${i + 1}` }));
  api.listHouses = async (filters = {}) => {
    const page = filters.page || 1;
    if (page === 1) return { houses: rows.slice(0, 100), total: 101, page: 1 };
    return { houses: rows.slice(99, 101), total: 101, page: 2 };
  };
  const life = page('life');
  await life.loadHouses();
  assert.equal(life.houses.length, 100);
  await life.loadMore();
  assert.equal(life.houses.length, 101, '重叠行按 id 去重后不重复');
  assert.equal(life.data.hasMore, false);
});

test('stale loadMore callback is dropped after a filter switch', async () => {
  const pageTwo = deferred();
  api.listHouses = (filters = {}) => {
    if ((filters.page || 1) === 2) return pageTwo.promise;
    return Promise.resolve({ houses: [{ _id: 'a' }], total: 3, page: filters.page || 1 });
  };
  const life = page('life');
  await life.loadHouses();
  assert.equal(life.data.hasMore, true);
  const pending = life.loadMore();
  // 切筛选触发 loadHouses，requestId 前进，旧分页结果作废。
  life.data.filters = { community: '新小区', price: 'all', roomType: '', rentType: 'all' };
  await life.loadHouses();
  pageTwo.resolve({ houses: [{ _id: 'stale' }], total: 3, page: 2 });
  await pending;
  assert.ok(!life.houses.some((h) => h.id === 'stale'), '过期分页结果不得进入列表');
});

test('loadMore is a no-op when no more pages remain', async () => {
  api.listHouses = syntheticList(3, 100);
  const life = page('life');
  await life.loadHouses();
  assert.equal(life.data.hasMore, false);
  await life.loadMore();
  assert.equal(life.houses.length, 3);
});

test('loadMore terminates when a page returns no new rows despite unchanged total', async () => {
  let page2calls = 0;
  api.listHouses = async (filters = {}) => {
    const page = filters.page || 1;
    if (page === 1) return { houses: Array.from({ length: 100 }, (_, i) => ({ _id: `h-${i + 1}` })), total: 150, page: 1 };
    page2calls += 1;
    return { houses: [], total: 150, page: 2 };
  };
  const life = page('life');
  await life.loadHouses();
  assert.equal(life.data.hasMore, true);
  await life.loadMore();
  assert.equal(life.data.hasMore, false, '空页/无新增必须终止，避免无限加载');
  assert.equal(page2calls, 1);
});

test('loadMore dedups duplicate rows within a single page', async () => {
  api.listHouses = async (filters = {}) => {
    const page = filters.page || 1;
    if (page === 1) return { houses: [{ _id: 'a' }, { _id: 'b' }], total: 4, page: 1 };
    return { houses: [{ _id: 'c' }, { _id: 'c' }, { _id: 'd' }], total: 4, page: 2 };
  };
  const life = page('life');
  await life.loadHouses();
  await life.loadMore();
  assert.deepEqual(life.houses.map((h) => h.id).sort(), ['a', 'b', 'c', 'd']);
});

test('loadMore failure keeps the loaded list and allows retry', async () => {
  let fail = true;
  api.listHouses = async (filters = {}) => {
    const page = filters.page || 1;
    if (page === 1) return { houses: [{ _id: 'a' }], total: 2, page: 1 };
    if (fail) throw new Error('synthetic load-more failure');
    return { houses: [{ _id: 'b' }], total: 2, page: 2 };
  };
  const life = page('life');
  await life.loadHouses();
  await life.loadMore();
  assert.equal(life.data.loadMoreError, true);
  assert.equal(life.data.error, '', '加载更多失败不得覆盖为整页错误');
  assert.equal(life.houses.length, 1, '已加载列表保留');
  fail = false;
  await life.loadMore();
  assert.equal(life.houses.length, 2);
  assert.equal(life.data.hasMore, false);
  assert.equal(life.data.loadMoreError, false);
});

test('keyword matching only a later page still allows loading more', async () => {
  api.listHouses = syntheticList(150, 100);
  const life = page('life');
  await life.loadHouses();
  life.onSearch({ detail: { value: '房源150' } });
  assert.equal(life.data.empty, true, '当前页无命中');
  assert.equal(life.data.hasMore, true, '仍有后页可加载');
  await life.loadMore();
  assert.equal(life.data.empty, false, '加载后页后命中');
});
