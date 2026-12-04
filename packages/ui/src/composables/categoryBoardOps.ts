import type { CategoryDef } from '@bilifan/host-contract';
import { MAX_NAME_LEN, norm } from '@bilifan/core';
import {
  dedupeKeywords,
  mergeCategoryDefs,
  migrateAssignmentsOnMerge,
} from './classifierHelpers.js';

/**
 * categoryBoardOps.ts — D41 可视化拖拽分类画板纯逻辑与撤销快照（绝不调用 setBusyState）
 */

export const MAX_BOARD_HISTORY = 20;

export interface CategoryBoardSnapshot {
  categories: CategoryDef[];
  assignments: Record<string, string[]>;
  label: string;
}

export function cloneCategories(cats: ReadonlyArray<CategoryDef>): CategoryDef[] {
  return cats.map((c) => ({ name: c.name, keywords: [...(c.keywords ?? [])] }));
}

export function cloneAssignments(assigns: Record<string, string[]>): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(assigns)) {
    if (Array.isArray(v) && v.length) out[k] = [...v];
  }
  return out;
}

export function pushBoardSnapshot(
  stack: ReadonlyArray<CategoryBoardSnapshot>,
  snap: CategoryBoardSnapshot
): CategoryBoardSnapshot[] {
  const next = [
    ...stack,
    {
      categories: cloneCategories(snap.categories),
      assignments: cloneAssignments(snap.assignments),
      label: snap.label,
    },
  ];
  return next.length > MAX_BOARD_HISTORY ? next.slice(next.length - MAX_BOARD_HISTORY) : next;
}

/** 过滤仅按分类名匹配的占位同名关键词，避免无额外子词时渲染可删却又复燃的同名 Tag */
export function getDisplayKeywords(cat: CategoryDef): string[] {
  const kws = dedupeKeywords(cat.keywords ?? []);
  if (kws.length === 1 && norm(kws[0]) === norm(cat.name)) return [];
  return kws;
}

export function normalizeCategoryKeywords(name: string, keywords: ReadonlyArray<string>): string[] {
  const clean = dedupeKeywords(keywords);
  return clean.length ? clean : [name.trim()];
}

export function mergeBoardCategoriesOp(opts: {
  categories: ReadonlyArray<CategoryDef>;
  assignments: Record<string, string[]>;
  sourceName: string;
  targetName: string;
}): {
  ok: boolean;
  categories: CategoryDef[];
  assignments: Record<string, string[]>;
  changedMids: number[];
  migratedFrom: string[];
} {
  const src = opts.sourceName.trim();
  const dst = opts.targetName.trim();
  if (!src || !dst || norm(src) === norm(dst)) {
    return {
      ok: false,
      categories: cloneCategories(opts.categories),
      assignments: cloneAssignments(opts.assignments),
      changedMids: [],
      migratedFrom: [],
    };
  }
  const { categories, migratedFrom } = mergeCategoryDefs({
    categories: opts.categories,
    sourceNames: [dst, src],
    targetName: dst,
  });
  const { nextAssignments, changedMids } = migrateAssignmentsOnMerge(opts.assignments, migratedFrom, dst);
  return { ok: true, categories, assignments: nextAssignments, changedMids, migratedFrom };
}

export function renameBoardCategoryOp(opts: {
  categories: ReadonlyArray<CategoryDef>;
  assignments: Record<string, string[]>;
  oldName: string;
  newName: string;
  keepOldAsKeyword?: boolean;
}): {
  ok: boolean;
  error?: string;
  categories: CategoryDef[];
  assignments: Record<string, string[]>;
  changedMids: number[];
} {
  const oldTrim = opts.oldName.trim();
  const nextName = opts.newName.trim();
  if (!nextName) {
    return {
      ok: false,
      error: '分类名不能为空',
      categories: cloneCategories(opts.categories),
      assignments: cloneAssignments(opts.assignments),
      changedMids: [],
    };
  }
  if (nextName.length > MAX_NAME_LEN) {
    return {
      ok: false,
      error: `分类名不能超过 ${MAX_NAME_LEN} 字`,
      categories: cloneCategories(opts.categories),
      assignments: cloneAssignments(opts.assignments),
      changedMids: [],
    };
  }

  const idx = opts.categories.findIndex((c) => norm(c.name) === norm(oldTrim));
  if (idx < 0) {
    return {
      ok: false,
      error: '原分类不存在',
      categories: cloneCategories(opts.categories),
      assignments: cloneAssignments(opts.assignments),
      changedMids: [],
    };
  }

  const duplicate = opts.categories.some((c, i) => i !== idx && norm(c.name) === norm(nextName));
  if (duplicate) {
    return {
      ok: false,
      error: `已存在同名分类「${nextName}」`,
      categories: cloneCategories(opts.categories),
      assignments: cloneAssignments(opts.assignments),
      changedMids: [],
    };
  }

  const oldCat = opts.categories[idx]!;
  if (oldCat.name === nextName) {
    return {
      ok: true,
      categories: cloneCategories(opts.categories),
      assignments: cloneAssignments(opts.assignments),
      changedMids: [],
    };
  }

  const baseKws = getDisplayKeywords(oldCat);
  const nextKws = opts.keepOldAsKeyword
    ? normalizeCategoryKeywords(nextName, [...baseKws, oldCat.name])
    : normalizeCategoryKeywords(nextName, baseKws);

  const nextCats = cloneCategories(opts.categories);
  nextCats[idx] = { name: nextName, keywords: nextKws };

  const { nextAssignments, changedMids } = migrateAssignmentsOnMerge(
    opts.assignments,
    [oldCat.name],
    nextName
  );
  return { ok: true, categories: nextCats, assignments: nextAssignments, changedMids };
}

