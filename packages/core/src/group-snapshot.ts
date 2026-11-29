import type {
  AccountInfo,
  BiliRelationTag,
  GroupSnapshot,
  GroupSnapshotMember,
  RawFollowing,
  UpSummary,
} from '@bilifan/host-contract';
import { chunk } from './plan.js';
import { isRiskCode } from './retry-policy.js';

/**
 * group-snapshot.ts — B 站线上分组快照抓取、校验与零删组复原（D21）
 *
 * 铁律：
 * 1. 复原操作绝不调用任何删组接口（Q8=A），仅同名重建缺失原组并移回成员；
 * 2. 写命令（createGroup / setGroup）严格单次 callOnce 执行，绝不自动重放。
 */

export const GROUP_SNAPSHOT_SCHEMA = 'bilifan-group-snapshot/1' as const;

const callOnce = <T>(fn: () => Promise<T>): Promise<T> => fn();

export function validateGroupSnapshot(
  raw: unknown
): { ok: true; snapshot: GroupSnapshot } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: '备份文件不是有效的 JSON 对象' };
  }
  const obj = raw as Partial<GroupSnapshot>;
  if (obj.schema !== GROUP_SNAPSHOT_SCHEMA) {
    return { ok: false, error: `不支持的备份格式（需 ${GROUP_SNAPSHOT_SCHEMA}）` };
  }
  if (!Array.isArray(obj.groups) || !Array.isArray(obj.members)) {
    return { ok: false, error: '备份文件缺少 groups 或 members 数组' };
  }
  const groups: BiliRelationTag[] = [];
  for (const g of obj.groups) {
    if (!g || typeof g !== 'object' || !Number.isFinite(Number(g.tagid))) continue;
    groups.push({
      tagid: Number(g.tagid),
      name: String(g.name ?? ''),
      count: Number(g.count) || 0,
    });
  }
  const members: GroupSnapshotMember[] = [];
  for (const m of obj.members) {
    const mid = Number(m?.mid);
    const origTag = Number(m?.origTag ?? 0);
    if (!Number.isFinite(mid) || mid <= 0 || !Number.isFinite(origTag)) continue;
    members.push({
      mid,
      uname: String(m?.uname ?? ''),
      origTag,
      special: Boolean(m?.special),
    });
  }
  return {
    ok: true,
    snapshot: {
      schema: GROUP_SNAPSHOT_SCHEMA,
      createdAt: typeof obj.createdAt === 'string' && obj.createdAt ? obj.createdAt : new Date().toISOString(),
      me: obj.me && typeof obj.me === 'object' ? obj.me : null,
      groups,
      members,
    },
  };
}

export interface CaptureSnapshotDeps {
  self: () => Promise<AccountInfo & { isLogin: boolean }>;
  groups: () => Promise<BiliRelationTag[]>;
  relationTagMembers: (opts: { tagid: number; pn?: number; ps?: number }) => Promise<{ list: RawFollowing[] }>;
  sleep?: (ms: number) => Promise<void>;
  delayMs?: number;
  maxPagesPerGroup?: number;
  onProgress?: (msg: string) => void;
}

export async function captureOnlineGroupSnapshot(
  deps: CaptureSnapshotDeps,
  localUps: ReadonlyArray<Pick<UpSummary, 'mid' | 'uname' | 'removed'>> = []
): Promise<GroupSnapshot> {
  const {
    self,
    groups: fetchGroups,
    relationTagMembers,
    sleep = async (ms) => new Promise((r) => setTimeout(r, ms)),
    delayMs = 180,
    maxPagesPerGroup = 100,
    onProgress,
  } = deps;

  const me = await self();
  if (!me?.isLogin) {
    throw Object.assign(new Error('未登录 B 站，无法获取线上分组快照'), { code: -101 });
  }
  const groups = await fetchGroups();
  const tagidsToScan = new Set<number>([-10]);
  for (const g of groups) {
    const tid = Number(g.tagid);
    if (tid > 0 && Number(g.count) > 0) tagidsToScan.add(tid);
  }

  const memberMap = new Map<number, GroupSnapshotMember>();
  const ps = 50;
  for (const tagid of tagidsToScan) {
    onProgress?.(`正在读取分组 ${tagid} 成员…`);
    const seenMids = new Set<number>();
    for (let pn = 1; pn <= maxPagesPerGroup; pn++) {
      const res = await relationTagMembers({ tagid, pn, ps });
      const list = res?.list ?? [];
      if (!list.length) break;
      let added = 0;
      for (const u of list) {
        const mid = Number(u.mid);
        if (!Number.isFinite(mid) || mid <= 0) continue;
        if (!seenMids.has(mid)) {
          seenMids.add(mid);
          added += 1;
        }
        const cur = memberMap.get(mid) ?? {
          mid,
          uname: String(u.uname ?? ''),
          origTag: 0,
          special: false,
        };
        if (!cur.uname && u.uname) cur.uname = String(u.uname);
        if (tagid === -10) cur.special = true;
        else if (tagid > 0 && cur.origTag === 0) cur.origTag = tagid;
        memberMap.set(mid, cur);
      }
      if (added === 0 || list.length < ps) break;
      if (delayMs > 0) await sleep(delayMs);
    }
  }

  for (const u of localUps) {
    if (u.removed) continue;
    const mid = Number(u.mid);
    if (!Number.isFinite(mid) || mid <= 0) continue;
    const cur = memberMap.get(mid);
    if (!cur) {
      memberMap.set(mid, { mid, uname: u.uname || '', origTag: 0, special: false });
    } else if (!cur.uname && u.uname) {
      cur.uname = u.uname;
    }
  }

  return {
    schema: GROUP_SNAPSHOT_SCHEMA,
    createdAt: new Date().toISOString(),
    me: { mid: me.mid, uname: me.uname, face: me.face },
    groups,
    members: [...memberMap.values()],
  };
}

