// 电视台专用直播列表：只保留各电视台频道（央视/卫视/港澳台/地方台），
// 剔除国内直播平台（虎牙/斗鱼/B站/抖音/快手/YY 等）与电影/游戏/音乐轮播。
// 从多个公开 IPTV 列表合并、过滤、去重后存 KV，由 /live-tv.m3u 对外提供。

import type { Storage } from '../storage/interface';
import type { TVBoxLive } from './types';
import { KV_CURATED_LIVE_M3U, KV_CURATED_LIVE_META, KV_CURATED_LIVE_CANDIDATES, KV_CURATED_LIVE_HEALTH } from './config';
import { TVBOX_UA } from './config';

const LIVE_SOURCES = [
  // 全部聚合到 /live-tv.m3u 一个列表；移动 OTT / 国内域名线路优先
  'https://raw.githubusercontent.com/fanmingming/live/main/tv/m3u/ipv6.m3u',
  'https://live.fanmingming.cn/tv/m3u/ipv6.m3u',
  'https://raw.githubusercontent.com/CCSH/IPTV/refs/heads/main/live_lite.m3u',
  'https://raw.githubusercontent.com/CCSH/IPTV/refs/heads/main/live.m3u',
  // Guovin 每日两次测速验效
  'https://raw.githubusercontent.com/Guovin/iptv-api/gd/output/ipv4/result.m3u',
  'https://raw.githubusercontent.com/Guovin/iptv-api/gd/output/ipv6/result.m3u',
  'https://raw.githubusercontent.com/suxuang/myIPTV/main/ipv4.m3u',
  'https://raw.githubusercontent.com/suxuang/myIPTV/main/ipv6.m3u',
  'https://raw.githubusercontent.com/best-fan/iptv-sources/master/cn_all.m3u8',
  'https://live.zbds.top/tv/iptv4.m3u',
  'https://iptv-org.github.io/iptv/countries/cn.m3u',
  'https://raw.githubusercontent.com/gaotianliuyun/gao/master/list.txt',
];

const PLATFORM_RE = /虎牙|斗鱼|B站|哔哩|抖音|快手|YY|熊猫直播|战旗|企鹅电竞|映客|花椒|一直播|huya|douyu|bilibili|douyin|kuaishou|youtube|油管/i;
const NON_TV_GROUP_RE = /电影|电视剧|游戏|音乐|少儿|春晚|轮播|点播|直播平台|综艺轮播|动漫/i;
const TV_GROUP_RE = /央视|卫视|港澳台|地方|省级|市级|县级/;
const TV_NAME_RE = /CCTV|央视|卫视|电视台|凤凰|CHC|CGTN|新闻频道|综合频道|都市频道|公共频道|影视频道|电视剧频道|少儿频道|体育频道|财经频道|科教频道|戏曲频道|农业频道|军事频道|法治频道|文艺频道/i;

interface Channel {
  name: string;
  group: string;
  url: string;
}

function parseLiveList(text: string): Channel[] {
  const channels: Channel[] = [];
  const lines = text.split(/\r?\n/);
  let pendingName = '';
  let pendingGroup = '';
  let currentGroup = '';
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF')) {
      const groupMatch = line.match(/group-title="([^"]*)"/);
      pendingGroup = groupMatch ? groupMatch[1] : '';
      const comma = line.lastIndexOf(',');
      pendingName = comma >= 0 ? line.slice(comma + 1).trim() : '';
      continue;
    }
    if (line.startsWith('#')) {
      // 注释掉的 URL（#https://...）要清掉待配对的频道名，
      // 否则下一条真实 URL 会错配到这个频道名上（线路张冠李戴）
      if (/^#\s*https?:\/\//i.test(line)) { pendingName = ''; pendingGroup = ''; }
      continue;
    }
    if (/^https?:\/\//i.test(line)) {
      if (pendingName) {
        channels.push({ name: pendingName, group: pendingGroup, url: line });
        pendingName = '';
        pendingGroup = '';
      }
      continue;
    }
    // txt 格式：分组名,#genre# 或 频道名,URL
    const comma = line.indexOf(',');
    if (comma > 0) {
      const name = line.slice(0, comma).trim();
      const rest = line.slice(comma + 1).trim();
      if (rest.startsWith('#genre#')) {
        currentGroup = name;
      } else if (/^https?:\/\//i.test(rest)) {
        channels.push({ name, group: currentGroup, url: rest });
      }
    }
  }
  return channels;
}

