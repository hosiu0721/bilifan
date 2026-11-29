import type { UndoEntry } from '@bilifan/host-contract';
import { chunk } from './plan.js';
import { isRiskCode } from './retry-policy.js';

/**
 * writeback-flow.ts — 写回与撤销单次执行状态机（严禁自动重放）
 */

export const DEFAULTS = {
  delayMs: 1500,
  createDelayMs: 800,
} as const;

/** 显式一次性调用：让「写命令绝不重放」成为结构保证 */
const callOnce = <T>(fn: () => Promise<T>): Promise<T> => fn();

export interface WritebackRowInput {
  category: string;
  target: string | number;
  fids: number[];
  skip?: boolean;
}

export interface RunWritebackDeps {
  createGroup: (name: string) => Promise<{ tagid: number }>;
  setGroup(fids: number[], tagid: number | string | number[]): Promise<unknown>;
  getOrigTag: (mid: number) => number;
  isSpecial?: (mid: number) => boolean;
  sleep: (ms: number) => Promise<void>;
  onLog?: (msg: string, level?: 'ok' | 'err' | 'info' | 'warn') => void;
  chunkFn?: <T>(arr: readonly T[], size?: number) => T[][];
  delayMs?: number;
  createDelayMs?: number;
  /** @deprecated 写命令一律不重放，该参数不参与决策 */
  retry?: number;
}

export interface RunWritebackResult {
  ok: boolean;
  moved: number;
  undo: UndoEntry[];
  lines: string[];
  groups: Array<{ category: string; tagid: number; count: number }>;
  completedRows: number;
  totalRows: number;
  error?: { message: string; code?: number; stage: 'create' | 'move' | null };
}

export async function runWriteback(
  rows: ReadonlyArray<WritebackRowInput>,
  deps: RunWritebackDeps
): Promise<RunWritebackResult> {
  const {
    createGroup,
    setGroup,
    getOrigTag,
    isSpecial,
    sleep,
    onLog,
    chunkFn = chunk,
    delayMs = DEFAULTS.delayMs,
    createDelayMs = DEFAULTS.createDelayMs,
  } = deps ?? ({} as RunWritebackDeps);

  if (!Array.isArray(rows) || !rows.length) throw new Error('没有可执行的写回行');
  for (const fn of ['createGroup', 'setGroup', 'getOrigTag', 'sleep'] as const) {
    if (typeof deps?.[fn] !== 'function') throw new Error(`缺少依赖：${fn}`);
  }

  const active = rows.filter((r) => !r.skip);
  const lines: string[] = [];
  const undo: UndoEntry[] = [];
  const groups: Array<{ category: string; tagid: number; count: number }> = [];
  let moved = 0;
  let completedRows = 0;
  let stage: 'create' | 'move' | null = null;
  let currentRow: WritebackRowInput | null = null;

  const say = (msg: string, level: 'ok' | 'err' | 'info' | 'warn' = 'ok') => {
    lines.push(msg);
    onLog?.(msg, level);
  };

  try {
    for (const row of active) {
      currentRow = row;
      let tagid: number | null = row.target === 'new' ? null : Number(row.target);

      if (row.target === 'new') {
        stage = 'create';
        const created = await callOnce(() => createGroup(row.category));
        tagid = created?.tagid ?? null;
        if (tagid == null) throw new Error(`新建分组「${row.category}」没有返回 tagid`);
        say(`新建分组「${row.category}」(${tagid})`);
        await sleep(createDelayMs);
      }

      stage = 'move';
      const batches = chunkFn<number>(row.fids ?? []);
      const keepSpecial = typeof isSpecial === 'function' && Number(tagid) > 0;
      for (let i = 0; i < batches.length; i++) {
        const batch = batches[i]!;
        const normalFids = keepSpecial ? batch.filter((fid) => !isSpecial(fid)) : batch;
        const specialFids = keepSpecial ? batch.filter((fid) => isSpecial(fid)) : [];

        if (normalFids.length) {
          await callOnce(() => setGroup(normalFids, tagid!));
          for (const fid of normalFids) undo.push({ fid, tagid: getOrigTag(fid) ?? 0 });
          moved += normalFids.length;
        }
        if (specialFids.length) {
          if (normalFids.length) await sleep(Math.min(delayMs, 500));
          await callOnce(() => setGroup(specialFids, [-10, tagid!]));
          for (const fid of specialFids) undo.push({ fid, tagid: getOrigTag(fid) ?? 0 });
          moved += specialFids.length;
        }

        say(`「${row.category}」第 ${i + 1}/${batches.length} 批 · 累计 ${moved} 个`);

        if (i < batches.length - 1) await sleep(delayMs);
      }

      groups.push({ category: row.category, tagid: tagid!, count: (row.fids ?? []).length });
      completedRows += 1;
      if (batches.length) await sleep(delayMs);
    }

    say(`全部完成，共移动 ${moved} 个 UP`);
    return { ok: true, moved, undo, lines, groups, completedRows, totalRows: active.length };
  } catch (e) {
    const err = e as { message?: string; code?: number } | undefined;
    const error = { message: err?.message ?? String(e), code: err?.code, stage };
    say(`× 中断：${error.message}${error.code ? `（${error.code}）` : ''}`, 'err');
    if (stage === 'create') {
      say(`· 新建分组「${currentRow?.category ?? '?'}」被 B 站拒绝。`, 'info');
      say('· 如果你的分组数确实已经到顶，把部分分类改成「→ 已有分组」或「不写回」再试。', 'info');
      say('· 已经建好的分组、已经移动的 UP 都还在，可在结果里撤销。', 'info');
    }
    say(`· 已完成 ${completedRows}/${active.length} 个分类，已移动 ${moved} 个 UP`, 'info');
    if (isRiskCode(error.code)) {
      say('· 疑似触发风控，建议等几分钟再试，并降低操作速度', 'info');
    }
    return { ok: false, moved, undo, lines, groups, completedRows, totalRows: active.length, error };
  }
}

