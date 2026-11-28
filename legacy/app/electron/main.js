/**
 * main.js — Electron 主进程
 *
 * 职责很薄：把本地服务拉起来 → 开一个窗口指向它 → 退出时收尾。
 * 数据通道用的是隐藏的 BrowserWindow（见 channel-electron.js），
 * 所以整个应用只有一个进程组，不依赖外部浏览器。
 */

import { createRequire } from 'node:module';

// 用 require 拿 electron：ESM 具名导入在不同版本/运行方式下并不可靠
const require = createRequire(import.meta.url);
const electron = require('electron');
const { app, BrowserWindow, Menu, shell, dialog, Tray, nativeImage } = electron;
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ICONS_DIR } from '../paths.js';
import { runSmoke, runSmokeClassify } from './smoke-runner.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const APP_ROOT = join(__dirname, '..');

const SMOKE = process.argv.includes('--smoke');
const SMOKE_CLASSIFY = process.argv.includes('--smoke-classify');


// userData 用 ASCII 名：中文路径在批处理、命令行、日志排查时很容易踩编码坑
try {
  app.setPath('userData', process.env.BF_USER_DATA || join(app.getPath('appData'), 'BiliFollowing'));
} catch {}

// 打包后数据放 userData（不污染安装目录，也避免 Program Files 写入权限问题）
const DATA_DIR = process.env.BF_DATA || (app.isPackaged ? join(app.getPath('userData'), 'data') : join(APP_ROOT, '..', 'data'));

let mainWin = null;
let tray = null;
let serverHandle = null;
/** 已经进入退出流程：close/before-quit 看到它就放行，避免重入 */
let quitting = false;

const hasTray = () => Boolean(tray && !tray.isDestroyed());

/** 唤醒主窗口：兼容最小化与 hide() 到托盘两种隐藏状态（P0-8） */
function showMainWindow() {
  if (!mainWin || mainWin.isDestroyed()) return;
  if (mainWin.isMinimized()) mainWin.restore();
  mainWin.show();
  mainWin.focus();
}

/** 拼装后台任务状态说明：供关窗三选一与托盘退出二次确认复用（P0-8） */
function buildTaskDetail(st, { forTrayQuit = false } = {}) {
  const parts = [];
  if (st?.writebackBusy) {
    const op = st.writebackKind === 'undo' ? '撤销分组' : '写回分组';
    parts.push(`正在${op}（退出前会等待当前批次返回并落盘撤销记录，最多 3 秒）`);
  }
  if (st?.running) {
    parts.push(`正在抓取视频（${st.done ?? 0}/${st.total ?? 0}，已抓完的进度会自动保存）`);
  }
  if (st?.tidsRunning) {
    parts.push(`正在补抓分区（${st.tidsDone ?? 0}/${st.tidsTotal ?? 0}，已补完的进度会自动保存）`);
  }
  if (!parts.length) {
    return forTrayQuit
      ? '当前没有后台任务，确定要彻底退出吗？'
      : hasTray()
        ? '可最小化到系统托盘后台常驻，或彻底退出程序。'
        : '退出后需要重新打开才能继续使用。';
  }
  const head = parts.join('\n');
  return forTrayQuit
    ? `${head}\n\n现在退出会中断剩余任务，确定要彻底退出吗？`
    : hasTray()
      ? `${head}\n\n建议选择「最小化到托盘（后台继续）」，彻底退出会中断剩余任务。`
      : `${head}\n\n退出会中断剩余任务，退出前会自动保存已完成进度。`;
}

/** 托盘右键「退出程序」：空闲直退，有后台任务则二次确认（P0-8） */
function requestQuitFromTray() {
  if (quitting) return;
  const st = serverHandle?.crawlSnapshot?.();
  if (!st?.anyRunning) {
    quitForReal();
    return;
  }
  const opts = {
    type: 'warning',
    buttons: ['彻底退出', '继续后台运行'],
    defaultId: 1,
    cancelId: 1,
    title: '确认退出',
    message: '后台仍有任务正在运行，确定要中断并退出吗？',
    detail: buildTaskDetail(st, { forTrayQuit: true }),
  };
  const choice =
    mainWin && !mainWin.isDestroyed() && mainWin.isVisible()
      ? dialog.showMessageBoxSync(mainWin, opts)
      : dialog.showMessageBoxSync(opts);
  if (choice === 0) quitForReal();
}

