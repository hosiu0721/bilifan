/**
 * 导出命名与零依赖 PKZIP（Method 0 STORE）打包工具
 *
 * - 本地时区精确到秒时间戳（不含 Windows 非法字符 `:`）
 * - 支持可选 UID 标记的统一导出文件名
 * - 纯 TypeScript 标准 PKZIP（STORE + CRC32 + UTF-8 flag 0x0800）
 */

export interface FormatExportFilenameOptions {
  uid?: number | string | null;
  now?: Date;
  suffix?: string;
}

export interface ZipEntryInput {
  name: string;
  content: string | Uint8Array;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * 使用本地时区格式化精确到秒的时间戳：`YYYY-MM-DD_HH-mm-ss`
 */
export function formatExportTimestamp(now: Date = new Date()): string {
  const d = Number.isNaN(now.getTime()) ? new Date() : now;
  const yyyy = String(d.getFullYear()).padStart(4, '0');
  const mm = pad2(d.getMonth() + 1);
  const dd = pad2(d.getDate());
  const hh = pad2(d.getHours());
  const mi = pad2(d.getMinutes());
  const ss = pad2(d.getSeconds());
  return `${yyyy}-${mm}-${dd}_${hh}-${mi}-${ss}`;
}

function normalizePositiveUid(uid: number | string | null | undefined): number | null {
  if (uid == null) return null;
  if (typeof uid === 'string') {
    const trimmed = uid.trim();
    if (!/^\d+$/.test(trimmed)) return null;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
  }
  if (typeof uid === 'number' && Number.isSafeInteger(uid) && uid > 0) {
    return uid;
  }
  return null;
}

/**
 * 生成统一导出文件名：
 * - `uid > 0`：`${prefix}-uid${uid}-${ts}${suffix}.${ext}`
 * - 否则：`${prefix}-${ts}${suffix}.${ext}`
 */
export function formatExportFilename(
  prefix: string,
  ext: string,
  opts?: FormatExportFilenameOptions
): string {
  const ts = formatExportTimestamp(opts?.now);
  const cleanExt = ext.replace(/^\.+/, '');
  const suffix = opts?.suffix ?? '';
  const uid = normalizePositiveUid(opts?.uid);
  const stem = uid !== null ? `${prefix}-uid${uid}-${ts}${suffix}` : `${prefix}-${ts}${suffix}`;
  return cleanExt ? `${stem}.${cleanExt}` : stem;
}

/**
 * 计算标准 IEEE 802.3 CRC-32（无符号 32 位整数）
 */
export function computeCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const d = Number.isNaN(date.getTime()) ? new Date() : date;
  const year = Math.min(2107, Math.max(1980, d.getFullYear()));
  const month = d.getMonth() + 1;
  const day = d.getDate();
  const hours = d.getHours();
  const minutes = d.getMinutes();
  const seconds = d.getSeconds();

  const dosTime = ((hours & 0x1f) << 11) | ((minutes & 0x3f) << 5) | ((seconds >>> 1) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | ((month & 0x0f) << 5) | (day & 0x1f);
  return { dosTime, dosDate };
}

function sanitizeZipEntryName(rawName: string, index: number): string {
  const normalized = rawName
    .replace(/\\/g, '/')
    .split('/')
    .map((seg) => seg.trim())
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..')
    .join('/');
  return normalized || `file-${index + 1}.bin`;
}

/**
 * 零第三方依赖生成标准 PKZIP（Method 0 STORE 无压缩 + UTF-8 flag 0x0800）
 */
export function buildStoreZip(files: ReadonlyArray<ZipEntryInput>, now: Date = new Date()): Uint8Array {
  const encoder = new TextEncoder();
  const { dosTime, dosDate } = toDosDateTime(now);
  const UTF8_FLAG = 0x0800;
  const VERSION_20 = 20;

  interface PreparedEntry {
    nameBytes: Uint8Array;
    dataBytes: Uint8Array;
    crc: number;
    localOffset: number;
  }

  const prepared: PreparedEntry[] = [];
  let localTotalBytes = 0;
  let centralTotalBytes = 0;

  for (let i = 0; i < files.length; i++) {
    const item = files[i]!;
    const safeName = sanitizeZipEntryName(item.name, i);
    const nameBytes = encoder.encode(safeName);
    const dataBytes =
      typeof item.content === 'string' ? encoder.encode(item.content) : item.content;
    const crc = computeCrc32(dataBytes);
    prepared.push({
      nameBytes,
      dataBytes,
      crc,
      localOffset: localTotalBytes,
    });
    localTotalBytes += 30 + nameBytes.length + dataBytes.length;
    centralTotalBytes += 46 + nameBytes.length;
  }

  const totalSize = localTotalBytes + centralTotalBytes + 22;
  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);
  let pos = 0;

  for (const entry of prepared) {
    const { nameBytes, dataBytes, crc } = entry;
    view.setUint32(pos, 0x04034b50, true);
    view.setUint16(pos + 4, VERSION_20, true);
    view.setUint16(pos + 6, UTF8_FLAG, true);
    view.setUint16(pos + 8, 0, true); // Method 0: STORE
    view.setUint16(pos + 10, dosTime, true);
    view.setUint16(pos + 12, dosDate, true);
    view.setUint32(pos + 14, crc, true);
    view.setUint32(pos + 18, dataBytes.length, true);
    view.setUint32(pos + 22, dataBytes.length, true);
    view.setUint16(pos + 26, nameBytes.length, true);
    view.setUint16(pos + 28, 0, true);
    pos += 30;

    out.set(nameBytes, pos);
    pos += nameBytes.length;
    out.set(dataBytes, pos);
    pos += dataBytes.length;
  }

  const cdStartOffset = pos;
  for (const entry of prepared) {
    const { nameBytes, dataBytes, crc, localOffset } = entry;
    view.setUint32(pos, 0x02014b50, true);
    view.setUint16(pos + 4, VERSION_20, true);
    view.setUint16(pos + 6, VERSION_20, true);
    view.setUint16(pos + 8, UTF8_FLAG, true);
    view.setUint16(pos + 10, 0, true); // Method 0: STORE
    view.setUint16(pos + 12, dosTime, true);
    view.setUint16(pos + 14, dosDate, true);
    view.setUint32(pos + 16, crc, true);
    view.setUint32(pos + 20, dataBytes.length, true);
    view.setUint32(pos + 24, dataBytes.length, true);
    view.setUint16(pos + 28, nameBytes.length, true);
    view.setUint16(pos + 30, 0, true); // extra len
    view.setUint16(pos + 32, 0, true); // comment len
    view.setUint16(pos + 34, 0, true); // disk start
    view.setUint16(pos + 36, 0, true); // internal attrs
    view.setUint32(pos + 38, 0, true); // external attrs
    view.setUint32(pos + 42, localOffset, true);
    pos += 46;

    out.set(nameBytes, pos);
    pos += nameBytes.length;
  }

  const cdSize = pos - cdStartOffset;
  view.setUint32(pos, 0x06054b50, true);
  view.setUint16(pos + 4, 0, true);
  view.setUint16(pos + 6, 0, true);
  view.setUint16(pos + 8, prepared.length, true);
  view.setUint16(pos + 10, prepared.length, true);
  view.setUint32(pos + 12, cdSize, true);
  view.setUint32(pos + 16, cdStartOffset, true);
  view.setUint16(pos + 20, 0, true);

  return out;
}
