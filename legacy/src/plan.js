/**
 * plan.js — 写回分组计划（纯函数，可单测）
 * 这是唯一会改动用户账号的路径，逻辑必须独立且可验证。
 */

/**
 * B站关注分组的数量上限 —— 没有可靠常量，别再用它做硬拦截。
 *
 * 公开资料给过 10 / 15 / 16 三种值，且会随账号与版本变化，官方从未承诺固定值。
 * 早先这里写死 10 并当成硬门槛（超过就不让写回），等于拿一个不确定的假设
 * 阻止用户完成正常操作 —— 明明还能建的分组被判成"会失败"。
 *
 * 现在的分工：
 *   - 本常量只作「可能超限」的软提示线，UI 出黄字，不参与 canRun
 *   - 真正的判据交给 x/relation/tag/create：真超了它会报错，
 *     写回当场中断、已完成部分保留并可撤销
 */
export const MAX_GROUPS = 16;   // 软提示线，不是硬限制
export const MAX_NAME_LEN = 16; // 分组名长度上限（这条各来源一致，接口按字符数校验）
export const BATCH_SIZE = 10;   // 每批人数（接口上限 20，留余量）

export const UNCLASSIFIED = new Set(['未分类', '未抓到视频']);

export function chunk(arr, size = BATCH_SIZE) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/**
 * 生成写回计划
 * @param {Array<{name:string, items:Array}>} groups 分类分组（来自 groupResults，一个 UP 可能出现在多个组）
 * @param {Array<{tagid:number, name:string, count:number}>} existing 现有分组
 * @param {object} [prev] 上一次的计划行，用于保留用户手动选择
 * @param {object} [opts]
 * @param {Map<number|string,string>} [opts.primaryOf] mid → 主分类名，一对一裁决用
 */
export function buildWritePlan(groups, existing = [], prev = null, opts = {}) {
  const primaryOf = opts.primaryOf instanceof Map ? opts.primaryOf : null;
  const existingByName = new Map(existing.map((g) => [g.name, g]));
  const prevByName = new Map((prev ?? []).map((r) => [r.category, r]));
  const groupNames = new Set(groups.map((g) => g.name));

  // 一对一裁决。B 站 addUsers 是「移动」语义，一个 UP 只能属于一个分组；
  // 而 groupResults 是有意让一个 UP 出现在多个分类下的（展示需要）。
  // 不裁决的后果：同一个 fid 被依次移进不同 tagid，最终归属取决于分组行顺序，
  // 撤销记录里同一 fid 出现多条、原组记录重复。
  //
  // 优先按主分类定归属；没有主分类信息时退回「先到先得」。
  // 不能靠组顺序猜主分类 —— groupResults 的组是按人数降序排的。
  const owner = new Map();
  for (const g of groups) {
    for (const it of g.items ?? []) {
      const mid = Number(it?.mid);
      if (!Number.isFinite(mid) || mid <= 0 || owner.has(mid)) continue;
      owner.set(mid, g.name);
    }
  }
  if (primaryOf) {
    for (const [k, name] of primaryOf) {
      const mid = Number(k);
      if (owner.has(mid) && groupNames.has(name)) owner.set(mid, name);
    }
  }

  const rows = groups.map((g) => {
    const kept = prevByName.get(g.name);
    const hit = existingByName.get(g.name);
    const isUnclassified = UNCLASSIFIED.has(g.name);
    const defaultTarget = isUnclassified ? 'skip' : hit ? String(hit.tagid) : 'new';
    // 只留裁决给本组的 mid，顺便去重
    const seen = new Set();
    const fids = [];
    for (const it of g.items ?? []) {
      const mid = Number(it?.mid);
      if (!Number.isFinite(mid) || mid <= 0) continue;
      if (owner.get(mid) !== g.name || seen.has(mid)) continue;
      seen.add(mid);
      fids.push(mid);
    }
    return {
      category: g.name,
      count: fids.length,
      fids,
      target: kept ? kept.target : defaultTarget,
      // 裁决后可能整组没人（这组里的 UP 主分类都在别的组）。
      // 默认不建空组：B 站建一个空分组没意义，还白占分组名额。
      skip: kept ? kept.skip : isUnclassified || fids.length === 0,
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
    // 软提示：超了只是"大概率建不出来"，不再据此拦执行。
    // 老代码里的 overLimit 是硬拦截语义，已废弃 —— 用 overSoftLimit 区分开，
    // 免得以后有人看到 overLimit 以为它是判据。
    overSoftLimit: afterCount > MAX_GROUPS,
    invalidNames: rows.filter((r) => r.invalid).map((r) => r.category),
    moveCount: active.reduce((n, r) => n + r.count, 0),
    // 能否执行只看：有没有要做的行、组名是否合法。
    // 分组数上限不在这里判 —— 它是个不确定的常量，交给接口自己拒绝。
    canRun: active.length > 0 && !rows.some((r) => r.invalid),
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
