<script setup lang="ts">
import { computed, nextTick, onUnmounted, ref, watch } from 'vue';
import { MAX_NAME_LEN } from '@bilifan/core';
import type { CategoryDef } from '@bilifan/host-contract';
import { getDisplayKeywords } from '../composables/categoryBoardOps.js';
import type { CategoryBoardController } from '../composables/useCategoryBoard.js';

const props = defineProps<{
  categories: CategoryDef[];
  board?: CategoryBoardController;
}>();

const emit = defineEmits<{
  deleteCategory: [name: string];
  clearCategories: [alsoClearManual: boolean];
  mergeCategories: [sourceNames: string[], targetName: string];
}>();

type DragState =
  | { kind: 'cat'; catName: string; startX: number; startY: number; x: number; y: number; active: boolean }
  | { kind: 'kw'; fromCat: string; keyword: string; startX: number; startY: number; x: number; y: number; active: boolean };

const dragging = ref<DragState | null>(null);
const dropTargetCat = ref('');
const dropTargetNew = ref(false);

const editingCat = ref('');
const renameInput = ref('');
const addingKwCat = ref('');
const addKwInput = ref('');

const mergeMode = ref(false);
const selectedForMerge = ref<string[]>([]);
const mergeTargetName = ref('');
const mergeNameEdited = ref(false);
const clearConfirmOpen = ref(false);
const alsoClearManual = ref(false);

const lastMergeInfo = computed(() => props.board?.lastMergeInfo.value ?? null);
const canUndo = computed(() => Boolean(props.board?.canUndo.value));

const ghostLabel = computed(() => {
  const d = dragging.value;
  if (!d || !d.active) return '';
  return d.kind === 'cat' ? `整类合并：${d.catName}` : `移动词：${d.keyword}`;
});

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

function startRename(name: string): void {
  editingCat.value = name;
  renameInput.value = name;
}

async function commitRename(oldName: string): Promise<void> {
  if (editingCat.value !== oldName) return;
  const next = renameInput.value.trim();
  editingCat.value = '';
  if (!next || next === oldName) return;
  await props.board?.renameCategory(oldName, next);
}

function openAddKw(catName: string): void {
  addingKwCat.value = addingKwCat.value === catName ? '' : catName;
  addKwInput.value = '';
}

async function commitAddKw(catName: string): Promise<void> {
  const raw = addKwInput.value.trim();
  if (!raw) return;
  const ok = await props.board?.addKeywords(catName, raw);
  if (ok) {
    addKwInput.value = '';
    addingKwCat.value = '';
  }
}

async function handleClickNewCard(): Promise<void> {
  if (dragging.value?.active) return;
  const created = await props.board?.createCategory();
  if (created) {
    await nextTick();
    startRename(created);
  }
}

function cleanupWindowDrag(): void {
  if (typeof window === 'undefined') return;
  window.removeEventListener('pointermove', onWindowPointerMove);
  window.removeEventListener('pointerup', onWindowPointerUp);
  window.removeEventListener('pointercancel', onWindowPointerCancel);
}

function hitTestDropTarget(x: number, y: number): void {
  const d = dragging.value;
  if (!d || typeof document === 'undefined' || typeof document.elementFromPoint !== 'function') {
    dropTargetCat.value = '';
    dropTargetNew.value = false;
    return;
  }
  const el = document.elementFromPoint(x, y) as HTMLElement | null;
  const catEl = el?.closest<HTMLElement>('[data-cat]');
  const hitCat = catEl?.dataset.cat ?? '';
  const srcCat = d.kind === 'cat' ? d.catName : d.fromCat;

  if (hitCat && hitCat !== srcCat) {
    dropTargetCat.value = hitCat;
    dropTargetNew.value = false;
    return;
  }
  if (d.kind === 'kw' && el?.closest('[data-new-card]')) {
    dropTargetCat.value = '';
    dropTargetNew.value = true;
    return;
  }
  dropTargetCat.value = '';
  dropTargetNew.value = false;
}

function onWindowPointerMove(ev: PointerEvent): void {
  const d = dragging.value;
  if (!d) return;
  const dist = Math.hypot(ev.clientX - d.startX, ev.clientY - d.startY);
  if (!d.active && dist < 5) return;
  dragging.value = { ...d, x: ev.clientX, y: ev.clientY, active: true };
  hitTestDropTarget(ev.clientX, ev.clientY);
}

async function onWindowPointerUp(): Promise<void> {
  cleanupWindowDrag();
  const d = dragging.value;
  const targetCat = dropTargetCat.value;
  const toNew = dropTargetNew.value;
  dragging.value = null;
  dropTargetCat.value = '';
  dropTargetNew.value = false;
  if (!d || !d.active) return;

  if (d.kind === 'cat' && targetCat && targetCat !== d.catName) {
    await props.board?.mergeCategoriesDrag(d.catName, targetCat);
  } else if (d.kind === 'kw') {
    if (targetCat && targetCat !== d.fromCat) {
      await props.board?.moveKeyword(d.fromCat, d.keyword, targetCat);
    } else if (toNew) {
      await props.board?.splitKeyword(d.fromCat, d.keyword);
    }
  }
}

