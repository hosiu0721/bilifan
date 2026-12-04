import type { CategoryDef, ClassifyResult, UpSummary, VideoItem } from '@bilifan/host-contract';
import { isSpecialUp, norm, normalizeAvatarUrl, type CandidateItem } from '@bilifan/core';
import { csvCell } from '../context/host.js';

/**
 * classifierHelpers.ts — D34/D35/D36 范围筛选、标签/分类合并与手动归属迁移纯函数（绝不调用 setBusyState）
 */

export type ClassifyScope = 'all' | 'unclassified' | 'orig-group' | 'selected';

export interface ScopeFilterInput {
  scope: ClassifyScope;
  scopeOrigTag: number;
  selectedMids?: ReadonlySet<number>;
  assignments: Record<string, string[]>;
  validCatNames: ReadonlySet<string>;
  algoByMid?: ReadonlyMap<number, { primary?: string | null }>;
}

export function formatCategoriesText(cats: ReadonlyArray<CategoryDef>): string {
  return cats
    .map((c) => {
      const kws = (c.keywords ?? []).filter(Boolean);
      if (kws.length === 1 && kws[0] === c.name) return c.name;
      return `${c.name}: ${kws.join(', ')}`;
    })
    .join('\n');
}

export function dedupeKeywords(list: ReadonlyArray<string>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of list) {
    const s = String(raw ?? '').trim();
    const k = norm(s);
    if (!s || !k || seen.has(k)) continue;
    seen.add(k);
    out.push(s);
  }
  return out;
}

export function filterUpsByClassifyScope<T extends { mid: number; origTag?: number; special?: boolean }>(
  ups: readonly T[],
  opts: ScopeFilterInput
): T[] {
  if (opts.scope === 'selected') {
    const picked = opts.selectedMids ?? new Set<number>();
    return ups.filter((u) => picked.has(u.mid));
  }
  if (opts.scope === 'orig-group') {
    const tag = Number(opts.scopeOrigTag);
    return ups.filter((u) => (tag === -10 ? isSpecialUp(u) : Number(u.origTag) === tag));
  }
  if (opts.scope === 'unclassified') {
    return ups.filter((u) => {
      const forced = opts.assignments[String(u.mid)];
      if (forced?.some((name) => name === '未分类' || opts.validCatNames.has(name))) return false;
      const prevAlgo = opts.algoByMid?.get(u.mid);
      if (prevAlgo?.primary && opts.validCatNames.has(prevAlgo.primary)) return false;
      return true;
    });
  }
  return [...ups];
}

export function mergeCandidatesIntoCategories(opts: {
  existing: ReadonlyArray<CategoryDef>;
  candidates: ReadonlyArray<CandidateItem>;
  selectedTags: ReadonlyArray<string>;
  targetName: string;
}): { categories: CategoryDef[]; mergedTags: string[]; keywordCount: number } {
  const name = opts.targetName.trim();
  if (!name || !opts.selectedTags.length) {
    return { categories: [...opts.existing], mergedTags: [], keywordCount: 0 };
  }

  const candByNorm = new Map(opts.candidates.map((c) => [norm(c.tag), c]));
  const targetNorm = norm(name);
  const existingIdx = opts.existing.findIndex((c) => norm(c.name) === targetNorm);
  const collected: string[] =
    existingIdx >= 0 ? [...(opts.existing[existingIdx]?.keywords ?? [])] : [name];

  const mergedTags: string[] = [];
  for (const rawTag of opts.selectedTags) {
    const tag = String(rawTag ?? '').trim();
    if (!tag) continue;
    mergedTags.push(tag);
    collected.push(tag);
    const cand = candByNorm.get(norm(tag));
    if (cand) {
      for (const sub of cand.subTags ?? []) {
        collected.push(sub.tag);
      }
    }
  }

  const keywords = dedupeKeywords(collected.length ? collected : [name]);
  const next = opts.existing.map((c) => ({ name: c.name, keywords: [...c.keywords] }));
  if (existingIdx >= 0) {
    next[existingIdx] = { name: next[existingIdx]!.name, keywords };
  } else {
    next.push({ name, keywords });
  }

  return { categories: next, mergedTags, keywordCount: keywords.length };
}

