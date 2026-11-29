<script setup lang="ts">
import { computed } from 'vue';
import type { AccountInfo } from '@bilifan/host-contract';
import { UNCLASSIFIED, type CrossAccountPlan } from '@bilifan/core';
import type { CrossAccountLogLine } from '../composables/useCrossAccount.js';

const props = defineProps<{
  open: boolean;
  busy: boolean;
  loadingDiff: boolean;
  otherBusy?: boolean;
  sourceFormat: 'bilifan/1' | 'bilifan-results' | null;
  sourceAccount: { mid: number; uname: string } | null;
  targetAccount: AccountInfo | null;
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
  loadText: [text: string, filename: string];
  pickFile: [];
  refreshDiff: [];
  clearCheckpoint: [];
  toggleMember: [mid: number];
  toggleGroup: [category: string, checked: boolean];
  toggleAll: [checked: boolean];
  'update:syncSpecial': [val: boolean];
  'update:maxNewFollows': [val: number];
  startClone: [];
  pauseClone: [];
}>();

const modalLocked = computed(() => Boolean(props.busy || props.loadingDiff || props.otherBusy));

async function handleFileChange(ev: Event): Promise<void> {
  const input = ev.target as HTMLInputElement | null;
  const file = input?.files?.[0];
  if (!file) return;
  emit('loadText', await file.text(), file.name);
  if (input) input.value = '';
}
</script>

<template>
  <div v-if="open" class="bf-modal" role="dialog" aria-modal="true" aria-label="开发者模式：跨账号关注与分组克隆">
    <div class="bf-modal-card bf-dev-modal-card">
      <header class="bf-modal-head">
        <div>
          <h2>开发者模式：跨账号关注与分组克隆</h2>
          <p class="bf-muted">仅内存对比源导出文件，写命令严格单次执行（0 重放）</p>
        </div>
        <button type="button" class="bf-btn bf-btn-ghost" :disabled="modalLocked" @click="emit('close')">关闭</button>
      </header>

      <div class="bf-modal-body bf-dev-modal-body">
        <div class="bf-banner is-warn">
          <strong>⚠️ 仅面向多账号迁移与测试，请遵守 B 站关注频率限制。</strong>
          <span>每次新增关注间隔 1.8~3.2s 随机延迟；遇关注上限 (22009) 或风控 (-352/-412/-799) 立即停止并保存断点。</span>
        </div>

        <div class="bf-dev-toolbar">
          <label class="bf-btn bf-btn-ghost bf-file-btn" :class="{ 'is-disabled': modalLocked }">
            导入源账号 JSON
            <input type="file" accept=".json,application/json" hidden :disabled="modalLocked" @change="handleFileChange" />
          </label>
          <button type="button" class="bf-btn bf-btn-ghost" :disabled="modalLocked" @click="emit('pickFile')">
            系统选文件
          </button>
          <button
            type="button"
            class="bf-btn bf-btn-primary"
            :disabled="modalLocked || !plan"
            @click="emit('refreshDiff')"
          >
            {{ loadingDiff ? '正在拉取目标号…' : '对比目标账号在线状态' }}
          </button>
          <span v-if="targetAccount" class="bf-pill is-ok">
            目标号：{{ targetAccount.uname }} ({{ targetAccount.mid }})
          </span>
          <span v-else class="bf-pill">尚未读取目标账号</span>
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
            class="bf-btn bf-btn-ghost"
            :disabled="modalLocked"
            @click="emit('clearCheckpoint')"
          >
            清空已完成断点 ({{ doneCount }})
          </button>
        </div>

        <div v-if="plan" class="bf-dev-summary">
          <span class="bf-pill">源总计 {{ plan.summary.total }}</span>
          <span class="bf-pill is-warn">待新关注 {{ plan.summary.needFollow }}</span>
          <span class="bf-pill is-ok">已关注仅需归组 {{ plan.summary.groupOnly }}</span>
          <span class="bf-pill">断点已完成 {{ plan.summary.alreadyDone }}</span>
          <span v-if="sourceAccount?.mid" class="bf-muted">
            源账号：{{ sourceAccount.uname || sourceAccount.mid }} ({{ sourceFormat }})
          </span>
          <div class="bf-actions-inline">
            <button type="button" class="bf-btn bf-btn-ghost" :disabled="modalLocked" @click="emit('toggleAll', true)">全选</button>
            <button type="button" class="bf-btn bf-btn-ghost" :disabled="modalLocked" @click="emit('toggleAll', false)">全不选</button>
          </div>
        </div>

        <div v-if="plan" class="bf-dev-groups">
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
                  {{ UNCLASSIFIED.has(grp.category) ? '不新建分组 / 仅特关' : grp.existingTagid ? `目标已有 (#${grp.existingTagid})` : '将新建分组' }}
                </span>
              </div>
              <span class="bf-muted bf-num">
                新关注 {{ grp.needFollowCount }} · 仅归组 {{ grp.groupOnlyCount }} · 已完 {{ grp.doneCount }}
              </span>
            </div>
            <div class="bf-map-members">
              <label v-for="m in grp.members" :key="m.mid" class="bf-member-chip">
                <input
                  type="checkbox"
                  :disabled="busy || m.alreadyDone"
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
              :disabled="otherBusy || !plan || !targetAccount || !selectedCount"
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
