<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { normalizeAvatarUrl } from '@bilifan/core';

const props = withDefaults(
  defineProps<{
    mid: number;
    uname: string;
    face?: string;
    size?: 'sm' | 'md';
    special?: boolean;
    showSpaceLink?: boolean;
  }>(),
  {
    face: '',
    size: 'md',
    special: false,
    showSpaceLink: true,
  }
);

const emit = defineEmits<{
  openSpace: [mid: number];
}>();

const avatarSrc = computed(() => normalizeAvatarUrl(props.face));
const imgError = ref(false);

watch(avatarSrc, () => {
  imgError.value = false;
});

const initial = computed(() => {
  const ch = String(props.uname ?? '').trim().slice(0, 1);
  return ch ? ch.toUpperCase() : 'U';
});
</script>

<template>
  <div class="bf-up-id" :class="`is-${size}`">
    <div class="bf-avatar-wrap">
      <img
        v-if="avatarSrc && !imgError"
        :src="avatarSrc"
        :alt="uname || 'UP主头像'"
        class="bf-avatar"
        referrerpolicy="no-referrer"
        loading="lazy"
        @error="imgError = true"
      />
      <span v-else class="bf-avatar bf-avatar-fallback" aria-hidden="true">{{ initial }}</span>
    </div>

    <div class="bf-up-id-meta">
      <div class="bf-up-name-row">
        <span class="bf-up-name" :title="uname || undefined">{{ uname || '未命名 UP' }}</span>
        <span v-if="special" class="bf-badge is-special">特关</span>
      </div>
      <button
        v-if="showSpaceLink"
        type="button"
        class="bf-space-link"
        @click="emit('openSpace', mid)"
      >
        前往主页 ↗
      </button>
    </div>
  </div>
</template>
