/**
 * channel.js — 数据通道（Playwright 驱动本机 Edge）
 *
 * 和浏览器插件的取舍：
 *   插件  = 借用用户日常浏览器的登录态，最省事，但受 MV3 生命周期折磨
 *   本方案 = 独立 profile 的 Edge，登录一次，之后长期驻留；进程活着任务就活着
 *
 * 为什么不直接用 Node 的 fetch：B 站的鉴权靠 Cookie + 浏览器指纹 + 同源来源，
 * 在页面里发请求才天然具备这三样，和插件版本走的是同一条路。
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { SRC_DIR, APP_DIR } from './paths.js';
import { buildBundle, prepareBundle, isBiliHost, loadRetryPolicy } from './inject-contract.js';

const log = (...a) => console.log('[channel]', ...a);

let _pw = null;
async function playwright() {
  if (!_pw) {
    try {
      _pw = await import('playwright-core');
    } catch (e) {
      throw new Error('未安装 playwright-core（仅在非 Electron 模式下需要）：' + e.message);
    }
  }
  return _pw;
}

/**
 * 通道工厂：Electron 里用内嵌窗口，纯 Node 下退回 Playwright 驱动本机 Edge。
 * 两者对外契约完全一致：launch / call / login / close。
 */
export async function createChannel({ dataDir, headless = true } = {}) {
  if (process.versions.electron) {
    const { ElectronChannel } = await import('./channel-electron.js');
    return new ElectronChannel({ show: false });
  }
  return new Channel({ profileDir: join(dataDir ?? '.', 'profile'), headless });
}

export class Channel {
  constructor({ profileDir, headless = true } = {}) {
    this.profileDir = profileDir;
    this.headless = headless;
    this.ctx = null;
    this.page = null;
    this._launchPromise = null;
    this._bundle = null;
    this.nonce = null; // 注入时生成，调用时必须匹配
  }

  async _openContext() {
    const { chromium } = await playwright();
    return chromium.launchPersistentContext(this.profileDir, {
      channel: 'msedge',
      headless: this.headless,
      viewport: { width: 1280, height: 860 },
      args: [
        '--no-first-run',
        '--no-default-browser-check',
        // 尽量贴近真实用户环境，减少被判定为自动化的概率
        '--disable-blink-features=AutomationControlled',
      ],
    });
  }

