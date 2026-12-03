<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import { useHost } from './context/host.js';
import { useToast } from './composables/useToast.js';
import { useCrawler } from './composables/useCrawler.js';
import { useInspectActions } from './composables/useInspectActions.js';
import { useClassifier } from './composables/useClassifier.js';
import { useWriteback } from './composables/useWriteback.js';
import { useGroupSnapshots } from './composables/useGroupSnapshots.js';
import { useHostActions } from './composables/useHostActions.js';
import { useCrossAccount } from './composables/useCrossAccount.js';
import { formatBusyTaskLabel, useAccountGuard } from './composables/useAccountGuard.js';
import TopStatusBar from './components/TopStatusBar.vue';
import StepCrawlPanel from './components/StepCrawlPanel.vue';
import StepInspectPanel from './components/StepInspectPanel.vue';
import StepCategoryPanel from './components/StepCategoryPanel.vue';
import StepResultPanel from './components/StepResultPanel.vue';
import WritebackDrawer from './components/WritebackDrawer.vue';
import DiagModal from './components/DiagModal.vue';
import DevCrossAccountModal from './components/DevCrossAccountModal.vue';

const host = useHost();
const { toast, show: notify } = useToast();
const classifier = useClassifier(host, notify);
let inspectRef: ReturnType<typeof useInspectActions> | null = null;
const refreshClassifiedIfPresent = async (): Promise<void> => {
  if (classifier.results.value.length > 0) {
    await classifier.runClassify({ silent: true, selectedMids: inspectRef?.selectedMids.value });
  }
};

const crossBusy = () =>
  crossAccount.busy.value || crossAccount.loadingDiff.value || crossAccount.capturingSource.value;
const crawlBusy = () =>
  crawler.running.value || crawler.syncing.value || crawler.tidsRunning.value;
const inspectBusy = () =>
  inspect.running.value || inspect.fansRunning.value || inspect.searchingRemote.value;
const wbOrSnapBusy = () => Boolean(writeback.busy.value) || Boolean(snapshots.busy.value);

const otherForCrawl = computed(() => inspectBusy() || wbOrSnapBusy() || crossBusy());
const otherForInspect = computed(() => crawlBusy() || wbOrSnapBusy() || crossBusy());
const otherForWriteback = computed(() => crawlBusy() || inspectBusy() || crossBusy());
const otherForCross = computed(() => crawlBusy() || inspectBusy() || wbOrSnapBusy());

const crawler = useCrawler(
  host,
  notify,
  refreshClassifiedIfPresent,
  () => otherForCrawl.value,
  () => guard.refreshStoredAccount()
);
const inspect = useInspectActions(host, crawler, notify, refreshClassifiedIfPresent, () => otherForInspect.value);
inspectRef = inspect;
const writeback = useWriteback(host, notify, () => crawlBusy() || inspectBusy() || Boolean(snapshots.busy.value) || crossBusy());
const snapshots = useGroupSnapshots(host, notify, () => crawlBusy() || inspectBusy() || Boolean(writeback.busy.value) || crossBusy());
const guard = useAccountGuard(host, crawler.account, crawler.ups, writeback.existingGroups);

const {
  loginBusy,
  legacyInfo,
  legacyImporting,
  diagOpen,
  diagLoading,
  diagSteps,
  diagError,
  handleLogin,
  handleImportLegacy,
  runDiag,
  handleExportBundle,
  handleImportBundle,
  probeLegacyStore,
} = useHostActions({
  host,
  notify,
  isBusy: () => anyTaskBusy.value,
  onChannelUpdated: () => crawler.checkChannel(),
  onBundleImported: async () => {
    await Promise.all([
      crawler.refreshLocal(),
      classifier.loadSaved(),
      writeback.refreshUndoCount(),
      snapshots.loadHistory(),
      guard.refreshStoredAccount(),
    ]);
    if (classifier.parsedCategories.value.length && crawler.stats.value.ups > 0) {
      await classifier.runClassify();
    }
  },
});

const crossAccount = useCrossAccount(host, notify, {
  isOtherBusy: () => otherForCross.value,
  onSwitchTargetAccount: handleLogin,
});

const step = ref<1 | 2 | 3 | 4>(1);
const anyTaskBusy = computed(() => crawlBusy() || inspectBusy() || wbOrSnapBusy() || crossBusy());
const busyTaskLabel = computed(() =>
  formatBusyTaskLabel({
    crossBusy: crossAccount.busy.value,
    crossFollowDone: crossAccount.progress.doneFollows,
    crossFollowTotal: crossAccount.progress.totalFollows,
    crossCapturing: crossAccount.capturingSource.value,
    crossLoadingDiff: crossAccount.loadingDiff.value,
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
  })
);

