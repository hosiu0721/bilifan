import { invoke } from '@tauri-apps/api/core';
import { normalizeAvatarUrl } from '@bilifan/core';
import type {
  EmptyKind,
  FetchMode,
  TidStat,
  UpSummary,
  VideoItem,
} from '@bilifan/host-contract';

export type SqlParam = string | number | null;

export interface SqlStatement {
  sql: string;
  params?: SqlParam[];
}

export interface SqlDriver {
  select<T = Record<string, unknown>>(sql: string, params?: SqlParam[]): Promise<T[]>;
  batch(statements: SqlStatement[]): Promise<void>;
}

export function createTauriSqlDriver(): SqlDriver {
  return {
    select: <T = Record<string, unknown>>(sql: string, params: SqlParam[] = []) =>
      invoke<T[]>('sql_select', { sql, params }),
    batch: (statements: SqlStatement[]) =>
      invoke<void>('sql_batch', {
        statements: statements.map((s) => ({ sql: s.sql, params: s.params ?? [] })),
      }),
  };
}

export interface RawUpRow {
  mid: number;
  uname: string;
  face: string;
  sign: string;
  orig_tag: number;
  special: number;
  fans: number | null;
  status: string;
  empty_kind: string | null;
  video_count: number;
  tagged_count: number;
  missing_tname: number;
  has_pubdate: number;
  latest_at: number;
  fetched_at: number;
  fetched_mode: string | null;
  fetched_tag_limit: number | null;
  fetched_with_tname: number | null;
  tids_json: string | null;
  tids_at: number | null;
  error: string | null;
  error_code: number | null;
  removed: number;
}

export const SCHEMA_STATEMENTS: SqlStatement[] = [
  {
    sql: `CREATE TABLE IF NOT EXISTS meta (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    )`,
  },
  {
    sql: `CREATE TABLE IF NOT EXISTS ups (
      mid INTEGER PRIMARY KEY,
      uname TEXT NOT NULL,
      face TEXT NOT NULL,
      sign TEXT NOT NULL,
      orig_tag INTEGER NOT NULL,
      special INTEGER NOT NULL,
      fans INTEGER,
      status TEXT NOT NULL,
      empty_kind TEXT,
      video_count INTEGER NOT NULL,
      tagged_count INTEGER NOT NULL,
      missing_tname INTEGER NOT NULL,
      has_pubdate INTEGER NOT NULL,
      latest_at INTEGER NOT NULL,
      fetched_at INTEGER NOT NULL,
      fetched_mode TEXT,
      fetched_tag_limit INTEGER,
      fetched_with_tname INTEGER,
      tids_json TEXT,
      tids_at INTEGER,
      error TEXT,
      error_code INTEGER,
      removed INTEGER NOT NULL DEFAULT 0
    )`,
  },
  { sql: `CREATE INDEX IF NOT EXISTS idx_ups_removed ON ups (removed, status)` },
  {
    sql: `CREATE TABLE IF NOT EXISTS up_videos (
      mid INTEGER PRIMARY KEY,
      videos_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    )`,
  },
  {
    sql: `CREATE TABLE IF NOT EXISTS categories (
      idx INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      keywords_json TEXT NOT NULL
    )`,
  },
  {
    sql: `CREATE TABLE IF NOT EXISTS assignments (
      mid TEXT PRIMARY KEY,
      categories_json TEXT NOT NULL
    )`,
  },
  {
    sql: `CREATE TABLE IF NOT EXISTS undo_logs (
      idx INTEGER PRIMARY KEY AUTOINCREMENT,
      fid INTEGER NOT NULL,
      tagid INTEGER NOT NULL
    )`,
  },
];

