'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const guard = globalThis.__DSH_D_NETWORK_GUARD__;
assert.ok(guard, 'preload tests/support/d-network-guard.cjs');
const baseline = guard.assertLoadTimeClean();
const { createMemoryStore, createCloudStore } = require('../cloudfunctions/unlock/lib/store');
const { deviceTarget } = require('../cloudfunctions/unlock/lib/access-policy');
const { createMain: unlockMain } = require('../cloudfunctions/unlock');
const { createMain: devicesMain } = require('../cloudfunctions/getDevices');
const { createMain: locksMain } = require('../cloudfunctions/listLocks');
const { createProvider } = require('../cloudfunctions/unlock/lib/provider');
const { TABLE } = require('../cloudfunctions/unlock/lib/service');
test.after(() => guard.assertNoViolations(baseline, 'legacy resident access synthetic suite'));
function fixture(options = {}) {
  const state = { now: 1000, mutations: 0, prepares: 0, ids: 0, context: { OPENID: 'wx-tenant', APPID: 'wx-app' } };
  const user = { _id: 'tenant', _openid: 'wx-tenant', wechatAppId: 'wx-app', role: 'user', phone: '13000000000', phoneBoundAt: 10, houses: [] };
  const unit = { _id: 'device-unit', deviceId: 'unit-102', type: 'unit', platform: 'ttlock', houseId: 'house-102', lockId: 102, gatewayId: 5, deviceName: '102房门', status: 'online' };
  const main = { _id: 'device-main', deviceId: 'gate', type: 'main', platform: 'hikvision', houseId: 'public', relayKey: 'relay', doorNo: 1, expectedModel: 'DS-K1T671BM', bindingRevision: 1 };
  const room = { _id: 'room-102', houseId: 'house-102', communityId: 'qsy', community: '栖山苑', roomNo: '102' };
  const lease = { _id: 'lease', userId: 'tenant', roomId: room._id, houseId: room.houseId, communityId: room.communityId,
    status: 'active', qualification: 'signed', revision: 1, validFrom: 500, validTo: 3000, contractId: 'contract', contractRevision: 1 };
  const contract = { _id: 'contract', leaseId: 'lease', userId: 'tenant', roomId: room._id, houseId: room.houseId, communityId: room.communityId,
    status: 'confirmed', qualification: 'signed', revision: 1, validFrom: 500, validTo: 3000, signedAt: 400, evidenceRef: 'synthetic-contract-evidence' };
  const seed = { users: [user], devices: [unit, main], rooms: [room], resident_leases: [lease], tenancy_contracts: [contract],
    resident_access_heads: [{ _id: user._id, userId: user._id, revision: 1, leaseIds: ['lease'] }],
    resident_device_bindings: [
      { _id: unit._id, schemaVersion: 1, enabled: true, revision: 1, deviceDocId: unit._id, deviceId: unit.deviceId, scope: 'unit', roomId: room._id, houseId: room.houseId, communityId: room.communityId, target: deviceTarget(unit) },
      { _id: main._id, schemaVersion: 1, enabled: true, revision: 1, deviceDocId: main._id, deviceId: main.deviceId, scope: 'main', roomId: null, houseId: 'public', communityId: room.communityId, target: deviceTarget(main) }],
    resident_access_config: [{ _id: 'main', revision: 1, enabled: true, remoteUnlockEnabled: true, passwordDispatchEnabled: true }],
    door_command_config: [{ _id: 'main', revision: 1, enabled: true, dispatchEnabled: true }],
    resident_face_config: [{ _id: 'main', enabled: true, dispatchEnabled: false }],
  };
  const store = createMemoryStore(seed);
  const cloud = { getWXContext: () => state.context };
  const provider = { async prepare(device) {
    state.prepares += 1;
    if (options.prepare) await options.prepare({ store, state, device });
    return { async execute(beforeSend) {
      await beforeSend(); state.mutations += 1;
      if (options.execute) return options.execute({ store, state, device });
      return { outcome: 'COMMAND_ACCEPTED' };
    } };
  } };
  const unlock = unlockMain({ cloud, store, provider: options.provider || provider, now: () => state.now, randomId: () => `command-${++state.ids}` });
  const getDevices = devicesMain({ cloud, store, now: () => state.now });
  async function patch(collection, id, fields) { await store.put(collection, id, { ...(await store.get(collection, id)), ...fields }); }
  return { state, store, cloud, user, unit, main, lease, contract, seed, unlock, getDevices, patch,
    request: (requestId = 'request-1', deviceId = unit.deviceId) => unlock({ deviceId, requestId }) };
}
test('active lease unlocks own unit even without client-owned houses projection', async () => {
  const f = fixture(); const result = await f.request();
  assert.equal(result.code, 0); assert.equal(result.data.status, 'COMMAND_ACCEPTED');
  assert.equal(result.data.physicalStateVerified, false); assert.equal(result.data.retryAllowed, false);
  assert.equal(f.state.mutations, 1);
  const audit = await f.store.get('unlockRecords', result.data.commandId);
  assert.equal(audit.success, true); assert.equal(audit.leaseId, 'lease');
});
test('request replay and simultaneous replay invoke exactly once', async () => {
  const f = fixture(); const results = await Promise.all([f.request(), f.request(), f.request()]);
  assert.equal(f.state.mutations, 1); assert.equal(f.state.prepares, 1);
  assert.equal(new Set(results.map(r => r.data.commandId)).size, 1);
  assert.equal((await f.request()).code, 0); assert.equal(f.state.mutations, 1);
});
test('different concurrent request IDs cannot compete for a single unresolved device slot', async () => {
  const f=fixture();const results=await Promise.all([f.request('one'),f.request('two')]);
  assert.equal(f.state.mutations,1);assert.equal(results.filter(x=>x.code==='DEVICE_COMMAND_UNRESOLVED').length,1);
});
test('reservation and audit write failure rolls back without provider preparation', async()=>{
  const f=fixture();const broken={...f.store,transaction:work=>f.store.transaction(tx=>work({...tx,put:async(c,id,v)=>{
    if(c==='unlockRecords')throw Error('synthetic audit failure');return tx.put(c,id,v);
  }}))};
  const main=unlockMain({cloud:f.cloud,store:broken,provider:{async prepare(){f.state.prepares++;throw Error('not reached');}},now:()=>f.state.now,randomId:()=> 'rolled-back'});
  const r=await main({deviceId:'unit-102',requestId:'rollback'});assert.equal(r.code,'ACCESS_SERVICE_UNAVAILABLE');
  assert.equal(await f.store.get(TABLE,'rolled-back'),null);assert.equal(f.state.prepares,0);
});
test('same requestId cannot target a different device', async () => {
  const f = fixture(); await f.request();
  assert.equal((await f.request('request-1', 'gate')).code, 'DEVICE_BINDING_INVALID');
  await f.store.put('devices', 'second', { ...f.unit, _id: 'second', deviceId: 'other-unit' });
  assert.equal((await f.request('request-1', 'other-unit')).code, 'REQUEST_ID_CONFLICT');
  assert.equal(f.state.mutations, 1);
});
for (const [label, mutate] of [
  ['registration alone', f => f.patch('resident_access_heads','tenant',{leaseIds:[]})],
  ['expired lease', f => { f.state.now=3000; }],
  ['not yet started', f => { f.state.now=499; }],
  ['revoked lease', f => f.patch('resident_leases','lease',{status:'revoked',revision:2})],
  ['cancelled contract', f => f.patch('tenancy_contracts','contract',{status:'revoked'})],
  ['wrong house', f => f.patch('resident_leases','lease',{houseId:'other-house'})],
  ['disabled user', f => f.patch('users','tenant',{disabled:true})],
  ['wrong app', f => { f.state.context.APPID='different-app'; }],
  ['missing context', f => { f.state.context={}; }],
  ['unverified phone', f => f.patch('users','tenant',{phoneBoundAt:null})],
  ['binding target drift', f => f.patch('devices','device-unit',{lockId:999})],
  ['disabled configuration', f => f.patch('resident_access_config','main',{remoteUnlockEnabled:false})],
  ['duplicate identity', f => f.store.put('users','duplicate',{...f.user,_id:'duplicate'})],
  ['duplicate device', f => f.store.put('devices','duplicate',{...f.unit,_id:'duplicate'})],
]) test(`rejects ${label} before provider preparation`, async () => {
  const f = fixture(); await mutate(f); const result = await f.request();
  assert.notEqual(result.code,0); assert.equal(f.state.prepares,0); assert.equal(f.state.mutations,0);
});
test('admin role does not bypass resident lease requirement', async () => {
  const f = fixture(); await f.patch('users','tenant',{role:'admin'}); await f.patch('resident_access_heads','tenant',{leaseIds:[]});
  assert.equal((await f.request()).code,'LEASE_REQUIRED'); assert.equal(f.state.mutations,0);
});
test('lease start instant is included', async () => { const f=fixture();f.state.now=500;assert.equal((await f.request()).code,0); });
for (const [label, prepare] of [
  ['expiration during token fetch', async ({state})=>{state.now=3000;}],
  ['revocation during token fetch', async ({store})=>{const lease=await store.get('resident_leases','lease');await store.put('resident_leases','lease',{...lease,status:'revoked',revision:2});}],
  ['configuration change during token fetch', async ({store})=>{await store.put('resident_access_config','main',{_id:'main',revision:2,enabled:true,remoteUnlockEnabled:true});}],
  ['clock rollback during token fetch',async({state})=>{state.now=999;}],
  ['head revision change during token fetch', async ({store})=>{const head=await store.get('resident_access_heads','tenant');await store.put('resident_access_heads','tenant',{...head,revision:2});}],
]) test(`${label} is rechecked before physical mutation`,async()=>{
  const f=fixture({prepare});const result=await f.request();assert.notEqual(result.code,0);assert.equal(f.state.prepares,1);assert.equal(f.state.mutations,0);
});
test('unknown provider outcome is durable and blocks all automatic retry',async()=>{
  const f=fixture({execute:async()=>({outcome:'UNKNOWN_NO_RETRY'})});
  const first=await f.request();assert.equal(first.code,'PLATFORM_RESULT_UNKNOWN');
  assert.equal((await f.request()).code,'PLATFORM_RESULT_UNKNOWN');
  assert.equal((await f.request('request-2')).code,'DEVICE_COMMAND_UNRESOLVED');assert.equal(f.state.mutations,1);
  assert.equal((await f.store.get('unlockRecords',first.data.commandId)).success,null);
});
test('transaction commit crossing lease end prevents the provider mutation',async()=>{
  const f=fixture();const transaction=f.store.transaction;let commits=0;
  f.store.transaction=async work=>{
    const result=await transaction(work);commits+=1;
    if(commits===2)f.state.now=3000; // EXECUTING audit committed, but no transport sent
    return result;
  };
  const r=await f.request();assert.equal(r.code,'COMMAND_EXPIRED');assert.equal(f.state.mutations,0);
  const command=await f.store.get(TABLE,r.data.commandId);assert.equal(command.status,'INVALIDATED');
});
test('provider exception after begin is unknown and does not invite retry',async()=>{
  const f=fixture({execute:async()=>{throw Error('private vendor detail');}});
  const r=await f.request();assert.equal(r.code,'PLATFORM_RESULT_UNKNOWN');assert.ok(!JSON.stringify(r).includes('private'));
});
test('device rejection is distinct from physical-state verification',async()=>{
  const f=fixture({execute:async()=>({outcome:'DEVICE_REJECTED'})});const r=await f.request();
  assert.equal(r.code,'DEVICE_REJECTED');assert.equal(r.data.physicalStateVerified,false);
});
test('client cannot add identity, target, method or lease facts',async()=>{
  for(const extra of [{openid:'other'},{houseId:'house-102'},{lockId:102},{validTo:999999},{method:'remote'}]){
    const f=fixture();assert.equal((await f.unlock({deviceId:'unit-102',requestId:'r',...extra})).code,'INVALID_INPUT');assert.equal(f.state.prepares,0);
  }
});
test('accessors and symbol input are rejected without invoking getters',async()=>{
  const f=fixture();let reads=0;const event={requestId:'r'};Object.defineProperty(event,'deviceId',{enumerable:true,get(){reads++;return 'unit-102';}});
  assert.equal((await f.unlock(event)).code,'INVALID_INPUT');assert.equal(reads,0);
  assert.equal((await f.unlock({deviceId:'unit-102',requestId:'r',[Symbol('hidden')]:1})).code,'INVALID_INPUT');
});
test('getDevices returns only valid own unit and community gate, no secrets or Bluetooth key',async()=>{
  const f=fixture();const r=await f.getDevices({});assert.equal(r.code,0);assert.equal(r.data.totalCount,2);
  const unit=r.data.devices.find(x=>x.deviceId==='unit-102');assert.equal(unit.canManagePassword,true);assert.equal(unit.supportBluetooth,false);
  const gate=r.data.devices.find(x=>x.deviceId==='gate');assert.equal(gate.canEnrollFace,true);
  assert.equal(gate.status,'unknown');assert.equal(r.data.residences[0].roomNo,'102');
  for(const key of ['lockData','lockId','gatewayId','platformDeviceId','relayKey','tokenHash'])assert.ok(!JSON.stringify(r).includes(`"${key}"`));
});
test('public gate cannot appear for a merely registered user',async()=>{
  const f=fixture();await f.patch('resident_access_heads','tenant',{leaseIds:[]});const r=await f.getDevices({});assert.equal(r.code,0);assert.deepEqual(r.data.devices,[]);
});
test('disabled global execution configuration cannot advertise unit mutations',async()=>{
  const f=fixture();await f.patch('resident_access_config','main',{enabled:false});const r=await f.getDevices({});
  const unit=r.data.devices.find(x=>x.deviceId==='unit-102');assert.equal(unit.canManagePassword,false);assert.equal(unit.supportRemote,false);
  assert.equal((await f.request()).code,'EXECUTION_DISABLED');assert.equal(f.state.prepares,0);
});
test('different community main gate and revoked contracts disappear',async()=>{
  const f=fixture();await f.patch('resident_device_bindings','device-main',{communityId:'other-community'});
  assert.equal((await f.getDevices({})).data.totalCount,1);await f.patch('tenancy_contracts','contract',{status:'revoked'});
  assert.equal((await f.getDevices({})).data.totalCount,0);
});
test('duplicate device listing fails closed rather than choosing an arbitrary one',async()=>{
  const f=fixture();await f.store.put('devices','other',{...f.unit,_id:'other'});assert.equal((await f.getDevices({})).code,'DEVICE_NOT_UNIQUE');
});
test('unrelated draft or malformed devices do not block valid lease-authorized doors',async()=>{
  const f=fixture();await f.store.put('devices','legacy-draft',{_id:'legacy-draft',platform:'unsupported'});
  await f.store.put('devices','malformed-device',{_id:'malformed-device',deviceId:'malformed',platform:'unsupported'});
  await f.store.put('resident_device_bindings','malformed-device',{_id:'malformed-device',enabled:true});
  const r=await f.getDevices({});assert.equal(r.code,0);assert.equal(r.data.totalCount,2);
});
test('device discovery does not swallow database failures as an empty result',async()=>{
  const f=fixture();const broken={...f.store,get:async(c,id)=>{if(c==='resident_device_bindings')throw Error('synthetic database outage');return f.store.get(c,id);}};
  const main=devicesMain({cloud:f.cloud,store:broken,now:()=>1000});assert.equal((await main({})).code,'ACCESS_SERVICE_UNAVAILABLE');
});
test('account inventories require trusted enabled unique admin and are registry-only redacted',async()=>{
  const f=fixture();const tt=locksMain({cloud:f.cloud,store:f.store});
  assert.equal((await tt({})).code,'PERMISSION_DENIED');await f.patch('users','tenant',{role:'admin'});
  await f.patch('devices','device-unit',{lockData:'sensitive-raw-key',_raw:{token:'private'}});
  const r=await tt({});assert.equal(r.code,0);assert.equal(r.data.providerQueried,false);assert.equal(r.data.source,'server_registry');
  assert.ok(!JSON.stringify(r).includes('sensitive'));assert.ok(!JSON.stringify(r).includes('_raw'));
  await f.patch('users','tenant',{disabled:true});assert.notEqual((await tt({})).code,0);
});
test('legacy direct vendor and offline key export routes never initialize SDK or invoke provider',async()=>{
  const direct=await require('../cloudfunctions/openTuyaLock').main({deviceId:'vendor-target'});
  const key=await require('../cloudfunctions/getLockKey').main({lockId:102});
  assert.equal(direct.code,'LEGACY_ROUTE_DISABLED');assert.equal(key.code,'OFFLINE_KEY_EXPORT_DISABLED');assert.equal(key.data,null);
});
test('TTLock provider runs auth then callback before one confirmed mutation without raw result leakage',async()=>{
  const calls=[];const store=createMemoryStore({sys_config:['ttlock_client_id','ttlock_client_secret','ttlock_username','ttlock_password_md5'].map((key,i)=>({_id:`cfg-${i}`,key,value:`synthetic-${key}`}))});
  const provider=createProvider({store,now:()=>1000,fetch:async(url,options)=>{
    calls.push({url,options});return {ok:true,status:200,json:async()=>url.endsWith('/token')?{access_token:'synthetic-access-token'}:{errcode:0,private:'not public'}};
  }});
  const prepared=await provider.prepare({platform:'ttlock',lockId:102});let authorized=false;
  const r=await prepared.execute(async()=>{authorized=true;assert.equal(calls.length,1);});
  assert.equal(authorized,true);assert.equal(calls.length,2);assert.equal(new URLSearchParams(calls[1].options.body).get('lockId'),'102');
  assert.deepEqual(r,{outcome:'COMMAND_ACCEPTED'});
});
test('provider callback denial emits no physical HTTP mutation',async()=>{
  let calls=0;const store=createMemoryStore({sys_config:['ttlock_client_id','ttlock_client_secret','ttlock_username','ttlock_password_md5'].map((key,i)=>({_id:`cfg-${i}`,key,value:'synthetic'}))});
  const provider=createProvider({store,fetch:async()=>{calls++;return {ok:true,status:200,json:async()=>({access_token:'synthetic-token'})};}});
  const prepared=await provider.prepare({platform:'ttlock',lockId:102});await assert.rejects(prepared.execute(async()=>{throw Error('LEASE_REVOKED');}),/LEASE_REVOKED/);assert.equal(calls,1);
});
test('Tuya is rejected by provider, unit authorization, listing and legacy inventory with zero requests',async()=>{
  let calls=0;const provider=createProvider({store:createMemoryStore({}),fetch:async()=>{calls++;throw Error('not reached');}});
  await assert.rejects(provider.prepare({platform:'tuya',platformDeviceId:'unsupported-target'}),{code:'PROVIDER_NOT_CONFIGURED'});
  assert.equal(calls,0);
  const f=fixture();await f.patch('devices','device-unit',{platform:'tuya',platformDeviceId:'unsupported-target'});
  assert.equal((await f.request()).code,'DEVICE_BINDING_INVALID');assert.equal(f.state.prepares,0);
  const devices=await f.getDevices({});assert.equal(devices.code,0);assert.ok(devices.data.devices.every(d=>d.platform!=='tuya'));
  assert.equal((await require('../cloudfunctions/listTuyaDevices').main({})).code,'LEGACY_ROUTE_DISABLED');
});
test('missing provider credentials cause no HTTP request',async()=>{
  let calls=0;const provider=createProvider({store:createMemoryStore({}),fetch:async()=>{calls++;throw Error('not reached');}});
  await assert.rejects(provider.prepare({platform:'ttlock',lockId:102}),{code:'CREDENTIALS_UNAVAILABLE'});assert.equal(calls,0);
});
test('HTTP200 without a TTLock business status is an unknown outcome',async()=>{
  const store=createMemoryStore({sys_config:['ttlock_client_id','ttlock_client_secret','ttlock_username','ttlock_password_md5'].map((key,i)=>({_id:`cfg-${i}`,key,value:'synthetic'}))});
  const provider=createProvider({store,fetch:async(url)=>({ok:true,status:200,json:async()=>url.endsWith('/token')?{access_token:'synthetic-token'}:{}})});
  const prepared=await provider.prepare({platform:'ttlock',lockId:102});assert.deepEqual(await prepared.execute(async()=>{}),{outcome:'UNKNOWN_NO_RETRY'});
});
test('CloudStore transaction unsupported fails closed with no serial fallback',()=>{
  assert.throws(()=>createCloudStore({collection(){throw Error('not called');}}),/TRANSACTION_UNAVAILABLE/);
});