export function mergeCategoryDefs(opts: {
  categories: ReadonlyArray<CategoryDef>;
  sourceNames: ReadonlyArray<string>;
  targetName: string;
}): { categories: CategoryDef[]; migratedFrom: string[]; targetName: string } {
  const target = opts.targetName.trim();
  const sourceNorms = new Set(opts.sourceNames.map(norm).filter(Boolean));
  const targetNorm = norm(target);
  if (!target || !targetNorm || sourceNorms.size < 2) {
    return { categories: [...opts.categories], migratedFrom: [], targetName: target };
  }

  const existingTargetIdx = opts.categories.findIndex((c) => norm(c.name) === targetNorm);
  const firstSourceIdx = opts.categories.findIndex((c) => sourceNorms.has(norm(c.name)));
  if (firstSourceIdx < 0) {
    return { categories: [...opts.categories], migratedFrom: [], targetName: target };
  }
  const insertIdx = existingTargetIdx >= 0 ? existingTargetIdx : firstSourceIdx;

  const collected: string[] = [];
  const migratedSet = new Set<string>();
  if (existingTargetIdx >= 0) {
    const tCat = opts.categories[existingTargetIdx]!;
    collected.push(tCat.name, ...(tCat.keywords ?? []));
    if (tCat.name !== target) migratedSet.add(tCat.name);
  }
  for (const cat of opts.categories) {
    const ck = norm(cat.name);
    if (!sourceNorms.has(ck)) continue;
    collected.push(cat.name, ...(cat.keywords ?? []));
    if (cat.name !== target) migratedSet.add(cat.name);
  }
  const migratedFrom = [...migratedSet];
  collected.push(target);
  const keywords = dedupeKeywords(collected);

  const next: CategoryDef[] = [];
  opts.categories.forEach((cat, idx) => {
    const ck = norm(cat.name);
    if (idx === insertIdx) {
      next.push({ name: target, keywords });
      return;
    }
    if (sourceNorms.has(ck) || ck === targetNorm) return;
    next.push({ name: cat.name, keywords: [...(cat.keywords ?? [])] });
  });

  return { categories: next, migratedFrom, targetName: target };
}

export function migrateAssignmentsOnMerge(
  assignments: Record<string, string[]>,
  migratedFrom: ReadonlyArray<string>,
  targetName: string
): { nextAssignments: Record<string, string[]>; changedMids: number[] } {
  const fromExact = new Set(migratedFrom.filter(Boolean));
  const fromNorms = new Set(migratedFrom.map(norm).filter(Boolean));
  const isMigratedName = (c: string): boolean =>
    c !== '未分类' && c !== targetName && (fromExact.has(c) || fromNorms.has(norm(c)));
  const nextAssignments: Record<string, string[]> = {};
  const changedMids: number[] = [];

  for (const [midStr, rawCats] of Object.entries(assignments)) {
    const list = Array.isArray(rawCats) ? rawCats : [];
    const needsMigration = list.some(isMigratedName);
    if (!needsMigration) {
      if (list.length) nextAssignments[midStr] = [...list];
      continue;
    }
    const mapped: string[] = [];
    const seen = new Set<string>();
    for (const c of list) {
      const nextName = isMigratedName(c) ? targetName : c;
      const key = nextName === '未分类' ? '未分类' : norm(nextName);
      if (!nextName || !key || seen.has(key)) continue;
      seen.add(key);
      mapped.push(nextName);
    }
    if (mapped.length) nextAssignments[midStr] = mapped;
    const midNum = Number(midStr);
    if (Number.isFinite(midNum) && midNum > 0) changedMids.push(midNum);
  }

  return { nextAssignments, changedMids };
}

