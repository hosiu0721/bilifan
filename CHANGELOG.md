# 更新记录

两个版本号分别对应两条产品线：

- **桌面版** `app/package.json` → 决定 `releases/` 目录名
- **插件版** `manifest.json` → 影响扩展商店的升级判断，只能增不能减

## 桌面版 0.6.23 / 插件版 1.5.7 — 2026-11-26

### 全量 P1 清零、N-13~N-27 收口、高价值 P2 清理与核心模块化

**① 审查残留与 P1 全部收口（28/28 P1 清零）**
- **数据准确性与落盘安全（P1-3 / P1-6 / P1-7 / P1-24 / P1-25 / P1-26 / N-20~N-26）**：
  - 关注列表缓存命中校验有限 `ts`、非空重建列表且命中缓存时不提前拉起数据通道；`arc/search` 仅在全部拉取 `count===0` 且无错误/超时时判 `no-upload`；分片缺失不缓存空数组、磁盘恢复后自动恢复；主进程 IPC 注册加单次守卫与异常兜底 `emergencyFlush()`；HTTP 请求体按 UTF-8 字节 4 MiB 限流并返回 `413`。
- **写回链路与并发竞态（P1-8~P1-14 / P1-19~P1-23）**：
  - 写回抽屉改选下拉时实时重算新建数/移动数/特别关注计数与 `canRun`，统一特别关注「一并写回、撤销不自动恢复」文案，失败后复位确认框不卡死；严格校验抓取与写回入参（支持默认分组 `0`）；通道单例与 `launch` 并发去重、补分区同步临界区、`SIGINT` 判空收尾与窗口 `hardReset` 关闭竞态修复。
- **抓取限速、WBI 与桌面端 UI（P1-15~P1-18 / P1-22 / P1-27 / P1-28 / 阶段 35~36）**：
  - `Limiter` 与底层 `fetch` 接入真实 `AbortSignal` 取消，标签/分区熔断内检，全局 `waitGlobalGap` 节流，`crawler.stop()` 立即中止在途任务；WBI 冷启动与 `-352` 并发刷新去重；双端分类解析完全同源；桌面版修复常用模板页、空库同会话 `renderStats()` 动态解锁与 `fetchUp` 跨进程剥离 `signal`。
- **双端一致性与 N-27（P1-5 / P1-10 / P1-12 / P1-13 / N-27）**：
  - 扩展端写回计划接入 `primaryOf` 一对一裁决、风控码统一收口到 `src/retry-policy.js`、撤销接入共享 `runUndo`/`countUndoable`/`pruneUndoLog`；导入与重分类通过 `pruneInvalidAssignments` 保留合法手动归属并清理失效项（含空分类集边界）。

**② 全部 22 项 P2 清零（P2-1~P2-22）**
- 纯函数修复：`normalizeUp` 先过滤无效视频再判 `status`、`videoStatsOf` 兼容字符串数字、`planAll` `mids` 统一转 `Number`、`mergeBundle` 初始化 `updatedAssignments` 且兼容仅含 `total` 的 `followings`；`parseCategories` / `parseManual` 不再静默截断 >16 字名称，激活双端预览标红、toast 提示与写回拦截。
- 仓储与并发：`store.js` 拆出 `store-io.js`，`applyMerge` 按变更增量写分片（未变 UP 零重写）并支持空 `assignments` 覆盖清空；原子写改用 `pid+时间戳+序号` 唯一临时名防冲突；双端会话恢复与结果刷新增加 `upsVersion` / `resultsReqId` 防竞态。
- 安全与健壮性：`readCookie` 保护裸 `%` 不抛 `URIError`；`helper.js` / `inpage.js` 使用 `Object.hasOwn` 拒原型属性并校验 `sender`，`diag` 取样失败显式注明回退原因；`background.js` 收窄通道域至 `www`/`space`；`serveStatic` 改用 `path.relative` 边界防目录穿越；`handleApi` 精确路由并校验显式 HTTP 方法（错法返回 405），`preload.cjs` 校验 `/api/` 前缀、`main.js` 校验主窗口 IPC 来源且启动报错弹窗不暴露堆栈；双端 CSV 防公式注入并释放 Blob URL，toast 管理内层隐藏定时器；扩展端补齐 `[hidden]` 规则、对齐软上限文案并在清缓存时同步清理 `bf_undo`；桌面端转义 `errorCode`。

**③ P0-8 系统托盘后台常驻与全任务优雅退出**
- **图标路径与打包链路**：`app/paths.js` 新增并导出 `ICONS_DIR`；`app/build.mjs` 将根目录 `icons/` 同步打进 `build/icons/` 与 `app.asar`；`tools/probe-package.mjs` 校验 `icons/icon32.png`、`electron/smoke-runner.js` 与运行期 `ICONS_DIR`。
- **运行态快照与全任务优雅退出**：`app/account-lock.js` 补齐 `status()`；`app/server.js` 托管 `tidsState` 与 `accountLock`，扩展 `crawlSnapshot()` / `runtimeSnapshot()` 返回抓取、补分区与写回/撤销状态及 `anyRunning`；`shutdown()` 统一停止抓取与补分区、最多等待 3 秒让在飞批次与写回/撤销落盘，再执行 `store.flush()` 并关闭数据通道。
- **系统托盘与三选一关窗**：`app/electron/main.js` 拆出 `smoke-runner.js` 并接入 `Tray` / `nativeImage` 系统托盘（支持双击/单击唤醒主窗口、右键显示主窗口或退出，图标异常自动降级防幽灵进程）；关窗提供「最小化到托盘（后台继续）/ 彻底退出 / 取消」三选一并按当前后台任务动态展示进度；`second-instance` 与 `activate` 通过 `showMainWindow()` 恢复隐藏窗口；`quitForReal()` 退出前先禁用并隐藏主窗、完成优雅收尾并销毁托盘；同步修复 `mainWin` 晚于 `loadFile` 赋值导致首条 `/api/status` 被 `assertMainSender` 误拒的启动竞态。

**④ 工程瘦身与模块化重构**
- 清理 1,549 个历史临时脚本与测试快照（~26 MB），统一业务规则单一出处（`parseOrigTag`、`TAG_LIMIT_BY_MODE`、`RISK_CODES`、`MAX_GROUPS`/`MAX_NAME_LEN`）。
- 拆分 4 个超 20 KB 核心文件为职责清晰的 ≤ 18 KB 模块：`app/server.js`（4 个）、`app/store.js`（2 个）、`app/ui/app.js`（6 个）、`ui/workbench.js`（6 个）；安装 `.git/hooks/pre-commit`（`tools/check-file-size.mjs`）文件体积护栏并新建精简 `AGENTS.md`。

**验证**：全量 18 个脚本 **1,292 通过 / 0 失败**；桌面版 `0.6.23` 真打包探针（16 项必需文件含 `icons/icon32.png` + `app.asar` 模块图 + 服务初始化）与实机 `--smoke` 启动自检通过。

