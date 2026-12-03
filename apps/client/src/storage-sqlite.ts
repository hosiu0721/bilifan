import { invoke } from '@tauri-apps/api/core';
import type {
  AccountInfo,
  CategoryDef,
  FollowingsMeta,
  GroupSnapshot,
  MergeStats,
  PortableBundle,
  RawFollowing,
  SaveUpVideosPayload,
  StoragePort,
  StoredAccountEntry,
  TidStat,
  UndoEntry,
  UpRecord,
  UpSummary,
  VideoItem,
} from '@bilifan/host-contract';
import {
  applyFailUpState,
  buildNextUpSummaryForSave,
  buildPortableBundlePayload,
  MAX_GROUP_SNAPSHOTS,
  mergeFollowingSummary,
  normalizeAvatarUrl,
  pruneInvalidAssignments,
  shouldSkipEmptyVideoOverwrite,
} from '@bilifan/core';
import {
  createTauriSqlDriver,
  rowToUpSummary,
  safeParseJson,
  SCHEMA_STATEMENTS,
  UPSERT_UP_SQL,
  upSummaryToParams,
  type RawUpRow,
  type SqlDriver,
  type SqlParam,
  type SqlStatement,
} from './sqlite-schema.js';
import { buildImportStatements } from './sqlite-mappers.js';

export { createTauriSqlDriver, type SqlDriver, type SqlParam, type SqlStatement };

export interface SqliteScopeController {
  getActiveAccountScope(): Promise<number>;
  switchAccountScope(uid: number): Promise<void>;
  listStoredAccounts(): Promise<StoredAccountEntry[]>;
  deleteStoredAccount(uid: number): Promise<void>;
  getAccountCategories?(uid: number): Promise<CategoryDef[]>;
  getAccountBundle?(uid: number): Promise<PortableBundle | null>;
}

interface RawAccountBundleResult {
  account: AccountInfo | null;
  followingsMeta: FollowingsMeta | null;
  ups: Array<RawUpRow & { videos_json?: string | null }>;
  categories: CategoryDef[];
  assignments: Record<string, string[]>;
}

export function buildBundleFromRawSqliteRecord(raw: RawAccountBundleResult, source: string): PortableBundle {
  const acc = raw.account ? { ...raw.account, face: normalizeAvatarUrl(raw.account.face) } : null;
  const upsWithVideos: UpRecord[] = (raw.ups ?? []).map((r) => ({
    ...rowToUpSummary(r),
    videos: safeParseJson<VideoItem[]>(r.videos_json, []),
  }));
  const cats = (raw.categories ?? []).map((c) => ({
    name: String(c.name ?? ''),
    keywords: Array.isArray(c.keywords) ? c.keywords.map(String) : [],
  }));
  return buildPortableBundlePayload({
    account: acc,
    meta: raw.followingsMeta ?? null,
    upsWithVideos,
    categories: cats,
    assignments: raw.assignments ?? {},
    source,
  });
}

export function createTauriScopeController(): SqliteScopeController {
  return {
    getActiveAccountScope: () => invoke<number>('db_get_active_scope'),
    switchAccountScope: (uid: number) =>
      invoke<void>('db_switch_scope', {
        uid: Number.isFinite(Number(uid)) && Number(uid) > 0 ? Math.trunc(Number(uid)) : 0,
      }),
    listStoredAccounts: async () => {
      const list = await invoke<StoredAccountEntry[]>('db_list_accounts');
      return (Array.isArray(list) ? list : []).map((item) => ({
        mid: Number(item.mid) || 0,
        uname: item.uname ?? '',
        face: normalizeAvatarUrl(item.face ?? ''),
        upCount: Number(item.upCount) || 0,
        updatedAt: Number(item.updatedAt) || 0,
      }));
    },
    deleteStoredAccount: (uid: number) =>
      invoke<void>('db_delete_account', { uid: Math.trunc(Number(uid)) }),
    getAccountCategories: async (uid: number) => {
      const target = Number.isFinite(Number(uid)) && Number(uid) > 0 ? Math.trunc(Number(uid)) : 0;
      if (target <= 0) return [];
      const rows = await invoke<CategoryDef[]>('db_get_account_categories', { uid: target });
      return (Array.isArray(rows) ? rows : []).map((r) => ({
        name: String(r.name ?? ''),
        keywords: Array.isArray(r.keywords) ? r.keywords.map(String) : [],
      }));
    },
    getAccountBundle: async (uid: number) => {
      const target = Number.isFinite(Number(uid)) && Number(uid) > 0 ? Math.trunc(Number(uid)) : 0;
      if (target <= 0) return null;
      const raw = await invoke<RawAccountBundleResult | null>('db_get_account_bundle', { uid: target });
      return raw ? buildBundleFromRawSqliteRecord(raw, 'tauri-sqlite') : null;
    },
  };
}

