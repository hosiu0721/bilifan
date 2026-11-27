import type { RawFollowing } from '@bilifan/host-contract';

/**
 * paginate.ts — 关注列表翻页收集（mid 去重 + 停滞检测）
 */

export const DEFAULT_PS = 50;

export interface CollectFollowingsOptions {
  fetchPage: (pn: number) => Promise<{ list?: RawFollowing[]; total?: number }>;
  ps?: number;
  maxPages?: number;
  delay?: number;
  jitter?: number;
  maxStagnant?: number;
  shouldStop?: () => boolean;
  onProgress?: (p: { page: number; got: number; total: number; pageSize: number }) => void;
  sleep?: (ms: number) => Promise<void>;
}

export interface CollectFollowingsResult {
  list: RawFollowing[];
  total: number;
  pages: number;
  stopped: boolean;
  warnings: string[];
  incomplete: boolean;
}

export async function collectFollowings({
  fetchPage,
  ps = DEFAULT_PS,
  maxPages = 200,
  delay = 420,
  jitter = 150,
  maxStagnant = 2,
  shouldStop = () => false,
  onProgress = () => {},
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
}: CollectFollowingsOptions): Promise<CollectFollowingsResult> {
  const seen = new Map<number, RawFollowing>();
  const warnings: string[] = [];
  let pn = 1;
  let total = 0;
  let lastSize = 0;
  let stagnant = 0;
  let pages = 0;
  let stopped = false;

  while (pages < maxPages) {
    if (shouldStop()) {
      stopped = true;
      break;
    }

    const page = await fetchPage(pn);
    pages += 1;

    const list = Array.isArray(page?.list) ? page.list : [];
    const pageTotal = Number(page?.total);
    if (Number.isFinite(pageTotal) && pageTotal > 0) total = pageTotal;

    for (const u of list) {
      if (u && u.mid != null) seen.set(Number(u.mid), u);
    }
    onProgress({ page: pn, got: seen.size, total, pageSize: list.length });

    if (total > 0 && seen.size >= total) break;
    if (list.length < ps) break;

    if (seen.size === lastSize) {
      stagnant += 1;
      if (stagnant >= maxStagnant) {
        warnings.push(`从第 ${pn} 页起返回的全是重复数据，已停止翻页（接口对深翻页有限制）`);
        break;
      }
    } else {
      stagnant = 0;
    }
    lastSize = seen.size;

    pn += 1;
    await sleep(delay + Math.random() * jitter);
  }

  if (pages >= maxPages) warnings.push(`已达翻页上限 ${maxPages} 页，可能未取全`);

  const list = [...seen.values()];
  return {
    list,
    total,
    pages,
    stopped,
    warnings,
    incomplete: total > 0 && list.length < total,
  };
}
