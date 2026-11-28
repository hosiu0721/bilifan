// 自测：可移植数据包（格式 + 合并）。合并写错会静默毁掉用户几小时抓取，必须锁死。
import { SCHEMA, buildBundle, validateBundle, mergeBundle, normalizeUp, pruneInvalidAssignments, parseOrigTag } from '../src/portable.js';
import { planWork, normalizeTarget } from '../src/workplan.js';

let pass = 0;
let fail = 0;
const eq = (n, a, b) => {
  const ok = JSON.stringify(a) === JSON.stringify(b);
  ok ? pass++ : fail++;
  console.log(`${ok ? '✅' : '❌'} ${n}${ok ? '' : `\n   期望 ${JSON.stringify(b)}\n   实际 ${JSON.stringify(a)}`}`);
};
const ok = (n, c) => eq(n, !!c, true);

const V = (bvid, title, play, tags, source = 'hot') => ({ bvid, title, play, pubdate: 0, tname: '', source, tags });
const UP = (mid, uname, videos = [], extra = {}) => ({ mid, uname, face: '', origTag: 0, videos, fetchedAt: 1000, ...extra });

/* ---------------- 规范化 ---------------- */

eq('保留必要字段', Object.keys(normalizeUp(UP(1, 'a'))).sort().join(','), 'face,fetchedAt,mid,origTag,sign,special,status,uname,videos');
eq('ts 兼容成 fetchedAt', normalizeUp({ mid: 1, ts: 555 }).fetchedAt, 555);
eq('缺失字段补默认值', normalizeUp({ mid: 1 }).videos, []);
eq('无 mid 返回 null', normalizeUp({ uname: 'x' }), null);
eq('origTag=-10 标记特别关注', normalizeUp({ mid: 1, origTag: -10 }).special, true);
eq('视频按 bvid 过滤空项', normalizeUp({ mid: 1, videos: [{ bvid: 'BV1' }, { title: '无 bvid' }] }).videos.length, 1);
eq('source 非法值归为 hot', normalizeUp({ mid: 1, videos: [{ bvid: 'BV1', source: 'weird' }] }).videos[0].source, 'hot');
eq('tags 非数组归空', normalizeUp({ mid: 1, videos: [{ bvid: 'BV1', tags: 'x' }] }).videos[0].tags, []);

/* ---------------- 派生字段：备份要能还原行为，不能只还原视频（P0-2） ---------------- */
{
  const src = UP(7, '带元信息', [V('BV1', 't', 1, ['x'])], {
    fetchedAt: 2000,
    fans: 12345,
    tids: [{ tid: 160, name: '生活', count: 5 }],
    tidsAt: 1999,
    fetchedMode: 'lite',
    fetchedTagLimit: 20,
    fetchedWithTname: true,
    emptyKind: 'blocked',
    error: '风控',
    errorCode: -412,
    removed: true,
  });
  const n = normalizeUp(src);
  eq('保留 fans', n.fans, 12345);
  eq('保留 tids', n.tids, [{ tid: 160, name: '生活', count: 5 }]);
  eq('保留 fetchedMode', n.fetchedMode, 'lite');
  eq('保留 fetchedTagLimit', n.fetchedTagLimit, 20);
  eq('保留 fetchedWithTname', n.fetchedWithTname, true);
  eq('保留 emptyKind', n.emptyKind, 'blocked');
  eq('保留 errorCode', n.errorCode, -412);
  eq('保留 removed', n.removed, true);

  // 旧记录（没有这些字段）不能凭空多出来
  eq('旧记录不多出字段', Object.keys(normalizeUp(UP(8, 'b'))).sort().join(','), 'face,fetchedAt,mid,origTag,sign,special,status,uname,videos');

  // 导出 → 导入 → 再导出，派生字段一路不丢
  const b1 = buildBundle({ ups: [src] });
  const { data } = mergeBundle({ ups: {} }, b1);
  const b2 = buildBundle({ ups: Object.values(data.ups) });
  for (const k of ['fans', 'tids', 'fetchedMode', 'fetchedTagLimit', 'fetchedWithTname', 'emptyKind']) {
    eq(`往返保留 ${k}`, JSON.stringify(b2.ups[0][k]), JSON.stringify(b1.ups[0][k]));
  }

  // 最关键的一条：emptyKind 丢了会让 63 个「确认无投稿」的号被重新全量抓
  const emptyOk = normalizeUp({ mid: 9, uname: '空号', videos: [], status: 'empty', emptyKind: 'no-upload', fetchedAt: 1000 });
  eq('往返后「确认无投稿」仍被跳过', planWork(emptyOk, normalizeTarget({ mode: 'standard' })).reason, 'no-upload');
}

