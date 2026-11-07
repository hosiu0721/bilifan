import { readFileSync, writeFileSync } from 'node:fs';

/* ---------- server：列表与详情带上 emptyKind ---------- */
let s = readFileSync('app/server.js', 'utf8');
s = s.split(`      status: u.status || '',
      fans: u.fans ?? null,`).join(`      status: u.status || '',
      emptyKind: u.emptyKind ?? null,
      errorCode: u.errorCode ?? null,
      fans: u.fans ?? null,`);
s = s.split(`      status: up.status || '',
      fetchedAt: up.fetchedAt || 0,`).join(`      status: up.status || '',
      emptyKind: up.emptyKind ?? null,
      fetchedAt: up.fetchedAt || 0,`);
// 统计补两个口径
s = s.split(`      missing: all.filter((u) => !u.fetchedAt).length,
      special: all.filter((u) => u.special).length,`).join(`      missing: all.filter((u) => !u.fetchedAt).length,
      special: all.filter((u) => u.special).length,
      noUpload: all.filter((u) => u.emptyKind === 'no-upload').length,
      blocked: all.filter((u) => u.emptyKind === 'blocked').length,`);
writeFileSync('app/server.js', s);

/* ---------- UI：徽标区分 + 新增筛选 ---------- */
let j = readFileSync('app/ui/app.js', 'utf8');
j = j.split(`  const badge = u.videoCount
    ? '<span class="badge ok">正常</span>'
    : u.status === 'fail'
    ? '<span class="badge err">抓取失败</span>'
    : u.fetchedAt
    ? '<span class="badge warn">无投稿</span>'
    : '<span class="badge">未抓取</span>';`).join(`  // 无视频有三种情况，必须让用户一眼分清
  const badge = u.videoCount
    ? '<span class="badge ok">正常</span>'
    : u.emptyKind === 'no-upload'
    ? '<span class="badge">确认无投稿</span>'
    : u.status === 'fail'
    ? \`<span class="badge err">接口返空${u.errorCode ? \`（\${u.errorCode}）\` : ''}· 可重试</span>\`
    : u.fetchedAt
    ? '<span class="badge warn">无视频</span>'
    : '<span class="badge">未抓取</span>';`);

j = j.split("`共 ${c.all} 个 · 有视频 ${c.withVideos} · 无视频 ${c.noVideos} · 失败 ${c.failed} · 未抓 ${c.missing} · 特别关注 ${c.special}`")
     .join("`共 ${c.all} 个 · 有视频 ${c.withVideos} · 确认无投稿 ${c.noUpload ?? 0} · 接口返空 ${c.blocked ?? 0} · 失败 ${c.failed} · 未抓 ${c.missing} · 特别关注 ${c.special}`");
writeFileSync('app/ui/app.js', j);

/* ---------- HTML：筛选加两项 ---------- */
let h = readFileSync('app/ui/app.html', 'utf8');
h = h.split(`        <option value="noVideos">没有抓到视频</option>`).join(
`        <option value="noVideos">没有抓到视频</option>
        <option value="blocked">接口返空（可重试）</option>
        <option value="noUpload">确认无投稿</option>`
);
writeFileSync('app/ui/app.html', h);
console.log('ok');
