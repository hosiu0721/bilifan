import { computed, reactive, ref } from 'vue';
import type { UpSummary } from '@bilifan/host-contract';
import { isRiskCode, sleep, TAG_LIMIT_BY_MODE } from '@bilifan/core';
import type { HostEnv } from '../context/host.js';
import { SPEED_GAP, batchRestMs, jitterMs, type CrawlConfig, type useCrawler } from './useCrawler.js';

export type InspectFilter = 'all' | 'videos' | 'no-upload' | 'fail' | 'pending' | 'no-fans' | 'special';

export const RISK_COOLDOWN_MS = 25000;

export function estimateUpRequests(
  count: number,
  config: Pick<CrawlConfig, 'mode' | 'withInfo' | 'withTname' | 'recentN' | 'hotN'>
): number {
  if (count <= 0) return 0;
  const listCalls = config.mode === 'lite' ? 1 : 2;
  const tagCalls = TAG_LIMIT_BY_MODE[config.mode] ?? 5;
  const infoCalls = config.withInfo ? 1 : 0;
  const tnameCalls = config.withTname ? Math.min(10, (config.recentN || 5) + (config.hotN || 5)) : 0;
  return count * (listCalls + tagCalls + infoCalls + tnameCalls);
}

/**
 * useInspectActions.ts — 「2. 数据检查」验收动作（D14）
 *
 * 铁律：绝不直接调用 setBusyState，仅暴露 running / fansRunning 供 WorkbenchApp.vue 单一 watch 聚合同步。
 */
