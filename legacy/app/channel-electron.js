/**
 * channel-electron.js — 数据通道（Electron 内嵌窗口）
 *
 * 相比 Playwright 方案的好处：
 *   - 不用装 / 依赖外部 Edge，打包后自带 Chromium
 *   - 登录态存在独立 partition（persist:bilifan），不碰用户日常浏览器
 *   - 隐藏窗口 backgroundThrottling=false，长时间后台跑不会被节流
 *
 * 请求仍然发在 bilibili 页面上下文里：B 站鉴权靠 Cookie + 指纹 + 同源来源，
 * 只有页面里 fetch 才天然具备这三样。
 */

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
import { SRC_DIR, APP_DIR } from './paths.js';
import { buildBundle, prepareBundle, callCode, isBiliHost, loadRetryPolicy } from './inject-contract.js';

const PARTITION = 'persist:bilifan';
const HOME = 'https://www.bilibili.com/';

/**
 * 隔离世界 ID。命令层和 __bfCall 都活在这里 —— 页面脚本看不到、也替换不了，
 * 主进程调用时传的 nonce 不会被代理截获（N-11）。
 * 同一 worldId 的执行上下文在同一文档内持久，导航后会被清空、由 ensurePage 重新注入。
 */
export const WORLD_ID = 999;

/** 在隔离世界求值；不支持就 fail-fast，绝不静默降级回主世界 */
function evalInWorld(wc, code) {
  if (typeof wc.executeJavaScriptInIsolatedWorld !== 'function') {
    throw new Error('当前 Electron 不支持隔离世界注入，拒绝降级到主世界');
  }
  return wc.executeJavaScriptInIsolatedWorld(WORLD_ID, [{ code }], true);
}

const log = (...a) => console.log('[channel]', ...a);

export class ElectronChannel {
  constructor({ show = false } = {}) {
    this.show = show;
    this.win = null;
    this._launchPromise = null;
    this._bundle = null;
    this.nonce = null; // 注入时生成，调用时必须匹配
    this.mainWindow = null; // 供主进程设置 parent，登录窗口挂在它上面
  }

  _electron() {
    return require('electron');
  }

  _newWindow({ show }) {
    const { BrowserWindow } = this._electron();
    return new BrowserWindow({
      show,
      width: 1280,
      height: 860,
      title: show ? '登录 B 站' : '数据通道',
      autoHideMenuBar: true,
      webPreferences: {
        partition: PARTITION,
        nodeIntegration: false, // 加载的是远程站点，必须关掉
        contextIsolation: true,
        backgroundThrottling: false, // 隐藏窗口不能被降频，否则长任务会变慢
        sandbox: true,
      },
    });
  }

  async launch() {
    // N-25：并发 launch() 共享同一个 in-flight Promise，等 loadURL + inject 全部完成，
    // 防止第 2 个调用看到 this.win 已赋值就提前返回、在注入完成前调用 __bfCall
    if (this._launchPromise) return this._launchPromise;
    if (this.win && !this.win.isDestroyed()) return this;
    const p = (async () => {
      const win = this._newWindow({ show: this.show });
      this.win = win;
      win.on('closed', () => {
        // 只在当前引用仍指向本窗口时才置空：防止 hardReset 中旧窗口的异步 closed 事件把新窗口清空（P1-23）
        if (this.win === win) this.win = null;
      });
      try {
        await win.loadURL(HOME);
        await this.inject();
        log('已启动数据通道（Electron 内嵌窗口）');
        return this;
      } catch (e) {
        try {
          if (!win.isDestroyed()) win.destroy();
        } catch {}
        if (this.win === win) this.win = null;
        throw e;
      }
    })();
    this._launchPromise = p;
    try {
      return await p;
    } finally {
      if (this._launchPromise === p) this._launchPromise = null;
    }
  }

  async inject() {
    this._bundle ??= buildBundle({ srcDir: SRC_DIR, appDir: APP_DIR });
    // 与 Playwright 通道同一份契约：替换占位符、保存凭据；没占位符就 fail-fast
    const prepared = prepareBundle(this._bundle);
    this.nonce = prepared.nonce;
    await evalInWorld(this.win.webContents, prepared.code);
    const ok = await evalInWorld(this.win.webContents, '!!window.__bfReady');
    if (!ok) throw new Error('注入失败：页面未挂载命令层');
    return this;
  }

