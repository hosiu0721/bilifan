/**
 * ui-core.js — 桌面版工作台核心状态、请求通道、状态渲染与抓取控制
 */

export const $ = (s) => document.querySelector(s);
export const $$ = (s) => [...document.querySelectorAll(s)];
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const fmtNum = (n) => (n >= 10000 ? `${(n / 10000).toFixed(1)}万` : String(n));
export const fmtDate = (ts) => {
  const d = new Date(ts * 1000);
  const now = Date.now();
  const days = Math.floor((now - d.getTime()) / 86400000);
  if (days <= 0) return '今天';
  if (days < 30) return `${days} 天前`;
  if (days < 365) return `${Math.floor(days / 30)} 个月前`;
  return `${(days / 365).toFixed(1)} 年前`;
};
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** 防 CSV 公式注入（P2-20）：单元格以 = + - @ 或制表/回车开头时前置单引号 */
export function csvCell(v) {
  let s = String(v ?? '');
  if (/^[\t\r ]*[=+\-@]|^[\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
}

// 分组软上限、组名上限、风控码均由服务端从 src/plan.js 与 src/retry-policy.js 下发（/api/status.limits）
export const limitMaxGroups = () => state.limits.maxGroups;
export const limitMaxNameLen = () => state.limits.maxNameLen;
export const isRiskCode = (code) => state.limits.riskCodes.includes(Number(code));

export const state = {
  status: null,
  presets: [],
  limits: { maxGroups: Infinity, maxNameLen: Infinity, riskCodes: [] },
  results: [],
  groups: [],
  categories: [],
  candidates: [],
  selectedGroups: new Set(),
  selectedSplits: new Set(),
  merges: new Map(), // 候选 from → 目标分类 to
  currentGroup: '__all__',
  pollTimer: null,
  tidsTimer: null,
  tidsStarting: false,
  classifying: false,
  refetchAllRunning: false,
  undoRunning: false,
  dataReqId: 0,
  resultsReqId: 0,
  saveCatChain: Promise.resolve(),
  page: 1,
  pageSize: 50,
  sort: 'conf',
  desc: true, // 默认倒序：置信度高的、最新的、粉丝多的在前
  goneMode: 'group',
  dataPage: 1,
  dataFilter: 'all',
  dataResult: null,
  writePlan: null,
  wbLines: [],
};

const hooks = {
  onEnterData: () => {},
  onCrawlDone: async () => {},
};

export function setCoreHooks(next) {
  Object.assign(hooks, next);
}

/* ============================ 基础 ============================ */

export async function api(path, body) {
  // 桌面版走 IPC（preload 注入），浏览器/无头模式退回 HTTP
  if (globalThis.bili?.api) {
    const res = await globalThis.bili.api(path, body ?? null);
    if (!res || res.ok !== true) {
      const e = new Error(res?.error?.message || '请求失败');
      e.code = res?.error?.code;
      throw e;
    }
    return res.data;
  }
  // HTTP 模式下服务端可能要求令牌（BF_TOKEN）；入口页会把值注入到这个 meta
  const token = document.querySelector('meta[name="bf-token"]')?.content || '';
  const headers = {};
  if (token && token !== '__BF_TOKEN__') headers['X-BF-Token'] = token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json();
  if (!json.ok) {
    const e = new Error(json.error?.message || '请求失败');
    e.code = json.error?.code;
    throw e;
  }
  return json.data;
}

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
  line.textContent = `[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${msg}`;
  list.appendChild(line);
  while (list.children.length > 300) list.removeChild(list.firstChild);
  list.scrollTop = list.scrollHeight;
  $('#logCount').textContent = `(${list.children.length})`;
}

export function goStep(n) {
  if (n === 2) hooks.onEnterData();
  $$('.panel').forEach((p) => p.classList.toggle('is-active', p.id === `panel-${n}`));
  $$('.step').forEach((s) => {
    const idx = Number(s.dataset.step);
    s.classList.toggle('is-active', idx === n);
    s.classList.toggle('done', idx < n);
  });
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

/* ============================ 状态渲染 ============================ */

export function renderAccount() {
  const acc = state.status?.account;
  const ch = state.status?.channel ?? {};
  const box = $('#accountBox');
  if (!acc?.mid) {
    box.innerHTML = `<div class="avatar placeholder"></div>
      <div><strong>未连接账号</strong><p class="muted">点「启动通道」，首次使用再点「登录 B 站」，登录一次即可</p></div>`;
    $('#accountPill').className = 'pill';
    $('#accountPill').textContent = '未连接';
  } else {
    box.innerHTML = `
      ${acc.face ? `<img class="avatar" src="${esc(acc.face)}" alt="">` : '<div class="avatar placeholder"></div>'}
      <div><strong>${esc(acc.uname)}</strong><p class="muted">UID ${esc(acc.mid)}</p></div>`;
    $('#accountPill').className = 'pill ok';
    $('#accountPill').textContent = acc.uname;
  }
  const pill = $('#channelPill');
  pill.className = `pill ${ch.loaded && ch.loggedIn ? 'ok' : ch.error ? 'err' : 'warn'}`;
  pill.textContent = ch.loaded ? (ch.loggedIn ? '通道已就绪' : '通道已启动 · 未登录') : '通道未启动';
  pill.title = ch.error || '点击启动数据通道';
}

export function renderStats() {
  const s = state.status?.stats;
  if (!s) return;
  // 迁移失败的会话里所有 UP 都显示「0 个视频」，挂红色提示避免误写回（P1-1 残留⑤）
  const warn = $('#migrateWarn');
  if (warn) {
    const err = state.status?.migrateError;
    warn.hidden = !err;
    warn.textContent = err ? `数据迁移失败：${err}。视频列表暂不可用，请勿写回。` : '';
  }
  $('#cacheStat').innerHTML = `<span class="kv">已收录 <b>${s.ups}</b> 个 UP · 有视频 <b>${s.withVideos}</b></span>`;
  const at = s.followingsAt ? Math.round((Date.now() - s.followingsAt) / 60000) : 0;
  const ago = !s.followingsAt ? '未拉取' : at < 60 ? `${Math.max(1, at)} 分钟前` : `${Math.round(at / 60)} 小时前`;
  $('#followStat').innerHTML =
    `<span class="kv">待抓 <b>${s.pending ?? 0}</b> · 无投稿 <b>${s.noVideos ?? 0}</b> · 失败 <b>${
      s.failed
    }</b> · 关注列表 ${ago}</span>`;
  $('#dataSummary').textContent = s.ups
    ? `${s.ups} 个 UP · ${s.videos} 个视频 · 已抓 ${s.withVideos}`
    : '';

  // 阶段 35：空库启动后首次同步/抓取/导入在当前会话内动态解锁步骤 2/3 与开始分类按钮
  const steps = $$('.step');
  if (steps[1]) steps[1].disabled = !(s.ups > 0);
  if (steps[2]) steps[2].disabled = !(s.withVideos > 0);
  const btnClassify = $('#btnClassify');
  if (btnClassify && !state.classifying) btnClassify.disabled = !(s.withVideos > 0);

  updateEstimate();
}

export function updateEstimate() {
  const recentN = Math.max(1, Number($('#recentN').value) || 5);
  const hotN = Math.max(1, Number($('#hotN').value) || 5);
  const mode = $('#fetchMode').value || 'standard';
  const pulls = mode === 'lite' ? 1 : 2;
  const tags = mode === 'lite' ? 2 : mode === 'standard' ? 5 : 10;
  const extra = $('#withTname').checked ? Math.min(recentN + hotN, 10) : 0;
  const per = pulls + tags + extra;
  const pending = state.status?.stats?.pending ?? 0;
  const limit = Math.max(0, Number($('#limitUps').value) || 0);
  const n = pending ? (limit > 0 ? Math.min(pending, limit) : pending) : 0;
  $('#reqEstimate').textContent = n
    ? `待抓 ${n} 个 · 约 ${n * per} 个请求`
    : `每个 UP 约 ${per} 个请求`;
}

export async function refreshStatus() {
  try {
    state.status = await api('/api/status');
    if (state.status?.limits) state.limits = state.status.limits;
    renderAccount();
    renderStats();
    renderCrawl(state.status.crawl);
  } catch (e) {
    $('#channelPill').className = 'pill err';
    $('#channelPill').textContent = '服务未响应';
  }
}

/* ============================ 抓取 ============================ */

export function renderCrawl(crawl) {
  if (!crawl) return;
  const running = crawl.running;
  $('#btnFetch').classList.toggle('hidden', running);
  $('#btnStop').classList.toggle('hidden', !running);
  if (!crawl.total) {
    if (crawl.phase === 'done') $('#progressText').textContent = '没有待抓的 UP';
    return;
  }
  const pct = Math.min(100, (crawl.done / crawl.total) * 100);
  $('#progressBar').style.width = `${pct}%`;
  if (crawl.cooling > 0) {
    $('#progressText').textContent = `风控冷却 ${crawl.cooling}s · ${crawl.done}/${crawl.total}`;
  } else if (running) {
    $('#progressText').textContent = `${crawl.done}/${crawl.total} · ${crawl.current || ''}${crawl.liteMode ? ' · 省流' : ''}`;
  } else if (crawl.phase === 'done') {
    $('#progressText').textContent = `完成 ${crawl.done}/${crawl.total}`;
  } else if (crawl.phase === 'stopped') {
    $('#progressText').textContent = `已停止 ${crawl.done}/${crawl.total}`;
  } else if (crawl.phase === 'aborted') {
    $('#progressText').textContent = `已中断 ${crawl.done}/${crawl.total}`;
  }
  $('#statRow').innerHTML = [
    crawl.newOnes ? `<span class="stat ok">新抓<b>${crawl.newOnes}</b></span>` : '',
    crawl.retried ? `<span class="stat ok">重试<b>${crawl.retried}</b></span>` : '',
    crawl.refetched ? `<span class="stat ok">重抓<b>${crawl.refetched}</b></span>` : '',
    `<span class="stat ok">补抓<b>${crawl.filled ?? 0}</b></span>`,
    `<span class="stat ${crawl.fail ? 'err' : ''}">失败<b>${crawl.fail}</b></span>`,
    `<span class="stat">剩余<b>${crawl.remaining}</b></span>`,
    `<span class="stat">已用<b>${crawl.elapsed}s</b></span>`,
  ].join('');
}

export function startPolling() {
  if (state.pollTimer) return;
  state.pollTimer = setInterval(async () => {
    const wasRunning = state.status?.crawl?.running;
    await refreshStatus();
    const nowRunning = state.status?.crawl?.running;
    if (wasRunning && !nowRunning) {
      stopPolling();
      const c = state.status.crawl;
      log(`任务结束：成功 ${c.ok} · 失败 ${c.fail}（${c.phase}）`, c.fail ? 'err' : 'ok');
      toast(`抓取结束：成功 ${c.ok} / 失败 ${c.fail}`);
      await hooks.onCrawlDone();
    }
  }, 1500);
}

export function stopPolling() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = null;
}

export async function startCrawl() {
  const limit = Math.max(0, Number($('#limitUps').value) || 0);
  const mode = $('#fetchMode').value;
  const scope = $('#crawlScope').value;
  const ttlHours = scope === 'all' ? -1 : Number($('#cacheTtl').value);
  const withTname = $('#withTname').checked;
  const recentN = Math.max(1, Number($('#recentN').value) || 5);
  const hotN = Math.max(1, Number($('#hotN').value) || 5);
  const speed = $('#speed').value;
  const concurrency = speed === 'safe' ? 1 : speed === 'fast' ? 3 : 2;
  const gapMs = speed === 'safe' ? 1200 : speed === 'fast' ? 0 : 300;
  const withInfo = $('#withInfo').checked;
  const common = { mode, ttlHours, withTname, withInfo, recentN, hotN, gapMs, scope };

  $('#btnFetch').disabled = true;
  try {
    const plan = await api('/api/crawl/plan', { ...common, limit });
    const st = plan.stats;
    if (!st.planned) {
      toast(st.summary || '没有需要抓的 UP');
      log(st.summary || '没有需要抓的 UP', 'dim');
      return;
    }
    log(`本轮计划：${st.summary}`, 'ok');
    if (st.needTags) log(`其中 ${st.needTags} 个 UP 只是补标签（不重抓视频）`, 'dim');
    if (st.skippedByScope) log(`另有 ${st.skippedByScope} 个不在所选范围内，本轮不动`, 'dim');

    const r = await api('/api/crawl/start', { ...common, limit, concurrency });
    renderCrawl(r.crawl);
    log(`任务已启动：共 ${r.crawl.total} 个`, 'ok');
    startPolling();
  } catch (e) {
    toast(e.message, 'err');
    log(`启动失败：${e.message}`, 'err');
  } finally {
    $('#btnFetch').disabled = false;
  }
}
