/**
 * background.js — 调度层
 * 职责：维护「数据通道页」、转发请求、超时自愈。
 *
 * 为什么每一步都要有超时：MV3 的 Service Worker 会被回收，后台标签页会被
 * 浏览器休眠/冻结，此时 chrome.tabs.sendMessage 的回调可能永远不触发。
 * 没有超时兜底，工作台就会永久卡在「N/1150」这种状态。
 */

import { canReplay } from './retry-policy.js';

const CH = 'bf';
const TAB_KEY = 'bf_helper_tab';
const HELPER_URL = 'https://www.bilibili.com/';
const CALL_TIMEOUT = 35000; // 单次转发上限，要短于工作台的单 UP 兜底
const PING_TIMEOUT = 4000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function withTimeout(promise, ms, message, code = -992) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, rej) => {
      timer = setTimeout(() => rej(Object.assign(new Error(message), { code })), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/* ---------------- Service Worker 保活 ---------------- */
// 串行请求之间有空档，SW 可能被判空闲回收；有活动时每 20s 摸一下 API 续命
let kaTimer = null;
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

/* ---------------- 通道页管理 ---------------- */

async function getStoredTabId() {
  try {
    const got = await chrome.storage.session.get(TAB_KEY);
    return got[TAB_KEY] ?? null;
  } catch {
    return null;
  }
}

async function aliveTab() {
  const id = await getStoredTabId();
  if (!id) return null;
  try {
    const tab = await chrome.tabs.get(id);
    // P2-9：与 manifest.json content_scripts 注入域对齐，只把 www/space 当成有效通道页
    if (tab && /^https:\/\/(www|space)\.bilibili\.com\//.test(tab.url || tab.pendingUrl || '')) return tab;
  } catch {
    /* 已关闭 */
  }
  await chrome.storage.session.remove(TAB_KEY).catch(() => {});
  return null;
}

async function waitReady(tabId, tries = 60) {
  for (let i = 0; i < tries; i++) {
    try {
      const res = await withTimeout(
        chrome.tabs.sendMessage(tabId, { ch: CH, dir: 'req', cmd: 'ping' }),
        PING_TIMEOUT,
        'ping timeout',
        -993
      );
      if (res?.ok) return true;
    } catch {
      /* 内容脚本还没注入 */
    }
    await sleep(250);
  }
  throw Object.assign(new Error('数据通道未就绪。请确认浏览器能正常打开 bilibili.com，然后重试。'), { code: -994 });
}

const spaceUrl = (mid) => `https://space.bilibili.com/${String(mid || 2).replace(/\D/g, '') || 2}/video`;

async function pinTab(tabId) {
  // autoDiscardable=false 阻止浏览器自动休眠该标签页，否则内容脚本会被冻结
  await chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});
}

async function ensureHelper({ channelMid } = {}) {
  const targetUrl = channelMid ? spaceUrl(channelMid) : HELPER_URL;
  const tab = await aliveTab();

  if (tab) {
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
  await chrome.storage.session.set({ [TAB_KEY]: created.id });
  await pinTab(created.id);
  await waitReady(created.id);
  return created.id;
}

/** 通道页被冻结/导航/关闭时强制重建，然后再试 */
async function recoverHelper(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    const url = /bilibili\.com/.test(tab.url || tab.pendingUrl || '') ? tab.url || HELPER_URL : HELPER_URL;
    await chrome.tabs.update(tabId, { url, autoDiscardable: false });
    await sleep(1500);
    await waitReady(tabId, 80);
    return tabId;
  } catch (e) {
    console.warn('[关注整理器] 重建通道失败，改为新建', e);
    await chrome.storage.session.remove(TAB_KEY).catch(() => {});
    return ensureHelper();
  }
}

/* ---------------- 转发 ---------------- */

async function sendOnce(tabId, cmd, payload) {
  let res;
  try {
    res = await withTimeout(
      chrome.tabs.sendMessage(tabId, { ch: CH, dir: 'req', cmd, args: payload }),
      CALL_TIMEOUT,
      `数据通道 ${Math.round(CALL_TIMEOUT / 1000)}s 无响应`
    );
  } catch (e) {
    throw Object.assign(e, { code: e.code ?? -993 });
  }
  if (!res) throw Object.assign(new Error('数据通道无响应'), { code: -993 });
  if (!res.ok) {
    const err = new Error(res.error?.message || '请求失败');
    err.code = res.error?.code;
    throw err;
  }
  return res.data;
}

async function callHelper(cmd, payload = {}) {
  const tabId = await ensureHelper();
  try {
    return await sendOnce(tabId, cmd, payload);
  } catch (e) {
    // 写命令一律不重放：请求可能已经在 B 站执行成功，只是响应丢了。
    // 重发 createGroup 会建出第二个同名分组，重发 setGroup 会把 UP 再移一遍。
    // 风控/未登录这类错误重试也没用，重建页面只会加压 —— 判据见 retry-policy.js
    if (!canReplay(cmd, e.code)) throw e;
    console.warn('[关注整理器] 转发失败，重建通道后重试一次：', cmd, e.message);
    const fresh = await recoverHelper(tabId);
    return await sendOnce(fresh, cmd, payload);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || msg.ch !== CH || msg.dir !== 'call') return;
  // P2-12：拒绝非本扩展来源的调用消息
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
        const tabId = tab ? await recoverHelper(tab.id) : await ensureHelper();
        return sendResponse({ ok: true, data: { tabId } });
      }

      if (msg.cmd === 'closeChannel') {
        const tab = await aliveTab();
        if (tab) await chrome.tabs.remove(tab.id).catch(() => {});
        await chrome.storage.session.remove(TAB_KEY).catch(() => {});
        return sendResponse({ ok: true, data: { closed: !!tab } });
      }

      if (msg.cmd === 'openWorkbench') {
        await chrome.tabs.create({ url: chrome.runtime.getURL('ui/workbench.html') });
        return sendResponse({ ok: true, data: {} });
      }

      const data = await callHelper(msg.cmd, msg.args);
      sendResponse({ ok: true, data });
    } catch (e) {
      console.warn('[关注整理器] 调用失败', msg.cmd, e);
      sendResponse({ ok: false, error: { code: e?.code ?? -1, message: e?.message ?? String(e) } });
    } finally {
      keepAliveStop();
    }
  })();

  return true;
});

/**
 * 工作台会建一条长连接。扩展被重新加载/更新时这条连接会断开，
 * 工作台据此判断自己已经变成「孤儿页面」并自动刷新 —— 否则用户必须重装插件才能用新版。
 */
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'bf-workbench') return;
  port.onDisconnect.addListener(() => void chrome.runtime.lastError);
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  if ((await getStoredTabId()) === tabId) {
    await chrome.storage.session.remove(TAB_KEY).catch(() => {});
  }
});

/** 扩展重载/更新后，旧的通道页内容脚本已失效，必须丢弃记录重新开一个 */
async function resetChannelState() {
  await chrome.storage.session.remove(TAB_KEY).catch(() => {});
}

chrome.runtime.onInstalled.addListener(({ reason }) => {
  resetChannelState();
  if (reason === 'install') {
    chrome.tabs.create({ url: chrome.runtime.getURL('ui/workbench.html') });
  }
});

chrome.runtime.onStartup.addListener(resetChannelState);
