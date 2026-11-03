// 自测：补抓 UP 信息（粉丝数走 relation/stat，发布时间走投稿列表）
//
// 事故背景：arc/search 响应里的 data.card.fans 实测拿不到（1522 个 UP 全空），
// 导致「按粉丝数排序」没法用。改用专门的 /x/relation/stat 兜底。

import { createUpFetcher } from '../src/fetch-up.js';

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

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
