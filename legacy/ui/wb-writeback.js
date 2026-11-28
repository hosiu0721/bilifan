/**
 * wb-writeback.js — 扩展工作台写回抽屉、撤销与诊断弹窗
 */

import { finalize, MAX_GROUPS, MAX_NAME_LEN, BATCH_SIZE } from '../src/plan.js';
import { runWriteback as runWritebackFlow, runUndo, countUndoable, pruneUndoLog } from '../src/writeback-flow.js';
import { $, $$, sleep, esc, state, BATCH_DELAY, bg, toast } from './wb-core.js';
import { buildExtensionWritePlan } from './wb-classify.js';

let writePlan = null;
let wbLines = []; // 写回日志，重渲染后要能回填

export async function openWriteback() {
  if (!state.results.length) return toast('先完成分类', 'err');
  wbLines = [];
  openDrawer();
  $('#drawerBody').innerHTML = '<p class="muted">正在读取现有分组…</p>';
  $('#drawerFoot').innerHTML = '';
  try {
    state.biliGroups = await bg('groups');
  } catch (e) {
    $('#drawerBody').innerHTML = `<div class="notice danger">读取分组失败：${esc(e.message)}<br>写回前必须先读到现有分组，否则不知道哪些分类能复用、哪些要新建。</div>`;
    return;
  }
  writePlan = buildExtensionWritePlan();
  renderDrawer();
}

function renderDrawer() {
  const existing = state.biliGroups;
  const plan = finalize(writePlan.rows, existing);
  writePlan = plan;
  const undoInfo = countUndoable(state.lastWriteback ?? []);
  const blocked = plan.invalidNames.length > 0 || !plan.canRun;

  const rows = plan.rows
    .map(
      (p, i) => `
      <div class="map-row">
        <div class="from">${esc(p.category)}<small>${p.count} 个 UP${p.invalid ? ' · 名称超长' : ''}</small></div>
        <select data-idx="${i}">
          <option value="skip" ${p.skip ? 'selected' : ''}>不写回</option>
          <option value="new" ${!p.skip && p.target === 'new' ? 'selected' : ''}>＋ 新建同名分组</option>
          ${existing
            .map(
              (g) =>
                `<option value="${g.tagid}" ${!p.skip && String(p.target) === String(g.tagid) ? 'selected' : ''}>→ ${esc(g.name)}（${g.count}）</option>`
            )
            .join('')}
        </select>
      </div>`
    )
    .join('');

  $('#drawerBody').innerHTML = `
    <div class="notice">
      <b>写回会真的修改你 B 站的关注分组。</b><br>
      · 一个 UP 只能属于一个分组，写入即「移动」，会覆盖它原来的分组<br>
      · 组名 ≤ ${MAX_NAME_LEN} 字；分组数量有上限但数字随账号变化（经验值 ${MAX_GROUPS} 个，超了建组会被拒）<br>
      · 每批 ${BATCH_SIZE} 个、间隔 ${BATCH_DELAY / 1000}s，中断后可点「撤销」回滚<br>
      · 特别关注（-10）的 UP 会一起写回，和普通分组并存
    </div>
    ${plan.overSoftLimit ? `<div class="notice warn">分组数会变成 <b>${plan.afterCount}</b> 个，超过经验值 ${MAX_GROUPS} 个 —— 仍可执行，但新建分组可能被 B 站拒绝。真被拒会在建组处中断，已完成的可以撤销。</div>` : ''}
    ${undoInfo.special ? `<div class="notice warn">上次写回有 <b>${undoInfo.special}</b> 个 UP 原本在「特别关注」，撤销无法自动恢复，需要你手动处理。</div>` : ''}
    ${plan.invalidNames.length ? `<div class="notice danger">这些分类名超过 ${MAX_NAME_LEN} 字，无法建组：${plan.invalidNames.map(esc).join('、')}</div>` : ''}
    <div class="plan-line">现有分组 <b>${existing.length}</b> 个：${existing.map((g) => esc(g.name)).join('、') || '仅默认分组'}</div>
    <div class="plan-line">本次新建 <b>${plan.willCreate.length}</b> 个 → 完成后共 <b>${plan.afterCount}</b> 个分组</div>
    <div class="plan-line">本次移动 <b>${plan.moveCount}</b> 个 UP</div>
    <div class="divider"></div>
    ${rows}
    <label class="check" style="margin-top:14px">
      <input type="checkbox" id="wbConfirm" ${blocked ? 'disabled' : ''}>
      我确认执行写回，并了解会覆盖这些 UP 的现有分组
    </label>
    <div id="wbLog" class="muted" style="margin-top:12px;font-size:12px;line-height:1.9"></div>
  `;

  $('#drawerFoot').innerHTML = `
    <button class="btn ghost" id="wbCancel">取消</button>
    <button class="btn danger" id="wbUndo" ${undoInfo.undoable ? '' : 'disabled'}>撤销上次写回${undoInfo.undoable ? `（${undoInfo.undoable} 个）` : ''}</button>
    <button class="btn primary" id="wbRun" disabled>执行写回</button>
  `;

  $('#wbConfirm').addEventListener('change', (e) => {
    $('#wbRun').disabled = !e.target.checked;
  });
  renderWbLog();
  $$('#drawerBody select').forEach((sel) => {
    sel.addEventListener('change', (e) => {
      const idx = Number(e.target.dataset.idx);
      const val = e.target.value;
      writePlan.rows[idx].skip = val === 'skip';
      writePlan.rows[idx].target = val;
      renderDrawer();
    });
  });
  $('#wbCancel').addEventListener('click', closeDrawer);
  $('#wbUndo').addEventListener('click', undoWriteback);
  $('#wbRun').addEventListener('click', runWriteback);
}

