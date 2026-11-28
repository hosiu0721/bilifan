// 自测：补抓 UP 信息（粉丝数走 relation/stat，发布时间走投稿列表）
//
// 事故背景：arc/search 响应里的 data.card.fans 实测拿不到（1522 个 UP 全空），
// 导致「按粉丝数排序」没法用。改用专门的 /x/relation/stat 兜底。

import { createUpFetcher } from '../src/fetch-up.js';
import { Limiter } from '../src/bili-api.js';

let pass = 0;
let fail = 0;
const eq = (n, a, b) => {
  const ok = JSON.stringify(a) === JSON.stringify(b);
  ok ? pass++ : fail++;
  console.log(`${ok ? '✅' : '❌'} ${n}${ok ? '' : `\n   期望 ${JSON.stringify(b)}\n   实际 ${JSON.stringify(a)}`}`);
};
const ok = (n, c) => eq(n, !!c, true);

function makeApi() {
  const fans = new Map();
  const calls = [];
  return {
    fans,
    calls,
    limiter: { run: (fn) => fn() },
    async spaceVideos(mid, order) {
      calls.push(`list:${order}`);
      return [
        { bvid: 'BV1', title: 't1', play: 100, pubdate: 1790000000, tname: '', source: 'recent' },
        { bvid: 'BV2', title: 't2', play: 50, pubdate: 1789000000, tname: '', source: 'hot' },
      ];
    },
    async videoTags() {
      calls.push('tags');
      return ['游戏'];
    },
    async videoView() {
      return { tname: '动画' };
    },
    async relationStat(mid) {
      calls.push(`stat:${mid}`);
      fans.set(String(mid), 9999);
      return { mid, fans: 9999 };
    },
  };
}

const TARGET = { mode: 'full', recentN: 5, hotN: 5, wantVideos: 10, tagLimit: 10, withTname: false, withInfo: true };

/* 1. 只缺粉丝数：必须走 relation/stat，且不能去拉列表 */
{
  const api = makeApi();
  const fill = createUpFetcher(api).fill;
  const up = { mid: 123, videos: [{ bvid: 'BV1', title: 't', tags: ['游戏'], pubdate: 1790000000 }] };
  const r = await fill(up, { needFans: true, needPubdate: false, needTags: 0, needTname: false, needList: false }, TARGET);

  ok('调用了 relation/stat', api.calls.includes('stat:123'));
  ok('没有多余拉列表', !api.calls.some((c) => c.startsWith('list:')));
  eq('粉丝数带回结果里', r.fans, 9999);
  eq('原有视频保留', r.videos.length, 1);
}

/* 2. 只缺发布时间：走投稿列表，不该调 relation/stat */
{
  const api = makeApi();
  const fill = createUpFetcher(api).fill;
  const up = { mid: 456, fans: 12345, videos: [{ bvid: 'BV1', title: 't', tags: ['游戏'], pubdate: 0 }] };
  const r = await fill(up, { needFans: false, needPubdate: true, needTags: 0, needTname: false, needList: false }, TARGET);

  ok('调用了投稿列表', api.calls.some((c) => c.startsWith('list:')));
  ok('没调 relation/stat', !api.calls.some((c) => c.startsWith('stat:')));
  eq('发布时间补上了', r.videos[0].pubdate, 1790000000);
  eq('粉丝数沿用本地值', r.fans, 12345);
}

/* 3. 两项都缺：两个请求都发，且不重复 */
{
  const api = makeApi();
  const fill = createUpFetcher(api).fill;
  const up = { mid: 789, videos: [{ bvid: 'BV1', title: 't', tags: [], pubdate: 0 }] };
  const r = await fill(up, { needFans: true, needPubdate: true, needTags: 0, needTname: false, needList: false }, TARGET);

  ok('列表查了', api.calls.some((c) => c.startsWith('list:')));
  ok('stat 也查了', api.calls.includes('stat:789'));
  eq('粉丝数写入', r.fans, 9999);
  eq('发布时间写入', r.videos[0].pubdate, 1790000000);
}

