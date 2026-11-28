/**
 * bili-api.js — B 站 Web 接口封装
 * 纯 ES Module，无 chrome.* / node:* 依赖，浏览器内容脚本与 Node 均可复用。
 *
 * 设计要点：
 * 1. WBI 签名（img_key+sub_key → mixin_key → md5）内建，密钥缓存 10 分钟
 * 2. 风控码分级重试：-352 刷新密钥重试 / -412/-799 退避重试
 * 3. 所有请求走「页面上下文」，由浏览器自带 Cookie 与指纹，不手工拼 Cookie
 */

const API_HOST = 'https://api.bilibili.com';

/* ============================ MD5 ============================ */

// K 表由 sin 生成，避免手抄 64 个常量出错
const MD5_K = Array.from({ length: 64 }, (_, i) =>
  Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0
);
const MD5_S = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];

const rotl = (x, c) => ((x << c) | (x >>> (32 - c))) >>> 0;

export function md5(input) {
  const bytes = new TextEncoder().encode(String(input));
  const total = (((bytes.length + 8) >> 6) + 1) << 6; // 补 0x80 + 8 字节长度，对齐 64
  const buf = new Uint8Array(total);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const bitLen = bytes.length * 8;
  const dv = new DataView(buf.buffer);
  dv.setUint32(total - 8, bitLen >>> 0, true);
  dv.setUint32(total - 4, Math.floor(bitLen / 4294967296), true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const M = new Uint32Array(16);
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) M[i] = dv.getUint32(off + i * 4, true);
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) % 16;
      }
      F = (F + A + MD5_K[i] + M[g]) >>> 0;
      A = D;
      D = C;
      C = B;
      B = (B + rotl(F, MD5_S[i])) >>> 0;
    }
    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }

  const out = new DataView(new ArrayBuffer(16));
  [a0, b0, c0, d0].forEach((v, i) => out.setUint32(i * 4, v, true));
  let hex = '';
  for (let i = 0; i < 16; i++) hex += out.getUint8(i).toString(16).padStart(2, '0');
  return hex;
}

/* ============================ WBI 签名 ============================ */

export const MIXIN_KEY_ENC_TAB = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
  61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
  36, 20, 34, 44, 52,
];

export function getMixinKey(orig) {
  return MIXIN_KEY_ENC_TAB.map((n) => orig[n]).join('').slice(0, 32);
}

