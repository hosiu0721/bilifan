// 自测：视频外置（schemaVersion 3）
// 验收标准来自 docs/技术方案.md 的 P0 一节，这里逐条锁死。
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, statSync, mkdirSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { Store, SCHEMA_VERSION, summarizeVideos } from '../app/store.js';
import { planWork, normalizeTarget, videoStatsOf } from '../src/workplan.js';

let pass = 0;
let fail = 0;
const eq = (n, a, b) => {
  const ok = JSON.stringify(a) === JSON.stringify(b);
  ok ? pass++ : fail++;
  console.log(`${ok ? '✅' : '❌'} ${n}${ok ? '' : `\n   期望 ${JSON.stringify(b)}\n   实际 ${JSON.stringify(a)}`}`);
};
const ok = (n, c) => eq(n, !!c, true);
const dir = () => mkdtempSync(join(tmpdir(), 'bf-vid-'));
const mkVideo = (i, extra = {}) => ({
  bvid: `BV${1000 + i}`,
  title: `视频标题 ${i} 这是用来撑体积的一段文字`,
  play: 1000 + i,
  pubdate: 1700000000 + i,
  tname: '动画',
  source: 'hot',
  tags: [`标签${i}`, '共同标签'],
  ...extra,
});

/* ---------------- 摘要计算 ---------------- */
{
  eq('空数组摘要', summarizeVideos([]), {
    videoCount: 0, taggedCount: 0, missingTname: false, hasPubdate: false, latestAt: 0,
  });
  const s = summarizeVideos([
    mkVideo(1),
    mkVideo(2, { tname: '', tags: [] }),
    mkVideo(3, { pubdate: 0 }),
  ]);
  eq('视频数', s.videoCount, 3);
  eq('有标签的只有 2 个', s.taggedCount, 2);
  ok('缺 tname 被记下', s.missingTname);
  ok('有时间', s.hasPubdate);
  eq('最新时间取最大值', s.latestAt, 1700000000 + 2);
  eq('全缺 tname 时也标记', summarizeVideos([{ tags: [] }]).missingTname, true);
  eq('非数组当空', summarizeVideos(null).videoCount, 0);
}

/* ---------------- 主库不再存视频 ---------------- */
{
  const d = dir();
  const file = join(d, 'db.json');
  const s = new Store(file);
  s.syncFollowings([{ mid: 100, uname: 'A', face: '', sign: '', tag: [] }]);
  s.saveUpVideos(100, { videos: [mkVideo(1), mkVideo(2)], mode: 'standard', tagLimit: 20 });
  s.flush();

  const raw = JSON.parse(readFileSync(file, 'utf8'));
  ok('主库里没有 videos 字段', !('videos' in raw.ups['100']));
  eq('主库记录视频数', raw.ups['100'].videoCount, 2);
  eq('主库记录有标签数', raw.ups['100'].taggedCount, 2);
  ok('分片文件已生成', existsSync(join(d, 'videos', '100.json')));
  eq('分片内容完整', JSON.parse(readFileSync(join(d, 'videos', '100.json'), 'utf8')).length, 2);

  // 重新打开：只靠主库 + 分片还原
  const s2 = new Store(file);
  eq('重载后 videoCount 还在', s2.getUp(100).videoCount, 2);
  eq('按需读回视频', s2.getVideos(100).map((v) => v.bvid), ['BV1001', 'BV1002']);
  eq('listUpsWithVideos 带内容', s2.listUpsWithVideos()[0].videos.length, 2);
  ok('二次打开不触发迁移', !s2.migrated);
}

