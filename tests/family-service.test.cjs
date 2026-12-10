'use strict';

// Every identity, document byte sequence, account and OCR response is synthetic.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { TenantAuthMemoryDB } = require('./support/tenant-auth-memory-db.cjs');
const { createMain } = require('../cloudfunctions/familyService/index');
const { createOcrAdapter } = require('../cloudfunctions/familyService/lib/ocr');
const { review, validIdNumber } = require('../cloudfunctions/familyService/lib/service');

const NOW = Date.parse('2026-12-01T04:00:00Z');
const CONTEXT = { APPID: 'synthetic-app', OPENID: 'synthetic-owner' };
const OTHER = { APPID: 'synthetic-app', OPENID: 'synthetic-other' };
const PREFIX = '11010119900101001';
const WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const DOC = PREFIX + '10X98765432'[WEIGHTS.reduce((sum, weight, index) => sum + Number(PREFIX[index]) * weight, 0) % 11];
const ADVANCED = JSON.stringify({ Quality: 90, WarnInfos: [] });
const FRONT = Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3, 4, 5, 6]);
const BACK = Buffer.from([0xff, 0xd8, 0xff, 6, 5, 4, 3, 2, 1]);
function recognized() {
  return { front: { Name: '合成成员', IdNum: DOC, Authority: '', ValidDate: '', AdvancedInfo: ADVANCED },
    back: { Name: '', IdNum: '', Authority: '合成签发机关', ValidDate: '2020.01.01-2040.01.01', AdvancedInfo: ADVANCED } };
}
function fixture({ configured = true, storageNamespace = 'synthetic.namespace', env, loadOcrSdk } = {}) {
  const db = new TenantAuthMemoryDB({ strictId: true });
  db._write('users', 'synthetic-user', { _openid: CONTEXT.OPENID, wechatAppId: CONTEXT.APPID, houses: ['ROOM-1203'] });
  db._write('users', 'synthetic-other-user', { _openid: OTHER.OPENID, wechatAppId: OTHER.APPID, houses: ['ROOM-1205'] });
  db._write('rooms', 'room-1', { houseId: 'ROOM-1203', communityName: '栖山苑', room: '1203', revision: 1 });
  db._write('rooms', 'room-2', { houseId: 'ROOM-1205', communityName: '栖山苑', room: '1205', revision: 1 });
  const state = { context: CONTEXT, timestamp: NOW, downloads: [], ocrCalls: [], result: recognized(), seq: 0,
    download: async fileID => fileID.endsWith('/front.jpg') ? FRONT : BACK };
  const cloud = { getWXContext: () => state.context, downloadFile: async ({ fileID }) => {
    state.downloads.push(fileID); return { fileContent: await state.download(fileID) };
  } };
  const ocr = { configured, recognize: async (...args) => { state.ocrCalls.push(args); if (state.ocrError) throw state.ocrError; return state.result; } };
  const main = createMain({ db, cloud, now: () => state.timestamp, config: { storageNamespace },
    random: () => (++state.seq).toString(16).padStart(32, '0'), ...(env ? { env, loadOcrSdk } : { ocr }) });
  return { db, state, main, cloud, ocr,
    async prepare(houseId = 'ROOM-1203') { const result = await main({ action: 'prepare', houseId }); assert.equal(result.code, 0); return result.data; },
    input(application, extra = {}) { return { action: 'submit', applicationId: application.applicationId,
      name: '合成成员', idNumber: DOC, relationship: '亲属', consent: true,
      frontFileID: `cloud://${storageNamespace}/${application.frontCloudPath}`,
      backFileID: `cloud://${storageNamespace}/${application.backCloudPath}`, ...extra }; },
  };
}

