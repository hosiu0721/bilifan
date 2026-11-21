/**
 * writeback-flow.js — 写回执行流程（纯逻辑，两端共用）
 *
 * 为什么单独抽出来：这段「建组 → 分批 → 延时 → 记日志」是唯一会改坏真实账号的代码，
 * 之前桌面版和插件版各写一份，延时、批次、日志都悄悄分叉了。
 *
 * 本模块只依赖注入的 api，不碰 chrome.* / node:* / DOM，因此：
 *   - 桌面版注入 IPC 调用
 *   - 插件版注入 chrome.runtime 调用
 *   - 测试注入假实现，可完整覆盖失败路径
 */

import { chunk } from './plan.js';

/** 默认节奏：与历史行为保持一致，改这里两端同时生效 */
export const DEFAULTS = {
  delayMs: 1500, // 每批之间
  createDelayMs: 800, // 建组之后
  retry: 1, // 单次调用失败后的额外重试次数
  retryDelayMs: 600,
};

/**
 * 带重试的调用
 * @param {Function} fn
 * @param {{retry:number, retryDelayMs:number, sleep:Function, onRetry?:Function}} opts
 */
async function attempt(fn, { retry, retryDelayMs, sleep, onRetry }) {
  let lastErr;
  for (let i = 0; i <= retry; i++) {
    try {
      return await fn();
    } catch (e) {
      lastErr = e;
      if (i < retry) {
        onRetry?.(e, i + 1);
        await sleep(retryDelayMs);
      }
    }
  }
  throw lastErr;
}

/**
 * 执行写回
 *
 * @param {Array<{category:string, target:string|number, fids:number[], skip?:boolean}>} rows
 * @param {object} deps
 * @param {(name:string)=>Promise<{tagid:number}>} deps.createGroup
 * @param {(fids:number[], tagid:number)=>Promise<void>} deps.setGroup
 * @param {(mid:number)=>number} deps.getOrigTag  取该 UP 原来的分组，用于撤销
 * @param {(ms:number)=>Promise<void>} deps.sleep
 * @param {(msg:string, level?:'ok'|'err'|'info')=>void} [deps.onLog]
 * @param {typeof chunk} [deps.chunkFn]
 * @param {number} [deps.delayMs]
 * @param {number} [deps.createDelayMs]
 * @param {number} [deps.retry] 已废弃：写命令一律不重放，这个值不再参与决策
 *
 * @returns {Promise<{ok:boolean, moved:number, undo:Array<{fid:number,tagid:number}>, lines:string[], groups:Array, completedRows:number, totalRows:number, error?:{message:string,code?:number}}>}
 */
