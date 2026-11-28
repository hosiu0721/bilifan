/**
 * classify.js — 加权分类引擎（纯函数，可单测）
 *
 * 打分模型：
 *   视频权重 Wv = 时效系数(最近5个 ×1.2) × 热度系数(1 + log10(播放+1)/log10(最高播放+10))
 *   单视频命中 = tag命中 3.0 / 分区命中 2.5 / 标题命中 1.5，单视频上限 4.5
 *   分类命中强度 share = Σ(命中分 × Wv) / Σ(命中视频的 Wv)   ∈ [0, 4.5]  ← 准不准
 *   覆盖饱和   sat   = 1 - e^(-命中视频数 / 2)                ∈ [0, 1)   ← 证据够不够
 *   置信度 conf = min(1, (share / 4.5) × (0.35 + 0.65 × sat))
 *
 * 为什么不用「全体平均」：10 个视频里只有 2 个带目标标签，全体平均会把分数摊到 0.1 量级，
 * 无论阈值怎么调都过不了（实测 1522 个 UP 只有 7% 能分类）。改成以"命中的视频"为分母，
 * 再用饱和函数按命中数量打折，既不被分母拖死，也不会让单个宽泛标签一家独大。
 *
 * 归类规则：conf ≥ 阈值 → 主分类；其余 conf ≥ max(0.3, 0.6×主分类) → 副分类
 */

export const W = { tag: 3.0, tname: 2.5, title: 1.5 };
export const VIDEO_HIT_CAP = 4.5;
// 除数取单视频命中上限，保证 conf 在 [0,1] 内均匀分布，不在中段就饱和
export const CONF_DIVISOR = 4.5;
/**
 * 覆盖度的平滑系数：命中 1 个视频 → 0.39，2 个 → 0.63，4 个 → 0.86。
 * 用饱和函数而不是线性占比，是为了让"命中 2 个精确标签"压过"命中 1 个宽泛标签"，
 * 又不至于让视频多的 UP 因为分母大而被判死（这正是旧口径 82% 未分类的原因）。
 */
export const CONF_SMOOTH = 2;

/** 主导分区命中时的置信度加成。温和一点：它只该推动边缘案例过线，不该主导结果 */
export const TID_BONUS = 0.12;

