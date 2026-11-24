/**
 * workbench.js — 工作台交互逻辑
 */

import { parseCategories, classifyAll, groupResults, norm } from '../src/classify.js';
import { extractCandidates, categoriesFromSelection } from '../src/tagpool.js';
import { PRESETS } from '../src/dict.js';
import { buildWritePlan, finalize, chunk, MAX_GROUPS, MAX_NAME_LEN, BATCH_SIZE } from '../src/plan.js';
import { runWriteback as runWritebackFlow, runUndo, countUndoable, pruneUndoLog } from '../src/writeback-flow.js';
import { NO_RETRY_CODES, isRiskCode } from '../src/retry-policy.js';
import { collectFollowings } from '../src/paginate.js';
import { buildBundle, validateBundle, mergeBundle } from '../src/portable.js';

const CH = 'bf';
const BATCH_DELAY = 1500;      // 批次间隔，避免风控

// 测试钩子：允许注入更短的时限，用来验证超时与自愈路径
const TEST_CFG = (typeof window !== 'undefined' && window.__BF_TEST_CFG__) || {};
const CALL_TIMEOUT = TEST_CFG.callTimeout ?? 120000; // 单次后台调用上限，防止 await 永久悬空
const STALL_WARN = TEST_CFG.stallWarn ?? 60000;      // 多久没进展判定为卡住
const UP_DEADLINE = TEST_CFG.upDeadline ?? 40000;    // 单个 UP 的硬超时：慢请求不许拖垮整体
const COOLDOWN_MS = TEST_CFG.cooldownMs ?? 90000;   // 触发 -412 后的冷却时长

const SPEED = {
  safe: { interval: 500, concurrency: 2, pool: 1, pageDelay: 700 },
  normal: { interval: 280, concurrency: 2, pool: 2, pageDelay: 450 },
  fast: { interval: 120, concurrency: 4, pool: 3, pageDelay: 260 },
};

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtNum = (n) => (n >= 10000 ? `${(n / 10000).toFixed(1)}万` : String(n));

const state = {
  me: null,
  ups: [],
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

function extAlive() {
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
 * 端口断开有两种完全不同的原因：
 *   1. 扩展被重新加载 → chrome.runtime.id 消失，必须刷新页面
 *   2. Service Worker 休眠后端口断开 → 扩展还活着，重连即可
 * 以前不区分，SW 每次回收都会把页面刷掉，看起来就像插件坏了。
 */
function watchExtensionReload() {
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

function renderVersion() {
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
function showAbout() {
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

/**
 * 调后台。必须带超时：Service Worker 被回收、通道页被冻结、
 * 消息端口静默关闭时，回调可能永远不触发，没有超时就是永久卡死。
 */
function bg(cmd, args = {}, timeout = CALL_TIMEOUT) {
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
      // 同步抛出通常是 chrome.runtime 已经失效
      if (/context invalidated|Extension context/i.test(e?.message ?? '')) onExtensionReloaded();
      finish(reject, e);
    }
  });
}

/**
 * 带退避重试的调用（统一复用 src/retry-policy.js 的 NO_RETRY_CODES，含 -799 / -995，P1-12）。
 * 注意：超时（-992）不重试 —— 超时说明预算已经用满，再重试只会让上层等更久。
 * 改为让后台异步自愈通道，当前请求按失败处理，保证整体能推进。
 * @param {(attempt:number, err:Error)=>void} [onRetry]
 */
async function bgWithRetry(cmd, args = {}, tries = 3, onRetry = null) {
  let lastErr;
  for (let i = 1; i <= tries; i++) {
    try {
      return await bg(cmd, args);
    } catch (e) {
      lastErr = e;
      if (e.code === -992) {
        resetChannelQuietly(); // 后台修通道，但不阻塞当前调用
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
function withDeadline(promise, ms, message) {
  let timer;
  promise.catch(() => {}); // 避免超时后原 promise 变成未处理拒绝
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
function resetChannelQuietly() {
  if (Date.now() - lastResetAt < 15000) return;
  lastResetAt = Date.now();
  bg('resetChannel', {}, 30000).catch(() => {});
}

function startWatchdog() {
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
    // 重新计时，给下一轮自愈留出窗口
    state.lastProgressAt = Date.now();
  }, 3000);
}
function stopWatchdog() {
  if (watchdogTimer) clearInterval(watchdogTimer);
  watchdogTimer = null;
}
/**
 * 每完成一个有意义的动作就续命。
 * 必须同时清零 stallCount —— 否则阶段 1 偶发的一次卡顿会累积到阶段 2，
 * 让阶段 2 的第一秒就被判定成「第二次卡住」直接杀掉整个任务。
 */
function tick() {
  state.lastProgressAt = Date.now();
  state.stallCount = 0;
}
function setPhase(p) {
  state.phase = p;
  tick();
}

/* ============================ 提示 ============================ */

let toastTimer = null;
function toast(msg, type = '') {
  const el = $('#toast');
  el.textContent = msg;
  el.className = `toast on ${type}`;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.className = 'toast';
    setTimeout(() => (el.hidden = true), 220);
  }, 2600);
}

function log(msg, cls = '') {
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

/* ============================ 缓存 ============================ */

let dbPromise = null;
function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open('bf_cache_v1', 2);
      req.onupgradeneeded = () => {
        const conn = req.result;
        if (!conn.objectStoreNames.contains('ups')) conn.createObjectStore('ups', { keyPath: 'mid' });
        if (!conn.objectStoreNames.contains('meta')) conn.createObjectStore('meta');
      };
      req.onsuccess = () => {
        const conn = req.result;
        // 连接被浏览器回收时清掉缓存，下次自动重开
        conn.onclose = () => {
          dbPromise = null;
        };
        conn.onversionchange = () => {
          try {
            conn.close();
          } catch {}
          dbPromise = null;
        };
        resolve(conn);
      };
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('IndexedDB 被占用'));
    }).catch((e) => {
      dbPromise = null;
      throw e;
    });
  }
  return dbPromise;
}

const IDB_TIMEOUT = 8000;

/** 包一层超时：事务 abort / 连接失效时不能让调用方永久等待 */
function withOpTimeout(promise, ms = IDB_TIMEOUT) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, rej) => {
      timer = setTimeout(() => rej(Object.assign(new Error('本地缓存超时'), { code: -991 })), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function idbTx(mode, fn) {
  const conn = await db();
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = conn.transaction('ups', mode);
    } catch (e) {
      return reject(e);
    }
    const store = tx.objectStore('ups');
    let out;
    try {
      out = fn(store);
    } catch (e) {
      return reject(e);
    }
    tx.oncomplete = () => resolve(out);
    tx.onerror = () => reject(tx.error ?? new Error('缓存事务失败'));
    tx.onabort = () => reject(tx.error ?? new Error('缓存事务中止'));
  });
}

/* ---------------- 关注列表缓存（避免每次重翻 30 多页） ---------------- */

const FOLLOW_KEY = 'followings';

function metaReq(mode, fn) {
  return db().then(
    (conn) =>
      new Promise((resolve, reject) => {
        let tx;
        try {
          tx = conn.transaction('meta', mode);
        } catch (e) {
          return reject(e);
        }
        const store = tx.objectStore('meta');
        let out;
        try {
          out = fn(store);
        } catch (e) {
          return reject(e);
        }
        tx.oncomplete = () => resolve(out);
        tx.onerror = () => reject(tx.error ?? new Error('缓存事务失败'));
        tx.onabort = () => reject(tx.error ?? new Error('缓存事务中止'));
      })
  );
}

async function cacheGetFollowings() {
  try {
    const list = await withOpTimeout(
      new Promise((resolve, reject) => {
        metaReq('readonly', (store) => {
          const req = store.get(FOLLOW_KEY);
          req.onsuccess = () => resolve(req.result ?? null);
          req.onerror = () => reject(req.error);
        }).catch(reject);
      })
    );
    return list && Array.isArray(list.list) && list.list.length ? list : null;
  } catch {
    return null;
  }
}

