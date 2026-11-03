/**
 * plan.js — 写回分组计划（纯函数，可单测）
 * 这是唯一会改动用户账号的路径，逻辑必须独立且可验证。
 */

export const MAX_GROUPS = 10;   // B站关注分组上限（不含默认分组）
export const MAX_NAME_LEN = 16; // 分组名长度上限
export const BATCH_SIZE = 10;   // 每批人数（接口上限 20，留余量）

export const UNCLASSIFIED = new Set(['未分类', '未抓到视频']);

export function chunk(arr, size = BATCH_SIZE) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/**
 * 生成写回计划
 * @param {Array<{name:string, items:Array}>} groups 分类分组（来自 groupResults）
 * @param {Array<{tagid:number, name:string, count:number}>} existing 现有分组
 * @param {object} [prev] 上一次的计划行，用于保留用户手动选择
 */
export function buildWritePlan(groups, existing = [], prev = null) {
  const existingByName = new Map(existing.map((g) => [g.name, g]));
  const prevByName = new Map((prev ?? []).map((r) => [r.category, r]));

  const rows = groups.map((g) => {
    const kept = prevByName.get(g.name);
    const hit = existingByName.get(g.name);
    const isUnclassified = UNCLASSIFIED.has(g.name);
    const defaultTarget = isUnclassified ? 'skip' : hit ? String(hit.tagid) : 'new';
    return {
      category: g.name,
      count: g.items.length,
      fids: g.items.map((it) => it.mid),
      target: kept ? kept.target : defaultTarget,
      skip: kept ? kept.skip : isUnclassified,
      invalid: false,
    };
  });

  return finalize(rows, existing);
}

/** 根据当前行重新汇总（用户改动选择后调用） */
export function finalize(rows, existing = []) {
  const existingNames = new Set(existing.map((g) => g.name));
  const active = rows.filter((r) => !r.skip);

  const willCreate = active
    .filter((r) => r.target === 'new' && !existingNames.has(r.category))
    .map((r) => r.category);

  const afterCount = existing.length + willCreate.length;

  for (const r of rows) {
    r.invalid = !r.skip && r.target === 'new' && r.category.length > MAX_NAME_LEN;
  }

  return {
    rows,
    willCreate,
    afterCount,
    overLimit: afterCount > MAX_GROUPS,
    invalidNames: rows.filter((r) => r.invalid).map((r) => r.category),
    moveCount: active.reduce((n, r) => n + r.count, 0),
    canRun: active.length > 0 && afterCount <= MAX_GROUPS && !rows.some((r) => r.invalid),
  };
}

/**
 * 拆执行步骤：先建组拿 tagid，再分批移动
 * @returns {Array<{action:'create'|'move', category:string, tagid?:number, fids?:Array, batch?:number}>}
 */
export function buildActions(plan, ups, resolveTagid, { excludeSpecial = false } = {}) {
  const actions = [];
  // 特别关注和普通分组在 B 站是两回事，可以并存 —— 默认一起写回。
  // 传 excludeSpecial: true 才会剔除（留给"只想动普通分组"的场景）。
  const special = excludeSpecial
    ? new Set((ups ?? []).filter((u) => u.special || u.origTag === -10).map((u) => u.mid))
    : new Set();

  for (const row of plan.rows) {
    if (row.skip) continue;
    const tagid = row.target === 'new' ? resolveTagid(row.category) : Number(row.target);
    if (tagid === undefined || tagid === null || Number.isNaN(tagid)) continue;

    if (row.target === 'new') actions.push({ action: 'create', category: row.category, tagid });
    const fids = (row.fids ?? []).filter((mid) => !special.has(mid));
    chunk(fids).forEach((batch, i) =>
      actions.push({ action: 'move', category: row.category, tagid, fids: batch, batch: i })
    );
  }
  return actions;
}
