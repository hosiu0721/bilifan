// 通道探针：验证命令层真的被关在隔离世界里
//
// 用法：cd app && env -u ELECTRON_RUN_AS_NODE ./node_modules/.bin/electron ../tools/probe-channel.mjs
//       加 --net 才会真的去 B 站拉分组（需要登录态，会走网络）
//
// 默认用 about:blank：这里要验的是「主世界看不见 __bfCall」，与网络、登录态无关。
import { createRequire } from 'node:module';
import { join } from 'node:path';

const require = createRequire(import.meta.url);
const { app } = require('electron');

const NET = process.argv.includes('--net');

// 与 main.js 一致：分区数据在 %APPDATA%\BiliFollowing 下，否则读不到登录态
try {
  app.setPath('userData', process.env.BF_USER_DATA || join(app.getPath('appData'), 'BiliFollowing'));
} catch {}

app.whenReady().then(async () => {
  try {
    const { ElectronChannel, WORLD_ID } = await import('../app/channel-electron.js');
    const ch = new ElectronChannel({ show: false });

    // 直接用生产的窗口配置（partition / sandbox / contextIsolation 都在 _newWindow 里）——
    // 自己 new BrowserWindow 会测成另一套环境（N-16）
    ch.win = ch._newWindow({ show: false });
    await ch.win.loadURL(NET ? 'https://www.bilibili.com/' : 'about:blank');
    await ch.inject();

    const wc = ch.win.webContents;
    const inWorld = await wc.executeJavaScriptInIsolatedWorld(WORLD_ID, [{ code: 'typeof window.__bfCall' }], true);
    const inMain = await wc.executeJavaScript('typeof window.__bfCall');
    const ready = await wc.executeJavaScriptInIsolatedWorld(WORLD_ID, [{ code: 'window.__bfReady === true' }], true);

    console.log(`PROBE_WORLD=${inWorld} MAIN=${inMain} READY=${ready}`);

    if (NET) {
      const groups = await ch.call('groups', {});
      console.log('PROBE_GROUPS', JSON.stringify(groups).slice(0, 160));
    }

    // 判据只有三条：隔离世界有、主世界没有、ready 挂上了
    const pass = inWorld === 'function' && inMain === 'undefined' && ready === true;
    console.log(pass ? 'PROBE_OK' : 'PROBE_BAD');
    app.exit(pass ? 0 : 1);
  } catch (e) {
    console.error('PROBE_FAIL', e?.code ?? '', e?.message ?? String(e));
    app.exit(1);
  }
});
