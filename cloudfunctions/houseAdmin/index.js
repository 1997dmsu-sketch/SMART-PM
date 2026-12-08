/**
 * 门锁授权管理云函数（管理员）
 *
 * 入参：
 *   { action:'listRooms' }                     —— 物业房产列表 + 每房已绑定住户数
 *   { action:'listUsers', phone? }             —— 住户列表（phone 模糊搜）
 *   { action:'listDevices' }                   —— 门禁设备列表（含 houseId）
 *   bind/unbind 已关闭：必须通过 residentAccess 的租约工作流操作真实资格。
 *
 * 权限：复用 users.role === 'admin'（与 contentAdmin 一致）。
 */
let cloud, db;

// 校验管理员（复用 users.role === 'admin'）
async function isAdmin(openid, appid) {
  try {
    const res = await db.collection('users').where({ _openid: openid }).limit(2).get();
    return Array.isArray(res.data) && res.data.length === 1 && res.data[0]._openid === openid
      && res.data[0].wechatAppId === appid && res.data[0].role === 'admin'
      && res.data[0].disabled !== true && res.data[0].enabled !== false;
  } catch (e) {
    return false;
  }
}

exports.main = async (event) => {
  const { action, phone } = event || {};
  if (action === 'bind' || action === 'unbind') return { code: 'RESIDENT_LEASE_WORKFLOW_REQUIRED', data: null,
    msg: '旧房产投影维护不能授予或撤销门禁资格，请使用residentAccess确认、撤销或结束对应租约' };
  if (!cloud) { cloud = require('wx-server-sdk'); cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV }); db = cloud.database(); }
  const { OPENID, APPID } = cloud.getWXContext();

  if (!OPENID) return { code: 403, msg: '无法识别身份' };
  if (!APPID || !(await isAdmin(OPENID, APPID))) return { code: 403, msg: '无管理权限' };

  try {
    switch (action) {
      case 'listRooms': {
        const rooms = await db.collection('rooms').orderBy('sortOrder', 'asc').limit(100).get();
        const list = [];
        for (const room of rooms.data) {
          const cnt = await db.collection('users').where({ houses: room.houseId }).count();
          list.push(Object.assign({}, room, { boundCount: cnt.total }));
        }
        return { code: 0, data: list, total: list.length };
      }

      case 'listUsers': {
        let q = db.collection('users');
        if (phone) {
          q = q.where({ phone: db.RegExp({ regexp: phone, options: 'i' }) });
        }
        const res = await q.field({ name: true, phone: true, role: true, houses: true }).limit(50).get();
        return { code: 0, data: res.data, total: res.data.length };
      }

      case 'listDevices': {
        const res = await db.collection('devices')
          .field({ deviceId: true, deviceName: true, houseId: true, platform: true, lockId: true, platformDeviceId: true, status: true })
          .limit(100).get();
        return { code: 0, data: res.data, total: res.data.length };
      }

      default:
        return { code: 400, msg: '未知 action: ' + action };
    }
  } catch (err) {
    console.error('houseAdmin error:', err && err.message);
    return { code: 500, msg: '服务暂时不可用' };
  }
};
