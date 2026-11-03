// 生成 ui/demo.html：给工作台注入假 chrome API + 假数据，并自动跑完整个流程（仅用于截图验证）
import { readFileSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const MANIFEST_VERSION = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'manifest.json'), 'utf8')).version;
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(ROOT, 'ui/workbench.html'), 'utf8');

const STUB = `
<style>*{animation:none!important;transition:none!important}</style>
<script>
const V = (title, tags, play, source) => ({ bvid: 'BV' + Math.random().toString(36).slice(2, 10), title, tags, play, pubdate: 0, tname: '', source });
const FIX = {}, UPS = [];
const SETS = {
  game: [['【原神】4.2 深渊满星攻略，零氪也能过', ['原神','游戏攻略','单机游戏'], 1280000, 'recent'],
         ['这游戏我肝了 200 小时，值不值？', ['单机游戏','实况','游戏解说'], 2400000, 'hot'],
         ['抽卡实录：非酋的第 100 次', ['原神','抽卡'], 630000, 'recent'],
         ['年度最佳独立游戏推荐', ['单机游戏','独立游戏'], 890000, 'hot']],
  food: [['20 元吃垮自助餐厅，老板脸都绿了', ['美食探店','吃播','美食'], 1800000, 'hot'],
         ['在家复刻佛跳墙，成本 38 元', ['美食','做饭','菜谱'], 420000, 'recent'],
         ['这家苍蝇馆子开了 30 年', ['美食探店','美食'], 760000, 'recent']],
  tech: [['iPhone 16 深度评测：这次真香', ['数码','手机','评测'], 2100000, 'hot'],
         ['5000 元装机方案，能打能剪', ['装机','电脑','硬件'], 310000, 'recent'],
         ['这键盘手感绝了', ['数码','外设','机械键盘'], 180000, 'recent']],
  know: [['为什么天空是蓝色的？', ['科普','物理'], 2600000, 'hot'],
         ['一口气看完三国财政史', ['历史','科普','知识'], 1400000, 'recent']],
};
const NAMES = {
  game: ['老番茄的邻居','主机区老张','抽卡非酋本酋','独立游戏挖掘机','速通选手阿伟','电竞小透明'],
  food: ['干饭王阿强','厨房小白日记','探店小分队','深夜食堂君'],
  tech: ['数码老王','装机猿','键盘侠本侠'],
  know: ['科普up主','历史那些事'],
};
let mid = 1000;
for (const [kind, names] of Object.entries(NAMES)) {
  for (const name of names) {
    mid++;
    UPS.push({ mid, uname: name, face: '', sign: '', mtime: 0, tag: [] });
    FIX[mid] = SETS[kind].map(([t, g, p, s]) => V(t, g, p, s));
  }
}
const CALLS = [];
const MOCK = {
  self: () => ({ isLogin: true, mid: 999, uname: '范才斌', face: '', csrf: true }),
  config: () => ({ interval: 0, concurrency: 1 }),
  followings: ({ pn }) => ({ me: {}, total: UPS.length, list: pn === 1 ? UPS : [] }),
  upVideos: ({ mid }) => ({ mid, videos: FIX[mid] || [], errors: [] }),
  groups: () => [{ tagid: 111, name: '游戏', count: 12 }, { tagid: 222, name: '生活', count: 5 }],
  createGroup: ({ name }) => ({ name, tagid: 700 }),
  setGroup: ({ fids }) => ({ count: fids.length }),
  diag: () => ({ steps: [], me: {} }),
};
window.chrome = {
  runtime: {
    sendMessage(msg, cb) {
      CALLS.push(msg);
      Promise.resolve().then(() => ({ ok: true, data: MOCK[msg.cmd]?.(msg.args || {}) })).then((r) => cb && cb(r));
    },
    connect: () => ({ name: 'bf-workbench', onDisconnect: { addListener: () => {} }, disconnect: () => {} }),
    id: 'demo-extension-id',
    getManifest: () => ({ version: '${MANIFEST_VERSION}' }),
    getURL: (p) => p, lastError: undefined,
  },
  storage: {
    local: { _d: {}, get(k){ return Promise.resolve({}); }, set(){ return Promise.resolve(); }, remove(){ return Promise.resolve(); } },
    session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
  },
};
const __idbStub = (() => {
  const stores = new Map();
  const req = (fn) => { const r = { onsuccess: null, result: undefined }; setTimeout(() => { r.result = fn(); r.onsuccess && r.onsuccess({ target: r }); }, 0); return r; };
  return {
    open() {
      const r = {};
      setTimeout(() => {
        r.result = {
          objectStoreNames: { contains: (n) => stores.has(n) },
          createObjectStore: (n) => { stores.set(n, new Map()); return {}; },
          transaction(name) {
            const s = stores.get(name) || new Map();
            const tx = { oncomplete: null };
            const ops = [];
            tx.objectStore = () => ({
              get: (k) => { const q = { onsuccess: null }; ops.push(() => { q.result = s.get(k); q.onsuccess && q.onsuccess({ target: q }); }); return q; },
              getAll: () => { const q = { onsuccess: null }; ops.push(() => { q.result = [...s.values()]; q.onsuccess && q.onsuccess({ target: q }); }); return q; },
              put: (v, k) => { const q = { onsuccess: null }; ops.push(() => { s.set(k !== undefined ? k : v.mid, v); q.onsuccess && q.onsuccess({ target: q }); }); return q; },
              delete: (k) => { const q = { onsuccess: null }; ops.push(() => { s.delete(k); q.onsuccess && q.onsuccess({ target: q }); }); return q; },
              clear: () => { const q = { onsuccess: null }; ops.push(() => { s.clear(); q.onsuccess && q.onsuccess({ target: q }); }); return q; },
            });
            setTimeout(() => { ops.splice(0).forEach((f) => f()); tx.oncomplete && tx.oncomplete(); }, 0);
            return tx;
          },
        };
        if (!stores.has('ups')) r.onupgradeneeded && r.onupgradeneeded();
        r.onsuccess && r.onsuccess();
      }, 0);
      return r;
    },
  };
})();
try { Object.defineProperty(window, "indexedDB", { value: __idbStub, configurable: true }); } catch (e) { window.indexedDB = __idbStub; }
</script>
<script>
// 自动跑流程，用于截图
const q = (s) => document.querySelector(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const click = (el) => el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
(async () => {
  if (location.search.includes('stay')) return;
  await sleep(200);
  click(q('#btnFetch'));
  for (let i = 0; i < 6000 && q('#btnFetch').disabled; i++) await sleep(0);
  if (location.search.includes('auto')) {
    document.querySelector('#modeTabs .tab[data-mode="auto"]').click();
    await sleep(120);
    q('#btnExtract').click();
    await sleep(400);
    const subs = document.querySelectorAll('.subchip');
    if (subs[1]) subs[1].click();
    await sleep(250);
    return;
  }
  if (location.search.includes('step2')) return;
  await sleep(200);
  q('#catInput').value = '游戏: 游戏, 单机, 原神, 实况, 独立游戏\\n美食: 美食, 探店, 吃播, 做饭\\n科技数码: 数码, 手机, 装机, 评测, 硬件\\n知识科普: 科普, 历史, 知识, 物理';
  q('#catInput').dispatchEvent(new Event('input', { bubbles: true }));
  await sleep(100);
  click(q('#btnClassify'));
  await sleep(500);
  if (location.search.includes('drawer')) {
    click(q('#btnWriteback'));
    await sleep(600);
  }
  document.title = 'READY';
})();
</script>
`;

const out = html.replace(
  '<script type="module" src="workbench.js"></script>',
  `${STUB}\n<script type="module" src="workbench.js"></script>`
);
writeFileSync(join(ROOT, 'ui/demo.html'), out);
console.log('ui/demo.html 已生成');
