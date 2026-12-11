<script setup lang="ts">
import { ref, watch } from 'vue';
import { MAX_NAME_LEN, PRESETS, type CandidateItem } from '@bilifan/core';
import type { CategoryDef, StoredAccountEntry } from '@bilifan/host-contract';
import type { ClassifyScope } from '../composables/useClassifier.js';
import type { CategoryBoardController } from '../composables/useCategoryBoard.js';
import { readUiPreferences, updateUiPreferences } from '../composables/uiPreferences.js';
import CandidateMergeBox from './CandidateMergeBox.vue';
import CategoryVisualBoard from './CategoryVisualBoard.vue';

export interface OrigGroupOption {
  tagid: number;
  label: string;
  count: number;
}

const props = withDefaults(
  defineProps<{
    catText: string;
    parsedCategories: CategoryDef[];
    overLenNames: string[];
    threshold: number;
    multi: boolean;
    classifyScope?: ClassifyScope;
    scopeOrigTag?: number;
    origGroupOptions?: OrigGroupOption[];
    selectedInspectCount?: number;
    scopeTargetStats?: { total: number; withVideos: number };
    otherAccounts?: StoredAccountEntry[];
    candidates: CandidateItem[];
    selectedGroups: string[];
    keepBase: boolean;
    staleNotice: { count: number; names: string[] };
    hasUps: boolean;
    initialTab?: 'manual' | 'auto' | 'preset';
    initialTextEditMode?: boolean;
    board?: CategoryBoardController;
  }>(),
  {
    initialTextEditMode: undefined,
  }
);

const emit = defineEmits<{
  'update:catText': [v: string];
  'update:threshold': [v: number];
  'update:multi': [v: boolean];
  'update:classifyScope': [v: ClassifyScope];
  'update:scopeOrigTag': [v: number];
  'update:selectedGroups': [v: string[]];
  'update:keepBase': [v: boolean];
  applyPresets: [names: string[]];
  fillExample: [];
  analyzeCandidates: [minCoverage: number];
  applyCandidates: [];
  mergeCandidates: [targetName: string];
  mergeCategories: [sourceNames: string[], targetName: string];
  deleteCategory: [name: string];
  clearCategories: [alsoClearManual: boolean];
  importGroups: [mode: 'merge' | 'replace'];
  importAccountCategories: [uid: number, mode: 'merge' | 'replace'];
  pruneStale: [];
  runClassify: [];
}>();

const tab = ref<'manual' | 'auto' | 'preset'>(props.initialTab ?? 'manual');
const textEditMode = ref(
  props.initialTextEditMode !== undefined
    ? Boolean(props.initialTextEditMode)
    : readUiPreferences().textEditMode
);
watch(textEditMode, (v) => {
  updateUiPreferences({ textEditMode: v });
});
const minCoverage = ref(2);
const minCoverageDirty = ref(false);
const pickedPresets = ref<string[]>(['游戏', '动画', '科技数码', '音乐', '美食', '生活']);
const selectedSourceUid = ref<number>(0);

watch(
  () => props.scopeTargetStats?.withVideos ?? 0,
  (cnt) => {
    if (minCoverageDirty.value) return;
    if (cnt > 0 && cnt < 10) minCoverage.value = 1;
    else if (cnt >= 10) minCoverage.value = 2;
  },
  { immediate: true }
);

watch(
  () => props.otherAccounts ?? [],
  (list) => {
    if (!list.length) {
      selectedSourceUid.value = 0;
      return;
    }
    if (!list.some((a) => a.mid === selectedSourceUid.value)) {
      selectedSourceUid.value = list[0]!.mid;
    }
  },
  { immediate: true, deep: true }
);

function togglePreset(name: string): void {
  if (pickedPresets.value.includes(name)) {
    pickedPresets.value = pickedPresets.value.filter((x) => x !== name);
  } else {
    pickedPresets.value = [...pickedPresets.value, name];
  }
}

function toggleCandidate(tag: string): void {
  const cur = props.selectedGroups;
  const next = cur.includes(tag) ? cur.filter((x) => x !== tag) : [...cur, tag];
  emit('update:selectedGroups', next);
}
</script>

