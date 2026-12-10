/**
 * 查询用户开门历史记录
 */
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

const db = cloud.database();

exports.main = async (event = {}) => {
  const { OPENID } = cloud.getWXContext();
  const { limit = 10 } = event;
  if (!OPENID) return { code: 403, msg: '请先登录' };
  const safeLimit = Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, 100) : 10;

  try {
    const res = await db.collection('unlockRecords')
      .where({ _openid: OPENID, source: 'miniprogram', method: 'remote' })
      .orderBy('createdAt', 'desc')
      .limit(safeLimit)
      .get();

    const records = res.data.map(r => {
      const states = ['queued','claimed','executing','command_accepted','device_rejected','unknown_no_retry',
        'result_unknown','replay_rejected','invalid_command','invalidated','expired','request_failed'];
      const status = states.includes(r.status) ? r.status : typeof r.success === 'boolean'
        ? r.success ? 'command_accepted' : 'request_failed' : 'result_unknown';
      const unresolved = ['queued','claimed','executing','unknown_no_retry','result_unknown'].includes(status);
      return ({
      id: r._id,
      doorName: r.deviceName || '未知',
      method: 'remote',
      source: 'miniprogram',
      success: unresolved ? null : status === 'command_accepted',
      status,
      physicalStateVerified: false,
      time: formatTime(r.createdAt),
      timestamp: r.createdAt,
    }); });

    return { code: 0, data: { records } };
  } catch (err) {
    console.error('PLATFORM_UNLOCK_RECORDS_UNAVAILABLE');
    return { code: 500, msg: '查询失败' };
  }
};

function formatTime(date) {
  if (!date) return '';
  const d = new Date(date);
  if (!Number.isFinite(d.getTime())) return '';
  const now = new Date();
  const diff = now - d;

  if (diff < 60000) return '刚刚';
  if (diff < 3600000) return Math.floor(diff / 60000) + '分钟前';
  if (diff < 86400000) return Math.floor(diff / 3600000) + '小时前';

  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hours = String(d.getHours()).padStart(2, '0');
  const mins = String(d.getMinutes()).padStart(2, '0');
  return `${month}月${day}日 ${hours}:${mins}`;
}
