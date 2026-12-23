const config = require('../config/runtime');
const demo = require('./demo');
const clone = value => JSON.parse(JSON.stringify(value));
const isDemo = () => config.mode === 'demo';
let profile = null;
let authGeneration = 0;
let activeLogin = null;
const familyApplications = new Map();
const residentFacePreparations = new Map();
const pendingCredentialChanges = new Set();
const pendingUnlocks = new Set();
let unlockRequestSequence = 0;
const DOOR_COMMAND_STATES = ['QUEUED', 'CLAIMED', 'EXECUTING', 'COMMAND_ACCEPTED', 'DEVICE_REJECTED',
  'UNKNOWN_NO_RETRY', 'REPLAY_REJECTED', 'INVALID_COMMAND', 'INVALIDATED', 'EXPIRED'];
let demoConversations = clone(demo.conversations);
function unsupported(message) { return Promise.reject(new Error(message)); }
function loginRequired() {
  const error = new Error('请先登录后再操作');
  error.code = 'AUTH_REQUIRED';
  return error;
}
function isAuthenticated() {
  if (activeLogin) return false;
  if (isDemo()) return demo.profile && demo.profile.authenticated === true;
  return Boolean(profile && profile.authenticated === true && typeof profile._id === 'string'
    && profile._id.length > 0 && profile._id.length <= 256 && !/[\x00-\x20\x7f/\\]/.test(profile._id));
}
function getLoginEpoch() { return isAuthenticated() ? authGeneration : null; }
function requireAuthenticated() {
  if (!isAuthenticated()) throw loginRequired();
  return { generation: authGeneration, demo: isDemo() };
}
function assertSameLogin(stamp) {
  if (!stamp || stamp.generation !== authGeneration || stamp.demo !== isDemo() || !isAuthenticated()) throw loginRequired();
}
async function privateCall(name, data) {
  const stamp = requireAuthenticated();
  const result = await call(name, data);
  assertSameLogin(stamp);
  return result;
}
async function call(name, data = {}) {
  const doorAction = name === 'doorCommand' || name === 'unlock';
  if (isDemo()) throw new Error('演示模式不会调用云端服务');
  if (!config.cloudEnv) throw new Error('请先配置微信云开发环境');
  if (!wx.cloud || !wx.cloud.callFunction) throw new Error('当前环境不支持微信云开发');
  let response;
  try { response = await wx.cloud.callFunction({ name, data, config: {env:config.cloudEnv} }); }
  catch (error) {
    if (doorAction) throw new Error('开门失败');
    const code = error && (error.errCode || error.code);
    const hint = typeof code === 'number' || (typeof code === 'string' && /^-?\d+$/.test(code)) ? `，错误码 ${code}` : '';
    throw new Error(`[${name}] 服务连接失败${hint}，请检查云环境及该函数是否已部署`);
  }
  const result = response && response.result;
  if (!result || result.code !== 0) {
    const error = new Error(doorAction ? '开门失败' : (result && result.msg) || '服务返回异常');
    // 保留服务端错误码，页面才能按码区分「走既有审核渠道」与「其他明确错误」，
    // 不再依赖消息文案猜状态。code 只在非零时附加，成功路径不受影响。
    if (result && typeof result.code === 'string') error.code = result.code;
    throw error;
  }
  return result;
}

// ---- 入住＋人脸登记体验版：严格客户端字段白名单 ----
// 以下字段由服务端生成或判定；客户端入参一旦出现即本地抛错，绝不下发云端。
const CHECKIN_FACE_FORBIDDEN_FIELDS = [
  'approved', 'testMode', 'mode', 'validityMode', 'roomNo', 'roomId', 'houseId',
  'doorNo', 'employeeNo', 'validFrom', 'validTo', 'status',
  'openid', 'environment', 'projectId', 'buildingId', 'roomBindingId',
  'leaseSnapshotId', 'leaseRevision', 'configRevision', 'result',
  'decisionReasons', 'claimId', 'revision', 'siteVerification', 'deviceOutcome',
  'deviceKey', 'origin', 'username', 'password', 'pin', 'privateKey', 'cert'
];

// ---- 审核渠道错误码分类（C2）----
// 以下云端错误码表示当前账号/申请不在自动通过路径：页面据此展示既有审核渠道，
// 绝不显示成功、不受理状态或人脸入口。闭式集合，不吞并任务/配置/文件错误码。
// 码表按 A 路唯一接口清单（INTERFACES.md §5 错误码全表）对齐：
// - APPLICATION_FORBIDDEN：getMyTask 返回，申请不存在/不属于本人；
// - APPLICATION_NOT_APPROVED：createFaceTask 返回，申请未 auto_approved；
// - ACCOUNT_NOT_ALLOWED：清单 §5 注明 applyCheckin 路径不对外暴露（转为 code0
//   pending_review），但 createFaceTask 的事务复核仍可能以该码拒绝，防御性保留。
// 清单 §5 中不存在 APPLICATION_NOT_FOUND/APPLICATION_INVALID/APPLICATION_REVOKED/
// ACCOUNT_REVOKED，不得收录；新增码不得自动放行。
const REVIEW_CHANNEL_CODES = Object.freeze([
  'APPLICATION_FORBIDDEN', 'APPLICATION_NOT_APPROVED', 'ACCOUNT_NOT_ALLOWED',
]);

function isReviewChannelCode(code) {
  return typeof code === 'string' && REVIEW_CHANNEL_CODES.indexOf(code) !== -1;
}

function assertCheckinFaceInput(name, input, allowedFields) {
  if (input === undefined || input === null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) throw new Error(`[${name}] 入参必须是对象`);
  const fields = Array.isArray(allowedFields) ? allowedFields : [];
  Object.keys(input).forEach(key => {
    if (CHECKIN_FACE_FORBIDDEN_FIELDS.indexOf(key) !== -1) {
      throw new Error(`[${name}] 字段 ${key} 由服务端决定，客户端禁止提交`);
    }
    if (fields.indexOf(key) === -1) throw new Error(`[${name}] 不支持的字段 ${key}`);
  });
  return input;
}

