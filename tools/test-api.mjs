// 自测：MD5 与 WBI 签名正确性
import crypto from 'node:crypto';
import { md5, getMixinKey, encWbi, MIXIN_KEY_ENC_TAB, BiliApi, normalizeTlist, Limiter } from '../src/bili-api.js';
import { canReplay, isRiskCode, NO_RETRY_CODES } from '../src/retry-policy.js';

let pass = 0;
let fail = 0;
function check(name, actual, expected) {
  const ok = String(actual) === String(expected);
  ok ? pass++ : fail++;
  console.log(`${ok ? '✅' : '❌'} ${name}${ok ? '' : `\n   期望 ${expected}\n   实际 ${actual}`}`);
}

// ---- 1. MD5 对照 node:crypto ----
const cases = [
  '',
  'abc',
  'a'.repeat(55),
  'a'.repeat(56),
  'a'.repeat(64),
  'a'.repeat(1000),
  'mid=2&order=pubdate&pn=1&ps=5&wts=1700000000',
  '中文标题也要能算：原神 攻略',
  '~!@#$%^&*()_+{}|:"<>?`-=[]\\;\',./',
];
for (const c of cases) {
  check(`md5(${JSON.stringify(c.slice(0, 24))}${c.length > 24 ? '…' : ''})`,
    md5(c), crypto.createHash('md5').update(c).digest('hex'));
}

// 随机串批量对拍
let randOk = 0;
for (let i = 0; i < 300; i++) {
  const s = crypto.randomBytes(Math.floor(Math.random() * 200)).toString('base64');
  if (md5(s) === crypto.createHash('md5').update(s).digest('hex')) randOk++;
  else console.log('❌ 随机对拍失败:', s);
}
check('md5 随机 300 组对拍', randOk, 300);

// ---- 2. mixin key ----
const IMG = '7cd084941338484aae1ad9425b84077c';
const SUB = '4932caff0ff746eab6f01bf08b70ac45';
const mixin = getMixinKey(IMG + SUB);
check('mixin key 长度', mixin.length, 32);
check('mixin key 前 8 位', mixin.slice(0, 8), [46, 47, 18, 2, 53, 8, 23, 32].map((n) => (IMG + SUB)[n]).join(''));
check('mixinKeyEncTab 长度', MIXIN_KEY_ENC_TAB.length, 64);
check('mixinKeyEncTab 覆盖 0..63', new Set(MIXIN_KEY_ENC_TAB).size, 64);

