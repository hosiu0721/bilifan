import { computed, ref, type Ref } from 'vue';
import type { CategoryDef } from '@bilifan/host-contract';
import { MAX_NAME_LEN } from '@bilifan/core';
import type { HostEnv } from '../context/host.js';
import {
  addKeywordsToCategoryOp,
  addNewBoardCategoryOp,
  cloneAssignments,
  cloneCategories,
  mergeBoardCategoriesOp,
  moveKeywordBetweenCategoriesOp,
  pushBoardSnapshot,
  removeKeywordFromCategoryOp,
  renameBoardCategoryOp,
  splitKeywordToNewCategoryOp,
  type CategoryBoardSnapshot,
} from './categoryBoardOps.js';

/**
 * useCategoryBoard.ts — D41 可视化拖拽分类画板状态操作与 20 步撤销栈（绝不调用 setBusyState）
 */

export interface CategoryBoardDeps {
  host: HostEnv;
  notify: (msg: string, level?: 'info' | 'ok' | 'warn' | 'err') => void;
  parsedCategories: Ref<CategoryDef[]>;
  assignments: Ref<Record<string, string[]>>;
  syncAfterChange: (
    nextCats: CategoryDef[],
    opts?: { reloadAssigns?: boolean; remapFrom?: string[]; remapTo?: string }
  ) => Promise<void>;
}

