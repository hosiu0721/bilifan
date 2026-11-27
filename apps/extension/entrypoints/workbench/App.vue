<script setup lang="ts">
import { WorkbenchApp, provideHost } from '@bilifan/ui';
import { createDexieStorage } from '../../src/storage-dexie.js';
import { createExtensionChannel } from '../../src/channel-ext.js';
import { createExtensionPlatform } from '../../src/platform-ext.js';

provideHost({
  channel: createExtensionChannel(),
  storage: createDexieStorage(),
  platform: createExtensionPlatform(),
});
</script>

<template>
  <WorkbenchApp />
</template>
