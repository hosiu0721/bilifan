import { writeFileSync } from 'node:fs';
const N = 1522;
const per = 9;
const v = (i) => ({ bvid: 'BV1xx' + i, aid: 1000 + i, title: '示例视频标题'.repeat(6), play: 12345, pubdate: 1790000000, cover: 'https://i0.hdslb.com/bfs/archive/abc.jpg', tname: '动画', source: 'hot', tags: ['原创音乐', '翻唱', '初音未来'] });
for (let i = 0; i < N; i++) {
  const videos = Array.from({ length: per }, (_, k) => v(i * per + k));
  writeFileSync(`.bench/videos/${100000 + i}.json`, JSON.stringify({ mid: 100000 + i, videos }));
}
console.log('生成', N, '个文件');
