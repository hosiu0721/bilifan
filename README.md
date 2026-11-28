# B站关注整理器（bilifan v2）

按「最近 5 个视频 + 播放量最高 5 个视频」的标题、分区与标签，把已关注的 B 站 UP 主自动分类并写回 B 站关注分组。**纯本地运行、零自建后端、凭证不出本机**，支持 **浏览器扩展（Edge/Chrome MV3）+ 跨平台桌面端（Windows / macOS / Linux）+ Android 移动端（`.apk`）** 三端共用核心引擎与一套响应式 UI。

---

## 仓库结构（pnpm workspaces Monorepo）

```
packages/
  host-contract/    跨端契约（StoragePort / ChannelPort / PlatformPort / 类型定义）
  core/             零宿主依赖的 TypeScript 核心引擎 + Vite IIFE 页面内通道产物
  ui/               单套响应式 Vue 3 工作台（桌面宽屏双栏 / 移动窄屏单栏 + 可选 BYOK 语义辅助）
apps/
  extension/        WXT Manifest V3 浏览器扩展（Dexie IndexedDB）
  client/           Tauri v2 统一桌面 & Android 客户端（单文件 SQLite WAL + 内部 Android Kotlin 插件）
tools/
  validate.mjs      v2 架构不变式护栏脚本
  check-file-size.mjs  Git pre-commit 单文件 <= 20 KB 体积护栏
.github/workflows/
  release.yml       四端自动验证与打包流水线（Extension + Win/macOS/Linux + Android APK）
legacy/             已冻结归档的 v1 旧版（原生扩展 + Electron 桌面版，保留对照与老数据参考）
docs/               架构决策记录、技术选型评估、接手说明与历史评审记录
```

---

## 三端分工与核心能力

| 端形态 | 载体与体积 | 本地存储 | 适用场景 |
| --- | --- | --- | --- |
| **桌面客户端** | Tauri v2（Windows 单文件 ~5.5 MB） | 单文件 SQLite（WAL + Immediate 原子事务） | 上千关注全量抓取、系统托盘后台常驻、一键只读导入旧版 Electron `db.json` |
| **浏览器扩展** | WXT MV3（~330 KB） | IndexedDB（Dexie） | 即开即用、免安装客户端的轻量整理 |
| **Android 移动端** | Tauri v2 APK（~7.1 MB，API 24+） | 单文件 SQLite（WAL） | 移动端随手分类写回、前台常亮暗屏抓取、SAF 免权限导入导出 |

- **数据互通**：全端遵循 `schema: bilifan/1` 数据包协议，可在扩展、桌面、Android 间无损导入导出。
- **可选 BYOK 语义辅助**：结果页内置默认折叠的「AI 语义辅助（可选 BYOK）」面板，支持 OpenAI 兼容 `https://` 接口或本机 `http://localhost` / `127.0.0.1`（如 Ollama）；API Key 仅存本机 `localStorage`，绝不写入数据库或随数据包导出，所有 AI 建议需人工点选采纳，绝不自动触发 B 站写回。
- **特别关注（`tagid = -10`）**：照常参与抓取与写回（可与普通分组并存），撤销写回时自动跳过 `-10` 并明确提示。

---

## 快速开始（开发与构建）

前置环境：Node.js 22+（推荐 24/26）、pnpm 12+；构建桌面端需 Rust（Windows 需 MSVC 工具集）；构建 Android 需 JDK 21、Android SDK 36 与 NDK 27。

```bash
# 1. 安装工作区依赖
pnpm install

# 2. 全仓类型检查 + 全套单测（含核心/UI/真实 node:sqlite 与 v2 架构护栏）
pnpm run typecheck
pnpm test

# 3. 浏览器扩展开发 / 打包（产物在 apps/extension/.output/chrome-mv3/）
pnpm run dev:ext
pnpm run build:ext

# 4. 桌面客户端构建（需 Rust）
pnpm --filter @bilifan/client exec tauri build

# 5. Android APK 构建（需 JDK 21 + ANDROID_HOME + NDK_HOME + aarch64-linux-android）
pnpm --filter @bilifan/client exec tauri android init --ci
pnpm --filter @bilifan/client exec tauri android build --apk --target aarch64
```

详细工程约定与铁律见 [AGENTS.md](AGENTS.md) 与 [docs/接手说明.md](docs/接手说明.md)。
