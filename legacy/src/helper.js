/**
 * helper.js — 数据通道（内容脚本，运行在 *.bilibili.com 页面里）
 *
 * 为什么一定要跑在页面里：
 *   同源 Cookie（SESSDATA / buvid3）+ 浏览器自身 TLS 指纹 + 不伪造 Referer，
 *   这是唯一能稳定绕过 B 站风控的姿势。扩展页面直接 fetch 会因跨站 Cookie 策略丢凭证。
 *
 * 只做取数，不发请求给第三方；不注入 DOM，不影响页面。
 */
(() => {
  const CH = 'bf';
  const TIMEOUT = 25000;

  let bundled = null;

  const readCookie = (name) => {
    const m = document.cookie.match(new RegExp(`(^|;\\s*)${name}=([^;]*)`));
    if (!m) return '';
    // P2-11：cookie 含裸 % 时 decodeURIComponent 会抛 URIError，回退原始值
    try {
      return decodeURIComponent(m[2]);
    } catch {
      return m[2];
    }
  };

  async function getApi() {
    if (!bundled) {
      bundled = import(chrome.runtime.getURL('src/bili-api.js')).then((mod) => {
        const api = new mod.BiliApi({
          getCookie: readCookie,
          log: (...a) => console.debug('[关注整理器]', ...a),
        });
        api.limiter.setOptions({ interval: 220, concurrency: 3 });
        return { mod, api };
      });
    }
    return bundled;
  }

  const withTimeout = (p, ms = TIMEOUT) =>
    Promise.race([
      p,
      new Promise((_, rej) => {
        const t = setTimeout(() => rej(Object.assign(new Error(`请求超时（${ms}ms）`), { code: -995 })), ms);
        p.catch(() => {}).then(() => clearTimeout(t));
      }),
    ]);

  /** 登录态缓存 5 分钟：翻页时不必每页都多打一次 nav 接口 */
  let meCache = null;
  let meAt = 0;
  async function currentMe({ fresh = false } = {}) {
    if (!fresh && meCache && Date.now() - meAt < 5 * 60e3) return meCache;
    const { api } = await getApi();
    meCache = await withTimeout(api.self());
    meAt = Date.now();
    return meCache;
  }

  /**
   * 单个 UP 的抓取逻辑在 src/fetch-up.js，扩展和本地应用共用同一份实现。
   * 这里只负责拿到 api 实例并缓存一个抓取器（熔断状态挂在实例上）。
   */
  let upFetcher = null;
  async function getUpFetcher() {
    if (!upFetcher) {
      const { api } = await getApi();
      const mod = await import(chrome.runtime.getURL('src/fetch-up.js'));
      upFetcher = mod.createUpFetcher(api);
    }
    return upFetcher;
  }


  const commands = {
    ping: async () => ({ ok: true, href: location.href }),

    /** 从 Cookie 直接读 UID，不发请求，用来把通道页定位到自己的空间 */
    whoami: async () => {
      const mid = Number(readCookie('DedeUserID')) || 0;
      return { mid, loggedIn: mid > 0 };
    },

    /** 由工作台动态调整限流参数 */
    config: async ({ interval, concurrency }) => {
      const { api } = await getApi();
      api.limiter.setOptions({
        interval: Number(interval) || 220,
        concurrency: Math.min(6, Math.max(1, Number(concurrency) || 3)),
      });
      return { interval: api.limiter.interval, concurrency: api.limiter.concurrency };
    },

    self: async () => {
      const { api } = await getApi();
      const me = await currentMe({ fresh: true });
      return {
        ...me,
        csrf: !!api.csrf,
        hasBuvid: !!readCookie('buvid3'),
      };
    },

    followings: async ({ pn = 1, ps = 50 } = {}) => {
      const { api } = await getApi();
      const me = await currentMe();
      if (!me.isLogin) throw Object.assign(new Error('未登录 B 站，请先登录再重试'), { code: -101 });
      let data;
      try {
        data = await withTimeout(
          api.get(
            '/x/relation/followings',
            { vmid: me.mid, pn, ps, order: 'desc', order_type: 'attention' },
            { wbi: true, timeout: 12000 }
          )
        );
      } catch (e) {
        if (e.code === -101) meCache = null; // 登录态失效，下次重新确认
        throw e;
      }
      return {
        me,
        total: Number(data?.total) || 0,
        list: (data?.list ?? []).map((u) => ({
          mid: u.mid,
          uname: u.uname,
          face: u.face,
          sign: u.sign ?? '',
          mtime: u.mtime ?? 0,
          tag: u.tag ?? null,
        })),
      };
    },

    upVideos: async (args) => {
      const fetchUp = await getUpFetcher();
      return fetchUp(args.mid, args);
    },

    groups: async () => {
      const { api } = await getApi();
      return withTimeout(api.relationTags());
    },

    createGroup: async ({ name }) => {
      const { api } = await getApi();
      const tagid = await withTimeout(api.createGroup(name));
      return { name, tagid };
    },

    setGroup: async ({ fids, tagid }) => {
      const { api } = await getApi();
      await withTimeout(api.setUsersGroup(fids, tagid));
      return { count: fids.length, tagid };
    },

    /** 诊断：逐项探活，定位到底卡在哪一步 */
    diag: async () => {
      const steps = [];
      const { api } = await getApi();
      const t0 = Date.now();

      const rec = (name, ok, detail) => steps.push({ name, ok, detail, ms: Date.now() - t0 });

      try {
        const me = await withTimeout(api.self());
        rec('登录态', me.isLogin, me.isLogin ? `${me.uname}（${me.mid}）` : '未登录');
        if (!me.isLogin) return { steps, me };

        try {
          const keys = await withTimeout(api.wbiKeys(true));
          rec('WBI 密钥', !!keys.imgKey, keys.imgKey?.slice(0, 12) + '…');
        } catch (e) {
          rec('WBI 密钥', false, e.message);
        }

        let probeMid = 0;
        let probeFallback = '';
        try {
          const data = await withTimeout(
            api.get('/x/relation/followings', { vmid: me.mid, pn: 1, ps: 5, order: 'desc', order_type: 'attention' }, { wbi: true })
          );
          probeMid = data?.list?.[0]?.mid ?? 0;
          rec('关注列表接口', true, `共 ${data?.total ?? 0} 个关注`);
          if (!probeMid) probeFallback = '关注列表为空，回退至本人空间';
        } catch (e) {
          rec('关注列表接口', false, `${e.code} ${e.message}`);
          // P2-10：显式记录取样失败原因，不再二次请求后吞掉错误
          probeFallback = `关注列表取样失败（${e.code ?? e.message}），回退至本人空间`;
        }
        if (!probeMid) probeMid = me.mid;

        let probeBvid = '';
        try {
          const list = await withTimeout(api.spaceVideos(probeMid, 'pubdate', { ps: 3 }));
          probeBvid = list[0]?.bvid ?? '';
          const note = probeFallback ? `（${probeFallback}）` : '';
          rec('UP 投稿列表（含播放量排序）', list.length > 0 || !!probeFallback, `MID ${probeMid} 取到 ${list.length} 个视频${note}`);
        } catch (e) {
          rec('UP 投稿列表（含播放量排序）', false, `${e.code} ${e.message}`);
        }

        try {
          const list = await withTimeout(api.spaceVideos(probeMid, 'click', { ps: 3 }));
          rec('按播放量排序', list.length > 0, `取到 ${list.length} 个`);
        } catch (e) {
          rec('按播放量排序', false, `${e.code} ${e.message}`);
        }

        if (probeBvid) {
          try {
            const tags = await withTimeout(api.videoTags(probeBvid));
            rec('视频标签接口', true, `${probeBvid} → ${tags.slice(0, 3).join('、') || '（无标签）'}`);
          } catch (e) {
            rec('视频标签接口', false, `${e.code} ${e.message}`);
          }
        }

        try {
          const groups = await withTimeout(api.relationTags());
          rec('关注分组读取', true, `现有 ${groups.length} 个分组：${groups.map((g) => g.name).join('、') || '（仅默认）'}`);
        } catch (e) {
          rec('关注分组读取', false, `${e.code} ${e.message}`);
        }

        rec('CSRF 令牌（写操作需要）', !!api.csrf, api.csrf ? '已获取' : '缺失，写回会失败');
        return { steps, me };
      } catch (e) {
        rec('初始化', false, e.message);
        return { steps, me: null };
      }
    },
  };

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || msg.ch !== CH || msg.dir !== 'req') return;
    // P2-12：仅接受来自本扩展的消息，且用 Object.hasOwn 防止 constructor 等原型属性命中
    if (sender?.id && sender.id !== chrome.runtime.id) return;
    const fn = typeof msg.cmd === 'string' && Object.hasOwn(commands, msg.cmd) ? commands[msg.cmd] : null;
    if (!fn) {
      sendResponse({ ok: false, error: { code: -404, message: `未知指令 ${msg.cmd}` } });
      return;
    }
    Promise.resolve()
      .then(() => fn(msg.args || {}))
      .then((data) => sendResponse({ ok: true, data }))
      .catch((e) => sendResponse({ ok: false, error: { code: e?.code ?? -1, message: e?.message ?? String(e) } }));
    return true; // 异步应答
  });

  console.debug('[关注整理器] 数据通道已就绪');
})();
