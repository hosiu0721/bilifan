import type {
  AccountInfo,
  BiliRelationTag,
  ClassifyResult,
  GroupSnapshot,
  PortableBundle,
  RawFollowing,
  UpSummary,
} from '@bilifan/host-contract';
import { classifyUp } from './classify.js';
import { syncFollowingsAdaptive } from './followings-sync.js';
import { normalizeUp, parseOrigTag } from './portable.js';

/**
 * cross-account-source.ts — D27 跨号迁移三源统一解析与纯在线抓取（S1 / S2 / S3）
 *
 * 铁律：纯内存与只读在线抓取，绝不读写宿主 StoragePort。
 */

export const DEFAULT_GROUP_NAME = '默认分组' as const;

export const NO_CREATE_GROUP_NAMES: ReadonlySet<string> = new Set([
  '未分类',
  '未抓到视频',
  '已注销',
  DEFAULT_GROUP_NAME,
]);

export type CloneSourceFormat =
  | 'workbench-results'
  | 'bilifan/1'
  | 'bilifan-group-snapshot/1'
  | 'bilifan-results'
  | 'online-capture';

export interface CloneSourceItem {
  mid: number;
  uname: string;
  category: string;
  special: boolean;
}

export interface ParsedCloneSource {
  format: CloneSourceFormat;
  sourceAccount: { mid: number; uname: string } | null;
  items: CloneSourceItem[];
}

export interface CaptureOnlineCloneDeps {
  self: () => Promise<{ isLogin: boolean; mid: number; uname: string; face?: string }>;
  followings: (opts: {
    pn?: number;
    ps?: number;
    order?: string;
    orderType?: string;
  }) => Promise<{ total: number; list: RawFollowing[] }>;
  groups: () => Promise<BiliRelationTag[]>;
  relationTagMembers: (opts: { tagid: number; pn?: number; ps?: number }) => Promise<{ list: RawFollowing[] }>;
  sleep: (ms: number) => Promise<void>;
  shouldStop?: () => boolean;
  onProgress?: (p: { stage: string; page: number; got: number; total: number }) => void;
}

function firstCategory(val: unknown): string {
  if (Array.isArray(val)) return String(val[0] ?? '').trim();
  return String(val ?? '').trim();
}

function resolveGroupTagFromRaw(tag: RawFollowing['tag'], tagNameMap: ReadonlyMap<number, string>): string {
  const arr = Array.isArray(tag) ? tag : tag != null ? [tag] : [];
  for (const rawId of arr) {
    const id = Number(rawId);
    if (id > 0 && tagNameMap.has(id)) return tagNameMap.get(id)!;
  }
  return DEFAULT_GROUP_NAME;
}

/** S1：从当前工作台分类结果构建迁移源名单 */
export function buildCloneSourceFromResults(
  results: ReadonlyArray<ClassifyResult>,
  ups: ReadonlyArray<Pick<UpSummary, 'mid' | 'special' | 'origTag'>> = [],
  account: AccountInfo | null = null
): ParsedCloneSource {
  const specialSet = new Set<number>();
  for (const u of ups) {
    const mid = Math.trunc(Number(u?.mid));
    if (mid > 0 && (u.special || Number(u.origTag) === -10)) specialSet.add(mid);
  }
  const seen = new Set<number>();
  const items: CloneSourceItem[] = [];
  for (const r of results) {
    const mid = Math.trunc(Number(r?.mid));
    if (!Number.isFinite(mid) || mid <= 0 || seen.has(mid)) continue;
    seen.add(mid);
    const category =
      r.status === 'nodata'
        ? '未抓到视频'
        : r.primary && !NO_CREATE_GROUP_NAMES.has(r.primary)
          ? r.primary
          : '未分类';
    items.push({
      mid,
      uname: String(r.uname ?? `UID_${mid}`),
      category,
      special: specialSet.has(mid),
    });
  }
  if (!items.length) throw new Error('当前工作台没有可迁移的分类结果');
  return {
    format: 'workbench-results',
    sourceAccount: account?.mid ? { mid: Number(account.mid), uname: String(account.uname ?? '') } : null,
    items,
  };
}

