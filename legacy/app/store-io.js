/**
 * store-io.js — 本地仓储的原子落盘、分片校验、损坏恢复与版本迁移逻辑
 */

import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, copyFileSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, basename } from 'node:path';

/** 数据格式版本。每次改动 db.json 结构就 +1，并在 MIGRATIONS 里补一条。 */
export const SCHEMA_VERSION = 4;

const hasTags = (v) => Array.isArray(v?.tags) && v.tags.length > 0;

/** 视频摘要 —— 主库只存这几个派生值，不存视频本体 */
export function summarizeVideos(videos) {
  const list = Array.isArray(videos) ? videos : [];
  let taggedCount = 0;
  let missingTname = false;
  let hasPubdate = false;
  let latestAt = 0;
  for (const v of list) {
    if (hasTags(v)) taggedCount += 1;
    if (!v?.tname) missingTname = true;
    const ts = Number(v?.pubdate) || 0;
    if (ts) {
      hasPubdate = true;
      if (ts > latestAt) latestAt = ts;
    }
  }
  return { videoCount: list.length, taggedCount, missingTname, hasPubdate, latestAt };
}

export const EMPTY = () => ({
  schemaVersion: SCHEMA_VERSION,
  account: null,
  followings: null,
  ups: {},
  categories: [],
  assignments: {},
  writebackLog: [],
});

let tmpSeq = 0;

/**
 * 原子写文件（P2-7）：使用 pid + 时间戳 + 自增序号生成唯一临时文件名，
 * 避免固定 .tmp 名在异常残留或跨进程竞争时互相覆盖，失败时尽力清理临时文件。
 */
