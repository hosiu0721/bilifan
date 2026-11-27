import type { CategoryDef, VideoItem } from '@bilifan/host-contract';

/**
 * llm-assist.ts — 可选 BYOK（用户自填 API Key）语义辅助分类扩展口
 *
 * 原则（D5）：
 *   1. 默认零网络请求、零开发者密钥、0 持续成本；
 *   2. 仅当用户显式填入 OpenAI 兼容端点与 Key 并触发时，针对未分类或低置信度 UP 在给定分类集合内推荐归属；
 *   3. 严格限定输出必须在已有 categories 集合内，人工确认后再参与写回。
 */

export interface ByokConfig {
  endpoint: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
}

export interface SemanticUpBrief {
  mid: number;
  uname: string;
  sign?: string;
  videos: Array<Pick<VideoItem, 'title' | 'tags' | 'tname'>>;
}

export interface SemanticSuggestion {
  mid: number;
  category: string;
  confidence: number;
  reason: string;
}

export interface SemanticAssistProvider {
  suggest(
    ups: ReadonlyArray<SemanticUpBrief>,
    categories: ReadonlyArray<CategoryDef>,
    signal?: AbortSignal
  ): Promise<SemanticSuggestion[]>;
}

export function createOpenAiSemanticProvider(
  cfg: ByokConfig,
  fetchImpl: typeof fetch = (...a) => globalThis.fetch(...a)
): SemanticAssistProvider {
  return {
    async suggest(ups, categories, signal) {
      if (!cfg.apiKey?.trim() || !cfg.endpoint?.trim() || !ups.length || !categories.length) {
        return [];
      }
      const validNames = new Set(categories.map((c) => c.name));
      const payload = {
        model: cfg.model,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content:
              '你是 B 站 UP 主分类助手。严格只从给定的 categories 名称中选择最匹配的 1 个分类，以 JSON 对象 {"items":[{"mid":number,"category":string,"confidence":number,"reason":string}]} 返回；无法判断则省略该项。',
          },
          {
            role: 'user',
            content: JSON.stringify({
              categories: categories.map((c) => ({ name: c.name, keywords: c.keywords.slice(0, 8) })),
              ups: ups.map((u) => ({
                mid: u.mid,
                uname: u.uname,
                sign: (u.sign ?? '').slice(0, 80),
                videos: u.videos.slice(0, 5).map((v) => ({
                  title: v.title.slice(0, 60),
                  tname: v.tname,
                  tags: v.tags.slice(0, 5),
                })),
              })),
            }),
          },
        ],
      };

      const ac = new AbortController();
      const onExt = () => ac.abort();
      signal?.addEventListener('abort', onExt, { once: true });
      const timer = setTimeout(() => ac.abort(), cfg.timeoutMs ?? 25000);
      try {
        const res = await fetchImpl(cfg.endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${cfg.apiKey.trim()}`,
          },
          body: JSON.stringify(payload),
          signal: ac.signal,
        });
        if (!res.ok) throw new Error(`语义接口 HTTP ${res.status}`);
        const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
        const raw = json?.choices?.[0]?.message?.content;
        if (!raw) return [];
        const parsed = JSON.parse(raw) as { items?: Array<Record<string, unknown>> };
        return (parsed.items ?? [])
          .map((it) => ({
            mid: Number(it.mid),
            category: String(it.category ?? '').trim(),
            confidence: Math.min(1, Math.max(0, Number(it.confidence) || 0)),
            reason: String(it.reason ?? 'AI 语义建议').slice(0, 120),
          }))
          .filter((it) => Number.isFinite(it.mid) && it.mid > 0 && validNames.has(it.category));
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onExt);
      }
    },
  };
}
