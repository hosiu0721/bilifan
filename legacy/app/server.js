/**
 * server.js — 本地服务：静态 UI + JSON API
 *
 * 所有长任务（抓取、写回）都在这个进程里跑，UI 只负责下发指令和展示状态。
 * 这样关掉浏览器页面也不影响任务，进程活着任务就活着。
 */

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, extname, normalize } from 'node:path';
import { pathToFileURL } from 'node:url';

import { Store } from './store.js';
import { createCrawler } from './crawler.js';
import { createChannel } from './channel.js';
import { createAccountLock } from './account-lock.js';
import { SRC_DIR, APP_DIR } from './paths.js';
import {
  createChannelMemo,
  stripFetchSignal,
  resolveSafePath,
  resolveFollowingsCache,
  MAX_BODY_BYTES,
  readBody,
  parsePositiveInt,
  parseNonNegativeInt,
  validateCrawlParams,
  validateWritebackRows,
  buildPostOnlyPaths,
} from './server-helpers.js';
import { createCrawlDataRoutes } from './server-routes-crawl.js';
import { createClassifyWritebackRoutes } from './server-routes-classify.js';

export {
  createChannelMemo,
  stripFetchSignal,
  resolveSafePath,
  resolveFollowingsCache,
  readBody,
  parsePositiveInt,
  parseNonNegativeInt,
  validateCrawlParams,
  validateWritebackRows,
  buildPostOnlyPaths,
};

// 共享模块用动态导入：打包后 src/ 在 asar 内，静态相对路径会解析错
const loadSrc = (f) => import(pathToFileURL(join(SRC_DIR, f)).href);

const { collectFollowings } = await loadSrc('paginate.js');
const { parseCategories, classifyAll, groupResults } = await loadSrc('classify.js');
const { PRESETS } = await loadSrc('dict.js');
const { extractCandidates, categoriesFromSelection } = await loadSrc('tagpool.js');
const { buildWritePlan, finalize, MAX_GROUPS, MAX_NAME_LEN } = await loadSrc('plan.js');
const { planAll, normalizeTarget } = await loadSrc('workplan.js');
const { runWriteback, runUndo, countUndoable, pruneUndoLog } = await loadSrc('writeback-flow.js');
const { buildBundle, validateBundle, mergeBundle } = await loadSrc('portable.js');
const { isRiskCode, RISK_CODES } = await loadSrc('retry-policy.js');

const PORT = Number(process.env.BF_PORT || 7799);
/** HTTP 模式的可选访问令牌；不设置就不校验（Electron 走 IPC，不需要） */
const API_TOKEN = process.env.BF_TOKEN || '';
/** 实际监听端口：Origin 校验要比对端口，PORT=0 时需要真实值 */
let actualPort = PORT;
const DATA_DIR = process.env.BF_DATA || join(APP_DIR, '..', 'data');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
};

const store = new Store(join(DATA_DIR, 'db.json'));

const channelState = { loaded: false, loggedIn: false, error: '' };
let launchInFlight = null;

export const channelMemo = createChannelMemo(() => createChannel({ dataDir: DATA_DIR }), {
  onReset: () => {
    Object.assign(channelState, { loaded: false, loggedIn: false, error: '' });
    launchInFlight = null;
  },
});
async function getChannel() {
  return channelMemo.get();
}

const crawler = createCrawler({
  store,
  fetchUp: async (mid, opts) => {
    const ch = await getChannel();
    return ch.call('upVideos', { mid, ...stripFetchSignal(opts) }, { retry: 0 });
  },
  fillUp: async (up, plan, target) => {
    const ch = await getChannel();
    return ch.call('fillUp', { up, plan, target }, { retry: 0 });
  },
  planAll,
  normalizeTarget,
  log: (m) => console.log('[crawl]', m),
});

const log = (...a) => console.log('[server]', ...a);

/* ---------------- 通道生命周期 ---------------- */