<template>
  <section class="bf-panel">
    <div class="bf-card">
      <div class="bf-card-head">
        <h2>分类标准</h2>
        <span class="bf-muted">当前解析 {{ parsedCategories.length }} 个分类</span>
      </div>

      <div class="bf-scope-bar">
        <label class="bf-inline-field">
          <span>分类应用范围</span>
          <select
            :value="classifyScope ?? 'all'"
            aria-label="分类应用范围"
            @change="emit('update:classifyScope', ($event.target as HTMLSelectElement).value as ClassifyScope)"
          >
            <option value="all">全部 UP 主</option>
            <option value="unclassified">仅当前未分类 UP</option>
            <option value="orig-group">按原 B 站分组</option>
            <option value="selected">仅数据检查页勾选 UP（{{ selectedInspectCount ?? 0 }}）</option>
          </select>
        </label>

        <label v-if="classifyScope === 'orig-group'" class="bf-inline-field">
          <span>选择原分组</span>
          <select
            :value="scopeOrigTag ?? 0"
            aria-label="选择原 B 站分组"
            @change="emit('update:scopeOrigTag', Number(($event.target as HTMLSelectElement).value))"
          >
            <option v-for="opt in origGroupOptions ?? [{ tagid: 0, label: '默认分组 (0)', count: 0 }]" :key="opt.tagid" :value="opt.tagid">
              {{ opt.label }}（{{ opt.count }}）
            </option>
          </select>
        </label>

        <span v-if="scopeTargetStats" class="bf-pill bf-num">
          目标 {{ scopeTargetStats.total }} 个 UP（{{ scopeTargetStats.withVideos }} 人有视频）
        </span>

        <span class="bf-muted">
          提取候选标签与开始分类均作用于当前所选范围{{ (classifyScope ?? 'all') !== 'all' ? '（局部重算保持其余 UP 结果不变）' : '' }}。
        </span>
      </div>

      <div class="bf-tabs" role="tablist">
        <button type="button" class="bf-tab" :class="{ 'is-active': tab === 'manual' }" @click="tab = 'manual'">手动定义</button>
        <button type="button" class="bf-tab" :class="{ 'is-active': tab === 'auto' }" @click="tab = 'auto'">自动提取候选</button>
        <button type="button" class="bf-tab" :class="{ 'is-active': tab === 'preset' }" @click="tab = 'preset'">常用模板</button>
      </div>

      <div v-if="tab === 'manual'" class="bf-tabpane">
        <div class="bf-actions-between bf-manual-mode-bar">
          <span class="bf-muted">
            名称限 {{ MAX_NAME_LEN }} 字以内；拖拽卡片与词条即可整理分类，也可切换文本批量编辑。
          </span>
          <button
            type="button"
            class="bf-btn bf-btn-ghost bf-btn-xs"
            :aria-pressed="textEditMode"
            @click="textEditMode = !textEditMode"
          >
            {{ textEditMode ? '收起文本编辑' : '文本批量编辑模式' }}
          </button>
        </div>

        <div v-if="textEditMode" class="bf-text-edit-wrap">
          <textarea
            class="bf-textarea"
            rows="8"
            spellcheck="false"
            :value="catText"
            placeholder="游戏: 单机, 实况, 攻略, 原神&#10;科技数码: 手机, 评测, 装机&#10;美食&#10;生活: vlog, 日常, 旅行"
            @input="emit('update:catText', ($event.target as HTMLTextAreaElement).value)"
          ></textarea>
          <p class="bf-hint">
            每行一个分类，格式 <code>分类名: 关键词1, 关键词2</code>；不写关键词则按分类名匹配，与下方可视化卡片实时同步。
          </p>
        </div>

        <CategoryVisualBoard
          :categories="parsedCategories"
          :board="board"
          @delete-category="(name) => emit('deleteCategory', name)"
          @clear-categories="(alsoManual) => emit('clearCategories', alsoManual)"
          @merge-categories="(names, target) => emit('mergeCategories', names, target)"
        />

        <p v-if="overLenNames.length" class="bf-warn-text">
          以下分类名超过 {{ MAX_NAME_LEN }} 字，新建分组会被拦截：{{ overLenNames.join('、') }}
        </p>
      </div>

      <div v-else-if="tab === 'auto'" class="bf-tabpane">
        <div class="bf-actions-wrap">
          <label class="bf-inline-field">
            至少覆盖
            <input
              v-model.number="minCoverage"
              type="number"
              min="1"
              max="20"
              class="bf-num-sm"
              @input="minCoverageDirty = true"
            />
            个 UP
          </label>
          <button type="button" class="bf-btn" @click="emit('analyzeCandidates', minCoverage)">分析候选标签</button>
        </div>

        <div v-if="candidates.length" class="bf-chip-wall">
          <button
            v-for="cand in candidates"
            :key="cand.tag"
            type="button"
            class="bf-select-chip"
            :class="{ 'is-on': selectedGroups.includes(cand.tag) }"
            @click="toggleCandidate(cand.tag)"
          >
            <span>{{ cand.tag }}</span>
            <small class="bf-num">{{ cand.upCount }} UP</small>
          </button>
        </div>
        <p v-else class="bf-muted">点击「分析候选标签」从当前范围已抓取视频标签中按热度与覆盖度提取大类。</p>

        <CandidateMergeBox
          :selected-groups="selectedGroups"
          :existing-categories="parsedCategories"
          @merge-candidates="(name) => emit('mergeCandidates', name)"
        />

        <div class="bf-actions-between">
          <label class="bf-check">
            <input
              type="checkbox"
              :checked="keepBase"
              @change="emit('update:keepBase', ($event.target as HTMLInputElement).checked)"
            />
            保留现有分类，仅合并补充关键词
          </label>
          <button
            type="button"
            class="bf-btn bf-btn-primary"
            :disabled="!selectedGroups.length"
            @click="emit('applyCandidates'); tab = 'manual'"
          >
            应用所选候选（{{ selectedGroups.length }}）
          </button>
        </div>
      </div>

      <div v-else class="bf-tabpane">
        <div class="bf-chip-wall">
          <button
            v-for="p in PRESETS"
            :key="p.name"
            type="button"
            class="bf-select-chip"
            :class="{ 'is-on': pickedPresets.includes(p.name) }"
            @click="togglePreset(p.name)"
          >
            <span>{{ p.name }}</span>
            <small class="bf-num">{{ p.keywords.length }} 词</small>
          </button>
        </div>
        <div class="bf-actions-right">
          <button
            type="button"
            class="bf-btn bf-btn-primary"
            :disabled="!pickedPresets.length"
            @click="emit('applyPresets', pickedPresets); tab = 'manual'"
          >
            套用选中的模板（{{ pickedPresets.length }}）
          </button>
        </div>
      </div>

      <div class="bf-divider"></div>

      <div class="bf-actions-wrap">
        <span class="bf-muted">从 B 站现有分组导入：</span>
        <button type="button" class="bf-btn bf-btn-ghost" @click="emit('importGroups', 'merge')">合并导入</button>
        <button type="button" class="bf-btn bf-btn-ghost" @click="emit('importGroups', 'replace')">覆盖导入</button>
        <button type="button" class="bf-btn bf-btn-ghost" @click="emit('fillExample')">填入示例分类</button>
      </div>

      <div v-if="otherAccounts?.length" class="bf-actions-wrap bf-acct-copy-bar">
        <span class="bf-muted">从本机其他账号复制分类标准：</span>
        <select v-model.number="selectedSourceUid" aria-label="选择本机已存账号">
          <option v-for="acc in otherAccounts" :key="acc.mid" :value="acc.mid">
            {{ acc.uname || `UID ${acc.mid}` }}（UID {{ acc.mid }} · {{ acc.upCount }} UP）
          </option>
        </select>
        <button
          type="button"
          class="bf-btn bf-btn-ghost"
          :disabled="!selectedSourceUid"
          @click="emit('importAccountCategories', selectedSourceUid, 'merge')"
        >
          合并导入
        </button>
        <button
          type="button"
          class="bf-btn bf-btn-ghost"
          :disabled="!selectedSourceUid"
          @click="emit('importAccountCategories', selectedSourceUid, 'replace')"
        >
          覆盖导入
        </button>
      </div>

      <div v-if="staleNotice.count > 0" class="bf-notice-bar">
        <span>检测到 {{ staleNotice.count }} 条手动归属指向已不存在的分类（{{ staleNotice.names.join('、') }}）。</span>
        <button type="button" class="bf-btn" @click="emit('pruneStale')">清理失效归属</button>
      </div>

      <div class="bf-actions-between bf-classify-bar">
        <div class="bf-actions-wrap">
          <label class="bf-inline-field">
            置信度阈值
            <input
              type="range"
              min="10"
              max="90"
              :value="Math.round(threshold * 100)"
              @input="emit('update:threshold', Number(($event.target as HTMLInputElement).value) / 100)"
            />
            <strong class="bf-num">{{ threshold.toFixed(2) }}</strong>
          </label>
          <label class="bf-check">
            <input
              type="checkbox"
              :checked="multi"
              @change="emit('update:multi', ($event.target as HTMLInputElement).checked)"
            />
            允许副分类
          </label>
        </div>
        <button
          type="button"
          class="bf-btn bf-btn-primary"
          :disabled="!hasUps || !parsedCategories.length"
          @click="emit('runClassify')"
        >
          开始分类
        </button>
      </div>
    </div>
  </section>
</template>
