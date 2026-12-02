# 架构评估与技术选型决策记录（Decision Log）

> 创建日期：2026-11-27
> 状态：已定稿（最终选定方案 B）
> 范围约束：仅做架构合理性评估、多方案比选与文档输出，不修改现有业务源码与既有审查报告。

---

## 一、已确定的决策（结论 + 理由）

### D1｜评估深度与文档产物形式
- **结论**：采用 **4 级（深挖）** 强度排查风控、后台保活、跨端复用、分发与维护隐患；新建本决策记录 `docs/decisions-architecture.md`，并在方案选定后输出独立的 `docs/技术选型与架构评估.md`（保留原 `docs/技术方案.md` 作历史对照）。
- **理由**：现有代码已完成功能闭环与 62 项缺陷修复，当前核心矛盾不在局部 bug，而在既有技术前提（多端重复 UI、零构建工具链、150MB Electron 分发、小文件分片存储）能否支撑后续多端演进。

### D2｜目标地区与目标用户
- **结论**：**面向中国大陆普通 B 站用户公开分发**。
- **理由**：用户主体在国内，技术选型与分发方案必须适配国内真实环境——包括 GitHub 直连不稳定、Chrome 应用商店国内无法直连（Edge 扩展商店可直连且注册免费）、Windows 未签名 `.exe` 触发 SmartScreen 拦截、以及国内 Android 侧载/应用备案门槛。

### D3｜产品多端形态（不收敛单端）
- **结论**：**保留「浏览器扩展 + 独立桌面端」，并规划新增「Android 移动端」**（三端形态）。
- **理由**：
  1. 浏览器扩展适合轻量即开即用，但上千关注全量抓取耗时 45~60 分钟以上，浏览器或后台标签页易被用户误关、系统休眠或内存回收中断；独立客户端具备更可控的驻留生命周期。
  2. 未来计划扩展至 Android 端，因此架构必须从「双端各自手写一套原生 JS UI」转向**真正可跨「扩展 + 桌面 + Android」高比例共享代码（核心引擎 + 响应式 UI + 统一存储/通道契约）**的工程体系。

### D4｜维护者技术栈边界
- **结论**：主力技术栈采用 **TypeScript + Vue 3 + 轻量现代构建链（Vite 生态）**；如跨端桌面/移动底座需要（如 Tauri v2），**可接受编写和维护少量薄层 Rust / 原生桥接代码**。
- **理由**：维护者已具备 TypeScript 与 Vue 基础，且愿意按需学习少量 Rust；引入 Vite + TS + Vue 3 可彻底消除当前「正则剥 `export` 拼 IIFE」「禁用静态 `import`」「双份原生 DOM 操作代码失步」等高心智负担土法工程。

### D5｜持续成本、隐私与分类引擎边界
- **结论**：坚持 **0 元持续运维成本（纯本地运行、零自建后端服务器）**；分类层采用 **「本地关键词加权引擎兜底 + 预留用户自填 API Key（BYOK）的大模型语义分类扩展接口」**。
- **理由**：零后端既免去服务器续费与 ICP 备案运维成本，又从根本上保证用户 B 站登录凭证（`SESSDATA` / `bili_jct`）不出本机；BYOK 接口可在不增加开发者成本的前提下解决跨领域混投 UP 的分类天花板。

---

### D6｜三端职责分工与 Android 后台策略
- **结论**：明确采用**「桌面端干重活，扩展端与 Android 端干轻活」**的分工：
  - **桌面端**：承担上千关注全量抓取、长时间后台驻留、分区补抓与本地主数据沉淀；
  - **浏览器扩展端**：面向关注量不大、不想装软件的桌面用户做快捷分类与写回；
  - **Android 端**：面向关注量不大的移动端用户做快捷分类与写回，抓取时采用**前台常亮（WakeLock 省电暗屏）分批抓取**，重度数据支持通过 `bilifan/1` 数据包从桌面端导入，**不强求息屏纯后台挂机，也不逆向 B 站风控参数或 App 私有协议**。
- **理由**：完美规避国产 Android ROM 锁屏冻结 WebView/杀后台与 B 站 `/x/space/wbi/arc/search` `-352` 浏览器环境指纹校验之间的正面冲突，将维护成本控制在个人开发者可承受范围内。

### D7｜中国大陆 0 成本分发组合
- **结论**：
  - **浏览器扩展**：上架 **Microsoft Edge 扩展商店**（0 元注册、国内网络直连）；
  - **桌面端与 Android 端**：通过 **GitHub Releases + 国内网盘/镜像站** 分发免备案安装包与 `.apk`（侧载安装），不上架国内手机应用商店。
- **理由**：无需购买国内云服务器办理 ICP 备案与工信部 APP 备案，严格满足 0 元持续成本约束；这也意味着**桌面端与 Android 端的安装包体积越小，国内网盘（如常见 100MB 单文件免费限额）与镜像分发越顺畅**。

### D8｜PC 桌面端系统范围
- **结论**：**架构上跨平台（Windows 10/11 为主，同时通过 GitHub Actions 支持 macOS 与 Linux）**，消除现有代码对 Windows 路径与 `.bat` 脚本的硬编码依赖。
- **理由**：现代跨端宿主框架天然支持三大桌面系统，保持路径与脚本跨平台即可低成本覆盖 macOS/Linux 用户。

