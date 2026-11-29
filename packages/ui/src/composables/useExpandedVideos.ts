import { reactive, ref, watch, type WatchSource } from 'vue';
import type { UpSummary, VideoItem } from '@bilifan/host-contract';

export interface UseExpandedVideosOptions {
  ups: WatchSource<UpSummary[] | undefined>;
  load: (mid: number) => Promise<VideoItem[]>;
  alwaysFetchOnExpand?: boolean;
}

/**
 * 卡片/行内展开视频明细状态与失效控制：
 * - 仅监听底层 `ups` 变更（不受搜索/排序/分组切片影响）；
 * - `ups` 清空时重置展开态与缓存；
 * - `ups` 刷新时剔除已收起项的过期缓存，并并发重拉仍处于展开状态的条目（带 `fetchSeq` 防竞态）。
 */
export function useExpandedVideos(opts: UseExpandedVideosOptions) {
  const expanded = ref<Set<number>>(new Set());
  const loadingMids = ref<Set<number>>(new Set());
  const videosMap = reactive<Record<number, VideoItem[]>>({});
  const fetchSeq = new Map<number, number>();

  function clearAllCaches(): void {
    expanded.value = new Set();
    loadingMids.value = new Set();
    for (const key of Object.keys(videosMap)) {
      const id = Number(key);
      fetchSeq.set(id, (fetchSeq.get(id) ?? 0) + 1);
      delete videosMap[id];
    }
  }

  async function fetchVideos(mid: number): Promise<void> {
    const seq = (fetchSeq.get(mid) ?? 0) + 1;
    fetchSeq.set(mid, seq);
    const next = new Set(loadingMids.value);
    next.add(mid);
    loadingMids.value = next;
    try {
      const list = await opts.load(mid);
      if (fetchSeq.get(mid) === seq) {
        videosMap[mid] = list;
      }
    } finally {
      if (fetchSeq.get(mid) === seq) {
        const done = new Set(loadingMids.value);
        done.delete(mid);
        loadingMids.value = done;
      }
    }
  }

  watch(opts.ups, async (nextUps) => {
    if (!nextUps?.length) {
      clearAllCaches();
      return;
    }
    const validMids = new Set(nextUps.map((u) => u.mid));
    const keptExpanded = new Set([...expanded.value].filter((id) => validMids.has(id)));
    if (keptExpanded.size !== expanded.value.size) {
      expanded.value = keptExpanded;
    }
    for (const key of Object.keys(videosMap)) {
      const id = Number(key);
      if (!keptExpanded.has(id)) {
        fetchSeq.set(id, (fetchSeq.get(id) ?? 0) + 1);
        delete videosMap[id];
      }
    }
    if (!keptExpanded.size) return;
    await Promise.all([...keptExpanded].map((mid) => fetchVideos(mid)));
  });

  async function toggle(mid: number): Promise<void> {
    const next = new Set(expanded.value);
    if (next.has(mid)) {
      next.delete(mid);
      expanded.value = next;
      return;
    }
    next.add(mid);
    expanded.value = next;
    if (opts.alwaysFetchOnExpand || !videosMap[mid]) {
      await fetchVideos(mid);
    }
  }

  return { expanded, loadingMids, videosMap, toggle, fetchVideos };
}
