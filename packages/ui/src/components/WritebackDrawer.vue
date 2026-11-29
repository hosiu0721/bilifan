<script setup lang="ts">
import { ref } from 'vue';
import type { BiliRelationTag, GroupSnapshot, WritePlan } from '@bilifan/host-contract';
import { MAX_GROUPS } from '@bilifan/core';
import type { DrawerMemberItem } from '../composables/useWriteback.js';
import SnapshotBackupBar from './SnapshotBackupBar.vue';

const props = defineProps<{
  open: boolean;
  loading: boolean;
  busy: 'writeback' | 'undo' | null;
  otherBusy?: boolean;
  confirmed: boolean;
  existingGroups: BiliRelationTag[];
  plan: WritePlan | null;
  activeSpecialCount: number;
  undoCount: number;
  undoSpecial: number;
  logLines: string[];
  rowMembersMap?: Record<string, DrawerMemberItem[]>;
  rowCheckedMap?: Record<string, Set<number>>;
  snapshots?: GroupSnapshot[];
  snapshotBusy?: 'capture' | 'restore' | null;
  restoreLogs?: string[];
}>();

const emit = defineEmits<{
  close: [];
  'update:confirmed': [v: boolean];
  changeTarget: [category: string, value: string];
  toggleRow: [category: string, checked: boolean];
  toggleMember: [category: string, mid: number];
  selectAllPlan: [checked: boolean];
  exportBackup: [];
  restoreBackup: [snap: GroupSnapshot];
  importBackup: [];
  runWriteback: [];
  runUndo: [];
}>();

const expandedRows = ref<Set<string>>(new Set());

function toggleExpandRow(cat: string): void {
  const next = new Set(expandedRows.value);
  if (next.has(cat)) next.delete(cat);
  else next.add(cat);
  expandedRows.value = next;
}

function isDrawerBusy(): boolean {
  return Boolean(props.busy || props.snapshotBusy || props.otherBusy);
}
</script>

