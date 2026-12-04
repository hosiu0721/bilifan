import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import StepInspectPanel from '../src/components/StepInspectPanel.vue';
import TopStatusBar from '../src/components/TopStatusBar.vue';
import StepCategoryPanel from '../src/components/StepCategoryPanel.vue';
import CategoryVisualBoard from '../src/components/CategoryVisualBoard.vue';
import { LEGACY_BADGE_SEEN_KEY, useAppSettings } from '../src/composables/useAppSettings.js';
import { getDisplayKeywords } from '../src/composables/categoryBoardOps.js';
import { useClassifier } from '../src/composables/useClassifier.js';
import { createM82MockHost, createMemoryLocalStorage, makeUp, makeVideo, renderComp } from './m8-2-harness.js';

describe('M8-4實測修复 (#1 零数量筛选隐藏, #3 设置红点消隐, #2 可视化拖拽分类画板)', () => {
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

  it('#1: hides zero-count inspect filter tabs & missing-fans button, and falls back to all when active filter drops to 0', async () => {
    const onUpdateFilter = vi.fn();
    const html = await renderComp(StepInspectPanel, {
      config: {
        scope: 'auto',
        mode: 'standard',
        speed: 'normal',
        recentN: 5,
        hotN: 5,
        limit: 0,
        ttlHours: 0,
        withInfo: true,
        withTname: false,
      },
      ups: [makeUp(1, '有视频UP', { videos: [makeVideo('BV1', '标题', ['游戏'])], fans: 500 })],
      filteredUps: [],
      filter: 'fail',
      searchQuery: '',
      counts: { all: 1, videos: 1, noUpload: 0, fail: 0, pending: 0, noFans: 0, special: 0 },
      running: false,
      fansRunning: false,
      searchingRemote: false,
      otherBusy: false,
      channelOk: true,
      activeMid: null,
      progress: { done: 0, total: 0, ok: 0, fail: 0, phase: '就绪' },
      estimatedRequests: 0,
      'onUpdate:filter': onUpdateFilter,
    });

    expect(html).toContain('全部');
    expect(html).toContain('已有视频');
    expect(html).not.toContain('确认无投稿');
    expect(html).not.toContain('抓取失败');
    expect(html).not.toContain('从未抓过');
    expect(html).not.toContain('缺粉丝数');
    expect(html).not.toContain('特别关注');
    expect(html).not.toContain('一键补缺失粉丝数');
    expect(onUpdateFilter).toHaveBeenCalledWith('all');
  });

  it('#3: shows legacy dot badge only when legacyFound && !seen && ups===0, and persists dismissal after opening settings', async () => {
    const { host } = createM82MockHost();
    let legacyFound = true;
    let upsCount = 0;

    const settings1 = useAppSettings({
      host,
      notify: vi.fn(),
      isBusy: () => false,
      onReloadWorkspace: async () => {},
      onChannelUpdated: async () => true,
      onSessionClearedToGuest: () => {},
      getLegacyFound: () => legacyFound,
      getUpsCount: () => upsCount,
    });

    // 空库且有旧版数据时点亮红点
    expect(settings1.showSettingsBadge.value).toBe(true);
    const badgeHtml = await renderComp(TopStatusBar, {
      account: null,
      channelOk: false,
      channelText: '未登录 B 站',
      hostKind: 'desktop',
      version: '2.0.0',
      showSettingsBadge: settings1.showSettingsBadge.value,
    });
    expect(badgeHtml).toContain('bf-dot-badge');

    // 打开一次设置后红点立即消失并写入 localStorage
    await settings1.openSettings();
    expect(settings1.showSettingsBadge.value).toBe(false);
    expect(globalThis.localStorage.getItem(LEGACY_BADGE_SEEN_KEY)).toBe('1');

    // 重建新实例（模拟重启）依然保持消隐
    const settings2 = useAppSettings({
      host,
      notify: vi.fn(),
      isBusy: () => false,
      onReloadWorkspace: async () => {},
      onChannelUpdated: async () => true,
      onSessionClearedToGuest: () => {},
      getLegacyFound: () => legacyFound,
      getUpsCount: () => upsCount,
    });
    expect(settings2.showSettingsBadge.value).toBe(false);

    const hiddenHtml = await renderComp(TopStatusBar, {
      account: null,
      channelOk: false,
      channelText: '未登录 B 站',
      hostKind: 'desktop',
      version: '2.0.0',
      showSettingsBadge: settings2.showSettingsBadge.value,
    });
    expect(hiddenHtml).not.toContain('bf-dot-badge');

    // 即使未曾打开设置，只要当前库已有 UP 数据（upsCount > 0），也不显示红点
    globalThis.localStorage.removeItem(LEGACY_BADGE_SEEN_KEY);
    upsCount = 10;
    const settings3 = useAppSettings({
      host,
      notify: vi.fn(),
      isBusy: () => false,
      onReloadWorkspace: async () => {},
      onChannelUpdated: async () => true,
      onSessionClearedToGuest: () => {},
      getLegacyFound: () => legacyFound,
      getUpsCount: () => upsCount,
    });
    expect(settings3.showSettingsBadge.value).toBe(false);
  });

  it('#2: renders visual drag board by default (hiding textarea until toggled), supports merge/swap/move/split/rename with assignment migration and undo', async () => {
    // 1) 同名占位词过滤：裸写「美食」不渲染多余子 Tag
    expect(getDisplayKeywords({ name: '美食', keywords: ['美食'] })).toEqual([]);
    expect(getDisplayKeywords({ name: '美食', keywords: ['美食', '探店'] })).toEqual(['美食', '探店']);

    const { host, getAssignmentsState } = createM82MockHost({
      categories: [
        { name: '动画', keywords: ['番剧'] },
        { name: '二次元', keywords: ['鬼畜', '漫展'] },
        { name: '美食', keywords: ['美食'] },
        { name: '生活', keywords: ['vlog', '探店'] },
      ],
      assignments: {
        '101': ['二次元'],
        '102': ['动画', '二次元'],
        '103': ['美食'],
      },
    });

    const classifier = useClassifier(host, vi.fn());
    await classifier.loadSaved();

    // 默认渲染可视化卡片面板，不平铺 textarea；含「文本批量编辑模式」按钮
    const defaultCatHtml = await renderComp(StepCategoryPanel, {
      catText: classifier.catText.value,
      parsedCategories: classifier.parsedCategories.value,
      overLenNames: [],
      threshold: 0.3,
      multi: true,
      candidates: [],
      selectedGroups: [],
      keepBase: true,
      staleNotice: classifier.staleNotice.value,
      hasUps: true,
      board: classifier.board,
    });
    expect(defaultCatHtml).toContain('可视化分类卡片');
    expect(defaultCatHtml).toContain('文本批量编辑模式');
    expect(defaultCatHtml).not.toContain('<textarea class="bf-textarea"');

    // 切换展开文本批量编辑模式时展示 <textarea class="bf-textarea"> 且保持双向同步
    const textOpenHtml = await renderComp(StepCategoryPanel, {
      catText: classifier.catText.value,
      parsedCategories: classifier.parsedCategories.value,
      overLenNames: [],
      threshold: 0.3,
      multi: true,
      candidates: [],
      selectedGroups: [],
      keepBase: true,
      staleNotice: classifier.staleNotice.value,
      hasUps: true,
      initialTextEditMode: true,
      board: classifier.board,
    });
    expect(textOpenHtml).toContain('<textarea class="bf-textarea"');
    expect(textOpenHtml).toContain('收起文本编辑');

    // 2) 整类拖合并：「二次元」合并入「动画」，自动迁移 101/102 手动归属且零 staleNotice
    expect(await classifier.board.mergeCategoriesDrag('二次元', '动画')).toBe(true);
    expect(classifier.parsedCategories.value.map((c) => c.name)).toEqual(['动画', '美食', '生活']);
    expect(classifier.parsedCategories.value[0]?.keywords).toEqual(['动画', '番剧', '二次元', '鬼畜', '漫展']);
    expect(getAssignmentsState()['101']).toEqual(['动画']);
    expect(getAssignmentsState()['102']).toEqual(['动画']);
    expect(classifier.staleNotice.value.count).toBe(0);
    expect(classifier.board.lastMergeInfo.value).toEqual({ sourceName: '二次元', targetName: '动画' });

    // 3) 互换主分类名：改用「二次元」作主分类名，同步迁移手动归属
    expect(await classifier.board.swapMergedPrimary()).toBe(true);
    expect(classifier.parsedCategories.value.map((c) => c.name)).toEqual(['二次元', '美食', '生活']);
    expect(classifier.parsedCategories.value[0]?.keywords).toContain('动画');
    expect(getAssignmentsState()['101']).toEqual(['二次元']);
    expect(getAssignmentsState()['102']).toEqual(['二次元']);
    expect(classifier.staleNotice.value.count).toBe(0);

    // 4) 跨类移词：将「生活」的「探店」移入「美食」
    expect(await classifier.board.moveKeyword('生活', '探店', '美食')).toBe(true);
    expect(classifier.parsedCategories.value.find((c) => c.name === '美食')?.keywords).toEqual(['探店']);
    expect(classifier.parsedCategories.value.find((c) => c.name === '生活')?.keywords).toEqual(['vlog']);

    // 5) 拆词建新类：将「二次元」的「鬼畜」拖出拆分为新分类「鬼畜」
    expect(await classifier.board.splitKeyword('二次元', '鬼畜')).toBe('鬼畜');
    expect(classifier.parsedCategories.value.map((c) => c.name)).toEqual(['二次元', '美食', '生活', '鬼畜']);
    expect(classifier.parsedCategories.value[0]?.keywords).not.toContain('鬼畜');

    // 6) 原地改名：将「美食」改名为「吃货」，手动归属 103 同步迁移且零 staleNotice
    expect(await classifier.board.renameCategory('美食', '吃货')).toBe(true);
    expect(classifier.parsedCategories.value.map((c) => c.name)).toEqual(['二次元', '吃货', '生活', '鬼畜']);
    expect(getAssignmentsState()['103']).toEqual(['吃货']);
    expect(classifier.staleNotice.value.count).toBe(0);

    // 7) 一步撤销还原：撤销改名「美食」→「吃货」，分类名与 103 手动归属一并恢复
    expect(await classifier.board.undo()).toBe(true);
    expect(classifier.parsedCategories.value.map((c) => c.name)).toEqual(['二次元', '美食', '生活', '鬼畜']);
    expect(getAssignmentsState()['103']).toEqual(['美食']);

    // CategoryVisualBoard SSR 断言（含改用按钮、撤销、新建卡、删除 aria-label）
    const boardHtml = await renderComp(CategoryVisualBoard, {
      categories: classifier.parsedCategories.value,
      board: classifier.board,
    });
    expect(boardHtml).toContain('↶ 撤销');
    expect(boardHtml).toContain('+ 拖入 Tag 独立建类 / 点击新建分类');
    expect(boardHtml).toContain('aria-label="删除分类 二次元"');
  });
});