## 桌面版 0.6.22 — 2026-11-23（插件版无变化）

### A 批四条：缓存、合并、孤儿分片、备份排序

**① P1-3 关注列表缓存永不命中**

v4 把 `followings.list` 剥掉了、只留 `total`，但缓存判断还在读 `cached.list?.length`
→ 永远 false → 每次都重拉 31 页关注（约 13s，还多一次被风控的机会）。

改成 `cached.total > 0`，`list` 用 `followingsForExport()` 从 ups 重建。

**② P1-4 `origTag: 0` 被 `||` 当空值吞掉**

0 是「默认分组」，`cur.origTag || inc.origTag` 会让导入合并时的对方值覆盖它，
手动归属就丢了。改成 `??`（只有 `null/undefined` 才取对方）。

**③ 损坏重开后视频分片变孤儿**

`_corrupt` 只改名 `db.json`，`videos/` 原样留着。重开后 `ups` 是空的，但
`getVideos(mid)` 仍能读到旧分片 —— 重抓同一个 UP 会拿旧视频做分类。
现在 `videos/` 一起改名成 `videos.broken-<ts>/`。

**④ 备份清理按整串排序**

`.sort()` 让 `pre-v10-*` 排在 `pre-v9-*` 前面 → 升到 v10 时删掉的恰好是**最新**的备份。
改成解析 `pre-v(\d+)-(\d+)` 按「版本降序 + 时间降序」比数字。

**测试**：`test-server` 84 → **87**，`test-portable` 65 → **66**，
`test-store-videos` 92 → **97**。

鉴别力（都实测过）：

| 撤销修复 | 变红项 |
|---|---|
| `total > 0` 改回 `list?.length` | 「P1-3 命中缓存」 |
| `??` 改回 `\|\|` | 「origTag 0 不被对方覆盖」：期望 0，实际 5 |

0.6.22 打包探针通过（真的 listen），GUI 实跑 exit 0。

## 桌面版 0.6.21 — 2026-11-22（插件版无变化）

### P1-1 / P1-2 六条残留

**① 损坏流程里 `renameSync` 失败仍被吞**

原来 `catch {}` 之后照样 `this.data = EMPTY()`，日志还说「已备份到…」。实测：坏 JSON +
rename EPERM 时 `db.json` 被空库覆盖、目录里没有任何 `.broken` 备份。

现在备份失败就 `throw`（宁可起不来，也别覆盖），错误信息带路径让人手动处理。

**② `existsSync` 预检把「不可访问」当「不存在」**

`existsSync` 对 `EACCES/EPERM` 也返回 false → 直接当新库返回，随后空库被 `touch()` 写回。
改成**先读**，只有 `ENOENT` 才算新库。

**③ 合法 JSON 但不是对象（`null`）会让应用起不来**

`JSON.parse('null')` 能过，接着 `parsed.schemaVersion` 抛 `TypeError` 逃出 `load()` →
桌面版「启动失败」。现在 `null` / 数组 / 数字都并入损坏判定（`_corrupt`）。

**④ 没有重试窗口**

`EBUSY` 往往只在杀软扫描的一瞬间成立。`load()` 是同步方法、等不了 200ms，
改成**立刻重试一次**再抛（覆盖瞬时占用这个主要场景）。

**⑤ 迁移失败的会话里上层完全无感**

`migrateError` 只进 console。旧格式数据下 `getVideos()` 读不到分片、
`videoCount` 又是 `undefined`，UI 把所有 UP 显示成「0 个视频」——用户会以为是没抓到，
然后照常点写回，拿到的是基于空视频的计划。

- `/api/status` 增加 `migrateError`
- UI 在数据通道卡片里挂一条红色提示：「数据迁移失败：…。视频列表暂不可用，请勿写回。」

**⑥ 备份无上限、时间戳是 UTC**

改成只保留最近 3 份（`pruneBackups`），文件名用**本地时间**（UTC 会比本地早 8 小时）。

**测试**：`test-store-videos` 87 → **92 项**（null 当损坏、备份最多 3 份且是本地时间戳）。
全量 15 个 + validate 38 全绿；0.6.21 打包探针通过，GUI 实跑 exit 0。

## 桌面版 0.6.20 — 2026-11-22（插件版无变化）

### N-19：护栏状态机在正则字面量后误判成「字符串」

`stripComments` 遇到正则里的引号（`/['"]/g`）就进入字符串状态，之后整个文件都被
当成字符串 → 注释没剥、后续注释里提到 `../src/` 直接误报。

修法：单/双引号字符串**不能跨行**，走到 `\n` 还没闭合就复位（模板字符串可以跨行，不复位）。

验证：`const re = /['"]/g;` + 下一行注释提到 `'../src/x.js'` —— 修复前误报，修复后 38/0。

### N-15 剩余 A/B：探针只证明模块图能加载，不证明初始化

**A：入口文件纳入检查**。`electron/main.js` / `preload.cjs` / `ui/*` 依赖 Electron
运行时，import 会直接崩，现在改成检查它们**确实在 asar 里**（打包漏文件同样是启动即死）。

> 第一次写漏了 `ui/workbench.js` —— 那是**插件版**的文件，桌面版只有
> `app.html` / `app.js` / `workbench.css`。探针自己抓到了这个错误。

**B：真的起一次服务**。原来设 `BF_NO_LISTEN=1`，`ready` 立即 resolve，等于没验证
store / crawler 初始化。现在设 `BF_PORT=0`（系统分配），`ready` resolve 出**真实端口**
才算通过，跑完 `shutdown()`。

### N-15 剩余 C：大小写漏检

Windows 文件系统大小写不敏感，`'../SRC/x.js'` 和 `x.JS` 一样能解析。
正则加 `i` 标志，扩展名判断加 `toLowerCase()`。

### N-18：探针启动方式的三处硬伤

- **① npm 脚本不清 `ELECTRON_RUN_AS_NODE`**：本机全局设了它，`npm run probe:channel`
  会被当成 node 跑、报 `bad option`。新增 `tools/probe-channel-run.mjs` 包装，
  自己清环境变量。实测：`ELECTRON_RUN_AS_NODE=1` 下 `npm run probe:channel` 正常
- **② `test-channel` 用 `shell: true` + `.cmd`**：仓库路径含空格必红。改走包装脚本，
  spawn `node` + `dist/electron.exe` 绝对路径，不需要 shell
- **③ `package-lock.json` 版本还停在 `0.1.0`**：同步到 `0.6.20`

### N-14 残留 ②③：另两条会产生「坏包被选中」的路径

- **② packager 自己抛异常**（`build.mjs` 的 catch）也走 `discardDist`，
  不再留半成品目录
- **③ `启动.bat` 除了跳过 `.FAILED`，还要求目录里真的有
  `BiliFollowing-win32-x64\BiliFollowing.exe`** —— 打包中途崩掉的空壳目录同样跳过