export function useCategoryBoard({
  host,
  notify,
  parsedCategories,
  assignments,
  syncAfterChange,
}: CategoryBoardDeps) {
  const history = ref<CategoryBoardSnapshot[]>([]);
  const canUndo = computed(() => history.value.length > 0);
  const lastMergeInfo = ref<{ sourceName: string; targetName: string } | null>(null);

  function recordUndo(label: string, assignsSnapshot?: Record<string, string[]>): void {
    history.value = pushBoardSnapshot(history.value, {
      categories: parsedCategories.value,
      assignments: assignsSnapshot ?? assignments.value,
      label,
    });
  }

  function resetBoardState(): void {
    history.value = [];
    lastMergeInfo.value = null;
  }

  function dismissMergeInfo(): void {
    lastMergeInfo.value = null;
  }

  async function persistAssignmentsDelta(
    changedMids: ReadonlyArray<number>,
    nextAssignments: Record<string, string[]>
  ): Promise<void> {
    for (const mid of changedMids) {
      await host.storage.setAssignments(mid, nextAssignments[String(mid)] ?? []);
    }
  }

  async function mergeCategoriesDrag(sourceName: string, targetName: string): Promise<boolean> {
    const latestAssigns = await host.storage.getAssignments();
    const res = mergeBoardCategoriesOp({
      categories: parsedCategories.value,
      assignments: latestAssigns,
      sourceName,
      targetName,
    });
    if (!res.ok) return false;

    recordUndo(`合并「${sourceName}」→「${targetName}」`, latestAssigns);
    await persistAssignmentsDelta(res.changedMids, res.assignments);
    lastMergeInfo.value = { sourceName, targetName };
    await syncAfterChange(res.categories, {
      reloadAssigns: res.changedMids.length > 0,
      remapFrom: res.migratedFrom,
      remapTo: targetName,
    });
    const migHint = res.changedMids.length ? `，迁移 ${res.changedMids.length} 条手动归属` : '';
    notify(`已将「${sourceName}」合并入「${targetName}」${migHint}`, 'ok');
    return true;
  }

  async function swapMergedPrimary(): Promise<boolean> {
    const info = lastMergeInfo.value;
    if (!info) return false;
    const { sourceName, targetName } = info;
    if (sourceName.length > MAX_NAME_LEN) {
      notify(`主分类名不能超过 ${MAX_NAME_LEN} 字`, 'warn');
      return false;
    }
    const latestAssigns = await host.storage.getAssignments();
    const res = renameBoardCategoryOp({
      categories: parsedCategories.value,
      assignments: latestAssigns,
      oldName: targetName,
      newName: sourceName,
      keepOldAsKeyword: true,
    });
    if (!res.ok) {
      notify(res.error ?? '互换主分类名失败', 'warn');
      return false;
    }

    recordUndo(`主分类改用「${sourceName}」`, latestAssigns);
    await persistAssignmentsDelta(res.changedMids, res.assignments);
    lastMergeInfo.value = { sourceName: targetName, targetName: sourceName };
    await syncAfterChange(res.categories, {
      reloadAssigns: res.changedMids.length > 0,
      remapFrom: [targetName],
      remapTo: sourceName,
    });
    notify(`已改用「${sourceName}」作为主分类名`, 'ok');
    return true;
  }

  async function renameCategory(oldName: string, newName: string): Promise<boolean> {
    const latestAssigns = await host.storage.getAssignments();
    const res = renameBoardCategoryOp({
      categories: parsedCategories.value,
      assignments: latestAssigns,
      oldName,
      newName,
    });
    if (!res.ok) {
      if (res.error) notify(res.error, 'warn');
      return false;
    }
    if (oldName.trim() === newName.trim()) return true;

    recordUndo(`重命名「${oldName}」→「${newName.trim()}」`, latestAssigns);
    await persistAssignmentsDelta(res.changedMids, res.assignments);
    lastMergeInfo.value = null;
    await syncAfterChange(res.categories, {
      reloadAssigns: res.changedMids.length > 0,
      remapFrom: [oldName],
      remapTo: newName.trim(),
    });
    notify(`已将分类重命名为「${newName.trim()}」`, 'ok');
    return true;
  }

  async function moveKeyword(fromName: string, keyword: string, toName: string): Promise<boolean> {
    const res = moveKeywordBetweenCategoriesOp({
      categories: parsedCategories.value,
      fromName,
      keyword,
      toName,
    });
    if (!res.ok) return false;
    recordUndo(`移动关键词「${keyword}」`);
    lastMergeInfo.value = null;
    await syncAfterChange(res.categories);
    notify(`已将「${keyword}」移入「${toName}」`, 'ok');
    return true;
  }

  async function splitKeyword(fromName: string, keyword: string, newName?: string): Promise<string | null> {
    const res = splitKeywordToNewCategoryOp({
      categories: parsedCategories.value,
      fromName,
      keyword,
      newName,
    });
    if (!res.ok) return null;
    recordUndo(`拆出新分类「${res.createdName}」`);
    lastMergeInfo.value = null;
    await syncAfterChange(res.categories);
    notify(`已将「${keyword}」拆分为分类「${res.createdName}」`, 'ok');
    return res.createdName;
  }

  async function createCategory(baseName = '新分类'): Promise<string> {
    recordUndo('新建分类');
    const res = addNewBoardCategoryOp(parsedCategories.value, baseName);
    lastMergeInfo.value = null;
    await syncAfterChange(res.categories);
    return res.createdName;
  }

  async function addKeywords(catName: string, rawInput: string): Promise<boolean> {
    const res = addKeywordsToCategoryOp(parsedCategories.value, catName, rawInput);
    if (!res.ok) return false;
    recordUndo(`为「${catName}」补充关键词`);
    lastMergeInfo.value = null;
    await syncAfterChange(res.categories);
    return true;
  }

  async function removeKeyword(catName: string, keyword: string): Promise<boolean> {
    const res = removeKeywordFromCategoryOp(parsedCategories.value, catName, keyword);
    if (!res.ok) return false;
    recordUndo(`移除关键词「${keyword}」`);
    lastMergeInfo.value = null;
    await syncAfterChange(res.categories);
    return true;
  }

  async function undo(): Promise<boolean> {
    const snap = history.value[history.value.length - 1];
    if (!snap) return false;
    history.value = history.value.slice(0, -1);
    lastMergeInfo.value = null;

    const latestAssigns = await host.storage.getAssignments();
    const allMids = new Set([...Object.keys(latestAssigns), ...Object.keys(snap.assignments)]);
    let assignChanged = false;
    for (const midStr of allMids) {
      const curList = latestAssigns[midStr] ?? [];
      const prevList = snap.assignments[midStr] ?? [];
      if (curList.length !== prevList.length || curList.some((v, i) => v !== prevList[i])) {
        const midNum = Number(midStr);
        if (Number.isFinite(midNum) && midNum > 0) {
          await host.storage.setAssignments(midNum, cloneAssignments(snap.assignments)[midStr] ?? []);
          assignChanged = true;
        }
      }
    }
    if (assignChanged) {
      assignments.value = await host.storage.getAssignments();
    }
    await syncAfterChange(cloneCategories(snap.categories), { reloadAssigns: assignChanged });
    notify(`已撤销：${snap.label}`, 'info');
    return true;
  }

  return {
    canUndo,
    lastMergeInfo,
    recordUndo,
    resetBoardState,
    dismissMergeInfo,
    mergeCategoriesDrag,
    swapMergedPrimary,
    renameCategory,
    moveKeyword,
    splitKeyword,
    createCategory,
    addKeywords,
    removeKeyword,
    undo,
  };
}

export type CategoryBoardController = ReturnType<typeof useCategoryBoard>;