/** 创建系统托盘：图标缺失或系统异常时自动降级为 tray=null，防止出现无法唤醒的幽灵进程（P0-8） */
function ensureTray() {
  if (SMOKE || SMOKE_CLASSIFY || hasTray()) return tray;
  try {
    const iconPath = join(ICONS_DIR, 'icon32.png');
    const img = nativeImage.createFromPath(iconPath);
    if (img.isEmpty()) {
      console.warn(`[tray] 图标加载为空，降级为无托盘退出模式：${iconPath}`);
      tray = null;
      return null;
    }
    tray = new Tray(img);
    tray.setToolTip('B站关注整理器');
    tray.on('click', showMainWindow);
    tray.on('double-click', showMainWindow);
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: '显示主窗口', click: showMainWindow },
        { type: 'separator' },
        { label: '退出程序', click: requestQuitFromTray },
      ])
    );
    return tray;
  } catch (e) {
    console.warn('[tray] 创建托盘失败，降级为无托盘退出模式：', e?.message || String(e));
    tray = null;
    return null;
  }
}

/**
 * 真正的退出：先禁用并隐藏主窗（消除 3 秒收尾期误触），再停抓取/补分区、等写回落盘、关通道、毁托盘、强退。
 * 用 app.exit 而不是 app.quit —— quit 会再触发一遍 before-quit，
 * 而异步收尾在这条链路上没法保证执行完。
 */
async function quitForReal() {
  if (quitting) return;
  quitting = true;
  try {
    mainWin?.setEnabled(false);
    mainWin?.hide();
  } catch {}
  try {
    await serverHandle?.shutdown?.();
  } catch {}
  try {
    tray?.destroy();
    tray = null;
  } catch {}
  app.exit(0);
}

/** 日志同时写文件：GUI 程序用户看不到控制台，排障只能靠这个 */
function setupLogging() {
  const dir = join(app.getPath('userData'), 'logs');
  const file = join(dir, 'app.log');
  try {
    const fs = require('node:fs');
    fs.mkdirSync(dir, { recursive: true });
    try {
      if (fs.statSync(file).size > 5 * 1024 * 1024) fs.renameSync(file, file + '.1');
    } catch {}

    const write = (level, args) => {
      const line = `[${new Date().toISOString()}] [${level}] ${args
        .map((a) => (a instanceof Error ? a.stack || a.message : typeof a === 'object' ? JSON.stringify(a) : String(a)))
        .join(' ')}`;
      try {
        fs.appendFileSync(file, line + '\n');
      } catch {}
    };
    for (const level of ['log', 'info', 'warn', 'error']) {
      const orig = console[level].bind(console);
      console[level] = (...args) => {
        orig(...args);
        write(level, args);
      };
    }
    process.on('uncaughtException', (e) => {
      // 崩溃前同步冲刷 800ms 防抖窗口内尚未落盘的进度与分片（P1-25）
      serverHandle?.emergencyFlush?.();
      console.error('未捕获异常', e);
    });
    process.on('unhandledRejection', (e) => {
      serverHandle?.emergencyFlush?.();
      console.error('未处理的 Promise 拒绝', e);
    });
    console.log('日志文件：' + file);
    return file;
  } catch (e) {
    console.error('日志初始化失败', e);
    return '';
  }
}

/** 服务与 IPC 只初始化一次：macOS activate 重建窗口时绝不能二次调用 ipcMain.handle（P1-24） */
let serverInitPromise = null;
let ipcRegistered = false;

async function ensureServerAndIpc() {
  if (!serverInitPromise) {
    serverInitPromise = (async () => {
      // 桌面版走 IPC，不开 HTTP 端口：避免被系统代理/防火墙拦掉，也少一个监听面
      process.env.BF_NO_LISTEN = '1';
      process.env.BF_DATA = DATA_DIR;

      const mod = await import('../server.js');
      serverHandle = mod;
      // ready 现在会 reject（端口被占用等）。再叠一道超时兜底：
      // 之前它只 resolve 不 reject，一旦不 resolve 这里就永久挂起，
      // 窗口永远建不出来，用户看到的就是「双击没反应」
      let bootTimer;
      try {
        await Promise.race([
          mod.ready,
          new Promise((_, reject) => {
            bootTimer = setTimeout(() => reject(new Error('服务启动超时（15 秒）')), 15000);
          }),
        ]);
      } finally {
        clearTimeout(bootTimer);
      }

      if (!ipcRegistered) {
        ipcRegistered = true;
        registerIpcHandlers(mod);
      }
      return mod;
    })().catch((e) => {
      serverInitPromise = null;
      throw e;
    });
  }
  return serverInitPromise;
}

