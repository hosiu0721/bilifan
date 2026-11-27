import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const __dirname = fileURLToPath(new URL('.', import.meta.url));

/**
 * 构建零外部依赖的单文件 IIFE 页面通道脚本（dist/inpage-bundle.iife.js），
 * 取代旧版正则 stripEsm 字符串拼接，供 Tauri 桌面端与 Android 端直接注入同源 WebView。
 */
export default defineConfig({
  build: {
    outDir: resolve(__dirname, 'dist'),
    emptyOutDir: false,
    lib: {
      entry: resolve(__dirname, 'src/inpage-entry.ts'),
      name: 'BilifanInpage',
      formats: ['iife'],
      fileName: () => 'inpage-bundle.iife.js',
    },
    minify: false,
    target: 'es2020',
    rollupOptions: {
      output: {
        inlineDynamicImports: true,
      },
    },
  },
});
