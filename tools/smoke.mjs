// 端到端冒烟测试：真实 workbench.html + 真实 workbench.js，假 chrome API / 假数据
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

// jsdom 不在 app/package.json 的依赖里（历史遗留：当初只装在开发机上）。
// 依次尝试：仓库内 node_modules → 环境变量 JSDOM_DIR → 旧开发机全局路径。
// 全都找不到就明确报错退出，别带着 undefined 跑到下游再崩。
function loadJsdom() {
  const LEGACY = 'C:/Users/Administrator/.workbuddy/binaries/node/workspace';
  const candidates = [
    { req: createRequire(join(ROOT, 'app', 'package.json')), hint: '仓库内 node_modules' },
    process.env.JSDOM_DIR
      ? { req: createRequire(join(process.env.JSDOM_DIR, 'x.js')), hint: `JSDOM_DIR=${process.env.JSDOM_DIR}` }
      : null,
    existsSync(join(LEGACY, 'node_modules', 'jsdom'))
      ? { req: createRequire(join(LEGACY, 'x.js')), hint: '旧开发机全局路径' }
      : null,
  ].filter(Boolean);
  const tried = [];
  for (const { req, hint } of candidates) {
    try {
      const m = req('jsdom');
      return { JSDOM: m.JSDOM, VirtualConsole: m.VirtualConsole };
    } catch (e) {
      tried.push(`${hint} → ${e.code || e.message}`);
    }
  }
  console.error('❌ 找不到 jsdom，smoke 无法运行。试过：\n  ' + tried.join('\n  '));
  console.error('   装一个即可：npm --prefix app i -D jsdom（或设 JSDOM_DIR 指向含 jsdom 的目录）');
  process.exit(2);
}

const { JSDOM, VirtualConsole } = loadJsdom();

let pass = 0, fail = 0;
const eq = (n, a, b) => { const ok = JSON.stringify(a) === JSON.stringify(b); ok ? pass++ : fail++; console.log(`${ok ? '✅' : '❌'} ${n}${ok ? '' : `\n   期望 ${JSON.stringify(b)}\n   实际 ${JSON.stringify(a)}`}`); };
const ok = (n, c) => eq(n, !!c, true);
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/* ---------------- DOM ---------------- */
const html = readFileSync(join(ROOT, 'ui/workbench.html'), 'utf8');
const vc = new VirtualConsole();
const consoleErrors = [];
vc.on('jsdomError', (e) => consoleErrors.push(e.message));
const dom = new JSDOM(html, { url: 'https://ext/workbench.html', virtualConsole: vc });
const { window } = dom;
globalThis.window = window;
globalThis.document = window.document;
globalThis.HTMLElement = window.HTMLElement;
globalThis.Node = window.Node;
globalThis.Blob = window.Blob;
window.scrollTo = () => {};
window.confirm = () => true;
window.URL.createObjectURL = () => 'blob:x';
window.URL.revokeObjectURL = () => {};

/* ---------------- IndexedDB 桩 ---------------- */
function makeIDB() {
  const stores = new Map();
  return {
    open(_name, _version) {
      const req = {};
      setTimeout(() => {
        const db = {
          objectStoreNames: { contains: (n) => stores.has(n) },
          createObjectStore: (n) => { stores.set(n, new Map()); return {}; },
          transaction(name) {
            const store = stores.get(name) ?? new Map();
            const tx = { oncomplete: null, onerror: null };
            const ops = [];
            tx.objectStore = () => ({
              get(key) {
                const r = { onsuccess: null };
                ops.push(() => { r.result = store.get(key); r.onsuccess?.({ target: r }); });
                return r;
              },
              getAll() {
                const r = { onsuccess: null, result: [] };
                ops.push(() => { r.result = [...store.values()]; r.onsuccess?.({ target: r }); });
                return r;
              },
              put(v, k) {
                const r = { onsuccess: null };
                ops.push(() => { store.set(k !== undefined ? k : v.mid, v); r.onsuccess?.({ target: r }); });
                return r;
                },
              delete(k) {
                const r = { onsuccess: null };
                ops.push(() => { store.delete(k); r.onsuccess?.({ target: r }); });
                return r;
              },
              clear() {
                const r = { onsuccess: null };
                ops.push(() => { store.clear(); r.onsuccess?.({ target: r }); });
                return r;
              },
            });
            setTimeout(() => {
              ops.splice(0).forEach((f) => f());
              tx.oncomplete?.();
            }, 0);
            return tx;
          },
        };
        req.result = db;
        if (!stores.has('ups')) req.onupgradeneeded?.();
        req.onsuccess?.();
      }, 0);
      return req;
    },
  };
}
globalThis.indexedDB = makeIDB();

