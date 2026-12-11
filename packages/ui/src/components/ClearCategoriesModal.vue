<script setup lang="ts">
import { onUnmounted, ref, watch } from 'vue';

const props = defineProps<{
  open: boolean;
  categoryCount?: number;
}>();

const emit = defineEmits<{
  confirm: [alsoClearManual: boolean];
  cancel: [];
}>();

const alsoClearManual = ref(false);

function handleKeydown(ev: KeyboardEvent): void {
  if (ev.key === 'Escape' && props.open) {
    ev.preventDefault();
    emit('cancel');
  }
}

function attachKeyListener(): void {
  if (typeof window !== 'undefined') {
    window.addEventListener('keydown', handleKeydown);
  }
}

function detachKeyListener(): void {
  if (typeof window !== 'undefined') {
    window.removeEventListener('keydown', handleKeydown);
  }
}

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) {
      alsoClearManual.value = false;
      attachKeyListener();
    } else {
      detachKeyListener();
    }
  },
  { immediate: true }
);

onUnmounted(() => {
  detachKeyListener();
});
</script>

<template>
  <div
    v-if="open"
    class="bf-modal"
    role="dialog"
    aria-modal="true"
    aria-label="清空分类确认"
    @click.self="emit('cancel')"
  >
    <div class="bf-modal-card bf-close-modal-card">
      <header class="bf-modal-head">
        <h2>确认清空全部分类标准吗？</h2>
        <button type="button" class="bf-btn bf-btn-ghost" @click="emit('cancel')">取消</button>
      </header>

      <div class="bf-modal-body bf-close-modal-body">
        <p class="bf-warn-text">
          此操作将清空当前全部{{ categoryCount ? ` ${categoryCount} 个` : '' }}分类标准（可视化视图可通过「撤销」恢复，或勾选下方选项一并清理本地归属）。
        </p>

        <label class="bf-check">
          <input v-model="alsoClearManual" type="checkbox" />
          同时清空本地手动修改过的分类归属与当前分类结果
        </label>

        <div class="bf-actions-right">
          <button
            type="button"
            class="bf-btn bf-btn-danger"
            @click="emit('confirm', alsoClearManual)"
          >
            确认清空
          </button>
          <button type="button" class="bf-btn bf-btn-ghost" @click="emit('cancel')">取消</button>
        </div>
      </div>
    </div>
  </div>
</template>
