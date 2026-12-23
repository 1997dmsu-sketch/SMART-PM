'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ROOT = path.resolve(__dirname, '..');
const guard = globalThis.__DSH_D_NETWORK_GUARD__;
assert.ok(guard, 'Preload the independent network guard before client business modules');
const guardBaseline = guard.assertLoadTimeClean();
test.after(() => guard.assertNoViolations(guardBaseline, 'resident client tests are pure synthetic'));
function moduleAt(relative, requires, globals = {}) {
  const filename = path.join(ROOT, relative);
  const module = { exports: {} };
  const names = ['require','module','exports',...Object.keys(globals)];
  vm.runInThisContext(`(function(${names.join(',')}){\n${fs.readFileSync(filename,'utf8')}\n})`, { filename })(
    id => { if (!Object.hasOwn(requires,id)) throw Error(`Unexpected import: ${id}`); return requires[id]; }, module, module.exports, ...Object.values(globals));
  return module.exports;
}
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }
const safeCommand = extra => ({ commandId:'command_one', credentialId:'credential_one',revision:1,status:'COMMAND_ACCEPTED', ...extra });
const safeFace = extra => ({ taskId:'face_one',status:'AWAITING_UPLOAD',validFrom:1,validTo:Date.now()+60000,expiresAt:Date.now()+30000,dailyHours:'24x7',
  cloudPath:`resident-face/${'a'.repeat(64)}/face_one/portrait.jpg`,storageNamespace:'synthetic-storage', ...extra });
async function fixture({ enabled = true, mode = 'live', respond = async () => safeCommand(), upload,
  faceEnabled, credentialEnabled } = {}) {
  const calls = []; const uploads = [];
  const config = { mode, cloudEnv: mode === 'live' ? 'synthetic-env' : '',allowDeviceOperations:enabled,
    allowResidentFaceOperations: faceEnabled, allowLockCredentialOperations: credentialEnabled };
  const wx = { cloud: {
    async callFunction(payload) {
      calls.push(payload);
      if (payload.name === 'phoneLogin') return { result: {code:0,userInfo:{_id:'synthetic_user',role:'user',houses:[],points:0}} };
      return { result: {code:0,data:await respond(payload)} };
    },
    async uploadFile(payload) { uploads.push(payload); return upload ? upload(payload) : { fileID:`cloud://synthetic-storage/${payload.cloudPath}` }; }
  } };
  const api = moduleAt('miniprogram/services/api.js', {'../config/runtime':config,'./demo':{conversations:[],profile:{authenticated:true},houses:[],locks:[]}}, {wx});
  if (mode === 'live') await api.loginWithPhone('synthetic-authorized-code');
  calls.length=0;
  return {api,calls,uploads,config};
}

test('physical password mutation uses exact contract and strips response secrets', async () => {
  const f=await fixture({respond:async payload=>{assert.equal(payload.data.pin,'123456');return safeCommand({pin:'not-for-client',providerCredentialId:'provider-private'});}});
  const view=await f.api.changeLockCredential({action:'add',deviceId:'room_lock',requestId:'request_one',pin:'123456'});
  assert.equal(f.calls.length,1); assert.equal(f.calls[0].name,'lockCredentials');
  assert.deepEqual(Object.keys(view).sort(),['commandId','credentialId','physicalStateVerified','retryAllowed','revision','status'].sort());
  assert.equal(view.physicalStateVerified,false); assert.equal(view.retryAllowed,false);
});
test('all physical PIN mutations are blocked before send while switch disabled or demo', async () => {
  for (const options of [{enabled:false},{mode:'demo'}]) {
    const f=await fixture(options);
    for (const action of ['add','change','delete']) {
      await assert.rejects(f.api.changeLockCredential({action,deviceId:'room_lock',requestId:'r',credentialId:'c',revision:1,pin:'123456'}),/设备操作暂未开放/);
    }
    assert.equal(f.calls.length,0); assert.equal(f.uploads.length,0);
    await assert.rejects(f.api.prepareResidentFace({deviceId:'main_gate'}),/设备操作暂未开放/);
    await assert.rejects(f.api.uploadResidentFace({taskId:'f',filePath:'/synthetic/p.jpg'}),/设备操作暂未开放/);
    await assert.rejects(f.api.createResidentFaceTask({taskId:'f',fileId:'f',consent:true}),/设备操作暂未开放/);
    assert.equal(f.calls.length,0);
  }
});
test('PIN operations reject unauthenticated callers with no send',async()=>{
  const f=await fixture(); f.api.logout();
  await assert.rejects(f.api.changeLockCredential({action:'add',deviceId:'d',requestId:'r',pin:'123456'}),/请先登录/);
  await assert.rejects(f.api.listLockCredentials('d'),/请先登录/);assert.equal(f.calls.length,0);
});

