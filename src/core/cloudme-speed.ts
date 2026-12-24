// cloud.me 国内节点测速：每 12 小时对稳定版站点做一次批量 HTTP 测速，
// 用国内节点中位 TTFB 更新健康账本速度，使排序更贴近国内网络。
// 额度：约 38 目标 × 3 节点 ≈ 114 点/轮，每天 2 轮，远低于 1000/5h、6000/7d。

import type { Storage } from '../storage/interface';
import type { AppConfig, TVBoxConfig, TVBoxSite } from './types';
import {
  KV_MERGED_CONFIG,
  KV_MERGED_CONFIG_STABLE,
  KV_STABLE_HEALTH_HISTORY,
  KV_CLOUDME_PENDING,
  KV_CLOUDME_LAST_RUN,
} from './config';
import { loadHealthHistory, loadStableSiteMeta, publishStable } from './stable-job';
import { buildStableConfig, loadStableProfile } from './stable-profile';
import { buildLiveOverride, applyLiveSpeeds, liveSpeedTargets } from './live-tv';

const API_BASE = 'https://www.cloud.me/api/v1';

interface CloudmePending {
  testId: string;
  startedAt: string;
  urlToKeys: Record<string, string[]>;
  // cloud.me 每批最多 20 个目标，剩余目标排队，收集完一批自动发起下一批
  queue?: Array<{ url: string; keys: string[] }>;
}

function testableUrl(site: TVBoxSite): string | null {
  if (site.type === 1 && site.api?.startsWith('https://')) {
    return site.api.includes('?') ? `${site.api}&ac=list` : `${site.api}?ac=list`;
  }
  if (site.type === 0 && site.api?.startsWith('https://')) return site.api;
  if (typeof site.ext === 'string' && site.ext.startsWith('https://')) return site.ext;
  if (site.api?.startsWith('https://')) return site.api;
  return null;
}

function targetKey(url: string): string {
  try {
    const u = new URL(url);
    return `${u.origin}${u.pathname}`;
  } catch {
    return url;
  }
}

