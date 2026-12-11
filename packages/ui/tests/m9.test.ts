import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nextTick } from 'vue';
import type { ClassifyGroup, ClassifyResult } from '@bilifan/host-contract';
import ClearCategoriesModal from '../src/components/ClearCategoriesModal.vue';
import CategoryVisualBoard from '../src/components/CategoryVisualBoard.vue';
import CategoryChipManager from '../src/components/CategoryChipManager.vue';
import StepCategoryPanel from '../src/components/StepCategoryPanel.vue';
import StepResultPanel from '../src/components/StepResultPanel.vue';
import WebAiJsonBox from '../src/components/WebAiJsonBox.vue';
import {
  DEFAULT_UI_PREFERENCES,
  readUiPreferences,
  UI_PREFS_KEY,
  updateUiPreferences,
} from '../src/composables/uiPreferences.js';
import { useCrawler } from '../src/composables/useCrawler.js';
import { useClassifier } from '../src/composables/useClassifier.js';
import { createM82MockHost, createMemoryLocalStorage, renderComp } from './m8-2-harness.js';

function makeClassifyResult(
  mid: number,
  uname: string,
  opts: { primary?: string; gone?: boolean; conf?: number } = {}
): ClassifyResult {
  const primary = opts.primary ?? '未分类';
  return {
    mid,
    uname,
    face: '',
    fans: 100,
    gone: Boolean(opts.gone),
    primary,
    secondary: [],
    status: primary === '未分类' ? 'unclassified' : 'ok',
    categories: primary === '未分类' ? [] : [primary],
    scores: [
      {
        name: primary,
        raw: 1,
        share: 1,
        conf: opts.conf ?? 0.8,
        matchedTags: [],
        matchedVideos: [],
      },
    ],
    reason: '',
    manual: false,
    algoCategories: [],
    latestAt: 1000,
  };
}

