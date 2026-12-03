import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  buildBundleFromRawSqliteRecord,
  createSqliteStorage,
  type SqlDriver,
  type SqliteScopeController,
  type SqlParam,
  type SqlStatement,
} from '../src/storage-sqlite.js';
import type { RawUpRow } from '../src/sqlite-schema.js';
import { bytesToBase64 } from '../src/platform-tauri.js';
import type { StoredAccountEntry } from '@bilifan/host-contract';

/**
 * 在 Node 测试中复刻桌面/Android 多库文件作用域控制器（active_scope.json + bilifan-<uid>.db + 旧库平滑迁移）
 */
function createMultiFileSqliteHarness(dataDir: string): {
  driver: SqlDriver;
  scopeCtrl: SqliteScopeController;
  close: () => void;
} {
  const scopeFile = join(dataDir, 'active_scope.json');
  const dbPathFor = (uid: number) => (uid > 0 ? join(dataDir, `bilifan-${uid}.db`) : join(dataDir, 'bilifan.db'));

  const readScope = (): number => {
    if (!existsSync(scopeFile)) return 0;
    try {
      const parsed = JSON.parse(readFileSync(scopeFile, 'utf8')) as { uid?: number };
      return Number(parsed.uid) > 0 ? Math.trunc(Number(parsed.uid)) : 0;
    } catch {
      return 0;
    }
  };

  const writeScope = (uid: number) => {
    writeFileSync(scopeFile, JSON.stringify({ uid }), 'utf8');
  };

  const openDb = (filePath: string): DatabaseSync => {
    const conn = new DatabaseSync(filePath);
    conn.exec('PRAGMA journal_mode = WAL;');
    conn.exec('PRAGMA synchronous = NORMAL;');
    conn.exec('PRAGMA busy_timeout = 5000;');
    return conn;
  };

  const listScopedUids = (): number[] => {
    return readdirSync(dataDir)
      .map((name) => {
        const m = /^bilifan-(\d+)\.db$/.exec(name);
        return m ? Number(m[1]) : 0;
      })
      .filter((u) => u > 0)
      .sort((a, b) => a - b);
  };

  const inspectDb = (conn: DatabaseSync): { mid: number; uname: string; face: string; activeUps: number; totalUps: number; maxTs: number } => {
    const hasMeta = conn
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='meta'")
      .get();
    let mid = 0;
    let uname = '';
    let face = '';
    let maxTs = 0;
    if (hasMeta) {
      const accRow = conn.prepare("SELECT value_json FROM meta WHERE key='account'").get() as { value_json?: string } | undefined;
      if (accRow?.value_json) {
        const acc = JSON.parse(accRow.value_json) as { mid?: number; uname?: string; face?: string };
        mid = Number(acc.mid) || 0;
        uname = acc.uname ?? '';
        face = acc.face ?? '';
      }
      const fmRow = conn.prepare("SELECT value_json FROM meta WHERE key='followingsMeta'").get() as { value_json?: string } | undefined;
      if (fmRow?.value_json) {
        const fm = JSON.parse(fmRow.value_json) as { ts?: number };
        maxTs = Math.max(maxTs, Number(fm.ts) || 0);
      }
    }
    const hasUps = conn
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ups'")
      .get();
    let totalUps = 0;
    let activeUps = 0;
    if (hasUps) {
      totalUps = Number((conn.prepare('SELECT COUNT(*) AS c FROM ups').get() as { c: number }).c) || 0;
      activeUps = Number((conn.prepare('SELECT COUNT(*) AS c FROM ups WHERE removed = 0').get() as { c: number }).c) || 0;
      const mf = Number((conn.prepare('SELECT COALESCE(MAX(fetched_at), 0) AS m FROM ups').get() as { m: number }).m) || 0;
      maxTs = Math.max(maxTs, mf);
    }
    return { mid, uname, face, activeUps, totalUps, maxTs };
  };

  let activeUid = readScope();
  let db: DatabaseSync | null = openDb(dbPathFor(activeUid));

  const driver: SqlDriver = {
    async select<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T[]> {
      if (!db) throw new Error('DB closed');
      return db.prepare(sql).all(...params) as T[];
    },
    async batch(statements: SqlStatement[]): Promise<void> {
      if (!db || !statements.length) return;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const item of statements) {
          db.prepare(item.sql).run(...(item.params ?? []));
        }
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {}
        throw err;
      }
    },
  };

  const scopeCtrl: SqliteScopeController = {
    async getActiveAccountScope(): Promise<number> {
      return activeUid;
    },
    async switchAccountScope(uid: number): Promise<void> {
      const nextUid = uid > 0 ? Math.trunc(uid) : 0;
      if (nextUid === activeUid && db) {
        writeScope(nextUid);
        return;
      }
      if (db) {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        db.close();
        db = null;
      }
      const targetPath = dbPathFor(nextUid);
      if (nextUid > 0 && !existsSync(targetPath)) {
        const legacyPath = dbPathFor(0);
        const existingScoped = listScopedUids();
        if (existsSync(legacyPath)) {
          const tmp = new DatabaseSync(legacyPath);
          tmp.exec('PRAGMA wal_checkpoint(TRUNCATE);');
          const info = inspectDb(tmp);
          tmp.close();
          if (info.mid === nextUid || (info.mid === 0 && info.totalUps > 0 && existingScoped.length === 0)) {
            copyFileSync(legacyPath, targetPath);
          }
        }
      }
      db = openDb(targetPath);
      activeUid = nextUid;
      writeScope(nextUid);
    },
    async listStoredAccounts(): Promise<StoredAccountEntry[]> {
      const out = new Map<number, StoredAccountEntry>();
      for (const uid of listScopedUids()) {
        const p = dbPathFor(uid);
        const info = uid === activeUid && db ? inspectDb(db) : (() => {
          const tmp = new DatabaseSync(p);
          const i = inspectDb(tmp);
          tmp.close();
          return i;
        })();
        if (!info.mid && info.totalUps === 0) continue;
        out.set(uid, {
          mid: uid,
          uname: info.uname,
          face: info.face,
          upCount: info.activeUps,
          updatedAt: Math.max(Math.trunc(statSync(p).mtimeMs), info.maxTs),
        });
      }
      return [...out.values()].sort((a, b) => b.updatedAt - a.updatedAt);
    },
    async deleteStoredAccount(uid: number): Promise<void> {
      if (uid <= 0) throw new Error('uid must be > 0');
      const removeDbFiles = (base: string) => {
        for (const f of [base, `${base}-wal`, `${base}-shm`]) {
          if (existsSync(f)) rmSync(f, { force: true });
        }
      };
      if (activeUid === uid) {
        if (db) {
          db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
          db.close();
          db = null;
        }
        const others = listScopedUids().filter((u) => u !== uid);
        const nextUid = others[0] ?? 0;
        removeDbFiles(dbPathFor(uid));
        if (existsSync(dbPathFor(0))) {
          const tmp = new DatabaseSync(dbPathFor(0));
          const info = inspectDb(tmp);
          tmp.close();
          if (info.mid === uid) removeDbFiles(dbPathFor(0));
        }
        db = openDb(dbPathFor(nextUid));
        activeUid = nextUid;
        writeScope(nextUid);
      } else {
        removeDbFiles(dbPathFor(uid));
      }
    },
    async getAccountCategories(uid: number) {
      const target = uid > 0 ? Math.trunc(uid) : 0;
      if (target <= 0) return [];
      const readCats = (conn: DatabaseSync) => {
        const has = conn.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='categories'").get();
        if (!has) return [];
        const rows = conn.prepare('SELECT name, keywords_json FROM categories ORDER BY idx ASC').all() as Array<{
          name: string;
          keywords_json: string;
        }>;
        return rows.map((r) => ({
          name: r.name,
          keywords: JSON.parse(r.keywords_json) as string[],
        }));
      };
      if (target === activeUid && db) return readCats(db);
      const p = dbPathFor(target);
      if (!existsSync(p)) return [];
      const tmp = new DatabaseSync(p, { readOnly: true });
      try {
        return readCats(tmp);
      } finally {
        tmp.close();
      }
    },
    async getAccountBundle(uid: number) {
      const target = uid > 0 ? Math.trunc(uid) : 0;
      if (target <= 0) return null;
      const readRaw = (conn: DatabaseSync) => {
        const has = (t: string) =>
          Boolean(conn.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t));
        const metaVal = (k: string) => {
          if (!has('meta')) return null;
          const r = conn.prepare('SELECT value_json FROM meta WHERE key=?').get(k) as { value_json?: string } | undefined;
          return r?.value_json ? JSON.parse(r.value_json) : null;
        };
        const vMap = new Map<number, string>();
        if (has('up_videos')) {
          for (const v of conn.prepare('SELECT mid, videos_json FROM up_videos').all() as Array<{ mid: number; videos_json: string }>) {
            vMap.set(Number(v.mid), v.videos_json);
          }
        }
        const ups = has('ups')
          ? (conn.prepare('SELECT * FROM ups').all() as unknown as RawUpRow[]).map((r) => ({
              ...r,
              videos_json: vMap.get(Number(r.mid)) ?? null,
            }))
          : [];
        const categories = has('categories')
          ? (conn.prepare('SELECT name, keywords_json FROM categories ORDER BY idx ASC').all() as Array<{ name: string; keywords_json: string }>).map(
              (c) => ({ name: c.name, keywords: JSON.parse(c.keywords_json) as string[] })
            )
          : [];
        const assignments: Record<string, string[]> = {};
        if (has('assignments')) {
          for (const a of conn.prepare('SELECT mid, categories_json FROM assignments').all() as Array<{ mid: string; categories_json: string }>) {
            const cats = JSON.parse(a.categories_json) as string[];
            if (cats.length) assignments[a.mid] = cats;
          }
        }
        return buildBundleFromRawSqliteRecord(
          { account: metaVal('account'), followingsMeta: metaVal('followingsMeta'), ups, categories, assignments },
          'test-sqlite'
        );
      };
      if (target === activeUid && db) return readRaw(db);
      const p = dbPathFor(target);
      if (!existsSync(p)) return null;
      const tmp = new DatabaseSync(p, { readOnly: true });
      try {
        return readRaw(tmp);
      } finally {
        tmp.close();
      }
    },
  };

  return {
    driver,
    scopeCtrl,
    close: () => {
      if (db) {
        db.close();
        db = null;
      }
    },
  };
}

