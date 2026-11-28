// 自测：通道层的重试判据（N-12）
//
// 这一层原来自己写了一份「不重试白名单」，和 retry-policy.js 各管各的。
// 页面代理返回 -401 就能诱导 hardReset → 把写命令重发一遍（报告实测 addUsers 发 2 次）。
// 现在统一走 canReplay(cmd, code)，这里锁住行为，别让白名单再长回来。
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Channel } from '../app/channel.js';
import { ElectronChannel, WORLD_ID } from '../app/channel-electron.js';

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

/* ---------------- ElectronChannel.call() / ensurePage() 覆盖 ---------------- */
function mkElectronChannel(handler, { url = 'https://www.bilibili.com/', supportsIsolated = true } = {}) {
  const ch = new ElectronChannel({ show: false });
  ch.nonce = 'e-n0nce';
  const calls = [];
  let loadedUrls = [];
  let injectCount = 0;
  let resetCount = 0;
  const wc = {
    getURL: () => url,
  };
  if (supportsIsolated) {
    wc.executeJavaScriptInIsolatedWorld = async (worldId, scripts) => {
      const code = scripts[0]?.code ?? '';
      if (code === '!!window.__bfReady') return true;
      calls.push({ worldId, code });
      return handler(code, calls.length);
    };
  }
  ch.win = {
    isDestroyed: () => false,
    webContents: wc,
    loadURL: async (u) => {
      loadedUrls.push(u);
      url = u;
    },
  };
  ch.inject = async () => {
    injectCount += 1;
    return ch;
  };
  ch.hardReset = async () => {
    resetCount += 1;
  };
  return { ch, calls, loadedUrls, getInjectCount: () => injectCount, getResetCount: () => resetCount };
}

{
  const { ch, calls, getResetCount } = mkElectronChannel(async () => ({
    ok: false,
    error: { code: -401, message: '调用凭据不匹配' },
  }));
  let err = null;
  try {
    await ch.call('createGroup', { name: 'x' });
  } catch (e) {
    err = e;
  }
  eq('Electron 通道：写命令遇 -401 只调一次', calls.length, 1);
  eq('Electron 通道：调用落在隔离世界 WORLD_ID', calls[0]?.worldId, WORLD_ID);
  eq('Electron 通道：调用代码带入 nonce', calls[0]?.code.includes('"e-n0nce"'), true);
  eq('Electron 通道：写命令遇 -401 不触发 hardReset', getResetCount(), 0);
  eq('Electron 通道：错误码透传', err?.code, -401);
}

{
  const { ch, calls, getResetCount } = mkElectronChannel(async () => null);
  let err = null;
  try {
    await ch.call('setGroup', { fids: [1], tagid: 9 });
  } catch (e) {
    err = e;
  }
  eq('Electron 通道：写命令无响应（-993）不重放', calls.length, 1);
  eq('Electron 通道：写命令无响应不触发 hardReset', getResetCount(), 0);
  eq('Electron 通道：无响应转为 -993', err?.code, -993);
}

{
  let n = 0;
  const { ch, calls, getResetCount } = mkElectronChannel(async () => {
    n += 1;
    if (n === 1) return null;
    return { ok: true, data: ['ok'] };
  });
  const data = await ch.call('groups', {});
  eq('Electron 通道：读命令无响应会重建并重试', calls.length, 2);
  eq('Electron 通道：触发一次 hardReset', getResetCount(), 1);
  eq('Electron 通道：重试后拿到结果', data, ['ok']);
}

{
  const { ch, calls } = mkElectronChannel(async () => ({ ok: false, error: { code: -412, message: 'banned' } }));
  try {
    await ch.call('groups', {});
  } catch {}
  eq('Electron 通道：读命令遇风控 -412 不重试', calls.length, 1);
}

{
  const { ch, loadedUrls, getInjectCount } = mkElectronChannel(async () => ({ ok: true, data: 1 }), {
    url: 'https://evil.example/phish',
  });
  await ch.ensurePage();
  eq('Electron 通道：跳离 B 站后重置回主站', loadedUrls, ['https://www.bilibili.com/']);
  eq('Electron 通道：重置后重新注入', getInjectCount(), 1);
}

{
  const { ch } = mkElectronChannel(async () => ({ ok: true, data: 1 }), { supportsIsolated: false });
  let err = null;
  try {
    await ch.call('groups', {});
  } catch (e) {
    err = e;
  }
  ok('Electron 通道：缺少隔离世界接口时 fail-fast 拒绝降级', /拒绝降级到主世界/.test(err?.message ?? ''));
}

/* P1-23：hardReset 旧窗口的异步 closed 事件不能把新窗口引用置 null */
{
  const ch = new ElectronChannel({ show: false });
  const wins = [];
  let injectCount = 0;
  ch._newWindow = () => {
    let destroyed = false;
    const listeners = {};
    const win = {
      id: wins.length + 1,
      isDestroyed: () => destroyed,
      on: (ev, fn) => {
        (listeners[ev] ??= []).push(fn);
      },
      destroy: () => {
        destroyed = true;
        // 模拟 Electron 异步派发 closed：落在新窗口 loadURL 期间
        setTimeout(() => {
          for (const fn of listeners.closed ?? []) fn();
        }, 10);
      },
      loadURL: async () => {
        await new Promise((r) => setTimeout(r, 35));
      },
      webContents: { getURL: () => 'https://www.bilibili.com/' },
      _emitClosed: () => {
        for (const fn of listeners.closed ?? []) fn();
      },
    };
    wins.push(win);
    return win;
  };
  ch.inject = async () => {
    if (!ch.win) throw new Error('this.win 被旧窗口 closed 清空');
    injectCount += 1;
    return ch;
  };

  await ch.launch();
  eq('P1-23 首次 launch 挂上 win1', ch.win?.id, 1);

  await ch.hardReset();
  eq('P1-23 hardReset 后保留新窗口 win2（未被 win1 异步 closed 清空）', ch.win?.id, 2);
  eq('P1-23 hardReset 后 inject 成功执行', injectCount, 2);

  // 当前窗口自身关闭时仍正常置 null
  wins[1]._emitClosed();
  eq('P1-23 当前窗口自身 closed 正常清空引用', ch.win, null);
}