/* ---------------- 假数据 ---------------- */
const V = (title, tags, play, source) => ({ bvid: 'BV' + Math.random().toString(36).slice(2, 10), title, tags, play, pubdate: 0, tname: '', source });

const FIXTURE = {};
const UPS = [];
function addUp(mid, uname, kind) {
  UPS.push({ mid, uname, face: '', sign: '', mtime: 0, tag: [] });
  const sets = {
    game: [
      V('【原神】新版本深渊满星攻略', ['原神', '游戏攻略', '单机游戏'], 900000, 'recent'),
      V('这游戏我肝了 100 小时', ['单机游戏', '实况', '游戏解说'], 1500000, 'hot'),
      V('抽卡实录：非酋的眼泪', ['原神', '抽卡'], 320000, 'recent'),
    ],
    food: [
      V('20 元吃垮自助餐厅', ['美食探店', '吃播', '美食'], 800000, 'hot'),
      V('在家复刻佛跳墙', ['美食', '做饭', '菜谱'], 210000, 'recent'),
    ],
    tech: [
      V('iPhone 16 深度评测', ['数码', '手机', '评测'], 1300000, 'hot'),
      V('这电脑值得买吗', ['装机', '电脑', '硬件'], 120000, 'recent'),
    ],
  };
  FIXTURE[mid] = sets[kind];
}
for (let i = 1; i <= 6; i++) addUp(100 + i, `游戏UP${i}`, 'game');
// 让 102 号带特别关注（-10），用于端到端验证扩展端撤销跳过 -10（P1-13）
UPS[1].tag = [-10];
for (let i = 1; i <= 4; i++) addUp(200 + i, `美食UP${i}`, 'food');
for (let i = 1; i <= 2; i++) addUp(300 + i, `数码UP${i}`, 'tech');

/* ---------------- 假 chrome ---------------- */
window.__BF_TEST_CFG__ = { callTimeout: 1200, stallWarn: 4000, upDeadline: 3000, cooldownMs: 600 };

const calls = [];
const MOCK = {
  self: () => ({ isLogin: true, mid: 999, uname: '测试账号', face: '', csrf: true }),
  config: () => ({ interval: 0, concurrency: 1 }),
  followings: ({ pn = 1, ps = 50 }) => {
    const start = (pn - 1) * ps;
    return { me: { mid: 999 }, total: UPS.length, list: UPS.slice(start, start + ps) };
  },
  upVideos: ({ mid }) => {
    if (MOCK.hang === mid) return new Promise(() => {}); // 模拟永远不返回
    if (MOCK.banMid === mid) {
      throw Object.assign(new Error('request was banned'), { code: -412 });
    }
    return { mid, videos: FIXTURE[mid] ?? [], errors: [] };
  },
  groups: () => [{ tagid: 111, name: '游戏', count: 3 }],
  createGroup: ({ name }) => ({ name, tagid: 500 + calls.length }),
  setGroup: ({ fids, tagid }) => ({ count: fids.length, tagid }),
  resetChannel: () => ({ tabId: 1 }),
  diag: () => ({ steps: [{ name: '登录态', ok: true, detail: '测试账号' }], me: { isLogin: true } }),
};

globalThis.chrome = {
  runtime: {
    sendMessage(msg, cb) {
      calls.push(msg);
      Promise.resolve()
        .then(() => MOCK[msg.cmd]?.(msg.args ?? {}))
        .then((data) => cb?.({ ok: true, data }))
        .catch((e) => cb?.({ ok: false, error: { code: e.code ?? -1, message: e.message } }));
    },
    connect: () => ({ name: 'bf-workbench', onDisconnect: { addListener: () => {} }, disconnect: () => {} }),
    id: 'test-extension-id',
    getManifest: () => ({ version: '9.9.9' }),
    getURL: (p) => `https://ext/${p}`,
    lastError: undefined,
  },
  storage: {
    local: {
      _data: {},
      get(k) {
        if (typeof k === 'string') return Promise.resolve({ [k]: this._data[k] });
        if (Array.isArray(k)) return Promise.resolve(Object.fromEntries(k.map((x) => [x, this._data[x]])));
        return Promise.resolve({ ...this._data });
      },
      set(o) { Object.assign(this._data, o); return Promise.resolve(); },
      remove(k) { (Array.isArray(k) ? k : [k]).forEach((x) => delete this._data[x]); return Promise.resolve(); },
    },
    session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
  },
};