function isTvChannel(ch: Channel): boolean {
  // 个别源把港台线路错标成 CCTV（如 rthk33 标 CCTV1），直接剔除
  if (/^CCTV/i.test(ch.name) && /rthk|tvb/i.test(ch.url)) return false;
  if (!ch.name || /^\d{8}\s/.test(ch.name)) return false;
  if (PLATFORM_RE.test(`${ch.name} ${ch.group} ${ch.url}`)) return false;
  if (ch.group && NON_TV_GROUP_RE.test(ch.group) && !TV_GROUP_RE.test(ch.group)) return false;
  if (ch.group && TV_GROUP_RE.test(ch.group)) return true;
  return TV_NAME_RE.test(ch.name);
}

// 央视各频道的描述性后缀：同一频道在不同源里写法不同
// （CCTV-1 / CCTV-1 综合 / CCTV1），不归一会拆成多个条目，
// 每条只剩一两条线路，播放器里切不到其他线路。
const CCTV_DESCRIPTOR_RE = /^(综合|财经|综艺|中文国际|体育赛事|体育|电影|国防军事|军事|电视剧|纪录|科教|戏曲|社会与法|新闻|少儿|音乐|农业农村|农业|奥林匹克)(频道)?$/;

/** 频道名归一为统一展示名：同频道的不同写法合并为一个条目。 */
export function canonicalChannelName(name: string): string {
  const cleaned = name
    .replace(/\(.*?\)|（.*?）|\[.*?\]/g, '')
    .replace(/\s+/g, '')
    .trim();
  // CCTV-4K / CCTV 4K 是独立频道，不能被画质词剥掉
  if (/^CCTV[-_]?4K(真4K)?$/i.test(cleaned)) return 'CCTV-4K';
  if (/^CCTV[-_]?8K$/i.test(cleaned)) return 'CCTV-8K';
  const cctv = cleaned.match(/^CCTV[-_]?(\d+)(\+)?(.*)$/i);
  if (cctv) {
    const [, num, plus, restRaw] = cctv;
    const rest = restRaw.replace(/高清|超清|标清|HD|1080P|720P/gi, '');
    if (!rest || CCTV_DESCRIPTOR_RE.test(rest)) {
      return `CCTV-${parseInt(num, 10)}${plus || ''}`;
    }
    // CCTV4美洲 / CCTV4欧洲等是独立频道，保留后缀
    return `CCTV-${parseInt(num, 10)}${plus || ''}${rest}`;
  }
  // 卫视/地方台：只剥画质词与分隔符，保留频道名本身
  return cleaned
    .replace(/高清|超清|标清|HD|1080P|720P/gi, '')
    .replace(/[-_]+/g, '-');
}

function normalizeChannelName(name: string): string {
  return canonicalChannelName(name)
    .replace(/[-_]/g, '')
    .toUpperCase();
}

function groupRank(group: string, name: string): number {
  if (/央视/.test(group) || /^CCTV/i.test(name)) return 0;
  if (/卫视/.test(group) || /卫视/.test(name)) return 1;
  if (/港澳台/.test(group)) return 2;
  return 3;
}

export interface CuratedLiveMeta {
  updatedAt: string;
  channels: number;
  entries: number;
  sourcesOk: number;
  validatedOk?: number;
  validatedFail?: number;
  unchecked?: number;
}

interface LiveHealthEntry {
  ok: boolean;
  speedMs?: number;
  checkedAt: string;
  streakFail: number;
}

