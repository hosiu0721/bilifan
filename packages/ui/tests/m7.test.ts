import { createSSRApp, defineComponent, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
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
import StepCrawlPanel from '../src/components/StepCrawlPanel.vue';
import StepInspectPanel from '../src/components/StepInspectPanel.vue';
import StepResultPanel from '../src/components/StepResultPanel.vue';
import DevCrossAccountModal from '../src/components/DevCrossAccountModal.vue';
import { useClassifier } from '../src/composables/useClassifier.js';
import { useCrawler } from '../src/composables/useCrawler.js';
import { useCrossAccount, CLONE_STAGED_SOURCE_KEY } from '../src/composables/useCrossAccount.js';
import { useAccountGuard } from '../src/composables/useAccountGuard.js';
import { HOST_KEY, type HostEnv } from '../src/context/host.js';

async function renderComp(comp: unknown, props: Record<string, unknown> = {}, provideHostEnv?: HostEnv): Promise<string> {
  const app = createSSRApp(defineComponent({ render: () => h(comp as Parameters<typeof h>[0], props) }));
  if (provideHostEnv) app.provide(HOST_KEY, provideHostEnv);
  return renderToString(app);
}

function createM7MockHost(opts: {
  ups?: Array<UpSummary & { videos: VideoItem[] }>;
  assignments?: Record<string, string[]>;
  storedAccount?: AccountInfo | null;
  channel?: Partial<ChannelPort>;
} = {}) {
  let ups = [...(opts.ups ?? [])];
  let assigns = { ...(opts.assignments ?? {}) };
  let account: AccountInfo | null =
    opts.storedAccount !== undefined ? opts.storedAccount : { mid: 1, uname: '测试号', face: '' };

  const storage: StoragePort = {
    getAccount: async () => account,
    setAccount: async (a) => {
      account = a;
    },
    getFollowingsMeta: async () => ({ total: ups.length, pages: 1, ts: 1 }),
    syncFollowings: async (_meta, list) => {
      ups = list.map((u) => ({
        mid: u.mid,
        uname: u.uname,
        face: u.face ?? '',
        sign: '',
        origTag: 0,
        special: false,
        status: 'pending' as const,
        videoCount: 0,
        taggedCount: 0,
        missingTname: false,
        hasPubdate: false,
        latestAt: 0,
        fetchedAt: 0,
        videos: [],
      }));
    },
    upsertFollowings: async () => {},
    listUps: async () => ups.map(({ videos: _v, ...s }) => s),
    getVideos: async (mid) => ups.find((u) => u.mid === mid)?.videos ?? [],
    listUpsWithVideos: async () => ups,
    saveUpVideos: async () => {},
    saveUpTids: async () => {},
    saveUpFans: async () => {},
    failUp: async () => {},
    getCategories: async () => [],
    setCategories: async () => {},
    getAssignments: async () => ({ ...assigns }),
    setAssignments: async (mid, cats) => {
      if (cats.length) assigns[String(mid)] = cats;
      else delete assigns[String(mid)];
    },
    pruneAssignments: async () => ({ pruned: 0, staleNames: [] }),
    getUndoLog: async () => [],
    setUndoLog: async () => {},
    getGroupSnapshots: async (): Promise<GroupSnapshot[]> => [],
    saveGroupSnapshot: async () => {},
    clearAll: async () => {},
    exportBundle: async () => ({
      schema: 'bilifan/1',
      exportedAt: '',
      source: 'test',
      account,
      followings: null,
      ups,
      categories: [],
      assignments: assigns,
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
  };

  const channel: ChannelPort = {
    ping: async () => ({ ok: true, href: 'https://www.bilibili.com/' }),
    whoami: async () => ({ mid: 888, loggedIn: true }),
    self: async () => ({ isLogin: true, mid: 888, uname: '线上账号', face: '', csrf: true, hasBuvid: true }),
    config: async () => ({ interval: 200, concurrency: 2 }),
    followings: async () => ({
      me: { mid: 888, uname: '线上账号', face: '' },
      total: 1,
      list: [{ mid: 501, uname: '在线UP', face: '', tag: [50], special: 1 }],
    }),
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
    groups: async () => [{ tagid: 50, name: '科普', count: 1 }],
    createGroup: async ({ name }) => ({ name, tagid: 300 }),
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
    setBusyState: async () => {},
  };

  return { storage, channel, platform } as HostEnv;
}

describe('M7 UI: D24–D27 regressions', () => {
  it('D24: ModeExplainCard renders selectable radiogroup cards, removes Crawl select, and aligns Inspect request counts', async () => {
    const modeHtml = await renderComp(ModeExplainCard, {
      mode: 'standard',
      speed: 'normal',
      plannedCount: 5,
      selectable: true,
      disabled: false,
    });
    expect(modeHtml).toContain('role="radiogroup"');
    expect(modeHtml).toContain('role="radio"');
    expect(modeHtml).toContain('aria-checked="true"');

    const crawlHtml = await renderComp(StepCrawlPanel, {
      config: { scope: 'auto', mode: 'standard', speed: 'normal', recentN: 5, hotN: 5, limit: 0, ttlHours: 0, withInfo: true, withTname: false },
      stats: { ups: 5, withVideos: 0, videos: 0, failed: 0, noUpload: 0, missingTids: 0 },
      planSummary: '预计 5 个',
      running: false,
      syncing: false,
      tidsRunning: false,
      darkOverlay: false,
      supportsKeepAwake: false,
      progress: { done: 0, total: 0, ok: 0, filled: 0, fail: 0, skipped: 0, phase: '就绪' },
      tidsProgress: { done: 0, total: 0, ok: 0, fail: 0 },
      logs: [],
    });
    expect(crawlHtml).toContain('<span>抓取范围</span>');
    expect(crawlHtml).not.toContain('<span>抓取强度</span>');
    expect(crawlHtml).toContain('role="radiogroup"');

    const inspectHtml = await renderComp(StepInspectPanel, {
      config: { scope: 'auto', mode: 'standard', speed: 'normal', recentN: 5, hotN: 5, limit: 0, ttlHours: 0, withInfo: true, withTname: false },
      ups: [],
      filteredUps: [],
      filter: 'all',
      searchQuery: '',
      selectedMids: new Set(),
      counts: { all: 0, videos: 0, noUpload: 0, fail: 0, pending: 0, noFans: 0, special: 0 },
      running: false,
      fansRunning: false,
      searchingRemote: false,
      otherBusy: false,
      channelOk: true,
      activeMid: null,
      progress: { done: 0, total: 0, ok: 0, fail: 0, phase: '就绪' },
      estimatedRequests: 0,
    });
    expect(inspectHtml).toContain('标准（约 8 请求/UP）');
    expect(inspectHtml).toContain('完整（约 13 请求/UP）');
  });

  it('D25 & D26: pure subset classification, soft-ignored deleted categories, and two-zone StepResultPanel sidebar', async () => {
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
        videos: [{ bvid: 'BV1', title: '单机攻略', play: 100, pubdate: 1, tname: '游戏', source: 'recent', tags: ['单机'] }],
      },
      {
        mid: 2,
        uname: '数码UP',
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
        videos: [{ bvid: 'BV2', title: '显卡评测', play: 100, pubdate: 1, tname: '数码', source: 'recent', tags: ['评测'] }],
      },
    ];
    const env = createM7MockHost({ ups, assignments: { '2': ['已删除幽灵组'] } });
    const cls = useClassifier(env, () => {});
    await cls.loadSaved();
    cls.catText.value = '游戏: 单机\n科技数码: 评测\n空目标组: 音乐';
    cls.classifyScope.value = 'all';
    await cls.runClassify();

    // UP 2 旧手动归属「已删除幽灵组」必须被软忽略回退到「科技数码」，绝不产生幽灵分组
    expect(cls.results.value.find((r) => r.mid === 2)?.primary).toBe('科技数码');
    expect(cls.groups.value.some((g) => g.name === '已删除幽灵组')).toBe(false);
    expect(cls.staleNotice.value).toEqual({ count: 1, names: ['已删除幽灵组'] });

    // 手选为「未分类」时不触发失效归属
    await cls.setManualCategory(1, '未分类');
    cls.classifyScope.value = 'unclassified';
    await cls.runClassify();
    // UP 1 是人工「未分类」，UP 2 已由 allAlgoMap 命中「科技数码」，均跳过 -> 重置当前子集为空
    expect(cls.results.value).toEqual([]);

    // StepResultPanel 左侧两区与 0 人目标组展示
    const cats: CategoryDef[] = [
      { name: '游戏', keywords: ['单机'] },
      { name: '空目标组', keywords: ['音乐'] },
    ];
    const resHtml = await renderComp(
      StepResultPanel,
      {
        results: [
          { mid: 1, uname: '游戏UP', face: '', primary: '游戏', secondary: [], status: 'ok', scores: [], reason: '' },
        ],
        groups: [{ name: '游戏', items: [] }],
        categories: cats,
        goneMode: 'group',
        notify: () => {},
      },
      env
    );
    expect(resHtml).toContain('目标分组');
    expect(resHtml).toContain('待处理 / 不建组');
    expect(resHtml).toContain('空目标组');
    expect(resHtml).toContain('未分类');
  });

  it('D27: captures S3 online source without StoragePort writes, guards same account & mismatch, and renders 3-step Dev wizard', async () => {
    const env = createM7MockHost({ storedAccount: { mid: 100, uname: '大号', face: '' } });
    const notify = vi.fn();
    const ca = useCrossAccount(env, notify);

    const captured = await ca.captureOnlineSource();
    expect(captured).toBe(true);
    expect(ca.sourceFormat.value).toBe('online-capture');
    expect(ca.sourceAccount.value).toEqual({ mid: 888, uname: '线上账号' });
    await ca.probeTargetAccount();
    expect(ca.isSameAccount.value).toBe(true);

    // S3 同号不可执行迁移
    await ca.startClone();
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('源账号与目标账号相同'), 'warn');

    const currentAcc = ref<AccountInfo | null>({ mid: 888, uname: '线上账号', face: '' });
    const upsRef = ref<UpSummary[]>([]);
    const groupsRef = ref([]);
    const guard = useAccountGuard(env, currentAcc, upsRef, groupsRef);
    await guard.refreshStoredAccount();
    expect(guard.accountMismatch.value).toBe(true);

    const modalHtml = await renderComp(DevCrossAccountModal, {
      open: true,
      busy: false,
      loadingDiff: false,
      capturingSource: false,
      hasWorkbenchResults: true,
      supportsLoginWindow: true,
      sourceFormat: ca.sourceFormat.value,
      sourceLabel: ca.sourceLabel.value,
      sourceAccount: ca.sourceAccount.value,
      targetAccount: ca.targetAccount.value,
      hasFreshDiff: false,
      isSameAccount: true,
      plan: ca.plan.value,
      selectedMids: ca.selectedMids.value,
      selectedCount: ca.selectedCount.value,
      doneCount: 0,
      syncSpecial: false,
      maxNewFollows: 50,
      logs: [],
      progress: ca.progress,
    });
    expect(modalHtml).toContain('① 准备源账号名单');
    expect(modalHtml).toContain('② 确认目标账号并在线对比');
    expect(modalHtml).toContain('③ 勾选分组并分批执行迁移');
    expect(modalHtml).toContain('导入源 JSON 文件');
    expect(modalHtml).toContain('展开成员');
    expect(modalHtml).toContain('尚未对比目标号在线状态，请点击「刷新对比目标账号」');
    expect(modalHtml).toMatch(/disabled[^>]*>\s*开始跨号迁移/);
    expect(CLONE_STAGED_SOURCE_KEY).toBe('bf_clone_staged_source_v1');
  });

  it('M7-1/2/3 regressions: syncs storedAccount via callback, clears diff cache across accounts, gates startClone on hasFreshDiff, and appends createdGroups', async () => {
    // M7-1：空库 checkChannel 写 account 后通过 onStoredAccountChanged 同步 guard.storedAccount
    let activeMid = 1001;
    let followingsShouldFail = true;
    const env = createM7MockHost({
      storedAccount: null,
      channel: {
        self: async () => ({
          isLogin: true,
          mid: activeMid,
          uname: activeMid === 1001 ? '大号A' : '小号B',
          face: '',
          csrf: true,
          hasBuvid: true,
        }),
        followings: async () => {
          if (followingsShouldFail) throw new Error('网络中断');
          return {
            me: { mid: activeMid, uname: activeMid === 1001 ? '大号A' : '小号B', face: '' },
            total: 1,
            list: [{ mid: 501, uname: '在线UP', face: '', tag: [50], special: 1 }],
          };
        },
        groups: async () => (activeMid === 888 ? [{ tagid: 50, name: '科普', count: 1 }] : []),
      },
    });
    const upsRef = ref<UpSummary[]>([]);
    const groupsRef = ref([]);
    let guardRef!: ReturnType<typeof useAccountGuard>;
    const crawler = useCrawler(env, () => {}, undefined, () => false, () => guardRef.refreshStoredAccount());
    guardRef = useAccountGuard(env, crawler.account, upsRef, groupsRef);
    expect(await crawler.checkChannel()).toBe(true);
    expect(guardRef.storedAccount.value?.mid).toBe(1001);

    // 同步失败时不得提前把 storedAccount 篡改成新号
    await env.storage.syncFollowings({ total: 1, pages: 1, ts: 1 }, [{ mid: 501, uname: 'U', face: '' }]);
    await crawler.refreshLocal();
    activeMid = 1002;
    await crawler.checkChannel();
    expect(guardRef.accountMismatch.value).toBe(true);
    await expect(crawler.syncFollowings(true)).rejects.toThrow('网络中断');
    expect(guardRef.storedAccount.value?.mid).toBe(1001);

    // M7-2 & M7-3：导入源 JSON 后尚未对比目标号 -> hasFreshDiff=false 阻止 startClone；切换目标号清空旧缓存；建组增量回填 onlineGroups
    activeMid = 888;
    const notify = vi.fn();
    const cloneEnv = createM7MockHost({
      channel: {
        self: async () => ({
          isLogin: true,
          mid: activeMid,
          uname: activeMid === 888 ? '目标888' : '目标999',
          face: '',
          csrf: true,
          hasBuvid: true,
        }),
        followings: async () => ({
          me: { mid: activeMid, uname: '目标', face: '' },
          total: activeMid === 888 ? 1 : 0,
          list: activeMid === 888 ? [{ mid: 601, uname: 'U1', face: '' }] : [],
        }),
        groups: async () => (activeMid === 888 ? [{ tagid: 50, name: '科普', count: 1 }] : []),
        createGroup: async ({ name }) => ({ name, tagid: 777 }),
      },
    });
    const ca = useCrossAccount(cloneEnv, notify);
    ca.loadSourceText(
      JSON.stringify({
        results: [
          { mid: 601, uname: 'U1', primary: '科普' },
          { mid: 602, uname: 'U2', primary: '新分组A' },
        ],
      }),
      'src.json'
    );
    await ca.probeTargetAccount();
    expect(ca.hasFreshDiff.value).toBe(false);
    await ca.startClone();
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('尚未对比当前目标账号在线状态'), 'warn');

    // 对 888 执行对比 -> hasFreshDiff=true 且识别出 888 的「科普 (#50)」
    await ca.refreshDiff();
    expect(ca.hasFreshDiff.value).toBe(true);
    expect(ca.onlineGroups.value).toEqual([{ tagid: 50, name: '科普', count: 1 }]);

    // 切换到新目标号 999 探测时立即清空 888 的旧缓存，且 hasFreshDiff 回落 false
    activeMid = 999;
    await ca.probeTargetAccount();
    expect(ca.targetAccount.value?.mid).toBe(999);
    expect(ca.hasFreshDiff.value).toBe(false);
    expect(ca.onlineGroups.value).toEqual([]);
    expect(ca.plan.value?.summary.needFollow).toBe(2);

    // 对比 999 后限额 1 人执行迁移（先新建「科普」再配额停止于新分组），createdGroup 777 必须即时并入 onlineGroups
    await ca.refreshDiff();
    ca.maxNewFollows.value = 1;
    await ca.startClone();
    expect(ca.onlineGroups.value.some((g) => g.tagid === 777 && g.name === '科普')).toBe(true);
    expect(ca.plan.value?.groups.find((g) => g.category === '科普')?.existingTagid).toBe(777);
  });
});