  async ensurePage() {
    if (this._launchPromise) {
      await this._launchPromise;
      return this;
    }
    if (!this.win || this.win.isDestroyed()) return this.launch();

    // 隐藏窗口可能被页面脚本导航走（window.open / location 跳转）。
    // 那种情况下 __bfReady 不存在，直接 inject() 会把整段命令层注入到那个 origin，
    // 而窗口还带着 persist:bilifan 的 B 站登录态 —— 必须先校验 URL，不对就重置回首页。
    const url = this.win.webContents.getURL();
    if (!isBiliHost(url)) {
      log(`通道页不在 B 站，重置：${url || '(空)'}`);
      await this.win.loadURL(HOME);
      await this.inject();
      return this;
    }

    const ready = await evalInWorld(this.win.webContents, '!!window.__bfReady').catch(() => false);
    if (!ready) await this.inject();
    return this;
  }

  /** 与插件 helper 完全一致的契约（P1-18：call 自带超时保护，避免页面卡死永久挂起） */
  async call(cmd, args = {}, { retry = 1, timeout = 45000 } = {}) {
    const { canReplay } = await loadRetryPolicy(SRC_DIR);
    let lastErr;
    for (let i = 0; i <= retry; i++) {
      try {
        await this.ensurePage();
        const code = `(async () => ${callCode(cmd, args, this.nonce)})()`;
        let timer;
        const evalP = evalInWorld(this.win.webContents, code);
        const res = await Promise.race([
          evalP,
          new Promise((_, rej) => {
            timer = setTimeout(
              () => rej(Object.assign(new Error(`通道调用超时（${timeout}ms）：${cmd}`), { code: -993 })),
              timeout
            );
          }),
        ]).finally(() => {
          clearTimeout(timer);
          Promise.resolve(evalP).catch(() => {});
        });
        if (!res) throw Object.assign(new Error('页面无响应'), { code: -993 });
        if (!res.ok) {
          const err = new Error(res.error?.message || '请求失败');
          err.code = res.error?.code;
          throw err;
        }
        return res.data;
      } catch (e) {
        lastErr = e;
        // 统一判据：写命令任何错误码都不重放，风控/未登录也不重试。
        // 原来这里是手写白名单，页面代理返回 -401 就能诱导重建、把写命令重发一遍（N-12）
        if (!canReplay(cmd, e.code)) throw e;
        if (i < retry) {
          log(`调用失败，重建页面后重试：${cmd} · ${e.message}`);
          await this.hardReset();
        }
      }
    }
    throw lastErr;
  }

  async hardReset() {
    try {
      if (this.win && !this.win.isDestroyed()) this.win.destroy();
    } catch {}
    this.win = null;
    try {
      await this.launch();
    } catch (e) {
      log('重建页面失败', e.message);
    }
  }

  /** 打开可见窗口让用户扫码登录，检测到 DedeUserID 后自动关闭 */
  async login({ timeoutMs = 10 * 60 * 1000 } = {}) {
    const { session } = this._electron();
    const win = this._newWindow({ show: true });
    win.setParent?.(this.mainWindow ?? undefined);
    await win.loadURL('https://passport.bilibili.com/login');

    const ses = session.fromPartition(PARTITION);
    const started = Date.now();
    let uid = '';
    while (Date.now() - started < timeoutMs) {
      if (win.isDestroyed()) break;
      const cookies = await ses.cookies.get({ name: 'DedeUserID' });
      const hit = cookies.find((c) => Number(c.value) > 0);
      if (hit) {
        uid = hit.value;
        break;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }

    try {
      if (!win.isDestroyed()) win.destroy();
    } catch {}
    if (uid) {
      log(`登录成功 UID ${uid}`);
      await this.hardReset(); // 用新的登录态重建通道页
      return { loggedIn: true, mid: Number(uid) };
    }
    return { loggedIn: false };
  }

  async close() {
    try {
      if (this.win && !this.win.isDestroyed()) this.win.destroy();
    } catch {}
    this.win = null;
  }
}
