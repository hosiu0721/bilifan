/**
 * ui-data.js — 桌面版数据检查面板（筛选分页、单/批量重抓、补分区与明细展开）
 */

import { $, esc, fmtNum, fmtDate, state, isRiskCode, api, toast, log, refreshStatus } from './ui-core.js';

/**
 * 批量重抓当前筛选出来的 UP。
 * 风控保护（和 crawler 一致）：每个之间留间隔，连续失败或命中风控即停。
 */
export async function refetchAllEmpty() {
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
        if (isRiskCode(code)) {
          halted = `触发风控（${code}），已停止。建议等 30 分钟以上再试。`;
          break;
        }
        if (streak >= 3) {
          halted = '连续 3 个失败，已停止（可能是风控或网络问题）。';
          break;
        }
      }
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

export async function loadData(page) {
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

/** 轮询补分区任务，返回 true 表示仍在运行 */
export async function pollTids() {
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
  const btnAll = $('#btnDataRefetchAll');
  if (btnAll) {
    const show = (state.dataFilter === 'blocked' || state.dataFilter === 'noUpload') && r.total > 0;
    btnAll.hidden = !show;
    btnAll.textContent = show ? `批量重新抓取（${r.total} 个）` : '批量重新抓取';
  }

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
  const badge = u.videoCount
    ? '<span class="badge ok">正常</span>'
    : u.emptyKind === 'no-upload'
    ? '<span class="badge">确认无投稿</span>'
    : u.status === 'fail'
    ? '<span class="badge err">接口返空' + (u.errorCode ? '（' + esc(u.errorCode) + '）' : '') + ' · 可重试</span>'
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
export async function toggleDetail(mid) {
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
export async function refetchUp(mid, btn) {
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