export async function runWriteback(rows, deps) {
  const {
    createGroup,
    setGroup,
    getOrigTag,
    sleep,
    onLog,
    chunkFn = chunk,
    delayMs = DEFAULTS.delayMs,
    createDelayMs = DEFAULTS.createDelayMs,
    retryDelayMs = DEFAULTS.retryDelayMs,
  } = deps ?? {};

  if (!Array.isArray(rows) || !rows.length) throw new Error('没有可执行的写回行');
  for (const fn of ['createGroup', 'setGroup', 'getOrigTag', 'sleep']) {
    if (typeof deps?.[fn] !== 'function') throw new Error(`缺少依赖：${fn}`);
  }

  const active = rows.filter((r) => !r.skip);
  const lines = [];
  const undo = [];
  const groups = [];
  let moved = 0;
  let completedRows = 0;
  // 中断时用来判断卡在哪一步：建组被拒 ≠ 移人失败，提示语完全不同
  let stage = null;
  let currentRow = null;

  const say = (msg, level = 'ok') => {
    lines.push(msg);
    onLog?.(msg, level);
  };

  try {
    for (const row of active) {
      currentRow = row;
      let tagid = row.target === 'new' ? null : Number(row.target);

      if (row.target === 'new') {
        stage = 'create';
        // 建组不重试：失败就中断。重试可能建出第二个同名分组（B 站不禁止重名），
        // 而重跑写回时 createGroup 会先按名字复用已建的组，成本比重复建组低得多。
        const created = await attempt(() => createGroup(row.category), {
          retry: 0,
          retryDelayMs,
          sleep,
          onRetry: (e, n) => say(`· 建组「${row.category}」失败，重试 ${n}（${e.message}）`, 'info'),
        });
        tagid = created?.tagid;
        if (tagid == null) throw new Error(`新建分组「${row.category}」没有返回 tagid`);
        say(`新建分组「${row.category}」(${tagid})`);
        await sleep(createDelayMs);
      }

      stage = 'move';
      const batches = chunkFn(row.fids ?? []);
      for (let i = 0; i < batches.length; i++) {
        const batch = batches[i];
        await attempt(() => setGroup(batch, tagid), {
          // 不重放：setGroup 虽然幂等（移两次结果一样），但每个重发都是一次真实的
          // 账号写操作 —— 触发风控的代价比一次中断高得多。中断后重跑写回会跳过
          // 已经移好的 UP，代价更低。
          retry: 0,
          retryDelayMs,
          sleep,
          onRetry: (e, n) =>
            say(`· 「${row.category}」第 ${i + 1} 批失败，重试 ${n}（${e.message}）`, 'info'),
        });

        for (const fid of batch) undo.push({ fid, tagid: getOrigTag(fid) ?? 0 });
        moved += batch.length;
        say(`「${row.category}」第 ${i + 1}/${batches.length} 批 · 累计 ${moved} 个`);

        // 最后一批之后不再等，交给外层节奏
        if (i < batches.length - 1) await sleep(delayMs);
      }

      groups.push({ category: row.category, tagid, count: (row.fids ?? []).length });
      completedRows += 1;
      if (batches.length) await sleep(delayMs);
    }

    say(`全部完成，共移动 ${moved} 个 UP`);
    return { ok: true, moved, undo, lines, groups, completedRows, totalRows: active.length };
  } catch (e) {
    // 中断：已完成的部分保留（B 站那边已经改了），并把进度说清楚
    const error = { message: e?.message ?? String(e), code: e?.code, stage };
    say(`× 中断：${error.message}${error.code ? `（${error.code}）` : ''}`, 'err');
    if (stage === 'create') {
      // 这里是最容易误判的地方：B站分组上限不是一个固定数字（公开资料有 10/15/16
      // 三种说法，还会随账号变化），所以不猜具体值，只说事实和出路。
      say(`· 新建分组「${currentRow?.category ?? '?'}」被 B 站拒绝。`, 'info');
      say('· 如果你的分组数确实已经到顶，把部分分类改成「→ 已有分组」或「不写回」再试。', 'info');
      say('· 已经建好的分组、已经移动的 UP 都还在，可在结果里撤销。', 'info');
    }
    say(`· 已完成 ${completedRows}/${active.length} 个分类，已移动 ${moved} 个 UP`, 'info');
    if (error.code === -352 || error.code === -412) {
      say('· 疑似触发风控，建议等几分钟再试，并降低操作速度', 'info');
    }
    return { ok: false, moved, undo, lines, groups, completedRows, totalRows: active.length, error };
  }
}

/**
 * 按撤销结果裁剪持久化的撤销日志。
 *
 * 返回 null 表示「这份日志已经被别的操作换掉了」—— 调用方绝不能覆盖。
 * 场景：/undo 要跑几十秒，期间用户又点了一次写回，/apply 会把 writebackLog
 * 整个换成新的一批。此时拿开始时那份 entries 去 filter 再赋回去，
 * 会把刚写入的新记录整份抹掉，用户刚完成的写回就再也撤不回来（N-8）。
 *
 * @param {Array} current 当前 store 里的日志（引用比较用）
 * @param {Array} entries 撤销开始时读到的日志
 * @param {number[]} consumed 处理过的下标
 * @returns {Array|null}
 */
export function pruneUndoLog(current, entries, consumed) {
  if (current !== entries) return null;
  const done = new Set(consumed ?? []);
  return entries.filter((_, i) => !done.has(i));
}

/**
 * 统计一份撤销记录里真正能执行的条目数。
 * -10（特别关注）和非法项不算 —— 按钮和确认框上的数字必须和实际动作一致，
 * 否则用户会以为漏撤了几个。
 */
export function countUndoable(undo = []) {
  const seen = new Set();
  let undoable = 0;
  let special = 0;
  let invalid = 0;
  let duplicates = 0;
  for (const u of undo) {
    const fid = Number(u?.fid);
    const tagid = Number(u?.tagid);
    if (!Number.isFinite(fid) || fid <= 0 || !Number.isFinite(tagid)) {
      invalid += 1;
      continue;
    }
    // 同一 fid 只算一次：重复条目执行时会被丢掉，计数不能虚高
    if (seen.has(fid)) {
      duplicates += 1;
      continue;
    }
    seen.add(fid);
    if (tagid === -10) {
      special += 1;
      continue;
    }
    undoable += 1;
  }
  return { undoable, special, invalid, duplicates };
}