/* ---------------- N-1：有视频的包必须能清掉本地的「确认无投稿」 ---------------- */
{
  const cur = {
    ups: { 5: { mid: 5, uname: 'x', videoCount: 0, emptyKind: 'no-upload', fetchedAt: 1000, status: 'empty' } },
  };
  const b = buildBundle({
    ups: [{ mid: 5, uname: 'x', videos: [V('BV1', 't', 1, ['a'])], fetchedAt: 2000, status: 'ok' }],
  });
  // 有视频 → 一定不是空号，包里要显式写 null，否则合并时清不掉本地旧值
  eq('有视频时包里显式写 emptyKind:null', b.ups[0].emptyKind, null);

  const { data } = mergeBundle(cur, b);
  eq('合并后 emptyKind 被清掉', data.ups[5].emptyKind, null);
  eq('视频来自新包', data.ups[5].videos.length, 1);

  // 反向：源库本来就是空号，不能把本地的 no-upload 抹掉
  const cur2 = { ups: { 6: { mid: 6, uname: 'y', videoCount: 0, emptyKind: 'no-upload', fetchedAt: 1000, status: 'empty' } } };
  const b2 = buildBundle({ ups: [{ mid: 6, uname: 'y', videos: [], fetchedAt: 2000, status: 'empty' }] });
  eq('没视频时包里不写 emptyKind', 'emptyKind' in b2.ups[0], false);
}

/* ---------------- 组装 ---------------- */

{
  const b = buildBundle({
    account: { mid: 9, uname: '我' },
    followings: { total: 2, pages: 1, ts: 111, list: [{ mid: 1, uname: 'A', tag: [3] }] },
    ups: [UP(1, 'A', [V('BV1', 't', 10, ['x'])]), UP(2, 'B')],
    categories: [{ name: '游戏', keywords: ['游戏'] }],
    assignments: { 1: '游戏' },
    source: 'extension',
  });
  eq('schema 正确', b.schema, SCHEMA);
  eq('来源被记录', b.source, 'extension');
  eq('UP 数量', b.ups.length, 2);
  ok('带导出时间', typeof b.exportedAt === 'string' && b.exportedAt.includes('T'));
  eq('关注列表随包带出', b.followings.list.length, 1);
  eq('归属随包带出', b.assignments['1'], '游戏');
  ok('对象形式输入也支持', buildBundle({ ups: { 1: UP(1, 'A') } }).ups.length === 1);
}

/* ---------------- 校验 ---------------- */

eq('空对象被拒', validateBundle(null).ok, false);
eq('版本不符被拒', validateBundle({ schema: 'other/1', ups: [] }).ok, false);
eq('缺 ups 被拒', validateBundle({ schema: SCHEMA }).ok, false);
eq('数量异常被拒', validateBundle({ schema: SCHEMA, ups: new Array(20001).fill({}) }).ok, false);
eq('正常包通过', validateBundle({ schema: SCHEMA, ups: [] }).ok, true);

/* ---------------- 合并 ---------------- */

// 新 mid 直接加入
{
  const { data, stats } = mergeBundle({ ups: {} }, { schema: SCHEMA, ups: [UP(1, 'A', [V('BV1', 't', 1, [])])] });
  eq('新增 1 个 UP', stats.addedUps, 1);
  eq('新增视频数', stats.addedVideos, 1);
  eq('数据落地', Object.keys(data.ups).length, 1);
}

// 对方的更新 → 采用对方
{
  const cur = { ups: { 1: UP(1, 'A', [V('OLD', 't', 1, [])], { fetchedAt: 100 }) } };
  const inc = { schema: SCHEMA, ups: [UP(1, 'A', [V('NEW', 't', 1, [])], { fetchedAt: 200 })] };
  const { data, stats } = mergeBundle(cur, inc);
  eq('采用更新的数据', stats.updatedUps, 1);
  eq('新视频生效', data.ups[1].videos[0].bvid, 'NEW');
  eq('不修改入参（纯函数）', cur.ups[1].videos[0].bvid, 'OLD');
}

// 本地更新 → 保留本地
{
  const cur = { ups: { 1: UP(1, 'A', [V('NEW', 't', 1, [])], { fetchedAt: 900 }) } };
  const inc = { schema: SCHEMA, ups: [UP(1, 'A', [V('OLD', 't', 1, [])], { fetchedAt: 100 })] };
  const { data, stats } = mergeBundle(cur, inc);
  eq('保留本地', stats.keptUps, 1);
  eq('本地数据没被覆盖', data.ups[1].videos[0].bvid, 'NEW');
}

