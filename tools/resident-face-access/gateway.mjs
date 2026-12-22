import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { HikvisionClient } from '../../admin-web/lib/hikvision-client.mjs';
import { loadGatewayPlan } from '../../admin-web/lib/face-access-plan.mjs';
import { checkGatewayDeviceList, parseUniqueJson } from '../door-command-worker/gateway-preflight.mjs';

const ac = '/ISAPI/AccessControl/';
const fd = '/ISAPI/Intelligent/FDLib/';
const ensure = valid => { if (!valid) throw Error('GATEWAY_UNCONFIRMED'); };
const ok = value => value?.statusCode === 1 && value.subStatusCode === 'ok'
  && (value.errorCode === undefined || value.errorCode === 0)
  && (value.rebootRequired === undefined || value.rebootRequired === false || value.rebootRequired === 0)
  && (!value.statusString || value.statusString === 'OK') && !value.errorMsg;

function photoBody(employeeNo, bytes, faceLibType) {
  const boundary = randomUUID();
  const meta = JSON.stringify({ FaceInfo: { employeeNo, faceLibType } });
  const part = (name, type, size) => '--' + boundary + '\r\nContent-Disposition: form-data; name="' + name
    + '"\r\nContent-Type: ' + type + '\r\nContent-Length: ' + size + '\r\n\r\n';
  return { contentType: 'multipart/form-data; boundary=' + boundary, body: Buffer.concat([
    Buffer.from(part('FaceDataRecord', 'application/json', Buffer.byteLength(meta)) + meta + '\r\n'
      + part('FaceImage', 'image/jpeg', bytes.length)), bytes, Buffer.from('\r\n--' + boundary + '--\r\n')
  ]) };
}

