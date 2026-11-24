/**
 * store.js — 本地数据仓储
 *
 * 为什么不用 SQLite：Node 22 的 node:sqlite 还是实验特性，better-sqlite3 要本地编译。
 * 单文件 JSON + 原子写足够，且零依赖、好备份。
 * 对外只暴露方法，将来换 SQLite 只改这个文件。
 *
 * 数据形状（schemaVersion 3 起，视频外置）：
 * {
 *   schemaVersion: 3,
 *   account: { mid, uname, face, ts },
 *   followings: { total, pages, ts },   ← 不存 list：uname/face/sign 在 ups 里已有一份
 *   ups: { "<mid>": {
 *     mid, uname, face, origTag, special, fetchedAt, status, error,
 *     videoCount, taggedCount, missingTname, hasPubdate, latestAt   ← 视频摘要，不是视频本体
 *   } },
 *   categories: [{ name, keywords }],
 *   assignments: { "<mid>": ["分类名"] },
 *   writebackLog: [...]
 * }
 *   视频本体：videos/<mid>.json，一个 UP 一个文件
 *
 * 为什么要外置：主库原来把 13k 个视频塞在一个 JSON 里，每次 touch 都要整体序列化 5.4MB。
 * 外置后主库只随 UP 数增长，写盘与视频数无关；单个分片损坏也只丢一个 UP，不会全崩。
 */

import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, copyFileSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, basename } from 'node:path';

/**
 * 数据格式版本。每次改动 db.json 的结构就 +1，并在 MIGRATIONS 里补一条。
 * 为什么要有：外置视频、多分类这些改动都改过结构，没有版本号就只能靠"看字段猜"。
 */
export const SCHEMA_VERSION = 4;

const hasTags = (v) => Array.isArray(v?.tags) && v.tags.length > 0;

/**
 * 视频摘要 —— 主库只存这几个派生值，不存视频本体。
 *
 * 关键：这些字段必须在 store 内部算，不能由调用方传。
 * 上层需要"有没有视频/有没有标签/缺不缺 tname"时一律读摘要，
 * 否则就得为了一个布尔值把 13k 个视频读进内存。
 */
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

/**
 * 迁移链：从旧版本逐级升到当前版本。
 * 每条只处理 version → version+1，返回是否改过数据。
 * 第二个参数是 store 实例，迁移需要写文件时用（v2 → v3 要把视频拆出主库）。
 */
/** 本地时间戳：UTC 会比本地早 8 小时，备份文件名对不上（P1-2 残留⑥） */
function localStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** 只留最近 keep 份迁移前备份：长期迁移失败不会把磁盘吃满 */
function pruneBackups(file, keep) {
  try {
    const dir = dirname(file);
    const base = basename(file);
    // 按「时间戳降序为主，版本号降序为辅」比数字：
    // 既避免 pre-v10 字典序排在 pre-v9 前面，又避免存在更高版本旧备份时把刚建的新备份立刻删掉（N-20）
    const key = (f) => {
      const m = /\.pre-v(\d+)-(\d+)\.bak$/.exec(f);
      return m ? [Number(m[1]), Number(m[2])] : [0, 0];
    };
    const olds = readdirSync(dir)
      .filter((f) => f.startsWith(`${base}.pre-v`) && f.endsWith('.bak'))
      .sort((a, b) => {
        const [va, ta] = key(a);
        const [vb, tb] = key(b);
        return tb - ta || vb - va; // 时间降序为主，同时间戳再按版本降序
      });
    for (const f of olds.slice(keep)) rmSync(join(dir, f), { force: true });
  } catch {}
}

const MIGRATIONS = [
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
      if (!Array.isArray(up.videos) && up.videoCount != null) continue; // 已经是新格式
      const videos = Array.isArray(up.videos) ? up.videos : [];
      // 先落分片再改内存：写失败时 throw，整条迁移回滚，不会出现"主库说有、磁盘没有"
      if (videos.length) store.writeVideos(up.mid, videos);
      Object.assign(up, summarizeVideos(videos));
      delete up.videos;
      changed = true;
    }
    return changed;
  },
  // v3 → v4：删两处纯冗余 —— followings.list（与 ups 重复存 uname/face/sign）
  // 和 v1 时代遗留的 version 字段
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

