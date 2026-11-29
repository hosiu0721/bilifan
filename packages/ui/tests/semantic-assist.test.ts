import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CategoryDef, ClassifyResult, StoragePort } from '@bilifan/host-contract';
import { buildBundle, validateByokEndpoint } from '@bilifan/core';
import { BYOK_LOCAL_STORAGE_KEY, saveByokConfig, useSemanticAssist } from '../src/composables/useSemanticAssist.js';

function createMemoryLocalStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (k: string) => map.get(k) ?? null,
    key: (i: number) => [...map.keys()][i] ?? null,
    removeItem: (k: string) => {
      map.delete(k);
    },
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
  };
}

function createFakeStorage(): { storage: StoragePort; assignments: Record<string, string[]> } {
  const assignments: Record<string, string[]> = {};
  const storage: StoragePort = {
    getAccount: async () => ({ mid: 1, uname: 'tester', face: '' }),
    setAccount: async () => {},
    getFollowingsMeta: async () => ({ total: 1, pages: 1, ts: 1 }),
    syncFollowings: async () => {},
    upsertFollowings: async () => {},
    listUps: async () => [],
    getVideos: async () => [
      { bvid: 'BV1ai', title: 'Rust 系统编程实战', play: 100, pubdate: 1700000000, tname: '科技', source: 'recent', tags: ['Rust'] },
    ],
    listUpsWithVideos: async () => [],
    saveUpVideos: async () => {},
    saveUpTids: async () => {},
    saveUpFans: async () => {},
    failUp: async () => {},
    getCategories: async () => [{ name: '编程', keywords: ['代码'] }],
    setCategories: async () => {},
    getAssignments: async () => ({ ...assignments }),
    setAssignments: async (mid, cats) => {
      assignments[String(mid)] = cats;
    },
    pruneAssignments: async () => ({ pruned: 0, staleNames: [] }),
    getUndoLog: async () => [],
    setUndoLog: async () => {},
    getGroupSnapshots: async () => [],
    saveGroupSnapshot: async () => {},
    exportBundle: async (source) =>
      buildBundle({
        account: { mid: 1, uname: 'tester', face: '' },
        categories: [{ name: '编程', keywords: ['代码'] }],
        assignments,
        ups: [],
        source,
      }),
    importBundle: async () => ({
      addedUps: 0,
      updatedUps: 0,
      keptUps: 0,
      addedVideos: 0,
      addedAssignments: 0,
      updatedAssignments: 0,
      keptAssignments: 0,
    }),
    clearAll: async () => {},
  };
  return { storage, assignments };
}

