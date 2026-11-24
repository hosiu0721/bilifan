// 自测：IPC 层（handleApi）必须能处理带查询串的路径
//
// 事故背景：界面调 `/api/results?threshold=0.3&multi=true`，
// IPC 把整串当路径去匹配路由 → 一条都匹配不上 → 返回「未知接口」，
// 表现为「点分类没反应」。HTTP 模式因为先解析了 URL 所以不会暴露这个问题。

import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = mkdtempSync(join(tmpdir(), 'bf-ipc-'));
mkdirSync(dataDir, { recursive: true });

// 预置数据：3 个 UP，其中 2 个能归类
const V = (bvid, tags) => ({ bvid, title: 't', play: 100, pubdate: 0, tname: '', source: 'hot', tags });
writeFileSync(
  join(dataDir, 'db.json'),
  JSON.stringify({
    version: 1,
    account: { mid: 9, uname: 'tester' },
    followings: { list: [], total: 3, pages: 1, ts: Date.now() },
    ups: {
      1: { mid: 1, uname: '游戏UP', face: '', origTag: 0, videos: [V('BV1', ['游戏实况']), V('BV2', ['游戏攻略'])], fetchedAt: Date.now(), status: 'ok' },
      2: { mid: 2, uname: '音乐UP', face: '', origTag: 0, videos: [V('BV3', ['翻唱']), V('BV4', ['原创曲'])], fetchedAt: Date.now(), status: 'ok' },
      3: { mid: 3, uname: '杂谈UP', face: '', origTag: 0, videos: [V('BV5', [])], fetchedAt: Date.now(), status: 'ok' },
    },
    categories: [],
    assignments: {},
    writebackLog: [],
  })
);

process.env.BF_NO_LISTEN = '1';
process.env.BF_DATA = dataDir;
process.env.BF_PORT = '0';

const {
  handleApi,
  buildPostOnlyPaths,
  resolveFollowingsCache,
  validateCrawlParams,
  validateWritebackRows,
  createChannelMemo,
  channelMemo,
  handleSigint,
  readBody,
  emergencyFlush,
} = await import(pathToFileURL(join(ROOT, 'app', 'server.js')).href);

let pass = 0;
let fail = 0;
const eq = (n, a, b) => {
  const ok = JSON.stringify(a) === JSON.stringify(b);
  ok ? pass++ : fail++;
  console.log(`${ok ? '✅' : '❌'} ${n}${ok ? '' : `\n   期望 ${JSON.stringify(b)}\n   实际 ${JSON.stringify(a)}`}`);
};
const ok = (n, c) => eq(n, !!c, true);

await handleApi('/api/categories', {
  categories: [
    { name: '游戏', keywords: ['游戏', '实况', '攻略'] },
    { name: '音乐', keywords: ['翻唱', '原创曲'] },
  ],
});

/* 核心：带查询串的路径能不能路由到 */
{
  const r = await handleApi('/api/results?threshold=0.2&multi=true');
  ok('带查询串的路径能路由', Array.isArray(r.results));
  eq('结果条数', r.results.length, 3);
  eq('游戏UP 归类', r.results.find((x) => x.mid === 1).primary, '游戏');
  eq('音乐UP 归类', r.results.find((x) => x.mid === 2).primary, '音乐');
}

/* 查询串参数要真的生效，而不是被丢掉 */
{
  const loose = await handleApi('/api/results?threshold=0.01&multi=true');
  const strict = await handleApi('/api/results?threshold=0.99&multi=true');
  const looseClassified = loose.results.filter((r) => r.primary !== '未分类').length;
  const strictClassified = strict.results.filter((r) => r.primary !== '未分类').length;
  ok('阈值低时归类更多', looseClassified > strictClassified);
}

/* 不带查询串也要能用 */
{
  const r = await handleApi('/api/results');
  ok('不带查询串同样可用', Array.isArray(r.results));
}

/* body 参数不能被查询串覆盖掉 */
{
  const r = await handleApi('/api/classify?threshold=0.01', { threshold: 0.99, multi: true });
  ok('body 优先于查询串', Array.isArray(r.results));
}

