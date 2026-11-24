// 自测：写回执行流程（纯逻辑，注入假 api）
//
// 这段代码会改真实账号的分组，是项目里出错代价最高的部分。
// 之前两端各写一份、行为还不一致，现在合并成一个模块，用假 api 覆盖失败路径。

import { runWriteback, runUndo, countUndoable, pruneUndoLog, DEFAULTS } from '../src/writeback-flow.js';

let pass = 0;
let fail = 0;
const eq = (n, a, b) => {
  const ok = JSON.stringify(a) === JSON.stringify(b);
  ok ? pass++ : fail++;
  console.log(`${ok ? '✅' : '❌'} ${n}${ok ? '' : `\n   期望 ${JSON.stringify(b)}\n   实际 ${JSON.stringify(a)}`}`);
};
const ok = (n, c) => eq(n, !!c, true);

/** 造一个记录所有调用的假环境 */
function harness({ failOnBatch = -1, failTimes = 1, failCreate = false } = {}) {
  const calls = [];
  const sleeps = [];
  let created = 0;
  // 按「批次身份」计失败次数：重试同一批不会重置计数
  let batchNo = 0;
  let curKey = null;
  let curAttempt = 0;

  return {
    calls,
    sleeps,
    deps: {
      createGroup: async (name) => {
        calls.push(['create', name]);
        if (failCreate) throw Object.assign(new Error('建组失败'), { code: -352 });
        created += 1;
        return { tagid: 900 + created };
      },
      setGroup: async (fids, tagid) => {
        const key = tagid + ':' + fids.join(',');
        if (key !== curKey) {
          curKey = key;
          curAttempt = 0;
          batchNo += 1;
        }
        curAttempt += 1;
        calls.push(['move', tagid, [...fids]]);
        if (batchNo === failOnBatch && curAttempt <= failTimes) {
          throw Object.assign(new Error('网络抖动'), { code: -1 });
        }
      },
      getOrigTag: (mid) => 111,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      onLog: () => {},
    },
  };
}

const ROW = (category, target, fids) => ({ category, target, fids });

/* 1. 正常路径：一个已有分类 + 一个新分类 */
{
  const h = harness();
  const r = await runWriteback([ROW('游戏', 111, [1, 2, 3]), ROW('音乐', 'new', [4, 5])], h.deps);

  ok('返回成功', r.ok);
  eq('移动总数', r.moved, 5);
  eq('完成分类数', r.completedRows, 2);
  eq('新建了一次分组', h.calls.filter((c) => c[0] === 'create').length, 1);
  eq('建组名', h.calls.find((c) => c[0] === 'create')[1], '音乐');
  eq('建组的 tagid 被用于移动', h.calls.filter((c) => c[0] === 'move').map((c) => c[1]), [111, 901]);
  eq('undo 记录了每个 UP', r.undo.map((u) => u.fid), [1, 2, 3, 4, 5]);
  eq('undo 用原分组', [...new Set(r.undo.map((u) => u.tagid))], [111]);
  ok('撤销是倒序可回滚的（每条都带原 tagid）', r.undo.every((u) => typeof u.tagid === 'number'));
}

/* 2. 分批：超过 BATCH_SIZE(10) 要拆 */
{
  const h = harness();
  const fids = Array.from({ length: 25 }, (_, i) => i + 1);
  const r = await runWriteback([ROW('游戏', 111, fids)], h.deps);
  const moves = h.calls.filter((c) => c[0] === 'move');
  eq('25 个拆成 3 批', moves.length, 3);
  eq('批次大小', moves.map((c) => c[2].length), [10, 10, 5]);
  eq('总数不变', r.moved, 25);
}

/* 3. skip 的行不执行 */
{
  const h = harness();
  const r = await runWriteback([{ category: '跳过', target: 111, fids: [1], skip: true }, ROW('游戏', 111, [2])], h.deps);
  eq('只移动了没跳过的那行', r.moved, 1);
  eq('总行数按未跳过算', r.totalRows, 1);
  eq('没有为跳过行发请求', h.calls.filter((c) => c[0] === 'move')[0][2], [2]);
}

/* 4. 单批失败即中断（写命令不重放） */
{
  const h = harness({ failOnBatch: 1, failTimes: 1 });
  const r = await runWriteback([ROW('游戏', 111, [1, 2])], h.deps);
  eq('失败即中断', r.ok, false);
  eq('只发了一次 setGroup', h.calls.filter((c) => c[0] === 'move').length, 1);
  eq('没有重试等待', h.sleeps.some((ms) => ms === DEFAULTS.retryDelayMs), false);
}