async function apiFetch(apiKey: string, path: string, init?: RequestInit): Promise<Response> {
  return fetch(`${API_BASE}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      ...(init?.headers || {}),
    },
  });
}

/** 发起一轮测速（已有待收集任务时不重复发起）。 */
export async function startCloudmeSpeed(
  storage: Storage,
  config: AppConfig,
): Promise<{ started: boolean; targets?: number; reason?: string }> {
  if (!config.cloudMeApiKey) return { started: false, reason: 'no_api_key' };
  const existing = await storage.get(KV_CLOUDME_PENDING);
  if (existing) return { started: false, reason: 'pending' };

  const stableRaw = await storage.get(KV_MERGED_CONFIG_STABLE);
  if (!stableRaw) return { started: false, reason: 'no_stable' };
  const stable = JSON.parse(stableRaw) as TVBoxConfig;

  const urlToKeys = new Map<string, string[]>();
  for (const site of stable.sites || []) {
    const url = testableUrl(site);
    if (!url) continue;
    const keys = urlToKeys.get(url) || [];
    keys.push(site.key);
    urlToKeys.set(url, keys);
  }
  // 直播线路也测速（央视/卫视优先），key 以 live: 前缀区分
  for (const url of await liveSpeedTargets(storage)) {
    const keys = urlToKeys.get(url) || [];
    keys.push(`live:${url}`);
    urlToKeys.set(url, keys);
  }
  const allTargets = [...urlToKeys.keys()].slice(0, 160);
  const targets = allTargets.slice(0, 20);
  if (targets.length === 0) return { started: false, reason: 'no_targets' };

  const resp = await apiFetch(config.cloudMeApiKey, '/tests', {
    method: 'POST',
    body: JSON.stringify({
      kind: 'http',
      mode: 'batch',
      targets,
      // cloud.me 国内仅京/渝/苏/川/沪腾讯云节点，无河北/移动节点，用北京节点
      selection: { regions: ['cn:CN-BJ'], count: 1 },
    }),
  });
  if (!resp.ok) {
    console.log(`[cloudme] Start failed: ${resp.status}`);
    return { started: false, reason: `http_${resp.status}` };
  }
  const data = (await resp.json()) as { id?: string; summary?: { id?: string } };
  const testId = data.id || data.summary?.id;
  if (!testId) return { started: false, reason: 'no_test_id' };

  const pending: CloudmePending = {
    testId,
    startedAt: new Date().toISOString(),
    urlToKeys: Object.fromEntries(
      targets.map((t) => [targetKey(t), urlToKeys.get(t) || []]),
    ),
    queue: allTargets.slice(20).map((t) => ({ url: t, keys: urlToKeys.get(t) || [] })),
  };
  await storage.put(KV_CLOUDME_PENDING, JSON.stringify(pending));
  await storage.put(KV_CLOUDME_LAST_RUN, pending.startedAt);
  console.log(`[cloudme] Started test ${testId} for ${targets.length} targets`);
  return { started: true, targets: targets.length };
}

function extractMs(result: Record<string, unknown>): number | null {
  const timing = (result.timing || {}) as Record<string, unknown>;
  for (const v of [timing.ttfb_ms, result.ttfb_ms, timing.total_ms, result.total_ms]) {
    if (typeof v === 'number' && v > 0) return v;
  }
  return null;
}

/** 收集已完成的测速结果，更新速度并重建稳定版排序。未完成返回 false。 */
export async function collectCloudmeSpeed(
  storage: Storage,
  config: AppConfig,
): Promise<boolean> {
  if (!config.cloudMeApiKey) return false;
  const raw = await storage.get(KV_CLOUDME_PENDING);
  if (!raw) return false;
  let pending: CloudmePending;
  try {
    pending = JSON.parse(raw) as CloudmePending;
  } catch {
    await storage.put(KV_CLOUDME_PENDING, '');
    return false;
  }
  // 超过 30 分钟未完成则放弃，避免卡住后续轮次
  if (Date.now() - new Date(pending.startedAt).getTime() > 30 * 60 * 1000) {
    await storage.put(KV_CLOUDME_PENDING, '');
    return false;
  }

  const resp = await apiFetch(
    config.cloudMeApiKey,
    `/tests/${encodeURIComponent(pending.testId)}?limit=1000`,
  );
  if (!resp.ok) return false;
  const data = (await resp.json()) as {
    summary?: { finished_at?: string; status?: string };
    results?: Array<Record<string, unknown>>;
  };
  if (!data.summary?.finished_at && data.summary?.status !== 'finished') return false;

  const byTarget = new Map<string, number[]>();
  for (const r of data.results || []) {
    if (r.status !== 'ok') continue;
    const target = typeof r.target === 'string' ? r.target : '';
    const result = (r.result || {}) as Record<string, unknown>;
    const ms = extractMs(result);
    if (!target || ms === null) continue;
    const key = targetKey(target);
    const list = byTarget.get(key) || [];
    list.push(ms);
    byTarget.set(key, list);
  }

  const history = await loadHealthHistory(storage);
  let updated = 0;
  const liveSpeeds: Record<string, number> = {};
  for (const [key, samples] of byTarget) {
    samples.sort((a, b) => a - b);
    const median = samples[Math.floor(samples.length / 2)];
    for (const siteKey of pending.urlToKeys[key] || []) {
      if (siteKey.startsWith('live:')) {
        liveSpeeds[siteKey.slice(5)] = median;
        continue;
      }
      const h = history.get(siteKey) || { ok: 0, fail: 0, streakFail: 0 };
      h.lastSpeedMs = Math.round(median);
      history.set(siteKey, h);
      updated++;
    }
  }
  if (Object.keys(liveSpeeds).length > 0) {
    const liveUpdated = await applyLiveSpeeds(storage, liveSpeeds);
    console.log(`[cloudme] Live speeds updated for ${liveUpdated} lines`);
  }
  await storage.put(KV_STABLE_HEALTH_HISTORY, JSON.stringify(Object.fromEntries(history)));
  await storage.put(KV_CLOUDME_PENDING, '');
  console.log(`[cloudme] Collected speeds for ${updated} sites`);

  // 还有排队目标则立即发起下一批（每批 20 个）
  if (pending.queue && pending.queue.length > 0) {
    const chunk = pending.queue.slice(0, 20);
    const resp2 = await apiFetch(config.cloudMeApiKey, '/tests', {
      method: 'POST',
      body: JSON.stringify({
        kind: 'http',
        mode: 'batch',
        targets: chunk.map((c) => c.url),
        selection: { regions: ['cn:CN-BJ'], count: 1 },
      }),
    });
    if (resp2.ok) {
      const data2 = (await resp2.json()) as { id?: string; summary?: { id?: string } };
      const testId2 = data2.id || data2.summary?.id;
      if (testId2) {
        const next: CloudmePending = {
          testId: testId2,
          startedAt: new Date().toISOString(),
          urlToKeys: Object.fromEntries(chunk.map((c) => [targetKey(c.url), c.keys])),
          queue: pending.queue.slice(20),
        };
        await storage.put(KV_CLOUDME_PENDING, JSON.stringify(next));
        console.log(`[cloudme] Started next batch ${testId2} for ${chunk.length} targets`);
      }
    }
  }

  // 用新速度重建稳定版排序
  const fullRaw = await storage.get(KV_MERGED_CONFIG);
  if (fullRaw && updated > 0) {
    const full = JSON.parse(fullRaw) as TVBoxConfig;
    const profile = await loadStableProfile(storage, {
      enabled: config.stableEnabled,
      maxSites: config.stableMaxSites,
    });
    // stable_site_meta 存的是 { siteMeta: [key, meta][], pinnedKeys }，
    // 必须用 loadStableSiteMeta 解析：直接 Object.entries 会把所有站点
    // 都当成同一未知母链接，perSourceCap 把选站卡死在 7 个。
    const { siteMeta, pinnedKeys } = await loadStableSiteMeta(storage);
    const { config: stableConfig, report } = buildStableConfig(full, profile, {
      healthHistory: history,
      liveOverride: await buildLiveOverride(storage, config.workerBaseUrl),
      siteMeta: new Map(siteMeta),
      pinnedKeys,
    });
    await publishStable(storage, stableConfig, report);
  }
  return true;
}

export async function cloudmeDue(storage: Storage): Promise<boolean> {
  const last = await storage.get(KV_CLOUDME_LAST_RUN);
  if (!last) return true;
  return Date.now() - new Date(last).getTime() >= 12 * 60 * 60 * 1000;
}

/** 外部测速结果回写：更新健康账本速度，并按新速度重排现有稳定版站点顺序。 */
export async function applySpeedUpdates(
  storage: Storage,
  config: AppConfig,
  speeds: Record<string, number>,
): Promise<number> {
  const history = await loadHealthHistory(storage);
  let updated = 0;
  for (const [siteKey, ms] of Object.entries(speeds)) {
    if (!Number.isFinite(ms) || ms <= 0) continue;
    const h = history.get(siteKey) || { ok: 0, fail: 0, streakFail: 0 };
    h.lastSpeedMs = Math.round(ms);
    history.set(siteKey, h);
    updated++;
  }
  if (updated === 0) return 0;
  await storage.put(KV_STABLE_HEALTH_HISTORY, JSON.stringify(Object.fromEntries(history)));

  // 只重排现有稳定版顺序，不重新选站（避免分类/来源元数据缺失时选站骤降）
  const stableRaw = await storage.get(KV_MERGED_CONFIG_STABLE);
  if (stableRaw) {
    const stable = JSON.parse(stableRaw) as TVBoxConfig;
    const sites = [...(stable.sites || [])];
    // 打开速度不只看 api 首字节：直连站打开即列表，DRPY 要加载 JS，CSP 要加载 JAR+爬上游站。
    // 按类型分层排序（直连 > DRPY > CSP），层内按测速升序。
    const typeRank = (site: TVBoxSite): number => {
      if (site.type === 0 || site.type === 1) return 0;
      if (/drpy|\.js($|\?)/i.test(site.api || '')) return 1;
      return 2;
    };
    sites.sort((a, b) => {
      const rankDiff = typeRank(a) - typeRank(b);
      if (rankDiff !== 0) return rankDiff;
      const sa = history.get(a.key)?.lastSpeedMs ?? Number.POSITIVE_INFINITY;
      const sb = history.get(b.key)?.lastSpeedMs ?? Number.POSITIVE_INFINITY;
      return sa - sb;
    });
    stable.sites = sites;
    await storage.put(KV_MERGED_CONFIG_STABLE, JSON.stringify(stable));
  }
  return updated;
}
