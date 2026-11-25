/**
 * smoke-runner.js — 构建后自检模式（--smoke / --smoke-classify）
 *
 * 从 main.js 拆出以保持主进程入口聚焦在窗口、托盘与生命周期管理。
 */

export async function runSmokeClassify(win, { shutdown, exit }) {
  await new Promise((r) => setTimeout(r, 2500)); // 等 init 跑完
  const info = await win.webContents.executeJavaScript(`(async () => {
    const q = (s) => document.querySelector(s);
    const out = { steps: [] };
    const t0 = Date.now();
    try {
      const st = await window.bili.api('/api/status');
      out.status = st.ok
        ? { ups: st.data.stats.ups, videos: st.data.stats.videos, withVideos: st.data.stats.withVideos, cats: (st.data.categories || []).length }
        : st.error;

      let t = Date.now();
      const cls = await window.bili.api('/api/classify', { threshold: 0.3, multi: true });
      out.classifyMs = Date.now() - t;
      out.classify = cls.ok ? { n: cls.data.results.length, groups: cls.data.groups.length } : cls.error;

      t = Date.now();
      const res = await window.bili.api('/api/results?threshold=0.3&multi=true');
      out.resultsMs = Date.now() - t;
      if (res.ok) {
        out.payloadMB = +(JSON.stringify(res.data).length / 1048576).toFixed(2);
        const d = {};
        for (const r of res.data.results) d[r.primary] = (d[r.primary] || 0) + 1;
        out.dist = d;
      } else out.results = res.error;

      // 走真实 UI：点「开始分类」
      const btn = q('#btnClassify');
      out.catInputLen = (q('#catInput')?.value || '').length;
      t = Date.now();
      btn && btn.click();
      for (let i = 0; i < 300; i++) {
        if (document.querySelectorAll('.up-card').length) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      out.uiMs = Date.now() - t;
      out.cards = document.querySelectorAll('.up-card').length;
      out.groupNav = document.querySelectorAll('.gnav-item').length;
      out.progressText = q('#progressText')?.textContent || '';
    } catch (e) {
      out.error = e.message + ' @ ' + String(e.stack || '').slice(0, 300);
    }
    out.totalMs = Date.now() - t0;
    return out;
  })()`);
  console.log('SMOKE_CLASSIFY ' + JSON.stringify(info));
  await shutdown?.();
  exit(0);
}

export async function runSmoke(win, { shutdown, exit }) {
  // 自检模式：把关键 DOM 状态打出来再退出，用于构建后验证
  await new Promise((r) => setTimeout(r, 1500));
  const info = await win.webContents.executeJavaScript(`
    (() => ({
      title: document.title,
      hasFetchBtn: !!document.querySelector('#btnFetch'),
      hasChannelBtn: !!document.querySelector('#btnStartChannel'),
      hasExportBtn: !!document.querySelector('#btnExportData'),
      hasImportBtn: !!document.querySelector('#btnImportData'),
      accountPill: document.querySelector('#accountPill')?.textContent,
      channelPill: document.querySelector('#channelPill')?.textContent,
      stats: document.querySelector('#cacheStat')?.textContent || '',
    }))()
  `);
  console.log('SMOKE_RESULT ' + JSON.stringify(info));
  await shutdown?.();
  exit(0);
}
