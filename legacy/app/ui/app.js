/**
 * app.js — 本地版工作台入口（事件绑定与启动流程）
 */

import {
  $,
  $$,
  esc,
  csvCell,
  state,
  setCoreHooks,
  api,
  toast,
  log,
  goStep,
  updateEstimate,
  refreshStatus,
  startPolling,
  startCrawl,
} from './ui-core.js';
import {
  renderPresetChips,
  useSelectedPresets,
  checkStaleAssignments,
  pruneAssignments,
  renderCategoryPreview,
  doExtract,
  renderCandChips,
  useCands,
  fillManual,
  switchMode,
  doClassify,
} from './ui-classify.js';
import { refreshResults, saveCats, renderResults, renderCards } from './ui-results.js';
import { refetchAllEmpty, loadData, pollTids, toggleDetail, refetchUp } from './ui-data.js';
import { closeDrawer, openWriteback, exportData, importData } from './ui-writeback.js';

setCoreHooks({
  onEnterData: () => loadData(state.dataPage),
  onCrawlDone: () => refreshResults(),
});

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
    if (e.target.closest('a')) return;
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
    state.selectedGroups.delete(from);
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
    await refreshResults();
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
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `bili-following-${Date.now()}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  });
  $('#btnExportCsv').addEventListener('click', () => {
    const rows = [['mid', 'UP名', '分类', '置信度', '命中标签']];
    for (const r of state.results) {
      rows.push([r.mid, r.uname, r.primary, (r.scores[0]?.conf ?? 0).toFixed(2), (r.scores[0]?.matchedTags ?? []).slice(0, 6).join('/')]);
    }
    const csv = '\ufeff' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `bili-following-${Date.now()}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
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

  // 重启：只有桌面版能做到。抓取中必须把后果说清楚。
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
    await checkStaleAssignments();
  }
  const c = state.status?.crawl;
  if (c?.running) {
    log('检测到正在运行的任务，继续跟踪进度');
    startPolling();
  }
  if (state.status?.categories?.length) {
    await refreshResults({ silent: true });
  }
})();
