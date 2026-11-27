/**
 * limiter.ts — BiliError、支持 AbortSignal 的 sleep / Limiter / runWithTimeout
 */

export class BiliError extends Error {
  readonly code: number;
  readonly path: string;

  constructor(code: number, message?: string, path = '') {
    super(message || `接口返回 ${code}`);
    this.name = 'BiliError';
    this.code = code;
    this.path = path;
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((r) => setTimeout(r, ms));
  if (signal.aborted) return Promise.reject(new BiliError(-995, '请求已中止', ''));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new BiliError(-995, '请求已中止', ''));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

interface QueueEntry {
  resolve: () => void;
}

/** 限速器：保证两次请求起点间隔 >= interval，限制并发，支持通过 AbortSignal 取消排队项 */
export class Limiter {
  interval: number;
  concurrency: number;
  private _last = 0;
  private _active = 0;
  private _queue: QueueEntry[] = [];

  constructor({ interval = 300, concurrency = 2 }: { interval?: number; concurrency?: number } = {}) {
    this.interval = interval;
    this.concurrency = Math.max(1, Number(concurrency) || 1);
  }

  private _drain(): void {
    while (this._active < this.concurrency && this._queue.length > 0) {
      const next = this._queue.shift();
      if (next) next.resolve();
    }
  }

  setOptions({ interval, concurrency }: { interval?: number; concurrency?: number }): void {
    if (interval != null) this.interval = interval;
    if (concurrency != null) {
      const prev = this.concurrency;
      this.concurrency = Math.max(1, Number(concurrency) || 1);
      if (this.concurrency > prev) this._drain();
    }
  }

  async run<T>(fn: () => Promise<T> | T, { signal }: { signal?: AbortSignal } = {}): Promise<T> {
    const abortErr = () => new BiliError(-995, '排队中的请求已中止', '');
    if (signal?.aborted) throw abortErr();

    // 必须用 while 复查：被唤醒恢复微任务时 _active 可能已被另一调用占回
    while (this._active >= this.concurrency) {
      if (signal?.aborted) throw abortErr();
      await new Promise<void>((resolve, reject) => {
        const entry: QueueEntry = { resolve: () => {} };
        const onAbort = () => {
          const idx = this._queue.indexOf(entry);
          if (idx >= 0) this._queue.splice(idx, 1);
          reject(abortErr());
        };
        entry.resolve = () => {
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        this._queue.push(entry);
      });
    }
    if (signal?.aborted) {
      this._drain();
      throw abortErr();
    }

    this._active++;
    try {
      const now = Date.now();
      const wait = Math.max(0, this._last + this.interval - now);
      this._last = now + wait;
      if (wait > 0) await sleep(wait, signal);
      if (signal?.aborted) throw abortErr();
      return await fn();
    } finally {
      this._active--;
      const next = this._queue.shift();
      if (next) next.resolve();
    }
  }
}

/**
 * 带真实取消语义的限速超时：
 * 超时时触发 AbortController.abort()，同时取消 limiter 排队与底层 fetch 连接。
 */
export function runWithTimeout<T>(
  limiter: Limiter,
  fn: (signal: AbortSignal) => Promise<T> | T,
  ms: number
): Promise<T> {
  const ac = new AbortController();
  const makeErr = () => new BiliError(-995, `请求超时（${ms}ms）`, '');
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, ms);
  const runP = Promise.resolve().then(() =>
    limiter.run(
      () => {
        if (ac.signal.aborted) throw makeErr();
        return fn(ac.signal);
      },
      { signal: ac.signal }
    )
  );
  return Promise.race([
    runP,
    new Promise<never>((_, rej) => {
      ac.signal.addEventListener('abort', () => rej(makeErr()), { once: true });
    }),
  ])
    .catch((e) => {
      if (timedOut) throw makeErr();
      throw e;
    })
    .finally(() => {
      clearTimeout(timer);
      runP.catch(() => {});
    });
}
