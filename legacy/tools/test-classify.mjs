// 自测：解析 / 匹配 / 打分 / 候选提取
import { parseCategories, classifyUp, classifyAll, groupResults, matchKeyword, buildVideoWeights, norm, pickBestCategory } from '../src/classify.js';
import { extractCandidates, categoriesFromSelection } from '../src/tagpool.js';
import { PRESETS } from '../src/dict.js';

let pass = 0, fail = 0;
const eq = (name, a, b) => { const ok = JSON.stringify(a) === JSON.stringify(b); ok ? pass++ : fail++; console.log(`${ok ? '✅' : '❌'} ${name}${ok ? '' : `\n   期望 ${JSON.stringify(b)}\n   实际 ${JSON.stringify(a)}`}`); };
const ok = (name, cond) => eq(name, !!cond, true);

// ---------- 1. 分类定义解析 ----------
const cats = parseCategories(`
游戏: 单机, 实况, 攻略, 原神
# 这是注释
科技：手机，评测
美食
`);
eq('解析出 3 个分类', cats.map((c) => c.name), ['游戏', '科技', '美食']);
eq('游戏关键词', cats[0].keywords, ['单机', '实况', '攻略', '原神']);
eq('中文冒号也能解析', cats[1].keywords, ['手机', '评测']);
eq('无关键词时用分类名兜底', cats[2].keywords, ['美食']);
eq('重复分类去重', parseCategories('游戏\n游戏').length, 1);

// ---------- 2. 关键词匹配边界 ----------
ok('中文子串命中：单机游戏 ⊃ 游戏', matchKeyword('单机游戏', '游戏'));
ok('反向包含命中：游戏 ⊂ 单机游戏', matchKeyword('游戏', '单机游戏'));
ok('标题子串命中：原神攻略 ⊃ 原神', matchKeyword('【原神】3.0深渊满星攻略', '原神'));
ok('拉丁词边界：main 不含 ai', !matchKeyword('main function', 'ai'));
ok('拉丁词边界：AI绘画 命中 ai', matchKeyword('AI绘画', 'ai'));
ok('拉丁词边界：LOL 命中', matchKeyword('LOL 上分实录', 'lol'));
ok('拉丁词边界：follow 不含 lol', !matchKeyword('follow me', 'lol'));
ok('全角转半角：ＡＩ 命中 ai', matchKeyword('ＡＩ绘图', 'ai'));
ok('空关键词不命中', !matchKeyword('任何标题', ''));
ok('单字中文不反向误判', !matchKeyword('数', '数码'));

// ---------- 3. 视频权重 ----------
const ws = buildVideoWeights([
  { play: 1000, source: 'recent' },
  { play: 1000, source: 'hot' },
  { play: 1000000, source: 'hot' },
]);
ok('最近视频权重高于同播放量的热门视频', ws[0] > ws[1]);
ok('高播放权重高于低播放', ws[2] > ws[1]);

// ---------- 4. 造数据分类 ----------
const V = (title, tags, play, source, tname = '') => ({ bvid: 'BV' + title.length + play, title, tags, play, source, tname });

const ups = [
  {
    mid: 1, uname: '游戏区老大', face: '',
    videos: [
      V('【原神】深渊满星攻略', ['原神', '游戏攻略', '单机游戏'], 800000, 'recent'),
      V('这游戏我玩了100小时', ['单机游戏', '实况', '游戏解说'], 1200000, 'hot'),
      V('新版本抽卡实录', ['原神', '抽卡'], 300000, 'recent'),
    ],
  },
  {
    mid: 2, uname: '美食UP', face: '',
    videos: [
      V('20元吃垮自助餐厅', ['美食探店', '吃播', '美食'], 900000, 'hot'),
      V('在家复刻佛跳墙', ['美食', '做饭', '菜谱'], 200000, 'recent'),
    ],
  },
  {
    mid: 3, uname: '数码博主', face: '',
    videos: [
      V('iPhone 16 深度评测', ['数码', '手机', '评测'], 1500000, 'hot'),
      V('这电脑值得买吗', ['装机', '电脑', '硬件'], 100000, 'recent'),
    ],
  },
  {
    mid: 4, uname: '手工UP', face: '',
    videos: [
      V('用木头做了个椅子', ['手工', '木工'], 50000, 'recent'),
      V('翻新旧家具', ['手工', '改造'], 80000, 'hot'),
    ],
  },
  {
    mid: 6, uname: '游戏区老二', face: '',
    videos: [
      V('单机游戏通关实况 第12期', ['单机游戏', '游戏实况', '实况'], 400000, 'recent'),
      V('这个独立游戏太神了', ['单机游戏', '独立游戏'], 260000, 'hot'),
    ],
  },
  {
    mid: 5, uname: '没投稿的UP', face: '',
    videos: [],
  },
];

