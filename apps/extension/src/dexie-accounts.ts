import Dexie, { type Table } from 'dexie';
import type {
  AccountInfo,
  CategoryDef,
  FollowingsMeta,
  PortableBundle,
  StoredAccountEntry,
  UndoEntry,
  UpRecord,
  UpSummary,
  VideoItem,
} from '@bilifan/host-contract';
import { buildPortableBundlePayload, normalizeAvatarUrl } from '@bilifan/core';

export const ACTIVE_UID_STORAGE_KEY = 'bf_active_uid_v2';
export const STORED_UIDS_STORAGE_KEY = 'bf_stored_uids_v2';

export interface MetaRow {
  key: string;
  value: unknown;
}

export interface UpVideosRow {
  mid: number;
  videos: VideoItem[];
  updatedAt: number;
}

export interface AssignmentRow {
  mid: string;
  categories: string[];
}

export class BilifanDexieDb extends Dexie {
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

export function normalizeScopeUid(uid: unknown): number {
  const n = Number(uid);
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}

export function resolveDexieDbName(baseName: string, uid: number): string {
  return uid > 0 ? `${baseName}-${uid}` : baseName;
}

export function readActiveUidFromLocal(): number {
  try {
    if (typeof localStorage === 'undefined') return 0;
    return normalizeScopeUid(localStorage.getItem(ACTIVE_UID_STORAGE_KEY));
  } catch {
    return 0;
  }
}

export function writeActiveUidToLocal(uid: number): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(ACTIVE_UID_STORAGE_KEY, String(normalizeScopeUid(uid)));
  } catch {
    // 忽略受限环境
  }
}

export function readStoredUidsFromLocal(): number[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(STORED_UIDS_STORAGE_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const set = new Set<number>();
    for (const v of parsed) {
      const id = normalizeScopeUid(v);
      if (id > 0) set.add(id);
    }
    return [...set];
  } catch {
    return [];
  }
}

export function writeStoredUidsToLocal(uids: Iterable<number>): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const clean = [...new Set([...uids].map(normalizeScopeUid).filter((u) => u > 0))];
    localStorage.setItem(STORED_UIDS_STORAGE_KEY, JSON.stringify(clean));
  } catch {
    // 忽略受限环境
  }
}

export function addStoredUidToLocal(uid: number): void {
  const id = normalizeScopeUid(uid);
  if (id <= 0) return;
  const cur = readStoredUidsFromLocal();
  if (!cur.includes(id)) {
    writeStoredUidsToLocal([...cur, id]);
  }
}

export function removeStoredUidFromLocal(uid: number): number[] {
  const id = normalizeScopeUid(uid);
  const next = readStoredUidsFromLocal().filter((u) => u !== id);
  writeStoredUidsToLocal(next);
  return next;
}

async function isDexieDbEmpty(db: BilifanDexieDb): Promise<boolean> {
  const [m, u, c, a] = await Promise.all([
    db.meta.count(),
    db.ups.count(),
    db.categories.count(),
    db.assignments.count(),
  ]);
  return m === 0 && u === 0 && c === 0 && a === 0;
}

/**
 * 首次切入 `uid > 0` 且目标库为空时，检查旧 `'bilifan-v2'` 是否归属该 `uid`（或未绑定但有 `ups` 数据），
 * 无损复制全部 6 张表至 `'bilifan-v2-' + uid`。
 */
