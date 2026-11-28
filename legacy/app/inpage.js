/**
 * inpage.js — 注入到 bilibili 页面里执行的命令层
 *
 * 不以模块形式加载：它会被拼在 bili-api.js / fetch-up.js 之后一起 eval 进页面，
 * 所以这里直接使用 BiliApi、createUpFetcher 这两个全局（来自前两个文件）。
 *
 * 为什么不写成 ESM：页面有 CSP，动态 import 本地 http 模块会被 mixed-content 拦掉。
 * 用 CDP 的 Runtime.evaluate 执行字符串可以绕过 CSP，代价是只能拼成一段普通脚本。
 */

/* 下面用到的全局来自 bili-api.js / fetch-up.js */
/* global BiliApi, createUpFetcher */

(() => {
  const readCookie = (name) => {
    const m = document.cookie.match(new RegExp('(^|;\\s*)' + name + '=([^;]*)'));
    if (!m) return '';
    // P2-11：cookie 含裸 % 时避免抛 URIError，回退原始值
    try {
      return decodeURIComponent(m[2]);
    } catch {
      return m[2];
    }
  };

  let api = null;
  let fetchUp = null;
  let meCache = null;
  let meAt = 0;

  function getApi() {
    if (!api) {
      api = new BiliApi({
        getCookie: readCookie,
        log: (...a) => console.debug('[bilifan]', ...a),
      });
      // 限流参数由 Node 侧通过 config 命令下发
      api.limiter.setOptions({ interval: 280, concurrency: 2 });
      fetchUp = createUpFetcher(api);
    }
    return api;
  }

  async function currentMe(fresh) {
    if (!fresh && meCache && Date.now() - meAt < 5 * 60e3) return meCache;
    const a = getApi();
    meCache = await a.self();
    meAt = Date.now();
    return meCache;
  }

  const commands = {
    ping: () => ({ ok: true, href: location.href, injected: true }),

    whoami: () => {
      const mid = Number(readCookie('DedeUserID')) || 0;
      return { mid, loggedIn: mid > 0 };
    },

    config: ({ interval, concurrency }) => {
      const a = getApi();
      a.limiter.setOptions({
        interval: Number(interval) || 280,
        concurrency: Math.min(6, Math.max(1, Number(concurrency) || 2)),
      });
      return { interval: a.limiter.interval, concurrency: a.limiter.concurrency };
    },

    self: async () => {
      const a = getApi();
      const me = await currentMe(true);
      return { ...me, csrf: !!a.csrf, hasBuvid: !!readCookie('buvid3') };
    },

    followings: async ({ pn = 1, ps = 50 } = {}) => {
      const a = getApi();
      const me = await currentMe(false);
      if (!me.isLogin) throw Object.assign(new Error('未登录 B 站'), { code: -101 });
      let data;
      try {
        data = await a.get(
          '/x/relation/followings',
          { vmid: me.mid, pn, ps, order: 'desc', order_type: 'attention' },
          { wbi: true, timeout: 12000 }
        );
      } catch (e) {
        if (e.code === -101) meCache = null;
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

    upVideos: (args) => {
      getApi();
      return fetchUp(args.mid, args);
    },

    /**
     * 只取分区分布，不抓标签、不抓视频详情。
     * ps=1 只拉 1 个视频，但 tlist 给的是该 UP 的全量分区统计 —— 一次请求就够。
     */
    upTids: async ({ mid }) => {
      const a = getApi();
      const info = await a.spaceVideosInfo(mid, 'pubdate', { ps: 1 });
      return { tids: info.tids ?? [], count: info.count ?? null };
    },

    /** 只补缺口：已抓过的 UP 换高强度时用，不重抓整条 */
    fillUp: ({ up, plan, target }) => {
      getApi();
      return fetchUp.fill(up, plan, target);
    },

    groups: async () => {
      const a = getApi();
      return a.relationTags();
    },

    createGroup: async ({ name }) => {
      const a = getApi();
      const tagid = await a.createGroup(name);
      return { name, tagid };
    },

    setGroup: async ({ fids, tagid }) => {
      const a = getApi();
      await a.setUsersGroup(fids, tagid);
      return { count: fids.length, tagid };
    },

    diag: async () => {
      const steps = [];
      const a = getApi();
      const t0 = Date.now();
      const rec = (name, ok, detail) => steps.push({ name, ok, detail, ms: Date.now() - t0 });

      try {
        const me = await a.self();
        rec('登录态', me.isLogin, me.isLogin ? `${me.uname}（${me.mid}）` : '未登录');
        if (!me.isLogin) return { steps, me };

        try {
          await a.wbiKeys(true);
          rec('WBI 密钥', true, '已获取');
        } catch (e) {
          rec('WBI 密钥', false, e.message);
        }

        let probeMid = 0;
        let probeFallback = '';
        try {
          const data = await a.get(
            '/x/relation/followings',
            { vmid: me.mid, pn: 1, ps: 1, order: 'desc', order_type: 'attention' },
            { wbi: true, timeout: 12000 }
          );
          probeMid = data?.list?.[0]?.mid ?? 0;
          rec('关注列表接口', true, `共 ${data?.total ?? 0} 个关注`);
          if (!probeMid) probeFallback = '关注列表为空，回退至本人空间';
        } catch (e) {
          rec('关注列表接口', false, `${e.code} ${e.message}`);
          probeFallback = `关注列表取样失败（${e.code ?? e.message}），回退至本人空间`;
        }
        if (!probeMid) probeMid = me.mid;

        let probeBvid = '';
        try {
          const list = await a.spaceVideos(probeMid, 'pubdate', { ps: 3 });
          probeBvid = list[0]?.bvid ?? '';
          const note = probeFallback ? `（${probeFallback}）` : '';
          rec('UP 投稿列表', list.length > 0 || !!probeFallback, `MID ${probeMid} 取到 ${list.length} 个${note}`);
        } catch (e) {
          rec('UP 投稿列表', false, `${e.code} ${e.message}`);
        }

        if (probeBvid) {
          try {
            const tags = await a.videoTags(probeBvid);
            rec('视频标签接口', true, tags.slice(0, 3).join('、') || '（无标签）');
          } catch (e) {
            rec('视频标签接口', false, `${e.code} ${e.message}`);
          }
        }

        try {
          const groups = await a.relationTags();
          rec('关注分组读取', true, `现有 ${groups.length} 个`);
        } catch (e) {
          rec('关注分组读取', false, `${e.code} ${e.message}`);
        }

        rec('CSRF 令牌', !!a.csrf, a.csrf ? '已获取' : '缺失');
        return { steps, me };
      } catch (e) {
        rec('初始化', false, e.message);
        return { steps, me: null };
      }
    },
  };

  // 主进程在注入时把占位符换成一次性 nonce。主世界脚本能拿到 __bfCall 的引用，
  // 但读不到闭包里的这个常量，因此无法伪造写命令（P0-11）
  const BF_NONCE = '__BF_NONCE__';

  window.__bfCall = async (cmd, args, nonce) => {
    if (nonce !== BF_NONCE) {
      return { ok: false, error: { code: -401, message: '调用凭据不匹配' } };
    }
    try {
      // P2-12：用 Object.hasOwn 避免 constructor / toString 等原型属性绕过未知指令拦截
      const fn = typeof cmd === 'string' && Object.hasOwn(commands, cmd) ? commands[cmd] : null;
      if (!fn) throw Object.assign(new Error('未知指令 ' + cmd), { code: -404 });
      return { ok: true, data: await fn(args || {}) };
    } catch (e) {
      return { ok: false, error: { code: e && e.code, message: (e && e.message) || String(e) } };
    }
  };

  window.__bfReady = true;
})();