const testCats = parseCategories('游戏: 游戏,单机,原神,实况\n美食: 美食,吃播,菜谱\n科技数码: 数码,手机,装机,电脑');
const results = classifyAll(ups, testCats);

eq('游戏UP → 游戏', results[0].primary, '游戏');
eq('美食UP → 美食', results[1].primary, '美食');
eq('数码UP → 科技数码', results[2].primary, '科技数码');
eq('手工UP → 未分类', results[3].primary, null);
eq('手工UP 状态', results[3].status, 'unclassified');
eq('第二个游戏UP → 游戏', results[4].primary, '游戏');
eq('无视频UP 状态', results[5].status, 'nodata');
ok('游戏UP 置信度 > 0.5', results[0].scores[0].conf > 0.5);
ok('置信度未在满分饱和（保留区分度）', results[0].scores[0].conf <= 1);
ok('游戏UP 有命中标签记录', results[0].scores[0].matchedTags.length > 0);
ok('游戏UP 有命中视频明细', results[0].scores[0].matchedVideos.length > 0);
eq('命中标签按频次排序', results[0].scores[0].matchedTags[0], '原神');

// 阈值生效
const strict = classifyUp(ups[0], testCats, { threshold: 1.01 });
eq('高阈值下全部未分类', strict.primary, null);
ok('但保留了最高分便于解释', strict.reason.includes('未达阈值'));

// 聚合排序 + 未分类置底
const groups = groupResults(results);
eq('分组顺序：游戏在前', groups[0].name, '游戏');
eq('未分类置底', groups[groups.length - 2].name, '未分类');
eq('无数据置底', groups[groups.length - 1].name, '未抓到视频');

// ---------- 5. 归属唯一性：一条标签只喂一个分类 ----------
const twoLevel = parseCategories('游戏: 游戏,单机,实况\n游戏攻略: 攻略,通关');
eq('「游戏攻略」标签归属更具体的分类', pickBestCategory('游戏攻略', twoLevel), '游戏攻略');
eq('「攻略」归属游戏攻略', pickBestCategory('攻略', twoLevel), '游戏攻略');
eq('「单机游戏」仍归属游戏', pickBestCategory('单机游戏', twoLevel), '游戏');
eq('标题也能归属', pickBestCategory('【原神】深渊满星攻略', twoLevel), '游戏攻略');
eq('完全无关返回 null', pickBestCategory('今天天气不错', twoLevel), null);

const shopCats = parseCategories('美食: 美食\n美食探店: 探店');
eq('「美食」不会被「美食探店」抢走', pickBestCategory('美食', shopCats), '美食');
eq('「美食探店」归属探店类', pickBestCategory('美食探店', shopCats), '美食探店');

// 只含攻略标签的 UP，绝不能给「游戏」加分
const onlyGuide = { mid: 9, uname: 'g', videos: [V('攻略向内容', ['游戏攻略'], 1000, 'hot')] };
const rg = classifyUp(onlyGuide, twoLevel, { threshold: 0.01 });
eq('只含攻略标签时不产生「游戏」得分', rg.scores.some((x) => x.name === '游戏'), false);
eq('只含攻略标签时的主分类', rg.primary, '游戏攻略');
ok('每个命中标签只出现在一个分类里',
  new Set(rg.scores.flatMap((x) => x.matchedTags)).size === rg.scores.flatMap((x) => x.matchedTags).length);

// 混合 UP 两侧都能拿到分，但不再是双双满分
const mixed = { mid: 10, uname: 'm', videos: [
  V('原神攻略', ['游戏攻略', '单机游戏'], 1000, 'hot'),
  V('随便玩的游戏', ['游戏', '单机游戏'], 1000, 'hot'),
] };
const rm = classifyUp(mixed, twoLevel, { threshold: 0.01 });
ok('混合 UP 两个分类都有得分', rm.scores.length >= 2);
ok('两个分类不会同时满分', rm.scores.filter((x) => x.conf >= 1).length <= 1);

// ---------- 6. 候选提取：按大类聚合 + 子标签 ----------
const pool = extractCandidates(ups, { minUpCoverage: 1, maxTags: 30 });
ok('提取到候选', pool.candidates.length > 0);

