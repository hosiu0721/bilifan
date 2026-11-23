# 项目：bilifan（B站关注整理器）

插件版（根目录 MV3）与桌面版（`app/` Electron）**并行推进**，新功能优先 `app/`。插件走 `chrome.runtime.sendMessage` + IndexedDB；桌面走 `window.bili.api()` IPC + `%APPDATA%\BiliFollowing\data\db.json`。

**两条纪律**：①抓取/分类逻辑只写 `src/` 纯函数共享层（`bili-api`/`fetch-up`/`classify`/`tagpool`/`plan`/`paginate`/`dict`/`portable`/`writeback-flow`/`workplan`），改动两端都验证，动手前先扫 `src/`；②数据格式统一 `src/portable.js`（`schema: bilifan/1`），合并按 `fetchedAt` 新者胜，手动归属默认不覆盖。

## 架构铁律
- 所有 B 站请求必须发在 bilibili 页面上下文（`src/helper.js` 通道 + background 后台标签页），扩展页直接跨站 fetch 会丢 httpOnly SESSDATA；通道页 `autoDiscardable: false`。
- `src/bili-api.js` 零 import、不依赖 `chrome.*`/`node:*`，注入 eval 与 Node 测试共用。
- 会改账号的逻辑必须抽纯函数单独测试，不能写 UI 事件里。
- 超时必须 `AbortController` 真 abort（只 `Promise.race` 是 v1.2 卡死根因）；超时不重试，只对风控码 -352/-412/-799 重试；跨上下文 await 一律带超时。
- IndexedDB 事务监听 `oncomplete`/`onerror`/`onabort` + `onclose`；翻页 mid 去重 + 停滞检测；禁止裸用 `location`/`confirm`。
- **`app/` 禁止静态 `from '../src/'`**：打包后 app 文件摊平到 `app.asar` 根，`..` 解析成 `resources/src/`（不存在）→ 启动即 `ERR_MODULE_NOT_FOUND`。共享模块一律 `pathToFileURL(join(SRC_DIR, f))` 动态导入（`server.js` 的 `loadSrc`、`inject-contract.js` 的 `loadRetryPolicy`）。
- **打包布局只能用打包 exe 验证**：`ELECTRON_RUN_AS_NODE=1 <release>/BiliFollowing.exe probe.mjs` 里 `import('file:///…/app.asar/server.js')`，看模块图能否加载 + `ready` 是否 resolve。开发布局与 `--smoke` 都覆盖不到（`--smoke` 在 `boot()` 成功之后才跑）。

## B 站接口约束
`tags/addUsers` ≤20（本项目 10 人 + 1.5s）；写入即移动；`csrf` 需 Cookie `bili_jct`；`space/wbi/*`、`relation/followings` 必须 WBI 签名；组名 ≤16 字。**分组上限无可信常量**（10/15/16 都出现）：`MAX_GROUPS=16` 只是软提示 `overSoftLimit`，`canRun` 绝不能看分组数，真超限让 `tag/create` 拒。`tags/addUsers` 是移动还是追加仍待实机抓包（报告 Q-1）。

**tagid=-10（特别关注）**：抓取与写回都照常参与（独立属性，可与普通分组并存）。曾在 `planAll` 排除 → 11 个 UP 永远没数据；`buildActions` 的 `excludeSpecial` 默认 false。撤销时 -10 不算可撤销。

## 数据格式 / store
`db.json` 有 `schemaVersion`（当前 **4**），改结构 +1 并在 `app/store.js` 的 `MIGRATIONS` 补一条；版本号必须从 `parsed` 读（`{...EMPTY(), ...parsed}` 会填掉）。**load() 分三类失败（0.6.17 `e3176ec`，0.6.21 `ad5e9f4` 补齐）**：① 读文件 I/O 错误（EBUSY/EACCES/EIO）直接抛，文件不动 —— 现在**先读、不预检**，只有 `ENOENT` 才算新库；② `JSON.parse` 的 `SyntaxError` **与「非对象」**（`null`/数组/数字）都走 `_corrupt()`：改名 `.broken-<ts>` + 空库，**改名失败就 throw**（宁可起不来也不覆盖）；③ 迁移失败 —— 在 `structuredClone` 副本上跑，失败丢副本 + 显式回填 `schemaVersion = from` + `migrateError` 下次重试，备份名 `.pre-v<目标>-<本地 14 位时间戳>.bak`（每次失败一份，`pruneBackups()` 只留 3 份）。**仍存残留**：重试是同一 tick 内「立刻一次」，实测整段 0.99ms，对真实 EBUSY 无效；`pruneBackups` 按整串文件名排序，`pre-v10-*` 会被当最旧先删；损坏重开后 `videos/` 不清理，`getVideos(mid)` 仍能读到旧分片（孤儿）；`migrateError` 只进 `/api/status` + UI 红条，**不阻断**写回，且 `stats()` 的 `count()` 仍回退读旧格式 `u.videos`，概览数字看起来正常。版本号两条线独立：`app/package.json` / `manifest.json`，只增不减。

