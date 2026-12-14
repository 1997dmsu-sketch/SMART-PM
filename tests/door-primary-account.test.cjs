'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const guard = globalThis.__DSH_D_NETWORK_GUARD__;
assert.ok(guard, 'Preload the independent network guard');
const clean = guard.assertLoadTimeClean();
const { createMain } = require('../cloudfunctions/doorCommand');
const { createMain: createList } = require('../cloudfunctions/getDevices');
const { createMemoryStore } = require('../cloudfunctions/doorCommand/lib/store');
const { sha256 } = require('../cloudfunctions/doorCommand/lib/context');
const { accessSeed, trustedResidentFields } = require('./support/resident-access-fixtures.cjs');
test.after(() => guard.assertNoViolations(clean, 'isolated primary account fixtures'));

const C = 'door_commands', K = 'door_command_config';
const token = 'SYNTHETIC_ACCOUNT_RELAY_0000000000000';
const gate = { _id: 'fixture-entry', deviceId: 'qsy-gate-01', relayKey: 'qsy-relay-01',
  platform: 'hikvision', type: 'main', houseId: 'public', doorNo: 1, bindingRevision: 1, expectedModel: 'DS-K1T671BM' };
const primary = { _id: 'fixture-owner', _openid: 'fixture-wechat', ...trustedResidentFields, role: 'user' };
const other = { _id: 'fixture-second', _openid: 'fixture-alt', ...trustedResidentFields, role: 'admin' };
const rule = { deviceId: gate.deviceId, relayKey: gate.relayKey, deviceDocId: gate._id, doorNo: 1,
  bindingRevision: 1, expectedModel: gate.expectedModel, userDocId: primary._id, openid: primary._openid,
  appId: primary.wechatAppId, startsAt: 1000, revision: 5 };
const base = { _id: 'main', enabled: true, dispatchEnabled: true, revision: 5, ttlMs: 15000, claimTtlMs: 10000 };
const config = { ...base, primaryAccount: rule };
const pilot = { deviceId: rule.deviceId, relayKey: rule.relayKey, doorNo: 1, bindingRevision: 1,
  userDocId: rule.userDocId, openid: rule.openid, appId: rule.appId, startsAt: 1000, endsAt: 100000 };
const slot = 'active_' + sha256(gate.deviceId);

function fixture({ device = gate, document = config } = {}) {
  const state = { now: 5000, actor: primary, sequence: 0 };
  const seed = accessSeed(primary._id, device);
  // Both residents, including an administrator, otherwise qualify for this exact gate.
  seed.resident_access_heads.push({ ...seed.resident_access_heads[0], _id: other._id, userId: other._id, leaseIds: ['fixture-lease'] });
  seed.resident_leases.push({ ...seed.resident_leases[0], _id: 'fixture-lease', userId: other._id, contractId: 'fixture-contract' });
  seed.tenancy_contracts.push({ ...seed.tenancy_contracts[0], _id: 'fixture-contract', leaseId: 'fixture-lease', userId: other._id });
  const store = createMemoryStore({ ...seed, users: [primary,other], devices: [device],
    door_command_config: [document], resident_face_config: [{ _id:'main', enabled:true }],
    door_relays: [{ _id: device.relayKey, enabled: true, relayKey: device.relayKey,
      credentialRevision: 3, tokenHash: sha256(token), deviceIds:[device.deviceId] }] });
  const overrides = { store, now: () => state.now, randomId: () => 'fixture-sequence-' + (++state.sequence),
    cloud: { getWXContext: () => ({ OPENID: state.actor._openid, APPID: state.actor.wechatAppId }) } };
  const invoke = createMain(overrides), list = createList(overrides);
  const request = (requestId = 'fixture-req', extra = {}) => invoke({ action:'request', deviceId:device.deviceId, requestId, ...extra });
  const relay = (action, data = {}) => invoke({ action, relayKey:device.relayKey, token, ...data });
  const claim = () => relay('claim');
  const proof = c => ({ commandId:c.job.commandId, claimId:c.claimId, revision:c.revision });
  const begin = c => relay('begin',proof(c));
  const report = (c, extra = {outcome:'COMMAND_ACCEPTED',httpStatus:200,deviceStatusCode:1,subStatusCode:'ok'}) =>
    relay('report',{...proof(c),...extra});
  async function card() {
    const result = await list({});
    assert.equal(result.code,0); assert.equal(result.data.devices.length,1);
    return result.data.devices[0];
  }
  async function patch(table, key, changes) {
    await store.put(table,key,{...await store.get(table,key), ...changes});
  }
  const records = async () => ({ commands:await store.find(C,{},100), audit:await store.find('unlockRecords',{},100) });
  return {store,state,request,claim,begin,report,card,patch,records};
}
async function ok(call) { const r = await call; assert.equal(r.code,0,JSON.stringify(r)); return r.data; }
async function claimed(f) {
  const issued = await ok(f.request());
  const c = await ok(f.claim()); assert.equal(c.job.commandId,issued.commandId); return c;
}
async function reject(f, call) {
  const before = await f.records();
  const r = await call(); assert.notEqual(r.code,0,JSON.stringify(r));
  assert.deepEqual(await f.records(),before);
}

