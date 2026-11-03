// 探针 2：补齐 buvid3 / _uuid 指纹后重试 arc/search
import crypto from 'node:crypto';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const mixinKeyEncTab = [46,47,18,2,53,8,23,32,15,50,10,31,58,3,45,35,27,43,5,49,33,9,42,19,29,28,14,39,12,38,41,13,37,48,7,16,24,55,40,61,26,17,0,1,60,51,30,4,22,25,54,21,56,59,6,63,57,62,11,36,20,34,44,52];
const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');
const getMixinKey = (o) => mixinKeyEncTab.map((n) => o[n]).join('').slice(0, 32);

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

function genUuid() {
  const hex = (n) => crypto.randomBytes(n).toString('hex').toUpperCase();
  return `${hex(4)}-${hex(2)}-${hex(2)}-${hex(2)}-${hex(6)}${Date.now().toString(16).toUpperCase().slice(-6)}infoc`;
}

// 1) 取指纹
const spi = await fetch('https://api.bilibili.com/x/frontend/finger/spi', {
  headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' },
}).then((r) => r.json());
console.log('[spi] code =', spi.code, 'b_3 =', String(spi?.data?.b_3).slice(0, 12), '...');

jar.buvid3 = spi?.data?.b_3 ?? '';
jar.buvid4 = spi?.data?.b_4 ?? '';
jar._uuid = genUuid();
jar.b_nut = String(Math.round(Date.now() / 1000));
jar.buvid_fp = crypto.randomBytes(16).toString('hex');

// 2) 取 WBI keys
const navRes = await fetch('https://api.bilibili.com/x/web-interface/nav', {
  headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/', Cookie: cookieStr() },
});
absorb(navRes);
const nav = await navRes.json();
const imgKey = nav.data.wbi_img.img_url.split('/').pop().split('.')[0];
const subKey = nav.data.wbi_img.sub_url.split('/').pop().split('.')[0];
console.log('[nav] wbi keys ok =', !!imgKey, '| isLogin =', nav.data.isLogin);
console.log('[nav] cookies now:', Object.keys(jar).join(','));

function encWbi(params, imgKey, subKey) {
  const mixin = getMixinKey(imgKey + subKey);
  const p = { ...params, wts: Math.round(Date.now() / 1000) };
  const query = Object.keys(p)
    .sort()
    .map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(p[k]).replace(/[!'()*]/g, ''))}`)
    .join('&');
  return `${query}&w_rid=${md5(query + mixin)}`;
}

const base = { mid: 2, pn: 1, ps: 5, platform: 'web', web_location: 1550101, order_avoided: 'true' };

for (const extra of [
  { label: 'minimal', params: { ...base, order: 'pubdate' } },
  {
    label: 'with-dm-fp',
    params: {
      ...base,
      order: 'pubdate',
      dm_img_list: '[]',
      dm_img_str: 'V2ViR0wgMS4wIChPcGVuR0wgRVMgMi4wIENocm9taXVtKQ',
      dm_cover_img_str: 'QU5HTEUgKEludGVsLCBJbnRlbChSKSBVSEQgR3JhcGhpY3MgNjMwICgweDAwMDAzRTlCKSBEaXJlY3QzRDExIHZzXzVfMCBwc181XzApLCBvciBzaW1pbGFy',
      dm_img_inter: '{"ds":[],"wh":[0,0,0],"of":[0,0,0]}',
    },
  },
]) {
  const q = encWbi(extra.params, imgKey, subKey);
  const res = await fetch(`https://api.bilibili.com/x/space/wbi/arc/search?${q}`, {
    headers: { 'User-Agent': UA, Referer: 'https://space.bilibili.com/2', Cookie: cookieStr() },
  });
  const j = await res.json();
  const list = j?.data?.list?.vlist ?? [];
  console.log(`[arc ${extra.label}] code=${j.code} msg=${j.message ?? ''} count=${list.length} total=${j?.data?.page?.count}`);
  for (const v of list) {
    console.log(`   - ${v.bvid} play=${v.play} tname=? ${String(v.title).slice(0, 36)}`);
  }
}

// 3) 对照：newlist 旧接口
const r = await fetch(`https://api.bilibili.com/x/web-interface/newlist?mid=2&ps=5&pn=1&order=pubdate`, {
  headers: { 'User-Agent': UA, Referer: 'https://space.bilibili.com/2', Cookie: cookieStr() },
});
const jr = await r.json();
console.log('[newlist] code =', jr.code, '| msg =', jr.message, '| archives =', jr?.data?.archives?.length);