async function loadLiveHealth(storage: Storage): Promise<Map<string, LiveHealthEntry>> {
  const raw = await storage.get(KV_CURATED_LIVE_HEALTH);
  if (!raw) return new Map();
  try {
    return new Map(Object.entries(JSON.parse(raw) as Record<string, LiveHealthEntry>));
  } catch {
    return new Map();
  }
}

async function loadLiveCandidates(storage: Storage): Promise<Channel[]> {
  const raw = await storage.get(KV_CURATED_LIVE_CANDIDATES);
  if (!raw) return [];
  try {
    return JSON.parse(raw) as Channel[];
  } catch {
    return [];
  }
}

/** 线路优先级：国内域名（移动 OTT/教育网/.cn）> IPv6 > https 域名 > 境外 IP */
function lineRank(url: string): number {
  // 实测教训：.cn/chinamobile 的 OTT 线路多为运营商省内限制，外省/跨网连不上；
  // 不是只有 .cn 能连，也不是 .cn 都能连。按可达性经验排序：
  // https 域名 > http 域名 > 裸 IP（多为已验证的境外线路）> IPv6 > 运营商 OTT
  try {
    const u = new URL(url);
    const host = u.hostname;
    if (/chinamobile\.com$|\.edu\.cn$/.test(host)) return 4;
    if (host.includes(':')) return 3; // IPv6，需宽带开 IPv6
    if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) return 2;
    return u.protocol === 'https:' ? 0 : 1;
  } catch {
    return 5;
  }
}

function cctvNumOf(name: string): number {
  const m = name.match(/CCTV[-\s]?(\d+)/i);
  return m ? parseInt(m[1], 10) : 999;
}

/** 按验证结果重建 m3u：已验证能播的最快线路排每频道第一，未验证随后，验证失败的剔除。 */
async function rebuildLiveM3u(
  storage: Storage,
  candidates: Channel[],
  health: Map<string, LiveHealthEntry>,
  sourcesOk: number,
): Promise<CuratedLiveMeta> {
  // CF 出口对国内 IPTV 主机常被限速/拦截，验证失败只降到频道末尾，不直接剔除
  // 旧候选池里的频道名变体在这里一并归一，部署后不用等下轮刷新就合并
  const usable = candidates.map((c) => ({ ...c, name: canonicalChannelName(c.name) }));
  const sorted = [...usable].sort((a, b) => {
    const rankDiff = groupRank(a.group, a.name) - groupRank(b.group, b.name);
    if (rankDiff !== 0) return rankDiff;
    const cctvDiff = cctvNumOf(a.name) - cctvNumOf(b.name);
    if (cctvDiff !== 0) return cctvDiff;
    const nameDiff = a.name.localeCompare(b.name, 'zh');
    if (nameDiff !== 0) return nameDiff;
    const ha = health.get(a.url);
    const hb = health.get(b.url);
    // CF 验证失败不可信（出口被限），只提升验证通过的，不降级失败的
    const tier = (h?: LiveHealthEntry) => (h?.ok ? 0 : 1);
    if (tier(ha) !== tier(hb)) return tier(ha) - tier(hb);
    const sa = ha?.ok ? (ha.speedMs ?? 99999) : Number.POSITIVE_INFINITY;
    const sb = hb?.ok ? (hb.speedMs ?? 99999) : Number.POSITIVE_INFINITY;
    if (sa !== sb) return sa - sb;
    return lineRank(a.url) - lineRank(b.url);
  });
  // 归一后同频道线路合并，每频道最多 8 条、单主机最多 2 条，保证线路类型多样
  const perChannel = new Map<string, number>();
  const perHost = new Map<string, number>();
  const seenUrls = new Set<string>();
  const merged = sorted.filter((ch) => {
    if (seenUrls.has(ch.url)) return false;
    const key = normalizeChannelName(ch.name);
    const count = perChannel.get(key) || 0;
    if (count >= 8) return false;
    let host = '';
    try { host = new URL(ch.url).hostname; } catch { /* ignore */ }
    const hostKey = `${key}|${host}`;
    if ((perHost.get(hostKey) || 0) >= 2) return false;
    seenUrls.add(ch.url);
    perChannel.set(key, count + 1);
    perHost.set(hostKey, (perHost.get(hostKey) || 0) + 1);
    return true;
  });
  const capped = merged.slice(0, 2000);
  const m3u = ['#EXTM3U x-tvg-url="https://raw.githubusercontent.com/CCSH/IPTV/refs/heads/main/e.xml.gz"'];
  for (const ch of capped) {
    const group = ch.group || (groupRank('', ch.name) === 0 ? '央视频道' : groupRank('', ch.name) === 1 ? '卫视频道' : '地方频道');
    const logoName = ch.name.replace(/\s+/g, '').replace(/CCTV[-\s]?(\d+)/i, 'CCTV$1');
    const logo = `https://raw.githubusercontent.com/CCSH/IPTV/refs/heads/main/logo/${encodeURIComponent(logoName)}.png`;
    m3u.push(`#EXTINF:-1 tvg-name="${ch.name}" tvg-logo="${logo}" group-title="${group}",${ch.name}`);
    m3u.push(ch.url);
  }
  let validatedOk = 0;
  let validatedFail = 0;
  let unchecked = 0;
  for (const ch of candidates) {
    const h = health.get(ch.url);
    if (!h) unchecked++;
    else if (h.ok) validatedOk++;
    else validatedFail++;
  }
  const meta: CuratedLiveMeta = {
    updatedAt: new Date().toISOString(),
    channels: new Set(capped.map((c) => normalizeChannelName(c.name))).size,
    entries: capped.length,
    sourcesOk,
    validatedOk,
    validatedFail,
    unchecked,
  };
  await storage.put(KV_CURATED_LIVE_M3U, m3u.join('\n'));
  await storage.put(KV_CURATED_LIVE_META, JSON.stringify(meta));
  return meta;
}