async function callCheckinFace(data) {
  if (config.checkinFaceTestEntry === false) throw new Error('测试入住入口暂未开放');
  const stamp = requireAuthenticated();
  const result = await privateCall('checkinFaceTest', data);
  assertSameLogin(stamp);
  return result.data || {};
}

async function getCheckinFaceConfig(input) {
  assertCheckinFaceInput('getCheckinFaceConfig', input, []);
  return callCheckinFace({ action: 'getConfig' });
}

async function applyTestCheckin(input) {
  const payload = assertCheckinFaceInput('applyTestCheckin', input, ['applicationVersion']);
  if (config.checkinFaceTestEntry === false || config.allowResidentFaceOperations === false) throw new Error('测试人脸登记暂未开放，请联系物业');
  if (!payload.applicationVersion) throw new Error('[applyTestCheckin] 缺少服务端配置版本');
  return callCheckinFace({ action: 'applyCheckin', applicationVersion: payload.applicationVersion });
}

async function uploadTestFace(input) {
  assertCheckinFaceInput('uploadTestFace', input, ['applicationId', 'cloudPath', 'filePath']);
  if (config.checkinFaceTestEntry === false || config.allowResidentFaceOperations === false) throw new Error('测试人脸登记暂未开放，请联系物业');
  if (isDemo()) throw new Error('演示模式不会上传真实人脸照片');
  const authStamp = requireAuthenticated();
  const payload = input || {};
  if (!payload.applicationId) throw new Error('[uploadTestFace] 缺少入住申请标识');
  if (!payload.filePath) throw new Error('[uploadTestFace] 缺少本地照片路径');
  if (typeof payload.cloudPath !== 'string' || payload.cloudPath.indexOf('test-face/') !== 0) {
    throw new Error('[uploadTestFace] 上传路径必须由服务端下发');
  }
  if (!wx.cloud || !wx.cloud.uploadFile) throw new Error('当前环境不支持微信云存储上传');
  const response = await wx.cloud.uploadFile({
    cloudPath: payload.cloudPath,
    filePath: payload.filePath,
    config: { env: config.cloudEnv }
  });
  assertSameLogin(authStamp);
  const fileId = response && (response.fileID || response.fileId);
  if (!fileId) throw new Error('[uploadTestFace] 上传未返回 fileID');
  return fileId;
}

async function createFaceTask(input) {
  const payload = assertCheckinFaceInput('createFaceTask', input, ['applicationId', 'fileId', 'consent']);
  if (config.checkinFaceTestEntry === false || config.allowResidentFaceOperations === false) throw new Error('测试人脸登记暂未开放，请联系物业');
  if (!payload.applicationId) throw new Error('[createFaceTask] 缺少入住申请标识');
  if (!payload.fileId) throw new Error('[createFaceTask] 缺少上传文件标识');
  if (payload.consent !== true) throw new Error('[createFaceTask] 需要本人确认照片用途');
  return callCheckinFace({
    action: 'createFaceTask',
    applicationId: payload.applicationId,
    fileId: payload.fileId,
    consent: true
  });
}

async function getFaceTask(input) {
  if (input && typeof input === 'object') assertCheckinFaceInput('getFaceTask', input, ['applicationId']);
  const applicationId = typeof input === 'string' ? input : (input && input.applicationId);
  if (!applicationId) throw new Error('[getFaceTask] 缺少入住申请标识');
  return callCheckinFace({ action: 'getMyTask', applicationId });
}

