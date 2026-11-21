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
`db.json` 有 `schemaVersion`（当前 **4**），改结构 +1 并在 `app/store.js` 的 `MIGRATIONS` 补一条；版本号必须从 `parsed` 读（`{...EMPTY(), ...parsed}` 会填掉）。**迁移失败不能当文件损坏**（外层 catch 会改名 `.broken-*` 重开空库）：只有 JSON 解析失败才走损坏流程；迁移失败保留旧版本号 + `migrateError` 下次重试，迁移前备份。版本号两条线独立：`app/package.json` / `manifest.json`，只增不减。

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
- 给用户的 `.bat` 必须 **ASCII + CRLF**（中文 cmd 按 GBK 读）；exe 名 ASCII `BiliFollowing.exe`。根目录 `启动.bat` 用 `dir /b /ad /o-d` 取**最新** `releases/` 目录启动打包版，找不到才回落开发模式 —— 所以打包崩了会直接弹「启动失败」。
- **本机全局 `ELECTRON_RUN_AS_NODE=1`**：跑 GUI/打包 exe 要 `env -u ELECTRON_RUN_AS_NODE`，否则以 Node 模式启动、报 `bad option: --smoke`、exit 9 且**一行日志都不写**（曾据此误判 0.6.12 能启动）。GUI 还需 `--no-sandbox`；electron 用 `createRequire`；打包设 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`；`build.mjs` 放 `app/` 下。
- 全跑：`test-api / test-classify / test-classify-scale / test-plan / test-paginate / test-portable / test-store-videos / test-writeback-flow / test-app / test-workplan / test-fill / test-ipc-api / test-channel / test-inpage / test-server / validate / smoke` + `test-ui`（Playwright + 本机 Edge，`createRequire` 从 `app/package.json` 解析）。当前全绿：17 个非 UI + UI 13。
- `validate.mjs` 已有「`app/` 没有静态 `../src/` 导入」护栏，但**只扫顶层 `app/*.js` 的 `import ... from`**，漏副作用 import、`export ... from`、`app/electron/` 嵌套、`createRequire('../src/…')`。
- 环境：Node `C:/Users/Administrator/.workbuddy/binaries/node/versions/22.22.2-6/node.exe`；jsdom 在 `.../node/workspace`；截图 Edge `--headless=new --screenshot`；本机出口 IP 曾被风控 -412，真实接口连通性只能靠用户浏览器验收。

## 版本管理 / 协作
git（2026-11-03 起）；提交格式 `类型: 简述`；只跟踪源码（`node_modules/ releases/ dist/ build/ data/ *.zip` 忽略）；发布产物在 `releases/<版本>-<时间戳>/`；双线版本号独立（桌面 **0.6.14** / 插件 **1.5.6**，只增不减）。**有另一条线并行改同一批文件**，改动前先 `git status`，别用 `checkout --ours/--theirs` 粗暴覆盖。

## 审查进展（2026-11-21 22:30）
`docs/代码审查报告-2026-11-12.md`（1525 行）= 62 项原问题 + 复核新增 N-1~N-15 + 22 个复核阶段，是唯一状态源。
- **已关闭**：P0-1~P0-7 / P0-9 / P0-10 / P0-12 / N-1 / N-3~N-10 / N-12（通道层）/ **N-13**（0.6.13 动态导入；残留①② 由 0.6.14 `fb5bba1` 的护栏递归化 + `tools/probe-package.mjs` 打包后探针关闭）。
- **部分修复未关闭**：**P0-11 / N-11** —— 隔离世界未做，`__bfCall` 代理与 `window.eval` 都能截获主进程 nonce 发写请求，`isBiliHost` 仍放行任意子域/端口/userinfo；需隔离世界注入 + 实机验证。
- **新增未修（不阻断发布）**：**N-14** 探针失败只 exit 1、不清 `DIST`，坏包仍是最新 `releases/` 目录且会被 `启动.bat` 选中；**N-15** 探针只覆盖 `server.js`（不含 `electron/main.js`/preload/ui，`BF_NO_LISTEN` 下 ready 立即 resolve），护栏漏 `.mjs`/`.cjs`/反斜杠/拼接、行尾注释误报、临时目录不清理；N-13 残留③ `loadRetryPolicy` 零单测。
- **用户决定**：N-2 无需修复；P0-10 残留 ①⑤⑨ 选择性不修；P0-8「🕒 暂时完成，最后再做」。剩 50 项原问题未复核。
- **待办优先级**：N-11/P0-11 → 共享层 `attempt` 不重放 → P1-1/P1-2（load 与迁移失败路径）→ N-14/N-15 + P0-10 残留⑩ + `ElectronChannel` 零覆盖。Q-1 待实机抓包。
- **方法纪律**：审查任务只改报告与工作日志，源码零改动；提交说明不可信，必须按真实调用链/失败注入复现；**测试全绿不等于产物可用**（N-13 就是 17 脚本全绿但打包版启动即崩）；探针/护栏要拿坏包与等价写法做鉴别力验证，不能只看基线的绿。

详细历史与决策依据见 `docs/技术方案.md`、`docs/decisions-writeback-extraction.md` 及 `.workbuddy/memory/2026-11-*.md`。