export function writeFileAtomic(target, content) {
  mkdirSync(dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.${Date.now()}.${++tmpSeq}.tmp`;
  try {
    writeFileSync(tmp, content, 'utf8');
    renameSync(tmp, target);
  } catch (e) {
    try {
      rmSync(tmp, { force: true });
    } catch {}
    throw e;
  }
}

/** 比较两个视频数组是否完全一致（供 applyMerge 增量标脏，P2-6） */
export function videosEqual(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/** 本地时间戳：UTC 会比本地早 8 小时，备份文件名对不上（P1-2 残留⑥） */
export function localStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 只留最近 keep 份迁移前备份：按时间戳降序为主、版本号降序为辅（N-20） */
export function pruneBackups(file, keep) {
  try {
    const dir = dirname(file);
    const base = basename(file);
    const key = (f) => {
      const m = /\.pre-v(\d+)-(\d+)\.bak$/.exec(f);
      return m ? [Number(m[1]), Number(m[2])] : [0, 0];
    };
    const olds = readdirSync(dir)
      .filter((f) => f.startsWith(`${base}.pre-v`) && f.endsWith('.bak'))
      .sort((a, b) => {
        const [va, ta] = key(a);
        const [vb, tb] = key(b);
        return tb - ta || vb - va;
      });
    for (const f of olds.slice(keep)) rmSync(join(dir, f), { force: true });
  } catch {}
}

export const MIGRATIONS = [
  // v1 → v2：assignments 从 string 升级成 string[]（多分类）
  (data) => {
    let changed = false;
    for (const [mid, v] of Object.entries(data.assignments ?? {})) {
      if (typeof v === 'string') {
        data.assignments[mid] = v ? [v] : [];
        changed = true;
      }
    }
    return changed;
  },
  // v2 → v3：videos 从主库拆到 videos/<mid>.json，主库只留摘要
  (data, store) => {
    let changed = false;
    for (const up of Object.values(data.ups ?? {})) {
      if (!Array.isArray(up.videos) && up.videoCount != null) continue;
      const videos = Array.isArray(up.videos) ? up.videos : [];
      if (videos.length) store.writeVideos(up.mid, videos);
      Object.assign(up, summarizeVideos(videos));
      delete up.videos;
      changed = true;
    }
    return changed;
  },
  // v3 → v4：删 followings.list 与 v1 时代遗留的 version 字段
  (data) => {
    let changed = false;
    if ('version' in data) {
      delete data.version;
      changed = true;
    }
    if (data.followings && Array.isArray(data.followings.list)) {
      const { list, ...rest } = data.followings;
      data.followings = rest;
      changed = true;
    }
    return changed;
  },
];

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
/** 短暂同步退避：仅用于启动读库遇杀软/索引器瞬时锁，不忙等 CPU（P1-1 残留④） */
function sleepSync(ms) {
  if (ms > 0) Atomics.wait(SLEEP_BUF, 0, 0, ms);
}
const RETRYABLE_IO = new Set(['EBUSY', 'EAGAIN', 'EPERM', 'EMFILE', 'ENFILE']);

/** 备份损坏主库与分片目录后重开空库（P1-1 残留①） */
export function backupCorruptStore(store, reason) {
  const bak = `${store.file}.broken-${Date.now()}`;
  try {
    renameSync(store.file, bak);
  } catch (e) {
    throw new Error(`数据文件损坏（${reason}），但无法备份到 ${bak}（${e.message}）。文件保持原样，请手动处理。`);
  }
  const vidBak = `${store.videosDir}.broken-${Date.now()}`;
  try {
    if (existsSync(store.videosDir)) renameSync(store.videosDir, vidBak);
  } catch (e) {
    console.warn(`[store] 视频分片目录备份失败（${e.message}），重开后可手动删除 ${store.videosDir}`);
  }
  console.warn(`[store] 数据文件${reason}，已备份到 ${bak}`);
  store.data = EMPTY();
  return store;
}

/** 启动读库 + 损坏判定 + 副本迁移 */
export function loadStoreFile(store) {
  let raw;
  const delays = store._loadRetryDelays ?? [50, 100, 150];
  const readFn = store._readFile ?? readFileSync;
  for (let i = 0; ; i++) {
    try {
      raw = readFn(store.file, 'utf8');
      break;
    } catch (e) {
      if (e.code === 'ENOENT') return store;
      if (RETRYABLE_IO.has(e.code) && i < delays.length) {
        sleepSync(delays[i]);
        continue;
      }
      throw new Error(`读取数据文件失败（${e.code || e.message}）：${store.file}。文件未被改动。`);
    }
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    return backupCorruptStore(store, `不是合法 JSON：${e.message}`);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const kind = parsed === null ? 'null' : Array.isArray(parsed) ? 'array' : typeof parsed;
    return backupCorruptStore(store, `内容不是对象（${kind}）`);
  }

  store.data = { ...EMPTY(), ...parsed };
  if (!store.data.ups || typeof store.data.ups !== 'object') store.data.ups = {};
  if (!store.data.assignments || typeof store.data.assignments !== 'object') store.data.assignments = {};

  const from = Number(parsed.schemaVersion ?? parsed.version) || 1;
  if (from >= SCHEMA_VERSION) return store;

  const preBak = `${store.file}.pre-v${SCHEMA_VERSION}-${localStamp()}.bak`;
  try {
    copyFileSync(store.file, preBak);
    pruneBackups(store.file, 3);
  } catch (e) {
    console.warn(`[store] 迁移前备份失败（继续迁移）：${e.message}`);
  }

  const draft = structuredClone(store.data);
  for (let v = from; v < SCHEMA_VERSION; v++) {
    const fn = MIGRATIONS[v - 1];
    if (!fn) continue;
    try {
      fn(draft, store);
    } catch (e) {
      store.migrateError = `数据迁移 v${v} → v${v + 1} 失败：${e.message}`;
      console.error(`[store] ${store.migrateError}`);
      store.data.schemaVersion = from;
      return store;
    }
  }

  store.data = draft;
  store.data.schemaVersion = SCHEMA_VERSION;
  store.migrated = true;
  console.log(`[store] 数据已从 v${from} 迁移到 v${SCHEMA_VERSION}（原始文件备份在 ${preBak}）`);
  return store;
}
