import type {
  ChannelCommandName,
  DiagStep,
  FetchUpOptions,
  NormalizedTarget,
  RawFollowing,
  UpRecord,
  WorkPlanItem,
} from '@bilifan/host-contract';
import { BiliApi } from './bili-api.js';
import { createUpFetcher, type UpFetcher } from './fetch-up.js';
import { runWithTimeout } from './limiter.js';
import { normalizeAvatarUrl } from './portable.js';

/**
 * inpage-runtime.ts — 三端同构的页面内 15 指令调度器
 *
 * 扩展端（WXT bili.content.ts）直接 import 打包；
 * 桌面/Android 端（Tauri）由 vite.inpage.config.ts 构建为单文件 IIFE 注入同源 WebView。
 */

function mapRawFollowing(u: Record<string, unknown>): RawFollowing {
  return {
    mid: Number(u.mid),
    uname: String(u.uname ?? ''),
    face: normalizeAvatarUrl(u.face),
    sign: String(u.sign ?? ''),
    mtime: Number(u.mtime) || 0,
    tag: (u.tag as number | number[] | null) ?? null,
    special: Number(u.special) === 1 ? 1 : 0,
  };
}

export const INPAGE_NONCE_PLACEHOLDER = '__BF_NONCE__';
export const NONCE_MISMATCH_CODE = -401;

function randomNonceHex(byteLen = 16): string {
  const bytes = new Uint8Array(byteLen);
  if (globalThis.crypto?.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < byteLen; i++) bytes[i] = Math.floor(Math.random() * 256);
  }
  let hex = '';
  for (const b of bytes) hex += b.toString(16).padStart(2, '0');
  return hex;
}

/**
 * 准备待注入的同源页面脚本（V2-3）：
 * 校验占位符存在 → 生成随机一次性 nonce → 全量替换 → fail-fast 断言无残留占位符。
 */
export function prepareInpageBundle(rawBundle: string, customNonce?: string): { code: string; nonce: string } {
  if (typeof rawBundle !== 'string' || !rawBundle.includes(INPAGE_NONCE_PLACEHOLDER)) {
    throw new Error(`注入脚本缺少凭据占位符 ${INPAGE_NONCE_PLACEHOLDER}`);
  }
  const nonce = customNonce ?? randomNonceHex(16);
  if (typeof nonce !== 'string' || nonce.trim().length < 8 || nonce.includes(INPAGE_NONCE_PLACEHOLDER)) {
    throw new Error('非法调用凭据：长度至少 8 位且不能包含占位符');
  }
  const code = rawBundle.replaceAll(INPAGE_NONCE_PLACEHOLDER, nonce);
  if (code.includes(INPAGE_NONCE_PLACEHOLDER)) {
    throw new Error('注入脚本替换后仍残留未替换的凭据占位符');
  }
  return { code, nonce };
}

