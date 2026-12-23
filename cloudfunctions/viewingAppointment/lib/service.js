'use strict';
const { createHash, randomInt, randomUUID } = require('node:crypto');

const COLLECTIONS = Object.freeze({ slots: 'viewing_slots', appointments: 'viewing_appointments',
  audit: 'viewing_access_audit', devices: 'devices', rooms: 'rooms', users: 'users', houses: 'houses' });
const MIN_SLOT_MS = 15 * 60 * 1000;
const MAX_SLOT_MS = 4 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const FIELDS = Object.freeze({
  openSlots: ['action', 'roomId', 'slots'],
  disableSlot: ['action', 'slotId'],
  listSlots: ['action', 'houseId'],
  book: ['action', 'slotId', 'requestId'],
  myAppointments: ['action'],
  cancel: ['action', 'appointmentId', 'requestId'],
  reissuePin: ['action', 'appointmentId', 'requestId'],
  adminList: ['action', 'roomId'],
  adminCancel: ['action', 'appointmentId', 'requestId'],
  cleanup: ['action'],
});
function fail(code) { throw Object.assign(new Error(code), { code }); }
function id(value) { return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value); }
function ts(value) { return Number.isSafeInteger(value) && value > 0; }
function pinOk(value) { return typeof value === 'string' && /^\d{6,10}$/.test(value); }
function digest(value) { return createHash('sha256').update(value).digest('hex'); }
function slotIdFor(roomId, startAt) { return `slot_${roomId}_${startAt}`; }
function apptIdFor(userId, slotId) { return `appt_${digest(`${userId}\0${slotId}`).slice(0, 40)}`; }
function auditIdFor() { return `audit_${randomUUID().replace(/-/g, '').slice(0, 32)}`; }

function input(event) {
  if (!event || typeof event !== 'object' || Array.isArray(event)) fail('INVALID_INPUT');
  const action = event.action;
  if (!Object.hasOwn(FIELDS, action)) fail('INVALID_ACTION');
  const ignored = ['userInfo', 'tcbContext'];
  if (Object.keys(event).some(key => !FIELDS[action].includes(key) && !ignored.includes(key))) fail('INVALID_INPUT');
  for (const key of ['roomId', 'slotId', 'houseId', 'appointmentId', 'requestId']) {
    if (Object.hasOwn(event, key) && !id(event[key])) fail('INVALID_INPUT');
  }
  return event;
}

