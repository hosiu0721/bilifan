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
    listUps: async () => ups,
    getVideos: async (mid) => videos.get(mid) ?? [],
    listUpsWithVideos: async () => ups.map((u) => ({ ...u, videos: videos.get(u.mid) ?? [] })),
    saveUpVideos: async () => {},
    saveUpTids: async () => {},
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
    groups: async () => [{ tagid: 111, name: '游戏', count: 1 }],
    createGroup: async ({ name }) => ({ name, tagid: 901 }),
    setGroup: async ({ fids, tagid }) => ({ count: fids.length, tagid }),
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
