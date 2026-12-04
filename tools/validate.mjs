#!/usr/bin/env node
/**
 * validate.mjs — v2 跨端 Monorepo 架构护栏（由 `pnpm test` 与 CI 自动执行）
 *
 * 守护的核心不变式：
 *  1. plan.ts：MAX_GROUPS 不参与 canRun 判定，保持 overSoftLimit 软提示；
 *  2. retry-policy.ts：createGroup / setGroup 写命令永不重放；
 *  3. capabilities/bili-channel.json：仅授予 allow-bf-channel-reply 且锁死两个 B 站域名；
 *  4. capabilities/main-ui.json & mobile-ui.json：不包含桌面远端回包命令；
 *  5. BYOK 配置仅存本地 localStorage、endpoint 拦截公网 http://、portable.ts 不序列化 API Key；
 *  6. db.rs 强校验 stmt.readonly()；Android Kotlin 隐藏 WebView 严禁 View.GONE 与本地文件访问；
 *  7. 扩展/客户端元信息合法，且受管 v2 源码文件全部 <= 20,000 B（5,000 token）。
 */

import { readFileSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_BYTES, findOversizedFiles } from './check-file-size.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
let ok = 0;
let fail = 0;

function check(cond, msg) {
  if (cond) {
    console.log('✅', msg);
    ok++;
  } else {
    console.error('❌', msg);
    fail++;
  }
}

function read(rel) {
  return readFileSync(join(ROOT, rel), 'utf8');
}

