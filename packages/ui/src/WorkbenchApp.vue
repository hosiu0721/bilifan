<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue';
import type { DiagStep, LegacyStoreInfo } from '@bilifan/host-contract';
import { validateBundle } from '@bilifan/core';
import { useHost } from './context/host.js';
import { useToast } from './composables/useToast.js';
import { useCrawler } from './composables/useCrawler.js';
import { useInspectActions } from './composables/useInspectActions.js';
import { useClassifier } from './composables/useClassifier.js';
import { useWriteback } from './composables/useWriteback.js';
import TopStatusBar from './components/TopStatusBar.vue';
import StepCrawlPanel from './components/StepCrawlPanel.vue';
import StepInspectPanel from './components/StepInspectPanel.vue';
import StepCategoryPanel from './components/StepCategoryPanel.vue';
import StepResultPanel from './components/StepResultPanel.vue';
import WritebackDrawer from './components/WritebackDrawer.vue';
import DiagModal from './components/DiagModal.vue';

const host = useHost();
const { toast, show: notify } = useToast();
const classifier = useClassifier(host, notify);
const refreshClassifiedIfPresent = async (): Promise<void> => {
  if (classifier.results.value.length > 0) {
    await classifier.runClassify({ silent: true });
  }
};
const crawler = useCrawler(
  host,
  notify,
  refreshClassifiedIfPresent,
  () => inspect.running.value || inspect.fansRunning.value || inspect.searchingRemote.value || Boolean(writeback.busy.value)
);
const inspect = useInspectActions(
  host,
  crawler,
  notify,
  refreshClassifiedIfPresent,
  () => Boolean(writeback.busy.value)
);
const writeback = useWriteback(host, notify);