// 本地没视频，对方有 → 无论时间都补上
{
  const cur = { ups: { 1: UP(1, 'A', [], { fetchedAt: 999 }) } };
  const inc = { schema: SCHEMA, ups: [UP(1, 'A', [V('BV1', 't', 1, [])], { fetchedAt: 1 })] };
  const { data, stats } = mergeBundle(cur, inc);
  eq('空数据让位给有数据的', stats.updatedUps, 1);
  eq('视频被补上', data.ups[1].videos.length, 1);
}

// 保留本地的元信息补全
{
  const cur = { ups: { 1: { mid: 1, uname: '', face: '', origTag: 0, videos: [V('BV1', 't', 1, [])], fetchedAt: 999 } } };
  const inc = { schema: SCHEMA, ups: [{ mid: 1, uname: '补上的名字', face: 'http://f', videos: [], fetchedAt: 1 }] };
  const filled = mergeBundle(cur, inc).data;
  eq('本地空名字被补全', filled.ups[1].uname, '补上的名字');
  eq('本地已有名字不覆盖', mergeBundle({ ups: { 1: { mid: 1, uname: '原名', videos: [V('B', 't', 1, [])], fetchedAt: 999 } } }, inc).data.ups[1].uname, '原名');
}

// 归属：默认不覆盖人工判断
{
  const cur = { ups: {}, assignments: { 1: '游戏' } };
  const inc = { schema: SCHEMA, ups: [], assignments: { 1: '科技', 2: '美食' } };
  const { data, stats } = mergeBundle(cur, inc);
  eq('已有归属不被覆盖', data.assignments['1'], '游戏');
  eq('缺失归属被补上', data.assignments['2'], '美食');
  eq('补了 1 个', stats.addedAssignments, 1);
  eq('保留 1 个', stats.keptAssignments, 1);

  const forced = mergeBundle(cur, inc, { overwriteAssignments: true });
  eq('强制覆盖时采用对方', forced.data.assignments['1'], '科技');
}

// 分类：本地为空才采用
{
  const cur = { ups: {}, categories: [] };
  const inc = { schema: SCHEMA, ups: [], categories: [{ name: '游戏', keywords: ['游戏'] }] };
  eq('本地为空时采用对方分类', mergeBundle(cur, inc).data.categories.length, 1);

  const cur2 = { ups: {}, categories: [{ name: '我的分类', keywords: ['x'] }] };
  eq('本地有分类时保留本地', mergeBundle(cur2, inc).data.categories[0].name, '我的分类');
}

// 关注列表取较新
{
  const cur = { ups: {}, followings: { ts: 100, list: [{ mid: 1 }] } };
  const inc = { schema: SCHEMA, ups: [], followings: { ts: 200, list: [{ mid: 1 }, { mid: 2 }] } };
  eq('采用较新的关注列表', mergeBundle(cur, inc).data.followings.list.length, 2);
  const incOld = { schema: SCHEMA, ups: [], followings: { ts: 50, list: [{ mid: 9 }] } };
  eq('较旧的忽略', mergeBundle(cur, incOld).data.followings.list.length, 1);
}

// 特别关注标记不被合并冲掉
{
  const cur = { ups: { 1: { mid: 1, origTag: -10, special: true, videos: [V('B', 't', 1, [])], fetchedAt: 1 } } };
  const inc = { schema: SCHEMA, ups: [{ mid: 1, origTag: 0, videos: [V('B2', 't', 1, [])], fetchedAt: 999 }] };
  const { data } = mergeBundle(cur, inc);
  ok('特别关注标记保留', data.ups[1].special === true);
}

// 幂等：同一个包导入两次，第二次不应产生新增
{
  const bundle = buildBundle({ ups: [UP(1, 'A', [V('BV1', 't', 1, [])])], assignments: { 1: '游戏' }, source: 'app' });
  const first = mergeBundle({ ups: {}, assignments: {} }, bundle);
  const second = mergeBundle(first.data, bundle);
  eq('二次导入无新增 UP', second.stats.addedUps, 0);
  eq('二次导入无新增归属', second.stats.addedAssignments, 0);
  eq('二次导入不重复视频', second.data.ups[1].videos.length, 1);
}