describe('M4 BYOK semantic assist security & adoption flow', () => {
  beforeEach(() => {
    (globalThis as unknown as { localStorage: Storage }).localStorage = createMemoryLocalStorage();
  });

  it('rejects public plaintext http:// endpoints while allowing https:// and local loopback', () => {
    expect(validateByokEndpoint('https://api.openai.com/v1/chat/completions').ok).toBe(true);
    expect(validateByokEndpoint('http://localhost:11434/v1/chat/completions').ok).toBe(true);
    expect(validateByokEndpoint('http://127.0.0.1:8080/v1/chat/completions').ok).toBe(true);
    expect(validateByokEndpoint('http://[::1]:11434/v1/chat/completions').ok).toBe(true);
    expect(validateByokEndpoint('http://api.example.com/v1/chat/completions').ok).toBe(false);
    expect(validateByokEndpoint('file:///etc/passwd').ok).toBe(false);
    expect(validateByokEndpoint('javascript:alert(1)').ok).toBe(false);
  });

  it('never leaks BYOK API Key into exportBundle JSON', async () => {
    const secretKey = 'sk-secret-never-export-9876543210';
    saveByokConfig({
      endpoint: 'https://api.openai.com/v1/chat/completions',
      apiKey: secretKey,
      model: 'gpt-4o-mini',
    });
    expect(globalThis.localStorage.getItem(BYOK_LOCAL_STORAGE_KEY)).toContain(secretKey);

    const { storage } = createFakeStorage();
    const bundle = await storage.exportBundle('desktop');
    const serialized = JSON.stringify(bundle);
    expect(serialized).not.toContain(secretKey);
    expect(serialized).not.toContain(BYOK_LOCAL_STORAGE_KEY);
  });

  it('filters hallucinated categories and only writes manual assignments on explicit adopt', async () => {
    const { storage, assignments } = createFakeStorage();
    const mockFetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        choices: [
          {
            message: {
              content: JSON.stringify({
                items: [
                  { mid: 101, category: '编程', confidence: 0.92, reason: '视频涉及 Rust' },
                  { mid: 102, category: '不存在的幻觉分类', confidence: 0.99, reason: '幻觉' },
                ],
              }),
            },
          },
        ],
      }),
    })) as unknown as typeof fetch;

    const assist = useSemanticAssist(storage, () => {}, mockFetch);
    assist.cfg.endpoint = 'http://localhost:11434/v1/chat/completions';
    assist.cfg.apiKey = 'sk-local-test';
    assist.cfg.model = 'qwen2.5';

    const cats: CategoryDef[] = [{ name: '编程', keywords: ['代码'] }];
    const results: ClassifyResult[] = [
      { mid: 101, uname: 'UP101', face: '', primary: '未分类', secondary: [], status: 'ok', scores: [], reason: '' },
      { mid: 102, uname: 'UP102', face: '', primary: '未分类', secondary: [], status: 'ok', scores: [], reason: '' },
    ];

    const list = await assist.requestSuggestions(results, cats);
    // 幻觉分类被自动过滤，仅保留合法分类建议，且尚未自动写入手动归属
    expect(list).toHaveLength(1);
    expect(list[0]?.mid).toBe(101);
    expect(list[0]?.category).toBe('编程');
    expect(assignments['101']).toBeUndefined();

    // 经人工点选采纳后写入本地手动归属
    await assist.adoptOne(101, (mid, cat) => storage.setAssignments(mid, [cat]));
    expect(assignments['101']).toEqual(['编程']);
    expect(assist.suggestions.value).toHaveLength(0);
  });

  it('prevents concurrent requestSuggestions re-entry and prunes stale suggestions on category/result change', async () => {
    const { storage } = createFakeStorage();
    let fetchCalls = 0;
    const mockFetch = vi.fn(async () => {
      fetchCalls += 1;
      await new Promise((r) => setTimeout(r, 30));
      return {
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  items: [
                    { mid: 201, category: '编程', confidence: 0.9, reason: 'r1' },
                    { mid: 202, category: '数码', confidence: 0.85, reason: 'r2' },
                  ],
                }),
              },
            },
          ],
        }),
      };
    }) as unknown as typeof fetch;

    const assist = useSemanticAssist(storage, () => {}, mockFetch);
    assist.cfg.endpoint = 'http://[::1]:11434/v1/chat/completions';
    assist.cfg.apiKey = 'sk-local';
    assist.cfg.model = 'qwen2.5';

    const cats: CategoryDef[] = [
      { name: '编程', keywords: ['代码'] },
      { name: '数码', keywords: ['硬件'] },
    ];
    const results: ClassifyResult[] = [
      { mid: 201, uname: 'U201', face: '', primary: '未分类', secondary: [], status: 'ok', scores: [], reason: '' },
      { mid: 202, uname: 'U202', face: '', primary: '未分类', secondary: [], status: 'ok', scores: [], reason: '' },
    ];

    const [r1, r2] = await Promise.all([
      assist.requestSuggestions(results, cats),
      assist.requestSuggestions(results, cats),
    ]);
    expect(fetchCalls).toBe(1);
    expect(r1).toHaveLength(2);
    expect(r2).toHaveLength(0);

    // 删除「数码」分类并将 201 标记为手动归属后，两条过期建议自动清空
    const nextCats: CategoryDef[] = [{ name: '编程', keywords: ['代码'] }];
    const nextResults: ClassifyResult[] = [
      { mid: 201, uname: 'U201', face: '', primary: '编程', secondary: [], manual: true, status: 'ok', scores: [], reason: '' },
      { mid: 202, uname: 'U202', face: '', primary: '未分类', secondary: [], status: 'ok', scores: [], reason: '' },
    ];
    assist.pruneSuggestions(nextResults, nextCats);
    expect(assist.suggestions.value).toHaveLength(0);
  });
});
