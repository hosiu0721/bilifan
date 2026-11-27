<script setup lang="ts">
import type { AccountInfo, HostKind } from '@bilifan/host-contract';

defineProps<{
  account: AccountInfo | null;
  channelOk: boolean;
  channelText: string;
  hostKind: HostKind;
  version: string;
  busy?: boolean;
}>();

const emit = defineEmits<{
  checkChannel: [];
  openDiag: [];
  exportBundle: [];
  importBundle: [];
}>();

const hostLabel: Record<HostKind, string> = {
  extension: '浏览器扩展',
  desktop: '桌面客户端',
  android: '移动客户端',
};
</script>

<template>
  <header class="bf-topbar">
    <div class="bf-brand">
      <span class="bf-brand-dot" aria-hidden="true"></span>
      <div>
        <h1 class="bf-title">B站关注整理器</h1>
        <p class="bf-sub">{{ hostLabel[hostKind] }} · v{{ version }} · 纯本地运行，凭证不出本机</p>
      </div>
    </div>

    <div class="bf-top-actions">
      <span class="bf-pill" :class="{ 'is-ok': !!account }">
        {{ account ? account.uname || `UID ${account.mid}` : '未登录' }}
      </span>
      <button type="button" class="bf-pill bf-pill-btn" :class="{ 'is-ok': channelOk }" @click="emit('checkChannel')">
        {{ channelText }}
      </button>
      <button type="button" class="bf-btn bf-btn-ghost" @click="emit('openDiag')">诊断</button>
      <button type="button" class="bf-btn bf-btn-ghost" @click="emit('exportBundle')">导出包</button>
      <button type="button" class="bf-btn bf-btn-ghost" :disabled="!!busy" @click="emit('importBundle')">导入包</button>
    </div>
  </header>
</template>
