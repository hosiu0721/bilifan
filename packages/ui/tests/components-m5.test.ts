import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSSRApp, defineComponent, effectScope, h, nextTick, ref } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { describe, expect, it, vi } from 'vitest';
import type { CategoryDef, ChannelPort, ClassifyResult, PlatformPort, StoragePort, UpSummary, VideoItem } from '@bilifan/host-contract';
import { useExpandedVideos } from '../src/composables/useExpandedVideos.js';
import UpIdentity from '../src/components/UpIdentity.vue';
import UpVideoTable from '../src/components/UpVideoTable.vue';
import UpCardList from '../src/components/UpCardList.vue';
import StepCrawlPanel from '../src/components/StepCrawlPanel.vue';
import StepInspectPanel from '../src/components/StepInspectPanel.vue';
import TopStatusBar from '../src/components/TopStatusBar.vue';
import WorkbenchApp from '../src/WorkbenchApp.vue';
import { HOST_KEY, type HostEnv } from '../src/context/host.js';

const UI_SRC_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');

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

    for (const label of ['全部', '已有视频', '确认无投稿', '缺粉丝数', '特别关注']) {
      expect(html).toContain(label);
    }
    expect(html).not.toContain('抓取失败');
    expect(html).not.toContain('从未抓过');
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
      getGroupSnapshots: async () => [],
      saveGroupSnapshot: async () => {},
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
      followUser: async ({ fid }) => ({ fid, status: 'followed' }),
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

  it('distinguishes no-upload, fail (with errorCode), and pending in UpCardList (M5-2)', async () => {
    const ups: UpSummary[] = [
      {
        mid: 201,
        uname: '安静零投稿UP',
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
      {
        mid: 202,
        uname: '失联风控测试UP',
        face: '',
        sign: '',
        origTag: 0,
        special: false,
        fans: null,
        status: 'fail',
        emptyKind: 'blocked',
        error: '请求被风控拦截',
        errorCode: -412,
        videoCount: 0,
        taggedCount: 0,
        missingTname: false,
        hasPubdate: false,
        latestAt: 0,
        fetchedAt: 1700000000,
      },
      {
        mid: 203,
        uname: '未抓UP',
        face: '',
        sign: '',
        origTag: 0,
        special: false,
        fans: null,
        status: 'pending',
        videoCount: 0,
        taggedCount: 0,
        missingTname: false,
        hasPubdate: false,
        latestAt: 0,
        fetchedAt: 0,
      },
    ];
    const items: ClassifyResult[] = ups.map((u) => ({
      mid: u.mid,
      uname: u.uname,
      face: '',
      primary: '未抓到视频',
      secondary: [],
      status: 'nodata',
      scores: [],
      reason: '该 UP 没有取到任何视频数据（可能无投稿或请求失败）',
      videoCount: 0,
    }));

    const html = await renderComp(UpCardList, {
      items,
      ups,
      categories: [{ name: '科技', keywords: ['AI'] }],
    });
    expect(html).toContain('确认无投稿（0 投稿）');
    expect(html).toContain('抓取失败（-412）：请求被风控拦截');
    expect(html).toContain('bf-err-text');
    expect(html).toContain('尚未抓取视频数据，请先在抓取或数据检查页抓取');
    expect(html).not.toContain('可能无投稿或请求失败');
  });

  it('locks StepCrawlPanel and StepInspectPanel remote search when otherBusy=true (M5-4)', async () => {
    const crawlHtml = await renderComp(StepCrawlPanel, {
      config: { scope: 'auto', mode: 'standard', speed: 'normal', recentN: 5, hotN: 5, limit: 0, ttlHours: 0, withInfo: true, withTname: false },
      stats: { ups: 2, withVideos: 1, videos: 5, failed: 0, noUpload: 0, missingTids: 1 },
      planSummary: '预计 1 个',
      running: false,
      syncing: false,
      tidsRunning: false,
      otherBusy: true,
      darkOverlay: false,
      supportsKeepAwake: false,
      progress: { done: 0, total: 0, ok: 0, filled: 0, fail: 0, skipped: 0, phase: '就绪' },
      tidsProgress: { done: 0, total: 0, ok: 0, fail: 0 },
      logs: [],
    });
    expect(crawlHtml).toMatch(/<select[^>]*disabled/);
    expect(crawlHtml).toMatch(/disabled[^>]*>重新拉取关注列表/);
    expect(crawlHtml).toMatch(/disabled[^>]*>开始抓取/);

    const inspectHtml = await renderComp(StepInspectPanel, {
      config: { scope: 'auto', mode: 'standard', speed: 'normal', recentN: 5, hotN: 5, limit: 0, ttlHours: 0, withInfo: true, withTname: false },
      ups: [],
      filteredUps: [],
      filter: 'all',
      searchQuery: '测试关键词',
      counts: { all: 0, videos: 0, noUpload: 0, fail: 0, pending: 0, noFans: 0, special: 0 },
      running: false,
      fansRunning: false,
      searchingRemote: false,
      otherBusy: true,
      channelOk: true,
      activeMid: null,
      progress: { done: 0, total: 0, ok: 0, fail: 0, phase: '就绪' },
      estimatedRequests: 0,
    });
    expect(inspectHtml).toMatch(/disabled[^>]*>从 B 站关注中搜索补充/);
  });

  it('enforces CSS grid start alignment, responsive cascade order, and UpCardList watch on props.ups (M5-1/M5-3/M5-5)', () => {
    const responsiveCss = readFileSync(join(UI_SRC_DIR, 'styles', 'responsive.css'), 'utf8');
    const inspectCss = readFileSync(join(UI_SRC_DIR, 'styles', 'inspect.css'), 'utf8');
    expect(responsiveCss).toMatch(/\.bf-cards\s*\{[^}]*align-items:\s*start;/);
    expect(inspectCss).not.toContain('.bf-steps');
    expect(inspectCss).not.toContain('.bf-btn-xs');
    expect(responsiveCss.indexOf('.bf-btn-xs')).toBeGreaterThan(responsiveCss.indexOf('.bf-btn {'));
    const mediaPart = responsiveCss.slice(responsiveCss.lastIndexOf('@media (max-width: 767px)'));
    expect(mediaPart).toContain('.bf-steps');
    expect(mediaPart).toContain('.bf-step');
    expect(mediaPart).toContain('.bf-btn.bf-btn-xs');

    const cardListSrc = readFileSync(join(UI_SRC_DIR, 'components', 'UpCardList.vue'), 'utf8');
    const expandedSrc = readFileSync(join(UI_SRC_DIR, 'composables', 'useExpandedVideos.ts'), 'utf8');
    expect(cardListSrc).toContain('() => props.ups');
    expect(cardListSrc).toContain('useExpandedVideos');
    expect(cardListSrc).not.toContain('() => props.items,');
    expect(expandedSrc).toContain('fetchSeq');
    expect(expandedSrc).toContain('clearAllCaches');
  });

  it('invalidates collapsed video cache on ups update and resets expanded state when ups cleared (M5-7)', async () => {
    const mkUp = (mid: number, fetchedAt: number): UpSummary => ({
      mid,
      uname: `UP-${mid}`,
      face: '',
      sign: '',
      origTag: 0,
      special: false,
      fans: 100,
      status: 'ok',
      videoCount: 1,
      taggedCount: 1,
      missingTname: false,
      hasPubdate: true,
      latestAt: 1700000000,
      fetchedAt,
    });
    const mkVid = (title: string): VideoItem => ({
      bvid: `BV-${title}`,
      title,
      play: 10,
      pubdate: 1700000000,
      tname: '科技',
      source: 'recent',
      tags: ['AI'],
    });

    let version = 1;
    const loadSpy = vi.fn(async (mid: number) => [mkVid(`${mid}-v${version}`)]);
    const ups = ref<UpSummary[]>([mkUp(10, 100), mkUp(20, 100)]);

    const scope = effectScope();
    const state = scope.run(() =>
      useExpandedVideos({
        ups: () => ups.value,
        load: loadSpy,
      })
    )!;

    try {
      // 1. 展开 10 和 20 → 各加载一次
      await state.toggle(10);
      await state.toggle(20);
      expect(loadSpy).toHaveBeenCalledTimes(2);
      expect(state.videosMap[10]?.[0]?.title).toBe('10-v1');
      expect(state.videosMap[20]?.[0]?.title).toBe('20-v1');

      // 2. 收起 10（保持 20 展开）
      await state.toggle(10);
      expect(state.expanded.value.has(10)).toBe(false);

      // 3. 底层 ups 数据更新（如重抓后 refreshLocal）
      version = 2;
      ups.value = [mkUp(10, 200), mkUp(20, 200)];
      await nextTick();
      // 等待异步刷新展开项 20 完成
      await new Promise((r) => setTimeout(r, 10));

      // 已收起的 10 缓存必须被失效删除，且未展开时不主动发请求；展开的 20 已刷新到 v2
      expect(state.videosMap[10]).toBeUndefined();
      expect(state.videosMap[20]?.[0]?.title).toBe('20-v2');
      expect(loadSpy).toHaveBeenCalledTimes(3);

      // 4. 再次展开 10 → 必须重新调用 load 取到最新 v2 数据
      await state.toggle(10);
      expect(loadSpy).toHaveBeenCalledTimes(4);
      expect(state.videosMap[10]?.[0]?.title).toBe('10-v2');

      // 5. 清空缓存 ups = [] → 展开态与全部视频缓存一并清空
      ups.value = [];
      await nextTick();
      expect(state.expanded.value.size).toBe(0);
      expect(Object.keys(state.videosMap)).toHaveLength(0);
    } finally {
      scope.stop();
    }
  });
});
