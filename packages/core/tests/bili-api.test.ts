import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  md5,
  getMixinKey,
  encWbi,
  MIXIN_KEY_ENC_TAB,
  BiliApi,
  ARC_EXTRA,
  normalizeTlist,
  Limiter,
  canReplay,
  isRiskCode,
  NO_RETRY_CODES,
} from '../src/index.js';

const IMG = '7cd084941338484aae1ad9425b84077c';
const SUB = '4932caff0ff746eab6f01bf08b70ac45';

function refSign(params: Record<string, string | number>, imgKey: string, subKey: string, wts: number) {
  const mixin = MIXIN_KEY_ENC_TAB.map((n) => (imgKey + subKey)[n] ?? '').join('').slice(0, 32);
  const p: Record<string, string | number> = { ...params, wts };
  const q = Object.keys(p)
    .sort()
    .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(String(p[k]).replace(/[!'()*]/g, '')))
    .join('&');
  return { q, wid: crypto.createHash('md5').update(q + mixin).digest('hex') };
}

describe('wbi & md5', () => {
  it('matches node:crypto md5 on edge cases and 300 random strings', () => {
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
      expect(md5(c)).toBe(crypto.createHash('md5').update(c).digest('hex'));
    }
    for (let i = 0; i < 300; i++) {
      const s = crypto.randomBytes(Math.floor(Math.random() * 200)).toString('base64');
      expect(md5(s)).toBe(crypto.createHash('md5').update(s).digest('hex'));
    }
  });

  it('derives mixin key and signs WBI query identically to independent reference', () => {
    const mixin = getMixinKey(IMG + SUB);
    expect(mixin).toHaveLength(32);
    expect(mixin.slice(0, 8)).toBe([46, 47, 18, 2, 53, 8, 23, 32].map((n) => (IMG + SUB)[n]).join(''));
    expect(MIXIN_KEY_ENC_TAB).toHaveLength(64);
    expect(new Set(MIXIN_KEY_ENC_TAB).size).toBe(64);

    const sampleParams = {
      mid: 2,
      pn: 1,
      ps: 5,
      order: 'pubdate',
      platform: 'web',
      web_location: 1550101,
      order_avoided: 'true',
    };
    const WTS = 1761471600;
    const mine = encWbi(sampleParams, IMG, SUB, WTS);
    const ref = refSign(sampleParams, IMG, SUB, WTS);
    expect(mine.query).toBe(ref.q);
    expect(mine.w_rid).toBe(ref.wid);
    expect(mine.query.split('&')[0]).toBe('mid=2');
    expect(mine.query).toContain(`wts=${WTS}`);
    expect(/[!'()*]/.test(decodeURIComponent(mine.query))).toBe(false);

    const sp = encWbi({ q: "a!b'c(d)e*f" }, IMG, SUB, WTS);
    expect(sp.query).toContain('q=abcdef');

    const cn = encWbi({ keyword: '原神', mid: 1 }, IMG, SUB, WTS);
    expect(cn.query).toContain(encodeURIComponent('原神'));
    expect(cn.w_rid).toBe(refSign({ keyword: '原神', mid: 1 }, IMG, SUB, WTS).wid);
  });
});

describe('BiliApi & Limiter & retry-policy', () => {
  it('aborts underlying fetch on timeout without retrying', async () => {
    let aborted = false;
    let fetchCount = 0;
    const hangingFetch = ((_url: unknown, init?: RequestInit) => {
      fetchCount += 1;
      return new Promise((_, rej) => {
        init?.signal?.addEventListener('abort', () => {
          aborted = true;
          rej(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
        });
      });
    }) as typeof fetch;

    const api = new BiliApi({ fetchImpl: hangingFetch, defaultTimeout: 100 });
    const t0 = Date.now();
    let err: { code?: number } | null = null;
    try {
      await api.get('/x/tag/archive/tags', { bvid: 'BV1' }, { retry: 0, timeout: 100 });
    } catch (e) {
      err = e as { code?: number };
    }
    expect(aborted).toBe(true);
    expect(err?.code).toBe(-995);
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(fetchCount).toBe(1);

    // defaultTimeout
    aborted = false;
    err = null;
    try {
      await api.get('/x/web-interface/view', { bvid: 'BV1' }, { retry: 0 });
    } catch (e) {
      err = e as { code?: number };
    }
    expect(aborted).toBe(true);
    expect(err?.code).toBe(-995);
  });

  it('reports readable error on non-JSON response and parses normal response', async () => {
    const htmlFetch = (async () => ({ status: 412, text: async () => '<!DOCTYPE html>风控</html>' })) as unknown as typeof fetch;
    const api = new BiliApi({ fetchImpl: htmlFetch });
    await expect(api.get('/x/space/wbi/arc/search', { mid: 2 }, { retry: 0 })).rejects.toMatchObject({
      code: -999,
      message: expect.stringContaining('风控'),
    });

    const okFetch = (async () => ({
      status: 200,
      text: async () => JSON.stringify({ code: 0, data: [{ tag_name: '原神' }] }),
    })) as unknown as typeof fetch;
    const okApi = new BiliApi({ fetchImpl: okFetch });
    expect(await okApi.videoTags('BV1')).toEqual(['原神']);
  });

  it('normalizes tlist and preserves null page.count in spaceVideosInfo', async () => {
    const raw = {
      4: { tid: 4, count: 147, name: '游戏' },
      160: { tid: 160, count: 3, name: '生活' },
      0: { tid: 0, count: 0, name: '空区' },
      9: { tid: 9, count: 2, name: '' },
    };
    const r = normalizeTlist(raw);
    expect(r.map((x) => x.name)).toEqual(['游戏', '生活']);
    expect(r[0]).toEqual({ tid: 4, name: '游戏', count: 147 });
    expect(normalizeTlist(null)).toEqual([]);
    expect(normalizeTlist([])).toEqual([]);
    const many: Record<number, { tid: number; count: number; name: string }> = {};
    for (let i = 1; i <= 20; i++) many[i] = { tid: i, count: i, name: `区${i}` };
    expect(normalizeTlist(many)).toHaveLength(12);
    expect(normalizeTlist(many)[0]?.name).toBe('区20');

    const api = new BiliApi();
    api.get = (async () => ({
      list: {
        vlist: [{ bvid: 'BV1xx', aid: 1, title: '原神攻略', play: 100, created: 1700000000, typeid: 17 }],
        tlist: { 4: { tid: 4, count: 9, name: '游戏' }, 160: { tid: 160, count: 1, name: '生活' } },
      },
      page: { count: 10 },
      card: { fans: 1234 },
    })) as unknown as BiliApi['get'];
    const info = await api.spaceVideosInfo(42);
    expect(info.list).toHaveLength(1);
    expect(info.list[0]?.typeid).toBe(17);
    expect(info.tids.map((x) => x.name)).toEqual(['游戏', '生活']);
    expect(info.count).toBe(10);
    // D13/D16: arc/search 不存在 card.fans 字段，不再误读 card.fans
    expect(api.fans.has('42')).toBe(false);
    expect(ARC_EXTRA.dm_cover_img_str).toBe(
      'QU5HTEUgKEludGVsLCBJbnRlbChSKCBIRCBHcmFwaGljcyBEaXJlY3QzRDExIHZzXzVfMCBwc181XzAsIEQzRDExKQ'
    );

    // 铁律：page.count 缺失时必须为 null，不能兜底成 0
    api.get = (async () => ({ list: { vlist: [] } })) as unknown as BiliApi['get'];
    const degraded = await api.spaceVideosInfo(43);
    expect(degraded.count).toBeNull();
    expect(degraded.tids).toEqual([]);
  });

  it('enforces canReplay, risk codes, and createGroup idempotency', async () => {
    expect(canReplay('createGroup', -993)).toBe(false);
    expect(canReplay('setGroup', -993)).toBe(false);
    expect(canReplay('setGroup', -412)).toBe(false);
    expect(canReplay('followings', -412)).toBe(false);
    expect(canReplay('followings', -995)).toBe(false);
    expect(canReplay('followings', -993)).toBe(true);
    expect(canReplay('followings', -996)).toBe(true);
    expect([isRiskCode(-352), isRiskCode(-412), isRiskCode(-799), isRiskCode(-101)]).toEqual([true, true, true, false]);
    expect(NO_RETRY_CODES.has(-799) && NO_RETRY_CODES.has(-995)).toBe(true);

    const api = new BiliApi({ getCookie: (n) => (n === 'bili_jct' ? 'x' : '') });
    api.relationTags = async () => [
      { tagid: 111, name: '游戏', count: 1 },
      { tagid: 222, name: '生活', count: 2 },
    ];
    let posted = 0;
    api.post = (async () => {
      posted += 1;
      return { tagid: 999 };
    }) as unknown as BiliApi['post'];
    expect(await api.createGroup('游戏')).toBe(111);
    expect(posted).toBe(0);
    expect(await api.createGroup(' 生活 ')).toBe(222);
    expect(await api.createGroup('新分类')).toBe(999);
    expect(posted).toBe(1);

    api.relationTags = async () => {
      throw new Error('查询失败');
    };
    api.post = (async () => ({ tagid: 888 })) as unknown as BiliApi['post'];
    expect(await api.createGroup('新组')).toBe(888);
  });

  it('respects Limiter concurrency cap, error release, and AbortSignal eviction', async () => {
    for (const concurrency of [1, 2, 3]) {
      const limiter = new Limiter({ interval: 0, concurrency });
      let running = 0;
      let peak = 0;
      let done = 0;
      const task = () =>
        new Promise<void>((res) => {
          running += 1;
          done += 1;
          if (running > peak) peak = running;
          setTimeout(() => {
            running -= 1;
            res();
          }, 0);
        });
      await Promise.all(Array.from({ length: 120 }, () => limiter.run(task)));
      expect(peak).toBeLessThanOrEqual(concurrency);
      expect(done).toBe(120);
    }

    const limiter = new Limiter({ interval: 0, concurrency: 1 });
    await expect(limiter.run(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(await limiter.run(async () => 42)).toBe(42);

    // AbortSignal 取消排队项
    let releaseFirst!: (v: string) => void;
    const p1 = limiter.run(() => new Promise<string>((r) => (releaseFirst = r)));
    const ac = new AbortController();
    let canceledRan = false;
    const p2 = limiter.run(
      async () => {
        canceledRan = true;
        return 'no';
      },
      { signal: ac.signal }
    );
    const p3 = limiter.run(async () => 'third-ok');
    ac.abort();
    await expect(p2).rejects.toMatchObject({ code: -995 });
    releaseFirst('first-ok');
    expect(await p1).toBe('first-ok');
    expect(await p3).toBe('third-ok');
    expect(canceledRan).toBe(false);
  });

  it('deduplicates concurrent wbiKeys and refreshes nav once per -352 retry', async () => {
    let navCalls = 0;
    let apiCalls = 0;
    const api = new BiliApi({
      fetchImpl: (async (url: string) => {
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
                    img_url: `https://i0.hdslb.com/bfs/wbi/${IMG}.png`,
                    sub_url: `https://i0.hdslb.com/bfs/wbi/${SUB}.png`,
                  },
                },
              }),
          };
        }
        apiCalls += 1;
        const code = apiCalls <= 2 ? -352 : 0;
        return { status: 200, text: async () => JSON.stringify({ code, message: 'wbi', data: { ok: true } }) };
      }) as unknown as typeof fetch,
    });

    const data = await api.get<{ ok: boolean }>('/x/space/wbi/arc/search', { mid: 1 }, { wbi: true, retry: 2 });
    expect(data.ok).toBe(true);
    expect(navCalls).toBe(3);

    const before = navCalls;
    const keys = await Promise.all([api.wbiKeys(true), api.wbiKeys(true), api.wbiKeys(true), api.wbiKeys(true)]);
    expect(navCalls - before).toBe(1);
    expect(keys.every((k) => k === keys[0])).toBe(true);
  });

  it('prefers /x/web-interface/view/detail/tag filtering bgm and falls back only on non-abort errors', async () => {
    const urls: string[] = [];
    const apiPrimary = new BiliApi({
      fetchImpl: (async (url: string) => {
        urls.push(url);
        return {
          status: 200,
          text: async () =>
            JSON.stringify({
              code: 0,
              data: [
                { tag_name: '科普', tag_type: 'topic' },
                { tag_name: '科普', tag_type: 'old_channel' },
                { tag_name: '背景音乐BGM', tag_type: 'bgm' },
              ],
            }),
        };
      }) as unknown as typeof fetch,
    });
    expect(await apiPrimary.videoTags('BV1xx')).toEqual(['科普']);
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('/x/web-interface/view/detail/tag');

    // 主接口正常返回空数组 [] 时不重复发兜底请求
    const emptyUrls: string[] = [];
    const apiEmpty = new BiliApi({
      fetchImpl: (async (url: string) => {
        emptyUrls.push(url);
        return { status: 200, text: async () => JSON.stringify({ code: 0, data: [] }) };
      }) as unknown as typeof fetch,
    });
    expect(await apiEmpty.videoTags('BV2yy')).toEqual([]);
    expect(emptyUrls).toHaveLength(1);

    // 主接口抛非 AbortError 时回退 /x/tag/archive/tags
    const fbUrls: string[] = [];
    const apiFb = new BiliApi({
      fetchImpl: (async (url: string) => {
        fbUrls.push(url);
        if (url.includes('/view/detail/tag')) {
          return { status: 404, text: async () => JSON.stringify({ code: -404, message: 'not found' }) };
        }
        return {
          status: 200,
          text: async () => JSON.stringify({ code: 0, data: [{ tag_name: '单机游戏', tag_type: 'old' }] }),
        };
      }) as unknown as typeof fetch,
    });
    expect(await apiFb.videoTags('BV3zz')).toEqual(['单机游戏']);
    expect(fbUrls).toHaveLength(2);
    expect(fbUrls[1]).toContain('/x/tag/archive/tags');

    // signal.aborted 时绝不回退
    const ac = new AbortController();
    ac.abort();
    const abortUrls: string[] = [];
    const apiAbort = new BiliApi({
      fetchImpl: (async (url: string) => {
        abortUrls.push(url);
        return { status: 200, text: async () => JSON.stringify({ code: 0, data: [] }) };
      }) as unknown as typeof fetch,
    });
    await expect(apiAbort.videoTags('BV4ww', { signal: ac.signal })).rejects.toMatchObject({ code: -995 });
    expect(abortUrls).toHaveLength(0);
  });
});
