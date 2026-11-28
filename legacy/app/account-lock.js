/**
 * account-lock.js — 改账号操作的全局互斥
 *
 * 写回和撤销都要调 setGroup。两者并发时同一个 UP 会被 A 移到这里、B 又移到那里，
 * 最终归属取决于请求时序 —— 日志错了能补，账号上的分组错了要手动改回来。
 *
 * 为什么不是「各自一个 boolean」：那样只挡同类并发，挡不住「写回 ↔ 撤销」交错。
 * 用一个 op 名字的锁，语义更直白，也方便报错时告诉用户到底在忙什么。
 */

export function createAccountLock() {
  let busy = null;
  return {
    /** @param {'writeback'|'undo'} op */
    acquire(op) {
      if (busy) {
        const what = busy === 'undo' ? '撤销' : '写回';
        throw new Error(`正在${what}，请等它结束再操作`);
      }
      busy = op;
    },
    release() {
      busy = null;
    },
    /** 当前占用者，空闲时为 null */
    get current() {
      return busy;
    },
    /** 供运行态快照与关窗/优雅退出检查占用状态（P0-8） */
    status() {
      return { busy: !!busy, kind: busy };
    },
  };
}
