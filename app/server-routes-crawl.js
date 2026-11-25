/**
 * server-routes-crawl.js — 状态、抓取、数据检查与补分区路由
 */

import { parsePositiveInt, parseIntInRange, parseNumInRange, validateCrawlParams } from './server-helpers.js';

export function createCrawlDataRoutes({
  store,
  crawler,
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
}) {
  /** crawl/start 异步启动阶段的同步占位锁，防止 ensureChannel 期间并发重入 */
  let crawlStarting = false;
  /** 补分区任务的状态（后台跑，UI 轮询） */
  const tidsState = { running: false, total: 0, done: 0, ok: 0, fail: 0, error: '', stopped: false, startedAt: 0 };

  return {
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

    'POST /api/tids/fill': async ({ limit = 0, gapMs = 800 } = {}) => {
      const lim = parseIntInRange(limit, 'limit', 0, 100000, 0);
      const gap = parseNumInRange(gapMs, 'gapMs', 0, 60000, 800);
      // P1-20：检查与置位必须做成同步临界区，不能隔着 await ensureChannel()/getChannel()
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
  };
}
