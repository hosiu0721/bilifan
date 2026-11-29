import { describe, expect, it } from 'vitest';
import {
  SCHEMA,
  buildBundle,
  validateBundle,
  mergeBundle,
  normalizeUp,
  pruneInvalidAssignments,
  parseOrigTag,
  serializeOrigTag,
  normalizeAvatarUrl,
  planWork,
  normalizeTarget,
} from '../src/index.js';
import type { VideoItem } from '@bilifan/host-contract';

const V = (bvid: string, title: string, play: number, tags: string[], source: 'recent' | 'hot' = 'hot'): VideoItem => ({
  bvid,
  title,
  play,
  pubdate: 0,
  tname: '',
  source,
  tags,
});

const UP = (mid: number, uname: string, videos: VideoItem[] = [], extra: Record<string, unknown> = {}) => ({
  mid,
  uname,
  face: '',
  origTag: 0,
  videos,
  fetchedAt: 1000,
  ...extra,
});

describe('portable (bilifan/1 protocol & origTag roundtrip)', () => {
  it('parses and serializes origTag + special (-10) consistently without losing either', () => {
    expect(parseOrigTag([])).toEqual({ origTag: 0, special: false });
    expect(parseOrigTag([-10])).toEqual({ origTag: -10, special: true });
    expect(parseOrigTag([123, -10])).toEqual({ origTag: 123, special: true });

    expect(serializeOrigTag(0, false)).toEqual([]);
    expect(serializeOrigTag(123, false)).toEqual([123]);
    expect(serializeOrigTag(0, true)).toEqual([-10]);
    expect(serializeOrigTag(-10, true)).toEqual([-10]);
    expect(serializeOrigTag(123, true)).toEqual([123, -10]);

    // 顶层 special=1 独立识别（D16）
    expect(parseOrigTag([], 1)).toEqual({ origTag: 0, special: true });
    expect(parseOrigTag([200], 1)).toEqual({ origTag: 200, special: true });
    expect(parseOrigTag(null, true)).toEqual({ origTag: 0, special: true });

    // normalizeAvatarUrl（D15）
    expect(normalizeAvatarUrl('http://i0.hdslb.com/bfs/face/a.jpg')).toBe('https://i0.hdslb.com/bfs/face/a.jpg');
    expect(normalizeAvatarUrl('//i1.hdslb.com/bfs/face/b.jpg')).toBe('https://i1.hdslb.com/bfs/face/b.jpg');
    expect(normalizeAvatarUrl('https://i2.hdslb.com/bfs/face/c.jpg')).toBe('https://i2.hdslb.com/bfs/face/c.jpg');
    expect(normalizeAvatarUrl('data:image/png;base64,AAAA')).toBe('data:image/png;base64,AAAA');
    expect(normalizeAvatarUrl('javascript:alert(1)')).toBe('');
    expect(normalizeAvatarUrl('file:///etc/passwd')).toBe('');
    expect(normalizeAvatarUrl('a.jpg')).toBe('');

    // 往返等价
    expect(parseOrigTag(serializeOrigTag(123, true))).toEqual({ origTag: 123, special: true });
    expect(parseOrigTag(serializeOrigTag(0, false))).toEqual({ origTag: 0, special: false });
    expect(parseOrigTag(serializeOrigTag(-10, true))).toEqual({ origTag: -10, special: true });
  });

  it('normalizes UPs, preserves derived metadata, and enforces null-clear semantics', () => {
    expect(normalizeUp({ uname: 'x' })).toBeNull();
    expect(normalizeUp({ mid: 1, ts: 555 })?.fetchedAt).toBe(555);
    expect(normalizeUp({ mid: 1, origTag: -10 })?.special).toBe(true);

    // P2-2: 过滤无效视频后再判 status
    const badVid = normalizeUp({ mid: 1, videos: [null, { title: '无 bvid' }] });
    expect(badVid?.status).toBe('pending');
    expect(badVid?.videos).toEqual([]);

    const src = UP(7, '带元信息', [V('BV1', 't', 1, ['x'])], {
      fetchedAt: 2000,
      fans: 12345,
      tids: [{ tid: 160, name: '生活', count: 5 }],
      tidsAt: 1999,
      fetchedMode: 'lite',
      fetchedTagLimit: 20,
      fetchedWithTname: true,
      emptyKind: 'blocked',
      error: '风控',
      errorCode: -412,
      removed: true,
    });
    const b1 = buildBundle({ ups: [src] });
    const { data } = mergeBundle({ ups: {} }, b1);
    const b2 = buildBundle({ ups: Object.values(data.ups) });
    for (const k of ['fans', 'tids', 'fetchedMode', 'fetchedTagLimit', 'fetchedWithTname', 'emptyKind'] as const) {
      expect(b2.ups[0]?.[k]).toEqual(b1.ups[0]?.[k]);
    }

    const emptyOk = normalizeUp({ mid: 9, uname: '空号', videos: [], status: 'empty', emptyKind: 'no-upload', fetchedAt: 1000 });
    expect(planWork(emptyOk, normalizeTarget({ mode: 'standard', withInfo: false })).reason).toBe('no-upload');
    expect(planWork(emptyOk, normalizeTarget({ mode: 'standard' }))).toMatchObject({ action: 'fill', needFans: true });
    const emptyWithFans = normalizeUp({ mid: 9, uname: '空号', videos: [], fans: 0, status: 'empty', emptyKind: 'no-upload', fetchedAt: 1000 });
    expect(planWork(emptyWithFans, normalizeTarget({ mode: 'standard' })).reason).toBe('no-upload');

    // N-1：有视频时显式写 emptyKind:null 清掉本地旧标记
    const cur = { ups: { 5: { mid: 5, uname: 'x', videoCount: 0, emptyKind: 'no-upload', fetchedAt: 1000, status: 'empty' } } };
    const bWithVideo = buildBundle({ ups: [{ mid: 5, uname: 'x', videos: [V('BV1', 't', 1, ['a'])], fetchedAt: 2000, status: 'ok' }] });
    expect(bWithVideo.ups[0]?.emptyKind).toBeNull();
    const merged = mergeBundle(cur, bWithVideo);
    expect(merged.data.ups[5]?.emptyKind).toBeNull();
  });

  it('validates bundles and merges idempotently while protecting origTag=0 and pruning stale assignments', () => {
    expect(validateBundle(null).ok).toBe(false);
    expect(validateBundle({ schema: 'other/1', ups: [] }).ok).toBe(false);
    expect(validateBundle({ schema: SCHEMA, ups: new Array(20001).fill({}) }).ok).toBe(false);
    expect(validateBundle({ schema: SCHEMA, ups: [] }).ok).toBe(true);

    // P1-4: origTag=0 不被覆盖
    const curZero = { ups: { 9: { mid: 9, uname: 'a', videos: [V('B1', 't', 1, [])], videoCount: 1, origTag: 0, fetchedAt: 100 } } };
    const mergedZero = mergeBundle(curZero, {
      schema: SCHEMA,
      ups: [{ mid: 9, uname: 'a', videos: [V('B2', 't', 1, [])], origTag: 5, fetchedAt: 999 }],
    });
    expect(mergedZero.data.ups[9]?.origTag).toBe(0);

    // P1-5 / N-27: 清理失效归属（含 categories=[] 边界）
    const p = pruneInvalidAssignments(
      { 1: ['不存在的组', '游戏'], 2: ['只有旧组'], 3: '美食' },
      [{ name: '游戏' }, { name: '美食' }],
      { single: true }
    );
    expect(p.assignments).toEqual({ 1: '游戏', 3: '美食' });
    expect(p.pruned).toBe(2);

    const emptyPrune = pruneInvalidAssignments({ 1: ['旧分类'], 2: '另一旧类' }, []);
    expect(emptyPrune.assignments).toEqual({});
    expect(emptyPrune.pruned).toBe(2);

    // P2-5: followings 仅含 total 且更新时采纳
    const mFol = mergeBundle(
      { ups: {}, followings: { total: 100, pages: 2, ts: 100 } },
      { schema: SCHEMA, ups: [], followings: { total: 120, pages: 3, ts: 200, list: [] } }
    );
    expect(mFol.data.followings?.total).toBe(120);
    expect(mFol.stats.updatedAssignments).toBe(0);
  });
});
