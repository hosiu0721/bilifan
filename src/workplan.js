/**
 * workplan.js — 抓取计划（纯函数）
 *
 * 解决的问题：已经用低强度抓过一遍，再切高强度时不该整条重抓。
 *
 *   有数据的 UP  → 只补「目标强度要求、但本地缺」的部分（补标签 / 补分区 / 补真正的热门池）
 *   没数据的 UP  → 全抓
 *   已经达标的    → 跳过
 *
 * 数据默认永久保存：除了显式设置过期、或用户主动重抓，否则不会因为"放久了"而重来。
 */

/** 强度高低：只有 lite 的「热门池」不可信（取自最近 30 个，不是历史最热） */
export const MODE_RANK = { lite: 0, standard: 1, full: 2 };

export const TAG_LIMIT_BY_MODE = { lite: 2, standard: 5, full: 10 };

/** 把 UI 的选择归一成一个目标描述 */
export function normalizeTarget({ mode = 'standard', recentN = 5, hotN = 5, withTname = false, tagLimit, withInfo = false } = {}) {
  const m = MODE_RANK[mode] === undefined ? 'standard' : mode;
  const tags = Number.isFinite(Number(tagLimit)) && Number(tagLimit) >= 0 ? Number(tagLimit) : TAG_LIMIT_BY_MODE[m];
  return {
    mode: m,
    recentN: Math.max(1, recentN),
    hotN: Math.max(1, hotN),
    withTname: !!withTname,
    tagLimit: Math.min(10, tags),
    withInfo: !!withInfo, // 是否补齐粉丝数/发布时间（每个 UP 多 1 个请求）
    wantVideos: Math.max(1, recentN) + Math.max(1, hotN),
  };
}

const hasTags = (v) => Array.isArray(v?.tags) && v.tags.length > 0;

/**
 * 取 UP 的视频摘要。
 *
 * 视频本体自 schemaVersion 3 起外置到 videos/<mid>.json，主库只存这五个派生值。
 * 抓取计划只需要"有没有视频 / 有几个带标签 / 缺不缺 tname / 有没有时间"，
 * 为一个布尔值去读 13k 个视频是浪费，所以优先用摘要。
 *
 * 兼容：老数据（迁移失败时仍带 videos）和测试里手写的 { videos: [...] } 走现场统计。
 */
export function videoStatsOf(up) {
  // P2-3：兼容 JSON 往返后的字符串数字，与 portable.js:num() 口径一致
  const rawVc = up?.videoCount;
  const vcNum = rawVc === null || rawVc === undefined || rawVc === '' || typeof rawVc === 'boolean' ? NaN : Number(rawVc);
  if (Number.isFinite(vcNum)) {
    const rawTc = up?.taggedCount;
    const tcNum = rawTc === null || rawTc === undefined || rawTc === '' || typeof rawTc === 'boolean' ? 0 : Number(rawTc);
    return {
      count: Math.max(0, vcNum),
      tagged: Number.isFinite(tcNum) ? Math.max(0, tcNum) : 0,
      missingTname: !!up.missingTname,
      hasPubdate: !!up.hasPubdate,
      latestAt: Number(up.latestAt) || 0,
    };
  }
  const videos = Array.isArray(up?.videos) ? up.videos : [];
  return {
    count: videos.length,
    tagged: videos.filter(hasTags).length,
    missingTname: videos.some((v) => !v?.tname),
    hasPubdate: videos.some((v) => v?.pubdate),
    latestAt: videos.reduce((m, v) => Math.max(m, Number(v?.pubdate) || 0), 0),
  };
}

/**
 * 单个 UP 该做什么
 * @param {object} up { videoCount/taggedCount/… 或 videos, fetchedAt, fetchedMode, ... }
 * @param {object} target normalizeTarget() 的结果
 * @param {object} [opts] { ttlHours=0, now=Date.now() }  ttlHours=0 表示永久不因为"旧"而重抓
 * @returns {{action:'full'|'fill'|'skip', reason:string, needTags:number, needTname:boolean, needList:boolean}}
 */