async function ensureChannel() {
  const ch = await getChannel();
  if (!channelState.loaded) {
    // N-25：合并并发启动段，确保所有并发调用都等到 ch.launch()（含 loadURL + inject）真正完成后再继续
    if (!launchInFlight) {
      const p = Promise.resolve()
        .then(() => ch.launch())
        .then(
          () => {
            channelState.loaded = true;
            channelState.error = '';
          },
          (e) => {
            channelState.error = e.message;
            throw Object.assign(new Error(`数据通道启动失败：${e.message}`), { code: -990 });
          }
        )
        .finally(() => {
          if (launchInFlight === p) launchInFlight = null;
        });
      launchInFlight = p;
    }
    await launchInFlight;
  }
  const me = await ch.call('self', {}, { retry: 0 }).catch((e) => {
    channelState.error = e.message;
    return null;
  });
  channelState.loggedIn = !!me?.isLogin;
  if (me?.isLogin) {
    store.setAccount({ mid: me.mid, uname: me.uname, face: me.face });
  }
  return me;
}

/* ---------------- 关注列表 ---------------- */

async function syncFollowings({ force = false, ttlHours = 24, ensure = true } = {}) {
  const cached = store.getFollowings();
  // 有 total 且能从 ups 重建出非空列表才算命中缓存（P1-3）
  const hit = resolveFollowingsCache(cached, store.followingsForExport(), { force, ttlHours });
  if (hit) return hit;

  if (ensure) await ensureChannel();
  const ch = await getChannel();
  const collected = await collectFollowings({
    ps: 50,
    delay: 420,
    fetchPage: (pn) => ch.call('followings', { pn, ps: 50 }),
    onProgress: ({ page, got, total }) => {
      if (page % 5 === 1) log(`关注列表 第 ${page} 页 · 已取 ${got}/${total || '?'}`);
    },
  });

  if (!collected.list.length) throw new Error('没读到任何关注，确认通道窗口已登录 B 站');
  store.setFollowings({ list: collected.list, total: collected.total, pages: collected.pages });
  store.syncFollowings(collected.list);
  return { ...collected, cached: false };
}

/* ---------------- 分类 ---------------- */

/**
 * 分类结果缓存：1522 个 UP / 13122 个视频全量算一次要 3 秒，
 * 而界面每次改一个 UP 的归属都会重新请求。数据没变就必须复用。
 */
let classifyCache = { key: '', results: null };

function dataFingerprint() {
  const ups = store.listUps();
  let videos = 0;
  let stamps = 0;
  for (const u of ups) {
    videos += u.videoCount ?? (Array.isArray(u.videos) ? u.videos.length : 0);
    stamps += u.fetchedAt || 0;
  }
  return `${ups.length}:${videos}:${stamps}`;
}

function buildResults({ categories, threshold = 0.3, multi = true, goneMode = 'group' }) {
  const cats = categories ?? store.getCategories();
  if (!Array.isArray(cats) || !cats.length) throw new Error('还没有分类标准');

  const key = JSON.stringify([cats, threshold, multi, dataFingerprint()]);
  if (classifyCache.key === key && classifyCache.results) {
    return applyAssignments(classifyCache.results, cats, { goneMode });
  }

  // 分类要看视频内容（标签/分区/标题），这是全流程唯一必须全量加载视频的地方
  const ups = store.listUpsWithVideos();
  const results = classifyAll(ups, cats, { threshold, multi });
  const infoMap = new Map(
    ups.map((u) => [
      u.mid,
      {
        videoCount: u.videoCount ?? u.videos.length,
        fans: u.fans ?? null,
        latestAt: u.latestAt ?? 0,
        gone: !u.uname || /注销/.test(u.uname),
      },
    ])
  );

  for (const r of results) {
    const info = infoMap.get(r.mid) ?? { videoCount: 0, fans: null, latestAt: 0, gone: false };
    r.videoCount = info.videoCount;
    r.fans = info.fans;
    r.latestAt = info.latestAt;
    r.gone = info.gone;
    const algoCats = [r.primary, ...(r.secondary ?? [])].filter(Boolean);
    r.algoCategories = algoCats.length ? algoCats : [];
    if (!r.primary) r.primary = '未分类';
    r.categories = r.algoCategories.length ? [...r.algoCategories] : [];
  }

  classifyCache = { key, results };
  return applyAssignments(results, cats, { goneMode });
}

