import type { CrawlScope, FetchMode, NormalizedTarget, VideoItem, WorkPlanItem } from '@bilifan/host-contract';

/**
 * workplan.ts — 增量抓取计划（全局单一出处）
 */

export const MODE_RANK: Readonly<Record<FetchMode, number>> = { lite: 0, standard: 1, full: 2 };

export const TAG_LIMIT_BY_MODE: Readonly<Record<FetchMode, number>> = { lite: 2, standard: 5, full: 10 };

export interface TargetInput {
  mode?: FetchMode | string;
  recentN?: number;
  hotN?: number;
  withTname?: boolean;
  tagLimit?: number | string | null;
  withInfo?: boolean;
}

export function normalizeTarget({
  mode = 'standard',
  recentN = 5,
  hotN = 5,
  withTname = false,
  tagLimit,
  withInfo = true,
}: TargetInput = {}): NormalizedTarget {
  const m: FetchMode = mode === 'lite' || mode === 'standard' || mode === 'full' ? mode : 'standard';
  const parsedTag = tagLimit !== undefined && tagLimit !== null && tagLimit !== '' ? Number(tagLimit) : NaN;
  const tags = Number.isFinite(parsedTag) && parsedTag >= 0 ? parsedTag : TAG_LIMIT_BY_MODE[m];
  const rn = Math.max(1, Number(recentN) || 5);
  const hn = Math.max(1, Number(hotN) || 5);
  return {
    mode: m,
    recentN: rn,
    hotN: hn,
    withTname: !!withTname,
    tagLimit: Math.min(10, tags),
    withInfo: !!withInfo,
    wantVideos: rn + hn,
  };
}

const hasTags = (v: Partial<VideoItem> | null | undefined): boolean =>
  Array.isArray(v?.tags) && v.tags.length > 0;

export interface UpWorkInput {
  mid: number | string;
  uname?: string;
  videoCount?: number | string | null;
  taggedCount?: number | string | null;
  missingTname?: boolean;
  hasPubdate?: boolean;
  latestAt?: number;
  videos?: VideoItem[];
  fetchedAt?: number;
  fetchedMode?: FetchMode | string;
  emptyKind?: string | null;
  status?: string;
  fans?: number | null;
}

export function videoStatsOf(up: UpWorkInput | null | undefined): {
  count: number;
  tagged: number;
  missingTname: boolean;
  hasPubdate: boolean;
  latestAt: number;
} {
  const rawVc = up?.videoCount;
  const vcNum =
    rawVc === null || rawVc === undefined || rawVc === '' || typeof rawVc === 'boolean' ? NaN : Number(rawVc);
  if (Number.isFinite(vcNum)) {
    const rawTc = up?.taggedCount;
    const tcNum =
      rawTc === null || rawTc === undefined || rawTc === '' || typeof rawTc === 'boolean' ? 0 : Number(rawTc);
    return {
      count: Math.max(0, vcNum),
      tagged: Number.isFinite(tcNum) ? Math.max(0, tcNum) : 0,
      missingTname: !!up?.missingTname,
      hasPubdate: !!up?.hasPubdate,
      latestAt: Number(up?.latestAt) || 0,
    };
  }
  const videos = Array.isArray(up?.videos) ? up.videos : [];
  return {
    count: videos.length,
    tagged: videos.filter(hasTags).length,
    missingTname: videos.some((v) => !v?.tname),
    hasPubdate: videos.some((v) => !!v?.pubdate),
    latestAt: videos.reduce((m, v) => Math.max(m, Number(v?.pubdate) || 0), 0),
  };
}

export function planWork(
  up: UpWorkInput | null | undefined,
  target: NormalizedTarget,
  { ttlHours = 0, now = Date.now() }: { ttlHours?: number; now?: number } = {}
): WorkPlanItem {
  const stats = videoStatsOf(up);
  const emptyFlags = {
    needTags: 0,
    needTname: false,
    needList: false,
    needInfo: false,
    needFans: false,
    needPubdate: false,
  };

  if (!stats.count) {
    if (up?.emptyKind === 'no-upload' && ttlHours >= 0) {
      if (target.withInfo && up?.fans == null) {
        return {
          action: 'fill',
          reason: 'info',
          needTags: 0,
          needTname: false,
          needList: false,
          needInfo: true,
          needFans: true,
          needPubdate: false,
        };
      }
      return { action: 'skip', reason: 'no-upload', ...emptyFlags };
    }
    if (up?.status === 'fail') {
      return { action: 'full', reason: 'retry-failed', ...emptyFlags };
    }
    return { action: 'full', reason: up?.fetchedAt ? 'empty' : 'new', ...emptyFlags };
  }

  if (ttlHours < 0) {
    return { action: 'full', reason: 'forced', ...emptyFlags };
  }

  if (ttlHours > 0 && up?.fetchedAt && now - up.fetchedAt > ttlHours * 3600e3) {
    return { action: 'full', reason: 'expired', ...emptyFlags };
  }

  const tagged = stats.tagged;
  const untagged = stats.count - tagged;
  const needTags = Math.min(untagged, Math.max(0, target.tagLimit - tagged));
  const needTname = target.withTname && stats.missingTname;

  const prevMode = (up?.fetchedMode ?? 'standard') as FetchMode;
  const prevRank = MODE_RANK[prevMode] ?? 1;
  const needList = MODE_RANK[target.mode] > prevRank && prevMode === 'lite';

  const needFans = target.withInfo && up?.fans == null;
  const needPubdate = target.withInfo && !stats.hasPubdate;
  const needInfo = needFans || needPubdate;

  if (needTags > 0 || needTname || needList || needInfo) {
    const reasons: string[] = [];
    if (needList) reasons.push('hot-pool');
    if (needInfo) reasons.push('info');
    if (needTags > 0) reasons.push(`tags+${needTags}`);
    if (needTname) reasons.push('tname');
    return { action: 'fill', reason: reasons.join(','), needTags, needTname, needList, needInfo, needFans, needPubdate };
  }

  return { action: 'skip', reason: 'up-to-date', ...emptyFlags };
}

