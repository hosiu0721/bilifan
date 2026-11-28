/**
 * server-helpers.js — 本地服务纯辅助逻辑（参数校验、缓存判定、请求体读取、通道单例）
 *
 * 独立拆出以控制单文件体积，并方便单测直接验证边界条件。
 */

import { resolve, relative, isAbsolute } from 'node:path';

/**
 * 静态文件安全路径解析（P2-15）：用 path.relative 校验边界，防目录穿越与兄弟前缀绕过。
 * 越界时返回 null。
 */
export function resolveSafePath(baseDir, relPath) {
  const base = resolve(baseDir);
  const target = resolve(base, String(relPath ?? '').replace(/^[/\\]+/, ''));
  const rel = relative(base, target);
  if (!rel || rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || isAbsolute(rel)) {
    return null;
  }
  return target;
}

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

/** 剥离不可跨进程序列化的 AbortSignal，避免 ch.call 传入空对象 {}（阶段 36） */
export function stripFetchSignal(opts) {
  if (!opts || typeof opts !== 'object') return {};
  const { signal: _signal, ...rest } = opts;
  return rest;
}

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

export const MAX_BODY_BYTES = 4 * 1024 * 1024; // 4 MiB（按字节计，防多字节 UTF-8 低估，P1-26）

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

export function parseIntInRange(v, name, min, max, fallback) {
  if (isBlank(v)) return fallback;
  if (typeof v === 'boolean') throw new Error(`参数 ${name} 非法：${v}`);
  const n = Number(v);
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`参数 ${name} 超出范围（允许 ${min}~${max}，收到 ${v}）`);
  }
  return n;
}

export function parseNumInRange(v, name, min, max, fallback, { allowMinusOne = false } = {}) {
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
