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
import TopStatusBar from './components/TopStatusBar.vue';
import StepCrawlPanel from './components/StepCrawlPanel.vue';
import StepInspectPanel from './components/StepInspectPanel.vue';
import StepCategoryPanel, { type OrigGroupOption } from './components/StepCategoryPanel.vue';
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
const crawler = useCrawler(
  host,
  notify,
  refreshClassifiedIfPresent,
  () =>
    inspect.running.value ||
    inspect.fansRunning.value ||
    inspect.searchingRemote.value ||
    Boolean(writeback.busy.value) ||
    Boolean(snapshots.busy.value) ||
    crossAccount.busy.value ||
    crossAccount.loadingDiff.value
);
const inspect = useInspectActions(
  host,
  crawler,
  notify,
  refreshClassifiedIfPresent,
  () =>
    Boolean(writeback.busy.value) ||
    Boolean(snapshots.busy.value) ||
    crossAccount.busy.value ||
    crossAccount.loadingDiff.value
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
    crossAccount.loadingDiff.value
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
    crossAccount.loadingDiff.value
);
const crossAccount = useCrossAccount(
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
    Boolean(snapshots.busy.value)
);

const step = ref<1 | 2 | 3 | 4>(1);
const anyTaskBusy = computed(
  () =>
    crawler.running.value ||
    crawler.tidsRunning.value ||
    crawler.syncing.value ||
    inspect.running.value ||
    inspect.fansRunning.value ||
    inspect.searchingRemote.value ||
    Boolean(writeback.busy.value) ||
    Boolean(snapshots.busy.value) ||
    crossAccount.busy.value ||
    crossAccount.loadingDiff.value
);
const busyTaskLabel = computed(() => {
  if (crossAccount.busy.value) {
    return `正在跨号迁移（${crossAccount.progress.doneFollows}/${crossAccount.progress.totalFollows}）`;
  }
  if (crossAccount.loadingDiff.value) return '正在对比目标账号关注列表';
  if (snapshots.busy.value === 'capture') return '正在抓取线上分组备份';
  if (snapshots.busy.value === 'restore') return '正在复原分组备份';
  if (writeback.busy.value === 'undo') return '正在撤销写回';
  if (writeback.busy.value === 'writeback') return '正在写回分组';
  if (crawler.running.value) return `正在抓取（${crawler.progress.done}/${crawler.progress.total}）`;
  if (crawler.tidsRunning.value) return `正在补分区（${crawler.tidsProgress.done}/${crawler.tidsProgress.total}）`;
  if (crawler.syncing.value) return '正在同步关注列表';
  if (inspect.fansRunning.value) return `正在补粉丝数（${inspect.progress.done}/${inspect.progress.total}）`;
  if (inspect.running.value) return `正在检查重抓（${inspect.progress.done}/${inspect.progress.total}）`;
  if (inspect.searchingRemote.value) return '正在从 B 站关注中搜索补充';
  return '';
});

const origGroupOptions = computed<OrigGroupOption[]>(() => {
  const counts = new Map<number, number>();
  let specialCnt = 0;
  for (const u of crawler.ups.value) {
    const tag = Number(u.origTag) || 0;
    counts.set(tag, (counts.get(tag) ?? 0) + 1);
    if (u.special || tag === -10) specialCnt += 1;
  }
  const nameMap = new Map(writeback.existingGroups.value.map((g) => [Number(g.tagid), g.name]));
  const opts: OrigGroupOption[] = [{ tagid: 0, label: '默认分组 (0)', count: counts.get(0) ?? 0 }];
  if (specialCnt > 0) opts.push({ tagid: -10, label: '特别关注 (-10)', count: specialCnt });
  for (const [tagid, count] of counts) {
    if (tagid <= 0) continue;
    const name = nameMap.get(tagid);
    opts.push({ tagid, label: name ? `${name} (${tagid})` : `原分组 ${tagid}`, count });
  }
  return opts;
});

watch(
  [anyTaskBusy, busyTaskLabel],
  ([busy, label]) => {
    void host.platform.setBusyState?.(busy, label || undefined);
  },
  { immediate: true }
);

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
    await Promise.all([crawler.refreshLocal(), classifier.loadSaved(), writeback.refreshUndoCount(), snapshots.loadHistory()]);
    if (classifier.parsedCategories.value.length && crawler.stats.value.ups > 0) {
      await classifier.runClassify();
    }
  },
});

async function handleClearCache(): Promise<void> {
  if (anyTaskBusy.value) {
    notify('后台任务正在运行，请先停止后再清空缓存', 'warn');
    return;
  }
  if (typeof window !== 'undefined' && !window.confirm('确认清空本地缓存与撤销记录吗？不会影响 B 站账号上的现有分组。')) {
    return;
  }
  await host.storage.clearAll();
  await crawler.refreshLocal();
  // V2-5②：同步清空所有内存态，防止残留旧分类/归属/候选/撤销计数
  classifier.catText.value = '';
  classifier.assignments.value = {};
  classifier.staleNotice.value = { count: 0, names: [] };
  classifier.candidates.value = [];
  classifier.selectedGroups.value = [];
  classifier.results.value = [];
  classifier.groups.value = [];
  classifier.resetBase();
  inspect.clearSelected();
  writeback.clearExcluded();
  step.value = 1;
  await Promise.all([writeback.refreshUndoCount(), snapshots.loadHistory()]);
  notify('本地缓存已清空', 'ok');
}

