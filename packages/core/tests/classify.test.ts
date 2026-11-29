import { describe, expect, it } from 'vitest';
import {
  parseCategories,
  classifyUp,
  classifyAll,
  groupResults,
  matchKeyword,
  buildVideoWeights,
  norm,
  pickBestCategory,
  extractCandidates,
  categoriesFromSelection,
  PRESETS,
} from '../src/index.js';
import type { VideoItem } from '@bilifan/host-contract';

const V = (title: string, tags: string[], play: number, source: 'recent' | 'hot', tname = ''): VideoItem => ({
  bvid: `BV${title.length}${play}`,
  title,
  tags,
  play,
  pubdate: 0,
  source,
  tname,
});

const ups = [
  {
    mid: 1,
    uname: '游戏区老大',
    face: '',
    videos: [
      V('【原神】深渊满星攻略', ['原神', '游戏攻略', '单机游戏'], 800000, 'recent'),
      V('这游戏我玩了100小时', ['单机游戏', '实况', '游戏解说'], 1200000, 'hot'),
      V('新版本抽卡实录', ['原神', '抽卡'], 300000, 'recent'),
    ],
  },
  {
    mid: 2,
    uname: '美食UP',
    face: '',
    videos: [
      V('20元吃垮自助餐厅', ['美食探店', '吃播', '美食'], 900000, 'hot'),
      V('在家复刻佛跳墙', ['美食', '做饭', '菜谱'], 200000, 'recent'),
    ],
  },
  {
    mid: 3,
    uname: '数码博主',
    face: '',
    videos: [
      V('iPhone 16 深度评测', ['数码', '手机', '评测'], 1500000, 'hot'),
      V('这电脑值得买吗', ['装机', '电脑', '硬件'], 100000, 'recent'),
    ],
  },
  {
    mid: 4,
    uname: '手工UP',
    face: '',
    videos: [
      V('用木头做了个椅子', ['手工', '木工'], 50000, 'recent'),
      V('翻新旧家具', ['手工', '改造'], 80000, 'hot'),
    ],
  },
  {
    mid: 6,
    uname: '游戏区老二',
    face: '',
    videos: [
      V('单机游戏通关实况 第12期', ['单机游戏', '游戏实况', '实况'], 400000, 'recent'),
      V('这个独立游戏太神了', ['单机游戏', '独立游戏'], 260000, 'hot'),
    ],
  },
  { mid: 5, uname: '没投稿的UP', face: '', videos: [] },
];

