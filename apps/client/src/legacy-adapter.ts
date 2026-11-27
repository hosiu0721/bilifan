import type { PortableBundle } from '@bilifan/host-contract';
import { buildBundle, parseOrigTag, serializeOrigTag } from '@bilifan/core';

export interface LegacyDbShape {
  schemaVersion?: number;
  account?: { mid?: number; uname?: string; face?: string } | null;
  followings?: { total?: number; pages?: number; ts?: number; list?: Array<Record<string, unknown>> } | null;
  ups?: Record<string, Record<string, unknown>> | Array<Record<string, unknown>>;
  categories?: Array<{ name?: string; keywords?: string[] }>;
  assignments?: Record<string, string | string[]>;
}

/**
 * 将旧版 Electron 桌面端 db.json（v2 内嵌视频 或 v3/v4 外置 videos/<mid>.json）
 * 无损转为标准 bilifan/1 PortableBundle（纯函数，只读输入）。
 */
export function convertLegacyStoreToBundle(
  rawDb: LegacyDbShape,
  loadExternalVideos?: (mid: number) => unknown[] | null
): PortableBundle {
  const rawUps = Array.isArray(rawDb.ups)
    ? rawDb.ups
    : rawDb.ups && typeof rawDb.ups === 'object'
      ? Object.values(rawDb.ups)
      : [];

  const upsWithVideos: Array<Record<string, unknown>> = [];
  for (const item of rawUps) {
    if (!item || typeof item !== 'object') continue;
    const mid = Number(item.mid);
    if (!Number.isFinite(mid) || mid <= 0) continue;

    // v2 内嵌视频优先于空数组；v3/v4 主库不含 videos，则从外部 videos/<mid>.json 读分片
    let videos: unknown[] = Array.isArray(item.videos) ? item.videos : [];
    if (!videos.length && loadExternalVideos) {
      const ext = loadExternalVideos(mid);
      if (Array.isArray(ext) && ext.length) videos = ext;
    }

    const parsed =
      item.origTag != null || item.special != null
        ? { origTag: Number(item.origTag) || 0, special: Boolean(item.special) || Number(item.origTag) === -10 }
        : parseOrigTag(item.tag);

    upsWithVideos.push({
      ...item,
      mid,
      origTag: parsed.origTag,
      special: parsed.special,
      videos,
    });
  }

  const activeList = upsWithVideos
    .filter((u) => !u.removed)
    .map((u) => ({
      mid: Number(u.mid),
      uname: String(u.uname ?? ''),
      face: String(u.face ?? ''),
      sign: String(u.sign ?? ''),
      mtime: 0,
      tag: serializeOrigTag(u.origTag, Boolean(u.special)),
    }));

  const followings = rawDb.followings
    ? {
        total: Number(rawDb.followings.total) || activeList.length,
        pages: Number(rawDb.followings.pages) || 1,
        ts: Number(rawDb.followings.ts) || Date.now(),
        list: activeList,
      }
    : activeList.length
      ? { total: activeList.length, pages: 1, ts: Date.now(), list: activeList }
      : null;

  return buildBundle({
    account: rawDb.account
      ? {
          mid: Number(rawDb.account.mid) || 0,
          uname: String(rawDb.account.uname ?? ''),
          face: String(rawDb.account.face ?? ''),
        }
      : null,
    followings,
    ups: upsWithVideos,
    categories: (rawDb.categories ?? []).map((c) => ({
      name: String(c?.name ?? ''),
      keywords: Array.isArray(c?.keywords) ? c.keywords.map(String) : [String(c?.name ?? '')],
    })),
    assignments: rawDb.assignments ?? {},
    source: 'legacy-electron',
  });
}