async function handleRunClassify(): Promise<void> {
  const ok = await classifier.runClassify({ selectedMids: inspect.selectedMids.value });
  if (ok) step.value = 4;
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
  await Promise.all([crawler.refreshLocal(), classifier.loadSaved(), snapshots.loadHistory()]);
  crawler.checkChannel();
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

    <nav class="bf-steps" aria-label="工作流步骤">
      <button type="button" class="bf-step" :class="{ 'is-active': step === 1 }" @click="step = 1">
        <span class="bf-step-idx bf-num">1</span>
        <span>抓取数据</span>
      </button>
      <button
        type="button"
        class="bf-step"
        :class="{ 'is-active': step === 2 }"
        :disabled="crawler.stats.value.ups === 0"
        @click="step = 2"
      >
        <span class="bf-step-idx bf-num">2</span>
        <span>数据检查</span>
      </button>
      <button
        type="button"
        class="bf-step"
        :class="{ 'is-active': step === 3 }"
        :disabled="crawler.stats.value.ups === 0"
        @click="step = 3"
      >
        <span class="bf-step-idx bf-num">3</span>
        <span>分类标准</span>
      </button>
      <button
        type="button"
        class="bf-step"
        :class="{ 'is-active': step === 4 }"
        :disabled="classifier.results.value.length === 0"
        @click="step = 4"
      >
        <span class="bf-step-idx bf-num">4</span>
        <span>结果与写回</span>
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
        :other-busy="inspect.running.value || inspect.fansRunning.value || inspect.searchingRemote.value || Boolean(writeback.busy.value) || Boolean(snapshots.busy.value) || crossAccount.busy.value || crossAccount.loadingDiff.value"
        :dark-overlay="crawler.darkOverlay.value"
        :supports-keep-awake="host.platform.capabilities.supportsKeepAwake"
        :progress="crawler.progress"
        :tids-progress="crawler.tidsProgress"
        :logs="crawler.logs.value"
        :followings-truncated="crawler.followingsTruncated.value"
        :followings-warning="crawler.followingsWarning.value"
        @sync-followings="crawler.syncFollowings(true)"
        @start-crawl="crawler.startCrawl()"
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
        :other-busy="crawler.running.value || crawler.syncing.value || crawler.tidsRunning.value || Boolean(writeback.busy.value) || Boolean(snapshots.busy.value) || crossAccount.busy.value || crossAccount.loadingDiff.value"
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
        :orig-group-options="origGroupOptions"
        :selected-inspect-count="inspect.selectedMids.value.size"
        :parsed-categories="classifier.parsedCategories.value"
        :over-len-names="classifier.overLenNames.value"
        :candidates="classifier.candidates.value"
        :stale-notice="classifier.staleNotice.value"
        :has-ups="crawler.stats.value.ups > 0"
        @apply-presets="(names) => classifier.applyPresets(names)"
        @fill-example="classifier.fillExample()"
        @analyze-candidates="(m) => classifier.analyzeCandidates(m)"
        @apply-candidates="classifier.applyCandidates()"
        @import-groups="(m) => classifier.importFromBiliGroups(m)"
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
      :other-busy="crawler.running.value || crawler.syncing.value || crawler.tidsRunning.value || inspect.running.value || inspect.fansRunning.value || inspect.searchingRemote.value || crossAccount.busy.value || crossAccount.loadingDiff.value"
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
    />

    <DevCrossAccountModal
      :open="crossAccount.open.value"
      :busy="crossAccount.busy.value"
      :loading-diff="crossAccount.loadingDiff.value"
      :other-busy="crawler.running.value || crawler.syncing.value || crawler.tidsRunning.value || inspect.running.value || inspect.fansRunning.value || inspect.searchingRemote.value || Boolean(writeback.busy.value) || Boolean(snapshots.busy.value)"
      :source-format="crossAccount.sourceFormat.value"
      :source-account="crossAccount.sourceAccount.value"
      :target-account="crossAccount.targetAccount.value"
      :plan="crossAccount.plan.value"
      :selected-mids="crossAccount.selectedMids.value"
      :selected-count="crossAccount.selectedCount.value"
      :done-count="crossAccount.doneSet.value.size"
      :sync-special="crossAccount.syncSpecial.value"
      :max-new-follows="crossAccount.maxNewFollows.value"
      :logs="crossAccount.logs.value"
      :progress="crossAccount.progress"
      @close="crossAccount.closeModal()"
      @load-text="(t, n) => crossAccount.loadSourceText(t, n)"
      @pick-file="crossAccount.pickSourceFile()"
      @refresh-diff="crossAccount.refreshDiff()"
      @clear-checkpoint="crossAccount.clearCheckpoint()"
      @toggle-member="(m) => crossAccount.toggleMember(m)"
      @toggle-group="(c, v) => crossAccount.toggleGroup(c, v)"
      @toggle-all="(v) => crossAccount.toggleAll(v)"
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