// 全仓唯一 setBusyState 写入出处
watch(
  [anyTaskBusy, busyTaskLabel],
  ([busy, label]) => {
    void host.platform.setBusyState?.(busy, label || undefined);
  },
  { immediate: true }
);

// D25 防抢改联动：仅当步骤 2 勾选集合本身发生变化时同步范围，切步骤保留用户在步骤 3 手动选定值
let lastInspectSelectionSig = '';
watch(
  () => [...inspect.selectedMids.value].sort((a, b) => a - b).join(','),
  (sig) => {
    if (sig === lastInspectSelectionSig) return;
    lastInspectSelectionSig = sig;
    if (inspect.selectedMids.value.size > 0) {
      classifier.classifyScope.value = 'selected';
    } else if (classifier.classifyScope.value === 'selected') {
      classifier.classifyScope.value = 'all';
    }
  }
);

const stepNavItems = computed(() => [
  { id: 1 as const, label: '抓取数据', disabled: false },
  { id: 2 as const, label: '数据检查', disabled: crawler.stats.value.ups === 0 },
  { id: 3 as const, label: '分类标准', disabled: crawler.stats.value.ups === 0 },
  { id: 4 as const, label: '结果与写回', disabled: classifier.results.value.length === 0 },
]);

async function handleClearCache(): Promise<void> {
  if (anyTaskBusy.value) {
    notify('后台任务正在运行，请先停止后再清空缓存', 'warn');
    return;
  }
  if (typeof window !== 'undefined' && !window.confirm('确认清空本地缓存与撤销记录吗？不会影响 B 站账号上的现有分组。')) {
    return;
  }
  crawler.discardCrawlResume(true);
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

watch(
  () => classifier.goneMode.value,
  () => {
    if (classifier.results.value.length) classifier.applyManualOverrides();
  }
);

onMounted(async () => {
  await Promise.all([
    crawler.refreshLocal(),
    classifier.loadSaved(),
    snapshots.loadHistory(),
    guard.refreshStoredAccount(),
  ]);
  await crawler.checkChannel();
  probeLegacyStore();
});
</script>

<template>
  <div class="bf-shell">
    <TopStatusBar
      :account="crawler.account.value"
      :channel-ok="crawler.channelOk.value"
      :channel-text="crawler.channelText.value"
      :host-kind="host.platform.capabilities.host"
      :version="host.platform.version"
      :busy="anyTaskBusy"
      :supports-login-window="host.platform.capabilities.supportsLoginWindow"
      :login-busy="loginBusy"
      :legacy-info="legacyInfo"
      :legacy-importing="legacyImporting"
      @check-channel="crawler.checkChannel()"
      @open-login="handleLogin()"
      @import-legacy="handleImportLegacy()"
      @open-diag="runDiag()"
      @export-bundle="handleExportBundle()"
      @import-bundle="handleImportBundle()"
      @open-dev="crossAccount.openModal()"
    />

    <div v-if="guard.accountMismatch.value" class="bf-notice-bar bf-account-warn" role="alert">
      <span>
        ⚠️ 本地数据归属账号「{{ guard.storedAccount.value?.uname || guard.storedAccount.value?.mid }}」，当前线上登录「{{ crawler.account.value?.uname || crawler.account.value?.mid }}」。跨号写回会修改当前登录号分组，如需跨号迁移请点击顶部「开发者功能」。
      </span>
    </div>

    <nav class="bf-steps" aria-label="工作流步骤">
      <button
        v-for="s in stepNavItems"
        :key="s.id"
        type="button"
        class="bf-step"
        :class="{ 'is-active': step === s.id }"
        :disabled="s.disabled"
        @click="step = s.id"
      >
        <span class="bf-step-idx bf-num">{{ s.id }}</span>
        <span>{{ s.label }}</span>
      </button>
    </nav>

    <main class="bf-main">
      <StepCrawlPanel
        v-show="step === 1"
        :config="crawler.config"
        :stats="crawler.stats.value"
        :planned-count="crawler.planPreview.value.items.length"
        :plan-summary="crawler.planPreview.value.stats.summary"
        :running="crawler.running.value"
        :syncing="crawler.syncing.value"
        :tids-running="crawler.tidsRunning.value"
        :other-busy="otherForCrawl"
        :dark-overlay="crawler.darkOverlay.value"
        :supports-keep-awake="host.platform.capabilities.supportsKeepAwake"
        :progress="crawler.progress"
        :tids-progress="crawler.tidsProgress"
        :logs="crawler.logs.value"
        :followings-truncated="crawler.followingsTruncated.value"
        :followings-warning="crawler.followingsWarning.value"
        :resume-count="crawler.resumeCount.value"
        @sync-followings="handleSyncFollowings()"
        @start-crawl="handleStartCrawl()"
        @resume-crawl="handleResumeCrawl()"
        @discard-resume="crawler.discardCrawlResume()"
        @stop-crawl="crawler.stopCrawl()"
        @fill-tids="crawler.fillMissingTids()"
        @clear-cache="handleClearCache()"
        @next-step="step = 2"
        @update:dark-overlay="(v) => (crawler.darkOverlay.value = v)"
      />

      <StepInspectPanel
        v-show="step === 2"
        :config="crawler.config"
        :ups="crawler.ups.value"
        :filtered-ups="inspect.filteredUps.value"
        :filter="inspect.filter.value"
        :search-query="inspect.searchQuery.value"
        :selected-mids="inspect.selectedMids.value"
        :counts="inspect.counts.value"
        :running="inspect.running.value"
        :fans-running="inspect.fansRunning.value"
        :searching-remote="inspect.searchingRemote.value"
        :other-busy="otherForInspect"
        :channel-ok="crawler.channelOk.value"
        :active-mid="inspect.activeMid.value"
        :progress="inspect.progress"
        :estimated-requests="inspect.estimateRequests(inspect.filteredUps.value)"
        :followings-truncated="crawler.followingsTruncated.value"
        :followings-warning="crawler.followingsWarning.value"
        @update:filter="(v) => (inspect.filter.value = v)"
        @update:search-query="(v) => (inspect.searchQuery.value = v)"
        @toggle-select="(mid) => inspect.toggleSelect(mid)"
        @select-filtered="inspect.selectFiltered()"
        @clear-selected="inspect.clearSelected()"
        @classify-selected="handleClassifySelected()"
        @refetch-one="(up) => inspect.refetchOne(up)"
        @refetch-filtered="inspect.refetchFiltered()"
        @fill-missing-fans="inspect.fillMissingFans()"
        @search-remote="inspect.searchRemoteFollowings()"
        @stop="inspect.stop()"
        @next-step="step = 3"
        @open-space="(mid) => host.platform.openExternal(`https://space.bilibili.com/${mid}`)"
        @open-video="(bvid) => host.platform.openExternal(`https://www.bilibili.com/video/${bvid}`)"
      />

      <StepCategoryPanel
        v-show="step === 3"
        v-model:cat-text="classifier.catText.value"
        v-model:threshold="classifier.threshold.value"
        v-model:multi="classifier.multi.value"
        v-model:classify-scope="classifier.classifyScope.value"
        v-model:scope-orig-tag="classifier.scopeOrigTag.value"
        v-model:selected-groups="classifier.selectedGroups.value"
        v-model:keep-base="classifier.keepBase.value"
        :orig-group-options="guard.origGroupOptions.value"
        :selected-inspect-count="inspect.selectedMids.value.size"
        :scope-target-stats="classifier.getScopeStats(crawler.ups.value, inspect.selectedMids.value)"
        :other-accounts="guard.otherStoredAccounts.value"
        :parsed-categories="classifier.parsedCategories.value"
        :over-len-names="classifier.overLenNames.value"
        :candidates="classifier.candidates.value"
        :stale-notice="classifier.staleNotice.value"
        :has-ups="crawler.stats.value.ups > 0"
        @apply-presets="(names) => classifier.applyPresets(names)"
        @fill-example="classifier.fillExample()"
        @analyze-candidates="(m) => classifier.analyzeCandidates(m, { selectedMids: inspect.selectedMids.value })"
        @apply-candidates="classifier.applyCandidates()"
        @merge-candidates="(name) => classifier.mergeSelectedCandidates(name)"
        @merge-categories="(names, target) => classifier.mergeExistingCategories(names, target)"
        @delete-category="(name) => classifier.deleteCategory(name)"
        @clear-categories="(also) => classifier.clearAllCategories(also)"
        @import-groups="(m) => classifier.importFromBiliGroups(m)"
        @import-account-categories="(uid, mode) => classifier.importFromAccountCategories(uid, mode)"
        @prune-stale="classifier.pruneStale()"
        @run-classify="handleRunClassify()"
      />

      <StepResultPanel
        v-show="step === 4"
        v-model:gone-mode="classifier.goneMode.value"
        :results="classifier.results.value"
        :groups="classifier.groups.value"
        :categories="classifier.parsedCategories.value"
        :ups="crawler.ups.value"
        :selected-mids="inspect.selectedMids.value"
        :excluded-mids="writeback.excludedMids.value"
        :other-busy="anyTaskBusy"
        :notify="notify"
        @change-category="(mid, cat) => classifier.setManualCategory(mid, cat)"
        @apply-category-batch="(entries) => classifier.setManualCategoriesBatch(entries)"
        @toggle-writeback="(mid) => writeback.toggleWritebackMid(mid)"
        @batch-writeback="(mids, include) => writeback.setWritebackMids(mids, include)"
        @open-space="(mid) => host.platform.openExternal(`https://space.bilibili.com/${mid}`)"
        @open-video="(bvid) => host.platform.openExternal(`https://www.bilibili.com/video/${bvid}`)"
        @export-json="classifier.exportResultsJson()"
        @export-csv="classifier.exportResultsCsv()"
        @open-writeback="handleOpenWriteback()"
      />
    </main>

    <WritebackDrawer
      :open="writeback.open.value"
      :loading="writeback.loading.value"
      :busy="writeback.busy.value"
      :other-busy="otherForWriteback"
      v-model:confirmed="writeback.confirmed.value"
      :existing-groups="writeback.existingGroups.value"
      :plan="writeback.plan.value"
      :row-members-map="writeback.rowMembersMap.value"
      :row-checked-map="writeback.rowCheckedMap.value"
      :snapshots="snapshots.snapshots.value"
      :snapshot-busy="snapshots.busy.value"
      :restore-logs="snapshots.restoreLogs.value"
      :active-special-count="writeback.activeSpecialCount.value"
      :undo-count="writeback.undoCount.value"
      :undo-special="writeback.undoSpecial.value"
      :log-lines="writeback.logLines.value"
      @close="writeback.open.value = false"
      @change-target="(cat, val) => writeback.updateRowTarget(cat, val)"
      @toggle-row="(cat, checked) => writeback.toggleRowChecked(cat, checked)"
      @toggle-member="(cat, mid) => writeback.toggleMemberChecked(cat, mid)"
      @select-all-plan="(checked) => writeback.selectAllPlan(checked)"
      @export-backup="snapshots.exportOnlineBackup(crawler.ups.value)"
      @restore-backup="(snap) => snapshots.restoreFromSnapshot(snap)"
      @import-backup="snapshots.importAndRestoreFile()"
      @run-writeback="writeback.executeWriteback(crawler.ups.value, { beforeWriteback: async () => Boolean(await snapshots.captureAndSave(crawler.ups.value)) })"
      @run-undo="writeback.executeUndo()"
    />

    <DiagModal :open="diagOpen" :loading="diagLoading" :steps="diagSteps" :error="diagError" @close="diagOpen = false" @rerun="runDiag()" />

    <DevCrossAccountModal
      v-bind="crossAccount.modalProps.value"
      :other-busy="otherForCross"
      :has-workbench-results="classifier.results.value.length > 0"
      :supports-login-window="host.platform.capabilities.supportsLoginWindow"
      @close="crossAccount.closeModal()"
      @use-results="crossAccount.loadFromWorkbenchResults(classifier.results.value, crawler.ups.value, crawler.account.value)"
      @capture-online="crossAccount.captureOnlineSource()"
      @pick-file="crossAccount.pickSourceFile()"
      @clear-source="crossAccount.clearSource()"
      @switch-target="crossAccount.switchTargetAccount()"
      @refresh-diff="crossAccount.refreshDiff()"
      @clear-checkpoint="crossAccount.clearCheckpoint()"
      @toggle-member="(m) => crossAccount.toggleMember(m)"
      @toggle-group="(c, v) => crossAccount.toggleGroup(c, v)"
      @toggle-all="(v) => crossAccount.toggleAll(v)"
      @select-custom-only="crossAccount.selectCustomGroupsOnly()"
      @update:sync-special="(v) => (crossAccount.syncSpecial.value = v)"
      @update:max-new-follows="(v) => (crossAccount.maxNewFollows.value = v)"
      @start-clone="crossAccount.startClone()"
      @pause-clone="crossAccount.pauseClone()"
    />

    <div v-if="toast.visible" class="bf-toast" :class="`is-${toast.level}`" role="status">
      {{ toast.message }}
    </div>
  </div>
</template>