export function mergeCategoryLists(
  existing: ReadonlyArray<CategoryDef>,
  incoming: ReadonlyArray<CategoryDef>,
  mode: 'merge' | 'replace'
): CategoryDef[] {
  const cleanIncoming = incoming.map((c) => ({
    name: String(c.name ?? '').trim(),
    keywords: dedupeKeywords(c.keywords?.length ? c.keywords : [c.name]),
  })).filter((c) => c.name);

  if (mode === 'replace') return cleanIncoming;

  const out = existing.map((c) => ({
    name: c.name,
    keywords: dedupeKeywords(c.keywords?.length ? c.keywords : [c.name]),
  }));
  const indexByNorm = new Map(out.map((c, idx) => [norm(c.name), idx]));

  for (const item of cleanIncoming) {
    const idx = indexByNorm.get(norm(item.name));
    if (idx !== undefined) {
      out[idx] = {
        name: out[idx]!.name,
        keywords: dedupeKeywords([...out[idx]!.keywords, ...item.keywords]),
      };
    } else {
      indexByNorm.set(norm(item.name), out.length);
      out.push(item);
    }
  }
  return out;
}

export function mapClassifyOutputs(
  raw: ReadonlyArray<ClassifyResult>,
  upsWithVideos: ReadonlyArray<UpSummary & { videos: VideoItem[] }>
): ClassifyResult[] {
  const infoMap = new Map(
    upsWithVideos.map((u) => [
      u.mid,
      {
        uname: u.uname,
        face: normalizeAvatarUrl(u.face),
        videoCount: u.videoCount ?? u.videos.length,
        fans: u.fans ?? null,
        latestAt: u.latestAt ?? 0,
        gone: !u.uname || /注销/.test(u.uname),
      },
    ])
  );

  return raw.map((r) => {
    const info = infoMap.get(r.mid) ?? { uname: r.uname, face: '', videoCount: 0, fans: null, latestAt: 0, gone: false };
    const algoCats =
      r.status === 'nodata' ? [] : [r.primary, ...(r.secondary ?? [])].filter((x): x is string => Boolean(x));
    return {
      ...r,
      face: normalizeAvatarUrl(r.face || info.face),
      videoCount: info.videoCount,
      fans: info.fans,
      latestAt: info.latestAt,
      gone: info.gone,
      algoCategories: algoCats,
      primary: r.primary ?? '未分类',
      categories: algoCats,
    };
  });
}

export function buildResultsCsvText(results: ReadonlyArray<ClassifyResult>): string {
  const header = ['UID', 'UP主', '主分类', '全部分类', '置信度', '视频数', '粉丝数', '来源', '依据'].map(csvCell).join(',');
  const lines = results.map((r) =>
    [
      r.mid,
      r.uname,
      r.primary ?? '未分类',
      (r.categories ?? []).join(' / '),
      r.scores[0]?.conf ?? 0,
      r.videoCount ?? 0,
      r.fans ?? '',
      r.manual ? '手动' : '算法',
      r.reason,
    ]
      .map(csvCell)
      .join(',')
  );
  return '\uFEFF' + [header, ...lines].join('\r\n');
}

export function buildManualOverrideResults(
  baseResults: ReadonlyArray<ClassifyResult>,
  validCatNames: ReadonlySet<string>,
  assigns: Record<string, string[]>
): ClassifyResult[] {
  return baseResults.map((r) => {
    const validAlgo = (r.algoCategories ?? []).filter((name) => validCatNames.has(name));
    const forced = assigns[String(r.mid)];
    if (forced && forced.length) {
      if (forced.includes('未分类')) {
        return {
          ...r,
          categories: [],
          primary: r.status === 'nodata' ? r.primary : '未分类',
          manual: true,
        };
      }
      const validForced = forced.filter((name) => validCatNames.has(name));
      if (validForced.length > 0) {
        return { ...r, categories: [...validForced], primary: validForced[0]!, manual: true };
      }
    }
    return {
      ...r,
      categories: validAlgo,
      primary: r.status === 'nodata' ? r.primary : (validAlgo[0] ?? '未分类'),
      manual: false,
    };
  });
}
