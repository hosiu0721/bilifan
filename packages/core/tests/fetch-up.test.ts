import { describe, expect, it } from 'vitest';
import { createUpFetcher, Limiter, normalizeTarget } from '../src/index.js';
import type { FillableApi } from '../src/index.js';
import type { VideoItem, WorkPlanItem } from '@bilifan/host-contract';

const TARGET = normalizeTarget({ mode: 'full', recentN: 5, hotN: 5, tagLimit: 10, withTname: false, withInfo: true });

function makeFillApi() {
  const fans = new Map<string, number>();
  const calls: string[] = [];
  const api: FillableApi & { spaceVideosInfo: NonNullable<FillableApi['spaceVideosInfo']>; calls: string[] } = {
    fans,
    calls,
    limiter: new Limiter({ interval: 0, concurrency: 2 }),
    async spaceVideosInfo(_mid, order) {
      calls.push(`list:${order}`);
      return {
        list: [
          { bvid: 'BV1', title: 't1', play: 100, pubdate: 1790000000, tname: '', source: 'recent', tags: [] },
          { bvid: 'BV2', title: 't2', play: 50, pubdate: 1789000000, tname: '', source: 'hot', tags: [] },
        ],
        count: 2,
        tids: [],
      };
    },
    async videoTags() {
      calls.push('tags');
      return ['游戏'];
    },
    async videoView() {
      return { tname: '动画', tnameV2: '', view: 100 };
    },
    async relationStat(mid) {
      calls.push(`stat:${mid}`);
      fans.set(String(mid), 9999);
      return { mid, fans: 9999 };
    },
  };
  return api;
}

const emptyPlan = (over: Partial<WorkPlanItem>): WorkPlanItem => ({
  action: 'fill',
  reason: '',
  needTags: 0,
  needTname: false,
  needList: false,
  needInfo: false,
  needFans: false,
  needPubdate: false,
  ...over,
});

