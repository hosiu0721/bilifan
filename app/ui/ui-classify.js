/**
 * ui-classify.js — 桌面版分类标准（手动编辑、模板、候选提取、失效归属检查与分类执行）
 */

import {
  $,
  $$,
  esc,
  state,
  limitMaxGroups,
  limitMaxNameLen,
  api,
  toast,
  log,
  goStep,
  refreshStatus,
} from './ui-core.js';
import { refreshResults } from './ui-results.js';

/** 与 src/classify.js:norm 保持一致，供实时预览解析使用（P1-27） */
export function normCat(s) {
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
export function parseManual(text) {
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
export function renderPresetChips() {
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

export function useSelectedPresets() {
  const chosenNames = new Set($$('#presetChips .chip.on').map((el) => el.dataset.preset));
  const picked = (state.presets ?? []).filter((p) => chosenNames.has(p.name));
  if (!picked.length) return toast('请先点选至少一个模板', 'err');
  fillManual(picked);
  toast(`已应用 ${picked.length} 个模板`);
}

/** 检查有没有归属指向「已不存在的分类名」 */
export async function checkStaleAssignments() {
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
    console.warn('[prune] 检查失效归属失败：' + e.message);
  }
}

export async function pruneAssignments() {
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

export function renderCategoryPreview() {
  const cats = parseManual($('#catInput').value);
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
  $('#catSummary').textContent = over
    ? `共 ${cats.length} 个分类 · 超过经验值 ${maxGroups} 个，建组可能被 B 站拒绝`
    : `共 ${cats.length} 个分类`;
  $('#catSummary').classList.toggle('warn', over);
}

export async function doExtract() {
  const minUp = Math.max(1, Number($('#minCoverage').value) || 2);
  $('#btnExtract').disabled = true;
  try {
    const r = await api('/api/candidates', { minUpCoverage: minUp });
    state.candidates = r.candidates;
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

export function renderCandChips() {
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

      const baseNames = (state.categories ?? []).map((x) => x.name).filter((n) => n && n !== c.tag);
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

export async function useCands() {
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

export function fillManual(cats) {
  $('#catInput').value = cats.map((c) => `${c.name}: ${c.keywords.join(', ')}`).join('\n');
  switchMode('manual');
  renderCategoryPreview();
}

export function switchMode(mode) {
  $$('#modeTabs .tab').forEach((t) => t.classList.toggle('is-active', t.dataset.mode === mode));
  $$('.tabpane').forEach((p) => p.classList.toggle('is-active', p.dataset.pane === mode));
}

export async function doClassify() {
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