/* ---------------- 主库体积与视频数无关（P0 核心指标） ---------------- */
{
  const mk = (n) => {
    const d = dir();
    const file = join(d, 'db.json');
    const s = new Store(file);
    s.syncFollowings([{ mid: 1, uname: 'A', face: '', sign: '', tag: [] }]);
    s.saveUpVideos(1, { videos: Array.from({ length: n }, (_, i) => mkVideo(i)) });
    s.flush();
    return statSync(file).size;
  };
  const small = mk(2);
  const big = mk(500);
  // 唯一会变的是 videoCount/taggedCount 这几个数字的位数，不该有量级差异
  ok(`主库体积不随视频数增长（2 个 ${small}B vs 500 个 ${big}B）`, big - small < 200);

  const d = dir();
  const s = new Store(join(d, 'db.json'));
  s.syncFollowings([{ mid: 1, uname: 'A', face: '', sign: '', tag: [] }]);
  s.saveUpVideos(1, { videos: Array.from({ length: 500 }, (_, i) => mkVideo(i)) });
  s.flush();
  ok('视频本体确实落在分片里', statSync(join(d, 'videos', '1.json')).size > 10000);
}

/* ---------------- 单次写盘耗时 ---------------- */
{
  const d = dir();
  const file = join(d, 'db.json');
  const s = new Store(file);
  const list = Array.from({ length: 1500 }, (_, i) => ({ mid: 1000 + i, uname: `UP${i}`, face: '', sign: '', tag: [] }));
  s.syncFollowings(list);
  // 每个 UP 塞 9 个视频，总量接近真实的 13k
  for (const u of list) s.saveUpVideos(u.mid, { videos: Array.from({ length: 9 }, (_, i) => mkVideo(i)) });
  s.flush();

  const t0 = process.hrtime.bigint();
  s.touch();
  s.flush();
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  console.log(`ℹ️  1500 UP / 13500 视频：主库单次完整写盘 ${ms.toFixed(1)}ms（分片未变，只写主库）`);
  ok('主库写盘 < 50ms（视频数已不影响）', ms < 50);

  // 改一个 UP 的视频：只多写一个分片
  const t1 = process.hrtime.bigint();
  s.saveUpVideos(list[0].mid, { videos: Array.from({ length: 3 }, (_, i) => mkVideo(i)) });
  s.flush();
  const ms2 = Number(process.hrtime.bigint() - t1) / 1e6;
  console.log(`ℹ️  改 1 个 UP 的视频：${ms2.toFixed(1)}ms`);
  ok('单个 UP 更新 < 50ms', ms2 < 50);
}

/* ---------------- v2 → v3 迁移 ---------------- */
{
  const d = dir();
  const file = join(d, 'db.json');
  // 造一个真实的 v2 文件：ups 里带 videos
  const v2 = {
    schemaVersion: 2,
    account: { mid: 9, uname: '老账号', face: '', ts: 1 },
    followings: null,
    ups: {
      200: { mid: 200, uname: 'A', face: '', origTag: 0, special: false, videos: [mkVideo(1), mkVideo(2)], fetchedAt: 111, status: 'ok' },
      201: { mid: 201, uname: 'B', face: '', origTag: 0, special: false, videos: [], fetchedAt: 222, status: 'empty', emptyKind: 'no-upload' },
    },
    categories: [{ name: '游戏', keywords: ['游戏'] }],
    assignments: { 200: ['游戏'] },
    writebackLog: [],
  };
  writeFileSync(file, JSON.stringify(v2));

  const s = new Store(file);
  ok('迁移被触发', s.migrated);
  eq('版本升到当前', s.data.schemaVersion, SCHEMA_VERSION);
  eq('有视频的 UP 摘要正确', s.getUp(200).videoCount, 2);
  eq('空 UP 摘要为 0', s.getUp(201).videoCount, 0);
  ok('主库不再有 videos', !('videos' in s.getUp(200)));
  ok('分片写出来了', existsSync(join(d, 'videos', '200.json')));
  eq('分片内容没丢', s.getVideos(200).map((v) => v.bvid), ['BV1001', 'BV1002']);
  eq('空 UP 不建空分片', existsSync(join(d, 'videos', '201.json')), false);
  eq('分类保留', s.getCategories(), [{ name: '游戏', keywords: ['游戏'] }]);
  eq('归属保留', s.getAssignments()[200], ['游戏']);
  eq('抓取状态保留', s.getUp(201).emptyKind, 'no-upload');
  ok('迁移前留了备份（带时间戳）', readdirSync(d).some((f) => f.startsWith(`${'db.json'}.pre-v${SCHEMA_VERSION}-`) && f.endsWith('.bak')));

  // 落盘后再开：不该重迁
  const s2 = new Store(file);
  ok('迁移结果已落盘，不重复迁移', !s2.migrated);
  eq('二次打开视频还在', s2.getVideos(200).length, 2);
}

