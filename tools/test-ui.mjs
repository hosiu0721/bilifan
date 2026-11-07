// 自测：桌面版 UI 端到端（分类 → 渲染 → 搜索 → 改分类持久化）
//
// 为什么需要：535 项测试全在引擎层，UI 层零覆盖，而重构写回流程要动的正是 UI。
// 在改结构之前先锁住「用户看得见的行为」。
//
// 依赖本机 Edge（channel: 'msedge'），不需要下载 Chromium。

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(ROOT, 'app', 'package.json'));
const { chromium } = require('playwright-core');

let pass = 0;
let fail = 0;
const eq = (n, a, b) => {
  const ok = JSON.stringify(a) === JSON.stringify(b);
  ok ? pass++ : fail++;
  console.log(`${ok ? '✅' : '❌'} ${n}${ok ? '' : `\n   期望 ${JSON.stringify(b)}\n   实际 ${JSON.stringify(a)}`}`);
};
const ok = (n, c) => eq(n, !!c, true);

/* ---------------- 准备测试数据 ---------------- */

const dataDir = mkdtempSync(join(tmpdir(), 'bf-ui-'));
const V = (bvid, tags, play = 1000) => ({ bvid, title: `视频 ${bvid}`, play, pubdate: 1790000000, tname: '', source: 'hot', tags });
const ups = {};
const seeds = [
  [1, '游戏UP甲', ['游戏实况', '攻略']],
  [2, '游戏UP乙', ['单机游戏']],
  [3, '音乐UP甲', ['翻唱', '原创曲']],
  [4, '音乐UP乙', ['演奏', '钢琴']],
  [5, '杂谈UP', ['日常']],
  [6, '空投稿UP', []],
];
for (const [mid, uname, tags] of seeds) {
  ups[mid] = {
    mid,
    uname,
    face: '',
    sign: '',
    origTag: 0,
    special: false,
    fetchedAt: Date.now(),
    status: tags.length ? 'ok' : 'empty',
    videos: tags.length ? [V('BV' + mid + 'a', tags), V('BV' + mid + 'b', tags, 2000)] : [],
  };
}

writeFileSync(
  join(dataDir, 'db.json'),
  JSON.stringify({
    schemaVersion: 2,
    account: { mid: 9, uname: 'tester' },
    followings: { list: seeds.map(([mid, uname]) => ({ mid, uname, tag: [] })), total: seeds.length, pages: 1, ts: Date.now() },
    ups,
    categories: [],
    assignments: {},
    writebackLog: [],
  })
);

const CATS = '游戏: 游戏, 实况, 攻略, 单机\n音乐: 翻唱, 原创曲, 演奏, 钢琴';

/* ---------------- 启动服务 ---------------- */

const proc = spawn(process.execPath, [join(ROOT, 'app', 'server.js')], {
  env: { ...process.env, BF_PORT: '0', BF_DATA: dataDir },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let out = '';
proc.stdout.on('data', (d) => (out += d));
proc.stderr.on('data', (d) => (out += d));

const waitPort = async () => {
  for (let i = 0; i < 150; i++) {
    const m = out.match(/127\.0\.0\.1:(\d+)/);
    if (m) return m[1];
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
};

const port = await waitPort();
if (!port) {
  console.error('服务未启动：\n' + out.slice(-500));
  process.exit(1);
}
const BASE = `http://127.0.0.1:${port}`;

const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
const pageErrors = [];
page.on('pageerror', (e) => pageErrors.push(e.message));

try {
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => (document.querySelector('#cacheStat')?.textContent || '').includes('UP'), { timeout: 20000 });

  /* ---------- 用例 1：分类后渲染 ---------- */
  await page.evaluate((cats) => {
    const t = document.querySelector('#catInput');
    t.value = cats;
    t.dispatchEvent(new Event('input', { bubbles: true }));
  }, CATS);
  await page.evaluate(() => document.querySelector('#btnClassify').click());
  await page.waitForFunction(() => document.querySelectorAll('.up-card').length > 0, { timeout: 30000 });

  const cards = await page.$$eval('.up-card', (e) => e.length);
  ok('分类后有卡片渲染', cards > 0);
  const navNames = await page.$$eval('.gnav-item', (e) => e.map((x) => x.textContent.trim().split(/\s+/)[0]));
  ok('分组导航含「游戏」', navNames.some((n) => n === '游戏'));
  ok('分组导航含「音乐」', navNames.some((n) => n === '音乐'));
  ok('未抓到的单独成组', navNames.includes('未抓到视频'));
  ok('页面无 JS 报错', pageErrors.length === 0);

  /* ---------- 用例 2：搜索筛选 ---------- */
  const allCount = cards;
  await page.fill('#search', '音乐UP甲');
  await page.waitForTimeout(300);
  const searched = await page.$$eval('.up-card', (e) => e.length);
  eq('搜索后只剩 1 个', searched, 1);
  await page.fill('#search', '');
  await page.waitForTimeout(300);
  eq('清空搜索恢复全部', await page.$$eval('.up-card', (e) => e.length), allCount);

  /* ---------- 用例 3：改分类后持久化 ---------- */
  // 把「游戏UP甲」加入音乐分类
  const changed = await page.evaluate(async () => {
    const card = document.querySelector('.up-card[data-mid="1"]');
    if (!card) return { ok: false, why: 'card not found' };
    const sel = card.querySelector('.cat-add');
    if (!sel) return { ok: false, why: 'no add select' };
    const opt = [...sel.options].find((o) => o.value === '音乐');
    if (!opt) return { ok: false, why: 'no 音乐 option' };
    sel.value = '音乐';
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    return { ok: true };
  });
  ok('能对卡片添加分类', changed.ok);
  await page.waitForTimeout(800);

  // 直接查接口确认落库
  const res = await (await fetch(`${BASE}/api/results?threshold=0.01&multi=true&goneMode=group`)).json();
  const one = res.data.results.find((r) => r.mid === 1);
  ok('接口里该 UP 已属于两个分类', one.categories.includes('游戏') && one.categories.includes('音乐'));
  eq('主分类仍是第一个', one.primary, one.categories[0]);

  // 刷新页面后仍然存在（不是只改了内存）
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => (document.querySelector('#cacheStat')?.textContent || '').includes('UP'), { timeout: 20000 });
  const res2 = await (await fetch(`${BASE}/api/results?threshold=0.01&multi=true&goneMode=group`)).json();
  const two = res2.data.results.find((r) => r.mid === 1);
  ok('刷新后归属仍在（已落库）', two.categories.includes('音乐'));
  ok('标记为手动', two.manual === true);

  ok('全程无 JS 报错', pageErrors.length === 0);
  if (pageErrors.length) console.log('   报错：' + pageErrors.slice(0, 3).join(' | '));
} finally {
  await browser.close();
  proc.kill();
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
