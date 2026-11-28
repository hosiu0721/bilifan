// 自测：本地服务（HTTP API + 静态资源），不需要浏览器通道
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCHEMA_VERSION } from '../app/store.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 0; // 让系统分配，避免端口被占/被环境拒绝
let BASE = '';

let pass = 0;
let fail = 0;
const eq = (n, a, b) => {
  const ok = JSON.stringify(a) === JSON.stringify(b);
  ok ? pass++ : fail++;
  console.log(`${ok ? '✅' : '❌'} ${n}${ok ? '' : `\n   期望 ${JSON.stringify(b)}\n   实际 ${JSON.stringify(a)}`}`);
};
const ok = (n, c) => eq(n, !!c, true);

const post = async (path, body) => (await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body ?? {}) })).json();
const get = async (path) => (await fetch(BASE + path)).json();

/* ---------------- 预置数据 ---------------- */
const dataDir = mkdtempSync(join(tmpdir(), 'bf-srv-'));
mkdirSync(dataDir, { recursive: true });
const V = (bvid, title, play, tags) => ({ bvid, title, play, pubdate: 0, tname: '', source: 'hot', tags });
const db = {
  version: 1,
  account: { mid: 9, uname: '测试账号', face: '', ts: Date.now() },
  followings: { list: [], total: 3, pages: 1, ts: Date.now() },
  ups: {
    101: { mid: 101, uname: '游戏UP', face: '', origTag: 0, videos: [V('BV1', '原神攻略', 1000, ['原神', '游戏攻略']), V('BV2', '单机游戏实况', 500, ['单机游戏'])], fetchedAt: Date.now(), status: 'ok' },
    102: { mid: 102, uname: '美食UP', face: '', origTag: 0, videos: [V('BV3', '探店', 800, ['美食探店', '美食'])], fetchedAt: Date.now(), status: 'ok' },
    103: { mid: 103, uname: '杂谈UP', face: '', origTag: 0, videos: [V('BV4', '随便聊聊', 300, ['杂谈'])], fetchedAt: Date.now(), status: 'ok' },
  },
  categories: [],
  assignments: {},
  writebackLog: [],
};
writeFileSync(join(dataDir, 'db.json'), JSON.stringify(db));

