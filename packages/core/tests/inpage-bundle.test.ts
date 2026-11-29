import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';
import {
  createInpageDispatcher,
  readCookieFromString,
  createOpenAiSemanticProvider,
  prepareInpageBundle,
  INPAGE_NONCE_PLACEHOLDER,
  NONCE_MISMATCH_CODE,
} from '../src/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const IIFE_PATH = join(__dirname, '..', 'dist', 'inpage-bundle.iife.js');

function makeMockFetch() {
  return (async (url: string) => {
    const u = String(url);
    const body = u.includes('/nav')
      ? {
          code: 0,
          data: {
            isLogin: true,
            mid: 999,
            uname: 'me',
            face: '',
            wbi_img: {
              img_url: 'https://x/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png',
              sub_url: 'https://x/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png',
            },
          },
        }
      : u.includes('/relation/followings/search')
        ? {
            code: 0,
            data: {
              total: 1,
              list: [{ mid: 777, uname: '搜到的UP', face: 'http://i0.hdslb.com/s.jpg', special: 1, tag: [] }],
            },
          }
        : u.includes('/relation/followings')
          ? { code: -400, message: 'probe failed' }
          : u.includes('/relation/stat')
            ? { code: 0, data: { follower: 4321 } }
            : u.includes('/relation/tag?')
              ? { code: 0, data: [{ mid: 888, uname: '分组成员', face: '//i2.hdslb.com/g.jpg', tag: [12] }] }
              : u.includes('/space/wbi/arc/search')
                ? {
                    code: 0,
                    data: {
                      list: { vlist: [], tlist: { 4: { tid: 4, name: '游戏', count: 12 } } },
                      page: { count: 0 },
                    },
                  }
                : u.includes('/relation/tags')
                  ? { code: 0, data: [] }
                  : { code: 0, data: {} };
    return { ok: true, status: 200, text: async () => JSON.stringify(body) };
  }) as unknown as typeof fetch;
}

