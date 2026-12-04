import { computed, ref, watch } from 'vue';
import type {
  ClosePreference,
  CloseRequestPayload,
  StoredAccountEntry,
} from '@bilifan/host-contract';
import {
  appendDiagLog,
  formatDiagReport,
  formatExportFilename,
} from '@bilifan/core';
import type { HostEnv } from '../context/host.js';

/**
 * useAppSettings.ts — D28/D29/D31/D32 设置中心、多账号切库、关闭偏好三选弹窗与全局日志采集
 *
 * 铁律：严禁调用 setBusyState，仅由 WorkbenchApp.vue 聚合单一源同步。
 */

export const CLOSE_PREF_KEY = 'bf_window_close_pref_v1';
export const LEGACY_BADGE_SEEN_KEY = 'bf_legacy_badge_seen_v1';

export function normalizeClosePref(raw: unknown): ClosePreference {
  const s = String(raw ?? '').trim();
  if (s === 'minimize' || s === 'quit') return s;
  return 'ask';
}

function getLocalStorageSafe(): Storage | null {
  try {
    return typeof globalThis !== 'undefined' && 'localStorage' in globalThis ? globalThis.localStorage : null;
  } catch {
    return null;
  }
}

export function readClosePref(): ClosePreference {
  const ls = getLocalStorageSafe();
  if (!ls) return 'ask';
  try {
    return normalizeClosePref(ls.getItem(CLOSE_PREF_KEY));
  } catch {
    return 'ask';
  }
}

export function writeClosePref(pref: ClosePreference): ClosePreference {
  const normPref = normalizeClosePref(pref);
  const ls = getLocalStorageSafe();
  if (ls) {
    try {
      ls.setItem(CLOSE_PREF_KEY, normPref);
    } catch {
      /* 忽略存储受限异常 */
    }
  }
  return normPref;
}

export function readLegacyBadgeSeen(): boolean {
  const ls = getLocalStorageSafe();
  if (!ls) return false;
  try {
    return ls.getItem(LEGACY_BADGE_SEEN_KEY) === '1';
  } catch {
    return false;
  }
}

export function writeLegacyBadgeSeen(seen: boolean): boolean {
  const ls = getLocalStorageSafe();
  if (ls) {
    try {
      if (seen) ls.setItem(LEGACY_BADGE_SEEN_KEY, '1');
      else ls.removeItem(LEGACY_BADGE_SEEN_KEY);
    } catch {
      /* 忽略存储受限异常 */
    }
  }
  return seen;
}

export interface AppSettingsDeps {
  host: HostEnv;
  notify: (msg: string, level?: 'info' | 'ok' | 'warn' | 'err') => void;
  isBusy: () => boolean;
  onReloadWorkspace: (opts: { autoClassify: boolean; resetToStep1WhenEmpty: boolean }) => Promise<void>;
  onChannelUpdated: () => Promise<boolean>;
  onSessionClearedToGuest: () => void;
  getLegacyFound?: () => boolean;
  getUpsCount?: () => number;
}

