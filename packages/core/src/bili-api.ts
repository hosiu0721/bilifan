import type { BiliRelationTag, TidStat, VideoItem } from '@bilifan/host-contract';
import { md5, MIXIN_KEY_ENC_TAB, getMixinKey, encWbi, signQuery, toQuery } from './wbi.js';
import { BiliError, sleep, Limiter } from './limiter.js';
import { resolveVideoTname } from './tid-map.js';

export { md5, MIXIN_KEY_ENC_TAB, getMixinKey, encWbi, signQuery, toQuery, BiliError, sleep, Limiter };

const API_HOST = 'https://api.bilibili.com';

export const ARC_EXTRA: Readonly<Record<string, string | number>> = {
  platform: 'web',
  web_location: 1550101,
  order_avoided: 'true',
  dm_img_list: '[]',
  dm_img_str: 'V2ViR0wgMS4wIChPcGVuR0wgRVMgMi4wIENocm9taXVtKQ',
  dm_img_inter: '{"ds":[],"wh":[0,0,0],"of":[0,0,0]}',
  dm_cover_img_str: 'QU5HTEUgKEludGVsLCBJbnRlbChSKCBIRCBHcmFwaGljcyBEaXJlY3QzRDExIHZzXzVfMCBwc181XzAsIEQzRDExKQ',
};

/** 归一化 arc/search 的 data.list.tlist（按投稿数降序，最多留 12 个） */
export function normalizeTlist(tlist: unknown): TidStat[] {
  if (!tlist || typeof tlist !== 'object') return [];
  return Object.values(tlist as Record<string, { tid?: unknown; name?: unknown; count?: unknown }>)
    .map((x) => ({
      tid: Number(x?.tid) || 0,
      name: String(x?.name ?? '').trim(),
      count: Number(x?.count) || 0,
    }))
    .filter((x) => x.name.length > 0 && x.count > 0)
    .sort((a, b) => b.count - a.count)
    .slice(0, 12);
}

export interface BiliApiOptions {
  fetchImpl?: typeof fetch;
  getCookie?: (name: string) => string;
  log?: (...args: unknown[]) => void;
  defaultTimeout?: number;
  jitterRatio?: number;
}

export interface WbiKeys {
  imgKey: string;
  subKey: string;
}

export interface SpaceVideosInfo {
  list: VideoItem[];
  count: number | null;
  tids: TidStat[];
}

export class BiliApi {
  readonly fans = new Map<string, number>();
  readonly fetch: typeof fetch;
  readonly getCookie: (name: string) => string;
  readonly log: (...args: unknown[]) => void;
  readonly defaultTimeout: number;
  readonly limiter: Limiter;
  readonly lightLimiter: Limiter;

  private _wbi: WbiKeys | null = null;
  private _wbiAt = 0;
  private _wbiPending: Promise<WbiKeys> | null = null;

  constructor({ fetchImpl, getCookie, log, defaultTimeout, jitterRatio = 0.3 }: BiliApiOptions = {}) {
    this.fetch = fetchImpl || ((...a) => globalThis.fetch(...a));
    this.getCookie = getCookie || (() => '');
    this.log = log || (() => {});
    this.defaultTimeout = defaultTimeout ?? 15000;
    this.limiter = new Limiter({ interval: 300, concurrency: 1, jitterRatio });
    this.lightLimiter = new Limiter({ interval: 165, concurrency: 3, jitterRatio });
  }

  /** 双队列分流联动配置：WBI 重接口保并发 ≤ 2，免 WBI 轻接口高并发低间隔 */
  configureLimiters({ interval, concurrency }: { interval?: number; concurrency?: number } = {}): void {
    const baseInterval = Math.max(0, Number(interval) || 300);
    const reqConc = Math.max(1, Number(concurrency) || 1);
    const wbiConc = reqConc >= 3 ? 2 : 1;
    const lightConc = reqConc >= 3 ? 4 : reqConc === 2 ? 3 : 2;
    const lightInterval = Math.max(90, Math.round(baseInterval * 0.55));
    this.limiter.setOptions({ interval: baseInterval, concurrency: wbiConc });
    this.lightLimiter.setOptions({ interval: lightInterval, concurrency: lightConc });
  }

