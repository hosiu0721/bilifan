import { computed, reactive, ref } from 'vue';
import type { AccountInfo, CrawlScope, FetchMode, NormalizedTarget, UpSummary, WorkPlanItem } from '@bilifan/host-contract';
import {
  appendDiagLog,
  isRiskCode,
  normalizeAvatarUrl,
  normalizeTarget,
  planAll,
  sleep,
  syncFollowingsAdaptive,
  TAG_LIMIT_BY_MODE,
} from '@bilifan/core';
import type { HostEnv } from '../context/host.js';
import {
  buildResumeWorkItems,
  clearCrawlResume,
  filterValidResumeBatch,
  markMidDoneInResume,
  readCrawlResume,
  resolveCrawlResumeKey,
  writeCrawlResume,
  type CrawlResumeBatch,
} from './crawlBatchResume.js';

export interface CrawlLogLine {
  id: number;
  time: string;
  level: 'info' | 'ok' | 'warn' | 'err';
  text: string;
}

export interface CrawlConfig {
  scope: CrawlScope;
  mode: FetchMode;
  speed: 'safe' | 'normal' | 'fast';
  recentN: number;
  hotN: number;
  limit: number;
  ttlHours: number;
  withInfo: boolean;
  withTname: boolean;
}

export const SPEED_GAP: Record<CrawlConfig['speed'], { gapMs: number; interval: number; concurrency: number }> = {
  safe: { gapMs: 1200, interval: 600, concurrency: 1 },
  normal: { gapMs: 300, interval: 280, concurrency: 2 },
  fast: { gapMs: 0, interval: 180, concurrency: 3 },
};

export function jitterMs(baseMs: number, ratio = 0.3): number {
  if (baseMs <= 0) return 0;
  const delta = (Math.random() * 2 - 1) * ratio * baseMs;
  return Math.max(0, Math.round(baseMs + delta));
}

export function batchRestMs(): number {
  return 2500 + Math.round(Math.random() * 2000);
}

