import { describe, expect, it } from 'vitest';
import {
  appendDiagLog,
  buildStoreZip,
  clearDiagLogs,
  computeCrc32,
  createDiagLogger,
  DIAG_LOG_STORAGE_KEY,
  formatDiagReport,
  formatExportFilename,
  formatExportTimestamp,
  listDiagLogs,
  sanitizeDiagText,
  type DiagKvStore,
} from '../src/index.js';

function createMemoryKvStore(): { store: DiagKvStore; raw: Map<string, string> } {
  const raw = new Map<string, string>();
  return {
    raw,
    store: {
      getItem: (k) => raw.get(k) ?? null,
      setItem: (k, v) => {
        raw.set(k, v);
      },
      removeItem: (k) => {
        raw.delete(k);
      },
    },
  };
}

/**
 * 解析 PKZIP（STORE Method 0）验证 Local Header、Central Directory、EOCD、UTF-8 标志与 CRC32
 */
function parseStoreZip(zipBytes: Uint8Array): Array<{ name: string; bytes: Uint8Array; flags: number }> {
  const view = new DataView(zipBytes.buffer, zipBytes.byteOffset, zipBytes.byteLength);
  const decoder = new TextDecoder('utf-8');

  // EOCD 位于末尾 22 字节
  expect(zipBytes.byteLength).toBeGreaterThanOrEqual(22);
  const eocdPos = zipBytes.byteLength - 22;
  expect(view.getUint32(eocdPos, true)).toBe(0x06054b50);

  const totalEntries = view.getUint16(eocdPos + 10, true);
  const cdSize = view.getUint32(eocdPos + 12, true);
  const cdOffset = view.getUint32(eocdPos + 16, true);
  expect(cdOffset + cdSize).toBe(eocdPos);

  const extracted: Array<{ name: string; bytes: Uint8Array; flags: number }> = [];
  let ptr = cdOffset;
  for (let i = 0; i < totalEntries; i++) {
    expect(view.getUint32(ptr, true)).toBe(0x02014b50);
    const cdFlags = view.getUint16(ptr + 8, true);
    const cdMethod = view.getUint16(ptr + 10, true);
    const cdCrc = view.getUint32(ptr + 16, true);
    const cdCompSize = view.getUint32(ptr + 20, true);
    const cdUncompSize = view.getUint32(ptr + 24, true);
    const cdNameLen = view.getUint16(ptr + 28, true);
    const cdExtraLen = view.getUint16(ptr + 30, true);
    const cdCommentLen = view.getUint16(ptr + 32, true);
    const localOffset = view.getUint32(ptr + 42, true);

    expect(cdMethod).toBe(0);
    expect(cdFlags & 0x0800).toBe(0x0800);
    expect(cdCompSize).toBe(cdUncompSize);

    const cdName = decoder.decode(zipBytes.subarray(ptr + 46, ptr + 46 + cdNameLen));
    ptr += 46 + cdNameLen + cdExtraLen + cdCommentLen;

    // 校验对应的 Local File Header
    expect(view.getUint32(localOffset, true)).toBe(0x04034b50);
    const lfFlags = view.getUint16(localOffset + 6, true);
    const lfMethod = view.getUint16(localOffset + 8, true);
    const lfCrc = view.getUint32(localOffset + 14, true);
    const lfSize = view.getUint32(localOffset + 18, true);
    const lfNameLen = view.getUint16(localOffset + 26, true);
    const lfExtraLen = view.getUint16(localOffset + 28, true);

    expect(lfFlags).toBe(cdFlags);
    expect(lfMethod).toBe(0);
    expect(lfCrc).toBe(cdCrc);
    expect(lfSize).toBe(cdCompSize);

    const lfNameStart = localOffset + 30;
    const lfName = decoder.decode(zipBytes.subarray(lfNameStart, lfNameStart + lfNameLen));
    expect(lfName).toBe(cdName);

    const dataStart = lfNameStart + lfNameLen + lfExtraLen;
    const content = zipBytes.slice(dataStart, dataStart + lfSize);
    expect(computeCrc32(content)).toBe(cdCrc);

    extracted.push({ name: cdName, bytes: content, flags: cdFlags });
  }
  expect(ptr).toBe(eocdPos);
  return extracted;
}

