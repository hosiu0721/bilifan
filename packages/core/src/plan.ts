import type { BiliRelationTag, WritePlan, WritePlanRow } from '@bilifan/host-contract';
import { isSpecialUp } from './portable.js';

/**
 * plan.ts — 写回分组计划（唯一出处）
 *
 * MAX_GROUPS 只作软提示线（overSoftLimit），不参与 canRun 判定。
 */

export const MAX_GROUPS = 16;
export const MAX_NAME_LEN = 16;
export const BATCH_SIZE = 10;

export const UNCLASSIFIED: ReadonlySet<string> = new Set(['未分类', '未抓到视频', '已注销']);

export function chunk<T>(arr: readonly T[], size = BATCH_SIZE): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

export interface GroupBucketInput {
  name: string;
  items?: Array<{ mid?: number | string }>;
}

export function buildWritePlan(
  groups: GroupBucketInput[],
  existing: BiliRelationTag[] = [],
  prev: WritePlanRow[] | null = null,
  opts: { primaryOf?: Map<number | string, string> | null } = {}
): WritePlan {
  const primaryOf = opts.primaryOf instanceof Map ? opts.primaryOf : null;
  const existingByName = new Map(existing.map((g) => [g.name, g]));
  const prevByName = new Map((prev ?? []).map((r) => [r.category, r]));
  const groupNames = new Set(groups.map((g) => g.name));

  // 一对一裁决：优先按主分类定归属，否则先到先得
  const owner = new Map<number, string>();
  for (const g of groups) {
    for (const it of g.items ?? []) {
      const mid = Number(it?.mid);
      if (!Number.isFinite(mid) || mid <= 0 || owner.has(mid)) continue;
      owner.set(mid, g.name);
    }
  }
  if (primaryOf) {
    for (const [k, name] of primaryOf) {
      const mid = Number(k);
      if (owner.has(mid) && groupNames.has(name)) owner.set(mid, name);
    }
  }

  const rows: WritePlanRow[] = groups.map((g) => {
    const kept = prevByName.get(g.name);
    const hit = existingByName.get(g.name);
    const isUnclassified = UNCLASSIFIED.has(g.name);
    const defaultTarget = isUnclassified ? 'skip' : hit ? String(hit.tagid) : 'new';
    const seen = new Set<number>();
    const fids: number[] = [];
    for (const it of g.items ?? []) {
      const mid = Number(it?.mid);
      if (!Number.isFinite(mid) || mid <= 0) continue;
      if (owner.get(mid) !== g.name || seen.has(mid)) continue;
      seen.add(mid);
      fids.push(mid);
    }
    return {
      category: g.name,
      count: fids.length,
      fids,
      target: kept ? kept.target : defaultTarget,
      skip: kept ? kept.skip : isUnclassified || fids.length === 0,
      invalid: false,
    };
  });

  return finalize(rows, existing);
}

export function finalize(rows: WritePlanRow[], existing: BiliRelationTag[] = []): WritePlan {
  const existingNames = new Set(existing.map((g) => g.name));
  const active = rows.filter((r) => !r.skip);

  const willCreate = active
    .filter((r) => r.target === 'new' && !existingNames.has(r.category))
    .map((r) => r.category);

  const afterCount = existing.length + willCreate.length;

  for (const r of rows) {
    r.invalid = !r.skip && r.target === 'new' && r.category.length > MAX_NAME_LEN;
  }

  return {
    rows,
    willCreate,
    afterCount,
    overSoftLimit: afterCount > MAX_GROUPS,
    invalidNames: rows.filter((r) => r.invalid).map((r) => r.category),
    moveCount: active.reduce((n, r) => n + r.count, 0),
    canRun: active.length > 0 && !rows.some((r) => r.invalid),
  };
}

export type PlannedAction =
  | { action: 'create'; category: string; tagid: number }
  | { action: 'move'; category: string; tagid: number; fids: number[]; batch: number };

export function buildActions(
  plan: WritePlan,
  ups: Array<{ mid: number; special?: boolean; origTag?: number }> | null | undefined,
  resolveTagid: (category: string) => number | null | undefined,
  { excludeSpecial = false }: { excludeSpecial?: boolean } = {}
): PlannedAction[] {
  const actions: PlannedAction[] = [];
  const special = excludeSpecial
    ? new Set((ups ?? []).filter((u) => isSpecialUp(u)).map((u) => u.mid))
    : new Set<number>();

  for (const row of plan.rows) {
    if (row.skip) continue;
    const tagid = row.target === 'new' ? resolveTagid(row.category) : Number(row.target);
    if (tagid === undefined || tagid === null || Number.isNaN(tagid)) continue;

    if (row.target === 'new') actions.push({ action: 'create', category: row.category, tagid });
    const fids = (row.fids ?? []).filter((mid) => !special.has(mid));
    chunk(fids).forEach((batch, i) =>
      actions.push({ action: 'move', category: row.category, tagid, fids: batch, batch: i })
    );
  }
  return actions;
}
