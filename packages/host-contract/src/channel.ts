import type {
  AccountInfo,
  BiliRelationTag,
  DiagStep,
  FetchUpOptions,
  FetchUpResult,
  FillUpResult,
  NormalizedTarget,
  RawFollowing,
  TidStat,
  UpRecord,
  WorkPlanItem,
} from './types.js';

export type SelfInfo = AccountInfo & {
  isLogin: boolean;
  csrf: boolean;
  hasBuvid: boolean;
};

/**
 * 跨端统一同源通道契约（对齐 12 个页面内命令 + 可选通道自愈控制）
 *
 * 铁律：createGroup 与 setGroup 属于非幂等写命令，所有实现层必须遵守 canReplay，绝不自动重放。
 */
export interface ChannelPort {
  ping(): Promise<{ ok: boolean; href: string; injected?: boolean }>;
  whoami(): Promise<{ mid: number; loggedIn: boolean }>;
  self(): Promise<SelfInfo>;
  config(opts: { interval?: number; concurrency?: number }): Promise<{ interval: number; concurrency: number }>;
  followings(opts?: { pn?: number; ps?: number }): Promise<{ me: AccountInfo; total: number; list: RawFollowing[] }>;
  upVideos(opts: FetchUpOptions & { mid: number }): Promise<FetchUpResult>;
  fillUp(payload: { up: UpRecord; plan: WorkPlanItem; target: NormalizedTarget }): Promise<FillUpResult>;
  upTids(opts: { mid: number }): Promise<{ tids: TidStat[]; count: number | null }>;
  groups(): Promise<BiliRelationTag[]>;
  createGroup(opts: { name: string }): Promise<{ name: string; tagid: number }>;
  setGroup(opts: { fids: number[]; tagid: number }): Promise<{ count: number; tagid: number }>;
  diag(): Promise<{ steps: DiagStep[]; me: AccountInfo | null }>;
  resetChannel?(): Promise<void>;
  switchChannel?(opts: { mid?: number }): Promise<void>;
  closeChannel?(): Promise<void>;
}

export type ChannelCommandName =
  | 'ping'
  | 'whoami'
  | 'self'
  | 'config'
  | 'followings'
  | 'upVideos'
  | 'fillUp'
  | 'upTids'
  | 'groups'
  | 'createGroup'
  | 'setGroup'
  | 'diag';