export interface RestoreSnapshotDeps {
  groups: () => Promise<BiliRelationTag[]>;
  createGroup: (name: string) => Promise<{ name: string; tagid: number }>;
  setGroup: (fids: number[], tagid: number | string | number[]) => Promise<unknown>;
  sleep?: (ms: number) => Promise<void>;
  onLog?: (msg: string, level?: 'ok' | 'err' | 'info' | 'warn') => void;
  delayMs?: number;
  createDelayMs?: number;
}

export interface RestoreSnapshotResult {
  ok: boolean;
  createdGroups: number;
  moved: number;
  total: number;
  lines: string[];
  error?: { message: string; code?: number };
}

export async function restoreGroupSnapshot(
  snapshot: GroupSnapshot,
  deps: RestoreSnapshotDeps
): Promise<RestoreSnapshotResult> {
  const {
    groups: fetchGroups,
    createGroup,
    setGroup,
    sleep = async (ms) => new Promise((r) => setTimeout(r, ms)),
    onLog,
    delayMs = 1500,
    createDelayMs = 800,
  } = deps;

  const lines: string[] = [];
  const say = (msg: string, level: 'ok' | 'err' | 'info' | 'warn' = 'info') => {
    lines.push(msg);
    onLog?.(msg, level);
  };

  let createdGroups = 0;
  let moved = 0;
  const total = snapshot.members.length;

  try {
    const currentGroups = await fetchGroups();
    const byId = new Map(currentGroups.map((g) => [Number(g.tagid), g]));
    const byName = new Map(currentGroups.map((g) => [g.name.trim(), Number(g.tagid)]));
    const snapGroupMap = new Map(
      snapshot.groups.filter((g) => Number(g.tagid) > 0).map((g) => [Number(g.tagid), g])
    );

    const resolvedTagMap = new Map<number, number>();
    const neededOrigTags = new Set<number>();
    for (const m of snapshot.members) {
      if (m.origTag > 0) neededOrigTags.add(m.origTag);
    }

    for (const origTag of neededOrigTags) {
      const snapGroup = snapGroupMap.get(origTag);
      const existingById = byId.get(origTag);
      if (existingById && (!snapGroup || existingById.name.trim() === snapGroup.name.trim())) {
        resolvedTagMap.set(origTag, origTag);
        continue;
      }
      if (snapGroup) {
        const hitId = byName.get(snapGroup.name.trim());
        if (hitId != null) {
          resolvedTagMap.set(origTag, hitId);
          continue;
        }
        const created = await callOnce(() => createGroup(snapGroup.name));
        resolvedTagMap.set(origTag, created.tagid);
        byName.set(snapGroup.name.trim(), created.tagid);
        createdGroups += 1;
        say(`重建缺失原分组「${snapGroup.name}」(${created.tagid})`, 'ok');
        await sleep(createDelayMs);
      } else {
        resolvedTagMap.set(origTag, 0);
      }
    }

    const buckets = new Map<string, { target: number | number[]; fids: number[] }>();
    for (const m of snapshot.members) {
      const targetTag = m.origTag > 0 ? (resolvedTagMap.get(m.origTag) ?? 0) : 0;
      let target: number | number[];
      if (targetTag > 0 && m.special) target = [-10, targetTag];
      else if (targetTag > 0) target = targetTag;
      else if (m.special) target = -10;
      else target = 0;

      const key = Array.isArray(target) ? target.join(',') : String(target);
      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = { target, fids: [] };
        buckets.set(key, bucket);
      }
      bucket.fids.push(m.mid);
    }

    for (const [key, bucket] of buckets) {
      const batches = chunk(bucket.fids);
      for (let i = 0; i < batches.length; i++) {
        const batch = batches[i]!;
        await callOnce(() => setGroup(batch, bucket.target));
        moved += batch.length;
        say(`复原分组 [${key}] 第 ${i + 1}/${batches.length} 批 · 累计 ${moved}/${total}`, 'ok');
        if (i < batches.length - 1) await sleep(delayMs);
      }
      if (batches.length) await sleep(delayMs);
    }

    say(`复原完成：新建缺失组 ${createdGroups} 个，移回 ${moved}/${total} 个 UP（未删除任何分组）`, 'ok');
    return { ok: true, createdGroups, moved, total, lines };
  } catch (e) {
    const err = e as { message?: string; code?: number };
    const message = err?.message ?? String(e);
    say(`× 复原中断：${message}`, 'err');
    if (isRiskCode(err?.code)) {
      say('· 疑似触发风控，请稍后再试', 'warn');
    }
    return { ok: false, createdGroups, moved, total, lines, error: { message, code: err?.code } };
  }
}
