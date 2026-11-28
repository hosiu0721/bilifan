const $ = (s) => document.querySelector(s);

const openWorkbench = () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('ui/workbench.html') });
  window.close();
};

$('#open').addEventListener('click', openWorkbench);

$('#diag').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('ui/workbench.html?diag=1') });
  window.close();
});

/** 读缓存概览（IndexedDB 与工作台共享同源存储） */
function readCache() {
  return new Promise((resolve) => {
    const req = indexedDB.open('bf_cache_v1', 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains('ups')) req.result.createObjectStore('ups', { keyPath: 'mid' });
    };
    req.onerror = () => resolve({ count: 0 });
    req.onsuccess = () => {
      const conn = req.result;
      if (!conn.objectStoreNames.contains('ups')) return resolve({ count: 0 });
      const tx = conn.transaction('ups', 'readonly');
      const all = tx.objectStore('ups').getAll();
      all.onsuccess = () => {
        const rows = all.result ?? [];
        const ts = rows.reduce((m, r) => Math.max(m, r.ts ?? 0), 0);
        resolve({ count: rows.length, ts: ts || undefined });
      };
      all.onerror = () => resolve({ count: 0 });
    };
  });
}

(async () => {
  // B 站昵称允许 < > " ' &，这里是唯一一处把外部字符串塞进 innerHTML 的地方
  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const [{ count, ts }, meta] = await Promise.all([readCache(), chrome.storage.local.get('bf_meta').catch(() => ({}))]);
  const lines = [];
  if (meta?.bf_meta?.me?.uname) lines.push(`账号：<b>${esc(meta.bf_meta.me.uname)}</b>`);
  lines.push(`本地缓存：<b>${count}</b> 个 UP`);
  if (meta?.bf_meta?.fetchedAt) lines.push(`上次抓取：${new Date(meta.bf_meta.fetchedAt).toLocaleString('zh-CN')}`);
  else if (ts) lines.push(`上次抓取：${new Date(ts).toLocaleString('zh-CN')}`);
  lines.push(count ? '可直接打开工作台，从缓存继续分类。' : '首次使用：打开工作台 → 开始抓取。');
  try {
    lines.push(`<span style="color:#8b909a">版本 v${chrome.runtime.getManifest().version}</span>`);
  } catch {}
  $('#stat').innerHTML = lines.join('<br>');
})();