验证：建一个空的 `releases/zzz-empty`（最新、无 exe），启动脚本选出的是
`0.6.20-202611211644`。

**测试**：全量 14 个 + validate 38 全绿；0.6.20 打包探针通过（真的 listen），
GUI 实跑 exit 0。

## 桌面版 0.6.19 — 2026-11-21（插件版无变化）

### N-15 修复：护栏与探针的覆盖边界

**护栏漏掉的写法**

| 原来 | 现在 |
|---|---|
| 只扫 `.js` | 也扫 `.mjs` / `.cjs` |
| 只认 `'../src/'` | 也认反斜杠，含转义后的双反斜杠 `'..\\src\\x.js'` |
| 注释剥离只认整行 `//` | 改成小状态机：块注释 / 整行 / **行尾**都剥，字符串内容保留 |

四种写法各塞一次验证，全部命中；两类不该报的不误报：

```
zz.cjs   require('..\\src\\plan.js');      → 1 处命中
zz.js    import x from '../src/plan.js';   → 1 处命中
zz.mjs   export { x } from '../src/plan.js'→ 1 处命中
zz2.js   const a = 1; // 别写 '../src/x.js' → 0 处命中
zz3.js   join(__dirname, '..', 'src')      → 0 处命中
```

**探针每次留一个空临时目录**

`mkdtempSync(tmpdir()/bf-probe-)` 从来不清，本机已经积了 25 个。
现在 `process.on('exit')` 里同步删掉。实测：跑探针前后计数不变（25 → 25），
历史残留已清理。

**没做的**：动态拼接的 import（`import('../' + 'src/x.js')`）静态分析不可靠，
拦不住也不该拦 —— 真出问题打包探针会兜住。

## 桌面版 0.6.18 — 2026-11-21（插件版无变化）

### N-16 修复：隔离世界没有自动化回归，打包探针也没覆盖 `channel-electron.js`

**问题一：探针不覆盖 `channel-electron.js`**

`server.js` 只在 `createChannel()` 里**动态** import 它，而探针设了 `BF_NO_LISTEN=1`、
`ready` 立即 resolve，永远走不到那条路径 —— 所以它坏了探针也照样绿。

修法：探针第二步单独 `import('app.asar/channel-electron.js')`。

**验证是真覆盖**：把 0.6.17 的 asar 解包、往 `channel-electron.js` 末尾塞一行
`import bad from '../src/__nope__.js'`、重新打包，探针立刻红：

```
PROBE_FAIL ERR_MODULE_NOT_FOUND ... app.asar\channel-electron.js
```

**问题二：隔离世界只有手工探针**

把 `evalInWorld` 改回 `executeJavaScript`，15 个测试全绿。现在 `test-channel.mjs`
会 spawn 一次真实 Electron 跑 `probe-channel.mjs`，只认 `PROBE_OK`（隔离世界有
`__bfCall`、主世界没有、`__bfReady` 挂上）。改回主世界 → 该项变红，已验证。

**顺带修的几处**：

- 探针窗口改用 `ch._newWindow({ show: false })`，生产配置（`sandbox: true` /
  `contextIsolation` / `partition`）才算数。实测这套配置下隔离世界照常工作
- `WORLD_ID` 从 `channel-electron.js` 导出，探针不再复制一份常量
- 注释里的 `--mode=net` 改成实际认的 `--net`
- `app/package.json` 加 `npm run probe:channel`（本机全局设了
  `ELECTRON_RUN_AS_NODE`，直接跑会被当成 node，见 `tools/probe-channel.mjs` 注释）

### N-14 修复：探针失败仍把坏包留在 `releases/`，`启动.bat` 会选中它

`build.mjs` 探针失败只 `process.exit(1)`，产物目录已经产出；`启动.bat` 按
`dir /o-d` 取最新目录，于是**下次双击启动的就是那个坏包**。

修法两层：

1. 探针失败 → 先把产物目录改名成 `<name>.FAILED`，再尝试删除。**先改名再删**
   是因为打包刚结束时文件常被占用（实测 `rmSync` 就失败了），而 `rename` 可靠，
   且 `.FAILED` 后缀能让启动脚本立刻跳过
2. `启动.bat` 的目录选择加一条 `if not "%%~xD"==".FAILED"`，跳过历史遗留的失败包

**实测**（故意把探针改成永远失败）：

```
[build] 探针失败：这个包启动会崩，不要发出去
[build] 坏包已改名为 ...\0.6.18-202611211611.FAILED
```

`releases/` 里最新目录是 `.FAILED`，但启动脚本选出来的是 `0.6.18-202611211557`
（上一个好包）。`~xD` 的行为也单独验过：`0.6.6-202611131745` → `.6-202611131745`，
`zzz-test.FAILED` → `.FAILED`，不会误判。

**测试**：`test-channel` 11 → **12 项**。全量 14 个 + validate 38 全绿；
正常打包路径复验通过（0.6.18-202611211613），GUI 实跑 exit 0。

## 桌面版 0.6.17 — 2026-11-21（插件版无变化）

## 桌面版 0.6.17 — 2026-11-21（插件版无变化）

### P1-1 修复：读文件失败被当成「数据损坏」，会把好文件搬走再写回空库

`load()` 原来一个 `try` 包住了 `readFileSync` + `JSON.parse` + 整个迁移链。于是
`EACCES / EBUSY / EIO`（Windows 上文件被占用、杀软正在扫描）也被当损坏处理：
把 `db.json` 改名成 `.broken-*`、内存换成空库，之后任意 `touch()` 就把空库写回磁盘。

**修法**：

- 读文件单独捕获，I/O 错误直接抛 → 上层弹「读取数据文件失败（EBUSY）：…文件未被改动」
- 只有 **`SyntaxError`**（JSON 解析失败）才走损坏流程

### P1-2 修复：迁移失败后内存是「半迁移态」

链式迁移中途失败时，前几步已经在 `this.data` 上生效（比如 v1→v2 已把 `assignments`
从 string 改成数组），但版本号只改回旧值、不落盘 —— 运行中只要 `touch()` 一次，就会把
「新格式数据 + 旧版本号」写回磁盘。

**修法**：

- 迁移在 `structuredClone` 副本上跑，**全部成功才整体替换** `this.data`
- 失败时丢弃副本，内存里仍是原件
- 失败时把 `schemaVersion` **显式回填成 `from`** —— 老文件只有 `version` 字段，展开后
  版本号拿的是 `EMPTY()` 的当前值，不回填就会以「v1 数据 + v4 版本号」落盘，
  下次启动直接跳过迁移（这个坑是写测试时发现的）
- 备份名从固定的 `.pre-v4.bak` 改成 `.pre-v4-<时间戳>.bak`，中间态不会覆盖上一次的备份

### N-17 清理：删掉从不执行的重试分支

