import { describe, expect, it, vi } from 'vitest';
import {
  buildCloneSourceFromResults,
  buildCloneSourceFromSnapshot,
  buildWritePlan,
  captureOnlineCloneSource,
  DEFAULT_GROUP_NAME,
  diffCrossAccountPlan,
  NO_CREATE_GROUP_NAMES,
  parseCloneSourceJson,
  pruneInvalidAssignments,
  runCrossAccountClone,
  UNCLASSIFIED,
} from '../src/index.js';

describe('M7 core: D26 UNCLASSIFIED/pruneInvalidAssignments & D27 cross-account-source S1/S2/S3', () => {
  it('D26: includes 已注销 in UNCLASSIFIED, skips it in write plan, and allows explicit 未分类 in pruneInvalidAssignments', () => {
    expect(UNCLASSIFIED.has('未分类')).toBe(true);
    expect(UNCLASSIFIED.has('未抓到视频')).toBe(true);
    expect(UNCLASSIFIED.has('已注销')).toBe(true);

    const plan = buildWritePlan([
      { name: '游戏', items: [{ mid: 1 }] },
      { name: '已注销', items: [{ mid: 2 }] },
    ]);
    expect(plan.rows.find((r) => r.category === '游戏')?.target).toBe('new');
    expect(plan.rows.find((r) => r.category === '已注销')?.target).toBe('skip');

    const pruned = pruneInvalidAssignments(
      { '1': ['未分类'], '2': ['已删旧分组'], '3': ['游戏'] },
      [{ name: '游戏' }],
      { prune: true }
    );
    expect(pruned.assignments).toEqual({ '1': ['未分类'], '3': ['游戏'] });
    expect(pruned.pruned).toBe(1);
    expect(pruned.staleNames).toEqual(['已删旧分组']);
  });

  it('D27 S2: infers categories via classifyUp for bilifan/1 bundles without assignments and parses group-snapshot/1', () => {
    const bundleText = JSON.stringify({
      schema: 'bilifan/1',
      account: { mid: 1001, uname: '源号', face: '' },
      categories: [
        { name: '科技数码', keywords: ['显卡', '评测'] },
        { name: '游戏', keywords: ['单机'] },
      ],
      assignments: { '12': '未分类' },
      followings: {
        total: 3,
        pages: 1,
        ts: 1,
        list: [
          { mid: 11, uname: '极客', face: '', sign: '', mtime: 1, tag: [], special: 1 },
          { mid: 12, uname: '人工未分类', face: '', sign: '', mtime: 1, tag: [] },
          { mid: 13, uname: '无视频路人', face: '', sign: '', mtime: 1, tag: [] },
        ],
      },
      ups: [
        {
          mid: 11,
          uname: '极客',
          videos: [{ bvid: 'BV1', title: 'RTX 显卡深度评测', play: 100, pubdate: 1, tname: '数码', source: 'recent', tags: ['评测'] }],
        },
        {
          mid: 12,
          uname: '人工未分类',
          videos: [{ bvid: 'BV2', title: '单机攻略', play: 100, pubdate: 1, tname: '游戏', source: 'recent', tags: ['单机'] }],
        },
        { mid: 13, uname: '无视频路人', videos: [] },
      ],
    });

    const parsedBundle = parseCloneSourceJson(bundleText);
    expect(parsedBundle.format).toBe('bilifan/1');
    expect(parsedBundle.items).toEqual([
      { mid: 11, uname: '极客', category: '科技数码', special: true },
      { mid: 12, uname: '人工未分类', category: '未分类', special: false },
      { mid: 13, uname: '无视频路人', category: DEFAULT_GROUP_NAME, special: false },
    ]);

    const snapParsed = buildCloneSourceFromSnapshot({
      schema: 'bilifan-group-snapshot/1',
      createdAt: '2026-12-01T00:00:00Z',
      me: { mid: 777, uname: '快照号', face: '' },
      groups: [{ tagid: 88, name: 'ACG', count: 1 }],
      members: [
        { mid: 21, uname: 'UP21', origTag: 88, special: true },
        { mid: 22, uname: 'UP22', origTag: 0, special: false },
      ],
    });
    expect(snapParsed.format).toBe('bilifan-group-snapshot/1');
    expect(snapParsed.sourceAccount).toEqual({ mid: 777, uname: '快照号' });
    expect(snapParsed.items).toEqual([
      { mid: 21, uname: 'UP21', category: 'ACG', special: true },
      { mid: 22, uname: 'UP22', category: DEFAULT_GROUP_NAME, special: false },
    ]);
  });

  it('D27 S1/S3 & no-create DEFAULT_GROUP_NAME: builds results/online sources and never creates 默认分组 on Bilibili', async () => {
    const s1 = buildCloneSourceFromResults(
      [
        { mid: 31, uname: 'A', face: '', primary: '游戏', secondary: [], status: 'ok', scores: [], reason: '' },
        { mid: 32, uname: 'B', face: '', primary: '未抓到视频', secondary: [], status: 'nodata', scores: [], reason: '' },
      ],
      [{ mid: 31, special: true, origTag: 0 }, { mid: 32, special: false, origTag: 0 }],
      { mid: 55, uname: '工作台号', face: '' }
    );
    expect(s1.items).toEqual([
      { mid: 31, uname: 'A', category: '游戏', special: true },
      { mid: 32, uname: 'B', category: '未抓到视频', special: false },
    ]);

    const s3 = await captureOnlineCloneSource({
      self: async () => ({ isLogin: true, mid: 888, uname: '线上源号' }),
      groups: async () => [
        { tagid: -10, name: '特别关注', count: 1 },
        { tagid: 50, name: '知识', count: 1 },
      ],
      followings: async () => ({
        total: 2,
        list: [
          { mid: 41, uname: '在线A', face: '', tag: [50], special: 1 },
          { mid: 42, uname: '在线B', face: '', tag: [], special: 0 },
        ],
      }),
      relationTagMembers: async () => ({ list: [] }),
      sleep: async () => {},
    });
    expect(s3.format).toBe('online-capture');
    expect(s3.items).toEqual([
      { mid: 41, uname: '在线A', category: '知识', special: true },
      { mid: 42, uname: '在线B', category: DEFAULT_GROUP_NAME, special: false },
    ]);

    expect(NO_CREATE_GROUP_NAMES.has(DEFAULT_GROUP_NAME)).toBe(true);
    const plan = diffCrossAccountPlan(s3.items, [], []);
    const createGroupSpy = vi.fn(async (name: string) => ({ tagid: name === '知识' ? 501 : 999 }));
    const followSpy = vi.fn(async (fid: number) => ({ fid, status: 'followed' as const }));
    const setGroupSpy = vi.fn(async () => {});
    const createdEvents: Array<{ category: string; tagid: number }> = [];
    const res = await runCrossAccountClone(plan, {
      syncSpecial: false,
      delayRangeMs: [5, 5],
      followUser: followSpy,
      createGroup: createGroupSpy,
      setGroup: setGroupSpy,
      sleep: async () => {},
      onGroupCreated: (g) => createdEvents.push(g),
    });
    expect(res.ok).toBe(true);
    expect(followSpy).toHaveBeenCalledTimes(2);
    expect(createGroupSpy).toHaveBeenCalledTimes(1);
    expect(createGroupSpy).toHaveBeenCalledWith('知识');
    expect(createdEvents).toEqual([{ category: '知识', tagid: 501 }]);
  });
});
