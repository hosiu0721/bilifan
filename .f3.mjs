import { readFileSync, writeFileSync } from 'node:fs';

// server：预览里带上「涉及多少特别关注」
let s = readFileSync('app/server.js', 'utf8');
s = s.split(`    const plan = buildWritePlan(built.groups, groups);
    return { groups, plan, maxGroups: MAX_GROUPS };`).join(
`    const plan = buildWritePlan(built.groups, groups);
    // 特别关注和普通分组可以并存，会被一起写回，这里如实告诉用户有多少
    const specialSet = new Set(store.listUps().filter((u) => u.special).map((u) => u.mid));
    const hit = new Set();
    for (const row of plan.rows) for (const mid of row.fids ?? []) if (specialSet.has(mid)) hit.add(mid);
    return { groups, plan, maxGroups: MAX_GROUPS, specialCount: hit.size };`
);
writeFileSync('app/server.js', s);

// UI：通知里显示
let j = readFileSync('app/ui/app.js', 'utf8');
j = j.split(`    const { groups, plan, maxGroups } = await api('/api/writeback/plan', {});
    state.writePlan = plan;
    renderDrawer(groups, plan, maxGroups);`).join(
`    const { groups, plan, maxGroups, specialCount } = await api('/api/writeback/plan', {});
    state.writePlan = plan;
    state.specialInPlan = specialCount || 0;
    renderDrawer(groups, plan, maxGroups);`
);
j = j.split(`    <div class="plan-line">本次移动 <b>\${plan.moveCount}</b> 个 UP</div>`).join(
`    <div class="plan-line">本次移动 <b>\${plan.moveCount}</b> 个 UP\${
      state.specialInPlan ? `（含 <b>\${state.specialInPlan}</b> 个特别关注，会一并写回）` : ''
    }</div>`
);
writeFileSync('app/ui/app.js', j);
console.log('ok');