export const UPSERT_UP_SQL = `INSERT INTO ups (
  mid, uname, face, sign, orig_tag, special, fans, status, empty_kind,
  video_count, tagged_count, missing_tname, has_pubdate, latest_at, fetched_at,
  fetched_mode, fetched_tag_limit, fetched_with_tname, tids_json, tids_at,
  error, error_code, removed
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(mid) DO UPDATE SET
  uname=excluded.uname, face=excluded.face, sign=excluded.sign,
  orig_tag=excluded.orig_tag, special=excluded.special, fans=excluded.fans,
  status=excluded.status, empty_kind=excluded.empty_kind,
  video_count=excluded.video_count, tagged_count=excluded.tagged_count,
  missing_tname=excluded.missing_tname, has_pubdate=excluded.has_pubdate,
  latest_at=excluded.latest_at, fetched_at=excluded.fetched_at,
  fetched_mode=excluded.fetched_mode, fetched_tag_limit=excluded.fetched_tag_limit,
  fetched_with_tname=excluded.fetched_with_tname, tids_json=excluded.tids_json,
  tids_at=excluded.tids_at, error=excluded.error, error_code=excluded.error_code,
  removed=excluded.removed`;

export function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function summarizeVideos(videos: VideoItem[]) {
  return {
    videoCount: videos.length,
    taggedCount: videos.filter((v) => Array.isArray(v.tags) && v.tags.length > 0).length,
    missingTname: videos.some((v) => !v.tname),
    hasPubdate: videos.some((v) => Boolean(v.pubdate)),
    latestAt: videos.reduce((m, v) => Math.max(m, Number(v.pubdate) || 0), 0),
  };
}

export function rowToUpSummary(r: RawUpRow): UpSummary {
  const out: UpSummary = {
    mid: Number(r.mid),
    uname: r.uname ?? '',
    face: normalizeAvatarUrl(r.face),
    sign: r.sign ?? '',
    origTag: Number(r.orig_tag) || 0,
    special: Boolean(r.special),
    status: (r.status || 'pending') as UpSummary['status'],
    videoCount: Number(r.video_count) || 0,
    taggedCount: Number(r.tagged_count) || 0,
    missingTname: Boolean(r.missing_tname),
    hasPubdate: Boolean(r.has_pubdate),
    latestAt: Number(r.latest_at) || 0,
    fetchedAt: Number(r.fetched_at) || 0,
    removed: Boolean(r.removed),
  };
  if (r.fans != null) out.fans = Number(r.fans);
  if (r.empty_kind != null) out.emptyKind = r.empty_kind as EmptyKind;
  if (r.fetched_mode != null) out.fetchedMode = r.fetched_mode as FetchMode;
  if (r.fetched_tag_limit != null) out.fetchedTagLimit = Number(r.fetched_tag_limit);
  if (r.fetched_with_tname != null) out.fetchedWithTname = Boolean(r.fetched_with_tname);
  const tids = safeParseJson<TidStat[] | null>(r.tids_json, null);
  if (tids && tids.length) out.tids = tids;
  if (r.tids_at != null) out.tidsAt = Number(r.tids_at);
  out.error = r.error ?? null;
  out.errorCode = r.error_code != null ? Number(r.error_code) : null;
  return out;
}

export function upSummaryToParams(u: UpSummary): SqlParam[] {
  return [
    Number(u.mid),
    u.uname ?? '',
    normalizeAvatarUrl(u.face),
    u.sign ?? '',
    Number(u.origTag) || 0,
    u.special ? 1 : 0,
    u.fans != null ? Number(u.fans) : null,
    u.status ?? 'pending',
    u.emptyKind ?? null,
    Number(u.videoCount) || 0,
    Number(u.taggedCount) || 0,
    u.missingTname ? 1 : 0,
    u.hasPubdate ? 1 : 0,
    Number(u.latestAt) || 0,
    Number(u.fetchedAt) || 0,
    u.fetchedMode ?? null,
    u.fetchedTagLimit != null ? Number(u.fetchedTagLimit) : null,
    u.fetchedWithTname != null ? (u.fetchedWithTname ? 1 : 0) : null,
    u.tids?.length ? JSON.stringify(u.tids) : null,
    u.tidsAt != null ? Number(u.tidsAt) : null,
    u.error ?? null,
    u.errorCode != null ? Number(u.errorCode) : null,
    u.removed ? 1 : 0,
  ];
}
