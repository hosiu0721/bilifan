/**
 * app.js — 本地版工作台
 *
 * 与插件版的区别：
 *   1. 所有网络动作都在服务端进程里做，页面只下发指令 + 轮询状态
 *   2. 数据存在服务端（data/db.json），关掉页面不丢、不中断
 *   3. 分类也在服务端算，页面只渲染结果
 */

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtNum = (n) => (n >= 10000 ? `${(n / 10000).toFixed(1)}万` : String(n));
const fmtDate = (ts) => {
  const d = new Date(ts * 1000);
  const now = Date.now();
  const days = Math.floor((now - d.getTime()) / 86400000);
  if (days <= 0) return '今天';
  if (days < 30) return `${days} 天前`;
  if (days < 365) return `${Math.floor(days / 30)} 个月前`;
  return `${(days / 365).toFixed(1)} 年前`;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 分组软上限、组名上限、风控码均由服务端从 src/plan.js 与 src/retry-policy.js 下发（/api/status.limits）
const limitMaxGroups = () => state.limits.maxGroups;
const limitMaxNameLen = () => state.limits.maxNameLen;
const isRiskCode = (code) => state.limits.riskCodes.includes(Number(code));

const state = {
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

/* ============================ 基础 ============================ */

async function api(path, body) {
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
  line.textContent = `[${new Date().toLocaleTimeString('zh-CN', { hour12: false })}] ${msg}`;
  list.appendChild(line);
  while (list.children.length > 300) list.removeChild(list.firstChild);
  list.scrollTop = list.scrollHeight;
  $('#logCount').textContent = `(${list.children.length})`;
}

function goStep(n) {
  if (n === 2) loadData(state.dataPage);
  $$('.panel').forEach((p) => p.classList.toggle('is-active', p.id === `panel-${n}`));
  $$('.step').forEach((s) => {
    const idx = Number(s.dataset.step);
    s.classList.toggle('is-active', idx === n);
    s.classList.toggle('done', idx < n);
  });
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

/* ============================ 状态渲染 ============================ */

function renderAccount() {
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

function renderStats() {
  const s = state.status?.stats;
  if (!s) return;
  // 迁移失败的会话里所有 UP 都显示「0 个视频」，用户会以为是没抓到，然后照常点写回。
  // 这里在数据通道卡片里挂一条红色提示，别让它静默（P1-1 残留⑤）。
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
  updateEstimate();
}

function updateEstimate() {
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

async function refreshStatus() {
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

function renderCrawl(crawl) {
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

function startPolling() {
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
      await refreshResults();
    }
  }, 1500);
}
function stopPolling() {
  if (state.pollTimer) clearInterval(state.pollTimer);
  state.pollTimer = null;
}

async function startCrawl() {
  const limit = Math.max(0, Number($('#limitUps').value) || 0);
  const mode = $('#fetchMode').value;
  const scope = $('#crawlScope').value;
  // 数据保留只管「多久算过期」；强制重抓由「抓取对象 → 全部重新抓」控制
  const ttlHours = scope === 'all' ? -1 : Number($('#cacheTtl').value);
  const withTname = $('#withTname').checked;
  const recentN = Math.max(1, Number($('#recentN').value) || 5);
  const hotN = Math.max(1, Number($('#hotN').value) || 5);
  // 并发决定同时跑几个，间隔决定请求密度 —— 风控看的是后者
  const speed = $('#speed').value;
  const concurrency = speed === 'safe' ? 1 : speed === 'fast' ? 3 : 2;
  const gapMs = speed === 'safe' ? 1200 : speed === 'fast' ? 0 : 300;
  const withInfo = $('#withInfo').checked;
  const common = { mode, ttlHours, withTname, withInfo, recentN, hotN, gapMs, scope };

  $('#btnFetch').disabled = true;
  try {
    // 先算计划，让用户看到"这轮到底要干什么"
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

/* ============================ 分类标准 ============================ */

/** 与 src/classify.js:norm 保持一致，供实时预览解析使用（P1-27） */
function normCat(s) {
  return String(s ?? '')
    .toLowerCase()
    .replace(/[\uff01-\uff5e]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[\s\u3000]+/g, '')
    .replace(/[·・,，.。!！?？:：;；'"“”‘’()（）[\]【】<>《》~～\-_—+*/\\|&%$#@^`]/g, '');
}

/**
 * 与 src/classify.js:parseCategories 保持完全一致（P1-27）：
 * 认中英文冒号、按 /[,，、/|;；]+/ 切词、支持 # / // 注释、名称截断 ≤16 字并去重。
 * 提交分类时直接把原文交给服务端 src/classify.js:parseCategories，预览与落库完全同源。
 */
function parseManual(text) {
  const out = [];
  const seen = new Set();
  for (const rawLine of String(text ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    const m = line.split(/[:：]/);
    const name = (m.length > 1 ? m[0] : line).trim().slice(0, limitMaxNameLen());
    if (!name) continue;
    const key = normCat(name);
    if (seen.has(key)) continue;
    seen.add(key);
    const kwRaw = m.length > 1 ? m.slice(1).join(':') : name;
    const keywords = kwRaw
      .split(/[,，、/|;；]+/)
      .map((s) => s.trim())
      .filter((s) => s && normCat(s));
    out.push({ name, keywords: keywords.length ? [...new Set(keywords)] : [name] });
  }
  return out;
}

/** 渲染「常用模板」标签页（数据源来自服务端 src/dict.js:PRESETS，P1-28①） */
function renderPresetChips() {
  const box = $('#presetChips');
  if (!box) return;
  const presets = state.presets ?? [];
  if (!presets.length) {
    box.innerHTML = '<span class="muted">暂无可用模板</span>';
    if ($('#btnUsePresets')) $('#btnUsePresets').disabled = true;
    return;
  }
  box.innerHTML = presets
    .map(
      (p) =>
        `<button class="chip" data-preset="${esc(p.name)}">${esc(p.name)} <small>${p.keywords.length} 词</small></button>`
    )
    .join('');
  if ($('#btnUsePresets')) $('#btnUsePresets').disabled = true;
}

function useSelectedPresets() {
  const chosenNames = new Set($$('#presetChips .chip.on').map((el) => el.dataset.preset));
  const picked = (state.presets ?? []).filter((p) => chosenNames.has(p.name));
  if (!picked.length) return toast('请先点选至少一个模板', 'err');
  fillManual(picked);
  toast(`已应用 ${picked.length} 个模板`);
}

/**
 * 检查有没有归属指向「已不存在的分类名」。
 * 场景：分类标准里删掉或改掉了某个名字，手动归属还写着旧名字，
 * 结果里就会冒出一个分类标准里没有的分组，写回时还占名额。
 */
async function checkStaleAssignments() {
  try {
    const r = await api('/api/assignments/prune', { dryRun: true });
    const bar = $('#pruneBar');
    if (!bar) return;
    if (!r.affected) {
      bar.hidden = true;
      return;
    }
    bar.hidden = false;
    $('#pruneText').textContent = `有 ${r.affected} 条归属指向已删除的分类（${r.names.join('、')}），会让它们继续出现在结果里`;
  } catch (e) {
    // 检查失败不影响主流程，但要能查到原因
    console.warn('[prune] 检查失效归属失败：' + e.message);
  }
}

async function pruneAssignments() {
  const r = await api('/api/assignments/prune', { dryRun: false }).catch((e) => {
    toast(e.message, 'err');
    return null;
  });
  if (!r) return;
  toast(`已清理 ${r.affected} 条（${r.names.join('、')}）`);
  log(`清理失效归属：${r.affected} 条`, 'ok');
  $('#pruneBar').hidden = true;
  await refreshStatus();
  if (state.results.length) await refreshResults();
}
function renderCategoryPreview() {
  const cats = parseManual($('#catInput').value);
  // 分类名变了就要看有没有失效归属（防抖，别每敲一个字都请求）
  clearTimeout(state.pruneTimer);
  state.pruneTimer = setTimeout(checkStaleAssignments, 600);
  const box = $('#catPreview');
  if (!cats.length) {
    box.innerHTML = '<span class="muted">还没有定义分类</span>';
    $('#catSummary').textContent = '';
    return;
  }
  box.innerHTML = cats
    .map((c) => {
      const bad = c.name.length > limitMaxNameLen();
      return `<span class="cat-mini ${bad ? 'invalid' : ''}">${esc(c.name)}<i>${c.keywords.length} 词${bad ? ' · 名称超长' : ''}</i></span>`;
    })
    .join('');
  const maxGroups = limitMaxGroups();
  const over = cats.length > maxGroups;
  // 措辞要留余地：这是个经验值，不是 B 站公布的数字，不能说成"写回会失败"
  $('#catSummary').textContent = over
    ? `共 ${cats.length} 个分类 · 超过经验值 ${maxGroups} 个，建组可能被 B 站拒绝`
    : `共 ${cats.length} 个分类`;
  $('#catSummary').classList.toggle('warn', over);
}

async function doExtract() {
  const minUp = Math.max(1, Number($('#minCoverage').value) || 2);
  $('#btnExtract').disabled = true;
  try {
    const r = await api('/api/candidates', { minUpCoverage: minUp });
    state.candidates = r.candidates;
    // 不自动选中：选中 = 要新建分类，而 B 站的分组名额有限（数字不固定）。
    // 想快速生成可以点「选前几个」，但默认要把选择权留给用户。
    state.selectedGroups = new Set();
    state.selectedSplits = new Set();
    renderCandChips();
    log(`候选提取完成：${r.candidates.length} 个（覆盖门槛 ${minUp} 个 UP）`, 'ok');
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    $('#btnExtract').disabled = false;
  }
}

function renderCandChips() {
  const box = $('#candChips');
  if (!state.candidates.length) {
    box.innerHTML = '<span class="muted">还没有候选，先抓数据再点「分析候选标签」</span>';
    $('#candCount').textContent = '';
    return;
  }

  const names = state.candidates.map((c) => c.tag);

  box.innerHTML = state.candidates
    .map((c) => {
      const mergedTo = state.merges.get(c.tag);
      const on = !mergedTo && state.selectedGroups.has(c.tag);
      const subs =
        !mergedTo && c.kind === 'group' && c.subTags?.length
          ? `<div class="sub-chips"><span class="sub-hint">细分：</span>${c.subTags
              .map((x) => {
                const key = `${c.tag}|${x.tag}`;
                const son = state.selectedSplits.has(key);
                return `<button class="subchip ${son ? 'on' : ''}" data-group="${esc(c.tag)}" data-sub="${esc(
                  x.tag
                )}">${esc(x.tag)}<i>${x.count}</i></button>`;
              })
              .join('')}</div>`
          : '';

      // 已经被合并的候选：显示去向，可作为合并目标被取消
      // 「归到已有分类」只加关键词，不新建分类 —— B 站分组名额有限（数字不固定）
      const baseNames = (state.categories ?? []).map((c) => c.name).filter((n) => n && n !== c.tag);
      const mergeSel = mergedTo
        ? `<span class="merged-to">已归入「${esc(mergedTo)}」<button class="linkbtn" data-unmerge="${esc(
            c.tag
          )}">撤销</button></span>`
        : `<select class="merge-sel" data-from="${esc(c.tag)}">
            <option value="">归到…</option>
            ${
              baseNames.length
                ? `<optgroup label="已有分类（只加关键词）">${baseNames
                    .map((n) => `<option value="${esc(n)}">${esc(n)}</option>`)
                    .join('')}</optgroup>`
                : ''
            }
            <optgroup label="候选标签（合并成同一类）">${names
              .filter((n) => n !== c.tag)
              .map((n) => `<option value="${esc(n)}">${esc(n)}</option>`)
              .join('')}</optgroup>
          </select>`;

      return `<div class="cand-block ${mergedTo ? 'is-merged' : ''}">
        <button class="chip ${on ? 'on' : ''}" data-tag="${esc(c.tag)}" ${mergedTo ? 'disabled' : ''}>${esc(
          c.tag
        )} <small>${c.upCount} UP</small>${c.kind === 'single' ? '<em>散标签</em>' : ''}</button>
        ${mergeSel}
        ${subs}
      </div>`;
    })
    .join('');

  const mergeCount = state.merges.size;
  $('#candCount').textContent =
    `${state.candidates.length} 个候选 · 已选 ${state.selectedGroups.size} 类` +
    (state.selectedSplits.size ? ` / 拆出 ${state.selectedSplits.size} 个细分` : '') +
    (mergeCount ? ` / 合并 ${mergeCount} 项` : '');
  $('#btnUseCands').disabled = !state.selectedGroups.size && !state.selectedSplits.size && !state.merges.size;
}

async function useCands() {
  const splits = [...state.selectedSplits].map((k) => {
    const [group, sub] = k.split('|');
    return { group, sub };
  });
  try {
    const merges = [...state.merges].map(([from, to]) => ({ from, to }));
    const keepBase = $('#keepBase').checked;
    const r = await api('/api/candidates/apply', { groups: [...state.selectedGroups], splits, merges, keepBase });
    fillManual(r.categories);
    const added = r.added ?? 0;
    toast(
      r.baseKept
        ? `已更新：补了 ${merges.length} 个关键词${added > 0 ? `，新增 ${added} 个分类` : '，分类数不变'}`
        : `已重新生成 ${r.categories.length} 个分类`
    );
  } catch (e) {
    toast(e.message, 'err');
  }
}

function fillManual(cats) {
  $('#catInput').value = cats.map((c) => `${c.name}: ${c.keywords.join(', ')}`).join('\n');
  switchMode('manual');
  renderCategoryPreview();
}

function switchMode(mode) {
  $$('#modeTabs .tab').forEach((t) => t.classList.toggle('is-active', t.dataset.mode === mode));
  $$('.tabpane').forEach((p) => p.classList.toggle('is-active', p.dataset.pane === mode));
}

async function doClassify() {
  if (state.classifying) return;
  const rawText = $('#catInput').value;
  const cats = parseManual(rawText);
  if (!cats.length) return toast('请先定义至少一个分类', 'err');
  state.classifying = true;
  const btn = $('#btnClassify');
  if (btn) btn.disabled = true;
  try {
    // 直接传原文给服务端 src/classify.js:parseCategories，保证双端解析单一事实源（P1-27）
    await api('/api/categories', { categories: rawText });
    await api('/api/classify', {
      threshold: Number($('#threshold').value) / 100,
      multi: $('#multiLabel').checked,
    });
    // P1-28②：显式抛出 refreshResults 错误，失败时绝不静默切到第 4 步报 0/0
    await refreshResults({ silent: false });
    goStep(4);
    const okCount = state.results.filter((r) => r.status === 'ok').length;
    log(`分类完成：${okCount}/${state.results.length} 已归类`, 'ok');
    toast(`分类完成：${okCount}/${state.results.length}`);
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    state.classifying = false;
    if (btn) btn.disabled = !state.status?.stats?.withVideos;
  }
}

/* ============================ 结果 ============================ */

async function refreshResults({ silent = true } = {}) {
  try {
    const r = await api(
      `/api/results?threshold=${Number($('#threshold')?.value ?? 30) / 100}&multi=${$('#multiLabel')?.checked ?? true}&goneMode=${state.goneMode}`
    );
    state.results = r.results;
    state.groups = r.groups;
    state.categories = r.categories;
    renderResults();
    // P1-28⑤：结果可用时即解锁第 4 步（恢复会话后可直接进结果/写回页）
    if (state.results.length && $$('.step')[3]) $$('.step')[3].disabled = false;
    return true;
  } catch (e) {
    if (!silent) throw e;
    if (!/还没有分类标准/.test(e.message)) {
      console.warn('[results] 刷新结果失败：' + e.message);
    }
    return false;
  }
}

/**
 * 串行更新某个 UP 的分类集合（空数组 = 恢复算法结果，P1-28⑦）。
 * 传 updater 函数在轮到自己执行时读取最新 state.results，避免连点同一卡片基于旧快照互相覆盖（lost update）。
 */
function saveCats(mid, listOrUpdater) {
  state.saveCatChain = state.saveCatChain
    .catch(() => {})
    .then(async () => {
      try {
        const cur = state.results.find((r) => r.mid === mid)?.categories ?? [];
        const nextList = typeof listOrUpdater === 'function' ? listOrUpdater(cur) : listOrUpdater;
        await api('/api/assignment', { mid, categories: nextList });
        await refreshResults({ silent: false });
        toast(nextList.length ? `已设为 ${nextList.join(' / ')}` : '已恢复为算法结果');
      } catch (e) {
        toast(e.message, 'err');
      }
    });
  return state.saveCatChain;
}

function renderResults() {
  const groups = state.groups;
  const total = state.results.length;
  // 一个 UP 可能出现在多个分组里，计数之和会大于总数
  const dup = groups.reduce((n, g) => n + g.items.length, 0) - total;

  $('#groupNav').innerHTML =
    `<button class="gnav-item ${state.currentGroup === '__all__' ? 'on' : ''}" data-group="__all__">全部 <span class="n">${total}</span></button>` +
    groups
      .map(
        (g) =>
          `<button class="gnav-item ${state.currentGroup === g.name ? 'on' : ''} ${
            ['未分类', '未抓到视频', '已注销'].includes(g.name) ? 'undefined' : ''
          }" data-group="${esc(g.name)}">${esc(g.name)} <span class="n">${g.items.length}</span></button>`
      )
      .join('');

  renderCards();

  $('#groupHint').textContent =
    dup > 0 ? `共 ${total} 个 UP · 多分类导致 ${dup} 次重复归属` : `共 ${total} 个 UP`;
}

/** 当前视图（分组 + 搜索 + 排序）下的完整列表 */
function currentItems() {
  const q = $('#search').value.trim().toLowerCase();
  let items = state.groups
    .filter((g) => state.currentGroup === '__all__' || g.name === state.currentGroup)
    .flatMap((g) => g.items);

  if (state.currentGroup === '__all__') {
    const seen = new Set();
    items = items.filter((r) => (seen.has(r.mid) ? false : (seen.add(r.mid), true)));
  }
  if (q) {
    items = items.filter((r) =>
      [r.uname, ...(r.categories ?? []), ...(r.scores?.[0]?.matchedTags ?? [])]
        .join(' ')
        .toLowerCase()
        .includes(q)
    );
  }

  const dir = state.desc ? -1 : 1;
  const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : -1);

  items.sort((a, b) => {
    // 注销账号无论怎么排都沉底，避免混在正常结果里
    if (!!a.gone !== !!b.gone) return a.gone ? 1 : -1;
    switch (state.sort) {
      case 'latest':
        return (num(a.latestAt) - num(b.latestAt)) * dir;
      case 'fans':
        return (num(a.fans) - num(b.fans)) * dir;
      case 'name':
        return String(a.uname).localeCompare(String(b.uname), 'zh') * dir;
      default:
        return ((a.scores?.[0]?.conf ?? 0) - (b.scores?.[0]?.conf ?? 0)) * dir;
    }
  });
  return items;
}

function renderCards() {
  const items = currentItems();
  if (!items.length) {
    $('#cards').innerHTML = '<div class="empty">没有匹配的 UP</div>';
    $('#pager').innerHTML = '';
    return;
  }

  const size = state.pageSize;
  const pages = Math.max(1, Math.ceil(items.length / size));
  if (state.page > pages) state.page = pages;
  if (state.page < 1) state.page = 1;

  const shown = items.slice((state.page - 1) * size, state.page * size);
  const opts = [...state.categories.map((c) => c.name), '未分类'];
  $('#cards').innerHTML = shown.map((r) => cardHtml(r, opts)).join('');
  renderPager(pages, items.length);
}

function cardHtml(r, opts) {
  const top = r.scores?.[0];
  const conf = top?.conf ?? 0;
  const tags = top?.matchedTags ?? [];
  const videos = top?.matchedVideos ?? [];
  const cats = r.categories?.length ? r.categories : [r.primary ?? '未分类'];
  const avail = opts.filter((o) => !cats.includes(o));

  const meta = [
    `UID ${r.mid}`,
    `${r.videoCount ?? 0} 个视频`,
    r.fans != null ? `${fmtNum(r.fans)} 粉` : '粉丝数未知',
    r.latestAt ? `最新 ${fmtDate(r.latestAt)}` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  const catChips = cats
    .map(
      (c) =>
        `<span class="badge ${r.manual ? 'warn' : ''}">${esc(c)}<button class="cat-x" data-mid="${r.mid}" data-cat="${esc(
          c
        )}" title="移出该分类">×</button></span>`
    )
    .join('');

  const addSel = avail.length
    ? `<select class="cat-add" data-mid="${r.mid}"><option value="">＋ 加入分类</option>${avail
        .map((o) => `<option value="${esc(o)}">${esc(o)}</option>`)
        .join('')}</select>`
    : '';

  const reset = r.manual ? `<button class="linkbtn" data-reset="${r.mid}">恢复算法结果</button>` : '';

  const confRow = conf
    ? `<div class="conf-row"><span>置信度</span><div class="conf-bar"><i class="${
        conf < 0.4 ? 'low' : ''
      }" style="width:${Math.round(conf * 100)}%"></i></div><b>${conf.toFixed(2)}</b></div>`
    : '';

  const tagRow = tags.length
    ? `<div class="hit-tags">${tags.slice(0, 6).map((t) => `<span class="hit-tag">${esc(t)}</span>`).join('')}</div>`
    : '';

  const vids = videos.length
    ? `<button class="toggle-videos" data-toggle="1">命中 ${videos.length} 个视频 ▾</button>
       <div class="video-list">${videos
         .slice(0, 10)
         .map(
           (v) =>
             `<div class="video-item"><span>${esc(v.title)}</span><em>${fmtNum(v.play)} 播放${
               v.source === 'recent' ? ' · 最新' : ''
             }</em></div>`
         )
         .join('')}</div>`
    : '';

  return `<article class="up-card" data-mid="${r.mid}">
    <div class="up-head">
      ${r.face ? `<img class="avatar" src="${esc(r.face)}" alt="" loading="lazy">` : '<div class="avatar placeholder"></div>'}
      <div style="min-width:0">
        <div class="up-name">${esc(r.uname)}${
          r.gone ? '<span class="badge warn" style="margin-left:6px">已注销</span>' : ''
        }</div>
        <div class="up-sub">${esc(meta)}</div>
      </div>
    </div>
    <div class="hit-tags">${catChips}${addSel}${reset}</div>
    ${confRow}
    ${tagRow}
    ${vids}
    <div class="up-foot">
      <a class="toggle-videos" href="https://space.bilibili.com/${r.mid}/upload/video" target="_blank" title="视频投稿页" rel="noreferrer">视频投稿 ↗</a>
      <a class="toggle-videos" href="https://space.bilibili.com/${r.mid}/dynamic" target="_blank" title="动态页" rel="noreferrer">动态 ↗</a>
    </div>
  </article>`;
}

function renderPager(pages, total) {
  if (pages <= 1) {
    $('#pager').innerHTML = `<span class="muted">共 ${total} 个</span>`;
    return;
  }
  const cur = state.page;
  const nums = [...new Set([1, pages, cur - 2, cur - 1, cur, cur + 1, cur + 2])]
    .filter((n) => n >= 1 && n <= pages)
    .sort((a, b) => a - b);

  let html = `<button class="pg" data-page="${cur - 1}" ${cur === 1 ? 'disabled' : ''}>上一页</button>`;
  let prev = 0;
  for (const n of nums) {
    if (prev && n - prev > 1) html += '<span class="pg-gap">…</span>';
    html += `<button class="pg ${n === cur ? 'on' : ''}" data-page="${n}">${n}</button>`;
    prev = n;
  }
  html += `<button class="pg" data-page="${cur + 1}" ${
    cur === pages ? 'disabled' : ''
  }>下一页</button><span class="muted">共 ${pages} 页 / ${total} 个</span>`;
  $('#pager').innerHTML = html;
}

/* ============================ 数据检查 ============================ */

/**
 * 批量重抓当前筛选出来的 UP。
 * 用途：那批「确认无投稿」是旧判定逻辑留下的，可能混着接口退化导致的误判，
 * 逐个点太麻烦，这里串行跑一遍，让每一条重新判定。
 *
 * 风控保护（和 crawler 一致）：每个之间留间隔，连续失败就停，不硬着头皮发。
 */
async function refetchAllEmpty() {
  // P1-28④：入口立即上锁并禁按钮，防止翻页收集期间连点并行拉起多轮批量重抓
  if (state.refetchAllRunning) return;
  const btn = $('#btnDataRefetchAll');
  const refreshBtn = $('#btnDataRefresh');
  const filter = state.dataFilter;
  const q = $('#dataSearch').value.trim();

  state.refetchAllRunning = true;
  if (btn) btn.disabled = true;
  if (refreshBtn) refreshBtn.disabled = true;

  let saved = 0;
  let stillEmpty = 0;
  let failed = 0;
  let streak = 0;
  let halted = '';
  let ranAny = false;

  try {
    // 先把命中的 mid 全取出来（接口分页，逐页收集）
    const mids = [];
    for (let p = 1; p <= 20; p++) {
      const r = await api('/api/data/list', { filter, q, page: p, pageSize: 200 });
      mids.push(...r.items.map((u) => u.mid));
      if (p >= r.pages) break;
    }
    if (!mids.length) {
      toast('没有需要重抓的 UP', 'err');
      return;
    }

    ranAny = true;
    for (let i = 0; i < mids.length; i++) {
      if (btn) btn.textContent = `重抓中 ${i + 1}/${mids.length}`;
      try {
        const r = await api('/api/data/refetch', { mid: mids[i] });
        if (r.videoCount) saved += 1;
        else if (r.emptyKind === 'no-upload') stillEmpty += 1;
        else failed += 1;
        streak = 0;
      } catch (e) {
        failed += 1;
        streak += 1;
        const code = e?.code;
        // 风控：立刻停，继续发只会让冷却更久
        if (isRiskCode(code)) {
          halted = `触发风控（${code}），已停止。建议等 30 分钟以上再试。`;
          break;
        }
        if (streak >= 3) {
          halted = '连续 3 个失败，已停止（可能是风控或网络问题）。';
          break;
        }
      }
      // 每个之间留间隔，别把 51 个一口气发完
      await new Promise((r) => setTimeout(r, 800));
    }

    const summary = `批量重抓：救回 ${saved} 个 · 确认无投稿 ${stillEmpty} 个 · 失败 ${failed} 个`;
    log(halted ? `${summary}。${halted}` : summary, halted ? 'err' : saved ? 'ok' : 'dim');
    if (halted) toast(halted, 'err');
    else toast(`重抓完成：救回 ${saved} 个`);
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    state.refetchAllRunning = false;
    if (btn) {
      btn.disabled = false;
      btn.textContent = '批量重新抓取';
    }
    if (refreshBtn) refreshBtn.disabled = false;
    if (ranAny) await loadData(1);
  }
}

async function loadData(page) {
  // P1-28⑦：请求序号防过期响应覆盖新筛选/新搜索结果
  const reqId = ++state.dataReqId;
  try {
    const r = await api('/api/data/list', {
      filter: state.dataFilter,
      q: $('#dataSearch').value.trim(),
      page: page ?? state.dataPage,
      pageSize: 50,
    });
    if (reqId !== state.dataReqId) return;
    state.dataPage = r.page;
    state.dataResult = r;
    renderDataList(r);
  } catch (e) {
    if (reqId !== state.dataReqId) return;
    $('#dataList').innerHTML = `<div class="empty">${esc(e.message)}</div>`;
  }
}

/**
 * 轮询补分区任务。返回 true 表示还在跑。
 * 任务是后台跑的（可能几十分钟），页面只负责显示进度。
 */
async function pollTids() {
  const el = $('#tidsProgress');
  try {
    const s = await api('/api/tids/status');
    if (s.running) {
      if (el) el.textContent = `补分区 ${s.done}/${s.total} · 成功 ${s.ok} · 失败 ${s.fail}`;
      return true;
    }
    if (s.total) {
      if (el) el.textContent = s.error ? `补分区已停止：${s.error}（完成 ${s.ok}/${s.total}）` : `补分区完成 ${s.ok}/${s.total}`;
      loadData();
    }
    return false;
  } catch {
    return false;
  }
}

function renderDataList(r) {
  const c = r.counts;
  $('#dataStat').textContent = `共 ${c.all} 个 · 有视频 ${c.withVideos} · 确认无投稿 ${c.noUpload ?? 0} · 接口返空 ${c.blocked ?? 0} · 失败 ${c.failed} · 未抓 ${c.missing} · 特别关注 ${c.special}`;
  $('#dataCount').textContent = `${r.total} 个匹配`;
  // 只有这两种筛选才需要「批量重抓」——它们的判定可能过时
  const btnAll = $('#btnDataRefetchAll');
  if (btnAll) {
    const show = (state.dataFilter === 'blocked' || state.dataFilter === 'noUpload') && r.total > 0;
    btnAll.hidden = !show;
    btnAll.textContent = show ? `批量重新抓取（${r.total} 个）` : '批量重新抓取';
  }

  // 补分区：只对「有视频但没拿到分区」的 UP 有意义，没这个缺口就不显示按钮
  const btnTids = $('#btnFillTids');
  if (btnTids) {
    const need = c.missingTids ?? 0;
    btnTids.hidden = need === 0;
    btnTids.textContent = need ? `补分区（${need} 个）` : '补分区';
  }

  if (!r.items.length) {
    $('#dataList').innerHTML = '<div class="empty">没有匹配的 UP</div>';
    $('#dataPager').innerHTML = '';
    return;
  }

  $('#dataList').innerHTML = r.items.map(dataRow).join('');
  renderDataPager(r);
}

function dataRow(u) {
  // 无视频有三种情况，必须让用户一眼分清
  const badge = u.videoCount
    ? '<span class="badge ok">正常</span>'
    : u.emptyKind === 'no-upload'
    ? '<span class="badge">确认无投稿</span>'
    : u.status === 'fail'
    ? '<span class="badge err">接口返空' + (u.errorCode ? '（' + u.errorCode + '）' : '') + ' · 可重试</span>'
    : u.fetchedAt
    ? '<span class="badge warn">无视频</span>'
    : '<span class="badge">未抓取</span>';

  const sub = [
    `UID ${u.mid}`,
    `${u.videoCount} 个视频`,
    u.fans != null ? `${fmtNum(u.fans)} 粉` : '',
    u.fetchedAt ? `抓于 ${fmtDate(u.fetchedAt / 1000)}` : '从未抓取',
    u.fetchedMode ? `强度 ${u.fetchedMode}` : '',
  ]
    .filter(Boolean)
    .join(' · ');

  return `<div class="data-item" data-mid="${u.mid}">
    <div class="data-row">
      ${u.face ? `<img class="avatar" src="${esc(u.face)}" alt="" loading="lazy">` : '<div class="avatar placeholder"></div>'}
      <div style="min-width:0;flex:1">
        <div class="up-name">${esc(u.uname)}${u.special ? '<span class="badge" style="margin-left:6px">特别关注</span>' : ''}</div>
        <div class="up-sub">${esc(sub)}</div>
        ${u.error ? `<div class="up-sub err-text">${esc(u.error)}</div>` : ''}
      </div>
      ${badge}
      <button class="btn small" data-refetch="${u.mid}">重新抓取</button>
    </div>
    <div class="data-detail" hidden></div>
  </div>`;
}

function renderDataPager(r) {
  if (r.pages <= 1) {
    $('#dataPager').innerHTML = `<span class="muted">共 ${r.total} 个</span>`;
    return;
  }
  const cur = r.page;
  const nums = [...new Set([1, r.pages, cur - 2, cur - 1, cur, cur + 1, cur + 2])]
    .filter((n) => n >= 1 && n <= r.pages)
    .sort((a, b) => a - b);

  let html = `<button class="pg" data-dpage="${cur - 1}" ${cur === 1 ? 'disabled' : ''}>上一页</button>`;
  let prev = 0;
  for (const n of nums) {
    if (prev && n - prev > 1) html += '<span class="pg-gap">…</span>';
    html += `<button class="pg ${n === cur ? 'on' : ''}" data-dpage="${n}">${n}</button>`;
    prev = n;
  }
  html += `<button class="pg" data-dpage="${cur + 1}" ${cur === r.pages ? 'disabled' : ''}>下一页</button>`;
  html += `<span class="muted">共 ${r.pages} 页 / ${r.total} 个</span>`;
  $('#dataPager').innerHTML = html;
}

/** 展开某个 UP 的抓取明细 */
async function toggleDetail(mid) {
  const item = document.querySelector(`.data-item[data-mid="${mid}"]`);
  if (!item) return;
  const box = item.querySelector('.data-detail');
  if (!box.hidden) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  box.innerHTML = '<div class="muted" style="padding:8px 0">加载中…</div>';

  try {
    const d = await api('/api/data/up', { mid });
    if (!d.videos.length) {
      box.innerHTML = `<div class="muted" style="padding:8px 0">${
        d.fetchedAt ? '这个账号没有投稿视频（空号 / 已注销 / 只发动态）' : '还没抓过'
      }</div>`;
      return;
    }
    box.innerHTML = `<table class="data-table">
      <thead><tr><th>视频</th><th>播放</th><th>发布</th><th>分区</th><th>标签</th></tr></thead>
      <tbody>${d.videos
        .map(
          (v) => `<tr>
            <td><a href="https://www.bilibili.com/video/${esc(v.bvid)}" target="_blank" rel="noreferrer">${esc(
            v.title
          )}</a></td>
            <td>${fmtNum(v.play)}</td>
            <td>${v.pubdate ? fmtDate(v.pubdate) : '—'}</td>
            <td>${esc(v.tname || '—')}</td>
            <td>${v.tags.length ? v.tags.slice(0, 4).map((t) => `<span class="hit-tag">${esc(t)}</span>`).join('') : '—'}</td>
          </tr>`
        )
        .join('')}</tbody>
    </table>`;
  } catch (e) {
    box.innerHTML = `<div class="err-text" style="padding:8px 0">${esc(e.message)}</div>`;
  }
}

/** 单个 UP 重新抓取 */
async function refetchUp(mid, btn) {
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = '抓取中…';
  try {
    const r = await api('/api/data/refetch', {
      mid,
      mode: $('#fetchMode')?.value ?? 'standard',
      withTname: $('#withTname')?.checked ?? false,
      recentN: Number($('#recentN')?.value) || 5,
      hotN: Number($('#hotN')?.value) || 5,
    });
    const bad = (r.errors ?? []).length;
    toast(`抓到 ${r.videoCount} 个视频${bad ? ` · ${bad} 个错误` : ''}`);
    log(
      `重抓 ${mid}：${r.videoCount} 个视频${bad ? `，${bad} 个错误：${r.errors[0]?.message ?? ''}` : ''}（${r.elapsed}ms）`,
      bad ? 'err' : 'ok'
    );
    await loadData();
    await refreshStatus();
  } catch (e) {
    toast(e.message, 'err');
    log(`重抓失败：${e.message}`, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

/* ============================ 写回 ============================ */

function openDrawer() {
  $('#drawer').classList.add('on');
  $('#drawer').setAttribute('aria-hidden', 'false');
  $('#scrim').classList.add('on');
}
function closeDrawer() {
  $('#drawer').classList.remove('on');
  $('#drawer').setAttribute('aria-hidden', 'true');
  $('#scrim').classList.remove('on');
}

function appendWbLine(box, { msg, cls = '' }) {
  if (!box) return;
  const line = document.createElement('div');
  if (cls) line.className = cls;
  line.textContent = msg;
  box.appendChild(line);
  box.scrollTop = box.scrollHeight;
}

function wbLog(msg, cls = '') {
  const entry = { msg, cls };
  state.wbLines.push(entry);
  appendWbLine($('#wbLog'), entry);
}

/** 用户调整抽屉下拉后重算汇总字段，与 src/plan.js:finalize 保持一致（P1-8） */
function finalizeDrawerPlan(rows, existing, maxGroups) {
  const existingNames = new Set((existing ?? []).map((g) => g.name));
  const active = rows.filter((r) => !r.skip);
  const willCreate = active
    .filter((r) => r.target === 'new' && !existingNames.has(r.category))
    .map((r) => r.category);
  const afterCount = (existing ?? []).length + willCreate.length;
  for (const r of rows) {
    r.invalid = !r.skip && r.target === 'new' && String(r.category ?? '').length > limitMaxNameLen();
  }
  const invalidNames = rows.filter((r) => r.invalid).map((r) => r.category);
  return {
    rows,
    willCreate,
    afterCount,
    overSoftLimit: afterCount > maxGroups,
    invalidNames,
    moveCount: active.reduce((n, r) => n + (Number(r.count) || 0), 0),
    canRun: active.length > 0 && invalidNames.length === 0,
  };
}

function countSpecialInActiveRows(rows, specialMids) {
  if (!specialMids || !specialMids.size) return 0;
  const hit = new Set();
  for (const r of rows ?? []) {
    if (r.skip) continue;
    for (const mid of r.fids ?? []) if (specialMids.has(Number(mid))) hit.add(Number(mid));
  }
  return hit.size;
}

async function openWriteback() {
  if (!state.results.length) return toast('先完成分类', 'err');
  state.wbLines = [];
  openDrawer();
  $('#drawerBody').innerHTML = '<p class="muted">正在读取现有分组…</p>';
  $('#drawerFoot').innerHTML = '';
  try {
    const { groups, plan, maxGroups, specialCount, specialMids, undoCount, undoSpecial } = await api('/api/writeback/plan', {});
    state.writePlan = plan;
    state.specialMids = Array.isArray(specialMids) ? new Set(specialMids.map(Number)) : null;
    state.specialInPlan = state.specialMids ? countSpecialInActiveRows(plan.rows, state.specialMids) : specialCount || 0;
    state.wbUndoCount = undoCount || 0;
    state.wbUndoSpecial = undoSpecial || 0;
    renderDrawer(groups, plan, maxGroups);
  } catch (e) {
    $('#drawerBody').innerHTML = `<div class="notice danger">读取分组失败：${esc(e.message)}</div>`;
  }
}

function renderDrawer(existing, plan, maxGroups) {
  // 只拦"没东西可做"和"组名非法"。分组数量上限不拦 —— 那是经验值，交给接口判定
  const blocked = plan.invalidNames.length > 0 || !plan.canRun;
  const rows = plan.rows
    .map(
      (p, i) => `<div class="map-row">
        <div class="from">${esc(p.category)}<small>${p.count} 个 UP</small></div>
        <select data-idx="${i}">
          <option value="skip" ${p.skip ? 'selected' : ''}>不写回</option>
          <option value="new" ${!p.skip && p.target === 'new' ? 'selected' : ''}>＋ 新建同名分组</option>
          ${existing
            .map((g) => `<option value="${g.tagid}" ${!p.skip && String(p.target) === String(g.tagid) ? 'selected' : ''}>→ ${esc(g.name)}（${g.count}）</option>`)
            .join('')}
        </select>
      </div>`
    )
    .join('');

  $('#drawerBody').innerHTML = `
    <div class="notice">
      <b>写回会真的修改你 B 站的关注分组。</b><br>
      · 一个 UP 只能属于一个分组，写入即「移动」，会覆盖原分组<br>
      · 组名 ≤ ${limitMaxNameLen()} 字；分组数量有上限但数字随账号变化（经验值 ${maxGroups} 个，超了建组会被拒）<br>
      · 每批 10 个、间隔 1.5s；特别关注（-10）会一并写回（和普通分组并存，但撤销时无法自动恢复）
    </div>
    ${plan.overSoftLimit ? `<div class="notice warn">分组数会变成 <b>${plan.afterCount}</b> 个，超过经验值 ${maxGroups} 个 —— 仍可执行，但新建分组可能被 B 站拒绝。真被拒会在建组处中断，已完成的可以撤销。</div>` : ''}
    ${state.wbUndoSpecial ? `<div class="notice warn">上次写回有 <b>${state.wbUndoSpecial}</b> 个 UP 原本在「特别关注」，撤销无法自动恢复，需要你手动处理。</div>` : ''}
    ${plan.invalidNames.length ? `<div class="notice danger">组名超长：${plan.invalidNames.map(esc).join('、')}</div>` : ''}
    <div class="plan-line">现有 <b>${existing.length}</b> 个分组：${existing.map((g) => esc(g.name)).join('、') || '仅默认'}</div>
    <div class="plan-line">本次新建 <b>${plan.willCreate.length}</b> 个 → 完成后共 <b>${plan.afterCount}</b> 个</div>
    <div class="plan-line">本次移动 <b>${plan.moveCount}</b> 个 UP${state.specialInPlan ? `（含 ${state.specialInPlan} 个特别关注，会一并写回）` : ''}</div>
    <div class="divider"></div>
    ${rows}
    <label class="check" style="margin-top:14px">
      <input type="checkbox" id="wbConfirm" ${blocked ? 'disabled' : ''}>
      我确认执行写回，并了解会覆盖这些 UP 的现有分组
    </label>
    <div id="wbLog" class="muted" style="margin-top:12px;font-size:12px;line-height:1.9"></div>`;

  const logBox = $('#wbLog');
  state.wbLines.forEach((l) => appendWbLine(logBox, l));

  $('#drawerFoot').innerHTML = `
    ${state.wbUndoCount ? `<button class="btn ghost" id="wbUndo">撤销上次写回（${state.wbUndoCount} 个）</button>` : ''}
    <button class="btn ghost" id="wbCancel">取消</button>
    <button class="btn primary" id="wbRun" disabled>执行写回</button>`;

  $('#wbConfirm').addEventListener('change', (e) => {
    $('#wbRun').disabled = !e.target.checked;
  });
  $$('#drawerBody select').forEach((sel) => {
    sel.addEventListener('change', (e) => {
      const idx = Number(e.target.dataset.idx);
      const val = e.target.value;
      plan.rows[idx].skip = val === 'skip';
      plan.rows[idx].target = val;
      const nextPlan = finalizeDrawerPlan(plan.rows, existing, maxGroups);
      state.writePlan = nextPlan;
      if (state.specialMids) {
        state.specialInPlan = countSpecialInActiveRows(nextPlan.rows, state.specialMids);
      }
      renderDrawer(existing, nextPlan, maxGroups);
    });
  });
  $('#wbCancel').addEventListener('click', closeDrawer);
  $('#wbRun').addEventListener('click', runWriteback);
  const btnUndo = $('#wbUndo');
  if (btnUndo) btnUndo.addEventListener('click', undoWriteback);
}

/** 写回/撤销之后都要同步按钮：数量变了就改文本，归零就移除（N-5：不能提前 return） */
function refreshUndoButton(n) {
  state.wbUndoCount = n ?? 0;
  const foot = $('#drawerFoot');
  if (!foot) return;
  const existing = $('#wbUndo');
  if (!state.wbUndoCount) {
    if (existing) existing.remove();
    return;
  }
  if (existing) {
    existing.disabled = false;
    existing.textContent = `撤销上次写回（${state.wbUndoCount} 个）`;
    return;
  }
  const b = document.createElement('button');
  b.className = 'btn ghost';
  b.id = 'wbUndo';
  b.textContent = `撤销上次写回（${state.wbUndoCount} 个）`;
  b.addEventListener('click', undoWriteback);
  foot.insertBefore(b, foot.firstChild);
}

async function runWriteback() {
  const runBtn = $('#wbRun');
  const confirmBox = $('#wbConfirm');
  if (runBtn) runBtn.disabled = true;
  if (confirmBox) confirmBox.disabled = true;
  try {
    wbLog('开始执行…');
    const r = await api('/api/writeback/apply', { rows: state.writePlan.rows });
    for (const line of r.log ?? []) wbLog(line.startsWith('·') || line.startsWith('×') ? line : `✓ ${line}`, r.ok ? 'ok' : 'err');
    refreshUndoButton(r.undoCount);
    if (r.overwroteUndo) wbLog(`· 上一次的撤销记录（${r.overwroteUndo} 条）已被本次覆盖`, 'warn');
    if (!r.ok) {
      wbLog(`· 已完成 ${r.completedRows}/${r.totalRows} 个分类，已移动 ${r.moved} 个（可撤销）`, 'err');
      toast(r.error?.message ?? '写回中断', 'err');
      return;
    }
    wbLog(`全部完成，共移动 ${r.moved} 个 UP`, 'ok');
    toast(`写回完成：${r.moved} 个 UP`);
  } catch (e) {
    wbLog(`× 中断：${e.message}`, 'err');
    toast(e.message, 'err');
  } finally {
    // 无论成功、中断、互斥拒绝还是网络异常，都复位确认框并恢复交互，不让按钮永久卡死（P1-11 / N-9 残留①）
    const cb = $('#wbConfirm');
    const btn = $('#wbRun');
    const blocked = !state.writePlan || state.writePlan.invalidNames.length > 0 || !state.writePlan.canRun;
    if (cb) {
      cb.checked = false;
      cb.disabled = blocked;
    }
    if (btn) btn.disabled = true;
  }
}

async function undoWriteback() {
  if (state.undoRunning) return;
  const n = state.wbUndoCount ?? 0;
  if (!n) return;
  const ok = window.confirm(
    `确认把这批写回移动过的 ${n} 个 UP 移回写回前的分组？\n\n` +
      '· 原本在「特别关注」的不会被自动恢复，需要你手动处理\n' +
      '· 写回时新建的分组不会被删除（可能变成空组）'
  );
  if (!ok) return;

  state.undoRunning = true;
  const btn = $('#wbUndo');
  if (btn) {
    btn.disabled = true;
    btn.textContent = '撤销中…';
  }
  try {
    wbLog('开始撤销…');
    const r = await api('/api/writeback/undo', {});
    // 无论成败都用「剩余数」刷新按钮：中断后按钮要反映还剩多少，不是初始总数
    refreshUndoButton(r.left ?? 0);
    if (r.ok) {
      wbLog(`✓ 已移回 ${r.restored} 个 UP`, 'ok');
      if (r.specialUps?.length) {
        wbLog(`· ${r.specialUps.length} 个原本在「特别关注」，无法自动恢复，需要你手动处理：`, 'warn');
        wbLog(r.specialUps.join('、'), 'warn');
      }
      toast(`已撤销 ${r.restored} 个 UP`);
    } else {
      wbLog(`× 撤销中断：${r.error?.message ?? '未知'}（已移回 ${r.restored}/${r.total}）`, 'err');
      wbLog(`· 还剩 ${r.left ?? 0} 条未处理，可以再点一次继续`, 'info');
      toast('撤销中断', 'err');
      if (btn) {
        btn.disabled = false;
      }
    }
  } catch (e) {
    wbLog(`× 撤销失败：${e.message}`, 'err');
    toast(e.message, 'err');
    refreshUndoButton(n);
  } finally {
    state.undoRunning = false;
  }
}

/* ============================ 导入导出 ============================ */

const kb = (n) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.round(n / 1024)} KB`);

function summarizeText(s) {
  if (!s) return '';
  return `${s.ups} 个 UP（${s.withVideos} 个有视频）· ${s.videos} 个视频 · ${s.categories} 个分类`;
}

async function exportData() {
  const btn = $('#btnExportData');
  btn.disabled = true;
  try {
    // 桌面版：走原生保存对话框，数据不经过渲染进程
    if (globalThis.bili?.exportData) {
      const r = await globalThis.bili.exportData();
      if (r.canceled) return;
      if (!r.ok) return toast(r.error?.message || '导出失败', 'err');
      const name = String(r.path).split(/[\\/]/).pop();
      log(`已导出：${name}（${kb(r.bytes)}）· ${summarizeText(r.summary)}`, 'ok');
      toast(`已导出 ${r.summary.ups} 个 UP → ${name}`);
      return;
    }
    // 浏览器模式：普通下载
    const bundle = await api('/api/export', {});
    const ups = bundle.ups ?? [];
    const summary = {
      ups: ups.length,
      withVideos: ups.filter((u) => u.videos?.length).length,
      videos: ups.reduce((n, u) => n + (u.videos?.length ?? 0), 0),
      categories: (bundle.categories ?? []).length,
    };
    const text = JSON.stringify(bundle);
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    a.download = `bilifan-data-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
    log(`已导出 ${summarizeText(summary)}（${kb(text.length)}）`, 'ok');
    toast(`已导出 ${summary.ups} 个 UP`);
  } catch (e) {
    toast(e.message, 'err');
  } finally {
    btn.disabled = false;
  }
}

async function importData() {
  const btn = $('#btnImportData');
  btn.disabled = true;
  try {
    let result = null;
    if (globalThis.bili?.importData) {
      const r = await globalThis.bili.importData('merge');
      if (r.canceled) return;
      if (!r.ok) return toast(r.error?.message || '导入失败', 'err');
      result = r;
    } else {
      // 浏览器模式：让用户选文件
      const text = await pickFile();
      if (!text) return;
      const r = await api('/api/import', { text, mode: 'merge' });
      result = { ok: true, ...r };
    }

    const st = result.stats ?? {};
    log(
      `导入完成：新增 ${st.addedUps ?? 0} 个 UP · 更新 ${st.updatedUps ?? 0} · 保留本地 ${st.keptUps ?? 0}` +
        ` · 新增视频 ${st.addedVideos ?? 0}` +
        (st.addedAssignments ? ` · 归属 ${st.addedAssignments}` : ''),
      'ok'
    );
    if (st.keptAssignments) log(`${st.keptAssignments} 条手动归属保留了本地值（人工判断不覆盖）`, 'dim');
    toast(`导入完成：新增 ${st.addedUps ?? 0} 个 UP`);
    await refreshStatus();
    await refreshResults();
  } catch (e) {
    toast(e.message, 'err');
    log(`导入失败：${e.message}`, 'err');
  } finally {
    btn.disabled = false;
  }
}

function pickFile() {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.onchange = () => {
      const file = input.files?.[0];
      if (!file) return resolve(null);
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => resolve(null);
      reader.readAsText(file);
    };
    input.click();
  });
}