function renderWbLog() {
  const box = $('#wbLog');
  if (!box) return;
  box.innerHTML = wbLines.map((l) => `<div class="${l.cls}">${esc(l.msg)}</div>`).join('');
  box.scrollTop = box.scrollHeight;
}

function wbLog(msg, cls = '') {
  wbLines.push({ msg, cls });
  const box = $('#wbLog');
  if (!box) return;
  const line = document.createElement('div');
  if (cls) line.className = cls;
  line.textContent = msg;
  box.appendChild(line);
  box.scrollTop = box.scrollHeight;
}

async function runWriteback() {
  const plan = writePlan;
  if (!plan?.canRun) return toast('当前计划不可执行，请先处理提示项', 'err');
  const active = plan.rows.filter((r) => !r.skip);
  if (!active.length) return toast('没有要写回的分类', 'err');

  $('#wbRun').disabled = true;
  $('#wbConfirm').disabled = true;
  $$('#drawerBody select').forEach((s) => (s.disabled = true));

  let aborted = false;
  try {
    const r = await runWritebackFlow(active, {
      createGroup: (name) => bg('createGroup', { name }),
      setGroup: (fids, tagid) => bg('setGroup', { fids, tagid }),
      getOrigTag: (mid) => {
        const t = state.ups.find((u) => u.mid === mid)?.origTag;
        return t != null && Number.isFinite(Number(t)) ? Number(t) : 0;
      },
      sleep,
      onLog: (msg, level) => wbLog(level === 'err' ? msg : `✓ ${msg}`, level === 'err' ? 'err' : 'ok'),
    });

    aborted = !r.ok;
    state.lastWriteback = r.undo;

    if (r.ok) {
      wbLog(`全部完成，共移动 ${r.moved} 个 UP`, 'ok');
      toast(`写回完成：${r.moved} 个 UP`);
    } else {
      wbLog(`· 已完成 ${r.completedRows}/${r.totalRows} 个分类，已移动 ${r.moved} 个`, 'err');
      toast(r.error?.message ?? '写回中断', 'err');
    }
  } catch (e) {
    aborted = true;
    wbLog(`× 中断：${e.message}`, 'err');
    toast(e.message, 'err');
  } finally {
    if (state.lastWriteback?.length) {
      await chrome.storage.local.set({ bf_undo: state.lastWriteback, bf_undo_at: Date.now() });
      if (aborted) wbLog('· 已完成的部分已记录，可点「撤销」回滚');
    }
    if (!aborted) {
      state.biliGroups = await bg('groups').catch(() => state.biliGroups);
      writePlan = buildExtensionWritePlan();
    }
    renderDrawer();
  }
}

