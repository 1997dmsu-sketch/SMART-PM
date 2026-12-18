const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

function rental(api) {
  let page;
  const dependencies = {
    '../../services/api': api,
    '../../utils/require-login': { hasLogin: async () => false },
    '../../utils/layout': { getNavigationLayout: () => ({ statusBarHeight: 20, navHeight: 44, navSideWidth: 104 }) },
  };
  vm.runInNewContext(fs.readFileSync(require.resolve('../miniprogram/pages/rental/index.js'), 'utf8'), {
    require: id => dependencies[id],
    Page(config) { page = config; },
  });
  page.houseId = 'sample';
  page.setData = patch => Object.assign(page.data, patch);
  return page;
}

const room = { id: 'sample', images: ['/one.jpg', '/two.jpg'] };

test('return revalidates the same ID, keeps gallery order and clears a delisted room', async () => {
  let visible = true;
  const page = rental({
    getHouse: async id => visible && id === room.id ? room : null,
    listHouses: async () => ({ houses: [{ id: 'other' }] }),
  });
  await page.load();
  page.imageChanged({ detail: { current: 1 } });
  page.onHide();
  await page.onShow();
  assert.deepEqual(Array.from(page.data.galleryImages), room.images);
  assert.equal(page.data.imageIndex, 1);
  visible = false;
  page.onHide();
  assert.equal(page.data.house, null);
  await page.onShow();
  assert.equal(page.data.house, null);
  assert.equal(page.data.recommendations.length, 0);
  assert.equal(page.data.galleryImages.length, 0);
});

test('late detail or recommendation cannot restore a hidden room after return', async () => {
  for (const stage of ['detail', 'recommendation']) {
    const pending = deferred();
    const started = deferred();
    const api = {
      getHouse: async () => stage === 'detail' ? pending.promise : room,
      listHouses: async () => { started.resolve(); return pending.promise; },
    };
    const page = rental(api);
    const first = page.load();
    if (stage === 'recommendation') await started.promise;
    page.onHide();
    api.getHouse = async () => null;
    await page.onShow();
    pending.resolve(stage === 'detail' ? room : { houses: [room] });
    await first;
    assert.equal(page.data.house, null);
    assert.equal(page.data.recommendations.length, 0);
  }
});
