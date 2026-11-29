<script setup lang="ts">
import { computed } from 'vue';
import { SCOPES } from '@bilifan/core';
import type { CrawlConfig, CrawlLogLine } from '../composables/useCrawler.js';

const props = defineProps<{
  config: CrawlConfig;
  stats: { ups: number; withVideos: number; videos: number; failed: number; noUpload: number; missingTids: number };
  planSummary: string;
  running: boolean;
  syncing: boolean;
  tidsRunning: boolean;
  otherBusy?: boolean;
  darkOverlay: boolean;
  supportsKeepAwake: boolean;
  progress: { done: number; total: number; ok: number; filled: number; fail: number; skipped: number; phase: string };
  tidsProgress: { done: number; total: number; ok: number; fail: number };
  logs: CrawlLogLine[];
  followingsTruncated?: boolean;
  followingsWarning?: string;
}>();

const anyBusy = computed(() => props.running || props.syncing || props.tidsRunning || Boolean(props.otherBusy));

const emit = defineEmits<{
  syncFollowings: [];
  startCrawl: [];
  stopCrawl: [];
  fillTids: [];
  clearCache: [];
  nextStep: [];
  'update:darkOverlay': [value: boolean];
}>();

const pct = computed(() => {
  if (!props.progress.total) return 0;
  return Math.min(100, Math.round((props.progress.done / props.progress.total) * 100));
});
</script>

