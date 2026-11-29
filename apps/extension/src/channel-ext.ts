import type { ChannelPort } from '@bilifan/host-contract';

const CH = 'bf';

function sendBg<T>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage({ ch: CH, dir: 'call', cmd, args }, (res) => {
      if (chrome.runtime.lastError) {
        return reject(Object.assign(new Error(chrome.runtime.lastError.message || '扩展通道断开'), { code: -992 }));
      }
      if (!res) {
        return reject(Object.assign(new Error('数据通道无响应'), { code: -993 }));
      }
      if (!res.ok) {
        return reject(
          Object.assign(new Error(res.error?.message || '调用失败'), { code: res.error?.code ?? -1 })
        );
      }
      resolve(res.data as T);
    });
  });
}

export function createExtensionChannel(): ChannelPort {
  return {
    ping: () => sendBg('ping'),
    whoami: () => sendBg('whoami'),
    self: () => sendBg('self'),
    config: (opts) => sendBg('config', opts),
    followings: (opts = {}) => sendBg('followings', opts),
    upVideos: (opts) => sendBg('upVideos', opts as unknown as Record<string, unknown>),
    fillUp: (payload) => sendBg('fillUp', payload as unknown as Record<string, unknown>),
    upTids: (opts) => sendBg('upTids', opts),
    upFans: (opts) => sendBg('upFans', opts),
    relationTagMembers: (opts) => sendBg('relationTagMembers', opts),
    followingsSearch: (opts) => sendBg('followingsSearch', opts),
    groups: () => sendBg('groups'),
    createGroup: (opts) => sendBg('createGroup', opts),
    setGroup: (opts) => sendBg('setGroup', opts),
    followUser: (opts) => sendBg('followUser', opts),
    diag: () => sendBg('diag'),
    resetChannel: async () => {
      await sendBg('resetChannel');
    },
    switchChannel: async (opts) => {
      await sendBg('switchChannel', opts);
    },
    closeChannel: async () => {
      await sendBg('closeChannel');
    },
  };
}
