import type { FetchErrorItem, FillUpResult, NormalizedTarget, TidStat, VideoItem, WorkPlanItem } from '@bilifan/host-contract';
import type { BiliApi } from './bili-api.js';
import { Limiter, runWithTimeout } from './limiter.js';

/**
 * fill-up.ts — 单 UP 差集补抓（只补缺口：发布时间 / 粉丝数 / 历史热门池 / 标签 / 分区）
 */

export const PULL_TIMEOUT = 8000;
export const TAG_TIMEOUT = 6000;
export const TAG_FAIL_LIMIT = 3;
export const DEFAULT_BUDGET = 24000;

const SKIPPED = Symbol('skipped');

export interface FillUpInput {
  mid: number;
  videos?: VideoItem[];
  videoCount?: number;
  tids?: TidStat[];
  fans?: number | null;
}

export type FillableApi = Pick<BiliApi, 'limiter' | 'videoTags' | 'videoView' | 'relationStat'> & {
  lightLimiter?: Limiter;
  fans?: Map<string, number>;
  spaceVideosInfo?: BiliApi['spaceVideosInfo'];
  spaceVideos?: BiliApi['spaceVideos'];
};

export async function fillUpVideos(
  api: FillableApi,
  up: FillUpInput,
  plan: WorkPlanItem,
  target: NormalizedTarget,
  { budgetMs = DEFAULT_BUDGET, now = () => Date.now() }: { budgetMs?: number; now?: () => number } = {}
): Promise<FillUpResult> {
  const startedAt = now();
  const errors: FetchErrorItem[] = [];
  const outOfTime = (reserve = 0) => now() - startedAt + reserve > budgetMs;
  const light = api.lightLimiter ?? api.limiter;

  const videos: VideoItem[] = (up.videos ?? []).map((v) => ({ ...v, tags: [...(v.tags ?? [])] }));
  if (!videos.length && (up.videoCount ?? 0) > 0) {
    throw Object.assign(new Error(`补抓缺少视频内容（摘要记 ${up.videoCount} 个），拒绝用空结果覆盖`), { code: -1000 });
  }
  const filled = { list: 0, tags: 0, tname: 0, info: false };
  let tids: TidStat[] = Array.isArray(up.tids) ? up.tids : [];

  const pullInfo = async (
    id: number,
    order: 'pubdate' | 'click',
    o: { ps: number; signal?: AbortSignal }
  ): Promise<{ list: VideoItem[]; tids: TidStat[] }> =>
    typeof api.spaceVideosInfo === 'function'
      ? api.spaceVideosInfo(id, order, o)
      : { list: api.spaceVideos ? await api.spaceVideos(id, order, o) : [], tids: [] };

  /* 0. 补 UP 信息 */
  if (plan.needPubdate && !outOfTime(3000)) {
    try {
      const info = await runWithTimeout(
        api.limiter,
        (signal) => pullInfo(up.mid, 'pubdate', { ps: Math.max(target.wantVideos, 10), signal }),
        PULL_TIMEOUT
      );
      const list = info.list ?? [];
      if (info.tids?.length) tids = info.tids;
      const byBvid = new Map(videos.map((v) => [v.bvid, v]));
      for (const nv of list) {
        const cur = byBvid.get(nv.bvid);
        if (cur && nv.pubdate && !cur.pubdate) cur.pubdate = nv.pubdate;
      }
      filled.info = true;
    } catch (e) {
      const err = e as { message?: string; code?: number };
      errors.push({ message: `补发布时间失败：${err?.message ?? String(e)}`, code: err?.code });
    }
  }

  let statFans: number | null = null;
  if (plan.needFans && !api.fans?.has(String(up.mid)) && !outOfTime(2000)) {
    try {
      const stat = await runWithTimeout(light, (signal) => api.relationStat(up.mid, { signal }), TAG_TIMEOUT);
      statFans = stat?.fans ?? null;
      filled.info = true;
    } catch (e) {
      const err = e as { message?: string; code?: number };
      errors.push({ message: `补粉丝数失败：${err?.message ?? String(e)}`, code: err?.code });
    }
  }

  /* 1. 真正的历史热门池 */
  if (plan.needList && !outOfTime(2500)) {
    try {
      const info = await runWithTimeout(
        api.limiter,
        (signal) => pullInfo(up.mid, 'click', { ps: target.hotN, signal }),
        PULL_TIMEOUT
      );
      if (info.tids?.length) tids = info.tids;
      const list = info.list ?? [];
      const have = new Set(videos.map((v) => v.bvid));
      for (const v of list) {
        if (have.has(v.bvid)) continue;
        videos.push({ ...v, tags: [], tname: v.tname || '', source: 'hot' });
        have.add(v.bvid);
        filled.list += 1;
      }
    } catch (e) {
      const err = e as { message?: string; code?: number };
      errors.push({ message: `补热门池失败：${err?.message ?? String(e)}`, code: err?.code });
    }
  }

  /* 2. 补标签 */
  if (plan.needTags > 0 && !outOfTime(1500)) {
    const targets = videos.filter((v) => !(Array.isArray(v.tags) && v.tags.length)).slice(0, plan.needTags);
    let tagFail = 0;
    let stop = false;
    await Promise.all(
      targets.map(async (v) => {
        if (stop || outOfTime(1500)) return;
        let counted = false;
        try {
          const tags = await runWithTimeout<string[] | typeof SKIPPED>(
            light,
            async (signal) => {
              if (stop || outOfTime(1500)) return SKIPPED;
              try {
                return await api.videoTags(v.bvid, { signal });
              } catch (e) {
                counted = true;
                tagFail += 1;
                if (tagFail >= TAG_FAIL_LIMIT) stop = true;
                throw e;
              }
            },
            TAG_TIMEOUT
          );
          if (tags === SKIPPED) return;
          v.tags = tags;
          filled.tags += 1;
        } catch (e) {
          const err = e as { message?: string; code?: number };
          if (!counted) {
            tagFail += 1;
            if (tagFail >= TAG_FAIL_LIMIT) stop = true;
          }
          errors.push({ bvid: v.bvid, code: err?.code, message: `标签获取失败：${err?.message ?? String(e)}` });
        }
      })
    );
  }

  /* 3. 补分区 */
  if (plan.needTname && !outOfTime(2000)) {
    const targets = videos.filter((v) => !v.tname).slice(0, 10);
    let stop = false;
    let tnameFail = 0;
    let tnameCode = 0;
    await Promise.all(
      targets.map(async (v) => {
        if (stop || outOfTime(1500)) return;
        let counted = false;
        try {
          const info = await runWithTimeout<{ tname: string; tnameV2?: string } | typeof SKIPPED>(
            light,
            async (signal) => {
              if (stop || outOfTime(1500)) return SKIPPED;
              try {
                return await api.videoView(v.bvid, { signal });
              } catch (e) {
                const err = e as { code?: number };
                counted = true;
                tnameFail += 1;
                tnameCode = tnameCode || err?.code || -1;
                if (targets.length > 2) stop = true;
                throw e;
              }
            },
            TAG_TIMEOUT
          );
          if (info === SKIPPED) return;
          const resolvedTname = info.tnameV2 || info.tname;
          if (resolvedTname) {
            v.tname = resolvedTname;
            filled.tname += 1;
          }
        } catch (e) {
          const err = e as { code?: number };
          if (!counted) {
            tnameFail += 1;
            tnameCode = tnameCode || err?.code || -1;
            if (targets.length > 2) stop = true;
          }
        }
      })
    );
    if (tnameFail) {
      errors.push({ code: tnameCode, message: `补分区失败 ${tnameFail}/${targets.length} 个（错误码 ${tnameCode}）` });
    }
  }

  return {
    mid: up.mid,
    videos,
    errors,
    filled,
    tids,
    fans: statFans ?? api.fans?.get(String(up.mid)) ?? up.fans ?? null,
    elapsed: now() - startedAt,
  };
}
