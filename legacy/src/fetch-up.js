/**
 * fetch-up.js — 单个 UP 的数据抓取（插件与应用共用同一份实现）
 *
 * 关键设计：**预算到了就带着已有数据返回**，绝不因为部分请求慢而整单丢弃。
 * 早期版本由上层超时兜底抛错，已经拿到的投稿列表全白费，这是大量 UP 失败的主因。
 *
 * 依赖注入 api（BiliApi 实例），因此本模块既不依赖 chrome.* 也不依赖 node:*，
 * 浏览器页面、扩展内容脚本、Node 进程三处可以跑同一份代码。
 */

export const PULL_TIMEOUT = 8000;    // 投稿列表
export const TAG_TIMEOUT = 6000;     // 视频标签
export const TAG_FAIL_LIMIT = 3;     // 单个 UP 连败这么多个就放弃剩余标签
export const DEFAULT_BUDGET = 24000; // 单次抓取总预算
const TAG_COOLDOWN = 60000;

// 单一出处见 src/workplan.js:TAG_LIMIT_BY_MODE；本文件需供 inject-contract IIFE 拼包，禁止写 import
export const TAG_LIMIT_BY_MODE = { lite: 2, standard: 5, full: 10 };

const SKIPPED = Symbol('skipped');

/**
 * 带真正取消语义的限速超时（P1-15）：
 * 超时时 abort signal，不仅取消排队中的 limiter 任务（不再发出后续请求），
 * 也把 signal 传给底层 fetch（AbortController 真断开连接），不再只靠 Promise.race 留僵尸请求。
 */
function runWithTimeout(limiter, fn, ms) {
  const ac = new AbortController();
  const makeErr = () => Object.assign(new Error(`请求超时（${ms}ms）`), { code: -995 });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, ms);
  const runP = Promise.resolve().then(() =>
    limiter.run(
      () => {
        if (ac.signal.aborted) throw makeErr();
        return fn(ac.signal);
      },
      { signal: ac.signal }
    )
  );
  return Promise.race([
    runP,
    new Promise((_, rej) => {
      ac.signal.addEventListener('abort', () => rej(makeErr()), { once: true });
    }),
  ])
    .catch((e) => {
      if (timedOut) throw makeErr();
      throw e;
    })
    .finally(() => {
      clearTimeout(timer);
      runP.catch(() => {});
    });
}

/**
 * 造一个带熔断状态的抓取器。熔断状态是「实例级」的：
 * 同一个实例连续遇到标签接口失效才会降级，不会跨账号/跨任务串味。
 */
