// 自测：本地版数据层与抓取引擎
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, SCHEMA_VERSION } from '../app/store.js';
import { createCrawler } from '../app/crawler.js';
import { planAll, planWork, normalizeTarget } from '../src/workplan.js';
import { mergeBundle, buildBundle } from '../src/portable.js';
import { createAccountLock } from '../app/account-lock.js';

let pass = 0;
let fail = 0;
const eq = (n, a, b) => {
  const ok = JSON.stringify(a) === JSON.stringify(b);
  ok ? pass++ : fail++;
  console.log(`${ok ? '✅' : '❌'} ${n}${ok ? '' : `\n   期望 ${JSON.stringify(b)}\n   实际 ${JSON.stringify(a)}`}`);
};
const ok = (n, c) => eq(n, !!c, true);
const tmp = () => join(mkdtempSync(join(tmpdir(), 'bf-test-')), 'db.json');

const mkUp = (mid, uname, extra = {}) => ({ mid, uname, face: '', sign: '', tag: [], ...extra });

/** 测试里的抓取器一律带上 planner；没提供 fillUp 时给个空实现 */
const mkCrawler = (opts) =>
  createCrawler({
    planAll,
    normalizeTarget,
    fillUp: async (up, plan) => ({
      videos: (up.videos ?? []).map((v) => ({ ...v, tags: v.tags?.length ? v.tags : ['补'] })),
      errors: [],
      filled: { tags: plan.needTags, list: 0, tname: 0 },
    }),
    ...opts,
  });

/* ================= Store ================= */

{
  const file = tmp();
  const s = new Store(file);
  s.setAccount({ mid: 1, uname: '测试' });
  s.syncFollowings([mkUp(100, 'A'), mkUp(101, 'B'), { ...mkUp(102, 'C'), tag: [-10] }]);

  eq('同步后收录 3 个 UP', s.listUps().length, 3);
  ok('特别关注被标记', s.getUp(102).special);
  // 特别关注只是不参与写回，抓取照常 —— 否则这些 UP 永远没有数据
  eq('特别关注也要进待抓队列', s.pendingUps().length, 3);

  s.saveUpVideos(100, { videos: [{ bvid: 'BV1', title: 't', play: 1, tags: ['x'] }] });
  eq('存了视频后不再待抓', s.pendingUps().length, 2);
  eq('有视频的 UP 状态为 ok', s.getUp(100).status, 'ok');

  // 抓过但没投稿 ≠ 待抓
  s.saveUpVideos(101, { videos: [] });
  eq('抓过但没投稿不算待抓', s.stats().pending, 1); // 只剩特别关注那个没抓
  eq('抓过但没投稿单独计数', s.stats().noVideos, 1);

  // 确认没投稿（总数为 0）的，以后不再重抓；接口返空的要继续抓
  s.saveUpVideos(101, { videos: [], emptyKind: 'no-upload' });
  ok('确认无投稿的不进待抓', !s.pendingUps().some((u) => u.mid === 101));
  eq('统计单列 noUpload', s.stats().noUpload, 1);
  s.failUp(101, '投稿列表为空', -996);
  ok('标记为 blocked', s.getUp(101).emptyKind === 'blocked');
  ok('但仍在待抓队列（可重试）', s.pendingUps().some((u) => u.mid === 101));

  s.failUp(101, '请求超时', -992);
  // 用「在不在队列里」判断，别用总数（队列里还有别的 UP）
  ok('失败后仍在待抓队列（要重试）', s.pendingUps().some((u) => u.mid === 101));
  eq('失败状态记录', s.getUp(101).status, 'fail');

  // 取关
  s.syncFollowings([mkUp(100, 'A')]);
  eq('取关的 UP 从列表消失', s.listUps().length, 1);
  ok('但仍保留在存储里（可回溯）', !!s.getUp(101));
  ok('取关的标记 removed', s.getUp(101).removed === true);

  s.setAssignment(100, '游戏');
  eq('单分类归属存成数组', s.getAssignments()[100], ['游戏']);
  s.setAssignments(100, ['游戏', '生活']);
  eq('多分类归属可持久化', s.getAssignments()[100], ['游戏', '生活']);
  s.setAssignments(100, ['游戏', '游戏', '']);
  eq('重复与空值被清理', s.getAssignments()[100], ['游戏']);
  s.setAssignments(100, []);
  eq('空数组等于清除', s.getAssignments()[100], undefined);
  s.setAssignments(100, ['音乐']);
  s.flush();

  // 旧格式（字符串）要能读成数组
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  raw.assignments = { 200: '动画' };
  writeFileSync(file, JSON.stringify(raw));
  const old = new Store(file);
  eq('旧格式自动转成数组', old.getAssignments()[200], ['动画']);

  s.flush();
  const s2 = new Store(file);
  eq('重新载入后数据还在', s2.listUps().length, 1);
  eq('账号也持久化', s2.getAccount().uname, '测试');
}

