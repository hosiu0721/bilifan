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
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
import { SRC_DIR, APP_DIR } from './paths.js';

const PARTITION = 'persist:bilifan';
const HOME = 'https://www.bilibili.com/';

/** 只认 B 站域名。通道页被导航到别的站点时，往里注入命令层等于把登录态借给那个 origin */
function isBiliHost(u) {
  try {
    const h = new URL(u).hostname.toLowerCase();
    return h === 'bilibili.com' || h.endsWith('.bilibili.com');
  } catch {
    return false;
  }
}
const log = (...a) => console.log('[channel]', ...a);

function stripEsm(src) {
  return src
    .replace(/^export\s+default\s+/gm, '')
    .replace(/^export\s+(?=(const|let|var|function|class|async\s+function))/gm, '')
    .replace(/^export\s*\{[^}]*\}\s*;?\s*$/gm, '');
}

function buildBundle() {
  const a = readFileSync(join(SRC_DIR, 'bili-api.js'), 'utf8');
  const b = readFileSync(join(SRC_DIR, 'fetch-up.js'), 'utf8');
  const c = readFileSync(join(APP_DIR, 'inpage.js'), 'utf8');
  return `${stripEsm(a)}\n${stripEsm(b)}\n${c}`;
}

export class ElectronChannel {
  constructor({ show = false } = {}) {
    this.show = show;
    this.win = null;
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
    if (this.win && !this.win.isDestroyed()) return this;
    this.win = this._newWindow({ show: this.show });
    this.win.on('closed', () => {
      this.win = null;
    });
    await this.win.loadURL(HOME);
    await this.inject();
    log('已启动数据通道（Electron 内嵌窗口）');
    return this;
  }

  async inject() {
    this._bundle ??= buildBundle();
    // 每次注入换一个新 nonce：页面被导航回来会重新注入，旧凭据自动失效。
    // 主世界脚本能拿到 __bfCall 的引用，但读不到闭包里的这个值，没法伪造调用（P0-11）
    this.nonce = randomUUID();
    const code = this._bundle.replaceAll('__BF_NONCE__', this.nonce);
    await this.win.webContents.executeJavaScript(code, true);
    const ok = await this.win.webContents.executeJavaScript('!!window.__bfReady', true);
    if (!ok) throw new Error('注入失败：页面未挂载命令层');
    return this;
  }

  async ensurePage() {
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

    const ready = await this.win.webContents.executeJavaScript('!!window.__bfReady', true).catch(() => false);
    if (!ready) await this.inject();
    return this;
  }

  /** 与插件 helper 完全一致的契约 */
  async call(cmd, args = {}, { retry = 1 } = {}) {
    let lastErr;
    for (let i = 0; i <= retry; i++) {
      try {
        await this.ensurePage();
        const code = `(async () => window.__bfCall(${JSON.stringify(cmd)}, ${JSON.stringify(args)}, ${JSON.stringify(this.nonce)}))()`;
        const res = await this.win.webContents.executeJavaScript(code, true);
        if (!res) throw Object.assign(new Error('页面无响应'), { code: -993 });
        if (!res.ok) {
          const err = new Error(res.error?.message || '请求失败');
          err.code = res.error?.code;
          throw err;
        }
        return res.data;
      } catch (e) {
        lastErr = e;
        if ([-101, -111, -400, -404].includes(e.code)) throw e;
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
