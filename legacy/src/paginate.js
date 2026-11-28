/**
 * paginate.js — 关注列表翻页收集（纯逻辑，可单测）
 *
 * 为什么单独抽出来：B 站关注列表深翻页会返回重复条目，
 * 天真的「累加 + 比对 total」会变成死循环。这里用 mid 去重 + 停滞检测兜底。
 */

export const DEFAULT_PS = 50;

/**
 * @param {object} opts
 * @param {(pn:number)=>Promise<{list:Array,total:number}>} opts.fetchPage 取第 pn 页
 * @param {number} [opts.ps] 每页条数
 * @param {number} [opts.maxPages] 翻页硬上限
 * @param {number} [opts.delay] 页间隔基准
 * @param {number} [opts.jitter] 随机抖动，避免固定节奏被风控
 * @param {number} [opts.maxStagnant] 连续多少页无新增即判定卡死
 * @param {()=>boolean} [opts.shouldStop] 用户取消
 * @param {(p:{page:number,got:number,total:number,pageSize:number})=>void} [opts.onProgress]
 * @param {(ms:number)=>Promise<void>} [opts.sleep]
 */
export async function collectFollowings({
  fetchPage,
  ps = DEFAULT_PS,
  maxPages = 200,
  delay = 420,
  jitter = 150,
  maxStagnant = 2,
  shouldStop = () => false,
  onProgress = () => {},
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
} = {}) {
  const seen = new Map();
  const warnings = [];
  let pn = 1;
  let total = 0;
  let lastSize = 0;
  let stagnant = 0;
  let pages = 0;
  let stopped = false;

  while (pages < maxPages) {
    if (shouldStop()) {
      stopped = true;
      break;
    }

    const page = await fetchPage(pn);
    pages += 1;

    const list = Array.isArray(page?.list) ? page.list : [];
    const pageTotal = Number(page?.total);
    if (Number.isFinite(pageTotal) && pageTotal > 0) total = pageTotal;

    for (const u of list) {
      if (u && u.mid != null) seen.set(u.mid, u); // mid 去重：重复条目不会撑大计数
    }
    onProgress({ page: pn, got: seen.size, total, pageSize: list.length });

    if (total > 0 && seen.size >= total) break; // 取全了
    if (list.length < ps) break;               // 这是最后一页

    if (seen.size === lastSize) {
      stagnant += 1;
      if (stagnant >= maxStagnant) {
        warnings.push(`从第 ${pn} 页起返回的全是重复数据，已停止翻页（接口对深翻页有限制）`);
        break;
      }
    } else {
      stagnant = 0;
    }
    lastSize = seen.size;

    pn += 1;
    await sleep(delay + Math.random() * jitter);
  }

  if (pages >= maxPages) warnings.push(`已达翻页上限 ${maxPages} 页，可能未取全`);

  const list = [...seen.values()];
  return {
    list,
    total,
    pages,
    stopped,
    warnings,
    incomplete: total > 0 && list.length < total,
  };
}
