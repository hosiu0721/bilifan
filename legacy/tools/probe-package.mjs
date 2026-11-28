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
// 运行期 readFileSync 读取的文件（src/bili-api.js、src/fetch-up.js、inpage.js）
// 与动态加载的 retry-policy.js 不在静态模块图里，必须真跑一次 buildBundle/prepareBundle（N-15）
const contractUrl = pathToFileURL(join(asar, 'inject-contract.js')).href;
const pathsUrl = pathToFileURL(join(asar, 'paths.js')).href;

const script = `
process.env.BF_PORT = '0';
process.env.BF_DATA = ${JSON.stringify(dataDir)};

const { existsSync, statSync } = require('node:fs');
const { join } = require('node:path');
const asar = ${JSON.stringify(asar)};

// 这些文件依赖 Electron 运行时（app / BrowserWindow），import 会直接崩，
// 验「确实进了包且非空」—— 打包漏文件或空文件同样是启动即死（N-15A）
const required = [
  'electron/main.js',
  'electron/smoke-runner.js',
  'electron/preload.cjs',
  'icons/icon32.png',
  'store-io.js',
  'server-helpers.js',
  'server-routes-crawl.js',
  'server-routes-classify.js',
  'ui/app.html',
  'ui/app.js',
  'ui/ui-core.js',
  'ui/ui-classify.js',
  'ui/ui-results.js',
  'ui/ui-data.js',
  'ui/ui-writeback.js',
  'ui/workbench.css',
];
const missing = required.filter((f) => {
  const p = join(asar, f);
  return !existsSync(p) || statSync(p).size === 0;
});
if (missing.length) {
  console.error('PROBE_FAIL 打包漏文件或空文件', missing.join(', '));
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
    const { SRC_DIR, APP_DIR, ICONS_DIR } = await import(${JSON.stringify(pathsUrl)});
    if (!existsSync(join(ICONS_DIR, 'icon32.png'))) {
      throw new Error('ICONS_DIR 找不到 icon32.png');
    }
    const { buildBundle, prepareBundle, loadRetryPolicy } = await import(${JSON.stringify(contractUrl)});
    const bundle = buildBundle({ srcDir: SRC_DIR, appDir: APP_DIR });
    const prepared = prepareBundle(bundle);
    if (!prepared.code || prepared.code.includes('__BF_NONCE__') || !prepared.nonce) {
      throw new Error('prepareBundle 输出异常');
    }
    const { canReplay } = await loadRetryPolicy(SRC_DIR);
    if (typeof canReplay !== 'function' || canReplay('setGroup', -401) !== false) {
      throw new Error('loadRetryPolicy 返回异常');
    }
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

if (r.status === 0 && out.includes('PROBE_OK')) {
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
