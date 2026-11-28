// npm run probe:channel 的包装
//
// 本机全局设了 ELECTRON_RUN_AS_NODE=1，直接跑 electron 会被当成 node，
// 报 `bad option: --smoke` 并立刻退出（exit 9），日志一行不写（N-18①）。
// 这里清掉再起，并用 dist 里的真实 exe —— 不经过 .bin 的 shim，省掉 shell 转义问题（N-18②）。
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const exe = join(ROOT, 'app', 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

const r = spawnSync(exe, [join(ROOT, 'tools', 'probe-channel.mjs'), ...process.argv.slice(2)], {
  cwd: join(ROOT, 'app'),
  env,
  stdio: 'inherit',
});

process.exit(r.status ?? 1);