async function cachePutFollowings(rec) {
  try {
    await withOpTimeout(
      new Promise((resolve, reject) => {
        metaReq('readwrite', (store) => {
          const req = store.put(rec, FOLLOW_KEY);
          req.onsuccess = () => resolve(true);
          req.onerror = () => reject(req.error);
        }).catch(reject);
      })
    );
    return true;
  } catch {
    return false;
  }
}

const cacheClearFollowings = () =>
  withOpTimeout(metaReq('readwrite', (store) => store.delete(FOLLOW_KEY))).catch(() => false);

/* 缓存只是加速手段，任何异常都不该中断主流程 */
const cachePut = (rec) =>
  withOpTimeout(idbTx('readwrite', (s) => s.put(rec))).then(
    () => true,
    (e) => {
      console.warn('[关注整理器] 写缓存失败', e);
      return false;
    }
  );

const cacheClear = () =>
  withOpTimeout(idbTx('readwrite', (s) => s.clear())).catch((e) => {
    console.warn('[关注整理器] 清缓存失败', e);
    return false;
  });

/** 按主键直取，别在循环里做全表扫描 */
async function cacheGet(mid) {
  try {
    const conn = await db();
    return await withOpTimeout(
      new Promise((resolve, reject) => {
        const tx = conn.transaction('ups', 'readonly');
        const req = tx.objectStore('ups').get(Number(mid));
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => reject(req.error);
        tx.onabort = () => reject(tx.error ?? new Error('缓存事务中止'));
      })
    );
  } catch (e) {
    console.warn('[关注整理器] 读缓存失败', e);
    return null;
  }
}

async function cacheAll() {
  try {
    const conn = await db();
    return await withOpTimeout(
      new Promise((resolve, reject) => {
        const tx = conn.transaction('ups', 'readonly');
        const req = tx.objectStore('ups').getAll();
        req.onsuccess = () => resolve(req.result ?? []);
        req.onerror = () => reject(req.error);
        tx.onabort = () => reject(tx.error ?? new Error('缓存事务中止'));
      })
    );
  } catch (e) {
    console.warn('[关注整理器] 读全部缓存失败', e);
    return [];
  }
}

/* ============================ 设置 ============================ */

const SETTING_KEYS = ['recentN', 'hotN', 'limitUps', 'fetchMode', 'speed', 'cacheTtl', 'withTname', 'threshold', 'multiLabel', 'minCoverage', 'catInput'];

async function loadSettings() {
  const got = await chrome.storage.local.get(SETTING_KEYS);
  for (const k of SETTING_KEYS) {
    if (got[k] === undefined) continue;
    const el = document.getElementById(k);
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = !!got[k];
    else el.value = got[k];
  }
  syncThresholdLabel();
}

function saveSettings() {
  const obj = {};
  for (const k of SETTING_KEYS) {
    const el = document.getElementById(k);
    if (!el) continue;
    obj[k] = el.type === 'checkbox' ? el.checked : el.value;
  }
  chrome.storage.local.set(obj);
  updateEstimate();
}

function syncThresholdLabel() {
  $('#thresholdVal').textContent = (Number($('#threshold').value) / 100).toFixed(2);
}

function updateEstimate() {
  const recentN = Math.max(1, Number($('#recentN').value) || 5);
  const hotN = Math.max(1, Number($('#hotN').value) || 5);
  const limit = Math.max(0, Number($('#limitUps').value) || 0);
  const mode = $('#fetchMode')?.value || 'standard';
  const pulls = mode === 'lite' ? 1 : 2;
  const tagLimit = mode === 'lite' ? 3 : mode === 'standard' ? 5 : 10;
  const extra = $('#withTname').checked ? Math.min(recentN + hotN, 10) : 0;
  const per = pulls + tagLimit + extra;

  const n = state.ups.length ? (limit > 0 ? Math.min(state.ups.length, limit) : state.ups.length) : 0;
  if (!n) {
    $('#reqEstimate').textContent = `每个 UP 约 ${per} 个请求 · 约 2~5 秒`;
    return;
  }
  // 限速器按请求起点 220ms 节流，所以总时长≈请求数×0.22s
  const mins = Math.max(1, Math.round((n * per * 0.22) / 60));
  $('#reqEstimate').textContent = `${n} 个 UP · 约 ${n * per} 个请求 · 预计 ${mins} 分钟`;
}

/* ============================ 步骤切换 ============================ */

