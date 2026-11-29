import type { UpRecord } from '@bilifan/host-contract';
import { chunk, UNCLASSIFIED } from './plan.js';

/**
 * web-llm-json.ts — D20 网页版大模型纯 .json 分片导出/回流引擎（严格模式 A）
 *
 * 原则：
 *   1. 纯内存/文件转换：零网络请求、绝不自动新建分类、绝不自动写回 B 站；
 *   2. 导出仅含轻量化核心信号（mid, uname, sign, tids, topTags, sampleTitles），不带封面图与完整视频列表；
 *   3. 回流强校验：未知 mid 进 unknownMids 跳过，不在 allowedCategories 内的分类进 rejectedUnknown。
 */

export const WEB_AI_SCHEMA = 'bilifan-web-ai/1' as const;
export const DEFAULT_WEB_AI_SHARD_SIZE = 80;
export const MIN_WEB_AI_SHARD_SIZE = 40;
export const MAX_WEB_AI_SHARD_SIZE = 120;

export interface WebAiExportItem {
  mid: number;
  uname: string;
  sign: string;
  tids: Array<{ name: string; count: number }>;
  topTags: string[];
  sampleTitles: string[];
}

export interface WebAiExportShard {
  schema: typeof WEB_AI_SCHEMA;
  shardIndex: number;
  totalShards: number;
  allowedCategories: string[];
  items: WebAiExportItem[];
}

export interface WebAiImportInputFile {
  filename?: string;
  text: string;
}

export interface WebAiAcceptedItem {
  mid: number;
  uname: string;
  category: string;
  reason: string;
}

export interface WebAiRejectedCategoryItem {
  mid: number;
  uname: string;
  category: string;
  reason: string;
  filename?: string;
}

export interface WebAiImportPreview {
  accepted: WebAiAcceptedItem[];
  skippedUnclassified: WebAiAcceptedItem[];
  rejectedUnknown: WebAiRejectedCategoryItem[];
  unknownMids: number[];
  dedupedCount: number;
  parsedRows: number;
  fileErrors: Array<{ filename: string; error: string }>;
}

export function clampWebAiShardSize(size?: number): number {
  const n = Math.trunc(Number(size));
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_WEB_AI_SHARD_SIZE;
  return Math.max(MIN_WEB_AI_SHARD_SIZE, Math.min(MAX_WEB_AI_SHARD_SIZE, n));
}

function normalizeAllowedCategories(allowedCategories: ReadonlyArray<string>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of allowedCategories ?? []) {
    const name = String(raw ?? '').trim();
    if (!name || UNCLASSIFIED.has(name) || seen.has(name)) continue;
    seen.add(name);
    out.push(name);
  }
  return out;
}

function summarizeUpItem(up: UpRecord): WebAiExportItem {
  const tagCounts = new Map<string, number>();
  const sampleTitles: string[] = [];
  for (const v of up.videos ?? []) {
    const title = String(v?.title ?? '').trim();
    if (title && sampleTitles.length < 5) sampleTitles.push(title.slice(0, 80));
    for (const rawTag of v?.tags ?? []) {
      const t = String(rawTag ?? '').trim();
      if (!t) continue;
      tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1);
    }
  }
  const topTags = [...tagCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 10)
    .map(([name]) => name);

  const tids = [...(up.tids ?? [])]
    .filter((t) => String(t?.name ?? '').trim() && Number(t?.count ?? 0) > 0)
    .sort((a, b) => Number(b.count) - Number(a.count))
    .slice(0, 5)
    .map((t) => ({ name: String(t.name).trim(), count: Number(t.count) }));

  return {
    mid: Number(up.mid),
    uname: String(up.uname ?? ''),
    sign: String(up.sign ?? '').trim().slice(0, 200),
    tids,
    topTags,
    sampleTitles,
  };
}

export function buildWebAiExportShards(input: {
  ups: ReadonlyArray<UpRecord>;
  allowedCategories: ReadonlyArray<string>;
  shardSize?: number;
}): WebAiExportShard[] {
  const size = clampWebAiShardSize(input.shardSize);
  const allowed = normalizeAllowedCategories(input.allowedCategories);
  const seen = new Set<number>();
  const items: WebAiExportItem[] = [];

  for (const u of input.ups ?? []) {
    const mid = Math.trunc(Number(u?.mid));
    if (!Number.isFinite(mid) || mid <= 0 || seen.has(mid)) continue;
    seen.add(mid);
    items.push(summarizeUpItem({ ...u, mid }));
  }

  if (!items.length) return [];
  const slices = chunk(items, size);
  const totalShards = slices.length;
  return slices.map((batch, idx) => ({
    schema: WEB_AI_SCHEMA,
    shardIndex: idx + 1,
    totalShards,
    allowedCategories: allowed,
    items: batch,
  }));
}