/** 套用手动归属 + 分组（很便宜，每次都可以重算） */
function applyAssignments(baseResults, cats, { goneMode = 'group' } = {}) {
  const assignments = store.getAssignments();
  const results = baseResults.map((r) => {
    const forced = assignments[r.mid];
    if (!forced || !forced.length) {
      return { ...r, categories: r.algoCategories ?? [], primary: r.algoCategories?.[0] ?? r.primary, manual: false };
    }
    return { ...r, categories: [...forced], primary: forced[0], manual: true };
  });
  return { categories: cats, results, groups: groupResults(results, { goneMode }) };
}

/* ---------------- 路由装配 ---------------- */

/** 补分区任务状态与账号写回/撤销互斥锁由主服务托管，供运行态快照与 shutdown() 统一收口（P0-8） */
const tidsState = { running: false, total: 0, done: 0, ok: 0, fail: 0, error: '', stopped: false, startedAt: 0 };
const accountLock = createAccountLock();

const routes = {
  ...createCrawlDataRoutes({
    store,
    crawler,
    tidsState,
    channelState,
    ensureChannel,
    getChannel,
    syncFollowings,
    PRESETS,
    MAX_GROUPS,
    MAX_NAME_LEN,
    RISK_CODES,
    isRiskCode,
    planAll,
    normalizeTarget,
    log,
  }),
  ...createClassifyWritebackRoutes({
    store,
    accountLock,
    channelState,
    ensureChannel,
    getChannel,
    buildResults,
    parseCategories,
    extractCandidates,
    categoriesFromSelection,
    buildWritePlan,
    finalize,
    MAX_GROUPS,
    runWriteback,
    runUndo,
    countUndoable,
    pruneUndoLog,
    buildBundle,
    validateBundle,
    mergeBundle,
    log,
  }),
};

/**
 * 供 IPC 复用的统一入口（P2-14）：
 *   - 仅接受 /api/ 前缀的精确路由匹配（不再用 endsWith 模糊匹配）
 *   - 显式传入 method（'GET'|'POST'）时强制校验方法一致性，方法不匹配返回 405
 */
export async function handleApi(rawPath, body = {}, method = null) {
  const [path, qs] = String(rawPath).split('?');
  if (!path.startsWith('/api/')) throw Object.assign(new Error(`未知接口 ${path}`), { code: -404 });
  const query = qs ? Object.fromEntries(new URLSearchParams(qs)) : {};
  let handler;
  if (method) {
    const m = String(method).toUpperCase();
    handler = routes[`${m} ${path}`];
    if (!handler) {
      const other = m === 'GET' ? 'POST' : m === 'POST' ? 'GET' : null;
      if (other && routes[`${other} ${path}`]) {
        throw Object.assign(new Error(`${path} 只接受 ${other}（收到 ${m}）`), { code: 405 });
      }
      throw Object.assign(new Error(`未知接口 ${path}`), { code: -404 });
    }
  } else {
    handler = routes[`GET ${path}`] ?? routes[`POST ${path}`];
    if (!handler) throw Object.assign(new Error(`未知接口 ${path}`), { code: -404 });
  }
  return handler({ ...query, ...(body ?? {}) });
}

/* ---------------- HTTP 与安全校验 ---------------- */

function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

