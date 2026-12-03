# B 站关注整理器（bilifan v2）— 阶段 M8 体验打磨与多账号隔离决策记录（D28–D39）

> 本文记录阶段 M8（M8-1 → M8-2 → M8-3）中 D28–D39 的架构与交互定案，对应 [decisions-architecture.md](./decisions-architecture.md)、[decisions-m6-upgrade.md](./decisions-m6-upgrade.md) 与 [decisions-m7-ux-fixes.md](./decisions-m7-ux-fixes.md)。

---

## 一、多账号隔离、登录态与桌面窗口生命周期（D28–D32）

### D28｜真切号清会话与按 UID 分库物理隔离
- **背景**：桌面端（WebView2）与 Android（`CookieManager`）在已登录态下打开登录窗会直接复用旧账号 Cookie，无法扫码切号；同时单库文件导致多账号数据混存。
- **决策**：
  1. `PlatformPort.login({ clearSession?: boolean })` 支持显式清会话参数：桌面端通过 `clear_all_browsing_data()` + `navigate` 打开干净登录窗，Android 端在 UI 主线程执行 `CookieManager.removeAllCookies` + `flush()` 并清理登录 `WebView` 缓存后再载入登录页；取消或超时时恢复未完成前的状态，常规切号未扫码关窗则将前端线上账号态重置为未登录（保留本地库只读查看）。
  2. 持久化层按 UID 分库隔离：SQLite 端使用 `active_scope.json` + `bilifan-<uid>.db`（首次切入有效 UID 且无其他分库时从旧单库 `bilifan.db` 平滑迁移）；Dexie 端使用 `bilifan-v2-uid-<uid>` 命名空间。
  3. 登录成功自动调用 `switchAccountScope(mid)` 切换并全量刷新工作台；若用户在「设置」中主动切换至其他已存账号库查看（`manualScopeSelected = true`），后台 `checkChannel()` 不强行抢切回线上号，保留顶部 `accountMismatch` 提醒。

### D29｜主窗口关闭三选一模态框与运行态兜底保护
- **背景**：系统原生关闭按钮在桌面端缺乏持久化偏好选择，且在后台任务运行中直接关闭易造成中断损失。
- **决策**：
  1. 关闭偏好持久化于 `localStorage`（`bf_window_close_pref_v1`：`'ask' | 'minimize' | 'quit'`，默认 `'ask'`），初始化与变更时通过 `syncClosePreference` 同步至 Rust `TrayRuntime`。
  2. Rust `decide_close_route` 在非忙态且已设 `'minimize'` / `'quit'` 时直接执行对应动作；一旦 `busy === true`（或偏好为 `'ask'`），统一拦截关闭并派发 `bf://close-requested` 至前端弹出 `CloseConfirmModal.vue`。
  3. 空闲有托盘时提供「最小化到托盘 / 直接退出 / 取消 + 不再提示」；运行态强制弹窗显示当前任务标签（有托盘时提供「最小化到托盘继续运行 / 中断并直接退出 / 取消」），且运行态选择绝不篡改用户长期保存的 `closePref`。

### D30｜跨账号只读共享（分类标准复制与跨号迁移本地源）
- **决策**：
  1. `StoragePort` 新增只读方法 `getAccountCategories?(uid)` 与 `getAccountBundle?(uid)`，Rust 侧通过 `open_readonly_connection`、Dexie 侧通过只读打开目标库读取，绝不切换或污染当前活跃数据库。
  2. 步骤 3 支持「从本机其他账号复制分类标准」（合并导入 / 覆盖导入）；「开发者功能」跨号迁移向导第 ① 步支持直接从本机已存账号库载入源名单，切目标号时免弹常规轻确认直接 `login({ clearSession: true })`。

### D31｜顶栏精简与右上角二级「设置」中心
- **决策**：
  1. `TopStatusBar.vue` 仅保留账号胶囊（不含 UID）、仅在未登录且支持登录窗时外露「扫码登录」、通道状态胶囊与右上角「设置」按钮（发现旧版数据时附小圆点提示）。
  2. 新建 `SettingsModal.vue` 收敛「账号与本地数据库（切号、多账号切换查看与删除缓存）」、「数据管理（统一命名『导出数据 / 导入数据』及旧版导入）」、「诊断、日志与开发者工具」与「桌面窗口关闭偏好」。

