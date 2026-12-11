<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { CategoryDef, ClassifyResult } from '@bilifan/host-contract';
import {
  buildWebAiPrompt,
  clampWebAiShardSize,
  parseWebAiImportFiles,
  UNCLASSIFIED,
  type WebAiImportInputFile,
} from '@bilifan/core';
import { useHost } from '../context/host.js';
import {
  buildFallbackUpRecord,
  buildWebAiShardFiles,
  exportWebAiShardsViaPlatform,
  type GeneratedShardItem,
} from '../composables/webAiExportHelper.js';
import {
  readUiPreferences,
  updateUiPreferences,
  type WebAiExportScope,
} from '../composables/uiPreferences.js';

const props = defineProps<{
  results: ClassifyResult[];
  filtered: ClassifyResult[];
  categories: CategoryDef[];
  selectedMids?: Set<number>;
  disabled?: boolean;
  notify: (msg: string, level?: 'info' | 'ok' | 'warn' | 'err') => void;
}>();

const emit = defineEmits<{
  applyBatch: [entries: Array<{ mid: number; category: string }>];
}>();

const host = useHost();
const initialPrefs = readUiPreferences();
const expanded = ref(false);
const exportScope = ref<WebAiExportScope>(initialPrefs.exportScope);
const shardSize = ref(initialPrefs.shardSize);

watch([exportScope, shardSize], ([nextScope, nextSize]) => {
  updateUiPreferences({
    exportScope: nextScope,
    shardSize: clampWebAiShardSize(nextSize),
  });
});
const exporting = ref(false);
const promptText = ref('');
const showPromptFallback = ref(false);
const copyFallbackText = ref('');
const generatedShards = ref<GeneratedShardItem[]>([]);
const importedFiles = ref<WebAiImportInputFile[]>([]);
const pasteText = ref('');

const allowedNames = computed(() =>
  props.categories.map((c) => c.name.trim()).filter((n) => n && !UNCLASSIFIED.has(n))
);

const allNonGoneCount = computed(() => props.results.filter((r) => !r.gone).length);

const scopeTargets = computed<ClassifyResult[]>(() => {
  if (exportScope.value === 'all') return props.results.filter((r) => !r.gone);
  if (exportScope.value === 'filtered') return props.filtered;
  if (exportScope.value === 'selected') {
    const picked = props.selectedMids ?? new Set<number>();
    return props.results.filter((r) => picked.has(r.mid));
  }
  return props.results.filter(
    (r) => !r.gone && (!r.primary || UNCLASSIFIED.has(r.primary))
  );
});

const estimatedShards = computed(() => {
  const count = scopeTargets.value.length;
  if (!count) return 0;
  return Math.ceil(count / clampWebAiShardSize(shardSize.value));
});

const preview = computed(() => {
  if (!importedFiles.value.length) return null;
  const known = new Map<number, string>();
  for (const r of props.results) known.set(r.mid, r.uname);
  return parseWebAiImportFiles(importedFiles.value, known, allowedNames.value);
});

async function prepareShards(): Promise<{ uid: number; upCount: number; files: GeneratedShardItem[] } | null> {
  if (!scopeTargets.value.length) {
    props.notify('当前导出范围内没有符合条件的 UP', 'warn');
    return null;
  }
  if (!allowedNames.value.length) {
    props.notify('请先设置至少一个有效分类名称', 'warn');
    return null;
  }
  const [stored, acc, scopeUid] = await Promise.all([
    host.storage.listUpsWithVideos(),
    host.storage.getAccount(),
    host.storage.getActiveAccountScope?.() ?? Promise.resolve(0),
  ]);
  const uid = Number(acc?.mid) > 0 ? Number(acc!.mid) : Number(scopeUid) || 0;
  const byMid = new Map(stored.map((u) => [u.mid, u]));
  const ups = scopeTargets.value.map((r) => byMid.get(r.mid) ?? buildFallbackUpRecord(r));
  const files = buildWebAiShardFiles({
    ups,
    allowedCategories: allowedNames.value,
    shardSize: shardSize.value,
    uid,
  });
  if (!files.length) {
    props.notify('没有可导出的 UP 记录', 'warn');
    return null;
  }
  generatedShards.value = files;
  return { uid, upCount: ups.length, files };
}

async function handlePreviewShards(): Promise<void> {
  const built = await prepareShards();
  if (built) {
    props.notify(`已生成 ${built.files.length} 个分片，可直接点下方按钮复制到剪贴板`, 'ok');
  }
}

async function copyShard(shard: GeneratedShardItem): Promise<void> {
  try {
    if (navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(shard.content);
      copyFallbackText.value = '';
      props.notify(`已复制第 ${shard.shardIndex} 片 JSON（共 ${shard.totalShards} 片）`, 'ok');
      return;
    }
  } catch {
    /* 降级展示文本框 */
  }
  copyFallbackText.value = shard.content;
  props.notify(`浏览器限制自动剪贴板，请在下方文本框全选复制第 ${shard.shardIndex} 片`, 'info');
}