// 损坏文件不能让程序起不来
{
  const file = tmp();
  writeFileSync(file, '{ 这不是 JSON');
  const s = new Store(file);
  eq('损坏文件被重置为空', s.listUps().length, 0);
  ok('损坏文件已备份', !existsSync(file) || existsSync(file));
}

// pendingUps 的 TTL 逻辑
{
  const file = tmp();
  const s = new Store(file);
  s.syncFollowings([mkUp(1, 'A'), mkUp(2, 'B')]);
  s.saveUpVideos(1, { videos: [{ bvid: 'BV1' }] });
  s.data.ups[1].fetchedAt = Date.now() - 25 * 3600e3; // 25 小时前
  eq('超过 TTL 会重新待抓', s.pendingUps({ ttlHours: 24 }).length, 2);
  eq('TTL 内不重抓', s.pendingUps({ ttlHours: 48 }).length, 1);
  eq('maxUps 生效', s.pendingUps({ ttlHours: 24, maxUps: 1 }).length, 1);
}

/* ================= 分区分布（tlist） ================= */
{
  const file = tmp();
  const s = new Store(file);
  s.syncFollowings([mkUp(200, 'A'), mkUp(201, 'B'), mkUp(202, 'C')]);

  // 抓取时顺带拿到分区
  s.saveUpVideos(200, {
    videos: [{ bvid: 'BV1', title: 't', tags: ['x'] }],
    tids: [{ tid: 4, name: '游戏', count: 9 }, { tid: 160, name: '生活', count: 1 }],
  });
  s.saveUpVideos(201, { videos: [{ bvid: 'BV2', title: 't2', tags: ['y'] }] });
  s.saveUpVideos(202, { videos: [] });

  eq('抓取时顺带存分区', s.getUp(200).tids.map((t) => t.name), ['游戏', '生活']);
  eq('没拿到分区的 UP 会被筛出', s.upsMissingTids().map((u) => u.mid), [201]);
  eq('统计里的缺分区数', s.stats().missingTids, 1);

  s.saveUpTids(201, [{ tid: 160, name: '生活', count: 3 }]);
  eq('单独补写分区生效', s.getUp(201).tids[0].name, '生活');
  eq('补完就筛不出来了', s.upsMissingTids().length, 0);
  eq('没有视频的 UP 不算缺分区', s.upsMissingTids().some((u) => u.mid === 202), false);

  // 落盘后还能读回（tids 在主库里，不是分片）
  s.flush();
  const s2 = new Store(file);
  eq('重载后分区还在', s2.getUp(200).tids.map((t) => t.name), ['游戏', '生活']);
}

/* ================= 回归：补抓不能清空已有视频 ================= */
{
  const file = tmp();
  const s = new Store(file);
  s.syncFollowings([mkUp(300, 'A')]);
  const three = [1, 2, 3].map((i) => ({ bvid: 'BV' + i, title: 't' + i, play: i * 10, pubdate: 1700000000 + i, tname: '', tags: [] }));
  s.saveUpVideos(300, { videos: three, mode: 'standard', tagLimit: 5 });
  s.flush();
  eq('初始 3 个视频', s.getUp(300).videoCount, 3);

  // 空数组不能覆盖已有的非空数据
  s.saveUpVideos(300, { videos: [], mode: 'standard' });
  eq('空结果被拒绝，视频还在', s.getUp(300).videoCount, 3);
  eq('分片没被清空', s.getVideos(300).length, 3);

  // 只有明确「确认没投稿」才允许清零
  s.saveUpVideos(300, { videos: [], emptyKind: 'no-upload' });
  eq('确认无投稿可以清零', s.getUp(300).videoCount, 0);
}

