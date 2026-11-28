/**
 * portable.js — 可移植数据包（插件 ⇄ 应用 互导）
 *
 * 为什么要单独定格式：两条产品线同时推进，用户会在两边切换。
 * 抓一次数据要好几十分钟，不能让数据只能活在某个宿主里。
 *
 * 合并原则（默认，偏保守）：
 *   - UP 数据按 mid 对齐，谁的数据新用谁（fetchedAt 大的胜出）
 *   - 手动归属**默认不覆盖**本地已有值（那是人工判断，不该被导入冲掉）
 *   - 分类标准只在本地为空时采用对方的
 * 这些都是纯函数，可以单测 —— 合并逻辑写错会静默毁掉用户几小时的工作。
 */

export const SCHEMA = 'bilifan/1';

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/**
 * 解析 B 站关注列表接口的 tag 字段（null / [] / [tagid, ...] / number）。
 * 空数组 [] 归为默认分组 0；含 -10 标为特别关注（双端共用单一出处）。
 */
export function parseOrigTag(rawTag) {
  const first = Array.isArray(rawTag) ? rawTag[0] : rawTag;
  const origTag = first == null || !Number.isFinite(Number(first)) ? 0 : Number(first);
  const special = Array.isArray(rawTag) ? rawTag.some((t) => Number(t) === -10) : origTag === -10;
  return { origTag, special };
}

/** 分区分布归一化：只留 {tid, name, count}，过滤无效项。空数组返回 null（不上包） */
function normalizeTids(tids) {
  if (!Array.isArray(tids)) return null;
  const out = tids
    .map((t) => ({ tid: num(t?.tid), name: String(t?.name ?? '').trim(), count: num(t?.count) }))
    .filter((t) => t.name && t.count > 0);
  return out.length ? out : null;
}

/** 把任意来源的 UP 记录规范化成统一形状 */
export function normalizeUp(u) {
  if (!u || u.mid == null) return null;
  // P2-2：先过滤非法视频项，再用过滤后的有效视频数判定 status，避免 videos=[null] 标成 ok
  const rawVideos = Array.isArray(u.videos) ? u.videos : [];
  const videos = rawVideos
    .filter((v) => v && v.bvid)
    .map((v) => ({
      bvid: String(v.bvid),
      title: String(v.title ?? ''),
      play: num(v.play),
      pubdate: num(v.pubdate),
      tname: String(v.tname ?? ''),
      source: v.source === 'recent' ? 'recent' : 'hot',
      tags: Array.isArray(v.tags) ? v.tags.filter(Boolean).map(String) : [],
    }));
  const out = {
    mid: num(u.mid),
    uname: String(u.uname ?? ''),
    face: String(u.face ?? ''),
    sign: String(u.sign ?? ''),
    origTag: num(u.origTag),
    special: !!u.special || num(u.origTag) === -10,
    videos,
    fetchedAt: num(u.fetchedAt ?? u.ts),
    status: u.status || (videos.length ? 'ok' : 'pending'),
  };

  // 派生元信息。bilifan/1 是唯一的备份格式，只还原视频不还原这些，
  // 恢复出来的库行为会退化：lite 抓的历史热门池不再补、已确认无投稿的 UP 被全量重抓、
  // 分区加成失效、粉丝数丢失。
  // 用「有才写」的方式 —— 旧包 / 旧记录不会凭空多出字段。
  if (u.fans != null) out.fans = num(u.fans);
  const tids = normalizeTids(u.tids);
  if (tids) out.tids = tids;
  if (u.tidsAt != null) out.tidsAt = num(u.tidsAt);
  if (u.fetchedMode) out.fetchedMode = String(u.fetchedMode);
  if (u.fetchedTagLimit != null) out.fetchedTagLimit = num(u.fetchedTagLimit);
  if (u.fetchedWithTname != null) out.fetchedWithTname = !!u.fetchedWithTname;

  // 有「清除语义」的字段：源库有视频时必然没有这些标记，
  // 必须显式写 null —— 否则 mergeBundle 的 {...cur, ...inc} 会因为
  // 「包里没这个键」而继承目标库的旧值，一个有 3 个视频的 UP 会被当成
  // 「确认无投稿」永久跳过（N-1）。
  const hasVideos = out.videos.length > 0;
  if (u.emptyKind) out.emptyKind = String(u.emptyKind);
  else if (hasVideos) out.emptyKind = null;
  if (u.error) out.error = String(u.error);
  else if (hasVideos) out.error = null;
  if (u.errorCode != null) out.errorCode = num(u.errorCode);
  else if (hasVideos) out.errorCode = null;

  if (u.removed) out.removed = true;

  return out;
}

