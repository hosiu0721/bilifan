// 自测：注入契约（P0-11 / N-10 / N-11）与 popup 转义（P0-12）
//
// inpage.js 是注入到页面里的一段普通脚本，没有模块边界，只能用 vm 模拟最小环境跑。
// 关键：跑的是 buildBundle() 的真实产物（含 bili-api.js / fetch-up.js），不是单文件。
import { readFileSync } from 'node:fs';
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

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
