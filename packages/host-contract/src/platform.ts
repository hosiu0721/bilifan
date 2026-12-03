import type { ClosePreference, CloseRequestPayload, HostKind, PortableBundle } from './types.js';

export interface PlatformCapabilities {
  host: HostKind;
  supportsTray: boolean;
  supportsKeepAwake: boolean;
  supportsLoginWindow: boolean;
  supportsBatchFolderSave?: boolean;
}

export interface LegacyStoreInfo {
  found: boolean;
  path?: string;
  upCount?: number;
}

/**
 * 宿主平台能力桥接（文件导入导出、扫码登录入口、旧版数据只读导入、常亮锁等）
 */
export interface PlatformPort {
  readonly capabilities: PlatformCapabilities;
  readonly version: string;
  login?(opts?: { clearSession?: boolean }): Promise<{ loggedIn: boolean; mid?: number }>;
  openExternal(url: string): Promise<void>;
  saveFile(filename: string, content: string, mime?: string): Promise<{ canceled?: boolean; path?: string }>;
  saveBinaryFile?(filename: string, bytes: Uint8Array, mime?: string): Promise<{ canceled?: boolean; path?: string }>;
  saveBatchTextFiles?(
    files: Array<{ filename: string; content: string }>
  ): Promise<{ canceled?: boolean; dir?: string; count?: number }>;
  openJsonFile(): Promise<{ canceled?: boolean; text?: string; filename?: string }>;
  setKeepAwake?(enabled: boolean): Promise<void>;
  setBusyState?(busy: boolean, label?: string): Promise<void>;
  onCloseRequested?(handler: (payload: CloseRequestPayload) => void): () => void;
  performWindowCloseAction?(action: 'minimize' | 'quit'): Promise<void>;
  syncClosePreference?(pref: ClosePreference): Promise<void>;
  detectLegacyStore?(): Promise<LegacyStoreInfo>;
  importLegacyStore?(): Promise<{ bundle: PortableBundle; path: string } | null>;
}
