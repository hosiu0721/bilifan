/**
 * tagpool.js — 候选分类自动提取
 *
 * 以前的毛病：直接把高频 tag 当分类，「游戏」「游戏攻略」「单机游戏」各自成为一类，
 * 既重复又割裂。改成两层：
 *   1. 先按内置分类法把每个 tag 归到「大类」（游戏/科技数码/美食…）
 *   2. 大类里保留出现过的「子标签」清单，用户想细分再点开拆
 *
 * 这样默认得到的分类互不重叠，需要更细的粒度时又能按数据自己长出来。
 */

import { norm, buildVideoWeights, pickBestCategory } from './classify.js';
import { PRESETS, SYNONYM, STOPWORDS } from './dict.js';

export function buildTaxonomy() {
  return PRESETS.map((p) => ({ name: p.name, keywords: p.keywords }));
}

export function extractCandidates(ups, opts = {}) {
  const { maxTags = 24, minUpCoverage = 2, maxSubs = 8 } = opts;
  const taxonomy = buildTaxonomy();

  const groups = new Map();
  const singles = new Map();

  const touch = (map, key, display, up, video, weight) => {
    let it = map.get(key);
    if (!it) {
      it = { tag: display, key, ups: new Set(), videoCount: 0, heat: 0, samples: [], sub: new Map() };
      map.set(key, it);
    }
    it.ups.add(up.mid);
    it.videoCount += 1;
    it.heat += weight;
    if (it.samples.length < 3) it.samples.push({ title: video.title, up: up.uname, play: video.play });
    return it;
  };

  for (const up of ups) {
    const videos = up.videos ?? [];
    if (!videos.length) continue;
    const weights = buildVideoWeights(videos);

    videos.forEach((v, i) => {
      const w = weights[i];

      for (const raw of v.tags ?? []) {
        const key = norm(raw);
        if (!key || key.length < 2) continue;
        if (STOPWORDS.has(key) || /^\d+$/.test(key)) continue;

        const canon = SYNONYM[key] ?? String(raw).trim();
        const groupName = pickBestCategory(canon, taxonomy);

        if (groupName) {
          const it = touch(groups, norm(groupName), groupName, up, v, w);
          const sk = norm(canon);
          const sub = it.sub.get(sk) ?? { tag: canon, heat: 0, count: 0 };
          sub.heat += w;
          sub.count += 1;
          it.sub.set(sk, sub);
        } else {
          touch(singles, key, canon, up, v, w);
        }
      }

      // 标签太笼统时用标题兜一下，保证大类能被发现（不产生子标签）
      const titleGroup = pickBestCategory(v.title, taxonomy);
      if (titleGroup) touch(groups, norm(titleGroup), titleGroup, up, v, w * 1.2);
    });
  }

  const toCandidate = (it, kind) => ({
    tag: it.tag,
    kind,
    upCount: it.ups.size,
    videoCount: it.videoCount,
    heat: Number(it.heat.toFixed(2)),
    score: Number((it.heat * (1 + Math.log2(it.ups.size + 1))).toFixed(2)),
    subTags:
      kind === 'group'
        ? [...it.sub.values()]
            .filter((s) => norm(s.tag) !== norm(it.tag))
            .sort((a, b) => b.heat - a.heat)
            .slice(0, maxSubs)
            .map((s) => ({ tag: s.tag, count: s.count, heat: Number(s.heat.toFixed(2)) }))
        : [],
    samples: it.samples,
  });

  const all = [
    ...[...groups.values()].map((it) => toCandidate(it, 'group')),
    ...[...singles.values()].map((it) => toCandidate(it, 'single')),
  ]
    .filter((c) => c.upCount >= minUpCoverage)
    .sort((a, b) => b.score - a.score);

  return {
    candidates: all.slice(0, maxTags),
    totalCandidates: all.length,
    stats: {
      ups: ups.length,
      videos: ups.reduce((n, u) => n + (u.videos?.length ?? 0), 0),
    },
  };
}