describe('fetch-up & fill-up', () => {
  it('fills fans and pubdate independently without extra requests, and guards missing videos', async () => {
    const api1 = makeFillApi();
    const r1 = await createUpFetcher(api1).fill(
      { mid: 123, videos: [{ bvid: 'BV1', title: 't', play: 1, tname: '', source: 'recent', tags: ['游戏'], pubdate: 1790000000 }] },
      emptyPlan({ needFans: true }),
      TARGET
    );
    expect(api1.calls).toContain('stat:123');
    expect(api1.calls.some((c) => c.startsWith('list:'))).toBe(false);
    expect(r1.fans).toBe(9999);

    const api2 = makeFillApi();
    const r2 = await createUpFetcher(api2).fill(
      { mid: 456, fans: 12345, videos: [{ bvid: 'BV1', title: 't', play: 1, tname: '', source: 'recent', tags: ['游戏'], pubdate: 0 }] },
      emptyPlan({ needPubdate: true }),
      TARGET
    );
    expect(api2.calls.some((c) => c.startsWith('list:'))).toBe(true);
    expect(api2.calls.some((c) => c.startsWith('stat:'))).toBe(false);
    expect(r2.videos[0]?.pubdate).toBe(1790000000);
    expect(r2.fans).toBe(12345);

    // 摘要说有视频但 videos 为空必须拒覆盖
    await expect(
      createUpFetcher(api2).fill({ mid: 9, videoCount: 5, videos: [] }, emptyPlan({ needTags: 1 }), TARGET)
    ).rejects.toMatchObject({ code: -1000 });
  });

  it('distinguishes true no-upload from blocked/null-count/partial-failure (P1-6)', async () => {
    const makeListApi = (impl: (order: 'pubdate' | 'click') => Promise<{ list: VideoItem[]; count: number | null }>) => ({
      fans: new Map<string, number>(),
      limiter: new Limiter({ interval: 0, concurrency: 2 }),
      async spaceVideosInfo(_mid: number | string, order: 'pubdate' | 'click' = 'pubdate') {
        const res = await impl(order);
        return { ...res, tids: [] };
      },
      async videoTags() {
        return ['游戏'];
      },
      async videoView() {
        return { tname: '', tnameV2: '', view: 0 };
      },
      async relationStat(mid: number | string) {
        return { mid, fans: 1 };
      },
    });

    // 两次都明确返回 count===0 → no-upload
    const noUp = await createUpFetcher(makeListApi(async () => ({ list: [], count: 0 })))(555, { mode: 'standard' });
    expect(noUp.emptyKind).toBe('no-upload');

    // count > 0 但 vlist 空 → 抛 -996
    await expect(
      createUpFetcher(makeListApi(async () => ({ list: [], count: 12 })))(556, { mode: 'standard' })
    ).rejects.toMatchObject({ code: -996 });

    // count=null → 绝不误判为 no-upload
    await expect(
      createUpFetcher(makeListApi(async () => ({ list: [], count: null })))(558, { mode: 'standard' })
    ).rejects.toMatchObject({ code: -996 });

    // 一次 count=0 + 一次超时 -995 → 绝不误判为 no-upload
    await expect(
      createUpFetcher(
        makeListApi(async (order) => {
          if (order === 'pubdate') return { list: [], count: 0 };
          throw Object.assign(new Error('请求超时'), { code: -995 });
        })
      )(701, { mode: 'standard' })
    ).rejects.toMatchObject({ code: -995 });

    // 一次 count=0 + 一次 count=null → 绝不误判为 no-upload
    await expect(
      createUpFetcher(
        makeListApi(async (order) => ({ list: [], count: order === 'pubdate' ? 0 : null }))
      )(703, { mode: 'standard' })
    ).rejects.toMatchObject({ code: -996 });
  });

  it('halts queued tag/tname tasks immediately on circuit breaker (P1-16)', async () => {
    let tagCalls = 0;
    let viewCalls = 0;
    const vids: VideoItem[] = Array.from({ length: 8 }, (_, i) => ({
      bvid: `BV${i + 1}`,
      title: `视频 ${i + 1}`,
      play: 100 + i,
      pubdate: 1790000000,
      tname: '',
      source: 'recent',
      tags: [],
    }));
    const api: FillableApi & { spaceVideosInfo: NonNullable<FillableApi['spaceVideosInfo']> } = {
      fans: new Map(),
      limiter: new Limiter({ interval: 0, concurrency: 1 }),
      async spaceVideosInfo() {
        return { list: vids, count: vids.length, tids: [] };
      },
      async videoTags() {
        tagCalls += 1;
        throw Object.assign(new Error('tag banned'), { code: -412 });
      },
      async videoView() {
        viewCalls += 1;
        throw Object.assign(new Error('view banned'), { code: -412 });
      },
      async relationStat(mid) {
        return { mid, fans: 0 };
      },
    };
    const res = await createUpFetcher(api)(704, { mode: 'full', tagLimit: 8, withTname: true });
    expect(tagCalls).toBe(3);
    expect(viewCalls).toBe(1);
    expect(res.errors.some((e) => /分区补齐失败/.test(e.message))).toBe(true);
  });

  it('fetches relationStat fans by default including no-upload UPs and never blocks on relationStat error (D13)', async () => {
    const statCalls: number[] = [];
    const vids: VideoItem[] = [
      { bvid: 'BV10', title: 'v', play: 50, pubdate: 1790000000, tname: '科技', source: 'recent', tags: [] },
    ];
    const makeApi = (opts: { empty?: boolean; failStat?: boolean } = {}) => {
      const fans = new Map<string, number>();
      return {
        fans,
        limiter: new Limiter({ interval: 0, concurrency: 2 }),
        async spaceVideosInfo() {
          return opts.empty ? { list: [], count: 0, tids: [] } : { list: vids, count: 1, tids: [] };
        },
        async videoTags() {
          return ['AI'];
        },
        async videoView() {
          return { tname: '科技', tnameV2: '', view: 50 };
        },
        async relationStat(mid: number | string) {
          statCalls.push(Number(mid));
          if (opts.failStat) throw Object.assign(new Error('stat timeout'), { code: -995 });
          fans.set(String(mid), 8888);
          return { mid, fans: 8888 };
        },
      };
    };

    // 正常 UP 默认抓粉丝数
    const rNormal = await createUpFetcher(makeApi())(101, { mode: 'standard' });
    expect(rNormal.fans).toBe(8888);
    expect(statCalls).toContain(101);

    // 0 投稿 no-upload UP 同样默认抓粉丝数
    const rNoUp = await createUpFetcher(makeApi({ empty: true }))(102, { mode: 'standard' });
    expect(rNoUp.emptyKind).toBe('no-upload');
    expect(rNoUp.fans).toBe(8888);
    expect(statCalls).toContain(102);

    // withFans: false 时不请求 relationStat
    const beforeLen = statCalls.length;
    const rSkipFans = await createUpFetcher(makeApi())(103, { mode: 'standard', withFans: false });
    expect(rSkipFans.fans).toBeNull();
    expect(statCalls.length).toBe(beforeLen);

    // relationStat 失败仅记入 errors，绝不阻断视频或 no-upload 状态
    const rFailVid = await createUpFetcher(makeApi({ failStat: true }))(104, { mode: 'standard' });
    expect(rFailVid.videos).toHaveLength(1);
    expect(rFailVid.fans).toBeNull();
    expect(rFailVid.errors.some((e) => /粉丝数获取失败/.test(e.message))).toBe(true);

    const rFailEmpty = await createUpFetcher(makeApi({ empty: true, failStat: true }))(105, { mode: 'standard' });
    expect(rFailEmpty.emptyKind).toBe('no-upload');
    expect(rFailEmpty.fans).toBeNull();
    expect(rFailEmpty.errors.some((e) => /粉丝数获取失败/.test(e.message))).toBe(true);
  });
});
