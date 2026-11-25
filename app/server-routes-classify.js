/**
 * server-routes-classify.js — 分类、手动归属、写回、撤销、导入导出与诊断路由
 */

import { createAccountLock } from './account-lock.js';
import { parsePositiveInt, validateWritebackRows } from './server-helpers.js';

export function createClassifyWritebackRoutes({
  store,
  channelState,
  ensureChannel,
  getChannel,
  buildResults,
  parseCategories,
  extractCandidates,
  categoriesFromSelection,
  buildWritePlan,
  finalize,
  MAX_GROUPS,
  runWriteback,
  runUndo,
  countUndoable,
  pruneUndoLog,
  buildBundle,
  validateBundle,
  mergeBundle,
  log,
}) {
  /** 写回与撤销互斥：两者都改账号，交错执行会把同一个 UP 移错组（N-9） */
  const accountLock = createAccountLock();

  return {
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
      return extractCandidates(ups, { minUpCoverage, maxTags: 30 });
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
      // 可撤销数用 countUndoable 算：-10（特别关注）和非法项不算（N-4）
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

        // 按「处理过的下标」裁剪，并核对日志未被并发写回替换（N-6 / N-7 / N-8）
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
        followings: store.followingsForExport(),
        // 对外格式（bilifan/1）要求带完整 videos，所以这里必须加载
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
          // 必须带视频本体：v4 起主库只有摘要，不带本体会让本地有没有视频恒为 false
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
      Object.assign(channelState, { loaded: true, loggedIn: !!r.loggedIn, error: '' });
      if (r.loggedIn) await ensureChannel();
      return { loggedIn: !!r.loggedIn, mid: r.mid ?? 0 };
    },
  };
}
