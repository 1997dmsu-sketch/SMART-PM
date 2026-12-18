# 房源状态迁移工具（仅 dry-run）

统一 `houses.status` 为四态（空房 / 已租 / 维修 / 暂用），并把“下架”从房源状态
拆分为独立的发布状态（`listingPublished`）。本工具**只读**，只做“读取 + 差异预览”，
不写数据库、不写任何文件，也**不提供写入能力**。

状态口径与 `cloudfunctions/getHouses/listing-scope.js` 完全一致，避免迁移与查询两端漂移。

## 使用

```bash
# 无参数：用内置合成示例演示差异预览
node tools/house-status-migrate/migrate.cjs

# 传 JSON 文件（数组）路径：预览该批数据
node tools/house-status-migrate/migrate.cjs ./local-houses.json
```

输出到 stdout，最后一行固定提示“dry-run：未写入任何数据”。

## 迁移规则（保守、幂等）

| 迁移前 `status` | 迁移后 | 说明 |
| --- | --- | --- |
| `在租` | `status=空房` | 旧“在租”实为“可出租/空房” |
| `占用` | `status=暂用` | 旧“占用”→暂用 |
| `下架` | `listingPublished=false`，`status` 不动 | 下架是发布状态，非删除；占用状态未知，标记人工复核 |
| 四态之一 | 不变 | 已统一 |
| 缺失 / 未知 | 不变 | 保守保留，标记人工复核 |

- **幂等**：对迁移后的结果再次运行不会产生新的变更。
- **不删除**：任何记录都保留 `_id` 与全部业务字段，绝不落库删除。
- **不改权益**：只处理房源展示状态，不触碰住户、合同、门锁绑定。
- `availableForRent` 等既有字段保持原值，不由本工具臆测改写。
- **版本冲突信息**：差异预览中 `version` 为 `revision`（缺省回退 `updatedAt`）的版本标识。
  真正执行迁移时按该值做乐观锁——预览后若 `version` 已变化，说明记录被他人修改，应中止该条
  并人工复核，避免覆盖预览期间的新增业务数据。

## 迁移前后差异预览示例

内置合成示例 `node tools/house-status-migrate/migrate.cjs` 输出：

```text
共 8 条 · 变更 3 条 · 需人工复核 3 条

[变更] h-1
    - status: 在租 → 空房
    前: { status: "在租", listingPublished: true, version: 3 }
    后: { status: "空房", listingPublished: true, version: 3 }
[变更] h-2
    - status: 占用 → 暂用
    前: { status: "占用", listingPublished: undefined, version: 1 }
    后: { status: "暂用", listingPublished: undefined, version: 1 }
[变更] h-3
    - listingPublished → false（下架=发布状态，非删除）
    ! 原“下架”房源占用状态未知，需人工确认 空房/已租/维修/暂用
    前: { status: "下架", listingPublished: undefined, version: 5 }
    后: { status: "下架", listingPublished: false, version: 5 }
[不变] h-4
[不变] h-5
[不变] h-6
[复核] h-7
    ! 房源缺少状态，保守保留
[复核] h-8
    ! 未识别状态“待售”，保守保留不迁移

（dry-run：未写入任何数据）
```

## 回退方案

真正执行迁移前必须由主发布会话在**备份后**进行；本分支只交付 dry-run 预览与方案，不执行写入。

1. **先备份**：导出 `houses` 集合快照（含 `_id`、`status`、`listingPublished` 等全字段），
   记录快照时间与来源 SHA。
2. **可逆映射**：`空房←在租`、`暂用←占用`、`listingPublished=false←下架` 均为单向可追溯映射；
   回退时按快照逐条还原 `status` 与 `listingPublished` 原值，其余字段一律不动。
3. **逐条回退**：只回写迁移涉及的 `status` / `listingPublished` 两个字段，
   禁止整条覆盖，避免误删迁移期间新增的住户/合同/设备绑定。
4. **人工复核项**：`下架`、缺失、未识别状态的记录在迁移后仍保留原值，
   由人工确认后再单独处理，回退无需覆盖这些记录。
5. **验证**：回退后用 `getHouses` 的可见性离线测试与后台列表核对，
   确认“空房 + 上架”房源重新可出租展示，已租/维修/暂用/下架/公共/测试房源仍被隐藏。