function goStep(n) {
  $$('.panel').forEach((p) => p.classList.toggle('is-active', p.id === `panel-${n}`));
  $$('.step').forEach((s) => {
    const idx = Number(s.dataset.step);
    s.classList.toggle('is-active', idx === n);
    s.classList.toggle('done', idx < n);
  });
  if (n === 2) ensureGroupInfo();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

/** 到第 2 步就把「还能建几个分组」说清楚，别等做完分类才发现写不回去 */
async function ensureGroupInfo() {
  if (!state.biliGroups.length) {
    try {
      state.biliGroups = await bg('groups', {}, 30000);
    } catch {
      return; // 读不到就算了，写回时还会再读
    }
  }
  renderGroupHint();
}

function renderGroupHint() {
  const el = $('#groupHint');
  if (!el) return;
  const n = state.biliGroups.length;
  if (!n) {
    el.textContent = '';
    return;
  }
  const left = MAX_GROUPS - n;
  if (left <= 0) {
    // 别把经验值说成硬上限：B站没公布固定数字，真到顶了接口会自己拒绝
    el.className = 'hint warn';
    el.textContent = `你已有 ${n} 个关注分组，超过经验值 ${MAX_GROUPS} 个。仍可尝试新建，但 B 站可能会拒绝——被拒时写回会中断，已完成部分可撤销。`;
  } else {
    el.className = 'hint';
    el.textContent = `B站现有 ${n} 个关注分组，估计还能新建 ${left} 个（经验值，非官方数字）。`;
  }
}

function unlockSteps() {
  const hasData = state.ups.some((u) => u.videos?.length);
  $$('.step').forEach((s) => {
    const idx = Number(s.dataset.step);
    if (idx === 2) s.disabled = !hasData;
    if (idx === 3) s.disabled = !state.results.length;
  });
  $('#btnClassify').disabled = !hasData;
  $('#dataSummary').textContent = hasData
    ? `${state.ups.filter((u) => u.videos?.length).length} 个 UP · ${state.ups.reduce((n, u) => n + (u.videos?.length ?? 0), 0)} 个视频${state.fetchedAt ? ` · 抓取于 ${new Date(state.fetchedAt).toLocaleString('zh-CN')}` : ''}`
    : '';
}

/* ============================ 账号 ============================ */

function renderAccount() {
  const box = $('#accountBox');
  const me = state.me;
  if (!me) {
    box.innerHTML = `<div class="avatar placeholder"></div>
      <div><strong>尚未连接</strong><p class="muted">点「开始抓取」会自动打开一个 bilibili 页面作为数据通道</p></div>`;
    $('#accountPill').className = 'pill';
    $('#accountPill').textContent = '未连接';
    return;
  }
  box.innerHTML = `
    ${me.face ? `<img class="avatar" src="${esc(me.face)}" alt="">` : '<div class="avatar placeholder"></div>'}
    <div>
      <strong>${esc(me.uname || '已登录')}</strong>
      <p class="muted">UID ${esc(me.mid)} · ${me.csrf ? '写权限就绪' : '缺少 CSRF，无法写回分组'}</p>
    </div>`;
  $('#accountPill').className = `pill ${me.isLogin ? 'ok' : 'warn'}`;
  $('#accountPill').textContent = me.isLogin ? `${me.uname || '已登录'}` : '未登录';
}

function renderCacheStat(count) {
  $('#cacheStat').innerHTML = `<span class="kv">视频缓存 <b>${count ?? 0}</b> 个 UP</span>`;
}

/** 关注列表缓存状态：让「复用了多少、多久前拉的」一眼可见 */
async function renderFollowStat() {
  const el = $('#followStat');
  if (!el) return;
  const rec = await cacheGetFollowings();
  if (!rec) {
    el.innerHTML = '<span class="kv">关注列表 <b>未缓存</b> · 下次会翻页拉取</span>';
    return;
  }
  const mins = Math.round((Date.now() - rec.ts) / 60000);
  const ago = mins < 60 ? `${Math.max(1, mins)} 分钟前` : `${Math.round(mins / 60)} 小时前`;
  el.innerHTML = `<span class="kv">关注列表 <b>${rec.list.length}</b> 个 · ${ago}拉取</span>`;
}

/* ============================ 抓取 ============================ */

function setFetchUi(running) {
  state.busy = running;
  $('#btnFetch').disabled = running;
  $('#btnFetch').classList.toggle('hidden', running);
  $('#btnStop').classList.toggle('hidden', !running);
  $('#btnExtract').disabled = running;
  $('#btnClassify').disabled = running || !state.ups.some((u) => u.videos?.length);
}

function setProgress(done, total, text) {
  const pct = total ? Math.min(100, (done / total) * 100) : 0;
  $('#progressBar').style.width = `${pct}%`;
  $('#progressText').textContent = text;
}

/** 有缓存时把按钮改成「继续抓取」，让用户知道可以断点续跑 */
function updateFetchButton() {
  const btn = $('#btnFetch');
  if (!btn) return;
  const have = state.ups.filter((u) => u.cached || u.videos?.length).length;
  btn.textContent = have ? `继续抓取（已有 ${have} 个）` : '开始抓取';
}

function renderStats({ ok = 0, fail = 0, videos = 0, cached = 0 } = {}) {
  $('#statRow').innerHTML = [
    `<span class="stat ok">成功<b>${ok}</b></span>`,
    `<span class="stat ${fail ? 'err' : ''}">失败<b>${fail}</b></span>`,
    `<span class="stat">视频<b>${videos}</b></span>`,
    `<span class="stat">命中缓存<b>${cached}</b></span>`,
  ].join('');
}

async function startFetch() {
  if (state.busy) return;
  state.running = true;
  state.slowdown = false;
  state.autoSwitched = false;
  state.cooldownUntil = 0;
  state.cooldowns = 0;
  state.liteMode = false;
  state.tagDownWarned = false;
  state.stallCount = 0;
  setFetchUi(true);
  $('#logList').innerHTML = '';
  renderStats();
  setProgress(0, 0, '连接数据通道…');

  const recentN = Math.max(1, Number($('#recentN').value) || 5);
  const hotN = Math.max(1, Number($('#hotN').value) || 5);
  const withTname = $('#withTname').checked;
  const ttlH = Number($('#cacheTtl').value);
  const limitUps = Math.max(0, Number($('#limitUps').value) || 0);
  const mode = $('#fetchMode').value || 'standard';
  const baseTagLimit = mode === 'lite' ? 3 : mode === 'standard' ? 5 : 10;
  // 一旦触发过 IP 风控，剩余部分自动降级到省流，减少请求量
  const effMode = () => (state.liteMode ? 'lite' : mode);
  const effTagLimit = () => (state.liteMode ? 2 : baseTagLimit);
  const speed = SPEED[$('#speed').value] ?? SPEED.normal;

  startWatchdog();

  try {
    log('正在打开 bilibili 页面作为数据通道（后台标签页，不会打扰你）');

    // 通道页放在「自己的空间页」比放首页成功率明显更高（首页实测有约 20% 请求被风控）
    const who = await bgWithRetry('whoami', {}, 2).catch(() => null);
    if (who?.mid) {
      try {
        await bg('switchChannel', { mid: who.mid }, 90000);
        log(`数据通道已置于你的空间页（UID ${who.mid}）`);
      } catch (e) {
        log(`切到空间页失败（${e.message}），继续用首页通道`, 'dim');
      }
    }

    const me = await bgWithRetry('self', {}, 3);
    state.me = { ...me, isLogin: !!me.isLogin };
    renderAccount();
    if (!me.isLogin) {
      log('未登录：请先在这个浏览器里登录 B 站，然后重试', 'err');
      toast('未登录 B 站，请先登录', 'err');
      return;
    }
    log(`已连接：${me.uname}（UID ${me.mid}）`, 'ok');
    await bg('config', { interval: speed.interval, concurrency: speed.concurrency });

    /* ---- 阶段 1/2：关注列表（优先复用本地缓存，避免每次都翻 30 多页） ---- */
    setPhase('阶段 1/2 读取关注列表');

    const forceFollow = state.forceFollowRefresh;
    state.forceFollowRefresh = false;

    let followRecord = null;
    const cachedFollow = ttlH !== 0 && !forceFollow ? await cacheGetFollowings() : null;
    const cacheFresh = cachedFollow && (ttlH < 0 || Date.now() - cachedFollow.ts < ttlH * 3600e3);

    if (cacheFresh) {
      followRecord = cachedFollow;
      const mins = Math.max(1, Math.round((Date.now() - cachedFollow.ts) / 60000));
      log(
        `复用本地关注列表：${cachedFollow.list.length} 个 UP（${mins} 分钟前拉的，省掉 ${cachedFollow.pages || 30} 次翻页请求）`,
        'dim'
      );
      setProgress(1, 1, `已复用关注列表 ${cachedFollow.list.length} 个`);
    } else {
      setProgress(0, 0, '阶段 1/2 · 读取关注列表…');
      const collected = await collectFollowings({
        ps: 50,
        delay: speed.pageDelay,
        shouldStop: () => !state.running,
        fetchPage: (page) =>
          bgWithRetry('followings', { pn: page, ps: 50 }, 4, (attempt, err) => {
            log(`第 ${page} 页失败（${err.message}），第 ${attempt} 次重试…`, 'dim');
            setProgress(0, 0, `读取关注列表 · 第 ${page} 页重试 ${attempt}/3`);
          }),
        onProgress: ({ page, got, total }) => {
          tick();
          setProgress(got, total || got, total ? `读取关注列表 ${got}/${total} · 第 ${page} 页` : `读取关注列表 ${got} · 第 ${page} 页`);
        },
      });

      collected.warnings.forEach((w) => log(`⚠ ${w}`, 'err'));
      if (!collected.list.length) throw new Error('没读到任何关注，请确认数据通道页已登录 B 站');
      log(
        `关注列表读取完成：${collected.list.length} 个 UP · ${collected.pages} 页${collected.incomplete ? '（接口未给全，已尽量取）' : ''}`,
        'ok'
      );

      followRecord = { list: collected.list, total: collected.total, pages: collected.pages, ts: Date.now() };
      cachePutFollowings(followRecord); // 写失败不影响主流程
    }

    state.ups = followRecord.list.map((u) => {
      const rawTag = u.tag;
      const firstTag = Array.isArray(rawTag) ? rawTag[0] : rawTag;
      const origTag = firstTag == null || !Number.isFinite(Number(firstTag)) ? 0 : Number(firstTag);
      const special = Array.isArray(rawTag) ? rawTag.some((t) => Number(t) === -10) : origTag === -10;
      return { ...u, videos: [], origTag, special };
    });
    state.results = [];
    state.overrides = {};

    /* ---- 阶段 2/2：逐个 UP 抓视频 ---- */
    let targets = state.ups;
    if (limitUps > 0 && state.ups.length > limitUps) {
      targets = state.ups.slice(0, limitUps);
      state.ups.slice(limitUps).forEach((u) => (u.skipped = true));
      log(`按上限只抓前 ${limitUps} 个，剩余 ${state.ups.length - limitUps} 个未抓取`, 'dim');
    }
    setPhase('阶段 2/2 抓取视频');
    setProgress(0, targets.length, `阶段 2/2 · 开始抓取 ${targets.length} 个 UP 的视频…`);

    /* ---- 2. 逐个 UP 抓视频 + 标签 ---- */
    let cursor = 0;
    let ok = 0;
    let fail = 0;
    let cached = 0;
    let videoCount = 0;
    let done = 0;
    let sysFail = 0;          // 连续异常计数：判断是不是系统性故障
    let abortReason = '';
    const totalUps = targets.length;
    const startedAt = Date.now();

    const worker = async () => {
      while (state.running && !abortReason) {
        if (state.cooldownUntil > Date.now()) {
          const left = Math.ceil((state.cooldownUntil - Date.now()) / 1000);
          setProgress(done, totalUps, `风控冷却中 · 剩 ${left}s · 已完成 ${done}/${totalUps}`);
          await sleep(1000);
          continue;
        }
        const i = cursor++;
        if (i >= totalUps) return;
        const up = targets[i];
        const shortName = String(up.uname || up.mid).slice(0, 12);

        try {
          let videos = null;
          let cachedAt = 0;
          if (ttlH > 0) {
            const hit = await cacheGet(up.mid);
            if (hit && hit.videos?.length && (ttlH < 0 || (ttlH > 0 && Date.now() - hit.ts < ttlH * 3600e3))) {
              videos = hit.videos;
              cachedAt = hit.ts;
            }
          }
          if (videos?.length) {
            up.videos = videos;
            up.fetchedAt = cachedAt || Date.now();
            up.cached = true;
            cached++;
            ok++;
          } else {
            const t0 = Date.now();
            // 硬超时兜底：无论通道页怎么卡，单个 UP 到点就放弃，保证整体能推进
            const r = await withDeadline(
              bgWithRetry('upVideos', { mid: up.mid, recentN, hotN, withTname, mode: effMode(), tagLimit: effTagLimit() }, 2),
              UP_DEADLINE,
              `单个 UP 超时（>${Math.round(UP_DEADLINE / 1000)}s）`
            );
            const cost = Date.now() - t0;
            up.videos = r.videos;
            up.fetchedAt = Date.now();
            up.fetchErrors = r.errors;
            if (cost > 10000) log(`⏱ ${up.uname}：用时 ${(cost / 1000).toFixed(1)}s`, 'dim');
            const tagErr = (r.errors ?? []).filter((x) => /^标签获取失败/.test(x.message ?? '')).length;
            if (r.tagsSkipped && !state.tagDownWarned) {
              state.tagDownWarned = true;
              log('⚠ 视频标签接口被限流，已临时切到「仅标题/分区」模式，分类精度会下降', 'err');
            } else if (tagErr >= 3) {
              log(`△ ${up.uname}：${tagErr} 个视频标签没取到，仅按标题/分区判断`, 'dim');
            }
            // 缓存写失败不影响主流程，故不 await
            cachePut({ mid: up.mid, uname: up.uname, face: up.face, origTag: up.origTag, videos: r.videos, ts: Date.now() });
            if (r.videos.length) ok++;
            else {
              fail++;
              log(`△ ${up.uname}：没有取到视频`, 'dim');
            }
          }
          videoCount += up.videos.length;
          sysFail = 0;
        } catch (e) {
          up.videos = [];
          up.fetchError = e.message;
          fail++;
          sysFail++;
          log(`× ${up.uname}：${e.message}${e.code ? `（${e.code}）` : ''}`, 'err');

          // 出现超时说明本机到 B 站的链路已经开始被限，主动降速，别等熔断
          if (!state.slowdown && [-992, -995, -998].includes(e.code)) {
            state.slowdown = true;
            const slower = { interval: Math.min(900, Math.round(speed.interval * 1.8)), concurrency: 2 };
            bg('config', slower, 15000).catch(() => {});
            log(`⚠ 检测到请求超时，已自动降速到 间隔 ${slower.interval}ms / 并发 ${slower.concurrency}`, 'err');
          }

          if (e.code === -412) {
            sysFail = 0; // IP 级风控不算代码失败
            state.cooldowns += 1;
            if (state.cooldowns > 3) {
              abortReason = '连续 4 次触发 IP 级风控（-412），已停止。建议等 30 分钟后再「继续抓取」';
              state.running = false;
            } else {
              state.cooldownUntil = Date.now() + COOLDOWN_MS;
              if (!state.liteMode) {
                state.liteMode = true;
                log('已自动降级到「省流」模式（每 UP 约 4 请求）继续跑完剩余部分', 'err');
              }
              log(`⚠ 触发 IP 风控（-412），冷却 90s 后继续 · 第 ${state.cooldowns} 次`, 'err');
            }
          }

          // 风控类错误（含 -352/-412/-799，P1-12）：自动把通道切到自己的空间页再试
          if (!state.autoSwitched && isRiskCode(e.code) && state.me?.mid) {
            state.autoSwitched = true;
            bg('switchChannel', { mid: state.me.mid }, 90000).catch(() => {});
            log('检测到风控，已自动切换数据通道到你自己的空间页', 'err');
          }

          if (sysFail >= 6) {
            abortReason = `连续 ${sysFail} 次请求失败（最后：${e.message}），已自动停止以免触发风控`;
            state.running = false;
          }
        }
        done++;
        tick();
        const elapsed = (Date.now() - startedAt) / 1000;
        const eta = done > 3 ? Math.ceil(((totalUps - done) * elapsed) / done) : 0;
        const per = done > 0 ? (elapsed / done).toFixed(1) : '—';
        setProgress(done, totalUps, `${done}/${totalUps} · ${shortName} · ${per}s/个 · 剩约 ${eta}s`);
        renderStats({ ok, fail, videos: videoCount, cached });
      }
    };

    await Promise.all(Array.from({ length: speed.pool }, worker));

    state.fetchedAt = Date.now();
    await chrome.storage.local.set({ bf_meta: { me: state.me, fetchedAt: state.fetchedAt } });
    renderCacheStat((await cacheAll()).length);
    renderFollowStat();

    if (abortReason) {
      log(`已自动停止：${abortReason}`, 'err');
      setProgress(done, totalUps, '已自动停止');
      toast(abortReason, 'err');
    } else if (!state.running) {
      log(`已停止：完成 ${done}/${totalUps}。已抓取的已缓存，再点「继续抓取」可接着跑`, 'dim');
      setProgress(done, totalUps, '已停止');
    } else {
      log(`抓取完成：成功 ${ok} · 失败 ${fail} · 视频 ${videoCount}`, 'ok');
      setProgress(1, 1, `完成 · ${done} 个 UP`);
      if (fail > 0 && fail / Math.max(1, totalUps) > 0.3) {
        toast('失败比例偏高，建议切「保守」速度或换数据通道后重试', 'err');
      } else {
        toast('抓取完成');
      }
    }

    unlockSteps();
    updateEstimate();
    if (state.ups.some((u) => u.videos?.length)) {
      goStep(2);
      renderCategoryPreview();
    }
  } catch (e) {
    log(`抓取失败：${e.message}${e.code ? `（${e.code}）` : ''}`, 'err');
    toast(e.message, 'err');
    setProgress(0, 0, '失败');
  } finally {
    state.running = false;
    stopWatchdog();
    setFetchUi(false);
    updateFetchButton();
    unlockSteps();
  }
}

/* ============================ 分类标准 ============================ */

function renderCategoryPreview() {
  const cats = parseCategories($('#catInput').value);
  const box = $('#catPreview');
  if (!cats.length) {
    box.innerHTML = '<span class="muted">还没有定义分类</span>';
    $('#catSummary').textContent = '';
    return;
  }
  box.innerHTML = cats
    .map((c) => {
      const tooLong = c.name.length > MAX_NAME_LEN;
      return `<span class="cat-mini ${tooLong ? 'invalid' : ''}">${esc(c.name)}<i>${c.keywords.length} 词${tooLong ? ' · 名称超长' : ''}</i></span>`;
    })
    .join('');
  const warn = cats.length > MAX_GROUPS ? ` · 超过经验值 ${MAX_GROUPS} 个，建组可能被 B 站拒绝` : '';

  // 分类名互相包含时，同一条标签只会归属更具体的那个，提前说清楚避免困惑
  const overlaps = new Set();
  for (const a of cats) {
    for (const b of cats) {
      if (a === b) continue;
      const na = norm(a.name);
      const nb = norm(b.name);
      if (na && nb && na !== nb && nb.includes(na)) overlaps.add(`「${a.name}」⊂「${b.name}」`);
    }
  }
  const overlapTip = overlaps.size
    ? ` · 名称互相包含：${[...overlaps].slice(0, 3).join('、')}，同一条标签会归属更具体的那个`
    : '';
  $('#catSummary').textContent = `共 ${cats.length} 个分类${warn}${overlapTip}`;
}

function renderCandChips() {
  const box = $('#candChips');
  if (!state.candidates.length) {
    box.innerHTML = '<span class="muted">没有候选，试试降低「至少覆盖 UP 数」或先抓取数据</span>';
    $('#candCount').textContent = '0 个候选';
    return;
  }
  box.innerHTML = state.candidates
    .map((c) => {
      const on = state.selectedGroups.has(c.tag);
      const subs =
        c.kind === 'group' && c.subTags.length
          ? `<div class="sub-chips">
              <span class="sub-hint">细分：</span>
              ${c.subTags
                .map((x) => {
                  const key = `${c.tag}|${x.tag}`;
                  const son = state.selectedSplits.has(key);
                  return `<button class="subchip ${son ? 'on' : ''}" data-group="${esc(c.tag)}" data-sub="${esc(x.tag)}" title="把「${esc(x.tag)}」单独拆成一类">${esc(x.tag)}<i>${x.count}</i></button>`;
                })
                .join('')}
            </div>`
          : '';
      return `<div class="cand-block">
        <button class="chip ${on ? 'on' : ''}" data-tag="${esc(c.tag)}" title="覆盖 ${c.upCount} 个 UP / ${c.videoCount} 个视频&#10;热度 ${c.heat}">${esc(c.tag)} <small>${c.upCount} UP</small>${c.kind === 'single' ? '<em>散标签</em>' : ''}</button>
        ${subs}
      </div>`;
    })
    .join('');
  $('#candCount').textContent = `${state.candidates.length} 个候选 · 已选 ${state.selectedGroups.size} 类${
    state.selectedSplits.size ? ` / 拆出 ${state.selectedSplits.size} 个细分` : ''
  }`;
  $('#btnUseCands').disabled = state.selectedGroups.size === 0 && state.selectedSplits.size === 0;
}

async function doExtract() {
  const ups = state.ups.filter((u) => u.videos?.length);
  if (!ups.length) return toast('先抓取数据', 'err');
  const minUp = Math.max(1, Number($('#minCoverage').value) || 2);
  $('#btnExtract').disabled = true;
  try {
    const { candidates } = extractCandidates(ups, { minUpCoverage: minUp, maxTags: 40 });
    state.candidates = candidates;
    state.selectedGroups = new Set(candidates.slice(0, 8).map((c) => c.tag));
    state.selectedSplits = new Set();
    renderCandChips();
    log(`候选提取完成：${candidates.length} 个（覆盖门槛 ${minUp} 个 UP）`, 'ok');
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    $('#btnExtract').disabled = false;
  }
}

function fillManual(cats) {
  $('#catInput').value = cats.map((c) => `${c.name}: ${c.keywords.join(', ')}`).join('\n');
  switchMode('manual');
  renderCategoryPreview();
  saveSettings();
}

function useCands() {
  const splits = [...state.selectedSplits].map((k) => {
    const [group, sub] = k.split('|');
    return { group, sub };
  });
  const cats = categoriesFromSelection({ groups: [...state.selectedGroups], splits });
  if (!cats.length) return;
  fillManual(cats);
  toast(`已生成 ${cats.length} 个分类，可继续手动调整关键词`);
}

function switchMode(mode) {
  $$('.tab').forEach((t) => t.classList.toggle('is-active', t.dataset.mode === mode));
  $$('.tabpane').forEach((p) => p.classList.toggle('is-active', p.dataset.pane === mode));
}

function renderPresetChips() {
  $('#presetChips').innerHTML = PRESETS.map(
    (p) => `<button class="chip" data-preset="${esc(p.name)}">${esc(p.name)} <small>${p.keywords.length} 词</small></button>`
  ).join('');
}

function doClassify() {
  const cats = parseCategories($('#catInput').value);
  if (!cats.length) return toast('请先定义至少一个分类', 'err');

  const valid = cats.filter((c) => c.name.length <= MAX_NAME_LEN);
  if (valid.length < cats.length) toast(`${cats.length - valid.length} 个分类名称超过 ${MAX_NAME_LEN} 字，写回时会被跳过`, 'err');

  state.categories = valid;
  const threshold = Number($('#threshold').value) / 100;
  // 被「抓取上限」跳过的 UP 不参与分类，避免混进「未抓到视频」虚增数字
  const targets = state.ups.filter((u) => !u.skipped);
  state.results = classifyAll(targets, valid, { threshold, multi: $('#multiLabel').checked });
  state.overrides = {};
  state.currentGroup = '__all__';

  const okCount = state.results.filter((r) => r.status === 'ok').length;
  log(`分类完成：${okCount} 个 UP 已归类，${state.results.length - okCount} 个未归类`, 'ok');
  renderResults();
  unlockSteps();
  goStep(3);
  toast(`分类完成：${okCount}/${state.results.length} 已归类`);
}

/* ============================ 结果渲染 ============================ */

function effectivePrimary(r) {
  return state.overrides[r.mid] ?? r.primary;
}

function currentGroups() {
  const mapped = state.results.map((r) => {
    const ov = state.overrides[r.mid];
    const primary = ov ?? r.primary;
    // 与桌面端对齐：保留副分类参与分组，写回阶段由 buildWritePlan + primaryOf 统一一对一裁决（P1-10）
    const categories = ov ? [ov] : [r.primary, ...(r.secondary ?? [])].filter(Boolean);
    return { ...r, primary, categories };
  });
  return groupResults(mapped);
}

function buildExtensionWritePlan() {
  const primaryOf = new Map(state.results.map((r) => [Number(r.mid), effectivePrimary(r)]));
  return buildWritePlan(currentGroups(), state.biliGroups, null, { primaryOf });
}

function renderResults() {
  const groups = currentGroups();
  const total = state.results.length;

  $('#groupNav').innerHTML =
    `<button class="gnav-item ${state.currentGroup === '__all__' ? 'on' : ''}" data-group="__all__">
       全部 <span class="n">${total}</span></button>` +
    groups
      .map(
        (g) => `<button class="gnav-item ${state.currentGroup === g.name ? 'on' : ''} ${g.name === '未分类' || g.name === '未抓到视频' ? 'undefined' : ''}" data-group="${esc(g.name)}">
          ${esc(g.name)} <span class="n">${g.items.length}</span></button>`
      )
      .join('');

  renderCards();
}

function renderCards() {
  const groups = currentGroups();
  const q = $('#search').value.trim().toLowerCase();
  const sortBy = $('#sortBy').value;

  let items = groups.filter((g) => state.currentGroup === '__all__' || g.name === state.currentGroup).flatMap((g) => g.items);
  if (q) {
    items = items.filter((r) => {
      const s = r.scores[0];
      const hay = [r.uname, r.primary, ...(s?.matchedTags ?? [])].join(' ').toLowerCase();
      return hay.includes(q);
    });
  }
  items.sort((a, b) => {
    if (sortBy === 'name') return String(a.uname).localeCompare(String(b.uname), 'zh');
    return (b.scores[0]?.conf ?? 0) - (a.scores[0]?.conf ?? 0);
  });

  if (!items.length) {
    $('#cards').innerHTML = '<div class="empty">没有匹配的 UP</div>';
    return;
  }

  const opts = [...state.categories.map((c) => c.name), '未分类'];
  $('#cards').innerHTML = items
    .map((r) => {
      const top = r.scores[0];
      const conf = top?.conf ?? 0;
      const primary = effectivePrimary(r) ?? '未分类';
      const isManual = state.overrides[r.mid] !== undefined;
      const tags = top?.matchedTags ?? [];
      const videos = top?.matchedVideos ?? [];
      const totalVideos = state.ups.find((u) => u.mid === r.mid)?.videos?.length ?? 0;
      return `
      <article class="up-card" data-mid="${r.mid}">
        <div class="up-head">
          ${r.face ? `<img class="avatar" src="${esc(r.face)}" alt="" loading="lazy">` : '<div class="avatar placeholder"></div>'}
          <div style="min-width:0">
            <div class="up-name">${esc(r.uname)}</div>
            <div class="up-sub">UID ${esc(r.mid)} · ${r.status === 'nodata' ? '无视频数据' : `${totalVideos} 个视频`}</div>
          </div>
        </div>

        <div class="hit-tags">
          <span class="badge">${esc(primary)}</span>
          ${(r.secondary ?? []).map((s) => `<span class="badge ghost">${esc(s)}</span>`).join('')}
          ${isManual ? '<span class="badge warn">已手动调整</span>' : ''}
        </div>

        ${conf ? `<div class="conf-row"><span>置信度</span><div class="conf-bar"><i class="${conf < 0.4 ? 'low' : ''}" style="width:${Math.round(conf * 100)}%"></i></div><b>${conf.toFixed(2)}</b></div>` : ''}

        ${tags.length ? `<div class="hit-tags">${tags.slice(0, 6).map((t) => `<span class="hit-tag">${esc(t)}</span>`).join('')}</div>` : ''}

        ${videos.length
          ? `<button class="toggle-videos" data-toggle="1">命中 ${videos.length} 个视频 ▾</button>
             <div class="video-list">
               ${videos.slice(0, 10).map((v) => `<div class="video-item"><span>${esc(v.title)}</span><em>${fmtNum(v.play)} 播放${v.source === 'recent' ? ' · 最新' : ''}</em></div>`).join('')}
             </div>`
          : ''}

        <div class="up-foot">
          <select data-mid="${r.mid}">
            ${opts.map((o) => `<option ${o === primary ? 'selected' : ''}>${esc(o)}</option>`).join('')}
          </select>
          <a class="toggle-videos" href="https://space.bilibili.com/${r.mid}/upload/video" target="_blank" rel="noreferrer">打开空间 ↗</a>
        </div>
      </article>`;
    })
    .join('');
}

/* ============================ 导出 ============================ */

function download(name, content, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}

function exportJson() {
  const data = state.results.map((r) => ({
    mid: r.mid,
    uname: r.uname,
    face: r.face,
    category: effectivePrimary(r) ?? '未分类',
    secondary: r.secondary ?? [],
    confidence: r.scores[0]?.conf ?? 0,
    reason: r.reason,
    matchedTags: r.scores[0]?.matchedTags ?? [],
    videos: (state.ups.find((u) => u.mid === r.mid)?.videos ?? []).map((v) => ({
      bvid: v.bvid,
      title: v.title,
      play: v.play,
      tags: v.tags,
      source: v.source,
    })),
  }));
  download(`bili-following-${Date.now()}.json`, JSON.stringify({ exportedAt: new Date().toISOString(), categories: state.categories, items: data }, null, 2), 'application/json');
  toast('已导出 JSON');
}

function exportCsv() {
  const rows = [['mid', 'UP名', '分类', '副分类', '置信度', '命中标签', '空间地址']];
  for (const r of state.results) {
    rows.push([
      r.mid,
      r.uname,
      effectivePrimary(r) ?? '未分类',
      (r.secondary ?? []).join('/'),
      (r.scores[0]?.conf ?? 0).toFixed(2),
      (r.scores[0]?.matchedTags ?? []).slice(0, 8).join('/'),
      `https://space.bilibili.com/${r.mid}/upload/video`,
    ]);
  }
  const csv = '\ufeff' + rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\r\n');
  download(`bili-following-${Date.now()}.csv`, csv, 'text/csv;charset=utf-8');
  toast('已导出 CSV');
}

/* ============================ 写回分组 ============================ */

let writePlan = null;
let wbLines = []; // 写回日志，重渲染后要能回填


async function openWriteback() {
  if (!state.results.length) return toast('先完成分类', 'err');
  wbLines = [];
  openDrawer();
  $('#drawerBody').innerHTML = '<p class="muted">正在读取现有分组…</p>';
  $('#drawerFoot').innerHTML = '';
  try {
    state.biliGroups = await bg('groups');
  } catch (e) {
    $('#drawerBody').innerHTML = `<div class="notice danger">读取分组失败：${esc(e.message)}<br>写回前必须先读到现有分组，否则不知道哪些分类能复用、哪些要新建。</div>`;
    return;
  }
  writePlan = buildExtensionWritePlan();
  renderDrawer();
}

function renderDrawer() {
  const existing = state.biliGroups;
  const plan = finalize(writePlan.rows, existing);
  writePlan = plan;
  const undoInfo = countUndoable(state.lastWriteback ?? []);
  // 只拦"没东西可做"和"组名非法"。分组数量上限不拦 —— 那是经验值，交给接口判定
  const blocked = plan.invalidNames.length > 0 || !plan.canRun;

  const rows = plan.rows
    .map(
      (p, i) => `
      <div class="map-row">
        <div class="from">${esc(p.category)}<small>${p.count} 个 UP${p.invalid ? ' · 名称超长' : ''}</small></div>
        <select data-idx="${i}">
          <option value="skip" ${p.skip ? 'selected' : ''}>不写回</option>
          <option value="new" ${!p.skip && p.target === 'new' ? 'selected' : ''}>＋ 新建同名分组</option>
          ${existing
            .map(
              (g) =>
                `<option value="${g.tagid}" ${!p.skip && String(p.target) === String(g.tagid) ? 'selected' : ''}>→ ${esc(g.name)}（${g.count}）</option>`
            )
            .join('')}
        </select>
      </div>`
    )
    .join('');

  $('#drawerBody').innerHTML = `
    <div class="notice">
      <b>写回会真的修改你 B 站的关注分组。</b><br>
      · 一个 UP 只能属于一个分组，写入即「移动」，会覆盖它原来的分组<br>
      · 组名 ≤ ${MAX_NAME_LEN} 字；分组数量有上限但数字随账号变化（经验值 ${MAX_GROUPS} 个，超了建组会被拒）<br>
      · 每批 ${BATCH_SIZE} 个、间隔 ${BATCH_DELAY / 1000}s，中断后可点「撤销」回滚<br>
      · 特别关注（-10）的 UP 会一起写回，和普通分组并存
    </div>
    ${plan.overSoftLimit ? `<div class="notice warn">分组数会变成 <b>${plan.afterCount}</b> 个，超过经验值 ${MAX_GROUPS} 个 —— 仍可执行，但新建分组可能被 B 站拒绝。真被拒会在建组处中断，已完成的可以撤销。</div>` : ''}
    ${undoInfo.special ? `<div class="notice warn">上次写回有 <b>${undoInfo.special}</b> 个 UP 原本在「特别关注」，撤销无法自动恢复，需要你手动处理。</div>` : ''}
    ${plan.invalidNames.length ? `<div class="notice danger">这些分类名超过 ${MAX_NAME_LEN} 字，无法建组：${plan.invalidNames.map(esc).join('、')}</div>` : ''}
    <div class="plan-line">现有分组 <b>${existing.length}</b> 个：${existing.map((g) => esc(g.name)).join('、') || '仅默认分组'}</div>
    <div class="plan-line">本次新建 <b>${plan.willCreate.length}</b> 个 → 完成后共 <b>${plan.afterCount}</b> 个分组</div>
    <div class="plan-line">本次移动 <b>${plan.moveCount}</b> 个 UP</div>
    <div class="divider"></div>
    ${rows}
    <label class="check" style="margin-top:14px">
      <input type="checkbox" id="wbConfirm" ${blocked ? 'disabled' : ''}>
      我确认执行写回，并了解会覆盖这些 UP 的现有分组
    </label>
    <div id="wbLog" class="muted" style="margin-top:12px;font-size:12px;line-height:1.9"></div>
  `;

  $('#drawerFoot').innerHTML = `
    <button class="btn ghost" id="wbCancel">取消</button>
    <button class="btn danger" id="wbUndo" ${undoInfo.undoable ? '' : 'disabled'}>撤销上次写回${undoInfo.undoable ? `（${undoInfo.undoable} 个）` : ''}</button>
    <button class="btn primary" id="wbRun" disabled>执行写回</button>
  `;

  $('#wbConfirm').addEventListener('change', (e) => {
    $('#wbRun').disabled = !e.target.checked;
  });
  renderWbLog();
  $$('#drawerBody select').forEach((sel) => {
    sel.addEventListener('change', (e) => {
      const idx = Number(e.target.dataset.idx);
      const val = e.target.value;
      writePlan.rows[idx].skip = val === 'skip';
      writePlan.rows[idx].target = val;
      renderDrawer();
    });
  });
  $('#wbCancel').addEventListener('click', closeDrawer);
  $('#wbUndo').addEventListener('click', undoWriteback);
  $('#wbRun').addEventListener('click', runWriteback);
}

function renderWbLog() {
  const box = $('#wbLog');
  if (!box) return;
  box.innerHTML = wbLines
    .map((l) => `<div class="${l.cls}">${esc(l.msg)}</div>`)
    .join('');
  box.scrollTop = box.scrollHeight;
}

function wbLog(msg, cls = '') {
  wbLines.push({ msg, cls });
  const box = $('#wbLog');
  if (!box) return;
  const line = document.createElement('div');
  if (cls) line.className = cls;
  line.textContent = msg;
  box.appendChild(line);
  box.scrollTop = box.scrollHeight;
}

async function runWriteback() {
  const plan = writePlan;
  if (!plan?.canRun) return toast('当前计划不可执行，请先处理提示项', 'err');
  const active = plan.rows.filter((r) => !r.skip);
  if (!active.length) return toast('没有要写回的分类', 'err');

  $('#wbRun').disabled = true;
  $('#wbConfirm').disabled = true;
  $$('#drawerBody select').forEach((s) => (s.disabled = true));

  let aborted = false;
  try {
    // 执行流程与桌面版共用（src/writeback-flow.js），这里只注入 chrome 侧的调用
    const r = await runWritebackFlow(active, {
      createGroup: (name) => bg('createGroup', { name }),
      setGroup: (fids, tagid) => bg('setGroup', { fids, tagid }),
      getOrigTag: (mid) => {
        const t = state.ups.find((u) => u.mid === mid)?.origTag;
        return t != null && Number.isFinite(Number(t)) ? Number(t) : 0;
      },
      sleep,
      onLog: (msg, level) => wbLog(level === 'err' ? msg : `✓ ${msg}`, level === 'err' ? 'err' : 'ok'),
    });

    aborted = !r.ok;
    state.lastWriteback = r.undo;

    if (r.ok) {
      wbLog(`全部完成，共移动 ${r.moved} 个 UP`, 'ok');
      toast(`写回完成：${r.moved} 个 UP`);
    } else {
      wbLog(`· 已完成 ${r.completedRows}/${r.totalRows} 个分类，已移动 ${r.moved} 个`, 'err');
      toast(r.error?.message ?? '写回中断', 'err');
    }
  } catch (e) {
    aborted = true;
    wbLog(`× 中断：${e.message}`, 'err');
    toast(e.message, 'err');
  } finally {
    if (state.lastWriteback?.length) {
      await chrome.storage.local.set({ bf_undo: state.lastWriteback, bf_undo_at: Date.now() });
      if (aborted) wbLog('· 已完成的部分已记录，可点「撤销」回滚');
    }
    if (!aborted) {
      state.biliGroups = await bg('groups').catch(() => state.biliGroups);
      writePlan = buildExtensionWritePlan();
    }
    renderDrawer();
  }
}

async function undoWriteback() {
  if (state.undoRunning) return;
  const entries = state.lastWriteback ?? [];
  const info = countUndoable(entries);
  if (!info.undoable) {
    return toast(info.special ? '剩余记录均为「特别关注」，无法自动撤销，请手动处理' : '没有可撤销的记录', 'err');
  }
  if (
    !window.confirm(
      `确认把这 ${info.undoable} 个 UP 移回写回前的分组？` +
        (info.special ? `\n（另有 ${info.special} 个原本在「特别关注」，会跳过不自动恢复）` : '')
    )
  ) {
    return;
  }

  state.undoRunning = true;
  const btn = $('#wbUndo');
  if (btn) btn.disabled = true;
  try {
    // P1-13：接入共享层 runUndo / pruneUndoLog，与桌面版一致跳过 -10、过滤重复与非法项、支持中断续撤
    const r = await runUndo(entries, {
      setGroup: (fids, tagid) => bg('setGroup', { fids, tagid }),
      sleep,
      delayMs: BATCH_DELAY,
      onLog: (msg, level) => wbLog(msg, level === 'err' ? 'err' : level === 'warn' ? 'warn' : 'dim'),
    });
    const next = pruneUndoLog(state.lastWriteback, entries, r.consumed);
    if (next !== null) {
      state.lastWriteback = next.length ? next : null;
      if (next.length) {
        await chrome.storage.local.set({ bf_undo: next, bf_undo_at: Date.now() });
      } else {
        await chrome.storage.local.remove(['bf_undo', 'bf_undo_at']);
      }
    }
    if (r.ok) {
      wbLog(`撤销完成，已移回 ${r.restored} 个 UP`, 'ok');
      toast(`已撤销 ${r.restored} 个`);
    } else {
      wbLog(`× 撤销中断：${r.error?.message ?? '未知'}（已移回 ${r.restored}/${r.total}）`, 'err');
      toast('撤销中断', 'err');
    }
    renderDrawer();
  } catch (e) {
    wbLog(`× 撤销中断：${e.message}`, 'err');
    toast(e.message, 'err');
  } finally {
    state.undoRunning = false;
  }
}

/* ============================ 抽屉 / 弹窗 ============================ */

function openDrawer() {
  writePlan = null;
  $('#drawer').classList.add('on');
  $('#drawer').setAttribute('aria-hidden', 'false');
  $('#scrim').classList.add('on');
}
function closeDrawer() {
  $('#drawer').classList.remove('on');
  $('#drawer').setAttribute('aria-hidden', 'true');
  $('#scrim').classList.remove('on');
  writePlan = null;
}

async function runDiag() {
  $('#modalBody').innerHTML = '<p class="muted">正在逐项检查…</p>';
  $('#modal').classList.add('on');
  try {
    const { steps, me } = await bg('diag');
    $('#modalBody').innerHTML = steps
      .map(
        (s) => `<div class="diag-item ${s.ok ? 'ok' : 'bad'}">
          <span class="dot"></span>
          <div><div class="name">${esc(s.name)}</div><div class="detail">${esc(s.detail)}</div></div>
        </div>`
      )
      .join('');
    if (!me?.isLogin) {
      $('#modalBody').innerHTML += '<div class="notice danger" style="margin-top:14px">未检测到登录态。请在数据通道那个 bilibili 标签页里登录，然后重试。</div>';
    }
  } catch (e) {
    $('#modalBody').innerHTML = `<div class="notice danger">诊断失败：${esc(e.message)}</div>`;
  }
}

/* ============================ 初始化 ============================ */

async function restoreSession() {
  const cached = await cacheAll();
  if (!cached.length) {
    renderCacheStat(0);
    renderFollowStat();
    return;
  }
  renderCacheStat(cached.length);
  renderFollowStat();
  const { bf_meta: meta, bf_undo } = await chrome.storage.local.get(['bf_meta', 'bf_undo']);
  if (bf_undo?.length) state.lastWriteback = bf_undo;
  if (!meta?.fetchedAt) return;

  state.ups = cached.map((c) => ({
    mid: c.mid,
    uname: c.uname,
    face: c.face,
    videos: c.videos ?? [],
    origTag: c.origTag ?? 0,
    fetchedAt: c.ts ?? 0,
    cached: true,
  }));
  state.me = meta.me ?? null;
  state.fetchedAt = meta.fetchedAt;
  renderAccount();
  unlockSteps();
  updateFetchButton();
  log(`已载入本地缓存：${state.ups.length} 个 UP（${new Date(meta.fetchedAt).toLocaleString('zh-CN')}）`, 'dim');
}

function bindEvents() {
  $('#btnExportBundle').addEventListener('click', () => {
    if (!state.ups.length) return toast('还没有数据可导出', 'err');
    const bundle = buildBundle({
      account: state.me ? { mid: state.me.mid, uname: state.me.uname, face: state.me.face } : null,
      followings: state.ups.length
        ? {
            total: state.ups.length,
            ts: state.fetchedAt || 0,
            list: state.ups.map((u) => ({ mid: u.mid, uname: u.uname, face: u.face, sign: u.sign, tag: u.special ? [-10] : [] })),
          }
        : null,
      ups: state.ups,
      categories: state.categories,
      assignments: state.overrides,
      source: 'extension',
    });
    download(`bilifan-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(bundle, null, 2), 'application/json');
    toast(`已导出 ${bundle.ups.length} 个 UP`);
  });

  $('#btnImportBundle').addEventListener('click', () => $('#importFile').click());

  $('#importFile').addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const bundle = JSON.parse(await file.text());
      const v = validateBundle(bundle);
      if (!v.ok) throw new Error(v.error);

      const { data, stats } = mergeBundle(
        { ups: state.ups, categories: state.categories, assignments: state.overrides },
        bundle,
        { pruneAssignments: true, singleAssignment: true }
      );
      state.ups = Object.values(data.ups);
      if (data.categories?.length) {
        state.categories = data.categories;
        fillManual(data.categories);
      }
      state.overrides = data.assignments ?? {};
      if (stats.prunedAssignments) {
        log(
          `已自动清理 ${stats.prunedAssignments} 条不匹配当前分类标准的手动归属（${stats.staleAssignmentNames.join('、')}）`,
          'dim'
        );
      }

      for (const u of state.ups) {
        if (u.videos?.length) {
          cachePut({ mid: u.mid, uname: u.uname, face: u.face, origTag: u.origTag, videos: u.videos, ts: u.fetchedAt || Date.now() });
        }
      }
      renderCacheStat(state.ups.length);
      unlockSteps();
      updateFetchButton();
      log(`导入完成：新增 ${stats.addedUps} · 更新 ${stats.updatedUps} · 保留本地 ${stats.keptUps}`, 'ok');
      toast(`导入完成：新增 ${stats.addedUps} / 更新 ${stats.updatedUps}`);
    } catch (err) {
      log('导入失败：' + err.message, 'err');
      toast('导入失败：' + err.message, 'err');
    }
  });

  $('#btnFetch').addEventListener('click', startFetch);
  $('#btnStop').addEventListener('click', () => {
    state.running = false;
    $('#btnStop').disabled = true;
    setTimeout(() => ($('#btnStop').disabled = false), 1500);
  });
  $('#btnClearCache').addEventListener('click', async () => {
    if (!window.confirm('清空本地缓存？下次抓取会重新请求全部数据。')) return;
    await cacheClear();
    await cacheClearFollowings();
    await chrome.storage.local.remove(['bf_meta']);
    state.ups = [];
    state.results = [];
    state.overrides = {};
    state.candidates = [];
    $('#cards').innerHTML = '';
    $('#groupNav').innerHTML = '';
    renderCacheStat(0);
    goStep(1);
    unlockSteps();
    updateFetchButton();
    updateEstimate();
    toast('缓存已清空');
  });
  $('#btnRefreshFollow').addEventListener('click', async () => {
    await cacheClearFollowings();
    state.forceFollowRefresh = true;
    toast('下次「开始抓取」会重新翻页拉取关注列表');
  });

  $('#btnSwitchChannel').addEventListener('click', async () => {
    try {
      await bg('switchChannel', { mid: state.me?.mid });
      toast('已切换数据通道到你自己的空间页');
    } catch (e) {
      toast(e.message, 'err');
    }
  });

  $$('.step').forEach((s) => s.addEventListener('click', () => !s.disabled && goStep(Number(s.dataset.step))));

  $$('#modeTabs .tab').forEach((t) => t.addEventListener('click', () => switchMode(t.dataset.mode)));
  $('#catInput').addEventListener('input', () => {
    renderCategoryPreview();
    saveSettings();
  });
  $('#btnExtract').addEventListener('click', doExtract);
  $('#candChips').addEventListener('click', (e) => {
    const sub = e.target.closest('.subchip');
    if (sub) {
      const key = `${sub.dataset.group}|${sub.dataset.sub}`;
      if (state.selectedSplits.has(key)) state.selectedSplits.delete(key);
      else {
        state.selectedSplits.add(key);
        state.selectedGroups.add(sub.dataset.group); // 拆细分必须带上父类
      }
      renderCandChips();
      return;
    }
    const chip = e.target.closest('.chip');
    if (!chip) return;
    const tag = chip.dataset.tag;
    state.selectedGroups.has(tag) ? state.selectedGroups.delete(tag) : state.selectedGroups.add(tag);
    renderCandChips();
  });
  $('#btnSelectTop').addEventListener('click', () => {
    state.selectedGroups = new Set(state.candidates.slice(0, 8).map((c) => c.tag));
    state.selectedSplits = new Set();
    renderCandChips();
  });
  $('#btnUseCands').addEventListener('click', useCands);

  $('#presetChips').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    chip.classList.toggle('on');
    $('#btnUsePresets').disabled = !$$('#presetChips .chip.on').length;
  });
  $('#btnUsePresets').addEventListener('click', () => {
    const picked = $$('#presetChips .chip.on').map((c) => c.dataset.preset);
    fillManual(PRESETS.filter((p) => picked.includes(p.name)).map((p) => ({ name: p.name, keywords: p.keywords })));
    toast(`已生成 ${picked.length} 个分类`);
  });

  $('#threshold').addEventListener('input', () => {
    syncThresholdLabel();
    saveSettings();
  });
  $('#btnTplFill').addEventListener('click', () => {
    $('#catInput').value = `游戏: 单机, 实况, 攻略, 原神, 我的世界\n科技数码: 手机, 评测, 装机, 编程, ai\n美食: 美食, 探店, 做饭\n生活: vlog, 日常, 旅行`;
    renderCategoryPreview();
    saveSettings();
  });
  $('#btnClassify').addEventListener('click', doClassify);

  $('#groupNav').addEventListener('click', (e) => {
    const btn = e.target.closest('.gnav-item');
    if (!btn) return;
    state.currentGroup = btn.dataset.group;
    renderResults();
  });
  $('#search').addEventListener('input', renderCards);
  $('#sortBy').addEventListener('change', renderCards);

  $('#cards').addEventListener('click', (e) => {
    const toggle = e.target.closest('[data-toggle]');
    if (toggle) {
      const list = toggle.parentElement.querySelector('.video-list');
      list.classList.toggle('open');
      toggle.textContent = list.classList.contains('open') ? `收起视频 ▴` : `命中 ${list.children.length} 个视频 ▾`;
      return;
    }
  });
  $('#cards').addEventListener('change', (e) => {
    const sel = e.target.closest('select[data-mid]');
    if (!sel) return;
    const mid = Number(sel.dataset.mid);
    const val = sel.value;
    const orig = state.results.find((r) => r.mid === mid)?.primary;
    if (!orig || val === orig) delete state.overrides[mid];
    else {
      state.overrides[mid] = val;
      // 在分类筛选下改组会让卡片移出当前视图，给个反馈避免误以为没生效
      toast(`已改为「${val}」`);
    }
    renderResults();
  });

  $('#btnExportJson').addEventListener('click', exportJson);
  $('#btnExportCsv').addEventListener('click', exportCsv);
  $('#btnWriteback').addEventListener('click', openWriteback);

  $('#btnDiag').addEventListener('click', runDiag);
  $('#versionPill')?.addEventListener('click', showAbout);
  $('#btnCloseDrawer').addEventListener('click', closeDrawer);
  $('#scrim').addEventListener('click', closeDrawer);
  $('#btnCloseModal').addEventListener('click', () => $('#modal').classList.remove('on'));
  $('#modal').addEventListener('click', (e) => {
    if (e.target.id === 'modal') $('#modal').classList.remove('on');
  });

  ['recentN', 'hotN', 'limitUps', 'fetchMode', 'speed', 'cacheTtl', 'withTname', 'multiLabel', 'minCoverage'].forEach((id) => {
    const el = document.getElementById(id);
    el?.addEventListener('change', saveSettings);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeDrawer();
      $('#modal').classList.remove('on');
    }
  });
}

(async function init() {
  watchExtensionReload();
  renderVersion();
  renderPresetChips();
  bindEvents();
  await loadSettings();
  await restoreSession();
  renderCategoryPreview();
  updateEstimate();
  if (new URLSearchParams(window.location.search).get('diag') === '1') runDiag();
  // 页面稳定运行 5 秒后清掉自动刷新计数，避免持久故障导致无限刷新
  setTimeout(() => {
    try {
      window.sessionStorage.removeItem('bf_auto_reload');
    } catch {}
  }, 5000);
})();
