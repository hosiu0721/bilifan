// 自测：抓取计划（补抓 vs 全抓）与引擎分派
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../app/store.js';
import { createCrawler } from '../app/crawler.js';
import { planWork, planAll, normalizeTarget, MODE_RANK } from '../src/workplan.js';

let pass = 0;
let fail = 0;
const eq = (n, a, b) => {
  const ok = JSON.stringify(a) === JSON.stringify(b);
  ok ? pass++ : fail++;
  console.log(`${ok ? '✅' : '❌'} ${n}${ok ? '' : `\n   期望 ${JSON.stringify(b)}\n   实际 ${JSON.stringify(a)}`}`);
};
const ok = (n, c) => eq(n, !!c, true);

const V = (bvid, tags = [], tname = '') => ({ bvid, title: 't', play: 1, pubdate: 0, tname, source: 'hot', tags });
const up = (over = {}) => ({ mid: 1, uname: 'u', videos: [], fetchedAt: Date.now(), ...over });

/* ================= 目标归一化 ================= */

eq('强度顺序', [MODE_RANK.lite, MODE_RANK.standard, MODE_RANK.full], [0, 1, 2]);
eq('lite 默认取 2 个标签', normalizeTarget({ mode: 'lite' }).tagLimit, 2);
eq('standard 默认取 5 个标签', normalizeTarget({ mode: 'standard' }).tagLimit, 5);
eq('full 默认取 10 个标签', normalizeTarget({ mode: 'full' }).tagLimit, 10);
eq('未知强度回退 standard', normalizeTarget({ mode: 'xxx' }).mode, 'standard');
eq('标签数封顶 10', normalizeTarget({ mode: 'full', tagLimit: 99 }).tagLimit, 10);
eq('期望视频数 = 最近 + 热门', normalizeTarget({ recentN: 3, hotN: 4 }).wantVideos, 7);

/* ================= 单个 UP 的判定 ================= */

{
  const p = planWork(up({ videos: [] }), normalizeTarget({ mode: 'full' }));
  eq('没数据 → 全抓', p.action, 'full');
  eq('原因标记', p.reason, 'no-data');
}

{
  // lite 抓过：视频有 3 个有标签，热门池不可信
  const u = up({ fetchedMode: 'lite', videos: [V('a', ['x']), V('b', ['y']), V('c', ['z']), V('d')] });
  const p = planWork(u, normalizeTarget({ mode: 'standard' }));
  eq('lite → standard：走补抓', p.action, 'fill');
  ok('需要补标签', p.needTags > 0);
  ok('需要重新取热门池', p.needList);

  const p2 = planWork(u, normalizeTarget({ mode: 'lite' }));
  eq('lite → lite：只补 0 个标签（已有 3 ≥ 2）', p2.needTags, 0);
  ok('同强度不该补热门池', !p2.needList);
  eq('同强度已达标 → 跳过', p2.action, 'skip');
}

{
  // standard 抓过：10 个视频里 5 个有标签，切到 full 只需补剩下 5 个的标签
  const videos = [
    ...['a', 'b', 'c', 'd', 'e'].map((b) => V(b, ['t'])),
    ...['f', 'g', 'h', 'i', 'j'].map((b) => V(b)),
  ];
  const u = up({ fetchedMode: 'standard', videos });
  const p = planWork(u, normalizeTarget({ mode: 'full' }));
  eq('standard → full：补 5 个标签', p.needTags, 5);
  eq('standard → full：不需要重取列表', p.needList, false);
  eq('standard → full：属于补抓', p.action, 'fill');
}

{
  // full 抓过，降到 standard 什么都不用做
  const videos = Array.from({ length: 10 }, (_, i) => V('b' + i, ['t']));
  const u = up({ fetchedMode: 'full', videos });
  eq('full → standard：跳过', planWork(u, normalizeTarget({ mode: 'standard' })).action, 'skip');
}

