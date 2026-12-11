import { watch, type Ref } from 'vue';
import type { CrawlScope, FetchMode } from '@bilifan/host-contract';
import type { ClassifyScope } from './classifierHelpers.js';

export const UI_PREFS_KEY = 'bf_ui_prefs_v1';

export type CrawlSpeed = 'safe' | 'normal' | 'fast';
export type GoneMode = 'group' | 'last';
export type ResultSortBy = 'conf' | 'fans' | 'latest' | 'name';
export type WebAiExportScope = 'unclassified' | 'all' | 'filtered' | 'selected';

export interface UiPreferences {
  // 步骤 1：抓取配置（明确不包含 limit）
  mode: FetchMode;
  scope: CrawlScope;
  speed: CrawlSpeed;
  recentN: number;
  hotN: number;
  ttlHours: number;
  withInfo: boolean;
  withTname: boolean;
  // 步骤 3：分类标准
  threshold: number;
  multi: boolean;
  classifyScope: ClassifyScope;
  keepBase: boolean;
  textEditMode: boolean;
  // 步骤 4：结果页与网页 AI
  goneMode: GoneMode;
  sortBy: ResultSortBy;
  desc: boolean;
  exportScope: WebAiExportScope;
  shardSize: number;
}

export const DEFAULT_UI_PREFERENCES: UiPreferences = {
  mode: 'standard',
  scope: 'auto',
  speed: 'normal',
  recentN: 5,
  hotN: 5,
  ttlHours: 0,
  withInfo: true,
  withTname: false,
  threshold: 0.3,
  multi: true,
  classifyScope: 'all',
  keepBase: true,
  textEditMode: false,
  goneMode: 'group',
  sortBy: 'conf',
  desc: true,
  exportScope: 'unclassified',
  shardSize: 80,
};

const VALID_MODES = new Set<FetchMode>(['lite', 'standard', 'full']);
const VALID_SCOPES = new Set<CrawlScope>(['auto', 'new', 'retry', 'fill', 'all']);
const VALID_SPEEDS = new Set<CrawlSpeed>(['safe', 'normal', 'fast']);
const VALID_TTL_HOURS = new Set<number>([0, 1, 6, 24]);
const VALID_CLASSIFY_SCOPES_ON_BOOT = new Set<ClassifyScope>(['all', 'unclassified']);
const VALID_CLASSIFY_SCOPES_ALL = new Set<ClassifyScope>(['all', 'unclassified', 'orig-group', 'selected']);
const VALID_GONE_MODES = new Set<GoneMode>(['group', 'last']);
const VALID_SORT_BY = new Set<ResultSortBy>(['conf', 'fans', 'latest', 'name']);
const VALID_EXPORT_SCOPES_ON_BOOT = new Set<WebAiExportScope>(['unclassified', 'all', 'filtered']);
const VALID_EXPORT_SCOPES_ALL = new Set<WebAiExportScope>(['unclassified', 'all', 'filtered', 'selected']);

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function clampThreshold(raw: unknown, fallback: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const clamped = Math.max(0.1, Math.min(0.9, n));
  return Math.round(clamped * 100) / 100;
}

function pickEnum<T extends string>(raw: unknown, allowed: ReadonlySet<T>, fallback: T): T {
  return typeof raw === 'string' && allowed.has(raw as T) ? (raw as T) : fallback;
}

function pickBool(raw: unknown, fallback: boolean): boolean {
  return typeof raw === 'boolean' ? raw : fallback;
}

