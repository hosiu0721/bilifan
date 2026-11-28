/**
 * wb-cache.js — 扩展工作台 IndexedDB 缓存与设置持久化
 */

import { $, state } from './wb-core.js';

let dbPromise = null;
function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open('bf_cache_v1', 2);
      req.onupgradeneeded = () => {
        const conn = req.result;
        if (!conn.objectStoreNames.contains('ups')) conn.createObjectStore('ups', { keyPath: 'mid' });
        if (!conn.objectStoreNames.contains('meta')) conn.createObjectStore('meta');
      };
      req.onsuccess = () => {
        const conn = req.result;
        conn.onclose = () => {
          dbPromise = null;
        };
        conn.onversionchange = () => {
          try {
            conn.close();
          } catch {}
          dbPromise = null;
        };
        resolve(conn);
      };
      req.onerror = () => reject(req.error);
      req.onblocked = () => reject(new Error('IndexedDB 被占用'));
    }).catch((e) => {
      dbPromise = null;
      throw e;
    });
  }
  return dbPromise;
}

const IDB_TIMEOUT = 8000;

/** 包一层超时：事务 abort / 连接失效时不能让调用方永久等待 */
function withOpTimeout(promise, ms = IDB_TIMEOUT) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, rej) => {
      timer = setTimeout(() => rej(Object.assign(new Error('本地缓存超时'), { code: -991 })), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function idbTx(mode, fn) {
  const conn = await db();
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = conn.transaction('ups', mode);
    } catch (e) {
      return reject(e);
    }
    const store = tx.objectStore('ups');
    let out;
    try {
      out = fn(store);
    } catch (e) {
      return reject(e);
    }
    tx.oncomplete = () => resolve(out);
    tx.onerror = () => reject(tx.error ?? new Error('缓存事务失败'));
    tx.onabort = () => reject(tx.error ?? new Error('缓存事务中止'));
  });
}

/* ---------------- 关注列表缓存（避免每次重翻 30 多页） ---------------- */

const FOLLOW_KEY = 'followings';

function metaReq(mode, fn) {
  return db().then(
    (conn) =>
      new Promise((resolve, reject) => {
        let tx;
        try {
          tx = conn.transaction('meta', mode);
        } catch (e) {
          return reject(e);
        }
        const store = tx.objectStore('meta');
        let out;
        try {
          out = fn(store);
        } catch (e) {
          return reject(e);
        }
        tx.oncomplete = () => resolve(out);
        tx.onerror = () => reject(tx.error ?? new Error('缓存事务失败'));
        tx.onabort = () => reject(tx.error ?? new Error('缓存事务中止'));
      })
  );
}

export async function cacheGetFollowings() {
  try {
    const list = await withOpTimeout(
      new Promise((resolve, reject) => {
        metaReq('readonly', (store) => {
          const req = store.get(FOLLOW_KEY);
          req.onsuccess = () => resolve(req.result ?? null);
          req.onerror = () => reject(req.error);
        }).catch(reject);
      })
    );
    return list && Array.isArray(list.list) && list.list.length ? list : null;
  } catch {
    return null;
  }
}

export async function cachePutFollowings(rec) {
  try {
    await withOpTimeout(
      new Promise((resolve, reject) => {
        metaReq('readwrite', (store) => {
          const req = store.put(rec, FOLLOW_KEY);
          req.onsuccess = () => resolve(true);
          req.onerror = () => reject(req.error);
        }).catch(reject);
      })
    );
    return true;
  } catch {
    return false;
  }
}

export const cacheClearFollowings = () =>
  withOpTimeout(metaReq('readwrite', (store) => store.delete(FOLLOW_KEY))).catch(() => false);

/* 缓存只是加速手段，任何异常都不该中断主流程 */
export const cachePut = (rec) =>
  withOpTimeout(idbTx('readwrite', (s) => s.put(rec))).then(
    () => true,
    (e) => {
      console.warn('[关注整理器] 写缓存失败', e);
      return false;
    }
  );

export const cacheClear = () =>
  withOpTimeout(idbTx('readwrite', (s) => s.clear())).catch((e) => {
    console.warn('[关注整理器] 清缓存失败', e);
    return false;
  });

/** 按主键直取，别在循环里做全表扫描 */
export async function cacheGet(mid) {
  try {
    const conn = await db();
    return await withOpTimeout(
      new Promise((resolve, reject) => {
        const tx = conn.transaction('ups', 'readonly');
        const req = tx.objectStore('ups').get(Number(mid));
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => reject(req.error);
        tx.onabort = () => reject(tx.error ?? new Error('缓存事务中止'));
      })
    );
  } catch (e) {
    console.warn('[关注整理器] 读缓存失败', e);
    return null;
  }
}

export async function cacheAll() {
  try {
    const conn = await db();
    return await withOpTimeout(
      new Promise((resolve, reject) => {
        const tx = conn.transaction('ups', 'readonly');
        const req = tx.objectStore('ups').getAll();
        req.onsuccess = () => resolve(req.result ?? []);
        req.onerror = () => reject(req.error);
        tx.onabort = () => reject(tx.error ?? new Error('缓存事务中止'));
      })
    );
  } catch (e) {
    console.warn('[关注整理器] 读全部缓存失败', e);
    return [];
  }
}

/* ============================ 设置 ============================ */

const SETTING_KEYS = ['recentN', 'hotN', 'limitUps', 'fetchMode', 'speed', 'cacheTtl', 'withTname', 'threshold', 'multiLabel', 'minCoverage', 'catInput'];

export async function loadSettings() {
  const got = await chrome.storage.local.get(SETTING_KEYS);
  for (const k of SETTING_KEYS) {
    if (got[k] === undefined) continue;
    const el = document.getElementById(k);
    if (!el) continue;
    if (el.type === 'checkbox') el.checked = !!got[k];
    else el.value = got[k];
  }
  syncThresholdLabel();
}

export function saveSettings() {
  const obj = {};
  for (const k of SETTING_KEYS) {
    const el = document.getElementById(k);
    if (!el) continue;
    obj[k] = el.type === 'checkbox' ? el.checked : el.value;
  }
  chrome.storage.local.set(obj);
  updateEstimate();
}

export function syncThresholdLabel() {
  $('#thresholdVal').textContent = (Number($('#threshold').value) / 100).toFixed(2);
}

export function updateEstimate() {
  const recentN = Math.max(1, Number($('#recentN').value) || 5);
  const hotN = Math.max(1, Number($('#hotN').value) || 5);
  const limit = Math.max(0, Number($('#limitUps').value) || 0);
  const mode = $('#fetchMode')?.value || 'standard';
  const pulls = mode === 'lite' ? 1 : 2;
  const tagLimit = mode === 'lite' ? 3 : mode === 'standard' ? 5 : 10;
  const extra = $('#withTname').checked ? Math.min(recentN + hotN, 10) : 0;
  const per = pulls + tagLimit + extra;

  const n = state.ups.length ? (limit > 0 ? Math.min(state.ups.length, limit) : state.ups.length) : 0;
  if (!n) {
    $('#reqEstimate').textContent = `每个 UP 约 ${per} 个请求 · 约 2~5 秒`;
    return;
  }
  const mins = Math.max(1, Math.round((n * per * 0.22) / 60));
  $('#reqEstimate').textContent = `${n} 个 UP · 约 ${n * per} 个请求 · 预计 ${mins} 分钟`;
}
