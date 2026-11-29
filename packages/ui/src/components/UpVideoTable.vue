<script setup lang="ts">
import { computed, ref } from 'vue';
import type { CategoryScore, TidStat, VideoItem } from '@bilifan/host-contract';

const props = defineProps<{
  videos: VideoItem[];
  tids?: TidStat[];
  topScore?: CategoryScore | null;
  loading?: boolean;
  error?: string | null;
  errorCode?: number | null;
}>();

const emit = defineEmits<{
  openVideo: [bvid: string];
}>();

const detailExpanded = ref(false);

const matchedMap = computed(() => {
  const m = new Map<string, { tags: Set<string>; tname: boolean; title: boolean }>();
  for (const mv of props.topScore?.matchedVideos ?? []) {
    const tags = new Set<string>();
    let tname = false;
    let title = false;
    for (const h of mv.hits ?? []) {
      if (h.type === 'tag') tags.add(h.text);
      else if (h.type === 'tname') tname = true;
      else if (h.type === 'title') title = true;
    }
    m.set(mv.bvid, { tags, tname, title });
  }
  return m;
});

const globalHitTags = computed(() => new Set(props.topScore?.matchedTags ?? []));

function fmtPlay(play: number): string {
  const n = Number(play) || 0;
  if (n >= 10000) return `${(n / 10000).toFixed(1)}万`;
  return String(n);
}

function fmtDate(pubdate: number): string {
  const sec = Number(pubdate) || 0;
  if (sec <= 0) return '-';
  const d = new Date(sec * 1000);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function isTagHit(bvid: string, tag: string): boolean {
  const hit = matchedMap.value.get(bvid);
  return Boolean(hit?.tags.has(tag) || globalHitTags.value.has(tag));
}

function isTnameHit(bvid: string): boolean {
  return Boolean(matchedMap.value.get(bvid)?.tname);
}

function isTitleHit(bvid: string): boolean {
  return Boolean(matchedMap.value.get(bvid)?.title);
}
</script>

<template>
  <div class="bf-vtable-wrap">
    <div v-if="error" class="bf-vtable-err">
      <strong v-if="errorCode != null" class="bf-num">错误码 {{ errorCode }}：</strong>
      <span>{{ error }}</span>
    </div>

    <div v-if="loading" class="bf-muted">正在加载视频明细…</div>
    <div v-else-if="!videos.length" class="bf-muted">暂无本地缓存的视频记录。</div>

    <template v-else>
      <div class="bf-vtable-bar">
        <span class="bf-muted bf-num">共 {{ videos.length }} 条视频</span>
        <button
          type="button"
          class="bf-btn bf-btn-ghost bf-btn-xs"
          :aria-expanded="detailExpanded"
          @click="detailExpanded = !detailExpanded"
        >
          {{ detailExpanded ? '收起分区与标签 ▴' : '分区与标签详情 ▾' }}
        </button>
      </div>

      <div v-if="detailExpanded && tids?.length" class="bf-vtable-tids">
        <span class="bf-muted">频道分布：</span>
        <span v-for="t in tids.slice(0, 6)" :key="t.tid || t.name" class="bf-tag bf-num">
          {{ t.name }} ({{ t.count }})
        </span>
      </div>

      <ul class="bf-vtable-list">
        <li v-for="v in videos" :key="v.bvid" class="bf-vtable-item">
          <div class="bf-vtable-row1">
            <button type="button" class="bf-video-title-btn" :title="v.title" @click="emit('openVideo', v.bvid)">
              {{ v.title || v.bvid }}
            </button>
            <div class="bf-vtable-meta bf-num">
              <span>播放 {{ fmtPlay(v.play) }}</span>
              <span>{{ fmtDate(v.pubdate) }}</span>
              <span class="bf-badge" :class="v.source === 'recent' ? 'is-manual' : ''">
                {{ v.source === 'recent' ? '最新' : '热门' }}
              </span>
            </div>
          </div>

          <div v-if="detailExpanded" class="bf-vtable-row2">
            <span class="bf-tname-badge" :class="{ 'is-hit': isTnameHit(v.bvid) }">
              {{ v.tname || '未记分区' }}
            </span>
            <span v-if="topScore && isTitleHit(v.bvid)" class="bf-hit-pill">
              标题命中「{{ topScore.name }}」
            </span>
            <span
              v-for="tag in v.tags"
              :key="tag"
              class="bf-tag"
              :class="{ 'is-hit': isTagHit(v.bvid, tag) }"
            >
              {{ tag }}
            </span>
            <span v-if="!v.tags?.length" class="bf-muted">无标签</span>
          </div>
        </li>
      </ul>
    </template>
  </div>
</template>
