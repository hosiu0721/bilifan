import type {
  AccountInfo,
  CategoryDef,
  EmptyKind,
  FollowingsMeta,
  MergeStats,
  PortableBundle,
  RawFollowing,
  TidStat,
  VideoItem,
} from '@bilifan/host-contract';

/**
 * portable.ts — 跨端数据包协议（schema: bilifan/1）
 */

export const SCHEMA = 'bilifan/1' as const;

const num = (v: unknown): number => (Number.isFinite(Number(v)) ? Number(v) : 0);

/**
 * 头像地址安全归一化（D15）：
 * - 将 http:// 与 // 协议升级为 https://，消除桌面 CSP img-src 拦截明文 http://i0.hdslb.com；
 * - 仅放行 https:// 与合法 data:image/，其余协议（javascript:/file:/相对路径等）返回空串走首字圆标兜底。
 */
export function normalizeAvatarUrl(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return '';
  if (/^data:image\/[a-z0-9.+-]+(?:;[^,]*)?,/i.test(s)) return s;
  const upgraded = s.startsWith('//')
    ? `https:${s}`
    : /^http:\/\//i.test(s)
      ? `https://${s.slice(7)}`
      : s;
  if (!/^https:\/\//i.test(upgraded)) return '';
  try {
    const u = new URL(upgraded);
    return u.protocol === 'https:' && u.hostname ? u.toString() : '';
  } catch {
    return '';
  }
}

/**
 * 解析 B 站关注列表接口的 tag 字段（null / [] / [tagid, ...] / number）与顶层 special。
 * 空数组 [] 归为默认分组 0；含 -10 或 special === 1 标为特别关注（全局单一出处）。
 */
export function parseOrigTag(rawTag: unknown, rawSpecial: unknown = false): { origTag: number; special: boolean } {
  const first = Array.isArray(rawTag) ? rawTag[0] : rawTag;
  const origTag = first == null || !Number.isFinite(Number(first)) ? 0 : Number(first);
  const fromTag = Array.isArray(rawTag) ? rawTag.some((t) => Number(t) === -10) : origTag === -10;
  const special = fromTag || Number(rawSpecial) === 1 || rawSpecial === true;
  return { origTag, special };
}

/**
 * 序列化普通分组 origTag 与特别关注标记 special 为 B 站 tag 数组（修复双端导出 tag 失步）：
 *   - 两者并存时输出 [origTag, -10]，确保普通分组排首位、-10 不丢失
 *   - 仅特别关注输出 [-10]，仅普通分组输出 [origTag]，默认分组输出 []
 */
export function serializeOrigTag(origTag: unknown, special = false): number[] {
  const id = Number.isFinite(Number(origTag)) ? Number(origTag) : 0;
  const tags: number[] = [];
  if (id > 0) tags.push(id);
  if (special || id === -10) tags.push(-10);
  return tags;
}

function normalizeTids(tids: unknown): TidStat[] | null {
  if (!Array.isArray(tids)) return null;
  const out = tids
    .map((t: Record<string, unknown>) => ({
      tid: num(t?.tid),
      name: String(t?.name ?? '').trim(),
      count: num(t?.count),
    }))
    .filter((t) => t.name && t.count > 0);
  return out.length ? out : null;
}

export interface NormalizedUp {
  mid: number;
  uname: string;
  face: string;
  sign: string;
  origTag: number;
  special: boolean;
  videos: VideoItem[];
  fetchedAt: number;
  status: string;
  fans?: number;
  tids?: TidStat[];
  tidsAt?: number;
  fetchedMode?: string;
  fetchedTagLimit?: number;
  fetchedWithTname?: boolean;
  emptyKind?: EmptyKind;
  error?: string | null;
  errorCode?: number | null;
  removed?: boolean;
}

export function normalizeUp(u: Record<string, unknown> | null | undefined): NormalizedUp | null {
  if (!u || u.mid == null) return null;
  const rawVideos = Array.isArray(u.videos) ? u.videos : [];
  const videos: VideoItem[] = rawVideos
    .filter((v): v is Record<string, unknown> => Boolean(v && typeof v === 'object' && (v as Record<string, unknown>).bvid))
    .map((v) => ({
      bvid: String(v.bvid),
      title: String(v.title ?? ''),
      play: num(v.play),
      pubdate: num(v.pubdate),
      tname: String(v.tname ?? ''),
      source: v.source === 'recent' ? 'recent' : 'hot',
      tags: Array.isArray(v.tags) ? v.tags.filter(Boolean).map(String) : [],
    }));
  const out: NormalizedUp = {
    mid: num(u.mid),
    uname: String(u.uname ?? ''),
    face: normalizeAvatarUrl(u.face),
    sign: String(u.sign ?? ''),
    origTag: num(u.origTag),
    special: !!u.special || num(u.origTag) === -10,
    videos,
    fetchedAt: num(u.fetchedAt ?? u.ts),
    status: String(u.status || (videos.length ? 'ok' : 'pending')),
  };

  if (u.fans != null) out.fans = num(u.fans);
  const tids = normalizeTids(u.tids);
  if (tids) out.tids = tids;
  if (u.tidsAt != null) out.tidsAt = num(u.tidsAt);
  if (u.fetchedMode) out.fetchedMode = String(u.fetchedMode);
  if (u.fetchedTagLimit != null) out.fetchedTagLimit = num(u.fetchedTagLimit);
  if (u.fetchedWithTname != null) out.fetchedWithTname = !!u.fetchedWithTname;

  // 有清除语义的字段：源库有视频时显式写 null，防 mergeBundle 保留旧值
  const hasVideos = out.videos.length > 0;
  if (u.emptyKind) out.emptyKind = String(u.emptyKind) as EmptyKind;
  else if (hasVideos) out.emptyKind = null;
  if (u.error) out.error = String(u.error);
  else if (hasVideos) out.error = null;
  if (u.errorCode != null) out.errorCode = num(u.errorCode);
  else if (hasVideos) out.errorCode = null;

  if (u.removed) out.removed = true;

  return out;
}

export interface BuildBundleInput {
  account?: AccountInfo | null;
  followings?: (Partial<FollowingsMeta> & { list?: RawFollowing[] }) | null;
  ups?: Array<Record<string, unknown>> | Record<string, Record<string, unknown>>;
  categories?: CategoryDef[];
  assignments?: Record<string, string | string[]>;
  source?: string;
}

export function buildBundle({
  account = null,
  followings = null,
  ups = [],
  categories = [],
  assignments = {},
  source = 'unknown',
}: BuildBundleInput = {}): PortableBundle {
  const list = (Array.isArray(ups) ? ups : Object.values(ups))
    .map((u) => normalizeUp(u))
    .filter((u): u is NormalizedUp => u !== null);

  return {
    schema: SCHEMA,
    exportedAt: new Date().toISOString(),
    source,
    account: account
      ? { mid: num(account.mid), uname: String(account.uname ?? ''), face: normalizeAvatarUrl(account.face) }
      : null,
    followings: followings
      ? {
          total: num(followings.total),
          pages: num(followings.pages),
          ts: num(followings.ts),
          ...(followings.truncated ? { truncated: true } : {}),
          ...(followings.warning ? { warning: String(followings.warning) } : {}),
          list: (followings.list ?? []).map((u) => ({
            mid: num(u.mid),
            uname: String(u.uname ?? ''),
            face: normalizeAvatarUrl(u.face),
            sign: String(u.sign ?? ''),
            mtime: num(u.mtime),
            tag: u.tag ?? null,
            ...(Number(u.special) === 1 || u.special === true ? { special: 1 } : {}),
          })),
        }
      : null,
    ups: list,
    categories: (categories ?? []).map((c) => ({
      name: String(c.name ?? ''),
      keywords: Array.isArray(c.keywords) ? c.keywords.map(String) : [String(c.name ?? '')],
    })),
    assignments: Object.fromEntries(
      Object.entries(assignments ?? {}).map(([k, v]) => [
        String(k),
        Array.isArray(v) ? v.map(String).filter(Boolean) : String(v),
      ])
    ),
  };
}

export function validateBundle(obj: unknown): { ok: true } | { ok: false; error: string } {
  if (!obj || typeof obj !== 'object') return { ok: false, error: '文件内容不是对象' };
  const rec = obj as Record<string, unknown>;
  if (rec.schema !== SCHEMA) {
    return { ok: false, error: `数据包版本不匹配（期望 ${SCHEMA}，实际 ${String(rec.schema ?? '无')}）` };
  }
  if (!Array.isArray(rec.ups)) return { ok: false, error: '缺少 ups 数组' };
  if (rec.ups.length > 20000) return { ok: false, error: 'UP 数量异常（>20000），拒绝导入' };
  return { ok: true };
}

export function pruneInvalidAssignments(
  assignments: Record<string, string | string[]> = {},
  categories: ReadonlyArray<{ name?: string }> = [],
  { single = false, prune = true }: { single?: boolean; prune?: boolean } = {}
): { assignments: Record<string, string | string[]>; pruned: number; staleNames: string[] } {
  const valid = new Set((categories ?? []).map((c) => c?.name).filter((n): n is string => Boolean(n)));
  const cleaned: Record<string, string | string[]> = {};
  const staleNames = new Set<string>();
  let pruned = 0;

  for (const [mid, val] of Object.entries(assignments ?? {})) {
    const list = Array.isArray(val) ? val : val ? [val] : [];
    const kept: string[] = [];
    let droppedHere = false;
    for (const raw of list) {
      const name = String(raw ?? '').trim();
      if (!name) continue;
      // 「未分类」属于合法人工维持未分类状态，不判定为失效手动归属
      if (prune && name !== '未分类' && !valid.has(name)) {
        staleNames.add(name);
        droppedHere = true;
        continue;
      }
      if (!kept.includes(name)) kept.push(name);
    }
    if (droppedHere) pruned += 1;
    if (kept.length) {
      cleaned[mid] = single ? kept[0]! : Array.isArray(val) ? kept : kept[0]!;
    }
  }

  return { assignments: cleaned, pruned, staleNames: [...staleNames] };
}

export interface MergeCurrentState {
  ups?: Record<string | number, Record<string, unknown>> | Array<Record<string, unknown>>;
  followings?: (Partial<FollowingsMeta> & { list?: RawFollowing[] }) | null;
  categories?: CategoryDef[];
  assignments?: Record<string, string | string[]>;
}

export interface MergeOptions {
  preferNewer?: boolean;
  overwriteAssignments?: boolean;
  overwriteCategories?: boolean;
  pruneAssignments?: boolean;
  singleAssignment?: boolean;
}

export function mergeBundle(
  current: MergeCurrentState = {},
  bundle: Partial<PortableBundle> = {},
  opts: MergeOptions = {}
): {
  data: {
    ups: Record<number, Record<string, unknown>>;
    followings: (Partial<FollowingsMeta> & { list?: RawFollowing[] }) | null | undefined;
    categories: CategoryDef[];
    assignments: Record<string, string | string[]>;
  };
  stats: MergeStats;
} {
  const {
    preferNewer = true,
    overwriteAssignments = false,
    overwriteCategories = false,
    pruneAssignments = false,
    singleAssignment = false,
  } = opts;

  const curUps: Record<number, Record<string, unknown>> = Array.isArray(current.ups)
    ? Object.fromEntries(current.ups.map((u) => [num(u.mid), u]))
    : Object.fromEntries(Object.entries(current.ups ?? {}).map(([k, v]) => [num(k), v]));

  const stats: MergeStats = {
    addedUps: 0,
    updatedUps: 0,
    keptUps: 0,
    addedVideos: 0,
    addedAssignments: 0,
    updatedAssignments: 0,
    keptAssignments: 0,
  };

  for (const raw of bundle.ups ?? []) {
    const inc = normalizeUp(raw as unknown as Record<string, unknown>);
    if (!inc) continue;
    const cur = curUps[inc.mid];

    if (!cur) {
      curUps[inc.mid] = inc as unknown as Record<string, unknown>;
      stats.addedUps += 1;
      stats.addedVideos += inc.videos.length;
      continue;
    }

    const curAt = num(cur.fetchedAt ?? cur.ts);
    const incAt = inc.fetchedAt;
    const curVideos = Array.isArray(cur.videos) ? cur.videos : [];
    const curHasVideos = curVideos.length > 0 || num(cur.videoCount) > 0;
    const takeIncoming = !curHasVideos || (preferNewer ? incAt > curAt : true);

    if (takeIncoming) {
      const before = curVideos.length;
      curUps[inc.mid] = {
        ...cur,
        ...inc,
        face: inc.face || normalizeAvatarUrl(cur.face),
        special: inc.special || Boolean(cur.special),
        origTag: cur.origTag ?? inc.origTag,
      };
      stats.updatedUps += 1;
      stats.addedVideos += Math.max(0, inc.videos.length - before);
    } else {
      curUps[inc.mid] = {
        ...cur,
        uname: cur.uname || inc.uname,
        face: normalizeAvatarUrl(cur.face) || inc.face,
        sign: cur.sign || inc.sign,
      };
      stats.keptUps += 1;
    }
  }

  const assignments: Record<string, string | string[]> = { ...(current.assignments ?? {}) };
  for (const [mid, cat] of Object.entries(bundle.assignments ?? {})) {
    if (!cat || (Array.isArray(cat) && !cat.length)) continue;
    if (assignments[mid] === undefined) {
      assignments[mid] = cat;
      stats.addedAssignments += 1;
    } else if (overwriteAssignments) {
      assignments[mid] = cat;
      stats.updatedAssignments += 1;
    } else {
      stats.keptAssignments += 1;
    }
  }

  const curCats = current.categories ?? [];
  const categories =
    curCats.length && !overwriteCategories
      ? curCats
      : bundle.categories?.length
        ? bundle.categories
        : curCats;

  let finalAssignments = assignments;
  if (pruneAssignments || singleAssignment) {
    const p = pruneInvalidAssignments(assignments, categories, { single: singleAssignment, prune: pruneAssignments });
    finalAssignments = p.assignments;
    stats.prunedAssignments = p.pruned;
    stats.staleAssignmentNames = p.staleNames;
  }

  const curFol = current.followings;
  const incFol = bundle.followings;
  const hasFol = (f: (Partial<FollowingsMeta> & { list?: RawFollowing[] }) | null | undefined): boolean =>
    Boolean(f && ((f.list?.length ?? 0) > 0 || num(f.total) > 0));
  const followings = !hasFol(incFol)
    ? curFol
    : !hasFol(curFol) || num(incFol?.ts) > num(curFol?.ts)
      ? incFol
      : curFol;

  return { data: { ups: curUps, followings, categories, assignments: finalAssignments }, stats };
}

export function summarizeBundle(bundle: Partial<PortableBundle> = {}) {
  const ups = Array.isArray(bundle.ups) ? bundle.ups : [];
  const videos = ups.reduce((n, u) => n + (Array.isArray(u.videos) ? u.videos.length : 0), 0);
  return {
    ups: ups.length,
    withVideos: ups.filter((u) => Array.isArray(u.videos) && u.videos.length > 0).length,
    videos,
    categories: Array.isArray(bundle.categories) ? bundle.categories.length : 0,
    assignments: Object.keys(bundle.assignments ?? {}).length,
    followings: bundle.followings?.total ?? bundle.followings?.list?.length ?? 0,
    exportedAt: bundle.exportedAt ?? '',
    source: bundle.source ?? 'unknown',
  };
}