export function createUpFetcher(api, { budgetMs = DEFAULT_BUDGET, now = () => Date.now() } = {}) {
  let tagStrikes = 0;
  let tagDownUntil = 0;

  const fetchUpVideos = async function (mid, opts = {}) {
    const {
      recentN = 5,
      hotN = 5,
      withTname = false,
      mode = 'standard',
      tagLimit = TAG_LIMIT_BY_MODE[mode] ?? 5,
    } = opts;

    const startedAt = now();
    const errors = [];
    const byBvid = new Map();
    const note = (message, extra = {}) => errors.push({ message, ...extra });
    const outOfTime = (reserve = 0) => now() - startedAt + reserve > budgetMs;

    /* ---------------- 1. 投稿列表 ---------------- */
    let okPulls = 0;
    let countZeroPulls = 0; // 明确返回 page.count === 0 的成功请求次数（P1-6）
    let totalCount = null; // 接口报的总投稿数；null = 接口没给（未知，不能当成 0）
    let tids = [];         // UP 的分区分布（data.list.tlist），顺带就有了

    const pull = async (order, ps) => {
      if (!ps) return null;
      if (outOfTime(2500)) {
        errors.push({ order, code: -995, message: '单 UP 抓取预算已耗尽' });
        return null;
      }
      try {
        const info = await runWithTimeout(
          api.limiter,
          (signal) => api.spaceVideosInfo(mid, order, { ps, signal }),
          PULL_TIMEOUT
        );
        const list = info.list ?? [];
        if (info.count != null) {
          const c = Number(info.count);
          if (Number.isFinite(c)) {
            if (c > (totalCount ?? -1)) totalCount = c;
            if (c === 0) countZeroPulls += 1;
          }
        }
        // 分区分布每次拉列表都会返回，取到一次就够了
        if (info.tids?.length) tids = info.tids;
        okPulls += 1;
        for (const v of list) {
          const prev = byBvid.get(v.bvid);
          if (prev) prev.play = Math.max(prev.play, v.play);
          else byBvid.set(v.bvid, { ...v, tags: [], tname: v.tname || '' });
        }
        return list;
      } catch (e) {
        errors.push({ order, code: e.code, message: e.message });
        return null;
      }
    };

    /**
     * 列表为空时有两种情况，必须分开：
     *   总投稿数 0  → 这个号确实没有视频，正常结束，别当失败
     *   总投稿数 >0 / 部分拉取失败或超时 / count 缺失 → 抛可重试错误，绝不能误判成 no-upload（P1-6）
     */
    const emptyResult = (expectedPulls) => {
      // 只有「所有计划的拉取均成功、全部明确返回 count===0、且没有任何错误」才算真没投稿（P1-6）
      if (
        expectedPulls > 0 &&
        okPulls === expectedPulls &&
        countZeroPulls === expectedPulls &&
        totalCount === 0 &&
        errors.length === 0
      ) {
        return { mid, videos: [], errors: [...errors], emptyKind: 'no-upload', elapsed: now() - startedAt };
      }
      const first = errors[0];
      const why =
        totalCount == null
          ? '接口未返回投稿总数，无法确认是否真的没有投稿'
          : `总数 ${totalCount} 但没返回内容`;
      throw Object.assign(new Error(first ? `投稿列表获取失败：${first.message}` : `投稿列表为空（${why}）`), {
        code: first?.code ?? -996,
        errors: [...errors],
      });
    };

    if (mode === 'lite') {
      // 省流：只调一次，热门在最近 30 个里按播放量选
      const list = await pull('pubdate', Math.max(30, recentN + hotN));
      if (!list?.length) return emptyResult(1);
      const keep = new Map();
      for (const v of list.slice(0, recentN)) keep.set(v.bvid, { ...v, source: 'recent' });
      for (const v of [...list].sort((a, b) => b.play - a.play).slice(0, hotN)) {
        if (keep.has(v.bvid)) keep.get(v.bvid).play = Math.max(keep.get(v.bvid).play, v.play);
        else keep.set(v.bvid, { ...v, source: 'hot' });
      }
      byBvid.clear();
      for (const [k, v] of keep) byBvid.set(k, { ...v, tags: [], tname: v.tname || '' });
      note('省流模式：热门视频取自最近 30 个里播放最高的，非历史最热');
    } else {
      const expectedPulls = (recentN > 0 ? 1 : 0) + (hotN > 0 ? 1 : 0);
      await pull('pubdate', recentN);
      await pull('click', hotN);
      // 用「有没有收到视频」判断，而不是「有没有成功的请求」：
      // 接口可能成功返回一个空列表，那种情况同样要区分是不是真没投稿
      if (byBvid.size === 0) return emptyResult(expectedPulls);
    }

    /* ---------------- 2. 视频标签 ---------------- */
    const videos = [...byBvid.values()];
    let tagFail = 0;
    let tagsSkipped = false;

    const limit = Math.max(0, Math.min(Number(tagLimit) || 0, videos.length));
    // 最近池优先取标签：它更能代表 UP 当前定位
    const tagTargets = videos
      .slice()
      .sort((a, b) => (a.source === 'recent' ? 0 : 1) - (b.source === 'recent' ? 0 : 1))
      .slice(0, limit);

    if (!limit) {
      tagsSkipped = true;
      note('已按设置跳过标签抓取，仅用标题/分区判断');
    } else if (now() < tagDownUntil) {
      tagsSkipped = true;
      note('标签接口熔断中，本次仅按标题/分区判断');
    } else {
      let stopTags = false;
      await Promise.all(
        tagTargets.map(async (v) => {
          if (stopTags || outOfTime(1500)) return;
          let counted = false;
          try {
            // P1-16：在 limiter.run 释放槽位前同步更新熔断标志，确保下一个被唤醒的排队项立刻看到 stopTags
            const tags = await runWithTimeout(
              api.limiter,
              async (signal) => {
                if (stopTags || outOfTime(1500)) return SKIPPED;
                try {
                  return await api.videoTags(v.bvid, { signal });
                } catch (e) {
                  counted = true;
                  tagFail += 1;
                  if (tagFail >= TAG_FAIL_LIMIT) stopTags = true;
                  throw e;
                }
              },
              TAG_TIMEOUT
            );
            if (tags === SKIPPED) return;
            v.tags = tags;
          } catch (e) {
            v.tags = [];
            if (!counted) {
              tagFail += 1;
              if (tagFail >= TAG_FAIL_LIMIT) stopTags = true;
            }
            errors.push({ bvid: v.bvid, code: e.code, message: `标签获取失败：${e.message}` });
          }
        })
      );

      if (stopTags) {
        tagStrikes += 1;
        note(`标签接口连续失败 ${TAG_FAIL_LIMIT} 次，已跳过该 UP 剩余标签`);
        if (tagStrikes >= 2) {
          tagDownUntil = now() + TAG_COOLDOWN;
          note(`标签接口连续 ${tagStrikes} 个 UP 取不到，暂停 ${TAG_COOLDOWN / 1000}s`);
        }
      } else {
        tagStrikes = 0;
      }
    }

    /* ---------------- 3. 分区（可选） ---------------- */
    if (withTname && !outOfTime(2000)) {
      let stopTname = false;
      let tnameFail = 0;
      let tnameCode = 0;
      await Promise.all(
        videos.map(async (v) => {
          if (stopTname || outOfTime(1500)) return;
          let counted = false;
          try {
            const info = await runWithTimeout(
              api.limiter,
              async (signal) => {
                if (stopTname || outOfTime(1500)) return SKIPPED;
                try {
                  return await api.videoView(v.bvid, { signal });
                } catch (e) {
                  counted = true;
                  tnameFail += 1;
                  tnameCode = tnameCode || e.code || -1;
                  if (videos.length > 2) stopTname = true;
                  throw e;
                }
              },
              TAG_TIMEOUT
            );
            if (info === SKIPPED) return;
            if (info.tname) v.tname = info.tname;
          } catch (e) {
            // 以前这里是裸 catch，分区全空也查不出原因（实测 13250 个视频全空）
            if (!counted) {
              tnameFail += 1;
              tnameCode = tnameCode || e.code || -1;
              if (videos.length > 2) stopTname = true;
            }
          }
        })
      );
      if (tnameFail) {
        errors.push({ code: tnameCode, message: `分区补齐失败 ${tnameFail}/${videos.length} 个（错误码 ${tnameCode}）` });
      }
    }

    if (outOfTime(0)) note('已达本次时间预算，提前返回已取到的数据');

    return { mid, videos, errors, tagFail, tagsSkipped, tids, fans: api.fans?.get(String(mid)) ?? null, elapsed: now() - startedAt };
  };

  /**
   * 补抓：已有数据只补缺口，不重抓全部。
   * @param {object} up 现有记录（含 videos）
   * @param {object} plan planWork() 的结果
   * @param {object} target normalizeTarget() 的结果
   */
  fetchUpVideos.fill = async function (up, plan, target, opts = {}) {
    const startedAt = now();
    const errors = [];
    const budget = opts.budgetMs ?? budgetMs;
    const outOfTime = (reserve = 0) => now() - startedAt + reserve > budget;

    // 深拷贝，避免改到 store 里的对象
    const videos = (up.videos ?? []).map((v) => ({ ...v, tags: [...(v.tags ?? [])] }));
    // 调用方必须把视频本体传进来。摘要说有视频、实际给的空数组，
    // 说明上游只传了摘要（v4 之后 listUps() 不再带 videos）。
    // 这种空结果一旦写回就会把分片覆盖掉，宁可报错也不能静默返回。
    if (!videos.length && (up.videoCount ?? 0) > 0) {
      throw Object.assign(new Error(`补抓缺少视频内容（摘要记 ${up.videoCount} 个），拒绝用空结果覆盖`), { code: -1000 });
    }
    const filled = { list: 0, tags: 0, tname: 0, info: false };
    let tids = Array.isArray(up.tids) ? up.tids : [];

    // 优先走 spaceVideosInfo：它同时带回 list 和分区分布 tids。
    // 老测试里的假 api 可能只实现了 spaceVideos，这里兼容一下。
    const pullInfo = async (id, order, o) =>
      typeof api.spaceVideosInfo === 'function'
        ? api.spaceVideosInfo(id, order, o)
        : { list: await api.spaceVideos(id, order, o), tids: [] };

    /* 0. 补 UP 信息 */
    // 发布时间只能从投稿列表拿（arc/search 的 created）
    if (plan.needPubdate && !outOfTime(3000)) {
      try {
        const info = await runWithTimeout(
          api.limiter,
          (signal) => pullInfo(up.mid, 'pubdate', { ps: Math.max(target.wantVideos, 10), signal }),
          PULL_TIMEOUT
        );
        const list = info.list ?? [];
        if (info.tids?.length) tids = info.tids;
        const byBvid = new Map(videos.map((v) => [v.bvid, v]));
        for (const nv of list) {
          const cur = byBvid.get(nv.bvid);
          if (cur && nv.pubdate && !cur.pubdate) cur.pubdate = nv.pubdate;
        }
        filled.info = true;
      } catch (e) {
        errors.push({ message: `补发布时间失败：${e.message}`, code: e.code });
      }
    }

    // 粉丝数：arc/search 的 card 经常拿不到（实测 1522 个全空），改用专门接口兜底
    if (plan.needFans && !api.fans?.has?.(String(up.mid)) && !outOfTime(2000)) {
      try {
        await runWithTimeout(api.limiter, (signal) => api.relationStat(up.mid, { signal }), TAG_TIMEOUT);
        filled.info = true;
      } catch (e) {
        errors.push({ message: `补粉丝数失败：${e.message}`, code: e.code });
      }
    }

    /* 1. 真正的历史热门池（lite 的热门取自最近 30 个，不可信） */
    if (plan.needList && !outOfTime(2500)) {
      try {
        const info = await runWithTimeout(
          api.limiter,
          (signal) => pullInfo(up.mid, 'click', { ps: target.hotN, signal }),
          PULL_TIMEOUT
        );
        if (info.tids?.length) tids = info.tids;
        const list = info.list ?? [];
        const have = new Set(videos.map((v) => v.bvid));
        for (const v of list) {
          if (have.has(v.bvid)) continue;
          videos.push({ ...v, tags: [], tname: v.tname || '', source: 'hot' });
          have.add(v.bvid);
          filled.list += 1;
        }
      } catch (e) {
        errors.push({ message: `补热门池失败：${e.message}`, code: e.code });
      }
    }

    /* 2. 补标签：只挑没标签的，最多补 plan.needTags 个 */
    if (plan.needTags > 0 && !outOfTime(1500)) {
      const targets = videos.filter((v) => !(Array.isArray(v.tags) && v.tags.length)).slice(0, plan.needTags);
      let tagFail = 0;
      let stop = false;
      await Promise.all(
        targets.map(async (v) => {
          if (stop || outOfTime(1500)) return;
          let counted = false;
          try {
            const tags = await runWithTimeout(
              api.limiter,
              async (signal) => {
                if (stop || outOfTime(1500)) return SKIPPED;
                try {
                  return await api.videoTags(v.bvid, { signal });
                } catch (e) {
                  counted = true;
                  tagFail += 1;
                  if (tagFail >= TAG_FAIL_LIMIT) stop = true;
                  throw e;
                }
              },
              TAG_TIMEOUT
            );
            if (tags === SKIPPED) return;
            v.tags = tags;
            filled.tags += 1;
          } catch (e) {
            if (!counted) {
              tagFail += 1;
              if (tagFail >= TAG_FAIL_LIMIT) stop = true;
            }
            errors.push({ bvid: v.bvid, code: e.code, message: `标签获取失败：${e.message}` });
          }
        })
      );
    }

    /* 3. 补分区 */
    if (plan.needTname && !outOfTime(2000)) {
      const targets = videos.filter((v) => !v.tname).slice(0, 10);
      let stop = false;
      let tnameFail = 0;
      let tnameCode = 0;
      await Promise.all(
        targets.map(async (v) => {
          if (stop || outOfTime(1500)) return;
          let counted = false;
          try {
            const info = await runWithTimeout(
              api.limiter,
              async (signal) => {
                if (stop || outOfTime(1500)) return SKIPPED;
                try {
                  return await api.videoView(v.bvid, { signal });
                } catch (e) {
                  counted = true;
                  tnameFail += 1;
                  tnameCode = tnameCode || e.code || -1;
                  if (targets.length > 2) stop = true;
                  throw e;
                }
              },
              TAG_TIMEOUT
            );
            if (info === SKIPPED) return;
            if (info.tname) {
              v.tname = info.tname;
              filled.tname += 1;
            }
          } catch (e) {
            if (!counted) {
              tnameFail += 1;
              tnameCode = tnameCode || e.code || -1;
              if (targets.length > 2) stop = true;
            }
          }
        })
      );
      if (tnameFail) {
        errors.push({ code: tnameCode, message: `补分区失败 ${tnameFail}/${targets.length} 个（错误码 ${tnameCode}）` });
      }
    }

    return { mid: up.mid, videos, errors, filled, tids, fans: api.fans?.get(String(up.mid)) ?? up.fans ?? null, elapsed: now() - startedAt };
  };

  return fetchUpVideos;
}