const EMPTY = () => ({
  schemaVersion: SCHEMA_VERSION,
  account: null,
  followings: null,
  ups: {},
  categories: [],
  assignments: {},
  writebackLog: [],
});

const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
/** 短暂同步退避：仅用于启动读库遇杀软/索引器瞬时锁，不忙等 CPU（P1-1 残留④） */
function sleepSync(ms) {
  if (ms > 0) Atomics.wait(SLEEP_BUF, 0, 0, ms);
}
const RETRYABLE_IO = new Set(['EBUSY', 'EAGAIN', 'EPERM', 'EMFILE', 'ENFILE']);

export class Store {
  /**
   * @param {string} file 数据文件路径
   * @param {object} [opts]
   * @param {number} [opts.saveDelay] 合并写入的延迟，默认 800ms
   * @param {number[]} [opts.loadRetryDelays] 读库遇瞬时 I/O 锁时的退避毫秒表
   * @param {(p:string, enc:string)=>string} [opts._readFile] 测试注入用读文件函数
   */
  constructor(file, { saveDelay = 800, loadRetryDelays = [50, 100, 150], _readFile = readFileSync } = {}) {
    this.file = file;
    /** 视频分片目录：与主库同级，便于整体复制备份 */
    this.videosDir = join(dirname(file), 'videos');
    this.saveDelay = saveDelay;
    this._loadRetryDelays = loadRetryDelays;
    this._readFile = _readFile;
    this.data = EMPTY();
    this._timer = null;
    this._dirty = false;
    this._ver = 0; // 数据版本：任何写入都 +1，用于让分类缓存失效
    /** mid → 视频数组（已加载的缓存）。13k 视频约 5MB，比每次读盘划算 */
    this._videos = new Map();
    /** 待写分片的 mid；flush 时统一落盘 */
    this._dirtyVideos = new Set();
    this.load();
    // 迁移过的数据要马上落盘，否则每次启动都要重迁一遍
    if (this.migrated) {
      try {
        this.flush();
      } catch (e) {
        console.error('[store] 迁移后写盘失败', e);
      }
    }
  }

  /* ---------------- 视频分片 ---------------- */

  videoFile(mid) {
    return join(this.videosDir, `${Number(mid)}.json`);
  }

  /** 同步写单个分片（原子写）。迁移和 flush 都走这里 */
  writeVideos(mid, videos) {
    mkdirSync(this.videosDir, { recursive: true });
    const target = this.videoFile(mid);
    const tmp = `${target}.tmp`;
    writeFileSync(tmp, JSON.stringify(Array.isArray(videos) ? videos : []), 'utf8');
    renameSync(tmp, target);
  }

  /** 清空视频分片内存缓存：传 mid 清单个，不传清全部（P1-7） */
  invalidateVideosCache(mid) {
    if (mid == null) this._videos.clear();
    else this._videos.delete(Number(mid));
  }

  /**
   * 取某个 UP 的视频（懒加载 + 缓存）。
   * 分片丢了但主库说有视频时，就地降级成"待重抓"且**不缓存空数组**（P1-7）：
   * 磁盘分片被恢复后，无需重启即可重新读到并自动清除 videosMissing。
   */
  getVideos(mid) {
    const id = Number(mid);
    const cached = this._videos.get(id);
    if (cached) return cached;

    let list = [];
    let readFailed = false;
    try {
      const f = this.videoFile(id);
      if (existsSync(f)) {
        const parsed = JSON.parse(readFileSync(f, 'utf8'));
        if (Array.isArray(parsed)) list = parsed;
      }
    } catch (e) {
      readFailed = true;
      console.warn(`[store] 读取 ${id} 的视频分片失败：${e.message}`);
    }

    const up = this.data.ups[id];
    if (!list.length && up && up.videoCount > 0) {
      console.warn(`[store] ${id} 的视频分片缺失（元数据记 ${up.videoCount} 个），已标记为待重抓`);
      Object.assign(up, summarizeVideos([]), { videosMissing: true, status: 'fail' });
      up.error = '视频分片丢失，需要重抓';
      this.touch();
      // 降级时不把 [] 写入 _videos，分片恢复后下次读取即可生效（P1-7）
      return list;
    }
    if (readFailed || (!list.length && up?.videosMissing)) {
      return list;
    }
    if (list.length && up?.videosMissing) {
      // 曾经降级过，现在磁盘分片已恢复：同步回填摘要并清掉缺失标记
      Object.assign(up, summarizeVideos(list), { videosMissing: false });
      if (up.status === 'fail' && up.error === '视频分片丢失，需要重抓') {
        up.status = 'ok';
        up.error = '';
      }
      this.touch();
    }
    this._videos.set(id, list);
    return list;
  }

