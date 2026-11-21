// 打包后探针：验证 asar 里的模块图能被真实 Electron 运行时加载
//
// 为什么需要它：`--smoke` 要开窗口、要 `env -u ELECTRON_RUN_AS_NODE`，
// 自动化里很容易变成「读了旧日志就以为成功」。这个探针只做一件事：
// 用 exe 的 Node 模式 import `app.asar/server.js` 并等 ready resolve ——
// 模块路径解析错（比如静态 `../src/` 跑到 asar 外）会立刻 ERR_MODULE_NOT_FOUND。
//
// 用法：node tools/probe-package.mjs releases/0.6.13-202611161201/BiliFollowing-win32-x64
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
// server.js 只在 createChannel() 里动态 import channel-electron.js，BF_NO_LISTEN=1 下
// ready 立即 resolve、走不到那条路径。这里单独 import 一次，把它的模块图也纳进探针（N-16）
const channelUrl = pathToFileURL(join(asar, 'channel-electron.js')).href;

// BF_NO_LISTEN=1：不起 HTTP，只加载模块图；ready 会立刻 resolve 0
const script = `
process.env.BF_NO_LISTEN = '1';
process.env.BF_DATA = ${JSON.stringify(dataDir)};
import(${JSON.stringify(serverUrl)})
  .then((m) => m.ready)
  .then(() => import(${JSON.stringify(channelUrl)}))
  .then(() => console.log('PROBE_OK'))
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
  console.log('✅ 打包产物模块图完整，server ready 能 resolve');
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