### D9｜存量代码演进策略
- **结论**：采用**演进式重构蓝图**——保留并直接 TypeScript 化现有 `src/` 下 12 个纯逻辑模块与 1100+ 单测断言，100% 兼容 `bilifan/1` 导入导出协议；推翻重写外围多端壳层，并收敛为**唯一一套共享的响应式 Vue 3 工作台 UI**。
- **理由**：`src/` 中的加权分类、两级候选词、增量补抓（`workplan`）及写命令绝不重放（`writeback-flow` / `retry-policy`）是历经 62 项缺陷打磨的核心领域资产，无需重造；真正的历史包袱在双份原生 DOM 界面、Electron `asar` 路径妥协与 1500+ 小文件同步存储。

### D10｜最终技术方案选型（方案 B：轻量跨端双底座统一栈）
- **结论**：正式选定 **方案 B —— `pnpm workspaces` Monorepo + TypeScript + Vue 3（单套响应式 UI）+ WXT（Manifest V3 浏览器扩展 + Dexie IndexedDB）+ Tauri v2（统一桌面 Win/macOS/Linux 与 Android 移动端 + `@tauri-apps/plugin-sql` SQLite 单文件存储）**。
- **决定性理由**：
  1. **完美契合国内 0 成本分发与轻重分工**：桌面安装包从 Electron 的 ~150 MB 压缩至 **~6–10 MB**，Android APK 约 **10–15 MB**，轻松跨越国内免费网盘单文件体积上限与 GitHub 直连慢的障碍；扩展端通过 Microsoft Edge 商店免费直连分发。
  2. **最小化跨三端长期维护面**：将原本可能裂变为「三套 UI、三套存储、四套通道」的失控局面，收敛为**「1 套 TS 核心引擎 + 1 套响应式 Vue 3 工作台 + WXT / Tauri v2 两套宿主薄壳」**，且桌面与 Android 共用同一套 Tauri v2 工程与 SQLite 表结构。
  3. **支持分阶段平滑演进**：一期可零移动端负担先交付核心层、扩展端与桌面端，二期在同一 Tauri 工程内无缝开启 Android 构建，不浪费任何前期投入。

### D11｜首期实施范围与工作区工具链定案
- **结论**：
  1. **首期施工范围（阶段 M1 + M2）**：优先落地 `@bilifan/core`（全量 TypeScript 核心 + 20KB 模块拆分 + Vite IIFE 页面通道构建 + Vitest 单测）+ `@bilifan/host-contract` + `@bilifan/ui`（Vue 3 单套响应式工作台）+ `apps/extension`（WXT MV3 浏览器扩展 + Dexie IndexedDB），在纯 Node 环境下先跑通完整闭环，随后再推进阶段 M3（Tauri v2 桌面端 + SQLite）与 M4（Android 端）。
  2. **包管理器**：统一采用 **`pnpm`（`pnpm workspaces`）**，通过严格依赖隔离杜绝幽灵依赖。
  3. **当前对话边界**：仅输出架构评估、选型决策与详细实施蓝图文档，不直接修改现有项目代码。

### D12｜阶段 M4 收官边界定案（A / A / B）
- **结论**：
  1. **Android 真编译 + 四端 CI（选 A）**：本机配齐 JDK 21 + Android SDK 36 + NDK 27 + Rust `aarch64-linux-android`，在 `apps/client` 内通过内部插件 `plugins/bili-mobile`（同 Activity `1×1` `View.INVISIBLE` 隐藏子 WebView + 双凭据闭包 + 模态登录弹窗 + `FLAG_KEEP_SCREEN_ON` + SAF 文件选择）真编译产出可侧载 `.apk`（~7.1 MB），并在 `.github/workflows/release.yml` 补齐 `build-android` 任务。
  2. **可选 BYOK 语义辅助 UI（选 A）**：在 `packages/ui` 结果页接入默认折叠的 `SemanticAssistBox.vue`，API Key 仅存本机 `localStorage`（严禁进 `StoragePort` 与 `bilifan/1` 导出包），`endpoint` 仅放行 `https://` 与本机回环 `http://localhost` / `127.0.0.1`，AI 建议仅经人工确认后写入本地手动归属。
  3. **旧版 v1 归档与 v2 护栏升级（选 B）**：将旧版根目录 `app/`、`src/`、`ui/`、`icons/`、`manifest.json`、`.bat` 与 v1 `tools/*` 通过 `git mv` 归档至 `legacy/`（保留 `legacy/tools/validate.mjs` 自包含校验），升级根目录 `tools/validate.mjs` 为 v2 架构不变式护栏，同时继续保持 `docs/代码审查报告-2026-11-12.md` 原封不动。