<template>
  <div v-if="open" class="bf-scrim" @click="!isDrawerBusy() && emit('close')"></div>
  <aside class="bf-drawer" :class="{ 'is-open': open }" :aria-hidden="!open">
    <header class="bf-drawer-head">
      <h2>写回 B 站关注分组</h2>
      <button type="button" class="bf-btn bf-btn-ghost" :disabled="isDrawerBusy()" @click="emit('close')">关闭</button>
    </header>

    <div class="bf-drawer-body">
      <SnapshotBackupBar
        :snapshots="snapshots ?? []"
        :busy="snapshotBusy ?? null"
        :disabled="!!busy || !!otherBusy"
        :restore-logs="restoreLogs ?? []"
        @export-backup="emit('exportBackup')"
        @restore-selected="emit('restoreBackup', $event)"
        @import-and-restore="emit('importBackup')"
      />

      <p v-if="loading" class="bf-muted">正在读取 B 站现有分组…</p>
      <template v-else-if="plan">
        <div class="bf-wb-summary bf-num">
          <span>本次移动 <strong>{{ plan.moveCount }}</strong> 人</span>
          <span>新建分组 <strong>{{ plan.willCreate.length }}</strong> 个</span>
          <span>写回后共 <strong>{{ plan.afterCount }}</strong> 组</span>
          <div class="bf-actions-inline" style="margin-left: auto">
            <button type="button" class="bf-btn bf-btn-xs" :disabled="isDrawerBusy()" @click="emit('selectAllPlan', true)">全选</button>
            <button type="button" class="bf-btn bf-btn-ghost bf-btn-xs" :disabled="isDrawerBusy()" @click="emit('selectAllPlan', false)">全不选</button>
          </div>
        </div>

        <p v-if="plan.overSoftLimit" class="bf-warn-text">
          写回后分组数（{{ plan.afterCount }}）高于经验软上限 {{ MAX_GROUPS }}，若建组被拒将在该处中断，已完成部分可撤销。
        </p>
        <p v-if="plan.invalidNames.length" class="bf-err-text">
          存在超长分组名（&gt;16 字）：{{ plan.invalidNames.join('、') }}，请改名或映射到已有分组。
        </p>
        <p v-if="activeSpecialCount > 0" class="bf-hint">
          包含 <strong>{{ activeSpecialCount }}</strong> 个「特别关注（-10）」UP，写回时将自动附带 -10 保留特别关注；撤销时系统仍会跳过特别关注标签，请知悉。
        </p>

        <div class="bf-map-list">
          <div v-for="row in plan.rows" :key="row.category" class="bf-map-block" :class="{ 'is-invalid': row.invalid }">
            <div class="bf-map-row">
              <div class="bf-map-left">
                <label class="bf-map-title-row">
                  <input
                    type="checkbox"
                    class="bf-row-check"
                    :checked="!row.skip"
                    :disabled="isDrawerBusy() || (rowMembersMap?.[row.category]?.length ?? row.count) === 0"
                    :aria-label="`勾选分组 ${row.category}`"
                    @change="emit('toggleRow', row.category, ($event.target as HTMLInputElement).checked)"
                  />
                  <strong>{{ row.category }}</strong>
                </label>
                <div class="bf-actions-inline">
                  <span class="bf-muted bf-num">
                    成员 {{ rowCheckedMap?.[row.category]?.size ?? row.count }}/{{ rowMembersMap?.[row.category]?.length ?? row.count }} 人{{ row.skip ? '（已跳过）' : '' }}
                  </span>
                  <button
                    v-if="(rowMembersMap?.[row.category]?.length ?? 0) > 0"
                    type="button"
                    class="bf-btn bf-btn-ghost bf-btn-xs"
                    @click="toggleExpandRow(row.category)"
                  >
                    {{ expandedRows.has(row.category) ? '收起成员 ▴' : '成员明细 ▾' }}
                  </button>
                </div>
              </div>
              <select
                :value="row.skip ? 'skip' : row.target"
                :disabled="isDrawerBusy()"
                @change="emit('changeTarget', row.category, ($event.target as HTMLSelectElement).value)"
              >
                <option value="skip">不写回</option>
                <option value="new">新建分组「{{ row.category }}」</option>
                <option v-for="g in existingGroups" :key="g.tagid" :value="String(g.tagid)">
                  → {{ g.name }}（{{ g.count }}）
                </option>
              </select>
            </div>

            <div v-if="expandedRows.has(row.category) && rowMembersMap?.[row.category]?.length" class="bf-map-members">
              <label v-for="m in rowMembersMap[row.category]" :key="m.mid" class="bf-member-chip">
                <input
                  type="checkbox"
                  :checked="rowCheckedMap?.[row.category]?.has(m.mid) ?? true"
                  :disabled="isDrawerBusy()"
                  @change="emit('toggleMember', row.category, m.mid)"
                />
                <span>{{ m.uname }}</span>
                <span v-if="m.special" class="bf-badge is-special">特关</span>
              </label>
            </div>
          </div>
        </div>

        <div v-if="logLines.length" class="bf-logbox bf-wb-log">
          <div v-for="(line, idx) in logLines" :key="idx" class="bf-log-line">{{ line }}</div>
        </div>
      </template>
    </div>

    <footer class="bf-drawer-foot">
      <label class="bf-check">
        <input
          type="checkbox"
          :checked="confirmed"
          :disabled="isDrawerBusy()"
          @change="emit('update:confirmed', ($event.target as HTMLInputElement).checked)"
        />
        我已核对映射，了解写操作单次执行不自动重放
      </label>
      <div class="bf-actions-between">
        <button
          type="button"
          class="bf-btn bf-btn-ghost"
          :disabled="isDrawerBusy() || undoCount === 0"
          @click="emit('runUndo')"
        >
          {{ busy === 'undo' ? '撤销中…' : `撤销上次写回（${undoCount}）` }}
        </button>
        <button
          type="button"
          class="bf-btn bf-btn-primary"
          :disabled="isDrawerBusy() || !confirmed || !plan?.canRun"
          @click="emit('runWriteback')"
        >
          {{ snapshotBusy === 'capture' ? '写前备份中…' : busy === 'writeback' ? '写回中…' : '执行写回' }}
        </button>
      </div>
      <p v-if="undoSpecial > 0" class="bf-muted">提示：上次撤销记录中有 {{ undoSpecial }} 个特别关注需手动处理。</p>
    </footer>
  </aside>
</template>
