/**
 * wb-classify.js — 扩展工作台分类标准、候选提取、结果渲染与导出
 */

import { parseCategories, classifyAll, groupResults, norm } from '../src/classify.js';
import { extractCandidates, categoriesFromSelection } from '../src/tagpool.js';
import { PRESETS } from '../src/dict.js';
import { buildWritePlan, MAX_GROUPS, MAX_NAME_LEN } from '../src/plan.js';
import { pruneInvalidAssignments } from '../src/portable.js';
import { $, $$, esc, fmtNum, csvCell, state, toast, log } from './wb-core.js';
import { saveSettings } from './wb-cache.js';
import { goStep, unlockSteps } from './wb-fetch.js';

/* ============================ 分类标准 ============================ */

export function renderCategoryPreview() {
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

export function renderCandChips() {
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

export async function doExtract() {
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

export function fillManual(cats) {
  $('#catInput').value = cats.map((c) => `${c.name}: ${c.keywords.join(', ')}`).join('\n');
  switchMode('manual');
  renderCategoryPreview();
  saveSettings();
}

export function useCands() {
  const splits = [...state.selectedSplits].map((k) => {
    const [group, sub] = k.split('|');
    return { group, sub };
  });
  const cats = categoriesFromSelection({ groups: [...state.selectedGroups], splits });
  if (!cats.length) return;
  fillManual(cats);
  toast(`已生成 ${cats.length} 个分类，可继续手动调整关键词`);
}

export function switchMode(mode) {
  $$('.tab').forEach((t) => t.classList.toggle('is-active', t.dataset.mode === mode));
  $$('.tabpane').forEach((p) => p.classList.toggle('is-active', p.dataset.pane === mode));
}

export function renderPresetChips() {
  $('#presetChips').innerHTML = PRESETS.map(
    (p) => `<button class="chip" data-preset="${esc(p.name)}">${esc(p.name)} <small>${p.keywords.length} 词</small></button>`
  ).join('');
}

/** 用当前 state.categories 与 state.ups 重算分类结果并重绘（保留合法 overrides，不强行跳步） */
export function recomputeResults() {
  if (!state.categories.length || !state.ups.length) return false;
  const threshold = Number($('#threshold').value) / 100;
  const targets = state.ups.filter((u) => !u.skipped);
  state.results = classifyAll(targets, state.categories, { threshold, multi: $('#multiLabel').checked });
  state.overrides = pruneInvalidAssignments(state.overrides, state.categories, { single: true }).assignments;
  renderResults();
  unlockSteps();
  return true;
}

export function doClassify() {
  const cats = parseCategories($('#catInput').value);
  if (!cats.length) return toast('请先定义至少一个分类', 'err');

  // P2-19：解析不再静默截断，超长名称在本地仍可预览分类，同时给明确提示并在写回抽屉按 plan.js:finalize 拦截建组
  const overlong = cats.filter((c) => c.name.length > MAX_NAME_LEN);
  if (overlong.length) toast(`${overlong.length} 个分类名称超过 ${MAX_NAME_LEN} 字，写回时无法建组`, 'err');

  state.categories = cats;
  const threshold = Number($('#threshold').value) / 100;
  // 被「抓取上限」跳过的 UP 不参与分类，避免混进「未抓到视频」虚增数字
  const targets = state.ups.filter((u) => !u.skipped);
  state.results = classifyAll(targets, cats, { threshold, multi: $('#multiLabel').checked });
  // N-27：保留指向有效分类的导入/手动归属，仅剔除失效项，不再整表清空
  state.overrides = pruneInvalidAssignments(state.overrides, cats, { single: true }).assignments;
  state.currentGroup = '__all__';

  const okCount = state.results.filter((r) => r.status === 'ok').length;
  log(`分类完成：${okCount} 个 UP 已归类，${state.results.length - okCount} 个未归类`, 'ok');
  renderResults();
  unlockSteps();
  goStep(3);
  if (!overlong.length) toast(`分类完成：${okCount}/${state.results.length} 已归类`);
}

/* ============================ 结果渲染 ============================ */

export function effectivePrimary(r) {
  return state.overrides[r.mid] ?? r.primary;
}

export function currentGroups() {
  const mapped = state.results.map((r) => {
    const ov = state.overrides[r.mid];
    const primary = ov ?? r.primary;
    // 与桌面端对齐：保留副分类参与分组，写回阶段由 buildWritePlan + primaryOf 统一一对一裁决（P1-10）
    const categories = ov ? [ov] : [r.primary, ...(r.secondary ?? [])].filter(Boolean);
    return { ...r, primary, categories };
  });
  return groupResults(mapped);
}

export function buildExtensionWritePlan() {
  const primaryOf = new Map(state.results.map((r) => [Number(r.mid), effectivePrimary(r)]));
  return buildWritePlan(currentGroups(), state.biliGroups, null, { primaryOf });
}

export function renderResults() {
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

export function renderCards() {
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

export function download(name, content, mime) {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
}

export function exportJson() {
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

export function exportCsv() {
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
  const csv = '\ufeff' + rows.map((r) => r.map(csvCell).join(',')).join('\r\n');
  download(`bili-following-${Date.now()}.csv`, csv, 'text/csv;charset=utf-8');
  toast('已导出 CSV');
}
