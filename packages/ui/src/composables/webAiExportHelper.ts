import type { ClassifyResult, UpRecord } from '@bilifan/host-contract';
import {
  buildStoreZip,
  buildWebAiExportShards,
  formatExportFilename,
} from '@bilifan/core';
import type { HostEnv } from '../context/host.js';

/**
 * webAiExportHelper.ts — D37/D38 网页 AI 分片构造与单次目录/ZIP 批量导出辅助（绝不调用 setBusyState）
 */

export interface GeneratedShardItem {
  shardIndex: number;
  totalShards: number;
  filename: string;
  content: string;
}

export function buildFallbackUpRecord(r: ClassifyResult): UpRecord {
  const vc = r.videoCount ?? 0;
  return {
    mid: r.mid,
    uname: r.uname,
    face: r.face,
    sign: '',
    origTag: 0,
    special: false,
    videoCount: vc,
    status: vc > 0 ? 'ok' : 'empty',
    fetchedAt: Date.now(),
    fans: r.fans ?? null,
    taggedCount: 0,
    missingTname: false,
    hasPubdate: false,
    latestAt: r.latestAt ?? 0,
    tids: [],
    videos: [],
  };
}

export function buildWebAiShardFiles(opts: {
  ups: UpRecord[];
  allowedCategories: string[];
  shardSize: number;
  uid: number;
  now?: Date;
}): GeneratedShardItem[] {
  const shards = buildWebAiExportShards({
    ups: opts.ups,
    allowedCategories: opts.allowedCategories,
    shardSize: opts.shardSize,
  });
  const now = opts.now ?? new Date();
  return shards.map((shard) => ({
    shardIndex: shard.shardIndex,
    totalShards: shard.totalShards,
    filename: formatExportFilename('bilifan-web-ai', 'json', {
      uid: opts.uid,
      now,
      suffix: shards.length > 1 ? `-part${shard.shardIndex}of${shard.totalShards}` : '',
    }),
    content: JSON.stringify(shard, null, 2),
  }));
}

export async function exportWebAiShardsViaPlatform(
  host: HostEnv,
  files: ReadonlyArray<GeneratedShardItem>,
  uid: number
): Promise<{ canceled: boolean; mode: 'single' | 'batch' | 'zip' | 'loop' }> {
  if (files.length === 1) {
    const res = await host.platform.saveFile(files[0]!.filename, files[0]!.content, 'application/json');
    return { canceled: Boolean(res?.canceled), mode: 'single' };
  }
  if (host.platform.capabilities.supportsBatchFolderSave && host.platform.saveBatchTextFiles) {
    const res = await host.platform.saveBatchTextFiles(
      files.map((f) => ({ filename: f.filename, content: f.content }))
    );
    return { canceled: Boolean(res?.canceled), mode: 'batch' };
  }
  if (host.platform.saveBinaryFile) {
    const zipBytes = buildStoreZip(files.map((f) => ({ name: f.filename, content: f.content })));
    const zipName = formatExportFilename('bilifan-web-ai', 'zip', { uid, suffix: `-${files.length}parts` });
    const res = await host.platform.saveBinaryFile(zipName, zipBytes, 'application/zip');
    return { canceled: Boolean(res?.canceled), mode: 'zip' };
  }
  for (const f of files) {
    const res = await host.platform.saveFile(f.filename, f.content, 'application/json');
    if (res?.canceled) return { canceled: true, mode: 'loop' };
  }
  return { canceled: false, mode: 'loop' };
}