export function readCookieFromString(cookieStr: string, name: string): string {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = String(cookieStr || '').match(new RegExp(`(^|;\\s*)${escaped}=([^;]*)`));
  if (!m) return '';
  const raw = m[2] ?? '';
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

export interface InpageDispatcherOptions {
  getCookie?: (name: string) => string;
  getHref?: () => string;
  fetchImpl?: typeof fetch;
  log?: (...args: unknown[]) => void;
  defaultInterval?: number;
  defaultConcurrency?: number;
}

export interface InpageResponse<T = unknown> {
  ok: boolean;
  data?: T;
  error?: { code?: number; message: string };
}

export function createInpageDispatcher({
  getCookie = (name) =>
    typeof document !== 'undefined' ? readCookieFromString(document.cookie, name) : '',
  getHref = () => (typeof location !== 'undefined' ? location.href : ''),
  fetchImpl,
  log = (...a) => console.debug('[bilifan]', ...a),
  defaultInterval = 260,
  defaultConcurrency = 2,
}: InpageDispatcherOptions = {}) {
  let api: BiliApi | null = null;
  let fetchUp: UpFetcher | null = null;
  let meCache: { isLogin: boolean; mid: number; uname: string; face: string } | null = null;
  let meAt = 0;

  function getApi(): BiliApi {
    if (!api) {
      api = new BiliApi({ getCookie, fetchImpl, log });
      api.configureLimiters({ interval: defaultInterval, concurrency: defaultConcurrency });
      fetchUp = createUpFetcher(api);
    }
    return api;
  }

  async function currentMe(fresh = false) {
    if (!fresh && meCache && Date.now() - meAt < 5 * 60e3) return meCache;
    const a = getApi();
    meCache = await a.self();
    meAt = Date.now();
    return meCache;
  }

  const commands: Record<ChannelCommandName, (args: Record<string, unknown>) => Promise<unknown> | unknown> = {
    ping: () => ({ ok: true, href: getHref(), injected: true }),

    whoami: () => {
      const mid = Number(getCookie('DedeUserID')) || 0;
      return { mid, loggedIn: mid > 0 };
    },

    config: ({ interval, concurrency }) => {
      const a = getApi();
      a.configureLimiters({
        interval: Number(interval) || defaultInterval,
        concurrency: Math.min(6, Math.max(1, Number(concurrency) || defaultConcurrency)),
      });
      return { interval: a.limiter.interval, concurrency: a.limiter.concurrency };
    },

    self: async () => {
      const a = getApi();
      const me = await currentMe(true);
      return { ...me, face: normalizeAvatarUrl(me.face), csrf: !!a.csrf, hasBuvid: !!getCookie('buvid3') };
    },

    followings: async ({ pn = 1, ps = 50, order = 'desc', orderType = 'attention' } = {}) => {
      const a = getApi();
      const me = await currentMe(false);
      if (!me.isLogin) throw Object.assign(new Error('未登录 B 站，请先登录再重试'), { code: -101 });
      let data: { total?: number; list?: Array<Record<string, unknown>> };
      try {
        data = await a.get(
          '/x/relation/followings',
          {
            vmid: me.mid,
            pn: Number(pn) || 1,
            ps: Number(ps) || 50,
            order: String(order ?? 'desc'),
            order_type: String(orderType ?? 'attention'),
          },
          { wbi: true, timeout: 12000 }
        );
      } catch (e) {
        if ((e as { code?: number })?.code === -101) meCache = null;
        throw e;
      }
      return {
        me: { ...me, face: normalizeAvatarUrl(me.face) },
        total: Number(data?.total) || 0,
        list: (data?.list ?? []).map(mapRawFollowing),
      };
    },

    upVideos: (args) => {
      getApi();
      return fetchUp!(Number(args.mid), args as FetchUpOptions);
    },

    upTids: async ({ mid }) => {
      const a = getApi();
      const info = await a.spaceVideosInfo(Number(mid), 'pubdate', { ps: 1 });
      return { tids: info.tids ?? [], count: info.count ?? null };
    },

    upFans: async ({ mid }) => {
      const a = getApi();
      const res = await runWithTimeout(a.lightLimiter, (signal) => a.relationStat(Number(mid), { signal }), 10000);
      return { mid: Number(mid), fans: res.fans };
    },

    relationTagMembers: async ({ tagid, pn = 1, ps = 50 }) => {
      const a = getApi();
      const rows = await a.relationTagMembers(Number(tagid), {
        pn: Number(pn) || 1,
        ps: Number(ps) || 50,
      });
      return { list: rows.map(mapRawFollowing) };
    },

    followingsSearch: async ({ name, pn = 1, ps = 50 }) => {
      const a = getApi();
      const me = await currentMe(false);
      if (!me.isLogin) throw Object.assign(new Error('未登录 B 站，请先登录再重试'), { code: -101 });
      const q = String(name ?? '').trim();
      if (!q) return { total: 0, list: [] };
      try {
        const data = await a.followingsSearch(me.mid, q, {
          pn: Number(pn) || 1,
          ps: Number(ps) || 50,
        });
        return { total: data.total, list: data.list.map(mapRawFollowing) };
      } catch (e) {
        if ((e as { code?: number })?.code === -101) meCache = null;
        throw e;
      }
    },

    fillUp: ({ up, plan, target }) => {
      getApi();
      return fetchUp!.fill(up as UpRecord, plan as WorkPlanItem, target as NormalizedTarget);
    },

    groups: async () => {
      const a = getApi();
      return a.relationTags();
    },

    createGroup: async ({ name }) => {
      const a = getApi();
      const tagid = await a.createGroup(String(name ?? ''));
      return { name: String(name ?? ''), tagid };
    },

    setGroup: async ({ fids, tagid }) => {
      const a = getApi();
      const list = Array.isArray(fids) ? (fids as number[]) : [];
      const targetTag = Array.isArray(tagid)
        ? tagid.map((x) => Number(x)).filter((n) => Number.isFinite(n)).join(',')
        : typeof tagid === 'string'
          ? tagid.trim()
          : Number(tagid);
      await a.setUsersGroup(list, targetTag);
      return { count: list.length, tagid: Array.isArray(tagid) ? targetTag : (tagid as number | string) };
    },

    followUser: async ({ fid }) => {
      const a = getApi();
      return a.followUser(Number(fid));
    },

    diag: async () => {
      const steps: DiagStep[] = [];
      const a = getApi();
      const t0 = Date.now();
      const rec = (name: string, ok: boolean, detail: string) =>
        steps.push({ name, ok, detail, ms: Date.now() - t0 });

      try {
        const me = await a.self();
        rec('登录态', me.isLogin, me.isLogin ? `${me.uname}（${me.mid}）` : '未登录');
        if (!me.isLogin) return { steps, me };

        try {
          const keys = await a.wbiKeys(true);
          rec('WBI 密钥', !!keys.imgKey, `${keys.imgKey.slice(0, 12)}…`);
        } catch (e) {
          rec('WBI 密钥', false, (e as Error).message);
        }

        let probeMid = 0;
        let probeFallback = '';
        try {
          const data = await a.get<{ total?: number; list?: Array<{ mid?: number }> }>(
            '/x/relation/followings',
            { vmid: me.mid, pn: 1, ps: 5, order: 'desc', order_type: 'attention' },
            { wbi: true, timeout: 12000 }
          );
          probeMid = Number(data?.list?.[0]?.mid) || 0;
          rec('关注列表接口', true, `共 ${data?.total ?? 0} 个关注`);
          if (!probeMid) probeFallback = '关注列表为空，回退至本人空间';
        } catch (e) {
          const err = e as { code?: number; message?: string };
          rec('关注列表接口', false, `${err.code ?? ''} ${err.message ?? String(e)}`.trim());
          probeFallback = `关注列表取样失败（${err.code ?? err.message}），回退至本人空间`;
        }
        if (!probeMid) probeMid = me.mid;

        let probeBvid = '';
        try {
          const list = await a.spaceVideos(probeMid, 'pubdate', { ps: 3 });
          probeBvid = list[0]?.bvid ?? '';
          const note = probeFallback ? `（${probeFallback}）` : '';
          rec('UP 投稿列表', list.length > 0 || !!probeFallback, `MID ${probeMid} 取到 ${list.length} 个${note}`);
        } catch (e) {
          const err = e as { code?: number; message?: string };
          rec('UP 投稿列表', false, `${err.code ?? ''} ${err.message ?? String(e)}`.trim());
        }

        if (probeBvid) {
          try {
            const tags = await a.videoTags(probeBvid);
            rec('视频标签接口', true, tags.slice(0, 3).join('、') || '（无标签）');
          } catch (e) {
            const err = e as { code?: number; message?: string };
            rec('视频标签接口', false, `${err.code ?? ''} ${err.message ?? String(e)}`.trim());
          }
        }

        try {
          const groups = await a.relationTags();
          rec('关注分组读取', true, `现有 ${groups.length} 个`);
        } catch (e) {
          const err = e as { code?: number; message?: string };
          rec('关注分组读取', false, `${err.code ?? ''} ${err.message ?? String(e)}`.trim());
        }

        rec('CSRF 令牌', !!a.csrf, a.csrf ? '已获取' : '缺失，写回会失败');
        return { steps, me };
      } catch (e) {
        rec('初始化', false, (e as Error).message);
        return { steps, me: null };
      }
    },
  };

  async function dispatch(cmd: unknown, args: Record<string, unknown> = {}): Promise<InpageResponse> {
    try {
      // 用 Object.hasOwn 防止 constructor / toString 等原型属性绕过未知指令拦截
      const fn =
        typeof cmd === 'string' && Object.hasOwn(commands, cmd)
          ? commands[cmd as ChannelCommandName]
          : null;
      if (!fn) {
        throw Object.assign(new Error(`未知指令 ${String(cmd)}`), { code: -404 });
      }
      return { ok: true, data: await fn(args || {}) };
    } catch (e) {
      const err = e as { code?: number; message?: string } | undefined;
      return { ok: false, error: { code: err?.code ?? -1, message: err?.message ?? String(e) } };
    }
  }

  return { dispatch, commands };
}
