import { inject, provide, type InjectionKey } from 'vue';
import type { ChannelPort, PlatformPort, StoragePort } from '@bilifan/host-contract';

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

/** 万级计数格式化（粉丝数 / 播放量通用） */
export function formatCountWan(n: number | null | undefined, emptyText = '-'): string {
  if (n == null || !Number.isFinite(Number(n))) return emptyText;
  const num = Number(n);
  if (num >= 10000) return `${(num / 10000).toFixed(1)}万`;
  return String(num);
}

/** CSV 单元格安全转义（防 Excel/WPS 公式注入，兼容双端） */
export function csvCell(value: unknown): string {
  const raw = String(value ?? '');
  const safe = /^[\s]*[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  return `"${safe.replace(/"/g, '""')}"`;
}
