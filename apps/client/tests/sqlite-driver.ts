import { DatabaseSync } from 'node:sqlite';
import type { SqlDriver, SqlParam, SqlStatement } from '../src/storage-sqlite.js';

/**
 * 基于 Node 26 内置真实 node:sqlite (DatabaseSync) 的测试驱动：
 * 启用 WAL + synchronous=NORMAL + busy_timeout=5000，并用 BEGIN IMMEDIATE 保证整批原子事务。
 */
export function createNodeSqliteDriver(dbPath = ':memory:'): { driver: SqlDriver; db: DatabaseSync; close: () => void } {
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA synchronous = NORMAL;');
  }
  db.exec('PRAGMA busy_timeout = 5000;');

  const driver: SqlDriver = {
    async select<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T[]> {
      const stmt = db.prepare(sql);
      return stmt.all(...params) as T[];
    },

    async batch(statements: SqlStatement[]): Promise<void> {
      if (!statements.length) return;
      db.exec('BEGIN IMMEDIATE');
      try {
        for (const item of statements) {
          const stmt = db.prepare(item.sql);
          stmt.run(...(item.params ?? []));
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

  return {
    driver,
    db,
    close: () => db.close(),
  };
}