const gameCand = pool.candidates.find((c) => c.tag === '游戏');
ok('「游戏」以大类形式出现', !!gameCand && gameCand.kind === 'group');
ok('游戏大类覆盖 2 个 UP', (gameCand?.upCount ?? 0) >= 2);
ok('游戏大类带子标签', (gameCand?.subTags ?? []).length > 0);
ok('子标签里能看到 原神', (gameCand?.subTags ?? []).some((x) => /原神/.test(x.tag)));
ok('不再出现独立的「单机游戏」候选', !pool.candidates.some((c) => norm(c.tag) === '单机游戏'));

const singleCand = pool.candidates.find((c) => c.tag === '木工');
ok('无大类归属的标签自成一个散标签候选', !!singleCand && singleCand.kind === 'single');
eq('散标签没有子标签', (singleCand?.subTags ?? []).length, 0);

ok('停止词被过滤', !pool.candidates.some((c) => ['自制', '求三连', '1080p'].includes(norm(c.tag))));
ok('候选带样例题名', pool.candidates[0].samples.length > 0);
ok('候选按得分降序', pool.candidates.every((c, i, a) => i === 0 || a[i - 1].score >= c.score));

const poolStrict = extractCandidates(ups, { minUpCoverage: 5, maxTags: 30 });
eq('高覆盖门槛下可能为空', poolStrict.candidates.length, 0);

// ---------- 7. 由勾选生成分类定义 ----------
const catA = categoriesFromSelection({ groups: ['游戏'] });
eq('只选大类', catA.map((c) => c.name), ['游戏']);
ok('大类带完整关键词', catA[0].keywords.includes('原神'));

const catB = categoriesFromSelection({ groups: ['游戏'], splits: [{ group: '游戏', sub: '攻略' }] });
eq('拆出子类后有两个分类', catB.map((c) => c.name), ['游戏', '游戏-攻略']);
ok('父类剔除了被拆走的子标签', !catB[0].keywords.includes('攻略'));
eq('子类关键词', catB[1].keywords, ['攻略']);

const catC = categoriesFromSelection({ groups: ['路边摊'] });
eq('散标签自成一类', catC[0].name, '路边摊');
eq('散标签关键词', catC[0].keywords, ['路边摊']);

const catD = categoriesFromSelection({ groups: [], splits: [{ group: '游戏', sub: '实况' }] });
eq('只拆细分也会自动带上父类', catD.map((c) => c.name), ['游戏', '游戏-实况']);

// ---------- 6. 内置模板可用 ----------
ok('模板分类数 ≥ 10', PRESETS.length >= 10);
ok('模板都有关键词', PRESETS.every((p) => p.keywords.length > 0));
ok('模板名不超过 16 字（B站分组限制）', PRESETS.every((p) => p.name.length <= 16));
const presetResult = classifyAll(ups, PRESETS.map((p) => ({ name: p.name, keywords: p.keywords })));
eq('模板：游戏UP', presetResult[0].primary, '游戏');
eq('模板：数码UP', presetResult[2].primary, '科技数码');

/* ================= 归到已有分类（只补关键词） ================= */

{
  const base = [{ name: 'v', keywords: ['虚拟主播', 'vup'] }, { name: '游戏', keywords: ['游戏'] }];
  const cats = categoriesFromSelection({ base, merges: [{ from: '音乐现场', to: 'v' }] });
  eq('现有分类原样保留', cats.map((c) => c.name), ['v', '游戏']);
  ok('原有关键词没丢', cats[0].keywords.includes('虚拟主播') && cats[0].keywords.includes('vup'));
  ok('候选词加进去了', cats[0].keywords.includes('音乐现场'));
  eq('分类数没变', cats.length, 2);
}

{
  const base = [{ name: 'v', keywords: ['虚拟主播'] }];
  const cats = categoriesFromSelection({ base, groups: ['音乐'], merges: [{ from: '翻唱', to: 'v' }] });
  eq('可以同时新增分类', cats.map((c) => c.name), ['v', '音乐']);
  ok('新增分类带内置关键词', cats[1].keywords.length > 1);
  ok('归到已有分类的仍是关键词', cats[0].keywords.includes('翻唱'));
}

{
  const base = [{ name: 'v', keywords: ['虚拟主播'] }];
  const cats = categoriesFromSelection({ base, merges: [{ from: '中文音声', to: '音声' }] });
  eq('目标不在现有分类时才新建', cats.map((c) => c.name), ['v', '音声']);
  ok('新目标的词也加上了', cats[1].keywords.includes('中文音声'));
}

{
  // 不传 base 时保持老行为（从零生成）
  const cats = categoriesFromSelection({ groups: ['游戏'] });
  eq('不传 base 就是从头生成', cats.map((c) => c.name), ['游戏']);
}

