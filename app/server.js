/**
 * server.js — 本地服务：静态 UI + JSON API
 *
 * 所有长任务（抓取、写回）都在这个进程里跑，UI 只负责下发指令和展示状态。
 * 这样关掉浏览器页面也不影响任务，进程活着任务就活着。
 */

import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { join, extname, normalize } from 'node:path';

import { createAccountLock } from './account-lock.js';

import { Store } from './store.js';
import { createCrawler } from './crawler.js';
import { createChannel } from './channel.js';
import { pathToFileURL } from 'node:url';
import { SRC_DIR, APP_DIR } from './paths.js';

// 共享模块用动态导入：打包后 src/ 在 asar 内，静态相对路径会解析错
const loadSrc = (f) => import(pathToFileURL(join(SRC_DIR, f)).href);

const { collectFollowings } = await loadSrc('paginate.js');
const { parseCategories, classifyAll, groupResults } = await loadSrc('classify.js');
const { PRESETS } = await loadSrc('dict.js');
const { extractCandidates, categoriesFromSelection } = await loadSrc('tagpool.js');
const { buildWritePlan, finalize, chunk, MAX_GROUPS, MAX_NAME_LEN } = await loadSrc('plan.js');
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

/**
 * 单例通道创建器（P1-19 / N-25）：并发调用共享同一个 in-flight Promise，避免同时创建多个通道与隐藏窗口；
 * 创建失败时清掉 pending，允许后续调用重试；reset()/use() 通过代数 token 丢弃过期 pending 的回写。
 */
export function createChannelMemo(factory, { onReset } = {}) {
  let make = factory;
  let inst = null;
  let pending = null;
  let gen = 0;
  return {
    get() {
      if (inst) return Promise.resolve(inst);
      if (!pending) {
        const myGen = gen;
        pending = Promise.resolve()
          .then(() => make())
          .then(
            (ch) => {
              if (myGen === gen) {
                inst = ch;
                pending = null;
              }
              return ch;
            },
            (e) => {
              if (myGen === gen) pending = null;
              throw e;
            }
          );
      }
      return pending;
    },
    peek() {
      return inst;
    },
    use(nextFactory) {
      gen += 1;
      make = nextFactory;
      inst = null;
      pending = null;
      onReset?.();
    },
    reset() {
      gen += 1;
      inst = null;
      pending = null;
      onReset?.();
    },
  };
}

let channelState = { loaded: false, loggedIn: false, error: '' };
let launchInFlight = null;

export const channelMemo = createChannelMemo(() => createChannel({ dataDir: DATA_DIR }), {
  onReset: () => {
    channelState = { loaded: false, loggedIn: false, error: '' };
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
    return ch.call('upVideos', { mid, ...opts }, { retry: 0 });
  },
  fillUp: async (up, plan, target) => {
    const ch = await getChannel();
    return ch.call('fillUp', { up, plan, target }, { retry: 0 });
  },
  planAll,
  normalizeTarget,
  log: (m) => console.log('[crawl]', m),
});

let APP_VERSION = '';
try {
  APP_VERSION = JSON.parse(readFileSync(join(APP_DIR, 'package.json'), 'utf8')).version;
} catch {}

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

/**
 * 判断关注列表缓存是否可用（导出供单测直接验证，P1-3 空 ups 边界 / N-23 NaN 边界）。
 * 除了 total > 0，还必须 ts 是有限数字、在 TTL 内、且能从 ups 重建出非空列表。
 */
export function resolveFollowingsCache(cached, rebuilt, { force = false, ttlHours = 24, now = Date.now() } = {}) {
  if (force || !cached) return null;
  if (typeof cached.ts !== 'number' || !Number.isFinite(cached.ts)) return null;
  if (!(now - cached.ts < ttlHours * 3600e3)) return null;
  if (!(cached.total > 0)) return null;
  const list = rebuilt?.list ?? [];
  if (!list.length) return null;
  return { list, total: cached.total, pages: cached.pages ?? 0, cached: true };
}

async function syncFollowings({ force = false, ttlHours = 24, ensure = true } = {}) {
  const cached = store.getFollowings();
  // list 已经被 v4 剥掉了（只留 total），判 list?.length 永远不会命中，
  // 每次启动都白拉 31 页关注（约 13s，还多一次被风控的机会）。
  // 有 total 且能从 ups 重建出非空列表才算命中缓存（P1-3）。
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

/** 写回与撤销互斥：两者都改账号，交错执行会把同一个 UP 移错组（N-9） */
const accountLock = createAccountLock();
/** crawl/start 异步启动阶段的同步占位锁，防止 ensureChannel 期间并发重入 */
let crawlStarting = false;
/** 补分区任务的状态（后台跑，UI 轮询） */
const tidsState = { running: false, total: 0, done: 0, ok: 0, fail: 0, error: '', stopped: false, startedAt: 0 };

/** 只反映"会影响分类"的数据：UP 数、视频数、抓取时间。
 *  不能用 store.version —— 改一个手动归属也会让它变，等于缓存永远失效。
 *  视频数读摘要字段：视频本体已外置，为算指纹去读 13k 个分片不值得。 */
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
    // 算法给出的分类集合（主 + 副）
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
      // 没有手动归属：用算法结果（多分类时包含副分类）
      return { ...r, categories: r.algoCategories ?? [], primary: r.algoCategories?.[0] ?? r.primary, manual: false };
    }
    return { ...r, categories: [...forced], primary: forced[0], manual: true };
  });
  return { categories: cats, results, groups: groupResults(results, { goneMode }) };
}

