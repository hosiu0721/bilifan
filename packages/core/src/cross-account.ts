import type { BiliRelationTag, PortableBundle, RawFollowing } from '@bilifan/host-contract';
import { chunk, UNCLASSIFIED } from './plan.js';
import { parseOrigTag } from './portable.js';
import { isRiskCode } from './retry-policy.js';

/**
 * cross-account.ts — D22 开发者模式：跨账号关注与分组克隆引擎（写命令严格 0 重放）
 *
 * 安全原则：
 *   1. 解析外部源 JSON 完全在内存完成，绝不写入宿主 StoragePort；
 *   2. followUser / createGroup / setGroup 统一通过 callOnce 一次性调用，失败即停并保留断点；
 *   3. 遇到 22009 / -352 / -412 / -799 / -101 / -111 或中止信号立即安全停止；
 *   4. syncSpecial 默认严格为 false，仅人工勾选时同步特别关注（-10）。
 */

export const DEFAULT_CLONE_BATCH_LIMIT = 50;
export const MIN_CLONE_BATCH_LIMIT = 1;
export const MAX_CLONE_BATCH_LIMIT = 100;
export const CLONE_DELAY_MIN_MS = 1800;
export const CLONE_DELAY_MAX_MS = 3200;
export const CLONE_CHECKPOINT_PREFIX = 'bf_clone_done_';

/** 显式一次性调用：保证写命令绝不自动重放 */
const callOnce = <T>(fn: () => Promise<T>): Promise<T> => fn();

const STOP_FOLLOW_CODES = new Set([22009, -101, -111, -352, -412, -799]);

export interface CloneSourceItem {
  mid: number;
  uname: string;
  category: string;
  special: boolean;
}

export interface ParsedCloneSource {
  format: 'bilifan/1' | 'bilifan-results';
  sourceAccount: { mid: number; uname: string } | null;
  items: CloneSourceItem[];
}

export interface CloneMemberPlan extends CloneSourceItem {
  alreadyFollowed: boolean;
  alreadyDone: boolean;
  action: 'done' | 'group-only' | 'follow-and-group';
}

export interface CloneGroupPlan {
  category: string;
  existingTagid: number | null;
  members: CloneMemberPlan[];
  needFollowCount: number;
  groupOnlyCount: number;
  doneCount: number;
}

export interface CrossAccountPlan {
  groups: CloneGroupPlan[];
  summary: {
    total: number;
    needFollow: number;
    groupOnly: number;
    alreadyDone: number;
  };
}

export interface CloneProgress {
  phase: 'follow' | 'group';
  doneFollows: number;
  totalFollows: number;
  doneGroups: number;
  totalGroups: number;
  currentUname?: string;
}

export interface RunCrossAccountDeps {
  selectedMids?: ReadonlySet<number>;
  syncSpecial?: boolean;
  maxNewFollows?: number;
  delayRangeMs?: [number, number];
  onlineGroups?: ReadonlyArray<Pick<BiliRelationTag, 'tagid' | 'name'>>;
  followUser: (fid: number) => Promise<{ fid: number; status: 'followed' | 'already' | 'self' }>;
  createGroup: (name: string) => Promise<{ tagid: number }>;
  setGroup: (fids: number[], tagid: number | string | number[]) => Promise<unknown>;
  sleep: (ms: number) => Promise<void>;
  random?: () => number;
  signal?: AbortSignal;
  onProgress?: (p: CloneProgress) => void;
  onFollowedMid?: (mid: number) => void;
  onDoneMid?: (mid: number) => void;
  onLog?: (msg: string, level?: 'ok' | 'err' | 'info' | 'warn') => void;
}

export interface RunCrossAccountResult {
  ok: boolean;
  followedCount: number;
  alreadyFollowedCount: number;
  skippedSelfCount: number;
  groupedCount: number;
  createdGroups: Array<{ category: string; tagid: number }>;
  doneMids: number[];
  stoppedReason?: 'quota' | 'aborted' | 'limit' | 'risk' | 'auth' | 'error';
  error?: { message: string; code?: number };
}

export function clampCloneBatchLimit(limit?: number): number {
  const n = Math.trunc(Number(limit));
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_CLONE_BATCH_LIMIT;
  return Math.max(MIN_CLONE_BATCH_LIMIT, Math.min(MAX_CLONE_BATCH_LIMIT, n));
}

export function cloneCheckpointKey(targetMid: number): string {
  return `${CLONE_CHECKPOINT_PREFIX}${Math.trunc(Number(targetMid) || 0)}`;
}