/* 5. 重试仍失败 → 中断并报进度 */
{
  const h = harness({ failOnBatch: 2, failTimes: 99 });
  const r = await runWriteback([ROW('游戏', 111, [1, 2]), ROW('音乐', 222, [3, 4])], h.deps);
  ok('返回失败', !r.ok);
  eq('错误码透传', r.error.code, -1);
  eq('已完成 1 个分类', r.completedRows, 1);
  eq('总数 2', r.totalRows, 2);
  eq('已移动的仍记录（可撤销）', r.undo.map((u) => u.fid), [1, 2]);
  ok('日志说明进度', r.lines.some((l) => l.includes('已完成 1/2')));
}

/* 6. 建组失败 → 不进入移动，且不重试（P0-6：重试可能建出第二个同名组） */
{
  const h = harness({ failCreate: true });
  const r = await runWriteback([ROW('新组', 'new', [1, 2])], h.deps);
  ok('返回失败', !r.ok);
  eq('一次移动都没发', h.calls.filter((c) => c[0] === 'move').length, 0);
  eq('建组只调一次', h.calls.filter((c) => c[0] === 'create').length, 1);
}

/* 7. 风控码给额外提示 */
{
  const h = harness({ failCreate: true });
  const r = await runWriteback([ROW('新组', 'new', [1])], h.deps);
  ok('风控码有专门提示', r.lines.some((l) => l.includes('风控')));
}

/* 8. 空输入与缺依赖 */
{
  let err = '';
  try {
    await runWriteback([], harness().deps);
  } catch (e) {
    err = e.message;
  }
  ok('空行报错', /没有可执行/.test(err));

  err = '';
  try {
    await runWriteback([ROW('a', 111, [1])], { sleep: async () => {} });
  } catch (e) {
    err = e.message;
  }
  ok('缺依赖报错并指明是哪个', /缺少依赖：createGroup/.test(err));
}

/* 9. 节奏：建组后等待、批间等待、最后一批后不额外等 */
{
  const h = harness();
  await runWriteback([ROW('新组', 'new', [1])], h.deps);
  eq('建组后等一次', h.sleeps.filter((ms) => ms === DEFAULTS.createDelayMs).length, 1);
  eq('只有一个批次时批间不多等', h.sleeps.filter((ms) => ms === DEFAULTS.delayMs).length, 1);
}

/* 10. 特别关注不特殊对待：fids 原样传递 */
{
  const h = harness();
  await runWriteback([ROW('游戏', 111, [1, 2, 3])], h.deps);
  eq('所有 fid 原样发出（含特别关注）', h.calls.find((c) => c[0] === 'move')[2], [1, 2, 3]);
}

/* ============================ 撤销（P0-5） ============================ */
{
  // 正常撤销：按原分组归并，一次一批
  const calls = [];
  const undo = [
    { fid: 1, tagid: 111 },
    { fid: 2, tagid: 111 },
    { fid: 3, tagid: 222 },
    { fid: 4, tagid: -10 }, // 特别关注：跳过
    { fid: 0, tagid: 111 }, // 非法 fid：丢掉
  ];
  const r = await runUndo(undo, {
    setGroup: async (fids, tagid) => calls.push({ fids, tagid }),
    sleep: async () => {},
  });
  eq('撤销成功', r.ok, true);
  eq('移回 3 个', r.restored, 3);
  eq('跳过特别关注', r.skippedSpecial, 1);
  eq('统计非法项', r.invalid, 1);
  eq('按原分组归并成 2 次调用', calls.length, 2);
  eq('原组 111 收回 1、2', calls.find((c) => c.tagid === 111).fids, [1, 2]);
  eq('原组 222 收回 3', calls.find((c) => c.tagid === 222).fids, [3]);
}

{
  // 撤销也不重放：风控一次就中断，不在同一个错误上连撞
  let n = 0;
  const r = await runUndo([{ fid: 1, tagid: 111 }], {
    setGroup: async () => {
      n += 1;
      const e = new Error('风控');
      e.code = -412;
      throw e;
    },
    sleep: async () => {},
    retry: 1,
  });
  eq('风控一次就中断', r.ok, false);
  eq('只调了一次', n, 1);
}

