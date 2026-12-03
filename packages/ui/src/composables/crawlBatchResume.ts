import type { CrawlScope, NormalizedTarget, UpSummary, WorkPlanItem } from '@bilifan/host-contract';
import { planWork } from '@bilifan/core';

/**
 * crawlBatchResume.ts — D33 定量抓取中断续传批次持久化与恢复计划纯辅助（绝不调用 setBusyState）
 */

export const CRAWL_RESUME_PREFIX = 'bf_crawl_resume_v1_';

export interface CrawlResumeBatch {
  remainingMids: number[];
  totalPlanned: number;
  updatedAt: number;
}

function getLocalStorageSafe(): Storage | null {
  try {
    return typeof globalThis !== 'undefined' && 'localStorage' in globalThis ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

export function resolveCrawlResumeKey(scopeUid: number, accountMid?: number | null): string {
  const sUid = Number(scopeUid);
  if (Number.isFinite(sUid) && sUid > 0) return `${CRAWL_RESUME_PREFIX}${Math.trunc(sUid)}`;
  const aMid = Number(accountMid);
  if (Number.isFinite(aMid) && aMid > 0) return `${CRAWL_RESUME_PREFIX}${Math.trunc(aMid)}`;
  return `${CRAWL_RESUME_PREFIX}0`;
}

function normalizeMids(raw: unknown): number[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<number>();
  const out: number[] = [];
  for (const item of raw) {
    const mid = Math.trunc(Number(item));
    if (!Number.isFinite(mid) || mid <= 0 || seen.has(mid)) continue;
    seen.add(mid);
    out.push(mid);
  }
  return out;
}

export function readCrawlResume(key: string): CrawlResumeBatch | null {
  const ls = getLocalStorageSafe();
  if (!ls) return null;
  try {
    const text = ls.getItem(key);
    if (!text) return null;
    const parsed = JSON.parse(text) as Partial<CrawlResumeBatch>;
    const remainingMids = normalizeMids(parsed?.remainingMids);
    if (!remainingMids.length) return null;
    const totalPlanned = Math.max(remainingMids.length, Math.trunc(Number(parsed?.totalPlanned) || 0));
    const updatedAt = Math.max(0, Math.trunc(Number(parsed?.updatedAt) || 0));
    return { remainingMids, totalPlanned, updatedAt };
  } catch {
    return null;
  }
}

export function clearCrawlResume(key: string): void {
  const ls = getLocalStorageSafe();
  if (!ls) return;
  try {
    ls.removeItem(key);
  } catch {
    // 忽略受限环境存储异常
  }
}

export function writeCrawlResume(key: string, batch: CrawlResumeBatch): CrawlResumeBatch | null {
  const remainingMids = normalizeMids(batch.remainingMids);
  if (!remainingMids.length) {
    clearCrawlResume(key);
    return null;
  }
  const normalized: CrawlResumeBatch = {
    remainingMids,
    totalPlanned: Math.max(remainingMids.length, Math.trunc(Number(batch.totalPlanned) || 0)),
    updatedAt: Number(batch.updatedAt) || Date.now(),
  };
  const ls = getLocalStorageSafe();
  if (ls) {
    try {
      ls.setItem(key, JSON.stringify(normalized));
    } catch {
      // 忽略配额或隐私模式异常
    }
  }
  return normalized;
}

export function markMidDoneInResume(key: string, mid: number): CrawlResumeBatch | null {
  const cur = readCrawlResume(key);
  if (!cur) return null;
  const target = Math.trunc(Number(mid));
  const next = cur.remainingMids.filter((m) => m !== target);
  if (!next.length) {
    clearCrawlResume(key);
    return null;
  }
  return writeCrawlResume(key, {
    remainingMids: next,
    totalPlanned: cur.totalPlanned,
    updatedAt: Date.now(),
  });
}

export function filterValidResumeBatch(
  batch: CrawlResumeBatch | null,
  ups: ReadonlyArray<Pick<UpSummary, 'mid' | 'removed'>>
): CrawlResumeBatch | null {
  if (!batch || !batch.remainingMids.length || !ups.length) return null;
  const activeSet = new Set(ups.filter((u) => !u.removed).map((u) => Number(u.mid)));
  const remainingMids = batch.remainingMids.filter((m) => activeSet.has(Number(m)));
  if (!remainingMids.length) return null;
  return { ...batch, remainingMids };
}

export function buildResumeWorkItems(
  remainingMids: readonly number[],
  ups: ReadonlyArray<UpSummary>,
  target: NormalizedTarget,
  configScope: CrawlScope,
  ttlHours: number
): Array<{ up: UpSummary; plan: WorkPlanItem }> {
  const byMid = new Map(ups.filter((u) => !u.removed).map((u) => [Number(u.mid), u]));
  const ttl = configScope === 'all' ? -1 : ttlHours;
  const items: Array<{ up: UpSummary; plan: WorkPlanItem }> = [];
  for (const rawMid of remainingMids) {
    const up = byMid.get(Number(rawMid));
    if (!up) continue;
    const work = planWork(up, target, { ttlHours: ttl });
    const plan: WorkPlanItem =
      configScope !== 'all' && work.action === 'fill' ? work : { ...work, action: 'full' };
    items.push({ up, plan });
  }
  return items;
}
