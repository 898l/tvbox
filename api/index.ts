// Vercel 入口：Hono 应用 + Upstash Redis 存储
import { handle } from 'hono/vercel';
import { createApp } from '../src/routes';
import { runAggregation } from '../src/aggregator';
import { refreshCuratedLive } from '../src/core/live-tv';
import { UpstashStorage } from '../src/storage/upstash';
import type { AppConfig } from '../src/core/types';

export const config = { runtime: 'nodejs', maxDuration: 60 };

const storage = new UpstashStorage(
  process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL || '',
  process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN || '',
);
const appConfig: AppConfig = {
  speedTimeoutMs: 5000, siteTimeoutMs: 3000, fetchTimeoutMs: 5000,
  adminToken: process.env.ADMIN_TOKEN,
  refreshToken: process.env.REFRESH_TOKEN,
  workerBaseUrl: process.env.WORKER_BASE_URL || (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : undefined),
  stableEnabled: process.env.STABLE_ENABLED !== 'false',
  stableMaxSites: parseInt(process.env.STABLE_MAX_SITES || '') || undefined,
  cloudMeApiKey: process.env.CLOUD_ME_API_KEY || undefined,
};
const app = createApp({ storage, config: appConfig, triggerRefresh: () => runAggregation(storage, appConfig) });

// Vercel Cron（Hobby 每天一次）：聚合 + 直播刷新
app.get('/api/cron', async (c) => {
  if (process.env.CRON_SECRET && c.req.header('authorization') !== `Bearer ${process.env.CRON_SECRET}`) {
    return c.json({ error: 'Unauthorized' }, 401);
  }
  await runAggregation(storage, appConfig);
  await refreshCuratedLive(storage).catch(() => null);
  return c.json({ success: true });
});

export default handle(app);