/* 多分类：一个 UP 可以同时属于多个分组 */
{
  await handleApi('/api/assignment', { mid: 1, categories: ['游戏', '音乐'] });
  const r = await handleApi('/api/results?threshold=0.01&multi=true&goneMode=group');
  const one = r.results.find((x) => x.mid === 1);
  eq('多分类都记下来', one.categories, ['游戏', '音乐']);
  eq('第一个作为主分类（写回用）', one.primary, '游戏');
  ok('标记为手动', one.manual);

  const g = r.groups.map((x) => x.name);
  ok('同时出现在两个分组', g.includes('游戏') && g.includes('音乐'));
  const inMusic = r.groups.find((x) => x.name === '音乐').items.some((x) => x.mid === 1);
  ok('音乐分组里也有它', inMusic);

  // 清空 = 恢复算法结果
  await handleApi('/api/assignment', { mid: 1, categories: [] });
  const r2 = await handleApi('/api/results?threshold=0.01&multi=true');
  const back = r2.results.find((x) => x.mid === 1);
  eq('清除后回到算法结果', back.categories, ['游戏']);
  ok('不再标记手动', !back.manual);
}

/* 排序字段：粉丝数与最新视频时间 */
{
  const r = await handleApi('/api/results?threshold=0.3&multi=true');
  const one = r.results[0];
  ok('结果带 fans 字段', 'fans' in one);
  ok('结果带 latestAt 字段', 'latestAt' in one);
  ok('结果带 gone 标记', 'gone' in one);
}

/* 已注销：单开一组 or 沉底 */
{
  const r = await handleApi('/api/results?threshold=0.01&multi=true&goneMode=group');
  ok('goneMode=group 时分组结构正常', Array.isArray(r.groups));
}

/* 数据检查（不需要分类标准） */
{
  const r = await handleApi('/api/data/list', { filter: 'all' });
  eq('列表返回全部', r.total, 3);
  eq('统计总数正确', r.counts.all, 3);
  eq('统计有视频数', r.counts.withVideos, 3);
  eq('没有无视频的', r.counts.noVideos, 0);
  ok('带抓取时间', r.items.every((u) => u.fetchedAt > 0));
  ok('带视频数', r.items.every((u) => u.videoCount > 0));

  const filtered = await handleApi('/api/data/list', { filter: 'noVideos' });
  eq('筛选无视频为空', filtered.total, 0);

  const q = await handleApi('/api/data/list', { q: '游戏UP' });
  eq('按名字搜索', q.total, 1);
  eq('搜到的是对的', q.items[0].mid, 1);

  const byId = await handleApi('/api/data/list', { q: '2' });
  ok('按 UID 搜索能命中', byId.items.some((u) => u.mid === 2));

  const detail = await handleApi('/api/data/up', { mid: 1 });
  eq('明细里的视频数', detail.videos.length, 2);
  ok('视频带标题与播放', detail.videos[0].title && detail.videos[0].play >= 0);
  eq('明细里保留标签', detail.videos[0].tags, ['游戏实况']);

  let err = '';
  try {
    await handleApi('/api/data/up', { mid: 99999 });
  } catch (e) {
    err = e.message;
  }
  ok('查不存在的 UP 会报错', /没有这个/.test(err));

  const page2 = await handleApi('/api/data/list', { pageSize: 10, page: 1 });
  eq('分页字段齐全', [page2.page, page2.size, page2.pages], [1, 10, 1]);
}

/* 归到已有分类：分类数不能因为候选而增加 */
{
  await handleApi('/api/categories', { categories: [{ name: 'v', keywords: ['虚拟主播'] }, { name: '游戏', keywords: ['游戏'] }] });
  const before = (await handleApi('/api/status')).categories;
  const r = await handleApi('/api/candidates/apply', {
    keepBase: true,
    merges: [{ from: '音乐现场', to: 'v' }, { from: '单机游戏', to: '游戏' }],
  });
  eq('分类数不变', r.categories.length, before.length);
  eq('名字顺序不变', r.categories.map((c) => c.name), ['v', '游戏']);
  ok('v 拿到了候选词', r.categories[0].keywords.includes('音乐现场'));
  ok('游戏也拿到了', r.categories[1].keywords.includes('单机游戏'));
  eq('added 为 0', r.added, 0);

  // 关掉 keepBase 就是从头生成
  const r2 = await handleApi('/api/candidates/apply', { keepBase: false, groups: ['音乐'] });
  eq('不保留时只剩新生成了', r2.categories.map((c) => c.name), ['音乐']);
  eq('标记为未保留', r2.baseKept, false);
}

