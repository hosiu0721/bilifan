<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue';
import { useHost } from './context/host.js';
import { useToast } from './composables/useToast.js';
import { useCrawler } from './composables/useCrawler.js';
import { useInspectActions } from './composables/useInspectActions.js';
import { useClassifier } from './composables/useClassifier.js';
import { useWriteback } from './composables/useWriteback.js';
import { useGroupSnapshots } from './composables/useGroupSnapshots.js';
import { useHostActions } from './composables/useHostActions.js';
import { useCrossAccount } from './composables/useCrossAccount.js';
import { useAppSettings } from './composables/useAppSettings.js';
import { useAccountGuard } from './composables/useAccountGuard.js';
import { useWorkbenchActions } from './composables/useWorkbenchActions.js';
import TopStatusBar from './components/TopStatusBar.vue';
import StepCrawlPanel from './components/StepCrawlPanel.vue';
import StepInspectPanel from './components/StepInspectPanel.vue';
import StepCategoryPanel from './components/StepCategoryPanel.vue';
import StepResultPanel from './components/StepResultPanel.vue';
import WritebackDrawer from './components/WritebackDrawer.vue';
import DiagModal from './components/DiagModal.vue';
import DevCrossAccountModal from './components/DevCrossAccountModal.vue';
import SettingsModal from './components/SettingsModal.vue';
import CloseConfirmModal from './components/CloseConfirmModal.vue';

const host = useHost();
const { toast, show: notify } = useToast();
const step = ref<1 | 2 | 3 | 4>(1);
const classifier = useClassifier(host, notify);
let inspectRef: ReturnType<typeof useInspectActions> | null = null;
const refreshClassifiedIfPresent = async (): Promise<void> => {
  if (classifier.results.value.length > 0) {
    await classifier.runClassify({ silent: true, selectedMids: inspectRef?.selectedMids.value });
  }
};

let wbActionsRef: ReturnType<typeof useWorkbenchActions> | null = null;
const crawler = useCrawler(
  host,
  notify,
  refreshClassifiedIfPresent,
  () => wbActionsRef?.otherForCrawl.value ?? false,
  () => guard.refreshStoredAccount()
);
const inspect = useInspectActions(
  host,
  crawler,
  notify,
  refreshClassifiedIfPresent,
  () => wbActionsRef?.otherForInspect.value ?? false
);
inspectRef = inspect;
const writeback = useWriteback(
  host,
  notify,
  () =>
    crawler.running.value ||
    crawler.syncing.value ||
    crawler.tidsRunning.value ||
    inspect.running.value ||
    inspect.fansRunning.value ||
    inspect.searchingRemote.value ||
    Boolean(snapshots.busy.value) ||
    crossAccount.busy.value ||
    crossAccount.loadingDiff.value ||
    crossAccount.capturingSource.value
);
const snapshots = useGroupSnapshots(
  host,
  notify,
  () =>
    crawler.running.value ||
    crawler.syncing.value ||
    crawler.tidsRunning.value ||
    inspect.running.value ||
    inspect.fansRunning.value ||
    inspect.searchingRemote.value ||
    Boolean(writeback.busy.value) ||
    crossAccount.busy.value ||
    crossAccount.loadingDiff.value ||
    crossAccount.capturingSource.value
);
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
  isBusy: () => wbActions.anyTaskBusy.value,
  onChannelUpdated: () => crawler.checkChannel(),
  onBundleImported: () => wbActions.reloadWorkspaceForScope({ autoClassify: true, resetToStep1WhenEmpty: false }),
});

let crossAccount!: ReturnType<typeof useCrossAccount>;
const wbActions = useWorkbenchActions({
  host,
  notify,
  step,
  crawler,
  inspect,
  classifier,
  writeback,
  snapshots,
  guard,
  getCrossAccount: () => crossAccount,
  getDiscardResume: () => crawler.discardCrawlResume,
});
wbActionsRef = wbActions;