/** S2b：解析 bilifan-group-snapshot/1 线上分组备份 */
export function buildCloneSourceFromSnapshot(snapshot: GroupSnapshot): ParsedCloneSource {
  if (!snapshot || snapshot.schema !== 'bilifan-group-snapshot/1' || !Array.isArray(snapshot.members)) {
    throw new Error('分组备份快照格式不正确');
  }
  const tagMap = new Map<number, string>();
  for (const g of snapshot.groups ?? []) {
    const id = Number(g?.tagid);
    const name = String(g?.name ?? '').trim();
    if (id > 0 && name) tagMap.set(id, name);
  }
  const seen = new Set<number>();
  const items: CloneSourceItem[] = [];
  for (const m of snapshot.members) {
    const mid = Math.trunc(Number(m?.mid));
    if (!Number.isFinite(mid) || mid <= 0 || seen.has(mid)) continue;
    seen.add(mid);
    const origTag = Number(m.origTag) || 0;
    items.push({
      mid,
      uname: String(m.uname ?? `UID_${mid}`),
      category: origTag > 0 ? (tagMap.get(origTag) ?? DEFAULT_GROUP_NAME) : DEFAULT_GROUP_NAME,
      special: Boolean(m.special || origTag === -10),
    });
  }
  if (!items.length) throw new Error('分组快照中未找到有效 UP 成员');
  return {
    format: 'bilifan-group-snapshot/1',
    sourceAccount: snapshot.me?.mid ? { mid: Number(snapshot.me.mid), uname: String(snapshot.me.uname ?? '') } : null,
    items,
  };
}

function parsePortableCloneSource(bundle: PortableBundle): ParsedCloneSource {
  const bundleCats = (bundle.categories ?? [])
    .map((c) => ({ name: String(c?.name ?? '').trim(), keywords: Array.isArray(c?.keywords) ? c.keywords.map(String) : [] }))
    .filter((c) => c.name && !NO_CREATE_GROUP_NAMES.has(c.name));
  const validCatNames = new Set(bundleCats.map((c) => c.name));

  const specialMap = new Map<number, boolean>();
  for (const f of bundle.followings?.list ?? []) {
    const mid = Math.trunc(Number(f?.mid));
    if (mid > 0) specialMap.set(mid, parseOrigTag(f.tag, f.special).special);
  }

  const upRecordMap = new Map<number, ReturnType<typeof normalizeUp>>();
  for (const rawUp of bundle.ups ?? []) {
    const normUp = normalizeUp(rawUp as unknown as Record<string, unknown>);
    if (normUp && normUp.mid > 0 && !upRecordMap.has(normUp.mid)) {
      upRecordMap.set(normUp.mid, normUp);
    }
  }

  const orderedMids: number[] = [];
  const baseNames = new Map<number, string>();
  const pushMid = (midRaw: unknown, unameRaw: unknown) => {
    const mid = Math.trunc(Number(midRaw));
    if (!Number.isFinite(mid) || mid <= 0 || baseNames.has(mid)) return;
    orderedMids.push(mid);
    baseNames.set(mid, String(unameRaw ?? `UID_${mid}`));
  };
  for (const u of bundle.ups ?? []) pushMid(u?.mid, u?.uname);
  for (const f of bundle.followings?.list ?? []) pushMid(f?.mid, f?.uname);

  const assignments = bundle.assignments ?? {};
  const items: CloneSourceItem[] = [];
  for (const mid of orderedMids) {
    const normUp = upRecordMap.get(mid) ?? null;
    const uname = normUp?.uname || baseNames.get(mid) || `UID_${mid}`;
    const special = Boolean(normUp?.special) || specialMap.get(mid) === true;
    const assigned = firstCategory(assignments[String(mid)]);

    let category: string = DEFAULT_GROUP_NAME;
    if (assigned === '未分类') {
      category = '未分类';
    } else if (assigned && !NO_CREATE_GROUP_NAMES.has(assigned) && (validCatNames.size === 0 || validCatNames.has(assigned))) {
      category = assigned;
    } else if (bundleCats.length > 0 && normUp && ((normUp.videos?.length ?? 0) > 0 || (normUp.tids?.length ?? 0) > 0)) {
      const clz = classifyUp(
        {
          mid,
          uname,
          face: normUp.face,
          videos: normUp.videos,
          tids: normUp.tids,
          status: normUp.status,
          emptyKind: normUp.emptyKind,
        },
        bundleCats
      );
      category = clz.status === 'ok' && clz.primary ? clz.primary : '未分类';
    }
    items.push({ mid, uname, category, special });
  }

  if (!items.length) throw new Error('数据包中未找到有效的 UP 列表');
  return {
    format: 'bilifan/1',
    sourceAccount: bundle.account?.mid
      ? { mid: Number(bundle.account.mid), uname: String(bundle.account.uname ?? '') }
      : null,
    items,
  };
}

