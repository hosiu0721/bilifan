// 自测：写回计划（唯一会改动账号的逻辑）
import { buildWritePlan, finalize, buildActions, chunk, MAX_GROUPS, MAX_NAME_LEN, BATCH_SIZE } from '../src/plan.js';

let pass = 0, fail = 0;
const eq = (n, a, b) => { const ok = JSON.stringify(a) === JSON.stringify(b); ok ? pass++ : fail++; console.log(`${ok ? '✅' : '❌'} ${n}${ok ? '' : `\n   期望 ${JSON.stringify(b)}\n   实际 ${JSON.stringify(a)}`}`); };
const ok = (n, c) => eq(n, !!c, true);

const mk = (name, n) => ({ name, items: Array.from({ length: n }, (_, i) => ({ mid: 1000 + i, uname: `${name}${i}` })) });
const existing = [
  { tagid: 111, name: '游戏', count: 12 },
  { tagid: 222, name: '美食', count: 3 },
];

// ---------- 基础映射 ----------
const groups = [mk('游戏', 5), mk('科技数码', 4), mk('美食', 2), mk('未分类', 7)];
const plan = buildWritePlan(groups, existing);

eq('同名分类复用已有分组', plan.rows[0].target, '111');
eq('无同名分类默认新建', plan.rows[1].target, 'new');
eq('美食复用已有分组', plan.rows[2].target, '222');
eq('未分类默认不写回', plan.rows[3].skip, true);
eq('需新建 1 个分组', plan.willCreate, ['科技数码']);
eq('写回后分组总数 3', plan.afterCount, 3);
eq('移动人数不含未分类', plan.moveCount, 11);
ok('未超软提示线', !plan.overSoftLimit);
ok('允许执行', plan.canRun);

// ---------- 分组数量：只是软提示线，绝不能拦住执行 ----------
// B站从没公开固定上限，公开资料里 10 / 15 / 16 都出现过，所以拿常量当判据是错的。
// 这里锁死新语义：超过软线只出提示，canRun 仍为 true，由 tag/create 接口自己拒绝。
const fit = Array.from({ length: MAX_GROUPS - existing.length }, (_, i) => mk(`分类${i}`, 2));
const fitPlan = buildWritePlan(fit, existing);
eq('刚好到软提示线', fitPlan.afterCount, MAX_GROUPS);
ok('刚好到线不提示', !fitPlan.overSoftLimit);
ok('刚好到线可执行', fitPlan.canRun);

const overPlan = buildWritePlan([...fit, mk('多出来的一个', 1)], existing);
eq('超过软线一位', overPlan.afterCount, MAX_GROUPS + 1);
ok('超过软线会提示', overPlan.overSoftLimit);
ok('超过软线仍然可执行（不再硬拦）', overPlan.canRun);

// ---------- 组名超长 ----------
const longName = '这是一个明显超过十六个字限制的分类名称';
ok('组名确实超长', longName.length > MAX_NAME_LEN);
const longPlan = buildWritePlan([mk(longName, 3)], existing);
eq('超长名进入非法列表', longPlan.invalidNames, [longName]);
ok('超长名拦截执行', !longPlan.canRun);
// 但映射到已有分组时不算非法
const longToExisting = finalize([{ category: longName, count: 1, fids: [1], target: '111', skip: false }], existing);
ok('映射到已有分组不算非法', !longToExisting.invalidNames.length);

// ---------- 用户手动改动 ----------
const manual = buildWritePlan(groups, existing);
manual.rows[1].target = '222';
manual.rows[1].skip = false;
const manualPlan = finalize(manual.rows, existing);
eq('改成复用美食后不再新建', manualPlan.willCreate, []);
eq('写回后只剩 2 个分组', manualPlan.afterCount, 2);
eq('移动人数 11', manualPlan.moveCount, 11);

const skipped = buildWritePlan(groups, existing);
skipped.rows[0].skip = true;
const skippedPlan = finalize(skipped.rows, existing);
eq('跳过游戏后移动 6 人', skippedPlan.moveCount, 6);

// 全部跳过
const allSkip = buildWritePlan(groups, existing);
allSkip.rows.forEach((r) => (r.skip = true));
const nonePlan = finalize(allSkip.rows, existing);
ok('全部跳过时不允许执行', !nonePlan.canRun);

// 保留用户选择（重新渲染不丢失）
const kept = buildWritePlan(groups, existing, skipped.rows);
eq('重新计算时保留手动跳过', kept.rows[0].skip, true);

// ---------- 分批 ----------
eq('25 人分 3 批', chunk(Array.from({ length: 25 }, (_, i) => i)).map((b) => b.length), [10, 10, 5]);
eq('恰好 10 人 1 批', chunk(Array.from({ length: 10 }, (_, i) => i)).length, 1);
eq('空数组 0 批', chunk([]).length, 0);
eq('批次大小常量', BATCH_SIZE, 10);

// ---------- 特别关注：默认一起写回 ----------
const plan2 = buildWritePlan([mk('游戏', 3)], existing);
const ups = [{ mid: 1000, special: true, origTag: -10 }, { mid: 1001, special: false, origTag: 111 }, { mid: 1002, special: false, origTag: 0 }];
const actions = buildActions(plan2, ups, () => 111);
const moves = actions.filter((a) => a.action === 'move');
eq('只剩 1 批移动', moves.length, 1);
// 特别关注和普通分组在 B 站可以并存，默认不该丢
eq('特别关注也被写回', moves[0].fids, [1000, 1001, 1002]);

const actionsEx = buildActions(plan2, ups, () => 111, { excludeSpecial: true });
eq('显式要求时才剔除特别关注', actionsEx.filter((a) => a.action === 'move')[0].fids, [1001, 1002]);
ok('没有建组动作（复用已有）', !actions.some((a) => a.action === 'create'));

const plan3 = buildWritePlan([mk('新分类', 2)], []);
const actions3 = buildActions(plan3, [], () => 999);
eq('新分类先建组', actions3[0].action, 'create');
eq('建组用解析到的 tagid', actions3[0].tagid, 999);
eq('随后移动', actions3[1].action, 'move');
eq('移动使用新建的 tagid', actions3[1].tagid, 999);

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