### D13｜粉丝数默认必抓 + 增量补全 + 覆盖保护
- **结论**：
  1. 移除 `bili-api.ts` `spaceVideosInfo` 对 `/x/space/wbi/arc/search` 不存在字段 `data?.card?.fans` 的误读；`FetchUpOptions` 新增 `withFans?: boolean`（默认 `true`），`fetchUpVideos` 在抓取视频或确认 `no-upload`（0 投稿）UP 时均默认顺带调用 `relationStat(mid)`，单次失败仅记入 `errors` 日志而不阻断视频与 `no-upload` 状态落库。
  2. `workplan.ts` `normalizeTarget` 默认 `withInfo = true`、`useCrawler.ts` 默认 `config.withInfo = true`；修复 `planWork` 对 `no-upload && fans == null` 的判断为 `fill(needFans: true)` 并计入 `fillCount`。
  3. 通道层新增只读命令 `upFans`；仓储层新增 `saveUpFans(mid, fans)` 与增量 `upsertFollowings(list)`；`saveUpVideos` 采用 `payload.fans != null ? payload.fans : (base.fans ?? null)` 防止空值覆盖已有粉丝数，并在转为 `no-upload` 时同步清空旧 `error` / `errorCode`；抓取或补粉丝数完成后若已有分类结果，静默刷新 `classifier.runClassify({ silent: true })`。

### D14｜四步工作流「2. 数据检查」验收页 + 结果卡片就地展开 + 两层视频明细
- **结论**：
  1. 恢复四步工作流（`1. 抓取数据 -> 2. 数据检查 -> 3. 分类标准 -> 4. 结果与写回`），新增 `useInspectActions.ts`（严禁调用 `setBusyState`，统一由 `WorkbenchApp.vue` 聚合 `watch` 驱动）与 `StepInspectPanel.vue`（状态筛选胶囊、本地搜索 + `followingsSearch` 服务端补搜入库、与步骤 1 双向同步的强度/速度选择、单 UP/筛选批量重抓含失败批抓 `fast -> normal` 速度钳制与 25s 风控冷却、一键补全缺失粉丝数）。
  2. 新增共用 `UpVideoTable.vue` 实现两层渐进披露：第 1 层默认展示视频标题外链、播放量、发布日期（`YYYY-MM-DD`）与来源徽标；第 2 层默认折叠，点「分区与标签详情 ▾」展开二级分区、标签、UP 频道分布及第 4 步分类命中词高亮；第 2 步列表行与第 4 步 `UpCardList.vue` 卡片均复用该组件。

### D15｜全场景 UP 身份组件化 + 头像安全归一化 + 纯主页链接去 UID
- **结论**：
  1. 在 `@bilifan/core` 新增并导出 `normalizeAvatarUrl`，统一将 `http://` 与 `//` 协议升级为 `https://`，仅放行 `https://` 与 `data:image/`，其余非法协议返回空串走首字占位。
  2. 新建 `UpIdentity.vue`（左侧圆形头像含 `referrerpolicy="no-referrer"` + `@error` 首字圆标兜底，右侧上方名称 + 下方纯 `前往主页 ↗`，严格不展示 `UID xxx`），统一覆盖 `StepInspectPanel.vue`、`UpCardList.vue`、`SemanticAssistBox.vue`（补齐 `face` 与 `openSpace` 透传），并在顶栏 `TopStatusBar.vue` 账号胶囊渲染登录头像。

### D16｜BAC Document 接口体检纠偏
- **结论**：
  1. `bili-api.ts` `ARC_EXTRA` 补齐现行 `dm_cover_img_str`；`RawFollowing` / `inpage-runtime.ts` / `parseOrigTag(rawTag, rawSpecial)` / `buildBundle` / 双端存储全面贯通顶层 `special === 1`。
  2. `videoTags(bvid, { signal })` 优先请求新版 `/x/web-interface/view/detail/tag` 并剔除 `tag_type === 'bgm'`，仅在主接口抛非 `AbortError` 且 `!signal?.aborted` 时降级请求 `/x/tag/archive/tags`。

### D17｜关注列表同步稳态分层（`<2000` 原方案稳态，`≥2000`/截断四层补齐）
- **结论**：
  1. 新建 `packages/core/src/followings-sync.ts` 并集成至 `useCrawler.ts`：第一段保持 `order: 'desc', orderType: 'attention'`；当 `total < 2000` 且未截断（`seen.size >= total`）时立即返回，零额外请求。
  2. 仅当 `total >= 2000` 或首段截断且未停机时，依次追加 `order_type: '', order: 'desc'/'asc'`（`maxPages = 250`）与遍历 `groups() + [-10, 0]` 的 `relationTagMembers` 去重合并；仍不足时记录 `FollowingsMeta.truncated = true` 与告警提示，并在步骤 1 与步骤 2 顶部展示黄色告警条。

---

## 二、待定问题

- 无（阶段 M1–M5 全部架构决策与实施边界均已定案并落地闭环，详细评估见 [技术选型与架构评估.md](./技术选型与架构评估.md)）。
- 阶段 M6 增量演进决策（D18–D23）已记录于 [decisions-m6-upgrade.md](./decisions-m6-upgrade.md)。
- 阶段 M7 实测体验修复与跨号向导决策（D24–D27）已记录于 [decisions-m7-ux-fixes.md](./decisions-m7-ux-fixes.md)。
