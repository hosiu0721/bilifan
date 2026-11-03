// 自测：可移植数据包（格式 + 合并）。合并写错会静默毁掉用户几小时抓取，必须锁死。
import { SCHEMA, buildBundle, validateBundle, mergeBundle, normalizeUp } from '../src/portable.js';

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

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
