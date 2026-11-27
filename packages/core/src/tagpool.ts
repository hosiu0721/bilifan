import type { CategoryDef, VideoItem } from '@bilifan/host-contract';
import { norm, buildVideoWeights, pickBestCategory } from './classify.js';
import { PRESETS, SYNONYM, STOPWORDS } from './dict.js';

/**
 * tagpool.ts — 两级候选分类自动提取
 */

export interface CandidateSample {
  title: string;
  up: string;
  play: number;
}

export interface SubTagItem {
  tag: string;
  count: number;
  heat: number;
}

export interface CandidateItem {
  tag: string;
  kind: 'group' | 'single';
  upCount: number;
  videoCount: number;
  heat: number;
  score: number;
  subTags: SubTagItem[];
  samples: CandidateSample[];
}

export interface CandidateResult {
  candidates: CandidateItem[];
  totalCandidates: number;
  stats: { ups: number; videos: number };
}

export function buildTaxonomy(): CategoryDef[] {
  return PRESETS.map((p) => ({ name: p.name, keywords: p.keywords }));
}

interface AccItem {
  tag: string;
  key: string;
  ups: Set<number>;
  videoCount: number;
  heat: number;
  samples: CandidateSample[];
  sub: Map<string, { tag: string; heat: number; count: number }>;
}

export function extractCandidates(
  ups: ReadonlyArray<{ mid: number; uname?: string; videos?: VideoItem[] }>,
  opts: { maxTags?: number; minUpCoverage?: number; maxSubs?: number } = {}
): CandidateResult {
  const { maxTags = 24, minUpCoverage = 2, maxSubs = 8 } = opts;
  const taxonomy = buildTaxonomy();

  const groups = new Map<string, AccItem>();
  const singles = new Map<string, AccItem>();

  const touch = (
    map: Map<string, AccItem>,
    key: string,
    display: string,
    up: { mid: number; uname?: string },
    video: VideoItem,
    weight: number
  ): AccItem => {
    let it = map.get(key);
    if (!it) {
      it = { tag: display, key, ups: new Set(), videoCount: 0, heat: 0, samples: [], sub: new Map() };
      map.set(key, it);
    }
    it.ups.add(up.mid);
    it.videoCount += 1;
    it.heat += weight;
    if (it.samples.length < 3) it.samples.push({ title: video.title, up: up.uname ?? '', play: video.play });
    return it;
  };

  for (const up of ups) {
    const videos = up.videos ?? [];
    if (!videos.length) continue;
    const weights = buildVideoWeights(videos);

    videos.forEach((v, i) => {
      const w = weights[i] ?? 1;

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

      const titleGroup = pickBestCategory(v.title, taxonomy);
      if (titleGroup) touch(groups, norm(titleGroup), titleGroup, up, v, w * 1.2);
    });
  }

  const toCandidate = (it: AccItem, kind: 'group' | 'single'): CandidateItem => ({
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

export interface SelectionInput {
  groups?: string[];
  splits?: Array<{ group: string; sub: string }>;
  merges?: Array<{ from: string; to: string }>;
  base?: CategoryDef[];
}

export function categoriesFromSelection({ groups = [], splits = [], merges = [], base = [] }: SelectionInput = {}): CategoryDef[] {
  const out: CategoryDef[] = [];
  const seen = new Set<string>();

  const push = (name: string, keywords: string[]) => {
    const k = norm(name);
    if (!k || seen.has(k)) return;
    seen.add(k);
    out.push({ name: String(name).slice(0, 16), keywords });
  };

  for (const c of base) {
    if (c?.name) push(c.name, [...new Set((c.keywords ?? []).filter(Boolean))]);
  }

  const splitByGroup = new Map<string, Set<string>>();
  for (const s of splits) {
    let set = splitByGroup.get(s.group);
    if (!set) {
      set = new Set();
      splitByGroup.set(s.group, set);
    }
    set.add(norm(s.sub));
  }

  const mergeTo = new Map<string, string>();
  for (const m of merges) {
    const from = norm(m.from);
    const to = norm(m.to);
    if (!from || !to || from === to) continue;
    mergeTo.set(from, to);
  }

  const parentNames = new Set(groups);
  for (const s of splits) parentNames.add(s.group);
  for (const from of mergeTo.keys()) {
    const match = [...parentNames].find((n) => norm(n) === from) ?? from;
    parentNames.delete(match);
  }
  for (const to of mergeTo.values()) {
    if (![...parentNames].some((n) => norm(n) === to)) parentNames.add(to);
  }

  for (const name of parentNames) {
    const preset = PRESETS.find((p) => p.name === name);
    if (!preset) {
      push(name, [name]);
      continue;
    }
    const removed = splitByGroup.get(name) ?? new Set<string>();
    const keywords = preset.keywords.filter((k) => !removed.has(norm(k)));
    push(preset.name, keywords.length ? keywords : [preset.name]);
  }

  for (const s of splits) {
    push(`${s.group}-${s.sub}`, [s.sub]);
  }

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
