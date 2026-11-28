// test-ipc-api.mjs 的扩展回归用例：入参校验、并发锁、运行态快照、优雅退出与异常落盘

import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export async function runExtraIpcTests({
  dataDir,
  handleApi,
  validateCrawlParams,
  validateWritebackRows,
  createChannelMemo,
  channelMemo,
  crawlSnapshot,
  runtimeSnapshot,
  shutdown,
  handleSigint,
  readBody,
  emergencyFlush,
  eq,
  ok,
}) {
  /* P1-14：写回/抓取/归属入参校验 */
  {
    const expectErr = async (label, fn, re) => {
      let msg = '';
      try {
        await fn();
      } catch (e) {
        msg = e?.message ?? String(e);
      }
      ok(label, !!msg && (!re || re.test(msg)));
    };

    await expectErr('P1-14 assignment 拒绝非数字 mid', () => handleApi('/api/assignment', { mid: 'abc', categories: ['游戏'] }), /mid/);
    await expectErr('P1-14 assignment 拒绝 0 / 负 mid', () => handleApi('/api/assignment', { mid: 0, categories: ['游戏'] }), /mid/);
    await expectErr('P1-14 assignment 拒绝非字符串分类', () => handleApi('/api/assignment', { mid: 1, categories: [123] }), /categories/);

    await expectErr('P1-14 crawl/start 拒绝 concurrency=0', () => handleApi('/api/crawl/start', { concurrency: 0 }), /concurrency/);
    await expectErr('P1-14 crawl/start 拒绝非法 mode', () => handleApi('/api/crawl/start', { mode: 'turbo' }), /mode/);
    await expectErr('P1-14 crawl/start 拒绝非法 scope', () => handleApi('/api/crawl/start', { scope: 'unknown' }), /scope/);
    await expectErr('P1-14 crawl/start 拒绝 recentN+hotN=0', () => handleApi('/api/crawl/start', { recentN: 0, hotN: 0 }), /recentN/);
    await expectErr('P1-14 crawl/start 拒绝负数 gapMs', () => handleApi('/api/crawl/start', { gapMs: -10 }), /gapMs/);
    await expectErr('P1-14 crawl/start 拒绝 ttlHours=-2', () => handleApi('/api/crawl/start', { ttlHours: -2 }), /ttlHours/);
    eq('P1-14 crawl 放行强制重抓哨兵 ttlHours=-1', validateCrawlParams({ ttlHours: -1 }).ttlHours, -1);
    eq('P1-14 空白 gapMs 按缺省处理而非 0', validateCrawlParams({ gapMs: '   ' }).gapMs, undefined);
    await expectErr('P1-14 crawl/plan 同样校验非法参数', () => handleApi('/api/crawl/plan', { mode: 'turbo', ttlHours: -99, limit: 'bad' }), /mode|ttlHours|limit/);
    // N-26：/api/crawl/plan 正常路径必须返回 target / scope / stats / sample（不能抛 ReferenceError: scope is not defined）
    const planDefault = await handleApi('/api/crawl/plan', {});
    eq('N-26 crawl/plan 默认入参返回 scope=auto', planDefault.scope, 'auto');
    eq('N-26 crawl/plan 默认入参返回 target.mode=standard', planDefault.target?.mode, 'standard');
    ok('N-26 crawl/plan 默认入参返回 stats 与 sample 数组', typeof planDefault.stats?.total === 'number' && Array.isArray(planDefault.sample));
    const planExplicit = await handleApi('/api/crawl/plan', { mode: 'full', scope: 'all', ttlHours: -1, limit: 2 });
    eq('N-26 crawl/plan 显式入参原样回传 scope 与 mode', [planExplicit.scope, planExplicit.target?.mode], ['all', 'full']);
    eq('N-26 crawl/plan limit=2 生效', planExplicit.sample.length, 2);

    await expectErr('P1-14 data/refetch 拒绝非法 mid', () => handleApi('/api/data/refetch', { mid: 'bad' }), /mid/);
    await expectErr('P1-14 tids/fill 拒绝负数 gapMs', () => handleApi('/api/tids/fill', { gapMs: -1 }), /gapMs/);

    await expectErr(
      'P1-14 writeback/apply 拒绝畸形 fids',
      () => handleApi('/api/writeback/apply', { rows: [{ category: '游戏', target: 'new', fids: ['bad'] }] }),
      /fids/
    );
    await expectErr(
      'P1-14 writeback/apply 拒绝非法 target',
      () => handleApi('/api/writeback/apply', { rows: [{ category: '游戏', target: 'abc', fids: [1] }] }),
      /target/
    );
    await expectErr(
      'N-24 writeback/apply 拒绝负数 target（-10）',
      () => handleApi('/api/writeback/apply', { rows: [{ category: '特别关注', target: '-10', fids: [1] }] }),
      /target/
    );
    const defGrp = validateWritebackRows([{ category: '默认分组', target: '0', fids: [1] }]);
    eq('N-24 允许 B 站默认分组 target="0"', defGrp[0].target, '0');
    eq('N-24 允许数字 target=0', validateWritebackRows([{ category: '默认分组', target: 0, fids: [1] }])[0].target, '0');
    await expectErr(
      'P1-14 writeback/apply 拒绝跨行重复 fid',
      () =>
        handleApi('/api/writeback/apply', {
          rows: [
            { category: '游戏', target: 'new', fids: [1, 2] },
            { category: '音乐', target: 'new', fids: [2, 3] },
          ],
        }),
      /重复/
    );
    const norm = validateWritebackRows([{ category: '游戏', target: 'new', fids: ['1', 2], count: 999 }]);
    eq('P1-14 validateWritebackRows 规范化 fids 与 count', [norm[0].fids, norm[0].count], [[1, 2], 2]);
  }

  /* P1-19：getChannel 单例防并发竞态 */
  {
    let created = 0;
    const memo = createChannelMemo(async () => {
      created += 1;
      await new Promise((r) => setTimeout(r, 20));
      return { id: created };
    });
    const [a, b, c] = await Promise.all([memo.get(), memo.get(), memo.get()]);
    eq('P1-19 并发 getChannel 只创建一次实例', created, 1);
    ok('P1-19 并发调用拿到同一个实例', a === b && b === c);

    // 创建失败时不能永久缓存失败的 Promise
    let n = 0;
    const flaky = createChannelMemo(async () => {
      n += 1;
      if (n === 1) throw new Error('boot fail');
      return { ok: true };
    });
    let threw = false;
    try {
      await flaky.get();
    } catch {
      threw = true;
    }
    ok('P1-19 首次创建失败会抛出', threw);
    eq('P1-19 失败后下一次调用可重试成功', (await flaky.get()).ok, true);
    eq('P1-19 失败后重试共调用 2 次', n, 2);

    // N-25③：reset() 在 pending 未 settle 时必须用代数 token 丢弃过期实例
    let resolveStale;
    let seq = 0;
    const genMemo = createChannelMemo(() => {
      seq += 1;
      if (seq === 1) return new Promise((r) => (resolveStale = r));
      return Promise.resolve({ fresh: true });
    });
    const staleP = genMemo.get();
    await Promise.resolve();
    genMemo.reset();
    resolveStale({ stale: true });
    await staleP;
    eq('N-25 reset 后过期 pending 不会污染缓存', genMemo.peek(), null);
    eq('N-25 reset 后下一次 get 拿到新实例', (await genMemo.get()).fresh, true);
  }

  /* N-25：并发 ensureChannel 只触发一次 launch，且在 launch 完成前不会提前调 call() */
  {
    let launchCalls = 0;
    let launchDone = false;
    let earlyCallBeforeReady = false;
    channelMemo.use(async () => ({
      launch: async () => {
        launchCalls += 1;
        await new Promise((r) => setTimeout(r, 35));
        launchDone = true;
      },
      call: async (cmd) => {
        if (!launchDone) earlyCallBeforeReady = true;
        if (cmd === 'self') return { isLogin: true, mid: 9, uname: 'tester' };
        if (cmd === 'groups') return [{ tagid: 0, name: '默认分组', count: 1 }];
        return null;
      },
      close: async () => {},
    }));

    const [rStart, rGroups] = await Promise.all([handleApi('/api/channel/start'), handleApi('/api/groups')]);
    eq('N-25 并发 /channel/start + /groups 只调一次 launch', launchCalls, 1);
    eq('N-25 launch 完成前绝不提前调用 ch.call()', earlyCallBeforeReady, false);
    eq('N-25 两条并发请求均成功返回', [rStart.channel.loaded, rGroups.groups.length], [true, 1]);
    channelMemo.reset();
  }

  /* P1-20：/api/tids/fill 检查与置位同步临界区（防并发启动双循环） */
  {
    let tidsCalls = 0;
    channelMemo.use(async () => ({
      launch: async () => {
        await new Promise((r) => setTimeout(r, 30));
      },
      call: async (cmd) => {
        if (cmd === 'self') return { isLogin: true, mid: 9, uname: 'tester' };
        if (cmd === 'upTids') {
          tidsCalls += 1;
          await new Promise((r) => setTimeout(r, 15));
          return { tids: [{ tid: 4, name: '游戏', count: 1 }] };
        }
        return null;
      },
      close: async () => {},
    }));

    const p1 = handleApi('/api/tids/fill', { limit: 1, gapMs: 0 });
    let err2 = '';
    try {
      await handleApi('/api/tids/fill', { limit: 1, gapMs: 0 });
    } catch (e) {
      err2 = e.message;
    }
    ok('P1-20 并发二次调用在 ensureChannel 期间即被拦截', /已经在跑/.test(err2));
    const r1 = await p1;
    eq('P1-20 首次调用正常启动', r1.total, 1);
    for (let i = 0; i < 40; i++) {
      const st = await handleApi('/api/tids/status');
      if (!st.running) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    eq('P1-20 仅执行了一轮后台补分区', tidsCalls, 1);
    eq('P1-20 结束后 running 复位', (await handleApi('/api/tids/status')).running, false);

    channelMemo.use(async () => {
      throw new Error('factory boom');
    });
    let boomErr = '';
    try {
      await handleApi('/api/tids/fill', { limit: 1, gapMs: 0 });
    } catch (e) {
      boomErr = e.message;
    }
    ok('P1-20 通道创建失败会向上抛出', /factory boom/.test(boomErr));
    eq('P1-20 失败后 running 锁已释放', (await handleApi('/api/tids/status')).running, false);

    let stopRaceCalls = 0;
    channelMemo.use(async () => ({
      launch: async () => {
        await new Promise((r) => setTimeout(r, 40));
      },
      call: async (cmd) => {
        if (cmd === 'self') return { isLogin: true, mid: 9, uname: 'tester' };
        if (cmd === 'upTids') {
          stopRaceCalls += 1;
          return { tids: [{ tid: 4, name: '游戏', count: 1 }] };
        }
        return null;
      },
      close: async () => {},
    }));
    const fillP = handleApi('/api/tids/fill', { limit: 2, gapMs: 0 });
    await new Promise((r) => setTimeout(r, 10));
    await handleApi('/api/tids/stop');
    const stopRes = await fillP;
    eq('P1-20 启动期间 stop 中止启动', stopRes.total, 0);
    eq('P1-20 启动期间 stop 后不调用 upTids', stopRaceCalls, 0);
    eq('P1-20 启动期间 stop 后 running 复位', (await handleApi('/api/tids/status')).running, false);
    channelMemo.reset();
  }

  /* P0-8：运行态快照（crawl / tids / writeback）与 shutdown() 全任务优雅退出 */
  {
    ok('P0-8 runtimeSnapshot 与 crawlSnapshot 保持一致导出', runtimeSnapshot === crawlSnapshot);
    const idle = crawlSnapshot();
    eq('P0-8 空闲时快照各运行标志均为 false', [idle.running, idle.tidsRunning, idle.writebackBusy, idle.writebackKind, idle.anyRunning], [false, false, false, null, false]);

    // 1) 补分区运行中：crawlSnapshot 报告 tidsRunning/anyRunning，shutdown 停止循环、等待收尾、落盘并关通道
    let tidsHits = 0;
    let tidsClosed = false;
    channelMemo.use(async () => ({
      launch: async () => {},
      call: async (cmd, payload) => {
        if (cmd === 'self') return { isLogin: true, mid: 9, uname: 'tester' };
        if (cmd === 'upTids') {
          tidsHits += 1;
          await new Promise((r) => setTimeout(r, 70));
          return { tids: [{ tid: 3, name: `分区${payload.mid}`, count: 2 }] };
        }
        return null;
      },
      close: async () => {
        tidsClosed = true;
      },
    }));
    const startedTids = await handleApi('/api/tids/fill', { limit: 2, gapMs: 500 });
    eq('P0-8 补分区待补 2 个 UP', startedTids.total, 2);
    const snapTids = crawlSnapshot();
    eq('P0-8 补分区进行中 crawlSnapshot 报告 tidsRunning 与 anyRunning', [snapTids.tidsRunning, snapTids.tidsTotal, snapTids.anyRunning], [true, 2, true]);
    const t0Tids = Date.now();
    await shutdown();
    ok('P0-8 shutdown 及时停止补分区循环且不撞 3s 上限', Date.now() - t0Tids < 2000 && tidsHits === 1);
    eq('P0-8 shutdown 结束后补分区状态复位且通道关闭', [crawlSnapshot().tidsRunning, crawlSnapshot().anyRunning, tidsClosed], [false, false, true]);
    const diskAfterTids = JSON.parse(readFileSync(join(dataDir, 'db.json'), 'utf8'));
    ok('P0-8 shutdown 触发 store.flush 将补分区进度落盘', Array.isArray(diskAfterTids.ups?.['2']?.tids) && diskAfterTids.ups['2'].tids.length === 1);
    channelMemo.reset();

    // 2) 抓取运行中：crawlSnapshot 报告 running/anyRunning，shutdown 停止 crawler 并等待当前 UP 返回
    let crawlHits = 0;
    let crawlClosed = false;
    channelMemo.use(async () => ({
      launch: async () => {},
      call: async (cmd) => {
        if (cmd === 'self') return { isLogin: true, mid: 9, uname: 'tester' };
        if (cmd === 'upVideos') {
          crawlHits += 1;
          await new Promise((r) => setTimeout(r, 70));
          return { videos: [{ bvid: `BV_S_${crawlHits}`, title: 't', play: 1, pubdate: 0, tname: '', source: 'recent', tags: ['游戏'] }], errors: [] };
        }
        return null;
      },
      close: async () => {
        crawlClosed = true;
      },
    }));
    await handleApi('/api/crawl/start', { limit: 3, ttlHours: -1, mode: 'lite', concurrency: 1, gapMs: 500, scope: 'all' });
    const snapCrawl = crawlSnapshot();
    eq('P0-8 抓取进行中 crawlSnapshot 报告 running 与 anyRunning', [snapCrawl.running, snapCrawl.anyRunning], [true, true]);
    await shutdown();
    eq('P0-8 shutdown 停止抓取且提前结束剩余队列', [crawlSnapshot().running, crawlSnapshot().anyRunning, crawlClosed, crawlHits < 3], [false, false, true, true]);
    channelMemo.reset();

    // 3) 写回运行中：crawlSnapshot 报告 writebackBusy/writebackKind，shutdown 等待在飞批次落盘 writebackLog
    let setGroupFinished = false;
    let wbClosed = false;
    channelMemo.use(async () => ({
      launch: async () => {},
      call: async (cmd) => {
        if (cmd === 'self') return { isLogin: true, mid: 9, uname: 'tester' };
        if (cmd === 'groups') return [{ tagid: 0, name: '默认分组', count: 3 }, { tagid: 101, name: '游戏', count: 0 }];
        if (cmd === 'setGroup') {
          await new Promise((r) => setTimeout(r, 120));
          setGroupFinished = true;
          return { ok: true };
        }
        return null;
      },
      close: async () => {
        wbClosed = true;
      },
    }));
    const wbPromise = handleApi('/api/writeback/apply', {
      rows: [{ category: '游戏', target: '101', fids: [1] }],
    });
    await new Promise((r) => setTimeout(r, 25));
    const snapWb = crawlSnapshot();
    eq('P0-8 写回进行中 crawlSnapshot 报告 writebackBusy / writebackKind / anyRunning', [snapWb.writebackBusy, snapWb.writebackKind, snapWb.anyRunning], [true, 'writeback', true]);
    await shutdown();
    const wbRes = await wbPromise;
    eq('P0-8 shutdown 等待在飞写回批次完成后才关闭通道', [setGroupFinished, wbRes.ok, wbRes.moved, wbClosed], [true, true, 1, true]);
    eq('P0-8 写回结束后运行态锁复位', [crawlSnapshot().writebackBusy, crawlSnapshot().writebackKind, crawlSnapshot().anyRunning], [false, null, false]);
    const diskAfterWb = JSON.parse(readFileSync(join(dataDir, 'db.json'), 'utf8'));
    ok('P0-8 shutdown 前已持久化 writebackLog', Array.isArray(diskAfterWb.writebackLog) && diskAfterWb.writebackLog.length >= 1);
    channelMemo.reset();
  }

  /* P1-21：未启动通道时 SIGINT 不会因 channel=null 抛 TypeError 卡死退出 */
  {
    channelMemo.reset();
    let exitCode = null;
    let exitCalls = 0;
    await handleSigint((code) => {
      exitCode = code;
      exitCalls += 1;
    });
    eq('P1-21 未启动通道时 SIGINT 正常退出码 0', exitCode, 0);
    await handleSigint((code) => {
      exitCode = code;
      exitCalls += 1;
    });
    eq('P1-21 SIGINT 重入只执行一次收尾', exitCalls, 1);
  }

  /* P1-26：readBody 按字节计费、Content-Length 预检、超限立刻 destroy */
  {
    const mkReq = (headers = {}) => {
      const req = new EventEmitter();
      req.headers = headers;
      req.destroyed = false;
      req.destroy = () => {
        req.destroyed = true;
      };
      return req;
    };

    const req1 = mkReq({ 'content-length': '200' });
    let err1 = null;
    try {
      await readBody(req1, 100);
    } catch (e) {
      err1 = e;
    }
    eq('P1-26 Content-Length 超限返回 413', err1?.status, 413);
    eq('P1-26 Content-Length 超限立即 destroy 连接', req1.destroyed, true);

    const req2 = mkReq();
    const p2 = readBody(req2, 100);
    req2.emit('data', Buffer.from(JSON.stringify({ s: '中'.repeat(40) }), 'utf8'));
    let err2 = null;
    try {
      await p2;
    } catch (e) {
      err2 = e;
    }
    eq('P1-26 多字节 UTF-8 按字节超限返回 413', err2?.status, 413);
    eq('P1-26 流式超限立即 destroy 不继续拼接', req2.destroyed, true);

    const req3 = mkReq();
    const p3 = readBody(req3, 1024);
    const raw3 = Buffer.from(JSON.stringify({ name: '中文分类' }), 'utf8');
    req3.emit('data', raw3.subarray(0, 7));
    req3.emit('data', raw3.subarray(7));
    req3.emit('end');
    eq('P1-26 多块 UTF-8 正常拼装解析', await p3, { name: '中文分类' });
  }

  /* P1-25：emergencyFlush 立即同步落盘 */
  {
    await handleApi('/api/assignment', { mid: 3, categories: ['音乐'] });
    const r = emergencyFlush();
    eq('P1-25 emergencyFlush 返回成功', r?.ok, true);
    const disk = JSON.parse(readFileSync(join(dataDir, 'db.json'), 'utf8'));
    eq('P1-25 emergencyFlush 后磁盘立即包含最新归属', disk.assignments?.['3'], ['音乐']);
  }
}
