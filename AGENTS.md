# AGENTS.md — B站关注整理器（bilifan v2）

## 项目定位

`pnpm workspaces` Monorepo 跨三端（浏览器扩展 + 桌面客户端 + Android 移动端）B 站关注自动分类与分组写回工具：
- `packages/host-contract/`：跨端契约（`StoragePort` / `ChannelPort` / `PlatformPort` / 公共类型）
- `packages/core/`：零宿主依赖的 TypeScript 纯逻辑引擎 + Vite IIFE 页面内通道产物（`dist/inpage-bundle.iife.js`）
- `packages/ui/`：单套响应式 Vue 3 工作台（含默认折叠的可选 BYOK 语义辅助面板）
- `apps/extension/`：WXT Manifest V3 浏览器扩展（Dexie IndexedDB）
- `apps/client/`：Tauri v2 统一桌面（Win/macOS/Linux）& Android 客户端（单连接 SQLite WAL + 内部 Kotlin 插件 `plugins/bili-mobile`）
- `legacy/`：已归档冻结的旧版 v1 代码（原生扩展 + Electron 桌面版），日常开发不修改

## 开发守则

- 所有受管 v2 源码文件严格保持 `≤ 20,000 B`（5,000 token）；提交被 `tools/check-file-size.mjs` 拒了，按职责拆小文件，严禁 `--no-verify`。
- 写新函数、新规则前，先搜 `packages/core` 与 `packages/ui` 有没有现成单一出处。
- 同一个错犯两次以上，补进 `tools/validate.mjs` 或对应单测拦住，不要只加口头提醒。

## 项目特有的坑（铁律）

1. **写命令绝不自动重放**
   `createGroup` / `setGroup` / `followUser` 存在网络假失败（已落库但丢响应），重放会产生重复空组、错移或误关注。全链路（`packages/core/src/retry-policy.ts`、`apps/client/src-tauri/src/channel_policy.rs`、`channel.rs`、`channel_android.rs`）一律单次执行，失败即中断并报进度；只读命令的 1 次重建重试统一收口于 Rust 通道层，前端 `channel-tauri.ts` 保持纯单次透传。
2. **双凭据闭包与 Capabilities 最小权限物理隔离**
   - 桌面隐藏通道 `capabilities/bili-channel.json` 仅授予 `allow-bf-channel-reply`，`remote.urls` 仅限 `https://www.bilibili.com/*` 与 `https://space.bilibili.com/*`；
   - 注入闭包错误 `nonce` 直接 `return` 不暴露 `REPLY_SECRET`，禁止运行期回退全局 invoke，并锁定 `__bfBridgeInstalled` / `__bfDispatch` 为不可写不可配置；
   - Android 隐藏子 `WebView` 必须挂载在同 Activity 且使用 `View.INVISIBLE`（严禁 `View.GONE`），所有 `WebView` / `Dialog` / `Window` 操作必须在 UI 主线程执行，禁用 `allowFileAccess` / `allowContentAccess` / 混合内容。
3. **单连接 SQLite WAL 与只读强校验**
   - 严禁改回多连接池分段事务；`apps/client/src-tauri/src/db.rs` 使用单连接 `Mutex<Connection>` + `TransactionBehavior::Immediate` 原子 `sql_batch`；
   - `sql_select` 必须通过 `stmt.readonly()`（`sqlite3_stmt_readonly`）拦住写型 `PRAGMA` / `DELETE` / `INSERT RETURNING`；
   - `saveUpVideos` 严格保留空视频覆盖保护（非明确 `no-upload` 绝不拿空数组清空已有视频）。
4. **特别关注（`tagid = -10`）与分组软上限**
   - 特别关注与普通分组并存，写回与快照复原以 `[-10, tagid]` 保留 `-10`，旧式撤销自动跳过 `-10`；特关判定与序列化统一走 `isSpecialUp` / `parseOrigTag` / `serializeOrigTag`。
   - `MAX_GROUPS = 16` 仅为 `overSoftLimit` 软提示，绝不参与 `canRun` 判定。
5. **BYOK 密钥隔离与忙态单一源**
   - BYOK 配置（`apiKey` / `endpoint` / `model`）仅存本机 `localStorage`，绝不写入 `StoragePort` 或随 `bilifan/1` 数据包导出；`endpoint` 仅允许 `https://` 或本机回环 `http://localhost` / `127.0.0.1`；AI 建议仅在人工点选采纳后写入手动归属，绝不自动写回 B 站。
   - `setBusyState` 全仓运行期仅由 `packages/ui/src/WorkbenchApp.vue` 聚合 `watch` 单一出处调用。
6. **评审报告与提交纪律**
   - `docs/代码审查报告-2026-11-12.md` 由独立审查流程维护；未明确要求时绝不改动，提交时显式 `git add -- <files>`，禁止 `git add -A`。

## 文档路标

- [README.md](README.md)：项目总览与快速构建命令
- [docs/接手说明.md](docs/接手说明.md)：v2 四端环境、测试体系与代码地图
- [docs/decisions-architecture.md](docs/decisions-architecture.md)：D1–D12 架构选型与阶段 M4 定案记录
- [docs/decisions-m6-upgrade.md](docs/decisions-m6-upgrade.md)：M6 跨端能力与交互升级决策记录
- [docs/decisions-m7-ux-fixes.md](docs/decisions-m7-ux-fixes.md)：M7 交互修复与稳健性决策记录
- [docs/decisions-m8-ux-polish.md](docs/decisions-m8-ux-polish.md)：M8 多账号隔离与交互打磨决策记录（D28–D39）
- [docs/代码审查报告-2026-11-12.md](docs/代码审查报告-2026-11-12.md)：历史审查与回归追踪（只读）
