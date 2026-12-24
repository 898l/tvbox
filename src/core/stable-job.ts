// 稳定版探测任务：CF 聚合调用的子请求配额在拉母链接时基本耗尽，
// 同一调用内探测会全部 "Too many subrequests"。
// 因此聚合时只把候选池存入 KV，由独立调用（cron / 管理接口）执行探测，
// 再基于全量配置重建稳定版。独立调用有自己的子请求配额。

import type { Storage } from '../storage/interface';
import type { AppConfig, TVBoxConfig, TVBoxSite, TVBoxParse, TVBoxLive } from './types';
import {
  KV_MERGED_CONFIG,
  KV_MERGED_CONFIG_STABLE,
  KV_STABLE_PROFILE_REPORT,
  KV_STABLE_PROBE_PENDING,
  KV_STABLE_HEALTH_HISTORY,
  KV_STABLE_SITE_META,
  KV_STABLE_BACKUP,
  KV_STABLE_PUBLISH_ATTEMPT,
} from './config';
import {
  loadStableProfile,
  buildStableConfig,
  selectStableCandidates,
  type StableSiteMeta,
  type HealthHistoryEntry,
} from './stable-profile';
import { probeStablePool } from './stable-probe';
import { buildLiveOverride } from './live-tv';

export interface StableProbePending {
  createdAt: string;
  candidateSites: TVBoxSite[];
  parses: TVBoxParse[];
  lives: TVBoxLive[];
  siteMeta: [string, StableSiteMeta][];
  pinnedKeys: string[];
}

export async function saveStableProbePending(
  storage: Storage,
  pending: Omit<StableProbePending, 'createdAt'>,
): Promise<void> {
  const payload: StableProbePending = { ...pending, createdAt: new Date().toISOString() };
  await storage.put(KV_STABLE_PROBE_PENDING, JSON.stringify(payload));
}

export async function loadHealthHistory(
  storage: Storage,
): Promise<Map<string, HealthHistoryEntry>> {
  const raw = await storage.get(KV_STABLE_HEALTH_HISTORY);
  if (!raw) return new Map();
  try {
    return new Map(Object.entries(JSON.parse(raw) as Record<string, HealthHistoryEntry>));
  } catch {
    return new Map();
  }
}

export async function hasStableProbePending(storage: Storage): Promise<boolean> {
  const raw = await storage.get(KV_STABLE_PROBE_PENDING);
  return !!raw;
}

/** 执行待探测任务；无任务时返回 null。 */
export async function runStableProbeJob(
  storage: Storage,
  config: AppConfig,
): Promise<{ probedUrls: number; selectedSites: number; probedOk: number } | null> {
  const raw = await storage.get(KV_STABLE_PROBE_PENDING);
  if (!raw) return null;

  let pending: StableProbePending;
  try {
    pending = JSON.parse(raw) as StableProbePending;
  } catch {
    await storage.put(KV_STABLE_PROBE_PENDING, '');
    return null;
  }

  const fullRaw = await storage.get(KV_MERGED_CONFIG);
  if (!fullRaw) return null;
  const full = JSON.parse(fullRaw) as TVBoxConfig;

  const profile = await loadStableProfile(storage, {
    enabled: config.stableEnabled,
    maxSites: config.stableMaxSites,
  });
  if (!profile.enabled || !profile.probeEnabled) {
    await storage.put(KV_STABLE_PROBE_PENDING, '');
    return null;
  }

  const probe = await probeStablePool({
    candidateSites: pending.candidateSites || [],
    parses: pending.parses || [],
    lives: pending.lives || [],
    timeoutMs: Math.max(config.siteTimeoutMs, 5000),
    budget: config.stableProbeBudget ?? 40,
  });

  // 更新历史健康记录：连续失败 >=2 次的站点后续直接剔除。
  // 本轮成功率过低时失败多半是基础设施问题，不计入连续失败。
  const probeOkCount = [...probe.siteHealth.values()].filter((h) => h.status === 'ok').length;
  const probeSystematic = probe.siteHealth.size >= 10 && probeOkCount / probe.siteHealth.size < 0.2;
  const history = await loadHealthHistory(storage);
  const now = new Date().toISOString();
  for (const [key, entry] of probe.siteHealth) {
    const h = history.get(key) || { ok: 0, fail: 0, streakFail: 0 };
    if (entry.status === 'ok') {
      h.ok++; h.streakFail = 0; h.lastOkAt = now; h.lastSpeedMs = entry.speedMs;
      if (entry.categories && entry.categories.length > 0) h.categories = entry.categories;
    } else if (!probeSystematic) {
      h.fail++; h.streakFail++; h.lastFailAt = now;
    }
    history.set(key, h);
  }
  await storage.put(KV_STABLE_HEALTH_HISTORY, JSON.stringify(Object.fromEntries(history)));

  const { config: stableConfig, report } = buildStableConfig(full, profile, {
    pinnedKeys: pending.pinnedKeys || [],
    healthHistory: history,
    liveOverride: await buildLiveOverride(storage, config.workerBaseUrl),
    siteMeta: new Map(pending.siteMeta || []),
    siteHealth: probe.siteHealth,
    parseHealth: probe.parseHealth,
    liveHealth: probe.liveHealth,
  });

  await publishStable(storage, stableConfig, report);
  await storage.put(KV_STABLE_PROBE_PENDING, '');

  console.log(
    `[stable-job] Probed ${probe.probedUrls} URLs, stable ${report.selectedSites} sites, ` +
    `probed ok ${report.probedOk}, unknown ${report.probedUnknown}`,
  );
  return {
    probedUrls: probe.probedUrls,
    selectedSites: report.selectedSites,
    probedOk: report.probedOk,
  };
}

