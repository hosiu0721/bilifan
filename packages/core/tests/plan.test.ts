import { describe, expect, it } from 'vitest';
import { buildWritePlan, finalize, buildActions, chunk, MAX_GROUPS, MAX_NAME_LEN, BATCH_SIZE } from '../src/index.js';

let mkSeq = 0;
const mk = (name: string, n: number) => ({
  name,
  items: Array.from({ length: n }, () => ({ mid: 1000 + mkSeq++ })),
});

const existing = [
  { tagid: 111, name: '游戏', count: 12 },
  { tagid: 222, name: '美食', count: 3 },
];

describe('plan (writeback planning)', () => {
  it('maps existing groups, soft-warns on MAX_GROUPS without blocking canRun, and blocks >16 char names', () => {
    const groups = [mk('游戏', 5), mk('科技数码', 4), mk('美食', 2), mk('未分类', 7)];
    const plan = buildWritePlan(groups, existing);

    expect(plan.rows[0]?.target).toBe('111');
    expect(plan.rows[1]?.target).toBe('new');
    expect(plan.rows[2]?.target).toBe('222');
    expect(plan.rows[3]?.skip).toBe(true);
    expect(plan.willCreate).toEqual(['科技数码']);
    expect(plan.afterCount).toBe(3);
    expect(plan.moveCount).toBe(11);
    expect(plan.overSoftLimit).toBe(false);
    expect(plan.canRun).toBe(true);

    const fit = Array.from({ length: MAX_GROUPS - existing.length }, (_, i) => mk(`分类${i}`, 2));
    const overPlan = buildWritePlan([...fit, mk('多出来的一个', 1)], existing);
    expect(overPlan.afterCount).toBe(MAX_GROUPS + 1);
    expect(overPlan.overSoftLimit).toBe(true);
    expect(overPlan.canRun).toBe(true);

    const longName = '这是一个明显超过十六个字限制的分类名称';
    expect(longName.length).toBeGreaterThan(MAX_NAME_LEN);
    const longPlan = buildWritePlan([mk(longName, 3)], existing);
    expect(longPlan.invalidNames).toEqual([longName]);
    expect(longPlan.canRun).toBe(false);

    const longToExisting = finalize(
      [{ category: longName, count: 1, fids: [1], target: '111', skip: false, invalid: false }],
      existing
    );
    expect(longToExisting.invalidNames).toHaveLength(0);
  });

  it('handles chunking, special follow inclusion/exclusion, and 1-to-1 primaryOf arbitration', () => {
    expect(chunk(Array.from({ length: 25 }, (_, i) => i)).map((b) => b.length)).toEqual([10, 10, 5]);
    expect(BATCH_SIZE).toBe(10);

    const plan2 = buildWritePlan([mk('游戏', 3)], existing);
    const fids2 = plan2.rows[0]!.fids;
    const ups = fids2.map((mid, i) => ({ mid, special: i === 0, origTag: i === 0 ? -10 : i === 1 ? 111 : 0 }));
    const moves = buildActions(plan2, ups, () => 111).filter((a) => a.action === 'move');
    expect(moves[0]?.action === 'move' && moves[0].fids).toEqual(fids2);

    const exMoves = buildActions(plan2, ups, () => 111, { excludeSpecial: true }).filter((a) => a.action === 'move');
    expect(exMoves[0]?.action === 'move' && exMoves[0].fids).toEqual(fids2.slice(1));

    // 一对一裁决
    const multi = [
      { name: '动画', items: [{ mid: 1 }, { mid: 2 }, { mid: 3 }] },
      { name: '游戏', items: [{ mid: 1 }, { mid: 4 }] },
    ];
    const primaryOf = new Map([
      [1, '游戏'],
      [2, '动画'],
      [3, '动画'],
      [4, '游戏'],
    ]);
    const p1 = buildWritePlan(multi, [], null, { primaryOf });
    expect(p1.rows.find((r) => r.category === '游戏')?.fids).toEqual([1, 4]);
    expect(p1.rows.find((r) => r.category === '动画')?.fids).toEqual([2, 3]);
    expect(p1.moveCount).toBe(4);

    // 裁决后整组为空默认跳过
    const emptyGroup = [
      { name: '动画', items: [{ mid: 1 }] },
      { name: '游戏', items: [{ mid: 1 }, { mid: 2 }] },
    ];
    const p5 = buildWritePlan(emptyGroup, [], null, {
      primaryOf: new Map([
        [1, '游戏'],
        [2, '游戏'],
      ]),
    });
    const rowAnime = p5.rows.find((r) => r.category === '动画');
    expect(rowAnime?.fids).toEqual([]);
    expect(rowAnime?.skip).toBe(true);
    expect(p5.willCreate).not.toContain('动画');
  });
});