**视频外置（v3/v4）**：主库只存 `videoCount`/`taggedCount`/`missingTname`/`hasPubdate`/`latestAt`，五个值由 `summarizeVideos()` 在 store 内算；视频在 `data/videos/<mid>.json`。主库绝不存 `videos`（`u.videos?.length` 一律是 bug，读 `videoCount`）。`flush()` **先写分片再写主库**，分片失败不写主库、不清 `_dirty`。分片读不到但 `videoCount>0` → 清零 + `videosMissing` + `status='fail'`。`followings.list` 已从主库移除，导出走 `followingsForExport()`。

## 抓取
三种「没视频」按 `arc/search` 的 **`page.count`** 分：0 → no-upload（不重试）；>0 但 vlist 空 → blocked；请求报错 → fail。**count 缺失（null/undefined）不能当 0**，抛 -996 可重试，否则永久不再抓。判空用 `byBvid.size === 0`（别用 `okPulls === 0`）。`speed` 要同时改 `gapMs`（safe 1200/normal 300/fast 0，`sleep` 注入便于测试）；批量重抓每 800ms，遇风控码或连续 3 次失败立即停。scope 一律用 `plan.reason`（`failUp()` 不写 `fetchedAt`）。vlist 不含 tname，分区靠 `/x/web-interface/view` 补，失败必须上报不能裸吞。

## 分类 / 写回
- 一条标签只归属一个分类（`pickBestCategory`）；具体程度 = 字数×10 + 完全相等 5 + 与分类名相等 20；不做反向包含；自动两级提取（tag → 大类 → 子标签），拆细分时把子标签从父类关键词剔除。
- `categories`（算法标准）与 `assignments`（手动归属，优先级最高）是两套数据；删标准不删归属，旧名字会把分组带回来 → `POST /api/assignments/prune`；`checkStaleAssignments` 初始化要显式 await（防抖会被后续调用取消）。
- 候选归到已有分类用 `categoriesFromSelection({base})` + `keepBase`；默认不自动选中前 8 个（否则一点应用就超分组数）。
- `src/writeback-flow.js`：`runWriteback(rows, deps)` 失败重试 1 次后中断，返回 `{ok:false, completedRows}`，无论成败先落盘 `writebackLog`；`runUndo`/`countUndoable` 管撤销，-10 与非法项不算可撤销。**残留**：`attempt` 对 `setGroup` 默认 `retry:1`，实测 `runWriteback`/`runUndo` 仍各重发 1 次（P0-6 残留②，现在唯一的重放路径）。
- `src/retry-policy.js` 的 `canReplay` 是唯一判据：写命令任何错误码都不重放（含 `undefined`/字符串码）。两条桌面通道 `call()` 已统一走它。

