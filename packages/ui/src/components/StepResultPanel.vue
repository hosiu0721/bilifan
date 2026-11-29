<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { CategoryDef, ClassifyGroup, ClassifyResult, UpSummary } from '@bilifan/host-contract';
import UpCardList from './UpCardList.vue';
import SemanticAssistBox from './SemanticAssistBox.vue';
import WebAiJsonBox from './WebAiJsonBox.vue';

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
  exportJson: [];
  exportCsv: [];
  openWriteback: [];
}>();

const activeGroup = ref('__all__');

// V2-5④：分组变化时若当前激活分组已消失，自动回退全部视图
watch(
  () => props.groups,
  (next) => {
    if (activeGroup.value !== '__all__' && !next.some((g) => g.name === activeGroup.value)) {
      activeGroup.value = '__all__';
    }
  }
);
const search = ref('');
const sortBy = ref<'conf' | 'fans' | 'latest' | 'name'>('conf');
const desc = ref(true);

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
        <button
          v-for="g in groups"
          :key="g.name"
          type="button"
          class="bf-gnav-item"
          :class="{ 'is-active': activeGroup === g.name }"
          @click="activeGroup = g.name"
        >
          <span>{{ g.name }}</span>
          <span class="bf-num">{{ g.items.length }}</span>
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
          <button type="button" class="bf-btn bf-btn-ghost" @click="emit('exportJson')">导出 JSON</button>
          <button type="button" class="bf-btn bf-btn-ghost" @click="emit('exportCsv')">导出 CSV</button>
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