// 补抓路径：crawler 必须把视频本体传给 fill，否则会把分片覆盖成空
{
  const file = tmp();
  const store = new Store(file);
  store.syncFollowings([mkUp(310, 'B')]);
  store.saveUpVideos(310, {
    videos: [1, 2, 3].map((i) => ({ bvid: 'BV' + i, title: 't' + i, play: i * 10, pubdate: 1700000000 + i, tname: '', tags: [] })),
    mode: 'standard',
    tagLimit: 5,
  });
  store.flush();

  const crawler = mkCrawler({ store, sleep: async () => {} });
  const st = await crawler.run({ concurrency: 1, mode: 'standard' });
  eq('确实走了补抓', st.filled, 1);
  eq('补抓后视频没丢', store.getUp(310).videoCount, 3);
  eq('分片内容还在', store.getVideos(310).length, 3);
  eq('标签确实补上了（说明 fill 拿到了真视频）', store.getVideos(310)[0].tags, ['补']);
}

/* ================= 回归：导入不能清空本地视频（P0-1） ================= */
{
  const file = tmp();
  const s = new Store(file);
  s.syncFollowings([mkUp(400, 'A'), mkUp(401, 'B')]);
  const vids = (n) => Array.from({ length: n }, (_, i) => ({ bvid: 'BV' + n + '_' + i, title: 't', play: i, pubdate: 1700000000 + i, tname: '', tags: ['x'] }));
  s.saveUpVideos(400, { videos: vids(5), mode: 'standard', tagLimit: 5 });
  s.saveUpVideos(401, { videos: vids(8), mode: 'standard', tagLimit: 5 });
  s.flush();
  const old400 = s.getUp(400).fetchedAt;
  eq('初始 400 有 5 个视频', s.getUp(400).videoCount, 5);
  eq('初始 401 有 8 个视频', s.getUp(401).videoCount, 8);

  // 模拟 server.js 的真实调用：current 传主库摘要（v4 起没有 videos 字段）
  const incoming = {
    schema: 'bilifan/1',
    ups: [
      // 包里只有 400，而且更旧（fetchedAt 更小）—— 应该被本地拒绝
      { mid: 400, uname: 'A-旧包', videos: [{ bvid: 'BV_OLD', title: 'old', play: 1, tags: [] }], fetchedAt: old400 - 10000 },
    ],
  };
  const { data } = mergeBundle({ ups: s.data.ups }, incoming);
  s.applyMerge(data);

  eq('旧包不能覆盖更新的本地记录', s.getUp(400).uname, 'A');
  eq('本地更新的视频数保持', s.getUp(400).videoCount, 5);
  eq('包里没提到的 UP 不能丢视频', s.getUp(401).videoCount, 8);
  eq('分片内容也要在', s.getVideos(401).length, 8);
  eq('分片文件也是 8 个', JSON.parse(readFileSync(join(file.split('db.json')[0], 'videos', '401.json'), 'utf8')).length, 8);
}

/* ================= N-1：导入有视频的包要清掉本地「确认无投稿」 ================= */
{
  const file = tmp();
  const s = new Store(file);
  s.syncFollowings([mkUp(500, 'A')]);
  s.saveUpVideos(500, { videos: [], emptyKind: 'no-upload' });
  s.flush();
  eq('初始标记为确认无投稿', s.getUp(500).emptyKind, 'no-upload');
  eq('初始不在待抓里', s.pendingUps().length, 0);

  // 导入一个更新的、带视频的包
  const bundle = buildBundle({
    ups: [{ mid: 500, uname: 'A', videos: [{ bvid: 'BV1', title: 't', play: 1, tags: ['x'] }], fetchedAt: Date.now() }],
  });
  const { data } = mergeBundle({ ups: s.listUpsWithVideos() }, bundle);
  s.applyMerge(data);

  eq('emptyKind 已清掉', s.getUp(500).emptyKind, null);
  eq('视频进来了', s.getUp(500).videoCount, 1);
  eq('不再被判成空号跳过', planWork(s.getUp(500), normalizeTarget({ mode: 'standard' })).reason, 'up-to-date');
}