export function useAppSettings({
  host,
  notify,
  isBusy,
  onReloadWorkspace,
  onChannelUpdated,
  onSessionClearedToGuest,
  getLegacyFound,
  getUpsCount,
}: AppSettingsDeps) {
  const settingsOpen = ref(false);
  const legacyBadgeSeen = ref<boolean>(readLegacyBadgeSeen());
  const closePref = ref<ClosePreference>(readClosePref());
  const closeModalOpen = ref(false);
  const closePayload = ref<CloseRequestPayload>({
    busy: false,
    busyLabel: '',
    hasTray: host.platform.capabilities.supportsTray,
    closePref: closePref.value,
  });

  const storedAccounts = ref<StoredAccountEntry[]>([]);
  const activeScopeUid = ref(0);
  const manualScopeSelected = ref(false);
  const loginBusy = ref(false);

  let unlistenClose: (() => void) | null = null;
  let errorListener: ((ev: ErrorEvent) => void) | null = null;
  let rejectionListener: ((ev: PromiseRejectionEvent) => void) | null = null;

  function setClosePref(pref: ClosePreference): void {
    const next = writeClosePref(pref);
    closePref.value = next;
    void host.platform.syncClosePreference?.(next);
  }

  async function handleCloseAction(action: 'minimize' | 'quit', remember = false): Promise<void> {
    if (remember && !closePayload.value.busy) {
      setClosePref(action);
    }
    closeModalOpen.value = false;
    await host.platform.performWindowCloseAction?.(action);
  }

  function dismissCloseModal(): void {
    closeModalOpen.value = false;
  }

  function mountRuntimeListeners(): void {
    void host.platform.syncClosePreference?.(closePref.value);
    unlistenClose =
      host.platform.onCloseRequested?.((payload) => {
        closePayload.value = payload;
        closeModalOpen.value = true;
      }) ?? null;

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      errorListener = (ev: ErrorEvent) => {
        appendDiagLog({
          level: 'err',
          scope: 'window.error',
          message: ev.message || String(ev.error ?? '未知脚本异常'),
        });
      };
      rejectionListener = (ev: PromiseRejectionEvent) => {
        const reason = ev.reason instanceof Error ? ev.reason.message : String(ev.reason ?? '未捕获 Promise 异常');
        appendDiagLog({
          level: 'err',
          scope: 'unhandledrejection',
          message: reason,
        });
      };
      window.addEventListener('error', errorListener);
      window.addEventListener('unhandledrejection', rejectionListener);
    }
  }

  function unmountRuntimeListeners(): void {
    if (unlistenClose) {
      unlistenClose();
      unlistenClose = null;
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      if (errorListener) window.removeEventListener('error', errorListener);
      if (rejectionListener) window.removeEventListener('unhandledrejection', rejectionListener);
    }
    errorListener = null;
    rejectionListener = null;
  }

  async function refreshAccountScopes(): Promise<void> {
    try {
      const [list, scope] = await Promise.all([
        host.storage.listStoredAccounts?.() ?? Promise.resolve([]),
        host.storage.getActiveAccountScope?.() ?? Promise.resolve(0),
      ]);
      storedAccounts.value = list;
      activeScopeUid.value = Number(scope) > 0 ? Math.trunc(Number(scope)) : 0;
    } catch {
      /* 忽略只读读取异常 */
    }
  }

  function markLegacyBadgeSeen(): void {
    if (legacyBadgeSeen.value) return;
    legacyBadgeSeen.value = writeLegacyBadgeSeen(true);
  }

  function shouldShowSettingsBadge(legacyFound: boolean, upsCount: number): boolean {
    return Boolean(legacyFound) && !legacyBadgeSeen.value && upsCount === 0;
  }

  const showSettingsBadge = computed(() =>
    shouldShowSettingsBadge(Boolean(getLegacyFound?.()), getUpsCount?.() ?? 0)
  );

  watch(settingsOpen, (isOpen) => {
    if (isOpen) markLegacyBadgeSeen();
  });

  async function openSettings(): Promise<void> {
    markLegacyBadgeSeen();
    settingsOpen.value = true;
    await refreshAccountScopes();
  }

  async function switchToStoredAccount(uid: number): Promise<boolean> {
    if (isBusy()) {
      notify('后台任务正在运行，请先停止后再切换本地账号库', 'warn');
      return false;
    }
    if (!host.storage.switchAccountScope) return false;
    try {
      await host.storage.switchAccountScope(uid);
      manualScopeSelected.value = true;
      await onReloadWorkspace({ autoClassify: true, resetToStep1WhenEmpty: true });
      await refreshAccountScopes();
      appendDiagLog({ level: 'info', scope: 'account', message: `已离线切换至本地账号库 UID ${uid}` });
      notify(`已切换至本地账号库（UID ${uid}）`, 'ok');
      return true;
    } catch (e) {
      appendDiagLog({ level: 'err', scope: 'account', message: `切换本地账号库失败: ${(e as Error).message}` });
      notify(`切换本地账号库失败：${(e as Error).message}`, 'err');
      return false;
    }
  }

  async function deleteStoredAccountCache(uid: number): Promise<boolean> {
    if (isBusy()) {
      notify('后台任务正在运行，请先停止后再删除缓存', 'warn');
      return false;
    }
    if (!host.storage.deleteStoredAccount) return false;
    if (
      typeof window !== 'undefined' &&
      !window.confirm(`确认删除账号 UID ${uid} 的本地数据库缓存吗？不会影响 B 站线上关注与分组。`)
    ) {
      return false;
    }
    try {
      await host.storage.deleteStoredAccount(uid);
      await onReloadWorkspace({ autoClassify: false, resetToStep1WhenEmpty: true });
      await refreshAccountScopes();
      appendDiagLog({ level: 'info', scope: 'account', message: `已删除本地账号库 UID ${uid}` });
      notify(`已删除账号 UID ${uid} 的本地缓存`, 'ok');
      return true;
    } catch (e) {
      appendDiagLog({ level: 'err', scope: 'account', message: `删除账号库失败: ${(e as Error).message}` });
      notify(`删除账号缓存失败：${(e as Error).message}`, 'err');
      return false;
    }
  }

  async function loginOrSwitchAccount(opts: { switchMode: boolean }): Promise<void> {
    if (!host.platform.login) return;
    if (isBusy()) {
      notify('后台任务正在运行，请先停止后再切换账号', 'warn');
      return;
    }
    loginBusy.value = true;
    try {
      const res = await host.platform.login({ clearSession: opts.switchMode });
      if (res.loggedIn) {
        appendDiagLog({ level: 'ok', scope: 'auth', message: `登录成功（mid=${res.mid ?? 'unknown'}, switch=${opts.switchMode}）` });
        if (res.mid && host.storage.switchAccountScope) {
          await host.storage.switchAccountScope(res.mid);
          manualScopeSelected.value = false;
          await onReloadWorkspace({ autoClassify: true, resetToStep1WhenEmpty: true });
        }
        await onChannelUpdated();
        await refreshAccountScopes();
        notify(res.mid ? `已登录 B 站账号（UID ${res.mid}）` : '已登录 B 站账号', 'ok');
      } else if (opts.switchMode) {
        appendDiagLog({ level: 'info', scope: 'auth', message: '切换账号未完成扫码，线上会话已重置为未登录' });
        onSessionClearedToGuest();
        notify('已退出原账号登录态，未检测到新扫码登录（本地库仍可离线查看）', 'info');
      } else {
        notify('登录窗口已关闭，未检测到新登录态', 'info');
      }
    } catch (e) {
      appendDiagLog({ level: 'err', scope: 'auth', message: `登录或切换账号失败: ${(e as Error).message}` });
      notify(`登录失败：${(e as Error).message}`, 'err');
    } finally {
      loginBusy.value = false;
    }
  }

  async function maybeAutoBindScopeOnStartup(loggedInMid: number): Promise<void> {
    if (!loggedInMid || manualScopeSelected.value || !host.storage.switchAccountScope) return;
    const curScope = (await host.storage.getActiveAccountScope?.()) ?? 0;
    if (curScope === 0) {
      await host.storage.switchAccountScope(loggedInMid);
      await onReloadWorkspace({ autoClassify: true, resetToStep1WhenEmpty: false });
      await refreshAccountScopes();
    }
  }

  async function exportDiagLogs(currentUid?: number | null): Promise<void> {
    try {
      const uid = Number(currentUid) > 0 ? Number(currentUid) : activeScopeUid.value || null;
      const report = formatDiagReport({
        version: host.platform.version,
        host: host.platform.capabilities.host,
        accountUid: uid,
      });
      const filename = formatExportFilename('bilifan-diag', 'log', { uid });
      const res = await host.platform.saveFile(filename, report, 'text/plain;charset=utf-8');
      if (!res.canceled) {
        notify(`已导出脱敏诊断日志：${filename}`, 'ok');
      }
    } catch (e) {
      notify(`导出诊断日志失败：${(e as Error).message}`, 'err');
    }
  }

  return {
    settingsOpen,
    legacyBadgeSeen,
    showSettingsBadge,
    closePref,
    closeModalOpen,
    closePayload,
    storedAccounts,
    activeScopeUid,
    loginBusy,
    setClosePref,
    handleCloseAction,
    dismissCloseModal,
    mountRuntimeListeners,
    unmountRuntimeListeners,
    refreshAccountScopes,
    openSettings,
    markLegacyBadgeSeen,
    shouldShowSettingsBadge,
    switchToStoredAccount,
    deleteStoredAccountCache,
    loginOrSwitchAccount,
    maybeAutoBindScopeOnStartup,
    exportDiagLogs,
  };
}
