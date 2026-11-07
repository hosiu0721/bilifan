import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
process.env.BF_DATA = process.cwd() + '/.rth';
const { handleApi } = await import(pathToFileURL(join(process.cwd(), 'app', 'server.js')).href);
try {
  const r = await handleApi('/api/assignments/prune', { dryRun: true });
  console.log('接口返回:', JSON.stringify(r));
} catch (e) {
  console.log('接口报错:', e.message, '| code', e.code);
}
const st = await handleApi('/api/status');
console.log('分类数:', (st.categories || []).length, '| 前几个:', (st.categories || []).slice(0, 3).map((c) => c.name).join(','));
