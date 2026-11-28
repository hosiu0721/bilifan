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
import { parseCategories } from '../src/classify.js';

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
  // P1-28⑤：恢复会话且已有分类标准时，第 4 步（结果与写回）必须已解锁，不能始终锁死
  await page.waitForFunction(() => !document.querySelectorAll('.step')[3]?.disabled, { timeout: 10000 });
  eq('P1-28⑤ 恢复会话后第 4 步已解锁', await page.$eval('.step[data-step="4"]', (el) => el.disabled), false);

  const res2 = await (await fetch(`${BASE}/api/results?threshold=0.01&multi=true&goneMode=group`)).json();
  const two = res2.data.results.find((r) => r.mid === 1);
  ok('刷新后归属仍在（已落库）', two.categories.includes('音乐'));
  ok('标记为手动', two.manual === true);

  /* ---------- 用例 3.5：常用模板渲染可用 + 分类解析与共享引擎一致 + refreshResults 失败不静默（P1-27 / P1-28） ---------- */
  // P1-28①：切到「常用模板」标签页，点选 2 个模板并点击生成
  await page.click('.step[data-step="3"]');
  await page.click('#modeTabs .tab[data-mode="preset"]');
  const presetCount = await page.$$eval('#presetChips .chip', (els) => els.length);
  ok('P1-28① 常用模板标签页已渲染内置模板（>=10 个）', presetCount >= 10);
  eq('P1-28① 未选模板时生成按钮禁用', await page.$eval('#btnUsePresets', (el) => el.disabled), true);
  await page.click('#presetChips .chip[data-preset="游戏"]');
  await page.click('#presetChips .chip[data-preset="音乐"]');
  eq('P1-28① 选中模板后生成按钮可用', await page.$eval('#btnUsePresets', (el) => el.disabled), false);
  await page.click('#btnUsePresets');
  const afterPresetInput = await page.$eval('#catInput', (el) => el.value);
  ok('P1-28① 点生成后切回手动页并填入选中模板', afterPresetInput.includes('游戏:') && afterPresetInput.includes('音乐:'));

  // P1-27：中文冒号 / 竖线 / 斜杠 / 分号 / 注释行 / 重名去重，两端解析结果必须完全一致
  const tricky = [
    '# 注释行不能当分类',
    '// 双斜杠注释也忽略',
    '游戏：单机|攻略, 实况、原神',
    '音乐: 翻唱/原创曲;钢琴；演奏',
    '游戏: 重复分类应去重',
  ].join('\n');
  await page.evaluate((txt) => {
    const t = document.querySelector('#catInput');
    t.value = txt;
    t.dispatchEvent(new Event('input', { bubbles: true }));
  }, tricky);
  const previewCats = await page.$$eval('#catPreview .cat-mini', (els) => els.map((e) => e.childNodes[0].textContent.trim()));
  eq('P1-27 前端实时预览过滤注释并去重', previewCats, ['游戏', '音乐']);
  // P2-19：超长分类名不再静默截断，预览必须标红「名称超长」
  await page.evaluate(() => {
    const t = document.querySelector('#catInput');
    t.value = '这是一个超过十六个字的超级长分类名称: 游戏';
    t.dispatchEvent(new Event('input', { bubbles: true }));
  });
  ok('P2-19 超过 16 字的分类名在预览区触发 invalid 标红', await page.$eval('#catPreview .cat-mini', (el) => el.classList.contains('invalid') && el.textContent.includes('名称超长')));
  await page.evaluate((txt) => {
    const t = document.querySelector('#catInput');
    t.value = txt;
    t.dispatchEvent(new Event('input', { bubbles: true }));
  }, tricky);
  await page.click('#btnClassify');
  await page.waitForFunction(() => document.querySelector('.panel.is-active')?.id === 'panel-4', { timeout: 20000 });
  const statusAfterTricky = await (await fetch(`${BASE}/api/status`)).json();
  eq('P1-27 桌面端落库分类与 src/classify.js:parseCategories 完全一致', statusAfterTricky.data.categories, parseCategories(tricky));

  // P1-28②：/api/results 报错时 doClassify 不能静默切第 4 步报 0/0
  await page.click('.step[data-step="3"]');
  await page.route('**/api/results*', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, error: { code: -1, message: '模拟结果接口异常' } }),
    });
  });
  await page.click('#btnClassify');
  await page.waitForTimeout(400);
  eq('P1-28② refreshResults 失败时停留在第 3 步不误跳', await page.$eval('.panel.is-active', (el) => el.id), 'panel-3');
  ok('P1-28② 界面弹出错误提示而非「分类完成：0/0」', (await page.textContent('#toast')).includes('模拟结果接口异常'));
  await page.unroute('**/api/results*');

  /* ---------- 用例 4：写回抽屉预览联动 / 特别关注文案 / 失败后按钮恢复（P1-8 / P1-9 / P1-11） ---------- */
  // 先跑一次分类让 state.results 非空
  await page.evaluate(() => document.querySelector('#btnClassify').click());
  await page.waitForFunction(() => document.querySelectorAll('.up-card').length > 0, { timeout: 30000 });

  await page.route('**/api/writeback/plan', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        data: {
          groups: [{ tagid: 10, name: '旧组', count: 5 }],
          plan: {
            rows: [
              { category: '游戏', count: 2, fids: [1, 2], target: 'new', skip: false, invalid: false },
              { category: '音乐', count: 2, fids: [3, 4], target: 'new', skip: false, invalid: false },
            ],
            willCreate: ['游戏', '音乐'],
            afterCount: 3,
            overSoftLimit: false,
            invalidNames: [],
            moveCount: 4,
            canRun: true,
          },
          maxGroups: 16,
          specialCount: 1,
          specialMids: [1],
          undoCount: 0,
          undoSpecial: 0,
        },
      }),
    });
  });

  await page.route('**/api/writeback/apply', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: false, error: { code: -1, message: '已有撤销任务在执行' } }),
    });
  });

  await page.click('#btnWriteback');
  await page.waitForSelector('#wbConfirm', { timeout: 10000 });

  const initialDrawerText = await page.textContent('#drawerBody');
  ok('P1-9 抽屉不再写「特别关注（-10）自动跳过」', !initialDrawerText.includes('特别关注（-10）自动跳过'));
  ok('P1-9 抽屉提示与实际一致（会一并写回）', initialDrawerText.includes('特别关注（-10）会一并写回'));
  ok('P1-8 初始预览：新建 2 个 → 完成后共 3 个', initialDrawerText.includes('本次新建 2 个 → 完成后共 3 个'));
  ok('P1-8 初始预览：移动 4 个 UP（含 1 个特别关注）', initialDrawerText.includes('本次移动 4 个 UP（含 1 个特别关注'));

  // 把第 1 行（游戏，含特别关注 mid=1）改成 skip：数字与特别关注提示必须重算
  await page.selectOption('#drawerBody select[data-idx="0"]', 'skip');
  const afterSkipText = await page.textContent('#drawerBody');
  ok('P1-8 跳过一行后重算：新建 1 个 → 完成后共 2 个', afterSkipText.includes('本次新建 1 个 → 完成后共 2 个'));
  ok('P1-8 跳过一行后重算：移动 2 个 UP 且不再含特别关注', afterSkipText.includes('本次移动 2 个 UP') && !afterSkipText.includes('含 1 个特别关注'));

  // 把第 1 行改成移入已有分组 tagid=10：新建仍 1 个，移动恢复 4 个
  await page.selectOption('#drawerBody select[data-idx="0"]', '10');
  const afterExistingText = await page.textContent('#drawerBody');
  ok('P1-8 改移已有分组：新建仍 1 个、移动恢复 4 个', afterExistingText.includes('本次新建 1 个 → 完成后共 2 个') && afterExistingText.includes('本次移动 4 个 UP（含 1 个特别关注'));

  // 全部跳过 → 确认框必须禁用
  await page.selectOption('#drawerBody select[data-idx="0"]', 'skip');
  await page.selectOption('#drawerBody select[data-idx="1"]', 'skip');
  eq('P1-8 全部跳过时确认框禁用', await page.$eval('#wbConfirm', (el) => el.disabled), true);

  // 恢复第 2 行 → 勾选确认并执行写回（模拟互斥拒绝）
  await page.selectOption('#drawerBody select[data-idx="1"]', 'new');
  eq('P1-8 恢复可执行行后确认框可用', await page.$eval('#wbConfirm', (el) => el.disabled), false);
  await page.check('#wbConfirm');
  eq('勾选确认后执行按钮可用', await page.$eval('#wbRun', (el) => el.disabled), false);
  await page.click('#wbRun');
  await page.waitForFunction(() => (document.querySelector('#wbLog')?.textContent || '').includes('已有撤销任务在执行'), { timeout: 10000 });

  eq('P1-11 失败后确认框已复位（未勾选）', await page.$eval('#wbConfirm', (el) => el.checked), false);
  eq('P1-11 失败后确认框可再次勾选（不卡死）', await page.$eval('#wbConfirm', (el) => el.disabled), false);
  eq('P1-11 失败后执行按钮先禁用防误触', await page.$eval('#wbRun', (el) => el.disabled), true);
  await page.check('#wbConfirm');
  eq('P1-11 重新勾选确认后执行按钮恢复可用', await page.$eval('#wbRun', (el) => el.disabled), false);

  // 重渲染抽屉时日志不能翻倍
  const logCountBefore = await page.$$eval('#wbLog > div', (els) => els.length);
  await page.selectOption('#drawerBody select[data-idx="0"]', '10');
  const logCountAfter = await page.$$eval('#wbLog > div', (els) => els.length);
  eq('抽屉重渲染时写回日志不翻倍', logCountAfter, logCountBefore);

  await page.unroute('**/api/writeback/plan');
  await page.unroute('**/api/writeback/apply');

  /* ---------- 用例 5：阶段 35 空库启动后同会话动态解锁步骤 2/3 与 #btnClassify ---------- */
  let mockStats = { ups: 0, withVideos: 0, videos: 0, failed: 0, empty: 0, pending: 0, noVideos: 0, special: 0, assignments: 0, followingsAt: 0 };
  await page.route('**/api/status', async (route) => {
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        ok: true,
        data: {
          account: { mid: 9, uname: 'tester' },
          stats: mockStats,
          crawl: { running: false, phase: 'idle', total: 0, done: 0 },
          channel: { loaded: true, loggedIn: true, error: '' },
          categories: [],
          presets: [],
          limits: { maxGroups: 16, maxNameLen: 16, riskCodes: [-352, -412, -799] },
          migrateError: null,
        },
      }),
    });
  });
  await page.route('**/api/followings/sync', async (route) => {
    mockStats = { ...mockStats, ups: 3, withVideos: 2, videos: 5 };
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, data: { count: 3, pages: 1, cached: false, stats: mockStats } }),
    });
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => (document.querySelector('#cacheStat')?.textContent || '').includes('0'), { timeout: 10000 });
  eq('阶段 35 空库启动时步骤 2 初始禁用', await page.$eval('.step[data-step="2"]', (el) => el.disabled), true);
  eq('阶段 35 空库启动时步骤 3 初始禁用', await page.$eval('.step[data-step="3"]', (el) => el.disabled), true);
  eq('阶段 35 空库启动时 #btnClassify 初始禁用', await page.$eval('#btnClassify', (el) => el.disabled), true);
  // 同会话内同步后无需刷新页面，renderStats() 必须立刻解锁
  await page.click('#btnSyncFollow');
  await page.waitForFunction(() => !document.querySelector('.step[data-step="2"]').disabled, { timeout: 10000 });
  eq('阶段 35 同步后同会话动态解锁步骤 2', await page.$eval('.step[data-step="2"]', (el) => el.disabled), false);
  eq('阶段 35 同步后同会话动态解锁步骤 3', await page.$eval('.step[data-step="3"]', (el) => el.disabled), false);
  eq('阶段 35 同步后同会话动态解锁 #btnClassify', await page.$eval('#btnClassify', (el) => el.disabled), false);
  await page.unroute('**/api/status');
  await page.unroute('**/api/followings/sync');

  ok('全程无 JS 报错', pageErrors.length === 0);
  if (pageErrors.length) console.log('   报错：' + pageErrors.slice(0, 3).join(' | '));
} finally {
  await browser.close();
  proc.kill();
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