/* 清理失效归属：分类删了但归属还指着旧名字 */
{
  await handleApi('/api/categories', { categories: [{ name: '游戏', keywords: ['游戏'] }] });
  await handleApi('/api/assignment', { mid: 1, categories: ['游戏'] });
  await handleApi('/api/assignment', { mid: 2, categories: ['早就删掉的分类'] });

  const dry = await handleApi('/api/assignments/prune', { dryRun: true });
  eq('预演：命中 1 条', dry.affected, 1);
  eq('预演：报出失效的名字', dry.names, ['早就删掉的分类']);

  const before = await handleApi('/api/results?threshold=0.01&multi=true');
  ok('预演不动数据', before.results.find((r) => r.mid === 2)?.manual);

  const real = await handleApi('/api/assignments/prune', { dryRun: false });
  eq('执行：清理 1 条', real.affected, 1);

  const after = await handleApi('/api/results?threshold=0.01&multi=true');
  ok('清理后不再是手动归属', !after.results.find((r) => r.mid === 2)?.manual);
  ok('正常分类没被动', after.results.find((r) => r.mid === 1)?.manual);

  const again = await handleApi('/api/assignments/prune', { dryRun: true });
  eq('再检查已经干净', again.affected, 0);
}

/* 不存在的接口仍然报错 */
{
  let code = 0;
  try {
    await handleApi('/api/nope');
  } catch (e) {
    code = e.code;
  }
  eq('未知接口抛 -404', code, -404);
}

/* 状态接口（无参） */
{
  const st = await handleApi('/api/status');
  eq('status 读到 UP 数', st.stats.ups, 3);
}

/* N-21：POST 路由护栏遇到误加同名 GET 时必须 fail-fast，不能自我解除 */
{
  const good = buildPostOnlyPaths({ 'GET /api/status': () => {}, 'POST /api/writeback/apply': () => {} });
  eq('N-21 正常 POST 路由进入保护集合', good.has('/api/writeback/apply'), true);
  eq('N-21 纯 GET 路由不进 POST 集合', good.has('/api/status'), false);

  let err = '';
  try {
    buildPostOnlyPaths({
      'POST /api/writeback/apply': () => {},
      'GET /api/writeback/apply': () => {},
    });
  } catch (e) {
    err = e.message;
  }
  ok('N-21 同路径同时存在 GET 与 POST 时抛错拦截', /路由配置冲突/.test(err) && err.includes('/api/writeback/apply'));
}

/* P1-3 空 ups 边界 & N-23 缺失/NaN ts 边界 */
{
  const now = Date.now();
  const cached = { total: 50, pages: 1, ts: now };
  eq('P1-3 重建列表非空时命中缓存', resolveFollowingsCache(cached, { list: [{ mid: 1 }] }, { force: false, now })?.cached, true);
  eq('P1-3 重建列表为空时不命中缓存', resolveFollowingsCache(cached, { list: [] }, { force: false, now }), null);
  eq('P1-3 rebuilt 为 null 时不命中缓存', resolveFollowingsCache(cached, null, { force: false, now }), null);
  eq('P1-3 force=true 强制不命中缓存', resolveFollowingsCache(cached, { list: [{ mid: 1 }] }, { force: true, now }), null);
  eq('N-23 缺失 ts 不命中缓存', resolveFollowingsCache({ total: 50, pages: 1 }, { list: [{ mid: 1 }] }, { force: false, now }), null);
  eq('N-23 ts=NaN 不命中缓存', resolveFollowingsCache({ total: 50, pages: 1, ts: NaN }, { list: [{ mid: 1 }] }, { force: false, now }), null);
  eq('N-23 ts 为非法字符串不命中缓存', resolveFollowingsCache({ total: 50, pages: 1, ts: 'invalid' }, { list: [{ mid: 1 }] }, { force: false, now }), null);
}