async function probeLiveUrl(url: string): Promise<{ ok: boolean; speedMs: number }> {
  const start = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const resp = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': TVBOX_UA },
      redirect: 'follow',
    });
    if (!resp.ok || !resp.body) return { ok: false, speedMs: Date.now() - start };
    const reader = resp.body.getReader();
    const { value } = await reader.read();
    const text = new TextDecoder().decode(value || new Uint8Array());
    await reader.cancel().catch(() => undefined);
    clearTimeout(timer);
    if (!text.includes('#EXTM3U')) return { ok: false, speedMs: Date.now() - start };
    // 找第一个分片/子列表地址再验一次，避免清单能打开但分片全死
    const segLine = text.split(/\r?\n/).find((l) => l.trim() && !l.startsWith('#'));
    if (!segLine) return { ok: false, speedMs: Date.now() - start };
    const segUrl = new URL(segLine.trim(), resp.url || url).toString();
    const segController = new AbortController();
    const segTimer = setTimeout(() => segController.abort(), 5000);
    try {
      const segResp = await fetch(segUrl, {
        signal: segController.signal,
        headers: { 'User-Agent': TVBOX_UA },
        redirect: 'follow',
      });
      const ok = segResp.ok;
      await segResp.body?.cancel().catch(() => undefined);
      return { ok, speedMs: Date.now() - start };
    } finally {
      clearTimeout(segTimer);
    }
  } catch {
    return { ok: false, speedMs: Date.now() - start };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 分批验证直播线路（每条最多 2 个子请求：清单+分片）。
 * 优先验央视/卫视与从未验过的线路；验完重建 m3u。
 */
export async function validateLiveBatch(
  storage: Storage,
  maxEntries = 20,
): Promise<CuratedLiveMeta | null> {
  const candidates = await loadLiveCandidates(storage);
  if (candidates.length === 0) return null;
  const health = await loadLiveHealth(storage);
  const staleBefore = Date.now() - 24 * 60 * 60 * 1000;
  const pending = candidates
    .filter((ch) => {
      const h = health.get(ch.url);
      return !h || new Date(h.checkedAt).getTime() < staleBefore;
    })
    .sort((a, b) =>
      groupRank(a.group, a.name) - groupRank(b.group, b.name) ||
      cctvNumOf(a.name) - cctvNumOf(b.name));
  if (pending.length === 0) return loadCuratedLiveMeta(storage);

  const batch = pending.slice(0, maxEntries);
  const now = new Date().toISOString();
  let idx = 0;
  const workers = Array.from({ length: Math.min(8, batch.length) }, async () => {
    while (idx < batch.length) {
      const ch = batch[idx++];
      const result = await probeLiveUrl(ch.url);
      const prev = health.get(ch.url);
      health.set(ch.url, {
        ok: result.ok,
        speedMs: result.ok ? result.speedMs : undefined,
        checkedAt: now,
        streakFail: result.ok ? 0 : (prev?.streakFail || 0) + 1,
      });
    }
  });
  await Promise.all(workers);
  await storage.put(KV_CURATED_LIVE_HEALTH, JSON.stringify(Object.fromEntries(health)));
  const prevMeta = await loadCuratedLiveMeta(storage);
  const meta = await rebuildLiveM3u(storage, candidates, health, prevMeta?.sourcesOk || 0);
  console.log(`[live-tv] Validated batch ${batch.length}, ok ${meta.validatedOk}, fail ${meta.validatedFail}, unchecked ${meta.unchecked}`);
  return meta;
}

export async function hasLiveValidationPending(storage: Storage): Promise<boolean> {
  const candidates = await loadLiveCandidates(storage);
  if (candidates.length === 0) return false;
  const health = await loadLiveHealth(storage);
  const staleBefore = Date.now() - 24 * 60 * 60 * 1000;
  return candidates.some((ch) => {
    const h = health.get(ch.url);
    return !h || new Date(h.checkedAt).getTime() < staleBefore;
  });
}

export async function refreshCuratedLive(storage: Storage): Promise<CuratedLiveMeta | null> {
  const all: Channel[] = [];
  let sourcesOk = 0;
  for (const url of LIVE_SOURCES) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 20000);
      const resp = await fetch(url, {
        signal: controller.signal,
        headers: { 'User-Agent': TVBOX_UA },
        redirect: 'follow',
      });
      clearTimeout(timer);
      if (!resp.ok) continue;
      const text = await resp.text();
      const parsed = parseLiveList(text).filter(isTvChannel);
      if (parsed.length > 0) {
        sourcesOk++;
        all.push(...parsed);
      }
    } catch {
      // 单个源失败不影响其他源
    }
  }
  if (all.length === 0) return null;

  // 同频道最多保留 5 条线路（不同 URL），国内线路优先保留
  all.sort((a, b) => lineRank(a.url) - lineRank(b.url));
  const byName = new Map<string, Channel[]>();
  for (const raw of all) {
    const ch = { ...raw, name: canonicalChannelName(raw.name) };
    const key = normalizeChannelName(ch.name);
    if (!key) continue;
    const list = byName.get(key) || [];
    if (list.length < 8 && !list.some((c) => c.url === ch.url)) list.push(ch);
    byName.set(key, list);
  }
  const entries = [...byName.values()].flat()
    .sort((a, b) =>
      groupRank(a.group, a.name) - groupRank(b.group, b.name) ||
      cctvNumOf(a.name) - cctvNumOf(b.name) ||
      a.name.localeCompare(b.name, 'zh'));
  const capped = entries.slice(0, 2000);
  await storage.put(KV_CURATED_LIVE_CANDIDATES, JSON.stringify(capped));
  const health = await loadLiveHealth(storage);
  await rebuildLiveM3u(storage, capped, health, sourcesOk);
  // 立即验证第一批（央视优先），其余由 cron 分批验证
  const meta = await validateLiveBatch(storage, 16) || await loadCuratedLiveMeta(storage);
  if (!meta) return null;
  console.log(`[live-tv] Curated ${meta.channels} TV channels, ${meta.entries} entries from ${sourcesOk} sources`);
  return meta;
}

