// 自测：注入契约（P0-11 / N-10 / N-11）与 popup 转义（P0-12）
//
// inpage.js 是注入到页面里的一段普通脚本，没有模块边界，只能用 vm 模拟最小环境跑。
// 关键：跑的是 buildBundle() 的真实产物（含 bili-api.js / fetch-up.js），不是单文件。
import { readFileSync, mkdtempSync, statSync, utimesSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { buildBundle, prepareBundle, isBiliHost, NONCE_MISMATCH, loadRetryPolicy } from '../app/inject-contract.js';

let pass = 0;
let fail = 0;
const eq = (n, a, b) => {
  const ok = JSON.stringify(a) === JSON.stringify(b);
  ok ? pass++ : fail++;
  console.log(`${ok ? '✅' : '❌'} ${n}${ok ? '' : `\n   期望 ${JSON.stringify(b)}\n   实际 ${JSON.stringify(a)}`}`);
};
const ok = (n, c) => eq(n, !!c, true);

/* ---------------- 注入包：不暴露构造器（N-11） ---------------- */
const srcDir = fileURLToPath(new URL('../src/', import.meta.url));
const appDir = fileURLToPath(new URL('../app/', import.meta.url));
const bundle = buildBundle({ srcDir, appDir });

ok('注入包以 IIFE 包裹', bundle.trim().startsWith('(function'));
ok('源码里保留了 nonce 占位符', bundle.includes('__BF_NONCE__'));

const sandbox = {
  document: { cookie: 'bili_jct=x; DedeUserID=1' },
  console,
  setTimeout,
  clearTimeout,
  fetch: async () => {
    throw new Error('no network');
  },
  window: null,
};
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(bundle.replaceAll('__BF_NONCE__', 'n0nce'), sandbox);

// 这两条是 N-11 的核心：原来 stripEsm 后是顶层声明，页面里的另一个 <script>
// 直接 new BiliApi() 就能发写请求。注意不能用 typeof sandbox.X 测 ——
// class / const 是全局词法绑定，不挂到 globalThis 上，但同一 realm 的脚本看得见。
eq('页面脚本访问不到 BiliApi', vm.runInContext('typeof BiliApi', sandbox), 'undefined');
eq('页面脚本访问不到 createUpFetcher', vm.runInContext('typeof createUpFetcher', sandbox), 'undefined');
eq('__bfReady 已挂载', sandbox.__bfReady, true);

const bad = await sandbox.__bfCall('__none__', {}, 'wrong');
eq('错误 nonce 被拒（-401，不进 -400 白名单）', bad.error?.code, -401);
eq('错误 nonce 的文案', bad.error?.message, '调用凭据不匹配');
ok('inpage 硬编码的码与常量一致', bundle.includes(`code: ${NONCE_MISMATCH}, message: '调用凭据不匹配'`));

const missing = await sandbox.__bfCall('__none__', {});
eq('不带 nonce 也被拒', missing.error?.code, -401);

const good = await sandbox.__bfCall('__none__', {}, 'n0nce');
eq('正确 nonce 能进命令层（错误变成未知指令）', good.error?.message, '未知指令 __none__');

/* ---------------- 占位符缺失必须 fail-fast（N-10） ---------------- */
{
  let threw = false;
  try {
    prepareBundle('没有占位符的一段代码');
  } catch (e) {
    threw = /占位符/.test(e.message);
  }
  ok('缺占位符时拒绝注入', threw);

  const { code, nonce } = prepareBundle('const N = "__BF_NONCE__";');
  ok('替换后不再有占位符', !code.includes('__BF_NONCE__'));
  ok('凭据是随机生成的', typeof nonce === 'string' && nonce.length >= 16);
  ok('两次生成不同凭据', prepareBundle('__BF_NONCE__').nonce !== nonce);
}

/* ---------------- URL 白名单（N-11 边界） ---------------- */
ok('https 主站通过', isBiliHost('https://www.bilibili.com/'));
ok('https 子域通过', isBiliHost('https://space.bilibili.com/123'));
ok('裸域通过', isBiliHost('https://bilibili.com/'));
ok('http 明文被拒', !isBiliHost('http://www.bilibili.com/'));
ok('他站被拒', !isBiliHost('https://evil.example/'));
ok('前缀伪装被拒', !isBiliHost('https://bilibili.com.evil.example/'));
ok('about:blank 被拒', !isBiliHost('about:blank'));

/* ---------------- loadRetryPolicy 单测（N-13 残留③） ---------------- */
{
  const mod1 = await loadRetryPolicy(srcDir);
  ok('loadRetryPolicy 导出 canReplay 函数', typeof mod1?.canReplay === 'function');
  eq('canReplay 拒绝重放写命令（setGroup / -401）', mod1.canReplay('setGroup', -401), false);
  eq('canReplay 拒绝重放写命令（createGroup / -993）', mod1.canReplay('createGroup', -993), false);
  eq('canReplay 允许重试超时读命令（groups / -993）', mod1.canReplay('groups', -993), true);
  eq('canReplay 拒绝重试风控读命令（groups / -412）', mod1.canReplay('groups', -412), false);
  const mod2 = await loadRetryPolicy(srcDir);
  ok('loadRetryPolicy 命中模块缓存', mod1 === mod2);
}

/* ---------------- popup：昵称必须转义（P0-12） ---------------- */
const popup = readFileSync(new URL('../ui/popup.js', import.meta.url), 'utf8');
ok('popup 里有 esc 函数', /const esc = \(s\) =>/.test(popup));
ok('uname 经过 esc', /esc\(meta\.bf_meta\.me\.uname\)/.test(popup));
ok('没有裸的 uname 插值', !/\$\{meta\.bf_meta\.me\.uname\}/.test(popup));

/* ---------------- P2-11 / P2-12 / P2-15 / P2-20 ---------------- */
{
  const protoCall = await sandbox.__bfCall('constructor', {}, 'n0nce');
  eq('P2-12 inpage 原型属性 constructor 被拒（-404）', protoCall.ok, false);
  eq('P2-12 inpage 原型属性返回 -404', protoCall.error?.code, -404);
  const protoToStr = await sandbox.__bfCall('toString', {}, 'n0nce');
  eq('P2-12 inpage 原型属性 toString 被拒', protoToStr.error?.code, -404);

  sandbox.document.cookie = 'DedeUserID=123%ZZ; bili_jct=abc%E0';
  const who = await sandbox.__bfCall('whoami', {}, 'n0nce');
  eq('P2-11 cookie 含裸 % 时 readCookie 不抛 URIError', who.ok, true);

  const { resolveSafePath } = await import('../app/server-helpers.js');
  eq('P2-15 目录穿越 ../ 被拒', resolveSafePath('/app/ui', '../server.js'), null);
  eq('P2-15 兄弟目录前缀绕过被拒', resolveSafePath('/app/ui', '../ui-secret/x.js'), null);
  ok('P2-15 合法子路径通过', !!resolveSafePath('/app/ui', 'app.html'));

  const { csvCell: appCsvCell } = await import('../app/ui/ui-core.js');
  const { csvCell: wbCsvCell } = await import('../ui/wb-core.js');
  for (const [label, fn] of [['桌面端', appCsvCell], ['扩展端', wbCsvCell]]) {
    eq(`P2-20 ${label} CSV 公式 = 前置单引号`, fn('=HYPERLINK("http://x")'), `"'=HYPERLINK(""http://x"")"`);
    eq(`P2-20 ${label} CSV 带前导空格公式防护`, fn(' +1+1'), `"' +1+1"`);
    eq(`P2-20 ${label} CSV 普通文本不受影响`, fn('普通UP'), '"普通UP"');
  }
}

/* ---------------- P2-6 / P2-7 / P2-10 / P2-14 ---------------- */
{
  // P2-6 & P2-7：Store.applyMerge 增量写分片（未变 UP 不重写分片）+ 空 assignments 清空 + 唯一临时文件名无残留
  const tmpDir = mkdtempSync(join(tmpdir(), 'bf-p2-store-'));
  try {
    const { Store, writeFileAtomic } = await import('../app/store.js');
    const s = new Store(join(tmpDir, 'db.json'), { saveDelay: 60000 });
    s.syncFollowings([
      { mid: 400, uname: 'A', tag: [] },
      { mid: 401, uname: 'B', tag: [] },
    ]);
    s.saveUpVideos(400, { videos: [{ bvid: 'BV400', title: 't', play: 1, pubdate: 1, tname: '', source: 'hot', tags: [] }] });
    s.saveUpVideos(401, { videos: [{ bvid: 'BV401', title: 't', play: 1, pubdate: 1, tname: '', source: 'hot', tags: [] }] });
    s.setAssignments(400, ['游戏']);
    s.flush();

    const f401 = join(tmpDir, 'videos', '401.json');
    const oldTime = new Date(Date.now() - 120_000);
    utimesSync(f401, oldTime, oldTime);
    const mtimeBefore = statSync(f401).mtimeMs;

    // 401 视频不变，仅 400 视频变化；同时传入 assignments: {} 清空归属
    s.applyMerge({
      ups: {
        400: { mid: 400, uname: 'A', videos: [{ bvid: 'BV400_NEW', title: 't2', play: 2, pubdate: 2, tname: '', source: 'hot', tags: [] }] },
        401: { mid: 401, uname: 'B', videos: [{ bvid: 'BV401', title: 't', play: 1, pubdate: 1, tname: '', source: 'hot', tags: [] }] },
      },
      assignments: {},
    });
    eq('P2-6 未变 UP 401 的视频分片 mtime 保持不变（不重盘）', statSync(f401).mtimeMs, mtimeBefore);
    eq('P2-6 变化 UP 400 的视频分片已更新', s.getVideos(400)[0]?.bvid, 'BV400_NEW');
    eq('P2-6 显式传入空 assignments {} 清空本地归属', s.getAssignments(), {});

    // P2-7：原子写落盘后不残留 .tmp 文件
    writeFileAtomic(join(tmpDir, 'atomic-test.json'), '{"ok":true}');
    const leftovers = readdirSync(tmpDir).filter((n) => n.endsWith('.tmp'));
    eq('P2-7 writeFileAtomic 写完无 .tmp 残留', leftovers, []);

    // P2-14：handleApi 校验 /api/ 前缀与显式 HTTP 方法（错误方法报 405）
    process.env.BF_NO_LISTEN = '1';
    process.env.BF_DATA = tmpDir;
    const srv = await import('../app/server.js');
    await srv.ready;
    const st = await srv.handleApi('/api/status', {}, 'GET');
    ok('P2-14 handleApi 正确方法 GET /api/status 通过', !!st.stats);
    let err405 = null;
    try {
      await srv.handleApi('/api/writeback/apply', {}, 'GET');
    } catch (e) {
      err405 = e;
    }
    eq('P2-14 handleApi GET 调 POST 路由返回 405', err405?.code, 405);
    let errPrefix = null;
    try {
      await srv.handleApi('status', {}, 'GET');
    } catch (e) {
      errPrefix = e;
    }
    eq('P2-14 handleApi 拒绝非 /api/ 前缀模糊路径', errPrefix?.code, -404);
    await srv.shutdown();
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // P2-10：inpage diag 关注列表取样失败回退本人空间时明确标注原因，不误报「UP 投稿列表」失败
  const diagBox = {
    document: { cookie: 'bili_jct=tok; DedeUserID=999' },
    console,
    setTimeout,
    clearTimeout,
    AbortController,
    URL,
    URLSearchParams,
    TextEncoder,
    fetch: async (url) => {
      const u = String(url);
      const body = u.includes('/nav')
        ? { code: 0, data: { isLogin: true, mid: 999, uname: 'me', wbi_img: { img_url: 'https://x/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png', sub_url: 'https://x/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png' } } }
        : u.includes('/relation/followings')
          ? { code: -412, message: 'banned' }
          : u.includes('/space/wbi/arc/search')
            ? { code: 0, data: { list: { vlist: [] }, page: { count: 0 } } }
            : u.includes('/relation/tags')
              ? { code: 0, data: [] }
              : { code: 0, data: {} };
      return { ok: true, status: 200, text: async () => JSON.stringify(body) };
    },
    window: null,
  };
  diagBox.window = diagBox;
  vm.createContext(diagBox);
  vm.runInContext(bundle.replaceAll('__BF_NONCE__', 'n0nce2'), diagBox);
  const diagRes = await diagBox.__bfCall('diag', {}, 'n0nce2');
  const upStep = diagRes.data?.steps?.find((x) => x.name === 'UP 投稿列表');
  eq('P2-10 followings 取样失败回退本人空间时不误报 UP 投稿列表失败', upStep?.ok, true);
  ok('P2-10 诊断明细明确注明回退原因', /回退至本人空间/.test(upStep?.detail ?? ''));
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
