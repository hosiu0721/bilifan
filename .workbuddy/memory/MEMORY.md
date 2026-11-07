# 项目：bilifan（B站关注整理器）

两条并行路线：

| | 插件版（根目录 + `manifest.json`） | 桌面版（`app/`，主线） |
|---|---|---|
| 形态 | Chrome/Edge MV3 扩展 | Electron 桌面程序 |
| 任务生命周期 | 依附标签页，会被 MV3 回收 | 独立进程，关窗口不中断 |
| 登录态 | 日常浏览器 | 内嵌 BrowserWindow（`persist:bilifan`） |
| UI 通道 | `chrome.runtime.sendMessage` | `window.bili.api()` → IPC |
| 数据 | IndexedDB | `%APPDATA%\B站关注整理器\data\db.json` |

**新功能优先做在 `app/`**。插件版保留可用，不再加特性。

**两条路线并行推进**（用户 2026-10-27 定调），不是替代关系。

两条纪律：

1. **抓取与分类逻辑只写在 `src/`**，两端只做壳。共享层：
   `bili-api` / `fetch-up` / `classify` / `tagpool` / `plan` / `paginate` / `dict` / `portable`。
   改这些必须两边都验证。
2. **数据格式统一走 `src/portable.js`**（`schema: bilifan/1`），插件与桌面版可互导。
   合并策略：UP 按 `fetchedAt` 新的胜出；**手动归属默认不覆盖**；分类只在本地为空时采用。

**动手加功能前先扫一遍 `src/`**，避免再造第二套实现（已经踩过一次：写过 `bundle.js` 才发现 `portable.js` 存在）。

## 桌面版构建/调试备忘

- **重启走 `server.shutdown()` 再 `app.relaunch()` + `app.exit(0)`，不能直接退出**。
  `store` 是 800ms 防抖写的，硬退出会丢掉最近几秒（刚抓完的 UP 还在内存里）。
  `shutdown()` 可能卡在关通道窗口上，所以 `Promise.race` 给 3 秒上限。
- **给用户写的 `.bat` 必须是 ASCII + CRLF**。中文 Windows 的 cmd 按 GBK 读批处理，
  UTF-8 中文会让整份文件变乱码、每行都成了非法命令。中文只放 exe 元数据和窗口标题。
- 可执行文件用 ASCII 名 `BiliFollowing.exe`，`productName`/窗口标题保持中文
- 数据/日志统一 `%APPDATA%\BiliFollowing\`（ASCII 路径），日志 `logs\app.log`
- 本机环境有 `ELECTRON_RUN_AS_NODE=1`（WorkBuddy 自身是 Electron 应用），
  跑 electron.exe 必须 `env -u ELECTRON_RUN_AS_NODE`，否则退化成纯 Node
- 沙箱里跑 GUI 需要 `--no-sandbox`（否则 GPU 进程崩溃）
- `electron` 用 `createRequire` + `require('electron')`，别用 ESM 具名导入
- 打包必须设 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`
- `build.mjs` 放在 `app/` 下，否则解析不到 node_modules
- 自检：`electron . --smoke` 会打印 `SMOKE_RESULT {…}` 然后退出

## 共用引擎（两边都用，改动要两边验证）

- `src/bili-api.js` 自包含（零 import），可 strip 掉 `export` 后注入页面 eval
- `src/fetch-up.js` 的 `createUpFetcher(api)` 持有标签熔断状态
- `src/classify.js` / `tagpool.js` / `plan.js` / `paginate.js` / `dict.js` 全为纯函数

## 架构铁律

- **所有 B 站接口请求必须发在 bilibili 页面上下文里**（`src/helper.js` 作为数据通道，background 开后台标签页）。不要在扩展页面直接跨站 fetch —— 会丢 httpOnly 的 SESSDATA。
- 接口层 `src/bili-api.js` 是**纯 ES Module，不依赖 chrome.\* 和 node:\***，这样浏览器与 Node 测试可共用同一份实现。新增接口时保持这个约束。
- 会改动用户账号的逻辑必须抽成纯函数（如 `src/plan.js`）并单独测试，不能写在 UI 事件里。

## B 站接口约束（硬限制，别忘）

