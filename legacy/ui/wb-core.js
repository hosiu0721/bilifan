/**
 * wb-core.js — 扩展工作台核心状态、重载自愈、后台通讯、看门狗与提示
 */

import { NO_RETRY_CODES } from '../src/retry-policy.js';

export const CH = 'bf';
export const BATCH_DELAY = 1500; // 批次间隔，避免风控

// 测试钩子：允许注入更短的时限，用来验证超时与自愈路径
export const TEST_CFG = (typeof window !== 'undefined' && window.__BF_TEST_CFG__) || {};
export const CALL_TIMEOUT = TEST_CFG.callTimeout ?? 120000; // 单次后台调用上限，防止 await 永久悬空
export const STALL_WARN = TEST_CFG.stallWarn ?? 60000;      // 多久没进展判定为卡住
export const UP_DEADLINE = TEST_CFG.upDeadline ?? 40000;    // 单个 UP 的硬超时：慢请求不许拖垮整体
export const COOLDOWN_MS = TEST_CFG.cooldownMs ?? 90000;    // 触发 -412 后的冷却时长

export const SPEED = {
  safe: { interval: 500, concurrency: 2, pool: 1, pageDelay: 700 },
  normal: { interval: 280, concurrency: 2, pool: 2, pageDelay: 450 },
  fast: { interval: 120, concurrency: 4, pool: 3, pageDelay: 260 },
};

export const $ = (sel) => document.querySelector(sel);
export const $$ = (sel) => [...document.querySelectorAll(sel)];
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const fmtNum = (n) => (n >= 10000 ? `${(n / 10000).toFixed(1)}万` : String(n));
/** 防 CSV 公式注入（P2-20）：单元格以 = + - @ 或制表/回车开头时前置单引号 */
export function csvCell(v) {
  let s = String(v ?? '');
  if (/^[\t\r ]*[=+\-@]|^[\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

export const state = {
  me: null,
  ups: [],
  upsVersion: 0,
  candidates: [],
  selectedGroups: new Set(),
  selectedSplits: new Set(),
  categories: [],
  results: [],
  overrides: {},
  biliGroups: [],
  currentGroup: '__all__',
  busy: false,
  running: false,
  fetchedAt: 0,
  phase: '',
  lastProgressAt: 0,
  stallCount: 0,
  slowdown: false,
  autoSwitched: false,
  cooldownUntil: 0,
  cooldowns: 0,
  liteMode: false,
  forceFollowRefresh: false,
  tagDownWarned: false,
};

/* ============================ 扩展重载自愈 ============================ */

let extPort = null;
let reloading = false;
let reconnectTimer = null;

export function extAlive() {
  try {
    return !!chrome?.runtime?.id;
  } catch {
    return false;
  }
}

function showStaleBanner(text, withButton) {
  let bar = document.getElementById('staleBar');
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'staleBar';
    bar.className = 'stale-bar';
    document.body.appendChild(bar);
  }
  bar.textContent = '';
  const span = document.createElement('span');
  span.textContent = text;
  bar.appendChild(span);
  if (withButton) {
    const btn = document.createElement('button');
    btn.className = 'stale-btn';
    btn.textContent = '立即刷新';
    btn.addEventListener('click', () => window.location.reload());
    bar.appendChild(btn);
  }
}

/** 扩展被重载后本页的 chrome.* 全部失效，只能刷新。 */
function onExtensionReloaded() {
  if (reloading) return;
  reloading = true;

  const n = Number(window.sessionStorage.getItem('bf_auto_reload') || '0');
  if (n >= 2) {
    showStaleBanner('扩展已更新，自动刷新没生效。点右侧按钮或按 F5 刷新本页。', true);
    reloading = false;
    return;
  }
  window.sessionStorage.setItem('bf_auto_reload', String(n + 1));
  showStaleBanner('扩展已更新，正在自动刷新本页…', false);
  setTimeout(() => window.location.reload(), 600);
}

/**
 * 区分扩展被重载（chrome.runtime.id 消失 → 刷新页面）与 SW 休眠断开（重连即可）。
 */
export function watchExtensionReload() {
  if (!extAlive()) {
    onExtensionReloaded();
    return;
  }
  try {
    extPort = chrome.runtime.connect({ name: 'bf-workbench' });
    extPort.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (extAlive()) {
        clearTimeout(reconnectTimer);
        reconnectTimer = setTimeout(watchExtensionReload, 1500);
        return;
      }
      onExtensionReloaded();
    });
  } catch {
    if (!extAlive()) onExtensionReloaded();
  }
}

export function renderVersion() {
  const el = document.getElementById('versionPill');
  if (!el) return;
  try {
    el.textContent = extAlive() ? `v${chrome.runtime.getManifest().version}` : 'v?';
    el.title = '查看版本与加载信息';
    el.classList.toggle('err', !extAlive());
  } catch {
    el.textContent = 'v?';
  }
}

/** 版本面板：更新后先看这里，版本没变就说明 Chrome 加载的是旧目录 */
export function showAbout() {
  const alive = extAlive();
  const version = alive ? chrome.runtime.getManifest().version : '已失效（需要刷新本页）';
  const id = alive ? chrome.runtime.id : '—';

  $('#modalTitle').textContent = '版本与加载信息';
  $('#modalBody').innerHTML = `
    <div class="diag-item ${alive ? 'ok' : 'bad'}">
      <span class="dot"></span>
      <div>
        <div class="name">当前运行版本：v${esc(version)}</div>
        <div class="detail">扩展 ID：${esc(id)}</div>
      </div>
    </div>
    <p class="hint">
      更新后如果这里的版本号没变，说明 Chrome 加载的还是<b>旧目录</b>。<br>
      正确做法是把新文件<b>覆盖到已加载的那个文件夹</b>，再点「重新加载」，最后刷新本页。
    </p>
    <div class="row-actions" style="margin-top:12px">
      <button class="btn primary" id="aboutReload">刷新本页</button>
    </div>
  `;
  $('#modal').classList.add('on');
  $('#aboutReload')?.addEventListener('click', () => window.location.reload());
}

