/**
 * wb-fetch.js — 扩展工作台步骤切换、账号状态与抓取流程
 */

import { MAX_GROUPS } from '../src/plan.js';
import { isRiskCode } from '../src/retry-policy.js';
import { collectFollowings } from '../src/paginate.js';
import { parseOrigTag } from '../src/portable.js';
import {
  $,
  $$,
  sleep,
  esc,
  state,
  SPEED,
  UP_DEADLINE,
  COOLDOWN_MS,
  bg,
  bgWithRetry,
  withDeadline,
  startWatchdog,
  stopWatchdog,
  tick,
  setPhase,
  toast,
  log,
} from './wb-core.js';
import { cacheGetFollowings, cachePutFollowings, cacheGet, cachePut, cacheAll, updateEstimate } from './wb-cache.js';

const hooks = {
  onFetchComplete: () => {},
};

export function setFetchHooks(next) {
  Object.assign(hooks, next);
}

/* ============================ 步骤切换 ============================ */

export function goStep(n) {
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
export async function ensureGroupInfo() {
  if (!state.biliGroups.length) {
    try {
      state.biliGroups = await bg('groups', {}, 30000);
    } catch {
      return;
    }
  }
  renderGroupHint();
}

export function renderGroupHint() {
  const el = $('#groupHint');
  if (!el) return;
  const n = state.biliGroups.length;
  if (!n) {
    el.textContent = '';
    return;
  }
  const left = MAX_GROUPS - n;
  if (left <= 0) {
    el.className = 'hint warn';
    el.textContent = `你已有 ${n} 个关注分组，超过经验值 ${MAX_GROUPS} 个。仍可尝试新建，但 B 站可能会拒绝——被拒时写回会中断，已完成部分可撤销。`;
  } else {
    el.className = 'hint';
    el.textContent = `B站现有 ${n} 个关注分组，估计还能新建 ${left} 个（经验值，非官方数字）。`;
  }
}

export function unlockSteps() {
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

export function renderAccount() {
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

export function renderCacheStat(count) {
  $('#cacheStat').innerHTML = `<span class="kv">视频缓存 <b>${count ?? 0}</b> 个 UP</span>`;
}

export async function renderFollowStat() {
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

export function updateFetchButton() {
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

export async function startFetch() {
  if (state.busy) return;
  state.upsVersion += 1;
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
  const effMode = () => (state.liteMode ? 'lite' : mode);
  const effTagLimit = () => (state.liteMode ? 2 : baseTagLimit);
  const speed = SPEED[$('#speed').value] ?? SPEED.normal;

  startWatchdog();

  try {
    log('正在打开 bilibili 页面作为数据通道（后台标签页，不会打扰你）');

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
      cachePutFollowings(followRecord);
    }

    state.upsVersion += 1;
    state.ups = followRecord.list.map((u) => ({ ...u, videos: [], ...parseOrigTag(u.tag) }));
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

    let cursor = 0;
    let ok = 0;
    let fail = 0;
    let cached = 0;
    let videoCount = 0;
    let done = 0;
    let sysFail = 0;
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

          if (!state.slowdown && [-992, -995, -998].includes(e.code)) {
            state.slowdown = true;
            const slower = { interval: Math.min(900, Math.round(speed.interval * 1.8)), concurrency: 2 };
            bg('config', slower, 15000).catch(() => {});
            log(`⚠ 检测到请求超时，已自动降速到 间隔 ${slower.interval}ms / 并发 ${slower.concurrency}`, 'err');
          }

          if (e.code === -412) {
            sysFail = 0;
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
      hooks.onFetchComplete();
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