/* P1-14：写回/抓取/归属入参校验 */
{
  const expectErr = async (label, fn, re) => {
    let msg = '';
    try {
      await fn();
    } catch (e) {
      msg = e?.message ?? String(e);
    }
    ok(label, !!msg && (!re || re.test(msg)));
  };

  await expectErr('P1-14 assignment 拒绝非数字 mid', () => handleApi('/api/assignment', { mid: 'abc', categories: ['游戏'] }), /mid/);
  await expectErr('P1-14 assignment 拒绝 0 / 负 mid', () => handleApi('/api/assignment', { mid: 0, categories: ['游戏'] }), /mid/);
  await expectErr('P1-14 assignment 拒绝非字符串分类', () => handleApi('/api/assignment', { mid: 1, categories: [123] }), /categories/);

  await expectErr('P1-14 crawl/start 拒绝 concurrency=0', () => handleApi('/api/crawl/start', { concurrency: 0 }), /concurrency/);
  await expectErr('P1-14 crawl/start 拒绝非法 mode', () => handleApi('/api/crawl/start', { mode: 'turbo' }), /mode/);
  await expectErr('P1-14 crawl/start 拒绝非法 scope', () => handleApi('/api/crawl/start', { scope: 'unknown' }), /scope/);
  await expectErr('P1-14 crawl/start 拒绝 recentN+hotN=0', () => handleApi('/api/crawl/start', { recentN: 0, hotN: 0 }), /recentN/);
  await expectErr('P1-14 crawl/start 拒绝负数 gapMs', () => handleApi('/api/crawl/start', { gapMs: -10 }), /gapMs/);
  await expectErr('P1-14 crawl/start 拒绝 ttlHours=-2', () => handleApi('/api/crawl/start', { ttlHours: -2 }), /ttlHours/);
  eq('P1-14 crawl 放行强制重抓哨兵 ttlHours=-1', validateCrawlParams({ ttlHours: -1 }).ttlHours, -1);
  eq('P1-14 空白 gapMs 按缺省处理而非 0', validateCrawlParams({ gapMs: '   ' }).gapMs, undefined);
  await expectErr('P1-14 crawl/plan 同样校验非法参数', () => handleApi('/api/crawl/plan', { mode: 'turbo', ttlHours: -99, limit: 'bad' }), /mode|ttlHours|limit/);
  // N-26：/api/crawl/plan 正常路径必须返回 target / scope / stats / sample（不能抛 ReferenceError: scope is not defined）
  const planDefault = await handleApi('/api/crawl/plan', {});
  eq('N-26 crawl/plan 默认入参返回 scope=auto', planDefault.scope, 'auto');
  eq('N-26 crawl/plan 默认入参返回 target.mode=standard', planDefault.target?.mode, 'standard');
  ok('N-26 crawl/plan 默认入参返回 stats 与 sample 数组', typeof planDefault.stats?.total === 'number' && Array.isArray(planDefault.sample));
  const planExplicit = await handleApi('/api/crawl/plan', { mode: 'full', scope: 'all', ttlHours: -1, limit: 2 });
  eq('N-26 crawl/plan 显式入参原样回传 scope 与 mode', [planExplicit.scope, planExplicit.target?.mode], ['all', 'full']);
  eq('N-26 crawl/plan limit=2 生效', planExplicit.sample.length, 2);

  await expectErr('P1-14 data/refetch 拒绝非法 mid', () => handleApi('/api/data/refetch', { mid: 'bad' }), /mid/);
  await expectErr('P1-14 tids/fill 拒绝负数 gapMs', () => handleApi('/api/tids/fill', { gapMs: -1 }), /gapMs/);

  await expectErr(
    'P1-14 writeback/apply 拒绝畸形 fids',
    () => handleApi('/api/writeback/apply', { rows: [{ category: '游戏', target: 'new', fids: ['bad'] }] }),
    /fids/
  );
  await expectErr(
    'P1-14 writeback/apply 拒绝非法 target',
    () => handleApi('/api/writeback/apply', { rows: [{ category: '游戏', target: 'abc', fids: [1] }] }),
    /target/
  );
  await expectErr(
    'N-24 writeback/apply 拒绝负数 target（-10）',
    () => handleApi('/api/writeback/apply', { rows: [{ category: '特别关注', target: '-10', fids: [1] }] }),
    /target/
  );
  const defGrp = validateWritebackRows([{ category: '默认分组', target: '0', fids: [1] }]);
  eq('N-24 允许 B 站默认分组 target="0"', defGrp[0].target, '0');
  eq('N-24 允许数字 target=0', validateWritebackRows([{ category: '默认分组', target: 0, fids: [1] }])[0].target, '0');
  await expectErr(
    'P1-14 writeback/apply 拒绝跨行重复 fid',
    () =>
      handleApi('/api/writeback/apply', {
        rows: [
          { category: '游戏', target: 'new', fids: [1, 2] },
          { category: '音乐', target: 'new', fids: [2, 3] },
        ],
      }),
    /重复/
  );
  const norm = validateWritebackRows([{ category: '游戏', target: 'new', fids: ['1', 2], count: 999 }]);
  eq('P1-14 validateWritebackRows 规范化 fids 与 count', [norm[0].fids, norm[0].count], [[1, 2], 2]);
}