function firstCategory(val: unknown): string {
  if (Array.isArray(val)) return String(val[0] ?? '').trim();
  return String(val ?? '').trim();
}

export function parseCloneSourceJson(rawText: string): ParsedCloneSource {
  let obj: Record<string, unknown>;
  try {
    obj = JSON.parse(String(rawText ?? '')) as Record<string, unknown>;
  } catch {
    throw new Error('导入文件不是合法 JSON');
  }
  if (!obj || typeof obj !== 'object') throw new Error('JSON 顶层必须是对象');

  const seen = new Set<number>();
  const items: CloneSourceItem[] = [];

  if (obj.schema === 'bilifan/1') {
    const bundle = obj as unknown as PortableBundle;
    const specialMap = new Map<number, boolean>();
    for (const f of bundle.followings?.list ?? []) {
      const mid = Math.trunc(Number(f?.mid));
      if (mid > 0) specialMap.set(mid, parseOrigTag(f.tag, f.special).special);
    }
    const assignments = bundle.assignments ?? {};
    const primarySource = Array.isArray(bundle.ups) && bundle.ups.length ? bundle.ups : bundle.followings?.list ?? [];
    for (const raw of primarySource) {
      const rec = raw as unknown as Record<string, unknown>;
      const mid = Math.trunc(Number(rec?.mid));
      if (!Number.isFinite(mid) || mid <= 0 || seen.has(mid)) continue;
      seen.add(mid);
      const assigned = firstCategory(assignments[String(mid)]);
      const special = Boolean(rec.special) || specialMap.get(mid) === true;
      items.push({
        mid,
        uname: String(rec.uname ?? `UID_${mid}`),
        category: assigned || '未分类',
        special,
      });
    }
    if (!items.length) throw new Error('数据包中未找到有效的 UP 列表');
    return {
      format: 'bilifan/1',
      sourceAccount: bundle.account
        ? { mid: Number(bundle.account.mid) || 0, uname: String(bundle.account.uname ?? '') }
        : null,
      items,
    };
  }

  if (Array.isArray(obj.results)) {
    for (const raw of obj.results) {
      const rec = raw as Record<string, unknown>;
      const mid = Math.trunc(Number(rec?.mid));
      if (!Number.isFinite(mid) || mid <= 0 || seen.has(mid)) continue;
      seen.add(mid);
      const cat = String(rec.primary ?? firstCategory(rec.categories) ?? '').trim() || '未分类';
      items.push({
        mid,
        uname: String(rec.uname ?? `UID_${mid}`),
        category: cat,
        special: Boolean(rec.special),
      });
    }
    if (!items.length) throw new Error('结果文件中未找到有效 UP 条目');
    return { format: 'bilifan-results', sourceAccount: null, items };
  }

  throw new Error('不支持的文件格式：仅支持 bilifan/1 数据包或分类结果 JSON');
}

export function diffCrossAccountPlan(
  sourceItems: ReadonlyArray<CloneSourceItem>,
  onlineFollowings: ReadonlyArray<Pick<RawFollowing, 'mid'>>,
  onlineGroups: ReadonlyArray<Pick<BiliRelationTag, 'tagid' | 'name'>>,
  doneSet: ReadonlySet<number> = new Set()
): CrossAccountPlan {
  const followedSet = new Set<number>();
  for (const f of onlineFollowings ?? []) {
    const mid = Math.trunc(Number(f?.mid));
    if (mid > 0) followedSet.add(mid);
  }
  const groupTagMap = new Map<string, number>();
  for (const g of onlineGroups ?? []) {
    const name = String(g?.name ?? '').trim();
    if (name && Number(g.tagid) > 0) groupTagMap.set(name, Number(g.tagid));
  }

  const buckets = new Map<string, CloneMemberPlan[]>();
  let total = 0;
  let needFollow = 0;
  let groupOnly = 0;
  let alreadyDone = 0;

  for (const item of sourceItems ?? []) {
    const mid = Math.trunc(Number(item?.mid));
    if (!Number.isFinite(mid) || mid <= 0) continue;
    total += 1;
    const cat = String(item.category ?? '').trim() || '未分类';
    const alreadyFollowed = followedSet.has(mid);
    const isDone = doneSet.has(mid);
    const action: CloneMemberPlan['action'] = isDone
      ? 'done'
      : alreadyFollowed
        ? 'group-only'
        : 'follow-and-group';
    if (action === 'done') alreadyDone += 1;
    else if (action === 'group-only') groupOnly += 1;
    else needFollow += 1;

    const list = buckets.get(cat) ?? [];
    list.push({ ...item, mid, category: cat, alreadyFollowed, alreadyDone: isDone, action });
    buckets.set(cat, list);
  }

  const groups: CloneGroupPlan[] = [...buckets.entries()].map(([category, members]) => ({
    category,
    existingTagid: UNCLASSIFIED.has(category) ? null : (groupTagMap.get(category) ?? null),
    members,
    needFollowCount: members.filter((m) => m.action === 'follow-and-group').length,
    groupOnlyCount: members.filter((m) => m.action === 'group-only').length,
    doneCount: members.filter((m) => m.action === 'done').length,
  }));

  return { groups, summary: { total, needFollow, groupOnly, alreadyDone } };
}

