import { createInpageDispatcher } from './inpage-runtime.js';

/**
 * inpage-entry.ts — Vite IIFE 构建入口（dist/inpage-bundle.iife.js）
 *
 * 宿主（Tauri 桌面 / Android WebView）在注入前将占位符 `__BF_NONCE__` 替换为一次性随机凭据；
 * 页面主世界脚本无法读取闭包内的 BF_NONCE，因此无法伪造写命令。
 */

declare global {
  interface Window {
    __bfCall?: (cmd: string, args?: Record<string, unknown>, nonce?: string) => Promise<unknown>;
    __bfReady?: boolean;
  }
}

const BF_NONCE = '__BF_NONCE__';
// 运行期拼出未替换哨兵，避免打包器常量折叠后被 replaceAll 一并替换（V2-3）
const UNREPLACED_NONCE = ['__BF', 'NONCE__'].join('_');
const dispatcher = createInpageDispatcher();

if (typeof window !== 'undefined') {
  window.__bfCall = async (cmd: string, args: Record<string, unknown> = {}, nonce?: string) => {
    if (!BF_NONCE || BF_NONCE === UNREPLACED_NONCE || nonce !== BF_NONCE) {
      return { ok: false, error: { code: -401, message: '调用凭据不匹配' } };
    }
    return dispatcher.dispatch(cmd, args);
  };
  window.__bfReady = true;
}