## UI / 构建 / 测试坑
- `[hidden]` 会被 `.inline-row{display:flex}` 覆盖 → CSS 必须 `[hidden]{display:none !important}`；测显示隐藏看 `getComputedStyle(el).display`，不能看 `hidden` 属性。
- 桌面重启必须 `server.shutdown()` → `relaunch()` + `exit(0)`（store 800ms 防抖写，硬退丢数据）；`shutdown()` 给 3 秒上限。
- 给用户的 `.bat` 必须 **ASCII + CRLF**（中文 cmd 按 GBK 读）；exe 名 ASCII `BiliFollowing.exe`。根目录 `启动.bat` 用 `dir /b /ad /o-d` 取**最新** `releases/` 目录启动打包版（**跳过 `%%~xD == .FAILED`**，且**要求目录里真有 `BiliFollowing-win32-x64\BiliFollowing.exe`**，0.6.18/0.6.20 起），找不到才回落开发模式 —— 半成品与失败包都会被跳过并**回落到上一个好包**（0.6.20 实测）。`.FAILED` 只增不减，要手工清。
- **本机全局 `ELECTRON_RUN_AS_NODE=1`**：跑 GUI/打包 exe 要 `env -u ELECTRON_RUN_AS_NODE`，否则以 Node 模式启动、报 `bad option: --smoke`、exit 9 且**一行日志都不写**（曾据此误判 0.6.12 能启动）。GUI 还需 `--no-sandbox`；electron 用 `createRequire`；打包设 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`；`build.mjs` 放 `app/` 下。
- 全跑：`test-api / test-classify / test-classify-scale / test-plan / test-paginate / test-portable / test-store-videos / test-writeback-flow / test-app / test-workplan / test-fill / test-ipc-api / test-channel / test-inpage / test-server`（**15 个非 UI**）+ `test-ui`（Playwright + 本机 Edge，`createRequire` 从 `app/package.json` 解析）+ `validate`（38 项）。当前全绿：16 个脚本共 **903** 条断言（0.6.21）；提交说明里的「全量 14/15 个测试」每次都少数了一个（第 4 次）。`npm run probe:channel` 走 `tools/probe-channel-run.mjs`（自动清 `ELECTRON_RUN_AS_NODE`），仓库存 `app/` 下执行。
- `validate.mjs` 已有「`app/` 没有静态 `../src/` 导入」护栏，但**只扫顶层 `app/*.js` 的 `import ... from`**，漏副作用 import、`export ... from`、`app/electron/` 嵌套、`createRequire('../src/…')`。
- 环境：Node `C:/Users/Administrator/.workbuddy/binaries/node/versions/22.22.2-6/node.exe`；jsdom 在 `.../node/workspace`；截图 Edge `--headless=new --screenshot`；本机出口 IP 曾被风控 -412，真实接口连通性只能靠用户浏览器验收。

## 版本管理 / 协作
git（2026-11-03 起）；提交格式 `类型: 简述`；只跟踪源码（`node_modules/ releases/ dist/ build/ data/ *.zip` 忽略）；发布产物在 `releases/<版本>-<时间戳>/`；双线版本号独立（桌面 **0.6.21** / 插件 **1.5.6**，只增不减）。**有另一条线并行改同一批文件**，改动前先 `git status`，别用 `checkout --ours/--theirs` 粗暴覆盖。

## 审查进展（2026-11-22 00:49）
`docs/代码审查报告-2026-11-12.md`（1859 行）= 62 项原问题 + 复核新增 N-1~N-19 + 30 个复核阶段，是唯一状态源。
- **已关闭（11 项）**：P0-1~P0-7 / P0-9 / P0-10 / P0-12 / **P0-11（范围收敛式）** / N-1 / N-3~N-13（N-13 = 0.6.13 动态导入；残留①② 由 0.6.14 `fb5bba1` 的护栏递归化 + `tools/probe-package.mjs` 打包后探针关闭）。**P0-6 残留②（共享层重放）也由 0.6.16 `9726213` 关闭**：建组/写回移人/撤销移人全部 `retry: 0`，`deps.retry` 被忽略（实测旧版「失败→重试成功」2 次 / `retry:5` 6 次 → 新版均 1 次），三层重放路径（扩展 `callHelper` / 桌面两条 `call()` / 共享层 `attempt`）已全部关闭。**P1-1 / P1-2 / N-17 由 0.6.17 `e3176ec` 关闭**：I/O 错误直接抛、迁移在 `structuredClone` 副本上、`attempt` → `callOnce`（详见「数据格式 / store」）。**N-16 由 0.6.18 `f2ff692` 关闭**：`test-channel` spawn 真实 Electron 跑 `probe-channel.mjs`（只认 `PROBE_OK`；改回 `executeJavaScript` 该项必红），`probe-package.mjs` 第二步单独 import asar 内 `channel-electron.js`（坏包实测新探针红、旧探针绿），探针窗口改用生产 `_newWindow()`、`WORLD_ID` 从 `channel-electron.js` 导出。**N-14 由 0.6.18 `5ca6018` 关闭**：探针失败先改名 `<name>.FAILED` 再尝试删除、`启动.bat` 按 `%%~xD` 跳过该后缀（真实 cmd 三场景实测，好包不被误跳；残留 ①④ 见下一行）。**N-15 / N-18 / N-19 由 0.6.20 `e9b7b24` 全部关闭，N-14 残留②③ 同批关闭**：护栏 `../src` 正则加 `i`、扩展名 `toLowerCase()`、字符串状态遇 `\n` 复位（模板不复位）；探针改 `BF_PORT=0` 真 listen（`ready` 必须 resolve 出端口）+ 校验 `electron/main.js`/`preload.cjs`/`ui/*` 五个文件存在；新增 `tools/probe-channel-run.mjs` 清 `ELECTRON_RUN_AS_NODE` 后直接 spawn `dist/electron.exe`，`test-channel` 改走它、去掉 `shell:true`；`启动.bat` 循环里 `if exist …BiliFollowing.exe`；packager 的 `catch` 也接 `discardDist()`。**P1-1/P1-2 六条残留由 0.6.21 `ad5e9f4` 收掉五条**：①`_corrupt` 备份失败就 throw ②去掉 `existsSync` 预检、先读且只认 `ENOENT` 为新库 ③`null`/数组/数字并入损坏 ④「立刻重试一次」（实测只覆盖微秒级，等于无效）⑤`/api/status.migrateError` + UI 红条（Playwright 实测显示/隐藏）⑥`localStamp()` 本地时间 + 只留 3 份。
- **N-11 / P0-11 已按用户 2026-11-21「行,先标记吧」关闭（范围收敛式）**：0.6.15 `108a299` 把 **Electron 通道**改成 `executeJavaScriptInIsolatedWorld(999)`（生产配置 `sandbox:true`/`contextIsolation:true` 实测隔离成立，主世界看不到也替换不了 `__bfCall`，eval hook 0 次，cookie/fetch/crypto.subtle 与导航重注入正常，asar 内副本可运行）；**Playwright `start:node` 主世界与 `isBiliHost` 放行子域/端口/userinfo 按「风险接受」保留**。接受前提：自用 + 专用 profile、不装第三方扩展、任务结束重载通道页、写回可追溯/可撤销；分发或接敏感数据时重开。
- **剩余残留（不阻断发布，N-14~N-19 已全部关闭）**：**N-14 ①④**（rename 只在 image lock 下比 rm 可靠；`.FAILED` 只增不减，同分钟重建可能 EPERM）；**N-15**（探针只 `existsSync`、不校验内容；`inpage.js`/`src/bili-api.js` 是运行期 `readFileSync`，探针不调 `prepareBundle` 仍绿；GUI 入口仍靠手工 `--smoke`）；**N-19**（同一行上的注释在含引号正则之后仍误报 `const re=/['"]/g; // …'../src/x.js'`；正则含 `//` 会漏剥）；**store ④⑦**（重试只覆盖微秒级、等于无效；损坏重开后 `videos/` 变孤儿，`getVideos(mid)` 仍返回旧分片）与 **⑥ 的跨版本排序**（`pre-v10-*` 按字典序排最后，升到 v10 会先删最新备份）；**N-16 残留**：`--net` 只验 `groups`（WBI/写命令未覆盖）、自动化依赖图形环境、test-channel 写真实 `%APPDATA%` profile、打包探针不验 `prepareBundle` 读取（删 `src/bili-api.js` 仍绿）；N-13 残留③ `loadRetryPolicy` 零单测。
- **用户决定**：N-2 无需修复；P0-10 残留 ①⑤⑨ 选择性不修；P0-8「🕒 暂时完成，最后再做」；**N-11/P0-11 风险接受式关闭**。剩 **48** 项原问题未复核（P1-1 / P1-2 已复核关闭）。
- **待办**：**N-1~N-19 全部关闭，待办归零**；按建议顺序收残留：N-19（同正则识别 / 同行注释）→ N-15（探针加 `prepareBundle` 或内容校验）→ store ⑥ 排序 + ⑦ 孤儿分片 + ④ 异步退避 → N-14 ①④ → P0-10 残留⑩ + `ElectronChannel.call()` 零覆盖。Q-1 待实机抓包。
- **方法纪律**：审查任务只改报告与工作日志，源码零改动；提交说明不可信，必须按真实调用链/失败注入复现；**测试全绿不等于产物可用**（N-13 就是 17 脚本全绿但打包版启动即崩）；探针/护栏要拿坏包与等价写法做鉴别力验证，不能只看基线的绿；**隔离世界探针必须用生产窗口配置（`sandbox:true`/`contextIsolation:true`）**，否则测的是另一套环境。

详细历史与决策依据见 `docs/技术方案.md`、`docs/decisions-writeback-extraction.md` 及 `.workbuddy/memory/2026-11-*.md`。