/** 归一化：小写、全角转半角、去空白与标点 */
export function norm(s) {
  return String(s ?? '')
    .toLowerCase()
    .replace(/[\uff01-\uff5e]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[\s\u3000]+/g, '')
    .replace(/[·・,，.。!！?？:：;；'"“”‘’()（）[\]【】<>《》~～\-_—+*/\\|&%$#@^`]/g, '');
}

const CJK = /[\u4e00-\u9fa5\u3040-\u30ff]/;
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * 关键词是否命中文本
 * 中文：双向子串（"游戏" ∈ "单机游戏"；"单机游戏" ⊇ "游戏" 也算命中，但短串长度需 ≥2）
 * 拉丁：词边界匹配（避免 ai 命中 main）
 */
export function matchKeyword(text, kw) {
  const nk = norm(kw);
  if (!nk || !text) return false;
  const nt = norm(text);
  if (!nt) return false;
  if (CJK.test(nk) || CJK.test(nt)) {
    if (nt.includes(nk)) return true;
    return nt.length >= 2 && nk.length > nt.length && nk.includes(nt);
  }
  const hay = ` ${String(text).toLowerCase()} `;
  return new RegExp(`[^a-z0-9]${escapeRe(nk)}[^a-z0-9]`, 'i').test(hay);
}

/** 解析用户输入的分类定义 */
export function parseCategories(text) {
  const out = [];
  const seen = new Set();
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    const m = line.split(/[:：]/);
    // P2-19：解析时保留原分类名不静默截断，让前端预览标红、toast 提示与 plan.js:finalize 超长拦截真正生效
    const name = (m.length > 1 ? m[0] : line).trim();
    if (!name) continue;
    const key = norm(name);
    if (seen.has(key)) continue;
    seen.add(key);
    const kwRaw = m.length > 1 ? m.slice(1).join(':') : name;
    const keywords = kwRaw
      .split(/[,，、/|;；]+/)
      .map((s) => s.trim())
      .filter((s) => s && norm(s));
    out.push({ name, keywords: keywords.length ? [...new Set(keywords)] : [name] });
  }
  return out;
}

/** 视频权重表 */
export function buildVideoWeights(videos) {
  const maxPlay = Math.max(1, ...videos.map((v) => Number(v.play) || 0));
  const denom = Math.log10(maxPlay + 10) || 1;
  return videos.map((v) => {
    const recency = v.source === 'recent' ? 1.2 : 1.0;
    const heat = 1 + Math.log10((Number(v.play) || 0) + 1) / denom;
    return recency * heat;
  });
}

/**
 * 文本是否「真的包含」某个词。
 * 与 matchKeyword 的区别：不做反向包含。
 * 反向包含只适合做宽泛匹配，用来判归属会让「美食探店」抢走「美食」这种更宽的标签。
 */
export function containsTerm(text, term) {
  const nt = norm(text);
  const nk = norm(term);
  if (!nk || !nt) return false;
  if (nt === nk) return true;
  if (CJK.test(nk) || CJK.test(nt)) return nt.includes(nk);
  const hay = ` ${String(text).toLowerCase()} `;
  return new RegExp(`[^a-z0-9]${escapeRe(nk)}[^a-z0-9]`, 'i').test(hay);
}

/**
 * 为一段文本挑选「最该归属」的分类。
 *
 * 关键规则：**一条标签/标题只归属一个分类**，取最具体的那一个。
 * 否则「游戏」和「游戏攻略」会同时命中「游戏攻略」这条标签，两个分类分数一起虚高
 * —— 这正是用户反馈的「词义相近的 tag 占两个分类」。
 *
 * 具体程度 = 关键词字数 × 10 + 完全相等 5 + 与分类名相等 20
 * （分类名是这个类的身份，必须压过普通关键词，否则「游戏攻略」永远输给「游戏」）
 */
export function pickBestCategory(text, categories) {
  let bestName = null;
  let bestScore = -1;

  for (const cat of categories) {
    const terms = [
      { term: cat.name, isName: true },
      ...(cat.keywords ?? []).filter((k) => norm(k) !== norm(cat.name)).map((k) => ({ term: k, isName: false })),
    ];
    for (const { term, isName } of terms) {
      if (!containsTerm(text, term)) continue;
      const nk = norm(term);
      const score = nk.length * 10 + (norm(text) === nk ? 5 : 0) + (isName ? 20 : 0);
      if (score > bestScore) {
        bestScore = score;
        bestName = cat.name;
      }
    }
  }
  return bestName;
}

/**
 * 给单个 UP 分类
 * @param {object} up {mid, uname, face, videos[]}
 * @param {Array<{name:string, keywords:string[]}>} categories
 * @param {object} opts {threshold=0.3, multi=true}
 */
export function classifyUp(up, categories, opts = {}) {
  const threshold = opts.threshold ?? 0.3;
  const multi = opts.multi !== false;
  const videos = up.videos ?? [];

  if (!videos.length) {
    return {
      mid: up.mid,
      uname: up.uname,
      face: up.face,
      primary: '未抓到视频',
      secondary: [],
      status: 'nodata',
      scores: [],
      reason: '该 UP 没有取到任何视频数据（可能无投稿或请求失败）',
    };
  }

  const weights = buildVideoWeights(videos);
  const totalW = weights.reduce((a, b) => a + b, 0) || 1;

  const acc = new Map();
  for (const c of categories) acc.set(c.name, { name: c.name, raw: 0, hitW: 0, tags: new Map(), videos: [] });

  videos.forEach((v, i) => {
    const w = weights[i];
    const perCat = new Map(); // 本视频内每个分类的命中，先算完再统一入账

    const bump = (name, weight, hit) => {
      if (!name || !acc.has(name)) return;
      let e = perCat.get(name);
      if (!e) {
        e = { hit: 0, hits: [] };
        perCat.set(name, e);
      }
      e.hit += weight;
      e.hits.push(hit);
    };

    for (const tag of v.tags ?? []) {
      bump(pickBestCategory(tag, categories), W.tag, { type: 'tag', text: tag });
    }
    if (v.tname) {
      bump(pickBestCategory(v.tname, categories), W.tname, { type: 'tname', text: v.tname });
    }
    bump(pickBestCategory(v.title, categories), W.title, { type: 'title', text: v.title });

    for (const [name, e] of perCat) {
      const slot = acc.get(name);
      if (!slot) continue;
      const capped = Math.min(VIDEO_HIT_CAP, e.hit);
      slot.raw += capped * w;
      slot.hitW += w;
      for (const h of e.hits) {
        if (h.type === 'tag') slot.tags.set(h.text, (slot.tags.get(h.text) ?? 0) + 1);
      }
      slot.videos.push({
        bvid: v.bvid,
        title: v.title,
        play: v.play,
        source: v.source,
        hit: capped,
        hits: e.hits,
      });
    }
  });

  // UP 级分区分布（B 站 tlist）：整个号的分区画像。
  // 它只做「加成」不做「决定」—— B 站分区粒度粗（知识/生活/游戏这种一级区），
  // 单靠它定分类等于把号按官方分区硬塞，会盖掉更细的标签信号。
  // 有明确主导分区（占比 ≥ 40%）且能对上某个分类时，给那个分类一点置信度加成。
  const tidList = Array.isArray(up.tids) ? up.tids : [];
  const tidTotal = tidList.reduce((n, t) => n + (Number(t.count) || 0), 0);
  let tidHitName = null;
  if (tidTotal > 0 && videos.length) {
    // 不假设调用方排过序，自己取投稿数最多的那个分区
    const topTid = tidList.reduce((a, b) => ((Number(b.count) || 0) > (Number(a.count) || 0) ? b : a), tidList[0]);
    if ((Number(topTid.count) || 0) / tidTotal >= 0.4) {
      tidHitName = pickBestCategory(topTid.name, categories);
    }
  }

  const scores = [...acc.values()]
    .filter((s) => s.raw > 0)
    .map((s) => {
      const raw = s.raw / totalW;              // 全体平均（保留展示，说明"这个 UP 有多少内容属于它"）
      const share = s.raw / (s.hitW || 1);     // 命中视频里的平均强度 —— 衡量"准不准"
      const sat = 1 - Math.exp(-s.videos.length / CONF_SMOOTH); // 命中视频数的饱和函数 —— 衡量"证据够不够"
      // 主导分区对得上这个分类时给一点加成，不参与 share（那是视频级的量纲）
      const tidBonus = s.name === tidHitName ? TID_BONUS : 0;
      return {
        name: s.name,
        raw: Number(raw.toFixed(3)),
        share: Number(share.toFixed(3)),
        conf: Number(Math.min(1, (share / CONF_DIVISOR) * (0.35 + 0.65 * sat) + tidBonus).toFixed(3)),
        matchedTags: [...s.tags.entries()].sort((a, b) => b[1] - a[1]).map(([t]) => t),
        matchedVideos: s.videos.sort((a, b) => b.hit * (b.play + 1) - a.hit * (a.play + 1)),
      };
    })
    .sort((a, b) => b.conf - a.conf);

  const top = scores[0];
  if (!top || top.conf < threshold) {
    return {
      mid: up.mid,
      uname: up.uname,
      face: up.face,
      primary: null,
      secondary: [],
      status: 'unclassified',
      scores: scores.slice(0, 3),
      reason: top ? `最高分「${top.name}」${top.conf} 未达阈值 ${threshold}` : '没有任何分类命中',
    };
  }

  const secondary = multi
    ? scores.slice(1).filter((s) => s.conf >= Math.max(0.3, top.conf * 0.6)).map((s) => s.name)
    : [];

  return {
    mid: up.mid,
    uname: up.uname,
    face: up.face,
    primary: top.name,
    secondary,
    status: 'ok',
    scores: scores.filter((s) => s.conf > 0).slice(0, 5),
    reason: top.matchedTags.length
      ? `命中标签：${top.matchedTags.slice(0, 5).join('、')}`
      : `命中视频 ${top.matchedVideos.length} 个`,
  };
}

export function classifyAll(ups, categories, opts = {}) {
  return ups.map((up) => classifyUp(up, categories, opts));
}

/** 按分类聚合成 [{name, items[]}] */
export function groupResults(results, opts = {}) {
  const { goneMode = 'group' } = opts;
  const order = [];
  const map = new Map();
  const push = (key, r) => {
    if (!map.has(key)) {
      map.set(key, []);
      order.push(key);
    }
    map.get(key).push(r);
  };

  for (const r of results) {
    if (r.status === 'nodata') {
      push('未抓到视频', r);
      continue;
    }
    // 一个 UP 可以属于多个分类：每个分类下都出现一次
    const cats = (Array.isArray(r.categories) && r.categories.length ? r.categories : [r.primary]).filter(Boolean);
    if (!cats.length) {
      push('未分类', r);
      continue;
    }
    // 注销账号：单开一组，或留在原分类里由排序沉底
    if (r.gone && goneMode === 'group') {
      push('已注销', r);
      continue;
    }
    for (const name of new Set(cats)) push(name, r);
  }

  const groups = order.map((name) => ({ name, items: map.get(name) }));
  const tailNames = ['未分类', '未抓到视频', '已注销'];
  const tail = groups.filter((g) => tailNames.includes(g.name));
  const head = groups.filter((g) => !tailNames.includes(g.name)).sort((a, b) => b.items.length - a.items.length);
  return [...head, ...tail];
}