export async function maybeMigrateLegacyDexieDb(
  baseName: string,
  targetUid: number,
  targetDb: BilifanDexieDb,
  hasOtherScopedUids: boolean
): Promise<void> {
  if (targetUid <= 0) return;
  if (!(await isDexieDbEmpty(targetDb))) return;
  if (!(await Dexie.exists(baseName))) return;

  const legacyDb = new BilifanDexieDb(baseName);
  try {
    const accRow = await legacyDb.meta.get('account');
    const acc = (accRow?.value as AccountInfo | null) ?? null;
    const legacyMid = normalizeScopeUid(acc?.mid);
    const legacyUpsCount = await legacyDb.ups.count();

    const shouldMigrate =
      legacyMid === targetUid || (legacyMid === 0 && legacyUpsCount > 0 && !hasOtherScopedUids);
    if (!shouldMigrate) return;

    const [metaRows, upRows, videoRows, catRows, assignRows, undoRows] = await Promise.all([
      legacyDb.meta.toArray(),
      legacyDb.ups.toArray(),
      legacyDb.upVideos.toArray(),
      legacyDb.categories.orderBy('idx').toArray(),
      legacyDb.assignments.toArray(),
      legacyDb.undoLogs.orderBy('idx').toArray(),
    ]);

    await targetDb.transaction(
      'rw',
      [
        targetDb.meta,
        targetDb.ups,
        targetDb.upVideos,
        targetDb.categories,
        targetDb.assignments,
        targetDb.undoLogs,
      ],
      async () => {
        if (metaRows.length) await targetDb.meta.bulkPut(metaRows);
        if (upRows.length) await targetDb.ups.bulkPut(upRows);
        if (videoRows.length) await targetDb.upVideos.bulkPut(videoRows);
        if (catRows.length) {
          await targetDb.categories.bulkAdd(
            catRows.map(({ name, keywords }) => ({ name, keywords: [...keywords] }))
          );
        }
        if (assignRows.length) await targetDb.assignments.bulkPut(assignRows);
        if (undoRows.length) {
          await targetDb.undoLogs.bulkAdd(undoRows.map(({ fid, tagid }) => ({ fid, tagid })));
        }
      }
    );
  } finally {
    legacyDb.close();
  }
}

async function inspectSingleDexieDb(
  db: BilifanDexieDb,
  fallbackMid: number
): Promise<StoredAccountEntry | null> {
  const [accRow, fmRow, ups] = await Promise.all([
    db.meta.get('account'),
    db.meta.get('followingsMeta'),
    db.ups.toArray(),
  ]);
  const acc = (accRow?.value as AccountInfo | null) ?? null;
  const fm = (fmRow?.value as FollowingsMeta | null) ?? null;
  const mid = normalizeScopeUid(acc?.mid) || normalizeScopeUid(fallbackMid);
  if (mid <= 0) return null;
  if (!acc && ups.length === 0) return null;

  let maxFetched = 0;
  let activeCount = 0;
  for (const u of ups) {
    if (!u.removed) activeCount++;
    const f = Number(u.fetchedAt) || 0;
    if (f > maxFetched) maxFetched = f;
  }
  const updatedAt = Math.max(maxFetched, Number(fm?.ts) || 0);

  return {
    mid,
    uname: acc?.uname ?? '',
    face: normalizeAvatarUrl(acc?.face ?? ''),
    upCount: activeCount,
    updatedAt,
  };
}

export async function collectDexieStoredAccounts(
  baseName: string,
  activeUid: number,
  activeDb: BilifanDexieDb
): Promise<StoredAccountEntry[]> {
  const uidSet = new Set<number>(readStoredUidsFromLocal());
  if (activeUid > 0) uidSet.add(activeUid);

  try {
    const names = await Dexie.getDatabaseNames();
    const prefix = `${baseName}-`;
    for (const name of names) {
      if (name.startsWith(prefix)) {
        const parsed = normalizeScopeUid(name.slice(prefix.length));
        if (parsed > 0) uidSet.add(parsed);
      }
    }
  } catch {
    // 某些环境不支持 indexedDB.databases() 时依赖 bf_stored_uids_v2
  }

  const byMid = new Map<number, StoredAccountEntry>();
  for (const uid of uidSet) {
    const scopedName = resolveDexieDbName(baseName, uid);
    if (uid === activeUid) {
      const entry = await inspectSingleDexieDb(activeDb, uid);
      if (entry) byMid.set(uid, entry);
      continue;
    }
    if (!(await Dexie.exists(scopedName))) continue;
    const tmp = new BilifanDexieDb(scopedName);
    try {
      const entry = await inspectSingleDexieDb(tmp, uid);
      if (entry) byMid.set(uid, entry);
    } finally {
      tmp.close();
    }
  }

  if (activeUid === 0) {
    const legacyEntry = await inspectSingleDexieDb(activeDb, 0);
    if (legacyEntry && !byMid.has(legacyEntry.mid)) {
      byMid.set(legacyEntry.mid, legacyEntry);
    }
  } else if (await Dexie.exists(baseName)) {
    const tmpLegacy = new BilifanDexieDb(baseName);
    try {
      const legacyEntry = await inspectSingleDexieDb(tmpLegacy, 0);
      if (legacyEntry && !byMid.has(legacyEntry.mid)) {
        byMid.set(legacyEntry.mid, legacyEntry);
      }
    } finally {
      tmpLegacy.close();
    }
  }

  return [...byMid.values()].sort((a, b) => b.updatedAt - a.updatedAt || a.mid - b.mid);
}

