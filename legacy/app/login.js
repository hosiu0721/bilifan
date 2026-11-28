/**
 * login.js — 打开有头窗口登录 B 站（只需一次）
 *
 * 登录态保存在 data/profile 里，之后 server.js 用同一个 profile 启动无头通道，
 * Cookie 直接复用，不需要再登录。
 */

import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Channel } from './channel.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.BF_DATA || join(__dirname, '..', 'data');

console.log('正在打开登录窗口…');
const { ctx, page } = await Channel.loginWindow(join(DATA_DIR, 'profile'));

let logged = false;
for (let i = 0; i < 900; i++) {
  await new Promise((r) => setTimeout(r, 1000));
  const has = await page
    .evaluate(() => /DedeUserID=\d+/.test(document.cookie))
    .catch(() => false);
  if (has) {
    logged = true;
    break;
  }
  if (i === 5) console.log('请在弹出的窗口里完成登录（支持扫码），登录后会自动关闭。');
}

if (logged) {
  const who = await page.evaluate(() => {
    const m = document.cookie.match(/DedeUserID=(\d+)/);
    return m ? m[1] : '';
  });
  console.log(`\n✅ 登录成功，UID ${who}`);
  console.log('登录态已保存到 data/profile，之后启动服务无需再登录。');
  await new Promise((r) => setTimeout(r, 1200));
} else {
  console.log('\n⚠ 超时未检测到登录，可以重新运行本脚本。');
}

await ctx.close();
