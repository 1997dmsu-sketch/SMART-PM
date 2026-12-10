'use strict';

const { createHash, randomBytes } = require('node:crypto');
const { types } = require('node:util');
const COLLECTIONS = Object.freeze({ users: 'users', rooms: 'rooms', applications: 'family_applications', members: 'family_members' });
const ID = /^[A-Za-z0-9_-]{1,128}$/;
const NAMESPACE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RELATIONS = Object.freeze(['配偶', '父母', '子女', '亲属', '其他']);
const MAX_IMAGE = 5 * 1024 * 1024;
const TTL = 30 * 60 * 1000;

class FamilyError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}
function fail(code, message) { throw new FamilyError(code, message); }
function only(input, fields) {
  if (!input || typeof input !== 'object' || types.isProxy(input) || Array.isArray(input)) fail('INVALID_INPUT', '申请参数无效');
  const clean = {};
  for (const key of Reflect.ownKeys(input)) {
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (typeof key !== 'string' || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')
      || (!fields.includes(key) && !['userInfo', 'tcbContext'].includes(key))) fail('INVALID_INPUT', '申请参数无效');
    // Only getWXContext establishes identity; platform envelope values are ignored.
    if (key !== 'userInfo' && key !== 'tcbContext') clean[key] = descriptor.value;
  }
  return clean;
}
function text(value, max) { return typeof value === 'string' && value.length > 0 && value.length <= max && !/[\x00-\x1f\x7f]/.test(value); }
function sha(value) { return createHash('sha256').update(value).digest('hex'); }
function fingerprint(room) {
  const fields = ['_id', 'houseId', 'communityName', 'community', 'communityId', 'building', 'buildingId', 'buildingName',
    'unit', 'room', 'roomNo', 'floorId', 'floorName', 'name', 'displayName', 'address', 'revision'];
  return sha(JSON.stringify(fields.map(key => room[key] === undefined ? null : room[key])));
}
async function get(store, collection, id) {
  try { return (await store.collection(collection).doc(id).get()).data || null; }
  catch (error) {
    if (error && ['DOCUMENT_NOT_EXISTS', 'NOT_FOUND', -1].includes(error.code ?? error.errCode)) return null;
    throw error;
  }
}
async function put(store, collection, id, value) {
  const { _id, ...data } = value;
  await store.collection(collection).doc(id).set({ data });
}
function roomView(room) {
  return { houseId: room.houseId, name: room.displayName || room.name
    || [room.communityName || room.community, room.building || room.buildingName, room.unit,
      room.floorName, room.room || room.roomNo].filter(Boolean).join(' ') || room.houseId };
}
function memberView(member) {
  return { id: member._id, name: member.name, relationship: member.relationship,
    houseId: member.houseId, roomName: member.roomName, idNumberMasked: member.idNumberMasked,
    status: member.status, reviewReason: member.reviewReason, createdAt: member.createdAt,
    authorized: false, accessStatus: '未申请门禁权限' };
}
// The logged-in owner themselves, shown first so the member list is never empty.
function selfView(user, rooms, faceStatus = 'unregistered') {
  const room = rooms[0] || {};
  return { id: user._id, name: '房主', relationship: '房主', houseId: room.houseId || '',
    roomName: room.name || '', idNumberMasked: '—', status: 'owner', authorized: true, accessStatus: '本人',
    faceStatus };
}
function dateKey(value) {
  if (typeof value !== 'string' || !/^\d{4}[./-]\d{2}[./-]\d{2}$/.test(value)) return null;
  const [year, month, day] = value.split(/[./-]/).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? year * 10000 + month * 100 + day : null;
}
function validIdNumber(value) {
  if (typeof value !== 'string' || !/^[1-9]\d{16}[\dX]$/.test(value) || !dateKey(`${value.slice(6, 10)}-${value.slice(10, 12)}-${value.slice(12, 14)}`)) return false;
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  const sum = weights.reduce((total, weight, index) => total + Number(value[index]) * weight, 0);
  return '10X98765432'[sum % 11] === value[17];
}
function currentDate(now) { return Number(new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10).replace(/-/g, '')); }
function review(result, { name, idNumber, now }) {
  const front = result && result.front;
  const back = result && result.back;
  if (!front || !back) return 'OCR_INCOMPLETE';
  if (front.Name !== name || front.IdNum !== idNumber) return 'DOCUMENT_MISMATCH';
  if (!text(back.Authority, 100)) return 'BACK_INCOMPLETE';
  const match = typeof back.ValidDate === 'string' && /^(\d{4}\.\d{2}\.\d{2})-(\d{4}\.\d{2}\.\d{2}|长期)$/.exec(back.ValidDate);
  if (!match) return 'VALIDITY_INVALID';
  const start = dateKey(match[1]);
  const end = match[2] === '长期' ? Infinity : dateKey(match[2]);
  const today = currentDate(now);
  if (!start || !end || start > today || end < today || end < start) return 'VALIDITY_INVALID';
  const birth = Number(idNumber.slice(6, 14));
  if (birth > today) return 'VALIDITY_INVALID';
  for (const response of [front, back]) {
    let info;
    try { info = typeof response.AdvancedInfo === 'string' ? JSON.parse(response.AdvancedInfo) : null; } catch { return 'OCR_QUALITY_UNVERIFIED'; }
    if (!info || !Array.isArray(info.WarnInfos) || !Number.isFinite(info.Quality) || info.Quality < 50) return 'OCR_QUALITY_UNVERIFIED';
    if (info.WarnInfos.length) return 'OCR_WARNING';
  }
  return '';
}
function bounded(promise, milliseconds = 20000) {
  let timer;
  return Promise.race([Promise.resolve(promise), new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('FAMILY_IO_TIMEOUT')), milliseconds);
  })]).finally(() => clearTimeout(timer));
}