export function useInspectActions(
  host: HostEnv,
  crawler: ReturnType<typeof useCrawler>,
  notify: (msg: string, level?: 'info' | 'ok' | 'warn' | 'err') => void,
  onDataUpdated?: () => Promise<void> | void,
  isExternalBusy?: () => boolean
) {
  const filter = ref<InspectFilter>('all');
  const searchQuery = ref('');
  const selectedMids = ref<Set<number>>(new Set());
  const running = ref(false);
  const fansRunning = ref(false);
  const searchingRemote = ref(false);
  const activeMid = ref<number | null>(null);
  const stopFlag = ref(false);
  let runAbort: AbortController | null = null;
  const progress = reactive({ done: 0, total: 0, ok: 0, fail: 0, phase: '就绪' });

  const anyBusy = () =>
    running.value ||
    fansRunning.value ||
    searchingRemote.value ||
    crawler.running.value ||
    crawler.syncing.value ||
    crawler.tidsRunning.value ||
    Boolean(isExternalBusy?.());

  async function waitAbortable(ms: number): Promise<boolean> {
    if (ms <= 0) return !stopFlag.value;
    if (stopFlag.value || runAbort?.signal.aborted) return false;
    try {
      await sleep(ms, runAbort?.signal);
      return !stopFlag.value;
    } catch {
      return false;
    }
  }

  const isPending = (u: UpSummary) => !u.fetchedAt && u.status !== 'fail' && u.emptyKind !== 'no-upload';

  const counts = computed(() => {
    const list = crawler.ups.value;
    return {
      all: list.length,
      videos: list.filter((u) => u.videoCount > 0).length,
      noUpload: list.filter((u) => u.emptyKind === 'no-upload').length,
      fail: list.filter((u) => u.status === 'fail').length,
      pending: list.filter(isPending).length,
      noFans: list.filter((u) => u.fans == null).length,
      special: list.filter((u) => Boolean(u.special || u.origTag === -10)).length,
    };
  });

  const filteredUps = computed(() => {
    const kw = searchQuery.value.trim().toLowerCase();
    return crawler.ups.value.filter((u) => {
      if (filter.value === 'videos' && u.videoCount <= 0) return false;
      if (filter.value === 'no-upload' && u.emptyKind !== 'no-upload') return false;
      if (filter.value === 'fail' && u.status !== 'fail') return false;
      if (filter.value === 'pending' && !isPending(u)) return false;
      if (filter.value === 'no-fans' && u.fans != null) return false;
      if (filter.value === 'special' && !(u.special || u.origTag === -10)) return false;
      if (!kw) return true;
      return (
        u.uname.toLowerCase().includes(kw) ||
        (u.sign || '').toLowerCase().includes(kw) ||
        (u.tids ?? []).some((t) => t.name.toLowerCase().includes(kw)) ||
        (u.error || '').toLowerCase().includes(kw) ||
        String(u.mid).includes(kw)
      );
    });
  });

  async function pullSingleUp(up: UpSummary): Promise<'ok' | 'empty'> {
    const cfg = crawler.config;
    const tagLimit = TAG_LIMIT_BY_MODE[cfg.mode] ?? 5;
    const res = await host.channel.upVideos({
      mid: up.mid,
      mode: cfg.mode,
      recentN: cfg.recentN,
      hotN: cfg.hotN,
      tagLimit,
      withTname: cfg.withTname,
      withFans: cfg.withInfo,
    });
    await host.storage.saveUpVideos(up.mid, {
      videos: res.videos,
      emptyKind: res.emptyKind ?? null,
      tids: res.tids,
      fans: res.fans,
      mode: cfg.mode,
      tagLimit,
      withTname: cfg.withTname,
    });
    return res.emptyKind === 'no-upload' ? 'empty' : 'ok';
  }

  async function refetchOne(up: UpSummary): Promise<boolean> {
    if (anyBusy()) return false;
    stopFlag.value = false;
    running.value = true;
    activeMid.value = up.mid;
    runAbort = new AbortController();
    Object.assign(progress, { done: 0, total: 1, ok: 0, fail: 0, phase: `正在重抓 ${up.uname || up.mid}` });
    try {
      const speedCfg = SPEED_GAP[crawler.config.speed];
      await host.channel.config({ interval: speedCfg.interval, concurrency: speedCfg.concurrency });
      const kind = await pullSingleUp(up);
      progress.ok = 1;
      progress.done = 1;
      await crawler.refreshLocal();
      await onDataUpdated?.();
      notify(kind === 'empty' ? `${up.uname}：确认无投稿` : `重抓 ${up.uname} 完成`, 'ok');
      progress.phase = '重抓完成';
      return true;
    } catch (e) {
      const err = e as { code?: number; message?: string };
      progress.fail = 1;
      progress.done = 1;
      await host.storage.failUp(up.mid, err?.message ?? String(e), err?.code);
      await crawler.refreshLocal();
      notify(`重抓失败：${err?.message ?? String(e)}`, 'err');
      progress.phase = '重抓失败';
      return false;
    } finally {
      running.value = false;
      activeMid.value = null;
      runAbort = null;
    }
  }

  async function refetchFiltered(list = filteredUps.value): Promise<void> {
    if (anyBusy()) return;
    if (!list.length) {
      notify('当前筛选结果为空，无需重抓', 'info');
      return;
    }
    stopFlag.value = false;
    running.value = true;
    runAbort = new AbortController();

    const hasFailed = filter.value === 'fail' || list.some((u) => u.status === 'fail');
    const effectiveSpeed = hasFailed && crawler.config.speed === 'fast' ? 'normal' : crawler.config.speed;
    if (effectiveSpeed !== crawler.config.speed) {
      notify('批量重抓含失败项，已自动将请求速度钳制为「标准」以防风控', 'warn');
    }
    const speedCfg = SPEED_GAP[effectiveSpeed];
    Object.assign(progress, { done: 0, total: list.length, ok: 0, fail: 0, phase: `准备重抓 ${list.length} 个 UP…` });

    try {
      await host.channel.config({ interval: speedCfg.interval, concurrency: speedCfg.concurrency });
      let failStreak = 0;
      for (const up of list) {
        if (stopFlag.value) break;
        activeMid.value = up.mid;
        progress.phase = `重抓 ${up.uname || up.mid}（${progress.done + 1}/${progress.total}）`;
        try {
          await pullSingleUp(up);
          progress.ok += 1;
          failStreak = 0;
        } catch (e) {
          const err = e as { code?: number; message?: string };
          progress.fail += 1;
          failStreak += 1;
          await host.storage.failUp(up.mid, err?.message ?? String(e), err?.code);
          if (isRiskCode(err?.code)) {
            if (failStreak >= 5) {
              notify('连续触发风控 5 次，已熔断停止批量重抓', 'warn');
              break;
            }
            progress.phase = `触发风控（${err.code}），冷却 25 秒…`;
            notify(progress.phase, 'warn');
            if (!(await waitAbortable(RISK_COOLDOWN_MS))) break;
          } else if (failStreak >= 5) {
            notify('连续失败 5 次，已熔断停止批量重抓', 'warn');
            break;
          }
        }
        progress.done += 1;
        if (progress.done % 5 === 0) await crawler.refreshLocal();
        if (!stopFlag.value && list.length > 30 && progress.done % 25 === 0 && progress.done < list.length) {
          const rest = batchRestMs();
          progress.phase = `已重抓 ${progress.done} 个，短歇 ${(rest / 1000).toFixed(1)}s…`;
          if (!(await waitAbortable(rest))) break;
        } else if (!stopFlag.value && speedCfg.gapMs > 0) {
          if (!(await waitAbortable(jitterMs(speedCfg.gapMs, 0.3)))) break;
        }
      }
      await crawler.refreshLocal();
      if (progress.ok > 0) await onDataUpdated?.();
      progress.phase = stopFlag.value ? '已停止重抓' : `重抓完成（成功 ${progress.ok}，失败 ${progress.fail}）`;
      notify(progress.phase, progress.fail > 0 ? 'warn' : 'ok');
    } finally {
      running.value = false;
      activeMid.value = null;
      runAbort = null;
    }
  }

  async function fillMissingFans(): Promise<void> {
    if (anyBusy()) return;
    const todo = crawler.ups.value.filter((u) => u.fans == null);
    if (!todo.length) {
      notify('所有 UP 主均已有粉丝数', 'info');
      return;
    }
    stopFlag.value = false;
    fansRunning.value = true;
    runAbort = new AbortController();
    const speedCfg = SPEED_GAP[crawler.config.speed];
    Object.assign(progress, { done: 0, total: todo.length, ok: 0, fail: 0, phase: `开始补全粉丝数（${todo.length} 人）…` });

    try {
      await host.channel.config({ interval: speedCfg.interval, concurrency: speedCfg.concurrency });
      let failStreak = 0;
      for (const up of todo) {
        if (stopFlag.value) break;
        activeMid.value = up.mid;
        progress.phase = `补粉丝数 ${up.uname || up.mid}（${progress.done + 1}/${progress.total}）`;
        try {
          const r = await host.channel.upFans({ mid: up.mid });
          if (r.fans != null) {
            await host.storage.saveUpFans(up.mid, r.fans);
            progress.ok += 1;
            failStreak = 0;
          } else {
            progress.fail += 1;
            failStreak += 1;
          }
        } catch (e) {
          const err = e as { code?: number };
          progress.fail += 1;
          failStreak += 1;
          if (isRiskCode(err?.code)) {
            if (failStreak >= 5) {
              notify('补粉丝数连续风控 5 次，已熔断停止', 'warn');
              break;
            }
            progress.phase = `补粉丝数触发风控（${err.code}），冷却 25 秒…`;
            if (!(await waitAbortable(RISK_COOLDOWN_MS))) break;
          } else if (failStreak >= 5) {
            notify('补粉丝数连续失败 5 次，已熔断停止', 'warn');
            break;
          }
        }
        progress.done += 1;
        if (progress.done % 10 === 0) await crawler.refreshLocal();
        if (!stopFlag.value && todo.length > 30 && progress.done % 25 === 0 && progress.done < todo.length) {
          const rest = batchRestMs();
          progress.phase = `已补粉丝 ${progress.done} 个，短歇 ${(rest / 1000).toFixed(1)}s…`;
          if (!(await waitAbortable(rest))) break;
        } else if (!stopFlag.value) {
          if (!(await waitAbortable(jitterMs(Math.max(150, speedCfg.gapMs), 0.3)))) break;
        }
      }
      await crawler.refreshLocal();
      if (progress.ok > 0) await onDataUpdated?.();
      progress.phase = stopFlag.value ? '已停止补粉丝数' : `补粉丝数完成（成功 ${progress.ok}，失败 ${progress.fail}）`;
      notify(progress.phase, progress.fail > 0 ? 'warn' : 'ok');
    } finally {
      fansRunning.value = false;
      activeMid.value = null;
      runAbort = null;
    }
  }

  async function searchRemoteFollowings(keyword = searchQuery.value): Promise<number> {
    const q = keyword.trim();
    if (!q) {
      notify('请先输入要检索的 UP 名称关键词', 'warn');
      return 0;
    }
    if (anyBusy()) {
      if (!searchingRemote.value) notify('后台有其他任务正在运行，请先等待完成或停止', 'warn');
      return 0;
    }
    searchingRemote.value = true;
    try {
      const beforeMids = new Set(crawler.ups.value.map((u) => u.mid));
      const res = await host.channel.followingsSearch({ name: q, pn: 1, ps: 50 });
      if (!res.list.length) {
        notify(`B 站关注中未搜到「${q}」`, 'info');
        return 0;
      }
      await host.storage.upsertFollowings(res.list);
      await crawler.refreshLocal();
      const added = res.list.filter((u) => !beforeMids.has(Number(u.mid))).length;
      notify(`从 B 站关注搜到 ${res.list.length} 人（新增补入 ${added} 人）`, 'ok');
      return res.list.length;
    } catch (e) {
      notify(`关注检索失败：${(e as Error).message}`, 'err');
      return 0;
    } finally {
      searchingRemote.value = false;
    }
  }

  function toggleSelect(mid: number): void {
    const next = new Set(selectedMids.value);
    if (next.has(mid)) next.delete(mid);
    else next.add(mid);
    selectedMids.value = next;
  }

  function selectFiltered(): void {
    const next = new Set(selectedMids.value);
    for (const u of filteredUps.value) next.add(u.mid);
    selectedMids.value = next;
  }

  function clearSelected(): void {
    selectedMids.value = new Set();
  }

  function stop(): void {
    stopFlag.value = true;
    runAbort?.abort();
    progress.phase = '正在停止…';
  }

  return {
    filter,
    searchQuery,
    selectedMids,
    running,
    fansRunning,
    searchingRemote,
    activeMid,
    progress,
    counts,
    filteredUps,
    estimateRequests: (list: UpSummary[]) => estimateUpRequests(list.length, crawler.config),
    toggleSelect,
    selectFiltered,
    clearSelected,
    refetchOne,
    refetchFiltered,
    fillMissingFans,
    searchRemoteFollowings,
    stop,
  };
}