describe('M8-1 core utilities: export-utils & diag-logger', () => {
  it('formats local-timezone export timestamps and UID-aware filenames cleanly', () => {
    const localDate = new Date(2026, 11, 3, 9, 5, 7); // 本地 2026-12-03 09:05:07
    const ts = formatExportTimestamp(localDate);
    expect(ts).toBe('2026-12-03_09-05-07');
    expect(ts).not.toContain(':');

    expect(
      formatExportFilename('bilifan-backup', '.json', { uid: 123456, now: localDate })
    ).toBe('bilifan-backup-uid123456-2026-12-03_09-05-07.json');

    expect(
      formatExportFilename('bilifan-ai', 'zip', { uid: '98765', now: localDate, suffix: '-3files' })
    ).toBe('bilifan-ai-uid98765-2026-12-03_09-05-07-3files.zip');

    expect(formatExportFilename('bilifan-diag', '.log', { uid: 0, now: localDate })).toBe(
      'bilifan-diag-2026-12-03_09-05-07.log'
    );
    expect(formatExportFilename('bilifan-diag', 'log', { uid: null, now: localDate })).toBe(
      'bilifan-diag-2026-12-03_09-05-07.log'
    );
    expect(formatExportFilename('bilifan-diag', 'log', { uid: -10, now: localDate })).toBe(
      'bilifan-diag-2026-12-03_09-05-07.log'
    );
  });

  it('builds valid standard STORE PKZIP with CRC32 and UTF-8 filenames', () => {
    // IEEE 802.3 标准测试向量："123456789" -> 0xCBF43926
    expect(computeCrc32(new TextEncoder().encode('123456789'))).toBe(0xcbf43926);

    const rawBin = new Uint8Array([0x00, 0xff, 0x50, 0x4b, 0x10, 0x20, 0x7f]);
    const jsonText = JSON.stringify({ hello: 'B站关注整理器', count: 42 }, null, 2);

    const zip = buildStoreZip(
      [
        { name: 'B站AI分类包-第1部分.json', content: jsonText },
        { name: 'nested\\binary-probe.bin', content: rawBin },
      ],
      new Date(2026, 11, 3, 19, 30, 12)
    );

    const entries = parseStoreZip(zip);
    expect(entries).toHaveLength(2);
    expect(entries[0]!.name).toBe('B站AI分类包-第1部分.json');
    expect(new TextDecoder().decode(entries[0]!.bytes)).toBe(jsonText);

    expect(entries[1]!.name).toBe('nested/binary-probe.bin');
    expect([...entries[1]!.bytes]).toEqual([...rawBin]);
  });

  it('maintains 500-entry ring buffer across restarts and scrubs sensitive credentials', () => {
    const { store, raw } = createMemoryKvStore();
    const logger1 = createDiagLogger({ store });

    for (let i = 1; i <= 525; i++) {
      logger1.appendDiagLog({
        level: i % 100 === 0 ? 'err' : 'info',
        scope: 'crawler',
        message: `step #${i}`,
        ts: `2026-12-03_19-00-${String(i % 60).padStart(2, '0')}`,
      });
    }

    expect(raw.has(DIAG_LOG_STORAGE_KEY)).toBe(true);

    // 模拟重启：新建第二个实例读取同一 KV 存储
    const logger2 = createDiagLogger({ store });
    const restored = logger2.listDiagLogs();
    expect(restored).toHaveLength(500);
    expect(restored[0]?.message).toBe('step #26');
    expect(restored[499]?.message).toBe('step #525');

    // 注入各种敏感凭据格式，验证写入与报告全面擦除
    const dirty = [
      'Cookie: SESSDATA=abc123%2Cdef456; bili_jct=9f8e7d6c5b4a; DedeUserID__ckMd5=deadbeef9988;',
      'query: csrf=778899aabbcc&mid=1001',
      'header Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.secret',
      'openai key sk-proj_AbCdEfGhIjKlMnOpQrSt123456',
      'byok payload {"apiKey":"my-super-secret-llm-key","model":"deepseek-chat"}',
    ].join(' | ');

    const scrubbed = sanitizeDiagText(dirty);
    expect(scrubbed).not.toContain('abc123%2Cdef456');
    expect(scrubbed).not.toContain('9f8e7d6c5b4a');
    expect(scrubbed).not.toContain('deadbeef9988');
    expect(scrubbed).not.toContain('778899aabbcc');
    expect(scrubbed).not.toContain('eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9');
    expect(scrubbed).not.toContain('sk-proj_AbCdEfGhIjKlMnOpQrSt123456');
    expect(scrubbed).not.toContain('my-super-secret-llm-key');
    expect(scrubbed).toContain('mid=1001');
    expect(scrubbed).toContain('"model":"deepseek-chat"');

    appendDiagLog(
      {
        level: 'warn',
        scope: 'byok',
        code: -412,
        message: dirty,
        ts: new Date(2026, 11, 3, 20, 0, 0),
      },
      { store }
    );

    const report = formatDiagReport(
      {
        version: '2.0.0',
        host: 'desktop',
        accountUid: 1001,
        exportedAt: new Date(2026, 11, 3, 20, 1, 2),
      },
      undefined,
      { store }
    );

    expect(report).toContain('=== B站关注整理器 诊断日志 ===');
    expect(report).toContain('当前账号 UID: 1001');
    expect(report).toContain('--- 最近告警与错误摘要 ---');
    expect(report).toContain('--- 按时间顺序完整明细 ---');
    expect(report).toContain('(code=-412)');
    expect(report).not.toContain('abc123%2Cdef456');
    expect(report).not.toContain('my-super-secret-llm-key');

    clearDiagLogs({ store });
    expect(listDiagLogs({ store })).toEqual([]);
  });
});
