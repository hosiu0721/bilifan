import { createInpageDispatcher } from '@bilifan/core';

const CH = 'bf';

export default defineContentScript({
  matches: ['https://www.bilibili.com/*', 'https://space.bilibili.com/*'],
  runAt: 'document_idle',
  main() {
    const dispatcher = createInpageDispatcher({
      defaultInterval: 220,
      defaultConcurrency: 3,
      log: (...args) => console.debug('[关注整理器]', ...args),
    });

    chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
      if (!msg || msg.ch !== CH || msg.dir !== 'req') return;
      // 仅接受来自本扩展的消息
      if (sender?.id && sender.id !== chrome.runtime.id) return;
      dispatcher.dispatch(msg.cmd, msg.args || {}).then(sendResponse);
      return true;
    });

    console.debug('[关注整理器] 数据通道内容脚本已就绪');
  },
});