/* ---------------- 分片丢失的降级 ---------------- */
{
  const d = dir();
  const file = join(d, 'db.json');
  const s = new Store(file);
  s.syncFollowings([{ mid: 300, uname: 'A', face: '', sign: '', tag: [] }]);
  s.saveUpVideos(300, { videos: [mkVideo(1)], mode: 'standard' });
  s.flush();

  // 手动删掉分片，模拟磁盘损坏 / 拷贝漏文件
  rmSync(join(d, 'videos', '300.json'));
  const s2 = new Store(file);
  const got = s2.getVideos(300);
  eq('读到空数组而不是崩', got, []);
  ok('标记为分片丢失', s2.getUp(300).videosMissing);
  eq('降级成待重抓', s2.getUp(300).status, 'fail');
  eq('摘要同步归零，避免上层以为还有数据', s2.getUp(300).videoCount, 0);
  ok('统计里能看到', s2.stats().videosMissing >= 1);
  // 降级后必须能被重新抓：planWork 认为它没视频
  eq('会被重新抓取', planWork(s2.getUp(300), normalizeTarget({ mode: 'standard' })).action, 'full');
}

/* ---------------- 导入替换（applyMerge） ---------------- */
{
  const d = dir();
  const s = new Store(join(d, 'db.json'));
  s.syncFollowings([{ mid: 400, uname: '旧的', face: '', sign: '', tag: [] }]);
  s.saveUpVideos(400, { videos: [mkVideo(1)] });
  s.flush();

  // 导入包仍是带 videos 的完整格式
  const bundleUps = { 400: { mid: 400, uname: '新的', videos: [mkVideo(5), mkVideo(6), mkVideo(7)] } };
  s.applyMerge({ ups: bundleUps });
  eq('主库摘要按导入的算', s.getUp(400).videoCount, 3);
  ok('主库不落 videos', !('videos' in s.getUp(400)));
  eq('缓存换成了导入的内容', s.getVideos(400).map((v) => v.bvid), ['BV1005', 'BV1006', 'BV1007']);
  eq('分片也写了', JSON.parse(readFileSync(join(d, 'videos', '400.json'), 'utf8')).length, 3);
  eq('名字更新了', s.getUp(400).uname, '新的');
}

/* ---------------- 抓取计划读摘要，不读视频 ---------------- */
{
  const up = { mid: 1, videoCount: 5, taggedCount: 2, missingTname: true, hasPubdate: true, latestAt: 123, fetchedAt: Date.now() };
  const st = videoStatsOf(up);
  eq('摘要直读', st, { count: 5, tagged: 2, missingTname: true, hasPubdate: true, latestAt: 123 });

  const target = normalizeTarget({ mode: 'standard', tagLimit: 20, withTname: true });
  const p = planWork(up, target);
  // 缺口取「未打标签的视频数」与「目标剩余额度」的较小值 —— 只有 3 个视频没标签，不可能补 18 个
  eq('还缺 3 个标签（受未打标签视频数封顶）', p.needTags, 3);
  ok('缺 tname 需要补', p.needTname);

  // 没有摘要字段时退回读 videos（老数据 / 手写对象）
  const legacy = { mid: 2, videos: [mkVideo(1), mkVideo(2, { tname: '' })], fetchedAt: Date.now(), fetchedMode: 'standard' };
  eq('兼容老格式', videoStatsOf(legacy), { count: 2, tagged: 2, missingTname: true, hasPubdate: true, latestAt: 1700000002 });
  eq('老格式也能出计划', planWork(legacy, target).action, 'fill');

  // 视频为 0 且确认没投稿 → 跳过
  eq('no-upload 跳过', planWork({ videoCount: 0, emptyKind: 'no-upload' }, target).reason, 'no-upload');
}

