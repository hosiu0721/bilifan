<script setup lang="ts">
import { ref, watch } from 'vue';
import { MAX_NAME_LEN } from '@bilifan/core';
import type { CategoryDef } from '@bilifan/host-contract';

const props = defineProps<{
  selectedGroups: string[];
  existingCategories: CategoryDef[];
}>();

const emit = defineEmits<{
  mergeCandidates: [targetName: string];
}>();

const targetName = ref('');
const userEdited = ref(false);

watch(
  () => props.selectedGroups,
  (list) => {
    if (list.length < 2) {
      userEdited.value = false;
      targetName.value = list[0] ?? '';
      return;
    }
    if (!userEdited.value || !targetName.value.trim()) {
      targetName.value = list[0] ?? '';
    }
  },
  { immediate: true, deep: true }
);

function onPickExisting(val: string): void {
  if (!val) return;
  targetName.value = val;
  userEdited.value = true;
}

function submitMerge(): void {
  const name = targetName.value.trim();
  if (!name || name.length > MAX_NAME_LEN) return;
  emit('mergeCandidates', name);
  userEdited.value = false;
}
</script>

<template>
  <div v-if="selectedGroups.length >= 2" class="bf-merge-bar" role="region" aria-label="候选标签同类合并">
    <div class="bf-merge-head">
      <span>已勾选 {{ selectedGroups.length }} 个候选标签（{{ selectedGroups.join('、') }}），可合并为同一分类：</span>
    </div>
    <div class="bf-actions-wrap">
      <label class="bf-inline-field">
        <span>主分类名</span>
        <input
          v-model="targetName"
          type="text"
          class="bf-input-sm"
          :maxlength="32"
          aria-label="合并后的主分类名"
          placeholder="输入主分类名"
          @input="userEdited = true"
        />
      </label>
      <label v-if="existingCategories.length" class="bf-inline-field">
        <span>或并入已有分类</span>
        <select
          aria-label="并入已有分类"
          :value="existingCategories.some((c) => c.name === targetName) ? targetName : ''"
          @change="onPickExisting(($event.target as HTMLSelectElement).value)"
        >
          <option value="">选择已有分类…</option>
          <option v-for="c in existingCategories" :key="c.name" :value="c.name">{{ c.name }}</option>
        </select>
      </label>
      <button
        type="button"
        class="bf-btn bf-btn-primary bf-btn-xs"
        :disabled="!targetName.trim() || targetName.trim().length > MAX_NAME_LEN"
        @click="submitMerge"
      >
        合并所选为同一分类
      </button>
    </div>
    <p v-if="targetName.trim().length > MAX_NAME_LEN" class="bf-warn-text">
      主分类名不能超过 {{ MAX_NAME_LEN }} 字（当前 {{ targetName.trim().length }} 字）。
    </p>
  </div>
</template>
