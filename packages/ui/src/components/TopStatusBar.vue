<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { AccountInfo, HostKind, LegacyStoreInfo } from '@bilifan/host-contract';
import { normalizeAvatarUrl } from '@bilifan/core';

const props = defineProps<{
  account: AccountInfo | null;
  channelOk: boolean;
  channelText: string;
  hostKind: HostKind;
  version: string;
  busy?: boolean;
  supportsLoginWindow?: boolean;
  loginBusy?: boolean;
  legacyInfo?: LegacyStoreInfo | null;
}>();

const emit = defineEmits<{
  checkChannel: [];
  openLogin: [];
  openSettings: [];
}>();

const accountFace = computed(() => normalizeAvatarUrl(props.account?.face));
const faceFailed = ref(false);
watch(accountFace, () => {
  faceFailed.value = false;
});
const accountInitial = computed(() => {
  const ch = String(props.account?.uname ?? '').trim().slice(0, 1);
  return ch ? ch.toUpperCase() : 'B';
});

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
      <span class="bf-pill bf-pill-account" :class="{ 'is-ok': !!account }">
        <img
          v-if="account && accountFace && !faceFailed"
          :src="accountFace"
          :alt="account.uname || '账号头像'"
          class="bf-pill-avatar"
          referrerpolicy="no-referrer"
          @error="faceFailed = true"
        />
        <span v-else-if="account" class="bf-pill-avatar bf-avatar-fallback" aria-hidden="true">
          {{ accountInitial }}
        </span>
        <span>{{ account ? account.uname || '已登录账号' : '未登录' }}</span>
      </span>
      <button
        v-if="supportsLoginWindow && !account"
        type="button"
        class="bf-btn bf-btn-primary"
        :disabled="!!busy || !!loginBusy"
        title="扫码登录 B 站账号"
        @click="emit('openLogin')"
      >
        {{ loginBusy ? '等待登录…' : '扫码登录' }}
      </button>
      <button type="button" class="bf-pill bf-pill-btn" :class="{ 'is-ok': channelOk }" @click="emit('checkChannel')">
        {{ channelText }}
      </button>
      <button type="button" class="bf-btn bf-btn-ghost bf-settings-btn" @click="emit('openSettings')">
        设置
        <span v-if="legacyInfo?.found" class="bf-dot-badge" aria-label="发现旧版数据"></span>
      </button>
    </div>
  </header>
</template>
