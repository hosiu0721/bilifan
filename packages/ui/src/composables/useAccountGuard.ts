import { computed, ref, type Ref } from 'vue';
import type { AccountInfo, BiliRelationTag, StoredAccountEntry, UpSummary } from '@bilifan/host-contract';
import { isSpecialUp } from '@bilifan/core';
import type { OrigGroupOption } from '../components/StepCategoryPanel.vue';
import type { HostEnv } from '../context/host.js';

/**
 * useAccountGuard.ts — D27 跨号防误写守护与步骤 3 原分组统计辅助
 *
 * 铁律：严禁调用 setBusyState；仅追踪本地存储归属账号并提示确认。
 */
export interface BusyLabelInputs {
  crossBusy: boolean;
  crossFollowDone: number;
  crossFollowTotal: number;
  crossCapturing: boolean;
  crossLoadingDiff: boolean;
  snapshotBusy: 'capture' | 'restore' | null;
  writebackBusy: 'writeback' | 'undo' | null;
  crawlRunning: boolean;
  crawlDone: number;
  crawlTotal: number;
  tidsRunning: boolean;
  tidsDone: number;
  tidsTotal: number;
  syncing: boolean;
  fansRunning: boolean;
  inspectRunning: boolean;
  inspectDone: number;
  inspectTotal: number;
  searchingRemote: boolean;
}

export function formatBusyTaskLabel(s: BusyLabelInputs): string {
  if (s.crossBusy) return `正在跨号迁移（${s.crossFollowDone}/${s.crossFollowTotal}）`;
  if (s.crossCapturing) return '正在抓取源账号线上关注列表';
  if (s.crossLoadingDiff) return '正在对比目标账号关注列表';
  if (s.snapshotBusy === 'capture') return '正在抓取线上分组备份';
  if (s.snapshotBusy === 'restore') return '正在复原分组备份';
  if (s.writebackBusy === 'undo') return '正在撤销写回';
  if (s.writebackBusy === 'writeback') return '正在写回分组';
  if (s.crawlRunning) return `正在抓取（${s.crawlDone}/${s.crawlTotal}）`;
  if (s.tidsRunning) return `正在补分区（${s.tidsDone}/${s.tidsTotal}）`;
  if (s.syncing) return '正在同步关注列表';
  if (s.fansRunning) return `正在补粉丝数（${s.inspectDone}/${s.inspectTotal}）`;
  if (s.inspectRunning) return `正在检查重抓（${s.inspectDone}/${s.inspectTotal}）`;
  if (s.searchingRemote) return '正在从 B 站关注中搜索补充';
  return '';
}

export function useAccountGuard(
  host: HostEnv,
  currentAccount: Ref<AccountInfo | null>,
  ups: Ref<UpSummary[]>,
  existingGroups: Ref<BiliRelationTag[]>
) {
  const storedAccount = ref<AccountInfo | null>(null);
  const otherStoredAccounts = ref<StoredAccountEntry[]>([]);

  async function refreshStoredAccountsList(): Promise<StoredAccountEntry[]> {
    if (!host.storage.listStoredAccounts) {
      otherStoredAccounts.value = [];
      return [];
    }
    try {
      const [all, activeScope] = await Promise.all([
        host.storage.listStoredAccounts(),
        host.storage.getActiveAccountScope?.() ?? Promise.resolve(0),
      ]);
      const selfMid =
        Number(activeScope) > 0
          ? Math.trunc(Number(activeScope))
          : Number(storedAccount.value?.mid) || Number(currentAccount.value?.mid) || 0;
      const filtered = all.filter((a) => Number(a.mid) > 0 && Number(a.mid) !== selfMid);
      otherStoredAccounts.value = filtered;
      return filtered;
    } catch {
      otherStoredAccounts.value = [];
      return [];
    }
  }

  async function refreshStoredAccount(): Promise<AccountInfo | null> {
    const acc = await host.storage.getAccount();
    storedAccount.value = acc;
    await refreshStoredAccountsList();
    return acc;
  }

  async function updateStoredAccount(next: AccountInfo | null): Promise<void> {
    storedAccount.value = next;
    if (next) {
      await host.storage.setAccount(next);
    }
    await refreshStoredAccountsList();
  }

  const accountMismatch = computed(() =>
    Boolean(
      storedAccount.value?.mid &&
        currentAccount.value?.mid &&
        Number(storedAccount.value.mid) !== Number(currentAccount.value.mid)
    )
  );

  function confirmAccountAction(actionLabel: string): boolean {
    if (!accountMismatch.value) return true;
    const src = storedAccount.value;
    const cur = currentAccount.value;
    const msg =
      `跨号防误写提醒：当前本地库数据属于账号「${src?.uname || src?.mid} (${src?.mid})」，` +
      `但线上通道当前登录为「${cur?.uname || cur?.mid} (${cur?.mid})」。\n\n` +
      `确认继续执行「${actionLabel}」吗？如要同步迁移数据，建议使用顶部「开发者功能」。`;
    return typeof window === 'undefined' ? true : window.confirm(msg);
  }

  const origGroupOptions = computed<OrigGroupOption[]>(() => {
    const counts = new Map<number, number>();
    let specialCnt = 0;
    for (const u of ups.value) {
      const tag = Number(u.origTag) || 0;
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
      if (isSpecialUp(u)) specialCnt += 1;
    }
    const nameMap = new Map(existingGroups.value.map((g) => [Number(g.tagid), g.name]));
    const opts: OrigGroupOption[] = [{ tagid: 0, label: '默认分组 (0)', count: counts.get(0) ?? 0 }];
    if (specialCnt > 0) opts.push({ tagid: -10, label: '特别关注 (-10)', count: specialCnt });
    for (const [tagid, count] of counts) {
      if (tagid <= 0) continue;
      const name = nameMap.get(tagid);
      opts.push({ tagid, label: name ? `${name} (${tagid})` : `原分组 ${tagid}`, count });
    }
    return opts;
  });

  return {
    storedAccount,
    otherStoredAccounts,
    accountMismatch,
    origGroupOptions,
    refreshStoredAccount,
    refreshStoredAccountsList,
    updateStoredAccount,
    confirmAccountAction,
  };
}
