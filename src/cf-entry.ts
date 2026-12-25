// Cloudflare Worker 入口

import { createApp } from './routes';
import { KVStorage } from './storage/kv';
import { runAggregation } from './aggregator';
import { DEFAULT_SPEED_TIMEOUT_MS, DEFAULT_SITE_TIMEOUT_MS, DEFAULT_FETCH_TIMEOUT_MS, KV_CRON_INTERVAL, KV_LAST_UPDATE, DEFAULT_CRON_INTERVAL, KV_STABLE_PUBLISH_ATTEMPT } from './core/config';
import type { AppConfig } from './core/types';
import { hasStableProbePending, runStableProbeJob, prepareRotationProbe } from './core/stable-job';
import { loadCuratedLiveMeta, refreshCuratedLive } from './core/live-tv';
import { startCloudmeSpeed, collectCloudmeSpeed, cloudmeDue } from './core/cloudme-speed';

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
  CLOUD_ME_API_KEY?: string;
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
    cloudMeApiKey: env.CLOUD_ME_API_KEY || undefined,
  };
}

export default {
  async fetch(request: Request, env: CfEnv, ctx: ExecutionContext): Promise<Response> {
    const storage = new KVStorage(env.KV);
    const config = buildConfig(env);
    if (!config.workerBaseUrl) config.workerBaseUrl = new URL(request.url).origin;
    // 记住自己的域名，定时任务没有 request 可推导，缺了直播覆盖会变成 0 个
    ctx.waitUntil((async () => {
      const saved = await storage.get('worker_base_url');
      if (saved !== config.workerBaseUrl) await storage.put('worker_base_url', config.workerBaseUrl!);
    })());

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
    if (!config.workerBaseUrl) {
      config.workerBaseUrl = (await storage.get('worker_base_url')) || undefined;
    }

    // 优先级：到期聚合 > 到期直播刷新 > 待探测任务 > 探测轮换。
    // 轮换在稳定版未满时几乎每 10 分钟都有新候选，若排在前面会长期饿死聚合与直播刷新。
    const intervalRaw = await storage.get(KV_CRON_INTERVAL);
    const intervalMinutes = intervalRaw ? parseInt(intervalRaw) : DEFAULT_CRON_INTERVAL;
    const lastUpdateRaw = await storage.get(KV_LAST_UPDATE);
    const aggregationDue = !lastUpdateRaw || lastUpdateRaw.startsWith('ERROR')
      || Date.now() - new Date(lastUpdateRaw).getTime() >= intervalMinutes * 60 * 1000;
    if (aggregationDue) {
      console.log(`[scheduled] Running aggregation (interval: ${intervalMinutes}min)`);
      ctx.waitUntil(runAggregation(storage, config));
      return;
    }

    // 电视台直播列表每 12 小时刷新一次（Guovin 每日两次测速，够用且省 KV 写入）
    const liveMeta = await loadCuratedLiveMeta(storage);
    if (!liveMeta || Date.now() - new Date(liveMeta.updatedAt).getTime() > 12 * 60 * 60 * 1000) {
      console.log('[scheduled] Refreshing curated TV live list');
      ctx.waitUntil(refreshCuratedLive(storage).then(() => undefined));
      return;
    }

    // cloud.me 国内节点测速：先收集上一轮结果，到期再发起新一轮（每 12 小时）
    if (config.cloudMeApiKey && await collectCloudmeSpeed(storage, config)) {
      console.log('[scheduled] Collected cloud.me speeds');
      return;
    }
    if (config.cloudMeApiKey && await cloudmeDue(storage)) {
      console.log('[scheduled] Starting cloud.me speed test');
      ctx.waitUntil(startCloudmeSpeed(storage, config).then(() => undefined));
      return;
    }

    // 待探测任务：独立调用执行探测并重建稳定版
    if (await hasStableProbePending(storage)) {
      console.log('[scheduled] Running stable probe job');
      ctx.waitUntil(runStableProbeJob(storage, config).then(() => undefined));
      return;
    }

    // 探测轮换：稳定版未满 50 时测下一批候选站，但每小时最多一轮（KV 免费版 put 1000次/天）
    const lastAttemptRaw = await storage.get(KV_STABLE_PUBLISH_ATTEMPT);
    let rotationDue = true;
    if (lastAttemptRaw) {
      try {
        const at = JSON.parse(lastAttemptRaw).at as string;
        rotationDue = Date.now() - new Date(at).getTime() >= 55 * 60 * 1000;
      } catch { /* 解析失败按到期处理 */ }
    }
    if (rotationDue && await prepareRotationProbe(storage, config)) {
      console.log('[scheduled] Running rotation probe');
      ctx.waitUntil(runStableProbeJob(storage, config).then(() => undefined));
      return;
    }
  },
};
