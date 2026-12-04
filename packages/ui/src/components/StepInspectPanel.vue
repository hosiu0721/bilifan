<script setup lang="ts">
import { computed, inject, ref, watch } from 'vue';
import type { UpSummary, VideoItem } from '@bilifan/host-contract';
import { isSpecialUp } from '@bilifan/core';
import { formatCountWan, HOST_KEY } from '../context/host.js';
import type { CrawlConfig } from '../composables/useCrawler.js';
import type { InspectFilter } from '../composables/useInspectActions.js';
import { useExpandedVideos } from '../composables/useExpandedVideos.js';
import ModeExplainCard from './ModeExplainCard.vue';
import UpIdentity from './UpIdentity.vue';
import UpVideoTable from './UpVideoTable.vue';

const props = defineProps<{
  config: CrawlConfig;
  ups: UpSummary[];
  filteredUps: UpSummary[];
  filter: InspectFilter;
  searchQuery: string;
  selectedMids?: Set<number>;
  counts: {
    all: number;
    videos: number;
    noUpload: number;
    fail: number;
    pending: number;
    noFans: number;
    special: number;
  };
  running: boolean;
  fansRunning: boolean;
  searchingRemote: boolean;
  otherBusy: boolean;
  channelOk: boolean;
  activeMid: number | null;
  progress: { done: number; total: number; ok: number; fail: number; phase: string };
  estimatedRequests: number;
  followingsTruncated?: boolean;
  followingsWarning?: string;
  loadVideos?: (mid: number) => Promise<VideoItem[]>;
}>();

const emit = defineEmits<{
  'update:filter': [v: InspectFilter];
  'update:searchQuery': [v: string];
  toggleSelect: [mid: number];
  selectFiltered: [];
  clearSelected: [];
  classifySelected: [];
  refetchOne: [up: UpSummary];
  refetchFiltered: [];
  fillMissingFans: [];
  searchRemote: [];
  stop: [];
  nextStep: [];
  openSpace: [mid: number];
  openVideo: [bvid: string];
}>();

const host = inject(HOST_KEY, null);
const PAGE_SIZE = 40;
const page = ref(1);
const { expanded, loadingMids, videosMap, toggle: toggleExpand } = useExpandedVideos({
  ups: () => props.ups,
  load: (id) => (props.loadVideos ?? ((mid: number) => host?.storage.getVideos(mid) ?? Promise.resolve([])))(id),
  alwaysFetchOnExpand: true,
});

const anyBusy = computed(() => props.running || props.fansRunning || props.searchingRemote || props.otherBusy);
const selfRunning = computed(() => props.running || props.fansRunning);
const pickedSet = computed(() => props.selectedMids ?? new Set<number>());

const totalPages = computed(() => Math.max(1, Math.ceil(props.filteredUps.length / PAGE_SIZE)));
const visibleUps = computed(() => {
  const start = (page.value - 1) * PAGE_SIZE;
  return props.filteredUps.slice(start, start + PAGE_SIZE);
});

watch(
  () => [props.filter, props.searchQuery, props.filteredUps.length],
  () => {
    if (page.value > totalPages.value) page.value = 1;
  }
);

const pct = computed(() => {
  if (!props.progress.total) return 0;
  return Math.min(100, Math.round((props.progress.done / props.progress.total) * 100));
});

const allFilterTabs = computed<Array<{ id: InspectFilter; label: string; count: number }>>(() => [
  { id: 'all', label: '全部', count: props.counts.all },
  { id: 'videos', label: '已有视频', count: props.counts.videos },
  { id: 'no-upload', label: '确认无投稿', count: props.counts.noUpload },
  { id: 'fail', label: '抓取失败', count: props.counts.fail },
  { id: 'pending', label: '从未抓过', count: props.counts.pending },
  { id: 'no-fans', label: '缺粉丝数', count: props.counts.noFans },
  { id: 'special', label: '特别关注', count: props.counts.special },
]);

const filterTabs = computed(() =>
  allFilterTabs.value.filter((t) => t.id === 'all' || t.count > 0)
);

