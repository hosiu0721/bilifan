<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { CategoryDef, ClassifyResult } from '@bilifan/host-contract';

const props = defineProps<{
  items: ClassifyResult[];
  categories: CategoryDef[];
}>();

const emit = defineEmits<{
  changeCategory: [mid: number, category: string];
  openSpace: [mid: number];
}>();

const PAGE_SIZE = 48;
const page = ref(1);

const totalPages = computed(() => Math.max(1, Math.ceil(props.items.length / PAGE_SIZE)));
const visibleItems = computed(() => {
  const start = (page.value - 1) * PAGE_SIZE;
  return props.items.slice(start, start + PAGE_SIZE);
});

watch(
  () => props.items.length,
  () => {
    if (page.value > totalPages.value) page.value = 1;
  }
);

function fmtFans(n: number | null | undefined): string {
  if (n == null) return '-';
  if (n >= 10000) return `${(n / 10000).toFixed(1)}万`;
  return String(n);
}
</script>

<template>
  <div>
    <div v-if="!visibleItems.length" class="bf-empty">当前筛选条件下没有匹配的 UP 主。</div>
    <div v-else class="bf-cards">
      <article v-for="item in visibleItems" :key="item.mid" class="bf-up-card" :data-mid="item.mid">
        <div class="bf-up-head">
          <div class="bf-up-title">
            <button type="button" class="bf-link-btn" @click="emit('openSpace', item.mid)">
              {{ item.uname || `UID ${item.mid}` }}
            </button>
            <span class="bf-muted bf-num">UID {{ item.mid }}</span>
          </div>
          <div class="bf-badges">
            <span class="bf-badge" :class="{ 'is-manual': item.manual }">{{ item.primary || '未分类' }}</span>
            <span v-if="item.manual" class="bf-badge is-warn">手动</span>
            <span v-if="item.scores[0]" class="bf-badge bf-num">{{ item.scores[0].conf.toFixed(2) }}</span>
          </div>
        </div>

        <p class="bf-up-reason">{{ item.reason }}</p>

        <div v-if="item.scores[0]?.matchedTags?.length" class="bf-hit-tags">
          <span v-for="tag in item.scores[0].matchedTags.slice(0, 5)" :key="tag" class="bf-tag">{{ tag }}</span>
        </div>

        <div class="bf-up-foot">
          <span class="bf-muted bf-num">视频 {{ item.videoCount ?? 0 }} · 粉丝 {{ fmtFans(item.fans) }}</span>
          <select
            class="bf-cat-select"
            :value="item.manual ? (item.primary ?? '') : '__auto__'"
            @change="emit('changeCategory', item.mid, ($event.target as HTMLSelectElement).value)"
          >
            <option value="__auto__">恢复算法归属</option>
            <option v-for="c in categories" :key="c.name" :value="c.name">{{ c.name }}</option>
            <option value="未分类">未分类</option>
          </select>
        </div>
      </article>
    </div>

    <div v-if="totalPages > 1" class="bf-pager">
      <button type="button" class="bf-btn bf-btn-ghost" :disabled="page <= 1" @click="page -= 1">上一页</button>
      <span class="bf-muted bf-num">第 {{ page }} / {{ totalPages }} 页（共 {{ items.length }} 个）</span>
      <button type="button" class="bf-btn bf-btn-ghost" :disabled="page >= totalPages" @click="page += 1">下一页</button>
    </div>
  </div>
</template>