const step = ref<1 | 2 | 3 | 4>(1);
const anyTaskBusy = computed(
  () =>
    crawler.running.value ||
    crawler.tidsRunning.value ||
    crawler.syncing.value ||
    inspect.running.value ||
    inspect.fansRunning.value ||
    inspect.searchingRemote.value ||
    Boolean(writeback.busy.value)
);
const busyTaskLabel = computed(() => {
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

watch(
  [anyTaskBusy, busyTaskLabel],
  ([busy, label]) => {
    void host.platform.setBusyState?.(busy, label || undefined);
  },
  { immediate: true }
);

const loginBusy = ref(false);
const legacyInfo = ref<LegacyStoreInfo | null>(null);
const legacyImporting = ref(false);

const diagOpen = ref(false);
const diagLoading = ref(false);
const diagSteps = ref<DiagStep[]>([]);
const diagError = ref('');

async function handleLogin(): Promise<void> {
  if (!host.platform.login) return;
  if (anyTaskBusy.value) {
    notify('后台任务正在运行，请先停止后再切换账号', 'warn');
    return;
  }
  loginBusy.value = true;
  try {
    const res = await host.platform.login();
    if (res.loggedIn) {
      await crawler.checkChannel();
      notify(res.mid ? `已登录 B 站账号（UID ${res.mid}）` : '已登录 B 站账号', 'ok');
    } else {
      notify('登录窗口已关闭，未检测到新登录态', 'info');
    }
  } catch (e) {
    notify(`登录失败：${(e as Error).message}`, 'err');
  } finally {
    loginBusy.value = false;
  }
}

async function handleImportLegacy(): Promise<void> {
  if (!host.platform.importLegacyStore) return;
  if (anyTaskBusy.value) {
    notify('后台任务正在运行，请先停止后再导入旧版数据', 'warn');
    return;
  }
  legacyImporting.value = true;
  try {
    const res = await host.platform.importLegacyStore();
    if (!res) {
      notify('未找到可导入的旧版桌面数据', 'warn');
      return;
    }
    const valid = validateBundle(res.bundle);
    if (!valid.ok) {
      notify(`旧版数据格式校验失败：${valid.error}`, 'err');
      return;
    }
    const stats = await host.storage.importBundle(res.bundle, 'merge');
    await crawler.refreshLocal();
    await classifier.loadSaved();
    await writeback.refreshUndoCount();
    if (classifier.parsedCategories.value.length && crawler.stats.value.ups > 0) {
      await classifier.runClassify();
    }
    legacyInfo.value = null;
    notify(`已只读导入旧版数据：新增 ${stats.addedUps} 个 UP、更新 ${stats.updatedUps} 个`, 'ok');
  } catch (e) {
    notify(`导入旧版数据失败：${(e as Error).message}`, 'err');
  } finally {
    legacyImporting.value = false;
  }
}

async function runDiag(): Promise<void> {
  diagOpen.value = true;
  diagLoading.value = true;
  diagError.value = '';
  try {
    const r = await host.channel.diag();
    diagSteps.value = r.steps;
  } catch (e) {
    diagError.value = (e as Error).message;
  } finally {
    diagLoading.value = false;
  }
}

async function handleExportBundle(): Promise<void> {
  try {
    const bundle = await host.storage.exportBundle(host.platform.capabilities.host);
    const filename = `bilifan-data-${new Date().toISOString().slice(0, 10)}.json`;
    const res = await host.platform.saveFile(filename, JSON.stringify(bundle), 'application/json');
    if (!res.canceled) notify(`已导出 ${bundle.ups.length} 个 UP 的数据包`, 'ok');
  } catch (e) {
    notify(`导出失败：${(e as Error).message}`, 'err');
  }
}

async function handleImportBundle(): Promise<void> {
  if (anyTaskBusy.value) {
    notify('后台任务正在运行，请先停止后再导入数据包', 'warn');
    return;
  }
  try {
    const picked = await host.platform.openJsonFile();
    if (picked.canceled || !picked.text) return;
    const raw = JSON.parse(picked.text);
    const valid = validateBundle(raw);
    if (!valid.ok) {
      notify(valid.error, 'err');
      return;
    }
    const stats = await host.storage.importBundle(raw, 'merge');
    await crawler.refreshLocal();
    await classifier.loadSaved();
    await writeback.refreshUndoCount();
    if (classifier.parsedCategories.value.length && crawler.stats.value.ups > 0) {
      await classifier.runClassify();
    }
    notify(`导入完成：新增 ${stats.addedUps} 个 UP、更新 ${stats.updatedUps} 个`, 'ok');
  } catch (e) {
    notify(`导入失败：${(e as Error).message}`, 'err');
  }
}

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
  step.value = 1;
  await writeback.refreshUndoCount();
  notify('本地缓存已清空', 'ok');
}

async function handleRunClassify(): Promise<void> {
  const ok = await classifier.runClassify();
  if (ok) step.value = 4;
}

watch(
  () => classifier.goneMode.value,
  () => {
    if (classifier.results.value.length) classifier.applyManualOverrides();
  }
);

onMounted(async () => {
  await Promise.all([crawler.refreshLocal(), classifier.loadSaved()]);
  crawler.checkChannel();
  if (host.platform.detectLegacyStore) {
    host.platform
      .detectLegacyStore()
      .then((info) => {
        legacyInfo.value = info?.found ? info : null;
      })
      .catch(() => {});
  }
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
        :plan-summary="crawler.planPreview.value.stats.summary"
        :running="crawler.running.value"
        :syncing="crawler.syncing.value"
        :tids-running="crawler.tidsRunning.value"
        :other-busy="inspect.running.value || inspect.fansRunning.value || inspect.searchingRemote.value || Boolean(writeback.busy.value)"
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
        :counts="inspect.counts.value"
        :running="inspect.running.value"
        :fans-running="inspect.fansRunning.value"
        :searching-remote="inspect.searchingRemote.value"
        :other-busy="crawler.running.value || crawler.syncing.value || crawler.tidsRunning.value || Boolean(writeback.busy.value)"
        :channel-ok="crawler.channelOk.value"
        :active-mid="inspect.activeMid.value"
        :progress="inspect.progress"
        :estimated-requests="inspect.estimateRequests(inspect.filteredUps.value)"
        :followings-truncated="crawler.followingsTruncated.value"
        :followings-warning="crawler.followingsWarning.value"
        @update:filter="(v) => (inspect.filter.value = v)"
        @update:search-query="(v) => (inspect.searchQuery.value = v)"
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
        v-model:selected-groups="classifier.selectedGroups.value"
        v-model:keep-base="classifier.keepBase.value"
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
        :notify="notify"
        @change-category="(mid, cat) => classifier.setManualCategory(mid, cat)"
        @open-space="(mid) => host.platform.openExternal(`https://space.bilibili.com/${mid}`)"
        @open-video="(bvid) => host.platform.openExternal(`https://www.bilibili.com/video/${bvid}`)"
        @export-json="classifier.exportResultsJson()"
        @export-csv="classifier.exportResultsCsv()"
        @open-writeback="writeback.openDrawer(classifier.groups.value, classifier.results.value, crawler.ups.value)"
      />
    </main>

    <WritebackDrawer
      :open="writeback.open.value"
      :loading="writeback.loading.value"
      :busy="writeback.busy.value"
      v-model:confirmed="writeback.confirmed.value"
      :existing-groups="writeback.existingGroups.value"
      :plan="writeback.plan.value"
      :active-special-count="writeback.activeSpecialCount.value"
      :undo-count="writeback.undoCount.value"
      :undo-special="writeback.undoSpecial.value"
      :log-lines="writeback.logLines.value"
      @close="writeback.open.value = false"
      @change-target="(cat, val) => writeback.updateRowTarget(cat, val)"
      @run-writeback="writeback.executeWriteback(crawler.ups.value)"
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

    <div v-if="toast.visible" class="bf-toast" :class="`is-${toast.level}`" role="status">
      {{ toast.message }}
    </div>
  </div>
</template>
