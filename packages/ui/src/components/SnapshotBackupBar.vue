<script setup lang="ts">
import { ref, watch } from 'vue';
import type { GroupSnapshot } from '@bilifan/host-contract';

const props = defineProps<{
  snapshots: GroupSnapshot[];
  busy: 'capture' | 'restore' | null;
  disabled?: boolean;
  restoreLogs: string[];
}>();

const emit = defineEmits<{
  exportBackup: [];
  restoreSelected: [snap: GroupSnapshot];
  importAndRestore: [];
}>();

const selectedIdx = ref(0);

watch(
  () => props.snapshots.length,
  (len) => {
    if (selectedIdx.value >= len) selectedIdx.value = 0;
  }
);

function fmtLabel(snap: GroupSnapshot): string {
  const dt = snap.createdAt.slice(0, 16).replace('T', ' ');
  const customCount = snap.groups.filter((g) => Number(g.tagid) > 0).length;
  return `${dt} · ${customCount} 组 / ${snap.members.length} 人`;
}

function handleRestoreClick(): void {
  const target = props.snapshots[selectedIdx.value];
  if (target) emit('restoreSelected', target);
}
</script>

<template>
  <div class="bf-snap-bar">
    <div class="bf-snap-head">
      <strong>线上分组安全备份</strong>
      <span class="bf-muted">执行写回前自动快照 · 复原绝不自动删组</span>
    </div>

    <div class="bf-actions-wrap">
      <button
        type="button"
        class="bf-btn bf-btn-xs"
        :disabled="disabled || !!busy"
        @click="emit('exportBackup')"
      >
        {{ busy === 'capture' ? '抓取快照中…' : '导出线上分组备份 (.json)' }}
      </button>

      <button
        type="button"
        class="bf-btn bf-btn-xs"
        :disabled="disabled || !!busy"
        @click="emit('importAndRestore')"
      >
        导入备份文件复原
      </button>
    </div>

    <div v-if="snapshots.length" class="bf-snap-history">
      <select v-model.number="selectedIdx" class="bf-snap-select" :disabled="disabled || !!busy" aria-label="本地历史快照">
        <option v-for="(snap, idx) in snapshots" :key="snap.createdAt + idx" :value="idx">
          {{ fmtLabel(snap) }}
        </option>
      </select>
      <button
        type="button"
        class="bf-btn bf-btn-xs"
        :disabled="disabled || !!busy"
        @click="handleRestoreClick"
      >
        {{ busy === 'restore' ? '复原中…' : '从历史快照复原' }}
      </button>
    </div>

    <div v-if="restoreLogs.length" class="bf-logbox bf-snap-log">
      <div v-for="(line, idx) in restoreLogs" :key="idx" class="bf-log-line">{{ line }}</div>
    </div>
  </div>
</template>
