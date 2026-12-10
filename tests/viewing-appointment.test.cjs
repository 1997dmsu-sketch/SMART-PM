'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createMemoryStore } = require('../cloudfunctions/viewingAppointment/lib/store');
const { createViewingService } = require('../cloudfunctions/viewingAppointment/lib/service');

const NOW = 1900000800000; // hour-aligned: offline passcodes are hour-granular
const APPID = 'wxd83b20cbba2a0b24';
const VIEWER = { _id: 'u-viewer', _openid: 'o_viewer', wechatAppId: APPID, phoneBoundAt: NOW - 10000,
  phone: '13502860239', role: 'user', houses: ['qsy-A102'] };
const ADMIN = { _id: 'u-admin', _openid: 'o_admin', wechatAppId: APPID, phoneBoundAt: NOW - 10000,
  phone: '13500000000', role: 'admin' };
const NO_PHONE = { _id: 'u-nophone', _openid: 'o_nophone', wechatAppId: APPID, role: 'user' };
const VIEWER_CTX = { OPENID: VIEWER._openid, APPID };
const ADMIN_CTX = { OPENID: ADMIN._openid, APPID };

function setup() {
  const store = createMemoryStore({
    users: [VIEWER, ADMIN, NO_PHONE],
    rooms: [{ _id: 'qsy-room-A102', houseId: 'qsy-A102', communityId: 'qsy', roomNo: 'A102' }],
    houses: [{ _id: 'qsy-house-A102', houseId: 'qsy-A102', title: '栖山苑 A102' }],
    devices: [{ _id: 'dev-36141641', deviceId: 'dev-36141641', platform: 'ttlock', type: 'unit',
      houseId: 'qsy-A102', lockId: 36141641, deviceName: 'A102房', enabled: true, status: 'online' }],
  });
  const calls = [];
  const ttlock = {
    async addPin(options) { calls.push({ op: 'add', ...options }); return { outcome: 'ACCEPTED', keyboardPwdId: `kp-${calls.length}` }; },
    async deletePin(options) { calls.push({ op: 'delete', ...options }); return { outcome: 'ACCEPTED' }; },
  };
  const service = createViewingService({ store, ttlock, now: () => NOW, randomPin: () => '123456' });
  return { store, calls, service };
}

const SLOT = { startAt: NOW + 3600000, endAt: NOW + 7200000 };

test('admin opens slots and listSlots exposes future capacity', async () => {
  const { service } = setup();
  const opened = await service.handle({ action: 'openSlots', roomId: 'qsy-room-A102', slots: [SLOT] }, ADMIN_CTX);
  assert.equal(opened.slots.length, 1);
  assert.equal(opened.slots[0].remaining, 1);
  const listed = await service.handle({ action: 'listSlots', houseId: 'qsy-A102' }, {});
  assert.equal(listed.slots.length, 1);
  assert.equal(listed.slots[0].slotId, opened.slots[0].slotId);
  // The rental page may link with the houses document id; resolve it to houseId.
  const byDocumentId = await service.handle({ action: 'listSlots', houseId: 'qsy-house-A102' }, {});
  assert.equal(byDocumentId.slots.length, 1);
  assert.equal(byDocumentId.slots[0].slotId, opened.slots[0].slotId);
});

test('viewer books a slot and receives a one-time temporary password', async () => {
  const { service, calls } = setup();
  const opened = await service.handle({ action: 'openSlots', roomId: 'qsy-room-A102', slots: [SLOT] }, ADMIN_CTX);
  const slotId = opened.slots[0].slotId;
  const booked = await service.handle({ action: 'book', slotId, requestId: 'req-1' }, VIEWER_CTX);
  assert.equal(booked.pin, '123456');
  assert.equal(booked.appointment.status, 'BOOKED');
  assert.equal(booked.appointment.lock.deviceId, 'dev-36141641');
  assert.equal(calls.filter(c => c.op === 'add').length, 1);
  const add = calls.find(c => c.op === 'add');
  assert.equal(add.lockId, 36141641);
  assert.equal(add.validFrom, SLOT.startAt);
  assert.equal(add.validTo, SLOT.endAt);
  assert.equal(Object.hasOwn(add, 'pin'), false, 'the adapter generates the offline passcode');
  const mine = await service.handle({ action: 'myAppointments' }, VIEWER_CTX);
  assert.equal(mine.appointments.length, 1);
  assert.equal(mine.appointments[0].pin.masked, '******');
  assert.equal(Object.hasOwn(mine.appointments[0].pin, 'keyboardPwdId'), false);
});

test('second booking for the same viewer and room is rejected', async () => {
  const { service } = setup();
  const opened = await service.handle({ action: 'openSlots', roomId: 'qsy-room-A102', slots: [SLOT] }, ADMIN_CTX);
  await service.handle({ action: 'book', slotId: opened.slots[0].slotId, requestId: 'r1' }, VIEWER_CTX);
  await assert.rejects(service.handle({ action: 'book', slotId: opened.slots[0].slotId, requestId: 'r2' }, VIEWER_CTX),
    /ALREADY_BOOKED/);
});