/* ---------------- HTTP ---------------- */

function send(res, code, body, type = 'application/json; charset=utf-8') {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

const MAX_BODY_BYTES = 4 * 1024 * 1024; // 4 MiB（按字节计，防多字节 UTF-8 低估，P1-26）

/**
 * 读取 JSON 请求体（导出供单测，P1-26）：
 *   1. 按 Content-Length 预检超限即拒绝并 destroy 连接；
 *   2. 按 Buffer 字节数累计，超限立刻 req.destroy()，不再继续拼接内存。
 */
export function readBody(req, maxBytes = MAX_BODY_BYTES, { destroyOnLimit = true } = {}) {
  return new Promise((resolve, reject) => {
    const rejectLimit = () => {
      req.pause?.();
      if (destroyOnLimit) req.destroy?.();
      return Object.assign(new Error('请求体过大'), { status: 413, code: 413 });
    };

    const clHeader = req.headers?.['content-length'];
    if (clHeader !== undefined) {
      const cl = Number(clHeader);
      if (Number.isFinite(cl) && cl > maxBytes) {
        return reject(rejectLimit());
      }
    }

    const chunks = [];
    let bytes = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on('data', (chunk) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      bytes += buf.length;
      if (bytes > maxBytes) {
        fail(rejectLimit());
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (!bytes) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')));
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', (err) => fail(err));
  });
}

/* ---------------- 入参校验（P1-14） ---------------- */

const VALID_MODES = new Set(['lite', 'standard', 'full']);
const VALID_SCOPES = new Set(['auto', 'all', 'new', 'retry', 'fill']);

export function parsePositiveInt(v, name) {
  if (typeof v === 'boolean' || v === null || v === undefined || String(v).trim() === '') {
    throw new Error(`参数 ${name} 必须为正整数`);
  }
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`参数 ${name} 非法：${v}`);
  }
  return n;
}

export function parseNonNegativeInt(v, name) {
  if (typeof v === 'boolean' || v === null || v === undefined || String(v).trim() === '') {
    throw new Error(`参数 ${name} 必须为非负整数`);
  }
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error(`参数 ${name} 非法：${v}`);
  }
  return n;
}

const isBlank = (v) => v === undefined || v === null || (typeof v === 'string' && v.trim() === '');

function parseIntInRange(v, name, min, max, fallback) {
  if (isBlank(v)) return fallback;
  if (typeof v === 'boolean') throw new Error(`参数 ${name} 非法：${v}`);
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`参数 ${name} 超出范围（允许 ${min}~${max}，收到 ${v}）`);
  }
  return n;
}

function parseNumInRange(v, name, min, max, fallback, { allowMinusOne = false } = {}) {
  if (isBlank(v)) return fallback;
  if (typeof v === 'boolean') throw new Error(`参数 ${name} 非法：${v}`);
  const n = Number(v);
  if (!Number.isFinite(n) || !((allowMinusOne && n === -1) || (n >= min && n <= max))) {
    throw new Error(`参数 ${name} 超出范围（允许 ${allowMinusOne ? '-1 或 ' : ''}${min}~${max}，收到 ${v}）`);
  }
  return n;
}

export function validateCrawlParams({
  limit = 0,
  ttlHours = 0,
  mode = 'standard',
  concurrency = 2,
  withTname = false,
  withInfo = false,
  recentN = 5,
  hotN = 5,
  tagLimit,
  gapMs,
  scope = 'auto',
} = {}) {
  if (!VALID_MODES.has(mode)) throw new Error(`参数 mode 非法：${mode}`);
  if (!VALID_SCOPES.has(scope)) throw new Error(`参数 scope 非法：${scope}`);
  const out = {
    limit: parseIntInRange(limit, 'limit', 0, 100000, 0),
    ttlHours: parseNumInRange(ttlHours, 'ttlHours', 0, 8760, 0, { allowMinusOne: true }),
    mode,
    concurrency: parseIntInRange(concurrency, 'concurrency', 1, 10, 2),
    withTname: !!withTname,
    withInfo: !!withInfo,
    recentN: parseIntInRange(recentN, 'recentN', 0, 50, 5),
    hotN: parseIntInRange(hotN, 'hotN', 0, 50, 5),
    tagLimit: isBlank(tagLimit) ? undefined : parseIntInRange(tagLimit, 'tagLimit', 0, 100, undefined),
    gapMs: isBlank(gapMs) ? undefined : parseNumInRange(gapMs, 'gapMs', 0, 60000, undefined),
    scope,
  };
  if (out.recentN + out.hotN <= 0) throw new Error('参数 recentN 与 hotN 不能同时为 0');
  return out;
}