### D32｜跨重启脱敏环形诊断日志采集与导出
- **决策**：`@bilifan/core` 提供 `diag-logger.ts`（`bf_diag_ring_log_v1` 上限 500 条），写入与导出双层擦除 `SESSDATA` / `bili_jct` / `csrf` / `Bearer` / `sk-*` / `apiKey` 等敏感凭证；前端采集抓取、写回/撤销、快照备份复原、登录诊断及 `window.error` / `unhandledrejection`，并在设置与诊断弹窗提供「导出最近日志」。

---

## 二、抓取续传、局部提取与分类标准交互打磨（D33–D39）

### D33｜定量抓取中断续传批次记忆
- **决策**：抽离 `crawlBatchResume.ts`，按账号作用域持久化 `{ remainingMids, totalPlanned, updatedAt }`（`bf_crawl_resume_v1_<uid>`）。循环内每处理完 1 个 UP（无论成功 `ok`/`filled` 或报错 `fail`）立即移出 `remainingMids`，全部跑完自动清除；「继续上次抓取」严格按最新抓取模式/条数参数仅跑剩余 `remainingMids`（绝不因 `limit` 或 `scope='all'` 重抓已处理或凑满新上限），`clearAll` 与「放弃续抓」同步清理。

### D34｜分类范围前置与局部候选标签提取自适应
- **决策**：将「分类应用范围」上移至步骤 3 顶部公共区并实时显示目标 UP 与有视频人数；`analyzeCandidates` 与 `runClassify` 共用 `filterUpsByClassifyScope` 纯函数，仅从所选范围有视频子集提取候选；有视频目标 `< 10` 人时 `minCoverage` 默认自适应为 `1`，`>= 10` 人恢复 `2`（用户手动修改后尊重用户输入）。

### D35｜双阶段同类标签/分类手动合并与手动归属自动迁移
- **决策**：
  1. 提取候选页多选（`>= 2`）展示 `CandidateMergeBox.vue`，支持指定或并入主分类名，聚合所选候选及其 `subTags` 去重并写入分类标准。
  2. 手动定义页芯片区 `CategoryChipManager.vue` 支持多选已有分类合并（保留主分类位置、合并原名与全部关键词、`<= MAX_NAME_LEN` 校验），并通过 `mergeCategoryDefs` + `migrateAssignmentsOnMerge`（含大小写与 `norm()` 归一化改名场景）自动迁移本地 `assignments` 与算法映射，确保零失效归属告警。

### D36｜分类标准单删与带归属联动的一键清空
- **决策**：每个预览芯片右侧提供 `×` 单删按钮；「清空全部分类」展开内联确认条并默认不勾选「同时清空本地手动修改过的分类归属与当前分类结果」，勾选后遍历所有现有 `assignments` 置 `[]`（连显式 `'未分类'` 手动锁一并清零）并清空结果与分组。

### D37｜网页 AI 多片 JSON 免连点保存与快捷复制
- **决策**：`WebAiJsonBox.vue` 在多分片时：桌面端调用 `saveBatchTextFiles` 仅弹 1 次目录选择框批量落盘；扩展端与 Android 端使用纯 TS `buildStoreZip` 打包为单个 `.zip` 调用 `saveBinaryFile` 仅弹 1 次保存框；新增「生成分片预览」与「复制第 N 片」快捷复制按钮组。

### D38｜全仓本地精确到秒带 UID 导出文件名
- **决策**：全仓所有导出点（数据包、线上分组备份、分类结果 JSON/CSV、网页 AI 分片与 ZIP、诊断日志 `.log`）统一采用 `formatExportFilename`，生成本地时区 `-uid<mid>-YYYY-MM-DD_HH-mm-ss` 文件名，彻底淘汰按天粗粒度命名与 UTC 截断。

### D39｜分类结果页二级导出菜单
- **决策**：`StepResultPanel.vue` 将工具栏两个导出按钮合并为单个「导出结果 ▾」浮层菜单，支持切换导出范围（「全部结果」/「当前筛选或选中分组」）并分别导出 CSV 表格或 JSON 结果。