function normalizeHouse(h) {
  return Object.assign({},h,{id:h.id||h._id,cover:h.cover||h.image||(h.images||[])[0]||'',images:h.images||(h.cover?[h.cover]:[])});
}
function usesQishanyuanPreset() {
  return config.mode === 'live' && config.testPropertyPreset === 'qishanyuan-test-v1';
}
function presetHouse(room) {
  return normalizeHouse(Object.assign({}, room, {
    isTestPreset: true, isPublic: false, canBook: false,
    floor: room.floorNumber, roomType: room.layoutName || '待配置',
    rentType: '待配置', price: room.price, area: room.area,
    priceText: '租金待配置', areaText: '面积待配置',
    cover: '', images: [], tags: ['栖山苑测试预设', '租金待配置']
  }));
}
function positivePage(value, fallback, maximum) {
  return Number.isSafeInteger(value) && value > 0 ? Math.min(value, maximum) : fallback;
}
function listPresetHouses(filters) {
  // 这是显式测试数据源，绝不在真实云端失败的 catch 中调用。
  const preset = require('../data/qishanyuan-test-preset');
  const options = filters && typeof filters === 'object' ? filters : {};
  let rows;
  if (options.id !== undefined) {
    const room = preset.getPublicRoom(options.id);
    rows = room ? [room] : [];
  } else rows = preset.listPublicRooms();
  rows = rows.map(presetHouse).filter(room => {
    if (options.community && room.community !== options.community) return false;
    if (options.roomType && options.roomType !== 'all') {
      const wanted = String(options.roomType);
      if (!room.rooms.startsWith(wanted) && room.roomType !== wanted && room.layoutCode !== wanted) return false;
    }
    if (options.rentType && options.rentType !== 'all') {
      const wanted = options.rentType === 'whole' ? '整租' : (options.rentType === 'share' ? '合租' : options.rentType);
      if (room.rentType !== wanted) return false;
    }
    if (options.priceMin !== undefined || options.priceMax !== undefined) {
      if (typeof room.price !== 'number' || !Number.isFinite(room.price)) return false;
      if (options.priceMin !== undefined && room.price < options.priceMin) return false;
      if (options.priceMax !== undefined && room.price >= options.priceMax) return false;
    }
    return true;
  });
  const page = positivePage(options.page, 1, Number.MAX_SAFE_INTEGER);
  const pageSize = positivePage(options.pageSize, 20, 500);
  return { houses: rows.slice((page - 1) * pageSize, page * pageSize), total: rows.length,
    page, pageSize, isTestPreset: true, presetId: preset.PRESET_ID };
}
async function listHouses(filters = {}) {
  if (usesQishanyuanPreset()) return listPresetHouses(filters);
  let result;
  if (isDemo()) {
    const rows=demo.houses.filter(h => h.isPublic !== true && (!filters.community||h.community===filters.community) && (filters.priceMin===undefined||h.price>=filters.priceMin) && (filters.priceMax===undefined||h.price<filters.priceMax) && (!filters.roomType||h.rooms.startsWith(String(filters.roomType))) && (!filters.rentType||filters.rentType==='all'||h.rentType===(filters.rentType==='whole'?'整租':'合租')));
    const page=filters.page||1,pageSize=filters.pageSize||20;
    result={houses:clone(rows.slice((page-1)*pageSize,page*pageSize)),total:rows.length,page,pageSize};
  } else result=(await call('getHouses',filters)).data;
  if (!result || !Array.isArray(result.houses)) throw new Error('房源数据格式异常');
  result.houses=result.houses.filter(h=>h.isPublic !== true).map(normalizeHouse);
  return result;
}
async function getHouse(id) {
  if (usesQishanyuanPreset()) {
    const room = require('../data/qishanyuan-test-preset').getPublicRoom(id);
    return room ? presetHouse(room) : null;
  }
  if (isDemo()) return clone(demo.houses.find(h=>h.isPublic !== true && (h.id===id || !id)) || null);
  if (!id) return null;
  // Revalidate visibility; a previously viewed rental may now be a public room.
  const result = await listHouses({id:String(id),page:1,pageSize:1});
  return clone(result.houses.find(h=>String(h.id)===String(id)) || null);
}
async function listContent(type) {
  if (isDemo()) return clone(type==='house'?demo.houses:demo.feed);
  const r=await call('contentList',{type});return r.data||[];
}
function getDefaultGate() {
  if (config.mode !== 'live') return null;
  const gate = config.defaultGate;
  if (!gate || typeof gate !== 'object' || Array.isArray(gate)
      || typeof gate.name !== 'string' || !gate.name.trim() || gate.name.length > 80
      || /[\x00-\x1f\x7f]/.test(gate.name)) return null;
  const deviceId = typeof gate.deviceId === 'string' && gate.deviceId.length <= 256
    && !/[\x00-\x20\x7f/\\]/.test(gate.deviceId) ? gate.deviceId : '';
  // Return a fresh presentation value, never a fabricated authorized device.
  return { name: gate.name, deviceId };
}
async function getAccessOverview() {
  if(isDemo())return {locks:clone(demo.locks),residences:[],residencesUnavailable:false};
  // Use permission-filtered devices, never account-wide listLocks.
  const stamp=requireAuthenticated();
  const r=await privateCall('getDevices');
  assertSameLogin(stamp);
  const data=r.data;
  if(!data || !Array.isArray(data.devices))throw new Error('门锁数据格式异常，请重试');
  return {
    locks:data.devices.filter(d=>d&&typeof d==='object'&&typeof d.deviceId==='string'&&d.deviceId&&d.platform!=='tuya').map(d=>{
      const lock = Object.assign({},d,{id:d.deviceId,address:d.location,status:d.status});
      if (config.allowResidentFaceOperations === false && lock.canEnrollFace === true) lock.canEnrollFace = false;
      if (config.allowLockCredentialOperations === false && lock.canManagePassword === true) lock.canManagePassword = false;
      return lock;
    }),
    residences:Array.isArray(data.residences)?clone(data.residences):[],
    residencesUnavailable:data.residencesUnavailable===true
  };
}
async function listLocks() { return (await getAccessOverview()).locks; }
function doorCommandData(data, expectedId) {
  if (!data || typeof data !== 'object' || Array.isArray(data)
      || typeof data.commandId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(data.commandId)
      || (expectedId !== undefined && data.commandId !== expectedId)
      || DOOR_COMMAND_STATES.indexOf(data.status) === -1) {
    throw new Error('开门结果暂未确认，请勿重复操作');
  }
  const result = { commandId: data.commandId, status: data.status,
    physicalStateVerified: false, retryAllowed: false };
  if (Number.isSafeInteger(data.expiresAt) && data.expiresAt > 0) result.expiresAt = data.expiresAt;
  return result;
}
async function getDoorCommandStatus(commandId, expectedLoginEpoch) {
  const stamp = requireAuthenticated();
  if (expectedLoginEpoch !== undefined && stamp.generation !== expectedLoginEpoch) throw loginRequired();
  if (typeof commandId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(commandId)) throw new Error('无效开门请求');
  const result = await privateCall('doorCommand', { action: 'getStatus', commandId });
  assertSameLogin(stamp);
  return doorCommandData(result.data, commandId);
}
async function unlockDevice(device) {
  if(isDemo())throw new Error('当前为设计演示，不会操作真实门锁');
  if(!config.allowDeviceOperations)throw new Error('暂时无法开门，请联系物业。');
  const stamp = requireAuthenticated();
  if (device && device.platform === 'tuya') throw new Error('当前产品不支持该门锁平台');
  const id=device&&device.deviceId;
  if(!id||String(id).startsWith('demo-'))throw new Error('无效门锁');
  if(pendingUnlocks.has(id))throw new Error('正在开门，请勿重复操作');
  pendingUnlocks.add(id);
  try {
    if (device.platform === 'hikvision') {
      const requestId = `req_${Date.now().toString(36)}_${(++unlockRequestSequence).toString(36)}_${Math.random().toString(36).slice(2,12)}`;
      const result = await privateCall('doorCommand', { action: 'request', deviceId: id, requestId });
      assertSameLogin(stamp);
      return { code: 0, data: doorCommandData(result.data), msg: '开门请求已提交，正在等待设备响应。' };
    }
    const requestId = `req_${Date.now().toString(36)}_${(++unlockRequestSequence).toString(36)}_${Math.random().toString(36).slice(2,12)}`;
    return await privateCall('unlock',{deviceId:id,requestId});
  } finally {pendingUnlocks.delete(id);}
}
async function listUnlockRecords() {
  if(isDemo())return clone(demo.records);
  const stamp=requireAuthenticated();
  const r=await privateCall('unlockRecords',{limit:20});
  assertSameLogin(stamp);
  if(!r.data || !Array.isArray(r.data.records))throw new Error('平台开门记录格式异常，请重试');
  return r.data.records.filter(x=>x&&x.source==='miniprogram'&&x.method==='remote').map(x=>{
    const labels = { queued:'请求已排队', claimed:'正在处理', executing:'正在处理', command_accepted:'指令成功' };
    const unresolved = ['queued','claimed','executing','unknown_no_retry','result_unknown'].includes(x.status);
    const rejected = ['device_rejected','replay_rejected','invalid_command','invalidated','expired','request_failed'].includes(x.status);
    const success=unresolved?null:x.status==='command_accepted'?true:rejected?false:typeof x.success==='boolean'?x.success:null;
    return {id:x.id,name:x.doorName,time:x.time,source:x.source,method:x.method,success,
      // Presentation only. Unknown receipts still have success === null.
      status:Object.hasOwn(labels,x.status)?labels[x.status]:(success === true ? '指令成功' : '开门失败')};
  });
}
async function listConversations() {
  if(isDemo())return clone(demoConversations);
  const stamp=requireAuthenticated();
  const r=await privateCall('messageList',{action:'conversations'});
  assertSameLogin(stamp);
  if(!Array.isArray(r.data))throw new Error('消息数据格式异常，请重试');
  return r.data.filter(c=>c&&typeof c==='object'&&typeof c._id==='string'&&c._id).map(c=>({id:c._id,name:typeof c.peerName==='string'?c.peerName:'物业会话',avatar:typeof c.peerAvatar==='string'?c.peerAvatar:'',lastMessage:typeof c.lastMsg==='string'?c.lastMsg:'',time:typeof c.lastTimeText==='string'?c.lastTimeText:'',unread:Number.isSafeInteger(c.unread)&&c.unread>0?c.unread:0}));
}
async function markRead(conversationId) {
  if(isDemo()){demoConversations.forEach(c=>{if(!conversationId||c.id===conversationId)c.unread=0;});return;}
  return privateCall('messageRead',conversationId?{conversationId}:{});
}
async function getMessages(conversationId,before) {
  if(!conversationId)throw new Error('缺少会话标识');
  if(isDemo())return {data:[{_id:'demo-msg',from:'peer',content:'您好，这里是本地设计演示。真实消息需连接微信云开发后查看。',timeText:'10:55',createdAt:1}],hasMore:false};
  return privateCall('messageList',{action:'messages',conversationId,...(before?{before}:{}),limit:30});
}
async function sendMessage(conversationId,content) {
  if(!content||!content.trim())throw new Error('请输入消息内容');
  if(content.trim().length>500)throw new Error('消息不能超过500字');
  if(isDemo())throw new Error('演示模式不会发送真实消息');
  return privateCall('messageSend',{conversationId,content:content.trim(),type:'text'});
}
function mapProfile(user) {
  return Object.assign({},user,{nickname:user.nickname||user.nickName||user.name||'业主用户',avatar:user.avatar||user.avatarUrl||'',propertyId:user.propertyId||'',community:user.community||'',house:user.house||((user.houses||[]).join('、')),points:user.points||0,coupons:user.couponsCount||0,orders:user.ordersCount||0,authenticated:true});
}
async function getProfile() { if(isDemo())return clone(demo.profile);return profile&&clone(profile); }
async function loginWithPhone(code) {
  if(isDemo())throw new Error('演示模式无需授权手机号');
  if(!code)throw new Error('未获得手机号授权');
  const generation = ++authGeneration;
  familyApplications.clear();
  residentFacePreparations.clear();
  activeLogin = { generation, kind: 'phone' };
  try {
    const r = await call('phoneLogin', { code });
    if (generation !== authGeneration) throw new Error('登录已取消，请重新操作');
    profile = mapProfile(r.userInfo || {});
    return clone(profile);
  } finally {
    if (activeLogin && activeLogin.generation === generation) activeLogin = null;
  }
}
function passwordBytes(value) {
  try { return encodeURIComponent(value).replace(/%[0-9a-f]{2}/gi, 'x').length; }
  catch (_) { return Infinity; }
}
function validatePasswordProfile(user) {
  const required = ['_id', 'role', 'houses', 'points'];
  const optional = ['name', 'nickname', 'avatar', 'phone', 'community', 'house', 'propertyId', 'couponsCount', 'ordersCount'];
  if (!user || typeof user !== 'object' || Array.isArray(user)) throw new Error('登录服务返回资料异常，请稍后重试');
  const clean = {};
  for (const key of Reflect.ownKeys(user)) {
    const descriptor = Object.getOwnPropertyDescriptor(user, key);
    if (typeof key !== 'string' || !required.concat(optional).includes(key)
        || !descriptor || !descriptor.enumerable || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) {
      throw new Error('登录服务返回资料异常，请稍后重试');
    }
    clean[key] = descriptor.value;
  }
  const safeText = (value, maximum) => typeof value === 'string' && value.length <= maximum && !/[\x00-\x1f\x7f]/.test(value);
  const safeId = value => typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\x00-\x20\x7f/\\]/.test(value);
  if (!required.every(key => Object.prototype.hasOwnProperty.call(clean, key))
      || !safeId(clean._id)
      || !['user', 'admin'].includes(clean.role)
      || !Array.isArray(clean.houses) || !clean.houses.every(safeId)
      || typeof clean.points !== 'number' || !Number.isFinite(clean.points) || clean.points < 0) {
    throw new Error('登录服务返回资料异常，请稍后重试');
  }
  for (const key of optional) {
    if (!Object.prototype.hasOwnProperty.call(clean, key)) continue;
    if (key === 'couponsCount' || key === 'ordersCount') {
      if (!Number.isSafeInteger(clean[key]) || clean[key] < 0) throw new Error('登录服务返回资料异常，请稍后重试');
    } else if (!safeText(clean[key], 512)) throw new Error('登录服务返回资料异常，请稍后重试');
  }
  clean.houses = clean.houses.slice();
  return clean;
}
async function loginWithPassword(input) {
  if (isDemo()) throw new Error('演示模式不会登录真实账号');
  const username = input && typeof input.username === 'string' ? input.username.trim().toLowerCase() : '';
  let password = input && typeof input.password === 'string' ? input.password : '';
  if (!/^[a-z0-9][a-z0-9._-]{3,31}$/.test(username)) throw new Error('账号需为4–32位字母、数字或._-');
  if (password.length < 8 || password.length > 128 || passwordBytes(password) > 256) throw new Error('密码需为8–128个字符，且不超过256字节');
  const generation = ++authGeneration;
  familyApplications.clear();
  residentFacePreparations.clear();
  activeLogin = { generation, kind: 'password' };
  try {
    const r = await call('accountLogin', { action: 'login', username, password });
    if (generation !== authGeneration) throw new Error('登录已取消，请重新操作');
    const user = validatePasswordProfile(r.userInfo);
    profile = mapProfile(user);
    return clone(profile);
  } catch (error) {
    if (error && error.code === 'AUTH_FAILED') error.message = '账号或密码不正确，或当前微信尚未关联该账号';
    if (error && error.code === 'SERVICE_UNAVAILABLE') error.message = '登录服务暂不可用，请稍后重试';
    throw error;
  } finally {
    password = '';
    if (activeLogin && activeLogin.generation === generation) activeLogin = null;
  }
}
function cancelPasswordLogin() {
  if (activeLogin && activeLogin.kind === 'password') {
    authGeneration += 1;
    familyApplications.clear();
    residentFacePreparations.clear();
    activeLogin = null;
  }
}
function logout(){authGeneration+=1;activeLogin=null;profile=null;familyApplications.clear();residentFacePreparations.clear();}
async function callFamily(data){
  const stamp=requireAuthenticated();
  try{return await privateCall('familyService',data);}
  catch(error){
    // A late rejection from a previous account must not log out the new account.
    if(error&&error.code==='AUTH_REQUIRED'&&stamp.generation===authGeneration)logout();
    throw error;
  }
}
async function getFamilyOverview(){
  requireAuthenticated();
  if(isDemo())return {rooms:[],members:clone(demo.family),reviewConfigured:false,uploadConfigured:false};
  const result=await callFamily({action:'list'});
  if(!result.data||!Array.isArray(result.data.members)||!Array.isArray(result.data.rooms))throw new Error('家庭成员数据格式异常，请重试');
  return result.data;
}
async function listFamily(){return (await getFamilyOverview()).members;}
function familyInput(input,fields){
  if(!input||typeof input!=='object'||Array.isArray(input))throw new Error('家庭成员资料格式无效');
  const clean={};
  for(const key of Reflect.ownKeys(input)){
    const descriptor=Object.getOwnPropertyDescriptor(input,key);
    if(typeof key!=='string'||fields.indexOf(key)===-1||!descriptor.enumerable||!Object.prototype.hasOwnProperty.call(descriptor,'value'))throw new Error('家庭成员资料包含不支持的字段');
    clean[key]=descriptor.value;
  }
  return clean;
}
async function prepareFamilyUpload(input){
  const stamp=requireAuthenticated();
  if(isDemo())throw new Error('演示模式不会添加家庭成员，未接入真实资料');
  const payload=familyInput(input,['houseId']);
  if(typeof payload.houseId!=='string'||!/^[A-Za-z0-9_-]{1,128}$/.test(payload.houseId)||payload.houseId==='public')throw new Error('请先选择本人已授权房屋');
  const result=await callFamily({action:'prepare',houseId:payload.houseId});
  assertSameLogin(stamp);
  const application=result.data;
  const match=application&&typeof application.frontCloudPath==='string'
    &&/^family-id\/([a-f0-9]{64})\/([a-f0-9]{32})\/front\.jpg$/.exec(application.frontCloudPath);
  if(!match||application.applicationId!==match[2]
    ||application.backCloudPath!==`family-id/${match[1]}/${match[2]}/back.jpg`
    ||typeof application.storageNamespace!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(application.storageNamespace)
    ||!Number.isSafeInteger(application.expiresAt)||application.expiresAt<=Date.now())throw new Error('家庭成员上传配置无效，请重新申请');
  const prepared={applicationId:application.applicationId,expiresAt:application.expiresAt,
    storageNamespace:application.storageNamespace,frontCloudPath:application.frontCloudPath,backCloudPath:application.backCloudPath};
  for(const [id,previous]of familyApplications)if(previous.expiresAt<=Date.now())familyApplications.delete(id);
  familyApplications.set(prepared.applicationId,Object.assign({},prepared,{stamp,houseId:payload.houseId,cloudEnv:config.cloudEnv,frontFileID:'',backFileID:''}));
  return Object.assign({},prepared);
}
function familyApplication(applicationId,stamp){
  assertSameLogin(stamp);
  const prepared=typeof applicationId==='string'&&familyApplications.get(applicationId);
  if(!prepared||prepared.stamp.generation!==stamp.generation||prepared.cloudEnv!==config.cloudEnv)throw new Error('请使用本次登录下发的成员上传申请');
  if(prepared.expiresAt<=Date.now()){
    familyApplications.delete(applicationId);
    const error=new Error('上传申请已过期，请重新选择证件');error.code='APPLICATION_EXPIRED';throw error;
  }
  return prepared;
}
async function uploadFamilyDocument(input){
  const stamp=requireAuthenticated();
  if(isDemo())throw new Error('演示模式不会上传身份证');
  const payload=familyInput(input,['applicationId','side','filePath','cloudPath']);
  const prepared=familyApplication(payload.applicationId,stamp);
  if(!['front','back'].includes(payload.side)||typeof payload.filePath!=='string'||!payload.filePath
    ||payload.filePath.length>4096||/[\x00-\x1f\x7f]/.test(payload.filePath)
    ||payload.cloudPath!==prepared[`${payload.side}CloudPath`])throw new Error('请使用服务端下发的身份证正反面上传路径');
  if(!wx.cloud||typeof wx.cloud.uploadFile!=='function')throw new Error('当前环境不支持身份证上传');
  const result=await wx.cloud.uploadFile({cloudPath:payload.cloudPath,filePath:payload.filePath,config:{env:config.cloudEnv}});
  assertSameLogin(stamp);
  familyApplication(payload.applicationId,stamp);
  const fileID=result&&(result.fileID||result.fileId);
  if(fileID!==`cloud://${prepared.storageNamespace}/${payload.cloudPath}`)throw new Error('身份证文件标识与本次申请不一致，请重新上传');
  prepared[`${payload.side}FileID`]=fileID;
  return fileID;
}
async function submitFamily(input){
  const stamp=requireAuthenticated();
  if(isDemo())throw new Error('演示模式不会添加家庭成员，未接入真实资料');
  const payload=familyInput(input,['applicationId','name','relationship','idNumber','frontFileID','backFileID','consent']);
  if(payload.consent!==true)throw new Error('请先确认家庭成员身份证资料用途');
  const prepared=familyApplication(payload.applicationId,stamp);
  if(!prepared.frontFileID||!prepared.backFileID||payload.frontFileID!==prepared.frontFileID||payload.backFileID!==prepared.backFileID)throw new Error('请上传本次申请对应的身份证正反面');
  const result=await callFamily(Object.assign({action:'submit'},payload));
  return result.data;
}
async function addFamily(input){return submitFamily(input);}
async function getProperty(){requireAuthenticated();return isDemo()?Promise.resolve(clone(demo.property)):unsupported('旧后端尚未提供住户房产详情接口');}
async function listMeters(type){
 requireAuthenticated();
 if(isDemo())return Promise.resolve(type==='water'?[]:[clone(demo.meter)]);
 return unsupported('旧水电表接口尚未按住户房产过滤，完成权限对接后开放');
}