async function serveStatic(res, urlPath, injectToken = '') {
  const rel = normalize(urlPath.replace(/^\/+/, '')).replace(/\\/g, '/');
  const bases = [
    { prefix: '', dir: join(APP_DIR, 'ui') },
    { prefix: 'src/', dir: SRC_DIR },
  ];
  for (const b of bases) {
    if (rel.startsWith(b.prefix) || b.prefix === '') {
      const sub = b.prefix ? rel.slice(b.prefix.length) : rel;
      const file = resolveSafePath(b.dir, sub);
      if (!file) continue; // P2-15：path.relative 边界防目录穿越
      if (existsSync(file)) {
        if (injectToken && file.endsWith('app.html')) {
          const safe = String(injectToken)
            .replace(/&/g, '&amp;')
            .replace(/"/g, '&quot;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;');
          const html = (await readFile(file, 'utf8')).replaceAll('__BF_TOKEN__', safe);
          return send(res, 200, html, 'text/html; charset=utf-8');
        }
        const body = await readFile(file);
        return send(res, 200, body, MIME[extname(file)] ?? 'application/octet-stream');
      }
    }
  }
  return send(res, 404, { error: 'not found' });
}

/** 只接受本机同源请求（防 DNS rebinding 与跨站网页调用） */
function checkOrigin(req) {
  const host = String(req.headers.host || '').toLowerCase();
  if (!/^(127\.0\.0\.1|localhost):\d+$/.test(host)) {
    return `非法 Host：${host || '(空)'}`;
  }

  const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (site && site !== 'same-origin' && site !== 'none') {
    return `跨站请求被拒绝（Sec-Fetch-Site: ${site}）`;
  }

  const origin = req.headers.origin;
  if (origin) {
    let o;
    try {
      o = new URL(origin);
    } catch {
      return `非法 Origin：${origin}`;
    }
    if (
      (o.protocol !== 'http:' && o.protocol !== 'https:') ||
      (o.hostname !== '127.0.0.1' && o.hostname !== 'localhost') ||
      String(o.port) !== String(actualPort) ||
      o.username ||
      o.password
    ) {
      return `跨站请求被拒绝：${origin}`;
    }
  }
  return null;
}

function checkToken(req, url) {
  if (!API_TOKEN) return null;
  const got = req.headers['x-bf-token'] || url.searchParams.get('token') || '';
  if (got !== API_TOKEN) return '缺少或错误的访问令牌';
  return null;
}

function checkContentType(req) {
  if (req.method !== 'POST') return null;
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  if (!ct.startsWith('application/json')) {
    return `POST 必须使用 application/json（收到 ${ct || '空'}）`;
  }
  return null;
}

const POST_ONLY_PATHS = buildPostOnlyPaths(routes);

function checkWriteMethod(req, path) {
  if (POST_ONLY_PATHS.has(path) && req.method !== 'POST') {
    return `${path} 只接受 POST（收到 ${req.method}）`;
  }
  return null;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const path = url.pathname;

  const badOrigin = checkOrigin(req);
  if (badOrigin) {
    log(`[security] 拒绝 ${req.method} ${path}：${badOrigin}`);
    return send(res, 403, { error: badOrigin });
  }

  if (path === '/' || path === '/index.html') {
    return serveStatic(res, 'app.html', API_TOKEN);
  }

  if (path.startsWith('/api/')) {
    const badToken = checkToken(req, url);
    if (badToken) {
      log(`[security] 拒绝 ${req.method} ${path}：${badToken}`);
      return send(res, 401, { error: badToken });
    }
    const badMethod = checkWriteMethod(req, path);
    if (badMethod) {
      log(`[security] 拒绝 ${req.method} ${path}：${badMethod}`);
      return send(res, 405, { error: badMethod });
    }
    const badType = checkContentType(req);
    if (badType) {
      log(`[security] 拒绝 ${req.method} ${path}：${badType}`);
      return send(res, 415, { error: badType });
    }
    const key = `${req.method} ${path}`;
    const handler = routes[key];
    if (!handler) return send(res, 404, { error: `未知接口 ${key}` });

    const started = Date.now();
    try {
      const body = req.method === 'POST' ? await readBody(req, MAX_BODY_BYTES, { destroyOnLimit: false }) : Object.fromEntries(url.searchParams);
      const data = await handler(body);
      log(`${key} ${Date.now() - started}ms`);
      return send(res, 200, { ok: true, data });
    } catch (e) {
      log(`${key} 失败：${e.message}`);
      if (e.status === 413) {
        res.setHeader('Connection', 'close');
        res.once('finish', () => req.destroy());
        return send(res, 413, { ok: false, error: { code: 413, message: e.message } });
      }
      return send(res, 200, { ok: false, error: { code: e.code ?? -1, message: e.message } });
    }
  }

  return serveStatic(res, path, API_TOKEN);
});

