import type {
  FetchErrorItem,
  FetchMode,
  FetchUpOptions,
  FetchUpResult,
  FillUpResult,
  NormalizedTarget,
  TidStat,
  VideoItem,
  WorkPlanItem,
} from '@bilifan/host-contract';
import { runWithTimeout } from './limiter.js';
import { TAG_LIMIT_BY_MODE } from './workplan.js';
import {
  DEFAULT_BUDGET,
  PULL_TIMEOUT,
  TAG_FAIL_LIMIT,
  TAG_TIMEOUT,
  fillUpVideos,
  type FillUpInput,
  type FillableApi,
} from './fill-up.js';

export { PULL_TIMEOUT, TAG_TIMEOUT, TAG_FAIL_LIMIT, DEFAULT_BUDGET, TAG_LIMIT_BY_MODE };

const TAG_COOLDOWN = 60000;
const SKIPPED = Symbol('skipped');

export interface UpFetcher {
  (mid: number, opts?: FetchUpOptions): Promise<FetchUpResult>;
  fill(
    up: FillUpInput,
    plan: WorkPlanItem,
    target: NormalizedTarget,
    opts?: { budgetMs?: number }
  ): Promise<FillUpResult>;
}

/**
 * 造一个带实例级熔断状态的单 UP 抓取器（全量抓取 + 差集补抓 fill）。
 */
