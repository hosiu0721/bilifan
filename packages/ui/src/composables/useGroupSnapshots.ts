import { ref } from 'vue';
import type { GroupSnapshot, UpSummary } from '@bilifan/host-contract';
import {
  appendDiagLog,
  captureOnlineGroupSnapshot,
  formatExportFilename,
  restoreGroupSnapshot,
  sleep,
  validateGroupSnapshot,
} from '@bilifan/core';
import type { HostEnv } from '../context/host.js';

/**
 * useGroupSnapshots.ts — B 站线上分组快照备份与零删组复原（D21）
 *
 * 铁律：绝不直接调用 setBusyState，仅暴露 busy 供 WorkbenchApp.vue 单一 watch 聚合同步。
 */
export function useGroupSnapshots(
  host: HostEnv,
  notify: (msg: string, level?: 'info' | 'ok' | 'warn' | 'err') => void,
  isExternalBusy?: () => boolean
) {
  const busy = ref<'capture' | 'restore' | null>(null);
  const snapshots = ref<GroupSnapshot[]>([]);
  const restoreLogs = ref<string[]>([]);

  function checkExternalBusy(): boolean {
    if (isExternalBusy?.()) {
      notify('后台有其他任务正在运行，请先等待完成或停止', 'warn');
      return true;
    }
    return false;
  }

  async function loadHistory(): Promise<void> {
    snapshots.value = await host.storage.getGroupSnapshots();
  }

  async function captureAndSave(localUps: ReadonlyArray<UpSummary> = []): Promise<GroupSnapshot | null> {
    if (busy.value || checkExternalBusy()) return null;
    busy.value = 'capture';
    try {
      const snap = await captureOnlineGroupSnapshot(
        {
          self: () => host.channel.self(),
          groups: () => host.channel.groups(),
          relationTagMembers: (opts) => host.channel.relationTagMembers(opts),
          sleep: (ms) => sleep(ms),
        },
        localUps
      );
      await host.storage.saveGroupSnapshot(snap);
      await loadHistory();
      return snap;
    } catch (e) {
      appendDiagLog({ level: 'err', scope: 'snapshot', message: `获取线上分组快照失败: ${(e as Error).message}` });
      notify(`获取线上分组快照失败：${(e as Error).message}`, 'err');
      return null;
    } finally {
      busy.value = null;
    }
  }

  async function exportOnlineBackup(localUps: ReadonlyArray<UpSummary> = []): Promise<boolean> {
    const snap = await captureAndSave(localUps);
    if (!snap) return false;
    const scopeUid = (await host.storage.getActiveAccountScope?.()) ?? 0;
    const uid = Number(snap.me?.mid) > 0 ? Number(snap.me!.mid) : Number(scopeUid) || 0;
    const filename = formatExportFilename('bilifan-groups-backup', 'json', { uid });
    const res = await host.platform.saveFile(filename, JSON.stringify(snap, null, 2), 'application/json');
    if (!res.canceled) {
      appendDiagLog({ level: 'ok', scope: 'snapshot', message: `导出线上分组备份 ${filename}` });
      notify(`已导出线上分组备份：${snap.groups.length} 个分组、${snap.members.length} 位关注`, 'ok');
    }
    return true;
  }

  async function restoreFromSnapshot(snap: GroupSnapshot): Promise<boolean> {
    if (busy.value || checkExternalBusy()) return false;
    const msg =
      `确认从 ${snap.createdAt.slice(0, 19).replace('T', ' ')} 的备份复原 B 站关注分组吗？\n\n` +
      `涉及 ${snap.members.length} 位关注、${snap.groups.filter((g) => g.tagid > 0).length} 个自定义分组。\n` +
      `注意：复原绝不会自动删除任何现有分组，仅重建缺失的原分组并将成员移回备份时的分组与特别关注（-10）状态。`;
    if (typeof window !== 'undefined' && !window.confirm(msg)) {
      return false;
    }
    busy.value = 'restore';
    restoreLogs.value = [];
    try {
      const res = await restoreGroupSnapshot(snap, {
        groups: () => host.channel.groups(),
        createGroup: (name) => host.channel.createGroup({ name }),
        setGroup: (fids, tagid) => host.channel.setGroup({ fids, tagid }),
        sleep: (ms) => sleep(ms),
        onLog: (line) => {
          restoreLogs.value = [...restoreLogs.value, line];
        },
      });
      appendDiagLog({
        level: res.ok ? 'ok' : 'warn',
        scope: 'snapshot',
        message: res.ok
          ? `分组复原完成: 新建=${res.createdGroups} 移回=${res.moved}`
          : `分组复原中断: ${res.moved}/${res.total} ${res.error?.message ?? ''}`,
      });
      notify(
        res.ok
          ? `分组复原完成：新建缺失组 ${res.createdGroups} 个，移回 ${res.moved} 个 UP`
          : `分组复原中断（已移回 ${res.moved}/${res.total}）：${res.error?.message ?? ''}`,
        res.ok ? 'ok' : 'warn'
      );
      return res.ok;
    } catch (e) {
      appendDiagLog({ level: 'err', scope: 'snapshot', message: `分组复原失败: ${(e as Error).message}` });
      notify(`分组复原失败：${(e as Error).message}`, 'err');
      return false;
    } finally {
      busy.value = null;
    }
  }

  async function importAndRestoreFile(): Promise<boolean> {
    if (busy.value || checkExternalBusy()) return false;
    try {
      const picked = await host.platform.openJsonFile();
      if (picked.canceled || !picked.text) return false;
      const valid = validateGroupSnapshot(JSON.parse(picked.text));
      if (!valid.ok) {
        notify(valid.error, 'err');
        return false;
      }
      await host.storage.saveGroupSnapshot(valid.snapshot);
      await loadHistory();
      return await restoreFromSnapshot(valid.snapshot);
    } catch (e) {
      notify(`读取备份文件失败：${(e as Error).message}`, 'err');
      return false;
    }
  }

  return {
    busy,
    snapshots,
    restoreLogs,
    loadHistory,
    captureAndSave,
    exportOnlineBackup,
    restoreFromSnapshot,
    importAndRestoreFile,
  };
}
