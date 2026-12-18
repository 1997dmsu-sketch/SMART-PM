/**
 * 房源列表查询云函数
 * 支持多条件筛选：小区 / 价格区间 / 户型 / 整租合租
 */
const cloud = require('wx-server-sdk');
cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV });

// 房源状态与上架范围单一事实来源；未迁移的旧“在租”仍按可出租处理。
const listing = require('./listing-scope');

const db = cloud.database();
const _ = db.command;

exports.main = async (event = {}) => {
  const { id, community, listingScope, priceMin, priceMax, roomType, rentType, page = 1, pageSize = 20 } = event;
  const skip = (page - 1) * pageSize;
  if (!Number.isSafeInteger(page) || page < 1 || !Number.isSafeInteger(pageSize)
    || pageSize < 1 || pageSize > 100 || !Number.isSafeInteger(skip)) {
    return { code: 400, msg: '分页参数无效' };
  }
  const empty = () => ({ code: 0, data: { houses: [], total: 0, page, pageSize, totalPages: 0 } });
  if (id !== undefined && (typeof id !== 'string' || !id.trim() || id.length > 128)) return empty();
  if (listingScope !== undefined && listingScope !== 'qsy-floor8') return empty();
  if (!listingScope && community && community !== '栖山苑') return empty();

  try {
    // 旧版未发送 listingScope。两个版本的列表、详情和推荐使用相同的上架范围。
    // 可出租状态集合来自 listing-scope（空房 + 旧“在租”），避免重复维护口径。
    const filter = {
      status: _.in(listing.rentableStatuses()),
      community: '栖山苑', floor: _.in([8, '8', '8层', '8楼']),
      availableForRent: true
    };
    if (id === 'public') return empty();
    filter._id = id === undefined ? _.neq('public') : id;

    // 按价格区间
    if (priceMin !== undefined && priceMax !== undefined) {
      filter.price = _.gte(priceMin).and(_.lt(priceMax));
    } else if (priceMin !== undefined) {
      filter.price = _.gte(priceMin);
    } else if (priceMax !== undefined) {
      filter.price = _.lt(priceMax);
    }

    // 按户型
    if (roomType) {
      if (!/^[1-9]\d?$/.test(String(roomType))) return empty();
      filter.rooms = db.RegExp({ regexp: '^' + Number(roomType) + '(?![0-9])', options: '' });
    }

    // 按租赁方式
    if (rentType && rentType !== 'all') {
      const rt = rentType === 'whole' ? '整租' : '合租';
      filter.rentType = rt;
    }

    // 分页
    // 同一查询条件用于总数和当前页，详情的 pageSize=1 仅在精确匹配后生效。
    // 旧 SDK 会把同一对象中多个字段的 or 合并成一个 $or。各标记须分别满足。
    const query = db.collection('houses').where(_.and([
      filter,
      { listingPublished: _.exists(false).or(_.eq(true)) },
      { isPublic: _.exists(false).or(_.eq(false)) },
      { isTestPreset: _.exists(false).or(_.eq(false)) }
    ]));
    const total = await query.count();
    const list = await query.orderBy('_id', 'asc').skip(skip).limit(pageSize).get();

    return {
      code: 0,
      data: {
        // 兼容旧客户端二次过滤。只转换返回值。
        houses: list.data.map(row => ({
          // 旧客户端优先使用 id 打开详情，必须与精确查询的 _id 一致。
          ...row, id: row._id, status: event.houseStatusVersion === 2 ? listing.STATUS.VACANT : '在租'
        })),
        total: total.total,
        page,
        pageSize,
        totalPages: Math.ceil(total.total / pageSize),
      }
    };
  } catch (err) {
    console.error('getHouses failed', err && (err.errCode || err.code));
    return { code: 500, msg: '查询失败' };
  }
};
