import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import type {
  ClosePreference,
  CloseRequestPayload,
  LegacyStoreInfo,
  PlatformPort,
  PortableBundle,
} from '@bilifan/host-contract';
import { convertLegacyRawPayload, type LegacyRawPayload } from './legacy-adapter.js';

function detectAndroidRuntime(): boolean {
  return typeof navigator !== 'undefined' && /android/i.test(navigator.userAgent || '');
}

export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  }
  const CHUNK = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

export function createTauriPlatform(): PlatformPort {
  const isAndroid = detectAndroidRuntime();

  return {
    capabilities: {
      host: isAndroid ? 'android' : 'desktop',
      supportsTray: !isAndroid,
      supportsKeepAwake: isAndroid,
      supportsLoginWindow: true,
      supportsBatchFolderSave: !isAndroid,
    },
    version: '2.0.1',

    async login(opts?: { clearSession?: boolean }): Promise<{ loggedIn: boolean; mid?: number }> {
      return invoke<{ loggedIn: boolean; mid?: number }>('open_bili_login', {
        clearSession: Boolean(opts?.clearSession),
      });
    },

    async openExternal(url: string): Promise<void> {
      await invoke<void>('open_external_url', { url });
    },

    async saveFile(filename: string, content: string): Promise<{ canceled?: boolean; path?: string }> {
      return invoke<{ canceled?: boolean; path?: string }>('save_text_file', { filename, content });
    },

    async saveBinaryFile(filename: string, bytes: Uint8Array): Promise<{ canceled?: boolean; path?: string }> {
      return invoke<{ canceled?: boolean; path?: string }>('save_binary_file', {
        filename,
        dataBase64: bytesToBase64(bytes),
      });
    },

    async saveBatchTextFiles(
      files: Array<{ filename: string; content: string }>
    ): Promise<{ canceled?: boolean; dir?: string; count?: number }> {
      if (isAndroid) {
        throw new Error('Android 端不支持目录批量直存');
      }
      return invoke<{ canceled?: boolean; dir?: string; count?: number }>('save_batch_files', { files });
    },

    async openJsonFile(): Promise<{ canceled?: boolean; text?: string; filename?: string }> {
      return invoke<{ canceled?: boolean; text?: string; filename?: string }>('open_json_file');
    },

    async setKeepAwake(enabled: boolean): Promise<void> {
      await invoke<void>('set_keep_awake', { enabled }).catch(() => {});
    },

    async setBusyState(busy: boolean, label?: string): Promise<void> {
      await invoke<void>('set_busy_state', { busy, label: label ?? '' }).catch(() => {});
    },

    onCloseRequested(handler: (payload: CloseRequestPayload) => void): () => void {
      if (isAndroid) return () => {};
      let disposed = false;
      let unlistenFn: (() => void) | null = null;
      void listen<CloseRequestPayload>('bf://close-requested', (evt) => {
        if (!disposed && evt.payload) {
          handler(evt.payload);
        }
      })
        .then((unlisten) => {
          if (disposed) {
            unlisten();
          } else {
            unlistenFn = unlisten;
          }
        })
        .catch(() => {});

      return () => {
        disposed = true;
        if (unlistenFn) {
          unlistenFn();
          unlistenFn = null;
        }
      };
    },

    async performWindowCloseAction(action: 'minimize' | 'quit'): Promise<void> {
      await invoke<void>('perform_close_action', { action });
    },

    async syncClosePreference(pref: ClosePreference): Promise<void> {
      await invoke<void>('set_close_preference', { pref }).catch(() => {});
    },

    async detectLegacyStore(): Promise<LegacyStoreInfo> {
      if (isAndroid) return { found: false };
      return invoke<LegacyStoreInfo>('detect_legacy_store');
    },

    async importLegacyStore(): Promise<{ bundle: PortableBundle; path: string } | null> {
      if (isAndroid) return null;
      const raw = await invoke<LegacyRawPayload | null>('load_legacy_bundle');
      if (!raw) return null;
      return convertLegacyRawPayload(raw);
    },
  };
}
