import type { PlatformPort } from '@bilifan/host-contract';

export function createExtensionPlatform(): PlatformPort {
  const version =
    typeof chrome !== 'undefined' && chrome.runtime?.getManifest ? chrome.runtime.getManifest().version : '2.0.0';

  return {
    capabilities: {
      host: 'extension',
      supportsTray: false,
      supportsKeepAwake: false,
      supportsLoginWindow: false,
    },
    version,

    async openExternal(url: string): Promise<void> {
      if (typeof chrome !== 'undefined' && chrome.tabs?.create) {
        await chrome.tabs.create({ url });
      } else {
        window.open(url, '_blank', 'noopener,noreferrer');
      }
    },

    async saveFile(filename: string, content: string, mime = 'application/json'): Promise<{ canceled?: boolean }> {
      const blob = new Blob([content], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      return { canceled: false };
    },

    openJsonFile(): Promise<{ canceled?: boolean; text?: string; filename?: string }> {
      return new Promise((resolve, reject) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.json,application/json';
        input.onchange = async () => {
          try {
            const file = input.files?.[0];
            if (!file) return resolve({ canceled: true });
            const text = await file.text();
            resolve({ canceled: false, text, filename: file.name });
          } catch (e) {
            reject(e instanceof Error ? e : new Error(String(e)));
          }
        };
        input.oncancel = () => resolve({ canceled: true });
        input.click();
      });
    },
  };
}
