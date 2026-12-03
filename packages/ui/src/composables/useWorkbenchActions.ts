import { computed, type Ref } from 'vue';
import type { HostEnv } from '../context/host.js';
import type { useCrawler } from './useCrawler.js';
import type { useInspectActions } from './useInspectActions.js';
import type { useClassifier } from './useClassifier.js';
import type { useWriteback } from './useWriteback.js';
import type { useGroupSnapshots } from './useGroupSnapshots.js';
import type { useAccountGuard } from './useAccountGuard.js';
import type { useCrossAccount } from './useCrossAccount.js';
import { formatBusyTaskLabel } from './useAccountGuard.js';

/**
 * useWorkbenchActions.ts — 工作台跨模块协调动作与忙态标签聚合计算（绝不调用 setBusyState）
 */

export interface WorkbenchActionDeps {
  host: HostEnv;
  notify: (msg: string, level?: 'info' | 'ok' | 'warn' | 'err') => void;
  step: Ref<1 | 2 | 3 | 4>;
  crawler: ReturnType<typeof useCrawler>;
  inspect: ReturnType<typeof useInspectActions>;
  classifier: ReturnType<typeof useClassifier>;
  writeback: ReturnType<typeof useWriteback>;
  snapshots: ReturnType<typeof useGroupSnapshots>;
  guard: ReturnType<typeof useAccountGuard>;
  getCrossAccount: () => ReturnType<typeof useCrossAccount>;
  getDiscardResume: () => (silent?: boolean) => void;
}

export function useWorkbenchActions(deps: WorkbenchActionDeps) {
  const { host, notify, step, crawler, inspect, classifier, writeback, snapshots, guard } = deps;

  const crossBusy = () => {
    const ca = deps.getCrossAccount();
    return ca.busy.value || ca.loadingDiff.value || ca.capturingSource.value;
  };
  const crawlBusy = () => crawler.running.value || crawler.syncing.value || crawler.tidsRunning.value;
  const inspectBusy = () => inspect.running.value || inspect.fansRunning.value || inspect.searchingRemote.value;
  const wbOrSnapBusy = () => Boolean(writeback.busy.value) || Boolean(snapshots.busy.value);

  const otherForCrawl = computed(() => inspectBusy() || wbOrSnapBusy() || crossBusy());
  const otherForInspect = computed(() => crawlBusy() || wbOrSnapBusy() || crossBusy());
  const otherForWriteback = computed(() => crawlBusy() || inspectBusy() || crossBusy());
  const otherForCross = computed(() => crawlBusy() || inspectBusy() || wbOrSnapBusy());
  const anyTaskBusy = computed(() => crawlBusy() || inspectBusy() || wbOrSnapBusy() || crossBusy());

  const busyTaskLabel = computed(() => {
    const ca = deps.getCrossAccount();
    return formatBusyTaskLabel({
      crossBusy: ca.busy.value,
      crossFollowDone: ca.progress.doneFollows,
      crossFollowTotal: ca.progress.totalFollows,
      crossCapturing: ca.capturingSource.value,
      crossLoadingDiff: ca.loadingDiff.value,
      snapshotBusy: snapshots.busy.value,
      writebackBusy: writeback.busy.value,
      crawlRunning: crawler.running.value,
      crawlDone: crawler.progress.done,
      crawlTotal: crawler.progress.total,
      tidsRunning: crawler.tidsRunning.value,
      tidsDone: crawler.tidsProgress.done,
      tidsTotal: crawler.tidsProgress.total,
      syncing: crawler.syncing.value,
      fansRunning: inspect.fansRunning.value,
      inspectRunning: inspect.running.value,
      inspectDone: inspect.progress.done,
      inspectTotal: inspect.progress.total,
      searchingRemote: inspect.searchingRemote.value,
    });
  });

  async function reloadWorkspaceForScope({
    autoClassify,
    resetToStep1WhenEmpty,
  }: {
    autoClassify: boolean;
    resetToStep1WhenEmpty: boolean;
  }): Promise<void> {
    classifier.resetBase();
    inspect.clearSelected();
    writeback.clearExcluded();
    await Promise.all([
      crawler.refreshLocal(),
      classifier.loadSaved(),
      writeback.refreshUndoCount(),
      snapshots.loadHistory(),
      guard.refreshStoredAccount(),
    ]);
    if (autoClassify && classifier.parsedCategories.value.length && crawler.stats.value.ups > 0) {
      await classifier.runClassify();
      return;
    }
    if (resetToStep1WhenEmpty) step.value = 1;
  }

  async function handleClearCache(): Promise<void> {
    if (anyTaskBusy.value) {
      notify('后台任务正在运行，请先停止后再清空缓存', 'warn');
      return;
    }
    if (typeof window !== 'undefined' && !window.confirm('确认清空本地缓存与撤销记录吗？不会影响 B 站账号上的现有分组。')) {
      return;
    }
    deps.getDiscardResume()(true);
    await host.storage.clearAll();
    await guard.updateStoredAccount(null);
    await crawler.refreshLocal();
    classifier.resetBase();
    inspect.clearSelected();
    writeback.clearExcluded();
    step.value = 1;
    await Promise.all([writeback.refreshUndoCount(), snapshots.loadHistory()]);
    notify('本地缓存已清空', 'ok');
  }

  async function handleSyncFollowings(): Promise<void> {
    if (!guard.confirmAccountAction('重新拉取关注列表并同步本地库')) return;
    const ok = await crawler.syncFollowings(true);
    if (ok && crawler.account.value) await guard.updateStoredAccount(crawler.account.value);
  }

  async function handleStartCrawl(): Promise<void> {
    if (!guard.confirmAccountAction('开始或继续抓取当前登录号关注视频')) return;
    await crawler.startCrawl();
  }

  async function handleResumeCrawl(): Promise<void> {
    if (!guard.confirmAccountAction('继续上次未完成的抓取批次')) return;
    await crawler.resumeCrawl();
  }

  async function handleRunClassify(): Promise<void> {
    const ok = await classifier.runClassify({ selectedMids: inspect.selectedMids.value });
    if (ok) {
      writeback.clearExcluded();
      if (classifier.results.value.length > 0) step.value = 4;
    }
  }

  function handleClassifySelected(): void {
    classifier.classifyScope.value = 'selected';
    step.value = 3;
  }

  async function handleOpenWriteback(): Promise<void> {
    if (anyTaskBusy.value) {
      notify('后台任务正在运行，请先停止后再打开写回抽屉', 'warn');
      return;
    }
    if (!guard.confirmAccountAction('打开分组写回与复原抽屉')) return;
    await snapshots.loadHistory();
    await writeback.openDrawer(classifier.groups.value, classifier.results.value, crawler.ups.value);
  }

  return {
    otherForCrawl,
    otherForInspect,
    otherForWriteback,
    otherForCross,
    anyTaskBusy,
    busyTaskLabel,
    reloadWorkspaceForScope,
    handleClearCache,
    handleSyncFollowings,
    handleStartCrawl,
    handleResumeCrawl,
    handleRunClassify,
    handleClassifySelected,
    handleOpenWriteback,
  };
}
