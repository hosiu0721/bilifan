#!/usr/bin/env node
/**
 * check-file-size.mjs — Git pre-commit 文件体积护栏
 *
 * 拦截超过 5,000 token（按 字节数 ÷ 4 估算，约 20 KB）的暂存文件，
 * 避免单个文件无限膨胀导致每次阅读与修改成本过高。
 */

import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { extname, basename } from 'node:path';

const MAX_TOKENS = 5000;
const MAX_BYTES = MAX_TOKENS * 4; // 20,000 B（≈ 20 KB）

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

function shouldSkip(filePath) {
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

function getStagedBytes(filePath) {
  try {
    const out = execFileSync('git', ['cat-file', '-s', `:${filePath}`], { encoding: 'utf8' }).trim();
    const n = Number(out);
    if (Number.isFinite(n)) return n;
  } catch {}
  return statSync(filePath).size;
}

const staged = getStagedFiles();
const oversized = [];

for (const file of staged) {
  if (shouldSkip(file)) continue;
  const bytes = getStagedBytes(file);
  const tokens = Math.ceil(bytes / 4);
  if (tokens > MAX_TOKENS) {
    oversized.push({ file, bytes, tokens });
  }
}

if (oversized.length > 0) {
  console.error(`\n❌ 提交被文件大小钩子拦截（上限 ${MAX_TOKENS} token / ${(MAX_BYTES / 1000).toFixed(0)} KB）：\n`);
  for (const item of oversized) {
    const kb = (item.bytes / 1024).toFixed(1);
    console.error(`   - ${item.file}：${item.bytes} B（${kb} KB，约 ${item.tokens} token）`);
  }
  console.error('\n请按功能职责拆成几个更小的文件后再提交。\n');
  process.exit(1);
}