  /** 需要视频本体的场景（分类、候选提取、导出）用这个，保证每条都带 videos */
  listUpsWithVideos(opts) {
    return this.listUps(opts).map((u) => ({ ...u, videos: this.getVideos(u.mid) }));
  }

  /* ---------------- 读写 ---------------- */

  load() {
    // 先读，不预检：existsSync 对 EACCES/EPERM 也返回 false，会把「读不了」当成「新库」，
    // 紧接着空库被 touch() 写回，原文件就被盖掉了（P1-1 残留②）
    let raw;
    const delays = this._loadRetryDelays ?? [50, 100, 150];
    const readFn = this._readFile ?? readFileSync;
    for (let i = 0; ; i++) {
      try {
        raw = readFn(this.file, 'utf8');
        break;
      } catch (e) {
        if (e.code === 'ENOENT') return this; // 真的没有这个文件 = 新库
        // 杀软/索引器占用通常持续几十到两百毫秒，用 Atomics.wait 做真实退避；
        // 非瞬时错误（如 EISDIR）直接抛，不白等（P1-1 残留④）
        if (RETRYABLE_IO.has(e.code) && i < delays.length) {
          sleepSync(delays[i]);
          continue;
        }
        throw new Error(`读取数据文件失败（${e.code || e.message}）：${this.file}。文件未被改动。`);
      }
    }

    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      if (!(e instanceof SyntaxError)) throw e;
      return this._corrupt(`不是合法 JSON：${e.message}`);
    }