test('家庭服务：list仅列当前用户服务端房屋及本人脱敏成员', async () => {
  const f = fixture(); const result = await f.main({ action: 'list' });
  assert.equal(result.code, 0); assert.deepEqual(result.data.rooms, [{ houseId: 'ROOM-1203', name: '栖山苑 1203' }]);
  assert.equal(result.data.members.length, 0); assert.equal(f.state.downloads.length, 0);
});
test('家庭服务：缺失或跨应用身份拒绝，零写', async () => {
  const f = fixture(); const before = f.db.writes;
  for (const context of [{}, { ...CONTEXT, APPID: 'different-app' }, { ...CONTEXT, OPENID: 'not-registered' }]) {
    f.state.context = context; assert.equal((await f.main({ action: 'list' })).code, 'AUTH_REQUIRED');
  }
  assert.equal(f.db.writes, before);
});
test('家庭服务：重复身份或房屋资料拒绝，不取首条', async () => {
  const f = fixture(); f.db._write('users', 'duplicate', { _openid: CONTEXT.OPENID, houses: ['ROOM-1203'] });
  assert.equal((await f.main({ action: 'list' })).code, 'AUTH_REQUIRED');
  const g = fixture(); g.db._write('rooms', 'duplicate', { houseId: 'ROOM-1203' });
  assert.equal((await g.main({ action: 'list' })).code, 'ROOM_CONFIGURATION_INVALID');
});
test('家庭服务：prepare只允许本人房屋，public及跨房拒绝零写', async () => {
  const f = fixture(); const before = f.db.writes;
  for (const houseId of ['public', 'ROOM-1205', 'missing', '../ROOM-1203']) assert.equal((await f.main({ action: 'prepare', houseId })).code, 'ROOM_FORBIDDEN');
  assert.equal(f.db.writes, before);
});
test('家庭服务：缺失可信namespace拒绝签发，不猜上传环境', async () => {
  const f = fixture({ storageNamespace: '' }); const before = f.db.writes;
  assert.equal((await f.main({ action: 'prepare', houseId: 'ROOM-1203' })).code, 'STORAGE_UNCONFIGURED');
  assert.equal(f.db.writes, before); assert.equal((await f.main({ action: 'list' })).data.uploadConfigured, false);
});
test('家庭服务：签发路径绑定用户和独立申请，有效期真实计算', async () => {
  const f = fixture(); const first = await f.prepare(); const second = await f.prepare();
  const owner = createHash('sha256').update(`${CONTEXT.APPID}\0${CONTEXT.OPENID}`).digest('hex');
  assert.equal(first.frontCloudPath, `family-id/${owner}/${first.applicationId}/front.jpg`);
  assert.equal(first.backCloudPath, `family-id/${owner}/${first.applicationId}/back.jpg`);
  assert.notEqual(first.applicationId, second.applicationId); assert.equal(first.expiresAt, NOW + 30 * 60 * 1000);
  assert.equal(first.storageNamespace, 'synthetic.namespace');
});
test('家庭服务：忽略平台保留字段的伪造身份但仍严格拒绝业务额外字段', async () => {
  const f = fixture();
  const envelope = { userInfo: { openId: OTHER.OPENID, houses: ['ROOM-1205'] }, tcbContext: { OPENID: OTHER.OPENID, APPID: OTHER.APPID } };
  const list = await f.main({ action: 'list', ...envelope });
  assert.equal(list.code, 0); assert.equal(list.data.rooms[0].houseId, 'ROOM-1203');
  assert.equal((await f.main({ action: 'prepare', houseId: 'ROOM-1205', ...envelope })).code, 'ROOM_FORBIDDEN');
  const prepared = await f.main({ action: 'prepare', houseId: 'ROOM-1203', ...envelope }); assert.equal(prepared.code, 0);
  const owner = createHash('sha256').update(`${CONTEXT.APPID}\0${CONTEXT.OPENID}`).digest('hex');
  assert.equal(prepared.data.frontCloudPath, `family-id/${owner}/${prepared.data.applicationId}/front.jpg`);
  assert.equal((await f.main({ action: 'list', ...envelope, owner })).code, 'INVALID_INPUT');
  assert.equal((await f.main({ action: 'list', ...envelope, houseId: 'ROOM-1203' })).code, 'INVALID_INPUT');
  const submitted = await f.main({ ...f.input(prepared.data), ...envelope }); assert.equal(submitted.code, 0);
  f.state.context = OTHER;
  assert.equal((await f.main({ action: 'list', userInfo: { openId: CONTEXT.OPENID } })).data.members.length, 0);
});
test('家庭服务：平台字段accessor/隐藏字段或symbol不得绕过封闭输入检查', async () => {
  const f = fixture(); let reads = 0;
  const getter = { action: 'list' }; Object.defineProperty(getter, 'userInfo', { enumerable: true, get() { reads++; return {}; } });
  const hidden = { action: 'list' }; Object.defineProperty(hidden, 'tcbContext', { value: {}, enumerable: false });
  for (const value of [getter, hidden, { action: 'list', [Symbol('extra')]: true }]) assert.equal((await f.main(value)).code, 'INVALID_INPUT');
  assert.equal(reads, 0);
});
test('家庭服务：后台实际房屋schema显示name并将项目楼栋楼层房号快照绑定', async () => {
  const actual = { houseId: 'ROOM-1203', communityId: 'community-1', community: '合成苑', buildingId: 'building-1',
    buildingName: '合成一栋', floorId: 'floor-12', floorName: '十二层', roomNo: '1203', name: '合成一栋 十二层 1203室', address: '合成苑 合成一栋 十二层 1203室' };
  const f = fixture(); f.db._write('rooms', 'room-1', actual);
  assert.deepEqual((await f.main({ action: 'list' })).data.rooms, [{ houseId: 'ROOM-1203', name: actual.name }]);
  const p = await f.prepare(); assert.equal((await f.main(f.input(p))).data.roomName, actual.name);
  for (const key of ['communityId', 'community', 'buildingId', 'buildingName', 'floorId', 'floorName', 'roomNo', 'name', 'address']) {
    const g = fixture(); g.db._write('rooms', 'room-1', actual); const prepared = await g.prepare();
    g.db._write('rooms', 'room-1', { ...actual, [key]: 'synthetic-changed' });
    assert.equal((await g.main(g.input(prepared))).code, 'ROOM_CHANGED', key); assert.equal(g.state.downloads.length, 0);
  }
  const h = fixture(); const { name, address, ...withoutName } = actual; h.db._write('rooms', 'room-1', withoutName);
  assert.equal((await h.main({ action: 'list' })).data.rooms[0].name, '合成苑 合成一栋 十二层 1203');
});
test('家庭服务：客户端归属、批准及OCR结果注入拒绝', async () => {
  const f = fixture(); const p = await f.prepare(); const before = f.db.writes;
  for (const field of ['approved', 'owner', 'openid', 'status', 'ocr', 'accessGranted']) {
    assert.equal((await f.main(f.input(p, { [field]: true }))).code, 'INVALID_INPUT');
  }
  assert.equal(f.db.writes, before); assert.equal(f.state.downloads.length, 0);
});
test('家庭服务：完整合成正控自动通过仅资料审核，不写用户授权或调用设备', async () => {
  const f = fixture(); const beforeUsers = f.db.rows('users'); const p = await f.prepare();
  const result = await f.main(f.input(p)); assert.equal(result.code, 0);
  assert.equal(result.data.status, 'auto_approved'); assert.equal(result.data.authorized, false);
  assert.equal(result.data.accessStatus, '未申请门禁权限'); assert.equal(f.state.ocrCalls.length, 1); assert.equal(f.state.downloads.length, 2);
  assert.deepEqual(f.db.rows('users'), beforeUsers); assert.equal(f.db.row('family_applications', p.applicationId).state, 'submitted');
});
test('家庭服务：BACK无姓名及证号仍可按官方字段核对有效期', async () => {
  const f = fixture(); delete f.state.result.back.Name; delete f.state.result.back.IdNum;
  const result = await f.main(f.input(await f.prepare())); assert.equal(result.data.status, 'auto_approved');
});
test('家庭服务：列表与提交返回均无完整证号、文件引用及OCR原文', async () => {
  const f = fixture(); const result = await f.main(f.input(await f.prepare()));
  const list = await f.main({ action: 'list' }); const publicText = JSON.stringify([result, list]);
  for (const sensitive of [DOC, 'cloud://', 'AdvancedInfo', 'frontFileID', 'imageEvidence', 'synthetic-owner']) assert.equal(publicText.includes(sensitive), false);
  assert.equal(f.db.rows('family_members')[0].idNumber, undefined);
});
test('家庭服务：跨人读取既有成员为空，跨人提交拒绝', async () => {
  const f = fixture(); const p = await f.prepare(); await f.main(f.input(p)); f.state.context = OTHER;
  assert.equal((await f.main({ action: 'list' })).data.members.length, 0);
  assert.equal((await f.main(f.input(p))).code, 'APPLICATION_FORBIDDEN'); assert.equal(f.state.ocrCalls.length, 1);
});
test('家庭服务：跨环境/用户/申请路径、路径注入或正反面互换均拒绝零下载', async () => {
  const f = fixture(); const p = await f.prepare(); const q = await f.prepare();
  const first = f.input(p);
  for (const patch of [
    { frontFileID: first.frontFileID.replace('synthetic.namespace', 'other.namespace') },
    { frontFileID: `cloud://synthetic.namespace/${q.frontCloudPath}` },
    { frontFileID: first.frontFileID.replace('/front.jpg', '/../front.jpg') },
    { frontFileID: first.backFileID }, { frontFileID: `${first.frontFileID}\n` }, { backFileID: 'https://example.invalid/back.jpg' },
  ]) assert.equal((await f.main({ ...first, ...patch })).code, 'FILE_OWNERSHIP_MISMATCH');
  assert.equal(f.state.downloads.length, 0); assert.equal(f.db.rows('family_members').length, 0);
});
test('家庭服务：过期申请拒绝零下载，不延长原有效期', async () => {
  const f = fixture(); const p = await f.prepare(); f.state.timestamp = p.expiresAt;
  assert.equal((await f.main(f.input(p))).code, 'APPLICATION_EXPIRED'); assert.equal(f.state.downloads.length, 0);
  assert.equal(f.db.row('family_applications', p.applicationId).expiresAt, p.expiresAt);
});
test('家庭服务：提交前撤权或房屋快照变化拒绝零下载', async () => {
  for (const change of ['revoke', 'room']) {
    const f = fixture(); const p = await f.prepare();
    if (change === 'revoke') f.db._write('users', 'synthetic-user', { ...f.db.row('users', 'synthetic-user'), houses: [] });
    else f.db._write('rooms', 'room-1', { ...f.db.row('rooms', 'room-1'), room: '9999' });
    assert.equal((await f.main(f.input(p))).code, 'ROOM_CHANGED'); assert.equal(f.state.downloads.length, 0);
  }
});
test('家庭服务：OCR期间房屋授权变化拒绝完成，不伪造通过', async () => {
  const f = fixture(); const p = await f.prepare();
  f.ocr.recognize = async () => { f.db._write('users', 'synthetic-user', { ...f.db.row('users', 'synthetic-user'), houses: [] }); return recognized(); };
  assert.equal((await f.main(f.input(p))).code, 'ROOM_CHANGED');
  assert.equal(f.db.rows('family_members').length, 0); assert.equal(f.db.row('family_applications', p.applicationId).state, 'processing');
});
test('家庭服务：重复提交幂等，不重新下载/OCR或新增成员', async () => {
  const f = fixture(); const p = await f.prepare(); const first = await f.main(f.input(p));
  const before = f.db.writes; const repeat = await f.main(f.input(p));
  assert.deepEqual(first, repeat); assert.equal(f.db.writes, before); assert.equal(f.state.downloads.length, 2);
  assert.equal(f.state.ocrCalls.length, 1); assert.equal(f.db.rows('family_members').length, 1);
});
test('家庭服务：并发提交只接受一次处理，其余明确处理中', async () => {
  const f = fixture(); const p = await f.prepare(); let release; let started;
  const entered = new Promise(resolve => { started = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  f.state.download = async fileID => { started(); await gate; return fileID.endsWith('/front.jpg') ? FRONT : BACK; };
  const pending = f.main(f.input(p)); await entered;
  assert.equal((await f.main(f.input(p))).code, 'SUBMISSION_PROCESSING'); release();
  assert.equal((await pending).data.status, 'auto_approved'); assert.equal(f.state.downloads.length, 2);
});
test('家庭服务：姓名、证号或同意校验失败不消费申请', async () => {
  const f = fixture(); const p = await f.prepare();
  for (const patch of [{ name: '' }, { name: ' 合成成员' }, { name: '合成\n成员' }, { idNumber: '123' }, { idNumber: DOC.slice(0, 17) + (DOC[17] === '0' ? '1' : '0') },
    { relationship: 'owner' }, { consent: false }]) assert.equal((await f.main(f.input(p, patch))).code, 'INVALID_INPUT');
  assert.equal(f.db.row('family_applications', p.applicationId).state, 'prepared'); assert.equal(f.state.downloads.length, 0);
});
test('家庭服务：未配置OCR实际收件pending_review，零识别', async () => {
  const f = fixture({ configured: false }); const result = await f.main(f.input(await f.prepare()));
  assert.equal(result.data.status, 'pending_review'); assert.equal(result.data.reviewReason, 'OCR_UNCONFIGURED'); assert.equal(f.state.ocrCalls.length, 0);
});
test('家庭服务：识别失败的敏感reason不进入响应或成员记录', async () => {
  const f = fixture(); const marker = 'SYNTHETIC_SENSITIVE_REASON'; f.state.ocrError = new Error(marker);
  const result = await f.main(f.input(await f.prepare()));
  assert.equal(result.data.status, 'pending_review'); assert.equal(JSON.stringify(result).includes(marker), false);
  assert.equal(JSON.stringify(f.db.rows('family_members')).includes(marker), false);
});
test('家庭服务：姓名或证号不一致转人工，不自动通过', async () => {
  for (const patch of [{ Name: '另一合成人员' }, { IdNum: DOC.replace(/^1/, '2') }]) {
    const f = fixture(); Object.assign(f.state.result.front, patch);
    const result = await f.main(f.input(await f.prepare())); assert.equal(result.data.status, 'pending_review'); assert.equal(result.data.reviewReason, 'DOCUMENT_MISMATCH');
  }
});
test('家庭服务：反面过期/未来/非法日期/缺失签发机关转人工', async () => {
  for (const patch of [{ ValidDate: '2010.01.01-2020.01.01' }, { ValidDate: '2030.01.01-2040.01.01' },
    { ValidDate: '2020.02.30-2040.01.01' }, { ValidDate: 'bad' }, { Authority: '' }]) {
    const f = fixture(); Object.assign(f.state.result.back, patch);
    assert.equal((await f.main(f.input(await f.prepare()))).data.status, 'pending_review');
  }
});
test('家庭服务：合法长期证件可通过，出生日期和校验位仍严格验证', async () => {
  const f = fixture(); f.state.result.back.ValidDate = '2020.01.01-长期';
  assert.equal((await f.main(f.input(await f.prepare()))).data.status, 'auto_approved');
  assert.equal(validIdNumber(DOC), true); assert.equal(validIdNumber('110101199002300011'), false);
});
test('家庭服务：告警、低质量及缺失扩展信息转人工', async () => {
  for (const AdvancedInfo of [JSON.stringify({ Quality: 90, WarnInfos: [-9106] }), JSON.stringify({ Quality: 49, WarnInfos: [] }), '{}', 'broken']) {
    const f = fixture(); f.state.result.front.AdvancedInfo = AdvancedInfo;
    assert.equal((await f.main(f.input(await f.prepare()))).data.status, 'pending_review');
  }
});
test('家庭服务：同一图片不能冒充正反面，不发OCR', async () => {
  const f = fixture(); f.state.download = async () => FRONT;
  const result = await f.main(f.input(await f.prepare())); assert.equal(result.data.reviewReason, 'SAME_DOCUMENT_IMAGES');
  assert.equal(result.data.status, 'pending_review'); assert.equal(f.state.ocrCalls.length, 0);
});
test('家庭服务：空/超限/非图片下载转人工且不发OCR', async () => {
  for (const bytes of [Buffer.alloc(0), Buffer.alloc(5 * 1024 * 1024 + 1), Buffer.from('not-a-card-image')]) {
    const f = fixture(); f.state.download = async () => bytes;
    assert.equal((await f.main(f.input(await f.prepare()))).data.status, 'pending_review'); assert.equal(f.state.ocrCalls.length, 0);
  }
});
test('家庭服务：持久化绑定已识别内存字节摘要与长度', async () => {
  const f = fixture(); const p = await f.prepare(); await f.main(f.input(p)); const member = f.db.row('family_members', p.applicationId);
  assert.equal(member.imageEvidence.frontSha256, createHash('sha256').update(FRONT).digest('hex'));
  assert.equal(member.imageEvidence.backBytes, BACK.length);
  assert.equal(f.state.ocrCalls[0][0].equals(FRONT), true); assert.equal(f.state.ocrCalls[0][1].equals(BACK), true);
});
test('家庭服务：finalize事务失败保留处理中状态，不产生半条成员', async () => {
  const f = fixture(); const p = await f.prepare(); f.ocr.recognize = async () => { f.db.failCommits = 1; return recognized(); };
  assert.equal((await f.main(f.input(p))).code, 'FAMILY_SERVICE_UNAVAILABLE');
  assert.equal(f.db.rows('family_members').length, 0); assert.equal(f.db.row('family_applications', p.applicationId).state, 'processing');
});
test('家庭服务：基础设施错误不回显原始敏感异常', async () => {
  const main = createMain({ cloud: { getWXContext: () => CONTEXT }, db: { collection() { throw new Error('SYNTHETIC_PRIVATE_DATABASE_DETAIL'); } } });
  const result = await main({ action: 'list' }); assert.equal(result.code, 'FAMILY_SERVICE_UNAVAILABLE');
  assert.equal(JSON.stringify(result).includes('SYNTHETIC_PRIVATE'), false);
});
test('家庭服务：原始OCR字段不完整或出生日期未来不通过', () => {
  assert.equal(review(null, { name: '合成成员', idNumber: DOC, now: NOW }), 'OCR_INCOMPLETE');
  assert.equal(review(recognized(), { name: '合成成员', idNumber: DOC, now: Date.parse('1980-01-01') }), 'VALIDITY_INVALID');
});

function sdkFixture(envOverrides = {}) {
  const state = { loads: 0, constructors: [], requests: [] };
  const env = { FAMILY_OCR_ENABLED: 'true', TENCENTCLOUD_SECRETID: 'synthetic-role-id', TENCENTCLOUD_SECRETKEY: 'synthetic-role-key', TENCENTCLOUD_SESSIONTOKEN: 'synthetic-role-token', ...envOverrides };
  const adapter = createOcrAdapter({ env, loadSdk: () => { state.loads++;
    return { ocr: { v20181119: { Client: class {
      constructor(config) { state.constructors.push(config); }
      async IDCardOCR(request) { state.requests.push(request); return request.CardSide === 'FRONT' ? recognized().front : recognized().back; }
    } } } };
  } });
  return { state, env, adapter };
}
test('家庭OCR适配：默认关闭且缺任一短期凭据均零SDK加载', async () => {
  for (const patch of [{ FAMILY_OCR_ENABLED: '' }, { TENCENTCLOUD_SECRETID: '' }, { TENCENTCLOUD_SECRETKEY: '' }, { TENCENTCLOUD_SESSIONTOKEN: '' }]) {
    const f = sdkFixture(patch); assert.equal(f.adapter.configured, false); await assert.rejects(f.adapter.recognize(FRONT, BACK), /OCR_UNCONFIGURED/); assert.equal(f.state.loads, 0);
  }
});
test('家庭OCR适配：固定官方接口、两面字节及无纠正补齐', async () => {
  const f = sdkFixture(); const result = await f.adapter.recognize(FRONT, BACK);
  assert.deepEqual(f.state.requests.map(request => request.CardSide), ['FRONT', 'BACK']);
  assert.equal(f.state.requests[0].ImageBase64, FRONT.toString('base64')); assert.equal(f.state.requests[1].ImageBase64, BACK.toString('base64'));
  assert.equal(f.state.requests.every(request => request.EnableRecognitionRectify === false), true);
  assert.equal(f.state.constructors[0].profile.httpProfile.endpoint, 'ocr.tencentcloudapi.com'); assert.equal(f.state.constructors[0].credential.token, f.env.TENCENTCLOUD_SESSIONTOKEN);
  assert.equal(result.back.IdNum, '');
});
test('家庭OCR适配：SDK加载及构造异常均由业务层转人工，不伪造识别', async () => {
  for (const loadOcrSdk of [() => { throw new Error('synthetic-load-failure'); }, () => ({ ocr: { v20181119: { Client: class { constructor() { throw new Error('synthetic-constructor-failure'); } } } } })]) {
    const f = fixture({ env: sdkFixture().env, loadOcrSdk }); const result = await f.main(f.input(await f.prepare()));
    assert.equal(result.data.status, 'pending_review'); assert.equal(result.data.reviewReason, 'OCR_OR_IMAGE_UNAVAILABLE');
  }
});