test('remote-door release permits door requests while face and PIN writes stay blocked', async () => {
  const f = await fixture({ faceEnabled: false, credentialEnabled: false, respond: async () => ({
    commandId: 'remote_door_one', status: 'QUEUED', physicalStateVerified: false, retryAllowed: false,
  }) });
  await assert.rejects(f.api.prepareResidentFace({deviceId:'main_gate'}), /设备操作暂未开放/);
  await assert.rejects(f.api.uploadResidentFace({taskId:'face_one',filePath:'/synthetic/portrait.jpg'}), /设备操作暂未开放/);
  await assert.rejects(f.api.createResidentFaceTask({taskId:'face_one',fileId:'synthetic',consent:true}), /设备操作暂未开放/);
  await assert.rejects(f.api.changeLockCredential({action:'add',deviceId:'unit',requestId:'request_one',pin:'123456'}), /设备操作暂未开放/);
  await assert.rejects(f.api.applyTestCheckin({applicationVersion:'synthetic-v1'}), /人脸登记暂未开放/);
  await assert.rejects(f.api.uploadTestFace({applicationId:'synthetic-app',cloudPath:'test-face/synthetic.jpg',filePath:'/synthetic/portrait.jpg'}), /人脸登记暂未开放/);
  await assert.rejects(f.api.createFaceTask({applicationId:'synthetic-app',fileId:'synthetic-file',consent:true}), /人脸登记暂未开放/);
  assert.equal(f.calls.length, 0);
  assert.equal(f.uploads.length, 0);
  await f.api.unlockDevice({ deviceId: 'main_gate', platform: 'hikvision' });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].name, 'doorCommand');
  assert.equal(f.calls[0].data.action, 'request');
});