{
  // 中断时保留已完成进度
  const r = await runUndo(
    [
      { fid: 1, tagid: 111 },
      { fid: 2, tagid: 222 },
    ],
    {
      setGroup: async (_fids, tagid) => {
        if (tagid === 222) {
          const e = new Error('被拒绝');
          e.code = -400;
          throw e;
        }
      },
      sleep: async () => {},
      retry: 0,
    }
  );
  eq('中断返回失败', r.ok, false);
  eq('已完成的部分保留', r.restored, 1);
  eq('错误信息带出来', /被拒绝/.test(r.error?.message ?? ''), true);
}

{
  const r = await runUndo([], { setGroup: async () => {} });
  eq('空清单直接成功', [r.ok, r.total, r.restored], [true, 0, 0]);
}

/* ---------------- N-3 / N-4：撤销记录的生命周期 ---------------- */
{
  const c = countUndoable([
    { fid: 1, tagid: 111 },
    { fid: 2, tagid: -10 },
    { fid: 0, tagid: 111 },
    { fid: 3, tagid: 222 },
  ]);
  eq('可撤销数排除 -10 与非法项', [c.undoable, c.special, c.invalid], [2, 1, 1]);
  eq('空清单统计', countUndoable([]), { undoable: 0, special: 0, invalid: 0, duplicates: 0 });
}

/* ---------------- N-6 / N-7：重复与非法条目必须一起裁掉 ---------------- */
{
  // N-6：同一 fid 两条不同 tagid，第一次撤销后日志必须清干净，
  // 否则第二次会把 UP 移到错误的分组
  let log = [
    { fid: 1, tagid: 111 },
    { fid: 1, tagid: 222 },
  ];
  const calls = [];
  const setGroup = async (fids, tagid) => calls.push({ fids, tagid });

  const r1 = await runUndo(log, { setGroup, sleep: async () => {}, retry: 0 });
  eq('第一次只移动一次', calls.length, 1);
  eq('移到正确原组 111', calls[0].tagid, 111);
  eq('重复条目也计入已处理', r1.consumed.length, 2);

  log = log.filter((_, i) => !new Set(r1.consumed).has(i));
  eq('日志被清空，不会残留', log.length, 0);

  calls.length = 0;
  await runUndo(log, { setGroup, sleep: async () => {}, retry: 0 });
  eq('第二次没有动作（不会移到 222）', calls.length, 0);
}

{
  // N-7：非法项也要标记已处理，否则 left 永远 > 0，按钮消不掉
  let log = [
    { fid: 0, tagid: 111 },
    { fid: 2, tagid: 222 },
  ];
  const r = await runUndo(log, { setGroup: async () => {}, sleep: async () => {}, retry: 0 });
  eq('非法项计入已处理', r.consumed.length, 2);
  eq('dropped 给出明细', r.dropped.length, 1);
  eq('非法项原因', r.dropped[0].reason, 'invalid');

  log = log.filter((_, i) => !new Set(r.consumed).has(i));
  eq('日志清空，不会死循环', log.length, 0);
}

{
  // 计数口径：重复 fid 不能虚高
  const c = countUndoable([
    { fid: 1, tagid: 111 },
    { fid: 1, tagid: 222 },
  ]);
  eq('重复 fid 只算一次', c.undoable, 1);
  eq('重复计数', c.duplicates, 1);
}

{
  // 必须返回「哪些处理过了」，调用方靠它裁剪日志，否则中断后会重发已完成批次
  const r = await runUndo(
    [
      { fid: 1, tagid: 111 },
      { fid: 2, tagid: -10 },
    ],
    { setGroup: async () => {}, sleep: async () => {} }
  );
  eq('done 给出已完成明细', r.done, [{ fid: 1, tagid: 111 }]);
  eq('skipped 给出被跳过的明细', r.skipped, [{ fid: 2, tagid: -10 }]);
  eq('跳过的仍计入 skippedSpecial', r.skippedSpecial, 1);
}

{
  // 中断时 done 只包含真正成功的批次
  const r = await runUndo(
    [
      { fid: 1, tagid: 111 },
      { fid: 2, tagid: 222 },
    ],
    {
      setGroup: async (_f, tagid) => {
        if (tagid === 222) throw Object.assign(new Error('拒绝'), { code: -400 });
      },
      sleep: async () => {},
      retry: 0,
    }
  );
  eq('中断时 done 只含成功的', r.done, [{ fid: 1, tagid: 111 }]);
  eq('中断时 ok=false', r.ok, false);
}

{
  // 同一 fid 出现两次（/apply 收到重复 rows）：只移一次，记为 duplicate
  const calls = [];
  const r = await runUndo(
    [
      { fid: 1, tagid: 111 },
      { fid: 1, tagid: 222 },
    ],
    { setGroup: async (fids, tagid) => calls.push({ fids, tagid }), sleep: async () => {} }
  );
  eq('重复 fid 只移动一次', calls.length, 1);
  eq('只认第一条的原组', calls[0].tagid, 111);
  eq('重复计数', r.duplicates, 1);
}

