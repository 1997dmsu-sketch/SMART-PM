'use strict';

// Entirely synthetic: the real service and client exchange only memory-backed
// fixtures. No cloud SDK, credentials, actual resident, device or network I/O.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createHash } = require('node:crypto');
const { TenantAuthMemoryDB } = require('./support/tenant-auth-memory-db.cjs');
const { createMain } = require('../cloudfunctions/familyService/index');
const ROOT = path.resolve(__dirname, '..');
const guard = globalThis.__DSH_D_NETWORK_GUARD__;
assert.ok(guard, 'Preload the original D network guard before this suite');
const baseline = guard.assertLoadTimeClean();
after(() => guard.assertNoViolations(baseline, 'family service/API/page synthetic suite'));

const CONTEXT = { APPID: 'synthetic-family-app', OPENID: 'synthetic-owner' };
const OTHER = { APPID: CONTEXT.APPID, OPENID: 'synthetic-other' };
const NAMESPACE = 'synthetic-env.synthetic-bucket';
const FRONT = Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3, 4, 5, 6]);
const BACK = Buffer.from([0xff, 0xd8, 0xff, 6, 5, 4, 3, 2, 1]);
const PREFIX = '11010119900101001';
const DOC = PREFIX + '10X98765432'[[7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2]
  .reduce((sum, weight, i) => sum + Number(PREFIX[i]) * weight, 0) % 11];
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const sideEvent = side => ({ currentTarget: { dataset: { side } } });