async function handleExportShards(): Promise<void> {
  exporting.value = true;
  try {
    const built = await prepareShards();
    if (!built) return;
    const { uid, upCount, files } = built;
    const res = await exportWebAiShardsViaPlatform(host, files, uid);
    if (!res.canceled) {
      props.notify(`已导出 ${upCount} 位 UP（共 ${files.length} 个 JSON 分片）`, 'ok');
    }
  } catch (e) {
    props.notify(`导出分片失败：${(e as Error).message}`, 'err');
  } finally {
    exporting.value = false;
  }
}

async function handleCopyPrompt(): Promise<void> {
  const prompt = buildWebAiPrompt(allowedNames.value);
  promptText.value = prompt;
  try {
    if (navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(prompt);
      showPromptFallback.value = false;
      props.notify('已复制网页版大模型专属 Prompt，可直接粘贴到网页版 AI 对话框', 'ok');
      return;
    }
  } catch {
    /* 降级展示文本框 */
  }
  showPromptFallback.value = true;
  props.notify('浏览器限制自动剪贴板，请在下方文本框手动全选复制 Prompt', 'info');
}

async function handleFileInput(ev: Event): Promise<void> {
  const input = ev.target as HTMLInputElement | null;
  const files = input?.files ? [...input.files] : [];
  if (!files.length) return;
  const next: WebAiImportInputFile[] = [];
  for (const f of files) {
    next.push({ filename: f.name, text: await f.text() });
  }
  importedFiles.value = [...importedFiles.value, ...next];
  if (input) input.value = '';
  props.notify(`已追加 ${next.length} 个分片文件，请核对下方合法预览`, 'info');
}

async function handlePlatformPick(): Promise<void> {
  const picked = await host.platform.openJsonFile();
  if (picked.canceled || !picked.text) return;
  importedFiles.value = [
    ...importedFiles.value,
    { filename: picked.filename || `分片_${importedFiles.value.length + 1}.json`, text: picked.text },
  ];
  props.notify(`已追加文件「${picked.filename || 'JSON'}」`, 'info');
}

function handleAppendPaste(): void {
  const text = pasteText.value.trim();
  if (!text) return;
  importedFiles.value = [
    ...importedFiles.value,
    { filename: `粘贴片段_${importedFiles.value.length + 1}.json`, text },
  ];
  pasteText.value = '';
}

function clearImported(): void {
  importedFiles.value = [];
}

function handleAdopt(): void {
  const cur = preview.value;
  if (!cur || (!cur.accepted.length && !cur.skippedUnclassified.length)) return;
  const adoptCount = cur.accepted.length;
  const skipCount = cur.skippedUnclassified.length;
  if (adoptCount > 0) {
    emit(
      'applyBatch',
      cur.accepted.map((a) => ({ mid: a.mid, category: a.category }))
    );
  }
  importedFiles.value = [];
  if (skipCount > 0) {
    props.notify(`已采纳 ${adoptCount} 条具体分类，跳过 ${skipCount} 条仍为「未分类」（保留待后续规则分类）`, 'ok');
  } else {
    props.notify(`已采纳 ${adoptCount} 条具体分类到本地归属（未修改 B 站线上面板）`, 'ok');
  }
}
</script>