/* 4. relation/stat 失败不能把整个补抓搞崩 */
{
  const api = makeApi();
  api.relationStat = async () => {
    throw Object.assign(new Error('风控'), { code: -412 });
  };
  const fill = createUpFetcher(api).fill;
  const up = { mid: 1, videos: [{ bvid: 'BV1', title: 't', tags: ['x'], pubdate: 1790000000 }] };
  const r = await fill(up, { needFans: true, needPubdate: false, needTags: 0, needTname: false, needList: false }, TARGET);
  ok('失败被记录成 error 而不是抛出', r.errors.some((e) => /粉丝数/.test(e.message)));
  ok('视频数据仍然返回', Array.isArray(r.videos) && r.videos.length === 1);
}

/* 5. 不需要补信息时一个请求都不发 */
{
  const api = makeApi();
  const fill = createUpFetcher(api).fill;
  const up = { mid: 2, fans: 10, videos: [{ bvid: 'BV1', title: 't', tags: ['x'], pubdate: 1790000000 }] };
  const r = await fill(up, { needFans: false, needPubdate: false, needTags: 0, needTname: false, needList: false }, TARGET);
  eq('没有任何请求', api.calls.length, 0);
  eq('粉丝数保持', r.fans, 10);
}

/* ================= 区分「真没投稿」和「接口返空」 ================= */

function listApi({ count, list = [], throws } = {}) {
  const calls = [];
  return {
    calls,
    limiter: { run: (fn) => fn() },
    async spaceVideosInfo(mid, order) {
      calls.push(order);
      if (throws) throw Object.assign(new Error(throws.message), { code: throws.code });
      return { list, count };
    },
    async spaceVideos() {
      return list;
    },
    async videoTags() {
      return ['游戏'];
    },
    async videoView() {
      return { tname: '' };
    },
    async relationStat() {
      return { fans: 1 };
    },
  };
}

{
  // 总投稿数为 0：这个号确实没有视频
  const api = listApi({ count: 0, list: [] });
  const r = await createUpFetcher(api)(555, { mode: 'standard' });
  eq('无投稿时视频为空', r.videos, []);
  eq('标记为 no-upload', r.emptyKind, 'no-upload');
  ok('不抛错（不该算失败）', true);
}

{
  // 总数大于 0 但没返回内容：接口问题，必须抛可重试错误
  const api = listApi({ count: 12, list: [] });
  let err = null;
  try {
    await createUpFetcher(api)(556, { mode: 'standard' });
  } catch (e) {
    err = e;
  }
  ok('接口返空时抛错', !!err);
  eq('错误码是 -996', err?.code, -996);
  ok('错误信息带上实际总数', /总数 12/.test(err?.message ?? ''));
}

{
  // 正常有内容：不该带 emptyKind
  const api = listApi({ count: 3, list: [{ bvid: 'BV1', title: 't', play: 10, created: 1790000000, tname: '', pic: '' }] });
  const r = await createUpFetcher(api)(557, { mode: 'standard', tagLimit: 0 });
  ok('有视频时正常返回', r.videos.length > 0);
  ok('没有 emptyKind', !r.emptyKind);
}

{
  // count 未知（接口没返回 page.count）：绝不能当成「真没投稿」
  const api = listApi({ count: null, list: [] });
  let err = null;
  try {
    await createUpFetcher(api)(558, { mode: 'standard' });
  } catch (e) {
    err = e;
  }
  ok('count 未知时抛错（不静默判定无投稿）', !!err);
  eq('错误码是 -996（可重试）', err?.code, -996);
  ok('错误信息说明是总数未知', /未返回投稿总数/.test(err?.message ?? ''));
}

{
  // count 明确为 0 才算，和 undefined 区分开
  const api = listApi({ count: undefined, list: [] });
  let err = null;
  try {
    await createUpFetcher(api)(559, { mode: 'standard' });
  } catch (e) {
    err = e;
  }
  ok('count 缺失也不当作 0', !!err);
}

/* ================= 分区补齐的可观测性 ================= */

{
  // 以前分区失败是裸 catch，13250 个视频全空也查不出原因
  const api = {
    limiter: { run: (fn) => fn() },
    async spaceVideosInfo() {
      return { list: [{ bvid: 'BV1', title: 't', play: 1, created: 1790000000, pic: '', tname: '' }], count: 1 };
    },
    async videoTags() { return ['游戏']; },
    async videoView() {
      throw Object.assign(new Error('风控拦截'), { code: -412 });
    },
    fans: new Map(),
  };
  const r = await createUpFetcher(api)(600, { mode: 'standard', tagLimit: 0, withTname: true });
  ok('分区失败不再静默', r.errors.some((e) => /分区补齐失败|补分区失败/.test(e.message)));
  eq('记录下错误码', r.errors.find((e) => /分区补齐失败|补分区失败/.test(e.message))?.code, -412);
  eq('分区仍然是空（没拿到就别说拿到了）', r.videos[0].tname, '');
}

