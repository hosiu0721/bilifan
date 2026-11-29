import { invoke } from '@tauri-apps/api/core';
import type { ChannelCommandName, ChannelPort } from '@bilifan/host-contract';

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

/**
 * Tauri 隐藏通道适配器（M3-7）：
 * 只读重试策略统一收口于 Rust channel_call 层（can_replay_command），
 * 前端适配层保持纯单次透传，避免双层叠加重试；写命令 createGroup / setGroup 全链路严格 0 重放。
 */
async function callChannel<T>(cmd: ChannelCommandName, args: Record<string, unknown> = {}): Promise<T> {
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

export function createTauriChannel(): ChannelPort {
  return {
    ping: () => callChannel('ping'),
    whoami: () => callChannel('whoami'),
    self: () => callChannel('self'),
    config: (opts) => callChannel('config', opts),
    followings: (opts = {}) => callChannel('followings', opts),
    upVideos: (opts) => callChannel('upVideos', opts as unknown as Record<string, unknown>),
    fillUp: (payload) => callChannel('fillUp', payload as unknown as Record<string, unknown>),
    upTids: (opts) => callChannel('upTids', opts),
    upFans: (opts) => callChannel('upFans', opts),
    relationTagMembers: (opts) => callChannel('relationTagMembers', opts),
    followingsSearch: (opts) => callChannel('followingsSearch', opts),
    groups: () => callChannel('groups'),
    createGroup: (opts) => callChannel('createGroup', opts),
    setGroup: (opts) => callChannel('setGroup', opts),
    followUser: (opts) => callChannel('followUser', opts),
    diag: () => callChannel('diag'),
    resetChannel: () => invoke<void>('channel_reset'),
    switchChannel: (opts) => invoke<void>('channel_switch', { mid: opts.mid ?? null }),
    closeChannel: () => invoke<void>('channel_close'),
  };
}