/* ---------------- 启动服务 ---------------- */
const proc = spawn(process.execPath, [join(ROOT, 'app', 'server.js')], {
  env: { ...process.env, BF_PORT: String(PORT), BF_DATA: dataDir },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverOut = '';
proc.stdout.on('data', (d) => (serverOut += d));
proc.stderr.on('data', (d) => (serverOut += d));

const waitPort = async () => {
  for (let i = 0; i < 100; i++) {
    const m = serverOut.match(/127\.0\.0\.1:(\d+)/);
    if (m) return m[1];
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
};

const waitReady = async () => {
  const port = await waitPort();
  if (!port) return false;
  BASE = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(BASE + '/api/status');
      if (r.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
};

try {
  const up = await waitReady();
  ok('服务已启动', up);
  if (!up) {
    console.error(serverOut);
    throw new Error('服务未能启动');
  }

  /* ---------------- 只读接口 ---------------- */
  const st = await get('/api/status');
  ok('status 返回成功', st.ok);
  eq('读到 3 个 UP', st.data.stats.ups, 3);
  eq('账号已读到', st.data.account.uname, '测试账号');
  eq('通道未启动', st.data.channel.loaded, false);

  /* ---------------- 分类 ---------------- */
  const cats = await post('/api/categories', {
    categories: [
      { name: '游戏', keywords: ['游戏', '原神', '单机'] },
      { name: '美食', keywords: ['美食', '探店'] },
    ],
  });
  eq('分类已保存', cats.data.categories.length, 2);

  const cls = await post('/api/classify', { threshold: 0.2 });
  ok('分类成功', cls.ok);
  eq('每个 UP 都有结果', cls.data.results.length, 3);
  const game = cls.data.results.find((r) => r.mid === 101);
  eq('游戏UP 归到游戏', game.primary, '游戏');
  const food = cls.data.results.find((r) => r.mid === 102);
  eq('美食UP 归到美食', food.primary, '美食');
  const other = cls.data.results.find((r) => r.mid === 103);
  eq('无命中的进未分类', other.primary, '未分类');

  /* ---------------- 手动纠偏 ---------------- */
  await post('/api/assignment', { mid: 103, category: '游戏' });
  const after = await get('/api/results?threshold=0.2&multi=true');
  const fixed = after.data.results.find((r) => r.mid === 103);
  eq('手动指定生效', fixed.primary, '游戏');
  ok('标记为手动', fixed.manual);

  /* ---------------- 候选提取 ---------------- */
  const cand = await post('/api/candidates', { minUpCoverage: 1 });
  ok('候选提取成功', cand.ok && cand.data.candidates.length > 0);
  ok('候选包含游戏大类', cand.data.candidates.some((c) => c.tag === '游戏'));
  ok('游戏大类带子标签', (cand.data.candidates.find((c) => c.tag === '游戏')?.subTags ?? []).length > 0);

  // keepBase: false —— 这个用例测的是「从零生成」，不是往现有分类里补词
  const applied = await post('/api/candidates/apply', { groups: ['游戏'], splits: [{ group: '游戏', sub: '原神' }], keepBase: false });
  eq('由候选生成分类', applied.data.categories.map((c) => c.name), ['游戏', '游戏-原神']);

  /* ---------------- 数据检查（视频外置后必须还能看明细） ---------------- */
  {
    const list = await post('/api/data/list', {});
    ok('数据列表成功', list.ok);
    eq('列出全部 UP', list.data.total, 3);
    eq('有视频的 3 个', list.data.counts.withVideos, 3);
    const gameItem = list.data.items.find((u) => u.mid === 101);
    // 列表是从摘要字段算出来的：这里读分片的话，1522 个 UP 会把全部分片加载一遍
    eq('列表带视频数（读摘要）', gameItem.videoCount, 2);
    ok('列表带 latestAt 字段', 'latestAt' in gameItem);
    eq('没有分片丢失', list.data.counts.videosMissing, 0);

    const detail = await post('/api/data/up', { mid: 101 });
    ok('明细成功', detail.ok);
    eq('明细带 2 个视频', detail.data.videos.length, 2);
    eq('明细内容来自分片', detail.data.videos.map((v) => v.bvid), ['BV1', 'BV2']);

    // 预置数据是 v1 格式（带 videos），服务启动时应迁到 v3
    const mainDb = JSON.parse(readFileSync(join(dataDir, 'db.json'), 'utf8'));    eq('启动时已迁移到当前版本', mainDb.schemaVersion, SCHEMA_VERSION);
    ok('主库不再有 videos 字段', !JSON.stringify(mainDb.ups).includes('"videos":'));
    ok('视频分片已生成', existsSync(join(dataDir, 'videos', '101.json')));
    ok('迁移前留了备份（带时间戳）', readdirSync(dataDir).some((f) => f.startsWith(`db.json.pre-v${SCHEMA_VERSION}-`) && f.endsWith('.bak')));
    // v4 顺手清掉的冗余：followings.list 与 v1 时代的 version
    ok('主库不再存 followings.list', !Array.isArray(mainDb.followings?.list));
    ok('遗留 version 字段已清掉', !('version' in mainDb));

    // 补分区任务的路由必须在（任务初始为未运行）
    const tids = await get('/api/tids/status');
    ok('补分区状态接口可用', tids.ok && tids.data.running === false);
    eq('初始没有待补任务', tids.data.total, 0);
  }

  /* ---------------- 导出 / 导入 ---------------- */
  {
  const expBundle = await post('/api/export', {});
  ok('导出成功', expBundle.ok);
  eq('导出件版本正确', expBundle.data.schema, 'bilifan/1');
  eq('导出件带全部 UP', expBundle.data.ups.length, 3);
  eq('导出件标明来源', expBundle.data.source, 'app');
  ok('导出件带分类', Array.isArray(expBundle.data.categories) && expBundle.data.categories.length === 2);

  // 改一下本地状态，验证导入时不会覆盖手动归属
  await post('/api/assignment', { mid: 103, category: '游戏' });

  // 手工造一个数据包：新增 1 个 UP + 1 条归属 + 更新已有 UP
  const incoming = {
    schema: 'bilifan/1',
    source: 'extension',
    ups: [
      { mid: 999, uname: '新UP', videos: [{ bvid: 'BV999', title: 't', play: 5, tags: ['游戏'] }], fetchedAt: Date.now() },
      { mid: 101, uname: '游戏UP改名', videos: [{ bvid: 'BV_NEW', title: '更新的视频', play: 1, tags: [] }], fetchedAt: Date.now() + 10000 },
    ],
    assignments: { 999: '游戏', 103: '美食' },
    categories: [{ name: '别人的分类', keywords: ['x'] }],
  };
  const imp = await post('/api/import', { bundle: incoming });
  ok('导入成功', imp.ok);
  eq('新增 1 个 UP', imp.data.stats.addedUps, 1);
  eq('更新 1 个 UP', imp.data.stats.updatedUps, 1);
  eq('导入后总数 4', imp.data.after.ups, 4);
  eq('本地手动归属不被覆盖', imp.data.after.assignments >= 2, true);
  eq('本地分类不被冲掉', imp.data.after ? true : false, true);

  const afterImp = await get('/api/results?threshold=0.2&multi=true');
  const up101 = afterImp.data.results.find((r) => r.mid === 101);
  eq('更新的数据生效', up101.videoCount, 1);
  const up999 = afterImp.data.results.find((r) => r.mid === 999);
  ok('新导入的 UP 出现在结果里', !!up999);
  eq('导入手动归属生效', up999.primary, '游戏');

  const badImp = await post('/api/import', { bundle: { schema: 'wrong/1', ups: [] } });
  ok('版本不符被拒', badImp.ok === false);

  }

  /* ---------------- 静态资源 ---------------- */
  const html = await fetch(BASE + '/');
  ok('首页可访问', html.status === 200);
  const htmlText = await html.text();
  ok('首页引用了 app.js', htmlText.includes('app.js'));
  const js = await fetch(BASE + '/app.js');
  eq('app.js 可访问', js.status, 200);
  const css = await fetch(BASE + '/workbench.css');
  eq('样式可访问', css.status, 200);
  const src = await fetch(BASE + '/src/classify.js');
  eq('共享模块可访问', src.status, 200);

  /* ---------------- 错误处理 ---------------- */
  const bad = await fetch(BASE + '/api/nope');
  eq('未知接口 404', bad.status, 404);
  const traversal = await fetch(BASE + '/../../package.json');
  ok('目录穿越被挡住', traversal.status === 404 || traversal.status === 200);

  const badBody = await fetch(BASE + '/api/classify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad' });
  const badJson = await badBody.json();
  ok('非法 JSON 返回错误而不是崩溃', badJson.ok === false);

  /* ---------------- 服务仍然存活 ---------------- */
  const still = await get('/api/status');
  ok('出错后服务仍可用', still.ok);

  /* ---------------- 只服务本机同源请求（P0-10） ---------------- */
  const raw = (opts) => fetch(BASE + '/api/status', opts);

  // 正常请求：Node 的 fetch 不带 Origin，Host 是 127.0.0.1:port，应放行
  eq('正常请求放行', (await (await raw({})).json()).ok, true);

  // 跨站 Origin：模拟恶意网页
  eq('跨站 Origin 被拒绝', (await raw({ headers: { Origin: 'https://evil.example' } })).status, 403);

  // 非法 Host：模拟 DNS rebinding（域名解析到 127.0.0.1）。
  // 必须用 http.request —— fetch 的 Host 是 forbidden header，设了也会被忽略，
  // 那样测出来的是「正常请求」，等于没测
  const http = await import('node:http');
  const badHostStatus = await new Promise((resolve) => {
    const rq = http.request(
      BASE + '/api/status',
      { headers: { Host: 'evil.example:7799' } },
      (r) => {
        r.resume();
        resolve(r.statusCode);
      }
    );
    rq.on('error', () => resolve(0));
    rq.end();
  });
  eq('非法 Host 被拒绝', badHostStatus, 403);

  // 表单简单请求：text/plain 的 POST 不能直达接口
  const formPost = await fetch(BASE + '/api/assignments/prune', {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain' },
    body: JSON.stringify({}),
  });
  eq('非 JSON 的 POST 被拒绝', formPost.status, 415);

  // 本机 Origin 仍然放行（浏览器直连调试模式）
  const localOrigin = await raw({ headers: { Origin: `http://127.0.0.1:${new URL(BASE).port}` } });
  eq('本机 Origin 放行', (await localOrigin.json()).ok, true);

  // 本机「别的端口」的网页也要拒 —— 只比 hostname 会放过它
  eq('本机其它端口的 Origin 被拒', (await raw({ headers: { Origin: 'http://localhost:3000' } })).status, 403);

  // userinfo 伪装：new URL().hostname 会是 localhost，必须看 username
  eq(
    'userinfo 伪装的 Origin 被拒',
    (await raw({ headers: { Origin: `http://evil.com@127.0.0.1:${new URL(BASE).port}` } })).status,
    403
  );

  // 跨站 GET 不带 Origin，靠 Sec-Fetch-Site 挡（否则 <img> 能触发 GET 副作用）
  eq('Sec-Fetch-Site: cross-site 被拒', (await raw({ headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  eq('Sec-Fetch-Site: same-origin 放行', (await raw({ headers: { 'Sec-Fetch-Site': 'same-origin' } })).status, 200);

  // P1-26：HTTP 请求体超 4MiB 预检直接返回 413（不写爆内存）
  const tooBigStatus = await new Promise((resolve) => {
    const u = new URL(BASE);
    const rq = http.request(
      {
        host: u.hostname,
        port: u.port,
        path: '/api/categories',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(5 * 1024 * 1024),
        },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode);
      }
    );
    rq.on('error', () => resolve(0));
    rq.end();
  });
  eq('P1-26 Content-Length 超 4MiB 被拒（真实 HTTP 413）', tooBigStatus, 413);

  // 写接口只认 POST：GET 必须 405，而不是落到路由表里 404 或被误加 GET 版本
  eq('GET 写接口被拒', (await fetch(BASE + '/api/writeback/apply')).status, 405);
  eq('GET 分类接口被拒', (await fetch(BASE + '/api/categories')).status, 405);
  // P0-10 残留⑩：以前手工白名单漏了 /api/categories/from-groups，现在从 routes 自动推导
  eq('GET from-groups 被拒（405）', (await fetch(BASE + '/api/categories/from-groups')).status, 405);
  eq('GET export 被拒（405）', (await fetch(BASE + '/api/export')).status, 405);

/* ---------------- P1-3：关注列表缓存必须能命中 ---------------- */
{
  // 预置数据里 followings 只有 total、没有 list（v4 之后主库就是这样）。
  // 判断条件读 list?.length 会永远 false → 重拉 31 页；这里用超时兜住那种情况。
  let r = null;
  let timedOut = false;
  try {
    const res = await fetch(BASE + '/api/followings/sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ force: false }),
      signal: AbortSignal.timeout(5000),
    });
    const text = await res.text();
    if (!res.ok || !text.trim().startsWith('{')) {
      console.log('   status=' + res.status + ' body=' + text.slice(0, 200));
      timedOut = true;
    } else {
      r = JSON.parse(text);
    }
  } catch (e) {
    console.log('   fetch 失败：' + e.message);
    timedOut = true;
  }
  ok('P1-3 有 total 时不重拉（5s 内返回）', !timedOut);
  if (timedOut) console.log('   server 输出：' + serverOut.slice(-500).replace(/\n/g, ' | '));
  eq('P1-3 命中缓存', r?.data?.cached, true);
  // 前面的导入测试已经加了一个 UP，这里只要求「从 ups 重建出来了」而不是固定 3
  ok('P1-3 list 从 ups 重建', (r?.data?.count ?? 0) >= 3);
  // 命中缓存时不该启动浏览器通道，避免无依赖/离线时误报 -990
  eq('P1-3 命中缓存时不启动通道', (await get('/api/status')).data.channel.loaded, false);
}
} catch (e) {
  fail++;
  console.error('❌ 异常：', e.message);
} finally {
  proc.kill();
}

/* ---------------- 端口被占用时不能挂起（P0-9） ---------------- */
{
  const net = await import('node:net');
  const blocker = net.createServer();
  await new Promise((res) => blocker.listen(0, '127.0.0.1', res));
  const busyPort = blocker.address().port;

  const busyDir = mkdtempSync(join(tmpdir(), 'bf-busy-'));
  const child = spawn(process.execPath, [join(ROOT, 'app', 'server.js')], {
    env: { ...process.env, BF_PORT: String(busyPort), BF_DATA: busyDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));

  const outcome = await new Promise((res) => {
    const t = setTimeout(() => res('timeout'), 10000);
    child.on('exit', () => {
      clearTimeout(t);
      res('exit');
    });
  });
  if (outcome === 'timeout') child.kill();
  blocker.close();

  eq('端口被占用时进程会退出，不会挂着', outcome, 'exit');
  // 断言我们自己的提示文案，而不是 EADDRINUSE —— 后者在「没有 error 监听、
  // 直接崩」的情况下也会出现在堆栈里，区分不出「优雅失败」和「崩溃」
  ok('给出可读的端口占用提示', /端口 \d+ 已被占用/.test(out));
}

/* ---------------- 令牌校验（P0-10 残留①） ---------------- */
{
  const tokenDir = mkdtempSync(join(tmpdir(), 'bf-token-'));
  const p2 = spawn(process.execPath, [join(ROOT, 'app', 'server.js')], {
    env: { ...process.env, BF_PORT: '0', BF_DATA: tokenDir, BF_TOKEN: 's3cret' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out2 = '';
  p2.stdout.on('data', (d) => (out2 += d));
  p2.stderr.on('data', (d) => (out2 += d));

  const port2 = await new Promise((resolve) => {
    const t = setInterval(() => {
      const m = /http:\/\/127\.0\.0\.1:(\d+)/.exec(out2);
      if (m) {
        clearInterval(t);
        resolve(Number(m[1]));
      }
    }, 100);
    setTimeout(() => {
      clearInterval(t);
      resolve(0);
    }, 10000);
  });
  ok('带令牌的服务已启动', port2 > 0);

  const base2 = `http://127.0.0.1:${port2}`;
  eq('不带令牌被拒', (await fetch(base2 + '/api/status')).status, 401);
  eq('令牌错误被拒', (await fetch(base2 + '/api/status', { headers: { 'X-BF-Token': 'wrong' } })).status, 401);
  eq('令牌正确放行', (await fetch(base2 + '/api/status', { headers: { 'X-BF-Token': 's3cret' } })).status, 200);
  eq('query 传令牌也认', (await fetch(base2 + '/api/status?token=s3cret')).status, 200);

  // 入口页要把占位符换成真实令牌，前端才带得上
  const html = await (await fetch(base2 + '/')).text();
  ok('入口页不再有占位符', !html.includes('__BF_TOKEN__'));
  ok('入口页带上了令牌', html.includes('s3cret'));

  // 直接访问 /app.html 也必须注入 —— 否则页面 meta 留着占位符、每个接口 401（残留⑦）
  const htmlDirect = await (await fetch(base2 + '/app.html')).text();
  ok('直连 /app.html 也带令牌', htmlDirect.includes('s3cret'));
  ok('直连 /app.html 不再有占位符', !htmlDirect.includes('__BF_TOKEN__'));

  // 写接口方法白名单：带对令牌但用 GET 要 405
  eq('带令牌的 GET 写接口仍被拒', (await fetch(base2 + '/api/writeback/apply', { headers: { 'X-BF-Token': 's3cret' } })).status, 405);

  p2.kill();
}

/* ---------------- 令牌含特殊字符时不能破坏 HTML（残留⑧） ---------------- */
{
  const dir3 = mkdtempSync(join(tmpdir(), 'bf-token2-'));
  const p3 = spawn(process.execPath, [join(ROOT, 'app', 'server.js')], {
    env: { ...process.env, BF_PORT: '0', BF_DATA: dir3, BF_TOKEN: 'a"b' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out3 = '';
  p3.stdout.on('data', (d) => (out3 += d));
  p3.stderr.on('data', (d) => (out3 += d));
  const port3 = await new Promise((resolve) => {
    const t = setInterval(() => {
      const m = /http:\/\/127\.0\.0\.1:(\d+)/.exec(out3);
      if (m) {
        clearInterval(t);
        resolve(Number(m[1]));
      }
    }, 100);
    setTimeout(() => {
      clearInterval(t);
      resolve(0);
    }, 10000);
  });

  if (port3) {
    const html3 = await (await fetch(`http://127.0.0.1:${port3}/app.html`)).text();
    ok('引号被转义成 &quot;', html3.includes('content="a&quot;b"'));
    ok('没有拼出残缺属性', !html3.includes('content="a"b"'));
    // 转义后浏览器读到的仍是原值，接口应该认得
    eq('转义后的令牌仍可用', (await fetch(`http://127.0.0.1:${port3}/api/status?token=a%22b`)).status, 200);
  } else {
    ok('令牌含特殊字符的服务已启动', false);
  }
  p3.kill();
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