/** S2：统一解析 bilifan/1 导出包、bilifan-group-snapshot/1 分组快照与 bilifan-results 结果文件 */
export function parseCloneSourceJson(rawText: string): ParsedCloneSource {
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(String(rawText ?? '')) as Record<string, unknown>;
  } catch {
    throw new Error('导入文件不是合法 JSON');
  }
  if (!obj || typeof obj !== 'object') throw new Error('JSON 顶层必须是对象');

  if (obj.schema === 'bilifan/1') return parsePortableCloneSource(obj as unknown as PortableBundle);
  if (obj.schema === 'bilifan-group-snapshot/1') return buildCloneSourceFromSnapshot(obj as unknown as GroupSnapshot);

  if (Array.isArray(obj.results)) {
    const seen = new Set<number>();
    const items: CloneSourceItem[] = [];
    for (const raw of obj.results) {
      const rec = raw as Record<string, unknown>;
      const mid = Math.trunc(Number(rec?.mid));
      if (!Number.isFinite(mid) || mid <= 0 || seen.has(mid)) continue;
      seen.add(mid);
      const cat = String(rec.primary ?? firstCategory(rec.categories) ?? '').trim() || '未分类';
      items.push({ mid, uname: String(rec.uname ?? `UID_${mid}`), category: cat, special: Boolean(rec.special) });
    }
    if (!items.length) throw new Error('结果文件中未找到有效 UP 条目');
    const acc = obj.account as Record<string, unknown> | null | undefined;
    return {
      format: 'bilifan-results',
      sourceAccount: acc?.mid ? { mid: Number(acc.mid), uname: String(acc.uname ?? '') } : null,
      items,
    };
  }

  throw new Error('不支持的文件格式：仅支持 bilifan/1 数据包、分组备份快照或分类结果 JSON');
}

/** S3：纯在线抓取当前登录源账号的关注与分组，绝不读写本地 StoragePort */
export async function captureOnlineCloneSource(deps: CaptureOnlineCloneDeps): Promise<ParsedCloneSource> {
  const me = await deps.self();
  if (!me.isLogin || !me.mid) {
    throw new Error('当前未登录 B 站源账号，请先登录后再抓取');
  }
  const onlineGroups = await deps.groups();
  const tagNameMap = new Map<number, string>();
  for (const g of onlineGroups) {
    const id = Number(g?.tagid);
    const name = String(g?.name ?? '').trim();
    if (id > 0 && name) tagNameMap.set(id, name);
  }

  const collected = await syncFollowingsAdaptive({
    ps: 50,
    delay: 360,
    shouldStop: deps.shouldStop,
    sleep: deps.sleep,
    fetchFollowings: deps.followings,
    fetchGroups: async () => onlineGroups,
    fetchTagMembers: deps.relationTagMembers,
    onProgress: deps.onProgress,
  });

  if (!collected.list.length) {
    throw new Error('未获取到源账号任何关注数据');
  }

  const seen = new Set<number>();
  const items: CloneSourceItem[] = [];
  for (const f of collected.list) {
    const mid = Math.trunc(Number(f?.mid));
    if (!Number.isFinite(mid) || mid <= 0 || seen.has(mid)) continue;
    seen.add(mid);
    const { special } = parseOrigTag(f.tag, f.special);
    items.push({
      mid,
      uname: String(f.uname ?? `UID_${mid}`),
      category: resolveGroupTagFromRaw(f.tag, tagNameMap),
      special,
    });
  }

  return {
    format: 'online-capture',
    sourceAccount: { mid: Number(me.mid), uname: String(me.uname ?? `UID_${me.mid}`) },
    items,
  };
}
