import type { BiliRelationTag, RawFollowing, UpSummary } from '@bilifan/host-contract';
import { collectFollowings, DEFAULT_PS } from './paginate.js';
import { normalizeAvatarUrl, parseOrigTag } from './portable.js';

/**
 * followings-sync.ts — D17 关注列表自适应分层同步 + 双端共享合并辅助
 *
 * 稳态原则：
 *   1. 第一段沿用 order='desc', orderType='attention'；
 *   2. 当 total < 2000 且未截断（seen.size >= total）时立即结束，零额外请求；
 *   3. 仅当 total >= 2000 或首段发生截断（seen.size < total 且未停止）时，
 *      依次启动时间正倒序补洞（maxPages=250）与按分组拉取（groups + [-10, 0]）。
 */

function hasNonEmptyTag(tag: RawFollowing['tag']): boolean {
  if (Array.isArray(tag)) return tag.length > 0;
  return tag != null && Number(tag) !== 0;
}

export function mergeRawFollowingItem(prev: RawFollowing | undefined, next: RawFollowing): RawFollowing {
  const face = normalizeAvatarUrl(next.face) || (prev ? normalizeAvatarUrl(prev.face) : '');
  const special =
    Number(next.special) === 1 ||
    next.special === true ||
    (prev ? Number(prev.special) === 1 || prev.special === true : false)
      ? 1
      : 0;
  const tag = hasNonEmptyTag(next.tag)
    ? next.tag
    : prev && hasNonEmptyTag(prev.tag)
      ? prev.tag
      : (next.tag ?? prev?.tag ?? null);
  return {
    mid: Number(next.mid),
    uname: next.uname || prev?.uname || '',
    face,
    sign: next.sign ?? prev?.sign ?? '',
    mtime: next.mtime || prev?.mtime || 0,
    tag,
    special,
  };
}

/** 供 SQLite 与 Dexie 共用的 RawFollowing → UpSummary 合并函数 */
export function mergeFollowingSummary(
  raw: RawFollowing,
  cur?: UpSummary,
  { preserveTagIfMissing = false }: { preserveTagIfMissing?: boolean } = {}
): UpSummary {
  const mid = Number(raw.mid);
  const keepCurTag = Boolean(preserveTagIfMissing && cur && raw.tag === undefined && raw.special === undefined);
  const { origTag, special } = keepCurTag
    ? { origTag: cur!.origTag, special: cur!.special }
    : parseOrigTag(raw.tag, raw.special);
  const face = normalizeAvatarUrl(raw.face) || normalizeAvatarUrl(cur?.face);
  if (cur) {
    return {
      ...cur,
      uname: raw.uname || cur.uname,
      face,
      sign: raw.sign ?? cur.sign,
      origTag,
      special,
      removed: false,
    };
  }
  return {
    mid,
    uname: raw.uname || '',
    face,
    sign: raw.sign ?? '',
    origTag,
    special,
    status: 'pending',
    videoCount: 0,
    taggedCount: 0,
    missingTname: false,
    hasPubdate: false,
    latestAt: 0,
    fetchedAt: 0,
    removed: false,
  };
}

export interface AdaptiveSyncOptions {
  fetchFollowings: (opts: {
    pn: number;
    ps: number;
    order: string;
    orderType: string;
  }) => Promise<{ total?: number; list?: RawFollowing[] }>;
  fetchGroups: () => Promise<BiliRelationTag[]>;
  fetchTagMembers: (opts: { tagid: number; pn: number; ps: number }) => Promise<{ list?: RawFollowing[] }>;
  ps?: number;
  delay?: number;
  jitter?: number;
  shouldStop?: () => boolean;
  onProgress?: (p: { stage: string; page: number; got: number; total: number }) => void;
  sleep?: (ms: number) => Promise<void>;
}

export interface AdaptiveSyncResult {
  list: RawFollowing[];
  total: number;
  pages: number;
  stopped: boolean;
  truncated: boolean;
  warning?: string;
  warnings: string[];
}