function classifyStopReason(code: number | undefined): RunCrossAccountResult['stoppedReason'] {
  if (code === 22009) return 'limit';
  if (code === -101 || code === -111) return 'auth';
  if (code != null && (isRiskCode(code) || STOP_FOLLOW_CODES.has(code))) return 'risk';
  return 'error';
}

export async function runCrossAccountClone(
  plan: CrossAccountPlan,
  deps: RunCrossAccountDeps
): Promise<RunCrossAccountResult> {
  const {
    selectedMids,
    syncSpecial = false,
    delayRangeMs = [CLONE_DELAY_MIN_MS, CLONE_DELAY_MAX_MS],
    onlineGroups = [],
    followUser,
    createGroup,
    setGroup,
    sleep,
    random = Math.random,
    signal,
    onProgress,
    onFollowedMid,
    onDoneMid,
    onLog,
  } = deps;

  const quota = clampCloneBatchLimit(deps.maxNewFollows);
  const [minDelay, maxDelay] = delayRangeMs;
  const groupTagMap = new Map<string, number>();
  for (const g of onlineGroups) {
    const name = String(g?.name ?? '').trim();
    if (name && Number(g.tagid) > 0) groupTagMap.set(name, Number(g.tagid));
  }

  const activeMembers: CloneMemberPlan[] = [];
  for (const grp of plan.groups) {
    if (grp.existingTagid != null && grp.existingTagid > 0) {
      groupTagMap.set(grp.category, grp.existingTagid);
    }
    for (const m of grp.members) {
      if (m.alreadyDone) continue;
      if (selectedMids && !selectedMids.has(m.mid)) continue;
      activeMembers.push(m);
    }
  }

  const followQueue = activeMembers.filter((m) => !m.alreadyFollowed);
  const totalFollows = Math.min(followQueue.length, quota);
  const readyForGroup: CloneMemberPlan[] = activeMembers.filter((m) => m.alreadyFollowed);
  const doneMids: number[] = [];
  const createdGroups: Array<{ category: string; tagid: number }> = [];

  let followedCount = 0;
  let alreadyFollowedCount = 0;
  let skippedSelfCount = 0;
  let groupedCount = 0;
  let stoppedReason: RunCrossAccountResult['stoppedReason'];
  let error: RunCrossAccountResult['error'];

  for (let i = 0; i < followQueue.length; i += 1) {
    const m = followQueue[i]!;
    if (signal?.aborted) {
      stoppedReason = 'aborted';
      onLog?.('已手动暂停跨号迁移：已关注成员已记入本轮状态，已归组完成部分已写入断点', 'warn');
      break;
    }
    if (followedCount >= quota) {
      stoppedReason = 'quota';
      onLog?.(`已达到单批关注上限（${quota} 人），停止继续新关注`, 'info');
      break;
    }
    if (i > 0) {
      const span = Math.max(0, maxDelay - minDelay);
      await sleep(Math.round(minDelay + random() * span));
      if (signal?.aborted) {
        stoppedReason = 'aborted';
        onLog?.('已手动暂停跨号迁移：已关注成员已记入本轮状态，已归组完成部分已写入断点', 'warn');
        break;
      }
    }

    try {
      const res = await callOnce(() => followUser(m.mid));
      if (res.status === 'self') {
        skippedSelfCount += 1;
        doneMids.push(m.mid);
        onDoneMid?.(m.mid);
        onLog?.(`${m.uname} (${m.mid}) 为当前账号自身，已跳过`, 'info');
      } else {
        if (res.status === 'already') alreadyFollowedCount += 1;
        else followedCount += 1;
        readyForGroup.push(m);
        onFollowedMid?.(m.mid);
        onLog?.(`${res.status === 'already' ? '已关注过' : '关注成功'}：${m.uname} (${m.mid})`, 'ok');
      }
      onProgress?.({
        phase: 'follow',
        doneFollows: followedCount + alreadyFollowedCount,
        totalFollows,
        doneGroups: 0,
        totalGroups: 0,
        currentUname: m.uname,
      });
    } catch (e) {
      const code = (e as { code?: number })?.code;
      const msg = (e as Error)?.message || '关注失败';
      stoppedReason = classifyStopReason(code);
      error = { message: msg, code };
      onLog?.(`关注 ${m.uname} (${m.mid}) 失败：${msg}${code != null ? ` (code=${code})` : ''}，已立即停止`, 'err');
      return {
        ok: false,
        followedCount,
        alreadyFollowedCount,
        skippedSelfCount,
        groupedCount,
        createdGroups,
        doneMids,
        stoppedReason,
        error,
      };
    }
  }

  // 若是手动中止且没有已就绪成员或处于风控中止，不再做归组；quota 达到时为本批已关注成员完成归组
  if (stoppedReason === 'aborted') {
    return {
      ok: false,
      followedCount,
      alreadyFollowedCount,
      skippedSelfCount,
      groupedCount,
      createdGroups,
      doneMids,
      stoppedReason,
    };
  }

  const byCat = new Map<string, CloneMemberPlan[]>();
  for (const m of readyForGroup) {
    if (UNCLASSIFIED.has(m.category) && !(syncSpecial && m.special)) {
      doneMids.push(m.mid);
      onDoneMid?.(m.mid);
      continue;
    }
    const list = byCat.get(m.category) ?? [];
    list.push(m);
    byCat.set(m.category, list);
  }

  const groupEntries = [...byCat.entries()];
  let doneGroups = 0;

  for (const [category, members] of groupEntries) {
    if (signal?.aborted) {
      stoppedReason = 'aborted';
      break;
    }
    try {
      let tagid = UNCLASSIFIED.has(category) ? 0 : (groupTagMap.get(category) ?? 0);
      if (!UNCLASSIFIED.has(category) && !tagid) {
        const created = await callOnce(() => createGroup(category));
        tagid = Number(created.tagid);
        groupTagMap.set(category, tagid);
        createdGroups.push({ category, tagid });
        onLog?.(`已新建目标分组「${category}」(tagid=${tagid})`, 'info');
      }

      const normal = members.filter((m) => !(syncSpecial && m.special));
      const specialList = syncSpecial ? members.filter((m) => m.special) : [];

      for (const batch of chunk(normal, 10)) {
        if (!tagid) break;
        const fids = batch.map((m) => m.mid);
        await callOnce(() => setGroup(fids, tagid));
        groupedCount += fids.length;
        for (const mid of fids) {
          doneMids.push(mid);
          onDoneMid?.(mid);
        }
      }

      for (const batch of chunk(specialList, 10)) {
        const fids = batch.map((m) => m.mid);
        const tagTarget: number[] = tagid ? [-10, tagid] : [-10];
        await callOnce(() => setGroup(fids, tagTarget));
        groupedCount += fids.length;
        for (const mid of fids) {
          doneMids.push(mid);
          onDoneMid?.(mid);
        }
      }

      doneGroups += 1;
      onProgress?.({
        phase: 'group',
        doneFollows: followedCount + alreadyFollowedCount,
        totalFollows,
        doneGroups,
        totalGroups: groupEntries.length,
        currentUname: category,
      });
      onLog?.(`分组「${category}」已归组 ${members.length} 人`, 'ok');
    } catch (e) {
      const code = (e as { code?: number })?.code;
      const msg = (e as Error)?.message || '归组失败';
      stoppedReason = classifyStopReason(code);
      error = { message: msg, code };
      onLog?.(`分组「${category}」归组失败：${msg}，已立即停止`, 'err');
      return {
        ok: false,
        followedCount,
        alreadyFollowedCount,
        skippedSelfCount,
        groupedCount,
        createdGroups,
        doneMids,
        stoppedReason,
        error,
      };
    }
  }

  return {
    ok: stoppedReason == null || stoppedReason === 'quota',
    followedCount,
    alreadyFollowedCount,
    skippedSelfCount,
    groupedCount,
    createdGroups,
    doneMids,
    ...(stoppedReason ? { stoppedReason } : {}),
  };
}