/* ============================ 通讯 ============================ */

/** 调后台，带硬超时避免 SW 休眠或端口关闭导致永久悬空 */
export function bg(cmd, args = {}, timeout = CALL_TIMEOUT) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      const e = new Error(`后台 ${Math.round(timeout / 1000)}s 未响应（${cmd}）`);
      e.code = -992;
      reject(e);
    }, timeout);

    const finish = (fn, payload) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn(payload);
    };

    try {
      chrome.runtime.sendMessage({ ch: CH, dir: 'call', cmd, args }, (res) => {
        const err = chrome.runtime.lastError;
        if (err) {
          if (/context invalidated|Extension context|message port closed|receiving end does not exist/i.test(err.message)) {
            onExtensionReloaded();
          }
          return finish(reject, new Error(err.message));
        }
        if (!res) return finish(reject, new Error('后台无响应，请在扩展管理页重新加载本扩展'));
        if (!res.ok) {
          const e = new Error(res.error?.message || '请求失败');
          e.code = res.error?.code;
          return finish(reject, e);
        }
        finish(resolve, res.data);
      });
    } catch (e) {
      if (/context invalidated|Extension context/i.test(e?.message ?? '')) onExtensionReloaded();
      finish(reject, e);
    }
  });
}

/** 带退避重试的调用（统一复用 src/retry-policy.js 的 NO_RETRY_CODES，含 -799 / -995，P1-12） */
export async function bgWithRetry(cmd, args = {}, tries = 3, onRetry = null) {
  let lastErr;
  for (let i = 1; i <= tries; i++) {
    try {
      return await bg(cmd, args);
    } catch (e) {
      lastErr = e;
      if (e.code === -992) {
        resetChannelQuietly();
        throw e;
      }
      if (NO_RETRY_CODES.has(Number(e.code))) throw e;
      if (i >= tries) break;
      onRetry?.(i, e);
      if (e.code === -993 || /端口|无响应|连接|not established/i.test(e.message || '')) {
        resetChannelQuietly();
      }
      await sleep(900 * 2 ** (i - 1));
    }
  }
  throw lastErr;
}

/** 给任意 promise 加硬截止时间；超时后原 promise 继续跑但结果被丢弃 */
export function withDeadline(promise, ms, message) {
  let timer;
  promise.catch(() => {});
  return Promise.race([
    promise,
    new Promise((_, rej) => {
      timer = setTimeout(() => rej(Object.assign(new Error(message), { code: -992 })), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/* ---------------- 看门狗：任何阶段长时间无进展都要能被看见 ---------------- */

let watchdogTimer = null;
let lastResetAt = 0;

/** 重建通道带冷却，避免频繁 reload 把正在飞的请求全打断 */
export function resetChannelQuietly() {
  if (Date.now() - lastResetAt < 15000) return;
  lastResetAt = Date.now();
  bg('resetChannel', {}, 30000).catch(() => {});
}

export function startWatchdog() {
  stopWatchdog();
  state.lastProgressAt = Date.now();
  state.stallCount = 0;
  watchdogTimer = setInterval(() => {
    if (!state.running && !state.busy) return stopWatchdog();
    const idle = Date.now() - (state.lastProgressAt || 0);
    if (idle < STALL_WARN) return;

    state.stallCount += 1;
    const phase = state.phase || '未知阶段';
    if (state.stallCount === 1) {
      log(`⚠ ${phase} 已 ${Math.round(idle / 1000)}s 无进展，正在重建数据通道…`, 'err');
      resetChannelQuietly();
    } else {
      log(`⚠ ${phase} 重建后仍无进展，已自动停止。请点「诊断」并把结果发我。`, 'err');
      state.running = false;
      state.phase = '';
    }
    state.lastProgressAt = Date.now();
  }, 3000);
}

export function stopWatchdog() {
  if (watchdogTimer) clearInterval(watchdogTimer);
  watchdogTimer = null;
}

export function tick() {
  state.lastProgressAt = Date.now();
  state.stallCount = 0;
}

export function setPhase(p) {
  state.phase = p;
  tick();
}

/* ============================ 提示 ============================ */

let toastTimer = null;
let toastHideTimer = null;
export function toast(msg, type = '') {
  const el = $('#toast');
  clearTimeout(toastTimer);
  clearTimeout(toastHideTimer);
  el.textContent = msg;
  el.className = `toast on ${type}`;
  el.hidden = false;
  toastTimer = setTimeout(() => {
    el.className = 'toast';
    toastHideTimer = setTimeout(() => (el.hidden = true), 220);
  }, 2600);
}

export function log(msg, cls = '') {
  const list = $('#logList');
  const line = document.createElement('div');
  if (cls) line.className = cls;
  const t = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  line.textContent = `[${t}] ${msg}`;
  list.appendChild(line);
  while (list.children.length > 300) list.removeChild(list.firstChild);
  list.scrollTop = list.scrollHeight;
  $('#logCount').textContent = `(${list.children.length})`;
}
