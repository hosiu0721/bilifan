import { createApp } from 'vue';
import { HOST_KEY, WorkbenchApp } from '@bilifan/ui';
import '@bilifan/ui/styles';
import { createSqliteStorage, createTauriSqlDriver } from './storage-sqlite.js';
import { createTauriChannel } from './channel-tauri.js';
import { createTauriPlatform } from './platform-tauri.js';

const app = createApp(WorkbenchApp);
app.provide(HOST_KEY, {
  storage: createSqliteStorage(createTauriSqlDriver()),
  channel: createTauriChannel(),
  platform: createTauriPlatform(),
});
app.mount('#app');
