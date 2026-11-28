// 自测：真实数据形态下的分类效果
//
// 背景：1522 个 UP / 13122 个视频里只有 22% 的视频带标签。
// 旧口径按「全部视频平均」算分，10 个视频里 2 个命中就被摊薄到 0.6 以下，
// 实测只有 7% 的 UP 能过 0.3 阈值 —— 表现为「分类功能不能用」。
// 这组用例锁住新口径：以命中视频为分母，再按命中数饱和打折。

import { classifyUp, classifyAll, groupResults } from '../src/classify.js';

let pass = 0;
let fail = 0;
const eq = (n, a, b) => {
  const ok = JSON.stringify(a) === JSON.stringify(b);
  ok ? pass++ : fail++;
  console.log(`${ok ? '✅' : '❌'} ${n}${ok ? '' : `\n   期望 ${JSON.stringify(b)}\n   实际 ${JSON.stringify(a)}`}`);
};
const ok = (n, c) => eq(n, !!c, true);

const CATS = [
  { name: '音乐', keywords: ['音乐', '翻唱', '原创曲', '演奏', '钢琴', 'vocaloid'] },
  { name: '游戏', keywords: ['游戏', '单机', '实况', '攻略', '原神', 'lol'] },
  { name: '生活', keywords: ['生活', 'vlog', '日常', '记录', '旅行'] },
  { name: '动画', keywords: ['动画', '番剧', '动漫', '手书', '二次元'] },
];

const V = (i, tags = [], tname = '') => ({ bvid: 'BV' + i, title: `视频${i}`, play: 1000 + i, pubdate: 0, source: 'hot', tname, tags });
const up = (videos) => ({ mid: 1, uname: 'u', videos });

/* 1. 稀疏标签不该被判死 —— 这是旧口径的主要病症 */
{
  const videos = [V(1, ['音乐现场', '原创音乐']), V(2, ['日语翻唱']), ...Array.from({ length: 8 }, (_, i) => V(i + 3, []))];
  const r = classifyUp(up(videos), CATS, { threshold: 0.3 });
  eq('10 个视频里 2 个带音乐标签 → 归到音乐', r.primary, '音乐');
  ok('置信度在合理区间', r.scores[0].conf >= 0.3 && r.scores[0].conf <= 1);
}

/* 2. 证据更多的一方应当胜出（同样强度下 2 个命中 > 1 个命中） */
{
  const videos = [
    V(1, ['vlog']), // 生活，只命中 1 个
    V(2, ['翻唱']),
    V(3, ['原创曲']),
    ...Array.from({ length: 7 }, (_, i) => V(i + 4, [])),
  ];
  const r = classifyUp(up(videos), CATS, { threshold: 0.3 });
  eq('命中 2 个的音乐压过命中 1 个的生活', r.primary, '音乐');
}

/* 3. 完全没有命中 → 未分类（不能硬塞） */
{
  const r = classifyUp(up([V(1, ['冷门标签']), V(2, ['另一个'])]), CATS, { threshold: 0.3 });
  eq('无命中保持未分类', r.primary, null);
}

/* 4. 全部视频都带同一分类的标签 → 高置信 */
{
  const videos = Array.from({ length: 6 }, (_, i) => V(i, ['游戏实况']));
  const r = classifyUp(up(videos), CATS, { threshold: 0.3 });
  eq('全是游戏标签', r.primary, '游戏');
  ok('置信度很高', r.scores[0].conf > 0.6);
}

/* 5. 跨领域 UP 应给出副分类 */
{
  const videos = [
    V(1, ['游戏实况']),
    V(2, ['游戏攻略']),
    V(3, ['翻唱']),
    V(4, ['原创曲']),
  ];
  const r = classifyUp(up(videos), CATS, { threshold: 0.3, multi: true });
  ok('主分类是游戏或音乐', ['游戏', '音乐'].includes(r.primary));
  ok('有副分类', (r.secondary ?? []).length > 0);
}

/* 6. 批量：规模化不改变单条判定 */
{
  const ups = Array.from({ length: 300 }, (_, i) => ({
    mid: 1000 + i,
    uname: 'u' + i,
    videos: i % 3 === 0 ? [V(i, ['游戏实况']), V(i + 1, [])] : i % 3 === 1 ? [V(i, ['翻唱']), V(i + 1, [])] : [V(i, []), V(i + 1, [])],
  }));
  const results = classifyAll(ups, CATS, { threshold: 0.3 });
  const classified = results.filter((r) => r.primary).length;
  eq('批量结果数量正确', results.length, 300);
  ok('有标签的两类被分出来', classified >= 190 && classified <= 210);
  const groups = groupResults(results);
  ok('分组里有未分类', groups.some((g) => g.name === '未分类'));
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