    // 合法 JSON 但不是对象（null / 数组 / 数字）也算损坏：否则 parsed.schemaVersion 会抛
    // TypeError 逃出 load()，桌面版直接「启动失败」，比当损坏重开更糟（P1-1 残留③）
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const kind = parsed === null ? 'null' : Array.isArray(parsed) ? 'array' : typeof parsed;
      return this._corrupt(`内容不是对象（${kind}）`);
    }

    this.data = { ...EMPTY(), ...parsed };
    if (!this.data.ups || typeof this.data.ups !== 'object') this.data.ups = {};
    if (!this.data.assignments || typeof this.data.assignments !== 'object') this.data.assignments = {};

    // 逐级迁移到当前格式；老文件没有版本号按 v1 处理。
    // 注意：必须从"原始文件"里取版本号 —— this.data 已经被 EMPTY() 的默认值填成当前版本了。
    const from = Number(parsed.schemaVersion ?? parsed.version) || 1;
    if (from >= SCHEMA_VERSION) return this;

    // 迁移会删字段（v2→v3 要把 videos 搬出去），失败就不可逆，先留一份原件。
    // 名字带本地时间戳（UTC 会比本地早 8 小时），只保留最近 3 份（P1-2 残留⑥）
    const preBak = `${this.file}.pre-v${SCHEMA_VERSION}-${localStamp()}.bak`;
    try {
      copyFileSync(this.file, preBak);
      pruneBackups(this.file, 3);
    } catch (e) {
      console.warn(`[store] 迁移前备份失败（继续迁移）：${e.message}`);
    }

    // 在**副本**上迁移：中途失败时内存里还是原件，不会出现「新格式数据 + 旧版本号」，
    // 也就不怕运行中某次 touch() 把这个中间态写回磁盘（P1-2）
    const draft = structuredClone(this.data);
    for (let v = from; v < SCHEMA_VERSION; v++) {
      const fn = MIGRATIONS[v - 1];
      if (!fn) continue;
      try {
        fn(draft, this);
      } catch (e) {
        // 链式迁移，前一步没成功不能往后走。
        // 不 throw 到上层 —— 那会被当成文件损坏、1522 个 UP 全没。
        // 丢弃 draft，保持旧格式 + 旧版本号，下次启动重试。
        this.migrateError = `数据迁移 v${v} → v${v + 1} 失败：${e.message}`;
        console.error(`[store] ${this.migrateError}`);
        // 版本号必须显式回填：老文件只有 version 字段，展开后 this.data.schemaVersion
        // 拿的是 EMPTY() 的当前版本 —— 不回填就会以「v1 数据 + v4 版本号」落盘，
        // 下次启动直接跳过迁移，数据永远停在半迁移态
        this.data.schemaVersion = from;
        return this;
      }
    }

    this.data = draft;
    this.data.schemaVersion = SCHEMA_VERSION;
    this.migrated = true;
    console.log(`[store] 数据已从 v${from} 迁移到 v${SCHEMA_VERSION}（原始文件备份在 ${preBak}）`);
    return this;
  }

  /**
   * 备份后重开空库。
   * 备份失败就抛 —— 绝不能「日志说已备份、其实没备份」还继续把空库写回（P1-1 残留①）。
   */
  _corrupt(reason) {
    const bak = `${this.file}.broken-${Date.now()}`;
    try {
      renameSync(this.file, bak);
    } catch (e) {
      throw new Error(
        `数据文件损坏（${reason}），但无法备份到 ${bak}（${e.message}）。文件保持原样，请手动处理。`
      );
    }
    // 主库改名了，videos/ 还留着的话：重开后 ups 是空的，但 getVideos(mid) 仍能读到旧分片，
    // 重抓同一个 UP 会拿旧视频做分类（脏数据）。一起挪走。
    const vidBak = `${this.videosDir}.broken-${Date.now()}`;
    try {
      if (existsSync(this.videosDir)) renameSync(this.videosDir, vidBak);
    } catch (e) {
      console.warn(`[store] 视频分片目录备份失败（${e.message}），重开后可手动删除 ${this.videosDir}`);
    }
    console.warn(`[store] 数据文件${reason}，已备份到 ${bak}`);
    this.data = EMPTY();
    return this;
  }

  /**
   * 立即落盘（原子写：先写 .tmp 再 rename）。
   * @returns {{ok:boolean, failed:number[], reason?:string, error?:string}}
   */
  flush() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }

    // 先写视频分片，再写主库。
    // 顺序反了会出「主库记着 5 个视频、分片没落盘」的不一致 —— 那正是
    // getVideos() 判定「分片丢失」并降级成待重抓的条件，数据会静默消失。
    const failed = [];
    for (const mid of [...this._dirtyVideos]) {
      try {
        this.writeVideos(mid, this._videos.get(mid) ?? []);
        this._dirtyVideos.delete(mid);
      } catch (e) {
        failed.push(Number(mid));
        console.error(`[store] 写 ${mid} 的视频分片失败：${e.message}`);
      }
    }

    // 有分片没写成功：这次不写主库，保持 dirty 等下次重试。
    // 宁可主库落后，也不能让主库先记下「有 N 个视频」而磁盘上没有 ——
    // 那种状态下次启动会被当成「分片丢失」，用户的视频就真没了。
    if (failed.length) {
      this._fails = (this._fails ?? 0) + 1;
      this._dirty = true;
      this._schedule();
      return { ok: false, failed, reason: 'videos_write_failed' };
    }

    try {
      mkdirSync(dirname(this.file), { recursive: true });
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.data), 'utf8');
      renameSync(tmp, this.file);
    } catch (e) {
      this._fails = (this._fails ?? 0) + 1;
      this._dirty = true;
      this._schedule();
      console.error(`[store] 写主库失败：${e.message}`);
      return { ok: false, failed: [], reason: 'main_write_failed', error: e.message };
    }

    // 主库写成功之后才清 dirty
    this._dirty = false;
    this._fails = 0;
    return { ok: true, failed: [] };
  }

  /** 排一次防抖写盘。touch 和 flush 失败重试共用；连续失败会退避，避免磁盘满时刷屏 */
  _schedule() {
    if (this._timer) return this;
    const backoff = Math.min(Math.pow(2, Math.min(this._fails ?? 0, 4)), 16);
    this._timer = setTimeout(() => {
      this._timer = null;
      if (this._dirty) this.flush();
    }, this.saveDelay * backoff);
    return this;
  }

  /** 标记变更，合并写盘，避免每个 UP 都完整序列化一次 */
  touch() {
    this._dirty = true;
    this._ver += 1;
    return this._schedule();
  }

  /* ---------------- 账号 / 关注列表 ---------------- */

  setAccount(acc) {
    this.data.account = { ...acc, ts: Date.now() };
    return this.touch();
  }

  getAccount() {
    return this.data.account;
  }

  /**
   * 记录关注列表的同步结果。
   *
   * 只存摘要，不存 list —— list 里的 uname/face/sign 在 ups 里已经有一份，
   * 重复存要白占 374KB（主库的 31%），每次写盘都要多序列化一遍。
   * 对外要 list 的地方（导出包）用 followingsForExport() 按需重建。
   */
  setFollowings(rec) {
    const { list, ...rest } = rec ?? {};
    this.data.followings = {
      ...rest,
      total: rest.total ?? (Array.isArray(list) ? list.length : 0),
      ts: rest.ts ?? Date.now(),
    };
    return this.touch();
  }

  getFollowings() {
    return this.data.followings;
  }

  /**
   * 导出用的 followings：从 ups 重建 list，保证 `bilifan/1` 的对外格式不变。
   * mtime 没存（合并逻辑只用 ts 和 list 长度），返回 0 而不是编一个假时间。
   */
  followingsForExport() {
    const f = this.data.followings;
    if (!f) return null;
    const list = this.listUps().map((u) => ({
      mid: Number(u.mid),
      uname: u.uname ?? '',
      face: u.face ?? '',
      sign: u.sign ?? '',
      mtime: 0,
      tag: u.origTag ? [u.origTag] : null,
    }));
    return {
      total: f.total ?? list.length,
      pages: f.pages ?? 1,
      ts: f.ts ?? 0,
      list,
    };
  }

  /** 用关注列表同步 ups 索引（新增补齐、取关的标 removed 而不是直接删） */
  syncFollowings(list) {
    const seen = new Set();
    for (const u of list) {
      seen.add(u.mid);
      const prev = this.data.ups[u.mid];
      const firstTag = Array.isArray(u.tag) ? u.tag[0] : u.tag;
      const origTag = firstTag == null || !Number.isFinite(Number(firstTag)) ? 0 : Number(firstTag);
      const special = Array.isArray(u.tag) ? u.tag.some((t) => Number(t) === -10) : origTag === -10;
      this.data.ups[u.mid] = {
        ...(prev ?? { ...summarizeVideos([]), fetchedAt: 0, status: 'pending' }),
        mid: u.mid,
        uname: u.uname,
        face: u.face,
        sign: u.sign ?? '',
        origTag,
        special,
        removed: false,
      };
    }
    for (const [mid, up] of Object.entries(this.data.ups)) {
      if (!seen.has(Number(mid))) up.removed = true;
    }
    return this.touch();
  }

  /* ---------------- UP 数据 ---------------- */

  getUp(mid) {
    return this.data.ups[mid] ?? null;
  }

  listUps({ includeRemoved = false } = {}) {
    return Object.values(this.data.ups).filter((u) => includeRemoved || !u.removed);
  }

  saveUpVideos(mid, { videos, errors = [], tagFail = 0, tagsSkipped = false, mode, tagLimit, withTname, fans, emptyKind, tids }) {
    const up = this.data.ups[mid];
    if (!up) return this;
    const list = Array.isArray(videos) ? videos : [];

    // 最后一道保险：原来有视频、这次拿到空，除非明确「确认没投稿」，否则不覆盖。
    // 一次误传空数组就能把整个分片清掉，这种事故的代价太高了。
    const prevCount = up.videoCount ?? (Array.isArray(up.videos) ? up.videos.length : 0);
    if (!list.length && prevCount > 0 && emptyKind !== 'no-upload') {
      console.warn(`[store] ${mid} 本次没拿到视频（原有 ${prevCount} 个），保留原数据不覆盖`);
      return this;
    }

    // 视频本体进分片目录，主库只留摘要（videoCount / taggedCount / …）
    this._videos.set(Number(mid), list);
    this._dirtyVideos.add(Number(mid));
    Object.assign(up, summarizeVideos(list));
    delete up.videos; // 老数据迁移后可能还挂着，顺手清掉
    delete up.videosMissing;
    // UP 级分区分布：抓列表时顺手就能拿到，比逐视频查 tname 便宜得多
    if (Array.isArray(tids)) {
      up.tids = tids;
      up.tidsAt = Date.now();
    }
    // 记录本次用的强度：下次换高强度时据此判断能不能只补缺口
    if (mode) up.fetchedMode = mode;
    if (tagLimit != null) up.fetchedTagLimit = Number(tagLimit) || 0;
    if (withTname != null) up.fetchedWithTname = !!withTname;
    if (fans != null) up.fans = Number(fans);
    up.errors = errors;
    up.tagFail = tagFail;
    up.tagsSkipped = tagsSkipped;
    up.fetchedAt = Date.now();
    up.status = list.length ? 'ok' : 'empty';
    // no-upload = 确认没有投稿（总投稿数为 0），以后不再重抓
    up.emptyKind = list.length ? null : (emptyKind ?? null);
    delete up.error;
    return this.touch();
  }

  /**
   * 只写 UP 的分区分布，不碰视频数据（批量补分区用）。
   * 形状：[{ tid, name, count }]，按投稿数降序。
   */
  saveUpTids(mid, tids) {
    const up = this.data.ups[mid];
    if (!up) return this;
    up.tids = Array.isArray(tids) ? tids : [];
    up.tidsAt = Date.now();
    return this.touch();
  }

  /** 还没拿到分区分布的 UP —— 批量补分区就是抓这些 */
  upsMissingTids({ limit = 0 } = {}) {
    const list = this.listUps().filter(
      (u) => (u.videoCount ?? (Array.isArray(u.videos) ? u.videos.length : 0)) > 0 && !u.tids?.length
    );
    return limit > 0 ? list.slice(0, limit) : list;
  }

  failUp(mid, message, code) {
    const up = this.data.ups[mid];
    if (!up) return this;
    up.status = 'fail';
    up.error = message;
    up.errorCode = code;
    up.failedAt = Date.now();
    // -996 表示接口返回空内容（可重试），和「账号真的没投稿」不是一回事
    if (code === -996) up.emptyKind = 'blocked';
    return this.touch();
  }

  /** 需要抓的 UP：没有视频、或超过 ttl 小时、或上次失败过（失败也要重试） */
  /** ttlHours=0（默认）表示永久保存，不因为"放久了"而重抓 */
  pendingUps({ ttlHours = 0, retryFailed = true, limit = 0, maxUps = 0, mids = null } = {}) {
    const cap = Math.max(0, limit || maxUps || 0);
    const now = Date.now();
    const ttlMs = ttlHours * 3600e3;
    let list = this.listUps().filter((u) => {
      if (u.emptyKind === 'no-upload' && ttlHours >= 0) return false; // 确认没投稿，别再来回抓
      // 优先用摘要；老格式（迁移失败时）退回读 videos 长度，别因此把所有 UP 都判成"没视频"
      const vc = u.videoCount ?? (Array.isArray(u.videos) ? u.videos.length : 0);
      const fresh = ttlHours > 0 ? u.fetchedAt && now - u.fetchedAt < ttlMs : !!u.fetchedAt;
      if (vc > 0 && fresh) return false;
      if (u.status === 'fail' && !retryFailed && !fresh) return false;
      return true;
    });
    if (mids) {
      const set = new Set(mids.map(Number));
      list = list.filter((u) => set.has(u.mid));
    }
    list.sort((a, b) => (a.fetchedAt || 0) - (b.fetchedAt || 0)); // 最久没抓的优先
    if (cap > 0) list = list.slice(0, cap);
    return list;
  }

  /* ---------------- 分类 / 手动归属 ---------------- */

  setCategories(cats) {
    this.data.categories = cats;
    return this.touch();
  }

  getCategories() {
    return this.data.categories;
  }

  /** 单分类（兼容旧调用）：传 null 表示清除 */
  setAssignment(mid, category) {
    return this.setAssignments(mid, category == null ? [] : [category]);
  }

  /** 多分类：传空数组等于清除手动归属 */
  setAssignments(mid, list) {
    const clean = (Array.isArray(list) ? list : [list])
      .map((x) => String(x ?? '').trim())
      .filter(Boolean)
      .slice(0, 10);
    if (!clean.length) delete this.data.assignments[mid];
    else this.data.assignments[String(mid)] = [...new Set(clean)];
    return this.touch();
  }

  /** 返回 { mid: string[] }，保证是数组 */
  getAssignments() {
    const out = {};
    for (const [mid, v] of Object.entries(this.data.assignments ?? {})) {
      const arr = Array.isArray(v) ? v.filter(Boolean) : v ? [String(v)] : [];
      if (arr.length) out[mid] = arr;
    }
    return out;
  }

  clearAssignments() {
    this.data.assignments = {};
    return this.touch();
  }

  /** 导入数据包后整体替换（merge 的结果是完整快照，命中项带 videos） */
  applyMerge({ ups, followings, categories, assignments }) {
    if (ups) {
      // 整体替换：缓存和待写集都要清空，否则会残留旧 UP 的视频
      this._videos.clear();
      this._dirtyVideos.clear();
      const meta = {};
      for (const [mid, u] of Object.entries(ups)) {
        const { videos, ...rest } = u ?? {};
        const id = Number(mid);
        const prev = this.data.ups[id] ?? {};

        // 没有 videos 字段 = 摘要形态（本地原有记录，或导入包没提到这个 UP）。
        // 这种记录不能碰分片：之前这里无条件 list=[] 再 summarizeVideos([])，
        // 一次导入就把全部 1500 个分片重写成空。
        if (!Array.isArray(videos)) {
          meta[mid] = { ...prev, ...rest };
          continue;
        }

        this._videos.set(id, videos);
        this._dirtyVideos.add(id);
        meta[mid] = { ...prev, ...rest, ...summarizeVideos(videos), videosMissing: false };
        delete meta[mid].videos;
      }
      this.data.ups = meta;
    }
    if (followings) {
      // 导入包里的 followings 带 list，主库只留摘要（和 setFollowings 一个口径）
      const { list, ...rest } = followings;
      this.data.followings = {
        ...rest,
        total: rest.total ?? (Array.isArray(list) ? list.length : 0),
        ts: rest.ts ?? 0,
      };
    }
    if (Array.isArray(categories) && categories.length) this.data.categories = categories;
    if (assignments && Object.keys(assignments).length) this.data.assignments = assignments;
    this.touch();
    this.flush();
    return this;
  }

  /* ---------------- 统计 ---------------- */

  /** 数据版本号（分类缓存用） */
  get version() {
    return this._ver;
  }

  stats() {
    const ups = this.listUps();
    // 一律读摘要，绝不为了计数去读 13k 个视频
    const count = (u) => u.videoCount ?? (Array.isArray(u.videos) ? u.videos.length : 0);
    const withVideos = ups.filter((u) => count(u) > 0).length;
    const failed = ups.filter((u) => u.status === 'fail').length;
    const videos = ups.reduce((n, u) => n + count(u), 0);
    return {
      ups: ups.length,
      withVideos,
      failed,
      empty: ups.filter((u) => u.status === 'empty').length,
      // 待抓 = 从没抓过（特别关注按设计不参与，不算）
      pending: ups.filter((u) => !u.fetchedAt).length,
      // 抓过但确实没有投稿（空号/注销/纯动态 UP）
      noVideos: ups.filter((u) => u.fetchedAt && !count(u)).length,
      noUpload: ups.filter((u) => u.emptyKind === 'no-upload').length,
      blocked: ups.filter((u) => u.emptyKind === 'blocked').length,
      videosMissing: ups.filter((u) => u.videosMissing).length,
      // 有视频但还没拿到分区分布的（补分区的待办量）
      missingTids: ups.filter((u) => count(u) > 0 && !u.tids?.length).length,
      videos,
      special: ups.filter((u) => u.special).length,
      assignments: Object.keys(this.data.assignments).length,
      account: this.data.account,
      followingsAt: this.data.followings?.ts ?? 0,
      // list 已经不再持久化，没有 total 时退回 ups 数量
      followingsCount: this.data.followings?.total ?? ups.length,
    };
  }
}
