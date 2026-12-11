# B 站关注整理器（bilifan v2）— 阶段 M9 交互修复与偏好持久化决策记录（D40–D43）

> 本文记录针对 `docs/问题记录5.txt` 四个问题的需求细问与定案，承接 [decisions-m8-ux-polish.md](./decisions-m8-ux-polish.md)（D28–D39）。

---

## 一、已确定决策（D40–D43）

### D40｜NSIS 安装器维持现状（D 盘安装失败当前不可复现）
- **背景**：用户反馈使用 `*-setup.exe` 安装到 `D:\BiliFollowing` 时曾提示无法安装（不确定是否与本机已有构建版有关），但当前已无法复现。
- **结论**：维持 `apps/client/src-tauri/tauri.conf.json` 中 `bundle.windows.nsis.installMode = "currentUser"` 现状，不做无依据的安装器改动。
- **理由**：当前问题不可复现，盲改安装模式（如切换为 `both` / `perMachine`）会引入额外的 UAC 提权流程与卸载/升级注册表路径差异，得不偿失。
- **排查留痕**：若后续再次复现，优先检查旧版/构建版是否仍在系统托盘后台运行（`bilifan-client.exe` 文件占用导致 NSIS 覆写失败），或目标目录存在只读/权限锁。

### D41｜网页版 AI 导出范围新增「全部 UP（不含已注销）」
- **背景**：`WebAiJsonBox.vue` 当前导出范围仅有「当前未分类」「当前筛选列表」「数据检查勾选」，缺少覆盖全部正常关注 UP 的选项。
- **结论**：
  1. 在导出范围下拉框中新增 `all` 选项（展示为「全部 UP（不含已注销，N）」），对应 `results.filter((r) => !r.gone)`。
  2. 首次默认选项维持「当前未分类」（`unclassified`）；用户切换后由 D43 偏好持久化自动记住。
- **理由**：排除已注销 UP 可避免无效 token 消耗与 AI 误分类；保留「当前未分类」作为首次默认值兼顾省流与高频场景，再通过持久化照顾习惯全量导出的用户。

### D42｜「清空全部分类」改用统一居中模态确认弹窗
- **背景**：`CategoryVisualBoard.vue` 与 `CategoryChipManager.vue` 的「清空全部分类」按钮均在顶部，但二次确认条渲染在列表最底部，分类较多时难以发现。
- **结论**：抽离独立的居中模态弹窗组件（如 `ClearCategoriesModal.vue`），卡片视图与标签/文本视图统一复用；弹窗提供遮罩、Esc/点遮罩关闭、明确风险提示与「同时清空本地手动修改过的分类归属与当前分类结果」勾选项，移除原先底部内联确认条。
- **理由**：清空全部分类属于高风险破坏性操作，居中模态弹窗不受滚动位置影响且视觉聚焦度最高，同时与现有 `CloseConfirmModal.vue` / `SettingsModal.vue` 交互风格一致。

### D43｜全局共享的本地 UI 偏好持久化（排除临时性 `limit`）
- **背景**：当前除关闭偏好、BYOK 配置与断点续传外，抓取强度（`mode`）等所有操作选项均只存在内存中，每次重启都会回归默认值。
- **结论**：
  1. 新增统一偏好持久化模块（如 `packages/ui/src/composables/uiPreferences.ts`），读写 `localStorage`（例如 `bf_ui_prefs_v1`，本机全局共享，不按 UID 隔离，且不随 `bilifan/1` 数据包导出）。
  2. 持久化范围覆盖三步常用偏好：
     - **步骤 1（抓取配置）**：`mode`（抓取强度）、`scope`（抓取范围）、`speed`（请求速度）、`recentN`、`hotN`、`ttlHours`、`withInfo`、`withTname`；**明确不持久化 `limit`（数量上限）**，重启后保持为 `0`。
     - **步骤 3（分类标准）**：`threshold`、`multi`、`classifyScope`（若上次为临时性 `selected` 或 `origTag`，启动回退为 `all`）、`keepBase`、`textEditMode`。
     - **步骤 4（结果页与网页 AI）**：`goneMode`、`sortBy`、`desc`、`exportScope`（若上次为临时性 `selected`，启动回退为 `unclassified`）、`shardSize`。
  3. 读取时对每个字段做白名单/范围校验与安全回退，避免脏数据或旧版本字段导致界面异常。
- **理由**：抓取强度、排序、分片上限等属于跨账号一致的个人使用习惯，全局共享体验最连贯；不持久化 `limit` 与临时勾选范围，可防止用户下次打开时误以为只能抓/导出极少数 UP。

---

## 二、暂未确定问题

- 无（D40–D43 均已定案；D40 待后续若复现再补充现场报错截图/日志）。