  get csrf(): string {
    return this.getCookie('bili_jct') || '';
  }

  async _raw(
    path: string,
    {
      method = 'GET',
      body,
      timeout,
      signal,
    }: {
      method?: string;
      body?: string | Record<string, string | number | boolean | null | undefined>;
      timeout?: number;
      signal?: AbortSignal;
    } = {}
  ): Promise<Record<string, unknown> & { code?: number; message?: string; data?: unknown; __status: number }> {
    const ms = timeout ?? this.defaultTimeout;
    if (signal?.aborted) {
      throw new BiliError(-995, '请求已中止', path);
    }
    const headers: Record<string, string> = { Accept: 'application/json, text/plain, */*' };
    const url = path.startsWith('http') ? path : API_HOST + path;
    const controller = new AbortController();
    const onExtAbort = () => controller.abort();
    if (signal) signal.addEventListener('abort', onExtAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), ms);

    const init: RequestInit = { method, credentials: 'include', headers, signal: controller.signal };
    if (body) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      init.body = typeof body === 'string' ? body : toQuery(body);
    }

    let res: Response;
    let text: string;
    try {
      res = await this.fetch(url, init);
      text = await res.text();
    } catch (e) {
      const err = e as Error | undefined;
      if (err?.name === 'AbortError' || controller.signal.aborted) {
        throw new BiliError(-995, `请求超时（${ms}ms）已中止连接`, path);
      }
      throw new BiliError(-998, `网络错误：${err?.message ?? String(e)}`, path);
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onExtAbort);
    }

    let json: Record<string, unknown>;
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new BiliError(-999, `返回非 JSON（HTTP ${res.status}），可能被风控拦截`, path);
    }
    return Object.assign(json, { __status: res.status }) as Record<string, unknown> & {
      code?: number;
      message?: string;
      data?: unknown;
      __status: number;
    };
  }

  async get<T = unknown>(
    path: string,
    params: Record<string, string | number | boolean | null | undefined> = {},
    {
      wbi = false,
      retry = 2,
      timeout,
      signal,
    }: { wbi?: boolean; retry?: number; timeout?: number; signal?: AbortSignal } = {}
  ): Promise<T> {
    let forceWbi = false;
    const targetLimiter = wbi ? this.limiter : this.lightLimiter;
    for (let attempt = 0; attempt <= retry; attempt++) {
      let url: string;
      if (wbi) {
        const key = await this.wbiKeys(forceWbi);
        forceWbi = false;
        url = `${API_HOST}${path}?${signQuery(params, key.imgKey, key.subKey)}`;
      } else {
        url = `${API_HOST}${path}?${toQuery(params)}`;
      }
      const startedAt = Date.now();
      try {
        const json = await this._raw(url, { timeout, signal });
        const elapsed = Date.now() - startedAt;
        const code = json.code ?? -999;
        if (code === 0) {
          targetLimiter.reportOutcome({ ms: elapsed, risk: false });
          return json.data as T;
        }
        if (code === -352 || code === -412 || code === -799 || json.__status === 412) {
          targetLimiter.reportOutcome({ ms: elapsed, risk: true });
        }
        if (code === -352 && attempt < retry) {
          forceWbi = true;
          await sleep(400 + attempt * 600, signal);
          continue;
        }
        if ((code === -412 || code === -799 || json.__status === 412) && attempt < retry) {
          await sleep(2000 + attempt * 3000, signal);
          continue;
        }
        throw new BiliError(code, json.message, path);
      } catch (e) {
        if (e instanceof BiliError) throw e;
        if (attempt >= retry) {
          throw new BiliError(-998, `网络错误：${(e as Error)?.message ?? String(e)}`, path);
        }
        await sleep(1500, signal);
      }
    }
    throw new BiliError(-999, '重试耗尽', path);
  }

  async post<T = unknown>(
    path: string,
    body: Record<string, string | number | boolean | null | undefined>,
    { timeout }: { timeout?: number } = {}
  ): Promise<T> {
    const payload = { ...body, csrf: this.csrf };
    const json = await this._raw(API_HOST + path, { method: 'POST', body: payload, timeout });
    if (json.code !== 0) throw new BiliError(json.code ?? -999, json.message, path);
    return json.data as T;
  }

  /** WBI 密钥，缓存 10 分钟；并发刷新做 in-flight 去重 */
  async wbiKeys(force = false): Promise<WbiKeys> {
    if (!force && this._wbi && Date.now() - this._wbiAt < 10 * 60 * 1000) return this._wbi;
    if (this._wbiPending) return this._wbiPending;
    const p = (async () => {
      const data = await this._raw(API_HOST + '/x/web-interface/nav', { timeout: 10000 });
      const d = data?.data as { wbi_img?: { img_url?: string; sub_url?: string } } | undefined;
      const img = d?.wbi_img?.img_url;
      const sub = d?.wbi_img?.sub_url;
      if (!img || !sub) throw new BiliError(-997, '未能获取 WBI 密钥（nav 接口异常）', '/x/web-interface/nav');
      const imgPart = img.split('/').pop()?.split('.')[0] ?? '';
      const subPart = sub.split('/').pop()?.split('.')[0] ?? '';
      this._wbi = { imgKey: imgPart, subKey: subPart };
      this._wbiAt = Date.now();
      return this._wbi;
    })();
    this._wbiPending = p;
    try {
      return await p;
    } finally {
      if (this._wbiPending === p) this._wbiPending = null;
    }
  }

  async self(): Promise<{ isLogin: boolean; mid: number; uname: string; face: string }> {
    const data = await this._raw(API_HOST + '/x/web-interface/nav');
    const d = (data?.data ?? {}) as { isLogin?: boolean; mid?: number; uname?: string; face?: string };
    if (data.code !== 0) throw new BiliError(data.code ?? -999, data.message, '/x/web-interface/nav');
    return {
      isLogin: !!d.isLogin,
      mid: Number(d.mid) || 0,
      uname: String(d.uname ?? ''),
      face: String(d.face ?? ''),
    };
  }

  async *followings({
    ps = 50,
    pageDelay = 350,
    order = 'desc',
    orderType = 'attention',
  }: { ps?: number; pageDelay?: number; order?: string; orderType?: string } = {}) {
    const me = await this.self();
    if (!me.isLogin) throw new BiliError(-101, '未登录，请先在浏览器里登录 B 站', '/x/relation/followings');
    let pn = 1;
    let total = Infinity;
    let fetched = 0;
    while (fetched < total) {
      const data = await this.get<{ list?: unknown[]; total?: number }>(
        '/x/relation/followings',
        { vmid: me.mid, pn, ps, order, order_type: orderType },
        { wbi: true }
      );
      const list = data?.list ?? [];
      total = data?.total ?? list.length;
      if (!list.length) break;
      fetched += list.length;
      yield { me, total, page: pn, list };
      if (fetched >= total) break;
      pn++;
      await sleep(pageDelay);
    }
  }

  async relationStat(mid: number | string, { signal }: { signal?: AbortSignal } = {}): Promise<{ mid: number | string; fans: number | null }> {
    const data = await this.get<{ follower?: number }>('/x/relation/stat', { vmid: mid }, { timeout: 8000, signal });
    const fans = Number(data?.follower);
    if (Number.isFinite(fans)) this.fans.set(String(mid), fans);
    return { mid, fans: Number.isFinite(fans) ? fans : null };
  }

  async spaceVideos(
    mid: number | string,
    order: 'pubdate' | 'click' = 'pubdate',
    opts: { ps?: number; pn?: number; signal?: AbortSignal } = {}
  ): Promise<VideoItem[]> {
    const { list } = await this.spaceVideosInfo(mid, order, opts);
    return list;
  }

  /**
   * 投稿列表 + 总投稿数
   * 铁律：page.count 缺失时必须保持 null，绝不兜底成 0，避免误判为 no-upload。
   */
  async spaceVideosInfo(
    mid: number | string,
    order: 'pubdate' | 'click' = 'pubdate',
    { ps = 5, pn = 1, signal }: { ps?: number; pn?: number; signal?: AbortSignal } = {}
  ): Promise<SpaceVideosInfo> {
    const data = await this.get<{
      list?: { vlist?: Array<Record<string, unknown>>; tlist?: unknown; page?: { count?: unknown } };
      page?: { count?: unknown };
    }>(
      '/x/space/wbi/arc/search',
      { mid, pn, ps, order, ...ARC_EXTRA },
      { wbi: true, retry: 1, timeout: 7000, signal }
    );
    const vlist = data?.list?.vlist ?? [];
    const rawCount = data?.page?.count ?? data?.list?.page?.count;
    const count =
      rawCount !== null && rawCount !== undefined && rawCount !== '' && Number.isFinite(Number(rawCount))
        ? Number(rawCount)
        : null;
    const tids = normalizeTlist(data?.list?.tlist);
    const list: VideoItem[] = vlist.map((v) => {
      const typeid = Number(v.typeid) || 0;
      return {
        bvid: String(v.bvid ?? ''),
        aid: v.aid != null ? Number(v.aid) : undefined,
        title: String(v.title ?? ''),
        play: Number(v.play) || 0,
        pubdate: Number(v.created ?? v.pubdate) || 0,
        cover: v.pic != null ? String(v.pic) : undefined,
        tname: resolveVideoTname(typeid, String(v.tname || ''), tids),
        typeid,
        source: order === 'click' ? 'hot' : 'recent',
        tags: [],
      };
    });
    return { list, count, tids };
  }

  async videoTags(bvid: string, { signal }: { signal?: AbortSignal } = {}): Promise<string[]> {
    const extract = (rows: Array<{ tag_name?: string; tag_type?: string }> | null | undefined) => {
      const seen = new Set<string>();
      for (const t of rows ?? []) {
        if (t?.tag_type === 'bgm') continue;
        const name = String(t?.tag_name ?? '').trim();
        if (name) seen.add(name);
      }
      return [...seen];
    };
    try {
      const data = await this.get<Array<{ tag_name?: string; tag_type?: string }> | null>(
        '/x/web-interface/view/detail/tag',
        { bvid },
        { retry: 0, timeout: 5000, signal }
      );
      return extract(data);
    } catch (e) {
      if (signal?.aborted || (e as { name?: string })?.name === 'AbortError') throw e;
      const data = await this.get<Array<{ tag_name?: string; tag_type?: string }> | null>(
        '/x/tag/archive/tags',
        { bvid },
        { retry: 0, timeout: 5000, signal }
      );
      return extract(data);
    }
  }

  async videoView(bvid: string, { signal }: { signal?: AbortSignal } = {}): Promise<{ tname: string; tnameV2: string; view: number }> {
    const data = await this.get<{ tname?: string; tname_v2?: string; stat?: { view?: number } } | null>(
      '/x/web-interface/view',
      { bvid },
      { retry: 0, timeout: 5000, signal }
    );
    return { tname: data?.tname || '', tnameV2: data?.tname_v2 || '', view: data?.stat?.view ?? 0 };
  }

  async relationTags(): Promise<BiliRelationTag[]> {
    const data = await this.get<Array<{ tagid: number | string; name: string; count?: number | string }> | null>(
      '/x/relation/tags'
    );
    return (data ?? []).map((t) => ({
      tagid: Number(t.tagid),
      name: String(t.name ?? ''),
      count: Number(t.count) || 0,
    }));
  }

  async relationTagMembers(
    tagid: number,
    { pn = 1, ps = 50, signal }: { pn?: number; ps?: number; signal?: AbortSignal } = {}
  ): Promise<Array<Record<string, unknown>>> {
    const data = await this.get<Array<Record<string, unknown>> | { list?: Array<Record<string, unknown>> } | null>(
      '/x/relation/tag',
      { tagid, pn, ps },
      { timeout: 12000, signal }
    );
    if (Array.isArray(data)) return data;
    return Array.isArray(data?.list) ? data.list : [];
  }

  async followingsSearch(
    vmid: number | string,
    name: string,
    { pn = 1, ps = 50, signal }: { pn?: number; ps?: number; signal?: AbortSignal } = {}
  ): Promise<{ total: number; list: Array<Record<string, unknown>> }> {
    const data = await this.get<{ total?: number; list?: Array<Record<string, unknown>> } | null>(
      '/x/relation/followings/search',
      { vmid, name, pn, ps },
      { timeout: 12000, signal }
    );
    return {
      total: Number(data?.total) || 0,
      list: Array.isArray(data?.list) ? data.list : [],
    };
  }

  async createGroup(name: string): Promise<number> {
    if (!this.csrf) throw new BiliError(-111, '缺少 bili_jct（CSRF），请确认已登录 B 站', '/x/relation/tag/create');
    try {
      const existing = await this.relationTags();
      const want = String(name).trim();
      const hit = (existing ?? []).find((g) => String(g?.name ?? '').trim() === want);
      if (hit?.tagid != null) return Number(hit.tagid);
    } catch {
      /* 查不到就直接建 */
    }
    const data = await this.post<{ tagid?: number } | number>('/x/relation/tag/create', { tag: name });
    const rawTagid = typeof data === 'object' && data !== null ? data.tagid : data;
    const tagid = Number(rawTagid);
    if (!tagid) throw new BiliError(-996, '建组成功但未返回 tagid', '/x/relation/tag/create');
    return tagid;
  }

  async setUsersGroup(
    fids: Array<number | string> | string,
    tagid: number | string | Array<number | string>
  ): Promise<unknown> {
    if (!this.csrf) throw new BiliError(-111, '缺少 bili_jct（CSRF）', '/x/relation/tags/addUsers');
    const list = Array.isArray(fids) ? fids : String(fids).split(',');
    if (list.length > 20) throw new BiliError(-400, '单批最多 20 个用户', '/x/relation/tags/addUsers');
    const tagStr = Array.isArray(tagid)
      ? tagid.map((t) => String(t).trim()).filter(Boolean).join(',')
      : String(tagid).trim();
    return this.post('/x/relation/tags/addUsers', { fids: list.join(','), tagids: tagStr });
  }

  /**
   * 关注指定 UP（act=1, re_src=11），绝不自动重放。
   * 22014=已关注；22001=不能关注自己；其余错误抛出 BiliError。
   */
  async followUser(fid: number): Promise<{ fid: number; status: 'followed' | 'already' | 'self' }> {
    const id = Math.trunc(Number(fid));
    if (!Number.isFinite(id) || id <= 0) throw new BiliError(-400, '无效的目标 UP mid', '/x/relation/modify');
    if (!this.csrf) throw new BiliError(-111, '缺少 bili_jct（CSRF），请确认已登录 B 站', '/x/relation/modify');
    try {
      await this.post('/x/relation/modify', { fid: id, act: 1, re_src: 11 });
      return { fid: id, status: 'followed' };
    } catch (e) {
      if (e instanceof BiliError) {
        if (e.code === 22014) return { fid: id, status: 'already' };
        if (e.code === 22001) return { fid: id, status: 'self' };
      }
      throw e;
    }
  }
}