export async function loadCuratedLiveMeta(storage: Storage): Promise<CuratedLiveMeta | null> {
  const raw = await storage.get(KV_CURATED_LIVE_META);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as CuratedLiveMeta;
  } catch {
    return null;
  }
}

/** 稳定版直播覆盖：自有电视台列表 + 两个外部电视台列表作备份（分散来源） */
export async function buildLiveOverride(
  storage: Storage,
  workerBaseUrl?: string,
): Promise<TVBoxLive[] | undefined> {
  const meta = await loadCuratedLiveMeta(storage);
  if (!meta || !workerBaseUrl) return undefined;
  return [
    { name: '电视台直播', type: 0, url: `${workerBaseUrl.replace(/\/$/, '')}/live-tv.m3u` },
    { name: '移动IPv6直播', type: 0, url: 'https://raw.githubusercontent.com/fanmingming/live/main/tv/m3u/ipv6.m3u' },
    { name: '移动IPv6备用', type: 0, url: 'https://live.fanmingming.cn/tv/m3u/ipv6.m3u' },
    { name: 'Guovin直播', type: 0, url: 'https://raw.githubusercontent.com/Guovin/iptv-api/gd/output/ipv6/result.m3u' },
    { name: 'Guovin备用', type: 0, url: 'https://raw.githubusercontent.com/Guovin/iptv-api/gd/output/ipv4/result.m3u' },
    { name: '移动OTT直播', type: 0, url: 'https://raw.githubusercontent.com/CCSH/IPTV/refs/heads/main/live_lite.m3u' },
    { name: 'CCSH全量直播', type: 0, url: 'https://raw.githubusercontent.com/CCSH/IPTV/refs/heads/main/live.m3u' },
    { name: 'suxuang直播', type: 0, url: 'https://raw.githubusercontent.com/suxuang/myIPTV/main/ipv4.m3u' },
    { name: 'suxuang IPv6', type: 0, url: 'https://raw.githubusercontent.com/suxuang/myIPTV/main/ipv6.m3u' },
    { name: '央视卫视备用', type: 0, url: 'https://raw.githubusercontent.com/best-fan/iptv-sources/master/cn_all.m3u8' },
    { name: '电视台备用', type: 0, url: 'https://live.zbds.top/tv/iptv4.m3u' },
    { name: 'iptv-org中国', type: 0, url: 'https://iptv-org.github.io/iptv/countries/cn.m3u' },
  ];
}

