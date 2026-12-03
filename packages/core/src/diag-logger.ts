/**
 * 跨重启脱敏环形诊断日志器（@bilifan/core）
 *
 * - 默认持久化于本机 `localStorage` 键 `bf_diag_ring_log_v1`（上限 500 条），支持注入自定义 KV 存储
 * - 写入与导出双层强制擦除 Cookie / CSRF / Bearer / sk-* / apiKey 等敏感凭据
 */

import { formatExportTimestamp } from './export-utils.js';

export const DIAG_LOG_STORAGE_KEY = 'bf_diag_ring_log_v1';
export const DEFAULT_DIAG_LOG_LIMIT = 500;

export type DiagLogLevel = 'info' | 'ok' | 'warn' | 'err';

export interface DiagLogEntry {
  ts: string;
  level: DiagLogLevel;
  scope: string;
  message: string;
  code?: number | string;
}

export interface DiagLogInput {
  level: DiagLogLevel;
  scope: string;
  message: string;
  code?: number | string;
  ts?: string | Date;
}

export interface DiagKvStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem?(key: string): void;
}

export interface DiagLoggerOptions {
  store?: DiagKvStore | null;
  key?: string;
  maxEntries?: number;
}

export interface DiagReportHeader {
  version: string;
  host: string;
  accountUid?: number | null;
  exportedAt?: Date;
}

const memoryFallback = new Map<string, string>();

const fallbackKvStore: DiagKvStore = {
  getItem: (k) => memoryFallback.get(k) ?? null,
  setItem: (k, v) => {
    memoryFallback.set(k, v);
  },
  removeItem: (k) => {
    memoryFallback.delete(k);
  },
};

function resolveStore(custom?: DiagKvStore | null): DiagKvStore {
  if (custom) return custom;
  try {
    if (typeof globalThis !== 'undefined' && globalThis.localStorage) {
      return globalThis.localStorage;
    }
  } catch {
    // 沙箱或受限环境无 localStorage 访问权限时自动降级内存存储
  }
  return fallbackKvStore;
}

/**
 * 强制擦除文本中的 Cookie、CSRF、Bearer Token、OpenAI/BYOK `sk-*` 密钥与 `apiKey` 键值对
 */
