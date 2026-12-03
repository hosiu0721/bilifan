import type {
  CategoryDef,
  FollowingsMeta,
  MergeStats,
  PortableBundle,
  UpSummary,
  VideoItem,
} from '@bilifan/host-contract';
import { mergeBundle, summarizeVideos } from '@bilifan/core';
import { UPSERT_UP_SQL, upSummaryToParams, type SqlStatement } from './sqlite-schema.js';

export function buildImportStatements(
  current: {
    ups: Array<Record<string, unknown>>;
    followings: FollowingsMeta | null;
    categories: CategoryDef[];
    assignments: Record<string, string[]>;
  },
  bundle: PortableBundle,
  mode: 'merge' | 'replace'
): { stmts: SqlStatement[]; stats: MergeStats } {
  const { data, stats } = mergeBundle(current, bundle, {
    preferNewer: mode !== 'replace',
    overwriteCategories: mode === 'replace',
    overwriteAssignments: mode === 'replace',
    pruneAssignments: true,
  });

  const stmts: SqlStatement[] = [];
  if (mode === 'replace') {
    stmts.push({ sql: 'DELETE FROM ups' }, { sql: 'DELETE FROM up_videos' }, { sql: 'DELETE FROM undo_logs' });
  }
  if (data.followings) {
    stmts.push({
      sql: 'INSERT INTO meta (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json',
      params: [
        'followingsMeta',
        JSON.stringify({
          total: data.followings.total ?? 0,
          pages: data.followings.pages ?? 0,
          ts: data.followings.ts ?? Date.now(),
          ...(data.followings.truncated ? { truncated: true } : {}),
          ...(data.followings.warning ? { warning: data.followings.warning } : {}),
        }),
      ],
    });
  }

  const now = Date.now();
  for (const rec of Object.values(data.ups)) {
    const videos = Array.isArray(rec.videos) ? (rec.videos as VideoItem[]) : [];
    const sum = summarizeVideos(videos);
    const { videos: _drop, ...rest } = rec;
    const summary: UpSummary = { ...(rest as unknown as UpSummary), ...sum };
    stmts.push({ sql: UPSERT_UP_SQL, params: upSummaryToParams(summary) });
    stmts.push({
      sql: `INSERT INTO up_videos (mid, videos_json, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(mid) DO UPDATE SET videos_json = excluded.videos_json, updated_at = excluded.updated_at`,
      params: [Number(rec.mid), JSON.stringify(videos), now],
    });
  }

  stmts.push({ sql: 'DELETE FROM categories' });
  for (const c of data.categories) {
    stmts.push({
      sql: 'INSERT INTO categories (name, keywords_json) VALUES (?, ?)',
      params: [c.name, JSON.stringify([...c.keywords])],
    });
  }

  stmts.push({ sql: 'DELETE FROM assignments' });
  for (const [mid, v] of Object.entries(data.assignments)) {
    const list = Array.isArray(v) ? v : [v];
    stmts.push({
      sql: 'INSERT INTO assignments (mid, categories_json) VALUES (?, ?)',
      params: [mid, JSON.stringify(list)],
    });
  }

  return { stmts, stats };
}