/* N-25：ElectronChannel.launch() 并发调用必须共享同一次启动并等 inject 完成 */
{
  const ch = new ElectronChannel({ show: false });
  let winCreated = 0;
  let injectDone = false;
  let earlyReturn = false;
  ch._newWindow = () => {
    winCreated += 1;
    return {
      isDestroyed: () => false,
      on: () => {},
      destroy: () => {},
      loadURL: async () => {
        await new Promise((r) => setTimeout(r, 30));
      },
      webContents: { getURL: () => 'https://www.bilibili.com/' },
    };
  };
  ch.inject = async () => {
    await new Promise((r) => setTimeout(r, 15));
    injectDone = true;
    return ch;
  };

  const p1 = ch.launch().then(() => {
    if (!injectDone) earlyReturn = true;
  });
  const p2 = ch.launch().then(() => {
    if (!injectDone) earlyReturn = true;
  });
  await Promise.all([p1, p2]);
  eq('N-25 ElectronChannel 并发 launch 只建 1 个窗口', winCreated, 1);
  eq('N-25 ElectronChannel 并发 launch 均等待 inject 完成', earlyReturn, false);
}

/* N-25：Playwright Channel.launch() 并发调用只启动 1 个浏览器上下文 */
{
  const ch = new Channel({});
  let ctxOpened = 0;
  let injectCount = 0;
  ch._openContext = async () => {
    ctxOpened += 1;
    await new Promise((r) => setTimeout(r, 25));
    const page = {
      goto: async () => {
        await new Promise((r) => setTimeout(r, 10));
      },
      isClosed: () => false,
      url: () => 'https://www.bilibili.com/',
    };
    return {
      setDefaultTimeout: () => {},
      pages: () => [page],
      newPage: async () => page,
      close: async () => {},
    };
  };
  ch.inject = async () => {
    injectCount += 1;
    return ch;
  };

  await Promise.all([ch.launch(), ch.launch()]);
  eq('N-25 Playwright Channel 并发 launch 只启 1 个浏览器', ctxOpened, 1);
  eq('N-25 Playwright Channel 并发 launch 只注入 1 次', injectCount, 1);
}

/* P1-18：ElectronChannel.call() 自带超时保护，且写命令超时不重放 */
{
  const { ch, calls } = mkElectronChannel(() => new Promise(() => {}));
  const t0 = Date.now();
  let err = null;
  try {
    await ch.call('setGroup', { fids: [1], tagid: 1 }, { timeout: 40 });
  } catch (e) {
    err = e;
  }
  const elapsed = Date.now() - t0;
  eq('P1-18 ElectronChannel.call() 挂死后超时返回 -993', err?.code, -993);
  ok('P1-18 超时在 400ms 内快速触发', elapsed < 400);
  eq('P1-18 写命令超时仍遵守 canReplay 只调一次', calls.length, 1);
}

/* Electron 通道必须真的走隔离世界（N-16）
   这里 spawn 一次真实 Electron：把 evalInWorld 改回 executeJavaScript 会红。 */
{
  // 用临时 BF_USER_DATA，避免自动化测试污染本机真实的 %APPDATA%\BiliFollowing profile（N-16 残留③）
  const probeUserData = mkdtempSync(join(tmpdir(), 'bf-ch-probe-'));
  let r;
  try {
    // 走包装脚本：它负责清 ELECTRON_RUN_AS_NODE、拼 dist 里的真实 exe 路径，
    // 不经过 .bin 的 .cmd shim，也就不需要 shell（路径含空格时 shell 会断，N-18②）
    r = spawnSync(process.execPath, [join(ROOT, 'tools', 'probe-channel-run.mjs')], {
      cwd: join(ROOT, 'app'),
      env: { ...process.env, BF_USER_DATA: probeUserData },
      encoding: 'utf8',
      timeout: 90000,
    });
  } finally {
    try {
      rmSync(probeUserData, { recursive: true, force: true });
    } catch {}
  }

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

/* 阶段 36：server.js fetchUp 调用 ch.call 前必须剥离 AbortSignal，避免跨进程序列化成空对象 */
{
  const { stripFetchSignal } = await import('../app/server-helpers.js');
  const ac = new AbortController();
  const out = stripFetchSignal({ mode: 'standard', tagLimit: 5, recentN: 5, hotN: 5, withTname: false, signal: ac.signal });
  eq('stripFetchSignal 移除 signal 键', 'signal' in out, false);
  eq('stripFetchSignal 保留其他抓取参数', out, { mode: 'standard', tagLimit: 5, recentN: 5, hotN: 5, withTname: false });
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
