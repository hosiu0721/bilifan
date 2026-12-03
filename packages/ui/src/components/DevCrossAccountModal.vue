<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { AccountInfo, StoredAccountEntry } from '@bilifan/host-contract';
import { NO_CREATE_GROUP_NAMES, type CloneSourceFormat, type CrossAccountPlan } from '@bilifan/core';
import type { CrossAccountLogLine } from '../composables/useCrossAccount.js';

const props = defineProps<{
  open: boolean;
  busy: boolean;
  loadingDiff: boolean;
  capturingSource?: boolean;
  otherBusy?: boolean;
  hasWorkbenchResults?: boolean;
  supportsLoginWindow?: boolean;
  storedAccounts?: StoredAccountEntry[];
  sourceFormat: CloneSourceFormat | null;
  sourceLabel?: string;
  sourceAccount: { mid: number; uname: string } | null;
  targetAccount: AccountInfo | null;
  hasFreshDiff?: boolean;
  isSameAccount?: boolean;
  lastQuotaStopped?: boolean;
  plan: CrossAccountPlan | null;
  selectedMids: Set<number>;
  selectedCount: number;
  doneCount: number;
  syncSpecial: boolean;
  maxNewFollows: number;
  logs: CrossAccountLogLine[];
  progress: {
    phase: '' | 'follow' | 'group';
    doneFollows: number;
    totalFollows: number;
    doneGroups: number;
    totalGroups: number;
    currentUname: string;
  };
}>();

const emit = defineEmits<{
  close: [];
  useResults: [];
  useStoredAccount: [uid: number];
  captureOnline: [];
  pickFile: [];
  clearSource: [];
  switchTarget: [];
  refreshDiff: [];
  clearCheckpoint: [];
  toggleMember: [mid: number];
  toggleGroup: [category: string, checked: boolean];
  toggleAll: [checked: boolean];
  selectCustomOnly: [];
  'update:syncSpecial': [val: boolean];
  'update:maxNewFollows': [val: number];
  startClone: [];
  pauseClone: [];
}>();

const expandedGroups = ref<Set<string>>(new Set());
const pickedStoredUid = ref<number>(0);

watch(
  () => props.storedAccounts ?? [],
  (list) => {
    if (!list.length) {
      pickedStoredUid.value = 0;
      return;
    }
    if (!list.some((a) => a.mid === pickedStoredUid.value)) {
      pickedStoredUid.value = list[0]!.mid;
    }
  },
  { immediate: true, deep: true }
);

const modalLocked = computed(() =>
  Boolean(props.busy || props.loadingDiff || props.capturingSource || props.otherBusy)
);

function toggleExpandGroup(category: string): void {
  const next = new Set(expandedGroups.value);
  if (next.has(category)) next.delete(category);
  else next.add(category);
  expandedGroups.value = next;
}
</script>

