'use strict';

/**
 * 房源状态与上架范围单一事实来源（纯函数，无副作用，不读写数据库）。
 *
 * - 房源状态（occupancy）四态：空房 / 已租 / 维修 / 暂用。
 * - 上架状态（publish）：上架 / 下架，与房源状态正交；下架只是不对外展示，
 *   绝不等于删除房源。
 * - 旧状态兼容（历史数据 → 四态）：在租 → 空房；占用 → 暂用。
 *
 * 供 getHouses 云函数、后台校验（admin-web/lib/model.mjs）与仅 dry-run 的
 * 数据迁移工具共用，避免两端状态口径漂移。未识别状态一律保守处理，不猜测。
 *
 * 打包说明：本文件位于云函数目录内（随 getHouses 一起部署）。admin-web 以
 * `../../cloudfunctions/getHouses/listing-scope.js` 跨包引用本文件；而
 * docs/ADMIN-WEB.md 将 admin-web 作为独立目录部署，届时需一并打包本文件
 * （或在 admin-web 内放置同源副本）。详见 _evidence-B 打包依赖记录。
 */

const STATUS = Object.freeze({
  VACANT: '空房',       // 可出租
  RENTED: '已租',       // 已出租（受保护，不得被错误覆盖）
  MAINTENANCE: '维修',  // 维修中
  TEMPORARY: '暂用',    // 暂用
});

// 旧状态 → 四态（只映射已确认的旧值；其余未识别值保持原样由调用方保守处理）。
const LEGACY_STATUS = Object.freeze({
  '在租': STATUS.VACANT,     // 旧“在租”实为“可出租/空房”
  '占用': STATUS.TEMPORARY,  // 旧“占用”→暂用
});

const CANONICAL_STATUSES = Object.freeze(Object.values(STATUS));

// 上架 / 下架（发布状态），与房源状态正交。
const PUBLISH_ON = true;
const PUBLISH_OFF = false;

/**
 * 把任意历史状态规整为四态之一；无法识别（含缺失/非字符串/未知值）时返回
 * null，由调用方保守处理，绝不臆测覆盖住户权益或原始业务数据。
 */
function normalizeStatus(value) {
  if (typeof value !== 'string') return null;
  const key = value.trim();
  if (Object.prototype.hasOwnProperty.call(LEGACY_STATUS, key)) return LEGACY_STATUS[key];
  if (CANONICAL_STATUSES.includes(key)) return key;
  return null;
}

/** 可对外出租展示的状态集合（保留旧“在租”，未迁移数据仍可正常上架展示）。 */
function rentableStatuses() {
  return Object.freeze([STATUS.VACANT, '在租']);
}

/** 判断某个状态是否可对外出租展示。 */
function isRentable(status) {
  const key = String(status ?? '').trim();
  return key === STATUS.VACANT || key === '在租';
}

/**
 * 判断房源是否具备“可对外上架”的真实出租资格，口径与 getHouses 可见性一致：
 * - 状态可出租（空房，或旧“在租”）；
 * - availableForRent === true（明确具备出租资格，严格布尔）；
 * - isPublic / isTestPreset 字段不存在（undefined）或严格 === false；
 *   null/字符串/数字等脏值一律按不具备资格处理。
 */
function isPublishable(row) {
  if (!row || typeof row !== 'object') return false;
  return isRentable(row.status)
    && row.availableForRent === true
    && (row.isPublic === undefined || row.isPublic === false)
    && (row.isTestPreset === undefined || row.isTestPreset === false);
}

/**
 * 判断房源是否处于“已上架且可出租展示”：
 * - 具备可上架资格（见 isPublishable）；
 * - listingPublished 字段不存在（undefined）或严格 === true；null/字符串/数字按未上架处理。
 * 布尔语义与 getHouses 完全一致（availableForRent 严格 true、isPublic/isTestPreset
 * 缺失或严格 false、listingPublished 缺失或严格 true），但不含 getHouses 的
 * community/栖山苑·8楼范围——本函数用于后台“全库”计数，getHouses 再叠加小区与楼层范围。
 */
function isPublishedForRent(row) {
  if (!row || typeof row !== 'object') return false;
  return isPublishable(row)
    && (row.listingPublished === undefined || row.listingPublished === true);
}

/**
 * 服务端权威解析发布位（用于普通编辑/创建/关联保存，区别于专用 publish 端点）：
 * - 新记录：一律下架（false）；
 * - 显式下架（false）：下架；
 * - 显式上架（true）：仅当旧记录与合并结果都具备出租资格才允许，否则强制下架，
 *   避免“待核/旧下架/已租”在同一次提交中被改为空房并上架；
 * - 未提交发布位（undefined）：仅当旧记录与合并结果都具备资格且旧发布位确为 true 才保留，
 *   否则下架；绝不返回 undefined（保护不合法合并，且不把 undefined 写入数据库）。
 */
function resolveListingPublished(submitted, old, merged) {
  if (!old || typeof old !== 'object') return false;
  if (submitted === false) return false;
  if (submitted === true) {
    return isPublishable(old) && isPublishable(merged) ? true : false;
  }
  return isPublishable(old) && isPublishable(merged) && old.listingPublished === true
    ? true
    : false;
}

module.exports = Object.freeze({
  STATUS,
  LEGACY_STATUS,
  CANONICAL_STATUSES,
  PUBLISH_ON,
  PUBLISH_OFF,
  normalizeStatus,
  rentableStatuses,
  isRentable,
  isPublishable,
  isPublishedForRent,
  resolveListingPublished,
});