/* ---------------- v3 → v4：清掉两处冗余 ---------------- */
{
  const d = dir();
  const file = join(d, 'db.json');
  // 造一个 v3 文件：followings 带 list、还有 v1 时代遗留的 version 字段
  const v3 = {
    schemaVersion: 3,
    version: 1,
    account: null,
    followings: {
      total: 2,
      pages: 1,
      ts: 123,
      list: [
        { mid: 1, uname: 'A', face: 'f1', sign: 's1', tag: [11] },
        { mid: 2, uname: 'B', face: 'f2', sign: 's2', tag: [] },
      ],
    },
    ups: {
      1: { mid: 1, uname: 'A', face: 'f1', sign: 's1', origTag: 11, videoCount: 2, taggedCount: 2 },
      2: { mid: 2, uname: 'B', face: 'f2', sign: 's2', origTag: 0, videoCount: 0 },
    },
    categories: [],
    assignments: {},
    writebackLog: [],
  };
  writeFileSync(file, JSON.stringify(v3));

  const s = new Store(file);
  ok('v3 迁移被触发', s.migrated);
  eq('版本升到当前', s.data.schemaVersion, SCHEMA_VERSION);
  ok('followings.list 已剔除', !Array.isArray(s.getFollowings()?.list));
  eq('摘要字段保留', [s.getFollowings().total, s.getFollowings().ts], [2, 123]);
  ok('遗留 version 字段已删', !('version' in s.data));
  ok('主库文件里 followings 不含 list', !('list' in JSON.parse(readFileSync(file, 'utf8')).followings));

  // 对外格式不变：导出时从 ups 重建 list
  const ex = s.followingsForExport();
  eq('导出 list 长度等于 UP 数', ex.list.length, 2);
  eq('元素字段与原来一致', Object.keys(ex.list[0]).sort(), ['face', 'mid', 'mtime', 'sign', 'tag', 'uname']);
  eq('tag 从 origTag 还原', ex.list.find((u) => u.mid === 1).tag, [11]);
  eq('无分组时为 null', ex.list.find((u) => u.mid === 2).tag, null);
  eq('导出 total 仍是原值', ex.total, 2);
}

/* ---------------- setFollowings 只落摘要 ---------------- */
{
  const d = dir();
  const s = new Store(join(d, 'db.json'));
  s.setFollowings({ list: [{ mid: 1 }, { mid: 2 }, { mid: 3 }], total: 3, pages: 1, ts: 999 });
  ok('传入的 list 不会被持久化', !Array.isArray(s.getFollowings().list));
  eq('没有 total 时从 list 推导', s.getFollowings().total, 3);
  eq('统计里的关注数用 total', s.stats().followingsCount, 3);
  eq('没有 followings 时导出返回 null', new Store(join(dir(), 'db.json')).followingsForExport(), null);
}

/* ---------------- flush 分片写失败：不能写主库，要保持 dirty（P0-3） ---------------- */
{
  const d = dir();
  const file = join(d, 'db.json');
  const s = new Store(file, { saveDelay: 999999 });
  s.syncFollowings([{ mid: 500, uname: 'A', face: '', sign: '', tag: [] }]);
  s.saveUpVideos(500, { videos: [mkVideo(1), mkVideo(2)] });
  eq('正常 flush 返回成功', s.flush().ok, true);
  const before = readFileSync(file, 'utf8');

  // 让分片写入失败（模拟磁盘满 / 文件被占用）
  s.writeVideos = () => {
    throw new Error('磁盘满');
  };
  s.saveUpVideos(500, { videos: [mkVideo(1), mkVideo(2), mkVideo(3)] });
  const r = s.flush();

  eq('flush 报告失败', r.ok, false);
  eq('失败原因', r.reason, 'videos_write_failed');
  eq('失败的分片', r.failed, [500]);
  eq('主库没有被重写', readFileSync(file, 'utf8'), before);
  eq('dirty 保持为 true', s._dirty, true);
  eq('分片仍在待写集', s._dirtyVideos.has(500), true);
  eq('内存里是 3 个视频', s.getUp(500).videoCount, 3);

  // 故障恢复后重试要能补上
  delete s.writeVideos;
  const r2 = s.flush();
  eq('恢复后 flush 成功', r2.ok, true);
  eq('dirty 已清', s._dirty, false);
  eq('待写集已空', s._dirtyVideos.size, 0);
  eq('分片落盘 3 个', JSON.parse(readFileSync(join(d, 'videos', '500.json'), 'utf8')).length, 3);
  eq('主库也更新成 3 个', JSON.parse(readFileSync(file, 'utf8')).ups['500'].videoCount, 3);

  clearTimeout(s._timer);
}

