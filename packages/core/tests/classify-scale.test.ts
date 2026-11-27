import { describe, expect, it } from 'vitest';
import { classifyUp, classifyAll, groupResults } from '../src/index.js';
import type { VideoItem } from '@bilifan/host-contract';

const CATS = [
  { name: '音乐', keywords: ['音乐', '翻唱', '原创曲', '演奏', '钢琴', 'vocaloid'] },
  { name: '游戏', keywords: ['游戏', '单机', '实况', '攻略', '原神', 'lol'] },
  { name: '生活', keywords: ['生活', 'vlog', '日常', '记录', '旅行'] },
  { name: '动画', keywords: ['动画', '番剧', '动漫', '手书', '二次元'] },
];

const V = (i: number, tags: string[] = [], tname = ''): VideoItem => ({
  bvid: `BV${i}`,
  title: `视频${i}`,
  play: 1000 + i,
  pubdate: 0,
  source: 'hot',
  tname,
  tags,
});

describe('classify scale & sparse-tag behavior', () => {
  it('classifies sparse-tag UPs accurately and prefers stronger coverage', () => {
    const sparse = [V(1, ['音乐现场', '原创音乐']), V(2, ['日语翻唱']), ...Array.from({ length: 8 }, (_, i) => V(i + 3, []))];
    const r1 = classifyUp({ mid: 1, uname: 'u', videos: sparse }, CATS, { threshold: 0.3 });
    expect(r1.primary).toBe('音乐');
    expect(r1.scores[0]!.conf).toBeGreaterThanOrEqual(0.3);
    expect(r1.scores[0]!.conf).toBeLessThanOrEqual(1);

    const compete = [V(1, ['vlog']), V(2, ['翻唱']), V(3, ['原创曲']), ...Array.from({ length: 7 }, (_, i) => V(i + 4, []))];
    expect(classifyUp({ mid: 1, uname: 'u', videos: compete }, CATS, { threshold: 0.3 }).primary).toBe('音乐');

    expect(classifyUp({ mid: 1, uname: 'u', videos: [V(1, ['冷门标签']), V(2, ['另一个'])] }, CATS, { threshold: 0.3 }).primary).toBeNull();

    const dense = Array.from({ length: 6 }, (_, i) => V(i, ['游戏实况']));
    const rDense = classifyUp({ mid: 1, uname: 'u', videos: dense }, CATS, { threshold: 0.3 });
    expect(rDense.primary).toBe('游戏');
    expect(rDense.scores[0]!.conf).toBeGreaterThan(0.6);

    const dual = [V(1, ['游戏实况']), V(2, ['游戏攻略']), V(3, ['翻唱']), V(4, ['原创曲'])];
    const rDual = classifyUp({ mid: 1, uname: 'u', videos: dual }, CATS, { threshold: 0.3, multi: true });
    expect(['游戏', '音乐']).toContain(rDual.primary);
    expect(rDual.secondary.length).toBeGreaterThan(0);
  });

  it('scales to 300 UPs consistently', () => {
    const ups = Array.from({ length: 300 }, (_, i) => ({
      mid: 1000 + i,
      uname: `u${i}`,
      videos:
        i % 3 === 0
          ? [V(i, ['游戏实况']), V(i + 1, [])]
          : i % 3 === 1
            ? [V(i, ['翻唱']), V(i + 1, [])]
            : [V(i, []), V(i + 1, [])],
    }));
    const results = classifyAll(ups, CATS, { threshold: 0.3 });
    const classified = results.filter((r) => r.primary).length;
    expect(results).toHaveLength(300);
    expect(classified).toBeGreaterThanOrEqual(190);
    expect(classified).toBeLessThanOrEqual(210);
    expect(groupResults(results).some((g) => g.name === '未分类')).toBe(true);
  });
});
