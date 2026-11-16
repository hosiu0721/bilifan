# 项目：bilifan（B站关注整理器）

插件版（根目录，MV3 扩展）与桌面版（`app/`，Electron）**并行推进**，不是替代关系；新功能优先做 `app/`。差异：插件走 `chrome.runtime.sendMessage` + IndexedDB，桌面走 `window.bili.api()` IPC + `%APPDATA%\BiliFollowing\data\db.json`。

**两条纪律**：①抓取与分类逻辑只写 `src/`（`bili-api`/`fetch-up`/`classify`/`tagpool`/`plan`/`paginate`/`dict`/`portable`/`writeback-flow` 为纯函数共享层），改这些两端都验证；动手前先扫 `src/`，别造第二套。②数据格式统一走 `src/portable.js`（`schema: bilifan/1`）；合并按 `fetchedAt` 新者胜，手动归属默认不覆盖。

## 架构铁律
- 所有 B 站接口请求必须发在 bilibili 页面上下文（`src/helper.js` 通道 + background 后台标签页），扩展页直接跨站 fetch 会丢 httpOnly SESSDATA；通道页 `autoDiscardable: false`。
- `src/bili-api.js` 零 import、不依赖 `chrome.*`/`node:*`，便于注入 eval 与 Node 测试共用。
- 会改账号的逻辑必须抽纯函数（如 `src/plan.js`）并单独测试，不能写 UI 事件里。
- 超时必须 `AbortController` 真正 abort fetch（只 `Promise.race` 是 v1.2 卡死根因）；超时不重试，只对风控码 -352/-412/-799 重试；任何跨上下文 await 都带超时。
- IndexedDB 事务监听 `oncomplete`/`onerror`/**`onabort`** + `onclose`；翻页 mid 去重 + 停滞检测；计数器在真实进展时清零；禁止裸用 `location`/`confirm`，一律 `window.xxx`。

## B 站接口约束
`tags/addUsers` ≤20（本项目 10 人 + 1.5s）；写入即移动；`csrf` 需 Cookie `bili_jct`；`space/wbi/*`、`relation/followings` 必须 WBI 签名；组名 ≤16 字。**分组数量上限没有可信常量**（10/15/16 都出现过）：`MAX_GROUPS=16` 只是软提示 `overSoftLimit`，`canRun` 绝不能看分组数，真超限让 `tag/create` 自己拒。`/x/relation/tags/addUsers` 究竟移动还是追加仍待实机抓包（报告 Q-1）。

**特别关注 tagid=-10：抓取与写回都照常参与**（独立属性，可与普通分组并存）。曾误在 `planAll` 排除 special → 11 个 UP 永远没数据；`buildActions` 的 `excludeSpecial` 默认 false，插件端曾错误 filter 已移除。但撤销时 -10 不算可撤销。

## 数据格式 / store
`db.json` 有 `schemaVersion`（当前 **4**），改结构 +1 并在 `app/store.js` 的 `MIGRATIONS` 补一条。`load()` 里 `{...EMPTY(), ...parsed}` 会填掉版本号，必须从 `parsed` 读。**迁移失败不能当文件损坏**（外层 catch 会改名 `.broken-*` 重开空库）：JSON 解析失败才走损坏流程；迁移失败保留旧版本号 + `migrateError`，下次重试，迁移前备份 `db.json.pre-v3.bak`。版本号两条线独立：桌面 `app/package.json` / 插件 `manifest.json`（只增不减）。

**视频外置（v3/v4）**：主库只存摘要 `videoCount`/`taggedCount`/`missingTname`/`hasPubdate`/`latestAt`，五个值必须在 store 内 `summarizeVideos()` 算；视频在 `data/videos/<mid>.json`。主库绝不存 `videos`，任何 `u.videos?.length` 都是 bug，一律读 `videoCount`；`flush()` 必须**先写分片再写主库**（反了会丢数据），分片失败不写主库、不清 `_dirty`。分片读不到但 `videoCount>0` 时清零 + `videosMissing` + `status='fail'`。主库已无 `followings.list`，要关注列表走 `followingsForExport()`。全量加载只在分类/导出等低频主动操作。

## 抓取
三种「没视频」按 `arc/search` 的 **`page.count`** 分：count===0 → no-upload（不重试）；count>0 但 vlist 空 → blocked；请求报错 → fail。**count 缺失（null/undefined）不能当 0**，一律抛 -996 可重试，否则永久不再抓取。判空用 `byBvid.size === 0`，别用 `okPulls === 0`（接口成功返空时 okPulls=1）。

`speed` 档位要同时改间隔（crawler `gapMs`：safe=1200/normal=300/fast=0，`sleep` 注入便于测试）；批量重抓每 800ms、遇风控码或连续 3 次失败立即停。抓取 scope 一律用 `plan.reason` 判定（`failUp()` 不写 `fetchedAt`，用 `!fetchedAt` 会把失败 UP 算成 new）。

`arc/search` 的 vlist **不含 tname**，分区只能靠 `/x/web-interface/view` 补，补分区失败必须上报不能裸吞。分类关键词别只写分组名（用户组名 `v`/`asmr` 等在标签里几乎不出现），用 `assignments` 反推特征词效果更好。导入分组只写组名当关键词曾是分类瓶颈。

## 分类 / 写回
- 一条标签只归属一个分类（`pickBestCategory`）；具体程度 = 字数×10 + 完全相等 5 + 与分类名相等 20；归属判定不做反向包含；自动提取两级（tag → 大类 → 子标签），拆细分时把子标签从父类关键词剔除。
- `categories`（算法标准）与 `assignments`（手动归属，优先级最高）是两套数据；删分类标准不删归属，旧名字会把分组带回来 → `POST /api/assignments/prune`。`checkStaleAssignments` 初始化要显式 await 一次（防抖会被后续调用取消）。
- 候选归到已有分类用 `categoriesFromSelection({base})` + `keepBase`；默认不自动选中前 8 个（否则一点应用就超分组数）。
- `src/writeback-flow.js` 的 `runWriteback(rows, deps)`（deps 注入传输层）失败重试 1 次后中断，返回 `{ok:false, completedRows,...}`，无论成败先落盘 `writebackLog`。`runUndo`/`countUndoable` 处理撤销；-10 与非法项不算可撤销。
- 开源/插件版 UI 分叉，P1 只抽无 DOM 的流程，不抽卡片渲染。

## UI / 构建 / 测试坑
- `[hidden]` 会被 `.inline-row{display:flex}` 覆盖 → CSS 必须 `[hidden]{display:none !important}`；**测显示隐藏要看 `getComputedStyle(el).display`，不能看 `hidden` 属性**。
- 桌面重启必须 `server.shutdown()` → `app.relaunch()` + `app.exit(0)`（store 800ms 防抖写，硬退出丢数据）；`shutdown()` 用 `Promise.race` 给 3 秒上限。
- 给用户的 `.bat` 必须 **ASCII + CRLF**（中文 cmd 按 GBK 读），中文只放 exe 元数据/窗口标题；exe 名 ASCII `BiliFollowing.exe`。
- 本机 `ELECTRON_RUN_AS_NODE=1`，跑 electron 要 `env -u`；GUI 需 `--no-sandbox`；electron 用 `createRequire`；打包设 `ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/`；`build.mjs` 放 `app/` 下；自检 `electron . --smoke`。
- 改后全跑：`test-api / test-classify / test-plan / test-paginate / validate / smoke`（`validate.mjs` 校验 DOM id，含模板动态生成）。另有 `test-app / test-portable / test-store-videos / test-writeback-flow / test-ui`（Playwright + 本机 Edge，用 `createRequire` 从 `app/package.json` 解析 playwright-core）。
- 环境：Node `C:/Users/Administrator/.workbuddy/binaries/node/versions/22.22.2-6/node.exe`；jsdom 在 `.../node/workspace`；截图用 Edge `--headless=new --screenshot`；本机出口 IP 曾被 B 站风控 -412，真实接口连通性只能靠用户浏览器验收。

## 版本管理 / 协作
已启用 git（2026-11-03），**新功能先建分支，改动前先 `git status`**；提交格式 `类型: 简述`；只跟踪源码（`node_modules/ releases/ dist/ build/ data/ *.zip` 忽略）；发布产物在 `releases/<版本>-<时间戳>/`。**有另一条线在并行改同一批文件**，别用 `checkout --ours/--theirs` 粗暴覆盖。

## 当前审查进展（2026-11-16 更新）
`docs/代码审查报告-2026-11-12.md` 记录 62 项原问题 + 复核新增 N-1~N-13（现 1424 行）。**状态**：P0-1~P0-7 / P0-9 / P0-10 / **P0-12** 已复核关闭（原 62 项中 10 项）；**P0-11 部分修复、未关闭**（隔离世界未做）；**N-1 / N-3~N-9 / N-10 / N-12 已关闭**、**N-11 部分修复未关闭**、**N-13 待修（严重）**、**N-2 无需修复**、**P0-10 残留 ①⑤⑨ 选择性不修（用户决定）**、**P0-8「🕒 暂时完成，最后再做」**；剩 50 项原问题未复核。
**P0-11 / P0-12（`484fb87`，桌面 0.6.10 / 插件 1.5.6）**：URL 白名单 + `randomUUID()` 替换 `__BF_NONCE__` + `__bfCall` nonce 校验（不匹配 -400）在 Electron 通道实测有效；popup `esc()` 修好昵称注入、真实 popup vm 渲染有鉴别力 → **P0-12 已解决**。但 `app/channel.js`（Playwright / `start:node`）不替换占位符也不传 nonce → 每个命令 -400，且 -400 撞上不重试白名单 → **官方 start:node 抓取/写回/诊断全废（N-10）**；`BiliApi` / `createUpFetcher` 是主世界全局词法绑定、覆盖 `__bfCall` 做代理可窃取主进程传入的 nonce → 页面脚本仍能发带 csrf 的写请求，**隔离世界未做、原影响未消除（N-11）**。`test-inpage.mjs` 10 项里 URL 白名单零覆盖、末项是 stub 抛错造成的假通过。修法：两条通道共用注入/调用契约 + 占位符未替换 fail-fast；隔离世界注入或 bundle 不暴露全局构造器。插件版 helper 是 isolated world content script，不受影响。**阶段 19（`ec992e6` / 桌面 0.6.11）**：抽 `app/inject-contract.js` 让两条通道共用 `buildBundle`/`prepareBundle`/`callCode`/`isBiliHost` + 占位符 fail-fast + nonce 失败改 -401 触发重建自愈 + Playwright 补 URL 白名单 → **N-10 已解决关闭**（vm + 真实 `Channel`/`ElectronChannel` mock 全链路 77 项断言全过）；`buildBundle` 整段包 IIFE 藏住 `BiliApi`/`createUpFetcher` → **N-11 部分修复、不关闭**（隔离世界仍未做，`__bfCall` 代理可截获主进程明文 nonce，Playwright 的 `(0,eval)` 明文源码还能被覆盖 `window.eval` 整段截走；任意子域/端口/userinfo 仍放行，只补了 https）。**P0-11 维持部分修复·未关闭**。**新增 N-12**：本地 -401 与 B 站业务码混用、`NONCE_MISMATCH` 零引用、错误码 4 套硬编码，两条通道 `call()` 不用 `canReplay` → 页面代理返回 -401 可诱导写命令重放（实测 `addUsers` 2 次；换 -993 同样 2 次，属 P0-6 残留①首次行为级复现）。`test-inpage` 10→23 项（+13 全有鉴别力，但把 `channel.js` 改回不传 nonce 时红 0 → 通道层零护栏）；`app/`↔`build/` 4 文件 md5 一致、0.6.11 asar 含新契约（0.6.10 全无）。关键修复：N-8 `pruneUndoLog` 引用校验；N-9 `app/account-lock.js` 全局互斥（`acquire` 在 try 外、finally release、build.mjs 白名单同步）；P0-6 `src/retry-policy.js` 的 `canReplay`（写命令任何错误码不重放）+ `createGroup` 按名复用 + 建组 `retry:0`，`background.js` 随之改 ES module；P0-7 `Limiter.run` 把 `if` 改 `while`；P0-9 `ready` 可 reject + `server.on('error')` + `boot()` 15 秒 `Promise.race` + `showErrorBox`；P0-10 `checkOrigin`（Host + Origin）+ `checkContentType`（POST 必须 JSON）挡网页攻击。
**P0-10（范围收敛式解决；阶段 17 收口 `7800f00` / 桌面 0.6.9）**：三层加固 —— `5bda17b`（Host/Origin 白名单 + POST 强制 JSON，挡跨站 fetch / form / DNS rebinding）、`db6d777`（可选 `BF_TOKEN`、Origin 端口/协议/userinfo 严格化 + `actualPort`、`Sec-Fetch-Site` 跨站 GET 403）、`7800f00`（**④** `WRITE_PATHS` 15 个写接口非 POST 一律 405、**⑦** 静态兜底也注入令牌使 `/app.html` 不再整页 401、**⑧** 令牌 `& " < >` HTML 属性转义，顺带清掉 `GET /api/groups` 重复的 `ensureChannel()`）。逐轮用真实服务子进程 + Node ESM loader 单点削弱复核（阶段 16 45 项、阶段 17 52 项全过；`test-server` 65→76→84，两批新增回归各 7 项有鉴别力），全套 16 脚本 + UI 13 项全绿，build 与 0.6.9 `app.asar` 同步。**用户 2026-11-14 决定 ①⑤⑨「选择性不修」**（指令「其中159选择性不修」按 P0-10 残留编号解读；同 N-2：保留现象说明、移出待办）：① 令牌默认不启用（`start:node` 无 `BF_TOKEN`）、非一次性随机值、本机进程可 `GET /` 抠出明文令牌 → **本机进程仍可直接调全部写接口**；⑤ `Host` 无端口 / IPv6 一律 403；⑨ `Sec-Fetch-Site: none` / 缺头仍放行 GET 副作用。② 余轻微边界（`https://` Origin 仍放行，浏览器侧 mixed-content 会挡）。**新增残留 ⑩（待修）**：`WRITE_PATHS` 只列 15 个、`routes` 共 24 个 POST 路径，漏 9 个，其中 `/api/categories/from-groups` 会 `store.setCategories` + `setAssignments`（写本地库）、`/api/diag` / `/api/writeback/plan` 会拉起通道页；当前只有 POST 路由、GET 404 不可利用，但护栏目的正是防将来误加 GET 版本，建议从 `routes` 自动派生集合或加数量断言。若以后要覆盖本机进程威胁模型，P0-10 应改标「暂时完成」。
**P0-9 复核要点**：新增 2 项回归**有鉴别力**（断言自己的「端口 N 已被占用」文案，而非 `/EADDRINUSE/` 假通过）。残留最要紧：`start:node` 的 `ready` 没人 await，退出依赖 Node 的 unhandledRejection 默认行为 —— 实测 `--unhandled-rejections=warn` 时 `exitCode` 变 0，建议给 `ready` 挂 catch 显式设退出码；另 15 秒 timer 未清理、`freePort()` 死代码、`activate` 路径 `boot()` 无 catch。
**P0-7 复核要点**：提交说明承认没能复现超限，但复核找到真实触发路径 —— `config` 在抓取中动态降低 `concurrency`（风控 `slower`）时，`if` 版 `_active=2` 超新上限 1，`while` 版挡回队列。**新增 15 项回归无鉴别力**（换回 `if` 仍 15/15 全绿），需补「动态降并发」断言。残留：`setOptions` 提高并发不主动唤醒等待者、`concurrency<=0` 会挂起、假唤醒打乱 FIFO、降级不收敛在途任务。
**P0-8 状态**：`29725e3`（桌面 0.6.5）关窗拦截 + 确认框 + `quitForReal()` + `before-quit` 的 `preventDefault` + `shutdown()` 停抓取/最多等 3 秒 + 文案改诚实。复核 8 组事件链复现全通过、无硬伤，但**只做「诚实提示 + 优雅退出」折中，托盘/后台常驻未做**，`tools/` 零新增回归，故不标已解决。最后再补：托盘方案与图标打包、`app/README.md:52-54` 仍写「关窗口任务照跑」的旧文案、`SIGINT`（`app/server.js:847-852`）不走 `shutdown()`、收尾 3 秒内窗口仍可交互、3 秒上限 vs 单 UP 60s 超时、`shutdown()` 可注入流程回归。
**P0-6 复核残留**：**阶段 20（`a41fc7c` / 桌面 0.6.12）已把两条桌面通道的 `call()` 改成共享 `canReplay`**（写命令遇 `-401/-993/无 code/-412` 实测各只发 1 次；`tools/test-channel.mjs` 11 项，但只覆盖 Playwright 的 `Channel`，`ElectronChannel` 单点削弱红 0）；**只剩共享层 `src/writeback-flow.js` 的 `attempt` 默认 `retry:1` 仍重发 `setGroup`**（实测 `runWriteback`/`runUndo` 各 2 次）。另：`createGroup` 复用不过滤 `tagid<=0`（撞「特别关注」会返回 -10）；`validate.mjs` 无 module/打包护栏；`WRITE_COMMANDS` 手写 + 共 5 套独立风控常量（P1-12 未修）。
剩下最危险的是 **N-13（0.6.12 打包版启动即失败：`app/channel*.js` 静态 `import '../src/retry-policy.js'` 在 asar 摊平布局下解析到 `resources/src/`，`server.js` 顶层引入 → `boot()` 抛 ERR_MODULE_NOT_FOUND → 弹「启动失败」；用打包 exe 的 `ELECTRON_RUN_AS_NODE=1` 复现、0.6.11 对照正常；修法改 `pathToFileURL(join(SRC_DIR,'retry-policy.js'))` 动态导入 + `validate.mjs` 加「app/ 禁止静态 from '../src/'」断言）**、**N-11（主世界隔离未做：`__bfCall` 代理 / `window.eval` 均可截获 nonce 发写请求）** 与仍未复核的 **P1-1/P1-2（load 与迁移失败路径）**；N-12 通道层已关闭（`a41fc7c`，两条 `call()` 走 `canReplay`，实测 `-401/-993/无 code/-412` 各只发 1 次），但**共享层 `runWriteback`/`runUndo` 的 `attempt` 默认 `retry:1` 仍重发 `setGroup`（实测 2 次）**；PR-12 已关闭、N-10 已关闭、P0-11 部分修复未关闭。另有轻微残留 `runWriteback()` catch 不恢复 `#wbRun.disabled`、进程内锁管不到插件版/多实例、P0-10 残留⑩、`test-server.mjs:396` fetch 未包 try/catch（阶段 19 首次跑偶发 `bad port` 崩脚本，重跑 2 次 84/0）。**审查任务只改报告与工作日志，源码零改动。**

详细历史与决策依据见 `docs/技术方案.md`、`docs/decisions-writeback-extraction.md` 及 `.workbuddy/memory/2026-11-*.md`。
