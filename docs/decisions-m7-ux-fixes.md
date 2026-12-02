# B 站关注整理器（bilifan v2）— 阶段 M7 实测体验修复与跨号向导升级决策记录

> 本文记录阶段 M7（D24–D27）的架构定案与交互修复规则，对应 [decisions-architecture.md](./decisions-architecture.md) 与 [decisions-m6-upgrade.md](./decisions-m6-upgrade.md)。

---

## 一、D24–D27 核心决策清单

### D24｜抓取强度说明卡直接单选（去除表单重复下拉）
- **背景**：实测步骤 1 中「抓取强度」同时出现在表单 `<select>` 与下方 `ModeExplainCard` 卡片区，既产生重复操作入口，也使两处文案估算请求数出现 `7/12` 与 `8/13` 偏差。
- **决策**：
  1. `ModeExplainCard.vue` 新增 `selectable?: boolean`、`disabled?: boolean` 与 `selectMode(mode: FetchMode)` 事件；当 `selectable` 为真时使用 `role="radiogroup"` 与 `<button type="button" role="radio" :aria-checked="spec.id === mode">` 直选 `config.mode`，任务运行中统一禁用。
  2. `StepCrawlPanel.vue` 移除冗余的「抓取强度」`<select>`，让「抓取范围、请求速度、最近视频数、热门视频数、数量上限、缓存有效期」组成整洁的三行双列表单，并向 `ModeExplainCard` 传入 `selectable` 与 `:disabled="anyBusy"`。
  3. `StepInspectPanel.vue` 保留紧凑单行「抓取强度」下拉，将请求估算文案统一对齐为 `标准（约 8 请求/UP）`、`完整（约 13 请求/UP）`。

### D25｜局部范围分类纯子集模式 + 防抢改联动
- **背景**：旧版局部范围分类会把全库未选中 UP 的旧结果合回 `results`，导致步骤 4 无法聚焦当前局部重算目标；同时「未分类」作用域在首次分类全库无 `prevMap` 时会误扫已手选或已有分类结果；步骤 2 修改勾选切到步骤 3 时也需区分“新勾选自动切 `'selected'`”与“用户主动改回 `'all'`”。
- **决策**：
  1. `useClassifier.ts` 维护全库最近有效算法映射 `allAlgoMap` 与最近显式目标集 `lastTargetMids: Set<number> | null`；显式执行 `runClassify({ silent: false })` 时，`'all'` 置 `lastTargetMids = null`，`'selected'` / `'orig-group'` / `'unclassified'` **一律仅将本次命中的 `mappedNew` 写入 `baseResults`（纯子集模式，不把未选中 UP 的旧结果混入 `results`）**。
  2. `classifyScope === 'unclassified'` 改为始终扫描本地全库 `upsWithVideos`，跳过已在 `assignments` 拥有有效分类或显式 `'未分类'` 手动归属的 UP，以及已在 `allAlgoMap` 中命中当前有效分类的 UP；目标为空时重置 `results = [] / baseResults = [] / groups = []` 并友好提示。
  3. 步骤 2 单人重抓/补粉丝后静默刷新 `runClassify({ silent: true })` 严格按 `lastTargetMids` 锁定当前范围重算；每次显式分类成功后通过 `writeback.clearExcluded()` 清空上一轮排除勾选。
  4. `WorkbenchApp.vue` 维护 `lastInspectSelectionSig`：仅当 `inspect.selectedMids` 集合本身发生变化且 `size > 0` 时自动切 `'selected'`，清空为 `0` 且当前仍为 `'selected'` 时退回 `'all'`；用户在步骤 3 手动切换范围后只要勾选未再变就不再覆盖，「仅对所选 N 人去分类 →」按钮强制切 `'selected'` 并跳步骤 3。

### D26｜根除幽灵分组 + 系统桶分区隔离 + 0 人目标组占位
- **背景**：删除步骤 3 分类标准后，旧 `assignments` 或算法缓存仍可能渲染出“幽灵分组”；`'未分类'` 写入 `assignments` 时也会被 `pruneInvalidAssignments` 误判为失效手动归属；且 0 人目标分组在步骤 4 左侧边栏不可见。
- **决策**：
  1. `packages/core/src/plan.ts`：`UNCLASSIFIED` 扩充为 `new Set(['未分类', '未抓到视频', '已注销'])`，写回计划默认跳过「已注销」，绝不在 B 站新建同名分组。
  2. `packages/core/src/portable.ts`：`pruneInvalidAssignments` 放行显式 `'未分类'`（人工保持未分类语义），不记入 `staleNames` 失效告警。
  3. `useClassifier.ts`：`applyManualOverrides()` 严格按当前 `parsedCategories` 集合 `validCatNames` 过滤：若旧手动归属全部指向已删除分类，**软忽略旧手动归属**并回退过滤后的有效算法归属（或 `'未分类'`），确保步骤 4 绝不出现任何非当前配置的目标分组；数据库仍保留原值并由 `staleNotice` 提示用户按需清理。
  4. `StepResultPanel.vue`：左侧栏分为上方「目标分组」（严格按 `categories` 顺序全部列出，0 命中显示 `0` 与 `.is-empty` 弱化态，切过去不弹回 `__all__`）与下方分隔区「待处理 / 不建组」（常驻 `'未分类'`，有数据时或激活时展示 `'未抓到视频'` / `'已注销'`）。

### D27｜开发者功能三步跨号迁移向导 + S1/S2/S3 三源统一 + 账户错位守护
- **背景**：跨号迁移原先仅支持零散 JSON 导入且不支持从 `bilifan/1` 算法推断分类、备份快照解析与在线直抓源账号，且顶栏与主流程在桌面/小号切换后缺乏源库归属错位提醒。
- **决策**：
  1. `TopStatusBar.vue` 按钮更名为「开发者功能」；新建 `packages/core/src/cross-account-source.ts` 统一 `S1`（当前工作台结果 `buildCloneSourceFromResults`）、`S2`（扩展/桌面 `bilifan/1` 包带 `classifyUp` 补算 + `bilifan-group-snapshot/1` 快照 + `bilifan-results` 结果解析）、`S3`（纯在线抓取当前登录账号 `captureOnlineCloneSource`，绝不写 `StoragePort`）；定义 `NO_CREATE_GROUP_NAMES = new Set(['未分类', '未抓到视频', '已注销', '默认分组'])`，禁止在目标号新建 `'默认分组'`。
  2. `useCrossAccount.ts` 独立持久化暂存键 `bf_clone_staged_source_v1` 至 `localStorage` 防切号刷新丢失，新增 `capturingSource`、`isSameAccount`（源号与目标号相同锁定禁跑）与 `selectCustomGroupsOnly`。
  3. `DevCrossAccountModal.vue` 重构为三步向导（① 准备源账号名单 → ② 确认目标账号并在线对比 → ③ 勾选分组并分批执行迁移），分组默认折叠成员芯片，达单批上限明确提示续传指引。
  4. 新建 `packages/ui/src/composables/useAccountGuard.ts` 承担存储账号追踪（`accountMismatch` 错位横幅与高危操作二次确认）与 `origGroupOptions` 计算，同步为 `WorkbenchApp.vue` 瘦身至 20,000 B 红线安全区内；全仓 `setBusyState` 唯一调用点仍严格保留在 `WorkbenchApp.vue` 聚合 `watch`（并接入 `crossAccount.capturingSource`）。
