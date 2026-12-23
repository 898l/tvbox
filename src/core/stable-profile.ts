// 稳定版筛选：从全量聚合配置中选出约 50 个站点作为默认输出。
//
// 设计原则（来自 2026-12-19 可用性审计）：
// - 母链接是候选池，不删；全量配置保留全部子站点，稳定版只输出筛选结果。
// - “配置能拉取”不等于“子站点可用”：优先已探测通过的接口，其次依赖质量高、
//   可搜索、https、无本地引用的站点；探测失败的站点不进稳定版。
// - 防单点：限制单个母链接 / api 主机 / JAR 在稳定版中的占比，
//   并按 direct(type0/1) / drpy(type3 URL) / csp(type3 类名) 配额混合。
// - 本模块是纯函数（探测在 stable-probe.ts），方便单测。

import type {
  TVBoxConfig,
  TVBoxSite,
  TVBoxParse,
  TVBoxLive,
  StableProfileConfig,
  StableProfileReport,
  StableSiteCategory,
  StableSelectedSite,
} from './types';
import type { Storage } from '../storage/interface';
import { KV_STABLE_PROFILE } from './config';

export const DEFAULT_STABLE_PROFILE: StableProfileConfig = {
  enabled: true,
  maxSites: 50,
  maxParses: 8,
  maxLives: 12,
  perSourceCap: 6,
  perApiHostCap: 4,
  perJarCap: 8,
  probeEnabled: true,
  searchDirectOnly: true,
};

export interface StableSiteMeta {
  sourceName?: string;
  /** 搜索配额处理前的原始 searchable（配额会把 JS 源置 0，稳定版需要原始信号） */
  searchable?: number;
  quickSearch?: number;
}

export interface HealthEntry {
  status: 'ok' | 'fail';
  speedMs?: number;
  error?: string;
  categories?: string[]; // 探测时从接口/规则里读到的分类
}

export interface HealthHistoryEntry {
  ok: number;
  fail: number;
  streakFail: number; // 连续失败次数，>=2 视为不稳定剔除
  lastOkAt?: string;
  lastFailAt?: string;
  lastSpeedMs?: number;
  categories?: string[]; // 历史探测确认过的分类
}

export interface StableBuildOptions {
  healthHistory?: Map<string, HealthHistoryEntry>;
  /** 候选池模式：暂不要求分类（探测就是为了发现分类） */
  forProbeCandidates?: boolean;
  /** 电视台专用直播列表覆盖（有则不用全量 lives 筛选） */
  liveOverride?: TVBoxLive[];
  pinnedKeys?: string[]; // 用户置顶站点优先入选稳定版
  siteMeta?: Map<string, StableSiteMeta>;
  siteHealth?: Map<string, HealthEntry>;   // key: site.key
  parseHealth?: Map<string, HealthEntry>;  // key: parse.url（规范化后）
  liveHealth?: Map<string, HealthEntry>;   // key: live url/api（规范化后）
}