<template>
  <section class="bf-card bf-ai-box bf-webai-box">
    <button
      type="button"
      class="bf-ai-toggle"
      :aria-expanded="expanded"
      @click="expanded = !expanded"
    >
      <span>
        <strong>网页版 AI 纯 .json 分类助手</strong>
        <span class="bf-muted">
          （零 API Key · 严格模式 A：绝不自创分组名 · {{ scopeTargets.length }} 人待处理）
        </span>
      </span>
      <span class="bf-muted">{{ expanded ? '收起' : '展开使用 ChatGPT / DeepSeek / Claude' }}</span>
    </button>

    <div v-if="expanded" class="bf-ai-body">
      <div class="bf-webai-row">
        <label class="bf-field-inline">
          <span class="bf-muted">导出范围</span>
          <select v-model="exportScope">
            <option value="unclassified">当前未分类</option>
            <option value="all">全部 UP（不含已注销，{{ allNonGoneCount }}）</option>
            <option value="filtered">当前筛选列表（{{ filtered.length }}）</option>
            <option value="selected">数据检查勾选（{{ selectedMids?.size ?? 0 }}）</option>
          </select>
        </label>
        <label class="bf-field-inline">
          <span class="bf-muted">每片上限 (40~120)</span>
          <input v-model.number="shardSize" type="number" min="40" max="120" step="10" class="bf-num-sm" />
        </label>
        <span class="bf-pill">预计 {{ scopeTargets.length }} 人 · {{ estimatedShards }} 片</span>
      </div>

      <div class="bf-actions-inline bf-webai-actions">
        <button
          type="button"
          class="bf-btn bf-btn-primary"
          :disabled="exporting || !scopeTargets.length"
          @click="handleExportShards"
        >
          {{ exporting ? '正在打包…' : '导出待分类 JSON（分片下载）' }}
        </button>
        <button
          type="button"
          class="bf-btn bf-btn-ghost"
          :disabled="exporting || !scopeTargets.length"
          @click="handlePreviewShards"
        >
          生成分片预览（免存直复）
        </button>
        <button type="button" class="bf-btn bf-btn-ghost" @click="handleCopyPrompt">
          一键复制大模型 Prompt
        </button>
        <label class="bf-btn bf-btn-ghost bf-file-btn">
          导入回流 JSON（支持多文件）
          <input type="file" accept=".json,application/json" multiple hidden @change="handleFileInput" />
        </label>
        <button type="button" class="bf-btn bf-btn-ghost" @click="handlePlatformPick">从系统选文件追加</button>
        <button v-if="importedFiles.length" type="button" class="bf-btn bf-btn-ghost" @click="clearImported">
          清空已选 ({{ importedFiles.length }})
        </button>
      </div>

      <div v-if="generatedShards.length" class="bf-webai-copy-shards" role="region" aria-label="分片快捷复制">
        <span class="bf-muted">分片快捷复制：</span>
        <button
          v-for="s in generatedShards"
          :key="s.shardIndex"
          type="button"
          class="bf-btn bf-btn-xs"
          @click="copyShard(s)"
        >
          复制第 {{ s.shardIndex }} 片
        </button>
      </div>

      <div v-if="copyFallbackText" class="bf-webai-fallback">
        <div class="bf-muted">请手动全选复制分片内容：</div>
        <textarea :value="copyFallbackText" readonly rows="4" class="bf-webai-textarea"></textarea>
      </div>

      <div v-if="showPromptFallback" class="bf-webai-fallback">
        <div class="bf-muted">请手动全选复制以下 Prompt：</div>
        <textarea :value="promptText" readonly rows="5" class="bf-webai-textarea"></textarea>
      </div>

      <div class="bf-webai-paste">
        <textarea
          v-model="pasteText"
          rows="2"
          class="bf-webai-textarea"
          placeholder="也可直接粘贴网页版 AI 回复的 ```json 代码块，点击右侧追加"
        ></textarea>
        <button type="button" class="bf-btn bf-btn-ghost" :disabled="!pasteText.trim()" @click="handleAppendPaste">
          追加粘贴内容
        </button>
      </div>

      <div v-if="preview" class="bf-webai-preview">
        <div class="bf-webai-stats">
          <span class="bf-pill is-ok">合法具体分类 {{ preview.accepted.length }} 条</span>
          <span v-if="preview.skippedUnclassified.length" class="bf-pill">
            跳过「未分类」{{ preview.skippedUnclassified.length }} 条
          </span>
          <span v-if="preview.dedupedCount" class="bf-pill">已去重 {{ preview.dedupedCount }} 条</span>
          <span v-if="preview.rejectedUnknown.length" class="bf-pill is-warn">
            拦截非法分类 {{ preview.rejectedUnknown.length }} 条
          </span>
          <span v-if="preview.unknownMids.length" class="bf-pill">
            跳过未知 mid {{ preview.unknownMids.length }} 条
          </span>
        </div>

        <div v-if="preview.fileErrors.length" class="bf-banner is-err">
          <div v-for="fe in preview.fileErrors" :key="fe.filename">
            文件「{{ fe.filename }}」解析失败：{{ fe.error }}
          </div>
        </div>

        <div v-if="preview.rejectedUnknown.length" class="bf-banner is-warn">
          <strong>以下 AI 建议包含不存在于允许列表的分组，已拒绝采纳（严格模式 A 绝不自动建组）：</strong>
          <ul class="bf-webai-rej-list">
            <li v-for="rej in preview.rejectedUnknown.slice(0, 8)" :key="`${rej.mid}-${rej.category}`">
              {{ rej.uname }} ({{ rej.mid }}) → 「{{ rej.category }}」
            </li>
          </ul>
          <span v-if="preview.rejectedUnknown.length > 8" class="bf-muted">
            另有 {{ preview.rejectedUnknown.length - 8 }} 条已拦截…
          </span>
        </div>

        <div v-if="preview.accepted.length" class="bf-ai-list">
          <div v-for="item in preview.accepted.slice(0, 20)" :key="item.mid" class="bf-ai-item">
            <span>{{ item.uname }} ({{ item.mid }})</span>
            <span class="bf-tag is-primary">{{ item.category }}</span>
            <span class="bf-muted bf-ai-reason">{{ item.reason }}</span>
          </div>
          <div v-if="preview.accepted.length > 20" class="bf-muted">
            仅预览前 20 条，共 {{ preview.accepted.length }} 条合法结果等待采纳
          </div>
        </div>

        <div class="bf-actions-inline">
          <button
            type="button"
            class="bf-btn bf-btn-primary"
            :disabled="disabled || !preview.accepted.length"
            @click="handleAdopt"
          >
            一键采纳合法分类到本地 ({{ preview.accepted.length }})
          </button>
        </div>
      </div>
    </div>
  </section>
</template>