| 项 | 限制 |
|---|---|
| 关注分组 | 数量上限**无公开固定值**（资料里 10/15/16 都出现过，随账号/版本变化），组名 ≤16 字 |
| 分组归属 | 一对一，`tags/addUsers` 写入即移动，会覆盖原分组 |
| 单批人数 | `tags/addUsers` ≤20，本项目按 10 人 + 1.5s 间隔 |
| 特别关注 | tagid = -10，写回时必须跳过 |
| 写操作鉴权 | 需 Cookie `bili_jct` 作为 `csrf` 参数 |
| WBI 签名 | `space/wbi/*`、`relation/followings` 必须签，否则 -352 |

## 测试（改动后必须全跑）

```
node tools/test-api.mjs && node tools/test-classify.mjs && node tools/test-plan.mjs && node tools/test-paginate.mjs && node tools/validate.mjs && node tools/smoke.mjs
```

`validate.mjs` 会校验 JS 里引用的 DOM id 是否真实存在（含 JS 模板动态生成的 id），改 UI 后尤其要跑。

## 健壮性铁律（v1.1~v1.2 两次卡死事故的教训）

- **超时必须真正 abort 底层 fetch**（`AbortController` + `signal`）。只靠 `Promise.race` 提前返回，挂住的请求会一直占着连接与并发流，越抓越慢最后堵死。这是 v1.2 的根因。
- 超时**不要重试**：预算已用尽，重试只会让上层等更久。只对风控码（-352/-412/-799）重试。
- **任何跨上下文 await 都必须带超时**：扩展页→后台→内容脚本→fetch→IndexedDB，五段链路任何一段静默挂住，没有超时就是永久卡死。
- IndexedDB 事务必须同时监听 `oncomplete` / `onerror` / **`onabort`**（漏 abort 是隐藏死锁），并处理 `conn.onclose`。
- 通道标签页要 `autoDiscardable: false`，否则被浏览器休眠冻结后内容脚本不再响应。
- 翻页一律 mid 去重 + 停滞检测，B 站深翻页会返回重复数据。
- 计数器类状态（如看门狗的 stallCount）**必须在真实进展时清零**，否则前一阶段的故障会累积到下一阶段。
- **禁止裸用 window 全局**（`location`、`confirm` 等），一律 `window.xxx`，否则 jsdom 测试直接崩，也掩盖真实依赖。

## 分类语义规则（v1.3.0 定的）

- **一条标签只归属一个分类**（`pickBestCategory`）。以前每个分类各自扫全部标签，同一条标签同时喂饱多个分类，分数一起虚高。
- 具体程度 = 关键词字数×10 + 完全相等 5 + **与分类名相等 20**。分类名权重最高，否则「游戏攻略」永远输给「游戏」。
- 归属判定**不做反向包含**，否则「美食探店」会抢走「美食」这种更宽的标签。反向包含只用于 `matchKeyword` 的宽泛匹配。
- 自动提取走两级：tag → 内置大类（PRESETS 当分类法）→ 大类内保留子标签清单。默认只出大类，用户选细分才拆，**拆分时把子标签从父类关键词剔除**。

## 环境备忘

- Node：`C:/Users/Administrator/.workbuddy/binaries/node/versions/22.22.2-6/node.exe`
- jsdom 装在 `C:/Users/Administrator/.workbuddy/binaries/node/workspace`
- 截图验证用本机 Edge：`/c/Program Files (x86)/Microsoft/Edge/Application/msedge.exe --headless=new --screenshot`
- 本机出口 IP 曾被 B 站风控（-412），无法在本机验证真实接口连通性，只能靠用户浏览器验收

## 版本管理

已启用 git（2026-11-03 起）。**新功能先建分支，改动前先 `git status`**。

- 只跟踪源码；`node_modules/ releases/ dist/ build/ data/ *.zip` 全部忽略
- 发布产物在 `releases/<版本>-<时间戳>/`，不进仓库
- 提交规范：`类型: 简述`（feat / fix / refactor / docs / chore）
- **改 `src/` 必须跑对应测试**（两端共用引擎）
- 已打标签 `v0.4.0`

注意：这个仓库有另一条线在并行改同一批文件，git 能让冲突显式暴露，别用 `checkout --ours/--theirs` 粗暴覆盖。

## 特别关注（tagid = -10）的语义

**抓取照常，只在写回时跳过。** 这两件事曾经被我搞混过一次：
`planAll` 里写了 `if (up.special) continue`，导致 14 个特别关注里 11 个永远没有数据
（表现为「所有未抓过的 UP 都在特别关注里」）。