export function createSqliteStorage(
  driver: SqlDriver,
  scopeCtrl: SqliteScopeController = createTauriScopeController()
): StoragePort {
  let schemaPromise: Promise<void> | null = null;

  const ensureReady = (): Promise<void> => {
    if (!schemaPromise) {
      schemaPromise = driver.batch(SCHEMA_STATEMENTS).catch((err) => {
        schemaPromise = null;
        throw err;
      });
    }
    return schemaPromise;
  };

  const getMeta = async <T>(key: string): Promise<T | null> => {
    await ensureReady();
    const rows = await driver.select<{ value_json: string }>('SELECT value_json FROM meta WHERE key = ?', [key]);
    return rows[0] ? safeParseJson<T | null>(rows[0].value_json, null) : null;
  };

  const setMeta = async (key: string, value: unknown): Promise<void> => {
    await ensureReady();
    if (value == null) {
      await driver.batch([{ sql: 'DELETE FROM meta WHERE key = ?', params: [key] }]);
      return;
    }
    await driver.batch([
      {
        sql: 'INSERT INTO meta (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json',
        params: [key, JSON.stringify(value)],
      },
    ]);
  };

  const getUpRow = async (mid: number): Promise<UpSummary | null> => {
    await ensureReady();
    const rows = await driver.select<RawUpRow>('SELECT * FROM ups WHERE mid = ?', [Number(mid)]);
    return rows[0] ? rowToUpSummary(rows[0]) : null;
  };

  return {
    getAccount: async () => {
      const acc = await getMeta<AccountInfo>('account');
      return acc ? { ...acc, face: normalizeAvatarUrl(acc.face) } : null;
    },
    setAccount: (acc) =>
      setMeta('account', acc ? { ...acc, face: normalizeAvatarUrl(acc.face) } : null),
    getFollowingsMeta: () => getMeta<FollowingsMeta>('followingsMeta'),

    async getActiveAccountScope(): Promise<number> {
      return scopeCtrl.getActiveAccountScope();
    },

    async switchAccountScope(uid: number): Promise<void> {
      await scopeCtrl.switchAccountScope(uid);
      schemaPromise = null;
    },

    async listStoredAccounts(): Promise<StoredAccountEntry[]> {
      return scopeCtrl.listStoredAccounts();
    },

    async deleteStoredAccount(uid: number): Promise<void> {
      await scopeCtrl.deleteStoredAccount(uid);
      schemaPromise = null;
    },

    async getAccountCategories(uid: number): Promise<CategoryDef[]> {
      return (await scopeCtrl.getAccountCategories?.(uid)) ?? [];
    },

    async getAccountBundle(uid: number): Promise<PortableBundle | null> {
      return (await scopeCtrl.getAccountBundle?.(uid)) ?? null;
    },

    async syncFollowings(meta: FollowingsMeta, list: RawFollowing[]): Promise<void> {
      await ensureReady();
      const existingRows = await driver.select<RawUpRow>('SELECT * FROM ups');
      const existing = new Map(existingRows.map((r) => [Number(r.mid), rowToUpSummary(r)]));
      const seen = new Set<number>();
      const stmts: SqlStatement[] = [
        {
          sql: 'INSERT INTO meta (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json',
          params: ['followingsMeta', JSON.stringify(meta)],
        },
      ];

      for (const raw of list) {
        const mid = Number(raw.mid);
        if (!Number.isFinite(mid) || mid <= 0) continue;
        seen.add(mid);
        const next = mergeFollowingSummary(raw, existing.get(mid));
        stmts.push({ sql: UPSERT_UP_SQL, params: upSummaryToParams(next) });
      }

      for (const [mid, cur] of existing) {
        if (!seen.has(mid) && !cur.removed) {
          stmts.push({ sql: 'UPDATE ups SET removed = 1 WHERE mid = ?', params: [mid] });
        }
      }

      await driver.batch(stmts);
    },

    async upsertFollowings(list: RawFollowing[]): Promise<void> {
      await ensureReady();
      if (!list.length) return;
      const existingRows = await driver.select<RawUpRow>('SELECT * FROM ups');
      const existing = new Map(existingRows.map((r) => [Number(r.mid), rowToUpSummary(r)]));
      const stmts: SqlStatement[] = [];
      for (const raw of list) {
        const mid = Number(raw.mid);
        if (!Number.isFinite(mid) || mid <= 0) continue;
        const next = mergeFollowingSummary(raw, existing.get(mid), { preserveTagIfMissing: true });
        stmts.push({ sql: UPSERT_UP_SQL, params: upSummaryToParams(next) });
      }
      if (stmts.length) await driver.batch(stmts);
    },

    async listUps({ includeRemoved = false } = {}): Promise<UpSummary[]> {
      await ensureReady();
      const sql = includeRemoved ? 'SELECT * FROM ups' : 'SELECT * FROM ups WHERE removed = 0';
      const rows = await driver.select<RawUpRow>(sql);
      return rows.map(rowToUpSummary);
    },

    async getVideos(mid: number): Promise<VideoItem[]> {
      await ensureReady();
      const rows = await driver.select<{ videos_json: string }>('SELECT videos_json FROM up_videos WHERE mid = ?', [
        Number(mid),
      ]);
      return rows[0] ? safeParseJson<VideoItem[]>(rows[0].videos_json, []) : [];
    },

    async listUpsWithVideos({ includeRemoved = false } = {}): Promise<UpRecord[]> {
      await ensureReady();
      const [upRows, vidRows] = await Promise.all([
        driver.select<RawUpRow>(includeRemoved ? 'SELECT * FROM ups' : 'SELECT * FROM ups WHERE removed = 0'),
        driver.select<{ mid: number; videos_json: string }>('SELECT mid, videos_json FROM up_videos'),
      ]);
      const vidMap = new Map(vidRows.map((r) => [Number(r.mid), safeParseJson<VideoItem[]>(r.videos_json, [])]));
      return upRows.map((r) => {
        const summary = rowToUpSummary(r);
        return { ...summary, videos: vidMap.get(summary.mid) ?? [] };
      });
    },

    async saveUpVideos(mid: number, payload: SaveUpVideosPayload): Promise<void> {
      const id = Number(mid);
      const videos = payload.videos ?? [];
      const now = payload.fetchedAt ?? Date.now();
      const cur = await getUpRow(id);

      // 空视频覆盖保护：非明确 no-upload 时绝不把已有视频清空
      if (shouldSkipEmptyVideoOverwrite(videos, cur, payload.emptyKind)) {
        return;
      }

      const next = buildNextUpSummaryForSave(id, cur, payload, now);
      await driver.batch([
        { sql: UPSERT_UP_SQL, params: upSummaryToParams(next) },
        {
          sql: `INSERT INTO up_videos (mid, videos_json, updated_at) VALUES (?, ?, ?)
                ON CONFLICT(mid) DO UPDATE SET videos_json = excluded.videos_json, updated_at = excluded.updated_at`,
          params: [id, JSON.stringify(videos), now],
        },
      ]);
    },

    async saveUpTids(mid: number, tids: TidStat[]): Promise<void> {
      const cur = await getUpRow(Number(mid));
      if (!cur) return;
      await driver.batch([
        {
          sql: 'UPDATE ups SET tids_json = ?, tids_at = ? WHERE mid = ?',
          params: [tids.length ? JSON.stringify(tids) : null, Date.now(), Number(mid)],
        },
      ]);
    },

    async saveUpFans(mid: number, fans: number | null): Promise<void> {
      await ensureReady();
      if (fans == null || !Number.isFinite(Number(fans))) return;
      await driver.batch([
        {
          sql: 'UPDATE ups SET fans = ? WHERE mid = ?',
          params: [Number(fans), Number(mid)],
        },
      ]);
    },

    async failUp(mid: number, message: string, code?: number): Promise<void> {
      const cur = await getUpRow(Number(mid));
      if (!cur) return;
      const next = applyFailUpState(cur, message, code);
      await driver.batch([
        {
          sql: 'UPDATE ups SET status = ?, empty_kind = ?, error = ?, error_code = ? WHERE mid = ?',
          params: [next.status, next.emptyKind ?? null, next.error ?? null, next.errorCode ?? null, Number(mid)],
        },
      ]);
    },

    async getCategories(): Promise<CategoryDef[]> {
      await ensureReady();
      const rows = await driver.select<{ name: string; keywords_json: string }>(
        'SELECT name, keywords_json FROM categories ORDER BY idx ASC'
      );
      return rows.map((r) => ({ name: r.name, keywords: safeParseJson<string[]>(r.keywords_json, []) }));
    },

    async setCategories(cats: CategoryDef[]): Promise<void> {
      await ensureReady();
      const stmts: SqlStatement[] = [{ sql: 'DELETE FROM categories' }];
      for (const c of cats) {
        stmts.push({
          sql: 'INSERT INTO categories (name, keywords_json) VALUES (?, ?)',
          params: [c.name, JSON.stringify([...c.keywords])],
        });
      }
      await driver.batch(stmts);
    },

    async getAssignments(): Promise<Record<string, string[]>> {
      await ensureReady();
      const rows = await driver.select<{ mid: string; categories_json: string }>(
        'SELECT mid, categories_json FROM assignments'
      );
      return Object.fromEntries(rows.map((r) => [r.mid, safeParseJson<string[]>(r.categories_json, [])]));
    },

    async setAssignments(mid: number, categories: string[]): Promise<void> {
      await ensureReady();
      const key = String(mid);
      const clean = [...new Set(categories.map((s) => s.trim()).filter(Boolean))];
      if (!clean.length) {
        await driver.batch([{ sql: 'DELETE FROM assignments WHERE mid = ?', params: [key] }]);
      } else {
        await driver.batch([
          {
            sql: 'INSERT INTO assignments (mid, categories_json) VALUES (?, ?) ON CONFLICT(mid) DO UPDATE SET categories_json = excluded.categories_json',
            params: [key, JSON.stringify(clean)],
          },
        ]);
      }
    },

    async pruneAssignments(validCategories: CategoryDef[]): Promise<{ pruned: number; staleNames: string[] }> {
      const current = await this.getAssignments();
      const res = pruneInvalidAssignments(current, validCategories, { prune: true });
      const stmts: SqlStatement[] = [{ sql: 'DELETE FROM assignments' }];
      for (const [mid, v] of Object.entries(res.assignments)) {
        const list = Array.isArray(v) ? v : [v];
        stmts.push({
          sql: 'INSERT INTO assignments (mid, categories_json) VALUES (?, ?)',
          params: [mid, JSON.stringify(list)],
        });
      }
      await driver.batch(stmts);
      return { pruned: res.pruned, staleNames: res.staleNames };
    },

    async getUndoLog(): Promise<UndoEntry[]> {
      await ensureReady();
      const rows = await driver.select<{ fid: number; tagid: number }>(
        'SELECT fid, tagid FROM undo_logs ORDER BY idx ASC'
      );
      return rows.map((r) => ({ fid: Number(r.fid), tagid: Number(r.tagid) }));
    },

    async setUndoLog(entries: UndoEntry[]): Promise<void> {
      await ensureReady();
      const stmts: SqlStatement[] = [{ sql: 'DELETE FROM undo_logs' }];
      for (const e of entries) {
        stmts.push({
          sql: 'INSERT INTO undo_logs (fid, tagid) VALUES (?, ?)',
          params: [Number(e.fid), Number(e.tagid)],
        });
      }
      await driver.batch(stmts);
    },

    async getGroupSnapshots(): Promise<GroupSnapshot[]> {
      const list = await getMeta<GroupSnapshot[]>('groupSnapshots');
      return Array.isArray(list) ? list : [];
    },

    async saveGroupSnapshot(snap: GroupSnapshot): Promise<void> {
      const prev = await this.getGroupSnapshots();
      const next = [snap, ...prev].slice(0, MAX_GROUP_SNAPSHOTS);
      await setMeta('groupSnapshots', next);
    },

    async exportBundle(source: string): Promise<PortableBundle> {
      const [account, meta, upsWithVideos, categories, assignments] = await Promise.all([
        this.getAccount(),
        this.getFollowingsMeta(),
        this.listUpsWithVideos({ includeRemoved: true }),
        this.getCategories(),
        this.getAssignments(),
      ]);
      return buildPortableBundlePayload({
        account,
        meta,
        upsWithVideos,
        categories,
        assignments,
        source,
      });
    },

    async importBundle(bundle: PortableBundle, mode: 'merge' | 'replace'): Promise<MergeStats> {
      await ensureReady();
      const current =
        mode === 'replace'
          ? { ups: [], followings: null, categories: [], assignments: {} }
          : {
              ups: (await this.listUpsWithVideos({ includeRemoved: true })) as unknown as Array<Record<string, unknown>>,
              followings: await this.getFollowingsMeta(),
              categories: await this.getCategories(),
              assignments: await this.getAssignments(),
            };
      const { stmts, stats } = buildImportStatements(current, bundle, mode);
      await driver.batch(stmts);
      return stats;
    },

    async clearAll(): Promise<void> {
      await ensureReady();
      await driver.batch([
        { sql: 'DELETE FROM meta' },
        { sql: 'DELETE FROM ups' },
        { sql: 'DELETE FROM up_videos' },
        { sql: 'DELETE FROM categories' },
        { sql: 'DELETE FROM assignments' },
        { sql: 'DELETE FROM undo_logs' },
      ]);
    },
  };
}