/**
 * 撤销一次写回：把 undo 里的 UP 移回写回前的分组。
 *
 * undo 的形状是 [{ fid, tagid }]，tagid 来自 getOrigTag()（写回前的 origTag）。
 *
 * 两条刻意的规则：
 *  - tagid = -10（特别关注）跳过。它不是普通分组，addUsers 能不能以它为目标是
 *    未实机确认的疑点（报告 Q-2），瞎试可能把特别关注弄丢，宁可让用户手动处理。
 *  - 按分组归并后再移，不按原始顺序逐条移 —— 每批 10 个，少发请求。
 *
 * 返回值必须带上「哪些条目处理过了」（done / skipped）：
 * 调用方要靠它裁剪持久化的日志，否则中断后再点一次会把已成功的批次重发一遍。
 *
 * @param {Array<{fid:number, tagid:number}>} undo
 * @param {object} deps { setGroup, sleep, onLog, retry, retryDelayMs, delayMs, chunkFn }
 */
export async function runUndo(undo = [], deps = {}) {
  const {
    setGroup,
    sleep = async () => {},
    onLog = () => {},
    retryDelayMs = DEFAULTS.retryDelayMs,
    delayMs = DEFAULTS.delayMs,
    chunkFn = chunk,
  } = deps;
  const say = (msg, level = 'info') => onLog(msg, level);

  const byTag = new Map();
  const skipped = [];
  const dropped = []; // 重复 / 非法：不执行，但同样要从日志里裁掉，否则会残留成死循环
  const consumed = new Set(); // 处理过的原始下标，调用方按它裁剪
  const seenFid = new Set();
  let invalid = 0;
  let duplicates = 0;

  for (let i = 0; i < undo.length; i++) {
    const u = undo[i];
    const fid = Number(u?.fid);
    const tagid = Number(u?.tagid);
    if (!Number.isFinite(fid) || fid <= 0 || !Number.isFinite(tagid)) {
      invalid += 1;
      dropped.push({ fid: u?.fid ?? null, tagid: u?.tagid ?? null, reason: 'invalid' });
      consumed.add(i);
      continue;
    }
    // 同一个 fid 只认第一条：重复条目来自 /apply 收到重复 rows 的情况，
    // 带不同 tagid 时归属会取决于遍历顺序，不是「恢复原组」。
    if (seenFid.has(fid)) {
      duplicates += 1;
      dropped.push({ fid, tagid, reason: 'duplicate' });
      consumed.add(i);
      continue;
    }
    seenFid.add(fid);
    if (tagid === -10) {
      skipped.push({ fid, tagid });
      consumed.add(i);
      continue;
    }
    const key = String(tagid);
    if (!byTag.has(key)) byTag.set(key, []);
    byTag.get(key).push({ fid, tagid, idx: i });
  }

  const total = [...byTag.values()].reduce((n, a) => n + a.length, 0);
  if (!total) {
    return {
      ok: true,
      restored: 0,
      total: 0,
      skippedSpecial: skipped.length,
      invalid,
      duplicates,
      completedTags: 0,
      error: null,
      done: [],
      skipped,
      dropped,
      consumed: [...consumed],
    };
  }

  say(`开始撤销：${total} 个 UP → ${byTag.size} 个原分组`);
  if (skipped.length) {
    say(`· ${skipped.length} 个原本在「特别关注」，不会自动恢复（接口能否以 -10 为目标未确认）`, 'warn');
  }

  let restored = 0;
  let completedTags = 0;
  let err = null;
  const done = [];

  try {
    for (const [key, items] of byTag) {
      const tagid = Number(key);
      const batches = chunkFn(items);
      for (let i = 0; i < batches.length; i++) {
        const batch = batches[i];
        await attempt(() => setGroup(batch.map((x) => x.fid), tagid), {
          // 同上：撤销同样不重放写命令
          retry: 0,
          retryDelayMs,
          sleep,
          onRetry: (e, n) => say(`· 移回分组 ${tagid} 第 ${i + 1} 批失败，重试 ${n}（${e.message}）`, 'info'),
        });
        for (const x of batch) {
          done.push({ fid: x.fid, tagid: x.tagid });
          consumed.add(x.idx);
        }
        restored += batch.length;
        say(`↩ 已移回 ${restored}/${total}`);
        if (i < batches.length - 1) await sleep(delayMs);
      }
      completedTags += 1;
      await sleep(delayMs);
    }
    say('撤销完成');
  } catch (e) {
    err = e;
    say(`× 撤销中断：${e.message}`, 'err');
    say(`· 已移回 ${restored}/${total} 个`, 'info');
  }

  return {
    ok: !err,
    restored,
    total,
    skippedSpecial: skipped.length,
    invalid,
    duplicates,
    completedTags,
    error: err ? { message: err.message, code: err.code } : null,
    done,
    skipped,
    dropped,
    consumed: [...consumed],
  };
}
