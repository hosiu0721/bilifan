// 探针：验证 WBI 签名 + 空间视频列表接口是否可用（无需登录）
import crypto from 'node:crypto';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const mixinKeyEncTab = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49,
  33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40,
  61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11,
  36, 20, 34, 44, 52,
];
const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
const getMixinKey = (orig) => mixinKeyEncTab.map((n) => orig[n]).join('').slice(0, 32);

const jar = {};

function absorb(res) {
  const list = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  for (const c of list) {
    const pair = c.split(';')[0];
    const i = pair.indexOf('=');
    if (i > 0) jar[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  }
}
const cookieStr = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');

async function nav() {
  const res = await fetch('https://api.bilibili.com/x/web-interface/nav', {
    headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/', Origin: 'https://www.bilibili.com' },
  });
  absorb(res);
  const j = await res.json();
  const img_url = j?.data?.wbi_img?.img_url ?? j?.data?.wbi_img?.img_url;
  const sub_url = j?.data?.wbi_img?.sub_url;
  if (!img_url) throw new Error('nav 未返回 wbi_img: ' + JSON.stringify(j).slice(0, 300));
  return {
    imgKey: img_url.split('/').pop().split('.')[0],
    subKey: sub_url.split('/').pop().split('.')[0],
    isLogin: j?.data?.isLogin,
    cookies: Object.keys(jar),
  };
}

function encWbi(params, imgKey, subKey) {
  const mixin = getMixinKey(imgKey + subKey);
  const wts = Math.round(Date.now() / 1000);
  const p = { ...params, wts };
  const query = Object.keys(p)
    .sort()
    .map((k) => {
      const v = String(p[k]).replace(/[!'()*]/g, '');
      return `${encodeURIComponent(k)}=${encodeURIComponent(v)}`;
    })
    .join('&');
  return `${query}&w_rid=${md5(query + mixin)}`;
}

const keys = await nav();
console.log('[1] WBI keys:', keys.imgKey, '/', keys.subKey, '| isLogin =', keys.isLogin);
console.log('    jar cookies:', keys.cookies.join(', ') || '(none)');

// 2. 空间视频列表 order=pubdate
for (const order of ['pubdate', 'click']) {
  const q = encWbi(
    { mid: 2, pn: 1, ps: 5, order, platform: 'web', web_location: 1550101, order_avoided: 'true' },
    keys.imgKey,
    keys.subKey
  );
  const res = await fetch(`https://api.bilibili.com/x/space/wbi/arc/search?${q}`, {
    headers: { 'User-Agent': UA, Referer: 'https://space.bilibili.com/2', Cookie: cookieStr() },
  });
  const j = await res.json();
  console.log(`[2] arc/search order=${order} -> code=${j.code} msg=${j.message ?? ''}`);
  const list = j?.data?.list?.vlist ?? [];
  console.log('    count =', list.length, '| total =', j?.data?.page?.count);
  for (const v of list.slice(0, 5)) {
    console.log(`      - ${v.bvid} | play=${v.play} | ${String(v.title).slice(0, 40)}`);
  }
}

// 3. 视频标签接口（无需登录）
const firstBvid = 'BV1GJ411x7h7';
const r3 = await fetch(`https://api.bilibili.com/x/tag/archive/tags?bvid=${firstBvid}`, {
  headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/', Cookie: cookieStr() },
});
const j3 = await r3.json();
console.log('[3] tag/archive/tags -> code =', j3.code, '| tags =', (j3.data ?? []).map((t) => t.tag_name).join(',') || j3.message);

// 4. 关注分组列表（未登录预期 -101）
const r4 = await fetch('https://api.bilibili.com/x/relation/tags', {
  headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/', Cookie: cookieStr() },
});
const j4 = await r4.json();
console.log('[4] relation/tags -> code =', j4.code, '| msg =', j4.message);

// 5. 视频详情（含 tname 分区、stat）
const r5 = await fetch(`https://api.bilibili.com/x/web-interface/view?bvid=${firstBvid}`, {
  headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/', Cookie: cookieStr() },
});
const j5 = await r5.json();
console.log('[5] view -> code =', j5.code, '| tname =', j5?.data?.tname, '| view =', j5?.data?.stat?.view);
