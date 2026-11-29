import { describe, expect, it, vi } from 'vitest';
import type {
  AccountInfo,
  CategoryDef,
  ChannelPort,
  FollowingsMeta,
  PlatformPort,
  StoragePort,
  UndoEntry,
  UpSummary,
  VideoItem,
} from '@bilifan/host-contract';
import { useWriteback } from '../src/composables/useWriteback.js';
import { useCrawler } from '../src/composables/useCrawler.js';
import { useInspectActions } from '../src/composables/useInspectActions.js';
import { useClassifier } from '../src/composables/useClassifier.js';
import type { HostEnv } from '../src/context/host.js';

function createMockHost(overrides: {
  channel?: Partial<ChannelPort>;
  storage?: Partial<StoragePort>;
  initialUndo?: UndoEntry[];
  initialUps?: UpSummary[];
} = {}) {
  let undoLog: UndoEntry[] = [...(overrides.initialUndo ?? [])];
  let ups: UpSummary[] = [...(overrides.initialUps ?? [])];
  let categories: CategoryDef[] = [];
  let assignments: Record<string, string[]> = {};
  let account: AccountInfo | null = null;
  let meta: FollowingsMeta | null = null;
  const videos = new Map<number, VideoItem[]>();

  const storage: StoragePort = {
    getAccount: async () => account,
    setAccount: async (a) => {
      account = a;
    },
    getFollowingsMeta: async () => meta,
    syncFollowings: async (m, list) => {
      meta = m;
      ups = list.map((u) => ({
        mid: u.mid,
        uname: u.uname,
        face: u.face,
        sign: u.sign ?? '',
        origTag: 0,
        special: false,
        status: 'pending',
        videoCount: 0,
        taggedCount: 0,
        missingTname: false,
        hasPubdate: false,
        latestAt: 0,
        fetchedAt: 0,
      }));
    },
    upsertFollowings: async (list) => {
      const map = new Map(ups.map((u) => [u.mid, u]));
      for (const u of list) {
        if (!map.has(u.mid)) {
          map.set(u.mid, {
            mid: u.mid,
            uname: u.uname,
            face: u.face,
            sign: u.sign ?? '',
            origTag: 0,
            special: Boolean(u.special),
            status: 'pending',
            videoCount: 0,
            taggedCount: 0,
            missingTname: false,
            hasPubdate: false,
            latestAt: 0,
            fetchedAt: 0,
          });
        }
      }
      ups = [...map.values()];
    },
    listUps: async () => ups,
    getVideos: async (mid) => videos.get(mid) ?? [],
    listUpsWithVideos: async () => ups.map((u) => ({ ...u, videos: videos.get(u.mid) ?? [] })),
    saveUpVideos: async (mid, payload) => {
      videos.set(mid, payload.videos);
      ups = ups.map((u) =>
        u.mid === mid
          ? {
              ...u,
              videoCount: payload.videos.length,
              fans: payload.fans != null ? payload.fans : (u.fans ?? null),
              status: payload.videos.length ? 'ok' : payload.emptyKind === 'no-upload' ? 'empty' : u.status,
              emptyKind: payload.videos.length ? null : (payload.emptyKind ?? u.emptyKind ?? null),
              error: payload.videos.length || payload.emptyKind === 'no-upload' ? null : u.error,
              errorCode: payload.videos.length || payload.emptyKind === 'no-upload' ? null : u.errorCode,
              fetchedAt: Date.now(),
            }
          : u
      );
    },
    saveUpTids: async () => {},
    saveUpFans: async (mid, fans) => {
      if (fans == null) return;
      ups = ups.map((u) => (u.mid === mid ? { ...u, fans } : u));
    },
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
    getUndoLog: async () => undoLog.map((e) => ({ ...e })),
    setUndoLog: async (entries) => {
      undoLog = entries.map((e) => ({ ...e }));
    },
    getGroupSnapshots: async () => [],
    saveGroupSnapshot: async () => {},
    exportBundle: async () => {
      throw new Error('not needed');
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
      ups = [];
      categories = [];
      assignments = {};
      undoLog = [];
      meta = null;
      account = null;
    },
    ...(overrides.storage ?? {}),
  };

  const channel: ChannelPort = {
    ping: async () => ({ ok: true, href: 'https://www.bilibili.com/' }),
    whoami: async () => ({ mid: 1, loggedIn: true }),
    self: async () => ({ isLogin: true, mid: 1, uname: 'me', face: '', csrf: true, hasBuvid: true }),
    config: async () => ({ interval: 200, concurrency: 2 }),
    followings: async () => ({ me: { mid: 1, uname: 'me', face: '' }, total: 1, list: [{ mid: 10, uname: 'A', face: '' }] }),
    upVideos: async (o) => ({ mid: o.mid, videos: [], errors: [], elapsed: 1 }),
    fillUp: async (p) => ({ mid: p.up.mid, videos: [], errors: [], filled: { list: 0, tags: 0, tname: 0, info: false }, tids: [], fans: null, elapsed: 1 }),
    upTids: async () => ({ tids: [], count: 0 }),
    upFans: async ({ mid }) => ({ mid, fans: 777 }),
    relationTagMembers: async () => ({ list: [] }),
    followingsSearch: async () => ({ total: 0, list: [] }),
    groups: async () => [{ tagid: 111, name: '游戏', count: 1 }],
    createGroup: async ({ name }) => ({ name, tagid: 901 }),
    setGroup: async ({ fids, tagid }) => ({ count: fids.length, tagid }),
    followUser: async ({ fid }) => ({ fid, status: 'followed' }),
    diag: async () => ({ steps: [], me: null }),
    ...(overrides.channel ?? {}),
  };

  const setBusyState = vi.fn(async () => {});
  const platform: PlatformPort = {
    capabilities: { host: 'extension', supportsTray: false, supportsKeepAwake: false, supportsLoginWindow: false },
    version: '2.0.0',
    openExternal: async () => {},
    saveFile: async () => ({}),
    openJsonFile: async () => ({ canceled: true }),
    setBusyState,
  };

  const env: HostEnv = { channel, storage, platform };
  return { env, setBusyState, getUndo: () => undoLog, setUndoDirectly: (e: UndoEntry[]) => (undoLog = e) };
}

