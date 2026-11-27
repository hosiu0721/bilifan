import { defineConfig } from 'wxt';

export default defineConfig({
  modules: ['@wxt-dev/module-vue'],
  manifest: {
    name: 'B站关注整理器',
    description: '按 UP 主视频标签、标题与分区自动分类 B 站关注并安全写回分组（纯本地运行）',
    permissions: ['storage', 'tabs'],
    host_permissions: ['*://*.bilibili.com/*'],
    icons: {
      16: 'icons/icon16.png',
      32: 'icons/icon32.png',
      48: 'icons/icon48.png',
      128: 'icons/icon128.png',
    },
  },
});
