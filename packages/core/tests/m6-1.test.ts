import { describe, expect, it } from 'vitest';
import {
  BiliApi,
  Limiter,
  TID_NAME_MAP,
  W,
  captureOnlineGroupSnapshot,
  classifyUp,
  parseCategories,
  resolveVideoTname,
  restoreGroupSnapshot,
  runWriteback,
  validateGroupSnapshot,
} from '../src/index.js';
import type { GroupSnapshot } from '@bilifan/host-contract';

describe('M6-1 core: D18 static tid map, weight tuning, and tnameV2 fallback', () => {
  it('resolves video tname zero-request via rawTname -> upTids -> TID_NAME_MAP and fills in spaceVideosInfo', async () => {
    expect(TID_NAME_MAP[17]).toBe('单机游戏');
    expect(resolveVideoTname(17, '自定义区', [{ tid: 17, name: '单机', count: 5 }])).toBe('自定义区');
    expect(resolveVideoTname(17, '', [{ tid: 17, name: '单机游戏UP区', count: 5 }])).toBe('单机游戏UP区');
    expect(resolveVideoTname(231, '', [])).toBe('计算机技术');
    expect(resolveVideoTname(999999, '', [])).toBe('');

    const api = new BiliApi();
    api.get = (async () => ({
      list: {
        vlist: [
          { bvid: 'BV1a', title: '内核', play: 100, created: 1700000000, typeid: 231, tname: '' },
          { bvid: 'BV1b', title: '生活', play: 50, created: 1700000000, typeid: 160, tname: '' },
        ],
        tlist: { 231: { tid: 231, count: 3, name: '计算机' } },
      },
      page: { count: 2 },
    })) as unknown as BiliApi['get'];

    const res = await api.spaceVideosInfo(123);
    expect(res.list[0]?.tname).toBe('计算机');
    expect(res.list[1]?.tname).toBe('生活');
  });

  it('uses lowered tname weight 1.8 and resolves empty tname from typeid/upTids during classifyUp', () => {
    expect(W.tname).toBe(1.8);
    expect(W.tag).toBe(3.0);
    expect(W.title).toBe(1.5);

    const cats = parseCategories('科技数码: 计算机技术, 数码\n日常: 日常');
    const r = classifyUp(
      {
        mid: 55,
        uname: '老缓存UP',
        tids: [{ tid: 231, name: '计算机技术', count: 10 }],
        videos: [
          { bvid: 'BVold', title: '随便聊聊', play: 500, pubdate: 1700000000, tname: '', typeid: 231, source: 'recent', tags: [] },
        ],
      },
      cats,
      { threshold: 0.1 }
    );
    expect(r.primary).toBe('科技数码');
  });
});

describe('M6-1 core: D19 dual-limiter & adaptive backoff', () => {
  it('supports jitterRatio and reportOutcome backoff/recovery in Limiter and dual-queue config in BiliApi', () => {
    const lim = new Limiter({ interval: 100, concurrency: 2, jitterRatio: 0.3 });
    expect(lim.jitterRatio).toBe(0.3);
    expect(lim.penaltyMs).toBe(0);

    lim.reportOutcome({ ms: 3000, risk: false });
    expect(lim.penaltyMs).toBe(300);
    lim.reportOutcome({ ms: 100, risk: true });
    expect(lim.penaltyMs).toBe(600);
    lim.reportOutcome({ ms: 200, risk: false });
    expect(lim.penaltyMs).toBe(300);
    lim.reportOutcome({ ms: 200, risk: false });
    lim.reportOutcome({ ms: 200, risk: false });
    expect(lim.penaltyMs).toBe(75);
    lim.reportOutcome({ ms: 200, risk: false });
    expect(lim.penaltyMs).toBe(0);

    const api = new BiliApi();
    api.configureLimiters({ interval: 600, concurrency: 1 });
    expect(api.limiter.concurrency).toBe(1);
    expect(api.lightLimiter.concurrency).toBe(2);
    expect(api.lightLimiter.interval).toBe(330);

    api.configureLimiters({ interval: 180, concurrency: 3 });
    expect(api.limiter.concurrency).toBe(2);
    expect(api.lightLimiter.concurrency).toBe(4);
    expect(api.lightLimiter.interval).toBe(99);
  });
});

