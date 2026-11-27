import { canReplay } from '@bilifan/core';

const CH = 'bf';
const TAB_KEY = 'bf_helper_tab';
const HELPER_URL = 'https://www.bilibili.com/';
const CALL_TIMEOUT = 35000;
const PING_TIMEOUT = 4000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function withTimeout<T>(promise: Promise<T>, ms: number, message: string, code = -992): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(Object.assign(new Error(message), { code })), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export default defineBackground(() => {
  let kaTimer: ReturnType<typeof setInterval> | null = null;
  let kaCount = 0;

  function keepAliveStart() {
    kaCount += 1;
    if (kaTimer) return;
    kaTimer = setInterval(() => {
      chrome.runtime.getPlatformInfo(() => void chrome.runtime.lastError);
    }, 20000);
  }

  function keepAliveStop() {
    kaCount = Math.max(0, kaCount - 1);
    if (kaCount === 0 && kaTimer) {
      clearInterval(kaTimer);
      kaTimer = null;
    }
  }

  async function getStoredTabId(): Promise<number | null> {
    try {
      const got = await chrome.storage.session.get(TAB_KEY);
      return typeof got[TAB_KEY] === 'number' ? got[TAB_KEY] : null;
    } catch {
      return null;
    }
  }

  async function aliveTab(): Promise<chrome.tabs.Tab | null> {
    const id = await getStoredTabId();
    if (!id) return null;
    try {
      const tab = await chrome.tabs.get(id);
      if (tab && /^https:\/\/(www|space)\.bilibili\.com\//.test(tab.url || tab.pendingUrl || '')) {
        return tab;
      }
    } catch {
      /* 标签已关闭 */
    }
    await chrome.storage.session.remove(TAB_KEY).catch(() => {});
    return null;
  }

  async function waitReady(tabId: number, tries = 60): Promise<boolean> {
    for (let i = 0; i < tries; i++) {
      try {
        const res = (await withTimeout(
          chrome.tabs.sendMessage(tabId, { ch: CH, dir: 'req', cmd: 'ping' }),
          PING_TIMEOUT,
          'ping timeout',
          -993
        )) as { ok?: boolean } | undefined;
        if (res?.ok) return true;
      } catch {
        /* 等待内容脚本注入 */
      }
      await sleep(250);
    }
    throw Object.assign(new Error('数据通道未就绪，请确认能正常打开 bilibili.com 后重试'), { code: -994 });
  }

  const spaceUrl = (mid?: number) => `https://space.bilibili.com/${String(mid || 2).replace(/\D/g, '') || 2}/video`;

  async function pinTab(tabId: number) {
    await chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});
  }

  async function ensureHelper({ channelMid }: { channelMid?: number } = {}): Promise<number> {
    const targetUrl = channelMid ? spaceUrl(channelMid) : HELPER_URL;
    const tab = await aliveTab();

    if (tab?.id != null) {
      await pinTab(tab.id);
      if (tab.discarded) {
        await chrome.tabs.reload(tab.id);
        await sleep(1200);
      }
      if (channelMid && !(tab.url || '').includes(`/${String(channelMid).replace(/\D/g, '')}/`)) {
        await chrome.tabs.update(tab.id, { url: targetUrl });
        await sleep(1500);
      }
      await waitReady(tab.id);
      return tab.id;
    }

    const created = await chrome.tabs.create({ url: targetUrl, active: false });
    if (created.id == null) throw new Error('无法创建 B 站后台通道标签页');
    await chrome.storage.session.set({ [TAB_KEY]: created.id });
    await pinTab(created.id);
    await waitReady(created.id);
    return created.id;
  }

  async function recoverHelper(tabId: number): Promise<number> {
    try {
      const tab = await chrome.tabs.get(tabId);
      const url = /^https:\/\/(www|space)\.bilibili\.com\//.test(tab.url || tab.pendingUrl || '')
        ? tab.url || HELPER_URL
        : HELPER_URL;
      await chrome.tabs.update(tabId, { url, autoDiscardable: false });
      await sleep(1500);
      await waitReady(tabId, 80);
      return tabId;
    } catch {
      await chrome.storage.session.remove(TAB_KEY).catch(() => {});
      return ensureHelper();
    }
  }

  async function sendOnce(tabId: number, cmd: string, payload: Record<string, unknown>) {
    let res: { ok?: boolean; data?: unknown; error?: { code?: number; message?: string } } | undefined;
    try {
      res = await withTimeout(
        chrome.tabs.sendMessage(tabId, { ch: CH, dir: 'req', cmd, args: payload }),
        CALL_TIMEOUT,
        `数据通道 ${Math.round(CALL_TIMEOUT / 1000)}s 无响应`
      );
    } catch (e) {
      throw Object.assign(e as Error, { code: (e as { code?: number })?.code ?? -993 });
    }
    if (!res) throw Object.assign(new Error('数据通道无响应'), { code: -993 });
    if (!res.ok) {
      throw Object.assign(new Error(res.error?.message || '请求失败'), { code: res.error?.code });
    }
    return res.data;
  }

  async function callHelper(cmd: string, payload: Record<string, unknown> = {}) {
    const tabId = await ensureHelper();
    try {
      return await sendOnce(tabId, cmd, payload);
    } catch (e) {
      // 铁律：写命令（createGroup / setGroup）严禁重放
      if (!canReplay(cmd, (e as { code?: number })?.code)) throw e;
      const fresh = await recoverHelper(tabId);
      return sendOnce(fresh, cmd, payload);
    }
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.ch !== CH || msg.dir !== 'call') return;
    if (sender?.id && sender.id !== chrome.runtime.id) return;
    keepAliveStart();
    (async () => {
      try {
        if (msg.cmd === 'switchChannel') {
          const tabId = await ensureHelper({ channelMid: msg.args?.mid });
          return sendResponse({ ok: true, data: { tabId } });
        }
        if (msg.cmd === 'resetChannel') {
          const tab = await aliveTab();
          const tabId = tab?.id != null ? await recoverHelper(tab.id) : await ensureHelper();
          return sendResponse({ ok: true, data: { tabId } });
        }
        if (msg.cmd === 'closeChannel') {
          const tab = await aliveTab();
          if (tab?.id != null) await chrome.tabs.remove(tab.id).catch(() => {});
          await chrome.storage.session.remove(TAB_KEY).catch(() => {});
          return sendResponse({ ok: true, data: { closed: !!tab } });
        }
        if (msg.cmd === 'openWorkbench') {
          await chrome.tabs.create({ url: chrome.runtime.getURL('/workbench.html') });
          return sendResponse({ ok: true, data: {} });
        }
        const data = await callHelper(msg.cmd, msg.args || {});
        sendResponse({ ok: true, data });
      } catch (e) {
        const err = e as { code?: number; message?: string };
        sendResponse({ ok: false, error: { code: err?.code ?? -1, message: err?.message ?? String(e) } });
      } finally {
        keepAliveStop();
      }
    })();
    return true;
  });

  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== 'bf-workbench') return;
    port.onDisconnect.addListener(() => void chrome.runtime.lastError);
  });

  chrome.tabs.onRemoved.addListener(async (tabId) => {
    if ((await getStoredTabId()) === tabId) {
      await chrome.storage.session.remove(TAB_KEY).catch(() => {});
    }
  });

  const resetChannelState = () => chrome.storage.session.remove(TAB_KEY).catch(() => {});
  chrome.runtime.onInstalled.addListener(({ reason }) => {
    resetChannelState();
    if (reason === 'install') {
      chrome.tabs.create({ url: chrome.runtime.getURL('/workbench.html') });
    }
  });
  chrome.runtime.onStartup.addListener(resetChannelState);
});