test('both independent function packages enforce identical account rules',()=>{
  const read = name => readFileSync(require.resolve('../cloudfunctions/' + name + '/lib/primary-account'));
  assert.deepEqual(read('getDevices'),read('doorCommand'));
});
test('existing resident can make separate fresh requests; no private tags exposed and no replay', async()=>{
  const f = fixture(); const seen = new Set();
  assert.equal((await f.card()).supportRemote,true);
  for(const requestId of ['first','second']) {
    const q = await ok(f.request(requestId));
    assert.ok(!seen.has(q.commandId)); seen.add(q.commandId);
    const c = await ok(f.claim()), b = await ok(f.begin(c)), receipt = await ok(f.report(b));
    assert.equal(receipt.status,'COMMAND_ACCEPTED'); assert.equal(receipt.physicalStateVerified,false);
    assert.equal(receipt.retryAllowed,false); assert.equal(c.job.commandId,q.commandId);
    assert.doesNotMatch(JSON.stringify([q,c,b,receipt,await f.card()]),/primaryAccount|primaryRequest|fixture-wechat|fixture-owner/);
    assert.equal(await f.store.get(C,slot),null);
    const done=await f.records(); assert.equal((await ok(f.request(requestId))).commandId,q.commandId);
    assert.deepEqual(await f.records(),done); assert.equal((await ok(f.claim())).job,null);
    f.state.now += 2000000; // Longer than a pilot window.
  }
});
test('dedicated card stays visible without remote action when its relay is unavailable or shared',async()=>{
  for (const change of [{ enabled:false }, { deviceIds:[] }, { deviceIds:['other'] },
    { deviceIds:[gate.deviceId,'other'] }, { relayKey:'another' }]) {
    const f = fixture();
    await f.patch('door_relays', gate.relayKey, change);
    const card = await f.card();
    assert.equal(card.supportRemote, false);
    assert.equal(card.canEnrollFace, true);
    assert.doesNotMatch(JSON.stringify(card), /relayKey|tokenHash|primaryAccount|fixture-wechat/);
    await reject(f,f.request);
  }
});
test('parallel requests and polls yield at most one command and one claim',async()=>{
  const f=fixture();
  const requests=await Promise.all([f.request('a'),f.request('b')]);
  assert.equal(requests.filter(r=>r.code===0).length,1);
  const claims=await Promise.all([f.claim(),f.claim()]);
  assert.equal(claims.filter(r=>r.data?.job).length,1);
  assert.equal((await f.store.find(C,{kind:'command'})).length,1);
});
test('non-owner remains otherwise eligible for this community; no elevation by role, payload or replay',async()=>{
  const f=fixture(); await ok(f.request()); f.state.actor=other;
  const card=await f.card(); assert.equal(card.supportRemote,false); assert.equal(card.canEnrollFace,true);
  await reject(f,f.request);
  for(const extra of [{primaryAccount:rule},{primaryAccountId:'spoofed'},{primaryRequestId:'spoofed'},{openid:rule.openid},{userInfo:{openId:rule.openid}}]) {
    await reject(f,()=>f.request('fake',extra));
  }
  f.state.actor={...other,_openid:'unregistered'}; await reject(f,f.request);
  f.state.actor={...primary,wechatAppId:'other-app'}; await reject(f,f.request);
});
for(const [label,document] of [
 ['missing',base],['malformed',{...base,primaryAccount:null}],['conflicting pilot',{...config,primaryPilot:pilot}],
 ['wrong pilot pair',{...base,primaryPilot:{...pilot,deviceId:'another'}}],
 ['misrouted pilot',{...base,primaryPilot:{...pilot,relayKey:'another'}}],
 ...Object.entries({deviceId:'another',deviceDocId:'another-doc',relayKey:'other',
  doorNo:2,bindingRevision:2,expectedModel:'unrelated',userDocId:other._id,openid:other._openid,appId:'other',
  startsAt:5001,revision:7,extra:true}).map(([field,v])=>[field,{...config,primaryAccount:{...rule,[field]:v}}])
]){
 test('gate disabled when scope is absent, invalid or mismatched: '+label,async()=>{
   const f=fixture({document});assert.equal((await f.card()).supportRemote,false);await reject(f,f.request);
   const claim=await f.claim();assert.ok(claim.code!==0||claim.data?.job===null);
 });
}
for(const [field,value] of [['deviceId','another'],['relayKey','another']]) {
 test('changing only '+field+' cannot fall through to generic service',async()=>{
   const f=fixture({device:{...gate,[field]:value},document:base});
   assert.equal((await f.card()).supportRemote,false);await reject(f,f.request);
 });
}
test('an unrelated gate keeps the original lease-based chain for other residents',async()=>{
  const f=fixture({device:{...gate,_id:'other-gate-doc',deviceId:'other-gate',relayKey:'other-relay'}});
  f.state.actor=other;assert.equal((await f.card()).supportRemote,true);
  const b=await ok(f.begin(await claimed(f)));await ok(f.report(b));
});
test('valid separate short pilot remains single-use on the reserved gate',async()=>{
  const f=fixture({document:{...base,primaryPilot:pilot}});
  assert.equal((await f.card()).supportRemote,true);
  f.state.actor=other;assert.equal((await f.card()).supportRemote,false);await reject(f,f.request);
  f.state.actor=primary;
  const b=await ok(f.begin(await claimed(f))); await ok(f.report(b));await reject(f,()=>f.request('again'));
  f.state.now=pilot.endsAt;assert.equal((await f.card()).supportRemote,false);
});
test('other pilot and primary account coexist on distinct gates',async()=>{
 const f=fixture({document:{...config,primaryPilot:{...pilot,relayKey:'isolated',deviceId:'separate',endsAt:2000}}});
 assert.equal((await f.card()).supportRemote,true); await claimed(f);
});
for (const stage of ['repeat','claim','begin']) {
 for (const [label, document] of [
   ['removed',base],['changed user',{...config,primaryAccount:{...rule,openid:other._openid}}],
   ['start time drift',{...config,primaryAccount:{...rule,startsAt:1001}}],
   ['new revision',{...config,revision:6,primaryAccount:{...rule,revision:6}}],
   ['pilot swap',{...base,primaryPilot:pilot}]
 ]) {
  test(stage+' closes on in-transaction scope change: '+label,async()=>{
    const f=fixture(), c=stage==='begin'?await claimed(f):await ok(f.request());
    const previous=f.store.transaction.bind(f.store);
    f.store.transaction=async work=>{await f.store.put(K,'main',document);return previous(work);};
    await reject(f,stage==='repeat'?f.request:stage==='claim'?f.claim:()=>f.begin(c));
  });
 }
}
test('claim reads only the active marker for this gate, never scans or writes historical records',async()=>{
  const f=fixture(); const old=[];
  for(const status of ['QUEUED','CLAIMED','EXECUTING','UNKNOWN_NO_RETRY']){
    const row={_id:'old-'+status,kind:'command',commandId:'old-'+status,deviceId:gate.deviceId,relayKey:gate.relayKey,status};
    await f.store.put(C,row._id,row);old.push(row);
  }
  const find=f.store.find.bind(f.store);f.store.find=(table,...args)=>{assert.notEqual(table,C);return find(table,...args);};
  assert.equal((await ok(f.claim())).job,null);
  const b=await ok(f.begin(await claimed(f)));await ok(f.report(b));
  for(const row of old) assert.deepEqual(await f.store.get(C,row._id),row);
});
for(const [field,value] of Object.entries({primaryAccountId:'old',primaryPilotId:'fake',primaryRequestId:'wrong',
  createdAt:999,expiresAt:50000,configRevision:4,userDocId:other._id,openid:other._openid,deviceDocId:'changed'})){
 test('wrong queued '+field+' never becomes a claim or frees the slot',async()=>{
   const f=fixture(),q=await ok(f.request());await f.patch(C,q.commandId,{[field]:value});
   await reject(f,f.claim);await reject(f,f.request);await reject(f,()=>f.request('new'));
 });
}
test('the exact request marker is necessary for both claim and begin',async()=>{
  for(const stage of ['claim','begin']){
    const f=fixture(),q=await ok(f.request()),c=stage==='begin'?await ok(f.claim()):null;
    const d=await f.store.get(C,q.commandId);
    await f.patch(C,d.primaryRequestId,{openid:other._openid});
    await reject(f,c?()=>f.begin(c):f.claim);
  }
});
test('revoked lease, disabled owner and unintended shared relay remain blocked',async()=>{
 for(const mutate of [f=>f.patch('resident_leases','synthetic-lease',{status:'ended'}),
  f=>f.patch('users',primary._id,{disabled:true}),f=>f.patch('door_relays',gate.relayKey,{deviceIds:[gate.deviceId,'other']})]){
   const f=fixture();await ok(f.request());await mutate(f);
   await reject(f,f.request);await reject(f,f.claim);
 }
});
test('retired scope only permits the same requester to read a matching unknown receipt without writes',async()=>{
  const f=fixture(), b=await ok(f.begin(await claimed(f)));
  const result=await ok(f.report(b,{outcome:'UNKNOWN_NO_RETRY',httpStatus:200,deviceStatusCode:1,subStatusCode:'ok'}));
  await f.store.put(K,'main',{...base,revision:6});
  const before=await f.records(), sequence=f.state.sequence;
  const old=await ok(f.request());
  assert.equal(old.commandId,result.commandId);
  assert.equal(old.status,'UNKNOWN_NO_RETRY');
  assert.equal(old.retryAllowed,false);
  assert.equal((await ok(f.claim())).job,null);
  await reject(f,()=>f.request('new-click'));
  f.state.actor=other;
  await reject(f,f.request);
  f.state.actor=primary;
  assert.deepEqual(await f.records(),before);
  assert.equal(f.state.sequence,sequence);
  await f.patch(C,result.commandId,{userDocId:other._id});
  await reject(f,f.request);
  await f.patch(C,result.commandId,{userDocId:primary._id,receipt:{outcome:'COMMAND_ACCEPTED'}});
  await reject(f,f.request);
});
test('retired scope cannot claim or return a previously queued request',async()=>{
  const f=fixture();await ok(f.request());
  await f.store.put(K,'main',base);
  const before=await f.records();
  assert.equal((await ok(f.claim())).job,null);
  await reject(f,f.request);
  assert.deepEqual(await f.records(),before);
});
test('terminal reports remain valid after scope was withdrawn and cannot reissue the job',async()=>{
 const f=fixture(),b=await ok(f.begin(await claimed(f)));await f.store.put(K,'main',base);
 const r=await ok(f.report(b));assert.equal(r.status,'COMMAND_ACCEPTED');
 assert.equal(await f.store.get(C,slot),null);await reject(f,f.request);
});
test('expired unclaimed task retires; claimed timeout keeps its own unknown marker',async()=>{
 const f=fixture();await ok(f.request());f.state.now+=15001;
 assert.equal((await ok(f.claim())).job,null);assert.equal(await f.store.get(C,slot),null);
 const q=await ok(f.request('next'));await ok(f.claim());f.state.now+=15001;
 assert.equal((await ok(f.claim())).job,null);
 assert.equal((await f.store.get(C,q.commandId)).status,'UNKNOWN_NO_RETRY');
 assert.equal((await f.store.get(C,slot)).commandId,q.commandId);
 await reject(f,()=>f.request('blocked'));
});
test('partial target conflict in a second pilot never joins a dedicated relay claim',async()=>{
 const f=fixture();await ok(f.request());
 await f.patch(K,'main',{primaryPilot:{...pilot,relayKey:'different'}});
 await reject(f,f.claim);await reject(f,f.request);assert.equal((await f.card()).supportRemote,false);
});
test('legacy active record without primary scope is untouched across request, claim and dedup',async()=>{
 const f=fixture(),q=await ok(f.request());
 const row=await f.store.get(C,q.commandId);delete row.primaryAccountId;delete row.primaryRequestId;
 await f.store.put(C,q.commandId,row);f.state.now+=20000;
 await reject(f,f.claim);await reject(f,f.request);await reject(f,()=>f.request('another'));
});
test('changing both router fields does not convert the configured device document into an unrestricted door',async()=>{
 const f=fixture({device:{...gate,deviceId:'another-gate',relayKey:'another-relay'}});
 await reject(f,f.request);assert.equal((await f.card()).supportRemote,false);
});
test('lease revoked after claim does not become an execution',async()=>{
 const f=fixture(),c=await claimed(f);
 await f.patch('tenancy_contracts','synthetic-contract',{status:'revoked'});
 assert.notEqual((await f.begin(c)).code,0);
 assert.notEqual((await f.store.get(C,c.job.commandId)).status,'EXECUTING');
});
test('user id, app id, relay and marker tampering after claim block begin',async()=>{
 for (const field of ['userDocId','appId','primaryAccountId','primaryRequestId']) {
   const f=fixture(),c=await claimed(f);
   await f.patch(C,c.job.commandId,{[field]:'changed'});
   await reject(f,()=>f.begin(c));
 }
 const f=fixture(),c=await claimed(f);
 await f.patch('door_relays',gate.relayKey,{enabled:false});
 await reject(f,()=>f.begin(c));
});
test('withdrawn scope before enqueue transaction never results in a generic request',async()=>{
 const f=fixture();const original=f.store.transaction;
 f.store.transaction=async work=>{await f.store.put(K,'main',base);return original(work);};
 await reject(f,f.request);
});
