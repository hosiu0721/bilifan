import { describe, expect, it, vi } from 'vitest';
import type { UpRecord } from '@bilifan/host-contract';
import {
  buildWebAiExportShards,
  buildWebAiPrompt,
  canReplay,
  clampWebAiShardSize,
  diffCrossAccountPlan,
  parseCloneSourceJson,
  parseWebAiImportFiles,
  runCrossAccountClone,
  WEB_AI_SCHEMA,
  WRITE_COMMANDS,
} from '../src/index.js';

function makeUp(mid: number, uname: string): UpRecord {
  return {
    mid,
    uname,
    face: 'https://i0.hdslb.com/a.jpg',
    sign: `${uname} 的简介`,
    origTag: 0,
    special: false,
    videoCount: 2,
    status: 'ok',
    fetchedAt: 1,
    fans: 1000,
    taggedCount: 2,
    missingTname: false,
    hasPubdate: false,
    latestAt: 0,
    tids: [{ tid: 36, name: '知识', count: 5 }],
    videos: [
      { bvid: `BV1${mid}`, title: `${uname} 第一期视频`, play: 0, pubdate: 0, tname: '知识', source: 'recent', tags: ['教程', '数码'] },
      { bvid: `BV2${mid}`, title: `${uname} 第二期视频`, play: 0, pubdate: 0, tname: '知识', source: 'recent', tags: ['教程', '评测'] },
    ],
  };
}

