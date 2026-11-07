import { readFileSync, readdirSync } from 'node:fs';
const dir = '.bench/videos';
const files = readdirSync(dir);

let t = Date.now();
const all = files.map((f) => JSON.parse(readFileSync(`${dir}/${f}`, 'utf8')));
const t1 = Date.now() - t;
const videos = all.reduce((n, u) => n + u.videos.length, 0);
console.log(`全量读取+解析 ${files.length} 个文件：${t1}ms（${videos} 个视频）`);

t = Date.now();
const tags = all.map((u) => ({ mid: u.mid, tags: [...new Set(u.videos.flatMap((v) => v.tags))] }));
console.log(`只提取标签索引：${Date.now() - t}ms，索引体积 ${(JSON.stringify(tags).length / 1024).toFixed(0)}KB`);

t = Date.now();
const idx = JSON.stringify(tags);
console.log(`索引序列化：${Date.now() - t}ms`);
