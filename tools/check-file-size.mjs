#!/usr/bin/env node
/**
 * check-file-size.mjs — Git pre-commit 文件体积护栏
 *
 * 拦截超过 5,000 token（按 字节数 ÷ 4 估算，约 20 KB）的暂存文件，
 * 避免单个文件无限膨胀导致每次阅读与修改成本过高。
 */

import { execFileSync } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { basename, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_TOKENS = 5000;
export const MAX_BYTES = MAX_TOKENS * 4; // 20,000 B（≈ 20 KB）

const SKIP_BASENAMES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'Cargo.lock',
  'CHANGELOG.md',
]);

const SKIP_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.icns', '.svg',
  '.woff', '.woff2', '.ttf', '.eot',
  '.pdf', '.docx', '.zip', '.tar', '.gz', '.7z',
  '.exe', '.dll', '.asar', '.jar', '.apk', '.aab',
]);

const SKIP_PATTERNS = [
  /^(?:dist|build|releases|node_modules|legacy)\//,
  /(?:^|\/)node_modules\//,
  /^(?:packages|apps)\/[^/]+\/(?:dist|\.output|\.wxt)\//,
  /^apps\/client\/src-tauri\/(?:target|gen)\//,
  /^docs\/代码审查报告-.*\.md$/,
];

export function shouldSkipFile(filePath) {
  const norm = filePath.replace(/\\/g, '/');
  if (SKIP_BASENAMES.has(basename(norm))) return true;
  if (SKIP_EXTS.has(extname(norm).toLowerCase())) return true;
  return SKIP_PATTERNS.some((re) => re.test(norm));
}

function getStagedFiles() {
  const buf = execFileSync(
    'git',
    ['diff', '--cached', '--name-only', '--diff-filter=ACM', '-z'],
    { maxBuffer: 16 * 1024 * 1024 }
  );
  return buf.toString('utf8').split('\0').filter(Boolean);
}

function getFileBytes(filePath, { rootDir = process.cwd(), staged = false } = {}) {
  if (staged) {
    try {
      const out = execFileSync('git', ['cat-file', '-s', `:${filePath}`], {
        cwd: rootDir,
        encoding: 'utf8',
      }).trim();
      const n = Number(out);
      if (Number.isFinite(n)) return n;
    } catch {}
  }
  const full = join(rootDir, filePath);
  return existsSync(full) ? statSync(full).size : 0;
}

export function findOversizedFiles(files, { rootDir = process.cwd(), staged = false } = {}) {
  const oversized = [];
  for (const file of files) {
    const norm = file.replace(/\\/g, '/');
    if (shouldSkipFile(norm)) continue;
    const bytes = getFileBytes(norm, { rootDir, staged });
    const tokens = Math.ceil(bytes / 4);
    if (tokens > MAX_TOKENS) {
      oversized.push({ file: norm, bytes, tokens });
    }
  }
  return oversized;
}

function installHookSilently(cwd = process.cwd()) {
  try {
    if (!existsSync(join(cwd, '.git'))) return;
    execFileSync('git', ['config', 'core.hooksPath', '.githooks'], {
      cwd,
      stdio: 'ignore',
    });
  } catch {
    // 非 Git 仓库或未安装 git 时静默跳过，避免中断包管理器 prepare
  }
}

const isCliEntry = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCliEntry) {
  if (process.argv.includes('--install-hook')) {
    installHookSilently();
    process.exit(0);
  }
  const staged = getStagedFiles();
  const oversized = findOversizedFiles(staged, { staged: true });
  if (oversized.length > 0) {
    console.error(`\n❌ 提交被文件大小钩子拦截（上限 ${MAX_TOKENS} token / ${(MAX_BYTES / 1000).toFixed(0)} KB）：\n`);
    for (const item of oversized) {
      const kb = (item.bytes / 1024).toFixed(1);
      console.error(`   - ${item.file}：${item.bytes} B（${kb} KB，约 ${item.tokens} token）`);
    }
    console.error('\n请按功能职责拆成几个更小的文件后再提交。\n');
    process.exit(1);
  }
}
