// 稳定版候选限量探测：只测候选池，不测全部 743 站。
//
// CF Workers 免费版每次调用 50 个子请求，聚合本身还要拉母链接，
// 所以探测必须有预算：默认把预算按 站点 65% / 解析 20% / 直播 15% 分配，
// 唯一 URL 去重后探测（如多个 DRPY 站共享同一 JS 库只测一次）。
// 探测口径：
// - direct(type0/1)：请求 ac=list，要求返回可解析且含非空 list/class/vod 数据；
// - drpy/csp：优先测 ext 依赖 URL（审计显示 ext 腐烂是主要故障面），
//   无 ext 时 drpy 测 api 库文件，csp 无 ext 则不测（JAR 共享，逐站测无意义）；
// - parses：只判可达（不带真实影视地址实际解析）；
// - lives：要求列表内容像 m3u/txt（不拉直播流）。

import type { TVBoxSite, TVBoxParse, TVBoxLive } from './types';
import type { HealthEntry } from './stable-profile';
import { normalizeUrlLike, extractUrls, containsLocalRef, siteCategory } from './stable-profile';
import { TVBOX_UA } from './config';

export interface StableProbeRequest {
  candidateSites: TVBoxSite[];
  parses: TVBoxParse[];
  lives: TVBoxLive[];
  timeoutMs: number;
  budget: number;
}

export interface StableProbeResult {
  siteHealth: Map<string, HealthEntry>;
  parseHealth: Map<string, HealthEntry>;
  liveHealth: Map<string, HealthEntry>;
  probedUrls: number;
}

interface ProbeTask {
  url: string;
  kind: 'direct' | 'dependency' | 'parse' | 'live';
  apply: (entry: HealthEntry) => void;
}

export function getSiteProbeUrl(site: TVBoxSite): { url: string; kind: 'direct' | 'dependency' } | null {
  const category = siteCategory(site);
  if (category === 'direct') {
    const api = normalizeUrlLike(site.api);
    if (!/^https:\/\//i.test(api)) return null;
    if (site.type === 1) {
      return { url: api.includes('?') ? `${api}&ac=list` : `${api}?ac=list`, kind: 'direct' };
    }
    return { url: api, kind: 'direct' };
  }
  if (category === 'drpy' || category === 'csp') {
    const extUrls = extractUrls(site.ext).filter(
      (u) => /^https:\/\//i.test(u) && !containsLocalRef(u),
    );
    if (extUrls.length > 0) return { url: extUrls[0], kind: 'dependency' };
    if (category === 'drpy' && /^https:\/\//i.test(normalizeUrlLike(site.api))) {
      return { url: normalizeUrlLike(site.api), kind: 'dependency' };
    }
    return null;
  }
  return null;
}

async function fetchLimited(url: string, timeoutMs: number, maxBytes = 65536): Promise<{ ok: boolean; status: number; text: string; speedMs: number }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const start = Date.now();
  try {
    const resp = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': TVBOX_UA },
      redirect: 'follow',
    });
    const speedMs = Date.now() - start;
    let text = '';
    if (resp.body) {
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let received = 0;
      try {
        while (received < maxBytes) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            received += value.byteLength;
            text += decoder.decode(value, { stream: true });
          }
        }
      } finally {
        try { await reader.cancel(); } catch { /* ignore */ }
      }
    } else {
      text = (await resp.text()).slice(0, maxBytes);
    }
    return { ok: resp.ok, status: resp.status, text, speedMs };
  } finally {
    clearTimeout(timer);
  }
}

function validateDirect(text: string): boolean {
  const body = text.trim();
  if (!body) return false;
  // XML 采集接口
  if (body.startsWith('<')) {
    return /<(vod|list|class)[\s>]/i.test(body);
  }
  try {
    const json = JSON.parse(body) as Record<string, unknown>;
    const list = json.list;
    const cls = json.class;
    const hasList = Array.isArray(list) && list.length > 0;
    const hasClass = Array.isArray(cls) && cls.length > 0;
    // 严格口径：必须有非空 list（仅 class 非空的入口在审计中被判存疑）
    return hasList || (json.code === 1 && hasClass && hasList);
  } catch {
    return false;
  }
}

function extractCategories(kind: string, text: string): string[] {
  if (kind === 'direct') {
    const body = text.trim();
    if (body.startsWith('<')) {
      return [...body.matchAll(/<ty[^>]*>([^<]+)<\/ty>/gi)].map((m) => m[1].trim()).filter(Boolean).slice(0, 40);
    }
    try {
      const json = JSON.parse(body) as Record<string, unknown>;
      const cls = json.class;
      if (Array.isArray(cls)) {
        return cls.map((c) => (c as Record<string, unknown>)?.type_name)
          .filter((n): n is string => typeof n === 'string' && n.length > 0).slice(0, 40);
      }
    } catch { /* ignore */ }
    return [];
  }
  if (kind === 'dependency') {
    const m = text.match(/class_name\s*[:=]\s*['"]([^'"]+)['"]/);
    if (m) return m[1].split('&').map((x) => x.trim()).filter(Boolean).slice(0, 40);
  }
  return [];
}