function registerIpcHandlers(mod) {
  const { ipcMain } = electron;
  // P2-14：校验 IPC 调用只能来自主工作台窗口，禁止隐藏数据通道窗口越权调用
  const assertMainSender = (e) => {
    if (!mainWin || mainWin.isDestroyed() || e.sender !== mainWin.webContents) {
      throw Object.assign(new Error('非法调用来源'), { code: -403 });
    }
  };
  ipcMain.handle('api', async (e, path, body, method) => {
    const t0 = Date.now();
    try {
      assertMainSender(e);
      const data = await mod.handleApi(path, body ?? {}, method ?? null);
      const ms = Date.now() - t0;
      if (ms > 500) console.log(`[api] ${path} ${ms}ms`);
      return { ok: true, data };
    } catch (err) {
      console.error(`[api] ${path} 失败 ${Date.now() - t0}ms：${err.message}`);
      return { ok: false, error: { code: err.code ?? -1, message: err.message } };
    }
  });

  const fs = require('node:fs/promises');

  // 导出走原生保存对话框：数据不经过渲染进程，20MB 也不卡
  ipcMain.handle('export-data', async (e) => {
    try {
      assertMainSender(e);
      const bundle = await mod.handleApi('/api/export', {}, 'POST');
      const text = JSON.stringify(bundle);
      const filename = `bilifan-data-${new Date().toISOString().slice(0, 10)}.json`;
      const { canceled, filePath } = await dialog.showSaveDialog(mainWin, {
        title: '导出抓取数据',
        defaultPath: join(app.getPath('documents'), filename),
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      if (canceled || !filePath) return { ok: false, canceled: true };
      await fs.writeFile(filePath, text, 'utf8');
      console.log('已导出数据到 ' + filePath);
      const ups = Array.isArray(bundle.ups) ? bundle.ups : [];
      return {
        ok: true,
        path: filePath,
        bytes: Buffer.byteLength(text),
        summary: {
          ups: ups.length,
          withVideos: ups.filter((u) => u.videos?.length).length,
          videos: ups.reduce((n, u) => n + (u.videos?.length ?? 0), 0),
          categories: (bundle.categories ?? []).length,
        },
      };
    } catch (e) {
      console.error('导出失败', e);
      return { ok: false, error: { message: e.message } };
    }
  });

  ipcMain.handle('import-data', async (e, mode) => {
    try {
      assertMainSender(e);
      const { canceled, filePaths } = await dialog.showOpenDialog(mainWin, {
        title: '导入抓取数据',
        properties: ['openFile'],
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      if (canceled || !filePaths?.[0]) return { ok: false, canceled: true };
      const text = await fs.readFile(filePaths[0], 'utf8');
      const r = await mod.handleApi('/api/import', { text, mode: mode || 'merge' }, 'POST');
      console.log('已导入 ' + filePaths[0]);
      return { ok: true, path: filePaths[0], ...r };
    } catch (e) {
      console.error('导入失败', e);
      return { ok: false, error: { message: e.message } };
    }
  });

  /**
   * 重启程序。
   *
   * 为什么需要它：通道卡死、改完配置、或者想看迁移后的数据，都得重开一次。
   * 以前只能让用户关窗口再双击，容易连开两个实例。
   *
   * 关键顺序：先把内存数据落盘再退。store 是 800ms 防抖写的，
   * 直接 exit 会丢掉最近几秒 —— 抓取刚完成的几个 UP 可能还没写进去。
   * 收尾走 server.js 的 shutdown()（flush + 关通道窗口），但它可能卡在关窗口上，
   * 所以给 3 秒上限：宁可少关一个窗口，也不能让重启按钮变成死按钮。
   */
  ipcMain.handle('restart', async (e) => {
    assertMainSender(e);
    console.log('[app] 收到重启请求');
    try {
      await Promise.race([
        mod.shutdown(),
        new Promise((resolve) => setTimeout(resolve, 3000)),
      ]);
    } catch (e) {
      console.error('[app] 重启前收尾失败（继续重启）', e.message);
    }
    // 留一点时间让渲染进程收到返回值，再重新拉起自己
    setTimeout(() => {
      try {
        tray?.destroy();
        tray = null;
      } catch {}
      try {
        app.relaunch({ args: process.argv.slice(1) });
        console.log('[app] 已安排重启');
      } catch (e) {
        console.error('[app] relaunch 失败', e);
      }
      app.exit(0);
    }, 250);
    return { ok: true };
  });
}

async function boot() {
  await ensureServerAndIpc();
  if (mainWin && !mainWin.isDestroyed()) {
    showMainWindow();
    return mainWin;
  }

  const win = new BrowserWindow({
    width: 1400,
    height: 920,
    minWidth: 1024,
    minHeight: 640,
    title: 'B站关注整理器',
    backgroundColor: '#f6f7f9',
    autoHideMenuBar: true,
    show: !SMOKE && !SMOKE_CLASSIFY,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
    },
  });
  // 必须在 loadFile 之前绑定 mainWin：渲染进程脚本在 did-finish-load 之前就会发首条 /api/status，
  // 晚于 loadFile 赋值会让 assertMainSender 误拒主窗口首请求
  mainWin = win;

  // 外部链接一律走系统浏览器，别在应用里开
  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  // 渲染进程的报错默认只在 DevTools 里，必须转到日志
  win.webContents.on('console-message', (_e, level, message) => {
    if (level >= 2) console.error('[render]', message);
  });
  win.webContents.on('render-process-gone', (_e, details) => {
    console.error('[render] 进程崩溃', JSON.stringify(details));
  });
  win.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.error('[render] 加载失败', code, desc, url);
  });
  win.webContents.on('preload-error', (_e, p, err) => {
    console.error('[render] preload 出错', p, err?.message);
  });

  // 关窗三选一（托盘可用时支持最小化后台常驻；托盘不可用时自动降级为二选一防幽灵进程，P0-8）
  win.on('close', (e) => {
    if (SMOKE || SMOKE_CLASSIFY || quitting) return;
    e.preventDefault();
    const st = serverHandle?.crawlSnapshot?.();
    const detail = buildTaskDetail(st);
    if (hasTray()) {
      const choice = dialog.showMessageBoxSync(win, {
        type: st?.anyRunning ? 'warning' : 'question',
        buttons: ['最小化到托盘（后台继续）', '彻底退出', '取消'],
        defaultId: 0,
        cancelId: 2,
        title: '关闭窗口',
        message: st?.anyRunning ? '后台有任务正在运行，要如何处理？' : '要最小化到系统托盘，还是彻底退出？',
        detail,
      });
      if (choice === 0) win.hide();
      else if (choice === 1) quitForReal();
    } else {
      const choice = dialog.showMessageBoxSync(win, {
        type: st?.anyRunning ? 'warning' : 'question',
        buttons: ['彻底退出', '继续使用'],
        defaultId: 1,
        cancelId: 1,
        title: '确认退出',
        message: '确定退出关注整理器吗？',
        detail,
      });
      if (choice === 0) quitForReal();
    }
  });

  win.on('closed', () => {
    mainWin = null;
    // 不在这里 quit：退出统一走 quitForReal()，
    // 否则「关窗即杀进程」会把正在抓的 UP 和防抖窗口里的进度一起丢掉（P0-8）
  });

  await win.loadFile(join(APP_ROOT, 'ui', 'app.html')).catch((e) => {
    if (mainWin === win) mainWin = null;
    console.error('LOAD_FAIL', e.message);
    throw e;
  });
  ensureTray();

  if (SMOKE_CLASSIFY) {
    await runSmokeClassify(win, { shutdown: () => serverHandle?.shutdown?.(), exit: (code) => app.exit(code) });
    return;
  }

  if (SMOKE) {
    await runSmoke(win, { shutdown: () => serverHandle?.shutdown?.(), exit: (code) => app.exit(code) });
    return;
  }

  return win;
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWin && !mainWin.isDestroyed()) {
      showMainWindow();
    }
  });

  app.whenReady().then(async () => {
    setupLogging();
    Menu.setApplicationMenu(null);
    try {
      await boot();
    } catch (e) {
      console.error('启动失败', e);
      // P2-22：面向用户的错误弹窗不暴露完整堆栈与本机路径，完整堆栈仍记入 app.log
      dialog.showErrorBox('启动失败', `${e?.message || String(e)}\n\n详细排查信息已记录到 logs/app.log。`);
      app.quit();
    }
  });

  app.on('activate', () => {
    if (mainWin && !mainWin.isDestroyed()) {
      showMainWindow();
    } else if (BrowserWindow.getAllWindows().length === 0) {
      boot().catch((e) => console.error('activate 重建窗口失败', e));
    }
  });

  // 有隐藏的通道窗口，不能只靠 window-all-closed 判断退出
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  // 任何退出路径都先走优雅关闭：停抓取 → 落盘 → 关通道 → 强退。
  // before-quit 的 handler 如果是 async，Electron 不会等它 —— 必须自己
  // preventDefault，等异步做完再 app.exit()（P0-8）
  app.on('before-quit', (e) => {
    if (quitting) return;
    e.preventDefault();
    quitForReal();
  });
}
