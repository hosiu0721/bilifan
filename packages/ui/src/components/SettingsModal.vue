<script setup lang="ts">
import { ref, watch } from 'vue';
import type {
  AccountInfo,
  ClosePreference,
  LegacyStoreInfo,
  StoredAccountEntry,
} from '@bilifan/host-contract';

const props = defineProps<{
  open: boolean;
  account: AccountInfo | null;
  channelOk: boolean;
  channelText: string;
  busy?: boolean;
  supportsLoginWindow?: boolean;
  loginBusy?: boolean;
  supportsTray?: boolean;
  closePref: ClosePreference;
  storedAccounts: StoredAccountEntry[];
  activeScopeUid: number;
  legacyInfo?: LegacyStoreInfo | null;
  legacyImporting?: boolean;
}>();

const emit = defineEmits<{
  close: [];
  login: [];
  switchAccount: [];
  switchStoredAccount: [uid: number];
  deleteStoredAccount: [uid: number];
  exportBundle: [];
  importBundle: [];
  importLegacy: [];
  openDiag: [];
  exportDiagLogs: [];
  openDev: [];
  'update:closePref': [pref: ClosePreference];
}>();

const switchConfirmOpen = ref(false);

watch(
  () => props.open,
  (isOpen) => {
    if (isOpen) switchConfirmOpen.value = false;
  }
);

function confirmSwitch(): void {
  switchConfirmOpen.value = false;
  emit('switchAccount');
}
</script>

<template>
  <div v-if="open" class="bf-modal" role="dialog" aria-modal="true" aria-label="设置">
    <div class="bf-modal-card bf-settings-card">
      <header class="bf-modal-head">
        <h2>设置</h2>
        <button type="button" class="bf-btn bf-btn-ghost" @click="emit('close')">关闭</button>
      </header>

      <div class="bf-modal-body bf-settings-body">
        <section class="bf-settings-section">
          <h3>账号与本地数据库</h3>
          <div class="bf-settings-row">
            <div>
              <strong>当前线上账号：</strong>
              <span>{{ account ? `${account.uname || '已登录账号'}（UID ${account.mid}）` : '未登录 B 站' }}</span>
              <span class="bf-muted"> · {{ channelText }}</span>
            </div>
            <div v-if="supportsLoginWindow" class="bf-actions-inline">
              <button
                v-if="!account"
                type="button"
                class="bf-btn bf-btn-primary bf-btn-xs"
                :disabled="!!busy || !!loginBusy"
                @click="emit('login')"
              >
                {{ loginBusy ? '等待登录…' : '扫码登录' }}
              </button>
              <button
                v-else
                type="button"
                class="bf-btn bf-btn-xs"
                :disabled="!!busy || !!loginBusy"
                @click="switchConfirmOpen = true"
              >
                {{ loginBusy ? '等待切换…' : '切换账号' }}
              </button>
            </div>
          </div>

          <div v-if="switchConfirmOpen" class="bf-notice-bar" role="alertdialog" aria-label="切换账号确认">
            <span>切换将退出当前 B 站登录态并打开干净扫码窗，当前账号本地数据已独立保存不会丢失。</span>
            <div class="bf-actions-inline">
              <button type="button" class="bf-btn bf-btn-primary bf-btn-xs" @click="confirmSwitch">确认切换</button>
              <button type="button" class="bf-btn bf-btn-ghost bf-btn-xs" @click="switchConfirmOpen = false">取消</button>
            </div>
          </div>

          <div class="bf-settings-subhead">本机已存账号库（{{ storedAccounts.length }}）</div>
          <div v-if="storedAccounts.length" class="bf-acct-list">
            <div v-for="acc in storedAccounts" :key="acc.mid" class="bf-acct-item">
              <div class="bf-acct-meta">
                <strong>{{ acc.uname || `UID ${acc.mid}` }}</strong>
                <span class="bf-muted bf-num">UID {{ acc.mid }} · {{ acc.upCount }} UP</span>
                <span v-if="acc.mid === activeScopeUid" class="bf-pill is-ok">当前激活</span>
              </div>
              <div class="bf-actions-inline">
                <button
                  type="button"
                  class="bf-btn bf-btn-ghost bf-btn-xs"
                  :disabled="!!busy || acc.mid === activeScopeUid"
                  @click="emit('switchStoredAccount', acc.mid)"
                >
                  切换查看
                </button>
                <button
                  type="button"
                  class="bf-btn bf-btn-ghost bf-btn-xs"
                  :disabled="!!busy"
                  @click="emit('deleteStoredAccount', acc.mid)"
                >
                  删除缓存
                </button>
              </div>
            </div>
          </div>
          <p v-else class="bf-muted">当前本机尚未建立分账号数据库缓存。</p>
        </section>

        <section class="bf-settings-section">
          <h3>数据管理</h3>
          <div class="bf-actions-wrap">
            <button type="button" class="bf-btn" @click="emit('exportBundle')">导出数据</button>
            <button type="button" class="bf-btn" :disabled="!!busy" @click="emit('importBundle')">导入数据</button>
            <button
              v-if="legacyInfo?.found"
              type="button"
              class="bf-btn bf-btn-ghost"
              :disabled="!!busy || !!legacyImporting"
              @click="emit('importLegacy')"
            >
              {{ legacyImporting ? '导入旧版中…' : `导入旧版数据${legacyInfo.upCount ? ` (${legacyInfo.upCount})` : ''}` }}
            </button>
          </div>
          <p class="bf-hint">包含已抓视频标签、分类标准与手动归属（<code>bilifan/1</code> 跨端通用）</p>
        </section>

        <section class="bf-settings-section">
          <h3>诊断、日志与开发者工具</h3>
          <div class="bf-actions-wrap">
            <button type="button" class="bf-btn" @click="emit('openDiag'); emit('close')">连接诊断</button>
            <button type="button" class="bf-btn" @click="emit('exportDiagLogs')">导出最近日志</button>
            <button type="button" class="bf-btn" @click="emit('openDev'); emit('close')">开发者功能</button>
          </div>
        </section>

        <section v-if="supportsTray" class="bf-settings-section">
          <h3>桌面窗口设置</h3>
          <div class="bf-close-pref-group" role="radiogroup" aria-label="点击关闭按钮时">
            <span class="bf-muted">点击关闭按钮时：</span>
            <label class="bf-check">
              <input
                type="radio"
                name="bf-close-pref"
                value="ask"
                :checked="closePref === 'ask'"
                @change="emit('update:closePref', 'ask')"
              />
              每次询问
            </label>
            <label class="bf-check">
              <input
                type="radio"
                name="bf-close-pref"
                value="minimize"
                :checked="closePref === 'minimize'"
                @change="emit('update:closePref', 'minimize')"
              />
              最小化到系统托盘
            </label>
            <label class="bf-check">
              <input
                type="radio"
                name="bf-close-pref"
                value="quit"
                :checked="closePref === 'quit'"
                @change="emit('update:closePref', 'quit')"
              />
              直接退出程序
            </label>
          </div>
        </section>
      </div>
    </div>
  </div>
</template>
