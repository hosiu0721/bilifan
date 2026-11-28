/**
 * ui-writeback.js — 桌面版写回抽屉、撤销与数据包导入导出
 */

import { $, $$, esc, state, limitMaxNameLen, api, toast, log, refreshStatus } from './ui-core.js';
import { fillManual, checkStaleAssignments } from './ui-classify.js';
import { refreshResults } from './ui-results.js';

export function openDrawer() {
  $('#drawer').classList.add('on');
  $('#drawer').setAttribute('aria-hidden', 'false');
  $('#scrim').classList.add('on');
}

export function closeDrawer() {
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

export async function openWriteback() {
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
    // 无论成功、中断、互斥拒绝还是网络异常，都复位确认框并恢复交互（P1-11 / N-9 残留①）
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
      if (btn) btn.disabled = false;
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

export async function exportData() {
  const btn = $('#btnExportData');
  btn.disabled = true;
  try {
    if (globalThis.bili?.exportData) {
      const r = await globalThis.bili.exportData();
      if (r.canceled) return;
      if (!r.ok) return toast(r.error?.message || '导出失败', 'err');
      const name = String(r.path).split(/[\\/]/).pop();
      log(`已导出：${name}（${kb(r.bytes)}）· ${summarizeText(r.summary)}`, 'ok');
      toast(`已导出 ${r.summary.ups} 个 UP → ${name}`);
      return;
    }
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

export async function importData() {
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
    // 阶段 35：空库导入带分类的数据包时顺手填进分类输入框并刷新失效归属提示
    if (!$('#catInput').value.trim() && state.status?.categories?.length) {
      fillManual(state.status.categories);
      await checkStaleAssignments();
    }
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
