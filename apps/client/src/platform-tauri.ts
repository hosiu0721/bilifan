import { invoke } from '@tauri-apps/api/core';
import type { LegacyStoreInfo, PlatformPort, PortableBundle } from '@bilifan/host-contract';
import { convertLegacyRawPayload, type LegacyRawPayload } from './legacy-adapter.js';

export function createTauriPlatform(): PlatformPort {
  return {
    capabilities: {
      host: 'desktop',
      supportsTray: true,
      supportsKeepAwake: false,
      supportsLoginWindow: true,
    },
    version: '2.0.0',

    async login(): Promise<{ loggedIn: boolean; mid?: number }> {
      return invoke<{ loggedIn: boolean; mid?: number }>('open_bili_login');
    },

    async openExternal(url: string): Promise<void> {
      await invoke<void>('open_external_url', { url });
    },

    async saveFile(filename: string, content: string): Promise<{ canceled?: boolean; path?: string }> {
      return invoke<{ canceled?: boolean; path?: string }>('save_text_file', { filename, content });
    },

    async openJsonFile(): Promise<{ canceled?: boolean; text?: string; filename?: string }> {
      return invoke<{ canceled?: boolean; text?: string; filename?: string }>('open_json_file');
    },

    async setBusyState(busy: boolean, label?: string): Promise<void> {
      await invoke<void>('set_busy_state', { busy, label: label ?? '' }).catch(() => {});
    },

    async detectLegacyStore(): Promise<LegacyStoreInfo> {
      return invoke<LegacyStoreInfo>('detect_legacy_store');
    },

    async importLegacyStore(): Promise<{ bundle: PortableBundle; path: string } | null> {
      const raw = await invoke<LegacyRawPayload | null>('load_legacy_bundle');
      if (!raw) return null;
      return convertLegacyRawPayload(raw);
    },
  };
}