{
  // 拿到分区时要写进视频
  const api = {
    limiter: { run: (fn) => fn() },
    async spaceVideosInfo() {
      return { list: [{ bvid: 'BV2', title: 't', play: 1, created: 1790000000, pic: '', tname: '' }], count: 1 };
    },
    async videoTags() { return ['游戏']; },
    async videoView() { return { tname: '单机游戏', view: 100 }; },
    fans: new Map(),
  };
  const r = await createUpFetcher(api)(601, { mode: 'standard', tagLimit: 0, withTname: true });
  eq('分区写入视频', r.videos[0].tname, '单机游戏');
  ok('成功时不留错误', !r.errors.some((e) => /分区补齐失败|补分区失败/.test(e.message)));
}

/* ---------------- P1-6：一次成功(count=0) + 一次失败/超时/count缺失 不能误判成 no-upload ---------------- */
{
  // pubdate 返回 count=0，click 超时 -995
  const api = {
    limiter: { run: (fn) => fn() },
    async spaceVideosInfo(_mid, order) {
      if (order === 'pubdate') return { list: [], count: 0 };
      throw Object.assign(new Error('请求超时'), { code: -995 });
    },
  };
  let err = null;
  try {
    await createUpFetcher(api)(701, { mode: 'standard' });
  } catch (e) {
    err = e;
  }
  ok('P1-6 一次成功 + 一次超时不得判成 no-upload（必须抛错）', !!err);
  eq('P1-6 保留超时错误码 -995', err?.code, -995);
  ok('P1-6 保留 errors 详情', Array.isArray(err?.errors) && err.errors.length === 1);
}

{
  // pubdate 返回 count=0，click 返回风控 -412
  const api = {
    limiter: { run: (fn) => fn() },
    async spaceVideosInfo(_mid, order) {
      if (order === 'pubdate') return { list: [], count: 0 };
      throw Object.assign(new Error('request was banned'), { code: -412 });
    },
  };
  let err = null;
  try {
    await createUpFetcher(api)(702, { mode: 'standard' });
  } catch (e) {
    err = e;
  }
  ok('P1-6 一次成功 + 一次风控不得判成 no-upload', !!err);
  eq('P1-6 保留风控错误码 -412', err?.code, -412);
}

{
  // pubdate 返回 count=0，click 返回 count=null（未给总数）
  const api = {
    limiter: { run: (fn) => fn() },
    async spaceVideosInfo(_mid, order) {
      if (order === 'pubdate') return { list: [], count: 0 };
      return { list: [], count: null };
    },
  };
  let err = null;
  try {
    await createUpFetcher(api)(703, { mode: 'standard' });
  } catch (e) {
    err = e;
  }
  ok('P1-6 一次 count=0 + 一次 count 缺失不得判成 no-upload', !!err);
  eq('P1-6 count 缺失回退错误码 -996', err?.code, -996);
}

/* ---------------- P1-16：stopTags / stopTname 熔断必须拦住已排队的后续任务 ---------------- */
{
  let tagCalls = 0;
  let viewCalls = 0;
  const vids = Array.from({ length: 8 }, (_, i) => ({
    bvid: `BV${i + 1}`,
    title: `视频 ${i + 1}`,
    play: 100 + i,
    created: 1790000000,
    pic: '',
    tname: '',
  }));
  const api = {
    limiter: new Limiter({ interval: 0, concurrency: 1 }),
    async spaceVideosInfo() {
      return { list: vids, count: vids.length };
    },
    async videoTags() {
      tagCalls += 1;
      throw Object.assign(new Error('tag banned'), { code: -412 });
    },
    async videoView() {
      viewCalls += 1;
      throw Object.assign(new Error('view banned'), { code: -412 });
    },
  };
  await createUpFetcher(api)(704, { mode: 'full', tagLimit: 8, withTname: true });
  eq('P1-16 标签连续失败 3 次即熔断，不再执行队列里剩余 5 个', tagCalls, 3);
  eq('P1-16 分区失败即熔断，不再执行队列里剩余 7 个', viewCalls, 1);
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
