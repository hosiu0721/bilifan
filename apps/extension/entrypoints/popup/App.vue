<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { createDexieStorage } from '../../src/storage-dexie.js';

const accountText = ref('未读取账号');
const upCount = ref(0);
const withVideos = ref(0);

onMounted(async () => {
  const storage = createDexieStorage();
  const [acc, ups] = await Promise.all([storage.getAccount(), storage.listUps()]);
  if (acc?.uname) accountText.value = `${acc.uname}（${acc.mid}）`;
  upCount.value = ups.length;
  withVideos.value = ups.filter((u) => u.videoCount > 0).length;
});

function openWorkbench(): void {
  chrome.tabs.create({ url: chrome.runtime.getURL('/workbench.html') });
}

function openBili(): void {
  chrome.tabs.create({ url: 'https://www.bilibili.com/' });
}
</script>

<template>
  <div class="pop">
    <h1>B站关注整理器</h1>
    <p class="sub">{{ accountText }}</p>
    <p class="meta">本地已收录 {{ upCount }} 个 UP · 有视频 {{ withVideos }} 个</p>
    <button type="button" class="btn primary" @click="openWorkbench">打开整理工作台</button>
    <button type="button" class="btn" @click="openBili">前往 B 站确认登录</button>
  </div>
</template>

<style scoped>
.pop { width: 260px; padding: 14px; font: 13px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #18181b; background: #fff; }
h1 { margin: 0 0 4px; font-size: 15px; }
.sub, .meta { margin: 0 0 8px; color: #646771; font-size: 12px; }
.btn { width: 100%; height: 34px; margin-top: 6px; border: 1px solid #e4e5e9; border-radius: 6px; background: #fff; color: #18181b; cursor: pointer; font: inherit; font-weight: 500; }
.btn.primary { background: #00aeec; border-color: #00aeec; color: #fff; }
</style>
