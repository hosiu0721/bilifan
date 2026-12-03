import Dexie, { type Table } from 'dexie';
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
  mergeBundle,
  mergeFollowingSummary,
  normalizeAvatarUrl,
  pruneInvalidAssignments,
  shouldSkipEmptyVideoOverwrite,
  summarizeVideos,
} from '@bilifan/core';

interface MetaRow {
  key: string;
  value: unknown;
}

interface UpVideosRow {
  mid: number;
  videos: VideoItem[];
  updatedAt: number;
}

interface AssignmentRow {
  mid: string;
  categories: string[];
}

class BilifanDexieDb extends Dexie {
  meta!: Table<MetaRow, string>;
  ups!: Table<UpSummary, number>;
  upVideos!: Table<UpVideosRow, number>;
  categories!: Table<CategoryDef & { idx?: number }, number>;
  assignments!: Table<AssignmentRow, string>;
  undoLogs!: Table<UndoEntry & { idx?: number }, number>;

  constructor(name = 'bilifan-v2') {
    super(name);
    this.version(1).stores({
      meta: 'key',
      ups: 'mid, status, fetchedAt, removed',
      upVideos: 'mid, updatedAt',
      categories: '++idx, name',
      assignments: 'mid',
      undoLogs: '++idx, fid',
    });
  }
}