// ─── 配置加载 ─────────────────────────────────────────────

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === 'number' ? v : parseInt(String(v ?? ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function sanitizeStableProfile(raw: unknown): StableProfileConfig {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Partial<StableProfileConfig>;
  const d = DEFAULT_STABLE_PROFILE;
  return {
    enabled: o.enabled !== false,
    maxSites: clampInt(o.maxSites, 1, 500, d.maxSites),
    maxParses: clampInt(o.maxParses, 0, 100, d.maxParses),
    maxLives: clampInt(o.maxLives, 0, 100, d.maxLives),
    perSourceCap: clampInt(o.perSourceCap, 1, 500, d.perSourceCap),
    perApiHostCap: clampInt(o.perApiHostCap, 1, 500, d.perApiHostCap),
    perJarCap: clampInt(o.perJarCap, 1, 500, d.perJarCap),
    probeEnabled: o.probeEnabled !== false,
    searchDirectOnly: o.searchDirectOnly !== false,
  };
}

export async function loadStableProfile(
  storage: Storage,
  overrides?: { enabled?: boolean; maxSites?: number },
): Promise<StableProfileConfig> {
  let profile = { ...DEFAULT_STABLE_PROFILE };
  const raw = await storage.get(KV_STABLE_PROFILE);
  if (raw) {
    try {
      profile = sanitizeStableProfile(JSON.parse(raw));
    } catch { /* 用默认值 */ }
  }
  if (overrides?.enabled !== undefined) profile.enabled = overrides.enabled;
  if (overrides?.maxSites !== undefined) {
    profile.maxSites = clampInt(overrides.maxSites, 1, 500, profile.maxSites);
  }
  return profile;
}

export async function saveStableProfile(storage: Storage, profile: StableProfileConfig): Promise<StableProfileConfig> {
  const clean = sanitizeStableProfile(profile);
  await storage.put(KV_STABLE_PROFILE, JSON.stringify(clean));
  return clean;
}

// ─── URL / 引用清洗 ───────────────────────────────────────

/** 修复 https://https:// 这类重复 scheme 的畸形 URL */
export function normalizeUrlLike(value: string): string {
  let v = value.trim();
  while (/^https?:\/\/(?=https?:\/\/)/i.test(v)) {
    v = v.replace(/^https?:\/\//i, '');
  }
  return v;
}

export function isHttpUrl(value: unknown): value is string {
  return typeof value === 'string' && /^https?:\/\//i.test(normalizeUrlLike(value));
}

export function hostOf(url: string): string {
  try {
    return new URL(normalizeUrlLike(url)).hostname.toLowerCase();
  } catch {
    return '';
  }
}

/** 递归检查任意值（string / dict / array）是否含 127.0.0.1 / localhost 本地引用 */
export function containsLocalRef(value: unknown): boolean {
  if (typeof value === 'string') {
    return value.includes('127.0.0.1') || value.includes('localhost');
  }
  if (Array.isArray(value)) return value.some(containsLocalRef);
  if (value && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some(containsLocalRef);
  }
  return false;
}

/** 从任意值中提取 http(s) URL */
export function extractUrls(value: unknown): string[] {
  const out: string[] = [];
  const visit = (v: unknown) => {
    if (typeof v === 'string') {
      const matches = v.match(/https?:\/\/[^\s"'<>\\]+/gi);
      if (matches) out.push(...matches.map(normalizeUrlLike));
    } else if (Array.isArray(v)) {
      v.forEach(visit);
    } else if (v && typeof v === 'object') {
      Object.values(v as Record<string, unknown>).forEach(visit);
    }
  };
  visit(value);
  return out;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? '';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`);
  return `{${entries.join(',')}}`;
}

/** 站点指纹：api + ext 相同视为同一实现（审计发现约 17 站此类冗余） */
export function siteFingerprint(site: TVBoxSite): string {
  return `${normalizeUrlLike(site.api || '')}|${stableStringify(site.ext ?? null)}|${stableStringify(site.categories ?? null)}`;
}

// ─── 站点评分 ─────────────────────────────────────────────

export function siteCategory(site: TVBoxSite): StableSiteCategory {
  if (site.type === 0 || site.type === 1) return 'direct';
  if (site.type === 3) return isHttpUrl(site.api) ? 'drpy' : 'csp';
  return 'other';
}

interface ScoredSite {
  site: TVBoxSite;
  category: StableSiteCategory;
  score: number;
  sourceName?: string;
  apiHost: string;
  extHost: string;
  brand: string;
  categories: string[];
  jarKey: string;
  probed: 'ok' | 'fail' | 'unknown';
  speedMs?: number;
}

function jarKeyOf(site: TVBoxSite): string {
  if (!site.jar) return '';
  const md5Idx = site.jar.indexOf(';md5;');
  if (md5Idx !== -1) return site.jar.substring(md5Idx + 5).trim().toLowerCase();
  return normalizeUrlLike(site.jar.replace(/^img\+/, ''));
}

// 审计得到的依赖主机先验（小权重，仅作排序参考，不做硬过滤）：
// raw / clun 的 ext 抽样全部可读；gh-proxy 的 ext 404 率约 15.7%；
// ghproxy.net 在审计时点出现超时。
const HOST_PRIOR: Record<string, number> = {
  'raw.githubusercontent.com': 6,
  'clun.top': 6,
  'gh-proxy.com': -4,
  'ghproxy.net': -8,
  'files.catbox.moe': -8,
};

const BRANDS = ['量子','索尼','暴风','暴風','极速','非凡','最大','魔都','巨量','无尽','百度','快帆','乐视','ikun','创享','四九','奇虎','可可','虎牙','淘片','飞速','火狐','率率','尤酷','星光','厂长','低端','南瓜','酷云','快看','子子','荐片','骚火','爱看','圣城','特工','袋鼠','文才','黑狐','蘑菇','达龟','粤迷','韩迷','瓜子','比特','花生','奥特','原创','一起看','酷看','熊搜','电影港','团长','美剧迷','libvio','cokemv','auete'];
function brandOf(name: string): string {
  const lower = name.toLowerCase();
  return BRANDS.find((b) => lower.includes(b.toLowerCase())) || '';
}
const NON_FILM_RE = /短剧|动漫|漫画|小说|听书|有声|音乐|KTV|歌厅|体育|看球|足球|篮球|哔哩|bilibili|磁力|P2P|两个BT|游戏|软件|儿童|少儿|童趣|兔小贝|儿歌|启蒙|学习|教育|新闻|广播|电台|相声|评书|戏曲|曲艺|直播|斗鱼|虎牙┃直播/i;
const NETDISK_RE = /网盘|云盘|玩偶|木偶|虎斑|花卷|盘库|七味|观影┃|AiNew\w*Guard|csp_Wogg|阿里云盘|夸克|百度网盘|迅雷|天翼云|115盘|123盘|UC网盘|aliyundrive|quark|cloud189|xunlei|pikpak|csp_(Ali|Quark|BaiduPan|UC|Tianyi|Xunlei|Pan|Cloud)/i;

export function isNetdiskSite(site: TVBoxSite): boolean {
  const extStr = typeof site.ext === 'string' ? site.ext : '';
  return NETDISK_RE.test(`${site.name || ''} ${site.api || ''} ${extStr}`);
}

function scoreSite(
  site: TVBoxSite,
  meta: StableSiteMeta | undefined,
  health: HealthEntry | undefined,
  sourceRank: number,
  history?: HealthHistoryEntry,
  healthCategories?: string[],
  forProbeCandidates = false,
): { scored: ScoredSite } | { reject: string } {
  if (!site.key || !site.api) return { reject: 'missing_key_or_api' };

  const category = siteCategory(site);
  const api = normalizeUrlLike(site.api);
  const apiHost = isHttpUrl(api) ? hostOf(api) : '';

  // 硬拒绝：本地引用（api / ext 任意层级 / jar）
  if (containsLocalRef(site.api) || containsLocalRef(site.ext) || containsLocalRef(site.jar) || containsLocalRef(site.playUrl)) {
    return { reject: 'local_ref' };
  }
  // 硬拒绝：direct/drpy 的 api 是明文 http（稳定版只留 https；全量版仍保留）
  if ((category === 'direct' || category === 'drpy') && /^http:\/\//i.test(api)) {
    return { reject: 'http_api' };
  }
  if ((category === 'direct' || category === 'drpy') && !isHttpUrl(api)) {
    return { reject: 'invalid_api' };
  }
  // 硬拒绝：公告/测试/提示类条目不是影视站点
  if (/仅限测试|测试用|软件分享|重新获取|谨防|上当受骗|防失联|发布页|请勿信/.test(site.name || '')) {
    return { reject: 'notice_site' };
  }
  // 硬拒绝：网盘源（用户明确不要）
  if (isNetdiskSite(site)) return { reject: 'netdisk' };
  // 硬拒绝：非正常影视（短剧/动漫专站/体育/BT/直播点播/音乐/听书等；直播走 lives 区）
  if (NON_FILM_RE.test(`${site.name || ''} ${site.api || ''}`)) {
    return { reject: 'non_film' };
  }
  // 硬拒绝：无分类证据（配置 categories / 本轮探测 / 历史探测均无）
  const categories = (site.categories && site.categories.length > 0)
    ? site.categories
    : (healthCategories && healthCategories.length > 0)
      ? healthCategories
      : (history?.categories || []);
  if (!forProbeCandidates && categories.length === 0) {
    return { reject: 'no_categories' };
  }
  // 硬拒绝：本轮探测明确失败
  if (health?.status === 'fail') return { reject: 'probe_failed' };
  // 硬拒绝：历史连续失败 >=2 次，只保留稳定源
  if (history && history.streakFail >= 2 && health?.status !== 'ok') {
    return { reject: 'history_unstable' };
  }

  let score = category === 'direct' ? 60 : category === 'drpy' ? 45 : category === 'csp' ? 35 : 10;

  const searchable = meta?.searchable ?? site.searchable ?? 0;
  const quickSearch = meta?.quickSearch ?? site.quickSearch ?? 0;
  if (searchable === 1) score += 15;
  if (quickSearch === 1) score += 5;
  if (site.filterable === 1) score += 2;
  if (site.categories && site.categories.length > 0) score += 3;

  if (/^https:\/\//i.test(api)) score += 10;
  if (apiHost && HOST_PRIOR[apiHost]) score += HOST_PRIOR[apiHost];

  // ext 质量
  const extUrls = extractUrls(site.ext);
  if (site.ext === undefined || site.ext === null || site.ext === '') {
    if (category === 'csp') score += 5; // 无 ext 依赖，少一个故障面
  } else if (extUrls.length > 0) {
    if (extUrls.some((u) => /^https:\/\//i.test(u))) score += 5;
    if (extUrls.some((u) => /^http:\/\//i.test(u))) score -= 10;
    for (const u of extUrls) {
      const h = hostOf(u);
      if (HOST_PRIOR[h]) score += HOST_PRIOR[h] / 2;
    }
  }

  // JAR 质量
  if (site.jar) {
    score += site.jar.includes(';md5;') ? 8 : -5;
    if (/^http:\/\//i.test(normalizeUrlLike(site.jar.replace(/^img\+/, '')))) score -= 5;
  }

  // 历史健康：多次通过加分，连续失败降权
  if (history) {
    score += Math.min(history.ok, 5) * 4;
    score -= history.streakFail * 15;
  }

  // 探测结果：通过是大加分，越快越好
  if (health?.status === 'ok') {
    score += 40;
    if (health.speedMs !== undefined) {
      score += Math.max(0, 20 - health.speedMs / 250);
    }
  }

  // 母链接内靠前的站点通常是维护者精选，给小额顺序加分
  score += Math.max(0, 8 - sourceRank * 0.2);

  // 明显广告/提示类站点降权
  const name = site.name || '';
  if (/广告|请勿信|防失联|发布页/.test(name)) score -= 20;

  const timeout = (site as unknown as Record<string, unknown>).timeout;
  if (typeof timeout === 'number' && timeout > 20) score -= 5;

  return {
    scored: {
      site,
      category,
      score: Math.round(score * 10) / 10,
      sourceName: meta?.sourceName,
      apiHost,
      extHost: extUrls.length > 0 ? hostOf(extUrls[0]) : '',
      brand: brandOf(site.name || ''),
      categories,
      jarKey: jarKeyOf(site),
      probed: health ? health.status : 'unknown',
      speedMs: health?.speedMs ?? history?.lastSpeedMs,
    },
  };
}

function rankSites(
  sites: TVBoxSite[],
  opts: StableBuildOptions,
): { ranked: ScoredSite[]; rejected: Record<string, number> } {
  const rejected: Record<string, number> = {};
  const sourceRankCounter = new Map<string, number>();
  const scored: ScoredSite[] = [];

  for (const site of sites) {
    const meta = opts.siteMeta?.get(site.key);
    const sourceKey = meta?.sourceName || '__unknown__';
    const rank = sourceRankCounter.get(sourceKey) || 0;
    sourceRankCounter.set(sourceKey, rank + 1);

    const result = scoreSite(site, meta, opts.siteHealth?.get(site.key), rank, opts.healthHistory?.get(site.key), opts.siteHealth?.get(site.key)?.categories, opts.forProbeCandidates);
    if ('reject' in result) {
      rejected[result.reject] = (rejected[result.reject] || 0) + 1;
    } else {
      scored.push(result.scored);
    }
  }

  // 指纹去重：api+ext 相同只留分数最高的一份
  scored.sort((a, b) => b.score - a.score);
  const seen = new Set<string>();
  const ranked: ScoredSite[] = [];
  for (const s of scored) {
    const fp = siteFingerprint(s.site);
    if (seen.has(fp)) {
      rejected.duplicate_fingerprint = (rejected.duplicate_fingerprint || 0) + 1;
      continue;
    }
    seen.add(fp);
    ranked.push(s);
  }
  return { ranked, rejected };
}

function selectScored(
  ranked: ScoredSite[],
  profile: StableProfileConfig,
  target: number,
  pinnedKeys: string[] = [],
): ScoredSite[] {
  const quotas: Record<StableSiteCategory, number> = {
    direct: Math.min(20, Math.ceil(target * 0.4)),
    drpy: Math.ceil(target * 0.5),
    csp: Math.max(0, target - Math.min(20, Math.ceil(target * 0.4)) - Math.ceil(target * 0.5)),
    other: 0,
  };

  const selected: ScoredSite[] = [];
  const selectedKeys = new Set<string>();
  const perSource = new Map<string, number>();
  const perApiHost = new Map<string, number>();
  const perJar = new Map<string, number>();
  const perExtHost = new Map<string, number>();
  const perBrand = new Map<string, number>();
  const perCategory = new Map<StableSiteCategory, number>();

  const tryAdd = (s: ScoredSite, capScale: number, respectQuota: boolean): boolean => {
    if (selected.length >= target || selectedKeys.has(s.site.key)) return false;
    if (respectQuota && (perCategory.get(s.category) || 0) >= quotas[s.category]) return false;
    // direct 采集站配额硬上限：避免稳定版被采集站占满（鸡蛋不放一个篮子）
    if (s.category === 'direct' && (perCategory.get('direct') || 0) >= quotas.direct) return false;
    if ((perSource.get(s.sourceName || '__unknown__') || 0) >= Math.floor(profile.perSourceCap * capScale)) return false;
    if (s.apiHost && (perApiHost.get(s.apiHost) || 0) >= profile.perApiHostCap * capScale) return false;
    if (s.jarKey && (perJar.get(s.jarKey) || 0) >= profile.perJarCap * capScale) return false;
    if (s.extHost && (perExtHost.get(s.extHost) || 0) >= 6 * capScale) return false;
    if (s.brand && capScale !== Number.POSITIVE_INFINITY && (perBrand.get(s.brand) || 0) >= 1) return false;
    selected.push(s);
    selectedKeys.add(s.site.key);
    perSource.set(s.sourceName || '__unknown__', (perSource.get(s.sourceName || '__unknown__') || 0) + 1);
    if (s.apiHost) perApiHost.set(s.apiHost, (perApiHost.get(s.apiHost) || 0) + 1);
    if (s.jarKey) perJar.set(s.jarKey, (perJar.get(s.jarKey) || 0) + 1);
    if (s.extHost) perExtHost.set(s.extHost, (perExtHost.get(s.extHost) || 0) + 1);
    if (s.brand) perBrand.set(s.brand, (perBrand.get(s.brand) || 0) + 1);
    perCategory.set(s.category, (perCategory.get(s.category) || 0) + 1);
    return true;
  };

  // Pass 0：用户置顶站点优先入选（仍须通过硬拒绝，如探测失败不入选）
  const pinnedSet = new Set(pinnedKeys);
  for (const s of ranked) {
    if (pinnedSet.has(s.site.key)) tryAdd(s, Number.POSITIVE_INFINITY, false);
  }
  // Pass 1：按类别配额 + 防单点上限
  for (const s of ranked) tryAdd(s, 1, true);
  // Pass 2：守类别配额，逐步放宽防单点上限
  // （如 DRPY 站大量共享同一 JS 库主机时，先放宽主机上限保住类别比例，
  //   而不是让高分的 direct 站把名额占满）
  for (const scale of [1.25]) {
    if (selected.length >= target) break;
    for (const s of ranked) tryAdd(s, scale, true);
  }
  // Pass 3：某类别候选确实不足时才放开配额补满
  for (const scale of [1, 1.25]) {
    if (selected.length >= target) break;
    for (const s of ranked) tryAdd(s, scale, false);
  }

  return selected.sort((a, b) => b.score - a.score);
}

/**
 * 稳定版候选池（探测用）：按启发式分数取约 3 倍目标数，
 * 聚合流程只对候选池做限量探测，避免 CF 子请求超限。
 */
export function selectStableCandidates(
  sites: TVBoxSite[],
  profile: StableProfileConfig,
  opts: StableBuildOptions = {},
  poolMultiplier = 3,
): TVBoxSite[] {
  const { ranked } = rankSites(sites, { ...opts, forProbeCandidates: true });
  const expanded: StableProfileConfig = {
    ...profile,
    perSourceCap: profile.perSourceCap * poolMultiplier,
    perApiHostCap: profile.perApiHostCap * poolMultiplier,
    perJarCap: profile.perJarCap * poolMultiplier,
  };
  return selectScored(ranked, expanded, profile.maxSites * poolMultiplier, opts.pinnedKeys).map((s) => s.site);
}

// ─── parses / lives 筛选 ──────────────────────────────────

function selectParses(
  parses: TVBoxParse[],
  profile: StableProfileConfig,
  opts: StableBuildOptions,
): TVBoxParse[] {
  const scored: Array<{ parse: TVBoxParse; score: number; host: string }> = [];
  for (const p of parses) {
    if (!p.name || !p.url) continue;
    const url = normalizeUrlLike(p.url);
    if (!/^https:\/\//i.test(url) || containsLocalRef(url)) continue;
    const health = opts.parseHealth?.get(url);
    if (health?.status === 'fail') continue;
    let score = p.type === 0 ? 30 : p.type === 1 ? 20 : p.type === 2 ? 15 : 5;
    if (health?.status === 'ok') {
      score += 40;
      if (health.speedMs !== undefined) score += Math.max(0, 10 - health.speedMs / 500);
    }
    scored.push({ parse: { ...p, url }, score, host: hostOf(url) });
  }
  scored.sort((a, b) => b.score - a.score);
  const perHost = new Map<string, number>();
  const out: TVBoxParse[] = [];
  for (const s of scored) {
    if (out.length >= profile.maxParses) break;
    if ((perHost.get(s.host) || 0) >= 2) continue;
    perHost.set(s.host, (perHost.get(s.host) || 0) + 1);
    out.push(s.parse);
  }
  return out;
}

function selectLives(
  lives: TVBoxLive[],
  profile: StableProfileConfig,
  opts: StableBuildOptions,
): TVBoxLive[] {
  // Native 格式（频道树）：按频道数排序保留前 N 组
  const native = lives.filter((l) => l.group && Array.isArray(l.channels));
  if (native.length > 0 && native.length === lives.length) {
    return [...native]
      .sort((a, b) => (b.channels?.length || 0) - (a.channels?.length || 0))
      .slice(0, profile.maxLives);
  }

  const scored: Array<{ live: TVBoxLive; score: number; host: string }> = [];
  for (const l of lives) {
    const rawUrl = l.url || l.api || '';
    if (!rawUrl) continue;
    const url = normalizeUrlLike(rawUrl); // 修复双 scheme 畸形地址
    if (!/^https:\/\//i.test(url) || containsLocalRef(url)) continue;
    const health = opts.liveHealth?.get(url);
    if (health?.status === 'fail') continue;
    let score = l.type === 0 || l.type === undefined ? 20 : 5;
    if (health?.status === 'ok') {
      score += 40;
      if (health.speedMs !== undefined) score += Math.max(0, 10 - health.speedMs / 500);
    }
    const live: TVBoxLive = { ...l };
    if (live.url) live.url = url;
    if (live.api && !live.url) live.api = url;
    scored.push({ live, score, host: hostOf(url) });
  }
  scored.sort((a, b) => b.score - a.score);
  const perHost = new Map<string, number>();
  const out: TVBoxLive[] = [];
  for (const s of scored) {
    if (out.length >= profile.maxLives) break;
    if ((perHost.get(s.host) || 0) >= 2) continue;
    perHost.set(s.host, (perHost.get(s.host) || 0) + 1);
    out.push(s.live);
  }
  return out;
}

// ─── 构建稳定版配置 ───────────────────────────────────────

export function buildStableConfig(
  full: TVBoxConfig,
  profile: StableProfileConfig,
  opts: StableBuildOptions = {},
): { config: TVBoxConfig; report: StableProfileReport } {
  const sites = full.sites || [];
  // 系统性探测失败保护：若一批探测全部失败（如 CF 子请求配额已耗尽），
  // 这是基础设施问题而非站点问题，忽略本轮探测结果，避免把头部站点误杀。
  let probeIgnored = false;
  const probeErrorSample = [...(opts.siteHealth?.values() || [])]
    .find((h) => h.error)?.error;
  const sanitizeHealth = (
    map: Map<string, HealthEntry> | undefined,
    minSample: number,
  ): Map<string, HealthEntry> | undefined => {
    if (!map || map.size < minSample) return map;
    const ok = [...map.values()].filter((h) => h.status === 'ok').length;
    // 成功率过低（<20%）多半是 CF 出口/配额问题而非站点问题：
    // 只保留成功结果，失败不作剔除依据，否则某些轮次只剩个位数站点。
    if (ok / map.size < 0.2) {
      probeIgnored = true;
      return new Map([...map].filter(([, h]) => h.status === 'ok'));
    }
    return map;
  };
  opts = {
    ...opts,
    siteHealth: sanitizeHealth(opts.siteHealth, 10),
    parseHealth: sanitizeHealth(opts.parseHealth, 5),
    liveHealth: sanitizeHealth(opts.liveHealth, 5),
  };
  const { ranked, rejected } = rankSites(sites, opts);
  const selected = selectScored(ranked, profile, profile.maxSites, opts.pinnedKeys);
  // 打开速度不只看 api 首字节：直连站打开即列表，DRPY 要加载 JS，CSP 要加载 JAR 并爬上游站。
  // 置顶优先，其次按直连 > DRPY > CSP 分层，层内按测速升序、未测的按评分排后。
  // 分层必须写在这里（每次聚合/探测重建都走），只写在测速回写里会被下一次重建冲掉。
  const pinnedSet = new Set(opts.pinnedKeys || []);
  const categoryRank: Record<StableSiteCategory, number> = { direct: 0, drpy: 1, csp: 2, other: 3 };
  selected.sort((a, b) => {
    const pa = pinnedSet.has(a.site.key) ? 0 : 1;
    const pb = pinnedSet.has(b.site.key) ? 0 : 1;
    if (pa !== pb) return pa - pb;
    const rankDiff = categoryRank[a.category] - categoryRank[b.category];
    if (rankDiff !== 0) return rankDiff;
    const sa = a.speedMs ?? Number.POSITIVE_INFINITY;
    const sb = b.speedMs ?? Number.POSITIVE_INFINITY;
    if (sa !== sb) return sa - sb;
    return b.score - a.score;
  });

  // 可搜索站点上限 15：TVBox 聚合搜索直连各站接口，国内直连常被
  // raw.githubusercontent 等境外主机拖死（不开节点不出结果），
  // 故只给直连站与 ext 在国内可达主机的 DRPY 站开搜索。
  let searchableBudget = profile.searchDirectOnly ? 15 : 30;
  const searchBlockedHost = /raw\.githubusercontent\.com|github\.com|gitlab\.com/i;
  const stableSites: TVBoxSite[] = selected.map((s) => {
    const meta = opts.siteMeta?.get(s.site.key);
    let searchable = meta?.searchable ?? s.site.searchable ?? 0;
    if (searchable === 1) {
      const extText = typeof s.site.ext === 'string' ? s.site.ext : '';
      const blocked = profile.searchDirectOnly && (searchBlockedHost.test(s.site.api || '') || searchBlockedHost.test(extText));
      if (!blocked && searchableBudget > 0) searchableBudget--;
      else searchable = 0;
    }
    const site: TVBoxSite = {
      ...s.site,
      categories: s.categories.length > 0 ? s.categories : s.site.categories,
      api: normalizeUrlLike(s.site.api),
      searchable,
      // 稳定版站点数少，快速搜索与可搜索保持一致，避免 646 个 quickSearch 的虚胖
      quickSearch: searchable,
    };
    if (typeof site.ext === 'string' && isHttpUrl(site.ext)) {
      site.ext = normalizeUrlLike(site.ext);
    }
    return site;
  });

  const stableParses = selectParses(full.parses || [], profile, opts);
  const stableLives = opts.liveOverride && opts.liveOverride.length > 0
    ? opts.liveOverride.slice(0, profile.maxLives)
    : selectLives(full.lives || [], profile, opts);

  const config: TVBoxConfig = {
    ...full,
    sites: stableSites,
    parses: stableParses,
    lives: stableLives,
  };

  const byCategory: Record<StableSiteCategory, number> = { direct: 0, drpy: 0, csp: 0, other: 0 };
  for (const s of selected) byCategory[s.category]++;

  const report: StableProfileReport = {
    updatedAt: new Date().toISOString(),
    enabled: profile.enabled,
    targetSites: profile.maxSites,
    totalSites: sites.length,
    selectedSites: stableSites.length,
    selectedParses: stableParses.length,
    selectedLives: stableLives.length,
    byCategory,
    probedOk: selected.filter((s) => s.probed === 'ok').length,
    probedFail: selected.filter((s) => s.probed === 'fail').length,
    probedUnknown: selected.filter((s) => s.probed === 'unknown').length,
    rejected,
    probeIgnored,
    probeErrorSample,
    selected: selected.map((s): StableSelectedSite => ({
      key: s.site.key,
      name: s.site.name,
      category: s.category,
      score: s.score,
      sourceName: s.sourceName,
      probed: s.probed,
      speedMs: s.speedMs,
    })),
  };

  return { config, report };
}