/* ---------------- 加载与迁移的失败路径（P1-1 / P1-2） ---------------- */
{
  // P1-1：读文件失败（这里用目录触发 EISDIR）不能当成「文件损坏」改名重开
  const dir = mkdtempSync(join(tmpdir(), 'bf-p11-'));
  const fake = join(dir, 'as-dir');
  mkdirSync(fake);
  let err = null;
  try {
    new Store(fake);
  } catch (e) {
    err = e;
  }
  ok('P1-1 读失败会抛出而不是静默重开', /读取数据文件失败/.test(err?.message ?? ''));
  ok('P1-1 原路径还在（没被改名成 .broken）', existsSync(fake));
}

{
  // P1-2：迁移中途失败时，内存必须保持旧格式，版本号不前进
  const dir = mkdtempSync(join(tmpdir(), 'bf-p12-'));
  const file = join(dir, 'db.json');
  writeFileSync(
    file,
    // v1：v1→v2 会把 assignments 从 string 改成数组（成功），v2→v3 落盘失败
    JSON.stringify({
      version: 1,
      assignments: { 7: '游戏' },
      ups: { 7: { mid: 7, uname: 'a', videos: [{ bvid: 'BV1', title: 't' }] } },
    })
  );
  // 迁移在构造里就跑完了，必须在那之前让落盘步骤失败
  const orig = Store.prototype.writeVideos;
  Store.prototype.writeVideos = () => {
    throw new Error('磁盘满');
  };
  let st;
  try {
    st = new Store(file);
  } finally {
    Store.prototype.writeVideos = orig;
  }

  ok('P1-2 记录了迁移失败', /迁移 v2 → v3 失败/.test(st.migrateError ?? ''));
  // 关键：v1→v2 那一步已经在副本上跑过了，不能污染内存里的原件
  eq('P1-2 前一步迁移没有污染内存', st.data.assignments?.[7], '游戏');
  ok('P1-2 内存仍是旧格式（videos 还在）', Array.isArray(st.data.ups?.[7]?.videos));
  eq('P1-2 版本号没有前进', st.data.schemaVersion, 1);
  ok(
    'P1-2 迁移前备份名带时间戳',
    readdirSync(dir).some((f) => /\.pre-v\d+-\d{14}\.bak$/.test(f))
  );
}

/* ---------------- P1-1 / P1-2 残留 ---------------- */
{
  // ③ 合法 JSON 但不是对象：当损坏重开，不能让 TypeError 逃出去
  const dir = mkdtempSync(join(tmpdir(), 'bf-p13-'));
  const file = join(dir, 'db.json');
  writeFileSync(file, 'null');
  const st = new Store(file);
  eq('null 被当成损坏，重开空库', st.data.schemaVersion, SCHEMA_VERSION);
  eq('null 的 up 列表为空', Object.keys(st.data.ups).length, 0);
  ok('null 留有 .broken 备份', readdirSync(dir).some((f) => f.includes('.broken-')));
}

{
  // ⑥ 迁移前备份只留最近 3 份（含本次新建的）
  const dir = mkdtempSync(join(tmpdir(), 'bf-p16-'));
  const file = join(dir, 'db.json');
  for (let i = 1; i <= 5; i++) writeFileSync(join(dir, `db.json.pre-v${SCHEMA_VERSION}-2020010100000${i}.bak`), '{}');
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, assignments: {}, ups: {} }));
  new Store(file);
  const baks = readdirSync(dir).filter((f) => f.includes('.pre-v') && f.endsWith('.bak'));
  eq('迁移前备份最多 3 份', baks.length, 3);
  ok('最新一份是本次的（本地时间戳）', baks.some((f) => /-2026\d{10}\.bak$/.test(f) || /-2\d{13}\.bak$/.test(f)));
}