/**
 * 由选择生成分类定义。
 * @param {object} sel
 * @param {string[]} sel.groups 选中的大类名
 * @param {Array<{group:string, sub:string}>} sel.splits 要拆出来的子类
 *
 * 拆分时必须把该子标签从父类关键词里剔除，否则同一标签在两边同分，
 * 归属会取决于遍历顺序而不是语义。
 */
/**
 * 由候选生成分类
 * @param {object} sel
 * @param {string[]} sel.groups 选中的大类
 * @param {Array<{group:string,sub:string}>} sel.splits 拆出的细分
 * @param {Array<{from:string,to:string}>} sel.merges 把 from 合并进 to（不再单独成一类）
 */
/**
 * 由候选生成分类
 * @param {object} sel
 * @param {string[]} sel.groups 选中的大类（会变成新分类）
 * @param {Array<{group:string,sub:string}>} sel.splits 拆出的细分
 * @param {Array<{from:string,to:string}>} sel.merges 把 from 归到 to；to 可以是候选，也可以是已有分类
 * @param {Array<{name:string,keywords:string[]}>} sel.base 现有分类，作为底稿保留
 *
 * 为什么要 base：B 站分组名额有限且没有固定数字（见 plan.js 的 MAX_GROUPS 注释），
 * 把候选都变成新分类容易撞线。传了 base 之后，候选可以只作为「关键词」补充到已有分类里，分类数不变。
 */
export function categoriesFromSelection({ groups = [], splits = [], merges = [], base = [] } = {}) {
  const out = [];
  const seen = new Set();

  const push = (name, keywords) => {
    const k = norm(name);
    if (!k || seen.has(k)) return;
    seen.add(k);
    out.push({ name: String(name).slice(0, 16), keywords });
  };

  // 现有分类先打底，顺序和关键词都保留 —— 用户只是往里加词，不是重建
  for (const c of base) {
    if (c?.name) push(c.name, [...new Set((c.keywords ?? []).filter(Boolean))]);
  }

  const splitByGroup = new Map();
  for (const s of splits) {
    if (!splitByGroup.has(s.group)) splitByGroup.set(s.group, new Set());
    splitByGroup.get(s.group).add(norm(s.sub));
  }

  // 被合并掉的候选不作为独立分类，它的名字变成目标分类的关键词
  const mergeTo = new Map();
  for (const m of merges) {
    const from = norm(m.from);
    const to = norm(m.to);
    if (!from || !to || from === to) continue;
    mergeTo.set(from, to);
  }

  const parentNames = new Set(groups);
  for (const s of splits) parentNames.add(s.group);
  for (const from of mergeTo.keys()) parentNames.delete([...parentNames].find((n) => norm(n) === from) ?? from);
  for (const to of mergeTo.values()) {
    if (![...parentNames].some((n) => norm(n) === to)) parentNames.add(to);
  }

  for (const name of parentNames) {
    const preset = PRESETS.find((p) => p.name === name);
    if (!preset) {
      // 不属于任何内置大类的散标签，自成一类
      push(name, [name]);
      continue;
    }
    const removed = splitByGroup.get(name) ?? new Set();
    const keywords = preset.keywords.filter((k) => !removed.has(norm(k)));
    push(preset.name, keywords.length ? keywords : [preset.name]);
  }

  for (const s of splits) {
    push(`${s.group}-${s.sub}`, [s.sub]);
  }

  // 合并进来的候选名并入目标分类的关键词
  for (const [from, to] of mergeTo) {
    let target = out.find((c) => norm(c.name) === to);
    if (!target) {
      target = { name: to.slice(0, 16), keywords: [to] };
      out.push(target);
    }
    if (!target.keywords.some((k) => norm(k) === from)) target.keywords.push(from);
  }

  return out;
}