describe('inpage-runtime & built inpage-bundle.iife.js contract', () => {
  it('supports all 12 commands including upTids & fillUp, rejects prototype keys, and decodes bare % cookies', async () => {
    expect(readCookieFromString('DedeUserID=123%ZZ; bili_jct=abc%E0', 'DedeUserID')).toBe('123%ZZ');
    expect(readCookieFromString('DedeUserID=456; bili_jct=tok', 'bili_jct')).toBe('tok');

    const dispatcher = createInpageDispatcher({
      getCookie: (name) => readCookieFromString('DedeUserID=999; bili_jct=tok; buvid3=b3', name),
      getHref: () => 'https://space.bilibili.com/999/video',
      fetchImpl: makeMockFetch(),
    });

    expect(Object.keys(dispatcher.commands).sort()).toEqual([
      'config',
      'createGroup',
      'diag',
      'fillUp',
      'followUser',
      'followings',
      'followingsSearch',
      'groups',
      'ping',
      'relationTagMembers',
      'self',
      'setGroup',
      'upFans',
      'upTids',
      'upVideos',
      'whoami',
    ]);

    expect((await dispatcher.dispatch('upFans', { mid: 42 })).data).toEqual({ mid: 42, fans: 4321 });
    const searchRes = await dispatcher.dispatch('followingsSearch', { name: '搜到' });
    expect(searchRes.ok).toBe(true);
    expect(searchRes.data).toMatchObject({
      total: 1,
      list: [{ mid: 777, face: 'https://i0.hdslb.com/s.jpg', special: 1 }],
    });
    const tagMembersRes = await dispatcher.dispatch('relationTagMembers', { tagid: 12 });
    expect(tagMembersRes.ok).toBe(true);
    expect(tagMembersRes.data).toMatchObject({
      list: [{ mid: 888, face: 'https://i2.hdslb.com/g.jpg' }],
    });

    expect((await dispatcher.dispatch('ping')).ok).toBe(true);
    expect((await dispatcher.dispatch('whoami')).data).toEqual({ mid: 999, loggedIn: true });
    expect((await dispatcher.dispatch('constructor')).error?.code).toBe(-404);
    expect((await dispatcher.dispatch('toString')).error?.code).toBe(-404);

    // upTids（扩展端新增对齐）
    const tidsRes = await dispatcher.dispatch('upTids', { mid: 42 });
    expect(tidsRes.ok).toBe(true);
    expect(tidsRes.data).toEqual({ tids: [{ tid: 4, name: '游戏', count: 12 }], count: 0 });

    // diag 回退原因显式标注（P2-10）
    const diagRes = await dispatcher.dispatch('diag');
    expect(diagRes.ok).toBe(true);
    const steps = (diagRes.data as { steps: Array<{ name: string; ok: boolean; detail: string }> }).steps;
    const upStep = steps.find((s) => s.name === 'UP 投稿列表');
    expect(upStep?.ok).toBe(true);
    expect(upStep?.detail).toContain('回退至本人空间');
  });

  it('executes built dist/inpage-bundle.iife.js in isolated VM with nonce protection and zero constructor leak', async () => {
    const bundle = readFileSync(IIFE_PATH, 'utf8');
    expect(bundle).toContain(INPAGE_NONCE_PLACEHOLDER);

    // V2-3①：未替换占位符时，即使传入字面量 '__BF_NONCE__' 也必须拒绝（-401）
    const unreplacedBox: Record<string, unknown> = {
      document: { cookie: 'bili_jct=tok; DedeUserID=999; buvid3=b3' },
      location: { href: 'https://space.bilibili.com/999/video' },
      console,
      setTimeout,
      clearTimeout,
      AbortController,
      URL,
      URLSearchParams,
      TextEncoder,
      fetch: makeMockFetch(),
    };
    unreplacedBox.window = unreplacedBox;
    vm.createContext(unreplacedBox);
    vm.runInContext(bundle, unreplacedBox);
    const unreplacedCall = unreplacedBox.__bfCall as (
      cmd: string,
      args?: Record<string, unknown>,
      nonce?: string
    ) => Promise<{ ok: boolean; error?: { code?: number } }>;
    expect((await unreplacedCall('ping', {}, INPAGE_NONCE_PLACEHOLDER)).error?.code).toBe(NONCE_MISMATCH_CODE);

    // V2-3②：prepareInpageBundle fail-fast 与正常替换
    expect(() => prepareInpageBundle('no placeholder here')).toThrow(/占位符/);
    expect(() => prepareInpageBundle(bundle, 'short')).toThrow(/非法调用凭据/);
    expect(() => prepareInpageBundle(bundle, `bad${INPAGE_NONCE_PLACEHOLDER}`)).toThrow(/非法调用凭据/);
    const prepared1 = prepareInpageBundle(bundle);
    const prepared2 = prepareInpageBundle(bundle);
    expect(prepared1.code).not.toContain(INPAGE_NONCE_PLACEHOLDER);
    expect(prepared1.nonce.length).toBeGreaterThanOrEqual(16);
    expect(prepared1.nonce).not.toBe(prepared2.nonce);

    const sandbox: Record<string, unknown> = {
      document: { cookie: 'bili_jct=tok; DedeUserID=999; buvid3=b3' },
      location: { href: 'https://space.bilibili.com/999/video' },
      console,
      setTimeout,
      clearTimeout,
      AbortController,
      URL,
      URLSearchParams,
      TextEncoder,
      fetch: makeMockFetch(),
    };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(prepared1.code, sandbox);

    expect(vm.runInContext('typeof BiliApi', sandbox)).toBe('undefined');
    expect(vm.runInContext('typeof createUpFetcher', sandbox)).toBe('undefined');
    expect(sandbox.__bfReady).toBe(true);

    const bfCall = sandbox.__bfCall as (
      cmd: string,
      args?: Record<string, unknown>,
      nonce?: string
    ) => Promise<{ ok: boolean; data?: unknown; error?: { code?: number; message?: string } }>;
    expect((await bfCall('ping', {}, 'wrong')).error?.code).toBe(-401);
    expect((await bfCall('ping', {}, INPAGE_NONCE_PLACEHOLDER)).error?.code).toBe(-401);
    expect((await bfCall('ping', {})).error?.code).toBe(-401);
    expect((await bfCall('constructor', {}, prepared1.nonce)).error?.code).toBe(-404);
    expect((await bfCall('ping', {}, prepared1.nonce)).ok).toBe(true);
    expect((await bfCall('upTids', { mid: 1 }, prepared1.nonce)).ok).toBe(true);
  });

  it('validates optional BYOK semantic provider filters suggestions to existing categories only', async () => {
    const noKey = createOpenAiSemanticProvider({ endpoint: 'https://api.example/v1/chat/completions', apiKey: '', model: 'm' });
    expect(await noKey.suggest([{ mid: 1, uname: 'A', videos: [] }], [{ name: '游戏', keywords: ['游戏'] }])).toEqual([]);

    const provider = createOpenAiSemanticProvider(
      { endpoint: 'https://api.example/v1/chat/completions', apiKey: 'sk-test', model: 'm' },
      (async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  items: [
                    { mid: 1, category: '游戏', confidence: 0.88, reason: '主攻独立游戏' },
                    { mid: 2, category: '不存在的分类', confidence: 0.9, reason: '幻觉' },
                  ],
                }),
              },
            },
          ],
        }),
      })) as unknown as typeof fetch
    );
    const out = await provider.suggest(
      [{ mid: 1, uname: 'A', videos: [] }, { mid: 2, uname: 'B', videos: [] }],
      [{ name: '游戏', keywords: ['游戏'] }]
    );
    expect(out).toEqual([{ mid: 1, category: '游戏', confidence: 0.88, reason: '主攻独立游戏' }]);
  });
});