/* ============================ 事件 ============================ */

function bindEvents() {
  $('#btnStartChannel').addEventListener('click', async () => {
    $('#btnStartChannel').disabled = true;
    try {
      const r = await api('/api/channel/start', {});
      toast(r.channel.loggedIn ? '通道已就绪' : '通道已启动，但还没登录 B 站');
      await refreshStatus();
    } catch (e) {
      toast(e.message, 'err');
    } finally {
      $('#btnStartChannel').disabled = false;
    }
  });

  $('#channelPill').addEventListener('click', () => $('#btnStartChannel').click());

  $('#btnLogin').addEventListener('click', async () => {
    $('#btnLogin').disabled = true;
    toast('已打开登录窗口，请在浏览器里完成登录（最长等待 10 分钟）');
    try {
      const r = await api('/api/login', {});
      toast(r.loggedIn ? '登录成功' : '未检测到登录，可重试', r.loggedIn ? '' : 'err');
      await refreshStatus();
    } catch (e) {
      toast(e.message, 'err');
    } finally {
      $('#btnLogin').disabled = false;
    }
  });

  $('#btnSyncFollow').addEventListener('click', async () => {
    $('#btnSyncFollow').disabled = true;
    log('开始同步关注列表…');
    try {
      const r = await api('/api/followings/sync', { force: true });
      log(`关注列表同步完成：${r.count} 个 UP · ${r.pages} 页`, 'ok');
      toast(`关注列表：${r.count} 个 UP`);
      await refreshStatus();
    } catch (e) {
      log(`同步失败：${e.message}`, 'err');
      toast(e.message, 'err');
    } finally {
      $('#btnSyncFollow').disabled = false;
    }
  });

  $('#btnExportData').addEventListener('click', exportData);
  $('#btnImportData').addEventListener('click', importData);

  const importGroups = async (mode) => {
    const btns = [$('#btnImportGroupsMerge'), $('#btnImportGroupsReplace')];
    btns.forEach((b) => (b.disabled = true));
    try {
      const r = await api('/api/categories/from-groups', { mode });
      fillManual(r.categories);
      log(
        `已从 B 站导入 ${r.groups} 个分组（${mode === 'replace' ? '覆盖' : '合并'}），按当前分组归属了 ${r.assigned} 个 UP`,
        'ok'
      );
      toast(`导入 ${r.groups} 个分组 · 归属 ${r.assigned} 个 UP`);
      await refreshStatus();
      if (state.results.length) await refreshResults();
    } catch (e) {
      toast(e.message, 'err');
      log('导入分组失败：' + e.message, 'err');
    } finally {
      btns.forEach((b) => (b.disabled = false));
    }
  };
  $('#btnImportGroupsMerge').addEventListener('click', () => importGroups('merge'));
  $('#btnImportGroupsReplace').addEventListener('click', () => importGroups('replace'));

  /* ---- 数据检查 ---- */
  $('#btnToClassify').addEventListener('click', () => goStep(3));
  $('#btnBackToCrawl').addEventListener('click', () => goStep(1));
  $('#btnDataRefresh').addEventListener('click', () => loadData(1));

  $('#btnDataRefetchAll').addEventListener('click', () => {
    if (state.dataFilter === 'noUpload') {
      const m = $('#btnDataRefetchAll').textContent.match(/\d+/);
      const n = Number(m ? m[0] : 0);
      const mins = Math.max(1, Math.ceil((n * 1.5) / 60));
      if (!confirm(`将重新抓取 ${n} 个「确认无投稿」的 UP，用于核实判定是否准确。\n大约需要 ${mins} 分钟，期间不要关闭程序。继续？`)) return;
    }
    refetchAllEmpty();
  });
  // 补分区：每个 UP 一次请求，只补没有的，中途可停（全局单实例轮询 + 并发锁，P1-28④）
  $('#btnFillTids').addEventListener('click', async () => {
    if (state.tidsStarting || state.tidsTimer) return;
    const btn = $('#btnFillTids');
    const m = btn.textContent.match(/\d+/);
    const n = Number(m ? m[0] : 0);
    if (!n) return;
    const mins = Math.max(1, Math.ceil((n * 0.9) / 60));
    const ok = window.confirm(
      `将逐个拉取 ${n} 个 UP 的分区分布。\n\n` +
        `· 每个 UP 一次请求，大约 ${mins} 分钟\n` +
        `· 只补还没拿到的，已经有的会跳过\n` +
        `· 中途可以停，已补好的会保留\n\n继续吗？`
    );
    if (!ok) return;
    state.tidsStarting = true;
    btn.disabled = true;
    try {
      await api('/api/tids/fill', {});
      toast('已开始补分区，进度显示在按钮右侧');
      clearInterval(state.tidsTimer);
      state.tidsTimer = setInterval(async () => {
        const running = await pollTids();
        if (!running) {
          clearInterval(state.tidsTimer);
          state.tidsTimer = null;
          btn.disabled = false;
        }
      }, 1200);
      const running = await pollTids();
      if (!running) {
        clearInterval(state.tidsTimer);
        state.tidsTimer = null;
        btn.disabled = false;
      }
    } catch (e) {
      toast(e.message, 'err');
      btn.disabled = false;
    } finally {
      state.tidsStarting = false;
    }
  });

  $('#dataFilter').addEventListener('change', (e) => {
    state.dataFilter = e.target.value;
    loadData(1);
  });
  $('#dataSearch').addEventListener('input', () => {
    clearTimeout(state.dataTimer);
    state.dataTimer = setTimeout(() => loadData(1), 250);
  });
  $('#dataPager').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-dpage]');
    if (!btn || btn.disabled) return;
    loadData(Number(btn.dataset.dpage));
    $('#dataList').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  $('#dataList').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-refetch]');
    if (btn) {
      e.stopPropagation();
      refetchUp(Number(btn.dataset.refetch), btn);
      return;
    }
    if (e.target.closest('a')) return; // 视频链接不触发展开
    const row = e.target.closest('.data-item');
    if (row) toggleDetail(row.dataset.mid);
  });

  $('#btnFetch').addEventListener('click', startCrawl);
  $('#btnStop').addEventListener('click', async () => {
    const btn = $('#btnStop');
    btn.disabled = true;
    try {
      await api('/api/crawl/stop', {});
      toast('已请求停止');
    } catch (e) {
      toast(e.message, 'err');
    } finally {
      btn.disabled = false;
    }
  });

  $$('.step').forEach((s) =>
    s.addEventListener('click', () => {
      if (!s.disabled) goStep(Number(s.dataset.step));
    })
  );

  $$('#modeTabs .tab').forEach((t) => t.addEventListener('click', () => switchMode(t.dataset.mode)));
  $('#catInput').addEventListener('input', renderCategoryPreview);
  $('#btnPruneAssignments').addEventListener('click', pruneAssignments);
  $('#btnExtract').addEventListener('click', doExtract);
  $('#candChips').addEventListener('click', (e) => {
    const sub = e.target.closest('.subchip');
    if (sub) {
      const key = `${sub.dataset.group}|${sub.dataset.sub}`;
      if (state.selectedSplits.has(key)) state.selectedSplits.delete(key);
      else {
        state.selectedSplits.add(key);
        state.selectedGroups.add(sub.dataset.group);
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
  $('#candChips').addEventListener('change', (e) => {
    const sel = e.target.closest('.merge-sel');
    if (!sel || !sel.value) return;
    const from = sel.dataset.from;
    if (state.merges.get(from) === sel.value) return;
    state.merges.set(from, sel.value);
    state.selectedGroups.delete(from); // 合走了就不再单独成类
    renderCandChips();
    toast(`「${from}」将并入「${sel.value}」`);
  });
  $('#candChips').addEventListener('click', (e) => {
    const un = e.target.closest('[data-unmerge]');
    if (!un) return;
    e.stopPropagation();
    state.merges.delete(un.dataset.unmerge);
    renderCandChips();
  });

  $('#btnSelectTop').addEventListener('click', () => {
    state.selectedGroups = new Set(state.candidates.slice(0, 8).map((c) => c.tag));
    state.selectedSplits = new Set();
    state.merges = new Map();
    renderCandChips();
  });
  $('#btnUseCands').addEventListener('click', useCands);

  $('#presetChips').addEventListener('click', (e) => {
    const chip = e.target.closest('.chip');
    if (!chip) return;
    chip.classList.toggle('on');
    $('#btnUsePresets').disabled = !$$('#presetChips .chip.on').length;
  });
  $('#btnUsePresets').addEventListener('click', useSelectedPresets);

  $('#threshold').addEventListener('input', () => {
    $('#thresholdVal').textContent = (Number($('#threshold').value) / 100).toFixed(2);
  });
  $('#btnTplFill').addEventListener('click', () => {
    $('#catInput').value = '游戏: 游戏, 单机, 实况, 攻略, 原神\n科技数码: 数码, 手机, 评测, 装机, 编程\n美食: 美食, 探店, 做饭\n知识科普: 科普, 历史, 知识';
    renderCategoryPreview();
  });
  $('#btnClassify').addEventListener('click', doClassify);

  $('#groupNav').addEventListener('click', (e) => {
    const btn = e.target.closest('.gnav-item');
    if (!btn) return;
    state.currentGroup = btn.dataset.group;
    state.page = 1;
    renderResults();
  });
  $('#search').addEventListener('input', () => {
    state.page = 1;
    renderCards();
  });
  $('#sortBy').addEventListener('change', (e) => {
    state.sort = e.target.value;
    state.page = 1;
    renderCards();
  });
  $('#btnOrder').addEventListener('click', () => {
    state.desc = !state.desc;
    $('#btnOrder').textContent = state.desc ? '↓ 倒序' : '↑ 正序';
    state.page = 1;
    renderCards();
  });
  $('#goneMode').addEventListener('change', async (e) => {
    state.goneMode = e.target.value;
    state.page = 1;
    await refreshResults(); // 分组方式变了，要重新取
  });
  $('#pager').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-page]');
    if (!btn || btn.disabled) return;
    state.page = Number(btn.dataset.page) || 1;
    renderCards();
    $('#cards').scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  $('#cards').addEventListener('click', (e) => {
    const toggle = e.target.closest('[data-toggle]');
    if (!toggle) return;
    const list = toggle.parentElement.querySelector('.video-list');
    list.classList.toggle('open');
    toggle.textContent = list.classList.contains('open') ? '收起视频 ▴' : `命中 ${list.children.length} 个视频 ▾`;
  });
  // 加入分类（传 updater 读最新状态，防快速连点 lost update，P1-28⑦）
  $('#cards').addEventListener('change', async (e) => {
    const sel = e.target.closest('.cat-add');
    if (!sel || !sel.value) return;
    const mid = Number(sel.dataset.mid);
    const cat = sel.value;
    await saveCats(mid, (cur) => (cur.includes(cat) ? cur : [...cur, cat]));
  });

  // 移出分类 / 恢复算法结果
  $('#cards').addEventListener('click', async (e) => {
    const x = e.target.closest('.cat-x');
    if (x) {
      e.stopPropagation();
      const mid = Number(x.dataset.mid);
      const targetCat = x.dataset.cat;
      await saveCats(mid, (cur) => cur.filter((c) => c !== targetCat));
      return;
    }
    const reset = e.target.closest('[data-reset]');
    if (reset) {
      await saveCats(Number(reset.dataset.reset), []);
    }
  });

  $('#btnExportJson').addEventListener('click', () => {
    const blob = new Blob([JSON.stringify(state.results, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `bili-following-${Date.now()}.json`;
    a.click();
  });
  $('#btnExportCsv').addEventListener('click', () => {
    const rows = [['mid', 'UP名', '分类', '置信度', '命中标签']];
    for (const r of state.results) {
      rows.push([r.mid, r.uname, r.primary, (r.scores[0]?.conf ?? 0).toFixed(2), (r.scores[0]?.matchedTags ?? []).slice(0, 6).join('/')]);
    }
    const csv = '\ufeff' + rows.map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\r\n');
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    a.download = `bili-following-${Date.now()}.csv`;
    a.click();
  });
  $('#btnWriteback').addEventListener('click', openWriteback);

  $('#btnDiag').addEventListener('click', async () => {
    $('#modalTitle').textContent = '诊断';
    $('#modalBody').innerHTML = '<p class="muted">正在检查…</p>';
    $('#modal').classList.add('on');
    try {
      const r = await api('/api/diag', {});
      $('#modalBody').innerHTML = r.steps
        .map(
          (s) => `<div class="diag-item ${s.ok ? 'ok' : 'bad'}"><span class="dot"></span>
            <div><div class="name">${esc(s.name)}</div><div class="detail">${esc(s.detail)}</div></div></div>`
        )
        .join('');
    } catch (e) {
      $('#modalBody').innerHTML = `<div class="notice danger">诊断失败：${esc(e.message)}</div>`;
    }
  });

  // 重启：只有桌面版能做到。抓取中必须把后果说清楚，
  // 否则用户会以为跟刷新页面一样，一点就丢半天进度。
  $('#btnRestart').addEventListener('click', async () => {
    const crawl = state.status?.crawl;
    const running = !!crawl?.running;
    const where = crawl?.current ? `（当前：${crawl.current}）` : '';
    const msg = running
      ? `正在抓取 ${crawl.done}/${crawl.total}${where}\n\n` +
        '重启会中断这次抓取：\n' +
        '· 已经抓完的 UP 都会保存，不会白抓\n' +
        '· 正在抓的那一个会留到下次补抓\n' +
        '· 重启后不会自动接着抓，要重新点「开始抓取」\n\n' +
        '确定要重启吗？'
      : '重启会关闭窗口并重新启动程序，大约几秒。\n\n确定重启吗？';
    if (!window.confirm(msg)) return;
    if (!globalThis.bili?.restart) {
      toast('浏览器模式不支持重启，请手动关闭再打开', 'err');
      return;
    }
    try {
      toast('正在保存数据并重启…');
      await globalThis.bili.restart();
    } catch (e) {
      toast(`重启失败：${e.message}`, 'err');
    }
  });

  $('#btnCloseDrawer').addEventListener('click', closeDrawer);
  $('#scrim').addEventListener('click', closeDrawer);
  $('#btnCloseModal').addEventListener('click', () => $('#modal').classList.remove('on'));
  $('#modal').addEventListener('click', (e) => {
    if (e.target.id === 'modal') $('#modal').classList.remove('on');
  });

  ['recentN', 'hotN', 'limitUps', 'fetchMode', 'speed', 'cacheTtl', 'withTname'].forEach((id) =>
    document.getElementById(id)?.addEventListener('change', updateEstimate)
  );

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeDrawer();
      $('#modal').classList.remove('on');
    }
  });
}

/* ============================ 启动 ============================ */

(async function init() {
  bindEvents();
  renderCategoryPreview();
  renderCandChips();
  await refreshStatus();
  state.presets = state.status?.presets ?? [];
  renderPresetChips();

  // 恢复上次的分类标准
  if (state.status?.categories?.length) {
    fillManual(state.status.categories);
    // 显式查一次：防抖定时器在初始化阶段可能被后续调用取消，导致提示不出现
    await checkStaleAssignments();
  }
  const c = state.status?.crawl;
  if (c?.running) {
    log('检测到正在运行的任务，继续跟踪进度');
    startPolling();
  }
  if (state.status?.stats?.ups) {
    $$('.step')[1].disabled = false; // 数据检查
  }
  if (state.status?.stats?.withVideos) {
    $$('.step')[2].disabled = false; // 分类标准
    $('#btnClassify').disabled = false;
  }
  if (state.status?.categories?.length) {
    await refreshResults({ silent: true });
  }
})();
