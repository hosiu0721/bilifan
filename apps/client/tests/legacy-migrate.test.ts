import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { validateBundle } from '@bilifan/core';
import {
  convertLegacyRawPayload,
  convertLegacyStoreToBundle,
  type LegacyDbShape,
} from '../src/legacy-adapter.js';
import { createSqliteStorage } from '../src/storage-sqlite.js';
import { createNodeSqliteDriver } from './sqlite-driver.js';

describe('legacy Electron store lossless migration -> SQLite (single production path)', () => {
  it('migrates legacy v2 (inline videos), string origTag, and categories without keywords', async () => {
    const legacyV2: LegacyDbShape = {
      schemaVersion: 2,
      account: { mid: 42, uname: '老用户v2', face: '' },
      followings: { total: 1, pages: 1, ts: 1700000000000 },
      ups: {
        '701': {
          mid: 701,
          uname: '内嵌视频UP',
          face: 'f.jpg',
          sign: 's',
          origTag: '55' as unknown as number,
          special: true,
          status: 'ok',
          fetchedAt: 1700000001000,
          videos: [
            { bvid: 'BV1v2', title: '旧版内嵌', play: 20, pubdate: 1699999000, tname: '科技', source: 'recent', tags: ['数码'] },
          ],
        },
      },
      categories: [{ name: '数码' }],
      assignments: { '701': '数码' },
    };

    const bundle = convertLegacyStoreToBundle(legacyV2);
    expect(validateBundle(bundle)).toEqual({ ok: true });
    expect(bundle.categories).toEqual([{ name: '数码', keywords: ['数码'] }]);
    expect(bundle.followings?.list?.[0]?.tag).toEqual([55, -10]);

    const { driver, close } = createNodeSqliteDriver(':memory:');
    try {
      const storage = createSqliteStorage(driver);
      const stats = await storage.importBundle(bundle, 'merge');
      expect(stats.addedUps).toBe(1);
      const ups = await storage.listUpsWithVideos();
      expect(ups[0]?.mid).toBe(701);
      expect(ups[0]?.origTag).toBe(55);
      expect(ups[0]?.special).toBe(true);
      expect(ups[0]?.videos[0]?.bvid).toBe('BV1v2');
      expect(await storage.getAssignments()).toEqual({ '701': ['数码'] });
    } finally {
      close();
    }
  });

  it('migrates legacy v3/v4 via production convertLegacyRawPayload read-only', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bilifan-legacy-v4-'));
    const videosDir = join(dir, 'videos');
    mkdirSync(videosDir, { recursive: true });
    const dbFile = join(dir, 'db.json');
    const vidFile = join(videosDir, '801.json');

    const rawDbStr = JSON.stringify({
      schemaVersion: 4,
      account: { mid: 99, uname: '老用户v4', face: '' },
      followings: { total: 2, pages: 1, ts: 1700000002000 },
      ups: {
        '801': {
          mid: 801,
          uname: '外置分片UP',
          face: '',
          sign: '分片测试',
          origTag: 12,
          special: false,
          status: 'ok',
          videoCount: 1,
          fetchedAt: 1700000003000,
          tids: [{ tid: 17, name: '单机游戏', count: 12 }],
        },
        '802': {
          mid: 802,
          uname: '零投稿UP',
          face: '',
          sign: '',
          origTag: -10,
          special: true,
          status: 'empty',
          emptyKind: 'no-upload',
          videoCount: 0,
          fetchedAt: 1700000004000,
        },
      },
      categories: [{ name: '游戏', keywords: ['单机游戏'] }],
      assignments: { '801': ['游戏'] },
    });
    const rawVidStr = JSON.stringify([
      { bvid: 'BV1v4', title: '艾尔登法环', play: 888, pubdate: 1700000000, tname: '单机游戏', source: 'hot', tags: ['魂系'] },
    ]);
    writeFileSync(dbFile, rawDbStr, 'utf8');
    writeFileSync(vidFile, rawVidStr, 'utf8');

    const { driver, close } = createNodeSqliteDriver(':memory:');
    try {
      const rawDb = JSON.parse(readFileSync(dbFile, 'utf8')) as LegacyDbShape;
      const externalVideos: Record<string, unknown[]> = {
        '801': JSON.parse(readFileSync(vidFile, 'utf8')) as unknown[],
      };
      // 直接覆盖 platform-tauri.ts 使用的同一生产转换入口
      const { bundle, path } = convertLegacyRawPayload({ rawDb, externalVideos, path: dbFile });
      expect(path).toBe(dbFile);
      expect(validateBundle(bundle)).toEqual({ ok: true });

      const storage = createSqliteStorage(driver);
      const stats = await storage.importBundle(bundle, 'merge');
      expect(stats.addedUps).toBe(2);
      const ups = await storage.listUpsWithVideos();
      const u801 = ups.find((u) => u.mid === 801)!;
      const u802 = ups.find((u) => u.mid === 802)!;
      expect(u801.videos[0]?.bvid).toBe('BV1v4');
      expect(u801.tids?.[0]?.name).toBe('单机游戏');
      expect(u802.special).toBe(true);
      expect(u802.emptyKind).toBe('no-upload');

      // 确认原旧目录文件未被修改
      expect(readFileSync(dbFile, 'utf8')).toBe(rawDbStr);
      expect(readFileSync(vidFile, 'utf8')).toBe(rawVidStr);
    } finally {
      close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