/* ---------------- 启动模块 ---------------- */
const $ = (s) => window.document.querySelector(s);
const $$ = (s) => [...window.document.querySelectorAll(s)];
const click = (el) => el.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));

let loadError = null;
try {
  await import(pathToFileURL(join(ROOT, 'ui/workbench.js')).href + `?t=${Date.now()}`);
} catch (e) {
  loadError = e;
}
eq('工作台脚本加载无异常', loadError?.message ?? null, null);
if (loadError) { console.error(loadError); process.exit(1); }
await tick(50);

/* ---------------- 1. 初始化 ---------------- */
ok('默认停在步骤 1', $('#panel-1').classList.contains('is-active'));
ok('视频缓存状态已渲染', /视频缓存/.test($('#cacheStat').textContent));
ok('关注列表缓存状态已渲染', /关注列表/.test($('#followStat').textContent));
eq('顶栏显示当前运行版本', $('#versionPill')?.textContent, 'v9.9.9');
ok('扩展存活时版本号不带错误样式', !$('#versionPill').classList.contains('err'));
ok('预设模板已渲染', $$('#presetChips .chip').length >= 10);
ok('步骤 2 初始禁用', $$('.step')[1].disabled);
ok('分类按钮初始禁用', $('#btnClassify').disabled);

/* ---------------- 2. 抓取 ---------------- */
click($('#btnFetch'));
await tick(80);
const waited = await (async () => {
  for (let i = 0; i < 120; i++) {
    if (!$('#btnFetch').disabled && $('#progressBar').style.width === '100%') return true;
    if (/完成|失败|已停止/.test($('#progressText').textContent) && !$('#btnFetch').disabled) return true;
    await tick(100);
  }
  return false;
})();
ok('抓取流程结束', waited);
ok('进度条到达 100%', $('#progressBar').style.width === '100%');
ok('抓取统计已渲染', $$('#statRow .stat').length === 4);
eq('成功数 = UP 总数', $$('#statRow .stat')[0].textContent, `成功${UPS.length}`);
ok('自动进入步骤 2', $('#panel-2').classList.contains('is-active'));
eq('请求过 followings', calls.some((c) => c.cmd === 'followings'), true);
const firstUp = calls.find((c) => c.cmd === 'upVideos');
eq('默认强度透传为 standard', firstUp?.args?.mode, 'standard');
eq('标准强度取 5 个标签', firstUp?.args?.tagLimit, 5);
eq('每个 UP 都请求过视频', UPS.every((u) => calls.some((c) => c.cmd === 'upVideos' && c.args.mid === u.mid)), true);

/* ---------------- 3. 分类标准 ---------------- */
$('#catInput').value = '游戏: 游戏, 单机, 原神, 实况\n美食: 美食, 吃播, 菜谱, 探店\n科技数码: 数码, 手机, 装机';
$('#catInput').dispatchEvent(new window.Event('input', { bubbles: true }));
await tick(10);
eq('解析预览渲染 3 个分类', $$('#catPreview .cat-mini').length, 3);
ok('分类按钮已启用', !$('#btnClassify').disabled);

click($('#btnClassify'));
await tick(30);
ok('进入步骤 3', $('#panel-3').classList.contains('is-active'));
eq('卡片数量 = UP 总数', $$('.up-card').length, UPS.length);
ok('左侧分类导航有 4 项（含全部）', $$('#groupNav .gnav-item').length === 4);
ok('卡片出现分类徽章', $$('.up-card .badge').length >= UPS.length);
ok('有命中标签展示', $$('.hit-tag').length > 0);

// 搜索过滤
$('#search').value = '美食UP1';
$('#search').dispatchEvent(new window.Event('input', { bubbles: true }));
await tick(10);
eq('搜索过滤生效', $$('.up-card').length, 1);
$('#search').value = '';
$('#search').dispatchEvent(new window.Event('input', { bubbles: true }));
await tick(10);

