import { describe, expect, it } from 'vitest';
import { planWork, planAll, normalizeTarget, videoStatsOf, MODE_RANK, SCOPES, matchScope } from '../src/index.js';
import type { VideoItem } from '@bilifan/host-contract';

const V = (bvid: string, tags: string[] = [], tname = '', pubdate = 0): VideoItem => ({
  bvid,
  title: 't',
  play: 1,
  pubdate,
  tname,
  source: 'hot',
  tags,
});

const up = (over: Record<string, unknown> = {}) => ({
  mid: 1,
  uname: 'u',
  videos: [] as VideoItem[],
  fetchedAt: Date.now(),
  ...over,
});

describe('workplan', () => {
  it('normalizes target modes, tag limits, and videoStatsOf string-number fields', () => {
    expect([MODE_RANK.lite, MODE_RANK.standard, MODE_RANK.full]).toEqual([0, 1, 2]);
    expect(normalizeTarget({ mode: 'lite' }).tagLimit).toBe(2);
    expect(normalizeTarget({ mode: 'standard' }).tagLimit).toBe(5);
    expect(normalizeTarget({ mode: 'full' }).tagLimit).toBe(10);
    expect(normalizeTarget({ mode: 'xxx' }).mode).toBe('standard');
    expect(normalizeTarget({ mode: 'full', tagLimit: 99 }).tagLimit).toBe(10);
    expect(normalizeTarget().withInfo).toBe(true);
    expect(normalizeTarget({ recentN: 3, hotN: 4 }).wantVideos).toBe(7);

    // P2-3: 兼容字符串数字
    const stStr = videoStatsOf({
      mid: 1,
      videoCount: '5',
      taggedCount: '3',
      missingTname: false,
      hasPubdate: true,
      latestAt: 1700000000,
    });
    expect([stStr.count, stStr.tagged]).toEqual([5, 3]);
    expect(videoStatsOf({ mid: 1, videoCount: '', videos: [V('BV1', ['a'])] }).count).toBe(1);
  });

  it('plans full / fill / skip accurately across modes, no-upload, TTL, and info', () => {
    expect(planWork(up({ videos: [] }), normalizeTarget({ mode: 'full' }))).toMatchObject({
      action: 'full',
      reason: 'empty',
    });

    const liteUp = up({ fetchedMode: 'lite', videos: [V('a', ['x']), V('b', ['y']), V('c', ['z']), V('d')] });
    const pUp = planWork(liteUp, normalizeTarget({ mode: 'standard', withInfo: false }));
    expect(pUp.action).toBe('fill');
    expect(pUp.needTags).toBeGreaterThan(0);
    expect(pUp.needList).toBe(true);
    expect(planWork(liteUp, normalizeTarget({ mode: 'lite', withInfo: false })).action).toBe('skip');

    // no-upload 在 withInfo=false 或已有粉丝数时跳过；默认 withInfo=true 且缺粉丝数时生成 fill(needFans)
    const noUp = up({ emptyKind: 'no-upload', videos: [] });
    expect(planWork(noUp, normalizeTarget({ mode: 'full', withInfo: false }))).toMatchObject({ action: 'skip', reason: 'no-upload' });
    expect(planWork(noUp, normalizeTarget({ mode: 'full' }))).toMatchObject({
      action: 'fill',
      reason: 'info',
      needInfo: true,
      needFans: true,
      needPubdate: false,
    });
    expect(planWork(up({ emptyKind: 'no-upload', videos: [], fans: 0 }), normalizeTarget({ mode: 'full' }))).toMatchObject({
      action: 'skip',
      reason: 'no-upload',
    });
    expect(planWork(noUp, normalizeTarget({ mode: 'full' }), { ttlHours: -1 }).action).toBe('full');

    // blocked 仍需重试
    expect(planWork(up({ emptyKind: 'blocked', status: 'fail', videos: [] }), normalizeTarget({ mode: 'full' })).action).toBe('full');

    // withInfo
    const withPub = up({ fetchedMode: 'full', videos: [V('a', ['t'], '', 1790000000)] });
    expect(planWork(withPub, normalizeTarget({ mode: 'full', withInfo: false })).action).toBe('skip');
    expect(planWork(withPub, normalizeTarget({ mode: 'full', withInfo: true }))).toMatchObject({
      action: 'fill',
      needFans: true,
      needPubdate: false,
    });

    // TTL 策略
    const old = up({ videos: [V('a', ['x']), V('b')], fetchedAt: Date.now() - 100 * 3600e3 });
    expect(planWork(old, normalizeTarget({ mode: 'standard' }), { ttlHours: 0 }).action).toBe('fill');
    expect(planWork(old, normalizeTarget({ mode: 'standard' }), { ttlHours: 24 }).action).toBe('full');
  });

  it('filters scopes, includes special follow in crawl plan, and normalizes string mids', () => {
    const all = [
      up({ mid: 11, videos: [], fetchedAt: 0 }),
      up({ mid: 12, videos: [], fetchedAt: 0 }),
      up({ mid: 13, videos: [], status: 'fail', fetchedAt: 2 }),
      up({ mid: 14, videos: [V('a', ['x']), V('b')], fetchedMode: 'lite' }),
      up({ mid: 15, videos: [V('a', ['x'], '', 1700000000), V('b', ['y'], '', 1700000001)], fetchedMode: 'full', fans: 1 }),
      up({ mid: 16, special: true, videos: [], fetchedAt: 0 }),
      up({ mid: 17, emptyKind: 'no-upload', videos: [], fans: null }),
    ];
    const target = normalizeTarget({ mode: 'standard' });
    const auto = planAll(all, target, { scope: 'auto' });
    expect(auto.stats.newCount).toBe(3);
    expect(auto.stats.retryCount).toBe(1);
    expect(auto.stats.fillCount).toBe(2);
    expect(auto.items.some((i) => i.up.mid === 16)).toBe(true);
    expect(auto.items.some((i) => i.up.mid === 17 && i.plan.needFans)).toBe(true);

    expect(planAll(all, target, { scope: 'new' }).items.map((i) => i.up.mid)).toEqual([11, 12, 16]);
    expect(planAll(all, target, { scope: 'retry' }).items.map((i) => i.up.mid)).toEqual([13]);
    expect(planAll(all, target, { scope: 'fill' }).items.map((i) => i.up.mid)).toEqual([14, 17]);
    expect(Object.keys(SCOPES)).toEqual(['auto', 'new', 'retry', 'fill', 'all']);
    expect(matchScope(up(), { action: 'fill', reason: 'tags+1', needTags: 1, needTname: false, needList: false, needInfo: false, needFans: false, needPubdate: false }, 'auto')).toBe(true);

    // P2-4: 字符串 up.mid 匹配数字 mids
    const pStr = planAll([{ mid: '123', uname: 'str', videos: [], fetchedAt: 0 }], normalizeTarget(), { mids: [123] });
    expect(pStr.items).toHaveLength(1);
  });
});