crossAccount = useCrossAccount(host, notify, {
  isOtherBusy: () => wbActions.otherForCross.value,
  onSwitchTargetAccount: () => handleLogin({ clearSession: true }),
});

const appSettings = useAppSettings({
  host,
  notify,
  isBusy: () => wbActions.anyTaskBusy.value,
  onReloadWorkspace: wbActions.reloadWorkspaceForScope,
  onChannelUpdated: () => crawler.checkChannel(),
  onSessionClearedToGuest: () => {
    crawler.account.value = null;
    crawler.channelOk.value = false;
    crawler.channelText.value = '未登录 B 站';
  },
  getLegacyFound: () => Boolean(legacyInfo.value?.found),
  getUpsCount: () => crawler.stats.value.ups,
});

// 全仓唯一 setBusyState 写入出处
watch(
  [wbActions.anyTaskBusy, wbActions.busyTaskLabel],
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
    if (inspect.selectedMids.value.size > 0) classifier.classifyScope.value = 'selected';
    else if (classifier.classifyScope.value === 'selected') classifier.classifyScope.value = 'all';
  }
);

const stepNavItems = computed(() => [
  { id: 1 as const, label: '抓取数据', disabled: false },
  { id: 2 as const, label: '数据检查', disabled: crawler.stats.value.ups === 0 },
  { id: 3 as const, label: '分类标准', disabled: crawler.stats.value.ups === 0 },
  { id: 4 as const, label: '结果与写回', disabled: classifier.results.value.length === 0 },
]);

watch(
  () => classifier.goneMode.value,
  () => {
    if (classifier.results.value.length) classifier.applyManualOverrides();
  }
);

onMounted(async () => {
  appSettings.mountRuntimeListeners();
  await Promise.all([
    crawler.refreshLocal(),
    classifier.loadSaved(),
    snapshots.loadHistory(),
    guard.refreshStoredAccount(),
    appSettings.refreshAccountScopes(),
  ]);
  const loggedIn = await crawler.checkChannel();
  if (loggedIn && crawler.account.value?.mid) {
    await appSettings.maybeAutoBindScopeOnStartup(crawler.account.value.mid);
  }
  probeLegacyStore();
});