<template>
  <div v-if="open" class="bf-modal" role="dialog" aria-modal="true" aria-label="开发者功能：跨账号关注与分组克隆">
    <div class="bf-modal-card bf-dev-modal-card">
      <header class="bf-modal-head">
        <div>
          <h2>开发者功能：跨账号关注与分组克隆向导</h2>
          <p class="bf-muted">仅使用独立内存与暂存，绝不污染工作台本地库 · 写命令严格单次执行（0 重放）</p>
        </div>
        <button type="button" class="bf-btn bf-btn-ghost" :disabled="modalLocked" @click="emit('close')">关闭</button>
      </header>

      <div class="bf-modal-body bf-dev-modal-body">
        <div class="bf-banner is-warn">
          <strong>⚠️ 仅面向多账号迁移与测试，请遵守 B 站关注频率限制。</strong>
          <span>每次新增关注间隔 1.8~3.2s 随机延迟；遇关注上限 (22009) 或风控 (-352/-412/-799) 立即停止并保留断点。</span>
        </div>

        <!-- 步骤 ①：准备源账号名单 -->
        <section class="bf-dev-step">
          <div class="bf-dev-step-head">
            <strong>① 准备源账号名单</strong>
            <button v-if="plan" type="button" class="bf-btn bf-btn-ghost bf-btn-xs" :disabled="modalLocked" @click="emit('clearSource')">
              清空源名单
            </button>
          </div>
          <div class="bf-dev-toolbar">
            <button
              type="button"
              class="bf-btn bf-btn-ghost"
              :disabled="modalLocked || !hasWorkbenchResults"
              @click="emit('useResults')"
            >
              使用当前分类结果
            </button>
            <button type="button" class="bf-btn bf-btn-ghost" :disabled="modalLocked" @click="emit('captureOnline')">
              {{ capturingSource ? '正在抓取源账号…' : '抓取当前账号线上分组' }}
            </button>
            <button type="button" class="bf-btn bf-btn-ghost" :disabled="modalLocked" @click="emit('pickFile')">
              导入源 JSON 文件
            </button>
          </div>
          <div v-if="storedAccounts?.length" class="bf-dev-toolbar">
            <select v-model.number="pickedStoredUid" aria-label="选择本机已存源账号" :disabled="modalLocked">
              <option v-for="acc in storedAccounts" :key="acc.mid" :value="acc.mid">
                {{ acc.uname || `UID ${acc.mid}` }}（UID {{ acc.mid }} · {{ acc.upCount }} UP）
              </option>
            </select>
            <button
              type="button"
              class="bf-btn bf-btn-ghost"
              :disabled="modalLocked || !pickedStoredUid"
              @click="emit('useStoredAccount', pickedStoredUid)"
            >
              从本机账号库载入
            </button>
          </div>
          <div v-if="plan" class="bf-dev-meta-line">
            <span class="bf-pill is-ok">已就绪：{{ sourceLabel || sourceFormat }}（{{ plan.summary.total }} 位 UP）</span>
            <span v-if="sourceAccount?.mid" class="bf-muted">源账号：{{ sourceAccount.uname || sourceAccount.mid }} ({{ sourceAccount.mid }})</span>
          </div>
        </section>

        <!-- 步骤 ②：确认目标账号并在线对比 -->
        <section class="bf-dev-step">
          <div class="bf-dev-step-head">
            <strong>② 确认目标账号并在线对比</strong>
            <span class="bf-muted">
              {{ sourceAccount?.mid ? `${sourceAccount.uname || sourceAccount.mid}` : '源名单' }}
              →
              {{ targetAccount ? `${targetAccount.uname} (${targetAccount.mid})` : '未读取目标账号' }}
            </span>
          </div>
          <div class="bf-dev-toolbar">
            <button
              v-if="supportsLoginWindow"
              type="button"
              class="bf-btn bf-btn-ghost"
              :disabled="modalLocked"
              @click="emit('switchTarget')"
            >
              扫码切换目标账号
            </button>
            <button
              type="button"
              class="bf-btn bf-btn-primary"
              :disabled="modalLocked || !plan"
              @click="emit('refreshDiff')"
            >
              {{ loadingDiff ? '正在拉取目标号…' : '刷新对比目标账号' }}
            </button>
            <span v-if="targetAccount && hasFreshDiff" class="bf-pill is-ok">
              当前目标号：{{ targetAccount.uname }} ({{ targetAccount.mid }})
            </span>
            <span v-else-if="plan && !hasFreshDiff" class="bf-pill is-warn">
              尚未对比目标号在线状态，请点击「刷新对比目标账号」
            </span>
            <span v-else-if="targetAccount" class="bf-pill">
              当前登录号：{{ targetAccount.uname }} ({{ targetAccount.mid }})
            </span>
            <span v-else class="bf-pill">尚未读取目标账号</span>
          </div>
          <div v-if="isSameAccount" class="bf-banner is-err">
            <strong>源账号与当前目标账号相同（{{ targetAccount?.mid }}）</strong>
            <span>：同号迁移无意义，请先在浏览器/登录窗切换为目标账号后再刷新对比。</span>
          </div>
        </section>

        <!-- 步骤 ③：勾选分组并分批执行迁移 -->
        <section v-if="plan" class="bf-dev-step">
          <div class="bf-dev-step-head">
            <strong>③ 勾选分组并分批执行迁移</strong>
            <div class="bf-actions-inline">
              <button type="button" class="bf-btn bf-btn-ghost bf-btn-xs" :disabled="modalLocked" @click="emit('toggleAll', true)">全选</button>
              <button type="button" class="bf-btn bf-btn-ghost bf-btn-xs" :disabled="modalLocked" @click="emit('toggleAll', false)">全不选</button>
              <button type="button" class="bf-btn bf-btn-ghost bf-btn-xs" :disabled="modalLocked" @click="emit('selectCustomOnly')">仅选自定义分组</button>
            </div>
          </div>

          <div class="bf-dev-options">
            <label class="bf-field-inline">
              <span class="bf-muted">单批新增关注上限 (1~100)</span>
              <input
                :value="maxNewFollows"
                type="number"
                min="1"
                max="100"
                class="bf-num-sm"
                :disabled="modalLocked"
                @input="emit('update:maxNewFollows', Number(($event.target as HTMLInputElement).value))"
              />
            </label>
            <label class="bf-wb-check">
              <input
                :checked="syncSpecial"
                type="checkbox"
                :disabled="modalLocked"
                @change="emit('update:syncSpecial', ($event.target as HTMLInputElement).checked)"
              />
              <span>同步特别关注 (-10)</span>
            </label>
            <button
              v-if="doneCount > 0"
              type="button"
              class="bf-btn bf-btn-ghost bf-btn-xs"
              :disabled="modalLocked"
              @click="emit('clearCheckpoint')"
            >
              清空已完成断点 ({{ doneCount }})
            </button>
          </div>

          <div class="bf-dev-summary">
            <span class="bf-pill">源总计 {{ plan.summary.total }}</span>
            <span class="bf-pill is-warn">待新关注 {{ plan.summary.needFollow }}</span>
            <span class="bf-pill is-ok">已关注仅需归组 {{ plan.summary.groupOnly }}</span>
            <span class="bf-pill">断点已完成 {{ plan.summary.alreadyDone }}</span>
          </div>

          <div v-if="lastQuotaStopped" class="bf-banner is-warn">
            <strong>本批已按单批新增关注上限完成关注与归组</strong>
            <span>：其余成员已自动保留，直接再次点击「开始跨号迁移」即可从断点继续下一批。</span>
          </div>

          <div class="bf-dev-groups">
            <div v-for="grp in plan.groups" :key="grp.category" class="bf-map-block">
              <div class="bf-map-row">
                <div class="bf-map-left">
                  <label class="bf-wb-check">
                    <input
                      type="checkbox"
                      :disabled="modalLocked"
                      :checked="grp.members.some((m) => !m.alreadyDone && selectedMids.has(m.mid))"
                      @change="emit('toggleGroup', grp.category, ($event.target as HTMLInputElement).checked)"
                    />
                    <strong>{{ grp.category }}</strong>
                  </label>
                  <span class="bf-pill">
                    {{
                      NO_CREATE_GROUP_NAMES.has(grp.category)
                        ? '不新建分组 / 仅特关'
                        : grp.existingTagid
                          ? `目标已有 (#${grp.existingTagid})`
                          : '将新建分组'
                    }}
                  </span>
                </div>
                <div class="bf-actions-inline">
                  <span class="bf-muted bf-num">
                    新关注 {{ grp.needFollowCount }} · 仅归组 {{ grp.groupOnlyCount }} · 已完 {{ grp.doneCount }}
                  </span>
                  <button
                    type="button"
                    class="bf-btn bf-btn-ghost bf-btn-xs"
                    @click="toggleExpandGroup(grp.category)"
                  >
                    {{ expandedGroups.has(grp.category) ? '收起成员' : `展开成员 (${grp.members.length})` }}
                  </button>
                </div>
              </div>
              <div v-if="expandedGroups.has(grp.category)" class="bf-map-members">
                <label v-for="m in grp.members" :key="m.mid" class="bf-member-chip">
                  <input
                    type="checkbox"
                    :disabled="modalLocked || m.alreadyDone"
                    :checked="m.alreadyDone || selectedMids.has(m.mid)"
                    @change="emit('toggleMember', m.mid)"
                  />
                  <span>{{ m.uname }}</span>
                  <span class="bf-tag">{{ m.action === 'done' ? '已迁移' : m.action === 'group-only' ? '已关注' : '未关注' }}</span>
                  <span v-if="m.special" class="bf-tag is-warn">特关</span>
                </label>
              </div>
            </div>
          </div>
        </section>

        <div class="bf-dev-footer">
          <div class="bf-muted">
            <span v-if="busy && progress.phase === 'follow'">
              关注进度：{{ progress.doneFollows }}/{{ progress.totalFollows }}（{{ progress.currentUname }}）
            </span>
            <span v-else-if="busy && progress.phase === 'group'">
              归组进度：{{ progress.doneGroups }}/{{ progress.totalGroups }}（{{ progress.currentUname }}）
            </span>
            <span v-else>已选 {{ selectedCount }} 人等待跨号迁移</span>
          </div>
          <div class="bf-actions-inline">
            <button v-if="busy" type="button" class="bf-btn bf-btn-warn" @click="emit('pauseClone')">
              暂停并保存断点
            </button>
            <button
              v-else
              type="button"
              class="bf-btn bf-btn-primary"
              :disabled="modalLocked || isSameAccount || !plan || !targetAccount || !hasFreshDiff || !selectedCount"
              @click="emit('startClone')"
            >
              开始跨号迁移 ({{ selectedCount }})
            </button>
          </div>
        </div>

        <div v-if="logs.length" class="bf-logs bf-snap-log">
          <div v-for="line in logs" :key="line.id" :class="`bf-log-${line.level}`">
            [{{ line.time }}] {{ line.text }}
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
