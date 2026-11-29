# 阶段 M6 架构设计与演进决策记录（D18–D23）

> 创建日期：2026-11-29  
> 基线：`96be9f8`（阶段 M5 闭环完成）  
> 实施节奏：拆分为 **M6-1（基线稳态与分类写回升级：D18/D19/D21/D23）** 与 **M6-2（网页端 AI `.json` 互导与跨账号克隆：D20/D22）** 两步独立验证与审查闭环。

---

## 一、已确定的决策（结论 + 理由）

### D18｜静态分区字典零请求回填 + 分区权重下调 + 抓取页瘦身说明
- **结论**：
  1. 新建 `packages/core/src/tid-map.ts`，收录 B 站传统一级/二级及新版常见分区 `TID_NAME_MAP`，导出 `resolveVideoTname(typeid, rawTname, upTids)`，依次尝试 `rawTname` → `upTids` 匹配 → 静态字典 `TID_NAME_MAP[typeid]` → `''`。
  2. `bili-api.ts` `spaceVideosInfo` 在归一化 `tlist` 后直接通过 `resolveVideoTname` 为每条视频零请求回填 `tname`；`fetch-up.ts` / `fill-up.ts` 调用 `videoView` 时优先读取 `info.tnameV2 || info.tname`。
  3. `classify.ts` 将分区权重 `W.tname` 由 `2.5` 下调为 `1.8`（`tag: 3.0 > tname: 1.8 > title: 1.5`），并在打分阶段即时对空 `v.tname` 回退调用 `resolveVideoTname` 解析，使存量老数据无需重抓即可生效。
  4. `StepCrawlPanel.vue` 移除冗余的「同时抓取粉丝数与发布时间」与慢速「补齐视频二级分区」两个复选框（`withInfo` 底层保持默认开启），并新增共用说明卡 `ModeExplainCard.vue` 直观对比三档抓取强度、预估请求数与耗时区间。
- **理由**：B 站近年持续弱化旧分区树且新版 `arc/search` 默认只给 `typeid` 与 `tlist`，零请求静态映射即可消除每视频 1 次 `videoView` 的巨大耗时，同时降低分区权重避免「综合/日常/生活」大分区误导混投 UP 的分类准确度。

### D19｜双队列分流限速 + 随机抖动与慢响应自适应退避（严保各档完整标签）
- **结论**：
  1. `Limiter`（`packages/core/src/limiter.ts`）扩展可选 `jitterRatio`（构造函数默认 `0` 保已有确定性单测，`BiliApi` 内默认开启 `0.3` 拟人随机抖动）与 `reportOutcome({ ms, risk })` 自适应惩罚延迟（响应 `> 2500ms` 或风控时指数递增惩罚间隔，快响应逐步衰减恢复）。
  2. `BiliApi` 拆分双限速队列：保留 `this.limiter` 保护高危 WBI 接口（`/x/space/wbi/arc/search`，`safe/normal` 并发 `1`、`fast` 并发 `2`）；新增 `this.lightLimiter` 专跑免 WBI 轻接口（`relationStat`、`videoTags` 等，并发 `safe:2 / normal:3 / fast:4`，基准间隔 `Math.max(90, Math.round(interval * 0.55))`）；`inpage-runtime.ts` `config` 指令同步联动两队列。
  3. 严格保持各档既定 `2 / 5 / 10` 个视频标签额度不缩水；`useCrawler.ts` 与 `useInspectActions.ts` 的 UP 间等待增加 `±30%` 抖动，且批量计划 `> 30` 个 UP 时每 25 个插入一次可中断微歇（`2.5s ~ 4.5s`）。
- **理由**：免 WBI 轻接口与 WBI 重接口的风控阈值差异明显，分流限速可在不削减标签采样质量的前提下明显缩短单 UP 总耗时，同时随机抖动与慢响应退避可有效降低大规模全量抓取触发 `-352/-412` 的概率。