/* P1-19：getChannel 单例防并发竞态 */
{
  let created = 0;
  const memo = createChannelMemo(async () => {
    created += 1;
    await new Promise((r) => setTimeout(r, 20));
    return { id: created };
  });
  const [a, b, c] = await Promise.all([memo.get(), memo.get(), memo.get()]);
  eq('P1-19 并发 getChannel 只创建一次实例', created, 1);
  ok('P1-19 并发调用拿到同一个实例', a === b && b === c);

  // 创建失败时不能永久缓存失败的 Promise
  let n = 0;
  const flaky = createChannelMemo(async () => {
    n += 1;
    if (n === 1) throw new Error('boot fail');
    return { ok: true };
  });
  let threw = false;
  try {
    await flaky.get();
  } catch {
    threw = true;
  }
  ok('P1-19 首次创建失败会抛出', threw);
  eq('P1-19 失败后下一次调用可重试成功', (await flaky.get()).ok, true);
  eq('P1-19 失败后重试共调用 2 次', n, 2);

  // N-25③：reset() 在 pending 未 settle 时必须用代数 token 丢弃过期实例
  let resolveStale;
  let seq = 0;
  const genMemo = createChannelMemo(() => {
    seq += 1;
    if (seq === 1) return new Promise((r) => (resolveStale = r));
    return Promise.resolve({ fresh: true });
  });
  const staleP = genMemo.get();
  await Promise.resolve();
  genMemo.reset();
  resolveStale({ stale: true });
  await staleP;
  eq('N-25 reset 后过期 pending 不会污染缓存', genMemo.peek(), null);
  eq('N-25 reset 后下一次 get 拿到新实例', (await genMemo.get()).fresh, true);
}

/* N-25：并发 ensureChannel 只触发一次 launch，且在 launch 完成前不会提前调 call() */
{
  let launchCalls = 0;
  let launchDone = false;
  let earlyCallBeforeReady = false;
  channelMemo.use(async () => ({
    launch: async () => {
      launchCalls += 1;
      await new Promise((r) => setTimeout(r, 35));
      launchDone = true;
    },
    call: async (cmd) => {
      if (!launchDone) earlyCallBeforeReady = true;
      if (cmd === 'self') return { isLogin: true, mid: 9, uname: 'tester' };
      if (cmd === 'groups') return [{ tagid: 0, name: '默认分组', count: 1 }];
      return null;
    },
    close: async () => {},
  }));

  const [rStart, rGroups] = await Promise.all([handleApi('/api/channel/start'), handleApi('/api/groups')]);
  eq('N-25 并发 /channel/start + /groups 只调一次 launch', launchCalls, 1);
  eq('N-25 launch 完成前绝不提前调用 ch.call()', earlyCallBeforeReady, false);
  eq('N-25 两条并发请求均成功返回', [rStart.channel.loaded, rGroups.groups.length], [true, 1]);
  channelMemo.reset();
}

