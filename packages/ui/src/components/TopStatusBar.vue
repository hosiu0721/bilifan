<script setup lang="ts">
import type { AccountInfo, HostKind, LegacyStoreInfo } from '@bilifan/host-contract';

defineProps<{
  account: AccountInfo | null;
  channelOk: boolean;
  channelText: string;
  hostKind: HostKind;
  version: string;
  busy?: boolean;
  supportsLoginWindow?: boolean;
  loginBusy?: boolean;
  legacyInfo?: LegacyStoreInfo | null;
  legacyImporting?: boolean;
}>();

const emit = defineEmits<{
  checkChannel: [];
  openLogin: [];
  importLegacy: [];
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
      <button
        v-if="supportsLoginWindow"
        type="button"
        class="bf-btn bf-btn-primary"
        :disabled="!!busy || !!loginBusy"
        title="扫码登录或切换 B 站账号"
        @click="emit('openLogin')"
      >
        {{ loginBusy ? '等待登录…' : account ? '切换账号' : '扫码登录' }}
      </button>
      <button type="button" class="bf-pill bf-pill-btn" :class="{ 'is-ok': channelOk }" @click="emit('checkChannel')">
        {{ channelText }}
      </button>
      <button
        v-if="legacyInfo?.found"
        type="button"
        class="bf-btn bf-btn-ghost"
        :disabled="!!busy || !!legacyImporting"
        :title="`只读导入旧版桌面数据（${legacyInfo.upCount ?? 0} 个 UP，绝不修改原文件）${legacyInfo.path ? '：' + legacyInfo.path : ''}`"
        @click="emit('importLegacy')"
      >
        {{ legacyImporting ? '导入旧版中…' : `导入旧版数据${legacyInfo.upCount ? ` (${legacyInfo.upCount})` : ''}` }}
      </button>
      <button type="button" class="bf-btn bf-btn-ghost" @click="emit('openDiag')">诊断</button>
      <button type="button" class="bf-btn bf-btn-ghost" @click="emit('exportBundle')">导出包</button>
      <button type="button" class="bf-btn bf-btn-ghost" :disabled="!!busy" @click="emit('importBundle')">导入包</button>
    </div>
  </header>
</template>
