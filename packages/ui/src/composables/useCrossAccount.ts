import { computed, reactive, ref } from 'vue';
import type { AccountInfo, BiliRelationTag, ClassifyResult, UpSummary } from '@bilifan/host-contract';
import {
  buildCloneSourceFromResults,
  captureOnlineCloneSource,
  clampCloneBatchLimit,
  cloneCheckpointKey,
  diffCrossAccountPlan,
  NO_CREATE_GROUP_NAMES,
  parseCloneSourceJson,
  runCrossAccountClone,
  syncFollowingsAdaptive,
  type CloneSourceFormat,
  type CloneSourceItem,
  type CrossAccountPlan,
  type ParsedCloneSource,
} from '@bilifan/core';
import type { HostEnv } from '../context/host.js';

export const CLONE_STAGED_SOURCE_KEY = 'bf_clone_staged_source_v1';

export interface CrossAccountLogLine {
  id: number;
  time: string;
  level: 'info' | 'ok' | 'warn' | 'err';
  text: string;
}

export interface UseCrossAccountOptions {
  isOtherBusy?: () => boolean;
  onSwitchTargetAccount?: () => Promise<void>;
}

export function useCrossAccount(
  host: HostEnv,
  notify: (msg: string, level?: 'info' | 'ok' | 'warn' | 'err') => void,
  isOtherBusyOrOpts: (() => boolean) | UseCrossAccountOptions = () => false
) {
  const opts: UseCrossAccountOptions =
    typeof isOtherBusyOrOpts === 'function' ? { isOtherBusy: isOtherBusyOrOpts } : isOtherBusyOrOpts;
  const isOtherBusy = opts.isOtherBusy ?? (() => false);

  const open = ref(false);
  const busy = ref(false);
  const loadingDiff = ref(false);
  const capturingSource = ref(false);
  const sourceFormat = ref<CloneSourceFormat | null>(null);
  const sourceAccount = ref<{ mid: number; uname: string } | null>(null);
  const sourceLabel = ref('');
  const sourceItems = ref<CloneSourceItem[]>([]);
  const plan = ref<CrossAccountPlan | null>(null);
  const selectedMids = ref<Set<number>>(new Set());
  // 默认严格 false：仅在人工主动勾选时同步特别关注 (-10)
  const syncSpecial = ref(false);
  const maxNewFollows = ref(50);
  const targetAccount = ref<AccountInfo | null>(null);
  const onlineGroups = ref<BiliRelationTag[]>([]);
  const diffTargetMid = ref(0);
  const doneSet = ref<Set<number>>(new Set());
  const logs = ref<CrossAccountLogLine[]>([]);
  const lastQuotaStopped = ref(false);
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

  const isSameAccount = computed(() =>
    Boolean(
      sourceAccount.value?.mid &&
        targetAccount.value?.mid &&
        Number(sourceAccount.value.mid) === Number(targetAccount.value.mid)
    )
  );
  const hasFreshDiff = computed(() =>
    Boolean(targetAccount.value?.mid && diffTargetMid.value === targetAccount.value.mid)
  );

  function clearDiffCache(clearTarget = false): void {
    cachedOnlineFollowings = [];
    onlineGroups.value = [];
    diffTargetMid.value = 0;
    if (clearTarget) {
      targetAccount.value = null;
      doneSet.value = new Set();
    }
  }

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

  function saveStagedSource(parsed: ParsedCloneSource, label: string): void {
    if (typeof localStorage === 'undefined') return;
    try {
      localStorage.setItem(
        CLONE_STAGED_SOURCE_KEY,
        JSON.stringify({ ...parsed, label })
      );
    } catch {
      /* 忽略存储受限或超限 */
    }
  }

  function restoreStagedSource(): void {
    if (typeof localStorage === 'undefined') return;
    try {
      const raw = localStorage.getItem(CLONE_STAGED_SOURCE_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw) as ParsedCloneSource & { label?: string };
      if (!saved || !Array.isArray(saved.items) || !saved.items.length) return;
      applyParsedSource(saved, saved.label || '上次暂存源名单', { persist: false, quiet: true });
    } catch {
      /* 忽略损坏暂存 */
    }
  }

  function rebuildPlanFromCache(): void {
    if (!sourceItems.value.length) {
      plan.value = null;
      selectedMids.value = new Set();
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

  function applyParsedSource(
    parsed: ParsedCloneSource,
    label: string,
    { persist = true, quiet = false }: { persist?: boolean; quiet?: boolean } = {}
  ): void {
    sourceFormat.value = parsed.format;
    sourceAccount.value = parsed.sourceAccount;
    sourceLabel.value = label;
    sourceItems.value = parsed.items;
    lastQuotaStopped.value = false;
    rebuildPlanFromCache();
    if (persist) saveStagedSource(parsed, label);
    if (!quiet) {
      addLog(`已在内存中就绪源名单「${label}」（${parsed.format}，共 ${parsed.items.length} 位 UP，未写入本地库）`, 'ok');
      notify(`已载入 ${parsed.items.length} 位待对比 UP`, 'ok');
    }
  }

  function clearSource(): void {
    if (busy.value || loadingDiff.value || capturingSource.value) return;
    sourceFormat.value = null;
    sourceAccount.value = null;
    sourceLabel.value = '';
    sourceItems.value = [];
    plan.value = null;
    selectedMids.value = new Set();
    lastQuotaStopped.value = false;
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.removeItem(CLONE_STAGED_SOURCE_KEY);
      } catch {
        /* 忽略 */
      }
    }
    addLog('已清空跨号迁移暂存源名单');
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

  function loadSourceText(rawText: string, label = '导入文件'): boolean {
    try {
      const parsed = parseCloneSourceJson(rawText);
      applyParsedSource(parsed, label);
      return true;
    } catch (e) {
      notify((e as Error).message, 'err');
      return false;
    }
  }

  function loadFromWorkbenchResults(
    results: ReadonlyArray<ClassifyResult>,
    ups: ReadonlyArray<UpSummary>,
    account: AccountInfo | null
  ): boolean {
    if (busy.value || loadingDiff.value || capturingSource.value || isOtherBusy()) return false;
    try {
      const parsed = buildCloneSourceFromResults(results, ups, account);
      const label = account?.uname ? `工作台分类结果（${account.uname}）` : '工作台当前分类结果';
      applyParsedSource(parsed, label);
      return true;
    } catch (e) {
      notify((e as Error).message, 'warn');
      return false;
    }
  }

  async function pickSourceFile(): Promise<void> {
    if (busy.value || loadingDiff.value || capturingSource.value || isOtherBusy()) return;
    const res = await host.platform.openJsonFile();
    if (res.canceled || !res.text) return;
    loadSourceText(res.text, res.filename || '源账号导出.json');
  }

  async function captureOnlineSource(): Promise<boolean> {
    if (busy.value || loadingDiff.value || capturingSource.value) return false;
    if (isOtherBusy()) {
      notify('已有其他任务正在运行，请先停止', 'warn');
      return false;
    }
    capturingSource.value = true;
    try {
      addLog('正在直接抓取当前登录源账号的关注列表与分组（不写入本地库）…');
      const parsed = await captureOnlineCloneSource({
        self: () => host.channel.self(),
        followings: (o) => host.channel.followings(o),
        groups: () => host.channel.groups(),
        relationTagMembers: (o) => host.channel.relationTagMembers(o),
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      });
      const label = parsed.sourceAccount
        ? `线上抓取：${parsed.sourceAccount.uname} (${parsed.sourceAccount.mid})`
        : '线上抓取源账号';
      applyParsedSource(parsed, label);
      return true;
    } catch (e) {
      notify(`抓取源账号线上状态失败：${(e as Error).message}`, 'err');
      return false;
    } finally {
      capturingSource.value = false;
    }
  }

  async function probeTargetAccount(): Promise<AccountInfo | null> {
    try {
      const me = await host.channel.self();
      if (!me.isLogin || !me.mid) {
        clearDiffCache(true);
        rebuildPlanFromCache();
        return null;
      }
      const prevMid = targetAccount.value?.mid ?? 0;
      if ((prevMid && prevMid !== me.mid) || (diffTargetMid.value && diffTargetMid.value !== me.mid)) {
        clearDiffCache(false);
      }
      const acc: AccountInfo = { mid: me.mid, uname: me.uname, face: me.face };
      targetAccount.value = acc;
      doneSet.value = loadCheckpoint(me.mid);
      rebuildPlanFromCache();
      return acc;
    } catch {
      clearDiffCache(true);
      rebuildPlanFromCache();
      return null;
    }
  }

  async function refreshDiff(): Promise<void> {
    if (busy.value || loadingDiff.value || capturingSource.value) return;
    if (isOtherBusy()) {
      notify('已有其他抓取或写回任务正在运行，请先停止', 'warn');
      return;
    }
    if (!sourceItems.value.length) {
      notify('请先在步骤 ① 准备源账号名单', 'warn');
      return;
    }
    loadingDiff.value = true;
    try {
      const me = await host.channel.self();
      if (!me.isLogin || !me.mid) {
        clearDiffCache(true);
        rebuildPlanFromCache();
        notify('目标账号未登录，请先在 B 站登录目标账号', 'warn');
        return;
      }
      if (diffTargetMid.value !== me.mid) {
        clearDiffCache(false);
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
      diffTargetMid.value = me.mid;
      rebuildPlanFromCache();
      const s = plan.value?.summary;
      addLog(
        `对比完成：需新关注 ${s?.needFollow ?? 0} 人 · 已关注仅归组 ${s?.groupOnly ?? 0} 人 · 已完成跳过 ${s?.alreadyDone ?? 0} 人`,
        'ok'
      );
    } catch (e) {
      clearDiffCache(false);
      rebuildPlanFromCache();
      notify(`拉取目标账号线上状态失败：${(e as Error).message}`, 'err');
    } finally {
      loadingDiff.value = false;
    }
  }

  async function switchTargetAccount(): Promise<void> {
    if (busy.value || loadingDiff.value || capturingSource.value || isOtherBusy()) return;
    if (!opts.onSwitchTargetAccount) return;
    clearDiffCache(true);
    rebuildPlanFromCache();
    await opts.onSwitchTargetAccount();
    await probeTargetAccount();
    if (sourceItems.value.length && targetAccount.value?.mid) {
      await refreshDiff();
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

  function selectCustomGroupsOnly(): void {
    if (!plan.value) return;
    const next = new Set<number>();
    for (const g of plan.value.groups) {
      if (NO_CREATE_GROUP_NAMES.has(g.category)) continue;
      for (const m of g.members) {
        if (!m.alreadyDone) next.add(m.mid);
      }
    }
    selectedMids.value = next;
  }

  const selectedCount = computed(() => selectedMids.value.size);

  const modalProps = computed(() => ({
    open: open.value,
    busy: busy.value,
    loadingDiff: loadingDiff.value,
    capturingSource: capturingSource.value,
    sourceFormat: sourceFormat.value,
    sourceLabel: sourceLabel.value,
    sourceAccount: sourceAccount.value,
    targetAccount: targetAccount.value,
    hasFreshDiff: hasFreshDiff.value,
    isSameAccount: isSameAccount.value,
    lastQuotaStopped: lastQuotaStopped.value,
    plan: plan.value,
    selectedMids: selectedMids.value,
    selectedCount: selectedCount.value,
    doneCount: doneSet.value.size,
    syncSpecial: syncSpecial.value,
    maxNewFollows: maxNewFollows.value,
    logs: logs.value,
    progress,
  }));

  async function startClone(): Promise<void> {
    if (busy.value || loadingDiff.value || capturingSource.value) return;
    if (isOtherBusy()) {
      notify('已有其他抓取或写回任务正在运行，请先停止', 'warn');
      return;
    }
    if (!plan.value) {
      notify('请先在步骤 ① 准备源账号名单并在步骤 ② 对比目标账号', 'warn');
      return;
    }
    if (isSameAccount.value) {
      notify('源账号与目标账号相同，请先扫码切换目标账号后再执行迁移', 'warn');
      return;
    }
    if (!targetAccount.value?.mid || !hasFreshDiff.value) {
      notify('尚未对比当前目标账号在线状态，请先在步骤 ② 点击「刷新对比目标账号」', 'warn');
      return;
    }
    if (!selectedMids.value.size) {
      notify('请至少勾选 1 位待迁移 UP', 'warn');
      return;
    }

    busy.value = true;
    lastQuotaStopped.value = false;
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
        onGroupCreated: ({ category, tagid }) => {
          if (!onlineGroups.value.some((g) => Number(g.tagid) === Number(tagid) || g.name === category)) {
            onlineGroups.value = [...onlineGroups.value, { tagid, name: category, count: 0 }];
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
        lastQuotaStopped.value = true;
        notify(`已按上限关注 ${res.followedCount} 人并完成归组，剩余条目已保留，下次可直接续传`, 'info');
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

  restoreStagedSource();

  return {
    open,
    busy,
    loadingDiff,
    capturingSource,
    sourceFormat,
    sourceAccount,
    sourceLabel,
    sourceItems,
    plan,
    selectedMids,
    selectedCount,
    syncSpecial,
    maxNewFollows,
    targetAccount,
    diffTargetMid,
    hasFreshDiff,
    isSameAccount,
    lastQuotaStopped,
    onlineGroups,
    doneSet,
    logs,
    progress,
    modalProps,
    openModal: () => {
      open.value = true;
      void probeTargetAccount();
    },
    closeModal: () => {
      if (!busy.value && !loadingDiff.value && !capturingSource.value) open.value = false;
    },
    loadSourceText,
    loadFromWorkbenchResults,
    pickSourceFile,
    captureOnlineSource,
    clearSource,
    probeTargetAccount,
    refreshDiff,
    switchTargetAccount,
    clearCheckpoint,
    toggleMember,
    toggleGroup,
    toggleAll,
    selectCustomGroupsOnly,
    startClone,
    pauseClone,
  };
}