export function planWork(up, target, { ttlHours = 0, now = Date.now() } = {}) {
  const stats = videoStatsOf(up);

  if (!stats.count) {
    // 已经确认过「这个号没有投稿」的，不再抓（除非用户强制重抓）
    if (up?.emptyKind === 'no-upload' && ttlHours >= 0) {
      return { action: 'skip', reason: 'no-upload', needTags: 0, needTname: false, needList: false, needInfo: false, needFans: false, needPubdate: false };
    }
    // 三种「没数据」分开，用户选抓取范围时要能只挑其中一种：
    //   retry-failed 上次请求就失败了
    //   empty        抓过，但没拿到任何视频（接口返空）
    //   new          从来没抓过
    if (up?.status === 'fail') {
      return { action: 'full', reason: 'retry-failed', needTags: 0, needTname: false, needList: false };
    }
    return { action: 'full', reason: up?.fetchedAt ? 'empty' : 'new', needTags: 0, needTname: false, needList: false };
  }

  // ttlHours < 0：用户明确要求"每次都重抓"
  if (ttlHours < 0) {
    return { action: 'full', reason: 'forced', needTags: 0, needTname: false, needList: false };
  }

  // 显式设置了过期时间：超时则整体刷新
  if (ttlHours > 0 && up.fetchedAt && now - up.fetchedAt > ttlHours * 3600e3) {
    return { action: 'full', reason: 'expired', needTags: 0, needTname: false, needList: false };
  }

  const tagged = stats.tagged;
  const untagged = stats.count - tagged;
  // 缺口不能超过"还没标签的视频数"，否则视频本来就少时会永远显示缺标签、无限补抓
  const needTags = Math.min(untagged, Math.max(0, target.tagLimit - tagged));
  const needTname = target.withTname && stats.missingTname;

  // 低强度抓的「热门」来自最近 30 个，换到标准/完整时要重新取真正的历史热门
  const prevRank = MODE_RANK[up.fetchedMode ?? 'standard'] ?? 1;
  const needList = MODE_RANK[target.mode] > prevRank && (up.fetchedMode ?? 'standard') === 'lite';

  // 粉丝数、发布时间分开判断：已补过 pubdate 的 UP 不该再拉一次列表
  const needFans = target.withInfo && up.fans == null;
  // 排序只用最大值，只要有一个视频带时间就够了，不必为每个视频补
  const needPubdate = target.withInfo && !stats.hasPubdate;
  const needInfo = needFans || needPubdate;

  if (needTags > 0 || needTname || needList || needInfo) {
    const reasons = [];
    if (needList) reasons.push('hot-pool');
    if (needInfo) reasons.push('info');
    if (needTags > 0) reasons.push(`tags+${needTags}`);
    if (needTname) reasons.push('tname');
    return { action: 'fill', reason: reasons.join(','), needTags, needTname, needList, needInfo, needFans, needPubdate };
  }

  return { action: 'skip', reason: 'up-to-date', needTags: 0, needTname: false, needList: false, needInfo: false, needFans: false, needPubdate: false };
}

/**
 * 抓取范围：决定这一轮只抓哪一类
 *
 * 之所以做成显式选择，是因为「点开始抓取」时用户看不出这轮到底是新抓、补抓还是重抓 ——
 * 而这三件事的代价差得很远（新抓几十秒、补抓几分钟、全量重抓几小时）。
 */
export const SCOPES = {
  auto: '自动（该抓的都抓）',
  new: '只抓从未抓过的',
  retry: '只重试上次失败的',
  fill: '只补缺失的标签/分区',
  all: '全部重新抓（忽略已有数据）',
};

/**
 * 某个计划项是否属于所选范围
 *
 * 判据一律用 plan.reason，不要自己再算一遍：
 * 失败过的 UP 的 fetchedAt 也是 0（从没成功过），光看时间分不出「没抓过」和「抓了但失败」。
 */