export function pruneUndoLog<T>(current: T[], entries: T[], consumed?: ReadonlyArray<number>): T[] | null {
  if (current !== entries) return null;
  const done = new Set(consumed ?? []);
  return entries.filter((_, i) => !done.has(i));
}

export function countUndoable(undo: ReadonlyArray<Partial<UndoEntry>> = []) {
  const seen = new Set<number>();
  let undoable = 0;
  let special = 0;
  let invalid = 0;
  let duplicates = 0;
  for (const u of undo) {
    const fid = Number(u?.fid);
    const tagid = Number(u?.tagid);
    if (!Number.isFinite(fid) || fid <= 0 || !Number.isFinite(tagid)) {
      invalid += 1;
      continue;
    }
    if (seen.has(fid)) {
      duplicates += 1;
      continue;
    }
    seen.add(fid);
    if (tagid === -10) {
      special += 1;
      continue;
    }
    undoable += 1;
  }
  return { undoable, special, invalid, duplicates };
}

export interface RunUndoDeps {
  setGroup: (fids: number[], tagid: number) => Promise<unknown>;
  sleep?: (ms: number) => Promise<void>;
  onLog?: (msg: string, level?: 'ok' | 'err' | 'info' | 'warn') => void;
  delayMs?: number;
  chunkFn?: <T>(arr: readonly T[], size?: number) => T[][];
}

export async function runUndo(undo: ReadonlyArray<Partial<UndoEntry>> = [], deps: RunUndoDeps) {
  const {
    setGroup,
    sleep = async () => {},
    onLog = () => {},
    delayMs = DEFAULTS.delayMs,
    chunkFn = chunk,
  } = deps;
  const say = (msg: string, level: 'ok' | 'err' | 'info' | 'warn' = 'info') => onLog(msg, level);

  const byTag = new Map<string, Array<{ fid: number; tagid: number; idx: number }>>();
  const skipped: UndoEntry[] = [];
  const dropped: Array<{ fid: unknown; tagid: unknown; reason: 'invalid' | 'duplicate' }> = [];
  const consumed = new Set<number>();
  const seenFid = new Set<number>();
  let invalid = 0;
  let duplicates = 0;

  for (let i = 0; i < undo.length; i++) {
    const u = undo[i];
    const fid = Number(u?.fid);
    const tagid = Number(u?.tagid);
    if (!Number.isFinite(fid) || fid <= 0 || !Number.isFinite(tagid)) {
      invalid += 1;
      dropped.push({ fid: u?.fid ?? null, tagid: u?.tagid ?? null, reason: 'invalid' });
      consumed.add(i);
      continue;
    }
    if (seenFid.has(fid)) {
      duplicates += 1;
      dropped.push({ fid, tagid, reason: 'duplicate' });
      consumed.add(i);
      continue;
    }
    seenFid.add(fid);
    if (tagid === -10) {
      skipped.push({ fid, tagid });
      consumed.add(i);
      continue;
    }
    const key = String(tagid);
    let bucket = byTag.get(key);
    if (!bucket) {
      bucket = [];
      byTag.set(key, bucket);
    }
    bucket.push({ fid, tagid, idx: i });
  }

  const total = [...byTag.values()].reduce((n, a) => n + a.length, 0);
  if (!total) {
    return {
      ok: true,
      restored: 0,
      total: 0,
      skippedSpecial: skipped.length,
      invalid,
      duplicates,
      completedTags: 0,
      error: null as { message: string; code?: number } | null,
      done: [] as UndoEntry[],
      skipped,
      dropped,
      consumed: [...consumed],
    };
  }

  say(`开始撤销：${total} 个 UP → ${byTag.size} 个原分组`);
  if (skipped.length) {
    say(`· ${skipped.length} 个原本在「特别关注」，不会自动恢复（接口能否以 -10 为目标未确认）`, 'warn');
  }

  let restored = 0;
  let completedTags = 0;
  let err: { message: string; code?: number } | null = null;
  const done: UndoEntry[] = [];

  try {
    for (const [key, items] of byTag) {
      const tagid = Number(key);
      const batches = chunkFn<{ fid: number; tagid: number; idx: number }>(items);
      for (let i = 0; i < batches.length; i++) {
        const batch = batches[i]!;
        await callOnce(() => setGroup(batch.map((x) => x.fid), tagid));
        for (const x of batch) {
          done.push({ fid: x.fid, tagid: x.tagid });
          consumed.add(x.idx);
        }
        restored += batch.length;
        say(`↩ 已移回 ${restored}/${total}`);
        if (i < batches.length - 1) await sleep(delayMs);
      }
      completedTags += 1;
      await sleep(delayMs);
    }
    say('撤销完成');
  } catch (e) {
    const errorObj = e as { message?: string; code?: number } | undefined;
    err = { message: errorObj?.message ?? String(e), code: errorObj?.code };
    say(`× 撤销中断：${err.message}`, 'err');
    say(`· 已移回 ${restored}/${total} 个`, 'info');
  }

  return {
    ok: !err,
    restored,
    total,
    skippedSpecial: skipped.length,
    invalid,
    duplicates,
    completedTags,
    error: err,
    done,
    skipped,
    dropped,
    consumed: [...consumed],
  };
}