/** cloud.me 北京节点测速回写：更新线路速度并按速度重排每频道线路。 */
export async function applyLiveSpeeds(
  storage: Storage,
  speeds: Record<string, number>,
): Promise<number> {
  const candidates = await loadLiveCandidates(storage);
  if (candidates.length === 0) return 0;
  const health = await loadLiveHealth(storage);
  const now = new Date().toISOString();
  let updated = 0;
  for (const [url, ms] of Object.entries(speeds)) {
    if (!Number.isFinite(ms) || ms <= 0) continue;
    health.set(url, { ok: true, speedMs: Math.round(ms), checkedAt: now, streakFail: 0 });
    updated++;
  }
  if (updated === 0) return 0;
  await storage.put(KV_CURATED_LIVE_HEALTH, JSON.stringify(Object.fromEntries(health)));
  const meta = await loadCuratedLiveMeta(storage);
  await rebuildLiveM3u(storage, candidates, health, meta?.sourcesOk || 0);
  return updated;
}

/** 待测速的直播线路：央视/卫视优先，最多 100 条。 */
export async function liveSpeedTargets(storage: Storage): Promise<string[]> {
  const candidates = await loadLiveCandidates(storage);
  const seen = new Set<string>();
  const urls: string[] = [];
  const sorted = [...candidates].sort((a, b) =>
    groupRank(a.group, a.name) - groupRank(b.group, b.name) ||
    cctvNumOf(a.name) - cctvNumOf(b.name));
  for (const ch of sorted) {
    if (groupRank(ch.group, ch.name) > 1) continue;
    if (!/^https?:\/\//i.test(ch.url) || seen.has(ch.url)) continue;
    seen.add(ch.url);
    urls.push(ch.url);
    if (urls.length >= 100) break;
  }
  return urls;
}
