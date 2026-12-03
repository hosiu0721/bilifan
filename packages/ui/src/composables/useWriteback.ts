import { computed, ref } from 'vue';
import type { BiliRelationTag, ClassifyGroup, ClassifyResult, UndoEntry, UpSummary, WritePlan, WritePlanRow } from '@bilifan/host-contract';
import { appendDiagLog, isSpecialUp, UNCLASSIFIED, buildWritePlan, countUndoable, finalize, pruneUndoLog, runUndo, runWriteback, sleep } from '@bilifan/core';
import type { HostEnv } from '../context/host.js';

export interface DrawerMemberItem {
  mid: number;
  uname: string;
  special: boolean;
}

function isSameUndoLog(a: readonly UndoEntry[], b: readonly UndoEntry[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]?.fid !== b[i]?.fid || a[i]?.tagid !== b[i]?.tagid) return false;
  }
  return true;
}

export function useWriteback(
  host: HostEnv,
  notify: (msg: string, level?: 'info' | 'ok' | 'warn' | 'err') => void,
  isExternalBusy?: () => boolean
) {
  const open = ref(false);
  const loading = ref(false);
  const busy = ref<'writeback' | 'undo' | null>(null);
  const confirmed = ref(false);
  const existingGroups = ref<BiliRelationTag[]>([]);
  const plan = ref<WritePlan | null>(null);
  const specialMids = ref<Set<number>>(new Set());
  const excludedMids = ref<Set<number>>(new Set());
  const rowMembersMap = ref<Record<string, DrawerMemberItem[]>>({});
  const rowCheckedMap = ref<Record<string, Set<number>>>({});
  const rowPreferredTarget = ref<Record<string, string>>({});
  const undoCount = ref(0);
  const undoSpecial = ref(0);
  const logLines = ref<string[]>([]);
  let undoRev = 0;

  function syncExcludedForCategory(category: string, checkedSet: ReadonlySet<number>): void {
    const members = rowMembersMap.value[category] ?? [];
    if (!members.length) return;
    const next = new Set(excludedMids.value);
    for (const m of members) {
      if (checkedSet.has(m.mid)) next.delete(m.mid);
      else next.add(m.mid);
    }
    excludedMids.value = next;
  }

  function rebuildPlanFromSelection(rows: WritePlanRow[]): void {
    const nextRows = rows.map((r) => {
      const allMembers = rowMembersMap.value[r.category];
      const checkedSet = rowCheckedMap.value[r.category];
      if (!allMembers || !checkedSet) return { ...r };
      const fids = allMembers.filter((m) => checkedSet.has(m.mid)).map((m) => m.mid);
      const skip = r.skip || fids.length === 0;
      return { ...r, fids, count: fids.length, skip };
    });
    plan.value = finalize(nextRows, existingGroups.value);
  }

  function toggleWritebackMid(mid: number): void {
    const next = new Set(excludedMids.value);
    if (next.has(mid)) next.delete(mid);
    else next.add(mid);
    excludedMids.value = next;
  }

  function setWritebackMids(mids: ReadonlyArray<number>, include: boolean): void {
    const next = new Set(excludedMids.value);
    for (const mid of mids) {
      if (include) next.delete(mid);
      else next.add(mid);
    }
    excludedMids.value = next;
  }

  function clearExcluded(): void {
    excludedMids.value = new Set();
  }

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
      const nameMap = new Map(results.map((r) => [Number(r.mid), r.uname || String(r.mid)]));
      const specSet = new Set(ups.filter((u) => isSpecialUp(u)).map((u) => u.mid));
      specialMids.value = specSet;

      const basePlan = buildWritePlan(groups, existing, null, { primaryOf });
      const membersRec: Record<string, DrawerMemberItem[]> = {};
      const checkedRec: Record<string, Set<number>> = {};
      const prefRec: Record<string, string> = {};
      for (const row of basePlan.rows) {
        membersRec[row.category] = row.fids.map((mid) => ({
          mid,
          uname: nameMap.get(mid) ?? String(mid),
          special: specSet.has(mid),
        }));
        checkedRec[row.category] = row.skip ? new Set() : new Set(row.fids.filter((mid) => !excludedMids.value.has(mid)));
        prefRec[row.category] = row.target !== 'skip' ? row.target : 'new';
      }
      rowMembersMap.value = membersRec;
      rowCheckedMap.value = checkedRec;
      rowPreferredTarget.value = prefRec;
      rebuildPlanFromSelection(basePlan.rows);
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
    if (value === 'skip') {
      const empty = new Set<number>();
      rowCheckedMap.value = { ...rowCheckedMap.value, [category]: empty };
      syncExcludedForCategory(category, empty);
    } else {
      rowPreferredTarget.value = { ...rowPreferredTarget.value, [category]: value };
      if ((rowCheckedMap.value[category]?.size ?? 0) === 0 && (rowMembersMap.value[category]?.length ?? 0) > 0) {
        const allSet = new Set(rowMembersMap.value[category]!.map((m) => m.mid));
        rowCheckedMap.value = { ...rowCheckedMap.value, [category]: allSet };
        syncExcludedForCategory(category, allSet);
      }
    }
    const nextRows = plan.value.rows.map((r) => {
      if (r.category !== category) return { ...r };
      if (value === 'skip') return { ...r, skip: true, target: 'skip' };
      return { ...r, skip: false, target: value };
    });
    rebuildPlanFromSelection(nextRows);
  }

  function toggleRowChecked(category: string, checked: boolean): void {
    if (!plan.value) return;
    if (!checked) {
      const empty = new Set<number>();
      rowCheckedMap.value = { ...rowCheckedMap.value, [category]: empty };
      syncExcludedForCategory(category, empty);
    } else if ((rowMembersMap.value[category]?.length ?? 0) > 0) {
      const nextSet =
        (rowCheckedMap.value[category]?.size ?? 0) === 0
          ? new Set(rowMembersMap.value[category]!.map((m) => m.mid))
          : rowCheckedMap.value[category]!;
      rowCheckedMap.value = { ...rowCheckedMap.value, [category]: nextSet };
      syncExcludedForCategory(category, nextSet);
    }
    const nextRows = plan.value.rows.map((r) => {
      if (r.category !== category) return { ...r };
      if (!checked) return { ...r, skip: true };
      const target = r.target === 'skip' ? (rowPreferredTarget.value[category] ?? 'new') : r.target;
      return { ...r, skip: false, target };
    });
    rebuildPlanFromSelection(nextRows);
  }

  function toggleMemberChecked(category: string, mid: number): void {
    if (!plan.value) return;
    const cur = new Set(rowCheckedMap.value[category] ?? []);
    if (cur.has(mid)) cur.delete(mid);
    else cur.add(mid);
    rowCheckedMap.value = { ...rowCheckedMap.value, [category]: cur };
    syncExcludedForCategory(category, cur);
    const nextRows = plan.value.rows.map((r) => {
      if (r.category !== category) return { ...r };
      if (cur.size === 0) return { ...r, skip: true };
      const target = r.target === 'skip' ? (rowPreferredTarget.value[category] ?? 'new') : r.target;
      return { ...r, skip: false, target };
    });
    rebuildPlanFromSelection(nextRows);
  }

  function selectAllPlan(checked: boolean): void {
    if (!plan.value) return;
    const nextChecked: Record<string, Set<number>> = { ...rowCheckedMap.value };
    const nextExcluded = new Set(excludedMids.value);
    const nextRows = plan.value.rows.map((r) => {
      const members = rowMembersMap.value[r.category] ?? [];
      if (!checked) {
        nextChecked[r.category] = new Set();
        for (const m of members) nextExcluded.add(m.mid);
        return { ...r, skip: true };
      }
      if (UNCLASSIFIED.has(r.category) || !members.length) {
        return { ...r, skip: true };
      }
      const allSet = new Set(members.map((m) => m.mid));
      nextChecked[r.category] = allSet;
      for (const m of members) nextExcluded.delete(m.mid);
      const target = r.target === 'skip' ? (rowPreferredTarget.value[r.category] ?? 'new') : r.target;
      return { ...r, skip: false, target };
    });
    rowCheckedMap.value = nextChecked;
    excludedMids.value = nextExcluded;
    rebuildPlanFromSelection(nextRows);
  }

  async function executeWriteback(
    ups: UpSummary[],
    opts: { beforeWriteback?: () => Promise<boolean> } = {}
  ): Promise<void> {
    if (!plan.value || !plan.value.canRun || !confirmed.value || busy.value) return;
    if (isExternalBusy?.()) {
      notify('后台有其他任务正在运行，请先等待完成或停止', 'warn');
      return;
    }
    if (opts.beforeWriteback) {
      const okSnap = await opts.beforeWriteback();
      if (!okSnap) {
        confirmed.value = false;
        notify('写前线上分组备份失败，为保证安全已中止写回', 'err');
        return;
      }
    }
    busy.value = 'writeback';
    logLines.value = [];
    const origMap = new Map(ups.map((u) => [u.mid, u.origTag ?? 0]));
    try {
      const res = await runWriteback(plan.value.rows, {
        createGroup: (name) => host.channel.createGroup({ name }),
        setGroup: (fids, tagid) => host.channel.setGroup({ fids, tagid }),
        getOrigTag: (mid) => origMap.get(mid) ?? 0,
        isSpecial: (mid) => specialMids.value.has(mid),
        sleep: (ms) => sleep(ms),
        onLog: (msg) => {
          logLines.value = [...logLines.value, msg];
        },
      });
      // 仅在本轮确实移动了 UP（res.undo.length > 0）时覆盖撤销记录，首步失败不清空历史记录
      if (res.undo.length > 0) {
        undoRev += 1;
        await host.storage.setUndoLog(res.undo.slice(-5000));
      }
      await refreshUndoCount();
      if (res.ok) {
        appendDiagLog({ level: 'ok', scope: 'writeback', message: `写回完成，共移动 ${res.moved} 个 UP` });
        notify(`写回完成，共移动 ${res.moved} 个 UP`, 'ok');
      } else {
        confirmed.value = false;
        appendDiagLog({ level: 'err', scope: 'writeback', message: `写回中断(${res.moved}): ${res.error?.message ?? ''}` });
        notify(`写回中断（已移动 ${res.moved} 个）：${res.error?.message ?? ''}`, 'err');
      }
    } catch (e) {
      confirmed.value = false;
      appendDiagLog({ level: 'err', scope: 'writeback', message: `写回异常: ${(e as Error).message}` });
      notify(`写回异常：${(e as Error).message}`, 'err');
    } finally {
      busy.value = null;
    }
  }

  async function executeUndo(): Promise<void> {
    if (busy.value) return;
    if (isExternalBusy?.()) {
      notify('后台有其他任务正在运行，请先等待完成或停止', 'warn');
      return;
    }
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
    // 撤销会向 B 站发真实 setGroup，必须二次确认防误触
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
    try {
      const res = await runUndo(entries, {
        setGroup: (fids, tagid) => host.channel.setGroup({ fids, tagid }),
        sleep: (ms) => sleep(ms),
        onLog: (msg) => {
          logLines.value = [...logLines.value, msg];
        },
      });
      // 落盘前重新读取存储并核对修订号，防止撤销期间被新写回/导入替换后误裁剪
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
      appendDiagLog({
        level: res.ok ? 'ok' : 'warn',
        scope: 'undo',
        message: res.ok ? `撤销完成: 移回 ${res.restored} 个 UP` : `撤销中断: ${res.restored}/${res.total}`,
      });
      notify(res.ok ? `撤销完成：已移回 ${res.restored} 个 UP` : `撤销中断：已移回 ${res.restored}/${res.total}`, res.ok ? 'ok' : 'warn');
    } catch (e) {
      appendDiagLog({ level: 'err', scope: 'undo', message: `撤销失败: ${(e as Error).message}` });
      notify(`撤销失败：${(e as Error).message}`, 'err');
    } finally {
      busy.value = null;
    }
  }

  return {
    open,
    loading,
    busy,
    confirmed,
    existingGroups,
    plan,
    specialMids,
    excludedMids,
    rowMembersMap,
    rowCheckedMap,
    activeSpecialCount,
    undoCount,
    undoSpecial,
    logLines,
    toggleWritebackMid,
    setWritebackMids,
    clearExcluded,
    refreshUndoCount,
    openDrawer,
    updateRowTarget,
    toggleRowChecked,
    toggleMemberChecked,
    selectAllPlan,
    executeWriteback,
    executeUndo,
  };
}
