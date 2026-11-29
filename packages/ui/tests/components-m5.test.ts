import { createSSRApp, defineComponent, h } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { describe, expect, it } from 'vitest';
import type { CategoryDef, ChannelPort, ClassifyResult, PlatformPort, StoragePort, UpSummary, VideoItem } from '@bilifan/host-contract';
import UpIdentity from '../src/components/UpIdentity.vue';
import UpVideoTable from '../src/components/UpVideoTable.vue';
import UpCardList from '../src/components/UpCardList.vue';
import StepInspectPanel from '../src/components/StepInspectPanel.vue';
import TopStatusBar from '../src/components/TopStatusBar.vue';
import WorkbenchApp from '../src/WorkbenchApp.vue';
import { HOST_KEY, type HostEnv } from '../src/context/host.js';

async function renderComp(comp: unknown, props: Record<string, unknown> = {}, provideHostEnv?: HostEnv): Promise<string> {
  const app = createSSRApp(
    defineComponent({
      render: () => h(comp as Parameters<typeof h>[0], props),
    })
  );
  if (provideHostEnv) app.provide(HOST_KEY, provideHostEnv);
  return renderToString(app);
}

describe('M5 UI SSR rendering contracts (D14/D15)', () => {
  it('renders UpIdentity with https avatar, no-referrer, pure space link, and strictly no UID text', async () => {
    const html = await renderComp(UpIdentity, {
      mid: 25876945,
      uname: '极客湾Geekerwan',
      face: 'http://i0.hdslb.com/bfs/face/geekerwan.jpg',
      special: true,
    });
    expect(html).toContain('https://i0.hdslb.com/bfs/face/geekerwan.jpg');
    expect(html).toContain('referrerpolicy="no-referrer"');
    expect(html).toContain('前往主页 ↗');
    expect(html).toContain('特关');
    expect(html).not.toContain('UID');
    expect(html).not.toContain('25876945');

    const badFaceHtml = await renderComp(UpIdentity, {
      mid: 99,
      uname: '安全兜底UP',
      face: 'javascript:alert(1)',
    });
    expect(badFaceHtml).not.toContain('<img');
    expect(badFaceHtml).toContain('bf-avatar-fallback');
    expect(badFaceHtml).toContain('安');
  });

  it('renders UpVideoTable Layer 1 by default with Layer 2 collapsed, plus error box for failed UPs', async () => {
    const videos: VideoItem[] = [
      {
        bvid: 'BV1xx411c7mD',
        title: '从零手写 Rust 内核',
        play: 152000,
        pubdate: 1700000000,
        tname: '计算机技术',
        source: 'recent',
        tags: ['Rust', '操作系统'],
      },
    ];
    const html = await renderComp(UpVideoTable, {
      videos,
      tids: [{ tid: 230, name: '软件应用', count: 12 }],
      error: '请求被风控拦截',
      errorCode: -412,
    });
    expect(html).toContain('从零手写 Rust 内核');
    expect(html).toContain('15.2万');
    expect(html).toMatch(/\d{4}-\d{2}-\d{2}/);
    expect(html).toContain('最新');
    expect(html).toContain('分区与标签详情 ▾');
    expect(html).toContain('错误码 -412');
    expect(html).toContain('请求被风控拦截');
    // 第 2 层默认折叠，不输出二级分区与标签
    expect(html).not.toContain('计算机技术');
    expect(html).not.toContain('软件应用');
    expect(html).not.toContain('操作系统');
  });

  it('renders StepInspectPanel filter counts, warning banner, controls, and UP rows without UID', async () => {
    const ups: UpSummary[] = [
      {
        mid: 1001,
        uname: '美食作家王刚',
        face: '//i1.hdslb.com/bfs/face/wg.jpg',
        sign: '厨师长',
        origTag: 0,
        special: true,
        fans: 8500000,
        status: 'ok',
        videoCount: 10,
        taggedCount: 10,
        missingTname: false,
        hasPubdate: true,
        latestAt: 1700000000,
        fetchedAt: 1700000000,
        tids: [{ tid: 76, name: '美食制作', count: 300 }],
      },
      {
        mid: 1002,
        uname: '无投稿UP',
        face: '',
        sign: '',
        origTag: 0,
        special: false,
        fans: null,
        status: 'empty',
        emptyKind: 'no-upload',
        videoCount: 0,
        taggedCount: 0,
        missingTname: false,
        hasPubdate: false,
        latestAt: 0,
        fetchedAt: 1700000000,
      },
    ];
    const html = await renderComp(StepInspectPanel, {
      config: { scope: 'auto', mode: 'standard', speed: 'normal', recentN: 5, hotN: 5, limit: 0, ttlHours: 0, withInfo: true, withTname: false },
      ups,
      filteredUps: ups,
      filter: 'all',
      searchQuery: '',
      counts: { all: 2, videos: 1, noUpload: 1, fail: 0, pending: 0, noFans: 1, special: 1 },
      running: false,
      fansRunning: false,
      searchingRemote: false,
      otherBusy: false,
      channelOk: true,
      activeMid: null,
      progress: { done: 0, total: 0, ok: 0, fail: 0, phase: '就绪' },
      estimatedRequests: 16,
      followingsTruncated: true,
      followingsWarning: '已取到 2 / 2500 人，建议按名检索补充',
    });

    for (const label of ['全部', '已有视频', '确认无投稿', '抓取失败', '从未抓过', '缺粉丝数', '特别关注']) {
      expect(html).toContain(label);
    }
    expect(html).toContain('已取到 2 / 2500 人');
    expect(html).toContain('从 B 站关注中搜索补充');
    expect(html).toContain('一键补缺失粉丝数');
    expect(html).toContain('https://i1.hdslb.com/bfs/face/wg.jpg');
    expect(html).toContain('前往主页 ↗');
    expect(html).not.toContain('UID');
  });

  it('renders 4-step workflow in WorkbenchApp and avatar pill in TopStatusBar without UID', async () => {
    const topHtml = await renderComp(TopStatusBar, {
      account: { mid: 88, uname: '测试账号', face: 'http://i0.hdslb.com/me.jpg' },
      channelOk: true,
      channelText: '通道就绪',
      hostKind: 'desktop',
      version: '2.0.0',
    });
    expect(topHtml).toContain('https://i0.hdslb.com/me.jpg');
    expect(topHtml).toContain('referrerpolicy="no-referrer"');
    expect(topHtml).toContain('测试账号');
    expect(topHtml).not.toContain('UID');

    const cardHtml = await renderComp(UpCardList, {
      items: [
        {
          mid: 1001,
          uname: '科技UP',
          face: 'http://i0.hdslb.com/1001.jpg',
          primary: '科技',
          secondary: [],
          status: 'ok',
          scores: [{ name: '科技', raw: 3, share: 1, conf: 0.9, matchedTags: ['AI'], matchedVideos: [] }],
          reason: '命中标签：AI',
          videoCount: 5,
          fans: 12000,
        } satisfies ClassifyResult,
      ],
      categories: [{ name: '科技', keywords: ['AI'] } satisfies CategoryDef],
    });
    expect(cardHtml).toContain('展开视频明细（5）▾');
    expect(cardHtml).toContain('https://i0.hdslb.com/1001.jpg');
    expect(cardHtml).not.toContain('UID');

    const storage: StoragePort = {
      getAccount: async () => null,
      setAccount: async () => {},
      getFollowingsMeta: async () => null,
      syncFollowings: async () => {},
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
      setAssignments: async () => {},
      pruneAssignments: async () => ({ pruned: 0, staleNames: [] }),
      getUndoLog: async () => [],
      setUndoLog: async () => {},
      exportBundle: async () => ({ schema: 'bilifan/1', exportedAt: '', source: 'desktop', account: null, followings: null, ups: [], categories: [], assignments: {} }),
      importBundle: async () => ({ addedUps: 0, updatedUps: 0, keptUps: 0, addedVideos: 0, addedAssignments: 0, updatedAssignments: 0, keptAssignments: 0 }),
      clearAll: async () => {},
    };
    const channel: ChannelPort = {
      ping: async () => ({ ok: true, href: 'https://www.bilibili.com/' }),
      whoami: async () => ({ mid: 0, loggedIn: false }),
      self: async () => ({ isLogin: false, mid: 0, uname: '', face: '', csrf: false, hasBuvid: false }),
      config: async () => ({ interval: 200, concurrency: 2 }),
      followings: async () => ({ me: { mid: 0, uname: '', face: '' }, total: 0, list: [] }),
      upVideos: async (o) => ({ mid: o.mid, videos: [], errors: [], elapsed: 1 }),
      fillUp: async (p) => ({ mid: p.up.mid, videos: [], errors: [], filled: { list: 0, tags: 0, tname: 0, info: false }, tids: [], fans: null, elapsed: 1 }),
      upTids: async () => ({ tids: [], count: 0 }),
      upFans: async ({ mid }) => ({ mid, fans: null }),
      relationTagMembers: async () => ({ list: [] }),
      followingsSearch: async () => ({ total: 0, list: [] }),
      groups: async () => [],
      createGroup: async ({ name }) => ({ name, tagid: 1 }),
      setGroup: async ({ fids, tagid }) => ({ count: fids.length, tagid }),
      diag: async () => ({ steps: [], me: null }),
    };
    const platform: PlatformPort = {
      capabilities: { host: 'desktop', supportsTray: true, supportsKeepAwake: false, supportsLoginWindow: true },
      version: '2.0.0',
      openExternal: async () => {},
      saveFile: async () => ({}),
      openJsonFile: async () => ({ canceled: true }),
    };
    const appHtml = await renderComp(WorkbenchApp, {}, { storage, channel, platform });
    expect(appHtml).toContain('抓取数据');
    expect(appHtml).toContain('数据检查');
    expect(appHtml).toContain('分类标准');
    expect(appHtml).toContain('结果与写回');
  });
});
