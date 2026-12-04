/**
 * 获取用户可用的门禁设备列表
 * 同时查询 TTLock 在线状态（如有网关）
 */
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const db = cloud.database();

exports.main = async (event) => {
  const { OPENID } = cloud.getWXContext();
  if (!OPENID) return { code: 403, msg: '请先登录' };

  try {
    // 获取用户信息（含绑定房产）—— 容错：users 集合不存在时不报错
    let userHouses = [];
    let isAdmin = false;
    try {
      const userRes = await db.collection('users')
        .where({ _openid: OPENID })
        .get();
      userHouses = userRes.data.length && Array.isArray(userRes.data[0].houses)
        ? [...new Set(userRes.data[0].houses.filter(value => typeof value === 'string' && value.length > 0))] : [];
      isAdmin = userRes.data.length && userRes.data[0].role === 'admin';
    } catch (e) {
      console.warn('users 集合查询失败（可能未初始化），按普通用户处理', e.message);
    }

    // 房号是已绑定房产的显示资料，不参与授权，不从出租房源或设备名称推断。
    const residences = [];
    let residencesUnavailable = false;
    if (userHouses.length) {
      try {
        const roomResult = await db.collection('rooms').where({ houseId: db.command.in(userHouses) }).get();
        for (const houseId of userHouses) {
          const matches = roomResult.data.filter(room => room.houseId === houseId);
          if (matches.length !== 1) { residencesUnavailable = true; continue; }
          const room = matches[0];
          const community = typeof room.community === 'string' ? room.community
            : typeof room.communityName === 'string' ? room.communityName : '';
          const roomNo = typeof room.roomNo === 'string' ? room.roomNo
            : typeof room.room === 'string' ? room.room : '';
          residences.push({ houseId, community, roomNo,
            displayName: [community, roomNo ? `${roomNo}房` : '房号待完善'].filter(Boolean).join(' · ') });
        }
      } catch (_) {
        residencesUnavailable = true;
        console.warn('BOUND_ROOM_DISPLAY_UNAVAILABLE');
      }
    }

    // 查询设备：公共门禁 + 用户绑定的房产门禁（管理员可看全部）
    let query = {};
    if (!isAdmin) {
      query = {
        $or: [
          { houseId: 'public' },
          { houseId: db.command.in(userHouses) },
        ]
      };
    }

    let devicesRes;
    try {
      devicesRes = await db.collection('devices')
        .where(query)
        .orderBy('sortOrder', 'asc')
        .get();
    } catch (e) {
      console.error('AUTHORIZED_DEVICE_LIST_UNAVAILABLE');
      return { code: 500, msg: '门锁暂时无法读取，请重试' };
    }

    // 格式化设备列表
    const devices = devicesRes.data.map(dev => {
      const residence = residences.find(room => room.houseId === dev.houseId);
      return ({
      deviceId: dev.deviceId,
      platform: ['ttlock', 'tuya', 'hikvision'].includes(dev.platform) ? dev.platform : '',
      name: residence && residence.roomNo ? `${residence.community || '栖山苑'} ${residence.roomNo}房门` : dev.deviceName,
      location: dev.location || '',
      type: dev.type || 'unit',
      status: dev.status || 'online',
      lockId: dev.lockId,
      macAddress: dev.macAddress || '',
      gatewayId: dev.gatewayId || null,
      houseId: dev.houseId,
      distance: dev.distance || '',
      lastUnlockTime: dev.lastUnlockTime || null,
      // 蓝牙开门需要 macAddress
      supportBluetooth: !!dev.macAddress,
      supportRemote: !!dev.gatewayId,
      community: residence ? residence.community : '',
      roomNo: residence ? residence.roomNo : '',
    }); });

    return {
      code: 0,
      data: {
        devices,
        residences,
        residencesUnavailable,
        isAdmin,
        totalCount: devices.length,
        onlineCount: devices.filter(d => d.status === 'online').length,
      }
    };

  } catch (err) {
    console.error('getDevices error:', err);
    return { code: 500, msg: err.message || '获取设备列表失败' };
  }
};
