// 自测：通道层的重试判据（N-12）
//
// 这一层原来自己写了一份「不重试白名单」，和 retry-policy.js 各管各的。
// 页面代理返回 -401 就能诱导 hardReset → 把写命令重发一遍（报告实测 addUsers 发 2 次）。
// 现在统一走 canReplay(cmd, code)，这里锁住行为，别让白名单再长回来。
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Channel } from '../app/channel.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

let pass = 0;
let fail = 0;
const eq = (n, a, b) => {
  const match = JSON.stringify(a) === JSON.stringify(b);
  match ? pass++ : fail++;
  console.log(
    `${match ? '✅' : '❌'} ${n}${match ? '' : `\n   期望 ${JSON.stringify(b)}\n   实际 ${JSON.stringify(a)}`}`
  );
};
const ok = (n, c) => eq(n, !!c, true);

/** 假 page：evaluate 无参 = __bfReady 检查；带 [cmd,args,nonce] = 真实调用 */
function mkPage(handler) {
  const calls = [];
  return {
    calls,
    url: () => 'https://www.bilibili.com/',
    isClosed: () => false,
    goto: async () => {},
    evaluate: async (_fn, arg) => {
      if (arg === undefined) return true;
      calls.push(arg);
      return handler(arg, calls.length);
    },
  };
}

function mkChannel(handler) {
  const ch = new Channel({});
  ch.ctx = {}; // 跳过 launch，不真的开浏览器
  ch.nonce = 'n0nce';
  ch.page = mkPage(handler);
  ch.hardReset = async () => {}; // 真实现会重启 Edge
  return ch;
}

/* 写命令：任何错误码都不重放 */
{
  const ch = mkChannel(async () => ({ ok: false, error: { code: -401, message: '调用凭据不匹配' } }));
  let err = null;
  try {
    await ch.call('createGroup', { name: 'x' });
  } catch (e) {
    err = e;
  }
  eq('写命令遇 -401 只调一次', ch.page.calls.length, 1);
  eq('错误码原样透传', err?.code, -401);
}

{
  const ch = mkChannel(async () => ({ ok: false, error: { code: -993, message: '页面无响应' } }));
  let err = null;
  try {
    await ch.call('setGroup', { fids: [1], tagid: 111 });
  } catch (e) {
    err = e;
  }
  eq('写命令遇超时也不重放', ch.page.calls.length, 1);
  eq('超时错误透传', err?.code, -993);
}

/* 读命令：超时可重试（canReplay 为 true） */
{
  let n = 0;
  const ch = mkChannel(async () => {
    n += 1;
    if (n === 1) return { ok: false, error: { code: -993, message: '页面无响应' } };
    return { ok: true, data: ['a'] };
  });
  const data = await ch.call('groups', {});
  eq('读命令遇超时会重试', ch.page.calls.length, 2);
  eq('重试后拿到结果', data, ['a']);
}

/* 读命令：风控 / 未登录不重试 */
{
  for (const code of [-412, -101, -400, -995]) {
    const ch = mkChannel(async () => ({ ok: false, error: { code, message: 'x' } }));
    try {
      await ch.call('groups', {});
    } catch {}
    eq(`读命令遇 ${code} 不重试`, ch.page.calls.length, 1);
  }
}

/* nonce 必须传给 __bfCall */
{
  let captured = null;
  const ch = mkChannel(async (arg) => {
    captured = arg;
    return { ok: true, data: null };
  });
  await ch.call('groups', { a: 1 });
  eq('调用参数是 [cmd, args, nonce]', captured, ['groups', { a: 1 }, 'n0nce']);
}

/* Electron 通道必须真的走隔离世界（N-16）
   这里 spawn 一次真实 Electron：把 evalInWorld 改回 executeJavaScript 会红。 */
{
  const bin = process.platform === 'win32' ? 'electron.cmd' : 'electron';
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE; // 本机全局设了，不清会被当成 node 跑

  const r = spawnSync(join(ROOT, 'app', 'node_modules', '.bin', bin), ['../tools/probe-channel.mjs'], {
    cwd: join(ROOT, 'app'),
    env,
    encoding: 'utf8',
    timeout: 90000,
    shell: process.platform === 'win32', // .cmd 需要 shell
  });

  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  ok('Electron 通道把命令层关在隔离世界', out.includes('PROBE_OK'));
  if (!out.includes('PROBE_OK')) {
    const detail = out
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => /PROBE_|Error|ERR_/.test(l))
      .slice(0, 5)
      .join('\n   ');
    console.log(`   ${detail || out.slice(0, 300)}`);
  }
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
