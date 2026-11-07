/**
 * store.js — 本地数据仓储
 *
 * 为什么不用 SQLite：Node 22 的 node:sqlite 还是实验特性，better-sqlite3 要本地编译。
 * 1500 个 UP 的完整数据约 6~8MB，单文件 JSON + 原子写足够，且零依赖、好备份。
 * 对外只暴露方法，将来换 SQLite 只改这个文件。
 *
 * 数据形状：
 * {
 *   version: 1,
 *   account: { mid, uname, face, ts },
 *   followings: { list: [...], total, pages, ts },
 *   ups: { "<mid>": { mid, uname, face, origTag, special, videos, fetchedAt, status, error } },
 *   categories: [{ name, keywords }],
 *   assignments: { "<mid>": "分类名" },   // 手动纠偏，独立持久化
 *   writebackLog: [...]
 * }
 */

import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * 数据格式版本。每次改动 db.json 的结构就 +1，并在 MIGRATIONS 里补一条。
 * 为什么要有：外置视频、多分类这些改动都改过结构，没有版本号就只能靠"看字段猜"。
 */
const SCHEMA_VERSION = 2;

/**
 * 迁移链：从旧版本逐级升到当前版本。
 * 每条只处理 version → version+1，返回是否改过数据。
 */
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

export class Store {
  /**
   * @param {string} file 数据文件路径
   * @param {object} [opts]
   * @param {number} [opts.saveDelay] 合并写入的延迟，默认 800ms
   */
  constructor(file, { saveDelay = 800 } = {}) {
    this.file = file;
    this.saveDelay = saveDelay;
    this.data = EMPTY();
    this._timer = null;
    this._dirty = false;
    this._ver = 0; // 数据版本：任何写入都 +1，用于让分类缓存失效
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

  load() {
    try {
      if (!existsSync(this.file)) return this;
      const raw = readFileSync(this.file, 'utf8');
      const parsed = JSON.parse(raw);
      this.data = { ...EMPTY(), ...parsed };
      if (!this.data.ups || typeof this.data.ups !== 'object') this.data.ups = {};
      if (!this.data.assignments || typeof this.data.assignments !== 'object') this.data.assignments = {};

      // 逐级迁移到当前格式；老文件没有版本号按 v1 处理。
      // 注意：必须从"原始文件"里取版本号 —— this.data 已经被 EMPTY() 的默认值填成当前版本了。
      const from = Number(parsed.schemaVersion ?? parsed.version) || 1;
      if (from < SCHEMA_VERSION) {
        for (let v = from; v < SCHEMA_VERSION; v++) {
          const fn = MIGRATIONS[v - 1];
          if (!fn) continue;
          try {
            if (fn(this.data)) this.migrated = true;
          } catch (e) {
            console.warn(`[store] 迁移 v${v} → v${v + 1} 失败：${e.message}`);
          }
        }
        this.data.schemaVersion = SCHEMA_VERSION;
        this.migrated = true;
        console.log(`[store] 数据已从 v${from} 迁移到 v${SCHEMA_VERSION}`);
      }
    } catch (e) {
      // 文件损坏不能让程序起不来：备份后重开
      const bak = `${this.file}.broken-${Date.now()}`;
      try {
        renameSync(this.file, bak);
      } catch {}
      console.warn(`[store] 数据文件损坏，已备份到 ${bak}：${e.message}`);
      this.data = EMPTY();
    }
    return this;
  }

  /** 立即落盘（原子写：先写 .tmp 再 rename） */
  flush() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    this._dirty = false;
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data), 'utf8');
    renameSync(tmp, this.file);
    return this;
  }

  /** 标记变更，合并写盘，避免每个 UP 都完整序列化一次 */
  touch() {
    this._dirty = true;
    this._ver += 1;
    if (this._timer) return this;
    this._timer = setTimeout(() => {
      this._timer = null;
      if (this._dirty) {
        try {
          this.flush();
        } catch (e) {
          console.error('[store] 写盘失败', e);
        }
      }
    }, this.saveDelay);
    return this;
  }

  /* ---------------- 账号 / 关注列表 ---------------- */

  setAccount(acc) {
    this.data.account = { ...acc, ts: Date.now() };
    return this.touch();
  }

  getAccount() {
    return this.data.account;
  }

  setFollowings(rec) {
    this.data.followings = { ...rec, ts: rec.ts ?? Date.now() };
    return this.touch();
  }

  getFollowings() {
    return this.data.followings;
  }

  /** 用关注列表同步 ups 索引（新增补齐、取关的标 removed 而不是直接删） */
  syncFollowings(list) {
    const seen = new Set();
    for (const u of list) {
      seen.add(u.mid);
      const prev = this.data.ups[u.mid];
      const origTag = Array.isArray(u.tag) ? Number(u.tag[0]) : Number(u.tag) || 0;
      this.data.ups[u.mid] = {
        ...(prev ?? { videos: [], fetchedAt: 0, status: 'pending' }),
        mid: u.mid,
        uname: u.uname,
        face: u.face,
        sign: u.sign ?? '',
        origTag,
        special: origTag === -10,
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

  saveUpVideos(mid, { videos, errors = [], tagFail = 0, tagsSkipped = false, mode, tagLimit, withTname, fans, emptyKind }) {
    const up = this.data.ups[mid];
    if (!up) return this;
    up.videos = videos;
    // 记录本次用的强度：下次换高强度时据此判断能不能只补缺口
    if (mode) up.fetchedMode = mode;
    if (tagLimit != null) up.fetchedTagLimit = Number(tagLimit) || 0;
    if (withTname != null) up.fetchedWithTname = !!withTname;
    if (fans != null) up.fans = Number(fans);
    up.errors = errors;
    up.tagFail = tagFail;
    up.tagsSkipped = tagsSkipped;
    up.fetchedAt = Date.now();
    up.status = videos.length ? 'ok' : 'empty';
    // no-upload = 确认没有投稿（总投稿数为 0），以后不再重抓
    up.emptyKind = videos.length ? null : (emptyKind ?? null);
    delete up.error;
    return this.touch();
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
      const hasVideos = Array.isArray(u.videos) && u.videos.length > 0;
      const fresh = ttlHours > 0 ? u.fetchedAt && now - u.fetchedAt < ttlMs : !!u.fetchedAt;
      if (hasVideos && fresh) return false;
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

  /** 导入数据包后整体替换（merge 结果已经是完整快照） */
  applyMerge({ ups, followings, categories, assignments }) {
    if (ups) this.data.ups = ups;
    if (followings) this.data.followings = followings;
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
    const withVideos = ups.filter((u) => u.videos?.length).length;
    const failed = ups.filter((u) => u.status === 'fail').length;
    const videos = ups.reduce((n, u) => n + (u.videos?.length ?? 0), 0);
    return {
      ups: ups.length,
      withVideos,
      failed,
      empty: ups.filter((u) => u.status === 'empty').length,
      // 待抓 = 从没抓过（特别关注按设计不参与，不算）
      pending: ups.filter((u) => !u.fetchedAt).length,
      // 抓过但确实没有投稿（空号/注销/纯动态 UP）
      noVideos: ups.filter((u) => u.fetchedAt && !u.videos?.length).length,
      noUpload: ups.filter((u) => u.emptyKind === 'no-upload').length,
      blocked: ups.filter((u) => u.emptyKind === 'blocked').length,
      videos,
      special: ups.filter((u) => u.special).length,
      assignments: Object.keys(this.data.assignments).length,
      account: this.data.account,
      followingsAt: this.data.followings?.ts ?? 0,
      followingsCount: this.data.followings?.list?.length ?? 0,
    };
  }
}