/* ---------------- P1-4：origTag 0 不能被 || 吞 ---------------- */
{
  const cur = {
    ups: { 9: { mid: 9, uname: 'a', videos: [{ bvid: 'B1' }], videoCount: 1, origTag: 0, fetchedAt: 100 } },
  };
  const { data } = mergeBundle(cur, {
    ups: [{ mid: 9, uname: 'a', videos: [{ bvid: 'B2' }], videoCount: 1, origTag: 5, fetchedAt: 999 }],
  });
  // 0 = 默认分组，用 || 会当成空值被对方覆盖，手动归属就丢了
  eq('origTag 0 不被对方覆盖', data.ups[9].origTag, 0);
}

/* ---------------- P1-5：导入后清理与当前分类不一致的手动归属 ---------------- */
{
  const p = pruneInvalidAssignments(
    { 1: ['不存在的组', '游戏'], 2: ['只有旧组'], 3: '美食' },
    [{ name: '游戏' }, { name: '美食' }],
    { single: true }
  );
  eq('P1-5 有效归属保留并归一为单字符串', p.assignments, { 1: '游戏', 3: '美食' });
  eq('P1-5 统计到 2 条含失效归属的记录', p.pruned, 2);
  ok('P1-5 报出全部失效分类名', p.staleNames.includes('不存在的组') && p.staleNames.includes('只有旧组'));

  // 端到端 mergeBundle：本地保留 ['游戏']，导入桌面包带来多分类数组与不存在分类
  const cur = { ups: {}, categories: [{ name: '游戏', keywords: ['游戏'] }], assignments: {} };
  const inc = {
    schema: SCHEMA,
    ups: [],
    categories: [{ name: '桌面独有', keywords: ['x'] }],
    assignments: { 10: ['桌面独有', '游戏'], 11: ['桌面独有'] },
  };
  const merged = mergeBundle(cur, inc, { pruneAssignments: true, singleAssignment: true });
  eq('P1-5 合并保留本地分类后失效归属被清理', merged.data.assignments, { 10: '游戏' });
  eq('P1-5 stats 记录被清理条数', merged.stats.prunedAssignments, 2);
}

/* ---------------- N-27：categories=[] 时 prune 必须清空失效归属；parseOrigTag 单一出处 ---------------- */
{
  const emptyPrune = pruneInvalidAssignments({ 1: ['旧分类'], 2: '另一旧类' }, []);
  eq('N-27 categories=[] 且 prune=true 时清空全部失效归属', emptyPrune.assignments, {});
  eq('N-27 categories=[] 正确统计被清理条数', emptyPrune.pruned, 2);

  const normOnly = pruneInvalidAssignments({ 1: ['旧分类'] }, [], { single: true, prune: false });
  eq('N-27 prune=false 时仅归一为单字符串不删除', normOnly.assignments, { 1: '旧分类' });
  eq('N-27 prune=false 时 pruned 为 0', normOnly.pruned, 0);

  const mergedEmpty = mergeBundle(
    { ups: {}, categories: [], assignments: {} },
    { schema: SCHEMA, ups: [], categories: [], assignments: { 10: '旧分类' } },
    { pruneAssignments: true, singleAssignment: true }
  );
  eq('N-27 mergeBundle 在 categories=[] 时清空失效导入归属', mergedEmpty.data.assignments, {});
  eq('N-27 mergeBundle 记录 prunedAssignments=1', mergedEmpty.stats.prunedAssignments, 1);

  eq('parseOrigTag 空数组归为默认分组 0', parseOrigTag([]), { origTag: 0, special: false });
  eq('parseOrigTag [-10] 标为特别关注', parseOrigTag([-10]), { origTag: -10, special: true });
  eq('parseOrigTag [123, -10] 同时保留主组与特别关注', parseOrigTag([123, -10]), { origTag: 123, special: true });
}

/* ---------------- P2-2 / P2-5：normalizeUp 过滤后判状态 + mergeBundle 统计与 total 合并 ---------------- */
{
  const badVid = normalizeUp({ mid: 1, videos: [null, { title: '无 bvid' }] });
  eq('P2-2 videos 过滤后为空时 status 不应标 ok', badVid.status, 'pending');
  eq('P2-2 有效 videos 仍为空数组', badVid.videos, []);

  const m1 = mergeBundle({ ups: {}, assignments: {} }, { schema: SCHEMA, ups: [], assignments: {} });
  eq('P2-5 stats 初始化 updatedAssignments 为 0', m1.stats.updatedAssignments, 0);

  const m2 = mergeBundle(
    { ups: {}, followings: { total: 100, pages: 2, ts: 100 } },
    { schema: SCHEMA, ups: [], followings: { total: 120, pages: 3, ts: 200 } }
  );
  eq('P2-5 followings 仅含 total（无 list）且更新时采纳 incoming', m2.data.followings.total, 120);
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
