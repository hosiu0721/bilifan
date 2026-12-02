<script setup lang="ts">
import { computed } from 'vue';
import type { FetchMode } from '@bilifan/host-contract';

const props = defineProps<{
  mode: FetchMode;
  speed: 'safe' | 'normal' | 'fast';
  plannedCount: number;
  compact?: boolean;
  selectable?: boolean;
  disabled?: boolean;
}>();

const emit = defineEmits<{
  selectMode: [mode: FetchMode];
}>();

const MODE_SPECS: ReadonlyArray<{
  id: FetchMode;
  title: string;
  lists: string;
  tags: string;
  fit: string;
  reqPerUp: number;
}> = [
  { id: 'lite', title: '省流', lists: '1 次列表', tags: '2 个视频标签', fit: '快速试抓 / 大批量初筛', reqPerUp: 4 },
  { id: 'standard', title: '标准', lists: '2 次列表（最新+热门）', tags: '5 个视频标签', fit: '日常主力（推荐平衡）', reqPerUp: 8 },
  { id: 'full', title: '完整', lists: '2 次列表（最新+热门）', tags: '10 个视频标签', fit: '深挖混投 / 低频精细分类', reqPerUp: 13 },
];

const SEC_RANGE_PER_UP: Record<'safe' | 'normal' | 'fast', Record<FetchMode, [number, number]>> = {
  safe: { lite: [2.0, 3.2], standard: [3.2, 4.8], full: [4.0, 6.2] },
  normal: { lite: [0.8, 1.4], standard: [1.3, 2.2], full: [1.8, 3.0] },
  fast: { lite: [0.45, 0.85], standard: [0.75, 1.35], full: [1.05, 1.85] },
};

function fmtSecRange(minSec: number, maxSec: number): string {
  if (maxSec <= 0) return '0 秒';
  if (maxSec < 60) return `${Math.max(1, Math.round(minSec))}–${Math.max(1, Math.round(maxSec))} 秒`;
  const m1 = Math.max(1, Math.floor(minSec / 60));
  const m2 = Math.max(m1, Math.ceil(maxSec / 60));
  return m1 === m2 ? `约 ${m1} 分钟` : `约 ${m1}–${m2} 分钟`;
}

const activeSpec = computed(() => MODE_SPECS.find((s) => s.id === props.mode) ?? MODE_SPECS[1]!);

const estimate = computed(() => {
  const count = Math.max(0, Number(props.plannedCount) || 0);
  const reqs = count * activeSpec.value.reqPerUp;
  const [sMin, sMax] = SEC_RANGE_PER_UP[props.speed][props.mode];
  const restSec = count > 30 ? Math.floor((count - 1) / 25) * 3.5 : 0;
  return {
    count,
    reqs,
    duration: fmtSecRange(count * sMin + restSec, count * sMax + restSec),
  };
});
</script>

<template>
  <div class="bf-mode-explain" :class="{ 'is-compact': compact }">
    <div class="bf-mode-explain-head">
      <strong>抓取强度说明（免请求静态补全分区 · 双队列并发加速）</strong>
      <span class="bf-muted bf-num">
        当前预计：{{ estimate.count }} 位 UP · 约 {{ estimate.reqs }} 次请求 · 耗时 {{ estimate.duration }}
      </span>
    </div>
    <div
      v-if="!compact && selectable"
      class="bf-mode-grid"
      role="radiogroup"
      aria-label="抓取强度选择"
    >
      <button
        v-for="spec in MODE_SPECS"
        :key="spec.id"
        type="button"
        role="radio"
        :aria-checked="spec.id === mode"
        :disabled="disabled"
        class="bf-mode-item is-selectable"
        :class="{ 'is-active': spec.id === mode }"
        @click="emit('selectMode', spec.id)"
      >
        <div class="bf-mode-title">
          <strong>{{ spec.title }}</strong>
          <span class="bf-badge bf-num">{{ spec.lists }} · {{ spec.tags }}</span>
        </div>
        <span class="bf-muted">{{ spec.fit }}</span>
      </button>
    </div>
    <div v-else-if="!compact" class="bf-mode-grid">
      <div
        v-for="spec in MODE_SPECS"
        :key="spec.id"
        class="bf-mode-item"
        :class="{ 'is-active': spec.id === mode }"
      >
        <div class="bf-mode-title">
          <strong>{{ spec.title }}</strong>
          <span class="bf-badge bf-num">{{ spec.lists }} · {{ spec.tags }}</span>
        </div>
        <span class="bf-muted">{{ spec.fit }}</span>
      </div>
    </div>
  </div>
</template>