export function gateway(local, verify, transport) {
  ensure(local.allowDeviceOperations === true && typeof verify === 'function'
    && typeof local.devIndex === 'string' && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(local.devIndex));
  const client = transport ?? new HikvisionClient({ origin: local.origin, certificate: local.certificate,
    username: local.username, password: local.password, beforeHttpSend: verify });
  const suffix = '&devIndex=' + local.devIndex;
  async function request(method, path, data, multipart) {
    await verify();
    const payload = multipart ?? (data ? { contentType: 'application/json', body: Buffer.from(JSON.stringify(data)) } : {});
    const response = await client.request({ method, path, ...payload });
    ensure(response?.status === 200 && Buffer.isBuffer(response.body));
    const value = parseUniqueJson(new TextDecoder('utf8', { fatal: true }).decode(response.body));
    ensure(value && typeof value === 'object' && !Array.isArray(value));
    if (['statusCode','subStatusCode','errorCode','errorMsg','statusString'].some(k => Object.hasOwn(value,k))) ensure(ok(value));
    return value;
  }
  const call = (method, path, data, body) => request(method, path + '?format=json' + suffix, data, body);
  async function identify() {
    await verify();
    const res = await client.request({ method: 'POST', path: '/ISAPI/ContentMgmt/DeviceMgmt/deviceList?format=json',
      contentType: 'application/json', body: Buffer.from(JSON.stringify({ SearchDescription: { position: 0, maxResult: 20 } })) });
    ensure(checkGatewayDeviceList(res, local) === 'READY');
    const rows = JSON.parse(res.body.toString('utf8')).SearchResult.MatchList
      .filter(row => row.Device.EhomeParams?.EhomeID === local.registrationId);
    ensure(typeof local.registrationId === 'string' && /^[A-Za-z0-9]{1,31}$/.test(local.registrationId)
      && rows.length === 1 && rows[0].Device.devIndex.toLowerCase() === local.devIndex.toLowerCase()
      && rows[0].Device.devType === 'AccessControl' && rows[0].Device.activeStatus === true);
  }
  async function plan() {
    const result = await loadGatewayPlan(path => request('GET', path + suffix), local.planTemplateNo);
    return result.fingerprint;
  }
  async function lookup(employeeNo, face = false) {
    const searchID = randomUUID();
    const params = { searchResultPosition: 0, maxResults: 1 };
    const result = face ? await call('POST', fd+'FDSearch', { ...params, FPID: employeeNo, faceLibType: local.faceLibType })
      : (await call('POST', ac+'UserInfo/Search', { UserInfoSearchCond: { ...params, searchID, EmployeeNoList: [{ employeeNo }] } })).UserInfoSearch;
    ensure(result && (face || result.searchID === searchID));
    const rows = result[face ? 'MatchList' : 'UserInfo'] ?? [];
    ensure(Array.isArray(rows) && rows.length === result.totalMatches && rows.length === result.numOfMatches);
    if (!rows.length && result.responseStatusStrg === 'NO MATCH') return null;
    ensure(rows.length === 1 && result.responseStatusStrg === 'OK' && rows[0][face ? 'FPID' : 'employeeNo'] === employeeNo);
    return rows[0];
  }
  function match(row, person, faces) {
    ensure(row && row.localUIRight === false && !row.password && !row.dynamicCode
      && row.numOfCard === 0 && row.numOfFP === 0 && (row.numOfIris ?? 0) === 0
      && (faces === null ? [0,1].includes(row.numOfFace) : row.numOfFace === faces)
      && row.userType === 'normal' && row.name === person.name && row.Valid?.enable === true
      && row.Valid.beginTime === person.validFrom && row.Valid.endTime === person.validTo
      && row.Valid.timeType === 'local' && row.doorRight === String(local.doorNo)
      && Array.isArray(row.RightPlan) && row.RightPlan.length === 1
      && row.RightPlan[0].doorNo === local.doorNo && row.RightPlan[0].planTemplateNo === local.planTemplateNo);
  }
  return {
    close: () => client.close(),
    async inspect() { await identify(); return plan(); },
    async enroll(person, bytes, beforeWrite, created) {
      const { employeeNo, name, validFrom, validTo } = person;
      ensure(/^R[a-f0-9]{31}$/.test(employeeNo) && validFrom < validTo && validTo <= '2037-12-31T23:59:59');
      await identify();
      ensure(!await lookup(employeeNo) && !await lookup(employeeNo, true));
      ensure(await plan() === local.accessPlanFingerprint);
      const row = { employeeNo, name, userType:'normal', localUIRight:false,
        Valid:{ enable:true, timeType:'local', beginTime:validFrom, endTime:validTo },
        doorRight:String(local.doorNo), RightPlan:[{ doorNo:local.doorNo, planTemplateNo:local.planTemplateNo }] };
      await beforeWrite();
      const records = (await call('POST', ac+'UserInfo/Record', { UserInfo:[row] })).UserInfoOutList?.UserInfoOut;
      ensure(Array.isArray(records) && records.length === 1 && records[0].employeeNo === employeeNo && ok(records[0]));
      await created();
      match(await lookup(employeeNo), person, 0);
      const multipart = photoBody(employeeNo, bytes, local.faceLibType);
      try { ensure(ok(await call('POST', fd+'FaceDataRecord', null, multipart))); }
      finally { multipart.body.fill(0); }
      ensure(await lookup(employeeNo, true));
      match(await lookup(employeeNo), person, 1);
      ensure(await plan() === local.accessPlanFingerprint);
      await verify();
    },
    async remove(person) {
      const { employeeNo } = person;
      ensure(/^R[a-f0-9]{31}$/.test(employeeNo));
      await identify();
      match(await lookup(employeeNo), person, null);
      ensure(ok(await call('PUT', ac+'UserInfoDetail/Delete', {
        UserInfoDetail:{ mode:'byEmployeeNo', EmployeeNoList:[{ employeeNo }] }
      })));
      let progress;
      for (let attempt=0; attempt<5; attempt++) {
        progress = (await call('GET', ac+'UserInfoDetail/DeleteProcess')).UserInfoDetailDeleteProcess;
        if (progress?.status !== 'processing') break;
        await delay(300);
      }
      ensure(progress?.status === 'success' && (progress.progressValue === undefined || progress.progressValue === 'success'));
      ensure(!await lookup(employeeNo) && !await lookup(employeeNo, true));
    }
  };
}
