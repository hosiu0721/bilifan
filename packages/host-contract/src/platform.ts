import type { HostKind } from './types.js';

export interface PlatformCapabilities {
  host: HostKind;
  supportsTray: boolean;
  supportsKeepAwake: boolean;
  supportsLoginWindow: boolean;
}

/**
 * 宿主平台能力桥接（文件导入导出、扫码登录入口、常亮锁等）
 */
export interface PlatformPort {
  readonly capabilities: PlatformCapabilities;
  readonly version: string;
  login?(): Promise<{ loggedIn: boolean; mid?: number }>;
  openExternal(url: string): Promise<void>;
  saveFile(filename: string, content: string, mime?: string): Promise<{ canceled?: boolean; path?: string }>;
  openJsonFile(): Promise<{ canceled?: boolean; text?: string; filename?: string }>;
  setKeepAwake?(enabled: boolean): Promise<void>;
  setBusyState?(busy: boolean, label?: string): Promise<void>;
}