  async launch() {
    // N-25：并发 launch() 共享同一个 in-flight Promise，避免同时拉起多个 Playwright 浏览器进程
    if (this._launchPromise) return this._launchPromise;
    if (this.ctx) return this;
    const p = (async () => {
      const ctx = await this._openContext();
      this.ctx = ctx;
      try {
        ctx.setDefaultTimeout(45000);
        this.page = ctx.pages()[0] ?? (await ctx.newPage());
        await this.page.goto('https://www.bilibili.com/', { waitUntil: 'domcontentloaded', timeout: 45000 });
        await this.inject();
        log('已启动数据通道');
        return this;
      } catch (e) {
        try {
          await ctx.close();
        } catch {}
        if (this.ctx === ctx) {
          this.ctx = null;
          this.page = null;
        }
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

  /**
   * 注入命令层；页面被导航/刷新后需要重新注入。
   *
   * 注意这里是**主世界**，和 Electron 通道不同：Playwright 的 page.evaluate 只能跑在
   * 主世界，要做隔离得走 CDP 的 Runtime.evaluate + 独立 executionContextId，
   * 页面导航后 context 会失效、要自己重建。代价和风险都不小，暂时保持现状。
   *
   * 也就是说：`start:node` 这条通道里，页面脚本理论上能 hook window.__bfCall
   * 截获 nonce。桌面版（Electron 通道）已经隔离，不受这条影响。
   */
  async inject() {
    this._bundle ??= buildBundle({ srcDir: SRC_DIR, appDir: APP_DIR });
    // 与 Electron 通道同一份契约：替换占位符、保存凭据；没占位符就 fail-fast
    const prepared = prepareBundle(this._bundle);
    this.nonce = prepared.nonce;
    await this.page.evaluate((code) => {
      // eslint-disable-next-line no-eval
      (0, eval)(code);
    }, prepared.code);
    const ok = await this.page.evaluate(() => !!window.__bfReady);
    if (!ok) throw new Error('注入失败：页面未挂载命令层');
    return this;
  }

  async ensurePage() {
    if (this._launchPromise) await this._launchPromise;
    if (!this.ctx) await this.launch();
    if (this.page.isClosed()) {
      this.page = await this.ctx.newPage();
      await this.page.goto('https://www.bilibili.com/', { waitUntil: 'domcontentloaded' });
    }
    // 页面被导航到非 B 站时不能注入命令层 —— 窗口还带着登录态（与 Electron 通道一致）
    const url = this.page.url();
    if (!isBiliHost(url)) {
      log(`通道页不在 B 站，重置：${url || '(空)'}`);
      await this.page.goto('https://www.bilibili.com/', { waitUntil: 'domcontentloaded' });
      await this.inject();
      return this.page;
    }
    const ready = await this.page.evaluate(() => !!window.__bfReady).catch(() => false);
    if (!ready) await this.inject();
    return this.page;
  }

  /** 与插件版 helper 完全一致的调用契约：返回 data 或抛 {code,message} */
  async call(cmd, args = {}, { retry = 1 } = {}) {
    const { canReplay } = await loadRetryPolicy(SRC_DIR);
    let lastErr;
    for (let i = 0; i <= retry; i++) {
      try {
        await this.ensurePage();
        const res = await this.page.evaluate(([c, a, n]) => window.__bfCall(c, a, n), [cmd, args, this.nonce]);
        if (!res) throw Object.assign(new Error('页面无响应'), { code: -993 });
        if (!res.ok) {
          const err = new Error(res.error?.message || '请求失败');
          err.code = res.error?.code;
          throw err;
        }
        return res.data;
      } catch (e) {
        lastErr = e;
        // 未登录 / 参数错误不重试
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

  /** 页面级重建：关掉旧页开新页，比 reload 更能摆脱卡死状态 */
  async hardReset() {
    try {
      if (this.page && !this.page.isClosed()) await this.page.close();
    } catch {}
    try {
      this.page = await this.ctx.newPage();
      await this.page.goto('https://www.bilibili.com/', { waitUntil: 'domcontentloaded', timeout: 45000 });
      await this.inject();
    } catch (e) {
      log('重建页面失败', e.message);
    }
  }

  /** 打开有头窗口让用户登录（首次使用） */
  static async loginWindow(profileDir) {
    const { chromium } = await playwright();
    const ctx = await chromium.launchPersistentContext(profileDir, {
      channel: 'msedge',
      headless: false,
      viewport: { width: 1280, height: 860 },
      args: ['--no-first-run', '--no-default-browser-check'],
    });
    const page = ctx.pages()[0] ?? (await ctx.newPage());
    await page.goto('https://passport.bilibili.com/login', { waitUntil: 'domcontentloaded' });
    return { ctx, page };
  }

  async login() {
    await this.close();
    const { ctx, page } = await Channel.loginWindow(this.profileDir);
    const started = Date.now();
    let ok = false;
    while (Date.now() - started < 10 * 60 * 1000) {
      await new Promise((r) => setTimeout(r, 1000));
      const logged = await page.evaluate(() => /DedeUserID=\d+/.test(document.cookie)).catch(() => false);
      if (logged) { ok = true; break; }
      if (page.isClosed()) break;
    }
    await new Promise((r) => setTimeout(r, 1200));
    await ctx.close().catch(() => {});
    return { loggedIn: ok };
  }

  async close() {
    try {
      await this.ctx?.close();
    } catch {}
    this.ctx = null;
    this.page = null;
  }
}