describe('V2-2: useWriteback undoLog lifecycle & confirmation', () => {
  it('preserves previous undoLog when writeback fails before moving any UP (moved === 0)', async () => {
    const prev: UndoEntry[] = [{ fid: 88, tagid: 111 }];
    const { env, setBusyState, getUndo } = createMockHost({
      initialUndo: prev,
      channel: {
        createGroup: async () => {
          throw Object.assign(new Error('分组数已达上限'), { code: -400 });
        },
      },
    });
    const wb = useWriteback(env, () => {});
    await wb.openDrawer(
      [{ name: '全新分组', items: [{ mid: 1, uname: 'A', face: '', primary: '全新分组', secondary: [], status: 'ok', scores: [], reason: '' }] }],
      [{ mid: 1, uname: 'A', face: '', primary: '全新分组', secondary: [], status: 'ok', scores: [], reason: '' }],
      []
    );
    wb.confirmed.value = true;
    await wb.executeWriteback([]);
    expect(getUndo()).toEqual(prev);
    expect(wb.undoCount.value).toBe(1);
    expect(wb.busy.value).toBeNull();
    // M3-9：setBusyState 统一由 WorkbenchApp 聚合同步，composable 不直接调用
    expect(setBusyState).not.toHaveBeenCalled();
  });

  it('requires window.confirm before undo and protects against concurrent undoLog replacement', async () => {
    let setGroupCalls = 0;
    const { env, getUndo, setUndoDirectly } = createMockHost({
      initialUndo: [
        { fid: 1, tagid: 111 },
        { fid: 2, tagid: -10 },
      ],
      channel: {
        setGroup: async ({ fids, tagid }) => {
          setGroupCalls += 1;
          // 模拟撤销期间被新写回替换了存储中的撤销记录（N-8 / V2-2②）
          setUndoDirectly([{ fid: 999, tagid: 222 }]);
          return { count: fids.length, tagid };
        },
      },
    });
    const confirmMock = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    (globalThis as unknown as { window?: { confirm: typeof confirmMock } }).window = { confirm: confirmMock };
    try {
      const wb = useWriteback(env, () => {});
      // 首次用户点取消 → 不发任何 setGroup
      await wb.executeUndo();
      expect(confirmMock).toHaveBeenCalledTimes(1);
      expect(confirmMock.mock.calls[0]?.[0]).toContain('特别关注（-10）');
      expect(setGroupCalls).toBe(0);

      // 第二次用户确认 → 执行 setGroup，但检测到并发替换后不覆盖新记录
      await wb.executeUndo();
      expect(setGroupCalls).toBe(1);
      expect(getUndo()).toEqual([{ fid: 999, tagid: 222 }]);
    } finally {
      delete (globalThis as unknown as { window?: unknown }).window;
    }
  });
});