{
  // 损坏重开后视频分片不能变孤儿：videos/ 必须一起挪走
  const dir = mkdtempSync(join(tmpdir(), 'bf-orphan-'));
  const file = join(dir, 'db.json');
  writeFileSync(file, '{ 这不是 JSON');
  mkdirSync(join(dir, 'videos'));
  writeFileSync(join(dir, 'videos', '1.json'), '[{"bvid":"BVold"}]');

  const st = new Store(file);
  ok('损坏后 videos/ 被挪走', !existsSync(join(dir, 'videos')));
  ok('留下 videos.broken-* 备份', readdirSync(dir).some((f) => f.startsWith('videos.broken-')));
  eq('新库确实是空的', Object.keys(st.data.ups).length, 0);
}

{
  // N-20：备份清理必须以「时间戳降序为主，版本号降序为辅」：
  // 目录里已有 pre-v9-2020 与两份 pre-v10-2024/2025，迁移新建 pre-v4-2026...bak 后，
  // 必须保留刚建的 pre-v4-2026 与两份 pre-v10，删掉最旧的 pre-v9-2020（不能按版本号把新备份删掉）
  const dir = mkdtempSync(join(tmpdir(), 'bf-prune-'));
  const file = join(dir, 'db.json');
  writeFileSync(join(dir, 'db.json.pre-v9-20200101000000.bak'), '{}');
  writeFileSync(join(dir, 'db.json.pre-v10-20240101000000.bak'), '{}');
  writeFileSync(join(dir, 'db.json.pre-v10-20250101000000.bak'), '{}');
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, assignments: {}, ups: {} }));

  new Store(file); // 触发迁移 → 生成本次 pre-v4-2026...bak + 清理到 3 份

  const baks = readdirSync(dir).filter((f) => f.endsWith('.bak'));
  eq('备份只留 3 份', baks.length, 3);
  ok('N-20 刚建的 pre-v4 新备份必须保留', baks.some((f) => f.includes(`.pre-v${SCHEMA_VERSION}-`)));
  eq('两份较新的 v10 都留着', baks.filter((f) => f.includes('.pre-v10-')).length, 2);
  ok('最旧的 2020 v9 备份被删掉', !baks.some((f) => f.includes('.pre-v9-2020')));
}

{
  // N-20 同时间戳下按版本号数字降序（pre-v10 胜过 pre-v9，而非字典序）
  const dir = mkdtempSync(join(tmpdir(), 'bf-prune-tie-'));
  const file = join(dir, 'db.json');
  writeFileSync(join(dir, 'db.json.pre-v9-20250101000000.bak'), '{}');
  writeFileSync(join(dir, 'db.json.pre-v10-20250101000000.bak'), '{}');
  writeFileSync(join(dir, 'db.json.pre-v11-20250101000000.bak'), '{}');
  writeFileSync(file, JSON.stringify({ schemaVersion: 1, assignments: {}, ups: {} }));

  new Store(file);

  const baks = readdirSync(dir).filter((f) => f.endsWith('.bak'));
  eq('同时间戳场景备份留 3 份', baks.length, 3);
  ok('同时间戳场景刚建的新备份保留', baks.some((f) => f.includes(`.pre-v${SCHEMA_VERSION}-`)));
  ok('同时间戳场景 v11 与 v10 保留', baks.some((f) => f.includes('.pre-v11-')) && baks.some((f) => f.includes('.pre-v10-')));
  ok('同时间戳场景 v9 被淘汰', !baks.some((f) => f.includes('.pre-v9-')));
}

