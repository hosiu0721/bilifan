<script setup lang="ts">
import { ref, watch } from 'vue';
import type { CloseRequestPayload } from '@bilifan/host-contract';

const props = defineProps<{
  open: boolean;
  payload: CloseRequestPayload;
}>();

const emit = defineEmits<{
  action: [action: 'minimize' | 'quit', remember: boolean];
  cancel: [];
}>();

const remember = ref(false);

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) remember.value = false;
  }
);
</script>

<template>
  <div v-if="open" class="bf-modal" role="dialog" aria-modal="true" aria-label="关闭窗口确认">
    <div class="bf-modal-card bf-close-modal-card">
      <header class="bf-modal-head">
        <h2>{{ payload.busy ? '后台任务正在运行' : payload.hasTray ? '关闭主窗口' : '确认退出程序' }}</h2>
        <button type="button" class="bf-btn bf-btn-ghost" @click="emit('cancel')">取消</button>
      </header>

      <div class="bf-modal-body bf-close-modal-body">
        <template v-if="payload.busy">
          <p class="bf-warn-text">
            当前正在执行：<strong>{{ payload.busyLabel || '后台任务' }}</strong>。直接退出将立即中断未完成操作。
          </p>
          <div class="bf-actions-right">
            <button
              v-if="payload.hasTray"
              type="button"
              class="bf-btn bf-btn-primary"
              @click="emit('action', 'minimize', false)"
            >
              最小化到托盘继续运行
            </button>
            <button type="button" class="bf-btn bf-btn-danger" @click="emit('action', 'quit', false)">
              中断并直接退出
            </button>
            <button type="button" class="bf-btn bf-btn-ghost" @click="emit('cancel')">取消</button>
          </div>
        </template>

        <template v-else-if="payload.hasTray">
          <p class="bf-muted">请选择关闭主窗口时的行为：</p>
          <label class="bf-check">
            <input v-model="remember" type="checkbox" />
            不再提示（可在右上角设置中修改）
          </label>
          <div class="bf-actions-right">
            <button type="button" class="bf-btn bf-btn-primary" @click="emit('action', 'minimize', remember)">
              最小化到托盘
            </button>
            <button type="button" class="bf-btn bf-btn-danger" @click="emit('action', 'quit', remember)">
              直接退出
            </button>
            <button type="button" class="bf-btn bf-btn-ghost" @click="emit('cancel')">取消</button>
          </div>
        </template>

        <template v-else>
          <p class="bf-muted">确认退出 B站关注整理器 吗？</p>
          <div class="bf-actions-right">
            <button type="button" class="bf-btn bf-btn-danger" @click="emit('action', 'quit', false)">直接退出</button>
            <button type="button" class="bf-btn bf-btn-ghost" @click="emit('cancel')">取消</button>
          </div>
        </template>
      </div>
    </div>
  </div>
</template>
