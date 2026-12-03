<script setup lang="ts">
import type { DiagStep } from '@bilifan/host-contract';

defineProps<{
  open: boolean;
  loading: boolean;
  steps: DiagStep[];
  error: string;
}>();

const emit = defineEmits<{
  close: [];
  rerun: [];
  exportLogs: [];
}>();
</script>

<template>
  <div v-if="open" class="bf-modal" role="dialog" aria-modal="true">
    <div class="bf-modal-card">
      <header class="bf-modal-head">
        <h2>链路诊断</h2>
        <div class="bf-actions-inline">
          <button type="button" class="bf-btn bf-btn-ghost" @click="emit('exportLogs')">导出最近日志</button>
          <button type="button" class="bf-btn bf-btn-ghost" :disabled="loading" @click="emit('rerun')">重测</button>
          <button type="button" class="bf-btn bf-btn-ghost" @click="emit('close')">关闭</button>
        </div>
      </header>
      <div class="bf-modal-body">
        <p v-if="loading" class="bf-muted">正在逐项检测登录态、WBI、关注列表与分组接口…</p>
        <p v-else-if="error" class="bf-err-text">{{ error }}</p>
        <div v-else class="bf-diag-list">
          <div v-for="step in steps" :key="step.name" class="bf-diag-row">
            <span class="bf-diag-status" :class="step.ok ? 'is-ok' : 'is-err'">{{ step.ok ? '正常' : '异常' }}</span>
            <strong class="bf-diag-name">{{ step.name }}</strong>
            <span class="bf-diag-detail">{{ step.detail }}</span>
            <span class="bf-muted bf-num">{{ step.ms }}ms</span>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