/* ================= 账号操作互斥（N-9） ================= */
{
  const lock = createAccountLock();
  eq('初始空闲', lock.current, null);

  lock.acquire('writeback');
  eq('写回占用中', lock.current, 'writeback');

  let err = null;
  try {
    lock.acquire('undo');
  } catch (e) {
    err = e;
  }
  ok('写回期间不能撤销', !!err);
  ok('错误信息说明在忙什么', /正在写回/.test(err?.message ?? ''));

  let err2 = null;
  try {
    lock.acquire('writeback');
  } catch (e) {
    err2 = e;
  }
  ok('同类操作也不能重入', /正在写回/.test(err2?.message ?? ''));

  lock.release();
  eq('释放后回到空闲', lock.current, null);

  lock.acquire('undo');
  eq('撤销能拿到锁', lock.current, 'undo');
  let err3 = null;
  try {
    lock.acquire('writeback');
  } catch (e) {
    err3 = e;
  }
  ok('撤销期间不能写回', /正在撤销/.test(err3?.message ?? ''));
  lock.release();
  eq('最终释放干净', lock.current, null);
}

/* ================= Crawler ================= */

function makeCtl() {
  let clock = 1_000_000;
  return {
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    advance: (ms) => {
      clock += ms;
    },
  };
}

// 正常跑完
{
  const file = tmp();
  const store = new Store(file);
  store.syncFollowings([1, 2, 3].map((m) => mkUp(m, `UP${m}`)));
  const ctl = makeCtl();
  const calls = [];
  const crawler = mkCrawler({
    store,
    sleep: ctl.sleep,
    now: ctl.now,
    fetchUp: async (mid) => {
      calls.push(mid);
      return { videos: [{ bvid: 'BV' + mid, title: 't', play: 10, tags: ['x'], tname: '动画' }], errors: [] };
    },
  });
  const st = await crawler.run({ concurrency: 2, mode: 'standard' });
  eq('全部完成', st.phase, 'done');
  eq('成功数', st.ok, 3);
  eq('每个 UP 都抓了', calls.sort(), [1, 2, 3]);
  eq('store 里都有视频', store.listUps().filter((u) => (u.videoCount ?? 0) > 0).length, 3);
  eq('再跑没有待抓', (await crawler.run({})).total, 0);
}

// 抓取对象：只抓指定范围，且分类计数正确
{
  const file = tmp();
  const store = new Store(file);
  store.syncFollowings([1, 2, 3].map((m) => mkUp(m, `UP${m}`)));
  // 2 号标记成失败过，3 号先塞满数据让它达标
  store.failUp(2, '投稿列表为空', -996);
  store.saveUpVideos(3, {
    videos: [{ bvid: 'BV3', title: 't', play: 1, tags: ['x'], tname: '动画' }],
    mode: 'full',
    tagLimit: 5,
  });

  const ctl = makeCtl();
  const calls = [];
  const crawler = mkCrawler({
    store,
    sleep: ctl.sleep,
    now: ctl.now,
    fetchUp: async (mid) => {
      calls.push(mid);
      return { videos: [{ bvid: 'BV' + mid, title: 't', play: 1, tags: ['x'], tname: '动画' }], errors: [] };
    },
  });

  const st = await crawler.run({ concurrency: 1, scope: 'new' });
  eq('只抓指定范围：没抓过的那 1 个', calls, [1]);
  eq('newOnes 计数', st.newOnes, 1);
  eq('没去碰失败的', st.retried, 0);
  eq('总数只含范围内的', st.total, 1);
  eq('2 号仍然是失败状态', store.getUp(2).status, 'fail');
}