class FamilyService {
  constructor({ db, cloud, config = {}, ocr = {}, now = Date.now, random = () => randomBytes(16).toString('hex') }) {
    this.db = db; this.cloud = cloud; this.config = config; this.ocr = ocr; this.now = now; this.random = random;
  }
  async identity(context) {
    if (!context || !ID.test(context.OPENID || '') || !ID.test(context.APPID || '')) fail('AUTH_REQUIRED', '请先登录');
    const rows = (await this.db.collection(COLLECTIONS.users).where({ _openid: context.OPENID }).limit(2).get()).data;
    if (!Array.isArray(rows) || rows.length !== 1 || !rows[0] || !ID.test(rows[0]._id || '')
      || (rows[0].wechatAppId && rows[0].wechatAppId !== context.APPID)) fail('AUTH_REQUIRED', '请先完成账号登录');
    return { user: rows[0], owner: sha(`${context.APPID}\0${context.OPENID}`), context };
  }
  async rooms(identity) {
    const houses = Array.isArray(identity.user.houses) ? [...new Set(identity.user.houses.filter(house => ID.test(house) && house !== 'public'))] : [];
    if (houses.length > 30) fail('ROOM_CONFIGURATION_INVALID', '房屋资料需物业核对');
    const rooms = [];
    for (const houseId of houses) {
      const rows = (await this.db.collection(COLLECTIONS.rooms).where({ houseId }).limit(2).get()).data;
      if (!rows || rows.length !== 1 || !ID.test(rows[0]._id || '')) fail('ROOM_CONFIGURATION_INVALID', '房屋资料需物业核对');
      rooms.push(rows[0]);
    }
    return rooms;
  }
  storageConfigured() { return typeof this.config.storageNamespace === 'string' && NAMESPACE.test(this.config.storageNamespace); }
  async handle(context, input) {
    const actions = { list: ['action'], prepare: ['action', 'houseId'], submit: ['action', 'applicationId', 'name', 'relationship', 'idNumber', 'frontFileID', 'backFileID', 'consent'] };
    input = only(input, [...new Set(Object.values(actions).flat())]);
    if (!Object.hasOwn(actions, input.action)) fail('INVALID_INPUT', '不支持的操作');
    input = only(input, actions[input.action]);
    const identity = await this.identity(context);
    if (input.action === 'list') {
      const rooms = await this.rooms(identity);
      const rows = (await this.db.collection(COLLECTIONS.members).where({ owner: identity.owner }).limit(100).get()).data || [];
      const roomViews = rooms.map(roomView);
      const faceProfile = await get(this.db, 'resident_face_profiles', `pf_${identity.user._id}`);
      let faceStatus = 'unregistered';
      if (faceProfile && faceProfile.fileId) {
        const taskRows = (await this.db.collection('resident_face_tasks').where({ profileId: faceProfile._id }).limit(100).get()).data || [];
        const confirmed = taskRows.length > 0 && taskRows.every(task => task && task.status === 'DEVICE_ENROLLMENT_CONFIRMED');
        faceStatus = confirmed ? 'registered' : 'pending';
      }
      return { rooms: roomViews, members: rows.map(memberView), self: selfView(identity.user, roomViews, faceStatus),
        uploadConfigured: this.storageConfigured(), reviewConfigured: this.ocr.configured === true,
        accessNotice: '资料审核与门禁授权分别办理，资料通过不会自动获得通行权限' };
    }
    if (input.action === 'prepare') return this.prepare(identity, input);
    return this.submit(identity, input);
  }
  async prepare(identity, input) {
    if (!this.storageConfigured()) fail('STORAGE_UNCONFIGURED', '证件上传尚未配置，请联系物业');
    const room = (await this.rooms(identity)).find(value => value.houseId === input.houseId);
    if (!room) fail('ROOM_FORBIDDEN', '只能为本人已授权房屋申请添加成员');
    const id = this.random();
    if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('INVALID_RANDOM');
    const now = this.now();
    const application = { owner: identity.owner, userId: identity.user._id, roomId: room._id, houseId: room.houseId,
      roomFingerprint: fingerprint(room), roomName: roomView(room).name, state: 'prepared',
      storageNamespace: this.config.storageNamespace, createdAt: now, expiresAt: now + TTL };
    // add() refuses collisions instead of overwriting an existing application.
    await this.db.collection(COLLECTIONS.applications).add({ data: { _id: id, ...application } });
    const prefix = `family-id/${identity.owner}/${id}`;
    return { applicationId: id, expiresAt: application.expiresAt, storageNamespace: application.storageNamespace,
      frontCloudPath: `${prefix}/front.jpg`, backCloudPath: `${prefix}/back.jpg` };
  }
  async checkBinding(store, identity, application) {
    if (!application || application.owner !== identity.owner || application.userId !== identity.user._id) fail('APPLICATION_FORBIDDEN', '无法访问该成员申请');
    const user = await get(store, COLLECTIONS.users, application.userId);
    const room = await get(store, COLLECTIONS.rooms, application.roomId);
    if (!user || user._openid !== identity.context.OPENID || (user.wechatAppId && user.wechatAppId !== identity.context.APPID)
      || !Array.isArray(user.houses) || !user.houses.includes(application.houseId)
      || !room || fingerprint(room) !== application.roomFingerprint) fail('ROOM_CHANGED', '房屋授权或资料已变化，请重新申请');
  }
  async image(fileID) {
    const response = await bounded(this.cloud.downloadFile({ fileID }));
    const bytes = response && response.fileContent;
    if (!Buffer.isBuffer(bytes) || bytes.length < 8 || bytes.length > MAX_IMAGE) throw new Error('DOCUMENT_IMAGE_INVALID');
    const jpeg = bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    const png = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'));
    if (!jpeg && !png) throw new Error('DOCUMENT_IMAGE_INVALID');
    return bytes;
  }
  async submit(identity, input) {
    const { applicationId, name, relationship, idNumber, frontFileID, backFileID } = input;
    if (!/^[a-f0-9]{32}$/.test(applicationId || '') || !text(name, 40) || name !== name.trim()
      || !RELATIONS.includes(relationship) || !validIdNumber(idNumber) || input.consent !== true) fail('INVALID_INPUT', '请填写正确姓名、身份证号、关系并确认用途');
    if (typeof this.db.runTransaction !== 'function') throw new Error('TRANSACTION_REQUIRED');
    const outcome = await this.db.runTransaction(async tx => {
      const application = await get(tx, COLLECTIONS.applications, applicationId);
      await this.checkBinding(tx, identity, application);
      if (!this.storageConfigured() || application.storageNamespace !== this.config.storageNamespace) fail('STORAGE_UNCONFIGURED', '证件上传配置已变化');
      const prefix = `cloud://${application.storageNamespace}/family-id/${identity.owner}/${applicationId}`;
      if (frontFileID !== `${prefix}/front.jpg` || backFileID !== `${prefix}/back.jpg`) fail('FILE_OWNERSHIP_MISMATCH', '证件不属于本次申请');
      if (application.state !== 'prepared') {
        const existing = await get(tx, COLLECTIONS.members, applicationId);
        if (existing) return { existing };
        fail('SUBMISSION_PROCESSING', '申请正在处理，请稍后刷新成员列表');
      }
      if (application.expiresAt <= this.now()) fail('APPLICATION_EXPIRED', '上传申请已过期，请重新选择证件');
      await put(tx, COLLECTIONS.applications, applicationId, { ...application, state: 'processing', submittedAt: this.now() });
      return { application };
    });
    if (outcome.existing) return memberView(outcome.existing);
    let reviewReason = 'OCR_UNCONFIGURED';
    let imageEvidence = null;
    try {
      const front = await this.image(frontFileID);
      const back = await this.image(backFileID);
      imageEvidence = { frontSha256: sha(front), backSha256: sha(back), frontBytes: front.length, backBytes: back.length };
      if (imageEvidence.frontSha256 === imageEvidence.backSha256) reviewReason = 'SAME_DOCUMENT_IMAGES';
      else if (this.ocr.configured === true) reviewReason = review(await bounded(this.ocr.recognize(front, back)), { name, idNumber, now: this.now() });
    } catch { reviewReason = 'OCR_OR_IMAGE_UNAVAILABLE'; }
    return this.db.runTransaction(async tx => {
      const application = await get(tx, COLLECTIONS.applications, applicationId);
      await this.checkBinding(tx, identity, application);
      if (application.state !== 'processing') fail('SUBMISSION_CHANGED', '申请状态已变化，请联系物业');
      const member = { _id: applicationId, owner: identity.owner, userId: identity.user._id,
        houseId: application.houseId, roomName: application.roomName, name, relationship,
        idNumberMasked: `${idNumber.slice(0, 3)}***********${idNumber.slice(-4)}`,
        frontFileID, backFileID, imageEvidence, status: reviewReason ? 'pending_review' : 'auto_approved',
        reviewReason, createdAt: this.now(), consentVersion: 'family-id-v1', consentAt: this.now(), accessGranted: false };
      await put(tx, COLLECTIONS.members, applicationId, member);
      await put(tx, COLLECTIONS.applications, applicationId, { ...application, state: 'submitted', completedAt: this.now() });
      return memberView(member);
    });
  }
}

module.exports = { FamilyService, FamilyError, COLLECTIONS, RELATIONS, validIdNumber, review, fingerprint };