export function matchScope(up, plan, scope = 'auto') {
  if (scope === 'new') return plan.reason === 'new';
  if (scope === 'retry') return plan.reason === 'retry-failed' || plan.reason === 'empty';
  if (scope === 'fill') return plan.action === 'fill';
  return true; // auto / all 都不过滤（all 靠 ttlHours=-1 让每条都变成 full）
}

/**
 * 批量生成计划
 * @param {object[]} ups
 * @param {object} target normalizeTarget() 的结果
 * @param {object} [opts] { ttlHours, limit, now, mids, scope }
 * @returns {{items: Array, stats: object}}
 */
export function planAll(ups, target, { ttlHours = 0, limit = 0, now = Date.now(), mids = null, scope = 'auto' } = {}) {
  const only = mids ? new Set(mids.map(Number)) : null;
  const items = [];
  const stats = {
    full: 0,
    fill: 0,
    skip: 0,
    needTags: 0,
    needTname: 0,
    needList: 0,
    // 按「对用户意味着什么」分类，进度和日志都用这组数字
    newCount: 0,
    retryCount: 0,
    refetchCount: 0,
    fillCount: 0,
    skippedByScope: 0,
  };
  let considered = 0;

  for (const up of ups) {
    // P2-4：only 已统一转 Number，这里同步转 Number(up.mid) 避免字符串 mid 静默失配
    if (only && !only.has(Number(up.mid))) continue;
    // 特别关注（tagid = -10）只是不参与写回，抓取照常 —— 否则这些 UP 永远没有数据
    considered += 1;

    const p = planWork(up, target, { ttlHours, now });
    if (p.action === 'skip') {
      stats.skip += 1;
      continue;
    }
    // 范围过滤：不符合的按「本轮不抓」处理，不算 skip（skip 的含义是已达标）
    if (!matchScope(up, p, scope)) {
      stats.skippedByScope += 1;
      continue;
    }

    if (p.reason === 'new') stats.newCount += 1;
    else if (p.reason === 'retry-failed' || p.reason === 'empty') stats.retryCount += 1;
    else if (p.action === 'fill') stats.fillCount += 1;
    else stats.refetchCount += 1;

    items.push({ up, plan: p });
    stats[p.action] += 1;
    if (p.needTags) stats.needTags += 1;
    if (p.needTname) stats.needTname += 1;
    if (p.needList) stats.needList += 1;
  }

  // 全抓优先（这些才是"没有数据"的），补抓排在后面
  items.sort((a, b) => {
    const rank = (x) => (x.plan.action === 'full' ? 0 : 1);
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    return (a.up.fetchedAt || 0) - (b.up.fetchedAt || 0);
  });

  const capped = limit > 0 ? items.slice(0, limit) : items;

  return {
    items: capped,
    scope,
    stats: {
      ...stats,
      total: considered,
      planned: capped.length,
      // 给 UI 一句人话
      summary: describe(stats, capped.length, scope),
    },
  };
}

function describe(stats, planned, scope) {
  const { newCount, retryCount, refetchCount, fillCount, skip, skippedByScope } = stats;
  if (!planned) {
    if (scope !== 'auto') {
      return skip || skippedByScope ? `所选范围内没有要抓的 UP（${SCOPES[scope] ?? scope}）` : '没有可抓的 UP';
    }
    return skip ? `全部 ${skip} 个都已是目标强度，无需抓取` : '没有可抓的 UP';
  }
  // 「全部重抓」时不分新/重试，一律是重抓 —— 用户选的就是"整个重来一遍"
  if (scope === 'all') {
    return `全部重抓 ${planned} 个${skip ? `，另有 ${skip} 个已达标` : ''}`;
  }
  const parts = [];
  if (newCount) parts.push(`新抓 ${newCount} 个`);
  if (retryCount) parts.push(`重试 ${retryCount} 个`);
  if (refetchCount) parts.push(`重抓 ${refetchCount} 个`);
  if (fillCount) parts.push(`补抓 ${fillCount} 个`);
  const tail = skip ? `，跳过 ${skip} 个已达标` : '';
  return parts.join(' · ') + tail;
}
