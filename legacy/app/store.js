/**
 * store.js — 本地数据仓储
 *
 * 主库（db.json，schemaVersion >= 3）只存视频摘要，完整视频本体外置在 videos/<mid>.json。
 * 原子写、损坏备份与版本迁移见 ./store-io.js。
 */

import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { SRC_DIR } from './paths.js';
import {
  SCHEMA_VERSION,
  summarizeVideos,
  EMPTY,
  writeFileAtomic,
  videosEqual,
  backupCorruptStore,
  loadStoreFile,
} from './store-io.js';

export { SCHEMA_VERSION, summarizeVideos, writeFileAtomic };

const { parseOrigTag } = await import(pathToFileURL(join(SRC_DIR, 'portable.js')).href);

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
    this.videosDir = join(dirname(file), 'videos');
    this.saveDelay = saveDelay;
    this._loadRetryDelays = loadRetryDelays;
    this._readFile = _readFile;
    this.data = EMPTY();
    this._timer = null;
    this._dirty = false;
    this._ver = 0;
    this._videos = new Map();
    this._dirtyVideos = new Set();
    this.load();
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

  /** 同步写单个分片（唯一临时文件名原子写，P2-7） */
  writeVideos(mid, videos) {
    writeFileAtomic(this.videoFile(mid), JSON.stringify(Array.isArray(videos) ? videos : []));
  }

  /** 清空视频分片内存缓存：传 mid 清单个，不传清全部（P1-7） */
  invalidateVideosCache(mid) {
    if (mid == null) this._videos.clear();
    else this._videos.delete(Number(mid));
  }

  /**
   * 取某个 UP 的视频（懒加载 + 缓存）。
   * 分片丢了但主库说有视频时就地降级成"待重抓"且不缓存空数组（P1-7）。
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
      return list;
    }
    if (readFailed || (!list.length && up?.videosMissing)) {
      return list;
    }
    if (list.length && up?.videosMissing) {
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
    return loadStoreFile(this);
  }

  _corrupt(reason) {
    return backupCorruptStore(this, reason);
  }

  /**
   * 立即落盘（先写分片再写主库，均走唯一临时文件名原子写）。
   * @returns {{ok:boolean, failed:number[], reason?:string, error?:string}}
   */
  flush() {
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }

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

    if (failed.length) {
      this._fails = (this._fails ?? 0) + 1;
      this._dirty = true;
      this._schedule();
      return { ok: false, failed, reason: 'videos_write_failed' };
    }

    try {
      writeFileAtomic(this.file, JSON.stringify(this.data));
    } catch (e) {
      this._fails = (this._fails ?? 0) + 1;
      this._dirty = true;
      this._schedule();
      console.error(`[store] 写主库失败：${e.message}`);
      return { ok: false, failed: [], reason: 'main_write_failed', error: e.message };
    }

    this._dirty = false;
    this._fails = 0;
    return { ok: true, failed: [] };
  }

  _schedule() {
    if (this._timer) return this;
    const backoff = Math.min(Math.pow(2, Math.min(this._fails ?? 0, 4)), 16);
    this._timer = setTimeout(() => {
      this._timer = null;
      if (this._dirty) this.flush();
    }, this.saveDelay * backoff);
    return this;
  }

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

  syncFollowings(list) {
    const seen = new Set();
    for (const u of list) {
      seen.add(u.mid);
      const prev = this.data.ups[u.mid];
      const { origTag, special } = parseOrigTag(u.tag);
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

    const prevCount = up.videoCount ?? (Array.isArray(up.videos) ? up.videos.length : 0);
    if (!list.length && prevCount > 0 && emptyKind !== 'no-upload') {
      console.warn(`[store] ${mid} 本次没拿到视频（原有 ${prevCount} 个），保留原数据不覆盖`);
      return this;
    }

    this._videos.set(Number(mid), list);
    this._dirtyVideos.add(Number(mid));
    Object.assign(up, summarizeVideos(list));
    delete up.videos;
    delete up.videosMissing;
    if (Array.isArray(tids)) {
      up.tids = tids;
      up.tidsAt = Date.now();
    }
    if (mode) up.fetchedMode = mode;
    if (tagLimit != null) up.fetchedTagLimit = Number(tagLimit) || 0;
    if (withTname != null) up.fetchedWithTname = !!withTname;
    if (fans != null) up.fans = Number(fans);
    up.errors = errors;
    up.tagFail = tagFail;
    up.tagsSkipped = tagsSkipped;
    up.fetchedAt = Date.now();
    up.status = list.length ? 'ok' : 'empty';
    up.emptyKind = list.length ? null : (emptyKind ?? null);
    delete up.error;
    return this.touch();
  }

  saveUpTids(mid, tids) {
    const up = this.data.ups[mid];
    if (!up) return this;
    up.tids = Array.isArray(tids) ? tids : [];
    up.tidsAt = Date.now();
    return this.touch();
  }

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
    if (code === -996) up.emptyKind = 'blocked';
    return this.touch();
  }

  pendingUps({ ttlHours = 0, retryFailed = true, limit = 0, maxUps = 0, mids = null } = {}) {
    const cap = Math.max(0, limit || maxUps || 0);
    const now = Date.now();
    const ttlMs = ttlHours * 3600e3;
    let list = this.listUps().filter((u) => {
      if (u.emptyKind === 'no-upload' && ttlHours >= 0) return false;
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
    list.sort((a, b) => (a.fetchedAt || 0) - (b.fetchedAt || 0));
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

  setAssignment(mid, category) {
    return this.setAssignments(mid, category == null ? [] : [category]);
  }

  setAssignments(mid, list) {
    const clean = (Array.isArray(list) ? list : [list])
      .map((x) => String(x ?? '').trim())
      .filter(Boolean)
      .slice(0, 10);
    if (!clean.length) delete this.data.assignments[mid];
    else this.data.assignments[String(mid)] = [...new Set(clean)];
    return this.touch();
  }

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

  /**
   * 导入数据包后合并落盘（P2-6）：
   *   1. 仅对视频内容确实变化（或磁盘分片尚未落盘）的 UP 标脏，避免一次导入重写全部 ~1500 个未变分片；
   *   2. 显式传入 assignments 对象（含空对象 {}）时允许覆盖/清空本地归属，传入 undefined 则保持不变。
   */
  applyMerge({ ups, followings, categories, assignments }) {
    if (ups) {
      const prevCache = new Map(this._videos);
      const nextVideos = new Map();
      const nextDirty = new Set();
      const meta = {};
      for (const [mid, u] of Object.entries(ups)) {
        const { videos, ...rest } = u ?? {};
        const id = Number(mid);
        const prev = this.data.ups[id] ?? {};

        if (!Array.isArray(videos)) {
          if (prevCache.has(id)) nextVideos.set(id, prevCache.get(id));
          meta[mid] = { ...prev, ...rest };
          continue;
        }

        nextVideos.set(id, videos);
        const prevList = prevCache.get(id);
        const unchanged =
          prevCache.has(id) &&
          videosEqual(prevList, videos) &&
          (!videos.length || existsSync(this.videoFile(id)));
        if (!unchanged) nextDirty.add(id);

        meta[mid] = { ...prev, ...rest, ...summarizeVideos(videos), videosMissing: false };
        delete meta[mid].videos;
      }
      this._videos = nextVideos;
      this._dirtyVideos = nextDirty;
      this.data.ups = meta;
    }
    if (followings) {
      const { list, ...rest } = followings;
      this.data.followings = {
        ...rest,
        total: rest.total ?? (Array.isArray(list) ? list.length : 0),
        ts: rest.ts ?? 0,
      };
    }
    if (Array.isArray(categories) && categories.length) this.data.categories = categories;
    if (assignments && typeof assignments === 'object' && !Array.isArray(assignments)) {
      const norm = {};
      for (const [mid, v] of Object.entries(assignments)) {
        const arr = (Array.isArray(v) ? v : v ? [v] : []).map((x) => String(x ?? '').trim()).filter(Boolean);
        if (arr.length) norm[String(mid)] = [...new Set(arr)];
      }
      this.data.assignments = norm;
    }
    this.touch();
    this.flush();
    return this;
  }

  /* ---------------- 统计 ---------------- */

  get version() {
    return this._ver;
  }

  stats() {
    const ups = this.listUps();
    const count = (u) => u.videoCount ?? (Array.isArray(u.videos) ? u.videos.length : 0);
    const withVideos = ups.filter((u) => count(u) > 0).length;
    const failed = ups.filter((u) => u.status === 'fail').length;
    const videos = ups.reduce((n, u) => n + count(u), 0);
    return {
      ups: ups.length,
      withVideos,
      failed,
      empty: ups.filter((u) => u.status === 'empty').length,
      // 待抓 = 从没抓过（特别关注按设计同样参与抓取与写回）
      pending: ups.filter((u) => !u.fetchedAt).length,
      noVideos: ups.filter((u) => u.fetchedAt && !count(u)).length,
      noUpload: ups.filter((u) => u.emptyKind === 'no-upload').length,
      blocked: ups.filter((u) => u.emptyKind === 'blocked').length,
      videosMissing: ups.filter((u) => u.videosMissing).length,
      missingTids: ups.filter((u) => count(u) > 0 && !u.tids?.length).length,
      videos,
      special: ups.filter((u) => u.special).length,
      assignments: Object.keys(this.data.assignments).length,
      account: this.data.account,
      followingsAt: this.data.followings?.ts ?? 0,
      followingsCount: this.data.followings?.total ?? ups.length,
    };
  }
}
