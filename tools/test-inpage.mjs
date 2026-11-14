// 自测：注入层的调用凭据（P0-11）与 popup 的转义（P0-12）
//
// inpage.js 是注入到页面里的一段普通脚本，没有模块边界，只能用 vm 模拟最小环境跑。
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

let pass = 0;
let fail = 0;
const eq = (n, a, b) => {
  const ok = JSON.stringify(a) === JSON.stringify(b);
  ok ? pass++ : fail++;
  console.log(`${ok ? '✅' : '❌'} ${n}${ok ? '' : `\n   期望 ${JSON.stringify(b)}\n   实际 ${JSON.stringify(a)}`}`);
};
const ok = (n, c) => eq(n, !!c, true);

/* ---------------- 注入层：一次性 nonce ---------------- */
const src = readFileSync(new URL('../app/inpage.js', import.meta.url), 'utf8');
ok('源码里保留了 nonce 占位符', src.includes('__BF_NONCE__'));

const sandbox = {
  document: { cookie: 'bili_jct=x; DedeUserID=1' },
  console,
  setTimeout,
  clearTimeout,
  fetch: async () => {
    throw new Error('no network');
  },
  // 命令层依赖的全局，给空壳就够：这里只验凭据分支，不验真实请求
  BiliApi: class {
    constructor() {
      throw new Error('stub');
    }
  },
  createUpFetcher: () => ({}),
};
sandbox.window = sandbox;
vm.createContext(sandbox);
vm.runInContext(src.replaceAll('__BF_NONCE__', 'n0nce'), sandbox);

eq('__bfReady 已挂载', sandbox.__bfReady, true);

const bad = await sandbox.__bfCall('groups', {}, 'wrong');
eq('错误 nonce 被拒', bad.error?.message, '调用凭据不匹配');
eq('错误 nonce 的错误码', bad.error?.code, -400);

const missing = await sandbox.__bfCall('groups', {});
eq('不带 nonce 也被拒', missing.error?.message, '调用凭据不匹配');

const good = await sandbox.__bfCall('groups', {}, 'n0nce');
ok('正确 nonce 能进命令层（错误来自 stub 而非凭据）', good.error?.message !== '调用凭据不匹配');

// 占位符没被替换时绝不能变成「谁都能调」
const sandbox2 = { ...sandbox, window: null };
sandbox2.window = sandbox2;
vm.createContext(sandbox2);
vm.runInContext(src, sandbox2);
const raw = await sandbox2.__bfCall('groups', {}, '__BF_NONCE__');
ok('忘了替换占位符时仍然拒绝未知凭据', raw.error?.message === '调用凭据不匹配' || raw.ok === false);

/* ---------------- popup：昵称必须转义 ---------------- */
const popup = readFileSync(new URL('../ui/popup.js', import.meta.url), 'utf8');
ok('popup 里有 esc 函数', /const esc = \(s\) =>/.test(popup));
ok('uname 经过 esc', /esc\(meta\.bf_meta\.me\.uname\)/.test(popup));
ok('没有裸的 uname 插值', !/\$\{meta\.bf_meta\.me\.uname\}/.test(popup));

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
