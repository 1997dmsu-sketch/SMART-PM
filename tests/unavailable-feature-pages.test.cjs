'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ROOT = path.resolve(__dirname, '..');

for (const name of ['checkin', 'face-enroll', 'resident-face', 'lock-password']) {
  test(name + ': disabled release feature is visible without login, reads, uploads or writes', async () => {
    let definition;
    const calls = [];
    const api = new Proxy({
      residentFaceEnabled: () => false,
      testCheckinEnabled: () => false,
      lockCredentialEnabled: () => false
    }, { get(target, key) {
      if (Object.hasOwn(target, key)) return target[key];
      return () => { calls.push(String(key)); throw new Error('Unexpected API call'); };
    } });
    const filename = path.join(ROOT, 'miniprogram/pages', name, 'index.js');
    const requires = {
      '../../services/api': api,
      '../../utils/layout': { getNavigationLayout: () => ({ statusBarHeight:20, navHeight:44, navSideWidth:104 }) },
      '../../utils/require-login': {
        hasLogin: async () => { calls.push('hasLogin'); return false; },
        requireLogin: async () => { calls.push('requireLogin'); return false; },
        canActNow: () => { calls.push('canActNow'); return false; }
      }
    };
    const load = vm.runInThisContext('(function(require,Page,wx,getApp,setInterval,clearInterval){\n' + fs.readFileSync(filename,'utf8') + '\n})', { filename });
    load(id => {
      assert.ok(Object.hasOwn(requires,id), id);
      return requires[id];
    }, page => { definition=page; },
    { stopPullDownRefresh() {} },
    () => { calls.push('getApp'); return {}; },
    () => { calls.push('setInterval'); }, () => {});
    const page = { ...definition, data: structuredClone(definition.data),
      setData(patch) { Object.assign(this.data,patch); } };
    await page.onLoad({ id:'synthetic-gate', applicationId:'synthetic-application' });
    if (page.onShow) await page.onShow();
    const handler = name === 'checkin' ? 'submit'
      : name === 'face-enroll' ? 'chooseAndUpload'
      : name === 'resident-face' ? 'upload' : 'submit';
    await page[handler]();
    assert.equal(page.data.featureUnavailable,true);
    assert.equal(page.data.loading,false);
    assert.deepEqual(calls,[]);
    const wxml=fs.readFileSync(path.join(ROOT,'miniprogram/pages',name,'index.wxml'),'utf8');
    assert.match(wxml,/wx:if="\{\{featureUnavailable\}\}"/);
    assert.match(wxml,/未开发/);
    assert.match(wxml,/<block wx:else>/);
  });
}