describe('classify & tagpool', () => {
  it('parses categories cleanly and keeps >16 char names without silent truncation', () => {
    const cats = parseCategories(`
游戏: 单机, 实况, 攻略, 原神
# 这是注释
科技：手机，评测
美食
`);
    expect(cats.map((c) => c.name)).toEqual(['游戏', '科技', '美食']);
    expect(cats[0]?.keywords).toEqual(['单机', '实况', '攻略', '原神']);
    expect(cats[1]?.keywords).toEqual(['手机', '评测']);
    expect(cats[2]?.keywords).toEqual(['美食']);
    expect(parseCategories('游戏\n游戏')).toHaveLength(1);

    const longName = '这是一个超过十六个字的超级长分类名称';
    const parsed = parseCategories(`${longName}: 游戏, 攻略`);
    expect(parsed[0]?.name).toBe(longName);
    expect((parsed[0]?.name.length ?? 0) > 16).toBe(true);
  });

  it('matches CJK substrings and Latin word boundaries accurately', () => {
    expect(matchKeyword('单机游戏', '游戏')).toBe(true);
    expect(matchKeyword('游戏', '单机游戏')).toBe(true);
    expect(matchKeyword('【原神】3.0深渊满星攻略', '原神')).toBe(true);
    expect(matchKeyword('main function', 'ai')).toBe(false);
    expect(matchKeyword('AI绘画', 'ai')).toBe(true);
    expect(matchKeyword('LOL 上分实录', 'lol')).toBe(true);
    expect(matchKeyword('follow me', 'lol')).toBe(false);
    expect(matchKeyword('ＡＩ绘图', 'ai')).toBe(true);
    expect(matchKeyword('任何标题', '')).toBe(false);
    expect(matchKeyword('数', '数码')).toBe(false);
  });

  it('weights recency & heat and classifies UPs with exclusive tag ownership', () => {
    const ws = buildVideoWeights([
      { play: 1000, source: 'recent' },
      { play: 1000, source: 'hot' },
      { play: 1000000, source: 'hot' },
    ]);
    expect(ws[0]!).toBeGreaterThan(ws[1]!);
    expect(ws[2]!).toBeGreaterThan(ws[1]!);

    const testCats = parseCategories('游戏: 游戏,单机,原神,实况\n美食: 美食,吃播,菜谱\n科技数码: 数码,手机,装机,电脑');
    const results = classifyAll(ups, testCats);
    expect(results[0]?.primary).toBe('游戏');
    expect(results[1]?.primary).toBe('美食');
    expect(results[2]?.primary).toBe('科技数码');
    expect(results[3]?.primary).toBeNull();
    expect(results[3]?.status).toBe('unclassified');
    expect(results[4]?.primary).toBe('游戏');
    expect(results[5]?.status).toBe('nodata');
    expect(results[0]?.scores[0]?.conf).toBeGreaterThan(0.5);
    expect(results[0]?.scores[0]?.matchedTags[0]).toBe('原神');

    const strict = classifyUp(ups[0]!, testCats, { threshold: 1.01 });
    expect(strict.primary).toBeNull();
    expect(strict.reason).toContain('未达阈值');

    const groups = groupResults(results);
    expect(groups[0]?.name).toBe('游戏');
    expect(groups.at(-2)?.name).toBe('未分类');
    expect(groups.at(-1)?.name).toBe('未抓到视频');

    // M5-2：0 视频 UP 按 emptyKind / status 区分具体原因
    expect(classifyUp({ mid: 101, videos: [], emptyKind: 'no-upload', status: 'empty' }, testCats).reason).toBe('确认无投稿（0 投稿）');
    expect(classifyUp({ mid: 102, videos: [], status: 'fail', errorCode: -412, error: '请求被风控拦截' }, testCats).reason).toBe(
      '抓取失败（-412）：请求被风控拦截'
    );
    expect(classifyUp({ mid: 103, videos: [], status: 'pending' }, testCats).reason).toBe(
      '尚未抓取视频数据，请先在抓取或数据检查页抓取'
    );

    // 归属唯一性
    const twoLevel = parseCategories('游戏: 游戏,单机,实况\n游戏攻略: 攻略,通关');
    expect(pickBestCategory('游戏攻略', twoLevel)).toBe('游戏攻略');
    expect(pickBestCategory('攻略', twoLevel)).toBe('游戏攻略');
    expect(pickBestCategory('单机游戏', twoLevel)).toBe('游戏');
    expect(pickBestCategory('【原神】深渊满星攻略', twoLevel)).toBe('游戏攻略');
    expect(pickBestCategory('今天天气不错', twoLevel)).toBeNull();

    const shopCats = parseCategories('美食: 美食\n美食探店: 探店');
    expect(pickBestCategory('美食', shopCats)).toBe('美食');
    expect(pickBestCategory('美食探店', shopCats)).toBe('美食探店');

    const onlyGuide = { mid: 9, uname: 'g', videos: [V('攻略向内容', ['游戏攻略'], 1000, 'hot')] };
    const rg = classifyUp(onlyGuide, twoLevel, { threshold: 0.01 });
    expect(rg.scores.some((x) => x.name === '游戏')).toBe(false);
    expect(rg.primary).toBe('游戏攻略');
  });

  it('extracts two-level candidates, supports split/merge/base, and applies tid bonus safely', () => {
    const pool = extractCandidates(ups, { minUpCoverage: 1, maxTags: 30 });
    const gameCand = pool.candidates.find((c) => c.tag === '游戏');
    expect(gameCand?.kind).toBe('group');
    expect((gameCand?.upCount ?? 0) >= 2).toBe(true);
    expect(gameCand?.subTags.some((x) => /原神/.test(x.tag))).toBe(true);
    expect(pool.candidates.some((c) => norm(c.tag) === '单机游戏')).toBe(false);

    const singleCand = pool.candidates.find((c) => c.tag === '木工');
    expect(singleCand?.kind).toBe('single');
    expect(singleCand?.subTags).toHaveLength(0);
    expect(extractCandidates(ups, { minUpCoverage: 5, maxTags: 30 }).candidates).toHaveLength(0);

    const catB = categoriesFromSelection({ groups: ['游戏'], splits: [{ group: '游戏', sub: '攻略' }] });
    expect(catB.map((c) => c.name)).toEqual(['游戏', '游戏-攻略']);
    expect(catB[0]?.keywords.includes('攻略')).toBe(false);

    const mergedBase = categoriesFromSelection({
      base: [{ name: 'v', keywords: ['虚拟主播', 'vup'] }, { name: '游戏', keywords: ['游戏'] }],
      merges: [{ from: '音乐现场', to: 'v' }],
    });
    expect(mergedBase.map((c) => c.name)).toEqual(['v', '游戏']);
    expect(mergedBase[0]?.keywords).toContain('音乐现场');

    expect(PRESETS.length).toBeGreaterThanOrEqual(10);
    expect(PRESETS.every((p) => p.name.length <= 16)).toBe(true);

    // tid bonus
    const c = parseCategories('游戏: 单机, 原神\n生活: vlog, 日常');
    const base = { mid: 1, uname: 'UP', videos: [V('随便聊聊', ['杂谈'], 100, 'hot')] };
    expect(classifyUp({ ...base, tids: [{ tid: 4, name: '游戏', count: 20 }] }, c).primary).toBeNull();

    const tagged = { mid: 2, uname: 'B', videos: [V('原神攻略', ['原神'], 100, 'hot')] };
    const confOf = (r: ReturnType<typeof classifyUp>, n: string) => r.scores.find((s) => s.name === n)?.conf ?? 0;
    const before = confOf(classifyUp(tagged, c), '游戏');
    const after = confOf(classifyUp({ ...tagged, tids: [{ tid: 4, name: '游戏', count: 9 }] }, c), '游戏');
    expect(Math.abs(after - before - 0.12)).toBeLessThan(0.002);
    expect(
      confOf(
        classifyUp({ ...tagged, tids: [{ tid: 4, name: '游戏', count: 2 }, { tid: 160, name: '生活', count: 18 }] }, c),
        '游戏'
      )
    ).toBe(before);
  });
});
