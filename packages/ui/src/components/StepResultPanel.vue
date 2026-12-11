<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { CategoryDef, ClassifyGroup, ClassifyResult, UpSummary } from '@bilifan/host-contract';
import UpCardList from './UpCardList.vue';
import SemanticAssistBox from './SemanticAssistBox.vue';
import WebAiJsonBox from './WebAiJsonBox.vue';
import { readUiPreferences, updateUiPreferences, type ResultSortBy } from '../composables/uiPreferences.js';

const props = defineProps<{
  results: ClassifyResult[];
  groups: ClassifyGroup[];
  categories: CategoryDef[];
  ups?: UpSummary[];
  selectedMids?: Set<number>;
  excludedMids?: Set<number>;
  otherBusy?: boolean;
  goneMode: 'group' | 'last';
  notify: (msg: string, level?: 'info' | 'ok' | 'warn' | 'err') => void;
}>();

const emit = defineEmits<{
  'update:goneMode': [v: 'group' | 'last'];
  changeCategory: [mid: number, category: string];
  applyCategoryBatch: [entries: Array<{ mid: number; category: string }>];
  toggleWriteback: [mid: number];
  batchWriteback: [mids: number[], include: boolean];
  openSpace: [mid: number];
  openVideo: [bvid: string];
  exportJson: [items?: ClassifyResult[]];
  exportCsv: [items?: ClassifyResult[]];
  openWriteback: [];
}>();

const exportMenuOpen = ref(false);
const exportRange = ref<'all' | 'filtered'>('all');

function triggerExport(kind: 'csv' | 'json'): void {
  const custom = exportRange.value === 'filtered' ? filtered.value : undefined;
  if (kind === 'csv') emit('exportCsv', custom);
  else emit('exportJson', custom);
  exportMenuOpen.value = false;
}

const activeGroup = ref('__all__');

const groupMap = computed(() => new Map(props.groups.map((g) => [g.name, g.items])));

const targetNavGroups = computed(() =>
  props.categories.map((c) => {
    const items = groupMap.value.get(c.name) ?? [];
    return { name: c.name, count: items.length };
  })
);

const systemNavGroups = computed(() => {
  const out: Array<{ name: string; count: number }> = [
    { name: '未分类', count: (groupMap.value.get('未分类') ?? []).length },
  ];
  for (const sys of ['未抓到视频', '已注销']) {
    const cnt = (groupMap.value.get(sys) ?? []).length;
    if (cnt > 0 || activeGroup.value === sys) out.push({ name: sys, count: cnt });
  }
  return out;
});

// D26：仅当激活分组既不在目标分类、也不在常驻系统桶或当前结果分组中时才回退全部（允许切入 0 人目标组）
watch(
  () => [props.groups, props.categories] as const,
  ([nextGroups, nextCats]) => {
    const cur = activeGroup.value;
    if (cur === '__all__' || cur === '未分类') return;
    if (nextCats.some((c) => c.name === cur)) return;
    if (nextGroups.some((g) => g.name === cur)) return;
    activeGroup.value = '__all__';
  }
);
const initialPrefs = readUiPreferences();
const search = ref('');
const sortBy = ref<ResultSortBy>(initialPrefs.sortBy);
const desc = ref(initialPrefs.desc);

watch([sortBy, desc], ([nextSortBy, nextDesc]) => {
  updateUiPreferences({ sortBy: nextSortBy, desc: nextDesc });
});

const filtered = computed(() => {
  const base =
    activeGroup.value === '__all__'
      ? props.results
      : props.groups.find((g) => g.name === activeGroup.value)?.items ?? [];
  const kw = search.value.trim().toLowerCase();
  const list = kw
    ? base.filter(
        (r) =>
          r.uname.toLowerCase().includes(kw) ||
          String(r.mid).includes(kw) ||
          (r.scores[0]?.matchedTags ?? []).some((t) => t.toLowerCase().includes(kw))
      )
    : [...base];

  const dir = desc.value ? -1 : 1;
  list.sort((a, b) => {
    if (props.goneMode === 'last' && Boolean(a.gone) !== Boolean(b.gone)) {
      return a.gone ? 1 : -1;
    }
    if (sortBy.value === 'name') return a.uname.localeCompare(b.uname, 'zh') * -dir;
    if (sortBy.value === 'fans') return ((a.fans ?? -1) - (b.fans ?? -1)) * dir;
    if (sortBy.value === 'latest') return ((a.latestAt ?? 0) - (b.latestAt ?? 0)) * dir;
    return ((a.scores[0]?.conf ?? 0) - (b.scores[0]?.conf ?? 0)) * dir;
  });
  return list;
});
</script>