export function moveKeywordBetweenCategoriesOp(opts: {
  categories: ReadonlyArray<CategoryDef>;
  fromName: string;
  keyword: string;
  toName: string;
}): { ok: boolean; categories: CategoryDef[] } {
  const kw = opts.keyword.trim();
  const kwNorm = norm(kw);
  if (!kw || !kwNorm || norm(opts.fromName) === norm(opts.toName)) {
    return { ok: false, categories: cloneCategories(opts.categories) };
  }
  const fromIdx = opts.categories.findIndex((c) => norm(c.name) === norm(opts.fromName));
  const toIdx = opts.categories.findIndex((c) => norm(c.name) === norm(opts.toName));
  if (fromIdx < 0 || toIdx < 0) {
    return { ok: false, categories: cloneCategories(opts.categories) };
  }

  const next = cloneCategories(opts.categories);
  const fromCat = next[fromIdx]!;
  const toCat = next[toIdx]!;

  const remainFrom = getDisplayKeywords(fromCat).filter((k) => norm(k) !== kwNorm);
  fromCat.keywords = normalizeCategoryKeywords(fromCat.name, remainFrom);
  toCat.keywords = normalizeCategoryKeywords(toCat.name, [...getDisplayKeywords(toCat), kw]);

  return { ok: true, categories: next };
}

export function splitKeywordToNewCategoryOp(opts: {
  categories: ReadonlyArray<CategoryDef>;
  fromName: string;
  keyword: string;
  newName?: string;
}): { ok: boolean; createdName: string; categories: CategoryDef[] } {
  const kw = opts.keyword.trim();
  const kwNorm = norm(kw);
  const targetName = (opts.newName ?? kw).trim();
  if (!kw || !kwNorm || !targetName) {
    return { ok: false, createdName: '', categories: cloneCategories(opts.categories) };
  }
  const fromIdx = opts.categories.findIndex((c) => norm(c.name) === norm(opts.fromName));
  if (fromIdx < 0) {
    return { ok: false, createdName: '', categories: cloneCategories(opts.categories) };
  }

  const existingIdx = opts.categories.findIndex((c) => norm(c.name) === norm(targetName));
  if (existingIdx >= 0) {
    if (existingIdx === fromIdx) {
      return { ok: false, createdName: '', categories: cloneCategories(opts.categories) };
    }
    const moved = moveKeywordBetweenCategoriesOp({
      categories: opts.categories,
      fromName: opts.fromName,
      keyword: kw,
      toName: opts.categories[existingIdx]!.name,
    });
    return { ok: moved.ok, createdName: opts.categories[existingIdx]!.name, categories: moved.categories };
  }

  const next = cloneCategories(opts.categories);
  const fromCat = next[fromIdx]!;
  const remainFrom = getDisplayKeywords(fromCat).filter((k) => norm(k) !== kwNorm);
  fromCat.keywords = normalizeCategoryKeywords(fromCat.name, remainFrom);
  next.push({
    name: targetName,
    keywords: norm(targetName) === kwNorm ? [targetName] : [kw],
  });
  return { ok: true, createdName: targetName, categories: next };
}

export function addNewBoardCategoryOp(
  categories: ReadonlyArray<CategoryDef>,
  baseName = '新分类'
): { categories: CategoryDef[]; createdName: string } {
  const cleanBase = baseName.trim().slice(0, MAX_NAME_LEN) || '新分类';
  const used = new Set(categories.map((c) => norm(c.name)));
  let candidate = cleanBase;
  let seq = 2;
  while (used.has(norm(candidate))) {
    const suffix = String(seq++);
    candidate = `${cleanBase.slice(0, MAX_NAME_LEN - suffix.length)}${suffix}`;
  }
  const next = cloneCategories(categories);
  next.push({ name: candidate, keywords: [candidate] });
  return { categories: next, createdName: candidate };
}

export function addKeywordsToCategoryOp(
  categories: ReadonlyArray<CategoryDef>,
  catName: string,
  rawInput: string
): { ok: boolean; added: number; categories: CategoryDef[] } {
  const idx = categories.findIndex((c) => norm(c.name) === norm(catName));
  if (idx < 0) return { ok: false, added: 0, categories: cloneCategories(categories) };
  const incoming = rawInput
    .split(/[,，、/|;；]+/)
    .map((s) => s.trim())
    .filter((s) => s && norm(s));
  if (!incoming.length) return { ok: false, added: 0, categories: cloneCategories(categories) };

  const next = cloneCategories(categories);
  const cat = next[idx]!;
  const prev = getDisplayKeywords(cat);
  const merged = normalizeCategoryKeywords(cat.name, [...prev, ...incoming]);
  const added = Math.max(0, dedupeKeywords([...prev, ...incoming]).length - prev.length);
  cat.keywords = merged;
  return { ok: true, added, categories: next };
}

export function removeKeywordFromCategoryOp(
  categories: ReadonlyArray<CategoryDef>,
  catName: string,
  keyword: string
): { ok: boolean; categories: CategoryDef[] } {
  const idx = categories.findIndex((c) => norm(c.name) === norm(catName));
  const kwNorm = norm(keyword);
  if (idx < 0 || !kwNorm) return { ok: false, categories: cloneCategories(categories) };

  const next = cloneCategories(categories);
  const cat = next[idx]!;
  const remain = getDisplayKeywords(cat).filter((k) => norm(k) !== kwNorm);
  cat.keywords = normalizeCategoryKeywords(cat.name, remain);
  return { ok: true, categories: next };
}
