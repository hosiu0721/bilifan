import { ref, type Ref } from 'vue';
import type { DiagStep, LegacyStoreInfo, PortableBundle } from '@bilifan/host-contract';
import { appendDiagLog, formatExportFilename, validateBundle } from '@bilifan/core';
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

  async function handleLogin(opts?: { clearSession?: boolean }): Promise<void> {
    if (!host.platform.login) return;
    if (isBusy()) {
      notify('后台任务正在运行，请先停止后再切换账号', 'warn');
      return;
    }
    loginBusy.value = true;
    try {
      const res = await host.platform.login(opts);
      if (res.loggedIn) {
        appendDiagLog({ level: 'ok', scope: 'auth', message: `通道登录成功 mid=${res.mid ?? 'unknown'}` });
        await onChannelUpdated();
        notify(res.mid ? `已登录 B 站账号（UID ${res.mid}）` : '已登录 B 站账号', 'ok');
      } else {
        notify('登录窗口已关闭，未检测到新登录态', 'info');
      }
    } catch (e) {
      appendDiagLog({ level: 'err', scope: 'auth', message: `登录失败: ${(e as Error).message}` });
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
        appendDiagLog({ level: 'ok', scope: 'legacy', message: `导入旧版数据成功 (${res.bundle.ups.length} UP)` });
        legacyInfo.value = null;
      }
    } catch (e) {
      appendDiagLog({ level: 'err', scope: 'legacy', message: `导入旧版数据失败: ${(e as Error).message}` });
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
      const failCount = r.steps.filter((s) => !s.ok).length;
      appendDiagLog({
        level: failCount ? 'warn' : 'ok',
        scope: 'diag',
        message: `链路诊断完成（${r.steps.length - failCount}/${r.steps.length} 正常）`,
      });
    } catch (e) {
      diagError.value = (e as Error).message;
      appendDiagLog({ level: 'err', scope: 'diag', message: `链路诊断异常: ${diagError.value}` });
    } finally {
      diagLoading.value = false;
    }
  }

  async function handleExportBundle(): Promise<void> {
    try {
      const [bundle, scopeUid] = await Promise.all([
        host.storage.exportBundle(host.platform.capabilities.host),
        host.storage.getActiveAccountScope?.() ?? Promise.resolve(0),
      ]);
      const uid = Number(bundle.account?.mid) > 0 ? Number(bundle.account!.mid) : Number(scopeUid) || 0;
      const filename = formatExportFilename('bilifan-data', 'json', { uid });
      const res = await host.platform.saveFile(filename, JSON.stringify(bundle), 'application/json');
      if (!res.canceled) {
        appendDiagLog({ level: 'ok', scope: 'export', message: `导出数据包 ${filename} (${bundle.ups.length} UP)` });
        notify(`已导出 ${bundle.ups.length} 个 UP 的数据包`, 'ok');
      }
    } catch (e) {
      appendDiagLog({ level: 'err', scope: 'export', message: `导出数据包失败: ${(e as Error).message}` });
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
      appendDiagLog({ level: 'err', scope: 'import', message: `导入数据包失败: ${(e as Error).message}` });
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
