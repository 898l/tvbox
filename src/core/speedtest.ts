// 测速：配置 CLOUD_ME_API_KEY 时用 cloud.me 国内节点批量测速；未配置时本地 HTTP 直连测速

import { TVBOX_UA } from './config';
import type { TVBoxSite } from './types';

export interface SpeedResult {
  key: string;
  speedMs: number | null; // null = 不可达或超时
}

/**
 * 对单个 URL 做 HTTP GET 测速，返回 TTFB（毫秒）
 */
export async function httpSpeedTest(url: string, timeoutMs: number): Promise<number | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const start = Date.now();
    const resp = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': TVBOX_UA },
    });
    const speedMs = Date.now() - start;

    if (!resp.ok) {
      try { await resp.body?.cancel(); } catch { /* ignore */ }
      return null;
    }

    // 只测 TTFB，不下载完整 body（JS 库/列表文件可能很大）
    try { await resp.body?.cancel(); } catch { /* ignore */ }
    return speedMs;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 批量测速可测的站点（并发），返回 key → speedMs 映射
 *
 * 可测条件：
 * - type=1 (MacCMS)：用 api + ?ac=list
 * - type=0 (XML)：直接探测 api
 * - type=3 且 api 是 URL（非 csp_/py_/js_ 开头）：探测 api
 * - type=3 且 api 是类名：跳过
 */
export async function batchSiteSpeedTest(
  sites: TVBoxSite[],
  timeoutMs: number,
  cloudMeApiKey?: string,
): Promise<Map<string, number | null>> {
  if (cloudMeApiKey) {
    try {
      return await cloudMeBatchSpeedTest(sites, cloudMeApiKey);
    } catch (err) {
      console.warn('[speedtest] cloud.me failed, falling back to local HTTP:', err);
    }
  }
  const tasks: Array<{ key: string; url: string }> = [];

  for (const site of sites) {
    const url = getTestableUrl(site);
    if (url) {
      tasks.push({ key: site.key, url });
    }
  }

  if (tasks.length === 0) return new Map();

  // 唯一 URL 去重：多个站点共享同一 JS 库时只测一次，结果回填
  const urlToKeys = new Map<string, string[]>();
  for (const { key, url } of tasks) {
    const keys = urlToKeys.get(url);
    if (keys) keys.push(key);
    else urlToKeys.set(url, [key]);
  }
  const uniqueTasks = [...urlToKeys.entries()].map(([url, keys]) => ({ url, keys }));

  console.log(`[speedtest] Testing ${tasks.length} sites (${uniqueTasks.length} unique URLs)...`);

  const speedMap = new Map<string, number | null>();
  const concurrency = 20;
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, uniqueTasks.length) }, async () => {
    while (cursor < uniqueTasks.length) {
      const { url, keys } = uniqueTasks[cursor++];
      const speedMs = await httpSpeedTest(url, timeoutMs);
      for (const key of keys) speedMap.set(key, speedMs);
    }
  });
  await Promise.all(workers);

  const passed = [...speedMap.values()].filter((v) => v !== null).length;
  console.log(`[speedtest] ${passed}/${speedMap.size} sites reachable`);

  return speedMap;
}

/**
 * 根据测速结果给站点 name 追加延迟标记
 * 格式：站名 [0.4s]
 */
export function appendSpeedToName(sites: TVBoxSite[], speedMap: Map<string, number | null>): TVBoxSite[] {
  return sites.map((site) => {
    const speedMs = speedMap.get(site.key);
    if (speedMs == null) return site;
    const seconds = (speedMs / 1000).toFixed(1);
    return { ...site, name: `${site.name || site.key} [${seconds}s]` };
  });
}

/**
 * 过滤不可达站点：移除 speedMs === null（不可达/超时）的站点
 *
 * 安全阀：如果过滤后站点数 < 原始的 30%，回退不过滤（防网络抖动误杀）
 * 不可测站点（type=3 JAR 类名等）不受影响，直接保留
 */
export function filterUnreachableSites(
  sites: TVBoxSite[],
  speedMap: Map<string, number | null>,
): { sites: TVBoxSite[]; filtered: number } {
  const totalTestable = [...speedMap.keys()].length;
  if (totalTestable === 0) return { sites, filtered: 0 };

  const reachable: TVBoxSite[] = [];
  const unreachable: TVBoxSite[] = [];

  for (const site of sites) {
    const speed = speedMap.get(site.key);
    if (speed === undefined) {
      // 不可测站点（没在 speedMap 中）→ 保留
      reachable.push(site);
    } else if (speed !== null) {
      // 可达
      reachable.push(site);
    } else {
      // 不可达
      unreachable.push(site);
    }
  }

  // 安全阀：过滤后可测站点占比 < 10%，回退不过滤（大概率是网络问题而非站点全死）
  const reachableTestable = reachable.filter(s => speedMap.has(s.key)).length;
  if (totalTestable > 0 && reachableTestable / totalTestable < 0.1) {
    console.warn(`[speedtest] Safety valve: only ${reachableTestable}/${totalTestable} testable sites reachable (<10%), keeping all`);
    return { sites, filtered: 0 };
  }

  console.log(`[speedtest] Filtered ${unreachable.length} unreachable sites (${reachable.length} kept)`);
  return { sites: reachable, filtered: unreachable.length };
}