export function createDexieStorage(dbName = 'bilifan-v2'): StoragePort {
  const db = new BilifanDexieDb(dbName);

  const getMeta = async <T>(key: string): Promise<T | null> => {
    const row = await db.meta.get(key);
    return (row?.value as T) ?? null;
  };

  const setMeta = async (key: string, value: unknown): Promise<void> => {
    await db.meta.put({ key, value });
  };

  return {
    getAccount: async () => {
      const acc = await getMeta<AccountInfo>('account');
      return acc ? { ...acc, face: normalizeAvatarUrl(acc.face) } : null;
    },
    setAccount: (acc) =>
      setMeta('account', acc ? { ...acc, face: normalizeAvatarUrl(acc.face) } : null),
    getFollowingsMeta: () => getMeta<FollowingsMeta>('followingsMeta'),

    async syncFollowings(meta: FollowingsMeta, list: RawFollowing[]): Promise<void> {
      const seen = new Set<number>();
      await db.transaction('rw', db.meta, db.ups, async () => {
        await db.meta.put({ key: 'followingsMeta', value: meta });
        const existing = new Map((await db.ups.toArray()).map((u) => [u.mid, u]));
        const toPut: UpSummary[] = [];
        for (const raw of list) {
          const mid = Number(raw.mid);
          if (!Number.isFinite(mid) || mid <= 0) continue;
          seen.add(mid);
          toPut.push(mergeFollowingSummary(raw, existing.get(mid)));
        }
        for (const [mid, cur] of existing) {
          if (!seen.has(mid) && !cur.removed) {
            toPut.push({ ...cur, removed: true });
          }
        }
        await db.ups.bulkPut(toPut);
      });
    },

    async upsertFollowings(list: RawFollowing[]): Promise<void> {
      if (!list.length) return;
      await db.transaction('rw', db.ups, async () => {
        const mids = list.map((r) => Number(r.mid)).filter((m) => Number.isFinite(m) && m > 0);
        if (!mids.length) return;
        const rows = await db.ups.bulkGet(mids);
        const existing = new Map<number, UpSummary>();
        for (const r of rows) {
          if (r) existing.set(r.mid, r);
        }
        const toPut: UpSummary[] = [];
        for (const raw of list) {
          const mid = Number(raw.mid);
          if (!Number.isFinite(mid) || mid <= 0) continue;
          toPut.push(mergeFollowingSummary(raw, existing.get(mid), { preserveTagIfMissing: true }));
        }
        if (toPut.length) await db.ups.bulkPut(toPut);
      });
    },

    async listUps({ includeRemoved = false } = {}): Promise<UpSummary[]> {
      const all = await db.ups.toArray();
      return (includeRemoved ? all : all.filter((u) => !u.removed)).map((u) => ({
        ...u,
        face: normalizeAvatarUrl(u.face),
      }));
    },

    async getVideos(mid: number): Promise<VideoItem[]> {
      const row = await db.upVideos.get(Number(mid));
      return row?.videos ?? [];
    },

    async listUpsWithVideos({ includeRemoved = false } = {}): Promise<UpRecord[]> {
      const [allUps, allVids] = await Promise.all([db.ups.toArray(), db.upVideos.toArray()]);
      const vidMap = new Map(allVids.map((r) => [r.mid, r.videos]));
      return (includeRemoved ? allUps : allUps.filter((u) => !u.removed)).map((u) => ({
        ...u,
        face: normalizeAvatarUrl(u.face),
        videos: vidMap.get(u.mid) ?? [],
      }));
    },

    async saveUpVideos(mid: number, payload: SaveUpVideosPayload): Promise<void> {
      const id = Number(mid);
      const videos = payload.videos ?? [];
      const now = payload.fetchedAt ?? Date.now();
      await db.transaction('rw', db.ups, db.upVideos, async () => {
        const cur = await db.ups.get(id);
        // 空视频覆盖保护：非明确 no-upload 时绝不把已有视频清空
        if (shouldSkipEmptyVideoOverwrite(videos, cur ?? null, payload.emptyKind)) {
          return;
        }
        const next = buildNextUpSummaryForSave(id, cur ?? null, payload, now);
        await db.ups.put(next);
        await db.upVideos.put({ mid: id, videos, updatedAt: now });
      });
    },

    async saveUpTids(mid: number, tids: TidStat[]): Promise<void> {
      const cur = await db.ups.get(Number(mid));
      if (!cur) return;
      await db.ups.put({ ...cur, tids, tidsAt: Date.now() });
    },

    async saveUpFans(mid: number, fans: number | null): Promise<void> {
      if (fans == null || !Number.isFinite(Number(fans))) return;
      const cur = await db.ups.get(Number(mid));
      if (!cur) return;
      await db.ups.put({ ...cur, fans: Number(fans) });
    },

    async failUp(mid: number, message: string, code?: number): Promise<void> {
      const cur = await db.ups.get(Number(mid));
      if (!cur) return;
      await db.ups.put(applyFailUpState(cur, message, code));
    },

    async getCategories(): Promise<CategoryDef[]> {
      const rows = await db.categories.orderBy('idx').toArray();
      return rows.map(({ name, keywords }) => ({ name, keywords }));
    },

    async setCategories(cats: CategoryDef[]): Promise<void> {
      await db.transaction('rw', db.categories, async () => {
        await db.categories.clear();
        if (cats.length) {
          await db.categories.bulkAdd(cats.map((c) => ({ name: c.name, keywords: [...c.keywords] })));
        }
      });
    },

    async getAssignments(): Promise<Record<string, string[]>> {
      const rows = await db.assignments.toArray();
      return Object.fromEntries(rows.map((r) => [r.mid, r.categories]));
    },

    async setAssignments(mid: number, categories: string[]): Promise<void> {
      const key = String(mid);
      const clean = [...new Set(categories.map((s) => s.trim()).filter(Boolean))];
      if (!clean.length) await db.assignments.delete(key);
      else await db.assignments.put({ mid: key, categories: clean });
    },

    async pruneAssignments(validCategories: CategoryDef[]): Promise<{ pruned: number; staleNames: string[] }> {
      const current = await this.getAssignments();
      const res = pruneInvalidAssignments(current, validCategories, { prune: true });
      await db.transaction('rw', db.assignments, async () => {
        await db.assignments.clear();
        const rows: AssignmentRow[] = Object.entries(res.assignments).map(([mid, v]) => ({
          mid,
          categories: Array.isArray(v) ? v : [v],
        }));
        if (rows.length) await db.assignments.bulkPut(rows);
      });
      return { pruned: res.pruned, staleNames: res.staleNames };
    },

    async getUndoLog(): Promise<UndoEntry[]> {
      const rows = await db.undoLogs.orderBy('idx').toArray();
      return rows.map(({ fid, tagid }) => ({ fid, tagid }));
    },

    async setUndoLog(entries: UndoEntry[]): Promise<void> {
      await db.transaction('rw', db.undoLogs, async () => {
        await db.undoLogs.clear();
        if (entries.length) {
          await db.undoLogs.bulkAdd(entries.map((e) => ({ fid: e.fid, tagid: e.tagid })));
        }
      });
    },

    async getGroupSnapshots(): Promise<GroupSnapshot[]> {
      const list = await getMeta<GroupSnapshot[]>('groupSnapshots');
      return Array.isArray(list) ? list : [];
    },

    async saveGroupSnapshot(snap: GroupSnapshot): Promise<void> {
      const prev = await this.getGroupSnapshots();
      await setMeta('groupSnapshots', [snap, ...prev].slice(0, MAX_GROUP_SNAPSHOTS));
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
      const current =
        mode === 'replace'
          ? { ups: [], followings: null, categories: [], assignments: {} }
          : {
              ups: (await this.listUpsWithVideos({ includeRemoved: true })) as unknown as Array<Record<string, unknown>>,
              followings: await this.getFollowingsMeta(),
              categories: await this.getCategories(),
              assignments: await this.getAssignments(),
            };

      const { data, stats } = mergeBundle(current, bundle, {
        preferNewer: mode !== 'replace',
        overwriteCategories: mode === 'replace',
        overwriteAssignments: mode === 'replace',
        pruneAssignments: true,
      });

      await db.transaction(
        'rw',
        [db.meta, db.ups, db.upVideos, db.categories, db.assignments, db.undoLogs],
        async () => {
          if (mode === 'replace') {
            await Promise.all([db.ups.clear(), db.upVideos.clear(), db.undoLogs.clear()]);
          }
        if (data.followings) {
          await db.meta.put({
            key: 'followingsMeta',
            value: {
              total: data.followings.total ?? 0,
              pages: data.followings.pages ?? 0,
              ts: data.followings.ts ?? Date.now(),
              ...(data.followings.truncated ? { truncated: true } : {}),
              ...(data.followings.warning ? { warning: data.followings.warning } : {}),
            },
          });
        }
        const upsToPut: UpSummary[] = [];
        const vidsToPut: UpVideosRow[] = [];
        for (const rec of Object.values(data.ups)) {
          const videos = Array.isArray(rec.videos) ? (rec.videos as VideoItem[]) : [];
          const sum = summarizeVideos(videos);
          const { videos: _drop, ...rest } = rec;
          upsToPut.push({ ...(rest as unknown as UpSummary), ...sum });
          vidsToPut.push({ mid: Number(rec.mid), videos, updatedAt: Date.now() });
        }
        if (upsToPut.length) await db.ups.bulkPut(upsToPut);
        if (vidsToPut.length) await db.upVideos.bulkPut(vidsToPut);

        await db.categories.clear();
        if (data.categories.length) {
          await db.categories.bulkAdd(data.categories.map((c) => ({ name: c.name, keywords: [...c.keywords] })));
        }

        await db.assignments.clear();
        const assignRows: AssignmentRow[] = Object.entries(data.assignments).map(([mid, v]) => ({
          mid,
          categories: Array.isArray(v) ? v : [v],
        }));
        if (assignRows.length) await db.assignments.bulkPut(assignRows);
      });

      return stats;
    },

    async clearAll(): Promise<void> {
      await db.transaction('rw', [db.meta, db.ups, db.upVideos, db.categories, db.assignments, db.undoLogs], async () => {
        await Promise.all([
          db.meta.clear(),
          db.ups.clear(),
          db.upVideos.clear(),
          db.categories.clear(),
          db.assignments.clear(),
          db.undoLogs.clear(),
        ]);
      });
    },
  };
}