onUnmounted(() => {
  appSettings.unmountRuntimeListeners();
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
      :busy="wbActions.anyTaskBusy.value"
      :supports-login-window="host.platform.capabilities.supportsLoginWindow"
      :login-busy="appSettings.loginBusy.value || loginBusy"
      :show-settings-badge="appSettings.showSettingsBadge.value"
      @check-channel="crawler.checkChannel()"
      @open-login="appSettings.loginOrSwitchAccount({ switchMode: false })"
      @open-settings="appSettings.openSettings()"
    />

    <div v-if="guard.accountMismatch.value" class="bf-notice-bar bf-account-warn" role="alert">
      <span>
        ⚠️ 本地数据归属账号「{{ guard.storedAccount.value?.uname || guard.storedAccount.value?.mid }}」，当前线上登录「{{ crawler.account.value?.uname || crawler.account.value?.mid }}」。跨号写回会修改当前登录号分组，如需跨号迁移请打开右上角「设置 → 开发者功能」。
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
        :other-busy="wbActions.otherForCrawl.value"
        :dark-overlay="crawler.darkOverlay.value"
        :supports-keep-awake="host.platform.capabilities.supportsKeepAwake"
        :progress="crawler.progress"
        :tids-progress="crawler.tidsProgress"
        :logs="crawler.logs.value"
        :followings-truncated="crawler.followingsTruncated.value"
        :followings-warning="crawler.followingsWarning.value"
        :resume-count="crawler.resumeCount.value"
        @sync-followings="wbActions.handleSyncFollowings()"
        @start-crawl="wbActions.handleStartCrawl()"
        @resume-crawl="wbActions.handleResumeCrawl()"
        @discard-resume="crawler.discardCrawlResume()"
        @stop-crawl="crawler.stopCrawl()"
        @fill-tids="crawler.fillMissingTids()"
        @clear-cache="wbActions.handleClearCache()"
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
        :other-busy="wbActions.otherForInspect.value"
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
        @classify-selected="wbActions.handleClassifySelected()"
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
        :board="classifier.board"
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
        @run-classify="wbActions.handleRunClassify()"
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
        :other-busy="wbActions.anyTaskBusy.value"
        :notify="notify"
        @change-category="(mid, cat) => classifier.setManualCategory(mid, cat)"
        @apply-category-batch="(entries) => classifier.setManualCategoriesBatch(entries)"
        @toggle-writeback="(mid) => writeback.toggleWritebackMid(mid)"
        @batch-writeback="(mids, include) => writeback.setWritebackMids(mids, include)"
        @open-space="(mid) => host.platform.openExternal(`https://space.bilibili.com/${mid}`)"
        @open-video="(bvid) => host.platform.openExternal(`https://www.bilibili.com/video/${bvid}`)"
        @export-json="(items) => classifier.exportResultsJson(items)"
        @export-csv="(items) => classifier.exportResultsCsv(items)"
        @open-writeback="wbActions.handleOpenWriteback()"
      />
    </main>

    <WritebackDrawer
      :open="writeback.open.value"
      :loading="writeback.loading.value"
      :busy="writeback.busy.value"
      :other-busy="wbActions.otherForWriteback.value"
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

    <DiagModal
      :open="diagOpen"
      :loading="diagLoading"
      :steps="diagSteps"
      :error="diagError"
      @close="diagOpen = false"
      @rerun="runDiag()"
      @export-logs="appSettings.exportDiagLogs(crawler.account.value?.mid)"
    />

    <SettingsModal
      :open="appSettings.settingsOpen.value"
      :account="crawler.account.value"
      :channel-ok="crawler.channelOk.value"
      :channel-text="crawler.channelText.value"
      :busy="wbActions.anyTaskBusy.value"
      :supports-login-window="host.platform.capabilities.supportsLoginWindow"
      :login-busy="appSettings.loginBusy.value"
      :supports-tray="host.platform.capabilities.supportsTray"
      :close-pref="appSettings.closePref.value"
      :stored-accounts="appSettings.storedAccounts.value"
      :active-scope-uid="appSettings.activeScopeUid.value"
      :legacy-info="legacyInfo"
      :legacy-importing="legacyImporting"
      @close="appSettings.settingsOpen.value = false"
      @login="appSettings.loginOrSwitchAccount({ switchMode: false })"
      @switch-account="appSettings.loginOrSwitchAccount({ switchMode: true })"
      @switch-stored-account="(uid) => appSettings.switchToStoredAccount(uid)"
      @delete-stored-account="(uid) => appSettings.deleteStoredAccountCache(uid)"
      @export-bundle="handleExportBundle()"
      @import-bundle="handleImportBundle()"
      @import-legacy="appSettings.markLegacyBadgeSeen(); handleImportLegacy()"
      @open-diag="runDiag()"
      @export-diag-logs="appSettings.exportDiagLogs(crawler.account.value?.mid)"
      @open-dev="appSettings.refreshAccountScopes(); crossAccount.openModal()"
      @update:close-pref="(p) => appSettings.setClosePref(p)"
    />

    <CloseConfirmModal
      :open="appSettings.closeModalOpen.value"
      :payload="appSettings.closePayload.value"
      @action="(a, r) => appSettings.handleCloseAction(a, r)"
      @cancel="appSettings.dismissCloseModal()"
    />

    <DevCrossAccountModal
      v-bind="crossAccount.modalProps.value"
      :other-busy="wbActions.otherForCross.value"
      :has-workbench-results="classifier.results.value.length > 0"
      :supports-login-window="host.platform.capabilities.supportsLoginWindow"
      :stored-accounts="appSettings.storedAccounts.value"
      @close="crossAccount.closeModal()"
      @use-results="crossAccount.loadFromWorkbenchResults(classifier.results.value, crawler.ups.value, crawler.account.value)"
      @use-stored-account="(uid) => crossAccount.loadFromStoredAccount(uid)"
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