function load(file, imports, globals = {}) {
  const module = { exports: {} };
  const requireLocal = id => {
    assert.ok(Object.hasOwn(imports, id), `Unexpected import ${id}`); return imports[id];
  };
  const keys = ['require', 'module', 'exports', ...Object.keys(globals)];
  vm.runInThisContext(`(function(${keys.join(',')}){${fs.readFileSync(file, 'utf8')}\n})`, { filename: file })
    (requireLocal, module, module.exports, ...Object.values(globals));
  return module.exports;
}
function fixture() {
  const db = new TenantAuthMemoryDB({ strictId: true });
  db._write('users', 'synthetic-user', { _openid: CONTEXT.OPENID, wechatAppId: CONTEXT.APPID, houses: ['ROOM-1203'] });
  db._write('users', 'synthetic-other-user', { _openid: OTHER.OPENID, wechatAppId: OTHER.APPID, houses: ['ROOM-1205'] });
  db._write('rooms', 'room-1', { houseId: 'ROOM-1203', name: '合成一栋 十二层 1203室', community: '合成苑',
    communityId: 'synthetic-community', buildingId: 'synthetic-building', buildingName: '合成一栋',
    floorId: 'synthetic-floor', floorName: '十二层', roomNo: '1203', address: '合成苑 合成一栋 十二层 1203室' });
  db._write('rooms', 'room-2', { houseId: 'ROOM-1205', name: '合成二栋 1205室', roomNo: '1205' });
  const state = { now: Date.parse('2026-12-02T04:00:00Z'), context: CONTEXT, seq: 0,
    calls: [], uploads: [], downloads: [], objects: new Map(), navigation: [], modals: [], ocrCalls: [] };
  const cloud = { getWXContext: () => state.context, async downloadFile({ fileID }) {
    state.downloads.push(fileID);
    assert.ok(state.objects.has(fileID), 'Service must download bytes stored by the client upload stub');
    return { fileContent: state.objects.get(fileID) };
  } };
  const main = createMain({ db, cloud, config: { storageNamespace: NAMESPACE }, now: () => state.now,
    random: () => (++state.seq).toString(16).padStart(32, '0'), ocr: { configured: true, async recognize(front, back) {
      state.ocrCalls.push([front, back]);
      const AdvancedInfo = JSON.stringify({ Quality: 90, WarnInfos: [] });
      return { front: { Name: '合成成员', IdNum: DOC, AdvancedInfo },
        back: { Authority: '合成机关', ValidDate: '2020.01.01-2040.01.01', AdvancedInfo } };
    } } });
  const runtime = { mode: 'live', cloudEnv: 'synthetic-env', allowDeviceOperations: false };
  class Clock extends Date { static now() { return state.now; } }
  const wx = { cloud: { async callFunction(request) {
    state.calls.push(request);
    if (request.name === 'phoneLogin') return { result: { code: 0, userInfo: {
      _id: state.context.OPENID === CONTEXT.OPENID ? 'synthetic-user' : 'synthetic-other-user',
      role: 'user', houses: state.context.OPENID === CONTEXT.OPENID ? ['ROOM-1203'] : ['ROOM-1205'], points: 0 } } };
    if (request.name === 'unlockRecords') return { result: { code: 0, data: { records: state.recordData } } };
    assert.equal(request.name, 'familyService');
    let result = await main({ ...request.data, userInfo: { openId: 'forged-ignored-owner' }, tcbContext: { OPENID: 'forged-ignored-owner' } });
    if (state.responseHook) result = await state.responseHook(result, request);
    return { result };
  }, async uploadFile(request) {
    state.uploads.push(request);
    const bytes = request.filePath === '/synthetic/front.jpg' ? FRONT : request.filePath === '/synthetic/back.jpg' ? BACK : null;
    assert.ok(bytes, 'Only synthetic image paths may be uploaded');
    const fileID = `cloud://${NAMESPACE}/${request.cloudPath}`;
    state.objects.set(fileID, bytes);
    return state.uploadHook ? state.uploadHook({ fileID }, request) : { fileID };
  } }, showModal(options) { state.modals.push(options); if (options.title === '请先登录') options.success({ confirm: false }); },
  navigateTo(options) { state.navigation.push(options.url); }, switchTab(options) { state.navigation.push(options.url); },
  navigateBack() {}, stopPullDownRefresh() {}, showToast() {},
  chooseMedia(options) { options.success({ tempFiles: [{ tempFilePath: state.chosenPath || '/synthetic/front.jpg' }] }); } };
  const api = load(path.join(ROOT, 'miniprogram/services/api.js'), { '../config/runtime': runtime, './demo': { conversations: [] } }, { wx, Date: Clock });
  const gate = load(path.join(ROOT, 'miniprogram/utils/require-login.js'), {}, { wx });
  function page(name) {
    let definition;
    load(path.join(ROOT, `miniprogram/pages/${name}/index.js`), { '../../services/api': api, '../../utils/require-login': gate,
      '../../utils/layout': { getNavigationLayout: () => ({ statusBarHeight: 20, navHeight: 44 }) },
      '../../utils/access-cards': load(path.join(ROOT, 'miniprogram/utils/access-cards.js'), {}) },
    { wx, Date: Clock, Page: value => { definition = value; }, getApp: () => ({ globalData: {} }), getCurrentPages: () => [{}, {}] });
    return { ...definition, data: structuredClone(definition.data), setData(values) { Object.assign(this.data, values); }, getTabBar: () => ({ setData() {} }) };
  }
  return { api, state, db, main, runtime, wx, page,
    login: () => api.loginWithPhone('synthetic-code'),
    prepare: houseId => api.prepareFamilyUpload({ houseId: houseId || 'ROOM-1203' }),
    upload: (application, side, extra = {}) => api.uploadFamilyDocument({ applicationId: application.applicationId, side,
      filePath: `/synthetic/${side}.jpg`, cloudPath: application[`${side}CloudPath`], ...extra }),
    input: (application, extra = {}) => ({ applicationId: application.applicationId, name: '合成成员', relationship: '亲属', idNumber: DOC,
      frontFileID: `cloud://${NAMESPACE}/${application.frontCloudPath}`, backFileID: `cloud://${NAMESPACE}/${application.backCloudPath}`, consent: true, ...extra }),
  };
}

