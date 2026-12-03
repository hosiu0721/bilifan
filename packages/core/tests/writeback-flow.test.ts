import { describe, expect, it } from 'vitest';
import {
  runWriteback,
  runUndo,
  countUndoable,
  pruneUndoLog,
  DEFAULTS,
  type RunWritebackDeps,
} from '../src/index.js';

function harness({ failOnBatch = -1, failCreate = false }: { failOnBatch?: number; failCreate?: boolean } = {}) {
  const calls: Array<['create', string] | ['move', number, number[]]> = [];
  const sleeps: number[] = [];
  let created = 0;
  let batchNo = 0;

  return {
    calls,
    sleeps,
    deps: {
      createGroup: async (name: string) => {
        calls.push(['create', name]);
        if (failCreate) throw Object.assign(new Error('建组失败'), { code: -352 });
        created += 1;
        return { tagid: 900 + created };
      },
      setGroup: async (fids: number[], tagid: number) => {
        batchNo += 1;
        calls.push(['move', tagid, [...fids]]);
        if (batchNo === failOnBatch) throw Object.assign(new Error('网络抖动'), { code: -1 });
      },
      getOrigTag: () => 111,
      sleep: async (ms: number) => {
        sleeps.push(ms);
      },
      onLog: () => {},
    },
  };
}

describe('writeback-flow (no-replay invariant & undo lifecycle)', () => {
  it('executes normal writeback, chunks by 10, respects skip and delays', async () => {
    const h = harness();
    const r = await runWriteback(
      [
        { category: '跳过', target: 111, fids: [99], skip: true },
        { category: '游戏', target: 111, fids: [1, 2, 3] },
        { category: '音乐', target: 'new', fids: [4, 5] },
      ],
      h.deps
    );
    expect(r.ok).toBe(true);
    expect(r.moved).toBe(5);
    expect(r.completedRows).toBe(2);
    expect(h.calls.filter((c) => c[0] === 'create')).toEqual([['create', '音乐']]);
    expect(r.undo.map((u) => u.fid)).toEqual([1, 2, 3, 4, 5]);
    expect(h.sleeps.filter((ms) => ms === DEFAULTS.createDelayMs)).toHaveLength(1);

    const h2 = harness();
    const fids = Array.from({ length: 25 }, (_, i) => i + 1);
    const r2 = await runWriteback([{ category: '游戏', target: 111, fids }], h2.deps);
    expect(h2.calls.filter((c) => c[0] === 'move').map((c) => (c[0] === 'move' ? c[2].length : 0))).toEqual([10, 10, 5]);
    expect(r2.moved).toBe(25);
  });

  it('never replays createGroup or setGroup on failure, even if retry option is passed', async () => {
    const hCreate = harness({ failCreate: true });
    const rc = await runWriteback(
      [{ category: '新组', target: 'new', fids: [1, 2] }],
      { ...hCreate.deps, retry: 3 } as RunWritebackDeps
    );
    expect(rc.ok).toBe(false);
    expect(rc.error?.stage).toBe('create');
    expect(hCreate.calls.filter((c) => c[0] === 'create')).toHaveLength(1);
    expect(hCreate.calls.filter((c) => c[0] === 'move')).toHaveLength(0);
    expect(rc.lines.some((l) => l.includes('风控'))).toBe(true);

    const hMove = harness({ failOnBatch: 2 });
    const rm = await runWriteback(
      [
        { category: '游戏', target: 111, fids: [1, 2] },
        { category: '音乐', target: 222, fids: [3, 4] },
      ],
      { ...hMove.deps, retry: 3 } as RunWritebackDeps
    );
    expect(rm.ok).toBe(false);
    expect(rm.completedRows).toBe(1);
    expect(rm.undo.map((u) => u.fid)).toEqual([1, 2]);
    expect(hMove.calls.filter((c) => c[0] === 'move')).toHaveLength(2);

    // -799 风控提示
    const r799 = await runWriteback([{ category: '游戏', target: 111, fids: [1] }], {
      ...harness().deps,
      setGroup: async () => {
        throw Object.assign(new Error('请求过于频繁'), { code: -799 });
      },
    });
    expect(r799.ok).toBe(false);
    expect(r799.lines.some((l) => /疑似触发风控/.test(l))).toBe(true);
  });

  it('skips -10 special follow in undo, never replays undo setGroup, and prunes undo log safely', async () => {
    const calls: Array<{ fids: number[]; tagid: number }> = [];
    const entries = [
      { fid: 1, tagid: 111 },
      { fid: 2, tagid: 111 },
      { fid: 3, tagid: 222 },
      { fid: 4, tagid: -10 },
      { fid: 0, tagid: 111 },
      { fid: 1, tagid: 999 },
    ];
    const counts = countUndoable(entries);
    expect(counts).toEqual({ undoable: 3, special: 1, invalid: 1, duplicates: 1 });

    const r = await runUndo(entries, {
      setGroup: async (fids, tagid) => {
        calls.push({ fids, tagid });
      },
      sleep: async () => {},
    });
    expect(r.ok).toBe(true);
    expect(r.restored).toBe(3);
    expect(r.skippedSpecial).toBe(1);
    expect(r.invalid).toBe(1);
    expect(r.duplicates).toBe(1);
    expect(calls).toHaveLength(2);
    expect(r.consumed).toHaveLength(entries.length);
    expect(pruneUndoLog(entries, entries, r.consumed)).toEqual([]);

    // N-8：日志被替换时返回 null 不覆盖
    const fresh = [{ fid: 9, tagid: 999 }];
    expect(pruneUndoLog(fresh, entries, [0])).toBeNull();

    // 撤销失败不重放
    let undoMoves = 0;
    const rf = await runUndo([{ fid: 1, tagid: 111 }], {
      setGroup: async () => {
        undoMoves += 1;
        throw Object.assign(new Error('风控'), { code: -412 });
      },
      sleep: async () => {},
    });
    expect(rf.ok).toBe(false);
    expect(undoMoves).toBe(1);
  });
});