function normalizePreferences(
  raw: Record<string, unknown>,
  options: { applyBootFallbacks: boolean }
): UiPreferences {
  const ttlNum = Number(raw.ttlHours);
  const classifyAllowed = options.applyBootFallbacks
    ? VALID_CLASSIFY_SCOPES_ON_BOOT
    : VALID_CLASSIFY_SCOPES_ALL;
  const exportAllowed = options.applyBootFallbacks
    ? VALID_EXPORT_SCOPES_ON_BOOT
    : VALID_EXPORT_SCOPES_ALL;

  return {
    mode: pickEnum(raw.mode, VALID_MODES, DEFAULT_UI_PREFERENCES.mode),
    scope: pickEnum(raw.scope, VALID_SCOPES, DEFAULT_UI_PREFERENCES.scope),
    speed: pickEnum(raw.speed, VALID_SPEEDS, DEFAULT_UI_PREFERENCES.speed),
    recentN: clampInt(raw.recentN, 1, 20, DEFAULT_UI_PREFERENCES.recentN),
    hotN: clampInt(raw.hotN, 1, 20, DEFAULT_UI_PREFERENCES.hotN),
    ttlHours: Number.isFinite(ttlNum) && VALID_TTL_HOURS.has(ttlNum) ? ttlNum : DEFAULT_UI_PREFERENCES.ttlHours,
    withInfo: pickBool(raw.withInfo, DEFAULT_UI_PREFERENCES.withInfo),
    withTname: pickBool(raw.withTname, DEFAULT_UI_PREFERENCES.withTname),
    threshold: clampThreshold(raw.threshold, DEFAULT_UI_PREFERENCES.threshold),
    multi: pickBool(raw.multi, DEFAULT_UI_PREFERENCES.multi),
    classifyScope: pickEnum(raw.classifyScope, classifyAllowed, 'all'),
    keepBase: pickBool(raw.keepBase, DEFAULT_UI_PREFERENCES.keepBase),
    textEditMode: pickBool(raw.textEditMode, DEFAULT_UI_PREFERENCES.textEditMode),
    goneMode: pickEnum(raw.goneMode, VALID_GONE_MODES, DEFAULT_UI_PREFERENCES.goneMode),
    sortBy: pickEnum(raw.sortBy, VALID_SORT_BY, DEFAULT_UI_PREFERENCES.sortBy),
    desc: pickBool(raw.desc, DEFAULT_UI_PREFERENCES.desc),
    exportScope: pickEnum(raw.exportScope, exportAllowed, 'unclassified'),
    shardSize: clampInt(raw.shardSize, 40, 120, DEFAULT_UI_PREFERENCES.shardSize),
  };
}

function readRawObject(): Record<string, unknown> {
  try {
    if (typeof globalThis.localStorage === 'undefined') return {};
    const text = globalThis.localStorage.getItem(UI_PREFS_KEY);
    if (!text) return {};
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/** 读取全局 UI 偏好；对每个字段做白名单/范围校验，并对临时性范围（selected / orig-group）做启动回退 */
export function readUiPreferences(): UiPreferences {
  return normalizePreferences(readRawObject(), { applyBootFallbacks: true });
}

/** 安全合并写入部分偏好（明确剥离 limit 等非持久化字段，捕获存储受限异常） */
export function updateUiPreferences(patch: Partial<UiPreferences>): UiPreferences {
  const current = normalizePreferences(readRawObject(), { applyBootFallbacks: false });
  const merged = normalizePreferences(
    { ...current, ...patch } as Record<string, unknown>,
    { applyBootFallbacks: false }
  );
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      globalThis.localStorage.setItem(UI_PREFS_KEY, JSON.stringify(merged));
    }
  } catch {
    /* localStorage 受限或配额满时静默降级 */
  }
  return merged;
}

export function initCrawlConfigFromPrefs() {
  const p = readUiPreferences();
  return {
    scope: p.scope,
    mode: p.mode,
    speed: p.speed,
    recentN: p.recentN,
    hotN: p.hotN,
    limit: 0, // D43: limit 明确不持久化，重启后保持为 0
    ttlHours: p.ttlHours,
    withInfo: p.withInfo,
    withTname: p.withTname,
  };
}

export function watchCrawlConfigPrefs(config: {
  scope: CrawlScope;
  mode: FetchMode;
  speed: CrawlSpeed;
  recentN: number;
  hotN: number;
  ttlHours: number;
  withInfo: boolean;
  withTname: boolean;
}): void {
  watch(
    () => [
      config.scope,
      config.mode,
      config.speed,
      config.recentN,
      config.hotN,
      config.ttlHours,
      config.withInfo,
      config.withTname,
    ],
    () => {
      updateUiPreferences({
        scope: config.scope,
        mode: config.mode,
        speed: config.speed,
        recentN: config.recentN,
        hotN: config.hotN,
        ttlHours: config.ttlHours,
        withInfo: config.withInfo,
        withTname: config.withTname,
      });
    }
  );
}

export function watchClassifierPrefs(refs: {
  threshold: Ref<number>;
  multi: Ref<boolean>;
  goneMode: Ref<GoneMode>;
  classifyScope: Ref<ClassifyScope>;
  keepBase: Ref<boolean>;
}): void {
  watch(
    [refs.threshold, refs.multi, refs.goneMode, refs.classifyScope, refs.keepBase],
    ([threshold, multi, goneMode, classifyScope, keepBase]) => {
      updateUiPreferences({ threshold, multi, goneMode, classifyScope, keepBase });
    }
  );
}