export function createUpFetcher(
  api: FillableApi & { spaceVideosInfo: NonNullable<FillableApi['spaceVideosInfo']> },
  { budgetMs = DEFAULT_BUDGET, now = () => Date.now() }: { budgetMs?: number; now?: () => number } = {}
): UpFetcher {
  let tagStrikes = 0;
  let tagDownUntil = 0;

  const fetchUpVideos = (async (mid: number, opts: FetchUpOptions = {}): Promise<FetchUpResult> => {
    const mode: FetchMode = opts.mode === 'lite' || opts.mode === 'full' ? opts.mode : 'standard';
    const {
      recentN = 5,
      hotN = 5,
      withTname = false,
      tagLimit = TAG_LIMIT_BY_MODE[mode] ?? 5,
    } = opts;
    const withFans = opts.withFans !== false;

    const startedAt = now();
    const errors: FetchErrorItem[] = [];
    const byBvid = new Map<string, VideoItem>();
    const note = (message: string, extra: Partial<FetchErrorItem> = {}) => errors.push({ message, ...extra });
    const outOfTime = (reserve = 0) => now() - startedAt + reserve > budgetMs;
    const light = api.lightLimiter ?? api.limiter;

    const fetchFansBestEffort = async (): Promise<number | null> => {
      const cached = api.fans?.get(String(mid));
      if (cached != null) return cached;
      if (!withFans || typeof api.relationStat !== 'function' || outOfTime(1500)) {
        return null;
      }
      try {
        const stat = await runWithTimeout(
          light,
          (signal) => api.relationStat(mid, { signal }),
          TAG_TIMEOUT
        );
        return stat?.fans ?? api.fans?.get(String(mid)) ?? null;
      } catch (e) {
        const err = e as { code?: number; message?: string };
        errors.push({ code: err?.code, message: `粉丝数获取失败：${err?.message ?? String(e)}` });
        return null;
      }
    };

    /* 1. 投稿列表 */
    let okPulls = 0;
    let countZeroPulls = 0;
    let totalCount: number | null = null;
    let tids: TidStat[] = [];

    const pull = async (order: 'pubdate' | 'click', ps: number): Promise<VideoItem[] | null> => {
      if (!ps) return null;
      if (outOfTime(2500)) {
        errors.push({ order, code: -995, message: '单 UP 抓取预算已耗尽' });
        return null;
      }
      try {
        const info = await runWithTimeout(
          api.limiter,
          (signal) => api.spaceVideosInfo(mid, order, { ps, signal }),
          PULL_TIMEOUT
        );
        const list = info.list ?? [];
        if (info.count != null) {
          const c = Number(info.count);
          if (Number.isFinite(c)) {
            if (c > (totalCount ?? -1)) totalCount = c;
            if (c === 0) countZeroPulls += 1;
          }
        }
        if (info.tids?.length) tids = info.tids;
        okPulls += 1;
        for (const v of list) {
          const prev = byBvid.get(v.bvid);
          if (prev) prev.play = Math.max(prev.play, v.play);
          else byBvid.set(v.bvid, { ...v, tags: [], tname: v.tname || '' });
        }
        return list;
      } catch (e) {
        const err = e as { code?: number; message?: string };
        errors.push({ order, code: err?.code, message: err?.message ?? String(e) });
        return null;
      }
    };

    const emptyResult = async (expectedPulls: number): Promise<FetchUpResult> => {
      if (
        expectedPulls > 0 &&
        okPulls === expectedPulls &&
        countZeroPulls === expectedPulls &&
        totalCount === 0 &&
        errors.length === 0
      ) {
        const fans = await fetchFansBestEffort();
        return { mid, videos: [], errors: [...errors], emptyKind: 'no-upload', fans, elapsed: now() - startedAt };
      }
      const first = errors[0];
      const why =
        totalCount == null
          ? '接口未返回投稿总数，无法确认是否真的没有投稿'
          : `总数 ${totalCount} 但没返回内容`;
      throw Object.assign(new Error(first ? `投稿列表获取失败：${first.message}` : `投稿列表为空（${why}）`), {
        code: first?.code ?? -996,
        errors: [...errors],
      });
    };

    if (mode === 'lite') {
      const list = await pull('pubdate', Math.max(30, recentN + hotN));
      if (!list?.length) return await emptyResult(1);
      const keep = new Map<string, VideoItem>();
      for (const v of list.slice(0, recentN)) keep.set(v.bvid, { ...v, source: 'recent' });
      for (const v of [...list].sort((a, b) => b.play - a.play).slice(0, hotN)) {
        const prev = keep.get(v.bvid);
        if (prev) prev.play = Math.max(prev.play, v.play);
        else keep.set(v.bvid, { ...v, source: 'hot' });
      }
      byBvid.clear();
      for (const [k, v] of keep) byBvid.set(k, { ...v, tags: [], tname: v.tname || '' });
      note('省流模式：热门视频取自最近 30 个里播放最高的，非历史最热');
    } else {
      const expectedPulls = (recentN > 0 ? 1 : 0) + (hotN > 0 ? 1 : 0);
      await pull('pubdate', recentN);
      await pull('click', hotN);
      if (byBvid.size === 0) return await emptyResult(expectedPulls);
    }

    const fans = await fetchFansBestEffort();

    /* 2. 视频标签 */
    const videos = [...byBvid.values()];
    let tagFail = 0;
    let tagsSkipped = false;

    const limit = Math.max(0, Math.min(Number(tagLimit) || 0, videos.length));
    const tagTargets = videos
      .slice()
      .sort((a, b) => (a.source === 'recent' ? 0 : 1) - (b.source === 'recent' ? 0 : 1))
      .slice(0, limit);

    if (!limit) {
      tagsSkipped = true;
      note('已按设置跳过标签抓取，仅用标题/分区判断');
    } else if (now() < tagDownUntil) {
      tagsSkipped = true;
      note('标签接口熔断中，本次仅按标题/分区判断');
    } else {
      let stopTags = false;
      await Promise.all(
        tagTargets.map(async (v) => {
          if (stopTags || outOfTime(1500)) return;
          let counted = false;
          try {
            const tags = await runWithTimeout<string[] | typeof SKIPPED>(
              light,
              async (signal) => {
                if (stopTags || outOfTime(1500)) return SKIPPED;
                try {
                  return await api.videoTags(v.bvid, { signal });
                } catch (e) {
                  counted = true;
                  tagFail += 1;
                  if (tagFail >= TAG_FAIL_LIMIT) stopTags = true;
                  throw e;
                }
              },
              TAG_TIMEOUT
            );
            if (tags === SKIPPED) return;
            v.tags = tags;
          } catch (e) {
            const err = e as { code?: number; message?: string };
            v.tags = [];
            if (!counted) {
              tagFail += 1;
              if (tagFail >= TAG_FAIL_LIMIT) stopTags = true;
            }
            errors.push({ bvid: v.bvid, code: err?.code, message: `标签获取失败：${err?.message ?? String(e)}` });
          }
        })
      );

      if (stopTags) {
        tagStrikes += 1;
        note(`标签接口连续失败 ${TAG_FAIL_LIMIT} 次，已跳过该 UP 剩余标签`);
        if (tagStrikes >= 2) {
          tagDownUntil = now() + TAG_COOLDOWN;
          note(`标签接口连续 ${tagStrikes} 个 UP 取不到，暂停 ${TAG_COOLDOWN / 1000}s`);
        }
      } else {
        tagStrikes = 0;
      }
    }

    /* 3. 分区（可选） */
    if (withTname && !outOfTime(2000)) {
      let stopTname = false;
      let tnameFail = 0;
      let tnameCode = 0;
      await Promise.all(
        videos.map(async (v) => {
          if (stopTname || outOfTime(1500)) return;
          let counted = false;
          try {
            const info = await runWithTimeout<{ tname: string; tnameV2?: string } | typeof SKIPPED>(
              light,
              async (signal) => {
                if (stopTname || outOfTime(1500)) return SKIPPED;
                try {
                  return await api.videoView(v.bvid, { signal });
                } catch (e) {
                  const err = e as { code?: number };
                  counted = true;
                  tnameFail += 1;
                  tnameCode = tnameCode || err?.code || -1;
                  if (videos.length > 2) stopTname = true;
                  throw e;
                }
              },
              TAG_TIMEOUT
            );
            if (info === SKIPPED) return;
            const resolvedTname = info.tnameV2 || info.tname;
            if (resolvedTname) v.tname = resolvedTname;
          } catch (e) {
            const err = e as { code?: number };
            if (!counted) {
              tnameFail += 1;
              tnameCode = tnameCode || err?.code || -1;
              if (videos.length > 2) stopTname = true;
            }
          }
        })
      );
      if (tnameFail) {
        errors.push({ code: tnameCode, message: `分区补齐失败 ${tnameFail}/${videos.length} 个（错误码 ${tnameCode}）` });
      }
    }

    if (outOfTime(0)) note('已达本次时间预算，提前返回已取到的数据');

    return {
      mid,
      videos,
      errors,
      tagFail,
      tagsSkipped,
      tids,
      fans: fans ?? api.fans?.get(String(mid)) ?? null,
      elapsed: now() - startedAt,
    };
  }) as UpFetcher;

  fetchUpVideos.fill = (up, plan, target, opts = {}) =>
    fillUpVideos(api, up, plan, target, { budgetMs: opts.budgetMs ?? budgetMs, now });

  return fetchUpVideos;
}
