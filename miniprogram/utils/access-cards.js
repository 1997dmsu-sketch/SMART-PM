// Presentation cards never create device identities or permissions.
const GATE_TYPES = ['main', 'gate', 'entrance', 'community_gate'];
const BARRIER_TYPES = ['garage', 'barrier', 'parking', 'parking_gate', 'vehicle_gate'];
function identifier(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256
    && !/[\x00-\x20\x7f/\\]/.test(value);
}
function houseIdentifier(value) { return identifier(value) && value !== 'public'; }
function typeOf(record) { return record && typeof record.type === 'string' ? record.type.toLowerCase() : ''; }
function isBarrier(record) { return BARRIER_TYPES.indexOf(typeOf(record)) !== -1; }
function roomNumber(record) {
  if (!record || typeof record !== 'object') return '';
  const value = record.roomNo !== undefined ? record.roomNo : record.room;
  if (Number.isSafeInteger(value) && value > 0) return String(value);
  return typeof value === 'string' && value.length > 0 && value.length <= 32
    && /^[A-Za-z0-9\u4e00-\u9fff-]+$/.test(value) && !/待|未知|未绑定|未配置/.test(value) ? value : '';
}
function addressOf(record) {
  const value = record && record.address;
  return typeof value === 'string' && value.length > 0 && value.length <= 256
    && !/[\x00-\x1f\x7f]/.test(value) && !/待配置|待绑定|待完善|远程/.test(value) ? value : '栖山苑';
}
function resolveAuthorizedLock(locks, deviceId) {
  if (!Array.isArray(locks) || !identifier(deviceId)) return null;
  // Count both identity aliases, including inconsistent/malformed duplicates.
  const matches = locks.filter(record => record && typeof record === 'object'
    && (record.deviceId === deviceId || record.id === deviceId));
  return matches.length === 1 && matches[0].id === deviceId && matches[0].deviceId === deviceId
    ? matches[0] : null;
}
function uniqueRecord(locks, candidates) {
  if (candidates.length !== 1) return null;
  const record = candidates[0];
  return resolveAuthorizedLock(locks, record.deviceId) === record ? record : null;
}
function canOpenRemotely(record) {
  // Older lists omit this capability. A supplied flag must explicitly allow opening.
  return Boolean(record) && (!Object.prototype.hasOwnProperty.call(record, 'supportRemote') || record.supportRemote === true);
}
function card(key, kind, name, record, extra) {
  const canOpen = canOpenRemotely(record);
  return Object.assign({ key, kind, name, address: addressOf(record), canOpen,
    actionLabel: canOpen ? '开门' : '无权限', deviceId: canOpen ? record.deviceId : '' }, extra || {});
}
function getProfileResidences(profile) {
  const ownHouseIds = [];
  const residences = [];
  const houses = profile && Array.isArray(profile.houses) ? profile.houses : [];
  houses.forEach(value => {
    const houseId = typeof value === 'string' ? value : value && value.houseId;
    if (!houseIdentifier(houseId)) return;
    ownHouseIds.push(houseId);
    if (value && typeof value === 'object') residences.push({ houseId, roomNo: roomNumber(value) });
  });
  return { ownHouseIds, residences };
}
function getResidenceSummary(residences) {
  const rows = Array.isArray(residences) ? residences : [];
  const numbers = rows.filter(row => row && houseIdentifier(row.houseId)
    && rows.filter(other => other && other.houseId === row.houseId).length === 1).map(roomNumber).filter(Boolean);
  return numbers.length ? `栖山苑 · ${numbers.map(value => `${value}房`).join('、')}` : '我的房间';
}
function buildAccessCards(input) {
  const options = input && typeof input === 'object' ? input : {};
  const locks = Array.isArray(options.locks) ? options.locks.filter(row => row && typeof row === 'object') : [];
  const residences = Array.isArray(options.residences)
    ? options.residences.filter(row => row && typeof row === 'object' && houseIdentifier(row.houseId)) : [];
  const ownHouseIds = Array.isArray(options.ownHouseIds) ? options.ownHouseIds.filter(houseIdentifier) : [];
  const gateConfig = options.defaultGate;
  const hasConfiguredId = Boolean(gateConfig && typeof gateConfig === 'object'
    && Object.prototype.hasOwnProperty.call(gateConfig, 'deviceId') && gateConfig.deviceId !== '');
  const gate = hasConfiguredId ? resolveAuthorizedLock(locks, gateConfig.deviceId)
    : uniqueRecord(locks, locks.filter(record => record.houseId === 'public' && GATE_TYPES.indexOf(typeOf(record)) !== -1));
  const result = [card('gate', 'gate', '栖山苑大门', gate)];
  const houseIds = [...new Set(residences.map(row => row.houseId).concat(ownHouseIds))];
  houseIds.forEach((houseId, index) => {
    const rows = residences.filter(row => row.houseId === houseId);
    const profileMemberships = ownHouseIds.filter(value => value === houseId).length;
    const own = rows.length === 1 || (rows.length === 0 && profileMemberships === 1);
    const room = own ? uniqueRecord(locks, locks.filter(record => record.houseId === houseId && !isBarrier(record))) : null;
    const number = rows.length === 1 ? roomNumber(rows[0]) : own ? roomNumber(room) : '';
    result.push(card(`room:${index}`, 'room', number ? `栖山苑 ${number}房门` : '我的房间门', room, { houseId }));
  });
  if (!houseIds.length) result.push(card('room:empty', 'room', '我的房间门', null));
  // No trusted site-specific barrier binding exists; legacy public garages are not this barrier.
  result.push(card('barrier', 'barrier', '栖山苑道闸', null));
  return result;
}
module.exports = { buildAccessCards, resolveAuthorizedLock, canOpenRemotely, getResidenceSummary, getProfileResidences };
