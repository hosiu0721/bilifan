import { computed, reactive, ref } from 'vue';
import type { AccountInfo, BiliRelationTag } from '@bilifan/host-contract';
import {
  clampCloneBatchLimit,
  cloneCheckpointKey,
  diffCrossAccountPlan,
  parseCloneSourceJson,
  runCrossAccountClone,
  syncFollowingsAdaptive,
  type CloneSourceItem,
  type CrossAccountPlan,
} from '@bilifan/core';
import type { HostEnv } from '../context/host.js';

export interface CrossAccountLogLine {
  id: number;
  time: string;
  level: 'info' | 'ok' | 'warn' | 'err';
  text: string;
}

export function useCrossAccount(
  host: HostEnv,
  notify: (msg: string, level?: 'info' | 'ok' | 'warn' | 'err') => void,
  isOtherBusy: () => boolean = () => false
) {
  const open = ref(false);
  const busy = ref(false);
  const loadingDiff = ref(false);
  const sourceFormat = ref<'bilifan/1' | 'bilifan-results' | null>(null);
  const sourceAccount = ref<{ mid: number; uname: string } | null>(null);
  const sourceItems = ref<CloneSourceItem[]>([]);
  const plan = ref<CrossAccountPlan | null>(null);
  const selectedMids = ref<Set<number>>(new Set());
  // 默认严格 false：仅在人工主动勾选时同步特别关注 (-10)
  const syncSpecial = ref(false);
  const maxNewFollows = ref(50);
  const targetAccount = ref<AccountInfo | null>(null);
  const onlineGroups = ref<BiliRelationTag[]>([]);
  const doneSet = ref<Set<number>>(new Set());
  const logs = ref<CrossAccountLogLine[]>([]);
  const progress = reactive({
    phase: '' as '' | 'follow' | 'group',
    doneFollows: 0,
    totalFollows: 0,
    doneGroups: 0,
    totalGroups: 0,
    currentUname: '',
  });

  let logSeq = 0;
  let abortCtrl: AbortController | null = null;
  let cachedOnlineFollowings: Array<{ mid: number }> = [];

  function addLog(text: string, level: CrossAccountLogLine['level'] = 'info'): void {
    const time = new Date().toTimeString().slice(0, 8);
    logs.value = [...logs.value.slice(-149), { id: ++logSeq, time, level, text }];
  }

  function loadCheckpoint(mid: number): Set<number> {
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

  function saveCheckpoint(mid: number, set: ReadonlySet<number>): void {
    if (!mid || typeof localStorage === 'undefined') return;
    try {
      localStorage.setItem(cloneCheckpointKey(mid), JSON.stringify([...set]));
    } catch {
      /* 忽略存储受限环境 */
    }
  }

  function clearCheckpoint(): void {
    const mid = targetAccount.value?.mid ?? 0;
    doneSet.value = new Set();
    if (mid && typeof localStorage !== 'undefined') {
      try {
        localStorage.removeItem(cloneCheckpointKey(mid));
      } catch {
        /* 忽略 */
      }
    }
    rebuildPlanFromCache();
    notify('已清空当前目标账号的跨号迁移断点', 'info');
  }

  function rebuildPlanFromCache(): void {
    if (!sourceItems.value.length) {
      plan.value = null;
      return;
    }
    const nextPlan = diffCrossAccountPlan(
      sourceItems.value,
      cachedOnlineFollowings,
      onlineGroups.value,
      doneSet.value
    );
    plan.value = nextPlan;
    const autoSelect = new Set<number>();
    for (const g of nextPlan.groups) {
      for (const m of g.members) {
        if (!m.alreadyDone) autoSelect.add(m.mid);
      }
    }
    selectedMids.value = autoSelect;
  }

  function loadSourceText(rawText: string, label = '导入文件'): boolean {
    try {
      const parsed = parseCloneSourceJson(rawText);
      sourceFormat.value = parsed.format;
      sourceAccount.value = parsed.sourceAccount;
      sourceItems.value = parsed.items;
      plan.value = diffCrossAccountPlan(parsed.items, cachedOnlineFollowings, onlineGroups.value, doneSet.value);
      rebuildPlanFromCache();
      addLog(`已在内存中载入「${label}」（${parsed.format}，共 ${parsed.items.length} 位 UP，未写入本地库）`, 'ok');
      notify(`已载入 ${parsed.items.length} 位待对比 UP`, 'ok');
      return true;
    } catch (e) {
      notify((e as Error).message, 'err');
      return false;
    }
  }

  async function pickSourceFile(): Promise<void> {
    if (busy.value || loadingDiff.value || isOtherBusy()) return;
    const res = await host.platform.openJsonFile();
    if (res.canceled || !res.text) return;
    loadSourceText(res.text, res.filename || '源账号导出.json');
  }

  async function refreshDiff(): Promise<void> {
    if (busy.value || loadingDiff.value) return;
    if (isOtherBusy()) {
      notify('已有其他抓取或写回任务正在运行，请先停止', 'warn');
      return;
    }
    if (!sourceItems.value.length) {
      notify('请先导入源账号导出的 JSON 文件', 'warn');
      return;
    }
    loadingDiff.value = true;
    try {
      const me = await host.channel.self();
      if (!me.isLogin || !me.mid) {
        targetAccount.value = null;
        notify('目标账号未登录，请先在 B 站登录目标账号', 'warn');
        return;
      }
      targetAccount.value = { mid: me.mid, uname: me.uname, face: me.face };
      doneSet.value = loadCheckpoint(me.mid);

      addLog(`正在拉取目标账号「${me.uname} (${me.mid})」线上关注与分组…`);
      const collected = await syncFollowingsAdaptive({
        ps: 50,
        delay: 380,
        fetchFollowings: (opts) => host.channel.followings(opts),
        fetchGroups: () => host.channel.groups(),
        fetchTagMembers: (opts) => host.channel.relationTagMembers(opts),
      });
      const groups = await host.channel.groups();
      cachedOnlineFollowings = collected.list.map((u) => ({ mid: u.mid }));
      onlineGroups.value = groups;
      rebuildPlanFromCache();
      const s = plan.value?.summary;
      addLog(
        `对比完成：需新关注 ${s?.needFollow ?? 0} 人 · 已关注仅归组 ${s?.groupOnly ?? 0} 人 · 已完成跳过 ${s?.alreadyDone ?? 0} 人`,
        'ok'
      );
    } catch (e) {
      notify(`拉取目标账号线上状态失败：${(e as Error).message}`, 'err');
    } finally {
      loadingDiff.value = false;
    }
  }

  function toggleMember(mid: number): void {
    const next = new Set(selectedMids.value);
    if (next.has(mid)) next.delete(mid);
    else next.add(mid);
    selectedMids.value = next;
  }

  function toggleGroup(category: string, checked: boolean): void {
    const grp = plan.value?.groups.find((g) => g.category === category);
    if (!grp) return;
    const next = new Set(selectedMids.value);
    for (const m of grp.members) {
      if (m.alreadyDone) continue;
      if (checked) next.add(m.mid);
      else next.delete(m.mid);
    }
    selectedMids.value = next;
  }

  function toggleAll(checked: boolean): void {
    if (!plan.value) return;
    const next = new Set<number>();
    if (checked) {
      for (const g of plan.value.groups) {
        for (const m of g.members) {
          if (!m.alreadyDone) next.add(m.mid);
        }
      }
    }
    selectedMids.value = next;
  }

  const selectedCount = computed(() => selectedMids.value.size);

  async function startClone(): Promise<void> {
    if (busy.value || loadingDiff.value) return;
    if (isOtherBusy()) {
      notify('已有其他抓取或写回任务正在运行，请先停止', 'warn');
      return;
    }
    if (!plan.value) {
      notify('请先导入源 JSON 并对比目标账号', 'warn');
      return;
    }
    if (!targetAccount.value?.mid) {
      notify('请先点击「对比目标账号状态」确认当前目标号已登录', 'warn');
      return;
    }
    if (!selectedMids.value.size) {
      notify('请至少勾选 1 位待迁移 UP', 'warn');
      return;
    }

    busy.value = true;
    abortCtrl = new AbortController();
    const targetMid = targetAccount.value.mid;
    const quota = clampCloneBatchLimit(maxNewFollows.value);
    maxNewFollows.value = quota;
    progress.phase = 'follow';
    progress.doneFollows = 0;
    progress.totalFollows = 0;
    progress.doneGroups = 0;
    progress.totalGroups = 0;
    progress.currentUname = '';

    try {
      const res = await runCrossAccountClone(plan.value, {
        selectedMids: selectedMids.value,
        syncSpecial: syncSpecial.value,
        maxNewFollows: quota,
        onlineGroups: onlineGroups.value,
        signal: abortCtrl.signal,
        followUser: (fid) => host.channel.followUser({ fid }),
        createGroup: (name) => host.channel.createGroup({ name }),
        setGroup: (fids, tagid) => host.channel.setGroup({ fids, tagid }),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        onProgress: (p) => Object.assign(progress, p),
        onFollowedMid: (mid) => {
          if (!cachedOnlineFollowings.some((u) => u.mid === mid)) {
            cachedOnlineFollowings.push({ mid });
          }
        },
        onDoneMid: (mid) => {
          const next = new Set(doneSet.value);
          next.add(mid);
          doneSet.value = next;
          saveCheckpoint(targetMid, next);
        },
        onLog: (msg, level) => addLog(msg, level),
      });

      if (res.stoppedReason === 'quota') {
        notify(`已按上限关注 ${res.followedCount} 人并完成归组，其余条目可下次续传`, 'info');
      } else if (res.ok) {
        notify(`跨号迁移完成：新关注 ${res.followedCount} 人，归组 ${res.groupedCount} 人`, 'ok');
      } else {
        notify(`已安全停止（${res.error?.message || res.stoppedReason}）`, 'warn');
      }
      rebuildPlanFromCache();
    } finally {
      abortCtrl = null;
      busy.value = false;
      progress.phase = '';
    }
  }

  function pauseClone(): void {
    abortCtrl?.abort();
    addLog('正在安全暂停并保留已完成断点…', 'warn');
  }

  return {
    open,
    busy,
    loadingDiff,
    sourceFormat,
    sourceAccount,
    sourceItems,
    plan,
    selectedMids,
    selectedCount,
    syncSpecial,
    maxNewFollows,
    targetAccount,
    onlineGroups,
    doneSet,
    logs,
    progress,
    openModal: () => {
      open.value = true;
    },
    closeModal: () => {
      if (!busy.value && !loadingDiff.value) open.value = false;
    },
    loadSourceText,
    pickSourceFile,
    refreshDiff,
    clearCheckpoint,
    toggleMember,
    toggleGroup,
    toggleAll,
    startClone,
    pauseClone,
  };
}