test('remote-door release hides face and PIN entry capabilities without changing remote access', async () => {
  const f = await fixture({ faceEnabled: false, credentialEnabled: false, respond: async () => ({ devices: [
    {deviceId:'main_gate',platform:'hikvision',canEnrollFace:true,supportRemote:true},
    {deviceId:'unit',platform:'ttlock',canManagePassword:true,supportRemote:true},
  ] }) });
  const { locks } = await f.api.getAccessOverview();
  assert.equal(locks[0].canEnrollFace, false);
  assert.equal(locks[1].canManagePassword, false);
  assert.equal(locks.every(lock => lock.supportRemote === true), true);
});
test('PIN whitelist rejects server facts, getters, Symbols and unknown fields',async()=>{
  const f=await fixture(); const base={action:'add',deviceId:'d',requestId:'r',pin:'123456'};
  for(const field of ['houseId','userId','openid','validFrom','validTo','lockId','platform','approved']) await assert.rejects(f.api.changeLockCredential({...base,[field]:'forged'}),/不支持的字段/);
  let reads=0;
  const getter=Object.defineProperty({...base},'pin',{enumerable:true,get(){reads++;return '123456';}});
  await assert.rejects(f.api.changeLockCredential(getter),/不支持的字段/);assert.equal(reads,0);
  await assert.rejects(f.api.changeLockCredential({...base,[Symbol('hidden')]:'forged'}),/不支持的字段/);
  assert.equal(f.calls.length,0);
});
test('PIN validation and change/delete CAS are enforced before send',async()=>{
  const f=await fixture();
  for(const pin of ['12345','12345678901','abcdef',123456]) await assert.rejects(f.api.changeLockCredential({action:'add',deviceId:'d',requestId:'r',pin}),/6–10/);
  for(const revision of [0,-1,'1',1.5]) await assert.rejects(f.api.changeLockCredential({action:'delete',deviceId:'d',requestId:'r',credentialId:'c',revision}),/标识无效/);
  assert.equal(f.calls.length,0);
});
test('concurrent PIN operations on same device send once and UNKNOWN is not retried',async()=>{
  const pending=deferred(); const f=await fixture({respond:()=>pending.promise});
  const first=f.api.changeLockCredential({action:'add',deviceId:'d',requestId:'r1',pin:'123456'});
  await assert.rejects(f.api.changeLockCredential({action:'add',deviceId:'d',requestId:'r2',pin:'654321'}),/请勿重复/);
  pending.resolve(safeCommand({status:'UNKNOWN_NO_RETRY'}));
  assert.equal((await first).status,'UNKNOWN_NO_RETRY');assert.equal(f.calls.length,1);
});
test('credential reads only expose owned safe records and mismatched command response rejects',async()=>{
  const f=await fixture({respond:async p=>p.data.action==='list'?{credentials:[{credentialId:'c',revision:1,status:'ACTIVE',validFrom:1,validTo:2,pin:'hidden'}]}:safeCommand({commandId:'other'})});
  assert.deepEqual(await f.api.listLockCredentials('d'),[{credentialId:'c',revision:1,status:'ACTIVE',validFrom:1,validTo:2}]);
  await assert.rejects(f.api.getLockCredentialStatus('command_one'),/与请求不一致/);
});
test('late PIN response after login changes is rejected',async()=>{
  const pending=deferred(); const f=await fixture({respond:()=>pending.promise});
  const request=f.api.changeLockCredential({action:'add',deviceId:'d',requestId:'r',pin:'123456'});
  f.api.logout(); pending.resolve(safeCommand());await assert.rejects(request,/请先登录/);
});
test('password result retains incomplete persistence fact and unsafe list status rejects',async()=>{
  const f=await fixture({respond:async p=>p.data.action==='list'
    ?{credentials:[{credentialId:'c',revision:1,status:'unrecognized',validFrom:1,validTo:2}]}
    :safeCommand({status:'UNKNOWN_NO_RETRY',persistenceVerified:false})});
  assert.equal((await f.api.changeLockCredential({action:'add',deviceId:'d',requestId:'r',pin:'123456'})).persistenceVerified,false);
  await assert.rejects(f.api.listLockCredentials('d'),/列表格式异常/);
});
test('legacy unit unlock sends trusted device ID and one request ID without client method field',async()=>{
  const f=await fixture();await f.api.unlockDevice({deviceId:'room_lock',platform:'ttlock',houseId:'client-display-only'});
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].name,'unlock');
  assert.deepEqual(Object.keys(f.calls[0].data).sort(),['deviceId','requestId']);assert.match(f.calls[0].data.requestId,/^req_[A-Za-z0-9_-]+$/);
});
test('current product excludes Tuya from device listing and never sends a Tuya unlock',async()=>{
  const f=await fixture({respond:async()=>({devices:[
    {deviceId:'ttlock_unit',platform:'ttlock',type:'unit'},
    {deviceId:'tuya_unit',platform:'tuya',type:'unit',canManagePassword:true},
    {deviceId:'hikvision_gate',platform:'hikvision',type:'main'}]})});
  const overview=await f.api.getAccessOverview();
  assert.deepEqual(overview.locks.map(row=>row.deviceId),['ttlock_unit','hikvision_gate']);
  const before=f.calls.length;
  await assert.rejects(f.api.unlockDevice({deviceId:'tuya_unit',platform:'tuya'}),/不支持该门锁平台/);
  assert.equal(f.calls.length,before);
});
test('resident face upload uses server issued path and exact namespace receipt',async()=>{
  const f=await fixture({respond:async p=>p.data.action==='prepare'?safeFace():safeFace({status:'QUEUED'})});
  const prepared=await f.api.prepareResidentFace({deviceId:'main_gate'});
  const fileId=await f.api.uploadResidentFace({taskId:prepared.taskId,filePath:'/synthetic/portrait.jpg'});
  assert.equal(f.uploads.length,1);assert.equal(f.uploads[0].cloudPath,prepared.cloudPath);
  const task=await f.api.createResidentFaceTask({taskId:prepared.taskId,fileId,consent:true});
  assert.equal(task.status,'QUEUED');assert.equal(task.siteVerification,'PENDING');assert.equal(task.biometricIdentityVerified,false);
  assert.equal(f.calls.length,2);assert.equal(f.calls[1].name,'residentFaceAccess');assert.equal(f.calls[1].data.action,'create');
});
test('resident face refuses forged dates/path and upload without preparation',async()=>{
  const f=await fixture({respond:async()=>safeFace()});
  await assert.rejects(f.api.prepareResidentFace({deviceId:'main_gate',validTo:999}),/不支持的字段/);
  await assert.rejects(f.api.uploadResidentFace({taskId:'face_one',filePath:'/p.jpg'}),/重新确认/);
  await f.api.prepareResidentFace({deviceId:'main_gate'});
  await assert.rejects(f.api.uploadResidentFace({taskId:'face_one',filePath:'/p.jpg',cloudPath:'forged'}),/不支持的字段/);
  assert.equal(f.uploads.length,0);
});
test('resident face rejects mismatched cloud namespace and never submits a task',async()=>{
  const f=await fixture({respond:async()=>safeFace(),upload:async()=>({fileID:'cloud://foreign/path'})});
  await f.api.prepareResidentFace({deviceId:'main_gate'});
  await assert.rejects(f.api.uploadResidentFace({taskId:'face_one',filePath:'/p.jpg'}),/不一致/);
  await assert.rejects(f.api.createResidentFaceTask({taskId:'face_one',fileId:'cloud://foreign/path',consent:true}),/完成本次照片上传/);
  assert.equal(f.calls.length,1);
});
test('face prepare cannot be reused across logout, cancellation or consumed submit',async()=>{
  for(const stop of ['logout','cancel','consume']){
    const f=await fixture({respond:async p=>safeFace({status:p.data.action==='create'?'QUEUED':'AWAITING_UPLOAD'})});
    await f.api.prepareResidentFace({deviceId:'main_gate'});
    const fileId=await f.api.uploadResidentFace({taskId:'face_one',filePath:'/p.jpg'});
    if(stop==='logout')f.api.logout();
    if(stop==='cancel')f.api.cancelResidentFacePreparation('face_one');
    if(stop==='consume')await f.api.createResidentFaceTask({taskId:'face_one',fileId,consent:true});
    await assert.rejects(f.api.createResidentFaceTask({taskId:'face_one',fileId,consent:true}),/请先登录|重新确认/);
  }
});
test('late face upload after leaving page cannot authorize task creation',async()=>{
  const pending=deferred(); const f=await fixture({respond:async()=>safeFace(),upload:()=>pending.promise});
  const prepared=await f.api.prepareResidentFace({deviceId:'main_gate'});
  const request=f.api.uploadResidentFace({taskId:'face_one',filePath:'/p.jpg'});
  f.api.cancelResidentFacePreparation('face_one');pending.resolve({fileID:`cloud://synthetic-storage/${prepared.cloudPath}`});
  await assert.rejects(request,/重新确认/);assert.equal(f.calls.length,1);
});
test('expired short face task blocks upload even when lease itself is still valid',async()=>{
  const f=await fixture({respond:async()=>safeFace({expiresAt:Date.now()-1})});
  await f.api.prepareResidentFace({deviceId:'main_gate'});
  await assert.rejects(f.api.uploadResidentFace({taskId:'face_one',filePath:'/p.jpg'}),/重新确认/);
  assert.equal(f.uploads.length,0);
});
test('one prepared face capability never starts two concurrent photo uploads',async()=>{
  const pending=deferred();const f=await fixture({respond:async()=>safeFace(),upload:()=>pending.promise});
  const prepared=await f.api.prepareResidentFace({deviceId:'main_gate'});
  const first=f.api.uploadResidentFace({taskId:'face_one',filePath:'/first.jpg'});
  await assert.rejects(f.api.uploadResidentFace({taskId:'face_one',filePath:'/second.jpg'}),/不要重复上传/);
  assert.equal(f.uploads.length,1);pending.resolve({fileID:`cloud://synthetic-storage/${prepared.cloudPath}`});await first;
});
test('unrecognized or mixed face task identity is not presented as verified',async()=>{
  const f=await fixture({respond:async()=>safeFace({taskId:'other_face',status:'DEVICE_ENROLLMENT_CONFIRMED',siteVerification:'VERIFIED',biometricIdentityVerified:true})});
  await assert.rejects(f.api.getResidentFaceTask('face_one'),/与请求不一致/);
  const view=await f.api.getResidentFaceTask('other_face');
  assert.equal(view.siteVerification,'PENDING');assert.equal(view.biometricIdentityVerified,false);
});