describe('M6-2 core: D20 web-llm-json & D22 cross-account + followUser 0-replay', () => {
  it('marks followUser as strict 0-replay in WRITE_COMMANDS & canReplay', () => {
    expect(WRITE_COMMANDS.has('followUser')).toBe(true);
    expect(canReplay('followUser', -995)).toBe(false);
    expect(canReplay('followUser', -352)).toBe(false);
    expect(canReplay('followUser', -992)).toBe(false);
    expect(canReplay('followings', -993)).toBe(true);
  });

  it('builds compact web-ai JSON shards within clamped shardSize and strict prompt', () => {
    const ups = Array.from({ length: 85 }, (_, i) => makeUp(1000 + i, `UP_${i}`));
    expect(clampWebAiShardSize(10)).toBe(40);
    expect(clampWebAiShardSize(200)).toBe(120);
    expect(clampWebAiShardSize(undefined)).toBe(80);

    const shards = buildWebAiExportShards({
      ups,
      allowedCategories: ['科技数码', '知识科普', '未分类', '科技数码'],
      shardSize: 40,
    });
    expect(shards).toHaveLength(3);
    expect(shards[0]?.schema).toBe(WEB_AI_SCHEMA);
    expect(shards[0]?.shardIndex).toBe(1);
    expect(shards[0]?.totalShards).toBe(3);
    expect(shards[0]?.allowedCategories).toEqual(['科技数码', '知识科普']);
    expect(shards[0]?.items).toHaveLength(40);
    expect(shards[2]?.items).toHaveLength(5);

    const first = shards[0]!.items[0]! as unknown as Record<string, unknown>;
    expect(first.face).toBeUndefined();
    expect(first.videos).toBeUndefined();
    expect(first.topTags).toEqual(['教程', '评测', '数码']);
    expect(first.sampleTitles).toEqual(['UP_0 第一期视频', 'UP_0 第二期视频']);

    const prompt = buildWebAiPrompt(['科技数码', '知识科普']);
    expect(prompt).toContain('科技数码');
    expect(prompt).toContain('未分类');
    expect(prompt).toContain(WEB_AI_SCHEMA);
  });

  it('enforces Strict Mode A when parsing multiple fenced web-ai JSON responses', () => {
    const known = [
      { mid: 1, uname: 'A' },
      { mid: 2, uname: 'B' },
      { mid: 3, uname: 'C' },
    ];
    const preview = parseWebAiImportFiles(
      [
        {
          filename: 'part1.json',
          text: [
            '好的，以下是分类结果：',
            '```json',
            JSON.stringify({
              schema: WEB_AI_SCHEMA,
              results: [
                { mid: 1, category: '科技数码', reason: '讲手机' },
                { mid: 2, category: '自创神秘分类', reason: '乱写的' },
                { mid: 999, category: '科技数码', reason: '不在关注列表' },
              ],
            }),
            '```',
          ].join('\n'),
        },
        {
          filename: 'part2.json',
          text: JSON.stringify([
            { mid: 1, category: '知识科普', reason: '纠偏去重' },
            { mid: 3, category: '未分类', reason: '不确定' },
          ]),
        },
      ],
      known,
      ['科技数码', '知识科普']
    );

    expect(preview.accepted).toEqual([
      { mid: 1, uname: 'A', category: '知识科普', reason: '纠偏去重' },
    ]);
    expect(preview.skippedUnclassified).toEqual([
      { mid: 3, uname: 'C', category: '未分类', reason: '不确定' },
    ]);
    expect(preview.dedupedCount).toBe(1);
    expect(preview.unknownMids).toEqual([999]);
    expect(preview.rejectedUnknown).toEqual([
      { mid: 2, uname: 'B', category: '自创神秘分类', reason: '乱写的', filename: 'part1.json' },
    ]);
  });

  it('parses bilifan/1 & bilifan-results in memory and diffs against live target followings', () => {
    const parsedBundle = parseCloneSourceJson(
      JSON.stringify({
        schema: 'bilifan/1',
        account: { mid: 88, uname: '旧号', face: '' },
        followings: {
          total: 2,
          pages: 1,
          ts: 1,
          list: [
            { mid: 101, uname: 'U1', face: '', sign: '', mtime: 1, tag: [10], special: 1 },
            { mid: 102, uname: 'U2', face: '', sign: '', mtime: 1, tag: [] },
          ],
        },
        ups: [makeUp(101, 'U1'), makeUp(102, 'U2')],
        categories: [
          { name: '知识', keywords: ['知识'] },
          { name: '游戏', keywords: ['游戏'] },
        ],
        assignments: { '101': '知识', '102': '游戏' },
      })
    );
    expect(parsedBundle.format).toBe('bilifan/1');
    expect(parsedBundle.items.find((i) => i.mid === 101)?.special).toBe(true);

    const parsedResults = parseCloneSourceJson(
      JSON.stringify({
        results: [{ mid: 103, uname: 'U3', primary: '科技', special: false }],
      })
    );
    expect(parsedResults.format).toBe('bilifan-results');

    const plan = diffCrossAccountPlan(
      [...parsedBundle.items, ...parsedResults.items],
      [{ mid: 101 }],
      [{ tagid: 77, name: '知识' }],
      new Set([103])
    );
    expect(plan.summary).toEqual({ total: 3, needFollow: 1, groupOnly: 1, alreadyDone: 1 });
    expect(plan.groups.find((g) => g.category === '知识')?.existingTagid).toBe(77);
    expect(plan.groups.find((g) => g.category === '游戏')?.existingTagid).toBeNull();
  });

  it('runs cross-account clone with quota cap, syncSpecial=false by default, 0-replay, and risk stop', async () => {
    const plan = diffCrossAccountPlan(
      [
        { mid: 201, uname: 'A', category: '知识', special: true },
        { mid: 202, uname: 'B', category: '知识', special: false },
        { mid: 203, uname: 'C', category: '科技', special: false },
      ],
      [],
      [{ tagid: 12, name: '知识' }]
    );

    const followedCalls: number[] = [];
    const setGroupCalls: Array<{ fids: number[]; tagid: number | string | number[] }> = [];
    const doneMids: number[] = [];

    const quotaRes = await runCrossAccountClone(plan, {
      maxNewFollows: 2,
      syncSpecial: false,
      delayRangeMs: [10, 10],
      onlineGroups: [{ tagid: 12, name: '知识' }],
      followUser: async (fid) => {
        followedCalls.push(fid);
        return { fid, status: 'followed' };
      },
      createGroup: async () => ({ tagid: 99 }),
      setGroup: async (fids, tagid) => {
        setGroupCalls.push({ fids, tagid });
      },
      sleep: async () => {},
      onDoneMid: (mid) => doneMids.push(mid),
    });

    expect(quotaRes.stoppedReason).toBe('quota');
    expect(quotaRes.followedCount).toBe(2);
    expect(followedCalls).toEqual([201, 202]);
    // syncSpecial=false 时不会写入 [-10, 12]
    expect(setGroupCalls).toEqual([{ fids: [201, 202], tagid: 12 }]);
    expect(doneMids).toEqual([201, 202]);

    // 验证风控错误立即中止且写命令绝不重放，同时 onFollowedMid 仅记录实际已关注成功的 mid
    const followedMidsMidway: number[] = [];
    const riskFollow = vi.fn(async (fid: number) => {
      if (fid === 202) throw Object.assign(new Error('触发风控'), { code: -412 });
      return { fid, status: 'followed' as const };
    });
    const riskGroup = vi.fn(async () => {});
    const riskRes = await runCrossAccountClone(plan, {
      syncSpecial: true,
      delayRangeMs: [5, 5],
      onlineGroups: [{ tagid: 12, name: '知识' }],
      followUser: riskFollow,
      createGroup: async () => ({ tagid: 99 }),
      setGroup: riskGroup,
      sleep: async () => {},
      onFollowedMid: (mid) => followedMidsMidway.push(mid),
    });
    expect(riskRes.ok).toBe(false);
    expect(riskRes.stoppedReason).toBe('risk');
    expect(riskFollow).toHaveBeenCalledTimes(2);
    expect(riskGroup).not.toHaveBeenCalled();
    expect(followedMidsMidway).toEqual([201]);
  });
});