export const ready = new Promise((resolve, reject) => {
  if (process.env.BF_NO_LISTEN === '1') {
    log('IPC 模式：不监听端口');
    return resolve(0);
  }

  let settled = false;
  server.on('error', (e) => {
    if (settled) {
      console.error(`[server] 监听错误：${e.message}`);
      return;
    }
    settled = true;
    reject(
      new Error(
        e.code === 'EADDRINUSE'
          ? `端口 ${PORT} 已被占用（可能已经有一个实例在跑）。关掉它，或用 BF_PORT 换一个端口。`
          : `监听 127.0.0.1:${PORT} 失败：${e.message}`
      )
    );
  });

  server.listen(PORT, '127.0.0.1', () => {
    settled = true;
    const actual = server.address().port;
    actualPort = actual;
    log(`已启动 → http://127.0.0.1:${actual}`);
    log(`数据目录：${DATA_DIR}`);
    resolve(actual);
  });
});

/** 运行态快照（兼容 crawlSnapshot 字段）：主进程关窗/托盘退出时统一判断是否仍有后台任务（P0-8） */
export function crawlSnapshot() {
  try {
    const crawl = crawler.snapshot();
    const lock = accountLock.status();
    const tidsRunning = !!tidsState.running;
    const writebackBusy = !!lock?.busy;
    return {
      ...crawl,
      tidsRunning,
      tidsDone: tidsState.done,
      tidsTotal: tidsState.total,
      writebackBusy,
      writebackKind: lock?.kind || null,
      anyRunning: Boolean(crawl?.running || tidsRunning || writebackBusy),
    };
  } catch {
    return null;
  }
}

export const runtimeSnapshot = crawlSnapshot;

/** 异常兜底同步落盘：避免崩溃时丢掉 800ms 防抖窗口内的新增进度与分片（P1-25） */
export function emergencyFlush() {
  try {
    return store.flush();
  } catch {
    return { ok: false, reason: 'flush_failed' };
  }
}

export async function shutdown() {
  try {
    if (crawler?.state?.running) crawler.stop();
    if (tidsState?.running) tidsState.stopped = true;
    const isBusy = () => Boolean(crawler?.state?.running || tidsState?.running || accountLock.status()?.busy);
    if (isBusy()) {
      const t0 = Date.now();
      while (isBusy() && Date.now() - t0 < 3000) {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  } catch {}
  try {
    store.flush();
  } catch {}
  try {
    const ch = channelMemo.peek();
    if (ch) await ch.close();
  } catch {}
}

let sigintHandled = false;
/** Ctrl+C 收尾（导出供单测验证 channel 为 null 时也能正常退出，P1-21） */
export async function handleSigint(exitFn = (code) => process.exit(code)) {
  if (sigintHandled) return;
  sigintHandled = true;
  log('正在退出…');
  try {
    await shutdown();
  } finally {
    exitFn(0);
  }
}

process.on('SIGINT', () => {
  handleSigint();
});