{
  // P1-1 残留④：EBUSY 必须真实退避等待后重试，而不是同 tick 立刻重读一次
  const d = mkdtempSync(join(tmpdir(), 'bf-ebusy-'));
  const file = join(d, 'db.json');
  let tries = 0;
  const started = Date.now();
  const st = new Store(file, {
    loadRetryDelays: [30, 40],
    _readFile: () => {
      tries += 1;
      if (tries <= 2) throw Object.assign(new Error('resource busy'), { code: 'EBUSY' });
      return JSON.stringify({ schemaVersion: SCHEMA_VERSION, ups: { 9: { mid: 9, uname: 'ok', videoCount: 0 } } });
    },
  });
  const elapsed = Date.now() - started;
  eq('EBUSY 退避后第 3 次读成功', tries, 3);
  ok('退避确实等待了（不是同 tick 立刻重试）', elapsed >= 55);
  eq('恢复后数据完整', st.getUp(9)?.uname, 'ok');

  // 持久锁超过重试次数后仍必须抛出，不能静默开空库
  let tries2 = 0;
  let err2 = null;
  try {
    new Store(file, {
      loadRetryDelays: [10, 10],
      _readFile: () => {
        tries2 += 1;
        throw Object.assign(new Error('still locked'), { code: 'EBUSY' });
      },
    });
  } catch (e) {
    err2 = e;
  }
  eq('持久 EBUSY 耗尽退避表共尝试 3 次', tries2, 3);
  ok('持久 EBUSY 最终抛出', /EBUSY/.test(err2?.message ?? ''));

  // 非瞬时错误（如 EISDIR）不应白等退避表
  let tries3 = 0;
  let err3 = null;
  try {
    new Store(file, {
      loadRetryDelays: [200, 200],
      _readFile: () => {
        tries3 += 1;
        throw Object.assign(new Error('is a directory'), { code: 'EISDIR' });
      },
    });
  } catch (e) {
    err3 = e;
  }
  eq('非瞬时 EISDIR 只尝试 1 次不退避', tries3, 1);
  ok('EISDIR 直接抛出', /EISDIR/.test(err3?.message ?? ''));
}

{
  // P1-7：分片缺失降级后不缓存 []，磁盘恢复分片无需重启即可自动读出并清掉 videosMissing
  const d = dir();
  const file = join(d, 'db.json');
  const s = new Store(file, { saveDelay: 999999 });
  s.syncFollowings([{ mid: 701, uname: '恢复测试', face: '', sign: '', tag: [] }]);
  s.saveUpVideos(701, { videos: [mkVideo(1), mkVideo(2)] });
  s.flush();

  // 模拟重启后分片被外部误删
  const s2 = new Store(file, { saveDelay: 999999 });
  const shardPath = s2.videoFile(701);
  const savedRaw = readFileSync(shardPath, 'utf8');
  rmSync(shardPath, { force: true });

  eq('P1-7 分片缺失时返回空数组', s2.getVideos(701), []);
  eq('P1-7 标记为 videosMissing', s2.getUp(701).videosMissing, true);
  eq('P1-7 降级后不把空数组缓存进 _videos', s2._videos.has(701), false);

  // 磁盘分片恢复后，同一 Store 实例无需重启即可读回
  writeFileSync(shardPath, savedRaw, 'utf8');
  const recovered = s2.getVideos(701);
  eq('P1-7 恢复分片后无需重启即可读出 2 个视频', recovered.length, 2);
  eq('P1-7 恢复后自动清除 videosMissing', s2.getUp(701).videosMissing, false);
  eq('P1-7 恢复后摘要 videoCount 与状态复原', [s2.getUp(701).videoCount, s2.getUp(701).status], [2, 'ok']);

  // invalidateVideosCache 能清掉已缓存分片重新读盘
  writeFileSync(shardPath, JSON.stringify([mkVideo(1), mkVideo(2), mkVideo(3)]), 'utf8');
  s2.invalidateVideosCache(701);
  eq('P1-7 invalidateVideosCache 清缓存后重新读盘', s2.getVideos(701).length, 3);
  eq('syncFollowings 空数组 tag=[] 归一为 origTag=0 而非 NaN', s.getUp(701).origTag, 0);
  clearTimeout(s._timer);
  clearTimeout(s2._timer);
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