/** 参数排序 → 去非法字符 → urlencode → 拼 mixinKey → md5 */
export function encWbi(params, imgKey, subKey, wts = Math.floor(Date.now() / 1000)) {
  const mixinKey = getMixinKey(imgKey + subKey);
  const all = { ...params, wts };
  const query = Object.keys(all)
    .sort()
    .map((k) => {
      const v = String(all[k]).replace(/[!'()*]/g, '');
      return `${encodeURIComponent(k)}=${encodeURIComponent(v)}`;
    })
    .join('&');
  return { query, w_rid: md5(query + mixinKey), wts };
}

export function signQuery(params, imgKey, subKey, wts) {
  const { query, w_rid } = encWbi(params, imgKey, subKey, wts);
  return `${query}&w_rid=${w_rid}`;
}

export function toQuery(params) {
  return Object.keys(params)
    .filter((k) => params[k] !== undefined && params[k] !== null)
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(params[k])}`)
    .join('&');
}

/* ============================ 错误与工具 ============================ */

export class BiliError extends Error {
  constructor(code, message, path) {
    super(message || `接口返回 ${code}`);
    this.name = 'BiliError';
    this.code = code;
    this.path = path;
  }
}

export const sleep = (ms, signal) => {
  if (!signal) return new Promise((r) => setTimeout(r, ms));
  if (signal.aborted) return Promise.reject(new BiliError(-995, '请求已中止', ''));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new BiliError(-995, '请求已中止', ''));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
};

/** 简单限速器：保证两次请求起点间隔 >= interval，限制并发，支持通过 AbortSignal 取消排队项（P1-15） */
export class Limiter {
  constructor({ interval = 300, concurrency = 2 } = {}) {
    this.interval = interval;
    this.concurrency = Math.max(1, Number(concurrency) || 1);
    this._last = 0;
    this._active = 0;
    this._queue = [];
  }
  _drain() {
    while (this._active < this.concurrency && this._queue.length > 0) {
      const next = this._queue.shift();
      if (next) next.resolve();
    }
  }
  setOptions({ interval, concurrency }) {
    if (interval != null) this.interval = interval;
    if (concurrency != null) {
      const prev = this.concurrency;
      this.concurrency = Math.max(1, Number(concurrency) || 1);
      // 提高并发上限时主动唤醒正在排队的等待者
      if (this.concurrency > prev) this._drain();
    }
  }
  async run(fn, { signal } = {}) {
    const abortErr = () => new BiliError(-995, '排队中的请求已中止', '');
    if (signal?.aborted) throw abortErr();

    // 必须用 while 而不是 if：被唤醒之后要重新检查。
    // 唤醒者只是把 resolve 排进微任务队列，恢复执行时 _active 可能已经被
    // 另一个 run() 占回去了；不复查就直接 ++ 会让实际并发超过上限。
    while (this._active >= this.concurrency) {
      if (signal?.aborted) throw abortErr();
      await new Promise((resolve, reject) => {
        const entry = { resolve: null };
        const onAbort = () => {
          const idx = this._queue.indexOf(entry);
          if (idx >= 0) this._queue.splice(idx, 1);
          reject(abortErr());
        };
        entry.resolve = () => {
          signal?.removeEventListener?.('abort', onAbort);
          resolve();
        };
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
        this._queue.push(entry);
      });
    }
    if (signal?.aborted) {
      this._drain();
      throw abortErr();
    }

    this._active++;
    try {
      const now = Date.now();
      const wait = Math.max(0, this._last + this.interval - now);
      this._last = now + wait;
      if (wait > 0) await sleep(wait, signal);
      if (signal?.aborted) throw abortErr();
      return await fn();
    } finally {
      this._active--;
      const next = this._queue.shift();
      if (next) next.resolve();
    }
  }
}

/* ============================ 客户端 ============================ */

const ARC_EXTRA = {
  platform: 'web',
  web_location: 1550101,
  order_avoided: 'true',
  dm_img_list: '[]',
  dm_img_str: 'V2ViR0wgMS4wIChPcGVuR0wgRVMgMi4wIENocm9taXVtKQ',
  dm_img_inter: '{"ds":[],"wh":[0,0,0],"of":[0,0,0]}',
};

/**
 * 归一化 arc/search 的 data.list.tlist —— UP 的分区分布。
 *
 * 原始形状：{ "4": { tid: 4, count: 147, name: "游戏" }, "160": {...} }
 * 这是「这个号主要在哪个区」最直接的信号：一次列表请求就能拿到全量，
 * 比逐个视频调 web-interface/view 查 tname 便宜三个数量级。
 *
 * 按投稿数降序，最多留 12 个（再多对分类也没意义）。
 */
export function normalizeTlist(tlist) {
  if (!tlist || typeof tlist !== 'object') return [];
  return Object.values(tlist)
    .map((x) => ({
      tid: Number(x?.tid) || 0,
      name: String(x?.name ?? '').trim(),
      count: Number(x?.count) || 0,
    }))
    .filter((x) => x.name && x.count > 0)
    .sort((a, b) => b.count - a.count)
    .slice(0, 12);
}

export class BiliApi {
  /** 抓投稿列表时顺带记下的粉丝数（同一个响应里就有，不用额外请求） */
  fans = new Map();
  /**
   * @param {object} opts
   * @param {Function} [opts.fetchImpl] 自定义 fetch
   * @param {Function} [opts.getCookie] 读取可读 Cookie（bili_jct 用）
   * @param {Function} [opts.log] 日志回调
   */
  constructor({ fetchImpl, getCookie, log, defaultTimeout } = {}) {
    this.fetch = fetchImpl || ((...a) => globalThis.fetch(...a));
    this.getCookie = getCookie || (() => '');
    this.log = log || (() => {});
    this.defaultTimeout = defaultTimeout ?? 15000;
    this._wbi = null;
    this._wbiAt = 0;
    this._wbiPending = null;
    this.limiter = new Limiter();
  }

  get csrf() {
    return this.getCookie('bili_jct') || '';
  }

  /**
   * 发请求。**必须能被真正中止**：
   * 只靠 Promise.race 提前返回是不够的，底层 fetch 会一直占着连接，
   * 抓的 UP 越多死连接越多，新请求全排队 —— 表现就是「越抓越慢，最后卡死」。
   */
  async _raw(path, { method = 'GET', body, timeout, signal } = {}) {
    const ms = timeout ?? this.defaultTimeout;
    if (signal?.aborted) {
      throw new BiliError(-995, '请求已中止', path);
    }
    const headers = { Accept: 'application/json, text/plain, */*' };
    const url = path.startsWith('http') ? path : API_HOST + path;
    const controller = new AbortController();
    const onExtAbort = () => controller.abort();
    if (signal) signal.addEventListener('abort', onExtAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), ms);

    const init = { method, credentials: 'include', headers, signal: controller.signal };
    if (body) {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      init.body = typeof body === 'string' ? body : toQuery(body);
    }

    let res;
    let text;
    try {
      res = await this.fetch(url, init);
      text = await res.text();
    } catch (e) {
      if (e?.name === 'AbortError' || controller.signal.aborted) {
        throw new BiliError(-995, `请求超时（${ms}ms）已中止连接`, path);
      }
      throw new BiliError(-998, `网络错误：${e.message}`, path);
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onExtAbort);
    }

    let json;
    try {
      json = JSON.parse(text);
    } catch {
      throw new BiliError(-999, `返回非 JSON（HTTP ${res.status}），可能被风控拦截`, path);
    }
    json.__status = res.status;
    return json;
  }

  /** GET，带 WBI 与风控重试（超时不重试：预算已用满，重试只会更慢） */
  async get(path, params = {}, { wbi = false, retry = 2, timeout, signal } = {}) {
    // P1-22：仅在明确命中 -352 后下一轮强制刷一次 WBI 密钥，避免单次 -352 重试刷 2 次 nav
    let forceWbi = false;
    for (let attempt = 0; attempt <= retry; attempt++) {
      let url;
      if (wbi) {
        const key = await this.wbiKeys(forceWbi);
        forceWbi = false;
        url = `${API_HOST}${path}?${signQuery(params, key.imgKey, key.subKey)}`;
      } else {
        url = `${API_HOST}${path}?${toQuery(params)}`;
      }
      try {
        const json = await this._raw(url, { timeout, signal });
        const code = json.code ?? -999;
        if (code === 0) return json.data;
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
        if (attempt >= retry) throw new BiliError(-998, `网络错误：${e.message}`, path);
        await sleep(1500, signal);
      }
    }
    throw new BiliError(-999, '重试耗尽', path);
  }

  async post(path, body, { timeout } = {}) {
    const payload = { ...body, csrf: this.csrf };
    const json = await this._raw(API_HOST + path, { method: 'POST', body: payload, timeout });
    if (json.code !== 0) throw new BiliError(json.code, json.message, path);
    return json.data;
  }

  /** WBI 密钥，缓存 10 分钟；并发刷新做 in-flight 去重，避免放大 nav 请求（P1-22） */
  async wbiKeys(force = false) {
    if (!force && this._wbi && Date.now() - this._wbiAt < 10 * 60 * 1000) return this._wbi;
    if (this._wbiPending) return this._wbiPending;
    const p = (async () => {
      const data = await this._raw(API_HOST + '/x/web-interface/nav', { timeout: 10000 });
      const img = data?.data?.wbi_img?.img_url;
      const sub = data?.data?.wbi_img?.sub_url;
      if (!img || !sub) throw new BiliError(-997, '未能获取 WBI 密钥（nav 接口异常）', '/x/web-interface/nav');
      this._wbi = {
        imgKey: img.split('/').pop().split('.')[0],
        subKey: sub.split('/').pop().split('.')[0],
      };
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

  /** 当前登录账号信息 */
  async self() {
    const data = await this._raw(API_HOST + '/x/web-interface/nav');
    const d = data?.data ?? {};
    if (data.code !== 0) throw new BiliError(data.code, data.message, '/x/web-interface/nav');
    return { isLogin: !!d.isLogin, mid: d.mid, uname: d.uname, face: d.face };
  }

  /** 关注列表（全部，自动翻页） */
  async *followings({ ps = 50, pageDelay = 350 } = {}) {
    const me = await this.self();
    if (!me.isLogin) throw new BiliError(-101, '未登录，请先在浏览器里登录 B 站', '/x/relation/followings');
    let pn = 1;
    let total = Infinity;
    let fetched = 0;
    while (fetched < total) {
      const data = await this.get(
        '/x/relation/followings',
        { vmid: me.mid, pn, ps, order: 'desc', order_type: 'attention' },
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

  /**
   * UP 的投稿列表
   * @param {number|string} mid
   * @param {'pubdate'|'click'} order 最近发布 / 播放最高
   */
  /** 只查粉丝数（1 个请求），用于补全历史数据 */
  async relationStat(mid, { signal } = {}) {
    const data = await this.get('/x/relation/stat', { vmid: mid }, { timeout: 8000, signal });
    const fans = Number(data?.follower);
    if (Number.isFinite(fans)) this.fans.set(String(mid), fans);
    return { mid, fans: Number.isFinite(fans) ? fans : null };
  }

  async spaceVideos(mid, order = 'pubdate', opts = {}) {
    const { list } = await this.spaceVideosInfo(mid, order, opts);
    return list;
  }

  /**
   * 投稿列表 + 总投稿数
   * count 是区分「真没投稿」和「接口返空」的唯一依据：
   *   count === 0 → 这个号确实没有视频
   *   count > 0 但 vlist 空 → 接口因为风控/登录态返回了空，可重试
   */
  async spaceVideosInfo(mid, order = 'pubdate', { ps = 5, pn = 1, signal } = {}) {
    const data = await this.get(
      '/x/space/wbi/arc/search',
      { mid, pn, ps, order, ...ARC_EXTRA },
      { wbi: true, retry: 1, timeout: 7000, signal }
    );
    const vlist = data?.list?.vlist ?? [];
    // B 站 arc/search 返回的发布时间字段是 created（不是 pubdate），取错会全是 0
    const fans = Number(data?.card?.fans);
    if (Number.isFinite(fans) && fans >= 0) this.fans.set(String(mid), fans);
    // 注意：不能用 ?? 0 兜底。响应结构退化时（如 {code:0, data:{}}）page 不存在，
    // 兜成 0 会被上层当成「这个号确实没投稿」，从此不再重抓 —— 那是不可逆的数据丢失。
    const rawCount = data?.page?.count ?? data?.list?.page?.count;
    const count = Number.isFinite(Number(rawCount)) && rawCount !== null ? Number(rawCount) : null;
    const list = vlist.map((v) => ({
      bvid: v.bvid,
      aid: v.aid,
      title: v.title,
      play: Number(v.play) || 0,
      pubdate: Number(v.created ?? v.pubdate) || 0,
      cover: v.pic,
      // vlist 里没有 tname（只有 typeid），所以这里恒为空。
      // 真正的分区信号在下面 list.tlist，别指望这个字段。
      tname: v.tname || '',
      typeid: Number(v.typeid) || 0,
      source: order === 'click' ? 'hot' : 'recent',
    }));
    return { list, count, tids: normalizeTlist(data?.list?.tlist) };
  }

  /** 视频真实标签（无需登录，风控较松） */
  async videoTags(bvid, { signal } = {}) {
    const data = await this.get('/x/tag/archive/tags', { bvid }, { retry: 0, timeout: 5000, signal });
    return (data ?? []).map((t) => t.tag_name).filter(Boolean);
  }

  /** 视频详情（用于补分区 tname） */
  async videoView(bvid, { signal } = {}) {
    const data = await this.get('/x/web-interface/view', { bvid }, { retry: 0, timeout: 5000, signal });
    return { tname: data?.tname || '', tnameV2: data?.tname_v2 || '', view: data?.stat?.view ?? 0 };
  }

  /* ------------------------- 关注分组（写操作） ------------------------- */

  /** 现有分组列表 */
  async relationTags() {
    const data = await this.get('/x/relation/tags');
    return (data ?? []).map((t) => ({ tagid: Number(t.tagid), name: t.name, count: Number(t.count) || 0 }));
  }

  /** 新建分组 → 返回 tagid */
  async createGroup(name) {
    if (!this.csrf) throw new BiliError(-111, '缺少 bili_jct（CSRF），请确认已登录 B 站', '/x/relation/tag/create');
    // 幂等：先按名字查现有分组。上一轮可能已经建成功、只是响应丢了，
    // 复用它就不会产生第二个同名分组（B 站不禁止重名）。
    // 查询失败不阻断建组 —— 幂等是加固，不是前置条件。
    try {
      const existing = await this.relationTags();
      const want = String(name).trim();
      const hit = (existing ?? []).find((g) => String(g?.name ?? '').trim() === want);
      if (hit?.tagid != null) return Number(hit.tagid);
    } catch {
      /* 查不到就直接建 */
    }
    const data = await this.post('/x/relation/tag/create', { tag: name });
    // 该接口返回 {tagid: 12345}
    const tagid = Number(data?.tagid ?? data);
    if (!tagid) throw new BiliError(-996, '建组成功但未返回 tagid', '/x/relation/tag/create');
    return tagid;
  }

  /** 把关注用户设置到某分组（tagid=0 表示默认分组），每批最多 20 个 */
  async setUsersGroup(fids, tagid) {
    if (!this.csrf) throw new BiliError(-111, '缺少 bili_jct（CSRF）', '/x/relation/tags/addUsers');
    const list = Array.isArray(fids) ? fids : String(fids).split(',');
    if (list.length > 20) throw new BiliError(-400, '单批最多 20 个用户', '/x/relation/tags/addUsers');
    return this.post('/x/relation/tags/addUsers', { fids: list.join(','), tagids: String(tagid) });
  }
}
