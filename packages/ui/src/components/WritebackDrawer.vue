<script setup lang="ts">
import type { BiliRelationTag, WritePlan } from '@bilifan/host-contract';
import { MAX_GROUPS } from '@bilifan/core';

defineProps<{
  open: boolean;
  loading: boolean;
  busy: 'writeback' | 'undo' | null;
  confirmed: boolean;
  existingGroups: BiliRelationTag[];
  plan: WritePlan | null;
  activeSpecialCount: number;
  undoCount: number;
  undoSpecial: number;
  logLines: string[];
}>();

const emit = defineEmits<{
  close: [];
  'update:confirmed': [v: boolean];
  changeTarget: [category: string, value: string];
  runWriteback: [];
  runUndo: [];
}>();
</script>

<template>
  <div v-if="open" class="bf-scrim" @click="emit('close')"></div>
  <aside class="bf-drawer" :class="{ 'is-open': open }" :aria-hidden="!open">
    <header class="bf-drawer-head">
      <h2>写回 B 站关注分组</h2>
      <button type="button" class="bf-btn bf-btn-ghost" :disabled="!!busy" @click="emit('close')">关闭</button>
    </header>

    <div class="bf-drawer-body">
      <p v-if="loading" class="bf-muted">正在读取 B 站现有分组…</p>
      <template v-else-if="plan">
        <div class="bf-wb-summary bf-num">
          <span>本次移动 <strong>{{ plan.moveCount }}</strong> 人</span>
          <span>新建分组 <strong>{{ plan.willCreate.length }}</strong> 个</span>
          <span>写回后共 <strong>{{ plan.afterCount }}</strong> 组</span>
        </div>

        <p v-if="plan.overSoftLimit" class="bf-warn-text">
          写回后分组数（{{ plan.afterCount }}）高于经验软上限 {{ MAX_GROUPS }}，若建组被拒将在该处中断，已完成部分可撤销。
        </p>
        <p v-if="plan.invalidNames.length" class="bf-err-text">
          存在超长分组名（&gt;16 字）：{{ plan.invalidNames.join('、') }}，请改名或映射到已有分组。
        </p>
        <p v-if="activeSpecialCount > 0" class="bf-hint">
          包含 <strong>{{ activeSpecialCount }}</strong> 个「特别关注（-10）」UP，将一并写回；撤销时系统不会自动恢复特别关注标签，请知悉。
        </p>

        <div class="bf-map-list">
          <div v-for="row in plan.rows" :key="row.category" class="bf-map-row" :class="{ 'is-invalid': row.invalid }">
            <div class="bf-map-left">
              <strong>{{ row.category }}</strong>
              <span class="bf-muted bf-num">{{ row.count }} 人</span>
            </div>
            <select
              :value="row.skip ? 'skip' : row.target"
              :disabled="!!busy"
              @change="emit('changeTarget', row.category, ($event.target as HTMLSelectElement).value)"
            >
              <option value="skip">不写回</option>
              <option value="new">新建分组「{{ row.category }}」</option>
              <option v-for="g in existingGroups" :key="g.tagid" :value="String(g.tagid)">
                → {{ g.name }}（{{ g.count }}）
              </option>
            </select>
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
          :disabled="!!busy"
          @change="emit('update:confirmed', ($event.target as HTMLInputElement).checked)"
        />
        我已核对映射，了解写操作单次执行不自动重放
      </label>
      <div class="bf-actions-between">
        <button
          type="button"
          class="bf-btn bf-btn-ghost"
          :disabled="!!busy || undoCount === 0"
          @click="emit('runUndo')"
        >
          {{ busy === 'undo' ? '撤销中…' : `撤销上次写回（${undoCount}）` }}
        </button>
        <button
          type="button"
          class="bf-btn bf-btn-primary"
          :disabled="!!busy || !confirmed || !plan?.canRun"
          @click="emit('runWriteback')"
        >
          {{ busy === 'writeback' ? '写回中…' : '执行写回' }}
        </button>
      </div>
      <p v-if="undoSpecial > 0" class="bf-muted">提示：上次撤销记录中有 {{ undoSpecial }} 个特别关注需手动处理。</p>
    </footer>
  </aside>
</template>