function validateLive(text: string): boolean {
  return text.includes('#EXTM3U') || text.includes('#EXTINF') || text.includes('#genre#');
}

async function runProbe(task: ProbeTask, timeoutMs: number): Promise<void> {
  try {
    const { ok, text, speedMs } = await fetchLimited(task.url, timeoutMs);
    let valid = false;
    if (ok) {
      if (task.kind === 'direct') valid = validateDirect(text);
      else if (task.kind === 'live') valid = validateLive(text);
      else valid = text.trim().length > 0;
    }
    const categories = valid ? extractCategories(task.kind, text) : [];
    task.apply(valid
      ? { status: 'ok', speedMs, categories: categories.length ? categories : undefined }
      : { status: 'fail', speedMs });
  } catch (e) {
    task.apply({ status: 'fail', error: e instanceof Error ? e.message : String(e) });
  }
}

export async function probeStablePool(options: {
  candidateSites: TVBoxSite[];
  parses: TVBoxParse[];
  lives: TVBoxLive[];
  timeoutMs: number;
  budget: number;
  concurrency?: number;
}): Promise<StableProbeResult> {
  const siteHealth = new Map<string, HealthEntry>();
  const parseHealth = new Map<string, HealthEntry>();
  const liveHealth = new Map<string, HealthEntry>();
  const budget = Math.max(0, Math.floor(options.budget));
  if (budget === 0) return { siteHealth, parseHealth, liveHealth, probedUrls: 0 };

  const siteBudget = Math.max(1, Math.round(budget * 0.65));
  const parseBudget = Math.max(0, Math.round(budget * 0.2));
  const liveBudget = Math.max(0, budget - siteBudget - parseBudget);

  const tasks: ProbeTask[] = [];
  const seenUrls = new Set<string>();

  // 站点：按候选顺序（已按分数排序），唯一 URL 去重，结果回填共享该 URL 的站点
  const siteUrlToKeys = new Map<string, { kind: 'direct' | 'dependency'; keys: string[] }>();
  for (const site of options.candidateSites) {
    const probe = getSiteProbeUrl(site);
    if (!probe) continue;
    const existing = siteUrlToKeys.get(probe.url);
    if (existing) existing.keys.push(site.key);
    else siteUrlToKeys.set(probe.url, { kind: probe.kind, keys: [site.key] });
  }
  let siteProbes = 0;
  for (const [url, { kind, keys }] of siteUrlToKeys) {
    if (siteProbes >= siteBudget) break;
    if (seenUrls.has(url)) continue;
    seenUrls.add(url);
    siteProbes++;
    tasks.push({
      url,
      kind,
      apply: (entry) => { for (const k of keys) siteHealth.set(k, entry); },
    });
  }

  // 解析：type0 优先、https
  const parseCandidates = [...options.parses]
    .filter((p) => p.url && /^https:\/\//i.test(normalizeUrlLike(p.url)) && !containsLocalRef(p.url))
    .sort((a, b) => (a.type ?? 0) - (b.type ?? 0));
  let parseProbes = 0;
  for (const p of parseCandidates) {
    if (parseProbes >= parseBudget) break;
    const url = normalizeUrlLike(p.url);
    if (seenUrls.has(url)) continue;
    seenUrls.add(url);
    parseProbes++;
    tasks.push({ url, kind: 'parse', apply: (entry) => parseHealth.set(url, entry) });
  }

  // 直播列表
  let liveProbes = 0;
  for (const l of options.lives) {
    if (liveProbes >= liveBudget) break;
    const raw = l.url || l.api || '';
    if (!raw) continue;
    const url = normalizeUrlLike(raw);
    if (!/^https:\/\//i.test(url) || containsLocalRef(url) || seenUrls.has(url)) continue;
    seenUrls.add(url);
    liveProbes++;
    tasks.push({ url, kind: 'live', apply: (entry) => liveHealth.set(url, entry) });
  }

  const concurrency = Math.max(1, Math.min(10, options.concurrency ?? 6));
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, tasks.length) }, async () => {
    while (cursor < tasks.length) {
      const task = tasks[cursor++];
      await runProbe(task, options.timeoutMs);
    }
  });
  await Promise.all(workers);

  console.log(
    `[stable-probe] Probed ${tasks.length} URLs ` +
    `(sites ${siteProbes}, parses ${parseProbes}, lives ${liveProbes}), ` +
    `site ok ${[...siteHealth.values()].filter((h) => h.status === 'ok').length}/${siteHealth.size}`,
  );

  return { siteHealth, parseHealth, liveHealth, probedUrls: tasks.length };
}
