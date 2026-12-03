<script setup lang="ts">
import { ref, watch } from 'vue';
import { MAX_NAME_LEN } from '@bilifan/core';
import type { CategoryDef } from '@bilifan/host-contract';

const props = defineProps<{
  categories: CategoryDef[];
}>();

const emit = defineEmits<{
  deleteCategory: [name: string];
  clearCategories: [alsoClearManual: boolean];
  mergeCategories: [sourceNames: string[], targetName: string];
}>();

const mergeMode = ref(false);
const selectedForMerge = ref<string[]>([]);
const mergeTargetName = ref('');
const mergeNameEdited = ref(false);

const clearConfirmOpen = ref(false);
const alsoClearManual = ref(false);

watch(
  () => props.categories,
  (list) => {
    const valid = new Set(list.map((c) => c.name));
    selectedForMerge.value = selectedForMerge.value.filter((n) => valid.has(n));
    if (list.length < 2) mergeMode.value = false;
    if (!list.length) clearConfirmOpen.value = false;
  },
  { deep: true }
);

function enterMergeMode(): void {
  clearConfirmOpen.value = false;
  mergeMode.value = true;
  selectedForMerge.value = [];
  mergeTargetName.value = '';
  mergeNameEdited.value = false;
}

function exitMergeMode(): void {
  mergeMode.value = false;
  selectedForMerge.value = [];
  mergeTargetName.value = '';
  mergeNameEdited.value = false;
}

function toggleMergePick(name: string): void {
  const exists = selectedForMerge.value.includes(name);
  const next = exists
    ? selectedForMerge.value.filter((n) => n !== name)
    : [...selectedForMerge.value, name];
  selectedForMerge.value = next;
  if (!mergeNameEdited.value || !mergeTargetName.value.trim()) {
    mergeTargetName.value = next[0] ?? '';
  }
}

function confirmMerge(): void {
  const target = mergeTargetName.value.trim();
  if (selectedForMerge.value.length < 2 || !target || target.length > MAX_NAME_LEN) return;
  emit('mergeCategories', [...selectedForMerge.value], target);
  exitMergeMode();
}

function openClearConfirm(): void {
  mergeMode.value = false;
  alsoClearManual.value = false;
  clearConfirmOpen.value = true;
}

function confirmClear(): void {
  emit('clearCategories', alsoClearManual.value);
  clearConfirmOpen.value = false;
  alsoClearManual.value = false;
}
</script>

<template>
  <div v-if="categories.length" class="bf-cat-manager">
    <div class="bf-actions-between bf-cat-manager-head">
      <span class="bf-muted">分类预览（共 {{ categories.length }} 个）</span>
      <div class="bf-actions-inline">
        <button
          v-if="categories.length >= 2 && !mergeMode"
          type="button"
          class="bf-btn bf-btn-xs"
          @click="enterMergeMode"
        >
          合并同类分类
        </button>
        <button
          v-if="!mergeMode"
          type="button"
          class="bf-btn bf-btn-ghost bf-btn-xs"
          @click="openClearConfirm"
        >
          清空全部分类
        </button>
      </div>
    </div>

    <div v-if="!mergeMode" class="bf-cat-preview">
      <span
        v-for="cat in categories"
        :key="cat.name"
        class="bf-cat-chip"
        :class="{ 'is-invalid': cat.name.length > MAX_NAME_LEN }"
      >
        <strong>{{ cat.name }}</strong>
        <small>{{ cat.keywords.length }} 词</small>
        <button
          type="button"
          class="bf-chip-del"
          :aria-label="`删除分类 ${cat.name}`"
          title="删除此分类"
          @click="emit('deleteCategory', cat.name)"
        >
          ×
        </button>
      </span>
    </div>

    <div v-else class="bf-merge-bar" role="region" aria-label="合并已有分类">
      <div class="bf-chip-wall">
        <button
          v-for="cat in categories"
          :key="cat.name"
          type="button"
          class="bf-select-chip"
          :class="{ 'is-on': selectedForMerge.includes(cat.name) }"
          :aria-pressed="selectedForMerge.includes(cat.name)"
          @click="toggleMergePick(cat.name)"
        >
          <span>{{ cat.name }}</span>
          <small class="bf-num">{{ cat.keywords.length }} 词</small>
        </button>
      </div>
      <div class="bf-actions-wrap bf-merge-actions">
        <span class="bf-muted">已选 {{ selectedForMerge.length }} 个（至少选 2 个）</span>
        <label class="bf-inline-field">
          <span>保留主分类名</span>
          <input
            v-model="mergeTargetName"
            type="text"
            class="bf-input-sm"
            :maxlength="32"
            aria-label="保留的主分类名"
            placeholder="输入或从下方选择"
            @input="mergeNameEdited = true"
          />
        </label>
        <select
          v-if="selectedForMerge.length"
          aria-label="选择保留的已有分类名"
          :value="selectedForMerge.includes(mergeTargetName) ? mergeTargetName : ''"
          @change="mergeTargetName = ($event.target as HTMLSelectElement).value; mergeNameEdited = true"
        >
          <option value="">快速选用已勾选名…</option>
          <option v-for="n in selectedForMerge" :key="n" :value="n">{{ n }}</option>
        </select>
        <button
          type="button"
          class="bf-btn bf-btn-primary bf-btn-xs"
          :disabled="selectedForMerge.length < 2 || !mergeTargetName.trim() || mergeTargetName.trim().length > MAX_NAME_LEN"
          @click="confirmMerge"
        >
          确认合并
        </button>
        <button type="button" class="bf-btn bf-btn-ghost bf-btn-xs" @click="exitMergeMode">取消</button>
      </div>
      <p v-if="mergeTargetName.trim().length > MAX_NAME_LEN" class="bf-warn-text">
        主分类名不能超过 {{ MAX_NAME_LEN }} 字（当前 {{ mergeTargetName.trim().length }} 字）。
      </p>
    </div>

    <div v-if="clearConfirmOpen" class="bf-notice-bar bf-clear-confirm" role="alertdialog" aria-label="清空分类确认">
      <div class="bf-clear-confirm-body">
        <strong>确认清空当前全部分类标准吗？</strong>
        <label class="bf-check">
          <input v-model="alsoClearManual" type="checkbox" />
          同时清空本地手动修改过的分类归属与当前分类结果
        </label>
      </div>
      <div class="bf-actions-inline">
        <button type="button" class="bf-btn bf-btn-danger bf-btn-xs" @click="confirmClear">确认清空</button>
        <button type="button" class="bf-btn bf-btn-ghost bf-btn-xs" @click="clearConfirmOpen = false">取消</button>
      </div>
    </div>
  </div>
</template>
