import { readFileSync, writeFileSync } from 'node:fs';
const p = 'app/ui/app.js';
let s = readFileSync(p, 'utf8');

/* 1) 批量重抓函数（插在 loadData 之前） */
if (!s.includes('async function refetchAllEmpty')) {
  s = s.split('async function loadData(page) {').join(`/**
 * 批量重抓当前筛选出来的 UP。
 * 用途：那批「确认无投稿」是旧判定逻辑留下的，可能混着接口退化导致的误判，
 * 逐个点太麻烦，这里串行跑一遍，让每一条重新判定。
 */
async function refetchAllEmpty() {
  const btn = $('#btnDataRefetchAll');
  const filter = state.dataFilter;
  const q = $('#dataSearch').value.trim();

  // 先把命中的 mid 全取出来（接口分页，逐页收集）
  const mids = [];
  for (let p = 1; p <= 20; p++) {
    const r = await api('/api/data/list', { filter, q, page: p, pageSize: 200 });
    mids.push(...r.items.map((u) => u.mid));
    if (p >= r.pages) break;
  }
  if (!mids.length) return toast('没有需要重抓的 UP', 'err');

  btn.disabled = true;
  $('#btnDataRefresh').disabled = true;
  let saved = 0;
  let stillEmpty = 0;
  let failed = 0;
  try {
    for (let i = 0; i < mids.length; i++) {
      btn.textContent = \\`重抓中 \\${i + 1}/\\${mids.length}\\`;
      try {
        const r = await api('/api/data/refetch', { mid: mids[i] });
        if (r.videoCount) saved += 1;
        else if (r.emptyKind === 'no-upload') stillEmpty += 1;
        else failed += 1;
      } catch {
        failed += 1;
      }
    }
    log(
      \\`批量重抓完成：救回 \\${saved} 个 · 确认无投稿 \\${stillEmpty} 个 · 仍失败 \\${failed} 个\\`,
      saved ? 'ok' : 'dim'
    );
    toast(\\`重抓完成：救回 \\${saved} 个\\`);
  } finally {
    btn.disabled = false;
    $('#btnDataRefresh').disabled = false;
    btn.textContent = '批量重新抓取';
    await loadData(1);
  }
}

async function loadData(page) {`);
}

/* 2) 按筛选显示按钮 */
s = s.split("  $('#dataCount').textContent = `${r.total} 个匹配`;").join(
  `  $('#dataCount').textContent = \\`\\${r.total} 个匹配\\`;
  // 只有这两种筛选才需要「批量重抓」——它们的判定可能过时
  const btnAll = $('#btnDataRefetchAll');
  if (btnAll) {
    const show = (state.dataFilter === 'blocked' || state.dataFilter === 'noUpload') && r.total > 0;
    btnAll.hidden = !show;
    btnAll.textContent = show ? \\`批量重新抓取（\\${r.total} 个）\\` : '批量重新抓取';
  }`
);

/* 3) 事件绑定 */
s = s.split("  $('#btnDataRefresh').addEventListener('click', () => loadData(1));").join(
  `  $('#btnDataRefresh').addEventListener('click', () => loadData(1));
  $('#btnDataRefetchAll').addEventListener('click', () => {
    if (state.dataFilter === 'noUpload') {
      const n = Number(($('#btnDataRefetchAll').textContent.match(/\\d+/) ?? [0])[0]);
      if (!confirm(\`将重新抓取 \${n} 个「确认无投稿」的 UP，用于核实判定是否准确。\\n\\n大约需要 \${Math.ceil(n * 1.5 / 60)} 分钟，期间不要关闭程序。继续？\`)) return;
    }
    refetchAllEmpty();
  });`
);
writeFileSync(p, s);
console.log('ok', s.includes('refetchAllEmpty'), s.includes('btnDataRefetchAll'));