// ---- 3. WBI 与独立参考实现交叉验证 ----
// 参考实现：用 node:crypto 的 md5 独立实现一遍签名流程（不复用被测代码）
function refSign(params, imgKey, subKey, wts) {
  const tab = MIXIN_KEY_ENC_TAB;
  const mixin = tab.map((n) => (imgKey + subKey)[n]).join('').slice(0, 32);
  const p = { ...params, wts };
  const q = Object.keys(p).sort().map((k) =>
    encodeURIComponent(k) + '=' + encodeURIComponent(String(p[k]).replace(/[!'()*]/g, ''))
  ).join('&');
  return { q, wid: crypto.createHash('md5').update(q + mixin).digest('hex') };
}

const sampleParams = { mid: 2, pn: 1, ps: 5, order: 'pubdate', platform: 'web', web_location: 1550101, order_avoided: 'true' };
const WTS = 1761471600;
const mine = encWbi(sampleParams, IMG, SUB, WTS);
const ref = refSign(sampleParams, IMG, SUB, WTS);
check('WBI query 一致', mine.query, ref.q);
check('WBI w_rid 一致', mine.w_rid, ref.wid);
check('WBI 参数按 key 排序', mine.query.split('&')[0], 'mid=2');
check('WBI 含 wts', mine.query.includes(`wts=${WTS}`), true);
check('WBI 不含非法字符', /[!'()*]/.test(decodeURIComponent(mine.query)), false);

// 特殊字符过滤：参数值中的 !'()* 必须被剔除
const sp = encWbi({ q: "a!b'c(d)e*f" }, IMG, SUB, WTS);
check('特殊字符已剔除', sp.query.includes('q=abcdef'), true);

// 中文参数（标题搜索场景）编码正确
const cn = encWbi({ keyword: '原神', mid: 1 }, IMG, SUB, WTS);
check('中文参数 urlencode', cn.query.includes(encodeURIComponent('原神')), true);
check('中文参数 w_rid 与参考一致', cn.w_rid, refSign({ keyword: '原神', mid: 1 }, IMG, SUB, WTS).wid);

// ---- 4. 请求超时必须能真正中止底层连接（否则会越抓越慢）----
{
  let aborted = false;
  let fetchCount = 0;
  const hangingFetch = (url, init) => {
    fetchCount += 1;
    return new Promise((_, rej) => {
      init.signal.addEventListener('abort', () => {
        aborted = true;
        rej(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
      });
    });
  };

  const api = new BiliApi({ fetchImpl: hangingFetch, getCookie: () => '', defaultTimeout: 120 });
  const t0 = Date.now();
  let err = null;
  try {
    await api.get('/x/tag/archive/tags', { bvid: 'BV1' }, { retry: 0, timeout: 120 });
  } catch (e) {
    err = e;
  }
  const cost = Date.now() - t0;

  check('超时会真正 abort 底层 fetch', aborted, true);
  check('超时错误码为 -995', err?.code, -995);
  check('在时限内返回（未悬挂）', cost < 1500, true);
  check('超时不重试（只发一次请求）', fetchCount, 1);
}

// ---- 5. 默认超时生效 ----
{
  let aborted = false;
  const hangingFetch = (url, init) =>
    new Promise((_, rej) =>
      init.signal.addEventListener('abort', () => {
        aborted = true;
        rej(Object.assign(new Error('aborted'), { name: 'AbortError' }));
      })
    );
  const api = new BiliApi({ fetchImpl: hangingFetch, getCookie: () => '', defaultTimeout: 100 });
  let err = null;
  try {
    await api.get('/x/web-interface/view', { bvid: 'BV1' }, { retry: 0 });
  } catch (e) {
    err = e;
  }
  check('未指定 timeout 时用 defaultTimeout', aborted && err?.code === -995, true);
}

// ---- 6. 返回非 JSON 时给出可读错误 ----
{
  const htmlFetch = async () => ({ status: 412, text: async () => '<!DOCTYPE html><html>风控</html>' });
  const api = new BiliApi({ fetchImpl: htmlFetch, getCookie: () => '' });
  let err = null;
  try {
    await api.get('/x/space/wbi/arc/search', { mid: 2 }, { retry: 0 });
  } catch (e) {
    err = e;
  }
  check('HTML 响应报 -999', err?.code, -999);
  check('提示被风控拦截', /风控/.test(err?.message ?? ''), true);
}

// ---- 7. 正常响应能拿到 data ----
{
  const okFetch = async () => ({ status: 200, text: async () => JSON.stringify({ code: 0, data: [{ tag_name: '原神' }] }) });
  const api = new BiliApi({ fetchImpl: okFetch, getCookie: () => '' });
  const tags = await api.videoTags('BV1');
  check('正常解析标签', JSON.stringify(tags), JSON.stringify(['原神']));
}

// ---- normalizeTlist：分区分布归一化 ----
{
  const raw = {
    4: { tid: 4, count: 147, name: '游戏' },
    160: { tid: 160, count: 3, name: '生活' },
    0: { tid: 0, count: 0, name: '空区' },   // count 0 要丢掉
    9: { tid: 9, count: 2, name: '' },       // 没名字要丢掉
  };
  const r = normalizeTlist(raw);
  check('按投稿数降序', r.map((x) => x.name).join(','), '游戏,生活');
  check('字段齐全', JSON.stringify(r[0]), JSON.stringify({ tid: 4, name: '游戏', count: 147 }));
  check('null 返回空数组', JSON.stringify(normalizeTlist(null)), '[]');
  check('数组也算非对象', JSON.stringify(normalizeTlist([])), '[]');
  const many = {};
  for (let i = 1; i <= 20; i++) many[i] = { tid: i, count: i, name: '区' + i };
  check('最多留 12 个', normalizeTlist(many).length, 12);
  check('排序按 count 降序', normalizeTlist(many)[0].name, '区20');
}

// ---- spaceVideosInfo 顺带取出 tlist（分区分布）----
{
  const api = new BiliApi({});
  api.get = async () => ({
    list: {
      vlist: [{ bvid: 'BV1xx', aid: 1, title: '原神攻略', play: 100, created: 1700000000, typeid: 17 }],
      tlist: { 4: { tid: 4, count: 9, name: '游戏' }, 160: { tid: 160, count: 1, name: '生活' } },
    },
    page: { count: 10 },
    card: { fans: 1234 },
  });
  const r = await api.spaceVideosInfo(42);
  check('拿回视频列表', r.list.length, 1);
  check('视频带 typeid', r.list[0].typeid, 17);
  check('拿回分区分布', r.tids.map((x) => x.name).join(','), '游戏,生活');
  check('总投稿数', r.count, 10);
  check('粉丝数顺带记下', api.fans.get('42'), 1234);

  // 响应里没有 tlist 时不能炸
  api.get = async () => ({ list: { vlist: [] }, page: { count: 0 } });
  const r2 = await api.spaceVideosInfo(43);
  check('无 tlist 返回空数组', JSON.stringify(r2.tids), '[]');
}

// ---- canReplay：写命令永不重放（P0-6） ----
{
  check('写命令 createGroup 不重放', canReplay('createGroup', -993), false);
  check('写命令 setGroup 不重放', canReplay('setGroup', -993), false);
  check('写命令遇到风控也不重放', canReplay('setGroup', -412), false);
  check('读命令遇到风控不重试', canReplay('followings', -412), false);
  check('读命令遇到频率限制不重试', canReplay('followings', -995), false);
  check('读命令超时可以重试', canReplay('followings', -993), true);
  check('读命令内部错误可以重试', canReplay('followings', -996), true);
}

// ---- createGroup 幂等：同名分组复用，不重复建（P0-6） ----
{
  const api = new BiliApi({ getCookie: (n) => (n === 'bili_jct' ? 'x' : '') });
  api.relationTags = async () => [
    { tagid: 111, name: '游戏' },
    { tagid: 222, name: '生活' },
  ];
  let posted = 0;
  api.post = async () => {
    posted += 1;
    return { tagid: 999 };
  };

  check('同名分组直接复用 tagid', await api.createGroup('游戏'), 111);
  check('没有发起建组请求', posted, 0);
  check('名字两端空格不影响复用', await api.createGroup(' 生活 '), 222);
  check('新名字才真的建组', await api.createGroup('新分类'), 999);
  check('只建了一次', posted, 1);
}

{
  // 查现有分组失败不能阻断建组（幂等是加固，不是前置条件）
  const api = new BiliApi({ getCookie: (n) => (n === 'bili_jct' ? 'x' : '') });
  api.relationTags = async () => {
    throw new Error('查询失败');
  };
  api.post = async () => ({ tagid: 888 });
  check('查分组失败仍能建组', await api.createGroup('新组'), 888);
}

// ---- Limiter：并发上限与队列不丢任务（P0-7） ----
{
  for (const concurrency of [1, 2, 3]) {
    const limiter = new Limiter({ interval: 0, concurrency });
    let running = 0;
    let peak = 0;
    let done = 0;
    const task = () =>
      new Promise((res) => {
        running += 1;
        done += 1;
        if (running > peak) peak = running;
        setTimeout(() => {
          running -= 1;
          res();
        }, 0);
      });

    await Promise.all(Array.from({ length: 120 }, () => limiter.run(task)));
    check(`并发 ${concurrency}：峰值不超限（实测 ${peak}）`, peak <= concurrency, true);
    check(`并发 ${concurrency}：任务一个没丢`, done, 120);
    check(`并发 ${concurrency}：槽位全部归还`, limiter._active, 0);
    check(`并发 ${concurrency}：队列已清空`, limiter._queue.length, 0);
  }
}

{
  // 任务抛错也要归还槽位，否则后续请求全被卡死
  const limiter = new Limiter({ interval: 0, concurrency: 1 });
  let err = null;
  try {
    await limiter.run(async () => {
      throw new Error('boom');
    });
  } catch (e) {
    err = e;
  }
  check('任务抛错会向上传递', err?.message, 'boom');
  check('抛错后槽位已归还', limiter._active, 0);
  check('抛错后还能继续跑下一个', await limiter.run(async () => 42), 42);
}

/* ---------------- P1-15：Limiter 支持 AbortSignal 取消排队项，超时后不发出僵尸请求 ---------------- */
{
  const limiter = new Limiter({ interval: 0, concurrency: 1 });
  let releaseFirst;
  const p1 = limiter.run(() => new Promise((r) => (releaseFirst = r)));

  const ac = new AbortController();
  let canceledFnRan = false;
  const p2 = limiter.run(
    async () => {
      canceledFnRan = true;
      return 'should-not-run';
    },
    { signal: ac.signal }
  );
  const p3 = limiter.run(async () => 'third-ok');

  ac.abort();
  let err2 = null;
  try {
    await p2;
  } catch (e) {
    err2 = e;
  }
  releaseFirst('first-ok');
  check('P1-15 被中止的排队项立即以 -995 拒绝', err2?.code, -995);
  check('P1-15 首项正常完成', await p1, 'first-ok');
  check('P1-15 后续排队项正常完成', await p3, 'third-ok');
  check('P1-15 已中止的排队项回调从未被执行', canceledFnRan, false);
  check('P1-15 队列与槽位全部归零', [limiter._active, limiter._queue.length], [0, 0]);
}

/* ---------------- P1-22：-352 不重复放大 nav 密钥请求 + 并发 wbiKeys 去重 ---------------- */
{
  let navCalls = 0;
  let apiCalls = 0;
  const api = new BiliApi({
    fetchImpl: async (url) => {
      if (url.includes('/x/web-interface/nav')) {
        navCalls += 1;
        await new Promise((r) => setTimeout(r, 10));
        return {
          status: 200,
          text: async () =>
            JSON.stringify({
              code: 0,
              data: {
                wbi_img: {
                  img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
                  sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
                },
              },
            }),
        };
      }
      apiCalls += 1;
      // 前 2 次返 -352，第 3 次成功
      const code = apiCalls <= 2 ? -352 : 0;
      return { status: 200, text: async () => JSON.stringify({ code, message: 'wbi', data: { ok: true } }) };
    },
  });

  const data = await api.get('/x/space/wbi/arc/search', { mid: 1 }, { wbi: true, retry: 2 });
  check('P1-22 两次 -352 重试后成功拿到结果', data?.ok, true);
  check('P1-22 初始 + 2 次 -352 重试总共只刷 3 次 nav（不再刷 5 次）', navCalls, 3);

  // 并发 4 次强制刷新 wbiKeys 合并为 1 次 nav
  const beforeConcurrent = navCalls;
  const keys = await Promise.all([api.wbiKeys(true), api.wbiKeys(true), api.wbiKeys(true), api.wbiKeys(true)]);
  check('P1-22 4 路并发 wbiKeys 合并为 1 次 nav', navCalls - beforeConcurrent, 1);
  check('P1-22 并发调用拿到同一份密钥', keys.every((k) => k === keys[0]), true);
}

/* ---------------- P1-12：统一风控码与不可重试集合含 -799 ---------------- */
{
  check('P1-12 isRiskCode 识别 -352/-412/-799', [isRiskCode(-352), isRiskCode(-412), isRiskCode(-799), isRiskCode(-101)], [true, true, true, false]);
  check('P1-12 NO_RETRY_CODES 包含 -799 与 -995', NO_RETRY_CODES.has(-799) && NO_RETRY_CODES.has(-995), true);
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