{
  // 分区缺失
  const videos = ['a', 'b', 'c', 'd', 'e'].map((b) => V(b, ['t']));
  const u = up({ fetchedMode: 'standard', videos });
  const p = planWork(u, normalizeTarget({ mode: 'standard', withTname: true }));
  ok('勾了分区但本地没有 → 要补', p.needTname);
  eq('动作是补抓', p.action, 'fill');
}

/* ================= 确认无投稿的不再重抓 ================= */

{
  const u = up({ emptyKind: 'no-upload', videos: [], fetchedAt: Date.now() });
  eq('确认无投稿 → 跳过', planWork(u, normalizeTarget({ mode: 'full' })).action, 'skip');
  eq('原因标记', planWork(u, normalizeTarget({ mode: 'full' })).reason, 'no-upload');
  eq('强制重抓（-1）时仍要抓', planWork(u, normalizeTarget({ mode: 'full' }), { ttlHours: -1 }).action, 'full');
}

{
  // 接口返空的不算 no-upload，要继续重试
  const u = up({ emptyKind: 'blocked', status: 'fail', videos: [], fetchedAt: Date.now() });
  eq('接口返空 → 仍然要抓', planWork(u, normalizeTarget({ mode: 'full' })).action, 'full');
}

/* ================= 粉丝数与发布时间 ================= */

{
  const videos = [V('a', ['t'], ''), V('b', ['t'], '')];
  const u = up({ fetchedMode: 'full', videos: videos.map((v) => ({ ...v, pubdate: 1790000000 })) });

  eq('未勾选时不补信息', planWork(u, normalizeTarget({ mode: 'full' })).action, 'skip');
  const p = planWork(u, normalizeTarget({ mode: 'full', withInfo: true }));
  eq('勾选后要补粉丝数', p.needFans, true);
  eq('已有发布时间就不用再补', p.needPubdate, false);
  eq('动作是补抓', p.action, 'fill');
}

{
  const u = up({ fetchedMode: 'full', fans: 12345, videos: [V('a', ['t']), V('b', ['t'])] });
  const p = planWork(u, normalizeTarget({ mode: 'full', withInfo: true }));
  eq('发布时间全缺 → 要补', p.needPubdate, true);
  eq('粉丝数已有 → 不补', p.needFans, false);
}

{
  const u = up({ fetchedMode: 'full', fans: 1, videos: [{ ...V('a', ['t']), pubdate: 1790000000 }] });
  eq('两项都齐了 → 跳过', planWork(u, normalizeTarget({ mode: 'full', withInfo: true })).action, 'skip');
}

/* ================= 时间策略 ================= */

{
  const old = up({ videos: [V('a', ['x']), V('b')], fetchedAt: Date.now() - 100 * 3600e3 });
  eq('永久保存：旧数据不因为"旧"而重抓（只补缺口）', planWork(old, normalizeTarget({ mode: 'standard' }), { ttlHours: 0 }).action, 'fill');
  eq('视频都齐了就是跳过，不因为放久了重抓', planWork(up({ videos: [V('a', ['x'])], fetchedAt: Date.now() - 100 * 3600e3 }), normalizeTarget({ mode: 'lite' }), { ttlHours: 0 }).action, 'skip');
  eq('设 24 小时过期：旧数据重抓', planWork(old, normalizeTarget({ mode: 'standard' }), { ttlHours: 24 }).action, 'full');
  eq('强制重抓（-1）：即使刚抓过也重抓', planWork(up({ videos: [V('a', ['x'])], fetchedMode: 'full' }), normalizeTarget({ mode: 'full' }), { ttlHours: -1 }).action, 'full');
}

/* ================= 批量计划 ================= */

