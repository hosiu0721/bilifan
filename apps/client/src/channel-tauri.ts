import { invoke } from '@tauri-apps/api/core';
import type { ChannelCommandName, ChannelPort } from '@bilifan/host-contract';
import { canReplay } from '@bilifan/core';

interface ChannelEnvelope<T = unknown> {
  ok: boolean;
  data?: T;
  error?: { code?: number; message?: string };
}

class ChannelCallError extends Error {
  code: number;
  constructor(message: string, code: number) {
    super(message);
    this.code = code;
  }
}

async function rawInvoke<T>(cmd: ChannelCommandName, args: Record<string, unknown> = {}): Promise<T> {
  let resp: ChannelEnvelope<T>;
  try {
    resp = await invoke<ChannelEnvelope<T>>('channel_call', { cmd, args });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new ChannelCallError(msg, -992);
  }
  if (!resp || !resp.ok) {
    throw new ChannelCallError(resp?.error?.message || `指令 ${cmd} 调用失败`, resp?.error?.code ?? -1);
  }
  return resp.data as T;
}

/**
 * Tauri 隐藏通道适配器：
 * 严格遵循 @bilifan/core 的 canReplay —— createGroup / setGroup 绝不自动重建或重放，
 * 仅允许安全只读命令在非风控、非超时可重试错误时重连一次。
 */
export function createTauriChannel(): ChannelPort {
  async function call<T>(cmd: ChannelCommandName, args: Record<string, unknown> = {}): Promise<T> {
    try {
      return await rawInvoke<T>(cmd, args);
    } catch (e) {
      const code = (e as { code?: number })?.code ?? -1;
      if (!canReplay(cmd, code)) {
        throw e;
      }
      await invoke('channel_reset').catch(() => {});
      return rawInvoke<T>(cmd, args);
    }
  }

  return {
    ping: () => call('ping'),
    whoami: () => call('whoami'),
    self: () => call('self'),
    config: (opts) => call('config', opts),
    followings: (opts = {}) => call('followings', opts),
    upVideos: (opts) => call('upVideos', opts as unknown as Record<string, unknown>),
    fillUp: (payload) => call('fillUp', payload as unknown as Record<string, unknown>),
    upTids: (opts) => call('upTids', opts),
    groups: () => call('groups'),
    createGroup: (opts) => call('createGroup', opts),
    setGroup: (opts) => call('setGroup', opts),
    diag: () => call('diag'),
    resetChannel: () => invoke<void>('channel_reset'),
    switchChannel: (opts) => invoke<void>('channel_switch', { mid: opts.mid ?? null }),
    closeChannel: () => invoke<void>('channel_close'),
  };
}
