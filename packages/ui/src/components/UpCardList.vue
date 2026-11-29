<script setup lang="ts">
import { computed, inject, reactive, ref, watch } from 'vue';
import type { CategoryDef, ClassifyResult, TidStat, UpSummary, VideoItem } from '@bilifan/host-contract';
import { HOST_KEY } from '../context/host.js';
import UpIdentity from './UpIdentity.vue';
import UpVideoTable from './UpVideoTable.vue';

const props = defineProps<{
  items: ClassifyResult[];
  categories: CategoryDef[];
  ups?: UpSummary[];
  loadVideos?: (mid: number) => Promise<VideoItem[]>;
}>();

const emit = defineEmits<{
  changeCategory: [mid: number, category: string];
  openSpace: [mid: number];
  openVideo: [bvid: string];
}>();

const host = inject(HOST_KEY, null);
const PAGE_SIZE = 48;
const page = ref(1);
const expanded = ref<Set<number>>(new Set());
const loadingMids = ref<Set<number>>(new Set());
const videosMap = reactive<Record<number, VideoItem[]>>({});

const upMap = computed(() => {
  const m = new Map<number, UpSummary>();
  for (const u of props.ups ?? []) {
    m.set(u.mid, u);
  }
  return m;
});

const specialSet = computed(() => {
  const s = new Set<number>();
  for (const u of props.ups ?? []) {
    if (u.special || u.origTag === -10) s.add(u.mid);
  }
  return s;
});

const tidsMap = computed(() => {
  const m = new Map<number, TidStat[]>();
  for (const u of props.ups ?? []) {
    if (u.tids?.length) m.set(u.mid, u.tids);
  }
  return m;
});

interface CardMeta {
  text: string;
  isError: boolean;
  badge: { text: string; cls: string } | null;
}

const cardMetaMap = computed(() => {
  const m = new Map<number, CardMeta>();
  for (const item of props.items) {
    if (item.status !== 'nodata' && item.videoCount !== 0) {
      m.set(item.mid, { text: item.reason, isError: false, badge: null });
      continue;
    }
    const up = upMap.value.get(item.mid);
    if (up) {
      if (up.emptyKind === 'no-upload') {
        m.set(item.mid, { text: '确认无投稿（0 投稿）', isError: false, badge: { text: '确认无投稿', cls: '' } });
      } else if (up.status === 'fail') {
        const codePart = up.errorCode != null ? `（${up.errorCode}）` : '';
        const detail = up.error ? `：${up.error}` : '';
        m.set(item.mid, {
          text: `抓取失败${codePart}${detail}`,
          isError: true,
          badge: { text: '抓取失败', cls: 'is-err' },
        });
      } else {
        m.set(item.mid, {
          text: '尚未抓取视频数据，请先在抓取或数据检查页抓取',
          isError: false,
          badge: { text: '未抓取', cls: 'is-warn' },
        });
      }
      continue;
    }
    const text = item.reason || '尚未抓取视频数据，请先在抓取或数据检查页抓取';
    const isError = text.startsWith('抓取失败');
    m.set(item.mid, { text, isError, badge: isError ? { text: '抓取失败', cls: 'is-err' } : null });
  }
  return m;
});

const totalPages = computed(() => Math.max(1, Math.ceil(props.items.length / PAGE_SIZE)));
const visibleItems = computed(() => {
  const start = (page.value - 1) * PAGE_SIZE;
  return props.items.slice(start, start + PAGE_SIZE);
});

watch(
  () => props.items.length,
  () => {
    if (page.value > totalPages.value) page.value = 1;
  }
);

const fetchSeq = new Map<number, number>();

watch(
  () => props.ups,
  async () => {
    if (!expanded.value.size) return;
    await Promise.all([...expanded.value].map((mid) => fetchVideos(mid)));
  }
);

async function fetchVideos(mid: number): Promise<void> {
  const seq = (fetchSeq.get(mid) ?? 0) + 1;
  fetchSeq.set(mid, seq);
  const fetcher = props.loadVideos ?? ((id: number) => host?.storage.getVideos(id) ?? Promise.resolve([]));
  const next = new Set(loadingMids.value);
  next.add(mid);
  loadingMids.value = next;
  try {
    const list = await fetcher(mid);
    if (fetchSeq.get(mid) === seq) {
      videosMap[mid] = list;
    }
  } finally {
    if (fetchSeq.get(mid) === seq) {
      const done = new Set(loadingMids.value);
      done.delete(mid);
      loadingMids.value = done;
    }
  }
}