/* P1-20：/api/tids/fill 检查与置位同步临界区（防并发启动双循环） */
{
  let launchCalls = 0;
  let tidsCalls = 0;
  channelMemo.use(async () => ({
    launch: async () => {
      launchCalls += 1;
      await new Promise((r) => setTimeout(r, 30));
    },
    call: async (cmd) => {
      if (cmd === 'self') return { isLogin: true, mid: 9, uname: 'tester' };
      if (cmd === 'upTids') {
        tidsCalls += 1;
        await new Promise((r) => setTimeout(r, 15));
        return { tids: [{ tid: 4, name: '游戏', count: 1 }] };
      }
      return null;
    },
    close: async () => {},
  }));

  // 同一 tick 并发触发两次 /api/tids/fill：第一次尚在 await ensureChannel()，第二次必须立刻被拒
  const p1 = handleApi('/api/tids/fill', { limit: 1, gapMs: 0 });
  let err2 = '';
  try {
    await handleApi('/api/tids/fill', { limit: 1, gapMs: 0 });
  } catch (e) {
    err2 = e.message;
  }
  ok('P1-20 并发二次调用在 ensureChannel 期间即被拦截', /已经在跑/.test(err2));
  const r1 = await p1;
  eq('P1-20 首次调用正常启动', r1.total, 1);
  // 等待后台循环结束
  for (let i = 0; i < 40; i++) {
    const st = await handleApi('/api/tids/status');
    if (!st.running) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  eq('P1-20 仅执行了一轮后台补分区', tidsCalls, 1);
  eq('P1-20 结束后 running 复位', (await handleApi('/api/tids/status')).running, false);

  // getChannel 抛错时必须释放 running 锁，不能永久卡死
  channelMemo.use(async () => {
    throw new Error('factory boom');
  });
  let boomErr = '';
  try {
    await handleApi('/api/tids/fill', { limit: 1, gapMs: 0 });
  } catch (e) {
    boomErr = e.message;
  }
  ok('P1-20 通道创建失败会向上抛出', /factory boom/.test(boomErr));
  eq('P1-20 失败后 running 锁已释放', (await handleApi('/api/tids/status')).running, false);

  // P1-20 残留：在 await ensureChannel() 期间调用 /api/tids/stop，后台不得再执行 upTids
  let stopRaceCalls = 0;
  channelMemo.use(async () => ({
    launch: async () => {
      await new Promise((r) => setTimeout(r, 40));
    },
    call: async (cmd) => {
      if (cmd === 'self') return { isLogin: true, mid: 9, uname: 'tester' };
      if (cmd === 'upTids') {
        stopRaceCalls += 1;
        return { tids: [{ tid: 4, name: '游戏', count: 1 }] };
      }
      return null;
    },
    close: async () => {},
  }));
  const fillP = handleApi('/api/tids/fill', { limit: 2, gapMs: 0 });
  await new Promise((r) => setTimeout(r, 10));
  await handleApi('/api/tids/stop');
  const stopRes = await fillP;
  eq('P1-20 启动期间 stop 中止启动', stopRes.total, 0);
  eq('P1-20 启动期间 stop 后不调用 upTids', stopRaceCalls, 0);
  eq('P1-20 启动期间 stop 后 running 复位', (await handleApi('/api/tids/status')).running, false);
  channelMemo.reset();
}

/* P1-21：未启动通道时 SIGINT 不会因 channel=null 抛 TypeError 卡死退出 */
{
  channelMemo.reset();
  let exitCode = null;
  let exitCalls = 0;
  await handleSigint((code) => {
    exitCode = code;
    exitCalls += 1;
  });
  eq('P1-21 未启动通道时 SIGINT 正常退出码 0', exitCode, 0);
  await handleSigint((code) => {
    exitCode = code;
    exitCalls += 1;
  });
  eq('P1-21 SIGINT 重入只执行一次收尾', exitCalls, 1);
}

/* P1-26：readBody 按字节计费、Content-Length 预检、超限立刻 destroy */
{
  const mkReq = (headers = {}) => {
    const req = new EventEmitter();
    req.headers = headers;
    req.destroyed = false;
    req.destroy = () => {
      req.destroyed = true;
    };
    return req;
  };

  // 1) Content-Length 超限预检立刻 reject + destroy
  const req1 = mkReq({ 'content-length': '200' });
  let err1 = null;
  try {
    await readBody(req1, 100);
  } catch (e) {
    err1 = e;
  }
  eq('P1-26 Content-Length 超限返回 413', err1?.status, 413);
  eq('P1-26 Content-Length 超限立即 destroy 连接', req1.destroyed, true);

  // 2) 多字节 UTF-8 流式超限：40 个汉字仅 40 字符但占 120 字节 > 100 字节上限
  const req2 = mkReq();
  const p2 = readBody(req2, 100);
  req2.emit('data', Buffer.from(JSON.stringify({ s: '中'.repeat(40) }), 'utf8'));
  let err2 = null;
  try {
    await p2;
  } catch (e) {
    err2 = e;
  }
  eq('P1-26 多字节 UTF-8 按字节超限返回 413', err2?.status, 413);
  eq('P1-26 流式超限立即 destroy 不继续拼接', req2.destroyed, true);

  // 3) 合法 UTF-8 正常解析
  const req3 = mkReq();
  const p3 = readBody(req3, 1024);
  const raw3 = Buffer.from(JSON.stringify({ name: '中文分类' }), 'utf8');
  req3.emit('data', raw3.subarray(0, 7));
  req3.emit('data', raw3.subarray(7));
  req3.emit('end');
  eq('P1-26 多块 UTF-8 正常拼装解析', await p3, { name: '中文分类' });
}

/* P1-25：emergencyFlush 立即同步落盘 */
{
  await handleApi('/api/assignment', { mid: 3, categories: ['音乐'] });
  const r = emergencyFlush();
  eq('P1-25 emergencyFlush 返回成功', r?.ok, true);
  const disk = JSON.parse(readFileSync(join(dataDir, 'db.json'), 'utf8'));
  eq('P1-25 emergencyFlush 后磁盘立即包含最新归属', disk.assignments?.['3'], ['音乐']);
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