describe('V2-5 & V2-7: useCrawler concurrency lock, stopFlag reset, millisecond abort, and useClassifier import', () => {
  it('deduplicates concurrent syncFollowings and resets stopFlag from prior stopCrawl', async () => {
    let followCalls = 0;
    const { env } = createMockHost({
      channel: {
        followings: async () => {
          followCalls += 1;
          await new Promise((r) => setTimeout(r, 30));
          return { me: { mid: 1, uname: 'me', face: '' }, total: 1, list: [{ mid: 10, uname: 'A', face: '' }] };
        },
      },
    });
    const crawler = useCrawler(env, () => {});
    // 先点一次停止，验证后续 syncFollowings 不会被残留 stopFlag 拦住
    crawler.stopCrawl();
    const [r1, r2] = await Promise.all([crawler.syncFollowings(true), crawler.syncFollowings(true)]);
    expect([r1, r2]).toEqual([true, false]);
    expect(followCalls).toBe(1);
    expect(crawler.syncing.value).toBe(false);
  });

  it('aborts 8s -412 risk cooldown within milliseconds on stopCrawl()', async () => {
    const initialUps: UpSummary[] = [
      { mid: 1, uname: 'A', face: '', sign: '', origTag: 0, special: false, status: 'pending', videoCount: 0, taggedCount: 0, missingTname: false, hasPubdate: false, latestAt: 0, fetchedAt: 0 },
      { mid: 2, uname: 'B', face: '', sign: '', origTag: 0, special: false, status: 'pending', videoCount: 0, taggedCount: 0, missingTname: false, hasPubdate: false, latestAt: 0, fetchedAt: 0 },
    ];
    const { env } = createMockHost({
      initialUps,
      channel: {
        upVideos: async () => {
          throw Object.assign(new Error('banned'), { code: -412 });
        },
      },
    });
    const crawler = useCrawler(env, () => {});
    await crawler.refreshLocal();
    const t0 = Date.now();
    const runP = crawler.startCrawl();
    setTimeout(() => crawler.stopCrawl(), 60);
    await runP;
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(crawler.running.value).toBe(false);
  });

  it('keeps >16 char Bili group names intact and catches errors in importFromBiliGroups', async () => {
    const longName = '这是一个超过十六个字的现存B站分组名';
    const notes: Array<[string, string | undefined]> = [];
    const { env } = createMockHost({
      channel: {
        groups: async () => [{ tagid: 10, name: longName, count: 3 }],
      },
    });
    const cls = useClassifier(env, (m, lvl) => notes.push([m, lvl]));
    await cls.importFromBiliGroups('replace');
    expect(cls.parsedCategories.value[0]?.name).toBe(longName);
    expect(cls.overLenNames.value).toContain(longName);

    // 接口异常被 catch 并通知用户
    const { env: errEnv } = createMockHost({
      channel: {
        groups: async () => {
          throw new Error('网络超时');
        },
      },
    });
    const errNotes: Array<[string, string | undefined]> = [];
    const cls2 = useClassifier(errEnv, (m, lvl) => errNotes.push([m, lvl]));
    await cls2.importFromBiliGroups('merge');
    expect(errNotes.some(([m, lvl]) => lvl === 'err' && m.includes('网络超时'))).toBe(true);
  });
});

