/**
 * workbench.js — 扩展工作台入口（会话恢复、事件绑定与初始化）
 */

import { PRESETS } from '../src/dict.js';
import { buildBundle, validateBundle, mergeBundle } from '../src/portable.js';
import { $, $$, state, watchExtensionReload, renderVersion, showAbout, bg, toast, log } from './wb-core.js';
import {
  cachePut,
  cacheClear,
  cacheClearFollowings,
  cacheAll,
  loadSettings,
  saveSettings,
  syncThresholdLabel,
  updateEstimate,
} from './wb-cache.js';
import {
  setFetchHooks,
  goStep,
  unlockSteps,
  renderAccount,
  renderCacheStat,
  renderFollowStat,
  updateFetchButton,
  startFetch,
} from './wb-fetch.js';
import {
  renderCategoryPreview,
  renderCandChips,
  doExtract,
  fillManual,
  useCands,
  switchMode,
  renderPresetChips,
  recomputeResults,
  doClassify,
  renderResults,
  renderCards,
  download,
  exportJson,
  exportCsv,
} from './wb-classify.js';
import { openWriteback, closeDrawer, runDiag } from './wb-writeback.js';

setFetchHooks({ onFetchComplete: renderCategoryPreview });

/* ============================ 初始化 ============================ */

async function restoreSession() {
  // P2-1：记录恢复前版本号；若异步读 IDB 期间用户已开始抓取/导入/清缓存，放弃回填防覆盖新状态
  const ver = state.upsVersion;
  const cached = await cacheAll();
  if (state.busy || state.running || state.upsVersion !== ver) return;
  if (!cached.length) {
    renderCacheStat(0);
    renderFollowStat();
    return;
  }
  renderCacheStat(cached.length);
  renderFollowStat();
  const { bf_meta: meta, bf_undo } = await chrome.storage.local.get(['bf_meta', 'bf_undo']);
  if (state.busy || state.running || state.upsVersion !== ver) return;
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
      state.upsVersion += 1;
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
      // N-27：已有分类结果（或导入同时带分类与 UP 数据）时立即刷新结果视图并保留合法手动归属
      if (state.results.length || (state.categories.length && state.ups.length)) {
        recomputeResults();
      } else {
        unlockSteps();
      }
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
    // P2-21：清缓存同步清掉撤销记录，避免「撤销上次写回」指向空数据
    await chrome.storage.local.remove(['bf_meta', 'bf_undo', 'bf_undo_at']);
    state.upsVersion += 1;
    state.ups = [];
    state.results = [];
    state.overrides = {};
    state.candidates = [];
    state.lastWriteback = null;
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
  setTimeout(() => {
    try {
      window.sessionStorage.removeItem('bf_auto_reload');
    } catch {}
  }, 5000);
})();
