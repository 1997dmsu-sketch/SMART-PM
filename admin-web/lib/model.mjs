import { vrLink, vrFile } from "./vr.mjs";
// 房源状态与上架范围单一事实来源（与 getHouses 云函数同源）。
import listingScope from "../../cloudfunctions/getHouses/listing-scope.js";
export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
export const fail = (message, status = 400) => {
  throw new HttpError(status, message);
};
/**
 * 房源并发保护：revision 乐观锁。只接受非负安全整数，不做任何类型强转
 * （Number(null/false/[]) 均会被强转为 0、true 为 1，故直接拒绝）；旧行缺字段以 0 为初始版本。
 */
export function checkRevision(old, expected) {
  if (!Number.isSafeInteger(expected) || expected < 0) fail("缺少或无效的版本号，请刷新后重试", 409);
  const current = Number.isSafeInteger(old?.revision) ? old.revision : 0;
  if (expected !== current) fail("记录已被他人更新，请刷新后重试", 409);
}
export const resources = ["houses", "content", "users", "rooms"];
export function authorize(role, resource, write = false) {
  if (!["admin", "editor", "viewer"].includes(role)) fail("无管理权限", 403);
  if (
    write &&
    (role === "viewer" ||
      (role === "editor" &&
        !["houses", "content", "uploads"].includes(resource)))
  )
    fail("当前角色没有此操作权限", 403);
  if (["accounts", "audit"].includes(resource) && role !== "admin")
    fail("仅系统管理员可访问", 403);
}
function str(v, label, max = 200, required = false) {
  if (typeof v !== "string") fail(`${label}格式错误`);
  v = v.trim();
  if (v.length > max || (required && !v))
    fail(`${label}${required ? "不能为空，且" : ""}最多 ${max} 字`);
  return v;
}
function num(v, label, min = 0, max = 1e8) {
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max)
    fail(`${label}超出允许范围`);
  return v;
}
function choice(v, values, label) {
  if (!values.includes(v)) fail(`${label}选项无效`);
  return v;
}
export function imageURL(v) {
  v = str(v, "图片地址", 1200);
  if (
    v &&
    !/^https:\/\/[^\s]+$|^cloud:\/\/[^\s]+$|^\/uploads\/[a-f0-9-]+\.(png|jpg|webp)$|^\/assets\/room-[123]\.jpg$/.test(
      v,
    )
  )
    fail("图片仅支持 HTTPS、云存储地址或本地上传图片");
  return v;
}
export function validate(resource, data) {
  if (!data || typeof data !== "object" || Array.isArray(data))
    fail("提交数据格式错误");
  // Field allowlists prevent editing identity, roles, or arbitrary database fields.
  if (resource === "houses") {
    const status = (() => {
      const normalized = listingScope.normalizeStatus(data.status);
      if (normalized) return normalized;
      if (data.status === "下架")
        fail("下架属于上架状态，请使用上架/下架开关，勿写入房源状态");
      fail("状态选项无效");
    })();
    const record = {
      title: str(data.title, "房源标题", 100, true),
      community: str(data.community, "小区", 80, true),
      address: str(data.address || "", "地址"),
      price: num(data.price, "月租金"),
      area: num(data.area, "面积", 1, 100000),
      rooms: str(data.rooms, "户型", 40, true),
      orientation: str(data.orientation || "", "朝向", 20),
      rentType: choice(data.rentType, ["整租", "合租"], "租赁方式"),
      status,
      description: str(data.description || "", "描述", 5000),
      cover: imageURL(data.cover || ""),
      images: (Array.isArray(data.images) ? data.images : [])
        .slice(0, 12)
        .map(imageURL),
      tags: (Array.isArray(data.tags) ? data.tags : [])
        .slice(0, 8)
        .map((t) => str(t, "标签", 20)),
    };
    // 上架/下架是发布状态，独立于房源状态；缺省不写入，避免覆盖既有发布状态。
    if (data.listingPublished !== undefined) {
      record.listingPublished =
        typeof data.listingPublished === "boolean"
          ? data.listingPublished
          : fail("上架状态错误");
    }
    // 出租资格：与 getHouses 可见性一致，上架前须明确具备出租资格。
    if (data.availableForRent !== undefined) {
      record.availableForRent =
        typeof data.availableForRent === "boolean"
          ? data.availableForRent
          : fail("出租资格错误");
    }
    return record;
  }
  if (resource === "content")
    return {
      title: str(data.title, "标题", 100, true),
      type: choice(data.type, ["share", "house"], "内容分类"),
      description: str(data.description || "", "正文", 5000),
      image: imageURL(data.image || ""),
      vrUrl: vrLink(data.vrUrl),
      vrFile: vrFile(data.vrFile),
      author: str(data.author || "物业服务中心", "发布人", 50),
      enabled:
        typeof data.enabled === "boolean" ? data.enabled : fail("发布状态错误"),
      sortOrder: num(data.sortOrder, "排序", 0, 999999),
    };
  if (resource === "rooms")
    return {
      houseId: str(data.houseId, "房产编号", 80, true),
      name: str(data.name, "房产名称", 100, true),
      community: str(data.community || "", "小区", 80),
      address: str(data.address || "", "地址"),
      sortOrder: num(data.sortOrder || 0, "排序", 0, 999999),
    };
  if (resource === "users") return { name: str(data.name, "姓名", 80, true) };
  fail("未知资源", 404);
}
export function publicRecord(resource, row) {
  if (resource !== "users") return row;
  return Object.fromEntries(
    [
      "_id",
      "name",
      "nickname",
      "phone",
      "houses",
      "housesManaged",
      "createdAt",
      "lastLoginAt",
    ]
      .filter((k) => k in row)
      .map((k) => [k, row[k]]),
  );
}
export function filterRows(
  rows,
  { q = "", status = "", page = 1, pageSize = 10 } = {},
  resource = "",
) {
  q = String(q).trim().toLowerCase();
  page = Number(page);
  pageSize = Number(pageSize);
  if (
    !Number.isInteger(page) ||
    page < 1 ||
    !Number.isInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > 100
  )
    fail("分页参数无效");
  const matched = rows.filter(
    (r) => {
      if (q && ![
        r.title,
        r.name,
        r.nickname,
        r.phone,
        r.community,
        r.address,
        r.houseId,
        r.actor,
        r.action,
        r.target,
      ].some((v) => String(v || "").toLowerCase().includes(q))) return false;
      if (!status) return true;
      // 房源：按四态（旧“在租/占用”归并）或“下架”发布状态过滤，口径独立；
      // 其它资源继续按 status ?? enabled 原样匹配，不受房源状态归并污染。
      if (resource === "houses") {
        if (status === "下架")
          return r.listingPublished === false || r.status === "下架";
        return String(listingScope.normalizeStatus(r.status) ?? r.status) === status;
      }
      return String(r.status ?? r.enabled) === status;
    },
  );
  return {
    rows: matched.slice((page - 1) * pageSize, page * pageSize),
    total: matched.length,
    page,
    pageSize,
  };
}