`attempt()` 的重试循环、`onRetry`、`retryDelayMs` 在三处调用全传 `retry: 0` 之后已是死代码。
改成 `const callOnce = (fn) => fn()`，让「写命令不重放」成为**结构保证**，而不是靠调用方
记得传 0。同时删掉 `runWriteback` / `runUndo` 里未使用的 `retry` / `retryDelayMs` 解构。

**测试**：`test-store-videos` 80 → **87 项**（P1-1 两项、P1-2 五项含备份名），
`test-writeback-flow` 83 项（N-17 无行为变化）。

鉴别力（都实测过）：

| 削弱 | 变红项 |
|---|---|
| 去掉 `structuredClone` 副本 | 「前一步迁移没有污染内存」（`["游戏"]` vs `"游戏"`） |
| 把 I/O 错误重新当损坏 | 「读失败会抛出」+「原路径还在」 |
| 移人处改回 `retry` | 「失败即中断」+「只发一次」+「不等待」 |

0.6.17 打包探针通过，GUI 实跑 exit 0（账号「轻暇泣露」，1522 个 UP）。

## 桌面版 0.6.16 — 2026-11-21（插件版无变化）

### 共享层写命令不再重放

`runWriteback` / `runUndo` 的 `attempt` 默认 `retry: 1`，移人阶段失败会**重发同一批
`setGroup`**。通道层已经由 `a41fc7c` 统一走 `canReplay`，但共享层还留着自己那份重试。

`setGroup` 本身幂等（移两次结果一样），问题不在结果，在代价：

- 每个重发都是一次真实的账号写操作，连续失败会直接撞风控
- 失败后重跑整批写回会跳过已移好的 UP，代价比在同一个错误上连撞低

所以建组、写回移人、撤销移人三处都改成 `retry: 0`。`deps.retry` 保留但标注**已废弃**，
不再参与决策（老调用方传了也不会报错）。

**测试**：`test-writeback-flow` 80 → **83 项**。三条旧断言（「重试后仍然成功」「实际调用
两次」「日志里记了重试」）验证的正是要禁止的行为，已按新语义重写为「失败即中断、
只发一次、不等待」。

鉴别力：把移人那处 `retry: 0` 改回 `retry`，**3 项变红**（失败即中断 / 只发一次 /
不等待），恢复后 83/0。

## 桌面版 0.6.15 — 2026-11-21（插件版无变化）

### N-11 修复：隔离世界注入（Electron 通道）

`__bfCall` 和整段命令层原来注入在页面**主世界**。页面脚本可以：

- 直接 `window.__bfCall(...)` 发写命令
- 把 `__bfCall` 换成代理，截获主进程传进去的 nonce，随后伪造任意写命令

改成 `webContents.executeJavaScriptInIsolatedWorld(WORLD_ID, [{ code }])`：命令层和
`__bfCall` 都活在隔离世界，页面脚本**看不到、也替换不了**。`evalInWorld()` 在不支持
该 API 的 Electron 上直接 fail-fast，不静默降级回主世界。

**实机验证**（真实 Electron + `persist:bilifan` 登录态）：

```
PROBE_WORLD=function  MAIN=undefined  READY=true
PROBE_GROUPS [{"tagid":-10,"name":"特别关注","count":22},{"tagid":0,"name":"默认分组","count":422},...]
PROBE_OK
```

- 隔离世界里 `__bfCall` 是 `function`，**主世界是 `undefined`**
- 带登录态读到了真实分组列表 → 证明隔离世界里的 `document.cookie` 与 `fetch` 都正常

**Playwright 通道（`start:node`）仍是主世界**：`page.evaluate` 只能跑主世界，隔离要上
CDP 的 `Runtime.evaluate` + 独立 `executionContextId`，页面导航后 context 失效还得自己
重建。它只在调试/脚本场景使用，已在 `channel.js` 注释里写明这是已知限制。

新增 `tools/probe-channel.mjs`：默认用 `about:blank` 验隔离机制（不依赖网络），
`--net` 才发真实请求。

## 桌面版 0.6.14 — 2026-11-16（插件版无变化）

### 护栏递归化 + 打包后探针（防同类问题第三次复发）

**护栏递归**：`validate.mjs` 原来只扫 `app/*.js` 顶层，且只认 `import ... from '../src/'`。
现在递归扫 `app/` 全目录（含 `electron/`、`ui/`），先剥注释再匹配任何 `'../src/'`
字面量 —— 静态 import、副作用 import、`export ... from`、`createRequire(...)('../src/')`
四种写法都覆盖（各塞一次测试文件，全部命中）。

**打包后探针**：新增 `tools/probe-package.mjs`，用打包 exe 的 Node 模式
`import('app.asar/server.js')` 并等 `ready` resolve。不开窗口、不依赖环境变量、60 秒超时。
已接进 `build.mjs` —— 探针失败则打包直接失败，不会产出「看起来成功」的坏包。

**鉴别力用真实产物验证**：

| 包 | 探针结果 |
|---|---|
| 0.6.12（坏） | exit 1，`ERR_MODULE_NOT_FOUND ... resources\src\retry-policy.js` |
| 0.6.13（好） | exit 0，`PROBE_OK` |
| 0.6.14 | 打包时自动跑 → `✅ 打包产物模块图完整` |

**为什么不拿 `--smoke` 当探针**：它要开窗口、要 `env -u ELECTRON_RUN_AS_NODE`，
而且「日志里有 SMOKE_RESULT」可能读到上一次运行的残留 —— N-13 排查时正是被这个坑过。
探针必须看的是**进程退出码**，不是日志内容。

## 桌面版 0.6.13 — 2026-11-16（插件版无变化）

### N-13 修复：0.6.12 双击后直接弹「启动失败」，完全无法使用

`channel.js` / `channel-electron.js` 为了复用 `canReplay`，写了静态
`import { canReplay } from '../src/retry-policy.js'`。

打包后 app 的文件被摊平到 `app.asar/` 根下，`..` 解析成 `resources/src/` ——
那里只有 `app.asar` 一个文件。而 `server.js` 顶层
`import { createChannel } from './channel.js'`，于是 `boot()` 直接抛
`ERR_MODULE_NOT_FOUND`，走 `dialog.showErrorBox('启动失败')`，进程退出。

**官方 `启动.bat` 默认启动的就是它。**

修法：

- `inject-contract.js` 新增 `loadRetryPolicy(srcDir)`，用
  `pathToFileURL(join(SRC_DIR, 'retry-policy.js'))` 动态加载（与 `server.js`
  的 `loadSrc` 同一套路），两条通道都在 `call()` 开头 await 一次
- `validate.mjs` 加护栏：`app/*.js` 出现静态 `from '../src/'` 直接判红

**实机验证**（同机、同参数、同数据目录，均 `env -u ELECTRON_RUN_AS_NODE`）：

| 版本 | 结果 |
|---|---|
| 0.6.12 | `ERR_MODULE_NOT_FOUND ... resources\src\retry-policy.js`，日志 `启动失败`，弹窗退出 |
| 0.6.13 | `exit=0`，`SMOKE_RESULT`，账号「轻暇泣露」，1522 个 UP |