// 导航切换
const navItems = $$('#groupNav .gnav-item');
const foodNav = navItems.find((b) => b.dataset.group === '美食');
click(foodNav);
await tick(10);
eq('按分类筛选出 4 个美食UP', $$('.up-card').length, 4);

// 手动改分类（在「全部」视图下改，卡片不会因筛选而移出视野）
click($$('#groupNav .gnav-item')[0]);
await tick(10);
const card = $$('.up-card')[0];
const sel = card.querySelector('select[data-mid]');
sel.value = '未分类';
sel.dispatchEvent(new window.Event('change', { bubbles: true }));
await tick(10);
ok('手动调整后出现标记', $$('.badge.warn').length > 0);
const uncatNav = $$('#groupNav .gnav-item').find((b) => b.dataset.group === '未分类');
ok('出现「未分类」分组', !!uncatNav);
click($$('#groupNav .gnav-item')[0]);
await tick(10);

/* ---------------- 4. 写回 ---------------- */
click($('#btnWriteback'));
await tick(300);
ok('抽屉已打开', $('#drawer').classList.contains('on'));
ok('读取了现有分组', calls.some((c) => c.cmd === 'groups'));
ok('抽屉有映射行', $$('#drawerBody .map-row').length >= 3);
ok('显示移动人数', /本次移动\s*<b>\d+<\/b>/.test($('#drawerBody').innerHTML));
eq('执行按钮初始禁用', $('#wbRun').disabled, true);

// 勾选确认
const confirmBox = $('#wbConfirm');
confirmBox.checked = true;
confirmBox.dispatchEvent(new window.Event('change', { bubbles: true }));
await tick(10);
ok('确认后执行按钮可用', !$('#wbRun').disabled);

click($('#wbRun'));
const done = await (async () => {
  for (let i = 0; i < 300; i++) {
    const log = $('#wbLog')?.textContent ?? '';
    if (/全部完成|中断/.test(log)) return true;
    await tick(100);
  }
  return false;
})();
ok('写回流程结束', done);
ok('执行了 setGroup', calls.some((c) => c.cmd === 'setGroup'));
ok('执行了 createGroup（新分类）', calls.some((c) => c.cmd === 'createGroup'));
ok('每批不超过 10 人', calls.filter((c) => c.cmd === 'setGroup').every((c) => c.args.fids.length <= 10));
eq('撤销按钮已可用', $('#wbUndo')?.disabled, false);
ok('写回日志有输出', ($('#wbLog')?.textContent ?? '').length > 0);
ok('P1-13 抽屉提示特别关注无法自动撤销', /特别关注.*无法自动恢复/.test($('#drawerBody').textContent));

/* ---------------- 5. 扩展端撤销接入共享层 runUndo（跳过 -10） ---------------- */
const beforeUndoCalls = calls.length;
click($('#wbUndo'));
const undoDone = await (async () => {
  for (let i = 0; i < 300; i++) {
    const log = $('#wbLog')?.textContent ?? '';
    if (/撤销完成|撤销中断/.test(log)) return true;
    await tick(100);
  }
  return false;
})();
const undoSetGroups = calls.slice(beforeUndoCalls).filter((c) => c.cmd === 'setGroup');
ok('P1-13 扩展端撤销流程完成', undoDone);
ok('P1-13 撤销执行了 setGroup 移回普通分组', undoSetGroups.length > 0);
eq('P1-13 撤销绝不向 tagid=-10 发 setGroup', undoSetGroups.some((c) => Number(c.args.tagid) === -10), false);
eq('P1-13 撤销完成后按钮恢复禁用', $('#wbUndo')?.disabled, true);

/* ---------------- 6. 回归：单个请求永久挂死，不能拖垮整条流程 ---------------- */
click($('#btnCloseDrawer'));
await tick(50);
click($('#btnClearCache')); // confirm 已桩为 true
await tick(300);
eq('缓存已清空', $$('.up-card').length, 0);
eq('P2-21 清缓存同步清掉 bf_undo', chrome.storage.local._data.bf_undo, undefined);

