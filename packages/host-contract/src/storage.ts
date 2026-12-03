import type {
  AccountInfo,
  CategoryDef,
  FollowingsMeta,
  GroupSnapshot,
  MergeStats,
  PortableBundle,
  RawFollowing,
  SaveUpVideosPayload,
  StoredAccountEntry,
  TidStat,
  UndoEntry,
  UpRecord,
  UpSummary,
  VideoItem,
} from './types.js';

/**
 * 跨端统一本地仓储契约
 *
 * 原生区分摘要查询（listUps）与完整视频查询（getVideos / listUpsWithVideos），
 * 避免列表浏览时加载全量视频，也防止用摘要对象覆盖已存储的视频本体。
 */
export interface StoragePort {
  getAccount(): Promise<AccountInfo | null>;
  setAccount(acc: AccountInfo | null): Promise<void>;
  getFollowingsMeta(): Promise<FollowingsMeta | null>;
  syncFollowings(meta: FollowingsMeta, list: RawFollowing[]): Promise<void>;
  upsertFollowings(list: RawFollowing[]): Promise<void>;
  listUps(opts?: { includeRemoved?: boolean }): Promise<UpSummary[]>;
  getVideos(mid: number): Promise<VideoItem[]>;
  listUpsWithVideos(opts?: { includeRemoved?: boolean }): Promise<UpRecord[]>;
  saveUpVideos(mid: number, payload: SaveUpVideosPayload): Promise<void>;
  saveUpTids(mid: number, tids: TidStat[]): Promise<void>;
  saveUpFans(mid: number, fans: number | null): Promise<void>;
  failUp(mid: number, message: string, code?: number): Promise<void>;
  getCategories(): Promise<CategoryDef[]>;
  setCategories(cats: CategoryDef[]): Promise<void>;
  getAssignments(): Promise<Record<string, string[]>>;
  setAssignments(mid: number, categories: string[]): Promise<void>;
  pruneAssignments(validCategories: CategoryDef[]): Promise<{ pruned: number; staleNames: string[] }>;
  getUndoLog(): Promise<UndoEntry[]>;
  setUndoLog(entries: UndoEntry[]): Promise<void>;
  getGroupSnapshots(): Promise<GroupSnapshot[]>;
  saveGroupSnapshot(snap: GroupSnapshot): Promise<void>;
  exportBundle(source: string): Promise<PortableBundle>;
  importBundle(bundle: PortableBundle, mode: 'merge' | 'replace'): Promise<MergeStats>;
  clearAll(): Promise<void>;
  getActiveAccountScope?(): Promise<number>;
  switchAccountScope?(uid: number): Promise<void>;
  listStoredAccounts?(): Promise<StoredAccountEntry[]>;
  deleteStoredAccount?(uid: number): Promise<void>;
  getAccountCategories?(uid: number): Promise<CategoryDef[]>;
  getAccountBundle?(uid: number): Promise<PortableBundle | null>;
}
