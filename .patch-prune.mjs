import { readFileSync, writeFileSync } from 'node:fs';

/* ================= server：清理失效归属 ================= */
let s = readFileSync('app/server.js', 'utf8');
if (!s.includes('/api/assignments/prune')) {
  const anchor = [
    "  'POST /api/categories': async ({ categories }) => {",
    '    const parsed = Array.isArray(categories) ? categories : parseCategories(categories ?? \'\');',
    '    store.setCategories(parsed);',
    '    return { categories: parsed };',
    '  },',
  ].join('\n');
  if (!s.includes(anchor)) throw new Error('categories 路由未匹配');
  const withPrune = anchor + `

  /**
   * 清理失效归属：assignments 里指向「已不存在的分类名」的条目。
   * 场景：分类标准删掉了某个名字（或改名），但手动归属还写着旧名字，
   * 结果里就会冒出一个分类标准里根本没有的分组，写回时还会占名额。
   */
  'POST /api/assignments/prune': async ({ dryRun = false } = {}) => {
    const valid = new Set(store.getCategories().map((c) => c.name));
    const assignments = store.getAssignments();
    const affected = {};
    const names = new Set();

    for (const [mid, list] of Object.entries(assignments)) {
      const keep = list.filter((n) => valid.has(n));
      const dropped = list.filter((n) => !valid.has(n));
      if (!dropped.length) continue;
      affected[mid] = keep;
      for (const n of dropped) names.add(n);
    }

    const count = Object.keys(affected).length;
    if (!dryRun && count) {
      for (const [mid, keep] of Object.entries(affected)) store.setAssignments(Number(mid), keep);
      store.flush();
      log(\`清理失效归属：\${count} 条（\${[...names].join('、')}）\`);
    }

    return { dryRun, affected: count, names: [...names] };
  },`;
  s = s.split(anchor).join(withPrune);
  writeFileSync('app/server.js', s);
}
console.log('server ok:', s.includes('/api/assignments/prune'));

/* ================= HTML：提示条 + 按钮 ================= */
let h = readFileSync('app/ui/app.html', 'utf8');
if (!h.includes('btnPruneAssignments')) {
  const anchor = '        <div id="catSummary" class="muted"></div>';
  if (!h.includes(anchor)) throw new Error('catSummary 未找到');
  const withBar = anchor + `

        <div id="pruneBar" class="inline-row wrap" hidden>
          <span class="muted" id="pruneText"></span>
          <button class="btn small" id="btnPruneAssignments">清理</button>
        </div>`;
  h = h.split(anchor).join(withBar);
  writeFileSync('app/ui/app.html', h);
}
console.log('html ok:', h.includes('btnPruneAssignments'));