- 抓取：`src/workplan.js` 不排除 special
- 写回：`src/plan.js` 的 `special` 集合里排除（B 站不允许把特别关注直接塞进普通分组）
- 统计：`stats().pending` 包含 special

## 特别关注（tagid = -10）的语义（更正）

**抓取和写回都照常参与。** 特别关注是独立属性，和普通分组可以并存。

- 抓取：`src/workplan.js` 不排除 special（曾错误排除，导致 11 个 UP 永远没数据）
- 写回：两端都包含特别关注；`buildActions` 的 `excludeSpecial` 默认 false
- 插件端曾用 `row.fids.filter(mid => !isSpecial(mid))` 跳过，已移除
- 桌面端写回本来就没跳过（走 `chunk(row.fids)`，没经过 buildActions）
- 写回预览会显示「含 N 个特别关注」

## 技术方案（2026-11-07 确认，见 docs/技术方案.md）

用户决策：**插件版保留并抽共享层**、自用约 2000 UP 但开源后规模未知、只要备份不要云同步。

执行顺序：P3 版本号+迁移（已完成）→ **P0 视频外置（已完成）** → P2 抓取质量分类（已完成）
→ P1 抽共享 UI（未开始）

**明确不做**：换 React/Vue（只做模块拆分）、换 SQLite（Node22 实验性/需编译）、云同步。

三个真实风险（按严重度）：
1. ~~单文件全量重写，5.2MB，3000 UP 时约 11MB~~ → **已解决**（P0 视频外置，主库 1.19MB）
2. 两端 UI 各写一遍（1801 + 1335 行），已造成两次事故 ← 下一个待办（P1）
3. ~~抓取无法区分「接口空 -996」和「真没投稿」~~ → 已解决（P2）

## 数据格式版本

`db.json` 有 `schemaVersion`（当前 **4**）。改结构必须 +1 并在 `app/store.js` 的 `MIGRATIONS` 补一条。

**坑**：`load()` 里 `{...EMPTY(), ...parsed}` 会用 EMPTY 的默认值填掉 `schemaVersion`，
所以版本号必须从 `parsed` 读，不能用 `this.data.schemaVersion`。

**迁移失败不能当"文件损坏"处理**：外层 catch 会把 db.json 改名成 `.broken-时间戳` 再重开空库，
1522 个 UP 直接没了。现在的分工是——JSON 解析失败才走损坏流程；迁移失败保留旧版本号、
记 `migrateError`、下次启动重试（迁移动过写文件，所以幂等），并且迁移前先备份原始文件到
`db.json.pre-v3.bak`。

版本号两条线独立：桌面版 `app/package.json`（0.5.1，决定 releases 目录名）、
插件版 `manifest.json`（1.5.3，只能增不能减）。

## 视频外置（P0，2026-11-08 完成）

`schemaVersion 3`：主库只存视频摘要，视频本体在 `data/videos/<mid>.json`，一 UP 一分片。

| 指标 | 之前 | 之后 |
|---|---|---|
| 主库 | 5.18 MB | 0.83 MB（与视频数无关） |
| 单次写盘 | ~20ms | 3.1ms（1500 UP）/ 6.2ms（真实 1522 UP） |
| 迁移 | — | 13250 个视频零丢失，约 2 秒 |

**主库字段**：`videoCount` / `taggedCount` / `missingTname` / `hasPubdate` / `latestAt`。
这五个值**必须在 store 内部用 `summarizeVideos()` 算**，不能由调用方传，否则两边会分叉。

**三条铁律**：
1. 主库绝不存 `videos`。要视频就 `getVideos(mid)`（懒加载+缓存）或 `listUpsWithVideos()`。
2. 任何 `u.videos?.length` 都是 bug —— 会静默变成 0。判"有没有视频"一律读 `videoCount`
   （或 `src/workplan.js` 的 `videoStatsOf()`，它兼容老格式）。
3. `flush()` 必须**先写分片再写主库**。反了会出「主库记着 5 个、分片没落盘」的丢数据窗口。

**全量加载点只有一个**：分类（`buildResults`）。候选提取、导出也要，但都是用户主动触发的低频操作。
数据检查页、统计、抓取计划全部走摘要，不碰分片。

**分片丢失的降级**：`getVideos()` 读不到但 `videoCount > 0` 时，就地清零 + 标 `videosMissing`
+ `status='fail'`，用户会看到它重新变成待抓。不这样做的话上层会拿到空数组还以为数据完好。

