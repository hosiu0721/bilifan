// 自测：关注列表翻页收集（重点验证「深翻页返回重复数据」不会死循环）
import { collectFollowings } from '../src/paginate.js';

let pass = 0, fail = 0;
const eq = (n, a, b) => { const ok = JSON.stringify(a) === JSON.stringify(b); ok ? pass++ : fail++; console.log(`${ok ? '✅' : '❌'} ${n}${ok ? '' : `\n   期望 ${JSON.stringify(b)}\n   实际 ${JSON.stringify(a)}`}`); };
const ok = (n, c) => eq(n, !!c, true);
const noSleep = async () => {};

const page = (from, count, total) => ({ total, list: Array.from({ length: count }, (_, i) => ({ mid: from + i, uname: `u${from + i}` })) });

function fakePager(pages) {
  const calls = [];
  return {
    calls,
    fetchPage: async (pn) => {
      calls.push(pn);
      const p = pages[pn - 1];
      if (!p) return { total: pages[0]?.total ?? 0, list: [] };
      return p;
    },
  };
}

// ---- 1. 正常三段：50 + 50 + 20 = 120 ----
{
  const p = fakePager([page(1, 50, 120), page(51, 50, 120), page(101, 20, 120)]);
  const r = await collectFollowings({ fetchPage: p.fetchPage, sleep: noSleep });
  eq('正常翻页取全', r.list.length, 120);
  eq('正常翻页页数', r.pages, 3);
  ok('未标记不完整', !r.incomplete);
  ok('无告警', r.warnings.length === 0);
  eq('mid 连续无重复', new Set(r.list.map((u) => u.mid)).size, 120);
}

// ---- 2. 恰好取满总数 ----
{
  const p = fakePager([page(1, 50, 100), page(51, 50, 100)]);
  const r = await collectFollowings({ fetchPage: p.fetchPage, sleep: noSleep });
  eq('取满即停', r.list.length, 100);
  eq('不多翻一页', r.pages, 2);
}

// ---- 3. 深翻页重灾区：第 2、3 页返回与第 1 页完全相同的重复数据 ----
{
  const dup = page(1, 50, 200);
  const p = fakePager([dup, dup, dup, dup, dup]);
  const t0 = Date.now();
  const r = await collectFollowings({ fetchPage: p.fetchPage, sleep: noSleep });
  ok('重复数据触发停滞检测（未死循环）', Date.now() - t0 < 1000);
  eq('去重后只剩 50 条', r.list.length, 50);
  ok('产生了重复数据告警', r.warnings.some((w) => /重复/.test(w)));
  eq('在重复 2 页后停止', r.pages, 3);
  ok('标记为未取全', r.incomplete);
}

// ---- 4. 部分重复（每页有新增但要几页才露馅）----
{
  const p = fakePager([
    page(1, 50, 300),   // 1..50
    page(1, 50, 300),   // 完全重复
    page(1, 50, 300),   // 完全重复 → 停
  ]);
  const r = await collectFollowings({ fetchPage: p.fetchPage, sleep: noSleep });
  eq('部分重复也停得住', r.list.length, 50);
}

// ---- 5. 用户中途取消 ----
{
  const p = fakePager([page(1, 50, 200), page(51, 50, 200)]);
  let n = 0;
  const r = await collectFollowings({
    fetchPage: p.fetchPage,
    sleep: noSleep,
    shouldStop: () => n++ >= 1,
  });
  ok('标记为已停止', r.stopped);
  eq('只取到第一页', r.list.length, 50);
}

// ---- 6. 第一页就返回空 ----
{
  const p = fakePager([{ total: 999, list: [] }]);
  const r = await collectFollowings({ fetchPage: p.fetchPage, sleep: noSleep });
  eq('空列表', r.list.length, 0);
  eq('只请求一次', r.pages, 1);
}

// ---- 7. 关注不足一页 ----
{
  const p = fakePager([page(1, 7, 7)]);
  const r = await collectFollowings({ fetchPage: p.fetchPage, sleep: noSleep });
  eq('不足一页取全', r.list.length, 7);
  eq('只翻一页', r.pages, 1);
  ok('不算不完整', !r.incomplete);
}

// ---- 8. 接口不返回 total ----
{
  const p = fakePager([
    { total: 0, list: Array.from({ length: 50 }, (_, i) => ({ mid: i + 1 })) },
    { total: 0, list: Array.from({ length: 30 }, (_, i) => ({ mid: i + 51 })) },
  ]);
  const r = await collectFollowings({ fetchPage: p.fetchPage, sleep: noSleep });
  eq('无 total 时靠短页收尾', r.list.length, 80);
  eq('无 total 页数', r.pages, 2);
}

// ---- 9. 翻页上限 ----
{
  const pages = Array.from({ length: 10 }, (_, i) => page(i * 50 + 1, 50, 9999));
  const p = fakePager(pages);
  const r = await collectFollowings({ fetchPage: p.fetchPage, sleep: noSleep, maxPages: 4 });
  eq('受 maxPages 限制', r.pages, 4);
  ok('上限告警', r.warnings.some((w) => /上限/.test(w)));
}

// ---- 10. 进度回调 ----
{
  const seen = [];
  const p = fakePager([page(1, 50, 120), page(51, 50, 120), page(101, 20, 120)]);
  await collectFollowings({
    fetchPage: p.fetchPage,
    sleep: noSleep,
    onProgress: (s) => seen.push(s),
  });
  eq('进度回调次数', seen.length, 3);
  eq('最后一次进度=总数', seen[2].got, 120);
  eq('最后一次页号', seen[2].page, 3);
}

// ---- 11. 页间隔确实被使用（防固定节奏被风控）----
{
  const delays = [];
  const p = fakePager([page(1, 50, 150), page(51, 50, 150), page(101, 50, 150)]);
  await collectFollowings({
    fetchPage: p.fetchPage,
    delay: 300,
    jitter: 100,
    sleep: async (ms) => { delays.push(ms); },
  });
  eq('翻 3 页产生 2 次等待', delays.length, 2);
  ok('等待时长在 300~400ms 之间', delays.every((d) => d >= 300 && d <= 400));
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
