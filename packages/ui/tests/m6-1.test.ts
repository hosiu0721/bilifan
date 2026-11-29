import { createSSRApp, defineComponent, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { describe, expect, it, vi } from 'vitest';
import type {
  AccountInfo,
  CategoryDef,
  ChannelPort,
  GroupSnapshot,
  PlatformPort,
  StoragePort,
  UpSummary,
  VideoItem,
} from '@bilifan/host-contract';
import ModeExplainCard from '../src/components/ModeExplainCard.vue';
import SnapshotBackupBar from '../src/components/SnapshotBackupBar.vue';
import StepCrawlPanel from '../src/components/StepCrawlPanel.vue';
import StepInspectPanel from '../src/components/StepInspectPanel.vue';
import StepCategoryPanel from '../src/components/StepCategoryPanel.vue';
import StepResultPanel from '../src/components/StepResultPanel.vue';
import WritebackDrawer from '../src/components/WritebackDrawer.vue';
import { useClassifier } from '../src/composables/useClassifier.js';
import { useWriteback } from '../src/composables/useWriteback.js';
import { useGroupSnapshots } from '../src/composables/useGroupSnapshots.js';
import { HOST_KEY, type HostEnv } from '../src/context/host.js';

async function renderComp(comp: unknown, props: Record<string, unknown> = {}, provideHostEnv?: HostEnv): Promise<string> {
  const app = createSSRApp(defineComponent({ render: () => h(comp as Parameters<typeof h>[0], props) }));
  if (provideHostEnv) app.provide(HOST_KEY, provideHostEnv);
  return renderToString(app);
}

function createM6MockHost(opts: {
  ups?: Array<UpSummary & { videos: VideoItem[] }>;
  channel?: Partial<ChannelPort>;
} = {}) {
  const ups = opts.ups ?? [];
  let categories: CategoryDef[] = [];
  let assignments: Record<string, string[]> = {};
  let snapshots: GroupSnapshot[] = [];
  const setBusyState = vi.fn(async () => {});

  const storage: StoragePort = {
    getAccount: async (): Promise<AccountInfo | null> => ({ mid: 1, uname: 'tester', face: '' }),
    setAccount: async () => {},
    getFollowingsMeta: async () => ({ total: ups.length, pages: 1, ts: 1 }),
    syncFollowings: async () => {},
    upsertFollowings: async () => {},
    listUps: async () => ups.map(({ videos: _v, ...s }) => s),
    getVideos: async (mid) => ups.find((u) => u.mid === mid)?.videos ?? [],
    listUpsWithVideos: async () => ups,
    saveUpVideos: async () => {},
    saveUpTids: async () => {},
    saveUpFans: async () => {},
    failUp: async () => {},
    getCategories: async () => categories,
    setCategories: async (c) => {
      categories = c;
    },
    getAssignments: async () => assignments,
    setAssignments: async (mid, cats) => {
      if (cats.length) assignments[String(mid)] = cats;
      else delete assignments[String(mid)];
    },
    pruneAssignments: async () => ({ pruned: 0, staleNames: [] }),
    getUndoLog: async () => [],
    setUndoLog: async () => {},
    getGroupSnapshots: async () => [...snapshots],
    saveGroupSnapshot: async (snap) => {
      snapshots = [snap, ...snapshots].slice(0, 10);
    },
    exportBundle: async () => {
      throw new Error('unused');
    },
    importBundle: async () => ({
      addedUps: 0,
      updatedUps: 0,
      keptUps: 0,
      addedVideos: 0,
      addedAssignments: 0,
      updatedAssignments: 0,
      keptAssignments: 0,
    }),
    clearAll: async () => {
      snapshots = [];
    },
  };

  const channel: ChannelPort = {
    ping: async () => ({ ok: true, href: 'https://www.bilibili.com/' }),
    whoami: async () => ({ mid: 1, loggedIn: true }),
    self: async () => ({ isLogin: true, mid: 1, uname: 'tester', face: '', csrf: true, hasBuvid: true }),
    config: async () => ({ interval: 200, concurrency: 2 }),
    followings: async () => ({ me: { mid: 1, uname: 'tester', face: '' }, total: 0, list: [] }),
    upVideos: async (o) => ({ mid: o.mid, videos: [], errors: [], elapsed: 1 }),
    fillUp: async (p) => ({
      mid: p.up.mid,
      videos: [],
      errors: [],
      filled: { list: 0, tags: 0, tname: 0, info: false },
      tids: [],
      fans: null,
      elapsed: 1,
    }),
    upTids: async () => ({ tids: [], count: 0 }),
    upFans: async ({ mid }) => ({ mid, fans: 100 }),
    relationTagMembers: async () => ({ list: [] }),
    followingsSearch: async () => ({ total: 0, list: [] }),
    groups: async () => [{ tagid: 100, name: '游戏', count: 1 }],
    createGroup: async ({ name }) => ({ name, tagid: 200 }),
    setGroup: async ({ fids, tagid }) => ({ count: fids.length, tagid }),
    followUser: async ({ fid }) => ({ fid, status: 'followed' }),
    diag: async () => ({ steps: [], me: null }),
    ...(opts.channel ?? {}),
  };

  const platform: PlatformPort = {
    capabilities: { host: 'desktop', supportsTray: true, supportsKeepAwake: false, supportsLoginWindow: true },
    version: '2.0.0',
    openExternal: async () => {},
    saveFile: async () => ({}),
    openJsonFile: async () => ({ canceled: true }),
    setBusyState,
  };

  return { env: { storage, channel, platform } as HostEnv, setBusyState };
}

describe('M6-1 UI: D18/D21/D23 components & composables', () => {
  it('renders ModeExplainCard and removes redundant checkboxes in StepCrawlPanel (D18)', async () => {
    const modeHtml = await renderComp(ModeExplainCard, { mode: 'standard', speed: 'normal', plannedCount: 10 });
    expect(modeHtml).toContain('省流');
    expect(modeHtml).toContain('标准');
    expect(modeHtml).toContain('完整');
    expect(modeHtml).toContain('约 80 次请求');

    const crawlHtml = await renderComp(StepCrawlPanel, {
      config: { scope: 'auto', mode: 'standard', speed: 'normal', recentN: 5, hotN: 5, limit: 0, ttlHours: 0, withInfo: true, withTname: false },
      stats: { ups: 10, withVideos: 0, videos: 0, failed: 0, noUpload: 0, missingTids: 0 },
      plannedCount: 10,
      planSummary: '预计 10 个',
      running: false,
      syncing: false,
      tidsRunning: false,
      darkOverlay: false,
      supportsKeepAwake: false,
      progress: { done: 0, total: 0, ok: 0, filled: 0, fail: 0, skipped: 0, phase: '就绪' },
      tidsProgress: { done: 0, total: 0, ok: 0, fail: 0 },
      logs: [],
    });
    expect(crawlHtml).not.toContain('同时抓取粉丝数与发布时间');
    expect(crawlHtml).not.toContain('补齐视频二级分区');
    expect(crawlHtml).toContain('抓取强度说明');
  });

  it('supports partial classification scopes and preserves non-target results (D23)', async () => {
    const ups: Array<UpSummary & { videos: VideoItem[] }> = [
      {
        mid: 1,
        uname: '游戏UP',
        face: '',
        sign: '',
        origTag: 0,
        special: false,
        status: 'ok',
        videoCount: 1,
        taggedCount: 1,
        missingTname: false,
        hasPubdate: true,
        latestAt: 1,
        fetchedAt: 1,
        videos: [{ bvid: 'BV1', title: '单机游戏', play: 100, pubdate: 1, tname: '游戏', source: 'recent', tags: ['单机'] }],
      },
      {
        mid: 2,
        uname: '杂谈UP',
        face: '',
        sign: '',
        origTag: 50,
        special: false,
        status: 'ok',
        videoCount: 1,
        taggedCount: 1,
        missingTname: false,
        hasPubdate: true,
        latestAt: 1,
        fetchedAt: 1,
        videos: [{ bvid: 'BV2', title: '日常聊天', play: 100, pubdate: 1, tname: '生活', source: 'recent', tags: ['科技数码'] }],
      },
    ];
    const { env } = createM6MockHost({ ups });
    const cls = useClassifier(env, () => {});
    cls.catText.value = '游戏: 单机';
    await cls.runClassify();
    expect(cls.results.value.find((r) => r.mid === 1)?.primary).toBe('游戏');
    expect(cls.results.value.find((r) => r.mid === 2)?.primary).toBe('未分类');

    // 新增分类后仅重算「未分类」或「勾选 UP」：UP 1 保持不变，UP 2 更新为 科技
    cls.catText.value = '科技: 科技数码';
    cls.classifyScope.value = 'unclassified';
    await cls.runClassify();
    expect(cls.results.value.find((r) => r.mid === 1)?.primary).toBe('游戏');
    expect(cls.results.value.find((r) => r.mid === 2)?.primary).toBe('科技');

    // 按勾选局部重算
    cls.catText.value = '游戏: 单机\n生活: 日常';
    cls.classifyScope.value = 'selected';
    await cls.runClassify({ selectedMids: new Set([1]) });
    expect(cls.results.value.find((r) => r.mid === 1)?.primary).toBe('游戏');
    expect(cls.results.value.find((r) => r.mid === 2)?.primary).toBe('科技');

    // M6-1-4：unclassified 跳过有效人工归属，且目标为空时仍执行 checkStale 与 applyManualOverrides
    await env.storage.setAssignments(2, ['游戏']);
    cls.catText.value = '游戏: 单机\n科技: 科技数码';
    cls.classifyScope.value = 'all';
    await cls.runClassify();
    // 人工将 2 归为 游戏 后，即使把 baseResults 设为未分类也应被有效人工归属跳过；删除「游戏」分类后空目标仍刷新 staleNotice
    cls.catText.value = '科技: 科技数码';
    cls.classifyScope.value = 'unclassified';
    await cls.runClassify();
    expect(cls.staleNotice.value.count).toBe(1);
    expect(cls.staleNotice.value.names).toEqual(['游戏']);
  });

  it('supports two-level drawer selection, pre-writeback snapshot abort gate, and never calls setBusyState (D21/D23)', async () => {
    const moveCalls: Array<{ fids: number[]; tagid: number | string | number[] }> = [];
    const { env, setBusyState } = createM6MockHost({
      channel: {
        setGroup: async ({ fids, tagid }) => {
          moveCalls.push({ fids, tagid });
          return { count: fids.length, tagid };
        },
        relationTagMembers: async ({ tagid }) =>
          tagid === -10 ? { list: [{ mid: 11, uname: '特关A', face: '' }] } : { list: [] },
      },
    });
    const wb = useWriteback(env, () => {});
    const snaps = useGroupSnapshots(env, () => {});
    const ups: UpSummary[] = [
      { mid: 10, uname: '普通A', face: '', sign: '', origTag: 0, special: false, status: 'ok', videoCount: 1, taggedCount: 1, missingTname: false, hasPubdate: true, latestAt: 1, fetchedAt: 1 },
      { mid: 11, uname: '特关A', face: '', sign: '', origTag: 0, special: true, status: 'ok', videoCount: 1, taggedCount: 1, missingTname: false, hasPubdate: true, latestAt: 1, fetchedAt: 1 },
    ];
    const results = [
      { mid: 10, uname: '普通A', face: '', primary: '游戏', secondary: [], status: 'ok' as const, scores: [], reason: '' },
      { mid: 11, uname: '特关A', face: '', primary: '游戏', secondary: [], status: 'ok' as const, scores: [], reason: '' },
    ];

    // 卡片级取消 10 后打开抽屉 → plan 仅含 11
    wb.toggleWritebackMid(10);
    await wb.openDrawer([{ name: '游戏', items: results }], results, ups);
    expect(wb.plan.value?.moveCount).toBe(1);
    expect(wb.plan.value?.rows[0]?.fids).toEqual([11]);

    // M6-1-1：抽屉内勾选与 excludedMids 双向同步，且整组取消清空成员计数 0/N、再勾选恢复全员
    wb.toggleMemberChecked('游戏', 10);
    expect(wb.excludedMids.value.has(10)).toBe(false);
    expect(wb.plan.value?.moveCount).toBe(2);

    wb.toggleRowChecked('游戏', false);
    expect(wb.plan.value?.canRun).toBe(false);
    expect(wb.rowCheckedMap.value['游戏']?.size).toBe(0);
    expect(wb.excludedMids.value.has(10) && wb.excludedMids.value.has(11)).toBe(true);

    wb.toggleRowChecked('游戏', true);
    expect(wb.rowCheckedMap.value['游戏']?.size).toBe(2);
    expect(wb.excludedMids.value.has(10) || wb.excludedMids.value.has(11)).toBe(false);

    wb.selectAllPlan(false);
    expect(wb.rowCheckedMap.value['游戏']?.size).toBe(0);
    expect(wb.excludedMids.value.has(10) && wb.excludedMids.value.has(11)).toBe(true);

    wb.selectAllPlan(true);
    expect(wb.plan.value?.canRun).toBe(true);
    expect(wb.excludedMids.value.size).toBe(0);

    wb.updateRowTarget('游戏', 'skip');
    expect(wb.rowCheckedMap.value['游戏']?.size).toBe(0);
    expect(wb.excludedMids.value.has(10) && wb.excludedMids.value.has(11)).toBe(true);
    wb.updateRowTarget('游戏', '100');
    expect(wb.rowCheckedMap.value['游戏']?.size).toBe(2);
    expect(wb.excludedMids.value.size).toBe(0);

    // 写前快照失败时必须中止写回并取消确认勾选
    wb.confirmed.value = true;
    await wb.executeWriteback(ups, { beforeWriteback: async () => false });
    expect(moveCalls).toHaveLength(0);
    expect(wb.confirmed.value).toBe(false);

    // 写前快照成功时执行写回，且 11 保留 -10
    wb.confirmed.value = true;
    await wb.executeWriteback(ups, {
      beforeWriteback: async () => Boolean(await snaps.captureAndSave(ups)),
    });
    expect(snaps.snapshots.value).toHaveLength(1);
    expect(moveCalls).toEqual([
      { fids: [10], tagid: 100 },
      { fids: [11], tagid: [-10, 100] },
    ]);
    expect(setBusyState).not.toHaveBeenCalled();

    // 组件渲染：StepInspectPanel 勾选、StepCategoryPanel 范围、SnapshotBackupBar、WritebackDrawer
    const inspectHtml = await renderComp(StepInspectPanel, {
      config: { scope: 'auto', mode: 'standard', speed: 'normal', recentN: 5, hotN: 5, limit: 0, ttlHours: 0, withInfo: true, withTname: false },
      ups,
      filteredUps: ups,
      filter: 'all',
      searchQuery: '',
      selectedMids: new Set([10]),
      counts: { all: 2, videos: 2, noUpload: 0, fail: 0, pending: 0, noFans: 0, special: 1 },
      running: false,
      fansRunning: false,
      searchingRemote: false,
      otherBusy: false,
      channelOk: true,
      activeMid: null,
      progress: { done: 0, total: 0, ok: 0, fail: 0, phase: '就绪' },
      estimatedRequests: 16,
    });
    expect(inspectHtml).toContain('仅对所选 1 人去分类 →');

    const catHtml = await renderComp(StepCategoryPanel, {
      catText: '游戏: 单机',
      parsedCategories: [{ name: '游戏', keywords: ['单机'] }],
      overLenNames: [],
      threshold: 0.3,
      multi: true,
      classifyScope: 'orig-group',
      scopeOrigTag: 0,
      origGroupOptions: [{ tagid: 0, label: '默认分组 (0)', count: 2 }],
      selectedInspectCount: 1,
      candidates: [],
      selectedGroups: [],
      keepBase: true,
      staleNotice: { count: 0, names: [] },
      hasUps: true,
    });
    expect(catHtml).toContain('分类应用范围');
    expect(catHtml).toContain('默认分组 (0)');

    const snapHtml = await renderComp(SnapshotBackupBar, {
      snapshots: snaps.snapshots.value,
      busy: null,
      restoreLogs: [],
    });
    expect(snapHtml).toContain('导出线上分组备份 (.json)');
    expect(snapHtml).toContain('从历史快照复原');

    const drawerHtml = await renderComp(WritebackDrawer, {
      open: true,
      loading: false,
      busy: null,
      confirmed: false,
      existingGroups: [{ tagid: 100, name: '游戏', count: 1 }],
      plan: wb.plan.value,
      rowMembersMap: wb.rowMembersMap.value,
      rowCheckedMap: wb.rowCheckedMap.value,
      snapshots: snaps.snapshots.value,
      snapshotBusy: null,
      restoreLogs: [],
      activeSpecialCount: 1,
      undoCount: 0,
      undoSpecial: 0,
      logLines: [],
    });
    expect(drawerHtml).toContain('自动附带 -10 保留特别关注');
    expect(drawerHtml).toContain('成员 2/2 人');
  });

  it('blocks writeback, undo, and snapshot operations when external task is busy (M6-1-2)', async () => {
    let channelCalled = 0;
    const { env } = createM6MockHost({
      channel: {
        self: async () => {
          channelCalled += 1;
          return { isLogin: true, mid: 1, uname: 'tester', face: '', csrf: true, hasBuvid: true };
        },
        setGroup: async ({ fids, tagid }) => {
          channelCalled += 1;
          return { count: fids.length, tagid };
        },
      },
    });
    let extBusy = true;
    const wb = useWriteback(env, () => {}, () => extBusy);
    const snaps = useGroupSnapshots(env, () => {}, () => extBusy);
    const results = [{ mid: 10, uname: 'A', face: '', primary: '游戏', secondary: [], status: 'ok' as const, scores: [], reason: '' }];
    await wb.openDrawer([{ name: '游戏', items: results }], results, []);
    wb.confirmed.value = true;

    await wb.executeWriteback([]);
    await wb.executeUndo();
    expect(await snaps.captureAndSave([])).toBeNull();
    expect(
      await snaps.restoreFromSnapshot({
        schema: 'bilifan-group-snapshot/1',
        createdAt: '2026-11-29T00:00:00Z',
        me: null,
        groups: [],
        members: [],
      })
    ).toBe(false);
    expect(channelCalled).toBe(0);

    const resHtml = await renderComp(
      StepResultPanel,
      {
        results,
        groups: [{ name: '游戏', items: results }],
        categories: [{ name: '游戏', keywords: ['单机'] }],
        goneMode: 'group',
        otherBusy: true,
        notify: () => {},
      },
      env
    );
    expect(resHtml).toMatch(/disabled[^>]*>写回 B 站分组/);

    const busyDrawerHtml = await renderComp(WritebackDrawer, {
      open: true,
      loading: false,
      busy: null,
      otherBusy: true,
      confirmed: true,
      existingGroups: [],
      plan: wb.plan.value,
      activeSpecialCount: 0,
      undoCount: 1,
      undoSpecial: 0,
      logLines: [],
    });
    expect(busyDrawerHtml).toMatch(/disabled[^>]*>导出线上分组备份/);
    expect(busyDrawerHtml).toMatch(/disabled[^>]*>执行写回/);
  });
});