function onWindowPointerCancel(): void {
  cleanupWindowDrag();
  dragging.value = null;
  dropTargetCat.value = '';
  dropTargetNew.value = false;
}

function attachWindowDrag(): void {
  if (typeof window === 'undefined') return;
  window.addEventListener('pointermove', onWindowPointerMove);
  window.addEventListener('pointerup', onWindowPointerUp);
  window.addEventListener('pointercancel', onWindowPointerCancel);
}

function onPointerDownCat(catName: string, ev: PointerEvent): void {
  if (ev.button !== 0 && ev.pointerType === 'mouse') return;
  dragging.value = {
    kind: 'cat',
    catName,
    startX: ev.clientX,
    startY: ev.clientY,
    x: ev.clientX,
    y: ev.clientY,
    active: false,
  };
  attachWindowDrag();
}

function onPointerDownKw(fromCat: string, keyword: string, ev: PointerEvent): void {
  if (ev.button !== 0 && ev.pointerType === 'mouse') return;
  dragging.value = {
    kind: 'kw',
    fromCat,
    keyword,
    startX: ev.clientX,
    startY: ev.clientY,
    x: ev.clientX,
    y: ev.clientY,
    active: false,
  };
  attachWindowDrag();
}

function enterMergeMode(): void {
  clearConfirmOpen.value = false;
  mergeMode.value = true;
  selectedForMerge.value = [];
  mergeTargetName.value = '';
  mergeNameEdited.value = false;
}

function toggleMergePick(name: string): void {
  const exists = selectedForMerge.value.includes(name);
  const next = exists ? selectedForMerge.value.filter((n) => n !== name) : [...selectedForMerge.value, name];
  selectedForMerge.value = next;
  if (!mergeNameEdited.value || !mergeTargetName.value.trim()) mergeTargetName.value = next[0] ?? '';
}

function confirmMerge(): void {
  const target = mergeTargetName.value.trim();
  if (selectedForMerge.value.length < 2 || !target || target.length > MAX_NAME_LEN) return;
  emit('mergeCategories', [...selectedForMerge.value], target);
  mergeMode.value = false;
}

function confirmClear(): void {
  emit('clearCategories', alsoClearManual.value);
  clearConfirmOpen.value = false;
  alsoClearManual.value = false;
}

onUnmounted(() => {
  cleanupWindowDrag();
});
</script>