<template>
  <section class="bf-panel">
    <div v-if="followingsTruncated && followingsWarning" class="bf-notice-bar bf-trunc-warn" role="alert">
      <span>⚠️ {{ followingsWarning }}</span>
    </div>

    <div class="bf-grid-2">
      <div class="bf-card">
        <div class="bf-card-head">
          <h2>抓取配置</h2>
          <span class="bf-muted">{{ planSummary }}</span>
        </div>

        <div class="bf-form-grid">
          <label class="bf-field bf-field-wide">
            <span>抓取范围</span>
            <select v-model="config.scope" :disabled="anyBusy">
              <option v-for="(label, key) in SCOPES" :key="key" :value="key">{{ label }}</option>
            </select>
          </label>

          <label class="bf-field">
            <span>抓取强度</span>
            <select v-model="config.mode" :disabled="anyBusy">
              <option value="lite">省流（约 4 请求/UP）</option>
              <option value="standard">标准（约 7 请求/UP）</option>
              <option value="full">完整（约 12 请求/UP）</option>
            </select>
          </label>

          <label class="bf-field">
            <span>请求速度</span>
            <select v-model="config.speed" :disabled="anyBusy">
              <option value="safe">保守（间隔 1.2s）</option>
              <option value="normal">标准（间隔 0.3s）</option>
              <option value="fast">较快（无额外间隔）</option>
            </select>
          </label>

          <label class="bf-field">
            <span>最近视频数</span>
            <input v-model.number="config.recentN" type="number" min="1" max="20" :disabled="anyBusy" />
          </label>

          <label class="bf-field">
            <span>热门视频数</span>
            <input v-model.number="config.hotN" type="number" min="1" max="20" :disabled="anyBusy" />
          </label>

          <label class="bf-field">
            <span>数量上限（0 为全部）</span>
            <input v-model.number="config.limit" type="number" min="0" max="5000" :disabled="anyBusy" />
          </label>

          <label class="bf-field">
            <span>缓存有效期</span>
            <select v-model.number="config.ttlHours" :disabled="anyBusy">
              <option :value="0">永久保存</option>
              <option :value="24">24 小时</option>
              <option :value="6">6 小时</option>
              <option :value="1">1 小时</option>
            </select>
          </label>
        </div>

        <label class="bf-check">
          <input v-model="config.withInfo" type="checkbox" :disabled="anyBusy" />
          同时抓取粉丝数与发布时间（默认开启，每 UP 多 1 请求）
        </label>
        <label class="bf-check">
          <input v-model="config.withTname" type="checkbox" :disabled="anyBusy" />
          补齐视频二级分区（较慢，建议优先使用下方「补分区」）
        </label>
      </div>

      <div class="bf-card">
        <div class="bf-card-head">
          <h2>本地数据概览</h2>
          <span class="bf-muted">结构化独立存储</span>
        </div>

        <div class="bf-stat-grid">
          <div class="bf-stat">
            <span class="bf-stat-label">已收录 UP</span>
            <strong class="bf-num">{{ stats.ups }}</strong>
          </div>
          <div class="bf-stat">
            <span class="bf-stat-label">已有视频</span>
            <strong class="bf-num">{{ stats.withVideos }}</strong>
          </div>
          <div class="bf-stat">
            <span class="bf-stat-label">视频总数</span>
            <strong class="bf-num">{{ stats.videos }}</strong>
          </div>
          <div class="bf-stat">
            <span class="bf-stat-label">失败 / 无投稿</span>
            <strong class="bf-num">{{ stats.failed }} / {{ stats.noUpload }}</strong>
          </div>
        </div>

        <div class="bf-actions-wrap">
          <button type="button" class="bf-btn" :disabled="anyBusy" @click="emit('syncFollowings')">
            {{ syncing ? '同步关注中…' : '重新拉取关注列表' }}
          </button>
          <button
            v-if="stats.missingTids > 0 && !tidsRunning"
            type="button"
            class="bf-btn"
            :disabled="anyBusy"
            @click="emit('fillTids')"
          >
            补分区分布（{{ stats.missingTids }}）
          </button>
          <button
            v-if="tidsRunning"
            type="button"
            class="bf-btn bf-btn-danger"
            @click="emit('stopCrawl')"
          >
            停止补分区（{{ tidsProgress.done }}/{{ tidsProgress.total }}）
          </button>
          <button type="button" class="bf-btn bf-btn-ghost" :disabled="anyBusy" @click="emit('clearCache')">清空本地缓存</button>
        </div>

        <p class="bf-hint">
          数据遵循 <code>bilifan/1</code> 跨端协议，可在扩展端、桌面端与移动端无损互导；特别关注（<code>-10</code>）照常参与抓取与写回。
        </p>
      </div>
    </div>

    <div class="bf-card">
      <div class="bf-card-head">
        <h2>抓取进度</h2>
        <div class="bf-actions-inline">
          <button
            v-if="supportsKeepAwake && running"
            type="button"
            class="bf-btn bf-btn-ghost"
            @click="emit('update:darkOverlay', true)"
          >
            暗屏省电
          </button>
          <button v-if="!running" type="button" class="bf-btn bf-btn-primary" :disabled="anyBusy" @click="emit('startCrawl')">开始抓取</button>
          <button v-else type="button" class="bf-btn bf-btn-danger" @click="emit('stopCrawl')">停止抓取</button>
          <button type="button" class="bf-btn" :disabled="stats.ups === 0" @click="emit('nextStep')">下一步：数据检查</button>
        </div>
      </div>

      <div class="bf-progress-wrap">
        <div class="bf-progress-track"><div class="bf-progress-bar" :style="{ width: `${pct}%` }"></div></div>
        <span class="bf-muted bf-num">{{ pct }}% · {{ progress.phase }}</span>
      </div>

      <div v-if="progress.total > 0" class="bf-mini-stats bf-num">
        <span>新抓成功 {{ progress.ok }}</span>
        <span>差集补抓 {{ progress.filled }}</span>
        <span>失败 {{ progress.fail }}</span>
        <span>已跳过 {{ progress.skipped }}</span>
      </div>

      <div v-if="logs.length" class="bf-logbox">
        <div v-for="line in logs.slice(0, 30)" :key="line.id" class="bf-log-line" :class="`is-${line.level}`">
          <span class="bf-log-time bf-num">{{ line.time }}</span>
          <span>{{ line.text }}</span>
        </div>
      </div>
    </div>

    <div v-if="darkOverlay" class="bf-dark-overlay" @click="emit('update:darkOverlay', false)">
      <div class="bf-dark-inner">
        <p class="bf-num">正在前台常亮抓取：{{ progress.done }} / {{ progress.total }}（{{ pct }}%）</p>
        <p class="bf-muted">{{ progress.phase }} · 点击任意位置恢复画面</p>
      </div>
    </div>
  </section>
</template>
