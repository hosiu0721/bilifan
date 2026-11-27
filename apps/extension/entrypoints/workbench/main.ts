import { createApp } from 'vue';
import '@bilifan/ui/styles';
import App from './App.vue';

// 建立长连接：扩展重载/更新时及时提示或刷新孤儿工作台页
if (typeof chrome !== 'undefined' && chrome.runtime?.connect) {
  try {
    const port = chrome.runtime.connect({ name: 'bf-workbench' });
    port.onDisconnect.addListener(() => {
      console.info('[关注整理器] 扩展上下文已更新，刷新页面后恢复连接');
    });
  } catch {
    /* 非扩展环境忽略 */
  }
}

createApp(App).mount('#app');
