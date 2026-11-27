import { computed, ref } from 'vue';
import type { BiliRelationTag, ClassifyGroup, ClassifyResult, UndoEntry, UpSummary, WritePlan } from '@bilifan/host-contract';
import { buildWritePlan, countUndoable, finalize, pruneUndoLog, runUndo, runWriteback, sleep } from '@bilifan/core';
import type { HostEnv } from '../context/host.js';

function isSameUndoLog(a: readonly UndoEntry[], b: readonly UndoEntry[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]?.fid !== b[i]?.fid || a[i]?.tagid !== b[i]?.tagid) return false;
  }
  return true;
}

export function useWriteback(
  host: HostEnv,
  notify: (msg: string, level?: 'info' | 'ok' | 'warn' | 'err') => void
) {
  const open = ref(false);
  const loading = ref(false);
  const busy = ref<'writeback' | 'undo' | null>(null);
  const confirmed = ref(false);
  const existingGroups = ref<BiliRelationTag[]>([]);
  const plan = ref<WritePlan | null>(null);
  const specialMids = ref<Set<number>>(new Set());
  const undoCount = ref(0);
  const undoSpecial = ref(0);
  const logLines = ref<string[]>([]);
  let undoRev = 0;

  const activeSpecialCount = computed(() => {
    if (!plan.value) return 0;
    const set = new Set<number>();
    for (const row of plan.value.rows) {
      if (row.skip) continue;
      for (const fid of row.fids) {
        if (specialMids.value.has(fid)) set.add(fid);
      }
    }
    return set.size;
  });

  async function refreshUndoCount(): Promise<void> {
    const entries = await host.storage.getUndoLog();
    const counts = countUndoable(entries);
    undoCount.value = counts.undoable;
    undoSpecial.value = counts.special;
  }

  async function openDrawer(
    groups: ClassifyGroup[],
    results: ClassifyResult[],
    ups: UpSummary[]
  ): Promise<void> {
    open.value = true;
    loading.value = true;
    confirmed.value = false;
    logLines.value = [];
    try {
      const existing = await host.channel.groups();
      existingGroups.value = existing;
      const primaryOf = new Map(results.map((r) => [Number(r.mid), r.primary ?? '未分类']));
      plan.value = buildWritePlan(groups, existing, null, { primaryOf });
      specialMids.value = new Set(ups.filter((u) => u.special || u.origTag === -10).map((u) => u.mid));
      await refreshUndoCount();
    } catch (e) {
      notify(`加载 B 站分组失败：${(e as Error).message}`, 'err');
      open.value = false;
    } finally {
      loading.value = false;
    }
  }

  function updateRowTarget(category: string, value: string): void {
    if (!plan.value) return;
    const nextRows = plan.value.rows.map((r) => {
      if (r.category !== category) return { ...r };
      if (value === 'skip') return { ...r, skip: true, target: 'skip' };
      return { ...r, skip: false, target: value };
    });
    plan.value = finalize(nextRows, existingGroups.value);
  }

  async function executeWriteback(ups: UpSummary[]): Promise<void> {
    if (!plan.value || !plan.value.canRun || !confirmed.value || busy.value) return;
    busy.value = 'writeback';
    logLines.value = [];
    await host.platform.setBusyState?.(true, '正在写回分组');
    const origMap = new Map(ups.map((u) => [u.mid, u.origTag ?? 0]));
    try {
      const res = await runWriteback(plan.value.rows, {
        createGroup: (name) => host.channel.createGroup({ name }),
        setGroup: (fids, tagid) => host.channel.setGroup({ fids, tagid }),
        getOrigTag: (mid) => origMap.get(mid) ?? 0,
        sleep: (ms) => sleep(ms),
        onLog: (msg) => {
          logLines.value = [...logLines.value, msg];
        },
      });
      // V2-2①：仅在本轮确实移动了 UP（res.undo.length > 0）时覆盖撤销记录，首步失败不清空历史记录
      if (res.undo.length > 0) {
        undoRev += 1;
        await host.storage.setUndoLog(res.undo.slice(-5000));
      }
      await refreshUndoCount();
      if (res.ok) {
        notify(`写回完成，共移动 ${res.moved} 个 UP`, 'ok');
      } else {
        confirmed.value = false;
        notify(`写回中断（已移动 ${res.moved} 个）：${res.error?.message ?? ''}`, 'err');
      }
    } catch (e) {
      confirmed.value = false;
      notify(`写回异常：${(e as Error).message}`, 'err');
    } finally {
      busy.value = null;
      await host.platform.setBusyState?.(false);
    }
  }

  async function executeUndo(): Promise<void> {
    if (busy.value) return;
    const entries = await host.storage.getUndoLog();
    if (!entries.length) {
      notify('没有可撤销的写回记录', 'info');
      return;
    }
    const counts = countUndoable(entries);
    if (!counts.undoable) {
      notify('没有可自动撤销的普通分组记录（特别关注需手动处理）', 'info');
      return;
    }
    // V2-2③：撤销会向 B 站发真实 setGroup，必须二次确认防误触
    const specialTip =
      counts.special > 0
        ? `\n\n注意：另有 ${counts.special} 个「特别关注（-10）」不会自动恢复，需手动处理。`
        : '';
    if (
      typeof window !== 'undefined' &&
      !window.confirm(`确认将 ${counts.undoable} 个 UP 主移回写回前的原分组吗？${specialTip}`)
    ) {
      return;
    }
    const revBefore = undoRev;
    busy.value = 'undo';
    logLines.value = [];
    await host.platform.setBusyState?.(true, '正在撤销写回');
    try {
      const res = await runUndo(entries, {
        setGroup: (fids, tagid) => host.channel.setGroup({ fids, tagid }),
        sleep: (ms) => sleep(ms),
        onLog: (msg) => {
          logLines.value = [...logLines.value, msg];
        },
      });
      // V2-2②：落盘前重新读取存储并核对修订号，防止撤销期间被新写回/导入替换后误裁剪（N-8）
      const latest = await host.storage.getUndoLog();
      const unchanged = revBefore === undoRev && isSameUndoLog(latest, entries);
      const remaining = pruneUndoLog(unchanged ? entries : latest, entries, res.consumed);
      if (remaining !== null) {
        undoRev += 1;
        await host.storage.setUndoLog(remaining);
      } else {
        logLines.value = [...logLines.value, '· 撤销期间存储中的撤销记录已被其他操作更新，跳过裁剪'];
      }
      await refreshUndoCount();
      notify(res.ok ? `撤销完成：已移回 ${res.restored} 个 UP` : `撤销中断：已移回 ${res.restored}/${res.total}`, res.ok ? 'ok' : 'warn');
    } catch (e) {
      notify(`撤销失败：${(e as Error).message}`, 'err');
    } finally {
      busy.value = null;
      await host.platform.setBusyState?.(false);
    }
  }

  return {
    open,
    loading,
    busy,
    confirmed,
    existingGroups,
    plan,
    activeSpecialCount,
    undoCount,
    undoSpecial,
    logLines,
    refreshUndoCount,
    openDrawer,
    updateRowTarget,
    executeWriteback,
    executeUndo,
  };
}