test('真实prepare→API两面上传→真实submit下载同一合成字节并只通过资料审核', async () => {
  const f = fixture(); await f.login(); const users = f.db.rows('users');
  const p = await f.prepare(); assert.equal(p.storageNamespace, NAMESPACE);
  const owner = createHash('sha256').update(`${CONTEXT.APPID}\0${CONTEXT.OPENID}`).digest('hex');
  assert.equal(p.frontCloudPath, `family-id/${owner}/${p.applicationId}/front.jpg`);
  await f.upload(p, 'front'); await f.upload(p, 'back');
  const result = await f.api.submitFamily(f.input(p));
  assert.equal(result.status, 'auto_approved'); assert.equal(result.authorized, false);
  assert.equal(result.accessStatus, '未申请门禁权限'); assert.equal(f.runtime.allowDeviceOperations, false);
  assert.deepEqual(f.state.downloads, [f.input(p).frontFileID, f.input(p).backFileID]);
  assert.ok(f.state.ocrCalls[0][0].equals(FRONT)); assert.ok(f.state.ocrCalls[0][1].equals(BACK));
  assert.deepEqual(f.db.rows('users'), users); assert.equal(f.state.uploads.length, 2);
  assert.deepEqual(f.state.uploads[0].config, { env: 'synthetic-env' });
  const list = await f.api.getFamilyOverview(); assert.equal(list.rooms[0].name, '合成一栋 十二层 1203室');
  assert.equal(list.members.length, 1); assert.equal(JSON.stringify(list).includes(DOC), false);
});

test('形状合法但未签发、跨用户/申请、旧前缀、路径穿越、错误side在上传前拒绝', async () => {
  const f = fixture(); await f.login(); const p = await f.prepare(); const q = await f.prepare();
  const paths = [p.frontCloudPath.replace(/family-id\/[a-f0-9]{64}/, `family-id/${'f'.repeat(64)}`),
    p.frontCloudPath.replace(p.applicationId, 'e'.repeat(32)), q.frontCloudPath,
    `family-documents/${'a'.repeat(32)}/${p.applicationId}/front.jpg`, p.backCloudPath,
    p.frontCloudPath.replace('/front.jpg', '/../front.jpg'), `${p.frontCloudPath}\n`];
  for (const cloudPath of paths) await assert.rejects(f.upload(p, 'front', { cloudPath }), /路径/);
  await assert.rejects(f.upload(p, 'sideways'), /路径/);
  await assert.rejects(f.upload(p, 'front', { applicationId: 'e'.repeat(32) }), /本次登录/);
  await assert.rejects(f.upload(p, 'front', { storageNamespace: NAMESPACE }), /不支持/);
  assert.equal(f.state.uploads.length, 0); assert.equal(f.state.downloads.length, 0);
});

