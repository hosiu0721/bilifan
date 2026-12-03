import { cloneCheckpointKey, type ParsedCloneSource } from '@bilifan/core';

/**
 * crossAccountStorage.ts — 跨号迁移断点与暂存源名单本机持久化辅助（绝不调用 setBusyState）
 */

export const CLONE_STAGED_SOURCE_KEY = 'bf_clone_staged_source_v1';

export function loadCloneCheckpoint(mid: number): Set<number> {
  if (!mid || typeof localStorage === 'undefined') return new Set();
  try {
    const raw = localStorage.getItem(cloneCheckpointKey(mid));
    if (!raw) return new Set();
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return new Set();
    return new Set(arr.map((n) => Math.trunc(Number(n))).filter((n) => Number.isFinite(n) && n > 0));
  } catch {
    return new Set();
  }
}

export function saveCloneCheckpoint(mid: number, set: ReadonlySet<number>): void {
  if (!mid || typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(cloneCheckpointKey(mid), JSON.stringify([...set]));
  } catch {
    /* 忽略存储受限环境 */
  }
}

export function removeCloneCheckpoint(mid: number): void {
  if (!mid || typeof localStorage === 'undefined') return;
  try {
    localStorage.removeItem(cloneCheckpointKey(mid));
  } catch {
    /* 忽略 */
  }
}

export function saveCloneStagedSource(parsed: ParsedCloneSource, label: string): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(CLONE_STAGED_SOURCE_KEY, JSON.stringify({ ...parsed, label }));
  } catch {
    /* 忽略存储受限或超限 */
  }
}

export function readCloneStagedSource(): (ParsedCloneSource & { label?: string }) | null {
  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(CLONE_STAGED_SOURCE_KEY);
    if (!raw) return null;
    const saved = JSON.parse(raw) as ParsedCloneSource & { label?: string };
    if (!saved || !Array.isArray(saved.items) || !saved.items.length) return null;
    return saved;
  } catch {
    return null;
  }
}

export function removeCloneStagedSource(): void {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.removeItem(CLONE_STAGED_SOURCE_KEY);
  } catch {
    /* 忽略 */
  }
}
