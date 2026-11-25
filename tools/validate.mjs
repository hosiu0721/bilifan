// 静态校验：manifest 完整性 + DOM 引用一致性 + HTML 结构
import { readFileSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname, extname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => readFileSync(join(ROOT, p), 'utf8');

let pass = 0, fail = 0;
const ok = (name, cond, extra = '') => {
  cond ? pass++ : fail++;
  console.log(`${cond ? '✅' : '❌'} ${name}${cond ? '' : `  ${extra}`}`);
};

/* ---------- manifest ---------- */
const manifest = JSON.parse(read('manifest.json'));
ok('manifest 版本 3', manifest.manifest_version === 3);
ok('manifest 有 name/version', !!manifest.name && /^\d+\.\d+\.\d+$/.test(manifest.version));

const refs = [
  manifest.background?.service_worker,
  manifest.action?.default_popup,
  ...Object.values(manifest.action?.default_icon ?? {}),
  ...Object.values(manifest.icons ?? {}),
  ...(manifest.content_scripts ?? []).flatMap((c) => c.js ?? []),
  ...(manifest.web_accessible_resources ?? []).flatMap((r) => r.resources ?? []),
].filter(Boolean);

for (const r of refs) ok(`文件存在：${r}`, existsSync(join(ROOT, r)));

ok('content_scripts 覆盖 bilibili', (manifest.content_scripts ?? []).some((c) => (c.matches ?? []).some((m) => m.includes('bilibili'))));
ok('host_permissions 覆盖 bilibili', (manifest.host_permissions ?? []).some((h) => h.includes('bilibili')));
ok('web_accessible 暴露 bili-api.js', JSON.stringify(manifest.web_accessible_resources).includes('bili-api.js'));

/* ---------- HTML 结构 ---------- */
const html = read('ui/workbench.html');
const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
const dupIds = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
const dupes = dupIds.filter((id, i) => dupIds.indexOf(id) !== i);
ok('HTML 无重复 id', dupes.length === 0, `重复：${[...new Set(dupes)].join(',')}`);

for (const m of html.matchAll(/(?:href|src)="([^"]+)"/g)) {
  const p = m[1];
  if (/^(https?:|#|data:)/.test(p)) continue;
  ok(`HTML 引用存在：${p}`, existsSync(join(ROOT, 'ui', p)));
}

ok('workbench 用 module 脚本', /<script type="module" src="workbench\.js">/.test(html));
ok('声明了 UTF-8', /charset="utf-8"/i.test(html));

/* ---------- JS ↔ DOM 引用一致性 ---------- */
const wbFiles = [
  'ui/workbench.js',
  'ui/wb-core.js',
  'ui/wb-cache.js',
  'ui/wb-fetch.js',
  'ui/wb-classify.js',
  'ui/wb-writeback.js',
];
const jsFiles = [...wbFiles, 'ui/popup.js'];
const selectorIds = new Map();
for (const f of jsFiles) {
  const src = read(f);
  const found = new Set();
  for (const m of src.matchAll(/\$\('#([A-Za-z0-9_-]+)'\)/g)) found.add(m[1]);
  for (const m of src.matchAll(/getElementById\('([A-Za-z0-9_-]+)'\)/g)) found.add(m[1]);
  selectorIds.set(f, found);
}

const htmlOf = (f) => (f.includes('popup') ? read('ui/popup.html') : html);
// 抽屉/卡片等动态渲染的节点，其 id 写在 JS 模板字符串里，也算已定义
const dynamicIds = new Set(
  jsFiles.flatMap((f) => [
    ...[...read(f).matchAll(/\bid="([A-Za-z0-9_-]+)"/g)].map((m) => m[1]),
    ...[...read(f).matchAll(/\.id = '([A-Za-z0-9_-]+)'/g)].map((m) => m[1]),
  ])
);
for (const [f, ids] of selectorIds) {
  const doc = htmlOf(f);
  const docIds = new Set([...doc.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const missing = [...ids].filter((id) => !docIds.has(id) && !dynamicIds.has(id));
  ok(`${f} 引用的 DOM id 全部存在`, missing.length === 0, `缺失：${missing.join(', ')}`);
}

// 动态拼接的 id（如 #panel-N）单独确认
for (const n of [1, 2, 3]) ok(`panel-${n} 存在`, htmlIds.has(`panel-${n}`));

/* ---------- 事件绑定目标存在 ---------- */
const wb = wbFiles.map(read).join('\n');
const clicked = [...wb.matchAll(/\$\('#([A-Za-z0-9_-]+)'\)\.addEventListener/g)].map((m) => m[1]);
const notInHtml = [...new Set(clicked)].filter((id) => !htmlIds.has(id) && !dynamicIds.has(id));
ok('addEventListener 目标都存在', notInHtml.length === 0, `缺失：${notInHtml.join(', ')}`);

/* ---------- 关键安全/健壮性 ---------- */
ok('用户数据统一转义（存在 esc 函数）', /(?:export\s+)?const esc = /.test(wb) && wb.split('esc(').length > 20);
ok('写回前有二次确认复选框', /wbConfirm/.test(wb));
ok('写回按批次限速', /BATCH_SIZE/.test(wb) && /BATCH_DELAY/.test(wb));
// 分组数量上限没有权威常量（公开资料 10/15/16 都有），早先写死 10 当硬门槛，
// 结果把本来能建的分组判成"会失败"。这里锁住新语义，防止以后又被塞回 canRun。
const planSrc = read('src/plan.js');
const canRunLine = (planSrc.match(/canRun:[^\n]*/) ?? [''])[0];
ok('分组上限不参与 canRun 判定', !!canRunLine && !/MAX_GROUPS/.test(canRunLine));
ok('分组上限降级为软提示', /overSoftLimit:/.test(planSrc));
ok('CSRF 缺失会拦截', /csrf/.test(read('src/bili-api.js')));
ok('未登录会拦截', /isLogin/.test(read('src/bili-api.js')));
ok('无硬编码密钥', !/SESSDATA\s*=\s*['"][A-Za-z0-9%]/.test(wb + read('src/helper.js')));

/* ---------- 打包路径护栏 ---------- */
// app/ 的文件打包后摊平在 app.asar 根下，任何指向 ../src/ 的相对路径都会解析到
// resources/src/（不存在）—— server.js 顶层 import channel.js，于是启动即崩（N-13）。
// 共享模块必须走 pathToFileURL(join(SRC_DIR, ...)) 动态加载。
//
// 递归扫全目录，四种写法都算：
//   import x from '../src/a.js' / import '../src/a.js' / export ... from '../src/a.js'
//   createRequire(import.meta.url)('../src/a.js')
// 只判字面量：paths.js 用 join(__dirname, '..', 'src') 拼路径，不含 '../src/'，不会误伤。
{
  // 状态机剥注释：块注释、整行注释、行尾注释都剥掉，字符串与正则字面量保留
  // （路径在字符串里不能丢；正则里的引号或 // 也不能误触发字符串/注释状态，N-19）
  const REGEX_PRE_KW = new Set([
    'return', 'case', 'throw', 'in', 'instanceof', 'typeof', 'void', 'delete',
    'new', 'else', 'do', 'yield', 'await', 'of',
  ]);
  const REGEX_PRE_CH = new Set(['(', '[', '{', ',', ';', ':', '?', '=', '!', '&', '|', '^', '~', '+', '-', '*', '/', '%', '<', '>']);
  const isIdent = (ch) => /[A-Za-z0-9_$]/.test(ch);

  const stripComments = (src) => {
    let out = '';
    let state = null; // null | 'line' | 'block' | 'single' | 'double' | 'tpl' | 'regex'
    let inRegexClass = false;
    let canRegex = true; // 上一个有效词法单元之后出现 `/` 时，是否按正则字面量解析

    for (let i = 0; i < src.length; i++) {
      const c = src[i];
      const d = src[i + 1];

      if (state === 'line') {
        if (c === '\n') {
          state = null;
          out += c;
        }
        continue;
      }
      if (state === 'block') {
        if (c === '*' && d === '/') {
          state = null;
          i++;
        }
        continue;
      }
      if (state === 'regex') {
        out += c;
        if (c === '\\') {
          if (d !== undefined) {
            out += d;
            i++;
          }
          continue;
        }
        if (c === '\n') {
          // 正则字面量不能跨行；走到换行说明前面其实是除号，复位状态
          state = null;
          inRegexClass = false;
          canRegex = true;
          continue;
        }
        if (c === '[') inRegexClass = true;
        else if (c === ']') inRegexClass = false;
        else if (c === '/' && !inRegexClass) {
          state = null;
          canRegex = false;
        }
        continue;
      }
      if (state) {
        out += c;
        if (c === '\\') {
          out += d ?? '';
          i++;
          continue;
        }
        if ((state === 'single' && c === "'") || (state === 'double' && c === '"') || (state === 'tpl' && c === '`')) {
          state = null;
          canRegex = false;
        } else if (c === '\n' && state !== 'tpl') {
          // 单/双引号字符串不能跨行，遇换行复位
          state = null;
          canRegex = true;
        }
        continue;
      }

      if (c === '/' && d === '/') {
        state = 'line';
        i++;
        continue;
      }
      if (c === '/' && d === '*') {
        state = 'block';
        i++;
        continue;
      }
      if (c === '/' && canRegex) {
        state = 'regex';
        inRegexClass = false;
        out += c;
        continue;
      }
      if (c === "'") {
        state = 'single';
        out += c;
        continue;
      }
      if (c === '"') {
        state = 'double';
        out += c;
        continue;
      }
      if (c === '`') {
        state = 'tpl';
        out += c;
        continue;
      }

      if (isIdent(c)) {
        let j = i;
        while (j < src.length && isIdent(src[j])) j++;
        const word = src.slice(i, j);
        out += word;
        canRegex = REGEX_PRE_KW.has(word);
        i = j - 1;
        continue;
      }

      out += c;
      if (/\s/.test(c)) continue;
      if ((c === '+' && d === '+') || (c === '-' && d === '-')) {
        out += d;
        i++;
        canRegex = false;
      } else if (c === '=' && d === '>') {
        out += d;
        i++;
        canRegex = true;
      } else {
        canRegex = REGEX_PRE_CH.has(c);
      }
    }
    return out;
  };

  // 护栏自检（N-19）：确认正则含引号时的同行注释、正则含 // 后的真导入都能正确裁决
  const BAD_RE = /\.\.[\\/]+src\b/i;
  ok('护栏自检：正则含引号后的同行注释不误报', !BAD_RE.test(stripComments(`const re = /['"]/g; // 见 '../src/x.js'`)));
  ok('护栏自检：return 后的正则含引号不误报', !BAD_RE.test(stripComments(`return /['"]/; // '../src/x.js'`)));
  ok('护栏自检：正则含 // 不吞掉同行后面的真导入', BAD_RE.test(stripComments(`const u = /a[//]b/; import '../src/x.js';`)));
  ok('护栏自检：正则字符类里的 / 不提前结束正则', !BAD_RE.test(stripComments(`const r = /a[/]'b/; // '../src/x.js'`)));
  ok('护栏自检：除号后的同行注释正常剥离', !BAD_RE.test(stripComments(`const n = a / b; // '../src/x.js'`)));

  const EXT = new Set(['.js', '.mjs', '.cjs']);
  const bad = [];
  const walk = (dir, rel = '') => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const child = join(dir, e.name);
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(child, childRel);
      // 正斜杠和反斜杠都算，且允许转义后的双反斜杠（源码里写 '..\\src\\x.js' 时是两个）
      else if (EXT.has(extname(e.name).toLowerCase()) && BAD_RE.test(stripComments(readFileSync(child, 'utf8')))) {
        bad.push(childRel);
      }
    }
  };
  walk(join(ROOT, 'app'));
  ok('app/ 没有指向 ../src/ 的模块路径', bad.length === 0, bad.join(', '));
}

/* ---------- Electron 主进程结构护栏（P1-24 / P1-25 / P0-8） ---------- */
{
  const mainSrc = read('app/electron/main.js');
  const pathsSrc = read('app/paths.js');
  const buildSrc = read('app/build.mjs');
  ok('P1-24 IPC handler 注册带单次守卫（防 macOS activate 重复注册）', /let ipcRegistered = false/.test(mainSrc) && /if \(!ipcRegistered\)/.test(mainSrc));
  ok('P1-25 主进程异常兜底触发 emergencyFlush', /uncaughtException[\s\S]{0,160}emergencyFlush/.test(mainSrc));
  ok('P0-8 paths.js 导出 ICONS_DIR 且 build.mjs 打包复制 icons/', /export const ICONS_DIR\b/.test(pathsSrc) && /cpSync\([^\n]*'icons'/.test(buildSrc));
  ok('P0-8 主进程接入 ICONS_DIR 与 Tray / nativeImage 托盘初始化', /ICONS_DIR/.test(mainSrc) && /\bTray\b/.test(mainSrc) && /\bnativeImage\b/.test(mainSrc) && /new Tray\(/.test(mainSrc));
  ok(
    'P0-8 second-instance 通过 showMainWindow 调用 mainWin.show() 唤醒托盘隐藏窗口',
    /function showMainWindow[\s\S]{0,200}mainWin\.show\(\)/.test(mainSrc) && /app\.on\('second-instance'[\s\S]{0,160}(?:showMainWindow|mainWin\.show)\(/.test(mainSrc)
  );
  ok(
    'P0-8 quitForReal 禁用隐藏主窗、执行 shutdown 并销毁 tray',
    /async function quitForReal[\s\S]{0,360}setEnabled\(false\)[\s\S]{0,120}shutdown[\s\S]{0,160}tray\?\.destroy\(\)/.test(mainSrc)
  );
  ok(
    '主进程在 loadFile 之前绑定 mainWin（防首条 /api/status 被 assertMainSender 误拒）',
    mainSrc.indexOf('mainWin = win;') > 0 && mainSrc.indexOf('mainWin = win;') < mainSrc.indexOf('win.loadFile(')
  );
}

/* ---------- 双端一致性护栏（P1-10 / P1-12 / P1-13 / 阶段 36） ---------- */
{
  ok('P1-12 扩展工作台复用 retry-policy.js，不再私有定义 NO_RETRY', !/const NO_RETRY\s*=/.test(wb) && /NO_RETRY_CODES/.test(wb) && /isRiskCode/.test(wb));
  ok('P1-10 扩展工作台写回计划传入 primaryOf 走统一一对一裁决', /buildWritePlan\([^\n]*primaryOf/.test(wb));
  ok('P1-13 扩展工作台撤销接入共享层 runUndo / countUndoable / pruneUndoLog', /runUndo/.test(wb) && /countUndoable/.test(wb) && /pruneUndoLog/.test(wb));
  ok('阶段 36 server.js fetchUp 调用 ch.call 前剥离 AbortSignal', /stripFetchSignal\(opts\)/.test(read('app/server.js')));
  const helperSrc = read('src/helper.js');
  const bgSrc = read('src/background.js');
  ok('P2-12 helper.js 用 Object.hasOwn 查指令并校验 sender', /Object\.hasOwn\(commands/.test(helperSrc) && /sender\?\.id/.test(helperSrc));
  ok('P2-9 / P2-12 background.js 收窄通道域并校验 sender', /\^https:\\\/\\\/\(www\|space\)\\\.bilibili\\\.com\\\//.test(bgSrc) && /sender\?\.id/.test(bgSrc));
  ok('P2-16 双端 toast 管理内层 hide 定时器', /toastHideTimer/.test(read('app/ui/ui-core.js')) && /toastHideTimer/.test(wb));
  ok('P2-17 / P2-18 扩展版 CSS 含 [hidden] 规则且文案对齐软上限', /\[hidden\]\s*\{\s*display:\s*none\s*!important/.test(read('ui/workbench.css')) && !/最多\s*20\s*个分类/.test(html));
  ok('P2-21 清缓存同步清理 bf_undo 且 errorCode 已转义', /bf_undo/.test(read('ui/workbench.js')) && /esc\(u\.errorCode\)/.test(read('app/ui/ui-data.js')));
  ok('P2-1 双端会话恢复与结果刷新带版本/序号防竞态', /upsVersion/.test(wb) && /resultsReqId/.test(read('app/ui/ui-results.js')));
  ok('P2-7 store-io 原子写使用唯一临时文件名', /process\.pid/.test(read('app/store-io.js')) && /writeFileAtomic/.test(read('app/store.js')));
  ok('P2-10 helper.js diag 无裸 catch 吞关注列表取样错误', !/catch\s*\{\s*\}/.test(helperSrc.slice(helperSrc.indexOf('diag:'))));
  ok('P2-14 preload 校验 /api/ 前缀并传 method，main 校验主窗口来源', /startsWith\('\/api\/'\)/.test(read('app/electron/preload.cjs')) && /assertMainSender/.test(read('app/electron/main.js')));
  ok('P2-22 启动失败弹窗不暴露完整堆栈', !/showErrorBox\([^)]*stack/.test(read('app/electron/main.js')));
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