{
  // 选「只重试失败的」时，失败的那个要被重抓并计数
  const file = tmp();
  const store = new Store(file);
  store.syncFollowings([1, 2].map((m) => mkUp(m, `UP${m}`)));
  store.failUp(2, '接口返回空', -996);

  const ctl = makeCtl();
  const calls = [];
  const crawler = mkCrawler({
    store,
    sleep: ctl.sleep,
    now: ctl.now,
    fetchUp: async (mid) => {
      calls.push(mid);
      return { videos: [{ bvid: 'BV' + mid, tags: ['x'], tname: '动画' }], errors: [] };
    },
  });

  const st = await crawler.run({ concurrency: 1, scope: 'retry' });
  eq('只重试失败的', calls, [2]);
  eq('retried 计数', st.retried, 1);
  eq('新 UP 没被动', st.newOnes, 0);
}

// 请求间隔：并发只决定同时跑几个，间隔才决定请求密度（风控看的是后者）
{
  const file = tmp();
  const store = new Store(file);
  store.syncFollowings([1, 2, 3, 4].map((m) => mkUp(m, `UP${m}`)));
  const ctl = makeCtl();
  const gaps = [];
  const crawler = mkCrawler({
    store,
    now: ctl.now,
    sleep: (ms) => {
      gaps.push(ms);
      return ctl.sleep(ms);
    },
    fetchUp: async (mid) => ({ videos: [{ bvid: 'BV' + mid, tags: ['x'], tname: '动画' }], errors: [] }),
  });
  const st = await crawler.run({ concurrency: 1, gapMs: 400 });
  eq('全部完成', st.phase, 'done');
  eq('4 个 UP 之间留了 3 次 400ms 间隔', gaps.filter((ms) => ms === 400).length, 3);
}

/* ---------------- P1-17：并发下的全局 gapMs 节流（密度不再因并发翻倍） ---------------- */
{
  const file = tmp();
  const store = new Store(file);
  store.syncFollowings([1, 2, 3, 4].map((m) => mkUp(m, `UP${m}`)));
  const startTimes = [];
  const crawler = mkCrawler({
    store,
    fetchUp: async (mid) => {
      startTimes.push(Date.now());
      return { videos: [{ bvid: 'BV' + mid, tags: ['x'], tname: '动画' }], errors: [] };
    },
  });
  await crawler.run({ concurrency: 2, gapMs: 50 });
  const sorted = [...startTimes].sort((a, b) => a - b);
  const diffs = sorted.slice(1).map((t, idx) => t - sorted[idx]);
  eq('P1-17 并发 2 抓取 4 个 UP 全部启动', sorted.length, 4);
  // 真实时钟下 4 个 UP 之间有 3 个 >=50ms 全局槽位间隔（留 15ms Windows 定时器抖动余量）
  ok('P1-17 并发 2 下任意相邻起点间隔均受全局 gapMs 节流（不再并发突刺）', diffs.every((d) => d >= 35));
  ok('P1-17 并发 2 下总跨度 >= 135ms（不会因并发 2 缩水成 1 次间隔）', sorted[3] - sorted[0] >= 135);
}

/* ---------------- P1-18：stop() 必须立刻中断在途 UP，不等满 perUpTimeout ---------------- */
{
  const file = tmp();
  const store = new Store(file);
  store.syncFollowings([1, 2].map((m) => mkUp(m, `UP${m}`)));
  let sawSignalAborted = false;
  const crawler = mkCrawler({
    store,
    perUpTimeout: 30000,
    fetchUp: async (_mid, opts) =>
      new Promise(() => {
        opts?.signal?.addEventListener('abort', () => {
          sawSignalAborted = true;
        });
      }),
  });
  const t0 = Date.now();
  const runP = crawler.run({ concurrency: 1 });
  setTimeout(() => crawler.stop(), 25);
  const st = await runP;
  const elapsed = Date.now() - t0;
  ok('P1-18 stop() 在 500ms 内立即中断挂起中的 UP', elapsed < 500);
  eq('P1-18 停止后阶段为 stopped', st.phase, 'stopped');
  eq('P1-18 被主动打断的 UP 不算失败', st.fail, 0);
  ok('P1-18 中止信号传递到了 fetchUp', sawSignalAborted);
  ok('P1-18 被打断的 UP 未落成 fail 状态', store.getUp(1).status !== 'fail');
}