export function buildWebAiPrompt(allowedCategories: ReadonlyArray<string>): string {
  const cats = normalizeAllowedCategories(allowedCategories);
  const catList = cats.length ? cats.map((c) => `- ${c}`).join('\n') : '- （暂无预设分类）';
  return [
    '你是一个严格的 B 站 UP 主关注分类助手。请根据我发给你的 JSON 分片中每个 UP 主的简介（sign）、分区统计（tids）、高频标签（topTags）与近期视频标题（sampleTitles），为每位 UP 选择最合适的一个分类。',
    '',
    '【硬性约束（违反任意一条结果作废）】',
    '1. category 只能从下方「允许的分类列表」中逐字原样选取；如果信息不足或确实都不匹配，请填 "未分类"。',
    '2. 严禁自创、改写、合并、拆分新分组名（不要输出列表之外的任何分类名称）。',
    '3. 请严格只输出一段合法的纯 JSON（可放在 ```json 代码块中），不要附加多余解释；每条包含 mid、category、reason（不超过 30 字的一句话依据）。',
    '',
    '【允许的分类列表】',
    catList,
    '- 未分类',
    '',
    '【输出 JSON 模板】',
    '```json',
    '{',
    `  "schema": "${WEB_AI_SCHEMA}",`,
    '  "results": [',
    `    { "mid": 123456, "category": "${cats[0] ?? '未分类'}", "reason": "近期视频聚焦相关主题" }`,
    '  ]',
    '}',
    '```',
  ].join('\n');
}

function stripJsonFence(raw: string): string {
  const trimmed = String(raw ?? '').trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) return fenced[1].trim();
  return trimmed;
}

function parseJsonRows(rawText: string): Array<Record<string, unknown>> {
  const clean = stripJsonFence(rawText);
  if (!clean) throw new Error('文件内容为空');
  let parsed: unknown;
  try {
    parsed = JSON.parse(clean);
  } catch {
    const objStart = clean.indexOf('{');
    const arrStart = clean.indexOf('[');
    const useArr = arrStart >= 0 && (objStart < 0 || arrStart < objStart);
    const start = useArr ? arrStart : objStart;
    const end = useArr ? clean.lastIndexOf(']') : clean.lastIndexOf('}');
    if (start < 0 || end <= start) throw new Error('无法解析为合法 JSON');
    parsed = JSON.parse(clean.slice(start, end + 1));
  }

  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { results?: unknown }).results)
      ? (parsed as { results: unknown[] }).results
      : null;
  if (!list) throw new Error('JSON 缺少 results 数组（或顶层不是数组）');
  return list.filter((row): row is Record<string, unknown> => Boolean(row && typeof row === 'object'));
}

export function parseWebAiImportFiles(
  rawFiles: ReadonlyArray<WebAiImportInputFile>,
  knownUps: ReadonlyArray<{ mid: number; uname?: string }> | ReadonlyMap<number, string>,
  allowedCategories: ReadonlyArray<string>
): WebAiImportPreview {
  const knownMap = new Map<number, string>();
  if (knownUps instanceof Map) {
    for (const [mid, uname] of knownUps) {
      if (Number.isFinite(Number(mid)) && Number(mid) > 0) knownMap.set(Number(mid), String(uname ?? ''));
    }
  } else {
    for (const u of (knownUps as ReadonlyArray<{ mid: number; uname?: string }>) ?? []) {
      const mid = Math.trunc(Number(u?.mid));
      if (Number.isFinite(mid) && mid > 0) knownMap.set(mid, String(u?.uname ?? ''));
    }
  }

  const allowedSet = new Set(normalizeAllowedCategories(allowedCategories));
  const acceptedMap = new Map<number, WebAiAcceptedItem>();
  const rejectedUnknown: WebAiRejectedCategoryItem[] = [];
  const unknownSet = new Set<number>();
  const fileErrors: Array<{ filename: string; error: string }> = [];
  let dedupedCount = 0;
  let parsedRows = 0;

  for (const file of rawFiles ?? []) {
    const filename = String(file?.filename ?? '未命名.json');
    let rows: Array<Record<string, unknown>>;
    try {
      rows = parseJsonRows(file?.text ?? '');
    } catch (e) {
      fileErrors.push({ filename, error: (e as Error).message || 'JSON 解析失败' });
      continue;
    }

    for (const row of rows) {
      parsedRows += 1;
      const mid = Math.trunc(Number(row.mid));
      if (!Number.isFinite(mid) || mid <= 0 || !knownMap.has(mid)) {
        if (Number.isFinite(mid) && mid > 0) unknownSet.add(mid);
        continue;
      }
      const uname = knownMap.get(mid) || String(row.uname ?? '');
      const category = String(row.category ?? '').trim();
      const reason = String(row.reason ?? '').trim();

      if (!category) {
        rejectedUnknown.push({ mid, uname, category: '（空）', reason, filename });
        continue;
      }
      if (!UNCLASSIFIED.has(category) && !allowedSet.has(category)) {
        rejectedUnknown.push({ mid, uname, category, reason, filename });
        continue;
      }

      if (acceptedMap.has(mid)) dedupedCount += 1;
      acceptedMap.set(mid, { mid, uname, category, reason });
    }
  }

  const accepted: WebAiAcceptedItem[] = [];
  const skippedUnclassified: WebAiAcceptedItem[] = [];
  for (const item of acceptedMap.values()) {
    if (UNCLASSIFIED.has(item.category)) skippedUnclassified.push(item);
    else accepted.push(item);
  }

  return {
    accepted,
    skippedUnclassified,
    rejectedUnknown,
    unknownMids: [...unknownSet.values()],
    dedupedCount,
    parsedRows,
    fileErrors,
  };
}