MOCK.hang = UPS[0].mid;
const beforeUp = calls.filter((c) => c.cmd === 'upVideos').length;
click($('#btnFetch'));
const finished = await (async () => {
  for (let i = 0; i < 400; i++) {
    if (!$('#btnFetch').disabled && /完成|失败|停止/.test($('#progressText').textContent)) return true;
    await tick(100);
  }
  return false;
})();
ok('有请求挂死时流程仍能结束（不会永久卡住）', finished);
ok('挂死后触发了通道自愈', calls.slice(beforeUp).some((c) => c.cmd === 'resetChannel'));
eq('挂死的那一个记为失败', $$('#statRow .stat')[1].textContent, '失败1');
eq('其余 UP 仍抓取成功', $$('#statRow .stat')[0].textContent, `成功${UPS.length - 1}`);
ok('失败原因可追溯', /×.+超时|×.+无响应|×.+未响应/.test($('#logList').textContent));
MOCK.hang = null;

/* ---------------- 8. 触发 -412 后冷却并自动降级为省流 ---------------- */
click($('#btnClearCache'));
await tick(300);
MOCK.banned = false;
MOCK.banMid = UPS[1].mid;
const beforeBan = calls.filter((c) => c.cmd === 'upVideos').length;
click($('#btnFetch'));
const banDone = await (async () => {
  for (let i = 0; i < 500; i++) {
    if (!$('#btnFetch').disabled && /完成|失败|停止/.test($('#progressText').textContent)) return true;
    await tick(100);
  }
  return false;
})();
ok('-412 之后流程仍能跑完', banDone);
ok('日志提示已降级到省流', /省流/.test($('#logList').textContent));
const afterBan = calls.filter((c) => c.cmd === 'upVideos').slice(beforeBan);
ok('后续请求切到了 lite 模式', afterBan.some((c) => c.args?.mode === 'lite'));
ok('省流模式标签数降到 2', afterBan.filter((c) => c.args?.mode === 'lite').every((c) => c.args.tagLimit === 2));
MOCK.banMid = null;

/* ---------------- 9. 复用关注列表缓存，不再重复翻页 ---------------- */
const followCallsBefore = calls.filter((c) => c.cmd === 'followings').length;
click($('#btnFetch'));
const reuseDone = await (async () => {
  for (let i = 0; i < 400; i++) {
    if (!$('#btnFetch').disabled && /完成|失败|停止/.test($('#progressText').textContent)) return true;
    await tick(100);
  }
  return false;
})();
ok('复用缓存的抓取也能跑完', reuseDone);
eq('第二次抓取没有重新翻关注列表', calls.filter((c) => c.cmd === 'followings').length, followCallsBefore);
ok('日志说明复用了本地关注列表', /复用本地关注列表/.test($('#logList').textContent));

/* ---------------- 10. N-27：导入手动归属立即刷新且分类时保留合法归属 ---------------- */
{
  const bundle = {
    schema: 'bilifan/1',
    ups: UPS.slice(0, 2).map((u) => ({
      mid: u.mid,
      uname: u.uname,
      face: '',
      origTag: 0,
      fetchedAt: Date.now() + 99999,
      videos: FIXTURE[u.mid],
    })),
    categories: [
      { name: '游戏', keywords: ['原神', '单机'] },
      { name: '美食', keywords: ['美食', '探店'] },
    ],
    assignments: { 101: '美食', 102: '已删除分类' },
  };
  const inp = $('#importFile');
  Object.defineProperty(inp, 'files', {
    configurable: true,
    value: [{ text: async () => JSON.stringify(bundle) }],
  });
  inp.dispatchEvent(new window.Event('change', { bubbles: true }));
  await tick(40);
  const badge101 = () => $(`.up-card[data-mid="101"] .badge`)?.textContent;
  eq('N-27 导入后立即刷新结果并应用有效归属', badge101(), '美食');
  ok('N-27 导入后卡片显示已手动调整标记', !!$(`.up-card[data-mid="101"] .badge.warn`));
  eq('N-27 导入后失效归属不进入卡片', $(`.up-card[data-mid="102"] .badge`)?.textContent, '游戏');

  click($('#btnClassify'));
  await tick(30);
  eq('N-27 重新分类后仍保留合法导入归属', badge101(), '美食');

  $('#catInput').value = '游戏: 原神, 单机';
  click($('#btnClassify'));
  await tick(30);
  eq('N-27 删掉目标分类后重分类自动剔除失效归属', badge101(), '游戏');
}

/* ---------------- 7. 无 JS 运行时错误 ---------------- */
eq('无 jsdom 运行时错误', consoleErrors.filter((m) => !/not implemented/i.test(m)), []);

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