test('cancel revokes the password and frees the slot', async () => {
  const { service, calls, store } = setup();
  const opened = await service.handle({ action: 'openSlots', roomId: 'qsy-room-A102', slots: [SLOT] }, ADMIN_CTX);
  const slotId = opened.slots[0].slotId;
  const booked = await service.handle({ action: 'book', slotId, requestId: 'r1' }, VIEWER_CTX);
  const cancelled = await service.handle({ action: 'cancel', appointmentId: booked.appointment.appointmentId, requestId: 'r2' }, VIEWER_CTX);
  assert.equal(cancelled.status, 'CANCELLED');
  assert.equal(calls.filter(c => c.op === 'delete').length, 1);
  const slot = await store.get('viewing_slots', slotId);
  assert.equal(slot.booked, 0);
  const mine = await service.handle({ action: 'myAppointments' }, VIEWER_CTX);
  assert.equal(mine.appointments[0].status, 'CANCELLED');
});

test('reissue replaces the password and returns the new one', async () => {
  const { service, calls } = setup();
  const opened = await service.handle({ action: 'openSlots', roomId: 'qsy-room-A102', slots: [SLOT] }, ADMIN_CTX);
  const booked = await service.handle({ action: 'book', slotId: opened.slots[0].slotId, requestId: 'r1' }, VIEWER_CTX);
  const reissued = await service.handle({ action: 'reissuePin', appointmentId: booked.appointment.appointmentId, requestId: 'r2' }, VIEWER_CTX);
  assert.equal(reissued.pin, '123456');
  assert.equal(calls.filter(c => c.op === 'delete').length, 1);
  assert.equal(calls.filter(c => c.op === 'add').length, 2);
});

test('non-admin cannot open slots, phone-less viewer cannot book, past slots are rejected', async () => {
  const { service } = setup();
  await assert.rejects(service.handle({ action: 'openSlots', roomId: 'qsy-room-A102', slots: [SLOT] }, VIEWER_CTX),
    /PERMISSION_DENIED/);
  await assert.rejects(service.handle({ action: 'openSlots', roomId: 'qsy-room-A102', slots: [{ startAt: NOW - 7200000, endAt: NOW - 3600000 }] }, ADMIN_CTX),
    /SLOT_IN_PAST/);
  const opened = await service.handle({ action: 'openSlots', roomId: 'qsy-room-A102', slots: [SLOT] }, ADMIN_CTX);
  await assert.rejects(service.handle({ action: 'book', slotId: opened.slots[0].slotId, requestId: 'r1' }, { OPENID: NO_PHONE._openid, APPID }),
    /PHONE_REQUIRED/);
});

test('walk-in can book a slot already in progress and receives its current passcode', async () => {
  const { store, service, calls } = setup();
  const slotId = `slot_qsy-room-A102_${NOW - 3600000}`;
  await store.put('viewing_slots', slotId, { _id: slotId, roomId: 'qsy-room-A102', houseId: 'qsy-A102',
    communityId: 'qsy', startAt: NOW - 3600000, endAt: NOW + 3600000, capacity: 1, booked: 0, enabled: true });
  const booked = await service.handle({ action: 'book', slotId, requestId: 'r-in-progress' }, VIEWER_CTX);
  assert.equal(booked.appointment.status, 'BOOKED');
  assert.equal(booked.pin, '123456');
  const add = calls.find(c => c.op === 'add');
  assert.equal(add.validFrom, NOW - 3600000);
  assert.equal(add.validTo, NOW + 3600000);
});

test('TTLock offline passcode is returned to the viewer instead of a locally generated pin', async () => {
  const store = createMemoryStore({
    users: [VIEWER],
    rooms: [{ _id: 'qsy-room-A102', houseId: 'qsy-A102', communityId: 'qsy', roomNo: 'A102' }],
    devices: [{ _id: 'dev-36141641', deviceId: 'dev-36141641', platform: 'ttlock', type: 'unit',
      houseId: 'qsy-A102', lockId: 36141641, enabled: true }],
  });
  const ttlock = {
    async addPin() { return { outcome: 'ACCEPTED', keyboardPwdId: 'kp-offline', keyboardPwd: '654321' }; },
    async deletePin() { return { outcome: 'ACCEPTED' }; },
  };
  const service = createViewingService({ store, ttlock, now: () => NOW, randomPin: () => '123456' });
  const opened = await service.handle({ action: 'openSlots', roomId: 'qsy-room-A102', slots: [SLOT] }, {});
  const booked = await service.handle({ action: 'book', slotId: opened.slots[0].slotId, requestId: 'r1' }, VIEWER_CTX);
  assert.equal(booked.pin, '654321');
  assert.equal(booked.appointment.pin.masked, '******');
});

test('missing TTLock configuration still books but reports FAILED password', async () => {
  const store = createMemoryStore({
    users: [VIEWER],
    rooms: [{ _id: 'qsy-room-A102', houseId: 'qsy-A102', communityId: 'qsy', roomNo: 'A102' }],
    devices: [{ _id: 'dev-36141641', deviceId: 'dev-36141641', platform: 'ttlock', type: 'unit', houseId: 'qsy-A102', lockId: 36141641, enabled: true }],
  });
  const ttlock = {
    async addPin() { const error = new Error('TTLOCK_NOT_CONFIGURED'); error.code = 'TTLOCK_NOT_CONFIGURED'; throw error; },
    async deletePin() { return { outcome: 'ACCEPTED' }; },
  };
  const service = createViewingService({ store, ttlock, now: () => NOW, randomPin: () => '123456' });
  const opened = await service.handle({ action: 'openSlots', roomId: 'qsy-room-A102', slots: [SLOT] }, {});
  const booked = await service.handle({ action: 'book', slotId: opened.slots[0].slotId, requestId: 'r1' }, VIEWER_CTX);
  assert.equal(booked.pin, null);
  assert.equal(booked.pinStatus, 'FAILED');
});