describe('M9 fixes (D41 WebAiJsonBox all scope, D42 ClearCategoriesModal, D43 UI preferences)', () => {
  const prevStorage = globalThis.localStorage;

  beforeEach(() => {
    (globalThis as unknown as { localStorage: Storage }).localStorage = createMemoryLocalStorage();
  });

  afterEach(() => {
    if (prevStorage === undefined) {
      delete (globalThis as unknown as { localStorage?: Storage }).localStorage;
    } else {
      (globalThis as unknown as { localStorage: Storage }).localStorage = prevStorage;
    }
  });

  it('D41: WebAiJsonBox defaults to unclassified, supports all (excluding gone), and falls back selected on boot', async () => {
    const { host } = createM82MockHost();
    const results: ClassifyResult[] = [
      makeClassifyResult(1, '已分类UP', { primary: '游戏' }),
      makeClassifyResult(2, '未分类UP', { primary: '未分类' }),
      makeClassifyResult(3, '已注销UP', { primary: '已注销', gone: true }),
    ];
    const categories = [{ name: '游戏', keywords: ['单机'] }];

    // 首次默认：unclassified -> 仅 1 人待处理
    const defaultHtml = await renderComp(
      WebAiJsonBox,
      {
        results,
        filtered: results,
        categories,
        notify: vi.fn(),
      },
      host
    );
    expect(defaultHtml).toContain('1 人待处理');

    // 持久化 exportScope = 'all' 后重启恢复，范围排除 gone=true（共 2 人）
    updateUiPreferences({ exportScope: 'all', shardSize: 60 });
    const allHtml = await renderComp(
      WebAiJsonBox,
      {
        results,
        filtered: [results[0]!],
        categories,
        notify: vi.fn(),
      },
      host
    );
    expect(allHtml).toContain('2 人待处理');

    // 若上次保存为临时性 selected，启动时回退为 unclassified（1 人）
    updateUiPreferences({ exportScope: 'selected' });
    const fallbackHtml = await renderComp(
      WebAiJsonBox,
      {
        results,
        filtered: results,
        categories,
        selectedMids: new Set([1, 2, 3]),
        notify: vi.fn(),
      },
      host
    );
    expect(fallbackHtml).toContain('1 人待处理');
  });

  it('D42: renders centered ClearCategoriesModal and removes inline bottom confirm bars from board & chip manager', async () => {
    const closedHtml = await renderComp(ClearCategoriesModal, {
      open: false,
      categoryCount: 3,
    });
    expect(closedHtml.trim()).toBe('<!---->');

    const openHtml = await renderComp(ClearCategoriesModal, {
      open: true,
      categoryCount: 3,
    });
    expect(openHtml).toContain('class="bf-modal"');
    expect(openHtml).toContain('role="dialog"');
    expect(openHtml).toContain('aria-modal="true"');
    expect(openHtml).toContain('确认清空全部分类标准吗？');
    expect(openHtml).toContain('同时清空本地手动修改过的分类归属与当前分类结果');
    expect(openHtml).toContain('确认清空');

    const cats = [{ name: '游戏', keywords: ['单机'] }];
    const boardHtml = await renderComp(CategoryVisualBoard, { categories: cats });
    expect(boardHtml).toContain('清空全部分类');
    expect(boardHtml).not.toContain('bf-clear-confirm');

    const chipHtml = await renderComp(CategoryChipManager, { categories: cats });
    expect(chipHtml).toContain('清空全部分类');
    expect(chipHtml).not.toContain('bf-clear-confirm');
  });

  it('D43: validates/clamps uiPreferences, falls back temporary scopes, and handles storage errors safely', () => {
    expect(readUiPreferences()).toEqual(DEFAULT_UI_PREFERENCES);

    // 脏数据与越界值应安全校验回退/截断
    globalThis.localStorage.setItem(
      UI_PREFS_KEY,
      JSON.stringify({
        mode: 'invalid-mode',
        scope: 'bad-scope',
        speed: 'hyper',
        recentN: 999,
        hotN: -5,
        ttlHours: 12,
        withInfo: 'yes',
        withTname: true,
        threshold: 2.5,
        multi: false,
        classifyScope: 'orig-group',
        keepBase: false,
        textEditMode: true,
        goneMode: 'invalid',
        sortBy: 'unknown',
        desc: false,
        exportScope: 'selected',
        shardSize: 10,
        limit: 123,
      })
    );

    const sanitized = readUiPreferences();
    expect(sanitized).toEqual({
      mode: 'standard',
      scope: 'auto',
      speed: 'normal',
      recentN: 20,
      hotN: 1,
      ttlHours: 0,
      withInfo: true,
      withTname: true,
      threshold: 0.9,
      multi: false,
      classifyScope: 'all',
      keepBase: false,
      textEditMode: true,
      goneMode: 'group',
      sortBy: 'conf',
      desc: false,
      exportScope: 'unclassified',
      shardSize: 40,
    });
    expect((sanitized as unknown as Record<string, unknown>).limit).toBeUndefined();

    // 损坏 JSON 回退默认值
    globalThis.localStorage.setItem(UI_PREFS_KEY, '{broken-json');
    expect(readUiPreferences()).toEqual(DEFAULT_UI_PREFERENCES);

    // localStorage 异常时不抛出
    (globalThis as unknown as { localStorage: Storage }).localStorage = {
      getItem: () => {
        throw new Error('denied');
      },
      setItem: () => {
        throw new Error('quota');
      },
      removeItem: () => undefined,
      clear: () => undefined,
      key: () => null,
      length: 0,
    };
    expect(() => updateUiPreferences({ mode: 'full' })).not.toThrow();
    expect(readUiPreferences()).toEqual(DEFAULT_UI_PREFERENCES);
  });

  it('D43: useCrawler and useClassifier restore persisted preferences while keeping limit=0', async () => {
    globalThis.localStorage.setItem(
      UI_PREFS_KEY,
      JSON.stringify({
        mode: 'full',
        scope: 'new',
        speed: 'safe',
        recentN: 8,
        hotN: 10,
        ttlHours: 24,
        withInfo: false,
        withTname: true,
        limit: 50, // 即使被人工注入也绝不恢复
        threshold: 0.65,
        multi: false,
        classifyScope: 'unclassified',
        keepBase: false,
        goneMode: 'last',
      })
    );

    const { host } = createM82MockHost();
    const crawler = useCrawler(host, vi.fn());
    expect(crawler.config.mode).toBe('full');
    expect(crawler.config.scope).toBe('new');
    expect(crawler.config.speed).toBe('safe');
    expect(crawler.config.recentN).toBe(8);
    expect(crawler.config.hotN).toBe(10);
    expect(crawler.config.ttlHours).toBe(24);
    expect(crawler.config.withInfo).toBe(false);
    expect(crawler.config.withTname).toBe(true);
    expect(crawler.config.limit).toBe(0);

    crawler.config.mode = 'lite';
    crawler.config.limit = 25;
    await nextTick();

    const storedAfterCrawl = JSON.parse(globalThis.localStorage.getItem(UI_PREFS_KEY) || '{}');
    expect(storedAfterCrawl.mode).toBe('lite');
    expect(storedAfterCrawl.limit).toBeUndefined();

    const classifier = useClassifier(host, vi.fn());
    expect(classifier.threshold.value).toBe(0.65);
    expect(classifier.multi.value).toBe(false);
    expect(classifier.classifyScope.value).toBe('unclassified');
    expect(classifier.keepBase.value).toBe(false);
    expect(classifier.goneMode.value).toBe('last');

    classifier.classifyScope.value = 'selected';
    classifier.threshold.value = 0.45;
    await nextTick();

    // 重新读取（模拟重启）：selected 应自动回退为 all，threshold 保持 0.45
    const rebootPrefs = readUiPreferences();
    expect(rebootPrefs.classifyScope).toBe('all');
    expect(rebootPrefs.threshold).toBe(0.45);
  });

  it('D43: StepCategoryPanel and StepResultPanel restore persisted textEditMode, sortBy, and desc', async () => {
    updateUiPreferences({ textEditMode: true, sortBy: 'fans', desc: false });

    const catHtml = await renderComp(StepCategoryPanel, {
      catText: '游戏: 单机',
      parsedCategories: [{ name: '游戏', keywords: ['单机'] }],
      overLenNames: [],
      threshold: 0.3,
      multi: true,
      candidates: [],
      selectedGroups: [],
      keepBase: true,
      staleNotice: { count: 0, names: [] },
      hasUps: true,
    });
    expect(catHtml).toContain('收起文本编辑');

    const { host } = createM82MockHost();
    const results: ClassifyResult[] = [
      makeClassifyResult(1, 'UP1', { primary: '游戏' }),
    ];
    const groups: ClassifyGroup[] = [{ name: '游戏', items: results }];
    const resHtml = await renderComp(
      StepResultPanel,
      {
        results,
        groups,
        categories: [{ name: '游戏', keywords: ['单机'] }],
        goneMode: 'group',
        notify: vi.fn(),
      },
      host
    );
    expect(resHtml).toContain('正序');
  });
});