/* ================= 候选合并 ================= */

{
  const cats = categoriesFromSelection({ groups: ['游戏'] });
  eq('单一大类正常生成', cats.map((c) => c.name), ['游戏']);
  ok('带内置关键词', cats[0].keywords.length > 1);
}

{
  // 把「原神」合并进「游戏」：不再单独成类，但名字变关键词
  const cats = categoriesFromSelection({ groups: ['游戏', '原神'], merges: [{ from: '原神', to: '游戏' }] });
  eq('被合并的候选不单独成类', cats.map((c) => c.name), ['游戏']);
  ok('名字进入目标关键词', cats[0].keywords.includes('原神'));
}

{
  // 目标没被选中也要能承接
  const cats = categoriesFromSelection({ groups: [], merges: [{ from: '原神', to: '游戏' }] });
  eq('目标未选中时自动补上', cats.map((c) => c.name), ['游戏']);
  ok('关键词包含双方', cats[0].keywords.includes('原神') && cats[0].keywords.includes('游戏'));
}

{
  // 合并链：A→B、B→C 时不应死循环，A 至少要有去处
  const cats = categoriesFromSelection({ groups: ['A', 'B', 'C'], merges: [{ from: 'A', to: 'B' }] });
  ok('合并后仍有 B 和 C', cats.some((c) => c.name === 'B') && cats.some((c) => c.name === 'C'));
  ok('A 不再是独立分类', !cats.some((c) => c.name === 'A'));
}

{
  // 自合并要被忽略
  const cats = categoriesFromSelection({ groups: ['游戏'], merges: [{ from: '游戏', to: '游戏' }] });
  eq('自合并不产生异常', cats.map((c) => c.name), ['游戏']);
}

// ---------- UP 级分区分布（tlist）作为加成 ----------
{
  const c = parseCategories('游戏: 单机, 原神\n生活: vlog, 日常');
  const base = {
    mid: 1,
    uname: 'UP',
    videos: [
      { bvid: 'BV1', title: '随便聊聊', play: 100, tags: ['杂谈'] },
      { bvid: 'BV2', title: '今天天气', play: 80, tags: ['杂谈'] },
    ],
  };
  const confOf = (r, n) => r.scores.find((s) => s.name === n)?.conf ?? 0;

  ok('没有任何命中时 primary 为空', !classifyUp(base, c).primary);
  // 分区粒度粗（一级区），不该单独决定分类 —— 否则等于把号按官方分区硬塞
  ok('分区不能单独决定分类', !classifyUp({ ...base, tids: [{ tid: 4, name: '游戏', count: 20 }] }, c).primary);

  const tagged = { mid: 2, uname: 'B', videos: [{ bvid: 'BV3', title: '原神攻略', play: 100, tags: ['原神'] }] };
  const before = confOf(classifyUp(tagged, c), '游戏');
  const after = confOf(classifyUp({ ...tagged, tids: [{ tid: 4, name: '游戏', count: 9 }] }, c), '游戏');
  ok(`分区一致时给加成（${before} → ${after}）`, after > before && Math.abs(after - before - 0.12) < 0.002);

  const spread = {
    ...tagged,
    tids: [
      { tid: 4, name: '游戏', count: 1 },
      { tid: 160, name: '生活', count: 1 },
      { tid: 1, name: '动画', count: 1 },
    ],
  };
  eq('主导分区占比不足 40% 时无加成', confOf(classifyUp(spread, c), '游戏'), before);

  // 不依赖数组顺序：自己取 count 最大的分区，所以这里游戏拿不到加成
  const unsorted = {
    ...tagged,
    tids: [
      { tid: 4, name: '游戏', count: 2 },
      { tid: 160, name: '生活', count: 18 },
    ],
  };
  eq('取投稿最多的分区，不看数组顺序', confOf(classifyUp(unsorted, c), '游戏'), before);

  eq('分区名对不上分类时忽略', confOf(classifyUp({ ...tagged, tids: [{ tid: 999, name: '未知区', count: 9 }] }, c), '游戏'), before);
}

/* ---------------- P2-19：parseCategories 保留超长分类名不静默截断 ---------------- */
{
  const longName = '这是一个超过十六个字的超级长分类名称';
  const parsed = parseCategories(`${longName}: 游戏, 攻略`);
  eq('P2-19 parseCategories 保留完整超长名称不静默截断', parsed[0]?.name, longName);
  ok('P2-19 超长名称长度 > 16 可触发预览标红与写回拦截', (parsed[0]?.name?.length ?? 0) > 16);
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