export function validateWritebackRows(rows) {
  if (!Array.isArray(rows) || !rows.length) throw new Error('没有可执行的写回行');
  const seenFids = new Set();
  const normalized = [];
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if (!r || typeof r !== 'object' || Array.isArray(r)) {
      throw new Error(`写回行[${i}] 格式非法`);
    }
    const category = typeof r.category === 'string' ? r.category.trim() : '';
    if (!category) throw new Error(`写回行[${i}] 缺少分类名`);
    const skip = !!r.skip;
    if (skip) {
      normalized.push({ ...r, category, skip: true, fids: [], count: 0 });
      continue;
    }
    // N-24：B 站默认分组的 tagid 为 0，属于合法目标；只拒绝负数（如 -10）与非整数
    const target = r.target === 'new' ? 'new' : String(parseNonNegativeInt(r.target, `rows[${i}].target`));
    if (!Array.isArray(r.fids)) throw new Error(`写回行「${category}」的 fids 必须是数组`);
    const fids = [];
    for (let j = 0; j < r.fids.length; j++) {
      const fid = parsePositiveInt(r.fids[j], `rows[${i}].fids[${j}]`);
      if (seenFids.has(fid)) {
        throw new Error(`写回行包含重复的 UP（mid=${fid}），拒绝执行`);
      }
      seenFids.add(fid);
      fids.push(fid);
    }
    normalized.push({ ...r, category, skip: false, target, fids, count: fids.length });
  }
  return normalized;
}