export function sanitizeDiagText(raw: string): string {
  if (!raw) return '';
  let out = String(raw);

  // 1. Authorization: Bearer <token>
  out = out.replace(
    /\b(Authorization\s*:\s*Bearer\s+)[^\s"',;}\]]+/gi,
    '$1[REDACTED]'
  );
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g, 'Bearer [REDACTED]');

  // 2. sk-* 风格 API 密钥
  out = out.replace(/\bsk-[A-Za-z0-9_-]{10,}/g, '[REDACTED]');

  // 3. JSON / 对象键值对中的敏感字段（保留引号结构）
  out = out.replace(
    /(["']?(?:apiKey|api_key|SESSDATA|bili_jct|DedeUserID__ckMd5|bili_ticket|csrf|csrf_token|access_token|refresh_token|replySecret|callNonce)["']?\s*:\s*)(?:"[^"]*"|'[^']*'|[^\s,}\]]+)/gi,
    (_m, prefix: string) => `${prefix}"[REDACTED]"`
  );

  // 4. Cookie / Query / Form 键值对（如 SESSDATA=xxx; bili_jct=yyy）
  out = out.replace(
    /\b(SESSDATA|bili_jct|DedeUserID__ckMd5|bili_ticket|csrf|csrf_token|access_token|refresh_token|api_key|apiKey)\s*=\s*[^\s;&"',}\]]+/gi,
    '$1=[REDACTED]'
  );

  return out;
}

function isValidLevel(val: unknown): val is DiagLogLevel {
  return val === 'info' || val === 'ok' || val === 'warn' || val === 'err';
}

function readStoredEntries(store: DiagKvStore, key: string): DiagLogEntry[] {
  try {
    const raw = store.getItem(key);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const entries: DiagLogEntry[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      if (typeof rec.ts !== 'string' || !isValidLevel(rec.level)) continue;
      const entry: DiagLogEntry = {
        ts: rec.ts,
        level: rec.level,
        scope: sanitizeDiagText(typeof rec.scope === 'string' ? rec.scope : 'app'),
        message: sanitizeDiagText(typeof rec.message === 'string' ? rec.message : ''),
      };
      if (typeof rec.code === 'number' || typeof rec.code === 'string') {
        entry.code = typeof rec.code === 'string' ? sanitizeDiagText(rec.code) : rec.code;
      }
      entries.push(entry);
    }
    return entries;
  } catch {
    return [];
  }
}

function writeStoredEntries(store: DiagKvStore, key: string, entries: DiagLogEntry[]): void {
  try {
    store.setItem(key, JSON.stringify(entries));
  } catch {
    // localStorage 满额或只读时忽略，绝不阻断主业务流
  }
}

function normalizeTs(ts?: string | Date): string {
  if (ts instanceof Date) {
    return formatExportTimestamp(ts);
  }
  if (typeof ts === 'string' && ts.trim()) {
    return ts.trim();
  }
  return formatExportTimestamp(new Date());
}

export function appendDiagLog(input: DiagLogInput, opts?: DiagLoggerOptions): DiagLogEntry {
  const store = resolveStore(opts?.store);
  const key = opts?.key ?? DIAG_LOG_STORAGE_KEY;
  const limit = Math.max(1, Math.trunc(opts?.maxEntries ?? DEFAULT_DIAG_LOG_LIMIT));

  const entry: DiagLogEntry = {
    ts: normalizeTs(input.ts),
    level: isValidLevel(input.level) ? input.level : 'info',
    scope: sanitizeDiagText(input.scope || 'app'),
    message: sanitizeDiagText(input.message || ''),
  };
  if (input.code !== undefined && input.code !== null && input.code !== '') {
    entry.code = typeof input.code === 'string' ? sanitizeDiagText(input.code) : input.code;
  }

  const list = readStoredEntries(store, key);
  list.push(entry);
  const trimmed = list.length > limit ? list.slice(list.length - limit) : list;
  writeStoredEntries(store, key, trimmed);
  return entry;
}

export function listDiagLogs(opts?: DiagLoggerOptions): DiagLogEntry[] {
  const store = resolveStore(opts?.store);
  const key = opts?.key ?? DIAG_LOG_STORAGE_KEY;
  return readStoredEntries(store, key);
}

export function clearDiagLogs(opts?: DiagLoggerOptions): void {
  const store = resolveStore(opts?.store);
  const key = opts?.key ?? DIAG_LOG_STORAGE_KEY;
  try {
    if (store.removeItem) {
      store.removeItem(key);
    } else {
      store.setItem(key, '[]');
    }
  } catch {
    // 忽略受限存储错误
  }
}

function formatSingleEntry(e: DiagLogEntry): string {
  const levelTag = e.level.toUpperCase().padEnd(4, ' ');
  const scope = sanitizeDiagText(e.scope || 'app');
  const codePart =
    e.code !== undefined && e.code !== ''
      ? ` (code=${typeof e.code === 'string' ? sanitizeDiagText(e.code) : e.code})`
      : '';
  const msg = sanitizeDiagText(e.message || '');
  return `[${e.ts}] [${levelTag}] [${scope}]${codePart} ${msg}`;
}

/**
 * 格式化可读纯文本 `.log` 诊断报告（环境头部 + 最近 warn/err 摘要 + 时间顺序完整明细）
 */
export function formatDiagReport(
  header: DiagReportHeader,
  entries?: ReadonlyArray<DiagLogEntry>,
  opts?: DiagLoggerOptions
): string {
  const list = entries ? [...entries] : listDiagLogs(opts);
  const exportedTs = formatExportTimestamp(header.exportedAt ?? new Date());
  const uidLabel =
    typeof header.accountUid === 'number' && Number.isSafeInteger(header.accountUid) && header.accountUid > 0
      ? String(header.accountUid)
      : '未绑定/未登录';
  const warnErr = list.filter((e) => e.level === 'warn' || e.level === 'err');

  const lines: string[] = [
    '=== B站关注整理器 诊断日志 ===',
    `导出时间: ${exportedTs}`,
    `应用版本: ${sanitizeDiagText(header.version || 'unknown')}`,
    `运行宿主: ${sanitizeDiagText(header.host || 'unknown')}`,
    `当前账号 UID: ${uidLabel}`,
    `日志总条数: ${list.length}（告警/错误: ${warnErr.length}）`,
    '',
    '--- 最近告警与错误摘要 ---',
  ];

  if (warnErr.length === 0) {
    lines.push('(无告警或错误记录)');
  } else {
    for (const item of warnErr.slice(-50)) {
      lines.push(formatSingleEntry(item));
    }
  }

  lines.push('', '--- 按时间顺序完整明细 ---');
  if (list.length === 0) {
    lines.push('(暂无日志记录)');
  } else {
    for (const item of list) {
      lines.push(formatSingleEntry(item));
    }
  }

  return lines.join('\n') + '\n';
}

export function createDiagLogger(defaultOpts?: DiagLoggerOptions) {
  return {
    appendDiagLog: (input: DiagLogInput) => appendDiagLog(input, defaultOpts),
    listDiagLogs: () => listDiagLogs(defaultOpts),
    clearDiagLogs: () => clearDiagLogs(defaultOpts),
    formatDiagReport: (header: DiagReportHeader, entries?: ReadonlyArray<DiagLogEntry>) =>
      formatDiagReport(header, entries, defaultOpts),
  };
}
