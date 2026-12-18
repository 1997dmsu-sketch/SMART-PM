import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../server.mjs";
import { LocalStore, CloudStore } from "../lib/store.mjs";
import { Accounts } from "../lib/auth.mjs";
let app, dir, url, admin, viewer, editor;
async function request(
  path,
  { method = "GET", data, auth = admin, origin = url, csrf = true, raw } = {},
) {
  const headers = { Origin: origin };
  if (auth) {
    headers.Cookie = auth.cookie;
    if (csrf) headers["X-CSRF-Token"] = auth.csrf;
  }
  if (!raw) headers["Content-Type"] = "application/json";
  const r = await fetch(url + "/api/" + path, {
    method,
    headers,
    body: raw || (data === undefined ? undefined : JSON.stringify(data)),
  });
  return {
    status: r.status,
    data: await r.json(),
    cookie: r.headers.get("set-cookie")?.split(";")[0],
  };
}
async function login(username, password) {
  const r = await request("login", {
    method: "POST",
    data: { username, password },
    auth: null,
  });
  assert.equal(r.status, 200);
  return { ...r.data, cookie: r.cookie };
}
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "smartpm-admin-"));
  app = await createApp({ directory: dir });
  await new Promise((resolve) => app.server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${app.server.address().port}`;
  const r = await request("demo-login", {
    method: "POST",
    data: {},
    auth: null,
  });
  admin = { ...r.data, cookie: r.cookie };
  for (const role of ["viewer", "editor"])
    await app.accounts.save({
      username: role,
      name: role,
      role,
      password: "test-only-password-123",
      enabled: true,
    });
  viewer = await login("viewer", "test-only-password-123");
  editor = await login("editor", "test-only-password-123");
});
after(async () => {
  await new Promise((r) => app.server.close(r));
  await rm(dir, { recursive: true, force: true });
});
const house = {
  title: "测试房源",
  community: "测试小区",
  address: "101",
  price: 2000,
  area: 50,
  rooms: "1室1厅",
  rentType: "整租",
  status: "空房",
  listingPublished: false,
  availableForRent: true,
  cover: "",
  description: "测试",
};
test("anonymous clients cannot read protected data", async () => {
  assert.equal((await request("users", { auth: null })).status, 401);
});
test("origin and CSRF are checked before mutations", async () => {
  assert.equal(
    (
      await request("houses", {
        method: "POST",
        data: house,
        origin: "https://attacker.invalid",
      })
    ).status,
    403,
  );
  assert.equal(
    (await request("houses", { method: "POST", data: house, csrf: false }))
      .status,
    403,
  );
});
test("viewer cannot write or upload; editor cannot bind or manage accounts", async () => {
  for (const [path, auth, data] of [
    ["houses", viewer, house],
    ["uploads", viewer, {}],
    [
      "users/demo-user-1/binding",
      editor,
      { action: "bind", houseId: "ROOM-102" },
    ],
    ["accounts", editor, {}],
  ])
    assert.equal(
      (await request(path, { method: "POST", data, auth })).status,
      403,
    );
  assert.equal((await request("audit", { auth: editor })).status, 403);
});
test("house creation, filtering, publishing, auditing and persistence", async () => {
  const created = await request("houses", {
    method: "POST",
    data: { ...house, role: "admin" },
    auth: editor,
  });
  assert.equal(created.status, 201);
  assert.equal(created.data.role, undefined);
  assert.equal(created.data.status, "空房");
  assert.equal(created.data.listingPublished, false);
  const id = created.data._id;
  assert.equal(
    (
      await request(`houses/${id}`, {
        method: "PUT",
        data: { ...house, status: "空房", listingPublished: true, expectedRevision: 1 },
      })
    ).status,
    200,
  );
  const list = await request("houses?q=测试房源&status=空房");
  assert.equal(list.data.total, 1);
  assert.equal(list.data.rows[0]._id, id);
  assert.equal(list.data.rows[0].listingPublished, true);
  const audit = await request("audit?q=" + id);
  assert.equal(audit.data.total, 2);
  const persisted = await new LocalStore(dir).init();
  const saved = (await persisted.list("houses")).find((h) => h._id === id);
  assert.equal(saved.status, "空房");
  assert.equal(saved.listingPublished, true);
});
test("house status supports four states, maps legacy values and keeps 下架 as publish only", async () => {
  for (const status of ["空房", "已租", "维修", "暂用"]) {
    const r = await request("houses", {
      method: "POST",
      data: { ...house, status },
    });
    assert.equal(r.status, 201, status);
    assert.equal(r.data.status, status);
  }
  // 旧状态兼容：在租 → 空房；占用 → 暂用
  assert.equal(
    (await request("houses", { method: "POST", data: { ...house, status: "在租" } }))
      .data.status,
    "空房",
  );
  assert.equal(
    (await request("houses", { method: "POST", data: { ...house, status: "占用" } }))
      .data.status,
    "暂用",
  );
  // 下架是发布状态，不得写入房源状态
  assert.equal(
    (await request("houses", { method: "POST", data: { ...house, status: "下架" } }))
      .status,
    400,
  );
  // 上架状态必须是布尔
  assert.equal(
    (await request("houses", { method: "POST", data: { ...house, listingPublished: "true" } }))
      .status,
    400,
  );
});
test("publish endpoint flips only the publish bit and refuses non-rentable houses", async () => {
  const created = await request("houses", { method: "POST", data: house });
  const id = created.data._id;
  assert.equal(created.data.listingPublished, false);
  assert.equal(created.data.revision, 1);
  // 上架：只改发布位，业务字段不变
  const published = await request(`houses/${id}/publish`, {
    method: "POST",
    data: { listingPublished: true, expectedRevision: 1 },
  });
  assert.equal(published.status, 200);
  assert.equal(published.data.listingPublished, true);
  assert.equal(published.data.status, "空房");
  assert.equal(published.data.title, "测试房源");
  assert.equal(published.data.price, 2000);
  assert.equal(published.data.revision, 2);
  // 已租/维修/暂用/不具备出租资格 不能上架
  for (const patch of [
    { status: "已租", availableForRent: false },
    { status: "维修", availableForRent: false },
    { status: "暂用", availableForRent: false },
    { availableForRent: false },
  ]) {
    const r = await request("houses", { method: "POST", data: { ...house, ...patch } });
    assert.equal(r.status, 201, JSON.stringify(patch));
    const blocked = await request(`houses/${r.data._id}/publish`, {
      method: "POST",
      data: { listingPublished: true, expectedRevision: r.data.revision },
    });
    assert.equal(blocked.status, 400, JSON.stringify(patch));
  }
  // 公共/测试标记（非表单白名单字段）同样不能被上架
  const publicRow = (await app.store.list("houses")).find((h) => h._id === id);
  await app.store.change("houses", id, (old) => ({ isPublic: true, revision: (Number(old.revision) || 0) + 1 }), { actor: "test", actorId: "test", action: "test" });
  const publicBlocked = await request(`houses/${id}/publish`, {
    method: "POST",
    data: { listingPublished: true, expectedRevision: (await app.store.list("houses")).find((h) => h._id === id).revision },
  });
  assert.equal(publicBlocked.status, 400, "isPublic");
  await app.store.change("houses", id, (old) => ({ isPublic: false, isTestPreset: true, revision: (Number(old.revision) || 0) + 1 }), { actor: "test", actorId: "test", action: "test" });
  const testBlocked = await request(`houses/${id}/publish`, {
    method: "POST",
    data: { listingPublished: true, expectedRevision: (await app.store.list("houses")).find((h) => h._id === id).revision },
  });
  assert.equal(testBlocked.status, 400, "isTestPreset");
  assert.equal(publicRow.listingPublished, true, "原始记录未被测试改动的字段不受影响");
});
test("revision guard rejects missing, invalid and stale versions without losing updates", async () => {
  const created = await request("houses", { method: "POST", data: house });
  const id = created.data._id;
  assert.equal(created.data.revision, 1);
  // 缺失 / 无效 / 过期 / 脏版本 一律 409，不丢更新；不做类型强转
  assert.equal((await request(`houses/${id}`, { method: "PUT", data: { ...house, price: 3000 } })).status, 409, "缺失版本");
  assert.equal((await request(`houses/${id}`, { method: "PUT", data: { ...house, price: 3000, expectedRevision: "abc" } })).status, 409, "无效版本");
  for (const dirty of [null, false, true, [], "0", "1", -1, 1.5]) {
    assert.equal(
      (await request(`houses/${id}`, { method: "PUT", data: { ...house, price: 3000, expectedRevision: dirty } })).status,
      409,
      `脏版本 ${JSON.stringify(dirty)} 不得被强转为合法版本`,
    );
  }
  assert.equal((await request(`houses/${id}`, { method: "PUT", data: { ...house, price: 3000, expectedRevision: 0 } })).status, 409, "过期版本");
  assert.equal((await request(`houses/${id}/publish`, { method: "POST", data: { listingPublished: true, expectedRevision: 0 } })).status, 409, "发布过期版本");
  // 用正确版本编辑 → 200，revision 递增，业务字段保留
  const okEdit = await request(`houses/${id}`, { method: "PUT", data: { ...house, price: 3000, expectedRevision: 1 } });
  assert.equal(okEdit.status, 200);
  assert.equal(okEdit.data.price, 3000);
  assert.equal(okEdit.data.revision, 2);
  const persisted = (await app.store.list("houses")).find((h) => h._id === id);
  assert.equal(persisted.price, 3000);
  assert.equal(persisted.status, "空房");
});
test("edit/create/saveListing force non-qualified houses to stay delisted", async () => {
  // 新建即使提交 listingPublished=true 也一律下架
  const created = await request("houses", { method: "POST", data: { ...house, listingPublished: true } });
  assert.equal(created.data.listingPublished, false);
  // 已租不可通过编辑直接上架
  const rented = await request("houses", { method: "POST", data: { ...house, status: "已租", availableForRent: false } });
  const rentedEdit = await request(`houses/${rented.data._id}`, {
    method: "PUT",
    data: { ...house, status: "已租", availableForRent: false, listingPublished: true, expectedRevision: rented.data.revision },
  });
  assert.equal(rentedEdit.status, 200);
  assert.equal(rentedEdit.data.listingPublished, false, "已租编辑不得上架");
  // 旧下架（占用未知）不能同一次提交改为空房并上架
  const legacyDelisted = await request("houses", { method: "POST", data: { ...house, status: "空房", listingPublished: false } });
  await app.store.change("houses", legacyDelisted.data._id, (old) => ({ status: "下架", listingPublished: false, revision: (Number(old.revision) || 0) + 1 }), { actor: "t", actorId: "t", action: "t" });
  const legacyRow = (await app.store.list("houses")).find((h) => h._id === legacyDelisted.data._id);
  const legacyEdit = await request(`houses/${legacyDelisted.data._id}`, {
    method: "PUT",
    data: { ...house, status: "空房", listingPublished: true, expectedRevision: legacyRow.revision },
  });
  assert.equal(legacyEdit.status, 200);
  assert.equal(legacyEdit.data.listingPublished, false, "旧下架不能同一次提交改为空房并上架");
});
test("houses filter matches 下架 by listingPublished=false and normalizes legacy status", async () => {
  const delisted = await request("houses", { method: "POST", data: { ...house, listingPublished: false } });
  // 新建一律下架，只有走 publish 端点才转上架
  const created = await request("houses", { method: "POST", data: house });
  const live = await request(`houses/${created.data._id}/publish`, {
    method: "POST",
    data: { listingPublished: true, expectedRevision: created.data.revision },
  });
  assert.equal(live.data.listingPublished, true);
  const filtered = await request("houses?status=下架&pageSize=100");
  const ids = filtered.data.rows.map((r) => r._id);
  assert.ok(ids.includes(delisted.data._id));
  assert.ok(!ids.includes(created.data._id));
  // 旧“在租”归一为“空房”后仍可被“空房”筛选命中
  const legacy = await request("houses", { method: "POST", data: { ...house, status: "在租" } });
  assert.equal(legacy.data.status, "空房");
  const vacant = await request("houses?status=空房&pageSize=100");
  assert.ok(vacant.data.rows.some((r) => r._id === legacy.data._id));
});
test("dashboard published count aligns with getHouses rent eligibility", async () => {
  const all = await app.store.list("houses");
  const expected = all.filter((h) =>
    h.status === "空房" && h.availableForRent === true && h.listingPublished !== false &&
    h.isPublic !== true && h.isTestPreset !== true).length;
  const d = await request("dashboard");
  assert.equal(d.data.counts.published, expected);
});
test("invalid fields, image schemes and missing records fail without writes", async () => {
  const count = (await app.store.list("houses")).length;
  for (const patch of [
    { price: -1 },
    { area: "5" },
    { status: "伪造" },
    { cover: "javascript:alert(1)" },
  ])
    assert.equal(
      (
        await request("houses", {
          method: "POST",
          data: { ...house, ...patch },
        })
      ).status,
      400,
    );
  assert.equal(
    (await request("houses/missing", { method: "PUT", data: house })).status,
    404,
  );
  assert.equal((await app.store.list("houses")).length, count);
});
test("pagination is bounded and search does not interpret regex", async () => {
  assert.equal((await request("houses?pageSize=101")).status, 400);
  const r = await request("houses?page=2&pageSize=5");
  assert.equal(r.data.rows.length, 5);
  assert.equal((await request("houses?q=%5B")).data.total, 0);
});
test("content saves description compatible with miniprogram and draft status", async () => {
  const r = await request("content", {
    method: "POST",
    data: {
      title: "社区活动",
      type: "share",
      description: "活动正文",
      enabled: false,
      sortOrder: 2,
      image: "",
      author: "服务中心",
    },
  });
  assert.equal(r.status, 201);
  assert.equal(r.data.description, "活动正文");
  assert.equal(r.data.enabled, false);
});
test("room ID cannot change and duplicate IDs are rejected", async () => {
  const data = { houseId: "ROOM-101", name: "已有房产", sortOrder: 0 };
  assert.equal((await request("rooms", { method: "POST", data })).status, 409);
  assert.equal(
    (
      await request("rooms/demo-room-1", {
        method: "PUT",
        data: { ...data, houseId: "OTHER" },
      })
    ).status,
    400,
  );
});
test("binding validates room and maintains explicit binding override, without role editing", async () => {
  const path = "users/demo-user-2/binding";
  assert.equal(
    (
      await request(path, {
        method: "POST",
        data: { action: "bind", houseId: "missing" },
      })
    ).status,
    400,
  );
  for (const action of ["bind", "bind", "unbind"]) {
    const r = await request(path, {
      method: "POST",
      data: { action, houseId: "ROOM-101" },
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.housesManaged, true);
    assert.equal(r.data.houses.length, action === "unbind" ? 0 : 1);
  }
  const r = await request("users/demo-user-2", {
    method: "PUT",
    data: {
      name: "更新姓名",
      phone: "spoofed",
      role: "admin",
      houses: ["forged"],
    },
  });
  assert.equal(r.data.phone, "演示号码 002");
  assert.equal(r.data.role, undefined);
  assert.equal(r.data.houses.length, 0);
});
test("image upload rejects SVG and accepts PNG with persistent local URL", async () => {
  assert.equal(
    (await request("uploads", { method: "POST", raw: Buffer.from("<svg/>") }))
      .status,
    400,
  );
  const bytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jvDkAAAAASUVORK5CYII=",
    "base64",
  );
  const r = await request("uploads", { method: "POST", raw: bytes });
  assert.equal(r.status, 200);
  assert.match(r.data.url, /^\/uploads\//);
  assert.deepEqual(
    Buffer.from(await (await fetch(url + r.data.url)).arrayBuffer()),
    bytes,
  );
});
test("VR project attachments persist and download as attachments, with role and CSRF protection", async () => {
  await app.accounts.save({
    username: "vr_viewer",
    name: "VR viewer",
    role: "viewer",
    password: "test-only-password-123",
    enabled: true,
  });
  const viewer = await login("vr_viewer", "test-only-password-123");
  const bytes = Buffer.from(
    "<!doctype html><html><body>VR project<script>alert(1)</script></body></html>",
  );
  for (const opts of [{ auth: viewer }, { auth: null }, { csrf: false }])
    assert.ok(
      (
        await request("vr-upload?name=tour.html", {
          method: "POST",
          raw: bytes,
          ...opts,
        })
      ).status >= 400,
    );
  assert.equal(
    (await request("vr-upload?name=tour.zip", { method: "POST", raw: bytes }))
      .status,
    400,
  );
  assert.equal(
    (await request("vr-upload?name=bad.exe", { method: "POST", raw: bytes }))
      .status,
    400,
  );
  const file = await request("vr-upload?name=tour.html", {
    method: "POST",
    raw: bytes,
    auth: editor,
  });
  assert.equal(file.status, 200);
  const data = {
    title: "VR 测试",
    type: "share",
    description: "",
    enabled: false,
    sortOrder: 1,
    vrUrl: "https://example.com/tour",
    vrFile: file.data,
  };
  const saved = await request("content", { method: "POST", data });
  assert.equal(saved.status, 201);
  assert.equal(saved.data.vrFile.name, "tour.html");
  assert.equal(saved.data.vrUrl, data.vrUrl);
  const response = await fetch(url + "/api/vr-download?id=" + saved.data._id, {
    headers: { Cookie: viewer.cookie },
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-disposition"), /^attachment/);
  assert.match(response.headers.get("content-security-policy"), /sandbox/);
  assert.equal(await response.text(), bytes.toString());
  assert.equal((await fetch(url + file.data.url)).status, 404);
  assert.equal(
    (await request("vr-download?id=" + saved.data._id, { auth: null })).status,
    401,
  );
  assert.equal(
    (
      await request("content", {
        method: "POST",
        data: { ...data, vrUrl: "javascript:alert(1)" },
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await request("content", {
        method: "POST",
        data: {
          ...data,
          vrFile: { ...file.data, url: "/vr-files/../../accounts.json" },
        },
      })
    ).status,
    400,
  );
  const cleared = await request("content/" + saved.data._id, {
    method: "PUT",
    data: { ...data, vrFile: null, vrUrl: "" },
  });
  assert.equal(cleared.data.vrFile, null);
  assert.equal(cleared.data.vrUrl, "");
});

test("account permissions change revokes sessions and never exposes hashes", async () => {
  const account = app.accounts.rows.find((a) => a.username === "viewer");
  const r = await request("accounts", {
    method: "POST",
    data: { ...account, passwordHash: "untrusted", enabled: false },
  }); // ID is explicit, not mass assigned
  assert.equal(r.status, 409);
  const updated = await request("accounts", {
    method: "POST",
    data: {
      id: account._id,
      username: account.username,
      name: "停用成员",
      role: "viewer",
      enabled: false,
    },
  });
  assert.equal(updated.status, 200);
  assert.equal(updated.data.passwordHash, undefined);
  assert.equal((await request("houses", { auth: viewer })).status, 401);
  const logs = await request("audit");
  assert.ok(logs.data.rows.some((r) => r.action === "更新管理员账号"));
});
test("logout invalidates the session cookie", async () => {
  const a = await login("editor", "test-only-password-123");
  assert.equal(
    (await request("logout", { method: "POST", data: {}, auth: a })).status,
    200,
  );
  assert.equal((await request("me", { auth: a })).status, 401);
});
test("cloud mode fails closed instead of silently using demo storage", async () => {
  await assert.rejects(
    createApp({
      mode: "live",
      directory: dir,
      origin: "https://admin.example.com",
    }),
    /cloud store/,
  );
});
test("cloud store writes business record and audit within the same transaction", async () => {
  const writes = [];
  let txUsed = false;
  const db = {
    runTransaction: async (fn) => {
      txUsed = true;
      return fn({
        collection: (name) => ({
          doc: (id) => ({
            get: async () => ({
              data: [{ _id: id, title: "old", preserve: "yes" }],
            }),
            set: async (data) => writes.push({ name, id, data }),
          }),
        }),
      });
    },
  };
  const store = new CloudStore({ database: () => db });
  const r = await store.change("houses", "id", () => ({ title: "new" }), {
    actor: "admin",
    action: "编辑",
  });
  assert.equal(txUsed, true);
  assert.equal(writes.length, 2);
  assert.equal(r.preserve, "yes");
  assert.equal(writes[1].name, "admin_audit");
  assert.equal(writes[0].data._id, undefined);
});
test("static responses include CSP and do not serve data or secrets", async () => {
  const r = await fetch(url + "/");
  assert.match(
    r.headers.get("content-security-policy"),
    /frame-ancestors 'none'/,
  );
  assert.equal((await fetch(url + "/.data/demo/accounts.json")).status, 404);
  assert.equal((await fetch(url + "/server.mjs")).status, 404);
});
test("concurrent room creation cannot create duplicate property identifiers", async () => {
  const data = { houseId: "ROOM-RACE", name: "并发测试房产", sortOrder: 0 };
  const results = await Promise.all(
    [1, 2].map(() => request("rooms", { method: "POST", data })),
  );
  assert.deepEqual(results.map((r) => r.status).sort(), [201, 409]);
});
test("password changes require old password and revoke previous sessions", async () => {
  await app.accounts.save({
    username: "password_test",
    name: "改密测试",
    role: "viewer",
    password: "old-test-password-123",
    enabled: true,
  });
  const a = await login("password_test", "old-test-password-123");
  assert.equal(
    (
      await request("password", {
        method: "POST",
        auth: a,
        data: { oldPassword: "wrong", newPassword: "new-test-password-123" },
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await request("password", {
        method: "POST",
        auth: a,
        data: {
          oldPassword: "old-test-password-123",
          newPassword: "new-test-password-123",
        },
      })
    ).status,
    200,
  );
  assert.equal((await request("me", { auth: a })).status, 401);
  await login("password_test", "new-test-password-123");
});
test("repeated invalid login requests are throttled", async () => {
  for (let i = 0; i < 8; i++)
    assert.equal(
      (
        await request("login", {
          method: "POST",
          auth: null,
          data: { username: "invalid", password: "invalid" },
        })
      ).status,
      401,
    );
  assert.equal(
    (
      await request("login", {
        method: "POST",
        auth: null,
        data: { username: "invalid", password: "invalid" },
      })
    ).status,
    429,
  );
});
test("property HTTP endpoints enforce admin writes and listing snapshots come from the room", async () => {
  const before = (await app.store.list("property_catalog")).length;
  assert.equal(
    (
      await request("property/catalog", {
        method: "POST",
        auth: editor,
        data: { kind: "community", name: "denied" },
      })
    ).status,
    403,
  );
  assert.equal((await app.store.list("property_catalog")).length, before);
  const make = async (data) => {
    const r = await request("property/catalog", { method: "POST", data });
    assert.equal(r.status, 201);
    return r.data;
  };
  const c = await make({ kind: "community", name: "接口测试小区" }),
    b = await make({ kind: "building", name: "1栋", parentId: c._id }),
    f = await make({ kind: "floor", name: "1层", level: 1, parentId: b._id }),
    l = await make({
      kind: "layout",
      name: "一房一厅",
      code: "A1",
      bedrooms: 1,
      livingRooms: 1,
      parentId: b._id,
    });
  const added = await request("property/rooms", {
    method: "POST",
    data: { floorId: f._id, layoutId: l._id, numbers: ["101"] },
  });
  assert.equal(added.status, 201);
  const listing = await request("houses", {
    method: "POST",
    auth: editor,
    data: {
      ...house,
      community: "forged",
      rooms: "9室9厅",
      propertyRoomId: added.data.ids[0],
    },
  });
  assert.equal(listing.status, 201);
  assert.equal(listing.data.community, "接口测试小区");
  assert.equal(listing.data.rooms, "1室1厅");
  assert.equal(listing.data.layoutCode, "A1");
  assert.equal(
    (
      await request("property/layout", {
        method: "POST",
        auth: editor,
        data: { ids: added.data.ids, layoutId: l._id },
      })
    ).status,
    403,
  );
});
