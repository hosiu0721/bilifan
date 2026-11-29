import { reactive, ref } from 'vue';
import type { CategoryDef, ClassifyResult, StoragePort } from '@bilifan/host-contract';
import {
  normalizeAvatarUrl,
  suggestCategoriesByLlm,
  validateByokEndpoint,
  type ByokConfig,
  type SemanticSuggestion,
  type SemanticUpBrief,
} from '@bilifan/core';

/**
 * 本机私有存储键：仅写浏览器/WebView localStorage，严禁写入 StoragePort 或随 exportBundle 导出
 */
export const BYOK_LOCAL_STORAGE_KEY = 'bf_byok_config_v1';

export interface PendingSemanticItem extends SemanticSuggestion {
  uname: string;
  face?: string;
}

function getLocalStorageSafe(): Storage | null {
  try {
    return typeof globalThis !== 'undefined' && 'localStorage' in globalThis ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

export function loadByokConfig(): ByokConfig {
  const fallback: ByokConfig = { endpoint: '', apiKey: '', model: 'gpt-4o-mini' };
  const ls = getLocalStorageSafe();
  if (!ls) return fallback;
  try {
    const raw = ls.getItem(BYOK_LOCAL_STORAGE_KEY);
    if (!raw) return fallback;
    const obj = JSON.parse(raw) as Partial<ByokConfig>;
    return {
      endpoint: String(obj.endpoint ?? ''),
      apiKey: String(obj.apiKey ?? ''),
      model: String(obj.model ?? 'gpt-4o-mini') || 'gpt-4o-mini',
    };
  } catch {
    return fallback;
  }
}

export function saveByokConfig(cfg: ByokConfig): void {
  const ls = getLocalStorageSafe();
  if (!ls) return;
  try {
    ls.setItem(
      BYOK_LOCAL_STORAGE_KEY,
      JSON.stringify({
        endpoint: cfg.endpoint.trim(),
        apiKey: cfg.apiKey.trim(),
        model: cfg.model.trim() || 'gpt-4o-mini',
      })
    );
  } catch {
    /* 存储受限时静默忽略 */
  }
}

export function clearByokConfig(): void {
  const ls = getLocalStorageSafe();
  if (!ls) return;
  try {
    ls.removeItem(BYOK_LOCAL_STORAGE_KEY);
  } catch {}
}

export function useSemanticAssist(
  storagePort: StoragePort,
  notify: (msg: string, level?: 'info' | 'ok' | 'warn' | 'err') => void,
  fetchImpl?: typeof fetch
) {
  const cfg = reactive<ByokConfig>(loadByokConfig());
  const loading = ref(false);
  const errorText = ref('');
  const suggestions = ref<PendingSemanticItem[]>([]);

  function persistConfig(): void {
    saveByokConfig(cfg);
  }

  function resetKey(): void {
    cfg.apiKey = '';
    clearByokConfig();
    suggestions.value = [];
    errorText.value = '';
    notify('已清除本机保存的 API Key 与配置', 'info');
  }

  async function requestSuggestions(
    results: ReadonlyArray<ClassifyResult>,
    categories: ReadonlyArray<CategoryDef>,
    batchLimit = 20
  ): Promise<PendingSemanticItem[]> {
    // M4-6：防并发连点重复触发多次 LLM 请求
    if (loading.value) return [];
    errorText.value = '';
    if (!categories.length) {
      errorText.value = '请先配置至少一个分类标准';
      return [];
    }
    const checked = validateByokEndpoint(cfg.endpoint);
    if (!checked.ok) {
      errorText.value = checked.error;
      notify(checked.error, 'err');
      return [];
    }
    if (!cfg.apiKey.trim()) {
      errorText.value = '请填写本机 API Key';
      notify(errorText.value, 'warn');
      return [];
    }
    if (!cfg.model.trim()) {
      errorText.value = '请填写模型名称';
      notify(errorText.value, 'warn');
      return [];
    }

    const targets = results
      .filter((r) => !r.manual && !r.gone && (!r.primary || r.primary === '未分类'))
      .slice(0, Math.max(1, Math.min(30, batchLimit)));
    if (!targets.length) {
      notify('当前没有需要辅助判断的未分类 UP', 'info');
      return [];
    }

    persistConfig();
    loading.value = true;
    try {
      const briefs: SemanticUpBrief[] = await Promise.all(
        targets.map(async (r) => {
          const videos = await storagePort.getVideos(r.mid);
          return {
            mid: r.mid,
            uname: r.uname,
            videos: videos.slice(0, 5).map((v) => ({ title: v.title, tags: v.tags, tname: v.tname })),
          };
        })
      );
      const metaMap = new Map(
        targets.map((r) => [r.mid, { uname: r.uname, face: normalizeAvatarUrl(r.face) }])
      );
      const raw = await suggestCategoriesByLlm(
        { endpoint: checked.url, apiKey: cfg.apiKey.trim(), model: cfg.model.trim() },
        briefs,
        categories,
        { fetchImpl }
      );
      const items: PendingSemanticItem[] = raw
        .filter((it) => metaMap.has(it.mid))
        .map((it) => {
          const m = metaMap.get(it.mid);
          return { ...it, uname: m?.uname ?? String(it.mid), face: m?.face ?? '' };
        });
      suggestions.value = items;
      notify(
        items.length
          ? `生成 ${items.length} 条语义建议，请确认后再点选采纳`
          : '模型未返回符合现有分类集合的建议',
        items.length ? 'ok' : 'info'
      );
      return items;
    } catch (e) {
      errorText.value = (e as Error).message;
      notify(`语义辅助失败：${errorText.value}`, 'err');
      return [];
    } finally {
      loading.value = false;
    }
  }

  async function adoptOne(
    mid: number,
    applyManual: (mid: number, category: string) => Promise<void> | void
  ): Promise<void> {
    const found = suggestions.value.find((s) => s.mid === mid);
    if (!found) return;
    await applyManual(found.mid, found.category);
    suggestions.value = suggestions.value.filter((s) => s.mid !== mid);
  }

  function dismissOne(mid: number): void {
    suggestions.value = suggestions.value.filter((s) => s.mid !== mid);
  }

  async function adoptAll(
    applyManual: (mid: number, category: string) => Promise<void> | void
  ): Promise<number> {
    const list = [...suggestions.value];
    if (!list.length) return 0;
    for (const item of list) {
      await applyManual(item.mid, item.category);
    }
    suggestions.value = [];
    notify(`已采纳 ${list.length} 条语义建议为本地手动归属（未触发 B 站写回）`, 'ok');
    return list.length;
  }

  /** M4-6：分类或结果变化（删除分类、清缓存、已手动归属）时自动过滤失效建议 */
  function pruneSuggestions(
    results: ReadonlyArray<ClassifyResult>,
    categories: ReadonlyArray<CategoryDef>
  ): void {
    if (!suggestions.value.length) return;
    const validCats = new Set(categories.map((c) => c.name));
    const activeUnclassified = new Set(
      results
        .filter((r) => !r.manual && !r.gone && (!r.primary || r.primary === '未分类'))
        .map((r) => r.mid)
    );
    const next = suggestions.value.filter(
      (s) => validCats.has(s.category) && activeUnclassified.has(s.mid)
    );
    if (next.length !== suggestions.value.length) {
      suggestions.value = next;
    }
  }

  return {
    cfg,
    loading,
    errorText,
    suggestions,
    persistConfig,
    resetKey,
    requestSuggestions,
    pruneSuggestions,
    adoptOne,
    dismissOne,
    adoptAll,
  };
}
