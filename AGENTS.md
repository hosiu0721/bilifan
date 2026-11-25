# AGENTS.md — B站关注整理器（bilifan）

## 项目定位

双端共用核心引擎的 B 站关注自动分类与分组写回工具：
- `src/`：零宿主依赖的纯逻辑引擎（分类、分组计划、写回流程、风控策略、数据包导入导出）
- `app/`：Electron 桌面版（Node 本地服务 + 隐藏 BrowserWindow 数据通道 + 静态 UI）
- `ui/` + 根目录 `manifest.json`：MV3 Chrome/Edge 浏览器扩展版

## 开发守则

- 提交被文件大小钩子拒了，照报错把文件按功能拆小再提交。
- 写新函数、新规则前，先搜项目里有没有现成的。
- 同一个错犯两次以上，补进 `tools/validate.mjs` 或对应单测拦住，不要只加口头提醒。

## 项目特有的坑（铁律）

1. **`app/` 禁止静态引用 `../src/`**
   打包后 `app/` 内容摊平在 `app.asar` 根下，静态相对路径会直接崩。共享模块必须走 `pathToFileURL(join(SRC_DIR, ...))` 动态加载（`tools/validate.mjs` 已加护栏）。
2. **`src/bili-api.js` 与 `src/fetch-up.js` 必须零 `import`**
   `app/inject-contract.js` 会把它们和 `app/inpage.js` 拼进 IIFE 注入页面，只剥 `export` 不处理 `import`。
3. **写命令绝不自动重放**
   `createGroup` / `setGroup` 存在网络假失败（已落库但丢响应），重放会产生重复空组或错移。一律单次执行，失败即中断并报进度（见 `src/retry-policy.js` 与 `src/writeback-flow.js`）。
4. **主库只存视频摘要，本体在分片**
   `db.json`（`schemaVersion >= 3`）中每个 UP 只有 `videoCount` 等摘要字段，完整视频在 `videos/<mid>.json`。补抓/合并必须先 `store.getVideos(mid)`，绝不能拿摘要对象里的 `videos: undefined` 覆盖分片；判断「是否有视频」同时看 `videoCount` 与 `videos`。
5. **特别关注（`tagid = -10`）与默认分组（`0`）**
   - 特别关注与普通分组在 B 站并存，按设计**参与抓取与写回**，但撤销时无法自动恢复 `-10`（UI 需明确提示）。
   - 关注接口 `tag: []` 归一为默认分组 `0`；解析统一走 `src/portable.js:parseOrigTag`。
6. **业务规则单一出处**
   - 分组上限 / 组名长度：`src/plan.js`（`MAX_GROUPS`、`MAX_NAME_LEN`）
   - 风控码与不可重试码：`src/retry-policy.js`（`RISK_CODES`、`isRiskCode`、`canReplay`）
   - 抓取档位上限：`src/workplan.js`（`TAG_LIMIT_BY_MODE`、`normalizeTarget`）
   - 常用分类模板：`src/dict.js`（`PRESETS`）
   - 桌面 UI 通过 `GET /api/status` 的 `presets` / `limits` 读取，不再前端另写一份常量。
7. **单测全绿 ≠ 打包能启动**
   改过 `app/` 或 `src/` 后，除跑完 `tools/validate.mjs`、`tools/test-*.mjs` 和 `tools/smoke.mjs` 外，还需跑真打包探针验证 `app.asar` 模块图：
   `BF_OUT=<临时目录> ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ node app/build.mjs`
8. **Windows 批处理与评审报告**
   - 根目录 `.bat` 必须保持纯 ASCII + CRLF（GBK 终端下 UTF-8 中文会乱码）。
   - `docs/代码审查报告-*.md` 由独立审查流程维护；未明确要求时不要改动，提交时显式 `git add` 指定文件，禁止 `git add -A`。

## 文档路标

- [docs/接手说明.md](docs/接手说明.md)：完整目录结构、运行与发版方式
- [docs/技术方案.md](docs/技术方案.md)：抓取、分类、写回与分片存储设计
- [docs/代码审查报告-2026-11-12.md](docs/代码审查报告-2026-11-12.md)：历史审查问题与回归记录