function pageFixture(relative, api, wx={}){
  let definition;
  moduleAt(relative,{'../../services/api':api,'../../utils/layout':{getNavigationLayout:()=>({})},'../../utils/require-login':{requireLogin:async()=>true,canActNow:(a,e)=>a.getLoginEpoch()===e&&a.isAuthenticated()}},{Page:d=>{definition=d;},wx});
  const page={...definition,data:structuredClone(definition.data),setData(patch){Object.assign(this.data,patch);}};
  return page;
}
test('password page clears PIN on hide and rejects stale pending confirmation',async()=>{
  const mutation=[];let answer;
  const api={getLoginEpoch:()=>1,isAuthenticated:()=>true,residentAccessEnabled:()=>true,changeLockCredential:async p=>{mutation.push(p);return safeCommand();}};
  const page=pageFixture('miniprogram/pages/lock-password/index.js',api,{showModal:o=>{answer=o;}});
  page._version=1;page._hidden=false;page._deviceId='room_lock';Object.assign(page.data,{enabled:true,pin:'123456',selectedIndex:0,credentials:[{credentialId:'own',revision:1,status:'ACTIVE'}]});
  const request=page.submit();await new Promise(r=>setImmediate(r));
  assert.equal(page.data.pin,'');page.onHide();answer.success({confirm:true});await request;
  assert.equal(mutation.length,0);assert.equal(page.data.pin,'');
});
test('password page preserves editable validation failures without issuing an operation',async()=>{
  const api={getLoginEpoch:()=>1,isAuthenticated:()=>true,residentAccessEnabled:()=>true};
  const page=pageFixture('miniprogram/pages/lock-password/index.js',api);
  page._version=1;page._hidden=false;page._deviceId='room_lock';Object.assign(page.data,{enabled:true,pin:'short'});
  await page.submit();assert.equal(page.data.unresolved,false);assert.equal(page.data.pin,'');assert.match(page.data.error,/6–10/);
});
test('resident face page does not prepare/upload when operation switch disabled',async()=>{
  let prepares=0;
  const api={getLoginEpoch:()=>1,isAuthenticated:()=>true,residentAccessEnabled:()=>false,prepareResidentFace:async()=>{prepares++;}};
  const page=pageFixture('miniprogram/pages/resident-face/index.js',api);
  await page.onLoad({id:'main_gate'});assert.equal(prepares,0);assert.equal(page.data.canUpload,false);
});
test('face task requesting revocation cannot retain an upload control or claim active onsite rights',()=>{
  const api={residentAccessEnabled:()=>true};
  const page=pageFixture('miniprogram/pages/resident-face/index.js',api);
  page.setTask(safeFace({revocationRequested:true}));
  assert.equal(page.data.canUpload,false);assert.match(page.data.statusLabel,/设备清理结果待核实/);
});
test('unlock management navigation requires unique actual server capability and proper device kind',async()=>{
  const navigations=[];
  const api={getLoginEpoch:()=>1,isAuthenticated:()=>true};
  let definition;
  moduleAt('miniprogram/pages/unlock/index.js',{'../../services/api':api,
    '../../utils/require-login':{requireLogin:async()=>true,hasLogin:async()=>true,canActNow:()=>true},
    '../../utils/access-cards':require('../miniprogram/utils/access-cards'),
    '../../utils/layout':{getNavigationLayout:()=>({statusBarHeight:20,navHeight:44,navSideWidth:104})}},
    {Page:d=>{definition=d;},wx:{navigateTo:o=>navigations.push(o.url),showToast:()=>{}}});
  const page={...definition,data:structuredClone(definition.data),setData(p){Object.assign(this.data,p);}};
  const row={id:'room_lock',deviceId:'room_lock',houseId:'h_1',platform:'ttlock',type:'unit',canManagePassword:false};
  page.data.locks=[row];
  await page.manageLockPassword({currentTarget:{dataset:{id:'room_lock'}}});assert.equal(navigations.length,0);
  row.canManagePassword=true;
  await page.manageLockPassword({currentTarget:{dataset:{id:'room_lock'}}});assert.equal(navigations[0],'/pages/lock-password/index?id=room_lock');
  page.data.locks=[{...row,platform:'tuya',canManagePassword:true}];
  await page.manageLockPassword({currentTarget:{dataset:{id:'room_lock'}}});assert.equal(navigations.length,1);
  page.data.locks=[row];
  page.data.locks.push({...row});
  await page.manageLockPassword({currentTarget:{dataset:{id:'room_lock'}}});assert.equal(navigations.length,1);
  page.data.locks=[{id:'gate',deviceId:'gate',platform:'hikvision',houseId:'public',canEnrollFace:true}];
  await page.enrollResidentFace({currentTarget:{dataset:{id:'gate'}}});assert.equal(navigations[1],'/pages/resident-face/index?id=gate');
});
test('new client pages registered and physical PIN is masked, never stored or logged',()=>{
  const config=JSON.parse(fs.readFileSync(path.join(ROOT,'miniprogram/app.json')));
  for(const route of ['lock-password','resident-face'])assert(config.pages.includes(`pages/${route}/index`));
  const passwordMarkup=fs.readFileSync(path.join(ROOT,'miniprogram/pages/lock-password/index.wxml'),'utf8');
  assert.match(passwordMarkup,/<input[^>]*\bpassword\b/);
  const sources=['lock-password','resident-face'].map(route=>fs.readFileSync(path.join(ROOT,`miniprogram/pages/${route}/index.js`),'utf8')).join('\n');
  assert.doesNotMatch(sources,/console\.(?:log|warn|error)|setStorage/);
});