watch(
  () =>
    [
      props.filter,
      props.counts.videos,
      props.counts.noUpload,
      props.counts.fail,
      props.counts.pending,
      props.counts.noFans,
      props.counts.special,
    ] as const,
  ([cur]) => {
    if (cur === 'all') return;
    const active = allFilterTabs.value.find((t) => t.id === cur);
    if (!active || active.count <= 0) {
      page.value = 1;
      emit('update:filter', 'all');
    }
  },
  { immediate: true }
);

function statusLabel(u: UpSummary): { text: string; cls: string } {
  if (u.videoCount > 0) return { text: `已有 ${u.videoCount} 视频`, cls: 'is-ok' };
  if (u.emptyKind === 'no-upload') return { text: '确认无投稿', cls: '' };
  if (u.status === 'fail') return { text: '抓取失败', cls: 'is-err' };
  return { text: '从未抓过', cls: 'is-warn' };
}
</script>

<template>
  <section class="bf-panel">
    <div v-if="followingsTruncated && followingsWarning" class="bf-notice-bar bf-trunc-warn" role="alert">
      <span>⚠️ {{ followingsWarning }}</span>
    </div>

    <div class="bf-card">
      <div class="bf-card-head">
        <div>
          <h2>数据检查与按需补抓</h2>
          <span class="bf-muted">在进入分类前核验抓取覆盖度、补全缺失粉丝数或针对性重抓失败项</span>
        </div>
        <button type="button" class="bf-btn bf-btn-primary" @click="emit('nextStep')">下一步：分类标准</button>
      </div>

      <div class="bf-filter-pills" role="tablist" aria-label="数据状态筛选">
        <button
          v-for="tab in filterTabs"
          :key="tab.id"
          type="button"
          class="bf-select-chip"
          :class="{ 'is-on': filter === tab.id }"
          @click="emit('update:filter', tab.id); page = 1"
        >
          <span>{{ tab.label }}</span>
          <small class="bf-num">{{ tab.count }}</small>
        </button>
      </div>

      <div class="bf-inspect-controls">
        <div class="bf-inspect-search-row">
          <input
            :value="searchQuery"
            class="bf-search"
            placeholder="搜索 UP 名称、分区、简介或错误原因…"
            @input="emit('update:searchQuery', ($event.target as HTMLInputElement).value); page = 1"
          />
          <button
            type="button"
            class="bf-btn"
            :disabled="anyBusy || !searchQuery.trim() || !channelOk"
            title="从当前已登录 B 站账号关注中按关键词补搜并合入本地"
            @click="emit('searchRemote')"
          >
            {{ searchingRemote ? '搜索中…' : '从 B 站关注中搜索补充' }}
          </button>
        </div>

        <div class="bf-inspect-rate-row">
          <label class="bf-inline-field">
            <span>抓取强度</span>
            <select v-model="config.mode" :disabled="anyBusy">
              <option value="lite">省流（约 4 请求/UP）</option>
              <option value="standard">标准（约 8 请求/UP）</option>
              <option value="full">完整（约 13 请求/UP）</option>
            </select>
          </label>

          <label class="bf-inline-field">
            <span>请求速度</span>
            <select v-model="config.speed" :disabled="anyBusy">
              <option value="safe">保守（1.2s）</option>
              <option value="normal">标准（0.3s）</option>
              <option value="fast">较快</option>
            </select>
          </label>

          <button
            type="button"
            class="bf-btn"
            :disabled="anyBusy || filteredUps.length === 0"
            @click="emit('refetchFiltered')"
          >
            重抓当前筛选（{{ filteredUps.length }} · 约 {{ estimatedRequests }} 请求）
          </button>

          <button
            v-if="counts.noFans > 0 || fansRunning"
            type="button"
            class="bf-btn"
            :disabled="anyBusy || counts.noFans === 0"
            @click="emit('fillMissingFans')"
          >
            一键补缺失粉丝数（{{ counts.noFans }}）
          </button>

          <button v-if="selfRunning" type="button" class="bf-btn bf-btn-danger" @click="emit('stop')">停止</button>
        </div>

        <ModeExplainCard :mode="config.mode" :speed="config.speed" :planned-count="filteredUps.length" compact />

        <div class="bf-inspect-sel-bar">
          <div class="bf-actions-inline">
            <button type="button" class="bf-btn bf-btn-xs" :disabled="filteredUps.length === 0" @click="emit('selectFiltered')">
              全选当前筛选
            </button>
            <button type="button" class="bf-btn bf-btn-ghost bf-btn-xs" :disabled="pickedSet.size === 0" @click="emit('clearSelected')">
              清空勾选
            </button>
            <span class="bf-muted bf-num">已选 {{ pickedSet.size }} 人</span>
          </div>
          <button
            type="button"
            class="bf-btn bf-btn-xs bf-btn-primary"
            :disabled="pickedSet.size === 0"
            @click="emit('classifySelected')"
          >
            仅对所选 {{ pickedSet.size }} 人去分类 →
          </button>
        </div>
      </div>

      <div v-if="selfRunning || progress.total > 0" class="bf-inspect-progress">
        <div class="bf-progress-track"><div class="bf-progress-bar" :style="{ width: `${pct}%` }"></div></div>
        <span class="bf-muted bf-num">
          {{ pct }}% · {{ progress.phase }}（成功 {{ progress.ok }} / 失败 {{ progress.fail }}）
        </span>
      </div>
    </div>

    <div v-if="!visibleUps.length" class="bf-empty">当前筛选条件下没有匹配的 UP 主。</div>

    <div v-else class="bf-inspect-list">
      <div v-for="up in visibleUps" :key="up.mid" class="bf-inspect-row" :data-mid="up.mid">
        <div class="bf-inspect-row-main">
          <div class="bf-inspect-id-wrap">
            <input
              type="checkbox"
              class="bf-row-check"
              :checked="pickedSet.has(up.mid)"
              :aria-label="`选择 ${up.uname}`"
              @change="emit('toggleSelect', up.mid)"
            />
            <UpIdentity
              :mid="up.mid"
              :uname="up.uname"
              :face="up.face"
              :special="isSpecialUp(up)"
              size="sm"
              @open-space="emit('openSpace', $event)"
            />
          </div>

          <div class="bf-inspect-row-stats">
            <span class="bf-badge" :class="statusLabel(up).cls">{{ statusLabel(up).text }}</span>
            <span class="bf-muted bf-num">粉丝 {{ formatCountWan(up.fans) }}</span>
            <span v-for="t in (up.tids ?? []).slice(0, 3)" :key="t.tid || t.name" class="bf-tag">
              {{ t.name }}
            </span>
            <span v-if="up.status === 'fail' && up.error" class="bf-err-inline">
              {{ up.errorCode != null ? `[${up.errorCode}] ` : '' }}{{ up.error }}
            </span>
          </div>

          <div class="bf-actions-inline bf-inspect-row-ops">
            <button
              type="button"
              class="bf-btn bf-btn-ghost bf-btn-xs"
              :disabled="anyBusy"
              @click="emit('refetchOne', up)"
            >
              {{ activeMid === up.mid && running ? '重抓中…' : '重抓' }}
            </button>
            <button
              type="button"
              class="bf-btn bf-btn-ghost bf-btn-xs"
              :aria-expanded="expanded.has(up.mid)"
              @click="toggleExpand(up.mid)"
            >
              {{ expanded.has(up.mid) ? '收起 ▴' : '明细 ▾' }}
            </button>
          </div>
        </div>

        <div v-if="expanded.has(up.mid)" class="bf-inspect-row-detail">
          <UpVideoTable
            :videos="videosMap[up.mid] ?? []"
            :tids="up.tids"
            :loading="loadingMids.has(up.mid)"
            :error="up.error"
            :error-code="up.errorCode"
            @open-video="emit('openVideo', $event)"
          />
        </div>
      </div>
    </div>

    <div v-if="totalPages > 1" class="bf-pager">
      <button type="button" class="bf-btn bf-btn-ghost" :disabled="page <= 1" @click="page -= 1">上一页</button>
      <span class="bf-muted bf-num">第 {{ page }} / {{ totalPages }} 页（共 {{ filteredUps.length }} 个）</span>
      <button type="button" class="bf-btn bf-btn-ghost" :disabled="page >= totalPages" @click="page += 1">下一页</button>
    </div>
  </section>
</template>
