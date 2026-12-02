import type { CategoryDef, CategoryScore, ClassifyGroup, ClassifyResult, EmptyKind, MatchedVideo, TidStat, VideoItem } from '@bilifan/host-contract';
import { resolveVideoTname } from './tid-map.js';

/**
 * classify.ts — 加权分类引擎（纯函数）
 */

export const W = { tag: 3.0, tname: 1.8, title: 1.5 } as const;
export const VIDEO_HIT_CAP = 4.5;
export const CONF_DIVISOR = 4.5;
export const CONF_SMOOTH = 2;
export const TID_BONUS = 0.12;

/** 归一化：小写、全角转半角、去空白与标点 */
export function norm(s: unknown): string {
  return String(s ?? '')
    .toLowerCase()
    .replace(/[\uff01-\uff5e]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[\s\u3000]+/g, '')
    .replace(/[·・,，.。!！?？:：;；'"“”‘’()（）[\]【】<>《》~～\-_—+*/\\|&%$#@^`]/g, '');
}

const CJK = /[\u4e00-\u9fa5\u3040-\u30ff]/;
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export function matchKeyword(text: unknown, kw: unknown): boolean {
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

/** 解析用户输入的分类定义（保留原分类名不静默截断，让 UI 标红与 plan.ts 拦截生效） */
export function parseCategories(text: unknown): CategoryDef[] {
  const out: CategoryDef[] = [];
  const seen = new Set<string>();
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    const m = line.split(/[:：]/);
    const name = (m.length > 1 ? m[0] ?? '' : line).trim();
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

export function buildVideoWeights(videos: ReadonlyArray<Pick<VideoItem, 'play' | 'source'>>): number[] {
  const maxPlay = Math.max(1, ...videos.map((v) => Number(v.play) || 0));
  const denom = Math.log10(maxPlay + 10) || 1;
  return videos.map((v) => {
    const recency = v.source === 'recent' ? 1.2 : 1.0;
    const heat = 1 + Math.log10((Number(v.play) || 0) + 1) / denom;
    return recency * heat;
  });
}

export function containsTerm(text: unknown, term: unknown): boolean {
  const nt = norm(text);
  const nk = norm(term);
  if (!nk || !nt) return false;
  if (nt === nk) return true;
  if (CJK.test(nk) || CJK.test(nt)) return nt.includes(nk);
  const hay = ` ${String(text).toLowerCase()} `;
  return new RegExp(`[^a-z0-9]${escapeRe(nk)}[^a-z0-9]`, 'i').test(hay);
}

/** 为一段文本挑选最具体的一个分类（归属唯一性裁决） */
export function pickBestCategory(text: unknown, categories: ReadonlyArray<CategoryDef>): string | null {
  let bestName: string | null = null;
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

export interface ClassifyUpInput {
  mid: number;
  uname?: string;
  face?: string;
  videos?: VideoItem[];
  tids?: TidStat[];
  status?: string;
  emptyKind?: EmptyKind;
  error?: string | null;
  errorCode?: number | null;
}

export interface ClassifyOptions {
  threshold?: number;
  multi?: boolean;
}

function formatNodataReason(up: ClassifyUpInput): string {
  if (up.emptyKind === 'no-upload') return '确认无投稿（0 投稿）';
  if (up.status === 'fail') {
    const codePart = up.errorCode != null ? `（${up.errorCode}）` : '';
    const detail = up.error ? `：${up.error}` : '';
    return `抓取失败${codePart}${detail}`;
  }
  if (up.status === 'pending') return '尚未抓取视频数据，请先在抓取或数据检查页抓取';
  return '该 UP 没有取到任何视频数据（可能无投稿或请求失败）';
}

export function classifyUp(
  up: ClassifyUpInput,
  categories: ReadonlyArray<CategoryDef>,
  opts: ClassifyOptions = {}
): ClassifyResult {
  const threshold = opts.threshold ?? 0.3;
  const multi = opts.multi !== false;
  const videos = up.videos ?? [];
  const uname = up.uname ?? '';
  const face = up.face ?? '';

  if (!videos.length) {
    return {
      mid: up.mid,
      uname,
      face,
      primary: '未抓到视频',
      secondary: [],
      status: 'nodata',
      scores: [],
      reason: formatNodataReason(up),
    };
  }

  const weights = buildVideoWeights(videos);
  const totalW = weights.reduce((a, b) => a + b, 0) || 1;

  const acc = new Map<
    string,
    { name: string; raw: number; hitW: number; tags: Map<string, number>; videos: MatchedVideo[] }
  >();
  for (const c of categories) {
    acc.set(c.name, { name: c.name, raw: 0, hitW: 0, tags: new Map(), videos: [] });
  }

  videos.forEach((v, i) => {
    const w = weights[i] ?? 1;
    const perCat = new Map<string, { hit: number; hits: MatchedVideo['hits'] }>();

    const bump = (name: string | null, weight: number, hit: MatchedVideo['hits'][number]) => {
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
    const resolvedTname = v.tname || resolveVideoTname(Number(v.typeid) || 0, '', up.tids);
    if (resolvedTname) {
      bump(pickBestCategory(resolvedTname, categories), W.tname, { type: 'tname', text: resolvedTname });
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

  const tidList = Array.isArray(up.tids) ? up.tids : [];
  const tidTotal = tidList.reduce((n, t) => n + (Number(t.count) || 0), 0);
  let tidHitName: string | null = null;
  if (tidTotal > 0 && videos.length && tidList[0]) {
    const topTid = tidList.reduce(
      (a, b) => ((Number(b.count) || 0) > (Number(a.count) || 0) ? b : a),
      tidList[0]
    );
    if ((Number(topTid.count) || 0) / tidTotal >= 0.4) {
      tidHitName = pickBestCategory(topTid.name, categories);
    }
  }

  const scores: CategoryScore[] = [...acc.values()]
    .filter((s) => s.raw > 0)
    .map((s) => {
      const raw = s.raw / totalW;
      const share = s.raw / (s.hitW || 1);
      const sat = 1 - Math.exp(-s.videos.length / CONF_SMOOTH);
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
      uname,
      face,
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
    uname,
    face,
    primary: top.name,
    secondary,
    status: 'ok',
    scores: scores.filter((s) => s.conf > 0).slice(0, 5),
    reason: top.matchedTags.length
      ? `命中标签：${top.matchedTags.slice(0, 5).join('、')}`
      : `命中视频 ${top.matchedVideos.length} 个`,
  };
}

export function classifyAll(
  ups: ReadonlyArray<ClassifyUpInput>,
  categories: ReadonlyArray<CategoryDef>,
  opts: ClassifyOptions = {}
): ClassifyResult[] {
  return ups.map((up) => classifyUp(up, categories, opts));
}

export function groupResults(
  results: ReadonlyArray<ClassifyResult>,
  opts: { goneMode?: 'group' | 'last' } = {}
): ClassifyGroup[] {
  const { goneMode = 'group' } = opts;
  const order: string[] = [];
  const map = new Map<string, ClassifyResult[]>();
  const push = (key: string, r: ClassifyResult) => {
    let bucket = map.get(key);
    if (!bucket) {
      bucket = [];
      map.set(key, bucket);
      order.push(key);
    }
    bucket.push(r);
  };

  for (const r of results) {
    if (r.status === 'nodata') {
      push('未抓到视频', r);
      continue;
    }
    if (r.gone && goneMode === 'group') {
      push('已注销', r);
      continue;
    }
    const cats = (Array.isArray(r.categories) && r.categories.length ? r.categories : [r.primary]).filter(
      (x): x is string => Boolean(x) && x !== '未分类' && x !== '未抓到视频' && x !== '已注销'
    );
    if (!cats.length) {
      push('未分类', r);
      continue;
    }
    for (const name of new Set(cats)) push(name, r);
  }

  const groups: ClassifyGroup[] = order.map((name) => ({ name, items: map.get(name) ?? [] }));
  const tailNames = ['未分类', '未抓到视频', '已注销'];
  const tail = groups.filter((g) => tailNames.includes(g.name));
  const head = groups.filter((g) => !tailNames.includes(g.name)).sort((a, b) => b.items.length - a.items.length);
  return [...head, ...tail];
}
