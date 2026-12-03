import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';
import type { ClosePreference, CloseRequestPayload } from '@bilifan/host-contract';
import { appendDiagLog, clearDiagLogs, listDiagLogs } from '@bilifan/core';
import TopStatusBar from '../src/components/TopStatusBar.vue';
import SettingsModal from '../src/components/SettingsModal.vue';
import CloseConfirmModal from '../src/components/CloseConfirmModal.vue';
import DiagModal from '../src/components/DiagModal.vue';
import StepResultPanel from '../src/components/StepResultPanel.vue';
import DevCrossAccountModal from '../src/components/DevCrossAccountModal.vue';
import { CLOSE_PREF_KEY, useAppSettings } from '../src/composables/useAppSettings.js';
import { useClassifier } from '../src/composables/useClassifier.js';
import { useHostActions } from '../src/composables/useHostActions.js';
import { useGroupSnapshots } from '../src/composables/useGroupSnapshots.js';
import { useCrossAccount } from '../src/composables/useCrossAccount.js';
import { buildWebAiShardFiles, exportWebAiShardsViaPlatform } from '../src/composables/webAiExportHelper.js';
import { createM82MockHost, createMemoryLocalStorage, makeUp, makeVideo, renderComp } from './m8-2-harness.js';

const UID_TS_RE = /-uid\d+-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\./;

