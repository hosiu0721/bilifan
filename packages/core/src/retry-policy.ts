/**
 * retry-policy.ts — 哪些请求可以重试/重放（全局单一出处）
 *
 * 铁律：写命令（createGroup / setGroup / followUser）存在网络假失败（已落库但丢响应），
 * 任何层、任何错误码下都绝不自动重放。
 */

/** 会改账号的写命令：任何情况下都不重放 */
export const WRITE_COMMANDS: ReadonlySet<string> = new Set(['createGroup', 'setGroup', 'followUser']);

/** 显式一次性调用：让「写命令绝不重放」成为结构保证 */
export const callOnce = <T>(fn: () => Promise<T>): Promise<T> => fn();

/** 风控类错误码：-352 校验 / -412 IP 限流 / -799 请求过频 */
const RISK_CODES: ReadonlySet<number> = new Set([-352, -412, -799]);

export function isRiskCode(code: unknown): boolean {
  return RISK_CODES.has(Number(code));
}

/**
 * 重试也没用、还会加压的错误码。
 * -101 未登录 / -111 CSRF / -400 参数 / -404 无此方法 / -992 通道关闭
 * -352/-412/-799 风控 / -995 请求超时
 */
export const NO_RETRY_CODES: ReadonlySet<number> = new Set([
  -101,
  -111,
  -400,
  -404,
  -992,
  ...RISK_CODES,
  -995,
]);

/** 判断某个命令在失败后是否允许重放一次 */
export function canReplay(cmd: string, code: unknown): boolean {
  if (WRITE_COMMANDS.has(cmd)) return false;
  if (NO_RETRY_CODES.has(Number(code))) return false;
  return true;
}