/**
 * 提取站点的可测 URL，不可测返回 null
 */
function getTestableUrl(site: TVBoxSite): string | null {
  const api = site.api || '';

  if (site.type === 1) {
    // MacCMS: 用 ?ac=list 探测
    return api.includes('?') ? `${api}&ac=list` : `${api}?ac=list`;
  }

  if (site.type === 0) {
    // XML: 直接探测
    if (api.startsWith('http')) return api;
    return null;
  }

  if (site.type === 3) {
    // JAR: 只有 api 是 URL 时才能测
    if (api.startsWith('http://') || api.startsWith('https://')) return api;
    return null;
  }

  return null;
}

// ─── cloud.me 批量测速 ───────────────────────────────────────────────
// API: POST /api/v1/tests {kind:'http', mode:'batch', targets, selection}
// 每批最多 20 个目标；额度按 目标数 × 节点数 计（免费档约 1000 点/5h、6000 点/7d）。

const CLOUD_ME_API = 'https://www.cloud.me/api/v1';
const CLOUD_ME_BATCH = 20;
const CLOUD_ME_NODES = 3;

async function cloudMeFetch(apiKey: string, path: string, body?: unknown): Promise<any> {
  const resp = await fetch(CLOUD_ME_API + path, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) throw new Error(`cloud.me ${path} -> ${resp.status}: ${JSON.stringify(data).slice(0, 200)}`);
  return data;
}

function cloudMeExtractMs(result: any): number | null {
  const t = result?.timing || {};
  for (const v of [t.ttfb_ms, result?.ttfb_ms, t.total_ms, result?.total_ms]) {
    if (typeof v === 'number' && v > 0) return v;
  }
  return null;
}

export async function cloudMeBatchSpeedTest(
  sites: TVBoxSite[],
  apiKey: string,
): Promise<Map<string, number | null>> {
  const urlToKeys = new Map<string, string[]>();
  for (const site of sites) {
    const url = getTestableUrl(site);
    if (url && url.startsWith('https://')) {
      urlToKeys.set(url, [...(urlToKeys.get(url) || []), site.key]);
    }
  }
  const targets = [...urlToKeys.keys()];
  const speedMap = new Map<string, number | null>();
  for (const keys of urlToKeys.values()) for (const k of keys) speedMap.set(k, null);
  if (targets.length === 0) return speedMap;

  console.log(`[speedtest] cloud.me testing ${targets.length} unique URLs (${CLOUD_ME_NODES} CN nodes)...`);
  const byTarget = new Map<string, number[]>();
  for (let i = 0; i < targets.length; i += CLOUD_ME_BATCH) {
    const chunk = targets.slice(i, i + CLOUD_ME_BATCH);
    const created = await cloudMeFetch(apiKey, '/tests', {
      kind: 'http',
      mode: 'batch',
      targets: chunk,
      selection: { regions: ['cn'], count: CLOUD_ME_NODES },
    });
    const testId = created.id || created.summary?.id;
    if (!testId) throw new Error('cloud.me: no test id');
    let detail: any = null;
    for (let attempt = 0; attempt < 60; attempt++) {
      await new Promise((r) => setTimeout(r, 10000));
      detail = await cloudMeFetch(apiKey, `/tests/${testId}?limit=1000`);
      if (detail.summary?.finished_at || detail.summary?.status === 'finished') break;
    }
    for (const r of detail?.results || []) {
      if (r.status !== 'ok' || !r.target) continue;
      const ms = cloudMeExtractMs(r.result || {});
      if (ms === null) continue;
      const u = new URL(r.target);
      const k = `${u.protocol}//${u.host}${u.pathname}`;
      byTarget.set(k, [...(byTarget.get(k) || []), ms]);
    }
  }

  for (const [url, keys] of urlToKeys) {
    const u = new URL(url);
    const samples = byTarget.get(`${u.protocol}//${u.host}${u.pathname}`);
    if (!samples?.length) continue;
    const sorted = [...samples].sort((a, b) => a - b);
    const median = Math.round(sorted[Math.floor(sorted.length / 2)]);
    for (const k of keys) speedMap.set(k, median);
  }
  const passed = [...speedMap.values()].filter((v) => v !== null).length;
  console.log(`[speedtest] cloud.me ${passed}/${speedMap.size} sites reachable`);
  return speedMap;
}
