/**
 * retry-policy.js — 哪些请求可以重试/重放
 *
 * 单独抽出来的原因：写命令重放的代价和读请求完全不同。
 * 读请求重发最多多花一次流量；写请求重发可能直接在用户账号上产生副作用：
 *   - createGroup 重放 → B 站允许同名分组 → 多出一个孤儿空组
 *   - setGroup 重放 → 把已经移好的 UP 再移一遍（叠加并发时会移错）
 *
 * 而这些「失败」里有一大类是**假失败**：请求其实已经在 B 站执行成功，
 * 只是响应在路上丢了（超时）或被风控拦了（-352/-412/-799）。
 * 这种情况重发 = 保证产生第二次副作用。
 */

/** 会改账号的写命令：任何情况下都不重放 */
export const WRITE_COMMANDS = new Set(['createGroup', 'setGroup']);

/** 风控类错误码（统一事实源，P1-12）：-352 校验 / -412 IP 限流 / -799 请求过频 */
export const RISK_CODES = new Set([-352, -412, -799]);

export function isRiskCode(code) {
  return RISK_CODES.has(Number(code));
}

/**
 * 重试也没用、还会加压的错误码。
 * -101 未登录 / -111 CSRF / -400 参数 / -404 无此方法 / -992 通道关闭
 * -352/-412/-799 风控 —— 重建页面只会更糟
 * -995 请求超时/过于频繁
 */
export const NO_RETRY_CODES = new Set([-101, -111, -400, -404, -992, ...RISK_CODES, -995]);

/**
 * 这个命令在失败后能不能重放一次。
 * @param {string} cmd
 * @param {number} code
 */
export function canReplay(cmd, code) {
  if (WRITE_COMMANDS.has(cmd)) return false;
  if (NO_RETRY_CODES.has(Number(code))) return false;
  return true;
}
