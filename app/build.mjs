// 构建可分发桌面程序：把 app/ 与共享 src/ 组装进一个包，再交给 electron-packager
import { packager } from '@electron/packager';
import { readFileSync, writeFileSync, mkdirSync, cpSync, rmSync, renameSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const APP = dirname(fileURLToPath(import.meta.url));
const ROOT = join(APP, '..');
const pkg = JSON.parse(readFileSync(join(APP, 'package.json'), 'utf8'));
const BUILD = join(ROOT, 'build');
// 输出到带时间戳的目录：程序运行时 exe 被占用，固定目录会让构建直接失败
const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 12);
const DIST = process.env.BF_OUT || join(ROOT, 'releases', `${pkg.version}-${stamp}`);

const APP_FILES = [
  'server.js',
  'crawler.js',
  'store.js',
  'channel.js',
  'channel-electron.js',
  'inpage.js',
  'login.js',
  'paths.js',
  'account-lock.js',
  'inject-contract.js',
  'ui',
  'electron',
];


const electronVersion = JSON.parse(readFileSync(join(APP, 'node_modules/electron/package.json'), 'utf8')).version;

console.log(`[build] Electron ${electronVersion} · v${pkg.version}`);

/* 0. 顺手回收 releases/ 下历史上遗留且已解锁的本项目 *.FAILED 目录，避免只增不减（N-14 残留④ / N-22）
 *    固定只扫 ROOT/releases 且按 <semver>-<12位时间戳>*.FAILED 精确匹配，绝不扫任意 dirname(BF_OUT)。 */
const RELEASE_FAILED_RE = /^\d+\.\d+\.\d+-\d{12}(?:-\d+)?\.FAILED$/;
function pruneFailedReleases(releasesDir = join(ROOT, 'releases')) {
  if (!existsSync(releasesDir)) return 0;
  let removed = 0;
  try {
    for (const e of readdirSync(releasesDir, { withFileTypes: true })) {
      if (!e.isDirectory() || !RELEASE_FAILED_RE.test(e.name)) continue;
      try {
        rmSync(join(releasesDir, e.name), { recursive: true, force: true });
        removed += 1;
      } catch {}
    }
  } catch {}
  return removed;
}
pruneFailedReleases();

/* 1. 清空并组装 */
rmSync(BUILD, { recursive: true, force: true });
mkdirSync(BUILD, { recursive: true });

for (const f of APP_FILES) {
  const from = join(APP, f);
  if (!existsSync(from)) throw new Error(`缺少文件：${f}`);
  cpSync(from, join(BUILD, f), { recursive: true });
}

// 共享引擎：打包后与 app 文件同级
cpSync(join(ROOT, 'src'), join(BUILD, 'src'), { recursive: true });

// 包内 package.json：只要最小信息，不要 devDependencies
writeFileSync(
  join(BUILD, 'package.json'),
  JSON.stringify(
    {
      name: 'bilifan-app',
      productName: pkg.productName,
      version: pkg.version,
      description: pkg.description,
      type: 'module',
      main: 'electron/main.js',
    },
    null,
    2
  )
);

const files = [
  'server.js',
  'crawler.js',
  'store.js',
  'channel.js',
  'channel-electron.js',
  'inpage.js',
  'login.js',
  'paths.js',
  'account-lock.js',
  'inject-contract.js',
  'package.json',
  'ui/**',
  'electron/**',
  'src/**',
];
console.log(`[build] 已组装 ${files.length} 类文件 → build/`);

/* 2. 打包 */
try {
  rmSync(DIST, { recursive: true, force: true });
} catch (e) {
  console.error('');
  console.error('[build] 无法清空 dist —— 程序很可能正在运行，exe 被占用。');
  console.error('[build] 请先关掉「B站关注整理器」窗口再重新构建。');
  process.exit(1);
}
let out;
try {
  out = await packager({
  dir: BUILD,
  out: DIST,
  name: 'BiliFollowing',
  executableName: 'BiliFollowing',
  appVersion: pkg.version,
  platform: 'win32',
  arch: 'x64',
  asar: true,
  overwrite: true,
  prune: true,
  ignore: [/^\/data/, /^\/\.git/],
  win32metadata: {
    CompanyName: 'local',
    FileDescription: pkg.description || 'B站关注整理器',
    ProductName: pkg.productName || 'B站关注整理器',
    InternalName: 'BiliFollowing',
    OriginalFilename: 'BiliFollowing.exe',
  },
  electronVersion,
  });
} catch (e) {
  console.error('[build] 打包失败：' + e.message);
  console.error('[build] 如果是 EBUSY/EPERM，请先关闭正在运行的程序。');
  // 半成品目录会让 启动.bat 选中它（N-14 残留②）
  discardDist(`打包异常：${e.message}`);
  process.exit(1);
}

console.log(`[build] 输出：${out.join(', ')}`);

/**
 * 丢弃半成品：先改名成 .FAILED（启动.bat 会跳过），再尝试删除。
 * 注：Windows 下仅在 image lock（如探针子进程刚退出）场景下 rename 比 rm 可靠；
 * 若被独占文件句柄锁住两者都可能失败，此时打印明确提示请手工删除（N-14 残留①）。
 * 同分钟重复失败时追加毫秒时间戳避开目标已存在的 EPERM，后缀仍保持 .FAILED（N-14 残留④）。
 */
function discardDist(reason) {
  if (!existsSync(DIST)) return;
  let failed = `${DIST}.FAILED`;
  if (existsSync(failed)) failed = `${DIST}-${Date.now()}.FAILED`;
  try {
    renameSync(DIST, failed);
    try {
      rmSync(failed, { recursive: true, force: true });
      console.error(`[build] ${reason}，已删除：${DIST}`);
    } catch {
      console.error(`[build] ${reason}，已改名为 ${failed}（下次构建会自动尝试清理，也可手动删除）`);
    }
  } catch (e) {
    console.error(`[build] ${reason}，且无法清理 ${DIST}（${e.message}），请手动删除`);
  }
}

// 探针：用真实 exe 的 Node 模式 import asar 里的 server.js + channel-electron.js。
// 只验模块图（N-13 这类路径解析错会在这里立刻暴露），不开窗口、不依赖环境变量。
// channel-electron.js 要单独 import：server.js 只在 createChannel() 里动态引入它（N-16）。
const target = join(DIST, 'BiliFollowing-win32-x64');
console.log('[build] 探针检查模块图…');
const probe = spawnSync(process.execPath, [join(ROOT, 'tools', 'probe-package.mjs'), target], {
  stdio: 'inherit',
});
if (probe.status !== 0) {
  discardDist('探针失败：这个包启动会崩，不要发出去');
  process.exit(1);
}
