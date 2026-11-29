import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createSqliteStorage } from '../src/storage-sqlite.js';
import { createNodeSqliteDriver } from './sqlite-driver.js';

describe('storage-sqlite (real node:sqlite DatabaseSync)', () => {
  it('enables WAL on file DB and rolls back entire batch transaction on error', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bilifan-sqlite-'));
    const file = join(dir, 'bilifan.db');
    const { driver, db, close } = createNodeSqliteDriver(file);
    try {
      const modeRows = await driver.select<{ journal_mode: string }>('PRAGMA journal_mode');
      expect(modeRows[0]?.journal_mode?.toLowerCase()).toBe('wal');

      const storage = createSqliteStorage(driver);
      await storage.setAccount({ mid: 1001, uname: '测试号', face: '' });
      expect((await storage.getAccount())?.mid).toBe(1001);

      // 故意在 batch 第二条 SQL 写非法语法，验证第一条插入完整回滚
      await expect(
        driver.batch([
          { sql: 'INSERT INTO meta (key, value_json) VALUES (?, ?)', params: ['tx_probe', '"should_rollback"'] },
          { sql: 'INSERT INTO non_existent_table_xyz VALUES (1)' },
        ])
      ).rejects.toThrow();

      const probe = db.prepare('SELECT value_json FROM meta WHERE key = ?').all('tx_probe');
      expect(probe).toHaveLength(0);
    } finally {
      close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('syncs followings, guards empty video overwrites (V2-1), and preserves ok status on failUp', async () => {
    const { driver, close } = createNodeSqliteDriver(':memory:');
    try {
      const storage = createSqliteStorage(driver);
      await storage.syncFollowings({ total: 2, pages: 1, ts: 1000 }, [
        { mid: 101, uname: '特关普通组UP', face: 'a.jpg', sign: 'hello', tag: [200, -10] },
        { mid: 102, uname: '普通UP', face: 'b.jpg', sign: 'world', tag: [] },
      ]);

      const list1 = await storage.listUps();
      expect(list1).toHaveLength(2);
      const u101 = list1.find((u) => u.mid === 101)!;
      expect(u101.origTag).toBe(200);
      expect(u101.special).toBe(true);

      // 保存真实视频
      await storage.saveUpVideos(101, {
        videos: [
          { bvid: 'BV1xx', title: '测试视频', play: 100, pubdate: 1700000000, tname: '知识', source: 'recent', tags: ['科普'] },
        ],
        tids: [{ tid: 36, name: '知识', count: 10 }],
        fans: 9999,
        mode: 'standard',
      });
      expect((await storage.getVideos(101)).length).toBe(1);

      // V2-1：非 no-upload 的空视频不能覆盖已有视频
      await storage.saveUpVideos(101, { videos: [], emptyKind: 'blocked' });
      expect((await storage.getVideos(101)).length).toBe(1);
      expect((await storage.listUps()).find((u) => u.mid === 101)?.videoCount).toBe(1);

      // failUp 对已有视频 UP 不破坏 status='ok'
      await storage.failUp(101, '限流 -412', -412);
      const afterFail101 = (await storage.listUps()).find((u) => u.mid === 101)!;
      expect(afterFail101.status).toBe('ok');
      expect(afterFail101.errorCode).toBe(-412);

      // failUp 对无视频 UP 标 fail + blocked
      await storage.failUp(102, '抓取失败', -352);
      const afterFail102 = (await storage.listUps()).find((u) => u.mid === 102)!;
      expect(afterFail102.status).toBe('fail');
      expect(afterFail102.emptyKind).toBe('blocked');

      // 明确 no-upload 允许清空并置 empty
      await storage.saveUpVideos(101, { videos: [], emptyKind: 'no-upload' });
      expect((await storage.getVideos(101)).length).toBe(0);
      expect((await storage.listUps()).find((u) => u.mid === 101)?.status).toBe('empty');

      // 再次同步仅剩 101 → 102 标 removed=true
      await storage.syncFollowings({ total: 1, pages: 1, ts: 2000 }, [
        { mid: 101, uname: '特关普通组UP', face: 'a.jpg', sign: 'hello', tag: [200, -10] },
      ]);
      expect((await storage.listUps()).map((u) => u.mid)).toEqual([101]);
      expect((await storage.listUps({ includeRemoved: true })).length).toBe(2);
    } finally {
      close();
    }
  });

  it('round-trips exportBundle/importBundle with serializeOrigTag and clears undo_logs on replace', async () => {
    const { driver: d1, close: c1 } = createNodeSqliteDriver(':memory:');
    const { driver: d2, close: c2 } = createNodeSqliteDriver(':memory:');
    try {
      const s1 = createSqliteStorage(d1);
      await s1.setAccount({ mid: 9, uname: '导出者', face: '' });
      await s1.syncFollowings({ total: 1, pages: 1, ts: 5000 }, [
        { mid: 301, uname: '双标记UP', face: '', tag: [88, -10] },
      ]);
      await s1.saveUpVideos(301, {
        videos: [{ bvid: 'BV2yy', title: '游戏解说', play: 500, pubdate: 1700001000, tname: '游戏', source: 'hot', tags: ['单机'] }],
        fetchedAt: 6000,
      });
      await s1.setCategories([{ name: '游戏', keywords: ['单机'] }]);
      await s1.setAssignments(301, ['游戏']);

      const bundle = await s1.exportBundle('desktop');
      expect(bundle.followings?.list?.[0]?.tag).toEqual([88, -10]);

      const s2 = createSqliteStorage(d2);
      await s2.setUndoLog([{ fid: 999, tagid: 10 }]);
      await s2.importBundle(bundle, 'replace');

      expect(await s2.getUndoLog()).toEqual([]);
      const imported = await s2.listUpsWithVideos();
      expect(imported).toHaveLength(1);
      expect(imported[0]?.origTag).toBe(88);
      expect(imported[0]?.special).toBe(true);
      expect(imported[0]?.videos[0]?.bvid).toBe('BV2yy');
      expect(await s2.getCategories()).toEqual([{ name: '游戏', keywords: ['单机'] }]);
      expect(await s2.getAssignments()).toEqual({ '301': ['游戏'] });

      // clearAll 清空全部 6 张表
      await s2.clearAll();
      expect(await s2.listUps({ includeRemoved: true })).toEqual([]);
      expect(await s2.getCategories()).toEqual([]);
      expect(await s2.getAssignments()).toEqual({});
      expect(await s2.getAccount()).toBeNull();
      expect(await s2.getGroupSnapshots()).toEqual([]);

      // M6-1：saveGroupSnapshot 仅保留最近 10 份并在 clearAll 后清空
      for (let i = 1; i <= 12; i++) {
        await s2.saveGroupSnapshot({
          schema: 'bilifan-group-snapshot/1',
          createdAt: `2026-11-29T00:00:${String(i).padStart(2, '0')}Z`,
          me: { mid: 9, uname: '导出者', face: '' },
          groups: [{ tagid: 100, name: '游戏', count: i }],
          members: [{ mid: 301, uname: '双标记UP', origTag: 100, special: true }],
        });
      }
      const savedSnaps = await s2.getGroupSnapshots();
      expect(savedSnaps).toHaveLength(10);
      expect(savedSnaps[0]?.createdAt).toBe('2026-11-29T00:00:12Z');
    } finally {
      c1();
      c2();
    }
  });

  it('implements D13/D15/D16 invariants: saveUpFans, upsertFollowings, no-null fans overwrite, no-upload clears error, special=1 & https face', async () => {
    const { driver, close } = createNodeSqliteDriver(':memory:');
    try {
      const storage = createSqliteStorage(driver);
      await storage.syncFollowings({ total: 2, pages: 1, ts: 1000 }, [
        { mid: 501, uname: '特关无组', face: 'http://i0.hdslb.com/501.jpg', tag: [], special: 1 },
        { mid: 502, uname: '失败转无投稿', face: 'javascript:alert(1)', tag: [] },
      ]);

      const ups0 = await storage.listUps();
      const u501 = ups0.find((u) => u.mid === 501)!;
      const u502 = ups0.find((u) => u.mid === 502)!;
      expect(u501.special).toBe(true);
      expect(u501.face).toBe('https://i0.hdslb.com/501.jpg');
      expect(u502.face).toBe('');

      // saveUpFans 仅更新粉丝数，不触碰视频或状态
      await storage.saveUpFans(501, 2048);
      await storage.saveUpFans(501, null);
      const afterFans = (await storage.listUps()).find((u) => u.mid === 501)!;
      expect(afterFans.fans).toBe(2048);
      expect(afterFans.status).toBe('pending');
      expect(afterFans.fetchedAt).toBe(0);

      // saveUpVideos 传 fans: null 不冲掉已有粉丝数
      await storage.saveUpVideos(501, {
        videos: [{ bvid: 'BV501', title: 'v', play: 10, pubdate: 1700000000, tname: '生活', source: 'recent', tags: [] }],
        fans: null,
      });
      expect((await storage.listUps()).find((u) => u.mid === 501)?.fans).toBe(2048);

      // 失败 UP 重抓确认 no-upload 时同步清空旧 error / errorCode
      await storage.failUp(502, '风控限制', -412);
      expect((await storage.listUps()).find((u) => u.mid === 502)?.errorCode).toBe(-412);
      await storage.saveUpVideos(502, { videos: [], emptyKind: 'no-upload', fans: 99 });
      const afterNoUp = (await storage.listUps()).find((u) => u.mid === 502)!;
      expect(afterNoUp.status).toBe('empty');
      expect(afterNoUp.emptyKind).toBe('no-upload');
      expect(afterNoUp.error).toBeNull();
      expect(afterNoUp.errorCode).toBeNull();
      expect(afterNoUp.fans).toBe(99);

      // upsertFollowings 仅增补，绝不将未出现在参数里的 501/502 标成 removed=true
      await storage.upsertFollowings([{ mid: 503, uname: '搜索补入', face: '//i2.hdslb.com/503.jpg', tag: [] }]);
      const afterUpsert = await storage.listUps();
      expect(afterUpsert.map((u) => u.mid).sort((a, b) => a - b)).toEqual([501, 502, 503]);
      expect(afterUpsert.find((u) => u.mid === 503)?.face).toBe('https://i2.hdslb.com/503.jpg');
    } finally {
      close();
    }
  });
});