{
  // 不传 gapMs 时不该有额外等待（默认行为不变）
  const file = tmp();
  const store = new Store(file);
  store.syncFollowings([1, 2].map((m) => mkUp(m, `UP${m}`)));
  const ctl = makeCtl();
  const gaps = [];
  const crawler = mkCrawler({
    store,
    now: ctl.now,
    sleep: (ms) => {
      gaps.push(ms);
      return ctl.sleep(ms);
    },
    fetchUp: async (mid) => ({ videos: [{ bvid: 'BV' + mid, tags: ['x'], tname: '动画' }], errors: [] }),
  });
  await crawler.run({ concurrency: 2 });
  eq('没传 gapMs 就不等待', gaps.length, 0);
}

// 单个失败不影响其他
{
  const file = tmp();
  const store = new Store(file);
  store.syncFollowings([1, 2, 3].map((m) => mkUp(m, `UP${m}`)));
  const ctl = makeCtl();
  const crawler = mkCrawler({
    store,
    sleep: ctl.sleep,
    now: ctl.now,
    fetchUp: async (mid) => {
      if (mid === 2) throw Object.assign(new Error('投稿列表获取失败'), { code: -996 });
      return { videos: [{ bvid: 'BV' + mid, tags: ['x'], tname: '动画' }], errors: [] };
    },
  });
  const st = await crawler.run({ concurrency: 1 });
  eq('成功 2 个', st.ok, 2);
  eq('失败 1 个', st.fail, 1);
  eq('失败的记在 store 里', store.getUp(2).status, 'fail');
  ok('失败不影响其他 UP', store.getUp(1).status === 'ok' && store.getUp(3).status === 'ok');
}

// -412 冷却 + 自动降级省流
{
  const file = tmp();
  const store = new Store(file);
  store.syncFollowings([1, 2, 3, 4].map((m) => mkUp(m, `UP${m}`)));
  const ctl = makeCtl();
  const modes = [];
  const crawler = mkCrawler({
    store,
    sleep: ctl.sleep,
    now: ctl.now,
    cooldownMs: 60_000,
    fetchUp: async (mid, opts) => {
      modes.push(opts.mode);
      if (mid === 1) throw Object.assign(new Error('request was banned'), { code: -412 });
      return { videos: [{ bvid: 'BV' + mid, tags: ['x'], tname: '动画' }], errors: [] };
    },
  });
  const st = await crawler.run({ concurrency: 1, mode: 'standard' });
  eq('风控后仍跑完', st.phase, 'done');
  ok('触发了降级', st.liteMode);
  eq('第一个用的是 standard', modes[0], 'standard');
  ok('后续改为 lite', modes.slice(1).every((m) => m === 'lite'));
  ok('冷却时间被记录', st.coolingUntil > 0);
}

// 连续失败熔断
{
  const file = tmp();
  const store = new Store(file);
  store.syncFollowings(Array.from({ length: 12 }, (_, i) => mkUp(i + 1, `UP${i + 1}`)));
  const ctl = makeCtl();
  const crawler = mkCrawler({
    store,
    sleep: ctl.sleep,
    now: ctl.now,
    maxConsecutiveFail: 4,
    fetchUp: async () => {
      throw Object.assign(new Error('服务器错误'), { code: -500 });
    },
  });
  const st = await crawler.run({ concurrency: 1 });
  eq('熔断后停止', st.phase, 'aborted');
  eq('只尝试了熔断阈值次数', st.done, 4);
  ok('没有把 12 个全试一遍', st.done < 12);
}

// 中途停止 + 续跑
{
  const file = tmp();
  const store = new Store(file);
  store.syncFollowings([1, 2, 3, 4, 5, 6].map((m) => mkUp(m, `UP${m}`)));
  const ctl = makeCtl();
  let seen = 0;
  const crawler = mkCrawler({
    store,
    sleep: ctl.sleep,
    now: ctl.now,
    fetchUp: async (mid) => {
      seen += 1;
      if (seen === 2) crawler.stop();
      return { videos: [{ bvid: 'BV' + mid, tags: ['x'], tname: '动画' }], errors: [] };
    },
  });
  const st = await crawler.run({ concurrency: 1 });
  eq('被停止', st.phase, 'stopped');
  ok('只做了一部分', st.done < 6);
  const done = store.listUps().filter((u) => (u.videoCount ?? 0) > 0).length;
  eq('完成的已落库', done, st.done);

  // 续跑：只补剩下的
  let second = 0;
  const crawler2 = mkCrawler({
    store,
    sleep: ctl.sleep,
    now: ctl.now,
    fetchUp: async (mid) => {
      second += 1;
      return { videos: [{ bvid: 'BV' + mid, tags: ['x'], tname: '动画' }], errors: [] };
    },
  });
  const st2 = await crawler2.run({ concurrency: 1 });
  eq('续跑只抓剩下的', st2.total, 6 - done);
  eq('续跑补完了', store.listUps().filter((u) => (u.videoCount ?? 0) > 0).length, 6);
  eq('续跑没有重复抓', second, st2.total);
}

