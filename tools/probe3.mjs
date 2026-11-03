import crypto from 'node:crypto';
const UA='Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const tab=[46,47,18,2,53,8,23,32,15,50,10,31,58,3,45,35,27,43,5,49,33,9,42,19,29,28,14,39,12,38,41,13,37,48,7,16,24,55,40,61,26,17,0,1,60,51,30,4,22,25,54,21,56,59,6,63,57,62,11,36,20,34,44,52];
const md5=s=>crypto.createHash('md5').update(s).digest('hex');
const mixin=o=>tab.map(n=>o[n]).join('').slice(0,32);
const spi=await fetch('https://api.bilibili.com/x/frontend/finger/spi',{headers:{'User-Agent':UA,Referer:'https://www.bilibili.com/'}}).then(r=>r.json());
const jar={buvid3:spi.data.b_3,buvid4:spi.data.b_4};
const cs=()=>Object.entries(jar).map(([k,v])=>`${k}=${v}`).join('; ');
// 先访问一次 www.bilibili.com 让真实 cookie 下发
const home=await fetch('https://www.bilibili.com/',{headers:{'User-Agent':UA}});
const sc=home.headers.getSetCookie?home.headers.getSetCookie():[];
for(const c of sc){const p=c.split(';')[0];const i=p.indexOf('=');if(i>0)jar[p.slice(0,i).trim()]=p.slice(i+1).trim();}
console.log('[home] status',home.status,'| cookies:',Object.keys(jar).join(','));
const nav=await fetch('https://api.bilibili.com/x/web-interface/nav',{headers:{'User-Agent':UA,Referer:'https://www.bilibili.com/',Cookie:cs()}}).then(r=>r.json());
const ik=nav.data.wbi_img.img_url.split('/').pop().split('.')[0];
const sk=nav.data.wbi_img.sub_url.split('/').pop().split('.')[0];
function sign(o){const m=mixin(ik+sk);const p={...o,wts:Math.round(Date.now()/1000)};
const q=Object.keys(p).sort().map(k=>encodeURIComponent(k)+'='+encodeURIComponent(String(p[k]).replace(/[!'()*]/g,''))).join('&');
return q+'&w_rid='+md5(q+m);}
const q=sign({mid:2,pn:1,ps:5,order:'pubdate',platform:'web',web_location:1550101,order_avoided:'true'});
const url='https://api.bilibili.com/x/space/wbi/arc/search?'+q;
const r=await fetch(url,{headers:{'User-Agent':UA,Referer:'https://space.bilibili.com/2',Origin:'https://space.bilibili.com',Cookie:cs(),'Accept':'application/json, text/plain, */*','Accept-Language':'zh-CN,zh;q=0.9'}});
const txt=await r.text();
console.log('[arc] status',r.status,'| ct',r.headers.get('content-type'));
console.log('[arc] body:',txt.slice(0,220).replace(/\s+/g,' '));