**踩坑记录**：本机全局设了 `ELECTRON_RUN_AS_NODE=1`，直接跑打包 exe 会以 Node 模式
启动、报 `bad option: --smoke` 并立刻退出（exit 9），**日志一行不写**。
一开始被这个假象误导，以为 0.6.12 能正常启动。

## 桌面版 0.6.12 — 2026-11-16（插件版无变化）

### N-12 修复：通道层写命令可被重放

`channel.js` / `channel-electron.js` 的 `call()` 各自维护一份「不重试白名单」
`[-101,-111,-400,-404]`，没有复用 `retry-policy.js` 的 `canReplay`。于是：

- 页面代理返回 `-401` → 不在白名单 → `hardReset()` 重建页面 → **重发同一写命令**
- 写命令超时（`-993`）也会重放 —— 而超时恰恰是「可能已执行成功、只是响应丢了」

报告用真实 `Channel` 做过行为级复现：`addUsers` 一共发了 2 次。

**修法**：两条通道统一 `if (!canReplay(cmd, e.code)) throw e`。
写命令任何错误码都不重放；风控 / 未登录 / 频率限制对读命令也不重试。

**错误码口径**：`NONCE_MISMATCH` 常量此前零引用，`inpage.js` 里硬编码 `-401`。
补上注释说明为什么**不能**用 `-400`（那会被当参数错误、页面永不重建），
并加测试断言两处数值一致。

**测试**：新增 `tools/test-channel.mjs` **11 项**（假 page 驱动真实 `Channel.call`：
写命令遇 `-401` / 超时只调一次、读命令超时重试、风控/未登录/参数/频率不重试、
nonce 作为第三个参数传入）。把判据改回旧白名单后 **2 项变红**，已验证。

## 桌面版 0.6.11 — 2026-11-14（插件版无变化）

### N-10 修复：nonce 只改了 Electron 通道，`start:node` 全部命令 -400

`app/channel.js`（Playwright 通道）与 `channel-electron.js` 共用同一份 `inpage.js`，
但只有后者同步了新契约：

- 注入时不做 `replaceAll('__BF_NONCE__', ...)` → 凭据就是源码里的公开字面量
- 调用时 `window.__bfCall(c, a)` 不传第三个参数 → 每次 `-400`
- `-400` 恰好在「不重试」白名单里 → 不重建、直接抛错

官方 `npm run start:node` 走的正是这条通道，抓取 / 写回 / 诊断全废。

**修法**：把契约抽成 `app/inject-contract.js`，两条通道共用
（`buildBundle` / `prepareBundle` / `callCode` / `isBiliHost`）。
`prepareBundle` 在占位符不存在时 **fail-fast**，不会带着公开常量注进去。
nonce 失败改用 **-401**（不在 `-400` 的「不重试」白名单里，会触发重建自愈）。
Playwright 通道同步补上 URL 白名单。

### N-11 部分修复：注入包不再暴露构造器

`stripEsm(bili-api.js)` 后 `class BiliApi` 是**全局词法绑定**，页面里的另一个
`<script>` 直接 `new BiliApi({getCookie})` 就能调 `createGroup` / `setUsersGroup`，
完全绕过 `__bfCall` 和 nonce —— 这是原威胁里最实在的一条。

**修法**：`buildBundle()` 把三段代码整段包进 IIFE，构造器变成函数作用域内的绑定。
测试用 `vm.runInContext('typeof BiliApi', sandbox)` 验证（不能测 `sandbox.BiliApi`：
class 不挂 globalThis，但同一 realm 的脚本看得见）。去掉 IIFE 后该项立刻从
`"undefined"` 变成 `"function"`。

**仍未做（P0-11 不标关闭）**：隔离世界注入。`window.__bfCall` 可被页面脚本替换为
代理，主进程调用时把 nonce 明文传进去 → 凭据可被截获。真要堵死需要
`executeJavaScriptInIsolatedWorld` 或 preload + IPC 重写调用协议，且必须实机验证
（不能在这个环境跑登录态通道）。URL 白名单已收紧到 **https + bilibili.com 域**。

**测试**：`test-inpage.mjs` 10 → **23 项**（跑真实 `buildBundle()` 产物：构造器不可见、
-401 语义、占位符 fail-fast、URL 七种边界、popup 转义）。去掉 IIFE 后 3 项变红。

## 桌面版 0.6.10 / 插件版 1.5.6 — 2026-11-14

### P0-11 修复：通道页被导航后会把命令层注入到错误站点

**问题**：`ensurePage()` 只检查 `!!window.__bfReady`，不看当前 URL。隐藏窗口如果被
页面脚本导航走（`window.open` / `location` 跳转），`__bfReady` 自然不存在，
于是 `inject()` 把整段命令层（含 `createGroup` / `setGroup`）注入到那个 origin ——
而窗口还带着 `persist:bilifan` 的 B 站登录态。

**两道加固**：

1. **URL 白名单**：`ensurePage()` 先看 `webContents.getURL()`，不是 `bilibili.com`
   或其子域就 `loadURL(HOME)` 重置，再注入
2. **一次性 nonce**：注入时生成 `randomUUID()` 替换 `__BF_NONCE__`，
   `__bfCall(cmd, args, nonce)` 校验不通过直接返回 `-400`。
   主世界脚本能拿到 `__bfCall` 的引用，但读不到闭包里的常量，没法伪造写命令

**没做**：换成隔离世界注入。`__bfCall` 目前靠主世界全局变量给主进程调用，
改隔离世界要把整条调用协议重写（主进程改为直接在隔离世界求值），
而 nonce 已经挡住「页面里的第三方脚本借登录态发写请求」这个主要威胁。

### P0-12 修复：popup 账号昵称未转义

`账号：<b>${uname}</b>` 直接进 `innerHTML`，而 B 站昵称允许 `< > " ' &`。
加上 `esc()` 按属性转义。**插件版需要重新加载扩展**（版本 1.5.6）。

**测试**：新增 `tools/test-inpage.mjs` 10 项（用 vm 模拟页面环境，验证错误/缺失/
正确 nonce 三条路径、占位符未替换时仍拒绝、popup 的 esc 存在且 uname 被包住）。
去掉 nonce 校验后 3 项变红，已验证。

## 桌面版 0.6.9 — 2026-11-14（插件版无变化）

### P0-10 阶段 17：修掉开启令牌后的两个真缺陷 + 方法白名单

**⑦ 开启令牌后直连 `/app.html` 整页 401（功能缺陷）**

`serveStatic` 只在 `path === '/' || '/index.html'` 时传 `injectToken`，而 `app.html`
本身是静态目录里的公开文件。直接访问 `/app.html` 时页面 meta 留着
`__BF_TOKEN__` 占位符，前端按设计忽略它、不带 header → 每个接口 401，
页面表现成「加载失败」且没有明确提示。

