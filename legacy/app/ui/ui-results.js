/**
 * ui-results.js — 桌面版分类结果渲染、筛选排序、分页与手动归属更新
 */

import { $, $$, esc, fmtNum, fmtDate, state, api, toast } from './ui-core.js';

export async function refreshResults({ silent = true } = {}) {
  // P2-1：请求序号防过期响应覆盖恢复会话/重分类后的最新 state.results
  const reqId = ++state.resultsReqId;
  try {
    const r = await api(
      `/api/results?threshold=${Number($('#threshold')?.value ?? 30) / 100}&multi=${$('#multiLabel')?.checked ?? true}&goneMode=${state.goneMode}`
    );
    if (reqId !== state.resultsReqId) return false;
    state.results = r.results;
    state.groups = r.groups;
    state.categories = r.categories;
    renderResults();
    // P1-28⑤：结果可用时即解锁第 4 步（恢复会话后可直接进结果/写回页）
    if (state.results.length && $$('.step')[3]) $$('.step')[3].disabled = false;
    return true;
  } catch (e) {
    if (reqId !== state.resultsReqId) return false;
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
export function saveCats(mid, listOrUpdater) {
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

export function renderResults() {
  const groups = state.groups;
  const total = state.results.length;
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

export function renderCards() {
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
