import { computed, ref } from 'vue';
import type { CategoryDef, ClassifyGroup, ClassifyResult } from '@bilifan/host-contract';
import {
  categoriesFromSelection,
  classifyAll,
  extractCandidates,
  groupResults,
  MAX_NAME_LEN,
  normalizeAvatarUrl,
  parseCategories,
  PRESETS,
  pruneInvalidAssignments,
  UNCLASSIFIED,
  type CandidateItem,
} from '@bilifan/core';
import { csvCell, type HostEnv } from '../context/host.js';

export type ClassifyScope = 'all' | 'unclassified' | 'orig-group' | 'selected';

export interface RunClassifyOptions {
  silent?: boolean;
  selectedMids?: ReadonlySet<number>;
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

export function useClassifier(
  host: HostEnv,
  notify: (msg: string, level?: 'info' | 'ok' | 'warn' | 'err') => void
) {
  const catText = ref('');
  const threshold = ref(0.3);
  const multi = ref(true);
  const goneMode = ref<'group' | 'last'>('group');
  const classifyScope = ref<ClassifyScope>('all');
  const scopeOrigTag = ref<number>(0);
  const candidates = ref<CandidateItem[]>([]);
  const selectedGroups = ref<string[]>([]);
  const keepBase = ref(true);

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

  async function analyzeCandidates(minUpCoverage = 2): Promise<void> {
    const upsWithVideos = (await host.storage.listUpsWithVideos()).filter((u) => u.videos.length > 0);
    if (!upsWithVideos.length) {
      notify('还没有已抓取的视频数据，请先在步骤 1 抓取', 'warn');
      return;
    }
    const extracted = extractCandidates(upsWithVideos, { minUpCoverage, maxTags: 30 });
    candidates.value = extracted.candidates;
    selectedGroups.value = extracted.candidates.slice(0, 8).map((c) => c.tag);
    notify(`提取到 ${extracted.candidates.length} 个候选标签`, 'ok');
  }

  async function applyCandidates(): Promise<void> {
    const base = keepBase.value ? parsedCategories.value : [];
    const next = categoriesFromSelection({ groups: selectedGroups.value, base });
    catText.value = formatCategoriesText(next);
    await host.storage.setCategories(next);
    notify(`已生成 ${next.length} 个分类标准`, 'ok');
  }

  async function importFromBiliGroups(mode: 'merge' | 'replace'): Promise<void> {
    try {
      const raw = (await host.channel.groups()).filter((g) => Number(g.tagid) > 0);
      if (!raw.length) {
        notify('B 站账号下没有自定义分组', 'warn');
        return;
      }
      // V2-5③：保留原始分组名不静默截断，与 P2-19 保持一致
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
    const assigns = assignments.value;
    const mapped = baseResults.map((r) => {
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
    } else if (classifyScope.value === 'all') {
      lastTargetMids = null;
      targetUps = upsWithVideos;
    } else if (classifyScope.value === 'selected') {
      const picked = selectedMids ?? new Set<number>();
      targetUps = upsWithVideos.filter((u) => picked.has(u.mid));
      if (!targetUps.length) {
        notify('请先在「数据检查」页勾选至少一个要分类的 UP 主', 'warn');
        return false;
      }
      lastTargetMids = new Set(targetUps.map((u) => u.mid));
    } else if (classifyScope.value === 'unclassified') {
      targetUps = upsWithVideos.filter((u) => {
        const forced = latestAssigns[String(u.mid)];
        if (forced?.some((name) => name === '未分类' || validCatNames.has(name))) return false;
        const prevAlgo = allAlgoMap.get(u.mid);
        if (prevAlgo && prevAlgo.primary && validCatNames.has(prevAlgo.primary)) return false;
        return true;
      });
      if (!targetUps.length) {
        lastTargetMids = new Set();
        baseResults = [];
        results.value = [];
        groups.value = [];
        assignments.value = latestAssigns;
        checkStale(assignments.value, cats);
        notify('当前全库已没有待分类的未分类 UP', 'info');
        return true;
      }
      lastTargetMids = new Set(targetUps.map((u) => u.mid));
    } else if (classifyScope.value === 'orig-group') {
      const tag = Number(scopeOrigTag.value);
      targetUps = upsWithVideos.filter((u) =>
        tag === -10 ? Boolean(u.special || u.origTag === -10) : Number(u.origTag) === tag
      );
      if (!targetUps.length) {
        notify('所选原 B 站分组下没有 UP 数据', 'warn');
        return false;
      }
      lastTargetMids = new Set(targetUps.map((u) => u.mid));
    }

    const raw = classifyAll(targetUps, cats, { threshold: threshold.value, multi: multi.value });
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

    const mappedNew = raw.map((r) => {
      const info = infoMap.get(r.mid) ?? { uname: r.uname, face: '', videoCount: 0, fans: null, latestAt: 0, gone: false };
      const algoCats =
        r.status === 'nodata' ? [] : [r.primary, ...(r.secondary ?? [])].filter((x): x is string => Boolean(x));
      const item: ClassifyResult = {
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
      allAlgoMap.set(r.mid, item);
      return item;
    });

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

  async function exportResultsJson(): Promise<void> {
    const text = JSON.stringify({ categories: parsedCategories.value, results: results.value }, null, 2);
    await host.platform.saveFile(`bilifan-results-${new Date().toISOString().slice(0, 10)}.json`, text, 'application/json');
  }

  async function exportResultsCsv(): Promise<void> {
    const header = ['UID', 'UP主', '主分类', '全部分类', '置信度', '视频数', '粉丝数', '来源', '依据'].map(csvCell).join(',');
    const lines = results.value.map((r) =>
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
    const csv = '\uFEFF' + [header, ...lines].join('\r\n');
    await host.platform.saveFile(`bilifan-results-${new Date().toISOString().slice(0, 10)}.csv`, csv, 'text/csv;charset=utf-8');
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
    analyzeCandidates,
    applyCandidates,
    importFromBiliGroups,
    runClassify,
    applyManualOverrides,
    setManualCategory,
    setManualCategoriesBatch,
    exportResultsJson,
    exportResultsCsv,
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
    },
  };
}
