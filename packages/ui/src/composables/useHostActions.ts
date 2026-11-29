import { ref, type Ref } from 'vue';
import type { DiagStep, LegacyStoreInfo, PortableBundle } from '@bilifan/host-contract';
import { validateBundle } from '@bilifan/core';
import type { HostEnv } from '../context/host.js';

export interface HostActionDeps {
  host: HostEnv;
  notify: (msg: string, level?: 'info' | 'ok' | 'warn' | 'err') => void;
  isBusy: () => boolean;
  onChannelUpdated: () => Promise<boolean>;
  onBundleImported: () => Promise<void>;
}

/** 宿主层交互动作（登录窗口、旧版只读迁移、诊断弹窗、数据包导入导出），绝不直接调用 setBusyState */
export function useHostActions({
  host,
  notify,
  isBusy,
  onChannelUpdated,
  onBundleImported,
}: HostActionDeps) {
  const loginBusy = ref(false);
  const legacyInfo: Ref<LegacyStoreInfo | null> = ref(null);
  const legacyImporting = ref(false);
  const diagOpen = ref(false);
  const diagLoading = ref(false);
  const diagSteps = ref<DiagStep[]>([]);
  const diagError = ref('');

  async function applyBundle(raw: unknown, label: string): Promise<boolean> {
    const valid = validateBundle(raw);
    if (!valid.ok) {
      notify(`${label}格式校验失败：${valid.error}`, 'err');
      return false;
    }
    const stats = await host.storage.importBundle(raw as PortableBundle, 'merge');
    await onBundleImported();
    notify(`已导入${label}：新增 ${stats.addedUps} 个 UP、更新 ${stats.updatedUps} 个`, 'ok');
    return true;
  }

  async function handleLogin(): Promise<void> {
    if (!host.platform.login) return;
    if (isBusy()) {
      notify('后台任务正在运行，请先停止后再切换账号', 'warn');
      return;
    }
    loginBusy.value = true;
    try {
      const res = await host.platform.login();
      if (res.loggedIn) {
        await onChannelUpdated();
        notify(res.mid ? `已登录 B 站账号（UID ${res.mid}）` : '已登录 B 站账号', 'ok');
      } else {
        notify('登录窗口已关闭，未检测到新登录态', 'info');
      }
    } catch (e) {
      notify(`登录失败：${(e as Error).message}`, 'err');
    } finally {
      loginBusy.value = false;
    }
  }

  async function handleImportLegacy(): Promise<void> {
    if (!host.platform.importLegacyStore) return;
    if (isBusy()) {
      notify('后台任务正在运行，请先停止后再导入旧版数据', 'warn');
      return;
    }
    legacyImporting.value = true;
    try {
      const res = await host.platform.importLegacyStore();
      if (!res) {
        notify('未找到可导入的旧版桌面数据', 'warn');
        return;
      }
      if (await applyBundle(res.bundle, '旧版数据')) {
        legacyInfo.value = null;
      }
    } catch (e) {
      notify(`导入旧版数据失败：${(e as Error).message}`, 'err');
    } finally {
      legacyImporting.value = false;
    }
  }

  async function runDiag(): Promise<void> {
    diagOpen.value = true;
    diagLoading.value = true;
    diagError.value = '';
    try {
      const r = await host.channel.diag();
      diagSteps.value = r.steps;
    } catch (e) {
      diagError.value = (e as Error).message;
    } finally {
      diagLoading.value = false;
    }
  }

  async function handleExportBundle(): Promise<void> {
    try {
      const bundle = await host.storage.exportBundle(host.platform.capabilities.host);
      const filename = `bilifan-data-${new Date().toISOString().slice(0, 10)}.json`;
      const res = await host.platform.saveFile(filename, JSON.stringify(bundle), 'application/json');
      if (!res.canceled) notify(`已导出 ${bundle.ups.length} 个 UP 的数据包`, 'ok');
    } catch (e) {
      notify(`导出失败：${(e as Error).message}`, 'err');
    }
  }

  async function handleImportBundle(): Promise<void> {
    if (isBusy()) {
      notify('后台任务正在运行，请先停止后再导入数据包', 'warn');
      return;
    }
    try {
      const picked = await host.platform.openJsonFile();
      if (picked.canceled || !picked.text) return;
      await applyBundle(JSON.parse(picked.text), '数据包');
    } catch (e) {
      notify(`导入失败：${(e as Error).message}`, 'err');
    }
  }

  function probeLegacyStore(): void {
    if (!host.platform.detectLegacyStore) return;
    host.platform
      .detectLegacyStore()
      .then((info) => {
        legacyInfo.value = info?.found ? info : null;
      })
      .catch(() => {});
  }

  return {
    loginBusy,
    legacyInfo,
    legacyImporting,
    diagOpen,
    diagLoading,
    diagSteps,
    diagError,
    handleLogin,
    handleImportLegacy,
    runDiag,
    handleExportBundle,
    handleImportBundle,
    probeLegacyStore,
  };
}
