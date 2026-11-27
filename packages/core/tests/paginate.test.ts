import { describe, expect, it } from 'vitest';
import { collectFollowings } from '../src/index.js';
import type { RawFollowing } from '@bilifan/host-contract';

const noSleep = async () => {};
const makePage = (from: number, count: number, total: number) => ({
  total,
  list: Array.from({ length: count }, (_, i): RawFollowing => ({ mid: from + i, uname: `u${from + i}`, face: '' })),
});

function fakePager(pages: Array<{ total: number; list: RawFollowing[] }>) {
  return {
    fetchPage: async (pn: number) => pages[pn - 1] ?? { total: pages[0]?.total ?? 0, list: [] },
  };
}

describe('collectFollowings', () => {
  it('collects paginated followings, stops on total/short page, and deduplicates', async () => {
    const p = fakePager([makePage(1, 50, 120), makePage(51, 50, 120), makePage(101, 20, 120)]);
    const r = await collectFollowings({ fetchPage: p.fetchPage, sleep: noSleep });
    expect(r.list).toHaveLength(120);
    expect(r.pages).toBe(3);
    expect(r.incomplete).toBe(false);
    expect(r.warnings).toHaveLength(0);

    const exact = await collectFollowings({
      fetchPage: fakePager([makePage(1, 50, 100), makePage(51, 50, 100)]).fetchPage,
      sleep: noSleep,
    });
    expect(exact.list).toHaveLength(100);
    expect(exact.pages).toBe(2);
  });

  it('halts on stagnant duplicate deep pages, shouldStop, and maxPages', async () => {
    const dup = makePage(1, 50, 200);
    const r = await collectFollowings({
      fetchPage: fakePager([dup, dup, dup, dup, dup]).fetchPage,
      sleep: noSleep,
    });
    expect(r.list).toHaveLength(50);
    expect(r.pages).toBe(3);
    expect(r.incomplete).toBe(true);
    expect(r.warnings.some((w) => /重复/.test(w))).toBe(true);

    let n = 0;
    const stopped = await collectFollowings({
      fetchPage: fakePager([makePage(1, 50, 200), makePage(51, 50, 200)]).fetchPage,
      sleep: noSleep,
      shouldStop: () => n++ >= 1,
    });
    expect(stopped.stopped).toBe(true);
    expect(stopped.list).toHaveLength(50);

    const capped = await collectFollowings({
      fetchPage: fakePager(Array.from({ length: 10 }, (_, i) => makePage(i * 50 + 1, 50, 9999))).fetchPage,
      sleep: noSleep,
      maxPages: 4,
    });
    expect(capped.pages).toBe(4);
    expect(capped.warnings.some((w) => /上限/.test(w))).toBe(true);
  });

  it('emits progress and respects delay + jitter', async () => {
    const delays: number[] = [];
    const seen: Array<{ page: number; got: number }> = [];
    const p = fakePager([makePage(1, 50, 150), makePage(51, 50, 150), makePage(101, 50, 150)]);
    await collectFollowings({
      fetchPage: p.fetchPage,
      delay: 300,
      jitter: 100,
      onProgress: (s) => seen.push({ page: s.page, got: s.got }),
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    expect(seen).toHaveLength(3);
    expect(seen[2]).toEqual({ page: 3, got: 150 });
    expect(delays).toHaveLength(2);
    expect(delays.every((d) => d >= 300 && d <= 400)).toBe(true);
  });
});
