/**
 * paths.js — 路径解析
 *
 * 开发时：app/*.js 在 app/ 下，共享模块在 ../src
 * 打包后：app 文件被摊平到包根，src/ 复制进包内
 * 用「先看包里有没有」的方式兼容两种布局，避免到处写 if (app.isPackaged)。
 */

import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

export const APP_DIR = dirname(fileURLToPath(import.meta.url));
export const SRC_DIR = existsSync(join(APP_DIR, 'src')) ? join(APP_DIR, 'src') : join(APP_DIR, '..', 'src');
export const ICONS_DIR = existsSync(join(APP_DIR, 'icons')) ? join(APP_DIR, 'icons') : join(APP_DIR, '..', 'icons');
export const REPO_ROOT = dirname(SRC_DIR);