const routes = {
  'GET /api/status': async () => ({
    account: store.getAccount(),
    stats: store.stats(),
    crawl: crawler.snapshot(),
    channel: channelState,
    categories: store.getCategories(),
    // 常用模板与规则上限均由共享 src/ 下发，避免桌面端与扩展端双份维护
    presets: PRESETS,
    limits: { maxGroups: MAX_GROUPS, maxNameLen: MAX_NAME_LEN, riskCodes: [...RISK_CODES] },
    // 迁移失败的会话里视频列表是空的，UI 要能提示「别写回」（P1-1 残留⑤）
    migrateError: store.migrateError ?? null,
  }),

  'POST /api/channel/start': async () => {
    const me = await ensureChannel();
    return { channel: channelState, me };
  },

  'POST /api/followings/sync': async ({ force = true, ttlHours = 24 } = {}) => {
    const ttl = parseNumInRange(ttlHours, 'ttlHours', 0, 8760, 24);
    const r = await syncFollowings({ force: !!force, ttlHours: ttl });
    return { count: r.list.length, pages: r.pages, cached: !!r.cached, stats: store.stats() };
  },

  'POST /api/crawl/start': async (params = {}) => {
    const p = validateCrawlParams(params);
    if (crawler.state.running || crawlStarting) throw new Error('已有抓取任务在跑');
    crawlStarting = true;
    try {
      await ensureChannel();
      // 关注列表为空时先同步，否则没有可抓的对象
      if (!store.listUps().length) await syncFollowings({ force: false, ttlHours: p.ttlHours === -1 ? 0 : p.ttlHours, ensure: false });
      crawler
        .run({
          maxUps: p.limit,
          ttlHours: p.ttlHours,
          mode: p.mode,
          concurrency: p.concurrency,
          withTname: p.withTname,
          withInfo: p.withInfo,
          recentN: p.recentN,
          hotN: p.hotN,
          tagLimit: p.tagLimit,
          gapMs: p.gapMs,
          scope: p.scope,
        })
        .catch((e) => log('抓取异常', e.message));
      return { crawl: crawler.snapshot() };
    } finally {
      crawlStarting = false;
    }
  },

  /* ---------------- 数据检查（分类之前用，不依赖分类标准） ---------------- */

  'POST /api/data/list': async ({ filter = 'all', q = '', page = 1, pageSize = 50 } = {}) => {
    const all = store.listUps();
    // 一律读摘要字段。改动这里之前先想清楚：读 videos 会把 1522 个分片全加载一遍
    const vc = (u) => u.videoCount ?? (Array.isArray(u.videos) ? u.videos.length : 0);
    const counts = {
      all: all.length,
      withVideos: all.filter((u) => vc(u) > 0).length,
      noVideos: all.filter((u) => u.fetchedAt && !vc(u)).length,
      failed: all.filter((u) => u.status === 'fail').length,
      missing: all.filter((u) => !u.fetchedAt).length,
      special: all.filter((u) => u.special).length,
      noUpload: all.filter((u) => u.emptyKind === 'no-upload').length,
      blocked: all.filter((u) => u.emptyKind === 'blocked').length,
      videosMissing: all.filter((u) => u.videosMissing).length,
    };

    let ups = all;
    if (filter === 'withVideos') ups = all.filter((u) => vc(u) > 0);
    else if (filter === 'noVideos') ups = all.filter((u) => u.fetchedAt && !vc(u));
    else if (filter === 'failed') ups = all.filter((u) => u.status === 'fail');
    else if (filter === 'missing') ups = all.filter((u) => !u.fetchedAt);
    else if (filter === 'special') ups = all.filter((u) => u.special);
    else if (filter === 'noUpload') ups = all.filter((u) => u.emptyKind === 'no-upload');
    else if (filter === 'blocked') ups = all.filter((u) => u.emptyKind === 'blocked');

    const kw = String(q || '').trim().toLowerCase();
    if (kw) {
      ups = ups.filter((u) => String(u.uname ?? '').toLowerCase().includes(kw) || String(u.mid).includes(kw));
    }

    // 默认把没抓到视频的排前面，方便逐个补
    const rank = (u) => (vc(u) ? 1 : 0);
    ups = [...ups].sort((a, b) => rank(a) - rank(b) || String(a.uname).localeCompare(String(b.uname), 'zh'));

    const size = Math.min(200, Math.max(10, Number(pageSize) || 50));
    const pages = Math.max(1, Math.ceil(ups.length / size));
    const p = Math.min(Math.max(1, Number(page) || 1), pages);

    const items = ups.slice((p - 1) * size, p * size).map((u) => ({
      mid: u.mid,
      uname: u.uname,
      face: u.face,
      videoCount: vc(u),
      fetchedAt: u.fetchedAt || 0,
      latestAt: u.latestAt ?? 0,
      status: u.status || '',
      emptyKind: u.emptyKind ?? null,
      errorCode: u.errorCode ?? null,
      fans: u.fans ?? null,
      origTag: u.origTag || 0,
      special: !!u.special,
      fetchedMode: u.fetchedMode || '',
      error: u.error || '',
      videosMissing: !!u.videosMissing,
    }));

    return { total: ups.length, page: p, pages, size, items, counts, filter };
  },

  /** 单个 UP 的抓取明细 */
  'POST /api/data/up': async ({ mid }) => {
    const up = store.getUp(Number(mid));
    if (!up) throw new Error('没有这个 UP 的记录');
    return {
      mid: up.mid,
      uname: up.uname,
      face: up.face,
      fans: up.fans ?? null,
      status: up.status || '',
      emptyKind: up.emptyKind ?? null,
      errorCode: up.errorCode ?? null,
      fetchedAt: up.fetchedAt || 0,
      fetchedMode: up.fetchedMode || '',
      error: up.error || '',
      videosMissing: !!up.videosMissing,
      videos: store.getVideos(up.mid).map((v) => ({
        bvid: v.bvid,
        title: v.title,
        play: v.play || 0,
        pubdate: v.pubdate || 0,
        tname: v.tname || '',
        source: v.source || '',
        tags: v.tags ?? [],
      })),
    };
  },

  /** 单个 UP 重新抓取 */
  'POST /api/data/refetch': async ({ mid, mode = 'standard', tagLimit, withTname = false, recentN = 5, hotN = 5 } = {}) => {
    const id = parsePositiveInt(mid, 'mid');
    const p = validateCrawlParams({ mode, tagLimit, withTname, recentN, hotN });
    await ensureChannel();
    const ch = await getChannel();
    const target = normalizeTarget({ mode: p.mode, recentN: p.recentN, hotN: p.hotN, withTname: p.withTname, tagLimit: p.tagLimit });
    const started = Date.now();
    const r = await ch.call(
      'upVideos',
      { mid: id, mode: target.mode, tagLimit: target.tagLimit, recentN: target.recentN, hotN: target.hotN, withTname: target.withTname },
      { retry: 0 }
    );
    store.saveUpVideos(id, { ...r, mode: target.mode, tagLimit: target.tagLimit, withTname: target.withTname });
    store.flush();
    log(`单个重抓 ${id}：${r.videos?.length ?? 0} 个视频（${Date.now() - started}ms）`);
    return {
      mid: id,
      videoCount: r.videos?.length ?? 0,
      emptyKind: r.emptyKind ?? null,
      errors: r.errors ?? [],
      elapsed: Date.now() - started,
    };
  },

  /* ---------------- 补分区分布（arc/search 的 tlist） ---------------- */

  /**
   * 批量补 UP 的分区分布。
   * 只补还没有的，可以反复点 —— 天然续跑；中断过的下次从头筛一遍就接上了。
   */
  'POST /api/tids/fill': async ({ limit = 0, gapMs = 800 } = {}) => {
    const lim = parseIntInRange(limit, 'limit', 0, 100000, 0);
    const gap = parseNumInRange(gapMs, 'gapMs', 0, 60000, 800);
    // P1-20：检查与置位必须做成同步临界区，不能隔着 await ensureChannel()/getChannel()，
    // 否则两个并发请求都能通过检查并启动两条并行后台循环。
    if (tidsState.running) throw new Error('补分区任务已经在跑');
    tidsState.running = true;
    tidsState.stopped = false;
    tidsState.error = '';

    let ch;
    let todo;
    try {
      await ensureChannel();
      ch = await getChannel();
      // 若在等待 ensureChannel 期间收到了 /api/tids/stop，直接中止，绝不覆盖 stopped 标志（P1-20 残留）
      if (tidsState.stopped) {
        tidsState.running = false;
        return { total: 0, stopped: true };
      }
      todo = store.upsMissingTids({ limit: lim });
      if (!todo.length) {
        tidsState.running = false;
        return { total: 0 };
      }
      Object.assign(tidsState, {
        running: true,
        total: todo.length,
        done: 0,
        ok: 0,
        fail: 0,
        error: '',
        startedAt: Date.now(),
      });
    } catch (e) {
      tidsState.running = false;
      throw e;
    }

    (async () => {
      try {
        let streak = 0;
        for (const up of todo) {
          if (tidsState.stopped) break;
          try {
            const r = await ch.call('upTids', { mid: up.mid }, { retry: 0 });
            if (r?.tids?.length) {
              store.saveUpTids(up.mid, r.tids);
              tidsState.ok += 1;
              streak = 0;
            } else {
              // 接口正常但 tlist 为空：这个号确实没有分区信息，不算请求失败
              tidsState.fail += 1;
              streak += 1;
            }
          } catch (e) {
            tidsState.fail += 1;
            streak += 1;
            tidsState.error = e.message;
            // 风控或连续失败就停，不硬顶 —— 这正是上一轮风控的教训
            if (isRiskCode(e.code) || streak >= 5) {
              tidsState.error = `已停止：${e.message}`;
              break;
            }
          }
          tidsState.done += 1;
          if (tidsState.done % 25 === 0) store.flush();
          if (gap) await new Promise((r) => setTimeout(r, gap));
        }
        store.flush();
        log(`补分区结束：${tidsState.ok}/${tidsState.total} 成功，${tidsState.fail} 失败`);
      } catch (e) {
        tidsState.error = e.message;
        log('补分区异常', e.message);
      } finally {
        tidsState.running = false;
      }
    })();

    log(`开始补分区：${todo.length} 个 UP 待补`);
    return { total: todo.length };
  },

  'POST /api/tids/stop': async () => {
    tidsState.stopped = true;
    return { ok: true };
  },

  'GET /api/tids/status': async () => ({ ...tidsState }),

  'POST /api/crawl/plan': async (params = {}) => {
    const p = validateCrawlParams(params);
    const target = normalizeTarget({
      mode: p.mode,
      recentN: p.recentN,
      hotN: p.hotN,
      withTname: p.withTname,
      withInfo: p.withInfo,
      tagLimit: p.tagLimit,
    });
    const plan = planAll(store.listUps(), target, { ttlHours: p.ttlHours, limit: p.limit, scope: p.scope });
    return {
      target,
      scope: p.scope,
      stats: plan.stats,
      sample: plan.items.slice(0, 5).map((i) => ({ uname: i.up.uname, action: i.plan.action, reason: i.plan.reason })),
    };
  },

  'POST /api/crawl/stop': async () => ({ crawl: crawler.stop() }),

  'GET /api/crawl/status': async () => ({ crawl: crawler.snapshot(), stats: store.stats() }),

  'POST /api/categories': async ({ categories }) => {
    const parsed = Array.isArray(categories) ? categories : parseCategories(categories ?? '');
    store.setCategories(parsed);
    return { categories: parsed };
  },

  /**
   * 清理失效归属：assignments 里指向「已不存在的分类名」的条目。
   * 场景：分类标准删掉了某个名字（或改名），但手动归属还写着旧名字，
   * 结果里就会冒出一个分类标准里根本没有的分组，写回时还会占名额。
   */
  'POST /api/assignments/prune': async ({ dryRun = false } = {}) => {
    const valid = new Set(store.getCategories().map((c) => c.name));
    const assignments = store.getAssignments();
    const affected = {};
    const names = new Set();

    for (const [mid, list] of Object.entries(assignments)) {
      const keep = list.filter((n) => valid.has(n));
      const dropped = list.filter((n) => !valid.has(n));
      if (!dropped.length) continue;
      affected[mid] = keep;
      for (const n of dropped) names.add(n);
    }

    const count = Object.keys(affected).length;
    if (!dryRun && count) {
      for (const [mid, keep] of Object.entries(affected)) store.setAssignments(Number(mid), keep);
      store.flush();
      log(`清理失效归属：${count} 条（${[...names].join('、')}）`);
    }

    return { dryRun, affected: count, names: [...names] };
  },

  /** 把用户 B 站上已有的分组变成分类，并按 UP 当前所在分组直接归属 */
  'POST /api/categories/from-groups': async ({ mode = 'merge' } = {}) => {
    await ensureChannel();
    const ch = await getChannel();
    const groups = (await ch.call('groups')).filter((g) => Number(g.tagid) > 0);
    if (!groups.length) throw new Error('B 站账号还没有任何关注分组');

    const cats = groups.map((g) => ({ name: String(g.name).slice(0, 16), keywords: [String(g.name)] }));
    const existing = store.getCategories();
    let merged;
    if (mode === 'replace') {
      merged = cats;
    } else {
      const seen = new Set(existing.map((c) => c.name));
      merged = [...existing, ...cats.filter((c) => !seen.has(c.name))];
    }
    store.setCategories(merged);

    // 用户已经整理好的分组归属直接落成手动归属，作为起点
    const byTag = new Map(groups.map((g) => [Number(g.tagid), String(g.name).slice(0, 16)]));
    let assigned = 0;
    for (const up of store.listUps()) {
      const name = byTag.get(Number(up.origTag));
      if (name) {
        store.setAssignments(up.mid, [name]);
        assigned += 1;
      }
    }
    return { mode, categories: merged, groups: groups.length, assigned };
  },

  'POST /api/candidates': async ({ minUpCoverage = 2 } = {}) => {
    // 候选提取要看每个视频的 tag/tname，必须全量加载视频内容
    const ups = store.listUpsWithVideos().filter((u) => u.videos.length);
    const r = extractCandidates(ups, { minUpCoverage, maxTags: 30 });
    return r;
  },

  'POST /api/candidates/apply': async ({ groups = [], splits = [], merges = [], keepBase = true }) => {
    // keepBase: 以现有分类为底，候选只补关键词 —— 少动用户的分类结构，
    // 也就少触发"分组数量到顶"的风险（这个上限不是固定值，见 src/plan.js）
    const base = keepBase ? store.getCategories() : [];
    const cats = categoriesFromSelection({ groups, splits, merges, base });
    store.setCategories(cats);
    return { categories: cats, baseKept: keepBase, added: cats.length - base.length };
  },

  'POST /api/classify': async ({ threshold = 0.3, multi = true } = {}) => buildResults({ threshold, multi }),

  'GET /api/results': async ({ threshold = 0.3, multi = true, goneMode = 'group' } = {}) =>
    buildResults({ threshold: Number(threshold), multi: multi !== 'false', goneMode }),

  'POST /api/assignment': async ({ mid, category, categories } = {}) => {
    const id = parsePositiveInt(mid, 'mid');
    const rawList = Array.isArray(categories) ? categories : category == null ? [] : [category];
    if (!rawList.every((c) => typeof c === 'string')) {
      throw new Error('参数 categories 元素必须为字符串');
    }
    store.setAssignments(id, rawList);
    return { ok: true, categories: store.getAssignments()[String(id)] ?? [] };
  },

  'GET /api/groups': async () => {
    await ensureChannel();
    const ch = await getChannel();
    return { groups: await ch.call('groups') };
  },

  'POST /api/writeback/plan': async () => {
    await ensureChannel();
    const ch = await getChannel();
    const groups = await ch.call('groups');
    const built = buildResults({});
    // 分组是有意多分类的（一个 UP 出现在多个组里，方便看），但写回必须一对一：
    // B 站 addUsers 是移动语义，不裁决就会把同一个 UP 依次移进不同 tagid。
    // 这里把主分类传下去，由 buildWritePlan 做唯一归属裁决。
    const primaryOf = new Map(built.results.map((r) => [Number(r.mid), r.primary]));
    const plan = buildWritePlan(built.groups, groups, null, { primaryOf });
    // 特别关注和普通分组可以并存，会被一起写回，这里如实告诉用户有多少
    const specialSet = new Set(store.listUps().filter((u) => u.special).map((u) => Number(u.mid)));
    const allSpecialInRows = new Set();
    const activeSpecial = new Set();
    for (const row of plan.rows) {
      for (const mid of row.fids ?? []) {
        const id = Number(mid);
        if (!specialSet.has(id)) continue;
        allSpecialInRows.add(id);
        if (!row.skip) activeSpecial.add(id);
      }
    }
    // 有可撤销记录时一并告诉前端，抽屉里才会出现「撤销上次写回」
    // 可撤销数用 countUndoable 算：-10（特别关注）和非法项不算，
    // 否则按钮写「撤销 5 个」实际只移回 3 个（N-4）
    const undoable = countUndoable(store.data.writebackLog ?? []);
    return {
      groups,
      plan,
      maxGroups: MAX_GROUPS,
      specialCount: activeSpecial.size,
      specialMids: [...allSpecialInRows],
      undoCount: undoable.undoable,
      undoSpecial: undoable.special,
    };
  },

  'POST /api/writeback/apply': async ({ rows } = {}) => {
    const validRows = validateWritebackRows(rows);
    // 和撤销互斥：两者都调 setGroup，交错执行会把同一个 UP 移错组（N-9）
    accountLock.acquire('writeback');
    try {
      await ensureChannel();
      const ch = await getChannel();
      const groups = await ch.call('groups');
      const plan = finalize(validRows, groups);
      // 分组数上限不再预检拦截：B站并没有公开固定数字（资料里有 10/15/16），
      // 拿它当门槛会把本来能建的分组误判成"会失败"。真超了 tag/create 会报错，
      // runWriteback 会中断并保留撤销记录。
      if (plan.invalidNames.length) throw new Error(`组名超长：${plan.invalidNames.join('、')}`);

      // 执行流程在 src/writeback-flow.js，与插件版共用
      const result = await runWriteback(plan.rows, {
        createGroup: async (name) => {
          const created = await ch.call('createGroup', { name });
          return { tagid: created.tagid };
        },
        setGroup: (fids, tagid) => ch.call('setGroup', { fids, tagid }),
        getOrigTag: (mid) => store.getUp(mid)?.origTag ?? 0,
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        onLog: (msg) => log(`[writeback] ${msg}`),
      });

      // 中断时也要落盘，否则「已完成的部分」无法撤销
      const prevUndo = store.data.writebackLog?.length ?? 0;
      store.data.writebackLog = result.undo.slice(-5000);
      store.touch().flush();

      return {
        ok: result.ok,
        moved: result.moved,
        log: result.lines,
        // 口径统一：-10 和非法项不算，和 runUndo 的实际动作一致
        undoCount: countUndoable(result.undo).undoable,
        // 上一次的撤销记录会被整份覆盖，前端要提示一句（N-5）
        overwroteUndo: prevUndo,
        completedRows: result.completedRows,
        totalRows: result.totalRows,
        error: result.error ?? null,
      };
    } finally {
      accountLock.release();
    }
  },

  /**
   * 撤销上次写回：把 writebackLog 里的 UP 移回原分组。
   * 全部成功才清空日志 —— 中断时保留剩下的，用户可以再点一次。
   */
  'POST /api/writeback/undo': async () => {
    const entries = Array.isArray(store.data.writebackLog) ? store.data.writebackLog : [];
    if (!entries.length) throw new Error('没有可撤销的写回记录');
    accountLock.acquire('undo');
    try {
      await ensureChannel();
      const ch = await getChannel();

      const result = await runUndo(entries, {
        setGroup: (fids, tagid) => ch.call('setGroup', { fids, tagid }),
        sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
        onLog: (msg) => log(`[undo] ${msg}`),
      });

      // 按「处理过的下标」裁剪，比按 fid:tagid 匹配更准：
      // 重复条目和非法条目也必须一起删掉，否则会残留下来 ——
      // 重复条目会让第二次撤销把 UP 移到错误分组（N-6），
      // 非法条目永远裁不掉会让按钮消不下去（N-7）
      // 裁剪前先确认日志还是我们开始处理的那一份：
      // 撤销要跑几十秒，期间用户可能又点了写回，/apply 会把日志整个换掉。
      // 这时拿旧 entries 去 filter 再赋回去会抹掉新记录（N-8）。
      const next = pruneUndoLog(store.data.writebackLog, entries, result.consumed);
      if (next) {
        store.data.writebackLog = next;
        store.touch().flush();
      } else if (result.consumed?.length) {
        log('[undo] 撤销期间日志已被新的写回替换，跳过裁剪');
      }

      // 特别关注清单：只给名字，用户才知道要去手动处理谁
      const specialUps = (result.skipped ?? [])
        .map((s) => store.getUp(s.fid)?.uname ?? String(s.fid))
        .slice(0, 200);

      // left 与 /plan 的 undoCount 同一口径（countUndoable），不能用数组长度，
      // 否则剩下全是非法项时按钮会永远消不掉
      const left = countUndoable(store.data.writebackLog ?? []).undoable;
      return { ...result, specialUps, left };
    } finally {
      accountLock.release();
    }
  },

  /** 导出：直接返回数据包对象，写文件与摘要由调用方决定 */
  'POST /api/export': async () =>
    buildBundle({
      account: store.data.account,
      // 主库不存 followings.list（与 ups 重复），导出时按需从 ups 重建，对外格式不变
      followings: store.followingsForExport(),
      // 对外格式（bilifan/1）要求带完整 videos，所以这里必须加载 —— 迁移前后导出的包要一样
      ups: store.listUpsWithVideos(),
      categories: store.data.categories,
      assignments: store.data.assignments,
      source: 'app',
    }),

  /** 导入：接受文件文本，按 portable.js 的保守策略合并 */
  'POST /api/import': async ({ text, bundle: rawBundle, options } = {}) => {
    let bundle = rawBundle;
    if (!bundle) {
      if (!text) throw new Error('没有收到文件内容');
      try {
        bundle = JSON.parse(text);
      } catch {
        throw new Error('不是合法的 JSON 文件');
      }
    }
    const v = validateBundle(bundle);
    if (!v.ok) throw new Error(v.error);

    const before = store.stats();
    const { data, stats } = mergeBundle(
      {
        // 必须带视频本体：v4 起主库只有摘要，传 store.data.ups 会让
        // mergeBundle 的「本地有没有视频」判断恒为 false，
        // 结果是旧包无条件覆盖新数据、时间裁决完全失效。
        // 导入是低频操作，加载 1459 个分片（约 0.5s）可以接受。
        ups: store.listUpsWithVideos(),
        followings: store.data.followings,
        categories: store.data.categories,
        assignments: store.data.assignments,
      },
      bundle,
      options ?? {}
    );
    store.applyMerge(data);
    return { stats, before, after: store.stats() };
  },

  'POST /api/diag': async () => {
    await ensureChannel();
    const ch = await getChannel();
    return ch.call('diag');
  },

  'POST /api/login': async () => {
    const ch = await getChannel();
    const r = await ch.login();
    channelState = { loaded: true, loggedIn: !!r.loggedIn, error: '' };
    if (r.loggedIn) await ensureChannel();
    return { loggedIn: !!r.loggedIn, mid: r.mid ?? 0 };
  },
};