修法：静态兜底也传 `API_TOKEN`（`serveStatic` 内部已按文件名判断是否要注入）。

**⑧ 令牌值未做 HTML 属性转义**

`BF_TOKEN='a"b'` 会拼出 `content="a"b"`，浏览器只取到 `a`，前端带错令牌。
现在按属性转义 `& " < >`，浏览器解析回来仍是原值。

**④ 写接口方法白名单**（原建议第四条，此前一直没做）

新增 `WRITE_PATHS` 集合，15 个有副作用的接口（建组/移人/导入/抓取/分类写入等）
显式声明只接受 POST，其他方法 405。它们本来只注册了 POST 路由、GET 会 404，
这层是防止以后有人为了调试顺手加个 GET 版本，让 `<img src>` 就能触发。

顺带清掉 `GET /api/groups` 里连写两次的 `ensureChannel()`。

**测试**：`test-server` 76 → **84 项**（直连 /app.html 注入、GET 写接口 405、
令牌含引号时属性不残缺且转义后仍可用）。回退 /app.html 注入后 3 项变红，已验证。

**仍未做（报告已记录，非本次范围）**：令牌默认不启用（`start:node` 不带 `BF_TOKEN`）、
本机进程仍可 `GET /` 抠出令牌、`Sec-Fetch-Site: none` 与缺头仍放行 GET 副作用、
`Host` 无端口 / IPv6 一律 403。

## 桌面版 0.6.8 — 2026-11-14（插件版无变化）

### P0-10 残留补齐：令牌、Origin 严格化、跨站 GET

上一版只堵了「网页能调写接口」这一半，复核时记了三条残留，本次全部落地。

**① 令牌（原建议未实现的那半）**

设置 `BF_TOKEN` 后，所有 `/api/*` 必须带 `X-BF-Token` 或 `?token=`，否则 **401**。
入口页把令牌注入 `<meta name="bf-token">`，同源前端自动带上。

诚实说明：本机进程仍可 GET 首页把令牌抠出来 —— 它挡的是「盲扫端口的脚本」，
不是真正的鉴权。要挡本机进程得上命名管道或系统级凭据，那是另一个工程量级。

**② Origin 只比 hostname 太宽**

`http://localhost:3000`（本机别的端口的网页）、`http://evil.com@localhost`（userinfo 伪装）
都会被放行。现在端口、协议、username/password 全部纳入校验。

**③ 跨站 GET 能触发副作用**

`<img>` / `<form method=GET>` 不带 `Origin`，但带 `Sec-Fetch-Site`。原来
`GET /api/groups` 会被跨站静默拉起通道页、`GET /api/results` 会全量加载并分类。
现在 `Sec-Fetch-Site` 不是 `same-origin` / `none` 的一律 403；缺这个头（curl、老客户端）仍放行。

**测试**：`test-server` 65 → **76 项**（本机其它端口 Origin、userinfo 伪装、
跨站 Sec-Fetch-Site、令牌缺失/错误/正确/query 传递、入口页注入）。
禁用令牌校验后 2 项变红，已验证。

## 桌面版 0.6.7 — 2026-11-14（插件版无变化）

### P0-10 修复：HTTP 模式零鉴权，任意网页可调用写回接口

`readBody` 直接 `JSON.parse`，不看 `Content-Type`、`Origin`、`Host`。恶意网页用
`<form>` 或 `text/plain` 的「简单请求」就能把 JSON 送到 `127.0.0.1:7799`，
DNS rebinding 还能绕过同源策略 —— 以用户已登录的 B 站身份建组、批量移动关注。

**两道校验**（挡「网页」，不含本机进程）：

- `Host` 必须是 `127.0.0.1` / `localhost`（挡 DNS rebinding）
- 带 `Origin` 的请求也必须来自本机（挡跨站 fetch）
- POST 必须 `application/json`（挡 form / text/plain 简单请求），否则 415

**范围**：Electron 主线设了 `BF_NO_LISTEN=1` 且走 IPC，**打包桌面版完全不受影响**；
受影响的只有 `npm run start:node` 和调试用的浏览器直连模式。

**刻意没做 token**：token 会让浏览器直连调试失效，而它挡的是「本机其他进程」——
已经超出「网页攻击」的威胁模型。取舍写进代码注释了。

**测试踩坑**：`fetch` 的 `Host` 是 forbidden header，设置会被忽略，第一版断言
实际测的是「正常请求」。改用 `http.request` 才能真发出去。

## 桌面版 0.6.6 — 2026-11-14（插件版无变化）

### P0-9 修复：端口被占用时 `ready` 永不 resolve，窗口建不出来

`server.listen()` 没有 `error` 监听。7799 被占用时 `EADDRINUSE` 变成未捕获异常，
同时 `ready` 这个 Promise 永远不 resolve —— `main.js` 里 `await mod.ready` 就永久挂起，
用户看到的是「双击 exe 没反应」。

（Electron 主线设了 `BF_NO_LISTEN=1`，不受影响；这条主要打 `npm run start:node`。）

- `ready` 改成可 reject；`server.on('error')` 里区分 `EADDRINUSE` 给出可读提示
  「端口 7799 已被占用（可能已经有一个实例在跑），用 BF_PORT 换一个端口」
- 监听成功后仍保留 error 监听，运行期错误只记日志、不再无声崩
- `main.js` 的 `await mod.ready` 叠了 15 秒超时兜底

**测试踩坑**：第一版断言 `/EADDRINUSE/` 是假通过 —— 去掉 error 监听直接崩溃时，
堆栈里也有这个词。改成断言自己的文案「端口 N 已被占用」，回退后才会红。

## 桌面版 0.6.5 — 2026-11-14（插件版无变化）

### P0-8 修复：关窗即杀进程，和 UI 文案「关掉页面也不会中断」相反

**问题**：`win.on('closed')` 里直接 `app.quit()`，`window-all-closed` 也 quit；
`before-quit` 的 handler 是 `async`，Electron 根本不等待它 —— 只有 `shutdown()`
里那句同步 `store.flush()` 能执行。抓取中关窗，正在抓的 UP 和 800ms 防抖窗口里的
进度一起丢。

**改法**（不引入托盘：图标没打进打包清单，托盘行为在当前环境也无法验证）：

1. `win.on('close')` 拦截 → 弹确认框。抓取进行中明确写「退出会中断本次抓取：
   已经抓到的会保存，正在抓的那一个留到下次补抓」
2. `quitForReal()`：`shutdown()`（停抓取 → 落盘 → 关通道）完成后 `app.exit(0)`
3. `before-quit` 改成 `e.preventDefault()` + 异步收尾 —— 否则 async handler 白写
4. `shutdown()` 增加 `crawler.stop()` + 最多等 3 秒（协作式停止，不能无限等）
5. 文案改成「退出前会先保存进度，抓取中退出会提示」，与行为一致