**遗留**：无。v4 已把 `followings.list`（与 ups 重复的 uname/face/sign）和 v1 遗留的
`version` 字段一起删掉，主库降到 0.83MB、写盘 6.2ms。导出时 `followingsForExport()`
从 ups 重建 list，`bilifan/1` 对外格式不变。**注意主库已经没有 followings.list，
任何地方要"关注列表"必须走这个函数，别再读 `data.followings.list`。**

## 写回抽离（grill 决策，2026-11-07）

三轮追问后推翻了我原来的排序。**关键测量**：1522 个视频文件全量读取 132ms、
单次写盘 5.2MB 约 20ms、抓 1508 个 UP 累计写盘 30 秒 ≈ 那次 4.4 小时抓取的 0.2%。
→ 瓶颈是网络限流，不是磁盘，"越写越慢"不成立。

决策（详见 docs/decisions-writeback-extraction.md）：
- P0 视频外置**降级**，排在 P2 之后；一次只碰一个风险面
- P1 只抽「建组→分批→延时→日志」执行流程，**不抽卡片渲染**（两端 DOM 已分叉）
- 插件版 UI 不对齐桌面版，只共享无 DOM 的流程
- 写回失败重试 1 次后中断，报告「已完成 X/Y 组」；不做断点续传

新增 `tools/test-ui.mjs`：Playwright + 本机 Edge，13 项断言（分类渲染/搜索/改分类持久化）。
用 createRequire 从 `app/package.json` 解析 playwright-core，这样测试文件能留在 `tools/`。

## 共享写回流程（2026-11-07 完成）

`src/writeback-flow.js`：`runWriteback(rows, deps)`，注入 `{createGroup, setGroup, getOrigTag, sleep, onLog}`。
两端只注入各自的传输层（桌面 IPC / 插件 chrome.runtime），流程只写一次。

- 失败重试 1 次（建组和移动都重试），仍失败则中断并返回 `{ok:false, completedRows, totalRows, error}`
- **顺带修了一个真 bug**：桌面版以前中断时 `writebackLog` 不落盘（赋值在 throw 之后），
  已完成的批次无法撤销；现在无论成败都先落盘再返回
- 桌面版路由从抛错改为返回 `ok:false`，UI 侧处理两种结果

测试：`tools/test-writeback-flow.mjs` 34 项（用假 api 覆盖重试/中断/批量拆分/风控码）。

## 抓取质量分类（P2，2026-11-07）

三种「没有视频」必须分开，判据是 `arc/search` 响应里的 **`page.count`**：

| 状态 | 判据 | 是否重试 |
|---|---|---|
| no-upload | count === 0 | 否（除非 ttlHours < 0 强制） |
| blocked | count > 0 但 vlist 空 | 是 |
| fail | 请求报错 | 是 |

**改了哪些**：`spaceVideosInfo()` 保留 count；fetch-up 用 `emptyResult()` 分流；
store 记 `emptyKind` 且 `pendingUps` 跳过 no-upload；workplan 同步 skip；
crawler 的 -996 不计入连续失败（否则几个空号连着就把整批停下）。

**踩到的坑**：原来判空用 `okPulls === 0`，但接口成功返回空列表时 okPulls 是 1，
条件不成立 → 直接落进「正常返回空结果」分支，既不报错也不标记。
这就是那 62 条 status=empty 的来源。改用 `byBvid.size === 0` 才对。

## count 缺失 ≠ count 为 0（2026-11-07 补修）

`spaceVideosInfo` 里原本 `data?.page?.count ?? 0`，响应结构退化（`{code:0, data:{}}`）时
count 会变成 0 → 上层判定「确认无投稿」→ **从此永久不再抓取**，是不可逆的数据丢失。

现在：`count = 数字 ? Number : null`；fetch-up 只有 `totalCount === 0`（明确）才判 no-upload，
`null` 一律抛 -996 走可重试。测试锁死（count=null / count=undefined 都不能当 0）。

存量影响：用户那 51 个「确认无投稿」是旧逻辑判的，可能混着误判。
数据检查页加了「批量重新抓取（N 个）」按钮（只在 blocked/noUpload 筛选时出现），
串行重抓让每条重新判定，不需要逐行点。

## 风控与请求密度（2026-11-07）

用户遇到风控抓不了。查出两处问题：

1. **批量重抓（refetchAllEmpty）没有任何保护**：51 个 UP 连着发、失败不中止。
   已加：每个间隔 800ms；遇到 -412/-799/-352 立即停止；连续 3 次失败停止。
   （这很可能就是这次风控的诱因）
