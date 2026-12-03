import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import StepCrawlPanel from '../src/components/StepCrawlPanel.vue';
import StepCategoryPanel from '../src/components/StepCategoryPanel.vue';
import CandidateMergeBox from '../src/components/CandidateMergeBox.vue';
import CategoryChipManager from '../src/components/CategoryChipManager.vue';
import { useCrawler } from '../src/composables/useCrawler.js';
import { useClassifier } from '../src/composables/useClassifier.js';
import { CRAWL_RESUME_PREFIX } from '../src/composables/crawlBatchResume.js';
import { createM82MockHost, createMemoryLocalStorage, makeUp, makeVideo, renderComp } from './m8-2-harness.js';

describe('M8-2 features (D33-D36 & D30 cross-account category copy)', () => {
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

  it('D33: persists remaining crawl batch after ok+fail+stop, resumes strictly remaining mids without re-capping limit, and clears on completion', async () => {
    const crawledOrder: number[] = [];
    let crawlerRef: ReturnType<typeof useCrawler> | null = null;
    const { host } = createM82MockHost({
      activeScope: 1001,
      ups: [101, 102, 103, 104, 105].map((mid) => makeUp(mid, `UP-${mid}`)),
      channel: {
        upVideos: async (o) => {
          crawledOrder.push(o.mid);
          if (o.mid === 102) {
            crawlerRef?.stopCrawl();
            throw new Error('模拟网络超时');
          }
          return {
            mid: o.mid,
            videos: [makeVideo(`BV${o.mid}`, '测试视频', ['单机'])],
            errors: [],
            elapsed: 1,
          };
        },
      },
    });

    const crawler = useCrawler(host, vi.fn());
    crawlerRef = crawler;
    crawler.config.speed = 'fast';
    crawler.config.limit = 3;
    await crawler.refreshLocal();

    await crawler.startCrawl();
    expect(crawledOrder).toEqual([101, 102]);
    expect(crawler.resumeCount.value).toBe(1);
    expect(crawler.resumeBatch.value?.remainingMids).toEqual([103]);
    expect(globalThis.localStorage.getItem(`${CRAWL_RESUME_PREFIX}1001`)).toContain('103');

    crawler.config.limit = 5;
    crawler.config.scope = 'all';
    await crawler.resumeCrawl();
    expect(crawledOrder).toEqual([101, 102, 103]);
    expect(crawler.resumeCount.value).toBe(0);
    expect(globalThis.localStorage.getItem(`${CRAWL_RESUME_PREFIX}1001`)).toBeNull();

    const panelHtml = await renderComp(StepCrawlPanel, {
      config: crawler.config,
      stats: crawler.stats.value,
      planSummary: '可抓取',
      running: false,
      syncing: false,
      tidsRunning: false,
      darkOverlay: false,
      supportsKeepAwake: false,
      progress: crawler.progress,
      tidsProgress: crawler.tidsProgress,
      logs: [],
      resumeCount: 2,
    });
    expect(panelHtml).toContain('继续上次抓取（剩余 2 人）');
    expect(panelHtml).toContain('放弃续抓');
    expect(panelHtml).toContain('重新开始抓取');
  });

  it('D34: extracts candidates strictly from scoped target UPs and adapts minCoverage < 10 to 1', async () => {
    const { host } = createM82MockHost({
      ups: [
        makeUp(1, '机核', {
          origTag: 10,
          videos: [makeVideo('BV1', '黑神话实况', ['单机神作', '主机游戏'])],
        }),
        makeUp(2, '编程猫', {
          origTag: 20,
          videos: [makeVideo('BV2', 'TypeScript 教程', ['前端开发', '架构设计'])],
        }),
      ],
    });

    const classifier = useClassifier(host, vi.fn());
    classifier.classifyScope.value = 'selected';
    await classifier.analyzeCandidates(1, { selectedMids: new Set([1]) });
    const selectedTags = classifier.candidates.value.map((c) => c.tag);
    expect(selectedTags.some((t) => /单机|主机|游戏/.test(t))).toBe(true);
    expect(selectedTags.some((t) => /前端|架构/.test(t))).toBe(false);

    classifier.classifyScope.value = 'orig-group';
    classifier.scopeOrigTag.value = 20;
    await classifier.analyzeCandidates(1);
    const groupTags = classifier.candidates.value.map((c) => c.tag);
    expect(groupTags).toContain('架构设计');
    expect(groupTags.some((t) => /游戏|单机|主机/.test(t))).toBe(false);

    const smallHtml = await renderComp(StepCategoryPanel, {
      catText: '',
      parsedCategories: [],
      overLenNames: [],
      threshold: 0.3,
      multi: true,
      classifyScope: 'selected',
      scopeTargetStats: { total: 3, withVideos: 3 },
      candidates: [],
      selectedGroups: [],
      keepBase: true,
      staleNotice: { count: 0, names: [] },
      hasUps: true,
      initialTab: 'auto',
    });
    expect(smallHtml.indexOf('分类应用范围')).toBeLessThan(smallHtml.indexOf('role="tablist"'));
    expect(smallHtml).toContain('目标 3 个 UP（3 人有视频）');
    expect(smallHtml).toContain('value="1"');

    const largeHtml = await renderComp(StepCategoryPanel, {
      catText: '',
      parsedCategories: [],
      overLenNames: [],
      threshold: 0.3,
      multi: true,
      classifyScope: 'all',
      scopeTargetStats: { total: 15, withVideos: 12 },
      candidates: [],
      selectedGroups: [],
      keepBase: true,
      staleNotice: { count: 0, names: [] },
      hasUps: true,
      initialTab: 'auto',
    });
    expect(largeHtml).toContain('value="2"');
  });

  it('D35: supports candidate multi-merge and existing category chip merge with automatic assignment migration and zero stale notice', async () => {
    const { host, getAssignmentsState } = createM82MockHost({
      ups: [
        makeUp(101, 'UP101', { videos: [makeVideo('BV101', '吃鸡实况', ['吃鸡'])] }),
        makeUp(102, 'UP102', { videos: [makeVideo('BV102', '枪战剪辑', ['枪战'])] }),
      ],
      categories: [
        { name: 'FPS', keywords: ['第一人称'] },
        { name: '射击游戏', keywords: ['吃鸡', '枪战'] },
        { name: '音乐', keywords: ['翻唱'] },
      ],
      assignments: {
        '101': ['射击游戏'],
        '102': ['FPS', '射击游戏'],
        '103': ['音乐'],
      },
    });

    const classifier = useClassifier(host, vi.fn());
    await classifier.loadSaved();

    classifier.candidates.value = [
      {
        tag: '单机',
        kind: 'single',
        upCount: 3,
        videoCount: 5,
        heat: 10,
        score: 20,
        subTags: [{ tag: 'RPG', count: 2, heat: 4 }],
        samples: [],
      },
      {
        tag: '实况',
        kind: 'single',
        upCount: 2,
        videoCount: 4,
        heat: 8,
        score: 15,
        subTags: [{ tag: '攻略', count: 2, heat: 3 }, { tag: 'RPG', count: 1, heat: 1 }],
        samples: [],
      },
    ];
    classifier.selectedGroups.value = ['单机', '实况'];
    expect(await classifier.mergeSelectedCandidates('剧情游戏')).toBe(true);
    const mergedStory = classifier.parsedCategories.value.find((c) => c.name === '剧情游戏');
    expect(mergedStory?.keywords).toEqual(['剧情游戏', '单机', 'RPG', '实况', '攻略']);
    expect(classifier.selectedGroups.value).toEqual([]);

    expect(await classifier.mergeExistingCategories(['FPS', '射击游戏'], 'FPS')).toBe(true);
    expect(classifier.parsedCategories.value.map((c) => c.name)).toEqual(['FPS', '音乐', '剧情游戏']);
    expect(classifier.parsedCategories.value[0]?.keywords).toEqual(['FPS', '第一人称', '射击游戏', '吃鸡', '枪战']);
    expect(getAssignmentsState()['101']).toEqual(['FPS']);
    expect(getAssignmentsState()['102']).toEqual(['FPS']);
    expect(getAssignmentsState()['103']).toEqual(['音乐']);
    expect(classifier.staleNotice.value.count).toBe(0);

    const mergeBoxHtml = await renderComp(CandidateMergeBox, {
      selectedGroups: ['单机', '实况'],
      existingCategories: [{ name: '游戏', keywords: ['游戏'] }],
    });
    expect(mergeBoxHtml).toContain('合并所选为同一分类');
    const chipMgrHtml = await renderComp(CategoryChipManager, {
      categories: classifier.parsedCategories.value,
    });
    expect(chipMgrHtml).toContain('合并同类分类');
    expect(chipMgrHtml).toContain('清空全部分类');
    expect(chipMgrHtml).toContain('aria-label="删除分类 FPS"');

    // D1 回归：大小写改名合并（FPS + 剧情游戏 -> fps）时原有 'FPS' 手动归属必须迁移为 ['fps'] 且零告警
    expect(await classifier.mergeExistingCategories(['FPS', '剧情游戏'], 'fps')).toBe(true);
    expect(classifier.parsedCategories.value.map((c) => c.name)).toEqual(['fps', '音乐']);
    expect(getAssignmentsState()['101']).toEqual(['fps']);
    expect(getAssignmentsState()['102']).toEqual(['fps']);
    expect(getAssignmentsState()['103']).toEqual(['音乐']);
    expect(classifier.staleNotice.value.count).toBe(0);
  });

  it('D36 + D30: supports chip single delete, two-mode clear all (including explicit 未分类), and copying categories from other local accounts', async () => {
    const { host, getAssignmentsState } = createM82MockHost({
      ups: [
        makeUp(101, 'UP101', { videos: [makeVideo('BV1', '游戏集锦', ['单机'])] }),
        makeUp(102, 'UP102', { videos: [makeVideo('BV2', '吉他翻唱', ['翻唱'])] }),
      ],
      categories: [
        { name: '游戏', keywords: ['单机'] },
        { name: '音乐', keywords: ['翻唱'] },
      ],
      assignments: {
        '101': ['游戏'],
        '102': ['未分类'],
      },
      otherAccounts: [{ mid: 2002, uname: '备用号B', face: '', upCount: 8, updatedAt: 2000 }],
      otherAccountCategories: {
        2002: [
          { name: '科技', keywords: ['装机', '评测'] },
          { name: '音乐', keywords: ['吉他', '翻唱'] },
        ],
      },
    });

    const classifier = useClassifier(host, vi.fn());
    await classifier.loadSaved();
    await classifier.runClassify();
    expect(classifier.results.value).toHaveLength(2);

    expect(await classifier.importFromAccountCategories(2002, 'merge')).toBe(true);
    expect(classifier.parsedCategories.value.map((c) => c.name)).toEqual(['游戏', '音乐', '科技']);
    expect(classifier.parsedCategories.value.find((c) => c.name === '音乐')?.keywords).toEqual(['翻唱', '吉他']);

    await classifier.deleteCategory('科技');
    expect(classifier.parsedCategories.value.map((c) => c.name)).toEqual(['游戏', '音乐']);

    await classifier.clearAllCategories(false);
    expect(classifier.parsedCategories.value).toEqual([]);
    expect(getAssignmentsState()['101']).toEqual(['游戏']);
    expect(getAssignmentsState()['102']).toEqual(['未分类']);
    expect(classifier.staleNotice.value.count).toBe(1);

    expect(await classifier.importFromAccountCategories(2002, 'replace')).toBe(true);
    expect(classifier.parsedCategories.value.map((c) => c.name)).toEqual(['科技', '音乐']);
    await classifier.runClassify();

    await classifier.clearAllCategories(true);
    expect(classifier.parsedCategories.value).toEqual([]);
    expect(getAssignmentsState()).toEqual({});
    expect(classifier.assignments.value).toEqual({});
    expect(classifier.results.value).toEqual([]);
    expect(classifier.groups.value).toEqual([]);
    expect(classifier.staleNotice.value.count).toBe(0);

    const panelHtml = await renderComp(StepCategoryPanel, {
      catText: '',
      parsedCategories: [],
      overLenNames: [],
      threshold: 0.3,
      multi: true,
      otherAccounts: [{ mid: 2002, uname: '备用号B', face: '', upCount: 8, updatedAt: 2000 }],
      candidates: [],
      selectedGroups: [],
      keepBase: true,
      staleNotice: { count: 0, names: [] },
      hasUps: true,
    });
    expect(panelHtml).toContain('从本机其他账号复制分类标准');
    expect(panelHtml).toContain('备用号B');
  });
});