{
  // N-3 核心：中断后按 done 裁剪日志，再点一次只会重试失败的那组
  let logEntries = [
    { fid: 1, tagid: 111 },
    { fid: 2, tagid: 222 },
    { fid: 3, tagid: 111 },
  ];
  const calls = [];
  const setGroup = async (_fids, tagid) => {
    calls.push(tagid);
    if (tagid === 222) throw Object.assign(new Error('拒绝'), { code: -400 });
  };

  const r1 = await runUndo(logEntries, { setGroup, sleep: async () => {}, retry: 0 });
  const handled = new Set([...(r1.done ?? []), ...(r1.skipped ?? [])].map((d) => `${d.fid}:${d.tagid}`));
  logEntries = logEntries.filter((e) => !handled.has(`${e.fid}:${e.tagid}`));

  eq('第一次后已裁掉成功的条目', logEntries.length, 1);
  eq('剩下的只有失败的那组', logEntries[0].tagid, 222);

  calls.length = 0;
  await runUndo(logEntries, { setGroup, sleep: async () => {}, retry: 0 });
  eq('第二次只重试失败的那一组，不重发 111', calls, [222]);
}

/* ---------------- N-8：撤销期间日志被新的写回换掉 ---------------- */
{
  const entries = [
    { fid: 1, tagid: 111 },
    { fid: 2, tagid: 222 },
  ];
  eq('同一份日志：正常裁剪', pruneUndoLog(entries, entries, [0]), [{ fid: 2, tagid: 222 }]);
  eq('全部处理完：返回空数组', pruneUndoLog(entries, entries, [0, 1]), []);
  eq('没有处理项：原样返回', pruneUndoLog(entries, entries, []), entries);

  // 撤销期间用户又点了一次写回，日志被整个换掉
  const fresh = [{ fid: 9, tagid: 999 }];
  eq('日志被换掉时返回 null（不覆盖）', pruneUndoLog(fresh, entries, [0]), null);
  eq('新记录仍然在', fresh.length, 1);
}

/* ---------------- P0-6：建组失败不重试 ---------------- */
{
  let createCalls = 0;
  const r = await runWriteback([{ category: '新组', fids: [1], target: 'new', skip: false }], {
    createGroup: async () => {
      createCalls += 1;
      throw new Error('建组失败');
    },
    setGroup: async () => {},
    getOrigTag: () => 0,
    sleep: async () => {},
    retry: 1, // 即使上层允许重试，建组也只该调一次
  });
  eq('建组只调一次（不重试）', createCalls, 1);
  eq('中断返回失败', r.ok, false);
  eq('中断阶段标记为 create', r.error?.stage, 'create');
  eq('没有产生撤销记录', r.undo.length, 0);
}

/* ---------------- 共享层：写命令不重放（N-12 残留） ---------------- */
{
  let moves = 0;
  const r = await runWriteback([ROW('游戏', 111, [1, 2])], {
    createGroup: async () => ({ tagid: 111 }),
    setGroup: async () => {
      moves += 1;
      throw new Error('移人失败');
    },
    getOrigTag: () => 0,
    sleep: async () => {},
    retry: 1, // 即使上层允许重试，写命令也只该发一次
    retryDelayMs: 0,
  });
  eq('写回移人只调一次', moves, 1);
  eq('写回中断返回失败', r.ok, false);
}

{
  let moves = 0;
  const r = await runUndo([{ fid: 1, tagid: 111 }], {
    setGroup: async () => {
      moves += 1;
      throw new Error('撤销失败');
    },
    sleep: async () => {},
    retry: 1,
    retryDelayMs: 0,
  });
  eq('撤销移人只调一次', moves, 1);
  eq('撤销返回失败', r.ok, false);
}

/* ---------------- P1-12：风控提示覆盖 -799 ---------------- */
{
  const r = await runWriteback([ROW('游戏', 111, [1, 2])], {
    createGroup: async () => ({ tagid: 111 }),
    setGroup: async () => {
      throw Object.assign(new Error('请求过于频繁'), { code: -799 });
    },
    getOrigTag: () => 0,
    sleep: async () => {},
  });
  eq('P1-12 -799 中断返回失败', r.ok, false);
  ok('P1-12 -799 输出风控提示文案', r.lines.some((l) => /疑似触发风控/.test(l)));
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