2. **`speed` 档位只改并发不改间隔**：limiter 固定 300ms/请求，
   所以「保守（最稳）」并不真的慢。现在 crawler 加了 `gapMs`：
   safe=1200 / normal=300 / fast=0，每个 UP 处理完 sleep。

`sleep` 在 crawler 里是注入依赖，测试可以直接验证调用次数（不真等待）。

## 抓取对象（scope）— 2026-11-07

用户反馈「点开始抓取后看不出是新抓、补抓还是重抓」。加了显式选择：

| scope | 判据（一律用 plan.reason，别自己算） |
|---|---|
| auto | 不过滤 |
| new | reason === 'new' |
| retry | reason === 'retry-failed' 或 'empty' |
| fill | action === 'fill' |
| all | 不过滤 + ttlHours=-1（让每条都 full） |

`planWork` 的 `no-data` 拆成三个：`new`（!fetchedAt）/ `empty`（抓过但没内容）/ `retry-failed`。

**坑**：`failUp()` 不写 `fetchedAt`，所以失败过的 UP 的 fetchedAt 也是 0。
`matchScope` 一开始用 `!up.fetchedAt` 判断「没抓过」，结果失败的也被算进去 ——
必须用 plan.reason，它是唯一可靠的判据。

UI：`#crawlScope` 下拉（`.field-wide` 占满整行）；「数据保留」里的 -1 选项
（每次都全部重抓）已删掉，避免两个入口做同一件事。
进度条 state 新增 `newOnes / retried / refetched` 三个计数。

## 分类瓶颈：导入分组只写了分组名当关键词（2026-11-07）

用户问「补抓完 11 个后该干什么」。诊断出两个问题：

### 1. 分区抓取全空（13250 个视频 0 个有 tname）

`arc/search` 的 vlist **不含 tname**，只有 typeid。分区只能靠 `/x/web-interface/view` 补。
补分区的代码在标签之后、且 `catch {}` 裸吞错误 —— 失败完全不可见。
用户那 64 个勾过 withTname 的 UP，122 个视频全空，查不出原因。
已加错误上报（`分区补齐失败 N/M 个（错误码 X）`），下次跑能看到是风控还是别的。

### 2. 导入分组时关键词 = 分组名本身

`from-groups` 里 `keywords: [String(g.name)]`。用户的分组名是
`v` / `音声` / `asmr` / `搬运or切片` / `搞机与耳机` / `学习or科普` / `B站官方` ——
这些词在视频标签里几乎不出现，所以这 6 个分类基本命中不了。

**关键洞察**：`v` 组 782 个 UP 的标签几乎全是「虚拟主播/vup/vtuber」，
和已有的「虚拟主播」分类是同一个东西。

用 assignments（1110 条人工归属）反推特征词，给 14 个分类补上关键词：
401 个无手动归属的 UP，未分类 **44（11%）→ 16（4%）**。

用户的分组就是最好的训练数据：拿 `assignments` 里的分类 + 该 UP 的标签统计词频即可。

## 候选归到已有分类（2026-11-07）

B 站分组数量有上限（数字不固定，见「分组上限没有可靠常量」），所以候选标签不宜都变成新分类。
`categoriesFromSelection({ groups, splits, merges, base })` 新增 `base`：
先把现有分类原样 push 进 out（保留名字/顺序/关键词），merges 的 to 若是 base 里的分类
就只追加关键词，不新增。

接口 `POST /api/candidates/apply` 加 `keepBase`（默认 true），返回 `{categories, baseKept, added}`。
UI：下拉分 optgroup「已有分类（只加关键词）」/「候选标签（合并成同一类）」，
外加「保留现有分类」勾选框。

**改掉的一个默认**：分析候选后原本自动选中前 8 个（`slice(0,8)`），
意味着用户只要点「应用」就会多出 8 个分类 → 直接超限。改成默认不选。

**两处文案错误**：界面写着「最多 20 个分类」；超限提示写成「写回时只能挑前 10 个」，
实际是 `canRun=false` 直接不能执行。都已改。

## 分组上限没有可靠常量（2026-11-08 更正，重要）

**先纠正上一条里的「B 站上限是 10」——那是我编的。** 用户直接指出不对。

公开资料三个数字互相打架：bilibili-API-collect 社区文档说 10、2023 年专栏说 15、
2024 年用户吐槽说 16。B 站官方从没承诺过固定值，且可能随账号/版本变化。
**结论：没有任何可信常量可用。**

