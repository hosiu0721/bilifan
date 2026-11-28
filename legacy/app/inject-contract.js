/**
 * inject-contract.js — 两条通道（Playwright / Electron）共用的注入与调用契约
 *
 * 为什么必须只有一份：nonce 只改了一条通道时，另一条注入后凭据是源码里的公开字面量、
 * 调用又不传第三个参数，`start:node` 的抓取 / 写回 / 诊断全部 -400（N-10）。
 *
 * 这里同时收掉 N-11 的一半：注入包整段包进 IIFE，`BiliApi` / `createUpFetcher`
 * 变成函数作用域内的词法绑定 —— 否则页面里的第三方脚本可以直接 `new BiliApi(...)`
 * 调 createGroup / setUsersGroup，绕过 __bfCall 和 nonce。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';

let retryPolicyMod = null;

/**
 * 动态加载共享模块。
 *
 * 为什么不能用静态 `import '../src/retry-policy.js'`：打包后 app 的文件被摊平到
 * `app.asar/` 根下，`..` 会解析成 `resources/src/`，那里什么都不存在 ——
 * server.js 顶层 import channel.js，于是启动直接 ERR_MODULE_NOT_FOUND（N-13）。
 * SRC_DIR 是绝对路径（指向 asar 内的 src/），走 file URL 才能正确解析。
 */
export async function loadRetryPolicy(srcDir) {
  retryPolicyMod ??= await import(pathToFileURL(join(srcDir, 'retry-policy.js')).href);
  return retryPolicyMod;
}

/**
 * nonce 不匹配用独立错误码。
 * -400 是「参数错误」，两条通道都把它当不重试 —— 拿它表示凭据问题会让页面永远不重建；
 * -401 不在不重试名单里，重建后会重新注入、生成新凭据，能自愈。
 *
 * 注意：inpage.js 是注入到页面里的普通脚本，不能 import，那边硬编码了 -401。
 * tools/test-inpage.mjs 有一条断言锁住两处一致，改这里要同步改那边。
 */
export const NONCE_MISMATCH = -401;

/** 去掉 ESM 语法，让三段代码能拼成一段普通脚本 */
function stripEsm(src) {
  return src
    .replace(/^export\s+default\s+/gm, '')
    .replace(/^export\s+(?=(const|let|var|function|class|async\s+function))/gm, '')
    .replace(/^export\s*\{[^}]*\}\s*;?\s*$/gm, '');
}

/**
 * 组装注入包。整段包进 IIFE，不向页面暴露任何构造器。
 * @param {{srcDir:string, appDir:string}} dirs
 */
export function buildBundle({ srcDir, appDir }) {
  const a = readFileSync(join(srcDir, 'bili-api.js'), 'utf8');
  const b = readFileSync(join(srcDir, 'fetch-up.js'), 'utf8');
  const c = readFileSync(join(appDir, 'inpage.js'), 'utf8');
  return `(function(){\n${stripEsm(a)}\n${stripEsm(b)}\n${c}\n})();`;
}

/**
 * 把占位符换成一次性凭据。占位符不在就 fail-fast —— 带着公开字面量注进去，
 * 等于任何人都知道凭据。
 */
export function prepareBundle(bundle, nonce = randomUUID()) {
  if (!bundle.includes('__BF_NONCE__')) {
    throw new Error('注入包缺少 __BF_NONCE__ 占位符，拒绝注入');
  }
  return { code: bundle.replaceAll('__BF_NONCE__', nonce), nonce };
}

/** Electron 用：拼出调用字符串（Playwright 直接传函数和参数，不需要这个） */
export function callCode(cmd, args, nonce) {
  return `window.__bfCall(${JSON.stringify(cmd)}, ${JSON.stringify(args)}, ${JSON.stringify(nonce)})`;
}

/**
 * 只认 https 的 B 站主机。
 * 通道页被页面脚本导航走后不能往里注入命令层 —— 那个窗口还带着登录态。
 * 只比 hostname 会放过 `http://www.bilibili.com`（明文）和任意子域。
 */
export function isBiliHost(u) {
  try {
    const x = new URL(u);
    if (x.protocol !== 'https:') return false;
    const h = x.hostname.toLowerCase();
    return h === 'bilibili.com' || h.endsWith('.bilibili.com');
  } catch {
    return false;
  }
}
