import type {
  AccountInfo,
  CategoryDef,
  EmptyKind,
  FollowingsMeta,
  PortableBundle,
  SaveUpVideosPayload,
  UpRecord,
  UpSummary,
  VideoItem,
} from '@bilifan/host-contract';
import { buildBundle, normalizeAvatarUrl, serializeOrigTag } from './portable.js';

/**
 * storage-rules.ts — 跨端存储唯一业务规则出处（SQLite 与 Dexie 共用）
 */

export const MAX_GROUP_SNAPSHOTS = 10;

export function summarizeVideos(videos: ReadonlyArray<VideoItem>) {
  return {
    videoCount: videos.length,
    taggedCount: videos.filter((v) => Array.isArray(v.tags) && v.tags.length > 0).length,
    missingTname: videos.some((v) => !v.tname),
    hasPubdate: videos.some((v) => Boolean(v.pubdate)),
    latestAt: videos.reduce((m, v) => Math.max(m, Number(v.pubdate) || 0), 0),
  };
}

/** 空视频覆盖保护：非明确无投稿（no-upload）时，绝不拿空数组覆盖已有视频记录 */
export function shouldSkipEmptyVideoOverwrite(
  videos: ReadonlyArray<VideoItem>,
  cur: Pick<UpSummary, 'videoCount'> | null | undefined,
  emptyKind?: EmptyKind
): boolean {
  return !videos.length && (cur?.videoCount ?? 0) > 0 && emptyKind !== 'no-upload';
}

export function buildNextUpSummaryForSave(
  id: number,
  cur: UpSummary | null,
  payload: SaveUpVideosPayload,
  now: number
): UpSummary {
  const videos = payload.videos ?? [];
  const sum = summarizeVideos(videos);
  const base: UpSummary = cur ?? {
    mid: id,
    uname: '',
    face: '',
    sign: '',
    origTag: 0,
    special: false,
    status: 'ok',
    videoCount: 0,
    taggedCount: 0,
    missingTname: false,
    hasPubdate: false,
    latestAt: 0,
    fetchedAt: 0,
  };
  const clearErr = videos.length > 0 || payload.emptyKind === 'no-upload';
  return {
    ...base,
    ...sum,
    fetchedAt: now,
    status: videos.length ? 'ok' : payload.emptyKind === 'no-upload' ? 'empty' : base.status,
    emptyKind: videos.length ? null : (payload.emptyKind ?? base.emptyKind ?? null),
    error: clearErr ? null : (base.error ?? null),
    errorCode: clearErr ? null : (base.errorCode ?? null),
    fans: payload.fans != null ? payload.fans : (base.fans ?? null),
    tids: payload.tids?.length ? payload.tids : base.tids,
    tidsAt: payload.tids?.length ? now : base.tidsAt,
    fetchedMode: payload.mode ?? base.fetchedMode,
    fetchedTagLimit: payload.tagLimit ?? base.fetchedTagLimit,
    fetchedWithTname: payload.withTname ?? base.fetchedWithTname,
  };
}

export function applyFailUpState(cur: UpSummary, message: string, code?: number): UpSummary {
  return {
    ...cur,
    status: cur.videoCount > 0 ? cur.status : 'fail',
    emptyKind: cur.videoCount > 0 ? (cur.emptyKind ?? null) : 'blocked',
    error: message,
    errorCode: code ?? null,
  };
}

export function buildPortableBundlePayload(args: {
  account: AccountInfo | null;
  meta: FollowingsMeta | null;
  upsWithVideos: UpRecord[];
  categories: CategoryDef[];
  assignments: Record<string, string[]>;
  source: string;
}): PortableBundle {
  const { account, meta, upsWithVideos, categories, assignments, source } = args;
  const followings = {
    total: meta?.total ?? upsWithVideos.length,
    pages: meta?.pages ?? 0,
    ts: meta?.ts ?? Date.now(),
    ...(meta?.truncated ? { truncated: true } : {}),
    ...(meta?.warning ? { warning: meta.warning } : {}),
    list: upsWithVideos
      .filter((u) => !u.removed)
      .map((u) => ({
        mid: u.mid,
        uname: u.uname,
        face: normalizeAvatarUrl(u.face),
        sign: u.sign,
        mtime: 0,
        tag: serializeOrigTag(u.origTag, u.special),
        ...(u.special ? { special: 1 } : {}),
      })),
  };
  return buildBundle({
    account,
    followings,
    ups: upsWithVideos as unknown as Array<Record<string, unknown>>,
    categories,
    assignments,
    source,
  });
}