更严重的是设计错误：`MAX_GROUPS=10` 被写成了**硬门槛**
（`finalize` 的 `canRun: ... && afterCount <= MAX_GROUPS`，`server.js` apply 里还 throw），
等于拿一个不确定的假设去阻止用户完成正常操作。

已改：
- `MAX_GROUPS = 16`，语义降为**软提示线**，字段改名 `overSoftLimit`（`overLimit` 废弃，别再用）
- `canRun` 只看「有没有要做的行 + 组名是否合法」，**不再看分组数**
- `server.js` 的 apply 不再 throw
- 真超限由 `x/relation/tag/create` 自己拒绝；`writeback-flow.js` 加了 `stage` 标记，
  在建组处中断时明确说「建组被拒，可能已到顶，已完成部分可撤销」
- `tools/validate.mjs` 新增两条断言，锁住「分组上限不参与 canRun」，防止被改回去

**教训**：不确定的外部限制，宁可不预检、让接口自己报错，也不要拿常量当闸门。
预检用错假设的代价是——功能被自己的校验废掉，而且没人怀疑校验本身。

## 分组名额这道坎（2026-11-07 深夜，结论已作废）

> 下面这段建立在「上限 = 10」的错误前提上，**别再据此建议用户删分组或砍分类**。
> 用户现有 9 个分组 + 3 个待建 = 12，**正常执行即可**，真到顶了接口会拒。

用户已自己把分类从 15 收敛到 10（游戏/动画/生活/科技数码/asmr/v/音声/搞机与耳机/学习or科普/搬运or切片）。

当时的算式 `afterCount = 现有分组数 + 需要新建的分类数`：
- 现有 9 个 B 站分组
- 分类里 7 个名字能复用（v/游戏/音声/asmr/搞机与耳机/学习or科普/搬运or切片）
- 3 个要新建（动画 152 / 生活 155 / 科技数码 80）
- 9 + 3 = 12（当时按 >10 判定超限）

**仍然有效的提醒**：光删分类名没用 —— assignments 里的旧名字会把分组带回来。

新增 `POST /api/assignments/prune { dryRun }`：清理 assignments 里不在当前分类标准中的名字。
UI 在分类标准下方自动检查并显示「有 N 条归属指向已删除的分类 [清理]」。
**这个检查很有必要**：用户删分类标准时根本不会想到归属还留着。

## 「分类标准里没有，结果里却有」的原因（2026-11-07）

用户问：分类选项里没 B站官方，点开始分类后又出现了。

**两套数据独立**：
- `categories`（分类标准）= 算法拿什么关键词去匹配
- `assignments`（手动归属）= 这个 UP 被强制指定到某个分类，**优先级最高**

删分类标准只影响算法；手动归属还写着旧名字，`groupResults` 就会按它建组。

**修的一个 bug**：`checkStaleAssignments` 只靠 `renderCategoryPreview` 里的
600ms 防抖定时器触发，初始化阶段那次被后续调用取消 → 提示不出现。
现在 init 恢复分类标准后**显式 await 调用一次**。

**验证坑**：用 Playwright 点「清理」按钮时，若页面还在跑首次分类（GET /api/results 4.5 秒），
点击会被吞掉（事件触发、请求发出、但 await 不返回）。
必须等 `.up-card` 渲染出来再点，否则会误判成功能失效。

## [hidden] 属性会被 CSS 的 display 覆盖（2026-11-07 真坑）

用户报「清理之后提示还显示」。数据层是干净的（assignments 里 B站官方 已归零），
但提示条一直在。

**根因**：`#pruneBar` 有 `class="inline-row wrap"`，而 `.inline-row { display: flex }`。
浏览器默认的 `[hidden] { display: none }` 是最低优先级，被 flex 覆盖 ——
`bar.hidden = true` 属性设对了，元素照样可见。

**修复**：CSS 加 `[hidden] { display: none !important; }`。
影响面：`#pruneBar`、`#btnDataRefetchAll`（批量重抓按钮此前也是一直可见的）、`#toast`。

**测试方法的教训**：
之前断言写的是 `bar.hidden === true`，属性确实变了 → 测试全绿，
但用户看到的却是可见。**测 UI 的显示/隐藏必须看 `getComputedStyle(el).display`
或 `offsetParent`，不能看 `hidden` 属性**。这条以后写 UI 测试要默认遵守。