test('release availability labels follow independent face and PIN flags without calling cloud', async () => {
  for (const options of [{faceEnabled:false,credentialEnabled:false},{faceEnabled:true,credentialEnabled:false},{faceEnabled:false,credentialEnabled:true},{mode:'demo'},{enabled:false}]) {
    const f=await fixture(options);
    assert.equal(f.api.residentFaceEnabled(),options.mode !== 'demo' && options.enabled !== false && options.faceEnabled !== false);
    assert.equal(f.api.lockCredentialEnabled(),options.mode !== 'demo' && options.enabled !== false && options.credentialEnabled !== false);
    assert.equal(f.calls.length,0);
    assert.equal(f.uploads.length,0);
  }
});

test('resident page checks consent and revalidates the same task before sending photo bytes', async () => {
  for (const status of ['INVALIDATED', 'EXPIRED', 'AWAITING_UPLOAD']) {
    const calls = [];
    const api = { getLoginEpoch:()=>1, isAuthenticated:()=>true, residentAccessEnabled:()=>true,
      residentFaceEnabled:()=>true, cancelResidentFacePreparation:()=>{},
      getAccessOverview:async()=>({locks:[{id:'gate', deviceId:'gate', platform:'hikvision', houseId:'public', canEnrollFace:true}]}),
      prepareResidentFace:async()=>safeFace(),
      getResidentFaceTask:async id=>{calls.push(['check', id]);return safeFace({status});},
      uploadResidentFace:async data=>{calls.push(['upload',data.taskId]);return 'synthetic-file';},
      createResidentFaceTask:async data=>{calls.push(['create',data.taskId,data.consent]);return safeFace({status:'QUEUED'});}
    };
    const page = pageFixture('miniprogram/pages/resident-face/index.js',api,{
      chooseMedia:o=>{calls.push(['pick']);o.success({tempFiles:[{tempFilePath:'synthetic'}]});},
      getImageInfo:o=>o.success({type:'jpeg'}),getFileInfo:o=>o.success({size:1024})
    });
    await page.onLoad({id:'gate'});
    await page.upload();
    assert.deepEqual(calls,[]);
    page.onConsent({detail:{value:['own-face']}});
    await page.upload();
    const expected = [['pick'],['check','face_one']];
    if(status==='AWAITING_UPLOAD') expected.push(['upload','face_one'],['create','face_one',true]);
    assert.deepEqual(calls,expected);
    assert.equal(page.data.consent,false);
  }
});

