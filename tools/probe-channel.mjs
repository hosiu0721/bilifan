// 通道探针：验证隔离世界注入是否真的把命令层关在了 world 里
//
// 用法：cd app && env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron ../tools/probe-channel.mjs
//
// 用 about:blank 而不是 B 站首页：这里要验的是「命令层在主世界看不见」，
// 跟网络、登录态都无关。真实请求的连通性另外用 --mode=net 验。
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { app, BrowserWindow } = require('electron');

const WORLD_ID = 999;
const NET = process.argv.includes('--net');

// 与 main.js 一致：分区数据在 %APPDATA%\BiliFollowing 下，否则读不到登录态
try {
  app.setPath('userData', process.env.BF_USER_DATA || require('node:path').join(app.getPath('appData'), 'BiliFollowing'));
} catch {}

app.whenReady().then(async () => {
  try {
    const { ElectronChannel } = await import('../app/channel-electron.js');
    const ch = new ElectronChannel({ show: false });

    ch.win = new BrowserWindow({
      show: false,
      // 与生产一致：登录态在 persist:bilifan 这个分区里
      webPreferences: { partition: 'persist:bilifan', contextIsolation: true, backgroundThrottling: false },
    });
    await ch.win.loadURL(NET ? 'https://www.bilibili.com/' : 'about:blank');
    await ch.inject();

    const wc = ch.win.webContents;
    const inWorld = await wc.executeJavaScriptInIsolatedWorld(WORLD_ID, [{ code: 'typeof window.__bfCall' }], true);
    const inMain = await wc.executeJavaScript('typeof window.__bfCall');
    const readyWorld = await wc.executeJavaScriptInIsolatedWorld(WORLD_ID, [{ code: 'window.__bfReady === true' }], true);

    console.log(`PROBE_WORLD=${inWorld} MAIN=${inMain} READY=${readyWorld}`);

    if (NET) {
      const groups = await ch.call('groups', {});
      console.log('PROBE_GROUPS', JSON.stringify(groups).slice(0, 160));
    }

    const pass = inWorld === 'function' && inMain === 'undefined' && readyWorld === true;
    console.log(pass ? 'PROBE_OK' : 'PROBE_BAD');
    app.exit(pass ? 0 : 1);
  } catch (e) {
    console.error('PROBE_FAIL', e?.code ?? '', e?.message ?? String(e));
    app.exit(1);
  }
});
