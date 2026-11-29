import { describe, expect, it } from 'vitest';
import type { BiliRelationTag, RawFollowing } from '@bilifan/host-contract';
import { syncFollowingsAdaptive } from '../src/index.js';

const noSleep = async () => {};
const makeList = (from: number, count: number, extra: Partial<RawFollowing> = {}): RawFollowing[] =>
  Array.from({ length: count }, (_, i) => ({
    mid: from + i,
    uname: `UP${from + i}`,
    face: 'http://i0.hdslb.com/bfs/face/x.jpg',
    ...extra,
  }));

describe('syncFollowingsAdaptive (D17)', () => {
  it('runs zero extra requests when total < 2000 and primary path is not truncated', async () => {
    const calls: string[] = [];
    const res = await syncFollowingsAdaptive({
      sleep: noSleep,
      fetchFollowings: async ({ pn, order, orderType }) => {
        calls.push(`followings:${pn}:${order}:${orderType}`);
        return {
          total: 80,
          list: pn === 1 ? makeList(1, 50) : makeList(51, 30),
        };
      },
      fetchGroups: async () => {
        calls.push('groups');
        return [];
      },
      fetchTagMembers: async ({ tagid }) => {
        calls.push(`tag:${tagid}`);
        return { list: [] };
      },
    });

    expect(res.list).toHaveLength(80);
    expect(res.truncated).toBe(false);
    expect(res.warning).toBeUndefined();
    expect(calls).toEqual(['followings:1:desc:attention', 'followings:2:desc:attention']);
  });

  it('expands via bidirectional time order and tag groups when >= 2000 or truncated, preserving special=1', async () => {
    const calls: string[] = [];
    const groups: BiliRelationTag[] = [
      { tagid: 101, name: '游戏', count: 2 },
      { tagid: 102, name: '空组', count: 0 },
    ];
    const res = await syncFollowingsAdaptive({
      ps: 50,
      sleep: noSleep,
      fetchFollowings: async ({ pn, order, orderType }) => {
        calls.push(`followings:${pn}:${order}:${orderType}`);
        if (orderType === 'attention') {
          // 模拟总关注 2004，但 attention 只吐出前 2 条后停滞截断
          return pn === 1 ? { total: 2004, list: makeList(1, 2, { tag: [101] }) } : { total: 2004, list: [] };
        }
        if (orderType === '' && order === 'desc') {
          return pn === 1 ? { total: 2004, list: makeList(2, 2) } : { total: 2004, list: [] };
        }
        if (orderType === '' && order === 'asc') {
          return pn === 1 ? { total: 2004, list: makeList(4, 1) } : { total: 2004, list: [] };
        }
        return { total: 2004, list: [] };
      },
      fetchGroups: async () => {
        calls.push('groups');
        return groups;
      },
      fetchTagMembers: async ({ tagid }) => {
        calls.push(`tag:${tagid}`);
        if (tagid === 101) return { list: makeList(1, 2, { tag: null }) };
        if (tagid === -10) return { list: [{ mid: 5, uname: '特关UP', face: '//i1.hdslb.com/5.jpg', tag: null }] };
        if (tagid === 0) return { list: [{ mid: 6, uname: '默认组UP', face: '', tag: null }] };
        return { list: [] };
      },
    });

    expect(calls).toContain('followings:1:desc:');
    expect(calls).toContain('followings:1:asc:');
    expect(calls).toContain('groups');
    expect(calls).toContain('tag:101');
    expect(calls).not.toContain('tag:102');
    expect(calls).toContain('tag:-10');
    expect(calls).toContain('tag:0');

    expect(res.list.map((u) => u.mid).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6]);
    // 保留非空 tag 与 https 归一化
    const u1 = res.list.find((u) => u.mid === 1)!;
    expect(u1.tag).toEqual([101]);
    expect(u1.face).toBe('https://i0.hdslb.com/bfs/face/x.jpg');
    // 由 -10 分组补充到的 UP 反向标记 special=1
    const u5 = res.list.find((u) => u.mid === 5)!;
    expect(u5.special).toBe(1);
    expect(u5.face).toBe('https://i1.hdslb.com/5.jpg');
    // 仍不足 2004 人时标记 truncated 与告警语
    expect(res.truncated).toBe(true);
    expect(res.warning).toContain('6 / 2004');
  });

  it('stops before expansion layers when shouldStop is triggered', async () => {
    let stop = false;
    const calls: string[] = [];
    const res = await syncFollowingsAdaptive({
      sleep: noSleep,
      shouldStop: () => stop,
      fetchFollowings: async ({ orderType }) => {
        calls.push(orderType);
        stop = true;
        return { total: 2500, list: makeList(1, 50) };
      },
      fetchGroups: async () => {
        calls.push('groups');
        return [];
      },
      fetchTagMembers: async () => ({ list: [] }),
    });
    expect(res.stopped).toBe(true);
    expect(calls).toEqual(['attention']);
  });
});