export const SCOPES: Readonly<Record<CrawlScope, string>> = {
  auto: '自动（该抓的都抓）',
  new: '只抓从未抓过的',
  retry: '只重试上次失败的',
  fill: '只补缺失的标签/分区',
  all: '全部重新抓（忽略已有数据）',
};

export function matchScope(_up: UpWorkInput, plan: WorkPlanItem, scope: CrawlScope = 'auto'): boolean {
  if (scope === 'new') return plan.reason === 'new';
  if (scope === 'retry') return plan.reason === 'retry-failed' || plan.reason === 'empty';
  if (scope === 'fill') return plan.action === 'fill';
  return true;
}

export interface PlanAllStats {
  full: number;
  fill: number;
  skip: number;
  needTags: number;
  needTname: number;
  needList: number;
  newCount: number;
  retryCount: number;
  refetchCount: number;
  fillCount: number;
  skippedByScope: number;
  total: number;
  planned: number;
  summary: string;
}

export function planAll<T extends UpWorkInput>(
  ups: T[],
  target: NormalizedTarget,
  {
    ttlHours = 0,
    limit = 0,
    now = Date.now(),
    mids = null,
    scope = 'auto',
  }: { ttlHours?: number; limit?: number; now?: number; mids?: Array<number | string> | null; scope?: CrawlScope } = {}
): { items: Array<{ up: T; plan: WorkPlanItem }>; scope: CrawlScope; stats: PlanAllStats } {
  const only = mids ? new Set(mids.map(Number)) : null;
  const items: Array<{ up: T; plan: WorkPlanItem }> = [];
  const stats = {
    full: 0,
    fill: 0,
    skip: 0,
    needTags: 0,
    needTname: 0,
    needList: 0,
    newCount: 0,
    retryCount: 0,
    refetchCount: 0,
    fillCount: 0,
    skippedByScope: 0,
  };
  let considered = 0;

  for (const up of ups) {
    if (only && !only.has(Number(up.mid))) continue;
    considered += 1;

    const p = planWork(up, target, { ttlHours, now });
    if (p.action === 'skip') {
      stats.skip += 1;
      continue;
    }
    if (!matchScope(up, p, scope)) {
      stats.skippedByScope += 1;
      continue;
    }

    if (p.reason === 'new') stats.newCount += 1;
    else if (p.reason === 'retry-failed' || p.reason === 'empty') stats.retryCount += 1;
    else if (p.action === 'fill') stats.fillCount += 1;
    else stats.refetchCount += 1;

    items.push({ up, plan: p });
    stats[p.action] += 1;
    if (p.needTags) stats.needTags += 1;
    if (p.needTname) stats.needTname += 1;
    if (p.needList) stats.needList += 1;
  }

  items.sort((a, b) => {
    const rank = (x: { plan: WorkPlanItem }) => (x.plan.action === 'full' ? 0 : 1);
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    return (a.up.fetchedAt || 0) - (b.up.fetchedAt || 0);
  });

  const capped = limit > 0 ? items.slice(0, limit) : items;

  return {
    items: capped,
    scope,
    stats: {
      ...stats,
      total: considered,
      planned: capped.length,
      summary: describe(stats, capped.length, scope),
    },
  };
}

function describe(
  stats: Omit<PlanAllStats, 'total' | 'planned' | 'summary'>,
  planned: number,
  scope: CrawlScope
): string {
  const { newCount, retryCount, refetchCount, fillCount, skip, skippedByScope } = stats;
  if (!planned) {
    if (scope !== 'auto') {
      return skip || skippedByScope ? `所选范围内没有要抓的 UP（${SCOPES[scope] ?? scope}）` : '没有可抓的 UP';
    }
    return skip ? `全部 ${skip} 个都已是目标强度，无需抓取` : '没有可抓的 UP';
  }
  if (scope === 'all') {
    return `全部重抓 ${planned} 个${skip ? `，另有 ${skip} 个已达标` : ''}`;
  }
  const parts: string[] = [];
  if (newCount) parts.push(`新抓 ${newCount} 个`);
  if (retryCount) parts.push(`重试 ${retryCount} 个`);
  if (refetchCount) parts.push(`重抓 ${refetchCount} 个`);
  if (fillCount) parts.push(`补抓 ${fillCount} 个`);
  const tail = skip ? `，跳过 ${skip} 个已达标` : '';
  return parts.join(' · ') + tail;
}