/**
 * 组装数据包
 * @param {object} src { account, followings, ups, categories, assignments, source }
 */
export function buildBundle({ account = null, followings = null, ups = [], categories = [], assignments = {}, source = 'unknown' } = {}) {
  const list = (Array.isArray(ups) ? ups : Object.values(ups))
    .map(normalizeUp)
    .filter(Boolean);

  return {
    schema: SCHEMA,
    exportedAt: new Date().toISOString(),
    source,
    account: account ? { mid: num(account.mid), uname: String(account.uname ?? ''), face: String(account.face ?? '') } : null,
    followings: followings
      ? {
          total: num(followings.total),
          pages: num(followings.pages),
          ts: num(followings.ts),
          list: (followings.list ?? []).map((u) => ({
            mid: num(u.mid),
            uname: String(u.uname ?? ''),
            face: String(u.face ?? ''),
            sign: String(u.sign ?? ''),
            mtime: num(u.mtime),
            tag: u.tag ?? null,
          })),
        }
      : null,
    ups: list,
    categories: (categories ?? []).map((c) => ({
      name: String(c.name ?? ''),
      keywords: Array.isArray(c.keywords) ? c.keywords.map(String) : [String(c.name ?? '')],
    })),
    assignments: Object.fromEntries(Object.entries(assignments ?? {}).map(([k, v]) => [String(k), String(v)])),
  };
}

export function validateBundle(obj) {
  if (!obj || typeof obj !== 'object') return { ok: false, error: '文件内容不是对象' };
  if (obj.schema !== SCHEMA) {
    return { ok: false, error: `数据包版本不匹配（期望 ${SCHEMA}，实际 ${obj.schema ?? '无'}）` };
  }
  if (!Array.isArray(obj.ups)) return { ok: false, error: '缺少 ups 数组' };
  if (obj.ups.length > 20000) return { ok: false, error: 'UP 数量异常（>20000），拒绝导入' };
  return { ok: true };
}

/**
 * 清理指向「已不存在的分类名」的手动归属（P1-5 / N-27，双端共用纯函数）。
 * 支持桌面端（string[]）与插件端（string）两种值形态。
 * @param {Record<string, string|string[]>} assignments
 * @param {Array<{name:string}>} categories
 * @param {{ single?: boolean, prune?: boolean }} [opts]
 *   single=true 时归一成单个字符串（供插件端 overrides）；
 *   prune=true（默认）时按 categories 过滤失效归属（categories 为空时清空全部失效项）。
 */
export function pruneInvalidAssignments(assignments = {}, categories = [], { single = false, prune = true } = {}) {
  const valid = new Set((categories ?? []).map((c) => c?.name).filter(Boolean));
  const cleaned = {};
  const staleNames = new Set();
  let pruned = 0;

  for (const [mid, val] of Object.entries(assignments ?? {})) {
    const list = Array.isArray(val) ? val : val ? [val] : [];
    const kept = [];
    let droppedHere = false;
    for (const raw of list) {
      const name = String(raw ?? '').trim();
      if (!name) continue;
      if (prune && !valid.has(name)) {
        staleNames.add(name);
        droppedHere = true;
        continue;
      }
      if (!kept.includes(name)) kept.push(name);
    }
    if (droppedHere) pruned += 1;
    if (kept.length) {
      cleaned[mid] = single ? kept[0] : Array.isArray(val) ? kept : kept[0];
    }
  }

  return { assignments: cleaned, pruned, staleNames: [...staleNames] };
}

/**
 * 合并：把 incoming 并进 current，返回新数据 + 统计
 * @param {object} current { ups: {mid: rec} | [], followings, categories, assignments }
 * @param {object} bundle 已通过 validateBundle 的数据包
 * @param {object} opts { preferNewer=true, overwriteAssignments=false, overwriteCategories=false, pruneAssignments=false, singleAssignment=false }
 */