<template>
  <section class="bf-panel">
    <div class="bf-result-layout">
      <aside class="bf-group-nav" aria-label="分类分组导航">
        <button
          type="button"
          class="bf-gnav-item"
          :class="{ 'is-active': activeGroup === '__all__' }"
          @click="activeGroup = '__all__'"
        >
          <span>全部</span>
          <span class="bf-num">{{ results.length }}</span>
        </button>

        <div class="bf-gnav-heading">目标分组</div>
        <button
          v-for="g in targetNavGroups"
          :key="g.name"
          type="button"
          class="bf-gnav-item"
          :class="{ 'is-active': activeGroup === g.name, 'is-empty': g.count === 0 }"
          @click="activeGroup = g.name"
        >
          <span>{{ g.name }}</span>
          <span class="bf-num">{{ g.count }}</span>
        </button>

        <div class="bf-gnav-divider" role="separator"></div>
        <div class="bf-gnav-heading">待处理 / 不建组</div>
        <button
          v-for="s in systemNavGroups"
          :key="s.name"
          type="button"
          class="bf-gnav-item is-system"
          :class="{ 'is-active': activeGroup === s.name, 'is-empty': s.count === 0 }"
          @click="activeGroup = s.name"
        >
          <span>{{ s.name }}</span>
          <span class="bf-num">{{ s.count }}</span>
        </button>
      </aside>

      <div class="bf-result-main">
        <div class="bf-toolbar">
          <input v-model="search" class="bf-search" placeholder="搜索 UP 名 / 命中标签" />
          <select v-model="sortBy" aria-label="排序方式">
            <option value="conf">按置信度</option>
            <option value="fans">按粉丝数</option>
            <option value="latest">按最新投稿</option>
            <option value="name">按名称</option>
          </select>
          <button type="button" class="bf-btn bf-btn-ghost" @click="desc = !desc">
            {{ desc ? '倒序' : '正序' }}
          </button>
          <select
            :value="goneMode"
            aria-label="已注销账号显示方式"
            @change="emit('update:goneMode', ($event.target as HTMLSelectElement).value as 'group' | 'last')"
          >
            <option value="group">已注销单开一组</option>
            <option value="last">已注销排在最后</option>
          </select>
          <div class="bf-export-wrap">
            <button
              type="button"
              class="bf-btn bf-btn-ghost"
              :aria-expanded="exportMenuOpen"
              @click="exportMenuOpen = !exportMenuOpen"
            >
              导出结果 ▾
            </button>
            <div v-if="exportMenuOpen" class="bf-export-menu" role="menu" aria-label="导出结果选项">
              <div class="bf-export-range">
                <label class="bf-check">
                  <input v-model="exportRange" type="radio" name="bf-res-export-range" value="all" />
                  全部结果（{{ results.length }}）
                </label>
                <label class="bf-check">
                  <input v-model="exportRange" type="radio" name="bf-res-export-range" value="filtered" />
                  当前筛选或选中分组（{{ filtered.length }}）
                </label>
              </div>
              <div class="bf-actions-inline">
                <button
                  type="button"
                  class="bf-btn bf-btn-primary bf-btn-xs"
                  :disabled="(exportRange === 'filtered' ? filtered.length : results.length) === 0"
                  @click="triggerExport('csv')"
                >
                  导出 CSV 表格
                </button>
                <button
                  type="button"
                  class="bf-btn bf-btn-xs"
                  :disabled="(exportRange === 'filtered' ? filtered.length : results.length) === 0"
                  @click="triggerExport('json')"
                >
                  导出 JSON 结果
                </button>
              </div>
            </div>
          </div>
          <button
            type="button"
            class="bf-btn bf-btn-ghost"
            :disabled="filtered.length === 0"
            @click="emit('batchWriteback', filtered.map((r) => r.mid), true)"
          >
            当前筛选全选写回
          </button>
          <button
            type="button"
            class="bf-btn bf-btn-ghost"
            :disabled="filtered.length === 0"
            @click="emit('batchWriteback', filtered.map((r) => r.mid), false)"
          >
            当前筛选取消写回
          </button>
          <button type="button" class="bf-btn bf-btn-primary" :disabled="otherBusy" @click="emit('openWriteback')">写回 B 站分组</button>
        </div>

        <SemanticAssistBox
          :results="results"
          :categories="categories"
          :notify="notify"
          @change-category="(mid, cat) => emit('changeCategory', mid, cat)"
          @open-space="(mid) => emit('openSpace', mid)"
        />

        <WebAiJsonBox
          :results="results"
          :filtered="filtered"
          :categories="categories"
          :selected-mids="selectedMids"
          :disabled="otherBusy"
          :notify="notify"
          @apply-batch="(entries) => emit('applyCategoryBatch', entries)"
        />

        <UpCardList
          :items="filtered"
          :categories="categories"
          :ups="ups"
          :excluded-mids="excludedMids"
          @change-category="(mid, cat) => emit('changeCategory', mid, cat)"
          @toggle-writeback="(mid) => emit('toggleWriteback', mid)"
          @open-space="(mid) => emit('openSpace', mid)"
          @open-video="(bvid) => emit('openVideo', bvid)"
        />
      </div>
    </div>
  </section>
</template>