test('上传返回namespace、正反面或申请不匹配不能形成可提交证件', async () => {
  for (const change of [fileID => fileID.replace(NAMESPACE, 'foreign.bucket'), fileID => fileID.replace('/front.jpg', '/back.jpg'),
    fileID => fileID.replace(/\/[a-f0-9]{32}\//, `/${'e'.repeat(32)}/`), fileID => `${fileID}\n`]) {
    const f = fixture(); await f.login(); const p = await f.prepare();
    f.state.uploadHook = ({ fileID }) => ({ fileID: change(fileID) });
    await assert.rejects(f.upload(p, 'front'), /文件标识/);
    await assert.rejects(f.api.submitFamily(f.input(p)), /正反面/);
    assert.equal(f.state.calls.filter(r => r.data.action === 'submit').length, 0);
  }
});

test('prepare必须提供可信namespace、匹配的64hex owner/32hex申请和有效期限', async () => {
  for (const patch of [{ storageNamespace: '' }, { storageNamespace: '../foreign' }, { storageNamespace: undefined },
    { applicationId: 'e'.repeat(32) }, { backCloudPath: 'family-id/other/back.jpg' },
    { frontCloudPath: `family-documents/${'a'.repeat(32)}/${'b'.repeat(32)}/front.jpg` }, { expiresAt: 0 }]) {
    const f = fixture(); await f.login();
    f.state.responseHook = result => ({ ...result, data: { ...result.data, ...patch } });
    await assert.rejects(f.prepare(), /配置无效/); assert.equal(f.state.uploads.length, 0);
  }
});

test('提交须使用同一申请已上传的各自两面，不能混用另一个已签发申请', async () => {
  const f = fixture(); await f.login(); const p = await f.prepare(); const q = await f.prepare();
  await f.upload(p, 'front'); await f.upload(p, 'back'); await f.upload(q, 'front'); await f.upload(q, 'back');
  for (const patch of [{ frontFileID: f.input(q).frontFileID }, { frontFileID: f.input(p).backFileID },
    { backFileID: f.input(p).frontFileID }, { frontFileID: f.input(p).frontFileID.replace(NAMESPACE, 'foreign.bucket') }]) {
    await assert.rejects(f.api.submitFamily(f.input(p, patch)), /正反面/);
  }
  assert.equal(f.state.downloads.length, 0); assert.equal(f.db.rows('family_members').length, 0);
});

test('上传前、上传等待中和提交前的过期边界均拒绝，不延长期限', async () => {
  const f = fixture(); await f.login(); const p = await f.prepare(); f.state.now = p.expiresAt;
  await assert.rejects(f.upload(p, 'front'), { code: 'APPLICATION_EXPIRED' }); assert.equal(f.state.uploads.length, 0);
  const g = fixture(); await g.login(); const q = await g.prepare();
  g.state.uploadHook = value => { g.state.now = q.expiresAt; return value; };
  await assert.rejects(g.upload(q, 'front'), { code: 'APPLICATION_EXPIRED' });
  const h = fixture(); await h.login(); const r = await h.prepare(); await h.upload(r, 'front'); await h.upload(r, 'back');
  h.state.now = r.expiresAt; await assert.rejects(h.api.submitFamily(h.input(r)), { code: 'APPLICATION_EXPIRED' });
  assert.equal(h.state.downloads.length, 0);
});

test('注销/换号后旧申请及prepare/上传迟到结果均拒绝，不污染新登录', async () => {
  for (const operation of ['prepared', 'prepare-pending', 'upload-pending']) {
    const f = fixture(); await f.login(); const gate = deferred(); const entered = deferred(); let pending; let p;
    if (operation === 'prepare-pending') {
      f.state.responseHook = async (result, request) => { if (request.data.action === 'prepare') { entered.resolve(); await gate.promise; } return result; };
      pending = f.prepare(); await entered.promise;
    } else {
      p = await f.prepare();
      if (operation === 'upload-pending') {
        f.state.uploadHook = async value => { entered.resolve(); await gate.promise; return value; };
        pending = f.upload(p, 'front'); await entered.promise;
      }
    }
    f.api.logout(); f.state.context = OTHER; await f.login(); gate.resolve();
    if (pending) await assert.rejects(pending, { code: 'AUTH_REQUIRED' });
    if (p) await assert.rejects(f.upload(p, 'front'), /本次登录/);
    const q = await f.prepare('ROOM-1205'); assert.ok(q.applicationId); assert.equal(f.api.isAuthenticated(), true);
    assert.equal(f.state.downloads.length, 0);
  }
});

test('服务端过期登录清客户端代际与已签发申请，旧AUTH拒绝不会注销新账号', async () => {
  const f = fixture(); await f.login(); const p = await f.prepare(); const epoch = f.api.getLoginEpoch();
  f.state.context = { APPID: CONTEXT.APPID, OPENID: 'synthetic-unregistered' };
  await assert.rejects(f.api.getFamilyOverview(), { code: 'AUTH_REQUIRED' });
  assert.equal(f.api.isAuthenticated(), false); assert.equal(f.api.getLoginEpoch(), null);
  await assert.rejects(f.upload(p, 'front'), { code: 'AUTH_REQUIRED' });
  f.state.context = OTHER; await f.login(); assert.notEqual(f.api.getLoginEpoch(), epoch);
  const gate = deferred(); const entered = deferred();
  f.state.responseHook = async result => { entered.resolve(); await gate.promise; return { code: 'AUTH_REQUIRED', msg: '合成登录过期' }; };
  const old = f.api.getFamilyOverview(); await entered.promise; f.api.logout(); f.state.responseHook = null;
  f.state.context = CONTEXT; await f.login(); gate.resolve(); await assert.rejects(old, { code: 'AUTH_REQUIRED' });
  assert.equal(f.api.isAuthenticated(), true);
});

test('家庭列表→添加实际导航已注册页面；guest或门禁提示期间换号无导航', async () => {
  const app = JSON.parse(fs.readFileSync(path.join(ROOT, 'miniprogram/app.json'), 'utf8'));
  assert.ok(app.pages.includes('pages/family/index'));
  const f = fixture(); const unlock = f.page('unlock');
  await unlock.addFamily(); assert.deepEqual(f.state.navigation, []);
  await f.login(); await unlock.openFamily(); assert.equal(unlock.data.familyOpen, true);
  await unlock.addFamily(); assert.deepEqual(f.state.navigation, ['/pages/family/index']); assert.equal(unlock.data.familyOpen, false);
  const g = fixture(); await g.login(); const page = g.page('unlock');
  page.requirePrivate = async () => { g.api.logout(); g.state.context = OTHER; await g.login(); return true; };
  await page.addFamily(); assert.deepEqual(g.state.navigation, []);
});

test('family页面真实选择两面并提交走完整API链，保持资料与门禁分离', async () => {
  const f = fixture(); await f.login(); const page = f.page('family'); page.onLoad(); await page.onShow();
  page.nameInput({ detail: { value: '合成成员' } }); page.idInput({ detail: { value: DOC } });
  page.consentChange({ detail: { value: ['consent'] } });
  await page.chooseSide(sideEvent('front')); f.state.chosenPath = '/synthetic/back.jpg'; await page.chooseSide(sideEvent('back'));
  assert.equal(page.data.frontReady, true); assert.equal(page.data.backReady, true);
  await page.submit(); assert.equal(page.data.members.length, 1); assert.match(page.data.receipt, /门禁通行权限另行办理/);
  assert.equal(page.data.idNumber, ''); assert.equal(page._application, null); assert.equal(page.data.submitting, false);
});

test('页面切房/卸载期间prepare迟到不会复活旧申请或上传', async () => {
  for (const action of ['roomChange', 'onUnload', 'onHide']) {
    const f = fixture(); await f.login(); const page = f.page('family'); page.onLoad(); await page.onShow();
    const gate = deferred(); const entered = deferred();
    f.state.responseHook = async (result, request) => { if (request.data.action === 'prepare') { entered.resolve(); await gate.promise; } return result; };
    const old = page.chooseSide(sideEvent('front')); await entered.promise;
    if (action === 'roomChange') { page.setData({ uploading: '' }); page.roomChange({ detail: { value: 0 } }); }
    else page[action]();
    gate.resolve(); await old;
    assert.equal(page._application, null); assert.equal(page.data.frontReady, false); assert.equal(f.state.uploads.length, 0);
  }
});

test('旧load等待时换号onShow立即清私有数据并启动新账号load，迟到旧回包丢弃', async () => {
  const f = fixture(); await f.login(); const page = f.page('family'); page.onLoad(); await page.onShow();
  page.setData({ members: [{ name: '合成旧账号' }], name: '合成私密姓名', idNumber: DOC });
  const gate = deferred(); const entered = deferred(); let once = true;
  f.state.responseHook = async (result, request) => { if (once && request.data.action === 'list') { once = false; entered.resolve(); await gate.promise; } return result; };
  const old = page.load(); await entered.promise; f.api.logout(); f.state.context = OTHER; await f.login();
  const current = page.onShow(); assert.equal(page.data.members.length, 0); assert.equal(page.data.name, ''); assert.equal(page.data.idNumber, '');
  await current; assert.equal(page.data.rooms[0].houseId, 'ROOM-1205'); gate.resolve(); await old;
  assert.equal(page.data.rooms[0].houseId, 'ROOM-1205'); assert.equal(page.data.members.length, 0); assert.equal(page.data.loading, false);
});

test('页面过期后两面清空并在下一次选择签发新申请', async () => {
  const f = fixture(); await f.login(); const page = f.page('family'); page.onLoad(); await page.onShow();
  await page.chooseSide(sideEvent('front')); const oldId = page._application.applicationId;
  f.state.now = page._application.expiresAt; await page.submit();
  assert.equal(page._application, null); assert.equal(page.data.frontReady, false); assert.match(page.data.formError, /过期/);
  await page.chooseSide(sideEvent('front')); assert.notEqual(page._application.applicationId, oldId);
});

test('页面被真实房屋快照变更拒绝后保留输入，主动重选才签发新申请', async () => {
  const f = fixture(); await f.login(); const page = f.page('family'); page.onLoad(); await page.onShow();
  page.nameInput({ detail: { value: '合成成员' } }); page.idInput({ detail: { value: DOC } });
  page.consentChange({ detail: { value: ['consent'] } });
  await page.chooseSide(sideEvent('front')); f.state.chosenPath = '/synthetic/back.jpg'; await page.chooseSide(sideEvent('back'));
  const oldId = page._application.applicationId;
  f.db._write('rooms', 'room-1', { ...f.db.row('rooms', 'room-1'), roomNo: 'synthetic-changed-room' });
  await page.submit();
  assert.match(page.data.formError, /房屋授权或资料已变化/); assert.equal(page._application, null);
  assert.equal(page._frontFileID, ''); assert.equal(page._backFileID, '');
  assert.equal(page.data.frontReady, false); assert.equal(page.data.backReady, false); assert.equal(page.data.submitting, false);
  assert.equal(page.data.name, '合成成员'); assert.equal(page.data.idNumber, DOC); assert.equal(page.data.consent, true);
  assert.equal(f.state.seq, 1); assert.equal(f.state.uploads.length, 2); assert.equal(f.state.downloads.length, 0);
  assert.equal(f.db.rows('family_members').length, 0);
  f.state.chosenPath = '/synthetic/front.jpg'; await page.chooseSide(sideEvent('front'));
  assert.notEqual(page._application.applicationId, oldId); assert.equal(f.state.seq, 2); assert.equal(f.state.uploads.length, 3);
  assert.equal(f.state.calls.filter(request => request.data.action === 'submit').length, 1);
});

test('unlock成功保留真实云msg中的记录不完整警示，message及非字符串均安全兜底', async () => {
  for (const response of [{ msg: '指令已提交，记录未完整保存，勿重复开门', message: '旧文案' }, { message: '合成旧接口提示' }, { msg: {}, message: [] }]) {
    const f = fixture(); await f.login(); const page = f.page('unlock');
    page.load = async () => {}; f.api.unlockDevice = async () => response;
    const authorizedLock = { id: 'synthetic-lock', deviceId: 'synthetic-lock', name: '合成门' };
    page.setData({ locks: [authorizedLock] });
    await page.requestUnlock(authorizedLock);
    const confirm = f.state.modals.find(value => value.title === '确认开门'); assert.ok(confirm);
    await confirm.success({ confirm: true });
    const receipt = f.state.modals.find(value => value.title === '开门请求已提交'); assert.ok(receipt);
    assert.equal(receipt.content, typeof response.msg === 'string' ? response.msg : typeof response.message === 'string' ? response.message : '请确认门锁实际响应。');
  }
});

test('API记录保留显式成功/失败与null未确认，未知状态无bool也保守未确认', async () => {
  const f = fixture(); await f.login();
  f.state.recordData = [
    { id: 'accepted', success: true, status: 'command_accepted' }, { id: 'failed', success: false, status: 'request_failed' },
    { id: 'unknown', success: null, status: 'result_unknown' }, { id: 'future', status: 'future_status' },
    { id: 'conflicting', success: true, status: 'result_unknown' },
  ].map(row => ({ ...row, source: 'miniprogram', method: 'remote', doorName: '合成门' }));
  f.state.recordData.push({ id: 'physical', source: 'device', method: 'card', success: true });
  const records = await f.api.listUnlockRecords();
  assert.equal(records.length, 5); assert.equal(records[0].success, true); assert.equal(records[0].status, '指令成功');
  assert.equal(records[1].success, false); assert.equal(records[1].status, '指令失败');
  for (const row of records.slice(2)) { assert.equal(row.success, null); assert.equal(row.status, '结果未确认'); }
});