test('resident release denies unconfirmed write providers, add and delete operations',async()=>{
  const f=await fixture({credentialEnabled:true,respond:async()=>({credentials:[]})});
  await assert.rejects(f.api.listLockCredentials('door'),/配置/);
  for(const action of ['add','delete'])await assert.rejects(f.api.changeLockCredential({action}),/仅允许修改/);
  assert.equal(f.calls.length,1);
});
test('change page selects only an owned active record and clears the PIN after confirmation',async()=>{
  let updates=0;
  const api={getLoginEpoch:()=>1,isAuthenticated:()=>true,residentAccessEnabled:()=>true,lockCredentialEnabled:()=>true,
    getAccessOverview:async()=>({locks:[{id:'door',deviceId:'door',type:'unit',houseId:'room',platform:'ttlock',canManagePassword:true}]}),
    listLockCredentials:async()=>[{credentialId:'old',status:'REVOKED'},{credentialId:'mine',status:'ACTIVE',revision:2}],
    changeLockCredential:async data=>{assert.equal(data.credentialId,'mine');assert.equal(data.deviceId,'door');assert.equal(data.action,'change');assert.equal(data.revision,2);updates++;return safeCommand();}};
  const page=pageFixture('miniprogram/pages/lock-password/index.js',api,{showModal:o=>o.success({confirm:true})});
  await page.onLoad({id:'door'});
  assert.equal(page.data.enabled,true);
  page.onPin({detail:{value:'123456'}});
  await page.submit();
  assert.equal(updates,1);assert.equal(page.data.pin,'');
  api.listLockCredentials=async()=>[];
  await page.load();assert.equal(page.data.enabled,false);
});