**没做**：托盘常驻。需求上「关掉页面也不中断」要靠托盘，但 `icons/` 不在打包清单里，
托盘也无法在当前环境验证。当前方案是「诚实」而不是「假装支持」：明确告诉用户会中断，
并保证已抓到的数据不丢。

## 桌面版 0.6.3 / 插件版 1.5.4 — 2026-11-13

### P0-6 修复：写命令被重放，可能在 B 站上重复建组

**问题**：`callHelper` 的「不重试」白名单只有 5 个错误码，其余全部「重建通道页 → 重发同一命令」。
写命令（`createGroup` / `setGroup`）因此会在**超时**或**风控**时被重放 ——
而这两种情况里，请求很可能已经在 B 站执行成功、只是响应丢了。
B 站允许同名分组，重放就会多出一个孤儿空组；叠加 `attempt(retry=1)` 最多建 3 次。

**三重保护**：

1. **不重放**：新增 `src/retry-policy.js`，写命令任何错误码都不重放；
   风控/未登录/频率限制对读命令也不重试（重建页面只会加压）
2. **幂等**：`createGroup` 建组前先按名字查现有分组，有就复用。
   上一轮建成功但响应丢了的情况，重跑写回会直接复用而不是再建一个
3. **不重试**：`runWriteback` 的建组阶段改成 `retry: 0`，失败就中断。
   失败后重跑写回的代价（复用已有组）比重复建组低得多

`src/background.js` 因此改成 ES module（`manifest.json` 加 `"type": "module"`）——
它原本是纯脚本，没有 `importScripts` 或 `self` 依赖，改动安全。

**插件版需要重新加载扩展**（`chrome://extensions` → 刷新），manifest 的加载方式变了。

回归：`test-api` 55 项（+13：canReplay 判据、createGroup 幂等）、
`test-writeback-flow` 80 项（+4：建组只调一次、中断阶段标记）。

## 桌面版 0.6.2 — 2026-11-13（插件版无变化）

### 代码审查修复批次

按 `docs/代码审查报告-2026-11-12.md` 从上到下逐条修复。每条都是「先写复现测试确认变红 → 修 → 变绿 → 回退验证测试确实能抓到」。

| 条目 | 问题 |
|---|---|
| P0-3 | `flush()` 分片写失败被吞但仍写主库、`_dirty` 提前清空 |
| N-1 | 导入有视频的包清不掉本地「确认无投稿」，UP 被永久跳过 |
| P0-4 | 写回时同一个 UP 被移进多个分组（裁决后空组也不再建空分组） |
| P0-5 | 桌面版「可撤销」是假的 —— 补 `runUndo()` + 路由 + 抽屉按钮 |
| N-3~N-5 | 撤销中断后重发已完成批次、`undoCount` 口径不一致、按钮计数不同步 |
| N-6/N-7 | 重复与非法撤销条目永不裁剪（跨次移错组 / 撤销死循环） |
| N-8 | 撤销期间的新写回记录被旧数组整份覆盖 |
| N-9 | 撤销与写回的 `setGroup` 交错改账号 —— 新增全局互斥 `accountLock` |

`account-lock.js` 是新模块，已加进 `build.mjs` 的两处打包清单（白名单是硬编码的，漏了会导致打包后 import 失败）。

回归：`test-app` 109 项、`test-writeback-flow` 76 项、`test-plan` 54 项，全套 700+ 项全绿。

## 桌面版 0.6.1 — 2026-11-12（插件版无变化）

### 紧急修复：一次全量补抓把 13250 个视频清空了

**事故**：0.6.0 之后跑了一次全量抓取，1522 个 UP 的视频全部变成 0，1459 个分片被写成 `[]`。

**根因**（v4 视频外置引入的回归，我的责任）：

`store.listUps()` 在 v4 之后只返回摘要，**不再带 `videos`**。但 `crawler.js` 的补抓分支
仍然把 `item.up` 直接传给 `fillUp()`，fill 里 `up.videos` 是 `undefined`，
拼出来就是空数组，返回后 `saveUpVideos()` 用空数组覆盖了分片。

摘要里 `taggedCount < tagLimit` 的 UP 全走 fill —— 实测 1459 个有视频的 UP 全部命中，
于是一次抓取就把所有视频清空了。

**三重保护**（任一层都能挡住）：

1. `crawler.js`：fill 前用 `store.getVideos(mid)` 把视频本体取出来一起传给 fill
2. `fetch-up.js`：`fill()` 开头自检 —— 摘要说有视频、传入的却是空数组，直接抛错，
   绝不用空结果写回
3. `store.saveUpVideos()`：原来有视频、这次拿到空，除非明确 `emptyKind === 'no-upload'`，
   否则拒绝覆盖并打日志

**回归测试**：`test-app` 加 8 项，覆盖「空数组不覆盖」「no-upload 允许清零」
「补抓后视频没丢且标签确实补上」。已验证把修复回退后测试会变红。

### 数据恢复说明

这次视频数据没有本地副本可恢复（迁移备份已在 0.5.1 时按用户要求删除），
只能重新抓取。**分类标准与 1093 条手动归属完好**，重抓后不用重做。

## 桌面版 0.6.0 — 2026-11-08（插件版无变化）

### 修复：13250 个视频 0 个有分区

**根因**：`arc/search` 的 `vlist` 里根本没有 `tname` 字段，代码却一直在读 `v.tname`，
所以分区永远是空字符串。分类因此只剩「标签 + 标题」两把尺子，而 46% 的视频连标签都没有。

真正的分区数据在同一个响应的 `data.list.tlist` 里：

```
"tlist": { "4": { "tid": 4, "count": 147, "name": "游戏" } }
```

一级分区中文名 + 投稿数。一次列表请求就能拿到该 UP 的全量分区画像，
不需要逐个视频调 `web-interface/view`（那样要 4377 次请求，这个只要 1459 次）。

### 新增

- `spaceVideosInfo()` 返回 `tids`：按投稿数降序、过滤空值、最多 12 个
- 主库存 `up.tids` / `up.tidsAt`，抓取时顺带写入 —— **零额外请求**
- `saveUpTids()` / `upsMissingTids()`：补分区专用读写
- 接口：`POST /api/tids/fill`（后台任务）、`POST /api/tids/stop`、`GET /api/tids/status`
- 数据检查页新增「补分区（N 个）」按钮：只补没有的、可中断续跑、
  遇风控码（-352/-412/-799）或连续 5 次失败自动停

### 分类接入

主导分区（占比 ≥ 40%）对得上某个分类时，给它 **+0.12 置信度加成**。

刻意不做「分区决定分类」：B 站一级区（知识/生活/游戏）粒度太粗，拿它定分类等于把号
按官方分区硬塞，会盖掉更细的标签信号。实测这个加成只能推动边缘案例过阈值。

## 桌面版 0.5.2 — 2026-11-08（插件版无变化）

### 新增