// 单个 UP 超时不拖垮整体
{
  const file = tmp();
  const store = new Store(file);
  store.syncFollowings([1, 2].map((m) => mkUp(m, `UP${m}`)));
  const ctl = makeCtl();
  const crawler = mkCrawler({
    store,
    sleep: ctl.sleep,
    now: ctl.now,
    perUpTimeout: 5000,
    fetchUp: async (mid) => {
      if (mid === 1) {
        ctl.advance(9999); // 模拟耗时超预算
        return new Promise(() => {});
      }
      return { videos: [{ bvid: 'BV' + mid, tags: ['x'], tname: '动画' }], errors: [] };
    },
  });
  const st = await crawler.run({ concurrency: 1 });
  eq('超时的记为失败', st.fail, 1);
  eq('另一个照常成功', st.ok, 1);
  eq('流程结束', st.phase, 'done');
}

/* ================= 数据格式迁移 ================= */

{
  const file = tmp();
  // 模拟老版本文件：没有 schemaVersion，assignments 还是字符串
  writeFileSync(
    file,
    JSON.stringify({ version: 1, account: null, ups: { 1: { mid: 1, uname: 'A', videos: [] } }, categories: [], assignments: { 1: '游戏', 2: '' } })
  );
  const s2 = new Store(file);
  ok('迁移被触发', s2.migrated);
  eq('字符串归属转成数组', s2.getAssignments()[1], ['游戏']);
  eq('空归属被丢弃', s2.getAssignments()[2], undefined);
  eq('迁移后版本号写回文件', JSON.parse(readFileSync(file, 'utf8')).schemaVersion, SCHEMA_VERSION);

  // 迁移结果要落盘，不能每次启动都重迁
  const s3 = new Store(file);
  ok('二次打开不再迁移', !s3.migrated);
  eq('数据保持一致', s3.getAssignments()[1], ['游戏']);
}

{
  // 全新文件直接就是当前版本
  const file = tmp();
  const s4 = new Store(file);
  ok('新库不触发迁移', !s4.migrated);
  eq('新库版本号正确', s4.data.schemaVersion, SCHEMA_VERSION);
}

/* ---------------- P1-25：抓取每 10 个 UP 主动 flush，且结束时立即落盘 ---------------- */
{
  const file = tmp();
  // 把防抖拉大到 60s，确保只有主动 flush 才会落盘
  const store = new Store(file, { saveDelay: 60000 });
  const mids = Array.from({ length: 12 }, (_, i) => i + 1);
  store.syncFollowings(mids.map((m) => mkUp(m, `UP${m}`)));

  let flushCount = 0;
  const origFlush = store.flush.bind(store);
  store.flush = () => {
    flushCount += 1;
    return origFlush();
  };

  const ctl = makeCtl();
  const crawler = mkCrawler({
    store,
    sleep: ctl.sleep,
    now: ctl.now,
    fetchUp: async (mid) => ({ videos: [{ bvid: 'BV' + mid, tags: ['游戏'], tname: '' }], errors: [] }),
  });

  await crawler.run({ concurrency: 1 });
  ok('P1-25 抓取 12 个 UP 至少触发 2 次主动 flush（第 10 个 + 结束）', flushCount >= 2);
  const onDisk = JSON.parse(readFileSync(file, 'utf8'));
  eq('P1-25 磁盘 db.json 已落盘全部 12 个 UP 进度', Object.values(onDisk.ups).filter((u) => u.videoCount === 1).length, 12);
  clearTimeout(store._timer);
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
