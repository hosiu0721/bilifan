/**
 * 跨端统一领域模型（@bilifan/host-contract）
 *
 * 扩展端（WXT + Dexie）、桌面端与 Android 端（Tauri v2 + SQLite）共享同一套强类型结构。
 */

export type FetchMode = 'lite' | 'standard' | 'full';
export type CrawlScope = 'auto' | 'new' | 'retry' | 'fill' | 'all';
export type EmptyKind = 'no-upload' | 'blocked' | null;
export type HostKind = 'extension' | 'desktop' | 'android';

export interface AccountInfo {
  mid: number;
  uname: string;
  face: string;
}

export interface RawFollowing {
  mid: number;
  uname: string;
  face: string;
  sign?: string;
  mtime?: number;
  tag?: number | number[] | null;
  special?: number | boolean;
}

export interface FollowingsMeta {
  total: number;
  pages: number;
  ts: number;
  truncated?: boolean;
  warning?: string;
}

export interface TidStat {
  tid: number;
  name: string;
  count: number;
}

export interface VideoItem {
  bvid: string;
  aid?: number;
  title: string;
  play: number;
  pubdate: number;
  cover?: string;
  tname: string;
  typeid?: number;
  source: 'recent' | 'hot';
  tags: string[];
}

export interface UpSummary {
  mid: number;
  uname: string;
  face: string;
  sign: string;
  origTag: number;
  special: boolean;
  fans?: number | null;
  status: string;
  emptyKind?: EmptyKind;
  videoCount: number;
  taggedCount: number;
  missingTname: boolean;
  hasPubdate: boolean;
  latestAt: number;
  fetchedAt: number;
  fetchedMode?: FetchMode | string;
  fetchedTagLimit?: number;
  fetchedWithTname?: boolean;
  tids?: TidStat[];
  tidsAt?: number;
  error?: string | null;
  errorCode?: number | null;
  removed?: boolean;
}

export interface UpRecord extends UpSummary {
  videos: VideoItem[];
}

export interface CategoryDef {
  name: string;
  keywords: string[];
}

export interface VideoHitDetail {
  type: 'tag' | 'tname' | 'title';
  text: string;
}

export interface MatchedVideo {
  bvid: string;
  title: string;
  play: number;
  source: 'recent' | 'hot';
  hit: number;
  hits: VideoHitDetail[];
}

export interface CategoryScore {
  name: string;
  raw: number;
  share: number;
  conf: number;
  matchedTags: string[];
  matchedVideos: MatchedVideo[];
}

export interface ClassifyResult {
  mid: number;
  uname: string;
  face: string;
  primary: string | null;
  secondary: string[];
  status: 'ok' | 'unclassified' | 'nodata';
  scores: CategoryScore[];
  reason: string;
  categories?: string[];
  algoCategories?: string[];
  manual?: boolean;
  gone?: boolean;
  fans?: number | null;
  latestAt?: number;
  videoCount?: number;
}

export interface ClassifyGroup {
  name: string;
  items: ClassifyResult[];
}

export interface BiliRelationTag {
  tagid: number;
  name: string;
  count: number;
}

export interface WritePlanRow {
  category: string;
  count: number;
  fids: number[];
  target: string;
  skip: boolean;
  invalid: boolean;
}

export interface WritePlan {
  rows: WritePlanRow[];
  willCreate: string[];
  afterCount: number;
  overSoftLimit: boolean;
  invalidNames: string[];
  moveCount: number;
  canRun: boolean;
}

export interface UndoEntry {
  fid: number;
  tagid: number;
}

export interface DiagStep {
  name: string;
  ok: boolean;
  detail: string;
  ms: number;
}

export interface NormalizedTarget {
  mode: FetchMode;
  recentN: number;
  hotN: number;
  withTname: boolean;
  tagLimit: number;
  withInfo: boolean;
  wantVideos: number;
}

export interface WorkPlanItem {
  action: 'full' | 'fill' | 'skip';
  reason: string;
  needTags: number;
  needTname: boolean;
  needList: boolean;
  needInfo: boolean;
  needFans: boolean;
  needPubdate: boolean;
}

export interface FetchErrorItem {
  order?: string;
  bvid?: string;
  code?: number;
  message: string;
}

export interface FetchUpOptions {
  recentN?: number;
  hotN?: number;
  withTname?: boolean;
  mode?: FetchMode;
  tagLimit?: number;
  withFans?: boolean;
}

export interface FetchUpResult {
  mid: number;
  videos: VideoItem[];
  errors: FetchErrorItem[];
  emptyKind?: EmptyKind;
  tagFail?: number;
  tagsSkipped?: boolean;
  tids?: TidStat[];
  fans?: number | null;
  elapsed: number;
}

export interface FillUpResult {
  mid: number;
  videos: VideoItem[];
  errors: FetchErrorItem[];
  filled: { list: number; tags: number; tname: number; info: boolean };
  tids: TidStat[];
  fans: number | null;
  elapsed: number;
}

export interface SaveUpVideosPayload {
  videos: VideoItem[];
  emptyKind?: EmptyKind;
  tids?: TidStat[];
  fans?: number | null;
  mode?: FetchMode;
  tagLimit?: number;
  withTname?: boolean;
  fetchedAt?: number;
}

export interface PortableBundle {
  schema: 'bilifan/1';
  exportedAt: string;
  source: string;
  account: AccountInfo | null;
  followings: (FollowingsMeta & { list: RawFollowing[] }) | null;
  ups: Array<
    Partial<Omit<UpRecord, 'mid' | 'videos'>> & {
      mid: number;
      videos: VideoItem[];
    }
  >;
  categories: CategoryDef[];
  assignments: Record<string, string | string[]>;
}

export interface MergeStats {
  addedUps: number;
  updatedUps: number;
  keptUps: number;
  addedVideos: number;
  addedAssignments: number;
  updatedAssignments: number;
  keptAssignments: number;
  prunedAssignments?: number;
  staleAssignmentNames?: string[];
}

export interface GroupSnapshotMember {
  mid: number;
  uname: string;
  origTag: number;
  special: boolean;
}

export interface GroupSnapshot {
  schema: 'bilifan-group-snapshot/1';
  createdAt: string;
  me: AccountInfo | null;
  groups: BiliRelationTag[];
  members: GroupSnapshotMember[];
}

export interface StoredAccountEntry {
  mid: number;
  uname: string;
  face: string;
  upCount: number;
  updatedAt: number;
}

export type ClosePreference = 'ask' | 'minimize' | 'quit';

export interface CloseRequestPayload {
  busy: boolean;
  busyLabel: string;
  hasTray: boolean;
  closePref: ClosePreference;
}