/** 候选探测排序：从未测过且无分类证据的优先，其次测过仍无分类，最后已有分类。 */
export function sortCandidatesForProbe(
  candidates: TVBoxSite[],
  history: Map<string, HealthHistoryEntry>,
): TVBoxSite[] {
  const rank = (site: TVBoxSite): number => {
    const h = history.get(site.key);
    const known = (site.categories && site.categories.length > 0) ||
      ((h?.categories || []).length > 0);
    const isCsp = site.type === 3 && !String(site.api).startsWith('http');
    if (!known && !h) return isCsp ? 1 : 0;
    if (!known) return isCsp ? 3 : 2;
    return 4;
  };
  return [...candidates].sort((a, b) => rank(a) - rank(b));
}

export async function saveStableSiteMeta(
  storage: Storage,
  siteMeta: Map<string, StableSiteMeta>,
  pinnedKeys: string[],
): Promise<void> {
  await storage.put(KV_STABLE_SITE_META, JSON.stringify({
    siteMeta: [...siteMeta.entries()],
    pinnedKeys,
  }));
}

export async function loadStableSiteMeta(
  storage: Storage,
): Promise<{ siteMeta: [string, StableSiteMeta][]; pinnedKeys: string[] }> {
  const raw = await storage.get(KV_STABLE_SITE_META);
  if (!raw) return { siteMeta: [], pinnedKeys: [] };
  try {
    const parsed = JSON.parse(raw) as { siteMeta: [string, StableSiteMeta][]; pinnedKeys: string[] };
    return { siteMeta: parsed.siteMeta || [], pinnedKeys: parsed.pinnedKeys || [] };
  } catch {
    return { siteMeta: [], pinnedKeys: [] };
  }
}

/**
 * 发布稳定版：质量门 + 备份。
 * 新版站点数骤降到上一版 70% 以下（多半是某次聚合拉取大面积失败）时，
 * 保留上一版继续服务；正常发布前把上一版存为备份供回滚。
 */