async function undoWriteback() {
  if (state.undoRunning) return;
  const entries = state.lastWriteback ?? [];
  const info = countUndoable(entries);
  if (!info.undoable) {
    return toast(info.special ? '剩余记录均为「特别关注」，无法自动撤销，请手动处理' : '没有可撤销的记录', 'err');
  }
  if (
    !window.confirm(
      `确认把这 ${info.undoable} 个 UP 移回写回前的分组？` +
        (info.special ? `\n（另有 ${info.special} 个原本在「特别关注」，会跳过不自动恢复）` : '')
    )
  ) {
    return;
  }

  state.undoRunning = true;
  const btn = $('#wbUndo');
  if (btn) btn.disabled = true;
  try {
    const r = await runUndo(entries, {
      setGroup: (fids, tagid) => bg('setGroup', { fids, tagid }),
      sleep,
      delayMs: BATCH_DELAY,
      onLog: (msg, level) => wbLog(msg, level === 'err' ? 'err' : level === 'warn' ? 'warn' : 'dim'),
    });
    const next = pruneUndoLog(state.lastWriteback, entries, r.consumed);
    if (next !== null) {
      state.lastWriteback = next.length ? next : null;
      if (next.length) {
        await chrome.storage.local.set({ bf_undo: next, bf_undo_at: Date.now() });
      } else {
        await chrome.storage.local.remove(['bf_undo', 'bf_undo_at']);
      }
    }
    if (r.ok) {
      wbLog(`撤销完成，已移回 ${r.restored} 个 UP`, 'ok');
      toast(`已撤销 ${r.restored} 个`);
    } else {
      wbLog(`× 撤销中断：${r.error?.message ?? '未知'}（已移回 ${r.restored}/${r.total}）`, 'err');
      toast('撤销中断', 'err');
    }
    renderDrawer();
  } catch (e) {
    wbLog(`× 撤销中断：${e.message}`, 'err');
    toast(e.message, 'err');
  } finally {
    state.undoRunning = false;
  }
}

/* ============================ 抽屉 / 弹窗 ============================ */

export function openDrawer() {
  writePlan = null;
  $('#drawer').classList.add('on');
  $('#drawer').setAttribute('aria-hidden', 'false');
  $('#scrim').classList.add('on');
}

export function closeDrawer() {
  $('#drawer').classList.remove('on');
  $('#drawer').setAttribute('aria-hidden', 'true');
  $('#scrim').classList.remove('on');
  writePlan = null;
}

export async function runDiag() {
  $('#modalBody').innerHTML = '<p class="muted">正在逐项检查…</p>';
  $('#modal').classList.add('on');
  try {
    const { steps, me } = await bg('diag');
    $('#modalBody').innerHTML = steps
      .map(
        (s) => `<div class="diag-item ${s.ok ? 'ok' : 'bad'}">
          <span class="dot"></span>
          <div><div class="name">${esc(s.name)}</div><div class="detail">${esc(s.detail)}</div></div>
        </div>`
      )
      .join('');
    if (!me?.isLogin) {
      $('#modalBody').innerHTML += '<div class="notice danger" style="margin-top:14px">未检测到登录态。请在数据通道那个 bilibili 标签页里登录，然后重试。</div>';
    }
  } catch (e) {
    $('#modalBody').innerHTML = `<div class="notice danger">诊断失败：${esc(e.message)}</div>`;
  }
}