describe('M8-1 SQLite multi-account storage scopes & platform helpers', () => {
  it('migrates legacy bilifan.db, isolates per-UID databases, re-runs schema on switch, and deletes accounts cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'bilifan-m8-scopes-'));
    const harness = createMultiFileSqliteHarness(dir);
    try {
      const storage = createSqliteStorage(harness.driver, harness.scopeCtrl);
      expect(await storage.getActiveAccountScope!()).toBe(0);

      // 1. 模拟升级前老版本单库 bilifan.db 已有账号 1001 与分类/关注数据
      await storage.setAccount({ mid: 1001, uname: '主账号Alpha', face: 'http://i0.hdslb.com/alpha.jpg' });
      await storage.syncFollowings({ total: 2, pages: 1, ts: 10000 }, [
        { mid: 201, uname: '科技UP', face: 'a.jpg', tag: [10] },
        { mid: 202, uname: '游戏UP', face: 'b.jpg', tag: [] },
      ]);
      await storage.setCategories([{ name: '科技', keywords: ['数码'] }]);

      // 2. 首次切入 1001：平滑迁移生成 bilifan-1001.db，数据零丢失
      await storage.switchAccountScope!(1001);
      expect(await storage.getActiveAccountScope!()).toBe(1001);
      expect(existsSync(join(dir, 'bilifan-1001.db'))).toBe(true);
      expect((await storage.getAccount())?.uname).toBe('主账号Alpha');
      expect(await storage.listUps()).toHaveLength(2);
      expect(await storage.getCategories()).toEqual([{ name: '科技', keywords: ['数码'] }]);

      // 3. 切换到全新小号 2002：schemaPromise 重置自动建表，且绝不混入 1001 数据
      await storage.switchAccountScope!(2002);
      expect(await storage.getActiveAccountScope!()).toBe(2002);
      expect(await storage.getAccount()).toBeNull();
      expect(await storage.listUps()).toEqual([]);
      expect(await storage.getCategories()).toEqual([]);

      await storage.setAccount({ mid: 2002, uname: '测试小号Beta', face: '//i1.hdslb.com/beta.jpg' });
      await storage.syncFollowings({ total: 1, pages: 1, ts: 20000 }, [
        { mid: 301, uname: '音乐UP', face: 'c.jpg', tag: [] },
      ]);

      // 4. 列出本地已存账号列表，并在活跃库为 2002 时只读读取 1001 的分类标准
      const accounts = await storage.listStoredAccounts!();
      expect(accounts).toHaveLength(2);
      const entry1001 = accounts.find((a) => a.mid === 1001)!;
      const entry2002 = accounts.find((a) => a.mid === 2002)!;
      expect(entry1001.upCount).toBe(2);
      expect(entry2002.upCount).toBe(1);
      expect(await storage.getAccountCategories!(1001)).toEqual([{ name: '科技', keywords: ['数码'] }]);
      const bundle1001 = await storage.getAccountBundle!(1001);
      expect(bundle1001?.ups).toHaveLength(2);
      expect(bundle1001?.categories).toEqual([{ name: '科技', keywords: ['数码'] }]);
      expect(await storage.getActiveAccountScope!()).toBe(2002);

      // 5. 切回 1001 数据完好如初
      await storage.switchAccountScope!(1001);
      expect((await storage.listUps()).map((u) => u.mid)).toEqual([201, 202]);

      // 6. 删除当前活跃 1001 → 自动回退到 2002 且 schema 正常读写
      await storage.deleteStoredAccount!(1001);
      expect(await storage.getActiveAccountScope!()).toBe(2002);
      expect(existsSync(join(dir, 'bilifan-1001.db'))).toBe(false);
      expect((await storage.getAccount())?.mid).toBe(2002);

      // 7. 删除最后一个账号 2002 → 回退到干净的 0 默认库
      await storage.deleteStoredAccount!(2002);
      expect(await storage.getActiveAccountScope!()).toBe(0);
      expect(await storage.getAccount()).toBeNull();
      expect(await storage.listUps()).toEqual([]);
      await expect(storage.deleteStoredAccount!(0)).rejects.toThrow();
    } finally {
      harness.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('encodes large Uint8Array payloads to Base64 without stack overflow', () => {
    const large = new Uint8Array(100_000);
    for (let i = 0; i < large.length; i++) {
      large[i] = i & 0xff;
    }
    const b64 = bytesToBase64(large);
    const decoded = new Uint8Array(Buffer.from(b64, 'base64'));
    expect(decoded.byteLength).toBe(100_000);
    expect(decoded[0]).toBe(0);
    expect(decoded[255]).toBe(255);
    expect(decoded[99_999]).toBe(99_999 & 0xff);
  });
});