async function toggleVideos(mid: number): Promise<void> {
  const next = new Set(expanded.value);
  if (next.has(mid)) {
    next.delete(mid);
    expanded.value = next;
    return;
  }
  next.add(mid);
  expanded.value = next;
  if (!videosMap[mid]) {
    await fetchVideos(mid);
  }
}

function fmtFans(n: number | null | undefined): string {
  if (n == null) return '-';
  if (n >= 10000) return `${(n / 10000).toFixed(1)}万`;
  return String(n);
}
</script>

<template>
  <div>
    <div v-if="!visibleItems.length" class="bf-empty">当前筛选条件下没有匹配的 UP 主。</div>
    <div v-else class="bf-cards">
      <article v-for="item in visibleItems" :key="item.mid" class="bf-up-card" :data-mid="item.mid">
        <div class="bf-up-head">
          <UpIdentity
            :mid="item.mid"
            :uname="item.uname"
            :face="item.face"
            :special="specialSet.has(item.mid)"
            size="md"
            @open-space="emit('openSpace', $event)"
          />
          <div class="bf-badges">
            <span class="bf-badge" :class="{ 'is-manual': item.manual }">{{ item.primary || '未分类' }}</span>
            <span v-if="cardMetaMap.get(item.mid)?.badge" class="bf-badge" :class="cardMetaMap.get(item.mid)!.badge!.cls">
              {{ cardMetaMap.get(item.mid)!.badge!.text }}
            </span>
            <span v-if="item.manual" class="bf-badge is-warn">手动</span>
            <span v-if="item.scores[0]" class="bf-badge bf-num">{{ item.scores[0].conf.toFixed(2) }}</span>
          </div>
        </div>

        <p class="bf-up-reason" :class="{ 'bf-err-text': cardMetaMap.get(item.mid)?.isError }">
          {{ cardMetaMap.get(item.mid)?.text ?? item.reason }}
        </p>

        <div v-if="item.scores[0]?.matchedTags?.length" class="bf-hit-tags">
          <span v-for="tag in item.scores[0].matchedTags.slice(0, 5)" :key="tag" class="bf-tag">{{ tag }}</span>
        </div>

        <div class="bf-up-foot">
          <span class="bf-muted bf-num">视频 {{ item.videoCount ?? 0 }} · 粉丝 {{ fmtFans(item.fans) }}</span>
          <div class="bf-actions-inline">
            <button
              v-if="(item.videoCount ?? 0) > 0"
              type="button"
              class="bf-btn bf-btn-ghost bf-btn-xs"
              :aria-expanded="expanded.has(item.mid)"
              @click="toggleVideos(item.mid)"
            >
              {{ expanded.has(item.mid) ? '收起' : `展开视频明细（${item.videoCount ?? 0}）▾` }}
            </button>
            <select
              class="bf-cat-select"
              :value="item.manual ? (item.primary ?? '') : '__auto__'"
              @change="emit('changeCategory', item.mid, ($event.target as HTMLSelectElement).value)"
            >
              <option value="__auto__">恢复算法归属</option>
              <option v-for="c in categories" :key="c.name" :value="c.name">{{ c.name }}</option>
              <option value="未分类">未分类</option>
            </select>
          </div>
        </div>

        <div v-if="expanded.has(item.mid)" class="bf-card-videos">
          <UpVideoTable
            :videos="videosMap[item.mid] ?? []"
            :tids="tidsMap.get(item.mid)"
            :top-score="item.scores[0] ?? null"
            :loading="loadingMids.has(item.mid)"
            @open-video="emit('openVideo', $event)"
          />
        </div>
      </article>
    </div>

    <div v-if="totalPages > 1" class="bf-pager">
      <button type="button" class="bf-btn bf-btn-ghost" :disabled="page <= 1" @click="page -= 1">上一页</button>
      <span class="bf-muted bf-num">第 {{ page }} / {{ totalPages }} 页（共 {{ items.length }} 个）</span>
      <button type="button" class="bf-btn bf-btn-ghost" :disabled="page >= totalPages" @click="page += 1">下一页</button>
    </div>
  </div>
</template>