function createViewingService({ store, ttlock, now = Date.now, randomPin } = {}) {
  if (!store || !['get', 'find', 'transaction'].every(key => typeof store[key] === 'function')) fail('INVALID_STORE');
  if (!ttlock || typeof ttlock.addPin !== 'function' || typeof ttlock.deletePin !== 'function') fail('INVALID_PROVIDER');
  const makePin = randomPin || (() => String(randomInt(100000, 1000000)));
  const clock = () => { const value = now(); if (!ts(value)) fail('CLOCK_UNAVAILABLE'); return value; };

  async function resolveActor(context) {
    const openid = context && context.OPENID;
    const appid = context && context.APPID;
    if (!id(openid) || !id(appid)) return null; // CLI/console operator
    const rows = await store.find('users', { _openid: openid }, 2);
    if (rows.length !== 1) fail('USER_IDENTITY_INVALID');
    const user = rows[0];
    if (!id(user._id) || user.wechatAppId !== appid || user.disabled === true || user.enabled === false) fail('USER_IDENTITY_INVALID');
    return user;
  }
  function requireAdmin(actor) { if (actor && actor.role !== 'admin') fail('PERMISSION_DENIED'); }
  function requireUser(actor, phone) {
    if (!actor) fail('WX_IDENTITY_REQUIRED');
    if (phone && !ts(actor.phoneBoundAt)) fail('PHONE_REQUIRED');
  }
  function sanitizeSlot(slot) {
    return { slotId: slot._id, roomId: slot.roomId, houseId: slot.houseId, startAt: slot.startAt,
      endAt: slot.endAt, capacity: slot.capacity, booked: slot.booked, remaining: Math.max(0, slot.capacity - slot.booked) };
  }
  function sanitizeAppointment(appointment) {
    const time = clock();
    return { appointmentId: appointment._id, slotId: appointment.slotId, roomId: appointment.roomId,
      houseId: appointment.houseId, startAt: appointment.startAt, endAt: appointment.endAt, status: appointment.status,
      lock: { deviceId: appointment.lock && appointment.lock.deviceId, lockName: appointment.lock && appointment.lock.lockName },
      pin: { status: appointment.pin && appointment.pin.status, validFrom: appointment.pin && appointment.pin.validFrom,
        validTo: appointment.pin && appointment.pin.validTo, masked: '******' },
      canCancel: appointment.status === 'BOOKED', canReissue: appointment.status === 'BOOKED' && time < appointment.endAt };
  }
  async function findLock(houseId) {
    const rows = await store.find('devices', { houseId }, 20);
    const units = rows.filter(device => device && device.platform === 'ttlock' && device.type === 'unit'
      && device.enabled !== false && device.disabled !== true && Number.isSafeInteger(device.lockId) && device.lockId > 0);
    if (units.length !== 1) fail('LOCK_NOT_BOUND');
    return units[0];
  }

  async function openSlots(event, actor) {
    if (!id(event.roomId)) fail('INVALID_INPUT');
    const room = await store.get(COLLECTIONS.rooms, event.roomId);
    if (!room || !id(room.houseId) || !id(room.communityId)) fail('ROOM_NOT_FOUND');
    if (!Array.isArray(event.slots) || !event.slots.length || event.slots.length > 100) fail('INVALID_SLOTS');
    const created = [];
    for (const item of event.slots) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) fail('INVALID_SLOT');
      const startAt = item.startAt, endAt = item.endAt;
      const capacity = item.capacity === undefined ? 1 : item.capacity;
      if (!ts(startAt) || !ts(endAt) || endAt - startAt < MIN_SLOT_MS || endAt - startAt > MAX_SLOT_MS) fail('INVALID_SLOT');
      // TTLock offline passcodes are hour-granular; a misaligned slot would
      // widen or shift the real validity window.
      if (startAt % HOUR_MS !== 0 || endAt % HOUR_MS !== 0) fail('SLOT_NOT_HOURLY');
      if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 10) fail('INVALID_CAPACITY');
      if (startAt <= clock()) fail('SLOT_IN_PAST');
      const slotId = slotIdFor(event.roomId, startAt);
      const existing = await store.get(COLLECTIONS.slots, slotId);
      if (existing) { created.push(existing); continue; }
      const slot = { _id: slotId, roomId: event.roomId, houseId: room.houseId, communityId: room.communityId,
        startAt, endAt, capacity, booked: 0, enabled: true, createdBy: actor ? actor._id : 'cli',
        createdAt: clock(), updatedAt: clock() };
      await store.put(COLLECTIONS.slots, slotId, slot);
      created.push(slot);
    }
    return { slots: created.map(sanitizeSlot) };
  }
  async function disableSlot(event) {
    const slot = await store.get(COLLECTIONS.slots, event.slotId);
    if (!slot) fail('SLOT_NOT_FOUND');
    await store.put(COLLECTIONS.slots, event.slotId, { ...slot, enabled: false, updatedAt: clock() });
    return { slotId: event.slotId, enabled: false };
  }
  // Slots are keyed by the house business id (`houseId`). Clients may pass either
  // that id or the houses document `_id`; resolve the latter through the houses
  // collection so both links work.
  async function resolveSlotHouseId(value) {
    const direct = await store.find(COLLECTIONS.slots, { houseId: value }, 1);
    if (direct.length) return value;
    const house = await store.get(COLLECTIONS.houses, value);
    if (house && id(house.houseId)) return house.houseId;
    return value;
  }
  async function listSlots(event) {
    if (!id(event.houseId)) fail('INVALID_INPUT');
    const houseId = await resolveSlotHouseId(event.houseId);
    const now = clock();
    if (typeof store.findSlots !== 'function') fail('SLOT_QUERY_UNAVAILABLE');
    const rows = await store.findSlots(COLLECTIONS.slots, houseId, now, 200);
    if (!Array.isArray(rows)) fail('SLOTS_RESULT_INVALID');
    // The store applies the houseId/enabled/endAt filters and startAt ordering
    // in the database query before limiting; re-check so a bad adapter cannot
    // leak stale or foreign rows into the response.
    const slots = rows.filter(slot => slot && slot.houseId === houseId && slot.enabled === true
      && typeof slot.endAt === 'number' && slot.endAt > now)
      .sort((a, b) => (a.startAt - b.startAt)
        || (String(a._id) < String(b._id) ? -1 : (String(a._id) > String(b._id) ? 1 : 0)))
      .slice(0, 200).map(sanitizeSlot);
    return { slots };
  }
  async function book(event, user) {
    const slot = await store.get(COLLECTIONS.slots, event.slotId);
    if (!slot || slot.enabled !== true) fail('SLOT_NOT_FOUND');
    // A walk-in may book a slot that is already in progress; the offline
    // passcode is valid for the remainder of the slot window.
    if (slot.endAt <= clock()) fail('SLOT_ENDED');
    const existing = await store.find(COLLECTIONS.appointments, { userId: user._id, roomId: slot.roomId, status: 'BOOKED' }, 5);
    if (existing.some(item => item && item.endAt > clock())) fail('ALREADY_BOOKED');
    if (slot.booked >= slot.capacity) fail('SLOT_FULL');
    const appointmentId = apptIdFor(user._id, event.slotId);
    const prior = await store.get(COLLECTIONS.appointments, appointmentId);
    if (prior && prior.status === 'BOOKED') {
      return { appointment: sanitizeAppointment(prior), pin: null,
        pinStatus: prior.pin && prior.pin.status ? prior.pin.status : 'UNKNOWN', replayed: true };
    }
    const device = await findLock(slot.houseId);
    const fallbackPin = makePin();
    if (!pinOk(fallbackPin)) fail('PIN_GENERATION_FAILED');
    // TTLock's offline passcode is hour-granular; slots are already aligned to
    // whole hours, so there is no extra grace window.
    const validFrom = slot.startAt;
    const validTo = slot.endAt;
    let result;
    try { result = await ttlock.addPin({ lockId: device.lockId, validFrom, validTo }); }
    catch (error) { result = { outcome: error && error.code === 'TTLOCK_NOT_CONFIGURED' ? 'NOT_CONFIGURED' : 'UNKNOWN_NO_RETRY' }; }
    const accepted = result && result.outcome === 'ACCEPTED';
    const pin = accepted ? (result.keyboardPwd || fallbackPin) : null;
    const appointment = { _id: appointmentId, slotId: event.slotId, roomId: slot.roomId, houseId: slot.houseId,
      communityId: slot.communityId, userId: user._id, openid: user._openid, phone: user.phone,
      startAt: slot.startAt, endAt: slot.endAt, status: 'BOOKED',
      lock: { deviceId: device.deviceId, lockId: device.lockId, lockName: device.deviceName || '' },
      pin: { status: accepted ? 'ISSUED' : 'FAILED', keyboardPwdId: accepted ? result.keyboardPwdId : null,
        validFrom, validTo, issuedAt: clock() },
      createdAt: clock(), updatedAt: clock() };
    try {
      await store.transaction(async tx => {
        const current = await tx.get(COLLECTIONS.slots, event.slotId);
        if (!current || current.enabled !== true || current.booked >= current.capacity || current.endAt <= clock()) fail('SLOT_UNAVAILABLE');
        await tx.put(COLLECTIONS.slots, event.slotId, { ...current, booked: current.booked + 1, updatedAt: clock() });
        await tx.put(COLLECTIONS.appointments, appointmentId, appointment);
        await tx.put(COLLECTIONS.audit, auditIdFor(), { appointmentId, action: 'book',
          outcome: accepted ? 'ACCEPTED' : (result && result.outcome) || 'UNKNOWN_NO_RETRY',
          errcode: result && result.errcode, errmsg: result && result.errmsg,
          keyboardPwdId: appointment.pin.keyboardPwdId, at: clock() });
      });
    } catch (error) {
      if (accepted) { try { await ttlock.deletePin({ lockId: device.lockId, keyboardPwdId: result.keyboardPwdId }); } catch (_) {} }
      throw error;
    }
    return { appointment: sanitizeAppointment(appointment), pin, pinStatus: appointment.pin.status };
  }
  async function myAppointments(user) {
    const rows = await store.find(COLLECTIONS.appointments, { userId: user._id }, 50);
    return { appointments: rows.sort((a, b) => b.startAt - a.startAt).map(sanitizeAppointment) };
  }
  async function cancel(event, actor, admin) {
    const appointment = await store.get(COLLECTIONS.appointments, event.appointmentId);
    if (!appointment) fail('APPOINTMENT_NOT_FOUND');
    if (!admin && appointment.userId !== actor._id) fail('PERMISSION_DENIED');
    if (appointment.status !== 'BOOKED') fail('APPOINTMENT_NOT_ACTIVE');
    let revoke = 'NONE';
    if (appointment.pin && appointment.pin.keyboardPwdId) {
      try {
        const result = await ttlock.deletePin({ lockId: appointment.lock.lockId, keyboardPwdId: appointment.pin.keyboardPwdId });
        revoke = result && result.outcome ? result.outcome : 'UNKNOWN_NO_RETRY';
      } catch (_) { revoke = 'UNKNOWN_NO_RETRY'; }
    }
    await store.transaction(async tx => {
      const current = await tx.get(COLLECTIONS.appointments, event.appointmentId);
      if (!current || current.status !== 'BOOKED') fail('APPOINTMENT_NOT_ACTIVE');
      const pinStatus = current.pin && current.pin.keyboardPwdId ? (revoke === 'ACCEPTED' ? 'REVOKED' : 'REVOKE_PENDING') : 'NONE';
      await tx.put(COLLECTIONS.appointments, event.appointmentId, { ...current, status: 'CANCELLED',
        pin: { ...(current.pin || {}), status: pinStatus }, updatedAt: clock() });
      const slot = await tx.get(COLLECTIONS.slots, current.slotId);
      if (slot && slot.booked > 0) await tx.put(COLLECTIONS.slots, current.slotId, { ...slot, booked: slot.booked - 1, updatedAt: clock() });
      await tx.put(COLLECTIONS.audit, auditIdFor(), { appointmentId: event.appointmentId, action: 'cancel', outcome: revoke, at: clock() });
    });
    return { appointmentId: event.appointmentId, status: 'CANCELLED', pinRevoked: revoke === 'ACCEPTED' };
  }
  async function reissuePin(event, user) {
    const appointment = await store.get(COLLECTIONS.appointments, event.appointmentId);
    if (!appointment) fail('APPOINTMENT_NOT_FOUND');
    if (appointment.userId !== user._id) fail('PERMISSION_DENIED');
    if (appointment.status !== 'BOOKED' || clock() >= appointment.endAt) fail('APPOINTMENT_NOT_ACTIVE');
    if (appointment.pin && appointment.pin.keyboardPwdId) {
      try { await ttlock.deletePin({ lockId: appointment.lock.lockId, keyboardPwdId: appointment.pin.keyboardPwdId }); } catch (_) {}
    }
    const fallbackPin = makePin();
    if (!pinOk(fallbackPin)) fail('PIN_GENERATION_FAILED');
    const result = await ttlock.addPin({ lockId: appointment.lock.lockId,
      validFrom: appointment.pin.validFrom, validTo: appointment.pin.validTo });
    if (!result || result.outcome !== 'ACCEPTED') fail('PIN_ISSUE_FAILED');
    const pin = result.keyboardPwd || fallbackPin;
    const next = { ...appointment, pin: { status: 'ISSUED', keyboardPwdId: result.keyboardPwdId,
      validFrom: appointment.pin.validFrom, validTo: appointment.pin.validTo, issuedAt: clock() }, updatedAt: clock() };
    await store.put(COLLECTIONS.appointments, event.appointmentId, next);
    await store.put(COLLECTIONS.audit, auditIdFor(), { appointmentId: event.appointmentId, action: 'reissue',
      outcome: 'ACCEPTED', errcode: result.errcode, errmsg: result.errmsg,
      keyboardPwdId: result.keyboardPwdId, at: clock() });
    return { appointment: sanitizeAppointment(next), pin };
  }
  async function adminList(event) {
    const filter = event.roomId ? { roomId: event.roomId } : {};
    const rows = await store.find(COLLECTIONS.appointments, filter, 200);
    return { appointments: rows.sort((a, b) => b.startAt - a.startAt).map(sanitizeAppointment) };
  }
  async function cleanup() {
    const rows = await store.find(COLLECTIONS.appointments, { status: 'BOOKED' }, 200);
    let expired = 0;
    for (const appointment of rows) {
      if (!appointment || appointment.endAt > clock()) continue;
      let revoke = 'NONE';
      if (appointment.pin && appointment.pin.keyboardPwdId) {
        try {
          const result = await ttlock.deletePin({ lockId: appointment.lock.lockId, keyboardPwdId: appointment.pin.keyboardPwdId });
          revoke = result && result.outcome ? result.outcome : 'UNKNOWN_NO_RETRY';
        } catch (_) { revoke = 'UNKNOWN_NO_RETRY'; }
      }
      await store.put(COLLECTIONS.appointments, appointment._id, { ...appointment, status: 'EXPIRED',
        pin: { ...(appointment.pin || {}), status: revoke === 'ACCEPTED' ? 'REVOKED' : (appointment.pin && appointment.pin.keyboardPwdId ? 'REVOKE_PENDING' : 'NONE') },
        updatedAt: clock() });
      expired += 1;
    }
    return { expired };
  }
  async function handle(event, context) {
    const accepted = input(event);
    const actor = await resolveActor(context);
    switch (accepted.action) {
      case 'openSlots': requireAdmin(actor); return openSlots(accepted, actor);
      case 'disableSlot': requireAdmin(actor); return disableSlot(accepted);
      case 'listSlots': return listSlots(accepted);
      case 'book': requireUser(actor, true); return book(accepted, actor);
      case 'myAppointments': requireUser(actor, false); return myAppointments(actor);
      case 'cancel': requireUser(actor, false); return cancel(accepted, actor, actor.role === 'admin');
      case 'reissuePin': requireUser(actor, false); return reissuePin(accepted, actor);
      case 'adminList': requireAdmin(actor); return adminList(accepted);
      case 'adminCancel': requireAdmin(actor); return cancel(accepted, actor, true);
      case 'cleanup': requireAdmin(actor); return cleanup();
      default: fail('INVALID_ACTION');
    }
  }
  return Object.freeze({ handle });
}
module.exports = { createViewingService, COLLECTIONS, FIELDS };