### D20｜网页端大模型纯 `.json` 多片互导（严格模式 A）
- **结论**：支持将当前未分类 / 筛选 / 勾选 UP 导出为精简待分类 `.json`（按 `80 人/片` 拆片并附严谨禁止自造分类 Prompt），并将网页大模型返回的单/多份 `.json` 导入预览采纳；校验遵循严格模式 A，仅接受已有分类标准，非白名单未知分类一律拦截展示，不自动建类、不直写 B 站。（安排于 **M6-2** 实施）
- **理由**：在零后端、零强制 API Key 的约束下，允许用户安全借力网页端免费大模型处理跨领域长尾 UP，同时守住分类体系可控与写回隔离边界。

### D21｜写回前自动本地快照 + `.json` 备份导出复原（绝不删组）+ `-10,tagid` 保特关
- **结论**：
  1. 扩展 `ChannelPort.setGroup` 支持 `tagid: number | string | number[]`，`bili-api.ts` / `inpage-runtime.ts` 支持拼接英文逗号串（如 `"-10,207542"`）调用 `/x/relation/tags/addUsers`；`writeback-flow.ts` `runWriteback` 支持可选 `isSpecial`，在 `tagid > 0` 时对特别关注 UP 传入 `[-10, tagid]` 保留特别关注，全部写命令严格 `callOnce` 保持 0 重放；既有 `runUndo` / `countUndoable` 的 `-10` 跳过逻辑保持不变。
  2. 新建 `packages/core/src/group-snapshot.ts`，实现线上全量分组快照抓取（`captureOnlineGroupSnapshot`）、校验（`validateGroupSnapshot`）与复原（`restoreGroupSnapshot`：仅同名重建缺失原组并按原 `tagid` 与 `-10` 状态分批移回，**绝不调用任何删组接口**）；双端 `StoragePort` 新增 `getGroupSnapshots` / `saveGroupSnapshot`（保留最近 10 份，并为 `storage-sqlite.ts` 抽出 `sqlite-mappers.ts` 控制体积）。
  3. `WritebackDrawer.vue` 顶部嵌入 `SnapshotBackupBar.vue`（由 `useGroupSnapshots.ts` 驱动，禁调 `setBusyState`，忙态汇总进 `WorkbenchApp.vue` 唯一 `watch`），支持「导出线上分组备份 (.json)」与「从备份复原」，并在每次「执行写回」前自动拉取保存线上快照（抓取失败则直接中止写回）。
- **理由**：B 站关注分组覆盖写操作风险高，写前强制落地线上快照与零删组复原能力可彻底避免误操作不可逆损失，同时解决普通分组写回丢失 `-10` 特关的历史痛点。

### D22｜开发者模式：跨账号关注与分组克隆
- **结论**：顶栏新增可选「开发者」入口，支持外部载入另一账号的 `bilifan/1` 或分类结果 `.json`（不污染当前库）与当前账号线上差异对比，慢速（`1.8s–3.2s`）单次执行新关注写命令 `followUser`（纳入全链路 `WRITE_COMMANDS` 与 Rust `can_replay_command` 0 重放体系，遇 `22009` 日上限/风控立即中断保存断点）后建组迁移分组。（安排于 **M6-2** 实施）
- **理由**：满足多账号迁移/测试场景，同时通过单次写命令硬约束与断点续传隔离风险。

### D23｜部分分类（范围筛选 + 检查页勾选）与两级部分写回
- **结论**：
  1. `StepInspectPanel.vue` 增加 UP 行多选框、全选当前筛选、清空勾选与 `仅对所选 N 人去分类 →` 入口；`StepCategoryPanel.vue` 与 `useClassifier.ts` 新增「分类应用范围」（全部 / 仅未分类 / 按原 B 站分组含默认分组 `0` / 检查页勾选 UP），局部重算时仅更新目标 UP 并与已有 `baseResults` 合并。
  2. `UpCardList.vue` 与 `StepResultPanel.vue` 增加卡片「参与写回」复选框及当前筛选全选/取消快捷按钮（不改动分类归属）；`useWriteback.ts` 与 `WritebackDrawer.vue` 支持分组级复选框 + 组内展开成员勾选（`成员 M/N ▾`）与全选/全不选，实时重算 `fids`、`count`、`moveCount` 与 `canRun`。
- **理由**：千级关注用户日常常只需对新增关注或个别分组局部整理、分批试写回，两级细粒度勾选可大幅减少无效请求与误改范围。