describe('M6-1 core: D21 -10 special follow preservation & online group snapshot restore', () => {
  it('formats comma tagids in setUsersGroup and preserves -10 for special UPs in runWriteback', async () => {
    const postCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
    const api = new BiliApi({ getCookie: (n) => (n === 'bili_jct' ? 'csrf123' : '') });
    api.post = (async (path: string, body: Record<string, unknown>) => {
      postCalls.push({ path, body });
      return {};
    }) as unknown as BiliApi['post'];

    await api.setUsersGroup([1, 2], [-10, 207542]);
    expect(postCalls[0]?.body.tagids).toBe('-10,207542');

    const moveLog: Array<{ fids: number[]; tagid: number | string | number[] }> = [];
    const res = await runWriteback(
      [{ category: '科技', target: '555', fids: [10, 11, 12] }],
      {
        createGroup: async () => ({ tagid: 555 }),
        setGroup: async (fids, tagid) => {
          moveLog.push({ fids, tagid });
          return {};
        },
        getOrigTag: () => 0,
        isSpecial: (mid) => mid === 11,
        sleep: async () => {},
      }
    );
    expect(res.ok).toBe(true);
    expect(res.moved).toBe(3);
    expect(moveLog).toEqual([
      { fids: [10, 12], tagid: 555 },
      { fids: [11], tagid: [-10, 555] },
    ]);
  });

  it('captures online group snapshot and restores missing groups & -10 without deleting any group', async () => {
    const snap = await captureOnlineGroupSnapshot(
      {
        self: async () => ({ isLogin: true, mid: 1, uname: 'me', face: '' }),
        groups: async () => [
          { tagid: -10, name: '特别关注', count: 1 },
          { tagid: 100, name: '老游戏组', count: 2 },
        ],
        relationTagMembers: async ({ tagid }) => {
          if (tagid === -10) return { list: [{ mid: 201, uname: '特关游戏UP', face: '' }] };
          if (tagid === 100) {
            return {
              list: [
                { mid: 201, uname: '特关游戏UP', face: '' },
                { mid: 202, uname: '普通游戏UP', face: '' },
              ],
            };
          }
          return { list: [] };
        },
        delayMs: 0,
      },
      [{ mid: 203, uname: '默认分组UP', removed: false }]
    );

    expect(validateGroupSnapshot(snap).ok).toBe(true);
    expect(snap.members.find((m) => m.mid === 201)).toEqual({
      mid: 201,
      uname: '特关游戏UP',
      origTag: 100,
      special: true,
    });
    expect(snap.members.find((m) => m.mid === 203)?.origTag).toBe(0);

    // 模拟线上已丢失 100 号组：复原时仅新建缺失组并移回，绝不删任何现有组
    const created: string[] = [];
    const moves: Array<{ fids: number[]; tagid: number | string | number[] }> = [];
    const restored = await restoreGroupSnapshot(snap as GroupSnapshot, {
      groups: async () => [{ tagid: 999, name: '后来新建的组', count: 1 }],
      createGroup: async (name) => {
        created.push(name);
        return { name, tagid: 888 };
      },
      setGroup: async (fids, tagid) => {
        moves.push({ fids, tagid });
        return {};
      },
      sleep: async () => {},
      delayMs: 0,
      createDelayMs: 0,
    });

    expect(restored.ok).toBe(true);
    expect(created).toEqual(['老游戏组']);
    expect(moves).toEqual([
      { fids: [201], tagid: [-10, 888] },
      { fids: [202], tagid: 888 },
      { fids: [203], tagid: 0 },
    ]);

    // 写命令 0 重放验证：setGroup 失败立即中断，不重试
    let calls = 0;
    const failed = await restoreGroupSnapshot(snap, {
      groups: async () => [{ tagid: 100, name: '老游戏组', count: 2 }],
      createGroup: async () => ({ name: 'x', tagid: 1 }),
      setGroup: async () => {
        calls += 1;
        throw Object.assign(new Error('network'), { code: -993 });
      },
      sleep: async () => {},
      delayMs: 0,
      createDelayMs: 0,
    });
    expect(failed.ok).toBe(false);
    expect(calls).toBe(1);
  });

  it('stops pagination immediately when a page yields zero new mids (M6-1-3)', async () => {
    const tag100Pages: number[] = [];
    const pageData = Array.from({ length: 50 }, (_, i) => ({ mid: 1000 + i, uname: `U${i}`, face: '' }));
    const snap = await captureOnlineGroupSnapshot({
      self: async () => ({ isLogin: true, mid: 1, uname: 'me', face: '' }),
      groups: async () => [{ tagid: 100, name: '满页组', count: 500 }],
      relationTagMembers: async ({ tagid, pn = 1 }) => {
        if (tagid === 100) {
          tag100Pages.push(pn);
          return { list: pageData };
        }
        return { list: [] };
      },
      delayMs: 0,
      maxPagesPerGroup: 50,
    });
    expect(tag100Pages).toEqual([1, 2]);
    expect(snap.members).toHaveLength(50);
  });
});
