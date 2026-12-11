import { computed, ref } from 'vue';
import type { CategoryDef, ClassifyGroup, ClassifyResult, UpSummary } from '@bilifan/host-contract';
import {
  categoriesFromSelection,
  classifyAll,
  extractCandidates,
  formatExportFilename,
  groupResults,
  MAX_NAME_LEN,
  norm,
  parseCategories,
  PRESETS,
  pruneInvalidAssignments,
  UNCLASSIFIED,
  type CandidateItem,
} from '@bilifan/core';
import type { HostEnv } from '../context/host.js';
import {
  buildManualOverrideResults,
  buildResultsCsvText,
  filterUpsByClassifyScope,
  formatCategoriesText,
  mapClassifyOutputs,
  mergeCandidatesIntoCategories,
  mergeCategoryDefs,
  mergeCategoryLists,
  migrateAssignmentsOnMerge,
  type ClassifyScope,
} from './classifierHelpers.js';
import { useCategoryBoard } from './useCategoryBoard.js';
import { readUiPreferences, watchClassifierPrefs } from './uiPreferences.js';

export type { ClassifyScope };

export interface RunClassifyOptions {
  silent?: boolean;
  selectedMids?: ReadonlySet<number>;
}

export function useClassifier(
  host: HostEnv,
  notify: (msg: string, level?: 'info' | 'ok' | 'warn' | 'err') => void
) {
  const initialPrefs = readUiPreferences();
  const catText = ref('');
  const threshold = ref(initialPrefs.threshold);
  const multi = ref(initialPrefs.multi);
  const goneMode = ref<'group' | 'last'>(initialPrefs.goneMode);
  const classifyScope = ref<ClassifyScope>(initialPrefs.classifyScope);
  const scopeOrigTag = ref<number>(0);
  const candidates = ref<CandidateItem[]>([]);
  const selectedGroups = ref<string[]>([]);
  const keepBase = ref(initialPrefs.keepBase);

  watchClassifierPrefs({ threshold, multi, goneMode, classifyScope, keepBase });

  const results = ref<ClassifyResult[]>([]);
  const groups = ref<ClassifyGroup[]>([]);
  const assignments = ref<Record<string, string[]>>({});
  const staleNotice = ref<{ count: number; names: string[] }>({ count: 0, names: [] });

  const parsedCategories = computed(() => parseCategories(catText.value));
  const overLenNames = computed(() =>
    parsedCategories.value.filter((c) => c.name.length > MAX_NAME_LEN).map((c) => c.name)
  );

  async function loadSaved(): Promise<void> {
    const [cats, assigns] = await Promise.all([host.storage.getCategories(), host.storage.getAssignments()]);
    if (cats.length) catText.value = formatCategoriesText(cats);
    assignments.value = assigns;
    checkStale(assigns, cats.length ? cats : parsedCategories.value);
  }

  function checkStale(assigns: Record<string, string[]>, cats: ReadonlyArray<CategoryDef>): void {
    const res = pruneInvalidAssignments(assigns, cats, { prune: true });
    staleNotice.value = { count: res.pruned, names: res.staleNames };
  }

  async function pruneStale(): Promise<void> {
    const cats = parsedCategories.value;
    const res = await host.storage.pruneAssignments(cats);
    assignments.value = await host.storage.getAssignments();
    staleNotice.value = { count: 0, names: [] };
    if (results.value.length) applyManualOverrides();
    notify(`已清理 ${res.pruned} 条失效手动归属`, 'ok');
  }

  function applyPresets(names: string[]): void {
    const picked = PRESETS.filter((p) => names.includes(p.name));
    if (!picked.length) return;
    catText.value = formatCategoriesText(picked);
    notify(`已载入 ${picked.length} 个常用分类模板`, 'ok');
  }

  function fillExample(): void {
    catText.value = formatCategoriesText(PRESETS.slice(0, 6));
  }

  function getScopeStats(
    ups: ReadonlyArray<UpSummary>,
    selectedMids?: ReadonlySet<number>
  ): { total: number; withVideos: number } {
    const validCatNames = new Set(parsedCategories.value.map((c) => c.name));
    const scoped = filterUpsByClassifyScope(ups, {
      scope: classifyScope.value,
      scopeOrigTag: scopeOrigTag.value,
      selectedMids,
      assignments: assignments.value,
      validCatNames,
      algoByMid: allAlgoMap,
    });
    return {
      total: scoped.length,
      withVideos: scoped.filter((u) => (u.videoCount ?? 0) > 0).length,
    };
  }

  async function analyzeCandidates(
    minUpCoverage = 2,
    opts?: { selectedMids?: ReadonlySet<number> }
  ): Promise<void> {
    const allUps = await host.storage.listUpsWithVideos();
    if (!allUps.length) {
      notify('还没有已抓取的视频数据，请先在步骤 1 抓取', 'warn');
      return;
    }
    const latestAssigns = await host.storage.getAssignments();
    const validCatNames = new Set(parsedCategories.value.map((c) => c.name));
    const scopedUps = filterUpsByClassifyScope(allUps, {
      scope: classifyScope.value,
      scopeOrigTag: scopeOrigTag.value,
      selectedMids: opts?.selectedMids,
      assignments: latestAssigns,
      validCatNames,
      algoByMid: allAlgoMap,
    });
    if (!scopedUps.length) {
      if (classifyScope.value === 'selected') notify('请先在「数据检查」页勾选至少一个 UP 主', 'warn');
      else if (classifyScope.value === 'orig-group') notify('所选原 B 站分组下没有 UP 数据', 'warn');
      else if (classifyScope.value === 'unclassified') notify('当前全库已没有待分类的未分类 UP', 'info');
      else notify('暂无 UP 数据', 'warn');
      return;
    }
    const upsWithVideos = scopedUps.filter((u) => u.videos.length > 0);
    if (!upsWithVideos.length) {
      notify('当前所选范围内没有已抓取的视频数据，请先在步骤 1 抓取或切换范围', 'warn');
      return;
    }
    const extracted = extractCandidates(upsWithVideos, { minUpCoverage, maxTags: 30 });
    candidates.value = extracted.candidates;
    selectedGroups.value = extracted.candidates.slice(0, 8).map((c) => c.tag);
    const scopeHint = classifyScope.value === 'all' ? '' : `（基于局部范围 ${upsWithVideos.length} 人）`;
    notify(`提取到 ${extracted.candidates.length} 个候选标签${scopeHint}`, 'ok');
  }

  async function applyCandidates(): Promise<void> {
    const base = keepBase.value ? parsedCategories.value : [];
    const next = categoriesFromSelection({ groups: selectedGroups.value, base });
    catText.value = formatCategoriesText(next);
    await host.storage.setCategories(next);
    checkStale(assignments.value, next);
    if (results.value.length) applyManualOverrides();
    notify(`已生成 ${next.length} 个分类标准`, 'ok');
  }

  async function mergeSelectedCandidates(targetName: string): Promise<boolean> {
    const cleanName = targetName.trim();
    if (!cleanName) {
      notify('请输入合并后的主分类名', 'warn');
      return false;
    }
    if (cleanName.length > MAX_NAME_LEN) {
      notify(`主分类名不能超过 ${MAX_NAME_LEN} 字`, 'warn');
      return false;
    }
    const { categories, mergedTags, keywordCount } = mergeCandidatesIntoCategories({
      existing: parsedCategories.value,
      candidates: candidates.value,
      selectedTags: selectedGroups.value,
      targetName: cleanName,
    });
    if (!mergedTags.length) {
      notify('请先勾选至少 2 个候选标签再合并', 'warn');
      return false;
    }
    catText.value = formatCategoriesText(categories);
    keepBase.value = true;
    await host.storage.setCategories(categories);
    const mergedNorms = new Set(mergedTags.map(norm));
    selectedGroups.value = selectedGroups.value.filter((t) => !mergedNorms.has(norm(t)));
    checkStale(assignments.value, categories);
    if (results.value.length) applyManualOverrides();
    notify(`已将 ${mergedTags.length} 个候选标签合并为分类「${cleanName}」（共 ${keywordCount} 个关键词）`, 'ok');
    return true;
  }

  function remapAlgoHistory(fromNames: ReadonlyArray<string>, toName: string): void {
    const fromNorms = new Set(fromNames.map(norm).filter(Boolean));
    if (!fromNorms.size) return;
    const remapAlgo = (item: ClassifyResult): ClassifyResult => {
      if (!item.algoCategories?.length) return item;
      const mapped = item.algoCategories.map((c) => (fromNorms.has(norm(c)) ? toName : c));
      return { ...item, algoCategories: [...new Set(mapped)] };
    };
    baseResults = baseResults.map(remapAlgo);
    for (const [mid, item] of allAlgoMap) allAlgoMap.set(mid, remapAlgo(item));
  }

  const board = useCategoryBoard({
    host,
    notify,
    parsedCategories,
    assignments,
    syncAfterChange: async (nextCats, opts = {}) => {
      catText.value = formatCategoriesText(nextCats);
      await host.storage.setCategories(nextCats);
      if (opts.reloadAssigns) assignments.value = await host.storage.getAssignments();
      if (opts.remapFrom?.length && opts.remapTo) remapAlgoHistory(opts.remapFrom, opts.remapTo);
      checkStale(assignments.value, nextCats);
      if (results.value.length) applyManualOverrides();
    },
  });

  async function mergeExistingCategories(sourceNames: string[], targetName: string): Promise<boolean> {
    const cleanTarget = targetName.trim();
    if (!cleanTarget || sourceNames.length < 2) {
      notify('请至少选择 2 个已有分类并指定主分类名', 'warn');
      return false;
    }
    if (cleanTarget.length > MAX_NAME_LEN) {
      notify(`主分类名不能超过 ${MAX_NAME_LEN} 字`, 'warn');
      return false;
    }
    const latestAssigns = await host.storage.getAssignments();
    board.recordUndo(`合并 ${sourceNames.length} 个分类为「${cleanTarget}」`, latestAssigns);
    const { categories, migratedFrom } = mergeCategoryDefs({
      categories: parsedCategories.value,
      sourceNames,
      targetName: cleanTarget,
    });
    catText.value = formatCategoriesText(categories);
    await host.storage.setCategories(categories);

    const { nextAssignments, changedMids } = migrateAssignmentsOnMerge(latestAssigns, migratedFrom, cleanTarget);
    for (const mid of changedMids) {
      await host.storage.setAssignments(mid, nextAssignments[String(mid)] ?? []);
    }
    assignments.value = changedMids.length ? await host.storage.getAssignments() : latestAssigns;
    remapAlgoHistory(migratedFrom, cleanTarget);
    checkStale(assignments.value, categories);
    if (results.value.length) applyManualOverrides();
    const migHint = changedMids.length ? `，并自动迁移 ${changedMids.length} 条手动归属` : '';
    notify(`已将 ${sourceNames.length} 个分类合并为「${cleanTarget}」${migHint}`, 'ok');
    return true;
  }

  async function deleteCategory(name: string): Promise<void> {
    board.recordUndo(`删除分类「${name}」`);
    const targetNorm = norm(name);
    const next = parsedCategories.value.filter((c) => norm(c.name) !== targetNorm);
    catText.value = formatCategoriesText(next);
    await host.storage.setCategories(next);
    checkStale(assignments.value, next);
    if (results.value.length) applyManualOverrides();
    notify(`已删除分类「${name}」`, 'info');
  }

  async function clearAllCategories(alsoClearManualAndResults = false): Promise<void> {
    const curAssigns = await host.storage.getAssignments();
    board.recordUndo('清空全部分类', curAssigns);
    catText.value = '';
    await host.storage.setCategories([]);
    if (alsoClearManualAndResults) {
      for (const midStr of Object.keys(curAssigns)) {
        await host.storage.setAssignments(Number(midStr), []);
      }
      assignments.value = {};
      staleNotice.value = { count: 0, names: [] };
      results.value = [];
      groups.value = [];
      baseResults = [];
      allAlgoMap.clear();
      lastTargetMids = null;
      notify('已清空全部分类标准、手动归属与当前分类结果', 'ok');
      return;
    }
    checkStale(assignments.value, []);
    if (results.value.length) applyManualOverrides();
    notify('已清空全部分类标准', 'ok');
  }

  async function importFromAccountCategories(uid: number, mode: 'merge' | 'replace'): Promise<boolean> {
    try {
      const incoming = (await host.storage.getAccountCategories?.(uid)) ?? [];
      if (!incoming.length) {
        notify('该账号本地库中暂无已保存的分类标准', 'warn');
        return false;
      }
      const next = mergeCategoryLists(parsedCategories.value, incoming, mode);
      catText.value = formatCategoriesText(next);
      await host.storage.setCategories(next);
      checkStale(assignments.value, next);
      if (results.value.length) applyManualOverrides();
      notify(`已从账号 ${uid} ${mode === 'replace' ? '覆盖' : '合并'}导入 ${incoming.length} 个分类标准`, 'ok');
      return true;
    } catch (e) {
      notify(`从其他账号复制分类失败：${(e as Error).message}`, 'err');
      return false;
    }
  }

  async function importFromBiliGroups(mode: 'merge' | 'replace'): Promise<void> {
    try {
      const raw = (await host.channel.groups()).filter((g) => Number(g.tagid) > 0);
      if (!raw.length) {
        notify('B 站账号下没有自定义分组', 'warn');
        return;
      }
      // 保留原始分组名不静默截断，以免用户自建分组失真
      const incoming: CategoryDef[] = raw.map((g) => ({ name: g.name, keywords: [g.name] }));
      const existing = parsedCategories.value;
      const merged =
        mode === 'replace'
          ? incoming
          : [...existing, ...incoming.filter((c) => !existing.some((e) => e.name === c.name))];
      catText.value = formatCategoriesText(merged);
      await host.storage.setCategories(merged);
      notify(`已导入 ${raw.length} 个 B 站已有分组`, 'ok');
    } catch (e) {
      notify(`导入 B 站分组失败：${(e as Error).message}`, 'err');
    }
  }

  let baseResults: ClassifyResult[] = [];
  const allAlgoMap = new Map<number, ClassifyResult>();
  let lastTargetMids: Set<number> | null = null;

  function applyManualOverrides(): void {
    const validCatNames = new Set(parsedCategories.value.map((c) => c.name));
    const mapped = buildManualOverrideResults(baseResults, validCatNames, assignments.value);
    results.value = mapped;
    groups.value = groupResults(mapped, { goneMode: goneMode.value });
  }

  async function runClassify({ silent = false, selectedMids }: RunClassifyOptions = {}): Promise<boolean> {
    const cats = parsedCategories.value;
    if (!cats.length) {
      if (!silent) notify('请先填写或选择至少一个分类标准', 'warn');
      return false;
    }
    if (!silent && overLenNames.value.length) {
      notify(`以下分类名超过 ${MAX_NAME_LEN} 字，写回时会被拦截：${overLenNames.value.join('、')}`, 'warn');
    }
    await host.storage.setCategories(cats);
    const upsWithVideos = await host.storage.listUpsWithVideos();
    if (!upsWithVideos.length) {
      if (!silent) notify('暂无 UP 数据，请先抓取或导入数据包', 'warn');
      return false;
    }

    const latestAssigns = await host.storage.getAssignments();
    const validCatNames = new Set(cats.map((c) => c.name));
    let targetUps = upsWithVideos;
    if (silent) {
      targetUps = lastTargetMids === null ? upsWithVideos : upsWithVideos.filter((u) => lastTargetMids!.has(u.mid));
    } else {
      targetUps = filterUpsByClassifyScope(upsWithVideos, {
        scope: classifyScope.value,
        scopeOrigTag: scopeOrigTag.value,
        selectedMids,
        assignments: latestAssigns,
        validCatNames,
        algoByMid: allAlgoMap,
      });
      if (classifyScope.value === 'all') {
        lastTargetMids = null;
      } else if (!targetUps.length) {
        if (classifyScope.value === 'selected') {
          notify('请先在「数据检查」页勾选至少一个要分类的 UP 主', 'warn');
          return false;
        }
        if (classifyScope.value === 'orig-group') {
          notify('所选原 B 站分组下没有 UP 数据', 'warn');
          return false;
        }
        lastTargetMids = new Set();
        baseResults = [];
        results.value = [];
        groups.value = [];
        assignments.value = latestAssigns;
        checkStale(assignments.value, cats);
        notify('当前全库已没有待分类的未分类 UP', 'info');
        return true;
      } else {
        lastTargetMids = new Set(targetUps.map((u) => u.mid));
      }
    }

    const raw = classifyAll(targetUps, cats, { threshold: threshold.value, multi: multi.value });
    const mappedNew = mapClassifyOutputs(raw, upsWithVideos);
    for (const item of mappedNew) allAlgoMap.set(item.mid, item);

    // D25 纯子集模式：显式或静默重算均只保留当前目标集合的结果，绝不合入未选旧结果
    baseResults = mappedNew;

    assignments.value = await host.storage.getAssignments();
    checkStale(assignments.value, cats);
    applyManualOverrides();
    if (!silent) {
      const scopeHint = classifyScope.value === 'all' ? '' : `（局部范围 ${mappedNew.length} 人）`;
      notify(`分类完成${scopeHint}：${results.value.length} 个 UP → ${groups.value.length} 个分组`, 'ok');
    }
    return true;
  }

  async function setManualCategory(mid: number, category: string): Promise<void> {
    const next = category === '__auto__' ? [] : [category];
    await host.storage.setAssignments(mid, next);
    assignments.value = await host.storage.getAssignments();
    applyManualOverrides();
  }

  async function setManualCategoriesBatch(entries: Array<{ mid: number; category: string }>): Promise<void> {
    if (!entries.length) return;
    let wrote = 0;
    for (const item of entries) {
      const cat = String(item.category ?? '').trim();
      if (!cat || UNCLASSIFIED.has(cat)) continue;
      const next = cat === '__auto__' ? [] : [cat];
      await host.storage.setAssignments(item.mid, next);
      wrote += 1;
    }
    if (!wrote) return;
    assignments.value = await host.storage.getAssignments();
    checkStale(assignments.value, parsedCategories.value);
    applyManualOverrides();
  }

  async function resolveExportUid(): Promise<number> {
    const [acc, scopeUid] = await Promise.all([
      host.storage.getAccount(),
      host.storage.getActiveAccountScope?.() ?? Promise.resolve(0),
    ]);
    return Number(acc?.mid) > 0 ? Number(acc!.mid) : Number(scopeUid) || 0;
  }

  async function exportResultsJson(customResults?: ReadonlyArray<ClassifyResult>): Promise<void> {
    const target = customResults ?? results.value;
    const uid = await resolveExportUid();
    const text = JSON.stringify({ categories: parsedCategories.value, results: target }, null, 2);
    await host.platform.saveFile(formatExportFilename('bilifan-results', 'json', { uid }), text, 'application/json');
  }

  async function exportResultsCsv(customResults?: ReadonlyArray<ClassifyResult>): Promise<void> {
    const target = customResults ?? results.value;
    const uid = await resolveExportUid();
    const csv = buildResultsCsvText(target);
    await host.platform.saveFile(formatExportFilename('bilifan-results', 'csv', { uid }), csv, 'text/csv;charset=utf-8');
  }

  return {
    catText,
    threshold,
    multi,
    goneMode,
    classifyScope,
    scopeOrigTag,
    candidates,
    selectedGroups,
    keepBase,
    results,
    groups,
    assignments,
    staleNotice,
    parsedCategories,
    overLenNames,
    loadSaved,
    pruneStale,
    applyPresets,
    fillExample,
    getScopeStats,
    analyzeCandidates,
    applyCandidates,
    mergeSelectedCandidates,
    mergeExistingCategories,
    deleteCategory,
    clearAllCategories,
    importFromBiliGroups,
    importFromAccountCategories,
    runClassify,
    applyManualOverrides,
    setManualCategory,
    setManualCategoriesBatch,
    exportResultsJson,
    exportResultsCsv,
    board,
    resetBase: () => {
      catText.value = '';
      assignments.value = {};
      staleNotice.value = { count: 0, names: [] };
      candidates.value = [];
      selectedGroups.value = [];
      results.value = [];
      groups.value = [];
      baseResults = [];
      allAlgoMap.clear();
      lastTargetMids = null;
      board.resetBoardState();
    },
  };
}