- **应用内重启**：顶部栏多了一个「重启」按钮。以前只能关窗口再双击 exe，
  手快了容易连开两个实例。
  - 重启前先落盘再退：`store` 是 800ms 防抖写的，直接退出会丢掉最近几秒
    （刚抓完的几个 UP 可能还没写进去），所以先走 `server.js` 的 `shutdown()`
  - **抓取中点击会把后果说明白**：已经抓完的都保存、正在抓的那一个留到下次补抓、
    重启后不会自动接着跑
  - 收尾给了 3 秒上限：关通道窗口万一卡住，也不能让重启按钮变成死按钮

## 桌面版 0.5.1 / 插件版 1.5.3 — 2026-11-08

### 变更（schemaVersion 3 → 4，清理冗余）

P0 之后主库还有两处白占空间的东西：

1. `followings.list`（374 KB）—— 和 `ups` 重复存了同一批 uname/face/sign/ts
2. `version: 1` —— v1 时代的遗留字段，迁移时被 `{...EMPTY(), ...parsed}` 带了进来

- 主库 **1.19 MB → 0.83 MB（-31%）**，整盘写盘 **10.2ms → 6.2ms**
- `setFollowings()` 只落 `{total, pages, ts}`；`applyMerge()` 同样只留摘要
- 新增 `store.followingsForExport()`：导出时从 `ups` 重建 list，
  **`bilifan/1` 对外格式一个字没变**（元素仍是 mid/uname/face/sign/mtime/tag）
- `summarizeBundle()` 的 followings 计数改用 `total` —— 主库没有 list 了，
  再按 `list.length` 算会显示 0
- 迁移到 v4 时自动删掉 list 和 version，原始文件备份到 `db.json.pre-v4.bak`

真实数据验证：1522 UP / 13250 视频 / 9 分类 / 1093 归属全部保留，
导出重建的 list 仍是 1522 条、字段齐全。

## 桌面版 0.5.0 / 插件版 1.5.2 — 2026-11-08

### 变更（P0 视频外置，schemaVersion 2 → 3）

13k 个视频原本全塞在 `db.json` 里，每次 `touch()` 都要整体序列化 5.2MB。现在主库只存
**视频摘要**，视频本体按 `videos/<mid>.json` 一 UP 一分片。

- 主库 **5.18 MB → 1.19 MB**，体积与视频数量无关
- 单次写盘 **约 20ms → 3.2ms**（1500 UP / 13500 视频实测）
- 单个分片损坏只丢一个 UP，不再整库炸掉
- 自动迁移：首次启动把 v2 拆成 v3，原始文件备份到 `db.json.pre-v3.bak`；
  真实数据 13250 个视频一个不丢，抽样内容逐字节一致，耗时约 2 秒
- 分片丢失时该 UP 自动降级为「视频分片丢失 / 待重抓」，不会静默变成 0 个视频
- `bilifan/1` 导入导出格式不变，导出仍带完整 `videos`

**备份方式变了：要拷整个 `data\` 目录，只拷 `db.json` 会丢全部视频。**

**迁移后不要再用旧版本 exe** —— 旧版读不到 `videos`，会把所有 UP 当成没抓到视频。

### 新增

- `src/workplan.js` 导出 `videoStatsOf()`：抓取计划改读摘要字段，不再为几个布尔值
  把 13k 个视频读进内存；老格式（带 `videos`）自动退回现场统计
- `tools/test-store-videos.mjs`：52 项，锁住 P0 的四条验收标准 + 分片丢失降级路径
- `store.js` 导出 `SCHEMA_VERSION`，测试不再硬编码版本号

### 修正

- 迁移失败不再被当成「文件损坏」改名重开（那会丢掉 1522 个 UP），改为保留旧版本号、
  记录 `migrateError`、下次启动重试；迁移前先备份原件
- `app/README.md` 的数据结构说明、备份说明同步更新

## 桌面版 0.4.1 / 插件版 1.5.1 — 2026-11-08

### 修复

- **分组数量上限被写死成 10，误拦了正常写回**。B 站从未公开固定值 —— 公开资料里
  10 / 15 / 16 三种说法都有，且随账号和版本变化。但 `MAX_GROUPS` 被当成 `canRun` 的
  硬条件，`/api/writeback/apply` 还会直接抛错。用户现有 9 个分组、要新建 3 个（共 12），
  明明还能建，却被自己的校验判成「写回会失败」。
  - 常量降级为**软提示线**（16），字段改名 `overSoftLimit`（`overLimit` 废弃，别再用）
  - `canRun` 不再检查分组数；`apply` 不再预检拦截
  - 真超限交给 `x/relation/tag/create` 自己拒绝。`writeback-flow.js` 新增 `stage` 标记，
    在建组处中断时明确提示「建组被拒，可能已到顶」，已完成部分可撤销
  - `validate.mjs` 加两条断言锁住该语义，防止以后又被塞回硬拦截
- 插件版写回说明写着「特别关注（-10）自动跳过」，实际会一起写回（与桌面版一致），文案纠正
- `app/ui/app.html` 里 `**最多 10 个分类**` 的 Markdown 星号直接显示成了星号

## 桌面版 0.4.0 / 插件版 1.5.0 — 2026-11-07

### 新增

- **数据检查步骤**（分类之前）：查看每个 UP 抓到了哪些视频、哪些没抓到，可单个重抓
- **多分类归属**：一个 UP 可同时属于多个分类，卡片上直接增删
- **排序**：置信度 / 最新视频 / 粉丝数 / 名称，支持正序倒序
- **已注销账号**：单开一组或排最后
- **从 B 站现有分组导入分类**：合并或覆盖，并按当前分组直接归属
- **候选标签合并**：把一个候选并入另一个（如「原神」→「游戏」）
- **增量补抓**：换强度只补缺口，不重抓整条

### 修复

- 分类在真实数据下失效：82% 归为未分类（打分口径按全体视频平均被摊薄）
- IPC 不解析查询串，导致 `/api/results?...` 全部失败
- 特别关注不参与抓取，导致 11 个 UP 永远没有数据
- 特别关注在插件版写回时被剔除，与桌面版行为不一致
- 发布时间字段取错（B 站返回 `created` 而非 `pubdate`），13127 个视频全为 0
- 粉丝数拿不到（`card.fans` 不可用），改用 `relation/stat`
- 空间链接落在「图文」子页，看不到视频投稿
- 「待抓」把「抓过但没投稿」也算进去，数字虚高
- 构建时 exe 被占用会静默失败

### 变更

- 数据默认永久保存，不再按 24 小时 TTL 重抓
- 构建输出改为 `releases/<版本>-<时间戳>/`，程序开着也能构建
- 引入 git 与 `schemaVersion`（当前 v2），数据格式变更走迁移链

## 桌面版 0.2.0 / 插件版 1.4.2 — 2026-10（基线）

首个可用版本：关注列表抓取、加权分类、分组写回、导入导出。
