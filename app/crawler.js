/**
 * crawler.js — 可续跑的抓取引擎
 *
 * 与浏览器插件版的根本区别：**任务不依赖任何页面存活**。
 * 队列不单独存文件，而是每次从 store 里推导「还缺数据的 UP」，
 * 所以进程被关掉、机器重启，再启动就是接着跑，不需要额外的断点文件。
 */

const DEFAULT_COOLDOWN = 90_000;

function withTimeout(promise, ms, message, signal) {
  if (signal?.aborted) {
    return Promise.reject(Object.assign(new Error('用户已停止'), { code: -991, aborted: true }));
  }
  let timer;
  let onAbort;
  const guards = [
    new Promise((_, rej) => {
      timer = setTimeout(() => rej(Object.assign(new Error(message), { code: -992 })), ms);
    }),
  ];
  if (signal) {
    guards.push(
      new Promise((_, rej) => {
        onAbort = () => rej(Object.assign(new Error('用户已停止'), { code: -991, aborted: true }));
        signal.addEventListener('abort', onAbort, { once: true });
      })
    );
  }
  return Promise.race([promise, ...guards]).finally(() => {
    clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    Promise.resolve(promise).catch(() => {});
  });
}

export function createCrawler({
  store,
  fetchUp,
  fillUp,
  planAll,
  normalizeTarget,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  log = () => {},
  now = () => Date.now(),
  perUpTimeout = Number(process.env.BF_UP_TIMEOUT || 60_000),
  cooldownMs = Number(process.env.BF_COOLDOWN || DEFAULT_COOLDOWN),
  maxConsecutiveFail = 6,
} = {}) {
  const state = {
    running: false,
    phase: 'idle', // idle | crawling | cooling | stopped | done | aborted
    total: 0,
    done: 0,
    ok: 0,
    fail: 0,
    current: '',
    coolingUntil: 0,
    lastError: '',
    startedAt: 0,
    finishedAt: 0,
    liteMode: false,
    concurrency: 2,
    filled: 0, // 补抓完成的个数
    newOnes: 0, // 从没抓过的
    retried: 0, // 重试上次失败的
    refetched: 0, // 主动重抓（强制/过期）
    addedTags: 0,
    plan: null, // 本次计划摘要
  };

  let stopFlag = false;
  let runAbort = null;
  let cursor = 0;
  let list = [];

  function snapshot() {
    const cooling = state.coolingUntil > now() ? Math.ceil((state.coolingUntil - now()) / 1000) : 0;
    return {
      ...state,
      cooling,
      elapsed: state.startedAt ? Math.round((now() - state.startedAt) / 1000) : 0,
      remaining: Math.max(0, state.total - state.done),
    };
  }

  function stop() {
    stopFlag = true;
    // P1-18：立即中止在途等待与单 UP 调用，不再等满 perUpTimeout（60s）
    runAbort?.abort();
    if (state.phase === 'crawling' || state.phase === 'cooling') state.phase = 'stopped';
    return snapshot();
  }

  /**
   * @param {object} opts
   * @param {number} [opts.concurrency] 同时在跑的 UP 数
   * @param {number} [opts.maxUps] 本次最多抓多少个，0 = 全部待抓
   * @param {number} [opts.ttlHours] 缓存有效期，超过则重抓
   * @param {'lite'|'standard'|'full'} [opts.mode] 抓取强度
   * @param {number[]} [opts.mids] 只抓这些 mid（可选）
   */
  async function run({ concurrency = 2, maxUps = 0, ttlHours = 0, mode = 'standard', withTname = false, withInfo = false, tagLimit, recentN = 5, hotN = 5, mids = null, gapMs = 0, scope = 'auto' } = {}) {
    if (state.running) return snapshot();

    // 计划由纯函数算：有数据的只补缺口，没数据的才全抓
    const target = normalizeTarget({ mode, recentN, hotN, withTname, withInfo, tagLimit });
    const planned = planAll(store.listUps(), target, { ttlHours, limit: maxUps, mids, scope });
    const pending = planned.items;
    list = pending;
    cursor = 0;
    stopFlag = false;
    runAbort = new AbortController();
    const { signal } = runAbort;

    const sleepAbortable = (ms) => {
      if (stopFlag || signal.aborted) return Promise.resolve();
      let onAbort;
      const p = Promise.resolve(sleep(ms));
      return Promise.race([
        p,
        new Promise((res) => {
          onAbort = () => res();
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]).finally(() => {
        if (onAbort) signal.removeEventListener('abort', onAbort);
        p.catch(() => {});
      });
    };

    Object.assign(state, {
      running: pending.length > 0,
      phase: pending.length ? 'crawling' : 'done',
      total: pending.length,
      done: 0,
      ok: 0,
      fail: 0,
      current: '',
      coolingUntil: 0,
      lastError: '',
      startedAt: now(),
      finishedAt: 0,
      liteMode: false,
      concurrency: Math.max(1, Math.min(4, concurrency)),
      filled: 0,
      newOnes: 0,
      retried: 0,
      refetched: 0,
      addedTags: 0,
      plan: planned.stats,
    });

    if (!pending.length) {
      state.finishedAt = now();
      return snapshot();
    }

    const tagLimitOf = (m) => (m === 'lite' ? 2 : m === 'standard' ? 5 : 10);
    let consecutiveFail = 0;
    let aborted = false;

    // P1-17：全局节流器，保证并发 worker 下任意两次 UP 抓取的起点间隔 >= gapMs，
    // 避免 concurrency=2/3 把实际请求密度放大为 concurrency 倍
    let nextSlotAt = null;
    const waitGlobalGap = async () => {
      if (!(gapMs > 0) || stopFlag) return;
      const t = now();
      if (nextSlotAt === null) {
        nextSlotAt = t + gapMs;
        return;
      }
      const wait = nextSlotAt > t ? nextSlotAt - t : 0;
      nextSlotAt = Math.max(t, nextSlotAt) + gapMs;
      if (wait > 0) await sleepAbortable(wait);
    };

    const worker = async () => {
      while (!stopFlag) {
        if (state.coolingUntil > now()) {
          state.phase = 'cooling';
          await sleepAbortable(500);
          continue;
        }
        if (state.phase === 'cooling') state.phase = 'crawling';

        const i = cursor++;
        if (i >= list.length) return;
        await waitGlobalGap();
        if (stopFlag) return;

        const item = list[i];
        const up = item.up;
        state.current = up.uname;

        const effMode = state.liteMode ? 'lite' : mode;
        try {
          if (item.plan.action === 'fill') {
            // 补抓：只补标签/分区/热门池，不动已有视频。
            // ⚠️ 必须先把视频取出来：主库只有摘要，视频在分片里。
            // 之前这里直接传 up（摘要对象，videos 是 undefined），fill 拼出空数组，
            // 写回时把已有分片整个覆盖成 [] —— 一次全量补抓就把 13250 个视频清空了。
            const full = { ...up, videos: store.getVideos(up.mid) };
            const r = await withTimeout(
              fillUp(full, item.plan, target, { signal }),
              perUpTimeout,
              `单个 UP 超过 ${Math.round(perUpTimeout / 1000)}s`,
              signal
            );
            store.saveUpVideos(up.mid, {
              ...r,
              mode: effMode,
              tagLimit: tagLimitOf(effMode),
              withTname: target.withTname,
            });
            state.filled += 1;
            state.addedTags += r.filled?.tags ?? 0;
            consecutiveFail = 0;
          } else {
            const r = await withTimeout(
              fetchUp(up.mid, {
                mode: effMode,
                tagLimit: tagLimitOf(effMode),
                recentN: target.recentN,
                hotN: target.hotN,
                withTname: target.withTname,
                signal,
              }),
              perUpTimeout,
              `单个 UP 超过 ${Math.round(perUpTimeout / 1000)}s`,
              signal
            );
            store.saveUpVideos(up.mid, {
              ...r,
              mode: effMode,
              tagLimit: tagLimitOf(effMode),
              withTname: target.withTname,
            });
            state.ok += 1;
            if (item.plan.reason === 'new') state.newOnes += 1;
            else if (item.plan.reason === 'retry-failed' || item.plan.reason === 'empty') state.retried += 1;
            else state.refetched += 1;
            consecutiveFail = 0;
          }
        } catch (e) {
          // 用户主动停止打断的在途 UP 不算失败，保持待抓态留待下次续跑（P1-18）
          if (e?.aborted || (stopFlag && e?.code === -991)) return;
          state.fail += 1;
          consecutiveFail += 1;
          state.lastError = `${up.uname}：${e.message}`;
          store.failUp(up.mid, e.message, e.code);
          log(`× ${up.uname}：${e.message}${e.code ? `（${e.code}）` : ''}`);

          if (e.code === -996) {
            // 单个 UP 的接口返空，是它自己的问题，不该让整批停下来
            consecutiveFail = 0;
          } else if (e.code === -412) {
            consecutiveFail = 0; // IP 级风控不算代码失败
            state.coolingUntil = now() + cooldownMs;
            state.phase = 'cooling';
            if (!state.liteMode) {
              state.liteMode = true;
              log(`触发 IP 风控，冷却 ${Math.round(cooldownMs / 1000)}s 并降级为省流模式`);
            } else {
              log(`触发 IP 风控，冷却 ${Math.round(cooldownMs / 1000)}s`);
            }
          } else if (consecutiveFail >= maxConsecutiveFail) {
            aborted = true;
            stopFlag = true;
            runAbort.abort();
            state.phase = 'aborted';
            log(`连续 ${consecutiveFail} 次失败，已停止：${e.message}`);
          }
        }
        state.done += 1;
        // 每 10 个 UP 主动落盘一次：防进程异常崩溃丢掉防抖窗口内的分片与进度（P1-25）
        if (state.done % 10 === 0) {
          try {
            store.flush?.();
          } catch {}
        }
      }
    };

    await Promise.all(Array.from({ length: state.concurrency }, worker));
    runAbort = null;

    try {
      store.flush?.();
    } catch {}
    state.running = false;
    state.finishedAt = now();
    if (!aborted) state.phase = stopFlag ? 'stopped' : 'done';
    return snapshot();
  }

  return { run, stop, snapshot, get state() { return state; } };
}