export function useCrawler(
  host: HostEnv,
  notify: (msg: string, level?: 'info' | 'ok' | 'warn' | 'err') => void,
  onDataUpdated?: () => Promise<void> | void,
  isExternalBusy?: () => boolean,
  onStoredAccountChanged?: () => Promise<unknown> | unknown
) {
  const account = ref<AccountInfo | null>(null);
  const channelOk = ref(false);
  const channelText = ref('通道未检测');
  const ups = ref<UpSummary[]>([]);
  const followingsTotal = ref(0);
  const followingsTs = ref(0);
  const followingsTruncated = ref(false);
  const followingsWarning = ref('');

  const config = reactive<CrawlConfig>({
    scope: 'auto',
    mode: 'standard',
    speed: 'normal',
    recentN: 5,
    hotN: 5,
    limit: 0,
    ttlHours: 0,
    withInfo: true,
    withTname: false,
  });

  const running = ref(false);
  const syncing = ref(false);
  const tidsRunning = ref(false);
  const darkOverlay = ref(false);
  const stopFlag = ref(false);
  let runAbort: AbortController | null = null;
  const progress = reactive({ done: 0, total: 0, ok: 0, filled: 0, fail: 0, skipped: 0, phase: '就绪' });
  const tidsProgress = reactive({ done: 0, total: 0, ok: 0, fail: 0 });
  const logs = ref<CrawlLogLine[]>([]);
  let logSeq = 0;
  const activeScopeUid = ref(0);
  const storedAccountMid = ref(0);
  const resumeBatch = ref<CrawlResumeBatch | null>(null);
  const resumeCount = computed(() => resumeBatch.value?.remainingMids.length ?? 0);

  function currentResumeKey(): string {
    return resolveCrawlResumeKey(activeScopeUid.value, storedAccountMid.value || account.value?.mid);
  }

  function syncResumeState(): void {
    const key = currentResumeKey();
    const raw = readCrawlResume(key);
    const valid = filterValidResumeBatch(raw, ups.value);
    if (raw && !valid) clearCrawlResume(key);
    resumeBatch.value = valid;
  }

  function discardCrawlResume(silent = false): void {
    clearCrawlResume(currentResumeKey());
    if (activeScopeUid.value === 0 && account.value?.mid) {
      clearCrawlResume(resolveCrawlResumeKey(0, 0));
    }
    resumeBatch.value = null;
    if (!silent) notify('已放弃未完成的抓取续传批次', 'info');
  }

  /** 可立即取消的等待：点停止时通过 AbortController 毫秒级退出 */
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

  function addLog(text: string, level: CrawlLogLine['level'] = 'info'): void {
    const time = new Date().toTimeString().slice(0, 8);
    logs.value = [{ id: ++logSeq, time, level, text }, ...logs.value].slice(0, 120);
    if (level === 'warn' || level === 'err') {
      appendDiagLog({ level, scope: 'crawl', message: text });
    }
  }

  const stats = computed(() => {
    const list = ups.value;
    const withVideos = list.filter((u) => u.videoCount > 0).length;
    const videos = list.reduce((n, u) => n + (u.videoCount || 0), 0);
    const failed = list.filter((u) => u.status === 'fail').length;
    const noUpload = list.filter((u) => u.emptyKind === 'no-upload').length;
    const missingTids = list.filter((u) => u.videoCount > 0 && !(u.tids?.length)).length;
    return { ups: list.length, withVideos, videos, failed, noUpload, missingTids };
  });

  const planPreview = computed(() => {
    const target = normalizeTarget({
      mode: config.mode,
      recentN: config.recentN,
      hotN: config.hotN,
      withTname: config.withTname,
      withInfo: config.withInfo,
    });
    const ttl = config.scope === 'all' ? -1 : config.ttlHours;
    return planAll(ups.value, target, { ttlHours: ttl, limit: config.limit, scope: config.scope });
  });

  async function refreshLocal(): Promise<void> {
    const [acc, meta, list, scopeUid] = await Promise.all([
      host.storage.getAccount(),
      host.storage.getFollowingsMeta(),
      host.storage.listUps(),
      host.storage.getActiveAccountScope?.() ?? Promise.resolve(0),
    ]);
    activeScopeUid.value = Number(scopeUid) > 0 ? Math.trunc(Number(scopeUid)) : 0;
    storedAccountMid.value = Number(acc?.mid) > 0 ? Math.trunc(Number(acc?.mid)) : 0;
    account.value = acc ? { ...acc, face: normalizeAvatarUrl(acc.face) } : null;
    followingsTotal.value = meta?.total ?? list.length;
    followingsTs.value = meta?.ts ?? 0;
    followingsTruncated.value = Boolean(meta?.truncated);
    followingsWarning.value = meta?.warning ?? '';
    ups.value = list;
    syncResumeState();
  }

  async function checkChannel(): Promise<boolean> {
    channelText.value = '连接中…';
    try {
      const me = await host.channel.self();
      channelOk.value = !!me.isLogin;
      if (me.isLogin) {
        const info: AccountInfo = { mid: me.mid, uname: me.uname, face: normalizeAvatarUrl(me.face) };
        account.value = info;
        const stored = await host.storage.getAccount();
        if (!stored?.mid || ups.value.length === 0 || Number(stored.mid) === Number(info.mid)) {
          await host.storage.setAccount(info);
          storedAccountMid.value = Number(info.mid) > 0 ? Math.trunc(Number(info.mid)) : 0;
          await onStoredAccountChanged?.();
          syncResumeState();
        }
        channelText.value = me.csrf ? '通道就绪' : '通道就绪（缺 CSRF）';
      } else {
        channelText.value = '未登录 B 站';
      }
      return !!me.isLogin;
    } catch (e) {
      channelOk.value = false;
      channelText.value = '通道异常';
      addLog(`通道检查失败：${(e as Error).message}`, 'err');
      return false;
    }
  }

  async function syncFollowingsInternal(force = false): Promise<boolean> {
    const meta = await host.storage.getFollowingsMeta();
    const curUps = await host.storage.listUps();
    const cacheValid = !force && meta && meta.total > 0 && curUps.length > 0 && Date.now() - meta.ts < 24 * 3600e3;
    if (cacheValid) {
      addLog(`复用本地关注列表（共 ${curUps.length} 个 UP）`);
      return true;
    }
    const loggedIn = await checkChannel();
    if (!loggedIn) {
      notify('请先在浏览器中登录 B 站后再同步关注列表', 'warn');
      return false;
    }
    progress.phase = '正在拉取关注列表…';
    addLog('开始拉取关注列表…');
    const collected = await syncFollowingsAdaptive({
      ps: 50,
      delay: 420,
      shouldStop: () => stopFlag.value,
      sleep: async (ms) => {
        await waitAbortable(ms);
      },
      fetchFollowings: (opts) => host.channel.followings(opts),
      fetchGroups: () => host.channel.groups(),
      fetchTagMembers: (opts) => host.channel.relationTagMembers(opts),
      onProgress: ({ stage, page, got, total }) => {
        progress.phase = `${stage}第 ${page} 页（${got}/${total || '?'}）`;
      },
    });
    if (!collected.list.length) {
      notify('未拉取到任何关注，请检查 B 站登录态', 'err');
      return false;
    }
    await host.storage.syncFollowings(
      {
        total: collected.total || collected.list.length,
        pages: collected.pages,
        ts: Date.now(),
        ...(collected.truncated ? { truncated: true } : {}),
        ...(collected.warning ? { warning: collected.warning } : {}),
      },
      collected.list
    );
    await refreshLocal();
    addLog(`关注列表同步完成：${collected.list.length} 个 UP（${collected.pages} 页）`, 'ok');
    if (collected.warning) {
      addLog(collected.warning, 'warn');
      notify(collected.warning, 'warn');
    }
    return true;
  }

  function hasBusyTask(): boolean {
    if (syncing.value || running.value || tidsRunning.value) return true;
    if (isExternalBusy?.()) {
      notify('后台有其他任务正在运行，请先等待完成或停止', 'warn');
      return true;
    }
    return false;
  }

  /** 并发互斥 + 重置 stopFlag，避免连点重入或被上次停止标志秒断 */
  async function syncFollowings(force = false): Promise<boolean> {
    if (hasBusyTask()) return false;
    syncing.value = true;
    stopFlag.value = false;
    runAbort = new AbortController();
    try {
      return await syncFollowingsInternal(force);
    } finally {
      syncing.value = false;
      runAbort = null;
    }
  }

  function buildTarget(): NormalizedTarget {
    return normalizeTarget({
      mode: config.mode,
      recentN: config.recentN,
      hotN: config.hotN,
      withTname: config.withTname,
      withInfo: config.withInfo,
    });
  }

  async function runCrawlBatch(
    items: Array<{ up: UpSummary; plan: WorkPlanItem }>,
    target: NormalizedTarget,
    resumeKey: string,
    skippedCount: number
  ): Promise<void> {
    const speedCfg = SPEED_GAP[config.speed];
    await host.channel.config({ interval: speedCfg.interval, concurrency: speedCfg.concurrency });
    let activeMode: FetchMode = config.mode;
    Object.assign(progress, {
      done: 0,
      total: items.length,
      ok: 0,
      filled: 0,
      fail: 0,
      skipped: skippedCount,
      phase: items.length ? `计划抓取 ${items.length} 个 UP` : '全部已达标',
    });

    let failStreak = 0;
    for (const { up, plan } of items) {
      if (stopFlag.value) break;
      progress.phase = `处理 ${up.uname || up.mid}（${progress.done + 1}/${progress.total}）`;
      let breakAfterMark = false;
      try {
        if (plan.action === 'fill') {
          const videos = await host.storage.getVideos(up.mid);
          const res = await host.channel.fillUp({
            up: { ...up, videos },
            plan,
            target: { ...target, mode: activeMode, tagLimit: TAG_LIMIT_BY_MODE[activeMode] },
          });
          await host.storage.saveUpVideos(up.mid, {
            videos: res.videos,
            emptyKind: up.emptyKind ?? null,
            tids: res.tids,
            fans: res.fans,
            mode: activeMode,
            tagLimit: TAG_LIMIT_BY_MODE[activeMode],
            withTname: target.withTname,
          });
          progress.filled += 1;
          failStreak = 0;
          addLog(`补抓 ${up.uname}：+${res.filled.tags} 标签 / +${res.filled.list} 热门`, 'ok');
        } else {
          const res = await host.channel.upVideos({
            mid: up.mid,
            mode: activeMode,
            recentN: target.recentN,
            hotN: target.hotN,
            tagLimit: TAG_LIMIT_BY_MODE[activeMode],
            withTname: target.withTname,
            withFans: config.withInfo,
          });
          await host.storage.saveUpVideos(up.mid, {
            videos: res.videos,
            emptyKind: res.emptyKind ?? null,
            tids: res.tids,
            fans: res.fans,
            mode: activeMode,
            tagLimit: TAG_LIMIT_BY_MODE[activeMode],
            withTname: target.withTname,
          });
          progress.ok += 1;
          failStreak = 0;
          addLog(`抓取 ${up.uname}：${res.videos.length} 个视频`, 'ok');
        }
      } catch (e) {
        const err = e as { code?: number; message?: string };
        progress.fail += 1;
        failStreak += 1;
        await host.storage.failUp(up.mid, err?.message ?? String(e), err?.code);
        addLog(`失败 ${up.uname}：${err?.message ?? String(e)}`, 'err');

        if (isRiskCode(err?.code)) {
          if (activeMode !== 'lite') {
            activeMode = 'lite';
            addLog('触发风控，自动降级为省流模式并冷却 8 秒', 'warn');
          }
          if (!(await waitAbortable(8000))) breakAfterMark = true;
        } else if (failStreak >= 5) {
          addLog('连续失败 5 次，自动暂停抓取，避免持续触发风控', 'warn');
          breakAfterMark = true;
        }
      }

      resumeBatch.value = markMidDoneInResume(resumeKey, up.mid);
      progress.done += 1;
      if (breakAfterMark) break;

      if (progress.done % 5 === 0) await refreshLocal();
      if (!stopFlag.value && items.length > 30 && progress.done % 25 === 0 && progress.done < items.length) {
        const rest = batchRestMs();
        progress.phase = `已处理 ${progress.done} 个 UP，短歇 ${(rest / 1000).toFixed(1)}s 防风控…`;
        addLog(progress.phase, 'info');
        if (!(await waitAbortable(rest))) break;
      } else if (!stopFlag.value && speedCfg.gapMs > 0) {
        if (!(await waitAbortable(jitterMs(speedCfg.gapMs, 0.3)))) break;
      }
    }

    await refreshLocal();
    if (progress.ok + progress.filled > 0) await onDataUpdated?.();
    progress.phase = stopFlag.value ? '已手动停止' : `抓取完成（成功 ${progress.ok + progress.filled}，失败 ${progress.fail}）`;
    appendDiagLog({
      level: progress.fail > 0 ? 'warn' : 'ok',
      scope: 'crawl',
      message: `${progress.phase}（总数 ${progress.total}）`,
    });
    notify(progress.phase, progress.fail > 0 ? 'warn' : 'ok');
  }

  async function startCrawl(): Promise<void> {
    if (hasBusyTask()) return;
    stopFlag.value = false;
    running.value = true;
    runAbort = new AbortController();
    await host.platform.setKeepAwake?.(true);
    try {
      if (!ups.value.length) {
        const okSync = await syncFollowingsInternal(false);
        if (!okSync || stopFlag.value) return;
      } else {
        const loggedIn = await checkChannel();
        if (!loggedIn) return;
      }

      const target = buildTarget();
      const ttl = config.scope === 'all' ? -1 : config.ttlHours;
      const planned = planAll(ups.value, target, { ttlHours: ttl, limit: config.limit, scope: config.scope });

      addLog(planned.stats.summary);
      if (!planned.items.length) {
        Object.assign(progress, {
          done: 0,
          total: 0,
          ok: 0,
          filled: 0,
          fail: 0,
          skipped: planned.stats.skip,
          phase: '全部已达标',
        });
        notify('当前范围内没有需要抓取的 UP', 'info');
        return;
      }

      const resumeKey = currentResumeKey();
      resumeBatch.value = writeCrawlResume(resumeKey, {
        remainingMids: planned.items.map((i) => i.up.mid),
        totalPlanned: planned.items.length,
        updatedAt: Date.now(),
      });
      await runCrawlBatch(planned.items, target, resumeKey, planned.stats.skip);
    } finally {
      running.value = false;
      darkOverlay.value = false;
      runAbort = null;
      await host.platform.setKeepAwake?.(false);
    }
  }

  async function resumeCrawl(): Promise<void> {
    if (hasBusyTask()) return;
    syncResumeState();
    const batch = resumeBatch.value;
    if (!batch?.remainingMids.length) {
      notify('当前没有可继续的未完成抓取批次', 'info');
      return;
    }

    stopFlag.value = false;
    running.value = true;
    runAbort = new AbortController();
    await host.platform.setKeepAwake?.(true);
    try {
      const loggedIn = await checkChannel();
      if (!loggedIn) return;

      const target = buildTarget();
      const items = buildResumeWorkItems(batch.remainingMids, ups.value, target, config.scope, config.ttlHours);
      if (!items.length) {
        discardCrawlResume(true);
        notify('挂起批次中的 UP 已不存在，已清除续抓记录', 'info');
        return;
      }

      const resumeKey = currentResumeKey();
      resumeBatch.value = writeCrawlResume(resumeKey, {
        remainingMids: items.map((i) => i.up.mid),
        totalPlanned: batch.totalPlanned,
        updatedAt: Date.now(),
      });
      addLog(`继续上次抓取：剩余 ${items.length} 个 UP（原计划 ${batch.totalPlanned} 个）`);
      await runCrawlBatch(items, target, resumeKey, 0);
    } finally {
      running.value = false;
      darkOverlay.value = false;
      runAbort = null;
      await host.platform.setKeepAwake?.(false);
    }
  }

  function stopCrawl(): void {
    stopFlag.value = true;
    runAbort?.abort();
    progress.phase = '正在停止…';
  }

  async function fillMissingTids(): Promise<void> {
    if (hasBusyTask()) return;
    const todo = ups.value.filter((u) => u.videoCount > 0 && !(u.tids?.length));
    if (!todo.length) {
      notify('所有有视频的 UP 都已有分区分布', 'info');
      return;
    }
    stopFlag.value = false;
    tidsRunning.value = true;
    runAbort = new AbortController();
    Object.assign(tidsProgress, { done: 0, total: todo.length, ok: 0, fail: 0 });
    try {
      let streak = 0;
      for (const up of todo) {
        if (stopFlag.value) break;
        try {
          const r = await host.channel.upTids({ mid: up.mid });
          if (r.tids.length) {
            await host.storage.saveUpTids(up.mid, r.tids);
            tidsProgress.ok += 1;
            streak = 0;
          } else {
            tidsProgress.fail += 1;
            streak += 1;
          }
        } catch (e) {
          tidsProgress.fail += 1;
          streak += 1;
          if (isRiskCode((e as { code?: number })?.code) || streak >= 5) {
            addLog(`补分区中止：${(e as Error).message}`, 'warn');
            break;
          }
        }
        tidsProgress.done += 1;
        if (!stopFlag.value) {
          if (!(await waitAbortable(500))) break;
        }
      }
      await refreshLocal();
      if (tidsProgress.ok > 0) await onDataUpdated?.();
      notify(
        stopFlag.value
          ? `补分区已停止：完成 ${tidsProgress.ok}/${tidsProgress.total}`
          : `补分区结束：成功 ${tidsProgress.ok}/${tidsProgress.total}`,
        'ok'
      );
    } finally {
      tidsRunning.value = false;
      runAbort = null;
    }
  }

  return {
    account,
    channelOk,
    channelText,
    ups,
    followingsTotal,
    followingsTs,
    followingsTruncated,
    followingsWarning,
    config,
    running,
    syncing,
    tidsRunning,
    darkOverlay,
    progress,
    tidsProgress,
    logs,
    stats,
    planPreview,
    resumeBatch,
    resumeCount,
    refreshLocal,
    checkChannel,
    syncFollowings,
    startCrawl,
    resumeCrawl,
    discardCrawlResume,
    stopCrawl,
    fillMissingTids,
  };
}
