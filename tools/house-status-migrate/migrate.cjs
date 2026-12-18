'use strict';

/**
 * 房源状态迁移工具（仅 dry-run，永不写库、永不写文件）。
 *
 * 迁移口径与 cloudfunctions/getHouses/listing-scope.js 保持一致：
 *   在租 → 空房（旧“在租”实为“可出租”）
 *   占用 → 暂用
 *   下架 → listingPublished=false（发布状态，绝不删除，占用状态未知→人工复核）
 *   其余（已四态 / 未知 / 缺失）→ 保守保留，未知项标记人工复核
 *
 * 幂等：对 after 结果再次迁移不会产生新的变更。
 * 本工具只做“读取 + 差异预览”，不提供任何写入能力，也不连接任何数据库。
 * 版本冲突信息：before/after 原样保留 revision/updatedAt，供真正执行迁移时按
 * revision（或 updatedAt）做乐观锁，检测“预览后被他人修改”的冲突。
 */

const listing = require('../../cloudfunctions/getHouses/listing-scope.js');

/** 迁移执行时用于乐观锁的版本标识：revision 优先，缺省回退 updatedAt。 */
function versionOf(row) {
  if (!row || typeof row !== 'object') return null;
  if (row.revision !== undefined) return row.revision;
  if (row.updatedAt !== undefined) return row.updatedAt;
  return null;
}

/** 对单条房源计算迁移前后差异（纯函数，不修改入参）。 */
function migrateHouse(row) {
  const before = row && typeof row === 'object' ? row : {};
  const after = { ...before };
  const changes = [];
  const review = [];
  const rawStatus = before.status;

  if (rawStatus === '在租') {
    after.status = listing.STATUS.VACANT;
    changes.push('status: 在租 → 空房');
  } else if (rawStatus === '占用') {
    after.status = listing.STATUS.TEMPORARY;
    changes.push('status: 占用 → 暂用');
  } else if (rawStatus === '下架') {
    // 下架是发布状态而非房源状态；绝不删除，占用状态未知时只标记复核。
    if (after.listingPublished !== false) {
      after.listingPublished = false;
      changes.push('listingPublished → false（下架=发布状态，非删除）');
    }
    review.push('原“下架”房源占用状态未知，需人工确认 空房/已租/维修/暂用');
  } else if (rawStatus === undefined || rawStatus === null || rawStatus === '') {
    review.push('房源缺少状态，保守保留');
  } else if (listing.normalizeStatus(rawStatus) === null) {
    review.push(`未识别状态“${String(rawStatus)}”，保守保留不迁移`);
  }

  return { before, after, changes, review, needsReview: review.length > 0 };
}

/** 批量计算迁移差异；只返回统计与逐条结果，不做任何写入。 */
function migrateHouses(rows) {
  const items = (Array.isArray(rows) ? rows : []).map(migrateHouse);
  const changed = items.filter((item) => item.changes.length > 0);
  const needsReview = items.filter((item) => item.needsReview);
  return {
    total: items.length,
    changed: changed.length,
    needsReview: needsReview.length,
    items,
  };
}

/** 命令行差异预览：node migrate.cjs [json文件]（缺省用内置合成示例）。 */
function renderDiff(result) {
  const lines = [];
  lines.push(`共 ${result.total} 条 · 变更 ${result.changed} 条 · 需人工复核 ${result.needsReview} 条`);
  lines.push('');
  for (const item of result.items) {
    const id = item.before._id || item.before.id || '(无 id)';
    const marker = item.changes.length ? '变更' : (item.needsReview ? '复核' : '不变');
    lines.push(`[${marker}] ${id}`);
    if (item.changes.length) {
      for (const c of item.changes) lines.push(`    - ${c}`);
    }
    if (item.review.length) {
      for (const r of item.review) lines.push(`    ! ${r}`);
    }
    if (item.changes.length) {
      lines.push(`    前: { status: ${JSON.stringify(item.before.status)}, listingPublished: ${JSON.stringify(item.before.listingPublished)}, version: ${JSON.stringify(versionOf(item.before))} }`);
      lines.push(`    后: { status: ${JSON.stringify(item.after.status)}, listingPublished: ${JSON.stringify(item.after.listingPublished)}, version: ${JSON.stringify(versionOf(item.after))} }`);
    }
  }
  return lines.join('\n');
}

function syntheticSample() {
  return [
    { _id: 'h-1', status: '在租', title: '已上架待出租', listingPublished: true, revision: 3 },
    { _id: 'h-2', status: '占用', title: '旧“占用”房源', revision: 1 },
    { _id: 'h-3', status: '下架', title: '已下架房源', revision: 5 },
    { _id: 'h-4', status: '已租', title: '已出租房源', revision: 2 },
    { _id: 'h-5', status: '维修', title: '维修中房源', revision: 4 },
    { _id: 'h-6', status: '空房', title: '已四态房源', revision: 6 },
    { _id: 'h-7', title: '缺失状态房源', revision: 0 },
    { _id: 'h-8', status: '待售', title: '未识别状态房源', revision: 8 },
  ];
}

function main(argv) {
  const file = argv[2];
  let rows;
  if (file) {
    rows = JSON.parse(require('node:fs').readFileSync(file, 'utf8'));
  } else {
    rows = syntheticSample();
  }
  const result = migrateHouses(rows);
  process.stdout.write(renderDiff(result) + '\n');
  process.stdout.write('\n（dry-run：未写入任何数据）\n');
}

if (require.main === module) {
  main(process.argv);
}

module.exports = { migrateHouse, migrateHouses, renderDiff, syntheticSample, versionOf };