export async function publishStable(
  storage: Storage,
  stableConfig: TVBoxConfig,
  report: { selectedSites: number },
): Promise<boolean> {
  const prevReportRaw = await storage.get(KV_STABLE_PROFILE_REPORT);
  const prevConfigRaw = await storage.get(KV_MERGED_CONFIG_STABLE);
  if (prevReportRaw && prevConfigRaw) {
    try {
      const prev = JSON.parse(prevReportRaw) as { selectedSites?: number };
      const prevCount = prev.selectedSites || 0;
      if (prevCount >= 20 && report.selectedSites < prevCount * 0.7) {
        console.log(
          `[stable] Quality gate: new ${report.selectedSites} < 70% of prev ${prevCount}, keeping previous stable`,
        );
        await storage.put(KV_STABLE_PUBLISH_ATTEMPT, JSON.stringify({
          at: new Date().toISOString(), published: false, reason: 'quality_gate',
          selectedSites: report.selectedSites, previousSites: prevCount,
        }));
        return false;
      }
      await storage.put(KV_STABLE_BACKUP, JSON.stringify({
        savedAt: new Date().toISOString(),
        config: prevConfigRaw,
        report: prevReportRaw,
      }));
    } catch {
      // 备份失败不阻塞发布
    }
  }
  await storage.put(KV_MERGED_CONFIG_STABLE, JSON.stringify(stableConfig));
  await storage.put(KV_STABLE_PROFILE_REPORT, JSON.stringify(report));
  await storage.put(KV_STABLE_PUBLISH_ATTEMPT, JSON.stringify({
    at: new Date().toISOString(), published: true, selectedSites: report.selectedSites,
  }));
  return true;
}

/** 回滚到上一版稳定配置（与当前版互换，可再次回滚回来）。 */
export async function rollbackStable(storage: Storage): Promise<number | null> {
  const backupRaw = await storage.get(KV_STABLE_BACKUP);
  if (!backupRaw) return null;
  let backup: { config: string; report: string };
  try {
    backup = JSON.parse(backupRaw) as { config: string; report: string };
  } catch {
    return null;
  }
  const currentConfig = await storage.get(KV_MERGED_CONFIG_STABLE);
  const currentReport = await storage.get(KV_STABLE_PROFILE_REPORT);
  await storage.put(KV_MERGED_CONFIG_STABLE, backup.config);
  await storage.put(KV_STABLE_PROFILE_REPORT, backup.report);
  if (currentConfig && currentReport) {
    await storage.put(KV_STABLE_BACKUP, JSON.stringify({
      savedAt: new Date().toISOString(),
      config: currentConfig,
      report: currentReport,
    }));
  }
  try {
    return (JSON.parse(backup.report) as { selectedSites?: number }).selectedSites ?? null;
  } catch {
    return null;
  }
}

/**
 * 探测轮换：稳定版未满目标时，用全量配置生成下一批待探测任务。
 * 返回是否生成了任务。候选全部测过仍无分类时返回 false，避免空转。
 */
export async function prepareRotationProbe(
  storage: Storage,
  config: AppConfig,
): Promise<boolean> {
  const profile = await loadStableProfile(storage, {
    enabled: config.stableEnabled,
    maxSites: config.stableMaxSites,
  });
  if (!profile.enabled || !profile.probeEnabled) return false;

  const reportRaw = await storage.get(KV_STABLE_PROFILE_REPORT);
  if (reportRaw) {
    try {
      const report = JSON.parse(reportRaw) as { selectedSites?: number };
      if ((report.selectedSites || 0) >= profile.maxSites) return false;
    } catch { /* 继续 */ }
  }

  const fullRaw = await storage.get(KV_MERGED_CONFIG);
  if (!fullRaw) return false;
  const full = JSON.parse(fullRaw) as TVBoxConfig;
  const { siteMeta, pinnedKeys } = await loadStableSiteMeta(storage);
  const history = await loadHealthHistory(storage);

  const candidates = sortCandidatesForProbe(
    selectStableCandidates(full.sites || [], profile, {
      siteMeta: new Map(siteMeta),
      pinnedKeys,
      healthHistory: history,
    }, 8),
    history,
  );
  const fresh = candidates.some((site) => {
    const h = history.get(site.key);
    const known = (site.categories && site.categories.length > 0) ||
      ((h?.categories || []).length > 0);
    return !known && !h && !(site.type === 3 && !String(site.api).startsWith('http'));
  });
  if (!fresh) return false;

  await saveStableProbePending(storage, {
    candidateSites: candidates,
    parses: (full.parses || []).slice(0, 30),
    lives: (full.lives || []).slice(0, 20),
    siteMeta,
    pinnedKeys,
  });
  console.log('[stable] Rotation probe prepared');
  return true;
}
