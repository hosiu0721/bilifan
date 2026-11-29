<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { CategoryDef, ClassifyResult } from '@bilifan/host-contract';
import { useHost } from '../context/host.js';
import { useSemanticAssist } from '../composables/useSemanticAssist.js';
import UpIdentity from './UpIdentity.vue';

const props = defineProps<{
  results: ClassifyResult[];
  categories: CategoryDef[];
  notify: (msg: string, level?: 'info' | 'ok' | 'warn' | 'err') => void;
}>();

const emit = defineEmits<{
  changeCategory: [mid: number, category: string];
  openSpace: [mid: number];
}>();

const host = useHost();
const assist = useSemanticAssist(host.storage, props.notify);
const expanded = ref(false);

watch(
  [() => props.categories, () => props.results],
  () => {
    assist.pruneSuggestions(props.results, props.categories);
  },
  { deep: false }
);

const unclassifiedCount = computed(
  () => props.results.filter((r) => !r.manual && !r.gone && (!r.primary || r.primary === '未分类')).length
);

async function handleRun(): Promise<void> {
  await assist.requestSuggestions(props.results, props.categories, 20);
}

async function handleAdoptOne(mid: number): Promise<void> {
  await assist.adoptOne(mid, (id, cat) => emit('changeCategory', id, cat));
}

async function handleAdoptAll(): Promise<void> {
  await assist.adoptAll((id, cat) => emit('changeCategory', id, cat));
}
</script>

<template>
  <section class="bf-card bf-ai-box">
    <button
      type="button"
      class="bf-ai-toggle"
      :aria-expanded="expanded"
      @click="expanded = !expanded"
    >
      <span>
        <strong>AI 语义辅助（可选 BYOK）</strong>
        <span class="bf-muted"> · 待分类 {{ unclassifiedCount }} 人 · 默认关闭、密钥仅存本机</span>
      </span>
      <span class="bf-muted">{{ expanded ? '收起' : '展开' }}</span>
    </button>

    <div v-if="expanded" class="bf-ai-body">
      <div class="bf-form-grid">
        <label class="bf-field bf-field-wide">
          <span>OpenAI 兼容接口地址（仅允许 https:// 或本机 localhost / 127.0.0.1）</span>
          <input
            v-model="assist.cfg.endpoint"
            type="url"
            placeholder="https://api.openai.com/v1/chat/completions 或 http://localhost:11434/v1/chat/completions"
            @blur="assist.persistConfig()"
          />
        </label>
        <label class="bf-field">
          <span>模型名称</span>
          <input
            v-model="assist.cfg.model"
            type="text"
            placeholder="gpt-4o-mini / qwen2.5"
            @blur="assist.persistConfig()"
          />
        </label>
        <label class="bf-field">
          <span>API Key（仅存本机 localStorage，绝不随数据包导出）</span>
          <input
            v-model="assist.cfg.apiKey"
            type="password"
            autocomplete="off"
            placeholder="sk-..."
            @blur="assist.persistConfig()"
          />
        </label>
      </div>

      <div class="bf-actions-wrap">
        <button
          type="button"
          class="bf-btn bf-btn-primary"
          :disabled="assist.loading.value || unclassifiedCount === 0 || !categories.length"
          @click="handleRun()"
        >
          {{ assist.loading.value ? '分析中…' : `为未分类 UP 生成建议（最多 20 人）` }}
        </button>
        <button type="button" class="bf-btn bf-btn-ghost" :disabled="assist.loading.value" @click="assist.resetKey()">
          清除本机密钥
        </button>
        <button
          v-if="assist.suggestions.value.length"
          type="button"
          class="bf-btn"
          @click="handleAdoptAll()"
        >
          一键采纳全部（{{ assist.suggestions.value.length }}）
        </button>
      </div>

      <p v-if="assist.errorText.value" class="bf-err-text">{{ assist.errorText.value }}</p>

      <div v-if="assist.suggestions.value.length" class="bf-ai-list">
        <p class="bf-hint">以下建议仅在点选「采纳」后写入本地手动归属，绝不会自动写回 B 站：</p>
        <div v-for="item in assist.suggestions.value" :key="item.mid" class="bf-ai-row">
          <div class="bf-ai-info">
            <UpIdentity
              :mid="item.mid"
              :uname="item.uname"
              :face="item.face ?? ''"
              size="sm"
              @open-space="emit('openSpace', $event)"
            />
            <span class="bf-badge is-manual">{{ item.category }}</span>
            <span class="bf-muted bf-num">{{ Math.round(item.confidence * 100) }}%</span>
            <span class="bf-muted">{{ item.reason }}</span>
          </div>
          <div class="bf-actions-inline">
            <button type="button" class="bf-btn bf-btn-primary" @click="handleAdoptOne(item.mid)">采纳</button>
            <button type="button" class="bf-btn bf-btn-ghost" @click="assist.dismissOne(item.mid)">忽略</button>
          </div>
        </div>
      </div>
    </div>
  </section>
</template>