describe('M8-3 UX polish, settings center, close modal, batch/ZIP exports, and diag logs', () => {
  const prevStorage = globalThis.localStorage;

  beforeEach(() => {
    (globalThis as unknown as { localStorage: Storage }).localStorage = createMemoryLocalStorage();
    clearDiagLogs();
  });

  afterEach(() => {
    if (prevStorage === undefined) {
      delete (globalThis as unknown as { localStorage?: Storage }).localStorage;
    } else {
      (globalThis as unknown as { localStorage: Storage }).localStorage = prevStorage;
    }
  });

  it('D31 + D28: simplifies TopStatusBar, converges SettingsModal, handles clearSession switch fallback & multi-account switching', async () => {
    const guestTop = await renderComp(TopStatusBar, {
      account: null,
      channelOk: false,
      channelText: '未登录 B 站',
      hostKind: 'desktop',
      version: '2.0.0',
      supportsLoginWindow: true,
    });
    expect(guestTop).toContain('扫码登录');
    expect(guestTop).toContain('设置');
    expect(guestTop).not.toContain('切换账号');

    const loggedTop = await renderComp(TopStatusBar, {
      account: { mid: 1001, uname: '主号A', face: '' },
      channelOk: true,
      channelText: '通道就绪',
      hostKind: 'desktop',
      version: '2.0.0',
      supportsLoginWindow: true,
      legacyInfo: { found: true, upCount: 5 },
    });
    expect(loggedTop).not.toContain('切换账号');
    expect(loggedTop).not.toContain('扫码登录');
    expect(loggedTop).toContain('设置');
    expect(loggedTop).toContain('发现旧版数据');

    const settingsHtml = await renderComp(SettingsModal, {
      open: true,
      account: { mid: 1001, uname: '主号A', face: '' },
      channelOk: true,
      channelText: '通道就绪',
      supportsLoginWindow: true,
      supportsTray: true,
      closePref: 'ask',
      activeScopeUid: 1001,
      storedAccounts: [
        { mid: 1001, uname: '主号A', face: '', upCount: 12, updatedAt: 1000 },
        { mid: 2002, uname: '小号B', face: '', upCount: 3, updatedAt: 900 },
      ],
    });
    expect(settingsHtml).toContain('导出数据');
    expect(settingsHtml).toContain('导入数据');
    expect(settingsHtml).toContain('连接诊断');
    expect(settingsHtml).toContain('导出最近日志');
    expect(settingsHtml).toContain('开发者功能');
    expect(settingsHtml).toContain('切换账号');
    expect(settingsHtml).toContain('切换查看');
    expect(settingsHtml).toContain('删除缓存');
    expect(settingsHtml).toContain('最小化到系统托盘');

    const { host } = createM82MockHost({ activeScope: 1001 });
    const switchScopeSpy = vi.fn(async () => {});
    const deleteScopeSpy = vi.fn(async () => {});
    const loginSpy = vi
      .fn<NonNullable<typeof host.platform.login>>()
      .mockResolvedValueOnce({ loggedIn: false })
      .mockResolvedValueOnce({ loggedIn: true, mid: 3003 });
    host.storage.switchAccountScope = switchScopeSpy;
    host.storage.deleteStoredAccount = deleteScopeSpy;
    host.platform.login = loginSpy;

    const clearedToGuest = vi.fn();
    const reloadSpy = vi.fn(async () => {});
    const settings = useAppSettings({
      host,
      notify: vi.fn(),
      isBusy: () => false,
      onReloadWorkspace: reloadSpy,
      onChannelUpdated: async () => true,
      onSessionClearedToGuest: clearedToGuest,
    });

    // 1) 手动切去 2002 后，后台 checkChannel 自动绑定不强抢切回
    await settings.switchToStoredAccount(2002);
    expect(switchScopeSpy).toHaveBeenCalledWith(2002);
    await settings.maybeAutoBindScopeOnStartup(1001);
    expect(switchScopeSpy).toHaveBeenCalledTimes(1);

    // 2) 切换账号未扫码关窗 → 清会话重置线上为未登录，不切库
    await settings.loginOrSwitchAccount({ switchMode: true });
    expect(loginSpy).toHaveBeenNthCalledWith(1, { clearSession: true });
    expect(clearedToGuest).toHaveBeenCalledTimes(1);

    // 3) 切换账号扫码成功 (mid=3003) → 自动 switchAccountScope(3003) 并刷新
    await settings.loginOrSwitchAccount({ switchMode: true });
    expect(loginSpy).toHaveBeenNthCalledWith(2, { clearSession: true });
    expect(switchScopeSpy).toHaveBeenCalledWith(3003);
    expect(reloadSpy).toHaveBeenCalled();

    // 4) 删除账号库缓存
    const origConfirm = globalThis.window?.confirm;
    if (typeof window !== 'undefined') window.confirm = () => true;
    await settings.deleteStoredAccountCache(2002);
    expect(deleteScopeSpy).toHaveBeenCalledWith(2002);
    if (typeof window !== 'undefined' && origConfirm) window.confirm = origConfirm;
  });

  it('D29: CloseConfirmModal handles idle 3-way, remember pref sync, busy protection without mutating pref, and no-tray idle', async () => {
    const idleTrayHtml = await renderComp(CloseConfirmModal, {
      open: true,
      payload: { busy: false, busyLabel: '', hasTray: true, closePref: 'ask' } satisfies CloseRequestPayload,
    });
    expect(idleTrayHtml).toContain('最小化到托盘');
    expect(idleTrayHtml).toContain('直接退出');
    expect(idleTrayHtml).toContain('不再提示');

    const busyHtml = await renderComp(CloseConfirmModal, {
      open: true,
      payload: { busy: true, busyLabel: '正在写回分组', hasTray: true, closePref: 'quit' } satisfies CloseRequestPayload,
    });
    expect(busyHtml).toContain('正在写回分组');
    expect(busyHtml).toContain('最小化到托盘继续运行');
    expect(busyHtml).toContain('中断并直接退出');

    const noTrayHtml = await renderComp(CloseConfirmModal, {
      open: true,
      payload: { busy: false, busyLabel: '', hasTray: false, closePref: 'ask' } satisfies CloseRequestPayload,
    });
    expect(noTrayHtml).toContain('直接退出');
    expect(noTrayHtml).not.toContain('最小化到托盘');

    const { host } = createM82MockHost();
    let closeHandler: ((p: CloseRequestPayload) => void) | null = null;
    const unlistenSpy = vi.fn();
    const syncSpy = vi.fn(async (_p: ClosePreference) => {});
    const actionSpy = vi.fn(async () => {});
    host.platform.onCloseRequested = (h) => {
      closeHandler = h;
      return unlistenSpy;
    };
    host.platform.syncClosePreference = syncSpy;
    host.platform.performWindowCloseAction = actionSpy;

    const settings = useAppSettings({
      host,
      notify: vi.fn(),
      isBusy: () => false,
      onReloadWorkspace: async () => {},
      onChannelUpdated: async () => true,
      onSessionClearedToGuest: () => {},
    });
    settings.mountRuntimeListeners();
    expect(syncSpy).toHaveBeenCalledWith('ask');

    closeHandler!({ busy: false, busyLabel: '', hasTray: true, closePref: 'ask' });
    expect(settings.closeModalOpen.value).toBe(true);
    await settings.handleCloseAction('minimize', true);
    expect(settings.closePref.value).toBe('minimize');
    expect(globalThis.localStorage.getItem(CLOSE_PREF_KEY)).toBe('minimize');
    expect(syncSpy).toHaveBeenLastCalledWith('minimize');
    expect(actionSpy).toHaveBeenCalledWith('minimize');

    // 忙态强制中断退出时（即使 remember=true）绝不篡改用户已保存的 'minimize' 偏好
    closeHandler!({ busy: true, busyLabel: '正在抓取', hasTray: true, closePref: 'minimize' });
    await settings.handleCloseAction('quit', true);
    expect(settings.closePref.value).toBe('minimize');
    expect(globalThis.localStorage.getItem(CLOSE_PREF_KEY)).toBe('minimize');
    expect(actionSpy).toHaveBeenLastCalledWith('quit');

    settings.unmountRuntimeListeners();
    expect(unlistenSpy).toHaveBeenCalledTimes(1);
  });

  it('D37 + D30: WebAiJsonBox exports multi-shards once via folder batch or ZIP, and DevCrossAccount loads stored account read-only', async () => {
    const { host } = createM82MockHost({
      activeScope: 1001,
      ups: Array.from({ length: 45 }, (_, i) =>
        makeUp(500 + i, `UP${i}`, { videos: [makeVideo(`BV${i}`, '教程', ['科技'])] })
      ),
      otherAccounts: [{ mid: 2002, uname: '源账号B', face: '', upCount: 2, updatedAt: 2000 }],
    });
    host.storage.getAccountBundle = async (uid) =>
      uid === 2002
        ? {
            schema: 'bilifan/1',
            exportedAt: '2026-12-04T00:00:00Z',
            source: 'test',
            account: { mid: 2002, uname: '源账号B', face: '' },
            followings: null,
            ups: [makeUp(901, '源UP901', { videos: [makeVideo('BV901', '音乐现场', ['翻唱'])] })],
            categories: [{ name: '音乐', keywords: ['翻唱'] }],
            assignments: { '901': ['音乐'] },
          }
        : null;

    // 跨号向导第 ① 步直接从本机账号库载入源名单
    const cross = useCrossAccount(host, vi.fn());
    expect(await cross.loadFromStoredAccount(2002)).toBe(true);
    expect(cross.sourceAccount.value?.mid).toBe(2002);
    expect(cross.sourceItems.value[0]?.category).toBe('音乐');

    const devHtml = await renderComp(DevCrossAccountModal, {
      ...cross.modalProps.value,
      open: true,
      storedAccounts: [{ mid: 2002, uname: '源账号B', face: '', upCount: 2, updatedAt: 2000 }],
    });
    expect(devHtml).toContain('从本机账号库载入');

    // 验证桌面端单次 saveBatchTextFiles 与扩展/Android 端单次 .zip saveBinaryFile
    const ups45 = Array.from({ length: 45 }, (_, i) =>
      makeUp(500 + i, `UP${i}`, { videos: [makeVideo(`BV${i}`, '教程', ['科技'])] })
    );
    const shardFiles = buildWebAiShardFiles({
      ups: ups45,
      allowedCategories: ['科技'],
      shardSize: 40,
      uid: 1001,
    });
    expect(shardFiles).toHaveLength(2);
    expect(shardFiles[0]!.filename).toMatch(/^bilifan-web-ai-uid1001-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-part1of2\.json$/);

    const batchSpy = vi.fn(async () => ({ canceled: false, dir: 'D:/out', count: 2 }));
    const saveFileSpy = vi.fn(async () => ({ canceled: false }));
    Object.assign(host.platform.capabilities, { supportsBatchFolderSave: true });
    host.platform.saveBatchTextFiles = batchSpy;
    host.platform.saveFile = saveFileSpy;
    expect(await exportWebAiShardsViaPlatform(host, shardFiles, 1001)).toEqual({ canceled: false, mode: 'batch' });
    expect(batchSpy).toHaveBeenCalledTimes(1);
    expect(saveFileSpy).not.toHaveBeenCalled();

    const zipSpy = vi.fn(async (_name: string, bytes: Uint8Array) => {
      expect(bytes[0]).toBe(0x50);
      expect(bytes[1]).toBe(0x4b);
      return { canceled: false, path: 'out.zip' };
    });
    Object.assign(host.platform.capabilities, { host: 'extension', supportsBatchFolderSave: false });
    host.platform.saveBinaryFile = zipSpy;
    expect(await exportWebAiShardsViaPlatform(host, shardFiles, 1001)).toEqual({ canceled: false, mode: 'zip' });
    expect(zipSpy).toHaveBeenCalledTimes(1);
    expect(zipSpy.mock.calls[0]?.[0]).toMatch(/^bilifan-web-ai-uid1001-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-2parts\.zip$/);
  });

  it('D38 + D39 + D32: StepResultPanel collapses export menu, supports subset export with UID-second filenames, and exports sanitized diag logs', async () => {
    const savedFiles: Array<{ filename: string; content: string }> = [];
    const { host } = createM82MockHost({
      activeScope: 1001,
      ups: [
        makeUp(101, 'UP101', { videos: [makeVideo('BV1', '单机攻略', ['单机'])] }),
        makeUp(102, 'UP102', { videos: [makeVideo('BV2', '翻唱视频', ['翻唱'])] }),
      ],
      categories: [
        { name: '游戏', keywords: ['单机'] },
        { name: '音乐', keywords: ['翻唱'] },
      ],
    });
    host.platform.saveFile = async (filename, content) => {
      savedFiles.push({ filename, content });
      return { canceled: false, path: filename };
    };

    const classifier = useClassifier(host, vi.fn());
    await classifier.loadSaved();
    await classifier.runClassify();

    const resPanelHtml = await renderComp(
      StepResultPanel,
      {
        results: classifier.results.value,
        groups: classifier.groups.value,
        categories: classifier.parsedCategories.value,
        goneMode: 'group',
        notify: vi.fn(),
      },
      host
    );
    expect(resPanelHtml).toContain('导出结果 ▾');
    expect(resPanelHtml).not.toContain('>导出 JSON<');
    expect(resPanelHtml).not.toContain('>导出 CSV<');

    // 全量结果 + 子集结果导出均带 -uid1001-YYYY-MM-DD_HH-mm-ss
    await classifier.exportResultsCsv([classifier.results.value[0]!]);
    await classifier.exportResultsJson([classifier.results.value[0]!]);
    expect(savedFiles[0]!.filename).toMatch(/^bilifan-results-uid1001-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.csv$/);
    expect(savedFiles[0]!.content).toContain('UP101');
    expect(savedFiles[0]!.content).not.toContain('UP102');
    expect(savedFiles[1]!.filename).toMatch(UID_TS_RE);

    // 导出包与线上分组备份文件名带 UID 与精确到秒
    const actions = useHostActions({
      host,
      notify: vi.fn(),
      isBusy: () => false,
      onChannelUpdated: async () => true,
      onBundleImported: async () => {},
    });
    await actions.handleExportBundle();
    expect(savedFiles[2]!.filename).toMatch(/^bilifan-data-uid1001-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.json$/);

    const snaps = useGroupSnapshots(host, vi.fn());
    await snaps.exportOnlineBackup();
    expect(savedFiles[3]!.filename).toMatch(/^bilifan-groups-backup-uid1001-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.json$/);

    // 脱敏诊断日志采集与导出 .log
    appendDiagLog({
      level: 'err',
      scope: 'crawl',
      message: '请求失败 SESSDATA=secret_cookie_123 apiKey=sk-1234567890abcdef',
    });
    expect(listDiagLogs()[0]?.message).not.toContain('secret_cookie_123');
    expect(listDiagLogs()[0]?.message).not.toContain('sk-1234567890abcdef');

    const settings = useAppSettings({
      host,
      notify: vi.fn(),
      isBusy: () => false,
      onReloadWorkspace: async () => {},
      onChannelUpdated: async () => true,
      onSessionClearedToGuest: () => {},
    });
    await settings.exportDiagLogs(1001);
    const logFile = savedFiles[4]!;
    expect(logFile.filename).toMatch(/^bilifan-diag-uid1001-\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.log$/);
    expect(logFile.content).toContain('=== B站关注整理器 诊断日志 ===');
    expect(logFile.content).not.toContain('secret_cookie_123');

    const diagHtml = await renderComp(DiagModal, { open: true, loading: false, steps: [], error: '' });
    expect(diagHtml).toContain('导出最近日志');
  });
});