{
  const ups = [
    up({ mid: 1, videos: [] }),
    up({ mid: 2, fetchedMode: 'lite', videos: [V('a', ['x'])] }),
    up({ mid: 3, fetchedMode: 'full', videos: Array.from({ length: 10 }, (_, i) => V('c' + i, ['t'])) }),
    up({ mid: 4, special: true, videos: [] }),
  ];
  const r = planAll(ups, normalizeTarget({ mode: 'full' }));
  eq('全抓 2 个（含特别关注）', r.stats.full, 2);
  eq('补抓 1 个', r.stats.fill, 1);
  eq('跳过 1 个', r.stats.skip, 1);
  eq('特别关注也进入计划', r.stats.total, 4);
  ok('全抓排在补抓前面', r.items[0].plan.action === 'full');
  ok('摘要能给人看', /全抓 2 个/.test(r.stats.summary));
  // 特别关注只是不写回，不等于不抓 —— 之前搞混过，导致这些 UP 永远没数据
  ok('特别关注的动作是 full', r.items.find((i) => i.up.mid === 4)?.plan.action === 'full');
  ok('特别关注不会被跳过', r.items.some((i) => i.up.special));

  const capped = planAll(ups, normalizeTarget({ mode: 'full' }), { limit: 1 });
  eq('limit 生效', capped.items.length, 1);
}

/* ================= 引擎分派 ================= */

function mkStore() {
  const s = new Store(join(mkdtempSync(join(tmpdir(), 'bf-plan-')), 'db.json'));
  return s;
}

function mkCrawler(store, { fulls, fills }) {
  let clock = 1_000_000;
  return createCrawler({
    store,
    planAll,
    normalizeTarget,
    sleep: async (ms) => {
      clock += ms;
    },
    now: () => clock,
    fetchUp: async (mid) => {
      fulls.push(mid);
      return { videos: [V('BV' + mid, ['新']), V('BX' + mid, ['新'])], errors: [] };
    },
    fillUp: async (u, p) => {
      fills.push({ mid: u.mid, needTags: p.needTags, needList: p.needList });
      const videos = (u.videos ?? []).map((v) => ({ ...v, tags: v.tags?.length ? v.tags : ['补的'] }));
      return { videos, errors: [], filled: { tags: p.needTags, list: p.needList ? 1 : 0, tname: 0 } };
    },
  });
}

{
  const store = mkStore();
  store.syncFollowings([{ mid: 1, uname: 'A' }, { mid: 2, uname: 'B' }]);
  // 1 号：lite 抓过；2 号：什么都没有
  store.saveUpVideos(1, { videos: [V('BV1', ['x']), V('BV2')], mode: 'lite', tagLimit: 2 });
  const fulls = [];
  const fills = [];
  const crawler = mkCrawler(store, { fulls, fills });

  const st = await crawler.run({ mode: 'standard', ttlHours: 0, concurrency: 1 });
  eq('引擎跑完', st.phase, 'done');
  eq('只有没数据的走全抓', fulls, [2]);
  eq('已抓过的走补抓', fills.map((f) => f.mid), [1]);
  ok('补抓需要补标签', fills[0].needTags > 0);
  ok('lite 升级要重取热门池', fills[0].needList);
  eq('统计分开计数', [st.ok, st.filled], [1, 1]);
  eq('记录的强度已更新', store.getUp(1).fetchedMode, 'standard');
}

{
  // 再跑一次：全部达标，应该没有任何任务
  const store = mkStore();
  store.syncFollowings([{ mid: 1, uname: 'A' }]);
  store.saveUpVideos(1, {
    videos: Array.from({ length: 10 }, (_, i) => V('BV' + i, ['t'])),
    mode: 'full',
    tagLimit: 10,
  });
  const fulls = [];
  const fills = [];
  const crawler = mkCrawler(store, { fulls, fills });
  const st = await crawler.run({ mode: 'full', ttlHours: 0 });
  eq('已达标时没有任务', st.total, 0);
  eq('也没有调用全抓', fulls.length, 0);
}

{
  // 强制重抓：全部走全抓
  const store = mkStore();
  store.syncFollowings([{ mid: 1, uname: 'A' }]);
  store.saveUpVideos(1, { videos: [V('BV1', ['x'])], mode: 'full', tagLimit: 10 });
  const fulls = [];
  const fills = [];
  const crawler = mkCrawler(store, { fulls, fills });
  const st = await crawler.run({ mode: 'full', ttlHours: -1 });
  eq('强制重抓走全抓', fulls, [1]);
  eq('没有补抓', fills.length, 0);
  eq('完成 1 个', st.ok, 1);
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