test('face eligibility error identifies the failing request without disclosing raw payloads',async()=>{
  for (const stage of ['核对门禁授权','申请人脸登记']) {
    const invalid=async()=>{throw Object.assign(new Error('INVALID_INPUT'),{code:'INVALID_INPUT'});};
    const api={getLoginEpoch:()=>1,isAuthenticated:()=>true,residentAccessEnabled:()=>true,residentFaceEnabled:()=>true,
      getAccessOverview:stage==='核对门禁授权'?invalid:async()=>({locks:[{id:'gate',deviceId:'gate',platform:'hikvision',houseId:'public',canEnrollFace:true}]}),
      prepareResidentFace:invalid};
    const page=pageFixture('miniprogram/pages/resident-face/index.js',api);
    await page.onLoad({id:'gate'});
    assert.ok(page.data.error.startsWith(stage));
    assert.equal(page.data.canUpload,false);
  }
});

function profileReply(extra={}) {
  const entry = (deviceId,taskId) => {
    const {cloudPath,storageNamespace,...task} = safeFace({deviceId,taskId});
    return task;
  };
  return {profileId:'pf_synthetic_user',status:'AWAITING_UPLOAD',fileIdUploaded:false,
    cloudPath:'resident-face/'+'a'.repeat(64)+'/portrait.jpg',storageNamespace:'synthetic-storage',
    expiresAt:Date.now()+30000,tasks:[entry('gate_b','task_b'),entry('gate_a','task_a')],...extra};
}
async function profileClient(respond) {
  const f=await fixture({faceEnabled:true,respond});
  f.config.residentFaceProtocol=require('../miniprogram/config/runtime').residentFaceProtocol;
  assert.equal(f.config.residentFaceProtocol,'profile-v1');
  return f;
}
test('production face profile contract omits device on prepare and keys get/create by profile, not task',async()=>{
  const f=await profileClient(async p=>{
    const r=profileReply();
    if(p.data.action==='create'){
      r.fileIdUploaded=true;r.status='QUEUED';
      r.tasks.forEach(row=>{row.status='QUEUED';});
    }
    return r;
  });
  const task=await f.api.prepareResidentFace({deviceId:'gate_a'});
  assert.equal(task.taskId,'task_a');assert.equal(task.gateCount,2);
  const {taskId,profileId}=task;
  const check=await f.api.getResidentFaceTask(taskId,'gate_a',profileId);
  assert.equal(check.status,'AWAITING_UPLOAD');
  const fileId=await f.api.uploadResidentFace({taskId,filePath:'synthetic'});
  const sent=await f.api.createResidentFaceTask({taskId,fileId,consent:true});
  assert.equal(sent.status,'QUEUED');
  assert.deepEqual(f.calls.map(call=>call.data),[{action:'prepare'},{action:'get',profileId},{action:'create',profileId,fileId,consent:true}]);
});
test('profile enrollment rejects mismatched owners, unbound or duplicate gates and stale upload paths',async()=>{
  for (const override of [{profileId:'pf_someone_else'},{tasks:[]},{tasks:[profileReply().tasks[0]]},
    {tasks:[profileReply().tasks[1],profileReply().tasks[1]]},{cloudPath:safeFace().cloudPath},{fileIdUploaded:true}]){
    const f=await profileClient(async()=>profileReply(override));
    await assert.rejects(f.api.prepareResidentFace({deviceId:'gate_a'}));
    assert.equal(f.uploads.length,0);
  }
});
test('a changed group of gates cancels the profile upload before transmission',async()=>{
  const f=await profileClient(async p=>p.data.action==='prepare'?profileReply():profileReply({tasks:[profileReply().tasks[1]]}));
  const {taskId,profileId}=await f.api.prepareResidentFace({deviceId:'gate_a'});
  await assert.rejects(f.api.getResidentFaceTask(taskId,'gate_a',profileId),/范围/);
  await assert.rejects(f.api.uploadResidentFace({taskId,filePath:'synthetic'}),/重新确认/);
  assert.equal(f.uploads.length,0);
});