export function mergeBundle(current = {}, bundle = {}, opts = {}) {
  const {
    preferNewer = true,
    overwriteAssignments = false,
    overwriteCategories = false,
    pruneAssignments = false,
    singleAssignment = false,
  } = opts;

  const curUps = Array.isArray(current.ups) ? Object.fromEntries(current.ups.map((u) => [num(u.mid), u])) : { ...(current.ups ?? {}) };
  const stats = {
    addedUps: 0,
    updatedUps: 0,
    keptUps: 0,
    addedVideos: 0,
    addedAssignments: 0,
    updatedAssignments: 0,
    keptAssignments: 0,
  };

  for (const raw of bundle.ups ?? []) {
    const inc = normalizeUp(raw);
    if (!inc) continue;
    const cur = curUps[inc.mid];

    if (!cur) {
      curUps[inc.mid] = inc;
      stats.addedUps += 1;
      stats.addedVideos += inc.videos.length;
      continue;
    }

    const curAt = num(cur.fetchedAt ?? cur.ts);
    const incAt = inc.fetchedAt;
    // 同时看 videos 和 videoCount：v4 之后主库只有摘要，
    // 只看 videos 会让「本地有没有视频」恒为 false，旧包就能无条件覆盖新数据
    const curHasVideos = (cur.videos?.length ?? 0) > 0 || num(cur.videoCount) > 0;
    // 本地没数据时无条件采用对方；都有数据时按时间裁决
    const takeIncoming = !curHasVideos || (preferNewer ? incAt > curAt : true);

    if (takeIncoming) {
      const before = cur.videos?.length ?? 0;
      curUps[inc.mid] = { ...cur, ...inc, special: inc.special || cur.special, origTag: cur.origTag ?? inc.origTag };
      stats.updatedUps += 1;
      stats.addedVideos += Math.max(0, inc.videos.length - before);
    } else {
      // 保留本地：但补上本地空着的元信息
      curUps[inc.mid] = {
        ...cur,
        uname: cur.uname || inc.uname,
        face: cur.face || inc.face,
        sign: cur.sign || inc.sign,
      };
      stats.keptUps += 1;
    }
  }

  const assignments = { ...(current.assignments ?? {}) };
  for (const [mid, cat] of Object.entries(bundle.assignments ?? {})) {
    if (!cat) continue;
    if (assignments[mid] === undefined) {
      assignments[mid] = cat;
      stats.addedAssignments += 1;
    } else if (overwriteAssignments) {
      assignments[mid] = cat;
      stats.updatedAssignments = (stats.updatedAssignments ?? 0) + 1;
    } else {
      stats.keptAssignments += 1;
    }
  }

  const curCats = current.categories ?? [];
  const categories = curCats.length && !overwriteCategories ? curCats : (bundle.categories?.length ? bundle.categories : curCats);

  let finalAssignments = assignments;
  if (pruneAssignments || singleAssignment) {
    const p = pruneInvalidAssignments(assignments, categories, { single: singleAssignment, prune: pruneAssignments });
    finalAssignments = p.assignments;
    stats.prunedAssignments = p.pruned;
    stats.staleAssignmentNames = p.staleNames;
  }

  const curFol = current.followings;
  const incFol = bundle.followings;
  // P2-5：v4 主库 followings 只存 total 不存 list，判断「有数据」需同时看 list 与 total
  const hasFol = (f) => !!f && ((f.list?.length ?? 0) > 0 || num(f.total) > 0);
  const followings = !hasFol(incFol)
    ? curFol
    : !hasFol(curFol) || num(incFol.ts) > num(curFol.ts)
      ? incFol
      : curFol;

  return { data: { ups: curUps, followings, categories, assignments: finalAssignments }, stats };
}

/** 给 UI 用的摘要：导入导出前后都能拿这个显示"有多少东西" */
export function summarizeBundle(bundle = {}) {
  const ups = Array.isArray(bundle.ups) ? bundle.ups : [];
  const videos = ups.reduce((n, u) => n + (Array.isArray(u.videos) ? u.videos.length : 0), 0);
  return {
    ups: ups.length,
    withVideos: ups.filter((u) => Array.isArray(u.videos) && u.videos.length > 0).length,
    videos,
    categories: Array.isArray(bundle.categories) ? bundle.categories.length : 0,
    assignments: Object.keys(bundle.assignments ?? {}).length,
    // total 才是权威数字：主库已不持久化 list，只有导出过的包才带 list
    followings: bundle.followings?.total ?? bundle.followings?.list?.length ?? 0,
    exportedAt: bundle.exportedAt ?? '',
    source: bundle.source ?? 'unknown',
  };
}
