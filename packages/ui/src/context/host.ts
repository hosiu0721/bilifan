import { inject, provide, type InjectionKey } from 'vue';
import type { ChannelPort, PlatformPort, StoragePort } from '@bilifan/host-contract';
import { canReplay } from '@bilifan/core';

export interface HostEnv {
  channel: ChannelPort;
  storage: StoragePort;
  platform: PlatformPort;
}

export const HOST_KEY: InjectionKey<HostEnv> = Symbol('bilifan-host');

export function provideHost(env: HostEnv): void {
  provide(HOST_KEY, env);
}

export function useHost(): HostEnv {
  const env = inject(HOST_KEY);
  if (!env) {
    throw new Error('缺少 HostEnv 注入：请在挂载 WorkbenchApp 前提供 channel / storage / platform');
  }
  return env;
}

/**
 * 带 canReplay 守卫的通道调用包装：
 * 仅对允许重放的只读命令支持可选重试；createGroup / setGroup 任何情况下绝不自动重放。
 */
export async function invokeChannelGuarded<T>(
  cmd: string,
  fn: () => Promise<T>,
  onRecover?: () => Promise<void>
): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    const code = (e as { code?: number } | undefined)?.code;
    if (!onRecover || !canReplay(cmd, code)) throw e;
    await onRecover();
    return fn();
  }
}

/** CSV 单元格安全转义（防 Excel/WPS 公式注入，兼容双端） */
export function csvCell(value: unknown): string {
  const raw = String(value ?? '');
  const safe = /^[\s]*[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replace(/"/g, '""')}"`;
}
