import { createSSRApp, defineComponent, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import type {
  AccountInfo,
  CategoryDef,
  ChannelPort,
  GroupSnapshot,
  PlatformPort,
  StoragePort,
  StoredAccountEntry,
  UpSummary,
  VideoItem,
} from '@bilifan/host-contract';
import { HOST_KEY, type HostEnv } from '../src/context/host.js';

export function createMemoryLocalStorage(): Storage {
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
      map.set(k, String(v));
    },
  };
}

export async function renderComp(
  comp: unknown,
  props: Record<string, unknown> = {},
  provideHostEnv?: HostEnv
): Promise<string> {
  const app = createSSRApp(defineComponent({ render: () => h(comp as Parameters<typeof h>[0], props) }));
  if (provideHostEnv) app.provide(HOST_KEY, provideHostEnv);
  return renderToString(app);
}

export function makeVideo(bvid: string, title: string, tags: string[]): VideoItem {
  return { bvid, title, play: 100, tags, pubdate: 1000, tname: '单机游戏', source: 'recent' };
}

export function makeUp(
  mid: number,
  uname: string,
  opts: Partial<UpSummary> & { videos?: VideoItem[] } = {}
): UpSummary & { videos: VideoItem[] } {
  const videos = opts.videos ?? [];
  return {
    mid,
    uname,
    face: '',
    sign: '',
    origTag: opts.origTag ?? 0,
    special: opts.special ?? false,
    status: opts.status ?? (videos.length ? 'ok' : 'pending'),
    videoCount: opts.videoCount ?? videos.length,
    taggedCount: opts.taggedCount ?? videos.filter((v) => v.tags.length > 0).length,
    missingTname: opts.missingTname ?? false,
    hasPubdate: opts.hasPubdate ?? true,
    latestAt: opts.latestAt ?? 1000,
    fetchedAt: opts.fetchedAt ?? 0,
    fetchedMode: opts.fetchedMode,
    videos,
  };
}

export function createM82MockHost(opts: {
  ups?: Array<UpSummary & { videos: VideoItem[] }>;
  categories?: CategoryDef[];
  assignments?: Record<string, string[]>;
  account?: AccountInfo | null;
  activeScope?: number;
  otherAccounts?: StoredAccountEntry[];
  otherAccountCategories?: Record<number, CategoryDef[]>;
  channel?: Partial<ChannelPort>;
} = {}) {
  let ups = [...(opts.ups ?? [])];
  let categories: CategoryDef[] = [...(opts.categories ?? [])];
  let assigns: Record<string, string[]> = { ...(opts.assignments ?? {}) };
  let account: AccountInfo | null =
    opts.account !== undefined ? opts.account : { mid: 1001, uname: '主测试号', face: '' };
  const activeScope = opts.activeScope ?? 1001;

  const storage: StoragePort = {
    getAccount: async () => account,
    setAccount: async (a) => {
      account = a;
    },
    getFollowingsMeta: async () => ({ total: ups.length, pages: 1, ts: 100 }),
    syncFollowings: async () => {},
    upsertFollowings: async () => {},
    listUps: async () => ups.filter((u) => !u.removed).map(({ videos: _v, ...s }) => s),
    getVideos: async (mid) => ups.find((u) => u.mid === mid)?.videos ?? [],
    listUpsWithVideos: async () => ups.filter((u) => !u.removed),
    saveUpVideos: async (mid, payload) => {
      const idx = ups.findIndex((u) => u.mid === mid);
      if (idx >= 0) {
        ups[idx] = {
          ...ups[idx]!,
          videos: payload.videos,
          videoCount: payload.videos.length,
          status: 'ok',
          fetchedAt: Date.now(),
          fetchedMode: payload.mode,
        };
      }
    },
    saveUpTids: async () => {},
    saveUpFans: async () => {},
    failUp: async (mid, msg, code) => {
      const idx = ups.findIndex((u) => u.mid === mid);
      if (idx >= 0) {
        ups[idx] = { ...ups[idx]!, status: 'fail', error: msg, errorCode: code ?? null };
      }
    },
    getCategories: async () => categories.map((c) => ({ name: c.name, keywords: [...c.keywords] })),
    setCategories: async (cats) => {
      categories = cats.map((c) => ({ name: c.name, keywords: [...c.keywords] }));
    },
    getAssignments: async () => ({ ...assigns }),
    setAssignments: async (mid, cats) => {
      if (cats.length) assigns[String(mid)] = [...cats];
      else delete assigns[String(mid)];
    },
    pruneAssignments: async (valid) => {
      const validSet = new Set(valid.map((c) => c.name));
      let pruned = 0;
      const staleNames = new Set<string>();
      for (const [mid, list] of Object.entries(assigns)) {
        const kept = list.filter((n) => n === '未分类' || validSet.has(n));
        if (kept.length !== list.length) {
          pruned += 1;
          list.filter((n) => n !== '未分类' && !validSet.has(n)).forEach((n) => staleNames.add(n));
          if (kept.length) assigns[mid] = kept;
          else delete assigns[mid];
        }
      }
      return { pruned, staleNames: [...staleNames] };
    },
    getUndoLog: async () => [],
    setUndoLog: async () => {},
    getGroupSnapshots: async (): Promise<GroupSnapshot[]> => [],
    saveGroupSnapshot: async () => {},
    clearAll: async () => {
      ups = [];
      categories = [];
      assigns = {};
    },
    exportBundle: async () => ({
      schema: 'bilifan/1',
      exportedAt: '',
      source: 'test',
      account,
      followings: null,
      ups,
      categories,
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
    getActiveAccountScope: async () => activeScope,
    listStoredAccounts: async () => [
      { mid: activeScope, uname: '主测试号', face: '', upCount: ups.length, updatedAt: 1000 },
      ...(opts.otherAccounts ?? []),
    ],
    getAccountCategories: async (uid) => opts.otherAccountCategories?.[uid] ?? [],
  };

  const channel: ChannelPort = {
    ping: async () => ({ ok: true, href: 'https://www.bilibili.com/' }),
    whoami: async () => ({ mid: activeScope, loggedIn: true }),
    self: async () => ({ isLogin: true, mid: activeScope, uname: '主测试号', face: '', csrf: true, hasBuvid: true }),
    config: async () => ({ interval: 0, concurrency: 1 }),
    followings: async () => ({ me: { mid: activeScope, uname: '主测试号', face: '' }, total: 0, list: [] }),
    upVideos: async (o) => ({
      mid: o.mid,
      videos: [makeVideo(`BV${o.mid}`, '示例视频', ['单机'])],
      errors: [],
      elapsed: 1,
    }),
    fillUp: async (p) => ({
      mid: p.up.mid,
      videos: p.up.videos ?? [],
      errors: [],
      filled: { list: 0, tags: 1, tname: 0, info: false },
      tids: [],
      fans: null,
      elapsed: 1,
    }),
    upTids: async () => ({ tids: [], count: 0 }),
    upFans: async ({ mid }) => ({ mid, fans: 100 }),
    relationTagMembers: async () => ({ list: [] }),
    followingsSearch: async () => ({ total: 0, list: [] }),
    groups: async () => [{ tagid: 10, name: '游戏分组', count: 1 }],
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

  return {
    host: { storage, channel, platform } as HostEnv,
    getCategoriesState: () => categories,
    getAssignmentsState: () => assigns,
  };
}