export async function syncFollowingsAdaptive({
  fetchFollowings,
  fetchGroups,
  fetchTagMembers,
  ps = DEFAULT_PS,
  delay = 420,
  jitter = 150,
  shouldStop = () => false,
  onProgress = () => {},
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}: AdaptiveSyncOptions): Promise<AdaptiveSyncResult> {
  const seen = new Map<number, RawFollowing>();
  const absorb = (items: RawFollowing[] | undefined, tagOverride?: number) => {
    for (const raw of items ?? []) {
      const mid = Number(raw?.mid);
      if (!Number.isFinite(mid) || mid <= 0) continue;
      let item = raw;
      if (tagOverride != null) {
        item = {
          ...raw,
          special: tagOverride === -10 || Number(raw.special) === 1 || raw.special === true ? 1 : 0,
          tag: hasNonEmptyTag(raw.tag) ? raw.tag : tagOverride !== 0 ? [tagOverride] : (raw.tag ?? null),
        };
      }
      seen.set(mid, mergeRawFollowingItem(seen.get(mid), item));
    }
  };

  /* 第 1 层：原有默认路径（attention 降序） */
  const stage1 = await collectFollowings({
    ps,
    maxPages: 200,
    delay,
    jitter,
    shouldStop,
    sleep,
    fetchPage: async (pn) => {
      const page = await fetchFollowings({ pn, ps, order: 'desc', orderType: 'attention' });
      absorb(page?.list);
      return page;
    },
    onProgress: (p) => onProgress({ stage: '关注列表', page: p.page, got: seen.size, total: p.total }),
  });

  let total = stage1.total;
  let pages = stage1.pages;
  let stopped = stage1.stopped;
  const warnings = [...stage1.warnings];

  const needExpand = () => !stopped && !shouldStop() && total > 0 && seen.size < total;

  /* < 2000 且未发生截断：立即结束，零额外请求 */
  if (!stopped && total > 0 && total < 2000 && seen.size >= total) {
    return { list: [...seen.values()], total, pages, stopped, truncated: false, warnings };
  }

  /* 第 2/3 层：时间序正倒序主表双向合拢 */
  for (const [label, order] of [
    ['时间倒序补齐', 'desc'],
    ['时间正序补齐', 'asc'],
  ] as const) {
    if (!needExpand()) break;
    try {
      const res = await collectFollowings({
        ps,
        maxPages: 250,
        delay,
        jitter,
        shouldStop,
        sleep,
        fetchPage: async (pn) => {
          const page = await fetchFollowings({ pn, ps, order, orderType: '' });
          if (Number(page?.total) > total) total = Number(page.total);
          absorb(page?.list);
          return page;
        },
        onProgress: (p) => onProgress({ stage: label, page: p.page, got: seen.size, total }),
      });
      pages += res.pages;
      if (res.stopped) stopped = true;
      warnings.push(...res.warnings);
    } catch (e) {
      warnings.push(`${label}跳过：${(e as Error).message}`);
    }
  }

  /* 第 4 层：按分组拆表拉取（现有分组 + 特别关注 -10 + 默认分组 0） */
  if (needExpand()) {
    try {
      const rawGroups = await fetchGroups();
      const targets: Array<{ tagid: number; name: string; count?: number }> = [];
      const seenTag = new Set<number>();
      for (const g of rawGroups ?? []) {
        const tid = Number(g.tagid);
        if (!Number.isFinite(tid) || seenTag.has(tid)) continue;
        seenTag.add(tid);
        targets.push({ tagid: tid, name: g.name || `分组${tid}`, count: Number(g.count) || 0 });
      }
      for (const tid of [-10, 0]) {
        if (!seenTag.has(tid)) {
          seenTag.add(tid);
          targets.push({ tagid: tid, name: tid === -10 ? '特别关注' : '默认分组' });
        }
      }

      for (const grp of targets) {
        if (!needExpand()) break;
        if (grp.count === 0) continue;
        try {
          const rTag = await collectFollowings({
            ps,
            maxPages: 250,
            delay,
            jitter,
            shouldStop,
            sleep,
            fetchPage: async (pn) => {
              const page = await fetchTagMembers({ tagid: grp.tagid, pn, ps });
              absorb(page?.list, grp.tagid);
              return { list: page?.list ?? [], total: grp.count };
            },
            onProgress: (p) => onProgress({ stage: `分组「${grp.name}」`, page: p.page, got: seen.size, total }),
          });
          pages += rTag.pages;
          if (rTag.stopped) stopped = true;
        } catch (e) {
          warnings.push(`分组「${grp.name}」拉取跳过：${(e as Error).message}`);
        }
      }
    } catch (e) {
      warnings.push(`读取分组列表失败：${(e as Error).message}`);
    }
  }

  const list = [...seen.values()];
  const truncated = total > 0 && list.length < total;
  const warning = truncated
    ? `已取到 ${list.length} / ${total} 人，可能受 B 站单分组深翻页上限限制；建议先分批写回腾出默认分组空间后再点重新拉取，或下方按名检索补充`
    : undefined;

  return { list, total, pages, stopped, truncated, warning, warnings };
}
