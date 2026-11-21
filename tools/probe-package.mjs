// 打包后探针：验证 asar 里的模块图能被真实 Electron 运行时加载，并真的起一次服务
//
// 为什么需要它：`--smoke` 要开窗口、要 `env -u ELECTRON_RUN_AS_NODE`，
// 自动化里很容易变成「读了旧日志就以为成功」。这个探针只看进程退出码。
//
// 用法：node tools/probe-package.mjs releases/0.6.19-xxx/BiliFollowing-win32-x64
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = resolve(process.argv[2] ?? '');
const exe = join(dir, 'BiliFollowing.exe');
const asar = join(dir, 'resources', 'app.asar');

if (!existsSync(exe) || !existsSync(asar)) {
  console.error(`探针：${dir} 下找不到 BiliFollowing.exe 或 resources/app.asar`);
  process.exit(2);
}

const dataDir = mkdtempSync(join(tmpdir(), 'bf-probe-'));
// 探针是短命进程，退出时把临时数据目录清掉，别在 %TEMP% 里积一堆空目录（N-15）
process.on('exit', () => {
  try {
    rmSync(dataDir, { recursive: true, force: true });
  } catch {}
});

const serverUrl = pathToFileURL(join(asar, 'server.js')).href;
// server.js 只在 createChannel() 里动态 import channel-electron.js，这里单独引一次，
// 把它的模块图也纳进探针（N-16）
const channelUrl = pathToFileURL(join(asar, 'channel-electron.js')).href;

const script = `
process.env.BF_PORT = '0';
process.env.BF_DATA = ${JSON.stringify(dataDir)};

const { existsSync } = require('node:fs');
const { join } = require('node:path');
const asar = ${JSON.stringify(asar)};

// 这些文件依赖 Electron 运行时（app / BrowserWindow），import 会直接崩，
// 只能验「确实进了包」—— 但打包漏文件同样是启动即死（N-15A）
const required = ['electron/main.js', 'electron/preload.cjs', 'ui/app.html', 'ui/app.js', 'ui/workbench.css'];
const missing = required.filter((f) => !existsSync(join(asar, f)));
if (missing.length) {
  console.error('PROBE_FAIL 打包漏文件', missing.join(', '));
  process.exit(1);
}

// 不设 BF_NO_LISTEN：要真的 listen（BF_PORT=0 由系统分配），
// ready resolve 出真实端口才算初始化跑通（N-15B）
import(${JSON.stringify(serverUrl)})
  .then(async (m) => {
    const port = await m.ready;
    if (!port) throw new Error('ready 没有 resolve 出端口');
    await m.shutdown?.();
    await import(${JSON.stringify(channelUrl)});
    console.log('PROBE_OK', port);
  })
  .catch((e) => {
    console.error('PROBE_FAIL', e.code || '', e.message);
    process.exitCode = 1;
  })
  .finally(() => setTimeout(() => process.exit(process.exitCode || 0), 300));
`;

const r = spawnSync(exe, ['-e', script], {
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  encoding: 'utf8',
  timeout: 60000,
});

const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;

if (out.includes('PROBE_OK')) {
  console.log('✅ 模块图完整，服务真的起来了（store / crawler 初始化通过）');
  process.exit(0);
}

console.error('❌ 打包产物启动会失败：');
const lines = out
  .split('\n')
  .map((l) => l.trim())
  .filter((l) => l && /PROBE_FAIL|ERR_|Cannot find|not found/.test(l))
  .slice(0, 8);
console.error(lines.length ? lines.join('\n') : out.slice(0, 600));
if (r.error) console.error(String(r.error.message));
process.exit(1);