function stripComments(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

function rustProdCode(src) {
  const idx = src.indexOf('#[cfg(test)]');
  return stripComments(idx >= 0 ? src.slice(0, idx) : src);
}

/* ---------------- 1. 核心业务规则不变式 ---------------- */
const planSrc = read('packages/core/src/plan.ts');
check(
  !/canRun\s*=\s*[^;\n]*overLimit/.test(planSrc) && !/canRun\s*=\s*[^;\n]*overSoftLimit/.test(planSrc),
  'plan.ts：分组上限（MAX_GROUPS）不参与 canRun 判定'
);
check(
  planSrc.includes('overSoftLimit') && planSrc.includes('MAX_GROUPS'),
  'plan.ts：保留 MAX_GROUPS 与 overSoftLimit 软提示语义'
);

const retrySrc = read('packages/core/src/retry-policy.ts');
check(
  retrySrc.includes("'createGroup'") &&
    retrySrc.includes("'setGroup'") &&
    retrySrc.includes("'followUser'") &&
    retrySrc.includes('WRITE_COMMANDS.has(cmd)'),
  'retry-policy.ts：WRITE_COMMANDS 包含 createGroup / setGroup / followUser 且 canReplay 强制拒绝重放'
);

const channelPolicyRs = rustProdCode(read('apps/client/src-tauri/src/channel_policy.rs'));
check(
  channelPolicyRs.includes('"createGroup" | "setGroup" | "followUser"') && channelPolicyRs.includes('return false;'),
  'channel_policy.rs：Rust 侧 can_replay_command 与 core 同步拒绝写命令重放（含 followUser）'
);
check(
  channelPolicyRs.includes('if (nonce !== CALL_NONCE) return;') && !channelPolicyRs.includes('getInvoke'),
  'channel_policy.rs：双凭据闭包错误 nonce 直接 return，禁止运行期回退 getInvoke'
);

/* ---------------- 2. Tauri Capabilities 最小权限物理隔离 ---------------- */
const biliCap = JSON.parse(read('apps/client/src-tauri/capabilities/bili-channel.json'));
check(
  Array.isArray(biliCap.permissions) &&
    biliCap.permissions.length === 1 &&
    biliCap.permissions[0] === 'allow-bf-channel-reply',
  'bili-channel.json：唯一仅授予 allow-bf-channel-reply 一项权限（零 DB/FS/Dialog 权限）'
);
const allowedRemote = new Set(biliCap?.remote?.urls ?? []);
check(
  allowedRemote.size === 2 &&
    allowedRemote.has('https://www.bilibili.com/*') &&
    allowedRemote.has('https://space.bilibili.com/*'),
  'bili-channel.json：remote.urls 严格锁死 www.bilibili.com 与 space.bilibili.com'
);

const mainCap = JSON.parse(read('apps/client/src-tauri/capabilities/main-ui.json'));
const mobileCap = JSON.parse(read('apps/client/src-tauri/capabilities/mobile-ui.json'));
check(
  !(mainCap.permissions ?? []).includes('allow-bf-channel-reply') &&
    !(mobileCap.permissions ?? []).includes('allow-bf-channel-reply') &&
    !(mobileCap.permissions ?? []).includes('allow-detect-legacy-store') &&
    !(mobileCap.permissions ?? []).includes('allow-load-legacy-bundle'),
  'main-ui.json 与 mobile-ui.json 遵守最小权限（不含远端回包；移动端不含桌面旧库迁移）'
);

/* ---------------- 3. 数据库只读守卫与桌面/Android 隔离 ---------------- */
const dbRs = read('apps/client/src-tauri/src/db.rs');
check(
  dbRs.includes('!stmt.readonly()') && dbRs.includes('TransactionBehavior::Immediate'),
  'db.rs：sql_select 强制 stmt.readonly() 校验，sql_batch 使用 Immediate 原子事务'
);

const kotlinChannel = stripComments(
  read('apps/client/src-tauri/plugins/bili-mobile/android/src/main/java/com/bilifan/mobile/BiliChannelWebView.kt')
);
check(
  kotlinChannel.includes('View.INVISIBLE') &&
    !kotlinChannel.includes('View.GONE') &&
    kotlinChannel.includes('userAgentString = DESKTOP_CHROME_UA'),
  'BiliChannelWebView.kt：使用 View.INVISIBLE 且设置桌面 Chrome UA（防 302 跳转 m.bilibili.com）'
);
check(
  kotlinChannel.includes('allowFileAccess = false') &&
    kotlinChannel.includes('allowContentAccess = false') &&
    kotlinChannel.includes('MIXED_CONTENT_NEVER_ALLOW') &&
    kotlinChannel.includes('MessageDigest.isEqual'),
  'BiliChannelWebView.kt：禁用本地文件/内容访问与混合内容，并采用常量时间密钥校验'
);

/* ---------------- 4. BYOK 密钥隔离与端点白名单 ---------------- */
const llmSrc = stripComments(read('packages/core/src/llm-assist.ts'));
const semanticSrc = stripComments(read('packages/ui/src/composables/useSemanticAssist.ts'));
const portableSrc = stripComments(read('packages/core/src/portable.ts'));
check(
  llmSrc.includes('validateByokEndpoint') && llmSrc.includes("protocol === 'https:'"),
  'llm-assist.ts：存在 validateByokEndpoint 强校验（仅允许 https:// 或本机回环）'
);
check(
  semanticSrc.includes('localStorage') && !semanticSrc.includes('setAccount') && !semanticSrc.includes('exportBundle'),
  'useSemanticAssist.ts：BYOK 密钥仅存本机 localStorage，不写入 StoragePort'
);
check(
  !/apiKey|bf_byok/i.test(portableSrc),
  'portable.ts：bilifan/1 导出协议不包含任何 BYOK 密钥字段'
);

/* ---------------- 5. 忙态单一写入源（M3-9 / M5） ---------------- */
const wbApp = stripComments(read('packages/ui/src/WorkbenchApp.vue'));
const useCrawlerSrc = stripComments(read('packages/ui/src/composables/useCrawler.ts'));
const useWritebackSrc = stripComments(read('packages/ui/src/composables/useWriteback.ts'));
const useInspectSrc = stripComments(read('packages/ui/src/composables/useInspectActions.ts'));
const useSnapSrc = stripComments(read('packages/ui/src/composables/useGroupSnapshots.ts'));
const useHostActSrc = stripComments(read('packages/ui/src/composables/useHostActions.ts'));
const useCrossSrc = stripComments(read('packages/ui/src/composables/useCrossAccount.ts'));
const useGuardSrc = stripComments(read('packages/ui/src/composables/useAccountGuard.ts'));
const crawlResumeSrc = stripComments(read('packages/ui/src/composables/crawlBatchResume.ts'));
const classifierHelperSrc = stripComments(read('packages/ui/src/composables/classifierHelpers.ts'));
const appSettingsSrc = stripComments(read('packages/ui/src/composables/useAppSettings.ts'));
const wbActionsSrc = stripComments(read('packages/ui/src/composables/useWorkbenchActions.ts'));
const crossStorageSrc = stripComments(read('packages/ui/src/composables/crossAccountStorage.ts'));
const webAiHelperSrc = stripComments(read('packages/ui/src/composables/webAiExportHelper.ts'));
const catBoardOpsSrc = stripComments(read('packages/ui/src/composables/categoryBoardOps.ts'));
const useCatBoardSrc = stripComments(read('packages/ui/src/composables/useCategoryBoard.ts'));
check(
  wbApp.includes('setBusyState') &&
    wbApp.includes('wbActions.anyTaskBusy') &&
    wbApp.includes('wbActions.busyTaskLabel') &&
    !useCrawlerSrc.includes('setBusyState') &&
    !useWritebackSrc.includes('setBusyState') &&
    !useInspectSrc.includes('setBusyState') &&
    !useSnapSrc.includes('setBusyState') &&
    !useHostActSrc.includes('setBusyState') &&
    !useCrossSrc.includes('setBusyState') &&
    !useGuardSrc.includes('setBusyState') &&
    !crawlResumeSrc.includes('setBusyState') &&
    !classifierHelperSrc.includes('setBusyState') &&
    !appSettingsSrc.includes('setBusyState') &&
    !wbActionsSrc.includes('setBusyState') &&
    !crossStorageSrc.includes('setBusyState') &&
    !webAiHelperSrc.includes('setBusyState') &&
    !catBoardOpsSrc.includes('setBusyState') &&
    !useCatBoardSrc.includes('setBusyState'),
  'UI 忙态：仅由 WorkbenchApp.vue 聚合单一处调用 setBusyState（含全量 composables 禁调检查）'
);

/* ---------------- 5.5 M5/M6 护栏（API 双队列、静态分区、分组快照单次无删组） ---------------- */
const biliApiSrc = stripComments(read('packages/core/src/bili-api.ts'));
const followSyncSrc = stripComments(read('packages/core/src/followings-sync.ts'));
const classifySrc = stripComments(read('packages/core/src/classify.ts'));
const writebackFlowSrc = stripComments(read('packages/core/src/writeback-flow.ts'));
const groupSnapSrc = stripComments(read('packages/core/src/group-snapshot.ts'));
const upIdSrc = read('packages/ui/src/components/UpIdentity.vue');
check(
  biliApiSrc.includes('dm_cover_img_str') &&
    !biliApiSrc.includes('card?.fans') &&
    biliApiSrc.includes('/x/web-interface/view/detail/tag') &&
    biliApiSrc.includes("tag_type === 'bgm'") &&
    biliApiSrc.includes('lightLimiter') &&
    biliApiSrc.includes('resolveVideoTname'),
  'bili-api.ts：补齐 dm_cover_img_str、删除 card.fans 误读、启用 view/detail/tag、双队列 lightLimiter 与静态分区回填'
);
check(
  classifySrc.includes('tname: 1.8') && classifySrc.includes('resolveVideoTname'),
  'classify.ts：分区权重下调至 1.8 并支持存量数据静态分区解析'
);
check(
  writebackFlowSrc.includes('callOnce') &&
    groupSnapSrc.includes('callOnce') &&
    !/\/x\/relation\/tag\/del/i.test(groupSnapSrc) &&
    !/deleteGroup/i.test(groupSnapSrc),
  'writeback-flow.ts & group-snapshot.ts：写命令保持 callOnce 单次执行，复原绝不调用任何删组接口'
);
check(
  portableSrc.includes('normalizeAvatarUrl') &&
    upIdSrc.includes('normalizeAvatarUrl') &&
    upIdSrc.includes('referrerpolicy="no-referrer"') &&
    !upIdSrc.includes('UID '),
  '头像与身份组件：全链路使用 normalizeAvatarUrl、no-referrer 且 UpIdentity 无 UID 文本'
);
check(
  followSyncSrc.includes('total < 2000') && followSyncSrc.includes('seen.size >= total'),
  'followings-sync.ts：保留 < 2000 且未截断稳态零额外请求分支'
);

const webAiSrc = stripComments(read('packages/core/src/web-llm-json.ts'));
const crossCoreSrc = stripComments(read('packages/core/src/cross-account.ts'));
check(
  !/\bfetch\s*\(|createGroup|setGroup|followUser|relation\/tags|relation\/modify/.test(webAiSrc),
  'web-llm-json.ts：严格纯本地转换，绝不调用写接口或网络请求'
);
check(
  crossCoreSrc.includes('callOnce') && !/setAccount|setFollowings|setUps|saveUpVideos/.test(crossCoreSrc),
  'cross-account.ts：写命令全部通过 callOnce 单次执行，且绝不写入宿主 StoragePort'
);

/* ---------------- 6. 宿主配置元信息与 v2 体积护栏 ---------------- */
const tauriConf = JSON.parse(read('apps/client/src-tauri/tauri.conf.json'));
check(
  Boolean(tauriConf.productName && tauriConf.identifier && /^\d+\.\d+\.\d+/.test(tauriConf.version)),
  `tauri.conf.json 元信息与版本号合法（v${tauriConf.version}）`
);
check(
  String(tauriConf?.app?.security?.csp ?? '').includes(
    "connect-src 'self' https: http://localhost:* http://127.0.0.1:* http://[::1]:*"
  ),
  'tauri.conf.json：CSP connect-src 与 BYOK 安全端点白名单（含 IPv6 [::1]）一致'
);

const wxtConf = read('apps/extension/wxt.config.ts');
check(
  wxtConf.includes("manifest_version") || wxtConf.includes('defineConfig'),
  'apps/extension/wxt.config.ts 扩展配置存在且结构正常'
);
check(
  existsSync(join(ROOT, 'packages/core/dist/inpage-bundle.iife.js')),
  'packages/core/dist/inpage-bundle.iife.js 页面通道构建产物存在'
);

const tracked = execFileSync('git', ['ls-files', '-c'], { cwd: ROOT, encoding: 'utf8' })
  .split(/\r?\n/)
  .filter(Boolean);
const oversized = findOversizedFiles(tracked, { rootDir: ROOT }).map(
  (item) => `${item.file} (${item.bytes} B)`
);
check(
  oversized.length === 0,
  oversized.length === 0
    ? `所有受管文件 <= ${MAX_BYTES.toLocaleString('en-US')} B`
    : `存在超限文件：${oversized.join(', ')}`
);

/* ---------------- 7. UI 样式层序与账号写入唯一出处护栏 ---------------- */
const responsiveCss = stripComments(read('packages/ui/src/styles/responsive.css'));
const importMatches = [...responsiveCss.matchAll(/@import\b[^;]*;/g)];
const firstBlockIdx = responsiveCss.indexOf('{');
const importsAtTop =
  importMatches.length === 0 ||
  (firstBlockIdx >= 0 && importMatches.every((m) => (m.index ?? 0) < firstBlockIdx));
const mediaToken = '@media (max-width: 767px)';
const mediaIdx = responsiveCss.lastIndexOf(mediaToken);
let mediaAtEnd = false;
if (mediaIdx >= 0) {
  const openIdx = responsiveCss.indexOf('{', mediaIdx);
  if (openIdx >= 0) {
    let depth = 0;
    let closeIdx = -1;
    for (let i = openIdx; i < responsiveCss.length; i++) {
      if (responsiveCss[i] === '{') depth++;
      else if (responsiveCss[i] === '}') {
        depth--;
        if (depth === 0) {
          closeIdx = i;
          break;
        }
      }
    }
    mediaAtEnd = closeIdx >= 0 && responsiveCss.slice(closeIdx + 1).trim() === '';
  }
}
check(
  importsAtTop && mediaAtEnd,
  'responsive.css：所有 @import 位于文件顶部且 @media (max-width: 767px) 位于文件末尾'
);

const setAccountWhitelist = new Set([
  'packages/ui/src/composables/useAccountGuard.ts',
  'packages/ui/src/composables/useCrawler.ts',
]);
const setAccountViolations = tracked.filter((rel) => {
  const norm = rel.replace(/\\/g, '/');
  if (!/^(?:packages|apps)\/.*\.(?:ts|tsx|js|mjs|vue)$/.test(norm)) return false;
  if (/(?:^|\/)tests\//.test(norm) || /\.test\.[^/]+$/.test(norm)) return false;
  if (/(?:^|\/)(?:dist|\.output|\.wxt|node_modules)\//.test(norm)) return false;
  if (!existsSync(join(ROOT, norm))) return false;
  const code = stripComments(read(norm));
  return /\bstorage\.setAccount\s*\(/.test(code) && !setAccountWhitelist.has(norm);
});
check(
  setAccountViolations.length === 0,
  setAccountViolations.length === 0
    ? 'storage.setAccount 仅出现在 useAccountGuard.ts 与 useCrawler.ts 白名单中'
    : `存在白名单外的 storage.setAccount 调用：${setAccountViolations.join(', ')}`
);

console.log(`\n结果：${ok} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