// Resident access uses server-side lease/binding facts. These checks reduce
// accidental client sends; they never grant rights or replace backend checks.
function residentId(value) { return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value); }
function residentInput(value, fields) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) throw new Error('门禁请求格式无效');
  const copy = {};
  const descriptors = Object.getOwnPropertyDescriptors(value);
  for (const key of Reflect.ownKeys(descriptors)) {
    const d = descriptors[key];
    if (typeof key !== 'string' || !fields.includes(key) || !d.enumerable || !Object.hasOwn(d, 'value')) throw new Error('门禁请求包含不支持的字段');
    copy[key] = d.value;
  }
  return copy;
}
function residentAccessEnabled() { return config.mode === 'live' && config.allowDeviceOperations === true; }
function residentFaceEnabled() { return residentAccessEnabled() && config.allowResidentFaceOperations !== false; }
function lockCredentialEnabled() { return residentAccessEnabled() && config.allowLockCredentialOperations !== false; }
function propertyDetailsEnabled() { return isDemo(); }
function meterReadingsEnabled() { return isDemo(); }
function residentMutationGate(feature) {
  if (!residentAccessEnabled() || config[feature] === false) throw new Error('设备操作暂未开放，请联系物业');
  return requireAuthenticated();
}
function credentialView(data) {
  const statuses = ['COMMAND_ACCEPTED','DEVICE_REJECTED','UNKNOWN_NO_RETRY','INVALIDATED','EXPIRED','PREPARED','EXECUTING'];
  if (!data || !residentId(data.commandId) || !residentId(data.credentialId) || !statuses.includes(data.status)
      || !Number.isSafeInteger(data.revision) || data.revision < 0) throw new Error('门锁密码结果未确认，请勿重复提交');
  const view = { commandId: data.commandId, credentialId: data.credentialId, revision: data.revision,
    status: data.status, retryAllowed: false, physicalStateVerified: false };
  if (data.persistenceVerified === false) view.persistenceVerified = false;
  return view;
}
async function listLockCredentials(deviceId) {
  if (!lockCredentialEnabled()) throw new Error('房门改密暂未开放，请联系物业');
  if (!residentId(deviceId)) throw new Error('请选择已授权的房门');
  if (isDemo()) throw new Error('演示模式不会读取真实门锁密码');
  const result = await privateCall('lockCredentials', { action: 'list', deviceId });
  if (config.allowLockCredentialOperations === true && result.data?.residentChangeReady !== true)
    throw new Error('物业尚未确认房门改密服务配置，请联系物业。');
  const rows = result.data && result.data.credentials;
  if (!Array.isArray(rows) || rows.length > 100) throw new Error('门锁密码列表格式异常');
  return rows.map(row => {
    if (!row || !residentId(row.credentialId) || !Number.isSafeInteger(row.revision) || row.revision < 1
        || !['ACTIVE','REVOKED','REVOCATION_PENDING'].includes(row.status) || !Number.isSafeInteger(row.validFrom) || !Number.isSafeInteger(row.validTo)
        || row.validTo <= row.validFrom) throw new Error('门锁密码列表格式异常');
    return { credentialId: row.credentialId, revision: row.revision, status: row.status,
      validFrom: row.validFrom, validTo: row.validTo };
  });
}
async function changeLockCredential(input) {
  const stamp = residentMutationGate('allowLockCredentialOperations');
  const action = input && Object.getOwnPropertyDescriptor(input, 'action');
  const kind = action && Object.hasOwn(action, 'value') ? action.value : null;
  if (config.allowLockCredentialOperations === true && kind !== 'change') throw new Error('本版仅允许修改本人已有的房门密码');
  const fields = { add: ['action','deviceId','requestId','pin'],
    change: ['action','deviceId','credentialId','revision','requestId','pin'],
    delete: ['action','deviceId','credentialId','revision','requestId'] };
  if (typeof kind !== 'string' || !Object.hasOwn(fields, kind)) throw new Error('门锁密码操作无效');
  const payload = residentInput(input, fields[kind]);
  if (!residentId(payload.deviceId) || !residentId(payload.requestId)
      || (kind !== 'add' && (!residentId(payload.credentialId) || !Number.isSafeInteger(payload.revision) || payload.revision < 1))) throw new Error('门锁密码请求标识无效');
  if (kind !== 'delete' && (typeof payload.pin !== 'string' || !/^\d{6,10}$/.test(payload.pin))) throw new Error('门锁密码需为6–10位数字，具体能力以门锁为准');
  if (pendingCredentialChanges.has(payload.deviceId)) throw new Error('门锁密码正在处理，请勿重复提交');
  pendingCredentialChanges.add(payload.deviceId);
  try {
    assertSameLogin(stamp);
    const result = await privateCall('lockCredentials', payload);
    assertSameLogin(stamp);
    const view = credentialView(result.data);
    if (kind !== 'add' && view.credentialId !== payload.credentialId) throw new Error('门锁密码结果与请求不一致');
    return view;
  } finally { payload.pin = ''; pendingCredentialChanges.delete(payload.deviceId); }
}
async function getLockCredentialStatus(commandId) {
  if (!lockCredentialEnabled()) throw new Error('房门改密暂未开放，请联系物业');
  if (!residentId(commandId) || isDemo()) throw new Error('门锁密码请求标识无效');
  const result = await privateCall('lockCredentials', { action: 'getStatus', commandId });
  const view = credentialView(result.data);
  if (view.commandId !== commandId) throw new Error('门锁密码结果与请求不一致');
  return view;
}
const RESIDENT_FACE_STATES = ['AWAITING_UPLOAD','QUEUED','CLAIMED','EXECUTING','DEVICE_ENROLLMENT_CONFIRMED',
  'FAILED','UNKNOWN_NO_RETRY','INVALIDATED','EXPIRED'];