export async function clearLegacyIfMatchingUid(baseName: string, targetUid: number): Promise<void> {
  if (targetUid <= 0 || !(await Dexie.exists(baseName))) return;
  let matches = false;
  const tmp = new BilifanDexieDb(baseName);
  try {
    const accRow = await tmp.meta.get('account');
    const acc = (accRow?.value as AccountInfo | null) ?? null;
    matches = normalizeScopeUid(acc?.mid) === targetUid;
  } finally {
    tmp.close();
  }
  if (matches) {
    await Dexie.delete(baseName);
  }
}

async function withReadonlyDexieDb<T>(
  baseName: string,
  activeUid: number,
  activeDb: BilifanDexieDb,
  targetUid: number,
  fallback: T,
  reader: (db: BilifanDexieDb) => Promise<T>
): Promise<T> {
  const uid = normalizeScopeUid(targetUid);
  if (uid <= 0) return fallback;
  if (uid === activeUid) return reader(activeDb);

  const scopedName = resolveDexieDbName(baseName, uid);
  if (await Dexie.exists(scopedName)) {
    const tmp = new BilifanDexieDb(scopedName);
    try {
      return await reader(tmp);
    } finally {
      tmp.close();
    }
  }

  if (activeUid === 0) {
    const accRow = await activeDb.meta.get('account');
    const acc = (accRow?.value as AccountInfo | null) ?? null;
    if (normalizeScopeUid(acc?.mid) === uid) return reader(activeDb);
  } else if (await Dexie.exists(baseName)) {
    const tmpLegacy = new BilifanDexieDb(baseName);
    try {
      const accRow = await tmpLegacy.meta.get('account');
      const acc = (accRow?.value as AccountInfo | null) ?? null;
      if (normalizeScopeUid(acc?.mid) === uid) return await reader(tmpLegacy);
    } finally {
      tmpLegacy.close();
    }
  }
  return fallback;
}

export async function readDexieAccountCategories(
  baseName: string,
  activeUid: number,
  activeDb: BilifanDexieDb,
  targetUid: number
): Promise<CategoryDef[]> {
  return withReadonlyDexieDb(baseName, activeUid, activeDb, targetUid, [], async (db) => {
    const rows = await db.categories.orderBy('idx').toArray();
    return rows.map(({ name, keywords }) => ({ name, keywords: [...(keywords ?? [])] }));
  });
}

export async function readDexieAccountBundle(
  baseName: string,
  activeUid: number,
  activeDb: BilifanDexieDb,
  targetUid: number
): Promise<PortableBundle | null> {
  return withReadonlyDexieDb<PortableBundle | null>(
    baseName,
    activeUid,
    activeDb,
    targetUid,
    null,
    async (db) => {
      const [accRow, metaRow, allUps, allVideos, catRows, assignRows] = await Promise.all([
        db.meta.get('account'),
        db.meta.get('followingsMeta'),
        db.ups.toArray(),
        db.upVideos.toArray(),
        db.categories.orderBy('idx').toArray(),
        db.assignments.toArray(),
      ]);
      const rawAcc = (accRow?.value as AccountInfo | null) ?? null;
      const account = rawAcc ? { ...rawAcc, face: normalizeAvatarUrl(rawAcc.face) } : null;
      const meta = (metaRow?.value as FollowingsMeta | null) ?? null;
      const vMap = new Map(allVideos.map((v) => [Number(v.mid), v.videos]));
      const upsWithVideos: UpRecord[] = allUps.map((u) => ({
        ...u,
        face: normalizeAvatarUrl(u.face),
        videos: vMap.get(Number(u.mid)) ?? [],
      }));
      const categories = catRows.map(({ name, keywords }) => ({ name, keywords: [...(keywords ?? [])] }));
      const assignments: Record<string, string[]> = {};
      for (const a of assignRows) {
        if (a.categories?.length) assignments[a.mid] = a.categories;
      }
      return buildPortableBundlePayload({
        account,
        meta,
        upsWithVideos,
        categories,
        assignments,
        source: 'extension-dexie',
      });
    }
  );
}