/** 供 IPC 复用的统一入口：按路径找路由，不关心 HTTP 方法 */
export async function handleApi(rawPath, body = {}) {
  // IPC 传过来的是整串（含 ?a=b），必须自己拆；
  // 之前没拆，'/api/results?threshold=0.3' 匹配不到任何路由，界面表现为"分类没反应"。
  const [path, qs] = String(rawPath).split('?');
  const query = qs ? Object.fromEntries(new URLSearchParams(qs)) : {};
  const key = Object.keys(routes).find((k) => k.endsWith(' ' + path));
  if (!key) throw Object.assign(new Error(`未知接口 ${path}`), { code: -404 });
  return routes[key]({ ...query, ...(body ?? {}) });
}

async function serveStatic(res, urlPath, injectToken = '') {
  // normalize 在 Windows 上会把 / 换成 \，前缀匹配前必须换回来
  const rel = normalize(urlPath.replace(/^\/+/, '')).replace(/\\/g, '/');
  const bases = [
    { prefix: '', dir: join(APP_DIR, 'ui') },
    { prefix: 'src/', dir: SRC_DIR },
    
  ];
  for (const b of bases) {
    if (rel.startsWith(b.prefix) || b.prefix === '') {
      const file = join(b.dir, b.prefix ? rel.slice(b.prefix.length) : rel);
      if (!file.startsWith(b.dir)) continue; // 防目录穿越
      if (existsSync(file)) {
        // 只有入口页需要注入令牌：同源脚本能读到，跨站脚本读不到（无 CORS 头）
        if (injectToken && file.endsWith('app.html')) {
          // 令牌必须按 HTML 属性转义：含引号时直接拼会生成 content="a"b"，
          // 浏览器只取到 a，前端带错令牌 → 整页 401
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

/**
 * 只接受本机同源请求。
 *
 * HTTP 模式（`node app/server.js`）默认监听 127.0.0.1:7799。「只绑本机」挡不住浏览器：
 * 用户访问的任何网页都能用 fetch/form 往本机端口发请求，DNS rebinding 还能绕过同源策略。
 *
 * 三层：
 *   1. Host 必须是本机（挡 rebinding）
 *   2. Origin 的 hostname + 端口 + 协议都要对上（挡跨站 fetch，也挡本机其它端口的网页）
 *   3. Sec-Fetch-Site 必须是同源 —— 跨站的 `<img>` / `<form method=GET>` 不带 Origin，
 *      但会带这个头；不挡的话攻击者能静默触发 GET 路由的副作用
 *      （`/api/groups` 会拉起通道页、`/api/results` 会全量加载并分类）
 *
 * 边界：这挡的是「网页」，挡不住本机上的其他进程 —— 那需要 token，见 API_TOKEN。
 */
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
    // 只比 hostname 太宽：http://localhost:3000（本机别的端口）、
    // http://evil.com@localhost（userinfo 伪装）都会被放进来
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

/**
 * 可选令牌：设置 BF_TOKEN 后，所有 /api 请求必须带 `X-BF-Token` 或 `?token=`。
 * 入口页会把这个值注入到 `<meta name="bf-token">`，同源前端能读到。
 *
 * 诚实说明：本机进程仍可 GET 首页把 token 抠出来 —— 它挡的是「不知道该端口存在、
 * 或只会盲扫的脚本」，不是真正的鉴权。要挡本机进程得走命名管道或系统级凭据。
 */
function checkToken(req, url) {
  if (!API_TOKEN) return null;
  const got = req.headers['x-bf-token'] || url.searchParams.get('token') || '';
  if (got !== API_TOKEN) return '缺少或错误的访问令牌';
  return null;
}

/** POST 必须是 application/json：挡掉 <form> / text/plain 这类「简单请求」 */
function checkContentType(req) {
  if (req.method !== 'POST') return null;
  const ct = String(req.headers['content-type'] || '').toLowerCase();
  if (!ct.startsWith('application/json')) {
    return `POST 必须使用 application/json（收到 ${ct || '空'}）`;
  }
  return null;
}

/**
 * 从 routes 推导全部 POST 路由并强制检查不存在同路径 GET + POST 重叠（P0-10 残留⑩ / N-21）。
 * 不能用 `!(GET p in routes)` 过滤：否则一旦将来误加 `'GET /api/writeback/apply'`，
 * 该路径会被自动移出保护集合，护栏在唯一需要生效的时刻自我解除。
 */
export function buildPostOnlyPaths(routeMap) {
  const postPaths = new Set();
  const overlaps = [];
  for (const key of Object.keys(routeMap)) {
    if (!key.startsWith('POST ')) continue;
    const p = key.slice(5);
    postPaths.add(p);
    if (`GET ${p}` in routeMap) overlaps.push(p);
  }
  if (overlaps.length) {
    throw new Error(`路由配置冲突：禁止同路径同时注册 GET 与 POST（${overlaps.join(', ')}）`);
  }
  return postPaths;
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

  // 静态兜底也要传令牌：app.html 是目录里的公开文件，直接访问 /app.html
  // 时如果不注入，页面 meta 会留着占位符、所有接口 401（阶段 16 残留⑦）
  return serveStatic(res, path, API_TOKEN);
});

export const ready = new Promise((resolve, reject) => {
  // Electron 用 IPC，不需要监听端口；BF_NO_LISTEN=1 时直接放行
  if (process.env.BF_NO_LISTEN === '1') {
    log('IPC 模式：不监听端口');
    return resolve(0);
  }

  // 端口占用时 listen 触发 'error'：没有监听器就是未捕获异常，
  // 而且 ready 永远不会 resolve —— 主进程 await 它就会永久挂起、窗口都建不出来。
  let settled = false;
  server.on('error', (e) => {
    if (settled) {
      // 运行期错误：记日志，别让进程无声崩掉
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

/** 抓取进度快照：主进程关窗时用它判断要不要提醒「会中断」 */
export function crawlSnapshot() {
  try {
    return crawler.snapshot();
  } catch {
    return null;
  }
}

/** 异常兜底同步落盘：避免崩溃时丢掉 800ms 防抖窗口内的新增进度与分片（P1-25） */
export function emergencyFlush() {
  try {
    return store.flush();
  } catch {
    return { ok: false, reason: 'flush_failed' };
  }
}

export async function shutdown() {
  // 先停抓取。crawler.stop() 只是置协作标志，在途的那个 UP 要等它自己结束，
  // 所以这里给 3 秒窗口 —— 超时也继续往下走，不能让关窗卡住。
  try {
    if (crawler?.state?.running) {
      crawler.stop();
      const t0 = Date.now();
      while (crawler.state.running && Date.now() - t0 < 3000) {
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
