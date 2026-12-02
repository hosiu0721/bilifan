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
} from '@bilifan/host-contract';
import WebAiJsonBox from '../src/components/WebAiJsonBox.vue';
import DevCrossAccountModal from '../src/components/DevCrossAccountModal.vue';
import TopStatusBar from '../src/components/TopStatusBar.vue';
import { useClassifier } from '../src/composables/useClassifier.js';
import { useCrossAccount } from '../src/composables/useCrossAccount.js';
import { HOST_KEY, type HostEnv } from '../src/context/host.js';

async function renderComp(comp: unknown, props: Record<string, unknown> = {}, provideHostEnv?: HostEnv): Promise<string> {
  const app = createSSRApp(defineComponent({ render: () => h(comp as Parameters<typeof h>[0], props) }));
  if (provideHostEnv) app.provide(HOST_KEY, provideHostEnv);
  return renderToString(app);
}

function createMockHost(opts: { channel?: Partial<ChannelPort>; storage?: Partial<StoragePort> } = {}) {
  const setAccount = vi.fn(async () => {});
  const syncFollowings = vi.fn(async () => {});
  const setAssignments = vi.fn(async (_mid: number, _cats: string[]) => {});
  const setBusyState = vi.fn(async () => {});

  const baseStorage: StoragePort = {
    getAccount: async (): Promise<AccountInfo | null> => ({ mid: 99, uname: 'targetUser', face: '' }),
    setAccount,
    getFollowingsMeta: async () => null,
    syncFollowings,
    upsertFollowings: async () => {},
    listUps: async () => [],
    getVideos: async () => [],
    listUpsWithVideos: async () => [],
    saveUpVideos: async () => {},
    saveUpTids: async () => {},
    saveUpFans: async () => {},
    failUp: async () => {},
    getCategories: async () => [],
    setCategories: async () => {},
    getAssignments: async () => ({}),
    setAssignments,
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
      account: null,
      followings: null,
      ups: [],
      categories: [],
      assignments: {},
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
    ...(opts.storage ?? {}),
  };

  const storage: StoragePort = baseStorage;

  const channel: ChannelPort = {
    ping: async () => ({ ok: true, href: 'https://www.bilibili.com' }),
    whoami: async () => ({ mid: 99, loggedIn: true }),
    self: async () => ({ isLogin: true, mid: 99, uname: 'targetUser', face: '', csrf: true, hasBuvid: true }),
    config: async () => ({ interval: 200, concurrency: 2 }),
    followings: async () => ({
      me: { mid: 99, uname: 'targetUser', face: '' },
      total: 1,
      list: [{ mid: 101, uname: '已关注UP', face: '' }],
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
    upFans: async ({ mid }) => ({ mid, fans: 0 }),
    relationTagMembers: async () => ({ list: [] }),
    followingsSearch: async () => ({ total: 0, list: [] }),
    groups: async () => [{ tagid: 12, name: '知识', count: 1 }],
    createGroup: async ({ name }) => ({ name, tagid: 201 }),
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

  const host: HostEnv = { storage, channel, platform };
  return { host, spies: { setAccount, syncFollowings, setAssignments, setBusyState } };
}

describe('M6-2 UI components & useCrossAccount composable', () => {
  it('renders TopStatusBar dev button, WebAiJsonBox, and DevCrossAccountModal with syncSpecial unchecked', async () => {
    const { host } = createMockHost();
    const topHtml = await renderComp(TopStatusBar, {
      account: { mid: 1, uname: 'tester', face: '' },
      channelOk: true,
      channelText: '已连接',
      hostKind: 'desktop',
      version: '2.0.0',
    });
    expect(topHtml).toContain('开发者功能');

    const webAiHtml = await renderComp(
      WebAiJsonBox,
      {
        results: [
          {
            mid: 10,
            uname: '测试UP',
            face: '',
            categories: [],
            primary: null,
            secondary: [],
            status: 'unclassified' as const,
            scores: [],
            reason: '',
            manual: false,
            videoCount: 3,
          },
        ],
        filtered: [],
        categories: [{ name: '知识', keywords: ['科普'] }] satisfies CategoryDef[],
        notify: () => {},
      },
      host
    );
    expect(webAiHtml).toContain('网页版 AI 纯 .json 分类助手');
    expect(webAiHtml).toContain('1 人待处理');

    const modalHtml = await renderComp(DevCrossAccountModal, {
      open: true,
      busy: false,
      loadingDiff: false,
      sourceFormat: 'bilifan/1',
      sourceAccount: { mid: 88, uname: '源账号' },
      targetAccount: { mid: 99, uname: '目标账号', face: '' },
      plan: {
        groups: [
          {
            category: '知识',
            existingTagid: 12,
            members: [
              {
                mid: 101,
                uname: 'UP_A',
                category: '知识',
                special: true,
                alreadyFollowed: true,
                alreadyDone: false,
                action: 'group-only',
              },
            ],
            needFollowCount: 0,
            groupOnlyCount: 1,
            doneCount: 0,
          },
          {
            category: '未分类',
            existingTagid: null,
            members: [
              {
                mid: 102,
                uname: 'UP_B',
                category: '未分类',
                special: false,
                alreadyFollowed: false,
                alreadyDone: false,
                action: 'follow-and-group',
              },
            ],
            needFollowCount: 1,
            groupOnlyCount: 0,
            doneCount: 0,
          },
        ],
        summary: { total: 2, needFollow: 1, groupOnly: 1, alreadyDone: 0 },
      },
      selectedMids: new Set([101, 102]),
      selectedCount: 2,
      doneCount: 0,
      syncSpecial: false,
      maxNewFollows: 50,
      logs: [],
      progress: { phase: '', doneFollows: 0, totalFollows: 0, doneGroups: 0, totalGroups: 0, currentUname: '' },
    });
    expect(modalHtml).toContain('仅面向多账号迁移与测试，请遵守 B 站关注频率限制');
    expect(modalHtml).toContain('同步特别关注 (-10)');
    expect(modalHtml).toContain('不新建分组 / 仅特关');
  });

  it('keeps external source JSON strictly in memory without touching StoragePort or calling setBusyState', async () => {
    const { host, spies } = createMockHost();
    const notify = vi.fn();
    const ca = useCrossAccount(host, notify, () => false);

    expect(ca.syncSpecial.value).toBe(false);
    expect(ca.maxNewFollows.value).toBe(50);

    const ok = ca.loadSourceText(
      JSON.stringify({
        results: [
          { mid: 101, uname: '已关注UP', primary: '知识', special: true },
          { mid: 102, uname: '未关注UP', primary: '知识', special: false },
        ],
      }),
      'old.json'
    );
    expect(ok).toBe(true);
    await ca.refreshDiff();

    expect(ca.plan.value?.summary).toEqual({ total: 2, needFollow: 1, groupOnly: 1, alreadyDone: 0 });
    await ca.startClone();

    expect(spies.setAccount).not.toHaveBeenCalled();
    expect(spies.syncFollowings).not.toHaveBeenCalled();
    expect(spies.setBusyState).not.toHaveBeenCalled();
  });

  it('M6-2-1/2/3 regressions: skips 未分类 in batch adopt, blocks refreshDiff during otherBusy, and backfills onFollowedMid on error', async () => {
    const assigns: Record<string, string[]> = {};
    const { host, spies } = createMockHost({
      storage: {
        getAssignments: async () => ({ ...assigns }),
        setAssignments: async (mid, cats) => {
          spies.setAssignments(mid, cats);
          if (cats.length) assigns[String(mid)] = cats;
          else delete assigns[String(mid)];
        },
        getCategories: async () => [{ name: '知识', keywords: ['科普'] }],
      },
    });
    const notify = vi.fn();
    const classifier = useClassifier(host, notify);
    classifier.catText.value = '知识: 科普';

    await classifier.setManualCategoriesBatch([
      { mid: 10, category: '知识' },
      { mid: 11, category: '未分类' },
    ]);
    expect(assigns).toEqual({ '10': ['知识'] });
    expect(classifier.staleNotice.value).toEqual({ count: 0, names: [] });

    // M6-2-2: otherBusy blocks refreshDiff
    let otherBusy = true;
    const followSpy = vi.fn(async ({ fid }: { fid: number }) => {
      if (fid === 103) throw Object.assign(new Error('风控拦截'), { code: -412 });
      return { fid, status: 'followed' as const };
    });
    const selfSpy = vi.fn(async () => ({ isLogin: true, mid: 99, uname: 'targetUser', face: '', csrf: true, hasBuvid: true }));
    const { host: cloneHost } = createMockHost({
      channel: { self: selfSpy, followUser: followSpy },
    });
    const ca = useCrossAccount(cloneHost, notify, () => otherBusy);
    ca.loadSourceText(
      JSON.stringify({
        results: [
          { mid: 102, uname: 'UP_102', primary: '知识' },
          { mid: 103, uname: 'UP_103', primary: '知识' },
        ],
      }),
      'clone.json'
    );
    await ca.refreshDiff();
    expect(selfSpy).not.toHaveBeenCalled();

    // Unlock, refresh diff, and run startClone where 102 succeeds and 103 errors with -412
    otherBusy = false;
    await ca.refreshDiff();
    expect(ca.plan.value?.summary.needFollow).toBe(2);

    await ca.startClone();
    // 102 was followed before 103 failed -> backfilled as group-only (not doneSet!) so resume skips followUser(102)
    expect(ca.doneSet.value.has(102)).toBe(false);
    const m102 = ca.plan.value?.groups[0]?.members.find((m) => m.mid === 102);
    expect(m102?.action).toBe('group-only');
  });
});