describe('M5: useCrawler withInfo default & useInspectActions lifecycle (D13/D14)', () => {
  it('defaults config.withInfo=true and refreshes existing classification results silently after crawl/fans', async () => {
    const initialUps: UpSummary[] = [
      { mid: 10, uname: '游戏UP', face: 'http://i0.hdslb.com/10.jpg', sign: '', origTag: 0, special: false, fans: null, status: 'pending', videoCount: 0, taggedCount: 0, missingTname: false, hasPubdate: false, latestAt: 0, fetchedAt: 0 },
    ];
    const { env, setBusyState } = createMockHost({
      initialUps,
      channel: {
        upVideos: async (o) => ({
          mid: o.mid,
          videos: [{ bvid: 'BV10', title: '单机游戏实况', play: 500, pubdate: 1700000000, tname: '游戏', source: 'recent', tags: ['单机'] }],
          errors: [],
          fans: 12345,
          elapsed: 10,
        }),
        upFans: async ({ mid }) => ({ mid, fans: 54321 }),
        followingsSearch: async ({ name }) => ({
          total: 1,
          list: [{ mid: 20, uname: `搜索-${name}`, face: '//i1.hdslb.com/20.jpg', special: 1 }],
        }),
      },
    });
    const cls = useClassifier(env, () => {});
    cls.catText.value = '游戏: 单机';
    let silentCalled = 0;
    const crawler = useCrawler(env, () => {}, async () => {
      if (cls.results.value.length > 0) {
        silentCalled += 1;
        await cls.runClassify({ silent: true });
      }
    });
    expect(crawler.config.withInfo).toBe(true);
    await crawler.refreshLocal();
    await cls.runClassify();
    expect(cls.results.value[0]?.fans).toBeNull();

    // 抓取后自动静默重算结果，fans 立即更新
    await crawler.startCrawl();
    expect(silentCalled).toBe(1);
    expect(cls.results.value[0]?.fans).toBe(12345);

    // useInspectActions：搜索补充 & 仅补粉丝数，且绝不调用 setBusyState
    const inspect = useInspectActions(env, crawler, () => {}, async () => {
      if (cls.results.value.length > 0) {
        silentCalled += 1;
        await cls.runClassify({ silent: true });
      }
    });
    const found = await inspect.searchRemoteFollowings('新UP');
    expect(found).toBe(1);
    expect(inspect.counts.value.noFans).toBe(1);

    await inspect.fillMissingFans();
    expect(inspect.counts.value.noFans).toBe(0);
    expect(crawler.ups.value.find((u) => u.mid === 20)?.fans).toBe(54321);
    expect(setBusyState).not.toHaveBeenCalled();
  });

  it('clamps fast -> normal on failed batch refetch and aborts 25s risk cooldown cleanly', async () => {
    const initialUps: UpSummary[] = [
      { mid: 1, uname: '失败A', face: '', sign: '', origTag: 0, special: false, status: 'fail', emptyKind: 'blocked', error: 'err', errorCode: -412, videoCount: 0, taggedCount: 0, missingTname: false, hasPubdate: false, latestAt: 0, fetchedAt: 1 },
      { mid: 2, uname: '失败B', face: '', sign: '', origTag: 0, special: false, status: 'fail', emptyKind: 'blocked', error: 'err', errorCode: -412, videoCount: 0, taggedCount: 0, missingTname: false, hasPubdate: false, latestAt: 0, fetchedAt: 1 },
    ];
    let configInterval = 0;
    const { env } = createMockHost({
      initialUps,
      channel: {
        config: async (o) => {
          configInterval = o.interval ?? 0;
          return { interval: configInterval, concurrency: o.concurrency ?? 2 };
        },
        upVideos: async () => {
          throw Object.assign(new Error('风控'), { code: -412 });
        },
      },
    });
    const crawler = useCrawler(env, () => {});
    await crawler.refreshLocal();
    crawler.config.speed = 'fast';
    const inspect = useInspectActions(env, crawler, () => {});
    inspect.filter.value = 'fail';

    const t0 = Date.now();
    const runP = inspect.refetchFiltered();
    setTimeout(() => inspect.stop(), 60);
    await runP;
    expect(configInterval).toBe(280); // 由 fast (180ms) 钳制为 normal (280ms)
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(inspect.running.value).toBe(false);
  });

  it('blocks cross-step concurrent actions between useCrawler and useInspectActions (M5-4)', async () => {
    const notes: Array<[string, string | undefined]> = [];
    let followCalls = 0;
    let searchCalls = 0;
    let fansCalls = 0;
    let externalBusy = false;

    const initialUps: UpSummary[] = [
      { mid: 10, uname: '待抓UP', face: '', sign: '', origTag: 0, special: false, fans: null, status: 'pending', videoCount: 0, taggedCount: 0, missingTname: false, hasPubdate: false, latestAt: 0, fetchedAt: 0 },
    ];
    const { env } = createMockHost({
      initialUps,
      channel: {
        followings: async () => {
          followCalls += 1;
          return { me: { mid: 1, uname: 'me', face: '' }, total: 1, list: [{ mid: 10, uname: '待抓UP', face: '' }] };
        },
        followingsSearch: async () => {
          searchCalls += 1;
          await new Promise((r) => setTimeout(r, 25));
          return { total: 0, list: [] };
        },
        upFans: async ({ mid }) => {
          fansCalls += 1;
          return { mid, fans: 99 };
        },
      },
    });

    const crawler = useCrawler(env, (m, l) => notes.push([m, l]), undefined, () => externalBusy);
    await crawler.refreshLocal();
    const inspect = useInspectActions(env, crawler, (m, l) => notes.push([m, l]));

    // 1. 外部（如步骤 2）忙时，阻止步骤 1 的 syncFollowings / startCrawl / fillMissingTids
    externalBusy = true;
    expect(await crawler.syncFollowings(true)).toBe(false);
    await crawler.startCrawl();
    await crawler.fillMissingTids();
    expect(followCalls).toBe(0);
    expect(notes.some(([m, l]) => l === 'warn' && m.includes('后台'))).toBe(true);
    externalBusy = false;

    // 2. crawler.syncing 为 true 时，阻止步骤 2 的 searchRemoteFollowings
    crawler.syncing.value = true;
    expect(await inspect.searchRemoteFollowings('关键词')).toBe(0);
    expect(searchCalls).toBe(0);
    crawler.syncing.value = false;

    // 3. searchRemoteFollowings 进行中，阻止并发 fillMissingFans / refetchOne
    const searchP = inspect.searchRemoteFollowings('关键词');
    await inspect.fillMissingFans();
    expect(await inspect.refetchOne(initialUps[0]!)).toBe(false);
    await searchP;
    expect(searchCalls).toBe(1);
    expect(fansCalls).toBe(0);
  });
});
