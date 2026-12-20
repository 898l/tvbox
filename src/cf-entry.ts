// Cloudflare Worker 入口

import { createApp } from './routes';
import { KVStorage } from './storage/kv';
import { runAggregation } from './aggregator';
import { DEFAULT_SPEED_TIMEOUT_MS, DEFAULT_SITE_TIMEOUT_MS, DEFAULT_FETCH_TIMEOUT_MS, KV_CRON_INTERVAL, KV_LAST_UPDATE, DEFAULT_CRON_INTERVAL } from './core/config';
import type { AppConfig } from './core/types';
import { hasStableProbePending, runStableProbeJob, prepareRotationProbe } from './core/stable-job';
import { loadCuratedLiveMeta, refreshCuratedLive } from './core/live-tv';

interface CfEnv {
  KV: KVNamespace;
  REFRESH_TOKEN?: string;
  ADMIN_TOKEN?: string;
  SPEED_TIMEOUT_MS?: string;
  SITE_TIMEOUT_MS?: string;
  FETCH_TIMEOUT_MS?: string;
  WORKER_BASE_URL?: string;
  STABLE_ENABLED?: string;
  STABLE_MAX_SITES?: string;
  STABLE_PROBE_BUDGET?: string;
}

function buildConfig(env: CfEnv): AppConfig {
  return {
    adminToken: env.ADMIN_TOKEN,
    refreshToken: env.REFRESH_TOKEN,
    speedTimeoutMs: parseInt(env.SPEED_TIMEOUT_MS || '') || DEFAULT_SPEED_TIMEOUT_MS,
    siteTimeoutMs: parseInt(env.SITE_TIMEOUT_MS || '') || DEFAULT_SITE_TIMEOUT_MS,
    fetchTimeoutMs: parseInt(env.FETCH_TIMEOUT_MS || '') || DEFAULT_FETCH_TIMEOUT_MS,
    workerBaseUrl: env.WORKER_BASE_URL || undefined,
    stableEnabled: env.STABLE_ENABLED === undefined ? undefined : env.STABLE_ENABLED !== 'false',
    stableMaxSites: parseInt(env.STABLE_MAX_SITES || '') || undefined,
    stableProbeBudget: parseInt(env.STABLE_PROBE_BUDGET || '') || undefined,
  };
}

export default {
  async fetch(request: Request, env: CfEnv, ctx: ExecutionContext): Promise<Response> {
    const storage = new KVStorage(env.KV);
    const config = buildConfig(env);

    const app = createApp({
      storage,
      config,
      triggerRefresh: () => runAggregation(storage, config),
    });

    return app.fetch(request, env, ctx);
  },

  async scheduled(_event: ScheduledEvent, env: CfEnv, ctx: ExecutionContext): Promise<void> {
    const storage = new KVStorage(env.KV);
    const config = buildConfig(env);

    // 待探测任务优先：独立调用执行探测并重建稳定版
    if (await hasStableProbePending(storage)) {
      console.log('[scheduled] Running stable probe job');
      ctx.waitUntil(runStableProbeJob(storage, config).then(() => undefined));
      return;
    }

    // 探测轮换：稳定版未满 50 时每 10 分钟自动测下一批候选站
    if (await prepareRotationProbe(storage, config)) {
      console.log('[scheduled] Running rotation probe');
      ctx.waitUntil(runStableProbeJob(storage, config).then(() => undefined));
      return;
    }

    // 电视台直播列表每 6 小时刷新一次（独立调用，不占聚合配额）
    const liveMeta = await loadCuratedLiveMeta(storage);
    if (!liveMeta || Date.now() - new Date(liveMeta.updatedAt).getTime() > 6 * 60 * 60 * 1000) {
      console.log('[scheduled] Refreshing curated TV live list');
      ctx.waitUntil(refreshCuratedLive(storage).then(() => undefined));
      return;
    }

    // 间隔检查：wrangler.toml 定时触发，但按用户配置的间隔决定是否执行
    const intervalRaw = await storage.get(KV_CRON_INTERVAL);
    const intervalMinutes = intervalRaw ? parseInt(intervalRaw) : DEFAULT_CRON_INTERVAL;
    const lastUpdateRaw = await storage.get(KV_LAST_UPDATE);

    if (lastUpdateRaw && !lastUpdateRaw.startsWith('ERROR')) {
      const lastUpdate = new Date(lastUpdateRaw).getTime();
      const elapsed = Date.now() - lastUpdate;
      const intervalMs = intervalMinutes * 60 * 1000;

      if (elapsed < intervalMs) {
        console.log(`[scheduled] Skipping: ${Math.round(elapsed / 60000)}min since last update, interval is ${intervalMinutes}min`);
        return;
      }
    }

    console.log(`[scheduled] Running aggregation (interval: ${intervalMinutes}min)`);
    ctx.waitUntil(runAggregation(storage, config));
  },
};
