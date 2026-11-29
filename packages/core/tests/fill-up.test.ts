import { describe, expect, it } from 'vitest';
import { fillUpVideos, Limiter, normalizeTarget, type FillableApi } from '../src/index.js';
import type { WorkPlanItem } from '@bilifan/host-contract';

const TARGET = normalizeTarget({ mode: 'standard', recentN: 5, hotN: 5, tagLimit: 5, withTname: false, withInfo: true });

const basePlan = (over: Partial<WorkPlanItem>): WorkPlanItem => ({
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

describe('fillUpVideos (M5-6)', () => {
  it('reads fans directly from api.relationStat return value when api.fans map is not populated', async () => {
    const api: FillableApi = {
      limiter: new Limiter({ interval: 0, concurrency: 2 }),
      async videoTags() {
        return [];
      },
      async videoView() {
        return { tname: '', tnameV2: '', view: 0 };
      },
      async relationStat(mid) {
        return { mid, fans: 4321 };
      },
    };

    const res = await fillUpVideos(
      api,
      {
        mid: 888,
        videos: [{ bvid: 'BV888', title: 't', play: 10, pubdate: 1700000000, tname: '科技', source: 'recent', tags: ['AI'] }],
      },
      basePlan({ needFans: true }),
      TARGET
    );
    expect(res.fans).toBe(4321);
    expect(res.filled.info).toBe(true);
  });

  it('preserves 0 fans from relationStat and falls back cleanly on error', async () => {
    const zeroApi: FillableApi = {
      limiter: new Limiter({ interval: 0, concurrency: 2 }),
      async videoTags() {
        return [];
      },
      async videoView() {
        return { tname: '', tnameV2: '', view: 0 };
      },
      async relationStat(mid) {
        return { mid, fans: 0 };
      },
    };
    const rZero = await fillUpVideos(
      zeroApi,
      { mid: 889, fans: null, videos: [] },
      basePlan({ needFans: true }),
      TARGET
    );
    expect(rZero.fans).toBe(0);

    const errApi: FillableApi = {
      limiter: new Limiter({ interval: 0, concurrency: 2 }),
      fans: new Map([['890', 6789]]),
      async videoTags() {
        return [];
      },
      async videoView() {
        return { tname: '', tnameV2: '', view: 0 };
      },
      async relationStat() {
        throw Object.assign(new Error('timeout'), { code: -995 });
      },
    };
    const rFallback = await fillUpVideos(
      errApi,
      { mid: 891, fans: 55, videos: [] },
      basePlan({ needFans: true }),
      TARGET
    );
    expect(rFallback.fans).toBe(55);
    expect(rFallback.errors.some((e) => e.message.includes('补粉丝数失败'))).toBe(true);
  });
});