<template>
  <div class="bf-board-wrap">
    <div class="bf-actions-between bf-board-head">
      <div class="bf-board-head-info">
        <strong>可视化分类卡片（共 {{ categories.length }} 个）</strong>
        <span class="bf-muted">拖动 ⠿ 标题整类合并；拖动关键词跨类移词或拆出新分类；双击标题改名</span>
      </div>
      <div class="bf-actions-inline">
        <button type="button" class="bf-btn bf-btn-xs" :disabled="!canUndo" @click="board?.undo()">
          ↶ 撤销
        </button>
        <button v-if="categories.length >= 2 && !mergeMode" type="button" class="bf-btn bf-btn-xs" @click="enterMergeMode">
          合并同类分类
        </button>
        <button
          v-if="categories.length > 0 && !mergeMode"
          type="button"
          class="bf-btn bf-btn-ghost bf-btn-xs"
          @click="clearConfirmOpen = true; alsoClearManual = false"
        >
          清空全部分类
        </button>
      </div>
    </div>

    <div v-if="lastMergeInfo" class="bf-notice-bar bf-merge-swap-bar" role="status">
      <span>已将「{{ lastMergeInfo.sourceName }}」并入「{{ lastMergeInfo.targetName }}」</span>
      <div class="bf-actions-inline">
        <button type="button" class="bf-btn bf-btn-xs" @click="board?.swapMergedPrimary()">
          ⇄ 改用「{{ lastMergeInfo.sourceName }}」作主分类名
        </button>
        <button type="button" class="bf-btn bf-btn-ghost bf-btn-xs" aria-label="关闭合并提示" @click="board?.dismissMergeInfo()">
          ×
        </button>
      </div>
    </div>

    <div v-if="mergeMode" class="bf-merge-bar" role="region" aria-label="合并已有分类">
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
        <input
          v-model="mergeTargetName"
          type="text"
          class="bf-input-sm"
          :maxlength="32"
          aria-label="保留的主分类名"
          placeholder="保留的主分类名"
          @input="mergeNameEdited = true"
        />
        <button
          type="button"
          class="bf-btn bf-btn-primary bf-btn-xs"
          :disabled="selectedForMerge.length < 2 || !mergeTargetName.trim() || mergeTargetName.trim().length > MAX_NAME_LEN"
          @click="confirmMerge"
        >
          确认合并
        </button>
        <button type="button" class="bf-btn bf-btn-ghost bf-btn-xs" @click="mergeMode = false">取消</button>
      </div>
    </div>

    <div class="bf-board-grid">
      <div
        v-for="cat in categories"
        :key="cat.name"
        class="bf-board-card"
        :data-cat="cat.name"
        :class="{
          'is-invalid': cat.name.length > MAX_NAME_LEN,
          'is-drop-target': dropTargetCat === cat.name,
          'is-dragging-src': dragging?.active && dragging.kind === 'cat' && dragging.catName === cat.name,
        }"
      >
        <div class="bf-board-card-head">
          <div class="bf-board-title-wrap">
            <span
              class="bf-board-handle"
              title="拖动整类合并到其他分类"
              aria-label="拖动分类"
              @pointerdown="onPointerDownCat(cat.name, $event)"
            >
              ⠿
            </span>
            <input
              v-if="editingCat === cat.name"
              v-model="renameInput"
              type="text"
              class="bf-board-rename-input"
              aria-label="重命名分类"
              @keydown.enter.prevent="commitRename(cat.name)"
              @keydown.escape.prevent="editingCat = ''"
              @blur="commitRename(cat.name)"
            />
            <strong
              v-else
              class="bf-board-title"
              title="双击改名"
              @dblclick="startRename(cat.name)"
            >
              {{ cat.name }}
            </strong>
          </div>
          <div class="bf-actions-inline bf-board-card-ops">
            <button type="button" class="bf-btn bf-btn-ghost bf-btn-xs" @click="startRename(cat.name)">改名</button>
            <button type="button" class="bf-btn bf-btn-ghost bf-btn-xs" @click="openAddKw(cat.name)">+词</button>
            <button
              type="button"
              class="bf-chip-del"
              :aria-label="`删除分类 ${cat.name}`"
              title="删除此分类"
              @click="emit('deleteCategory', cat.name)"
            >
              ×
            </button>
          </div>
        </div>

        <div v-if="dropTargetCat === cat.name && dragging?.active" class="bf-board-drop-hint">
          {{
            dragging.kind === 'cat'
              ? `松手将「${dragging.catName}」整类合并入「${cat.name}」`
              : `松手将「${dragging.keyword}」移入「${cat.name}」`
          }}
        </div>

        <div v-if="addingKwCat === cat.name" class="bf-board-addkw">
          <input
            v-model="addKwInput"
            type="text"
            class="bf-input-sm"
            placeholder="输入关键词，逗号分隔"
            @keydown.enter.prevent="commitAddKw(cat.name)"
            @keydown.escape.prevent="addingKwCat = ''"
          />
          <button type="button" class="bf-btn bf-btn-primary bf-btn-xs" @click="commitAddKw(cat.name)">添加</button>
          <button type="button" class="bf-btn bf-btn-ghost bf-btn-xs" @click="addingKwCat = ''">取消</button>
        </div>

        <div class="bf-board-kws">
          <template v-if="getDisplayKeywords(cat).length">
            <span
              v-for="kw in getDisplayKeywords(cat)"
              :key="kw"
              class="bf-board-kw"
              :class="{
                'is-dragging-src':
                  dragging?.active && dragging.kind === 'kw' && dragging.fromCat === cat.name && dragging.keyword === kw,
              }"
              @pointerdown="onPointerDownKw(cat.name, kw, $event)"
            >
              <span>{{ kw }}</span>
              <button
                type="button"
                class="bf-chip-del"
                :aria-label="`移除关键词 ${kw}`"
                @pointerdown.stop
                @click.stop="board?.removeKeyword(cat.name, kw)"
              >
                ×
              </button>
            </span>
          </template>
          <span v-else class="bf-muted bf-board-empty-kw">仅按分类名匹配</span>
        </div>
      </div>

      <button
        type="button"
        class="bf-board-new-card"
        data-new-card="1"
        :class="{ 'is-drop-target': dropTargetNew }"
        @click="handleClickNewCard"
      >
        {{
          dragging?.active && dragging.kind === 'kw'
            ? `松手将「${dragging.keyword}」拆分为新分类`
            : '+ 拖入 Tag 独立建类 / 点击新建分类'
        }}
      </button>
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

    <div
      v-if="dragging?.active"
      class="bf-drag-ghost"
      :style="{ left: `${dragging.x + 12}px`, top: `${dragging.y + 12}px` }"
    >
      {{ ghostLabel }}
    </div>
  </div>
</template>