function residentFaceView(data) {
  if (!data || !residentId(data.taskId) || !RESIDENT_FACE_STATES.includes(data.status)
      || !Number.isSafeInteger(data.validFrom) || !Number.isSafeInteger(data.validTo) || data.validTo <= data.validFrom
      || !Number.isFinite(new Date(data.validFrom).getTime()) || !Number.isFinite(new Date(data.validTo).getTime())
      || !Number.isSafeInteger(data.expiresAt) || data.expiresAt < data.validFrom || data.expiresAt > data.validTo
      || data.dailyHours !== '24x7') throw new Error('人脸登记状态格式异常');
  return { taskId: data.taskId, status: data.status, validFrom: data.validFrom, validTo: data.validTo,
    expiresAt: data.expiresAt,
    dailyHours: '24x7', siteVerification: 'PENDING', biometricIdentityVerified: false, retryAllowed: false,
    revocationRequested: data.revocationRequested === true };
}
// A profile is shared across authorized gates. Never infer the selected gate from array order.
function usesFaceProfiles() { return config.residentFaceProtocol === 'profile-v1'; }
function faceGateView(data, deviceId, taskId, profileId) {
  if (!usesFaceProfiles()) return residentFaceView(data);
  if (!data || !residentId(data.profileId) || data.profileId !== 'pf_' + profile._id
      || (profileId && data.profileId !== profileId) || !Array.isArray(data.tasks)
      || !['AWAITING_UPLOAD','QUEUED'].includes(data.status) || typeof data.fileIdUploaded !== 'boolean')
    throw new Error('本人登记档案与当前账号不一致，请重新核对资格');
  const gates = new Set(), ids = new Set();
  for (const row of data.tasks) {
    if (!row || !residentId(row.deviceId) || !residentId(row.taskId) || gates.has(row.deviceId) || ids.has(row.taskId))
      throw new Error('门禁登记记录不完整或重复，请联系物业核对');
    gates.add(row.deviceId);
    ids.add(row.taskId);
  }
  const selected = data.tasks.find(row => row.deviceId === deviceId);
  if (!selected || (taskId && selected.taskId !== taskId)) throw new Error('当前大门的登记记录已变化，请重新核对资格');
  const view = residentFaceView(selected);
  if (view.status === 'AWAITING_UPLOAD' && (data.status !== 'AWAITING_UPLOAD' || data.fileIdUploaded
      || data.tasks.some(row => row.revocationRequested || row.status !== 'AWAITING_UPLOAD')))
    throw new Error('已有登记记录或设备状态变化，照片不会重复上传，请联系物业核对');
  return { ...view, profileId: data.profileId, gateCount: gates.size };
}
async function prepareResidentFace(input) {
  const stamp = residentMutationGate('allowResidentFaceOperations');
  const payload = residentInput(input, ['deviceId']);
  if (!residentId(payload.deviceId)) throw new Error('请选择已授权的大门');
  const request = usesFaceProfiles() ? { action: 'prepare' } : { action: 'prepare', deviceId: payload.deviceId };
  const result = await privateCall('residentFaceAccess', request);
  assertSameLogin(stamp);
  const data = result.data;
  const view = faceGateView(data, payload.deviceId);
  if (view.status === 'AWAITING_UPLOAD' && !view.revocationRequested) {
    const validPath = typeof data.cloudPath === 'string' && (usesFaceProfiles()
      ? /^resident-face\/[a-f0-9]{64}\/portrait\.jpg$/.test(data.cloudPath)
      : /^resident-face\/[a-f0-9]{64}\/[A-Za-z0-9_-]{1,128}\/portrait\.jpg$/.test(data.cloudPath)
        && data.cloudPath.split('/')[2] === view.taskId);
    if (!validPath || typeof data.storageNamespace !== 'string' || !Number.isSafeInteger(data.expiresAt)
        || !/^[A-Za-z0-9._-]{1,200}$/.test(data.storageNamespace)) throw new Error('人脸上传配置无效');
    residentFacePreparations.set(view.taskId, { stamp, cloudEnv: config.cloudEnv, cloudPath: data.cloudPath,
      deviceId: payload.deviceId, profileId: view.profileId,
      taskIds: usesFaceProfiles() ? data.tasks.map(row => row.taskId).sort() : [],
      storageNamespace: data.storageNamespace, validTo: Math.min(data.expiresAt, view.expiresAt, view.validTo), fileId: '' });
    view.cloudPath = data.cloudPath;
  } else residentFacePreparations.delete(view.taskId);
  return view;
}
function residentFacePreparation(taskId, stamp) {
  assertSameLogin(stamp);
  const prepared = residentFacePreparations.get(taskId);
  if (!prepared || prepared.cloudEnv !== config.cloudEnv || prepared.stamp.generation !== stamp.generation
      || prepared.validTo <= Date.now()) throw new Error('请重新确认本次登录的人脸登记资格');
  return prepared;
}
function cancelResidentFacePreparation(taskId) { residentFacePreparations.delete(taskId); }
async function uploadResidentFace(input) {
  const stamp = residentMutationGate('allowResidentFaceOperations');
  const payload = residentInput(input, ['taskId','filePath']);
  const prepared = residentFacePreparation(payload.taskId, stamp);
  if (typeof payload.filePath !== 'string' || !payload.filePath || payload.filePath.length > 4096
      || /[\x00-\x1f\x7f]/.test(payload.filePath)) throw new Error('照片路径无效');
  if (!wx.cloud || typeof wx.cloud.uploadFile !== 'function') throw new Error('当前环境不支持照片上传');
  if (prepared.uploadAttempted) throw new Error('本次照片上传已发起，请先查询状态，不要重复上传');
  prepared.uploadAttempted = true;
  const response = await wx.cloud.uploadFile({ cloudPath: prepared.cloudPath, filePath: payload.filePath, config: { env: config.cloudEnv } });
  residentFacePreparation(payload.taskId, stamp);
  const fileId = response && (response.fileID || response.fileId);
  if (fileId !== `cloud://${prepared.storageNamespace}/${prepared.cloudPath}`) throw new Error('照片返回标识与本次登记不一致');
  prepared.fileId = fileId;
  return fileId;
}
async function createResidentFaceTask(input) {
  const stamp = residentMutationGate('allowResidentFaceOperations');
  const payload = residentInput(input, ['taskId','fileId','consent']);
  const prepared = residentFacePreparation(payload.taskId, stamp);
  if (payload.consent !== true || !prepared.fileId || payload.fileId !== prepared.fileId) throw new Error('请确认本人照片用途并完成本次照片上传');
  const target = usesFaceProfiles() ? { profileId: prepared.profileId } : { taskId: payload.taskId };
  const result = await privateCall('residentFaceAccess', { action: 'create', ...target, fileId: payload.fileId, consent: true });
  assertSameLogin(stamp);
  const view = faceGateView(result.data, prepared.deviceId, payload.taskId, prepared.profileId);
  if (view.taskId !== payload.taskId) throw new Error('人脸登记结果与请求不一致');
  residentFacePreparations.delete(payload.taskId);
  return view;
}
async function getResidentFaceTask(taskId, deviceId, profileId) {
  if (!residentId(taskId) || isDemo()) throw new Error('人脸任务标识无效');
  if (usesFaceProfiles() && (!residentId(profileId) || !residentId(deviceId))) throw new Error('请重新核对本人登记档案');
  const result = await privateCall('residentFaceAccess', usesFaceProfiles() ? { action: 'get', profileId } : { action: 'get', taskId });
  const view = faceGateView(result.data, deviceId, taskId, profileId);
  const prepared = residentFacePreparations.get(taskId);
  if (usesFaceProfiles() && prepared) {
    const data = result.data;
    const currentIds = data.tasks.map(row => row.taskId).sort();
    if (prepared.cloudPath !== data.cloudPath || prepared.storageNamespace !== data.storageNamespace
        || JSON.stringify(prepared.taskIds) !== JSON.stringify(currentIds)) {
      cancelResidentFacePreparation(taskId);
      throw new Error('门禁范围或上传路径已变化，请重新核对资格');
    }
  }
  if (view.taskId !== taskId) throw new Error('人脸登记结果与请求不一致');
  return view;
}
async function listViewingSlots(houseId) {
  if (typeof houseId !== 'string' || !houseId) throw new Error('缺少房源标识');
  const result = await call('viewingAppointment', { action: 'listSlots', houseId });
  const data = result && result.data;
  if (!data || typeof data !== 'object' || Array.isArray(data) || !Array.isArray(data.slots)) {
    throw new Error('时段数据异常，请稍后重试');
  }
  const valid = data.slots.every(slot => slot && typeof slot === 'object'
    && typeof slot.slotId === 'string' && slot.slotId.length > 0
    && typeof slot.roomId === 'string' && typeof slot.houseId === 'string'
    && Number.isSafeInteger(slot.startAt) && slot.startAt > 0
    && Number.isSafeInteger(slot.endAt) && slot.endAt > slot.startAt
    && Number.isSafeInteger(slot.capacity) && slot.capacity >= 0
    && Number.isSafeInteger(slot.booked) && slot.booked >= 0
    && Number.isSafeInteger(slot.remaining) && slot.remaining >= 0);
  if (!valid) throw new Error('时段数据异常，请稍后重试');
  return { slots: data.slots };
}
async function bookViewing(slotId) {
  const stamp = requireAuthenticated();
  if (!slotId) throw new Error('请选择看房时间');
  const requestId = `view_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  const result = await privateCall('viewingAppointment', { action: 'book', slotId, requestId });
  assertSameLogin(stamp);
  return result.data;
}
async function myViewingAppointments() {
  const stamp = requireAuthenticated();
  const result = await privateCall('viewingAppointment', { action: 'myAppointments' });
  assertSameLogin(stamp);
  return result.data;
}
async function cancelViewing(appointmentId) {
  const stamp = requireAuthenticated();
  if (!appointmentId) throw new Error('缺少预约标识');
  const requestId = `viewcancel_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  const result = await privateCall('viewingAppointment', { action: 'cancel', appointmentId, requestId });
  assertSameLogin(stamp);
  return result.data;
}
async function reissueViewingPin(appointmentId) {
  const stamp = requireAuthenticated();
  if (!appointmentId) throw new Error('缺少预约标识');
  const requestId = `viewpin_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  const result = await privateCall('viewingAppointment', { action: 'reissuePin', appointmentId, requestId });
  assertSameLogin(stamp);
  return result.data;
}
module.exports={isDemo,isAuthenticated,getLoginEpoch,getDefaultGate,listContent,listHouses,getHouse,getAccessOverview,listLocks,unlockDevice,getDoorCommandStatus,listUnlockRecords,listConversations,markRead,getMessages,sendMessage,getProfile,loginWithPhone,loginWithPassword,cancelPasswordLogin,logout,getFamilyOverview,listFamily,prepareFamilyUpload,uploadFamilyDocument,submitFamily,addFamily,getProperty,listMeters,getCheckinFaceConfig,applyTestCheckin,uploadTestFace,createFaceTask,getFaceTask,isReviewChannelCode,REVIEW_CHANNEL_CODES,residentAccessEnabled,residentFaceEnabled,lockCredentialEnabled,propertyDetailsEnabled,meterReadingsEnabled,listLockCredentials,changeLockCredential,getLockCredentialStatus,prepareResidentFace,uploadResidentFace,createResidentFaceTask,getResidentFaceTask,cancelResidentFacePreparation,listViewingSlots,bookViewing,myViewingAppointments,cancelViewing,reissueViewingPin};
