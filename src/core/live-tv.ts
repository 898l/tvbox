// 电视台专用直播列表：只保留各电视台频道（央视/卫视/港澳台/地方台），
// 剔除国内直播平台（虎牙/斗鱼/B站/抖音/快手/YY 等）与电影/游戏/音乐轮播。
// 从多个公开 IPTV 列表合并、过滤、去重后存 KV，由 /live-tv.m3u 对外提供。

import type { Storage } from '../storage/interface';
import type { TVBoxLive } from './types';
import { KV_CURATED_LIVE_M3U, KV_CURATED_LIVE_META } from './config';
import { TVBOX_UA } from './config';

const LIVE_SOURCES = [
  'https://raw.githubusercontent.com/best-fan/iptv-sources/master/cn_all.m3u8',
  'https://live.zbds.top/tv/iptv4.m3u',
  'https://raw.githubusercontent.com/CCSH/IPTV/refs/heads/main/live_lite.m3u',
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
    if (line.startsWith('#')) continue;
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
  if (!ch.name || /^\d{8}\s/.test(ch.name)) return false;
  if (PLATFORM_RE.test(`${ch.name} ${ch.group} ${ch.url}`)) return false;
  if (ch.group && NON_TV_GROUP_RE.test(ch.group) && !TV_GROUP_RE.test(ch.group)) return false;
  if (ch.group && TV_GROUP_RE.test(ch.group)) return true;
  return TV_NAME_RE.test(ch.name);
}

function normalizeChannelName(name: string): string {
  return name
    .replace(/\s+/g, '')
    .replace(/[-_]/g, '')
    .replace(/\(.*?\)|（.*?）|\[.*?\]/g, '')
    .replace(/高清|超清|标清|HD|4K|1080P|720P/gi, '')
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
}

export async function refreshCuratedLive(storage: Storage): Promise<CuratedLiveMeta | null> {
  const all: Channel[] = [];
  let sourcesOk = 0;
  for (const url of LIVE_SOURCES) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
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

  // 同频道最多保留 3 条线路（不同 URL），按央视→卫视→港澳台→地方排序
  const byName = new Map<string, Channel[]>();
  for (const ch of all) {
    const key = normalizeChannelName(ch.name);
    if (!key) continue;
    const list = byName.get(key) || [];
    if (list.length < 3 && !list.some((c) => c.url === ch.url)) list.push(ch);
    byName.set(key, list);
  }
  const cctvNum = (name: string): number => {
    const m = name.match(/CCTV[-\s]?(\d+)/i);
    return m ? parseInt(m[1], 10) : 999;
  };
  const entries = [...byName.values()].flat()
    .sort((a, b) =>
      groupRank(a.group, a.name) - groupRank(b.group, b.name) ||
      cctvNum(a.name) - cctvNum(b.name) ||
      a.name.localeCompare(b.name, 'zh'));
  const capped = entries.slice(0, 800);

  const m3u = ['#EXTM3U x-tvg-url="https://raw.githubusercontent.com/CCSH/IPTV/refs/heads/main/e.xml.gz"'];
  for (const ch of capped) {
    const group = ch.group || (groupRank('', ch.name) === 0 ? '央视频道' : groupRank('', ch.name) === 1 ? '卫视频道' : '地方频道');
    const logoName = ch.name.replace(/\s+/g, '').replace(/CCTV[-\s]?(\d+)/i, 'CCTV$1');
    const logo = `https://raw.githubusercontent.com/CCSH/IPTV/refs/heads/main/logo/${encodeURIComponent(logoName)}.png`;
    m3u.push(`#EXTINF:-1 tvg-name="${ch.name}" tvg-logo="${logo}" group-title="${group}",${ch.name}`);
    m3u.push(ch.url);
  }
  const meta: CuratedLiveMeta = {
    updatedAt: new Date().toISOString(),
    channels: byName.size,
    entries: capped.length,
    sourcesOk,
  };
  await storage.put(KV_CURATED_LIVE_M3U, m3u.join('\n'));
  await storage.put(KV_CURATED_LIVE_META, JSON.stringify(meta));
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
    { name: '央视卫视备用', type: 0, url: 'https://raw.githubusercontent.com/best-fan/iptv-sources/master/cn_all.m3u8' },
    { name: '电视台备用', type: 0, url: 'https://live.zbds.top/tv/iptv4.m3u' },
  ];
}
