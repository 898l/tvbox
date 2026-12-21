// cloud.me 北京节点测速 -> 回写 TVBox 稳定版排序
// 环境变量: CLOUD_ME_API_KEY, TVBOX_ADMIN_TOKEN, TVBOX_BASE_URL
const API = 'https://www.cloud.me/api/v1';
const BASE = (process.env.TVBOX_BASE_URL || '').replace(/\/$/, '');
const KEY = process.env.CLOUD_ME_API_KEY;
const ADMIN = process.env.TVBOX_ADMIN_TOKEN;
if (!BASE || !KEY || !ADMIN) {
  // 可选功能：未配置 Secrets 时跳过，不报错（避免定时任务失败邮件）
  console.log('cloud.me speed test skipped: CLOUD_ME_API_KEY / TVBOX_ADMIN_TOKEN / TVBOX_BASE_URL not configured');
  process.exit(0);
}

async function api(method, path, body) {
  const res = await fetch(API + path, {
    method,
    headers: { Authorization: `Bearer ${KEY}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status}: ${JSON.stringify(data).slice(0, 300)}`);
  return data;
}

function testableUrl(site) {
  const apiUrl = site.api || '';
  if (site.type === 1 && apiUrl.startsWith('https://')) {
    return apiUrl + (apiUrl.includes('?') ? '&ac=list' : '?ac=list');
  }
  if (site.type === 0 && apiUrl.startsWith('https://')) return apiUrl;
  if (typeof site.ext === 'string' && site.ext.startsWith('https://')) return site.ext;
  if (apiUrl.startsWith('https://')) return apiUrl;
  return null;
}

const targetKey = (url) => {
  const u = new URL(url);
  return `${u.protocol}//${u.host}${u.pathname}`;
};

function extractMs(result) {
  const t = result?.timing || {};
  for (const v of [t.ttfb_ms, result?.ttfb_ms, t.total_ms, result?.total_ms]) {
    if (typeof v === 'number' && v > 0) return v;
  }
  return null;
}

const stable = await (await fetch(BASE + '/')).json();
const urlToKeys = new Map();
for (const site of stable.sites || []) {
  const url = testableUrl(site);
  if (url) urlToKeys.set(url, [...(urlToKeys.get(url) || []), site.key]);
}
const targets = [...urlToKeys.keys()].slice(0, 60);
console.log(`targets: ${targets.length}`);

const byTarget = new Map();
for (let i = 0; i < targets.length; i += 20) {
  const chunk = targets.slice(i, i + 20);
  // cloud.me 国内仅京/渝/苏/川/沪腾讯云节点，无河北/移动节点，用北京节点
  const created = await api('POST', '/tests', {
    kind: 'http',
    mode: 'batch',
    targets: chunk,
    selection: { regions: ['cn:CN-BJ'], count: 1 },
  });
  const testId = created.id || created.summary?.id;
  console.log(`test ${testId} (${chunk.length} targets)`);
  let detail = null;
  for (let attempt = 0; attempt < 60; attempt++) {
    await new Promise((r) => setTimeout(r, 10000));
    detail = await api('GET', `/tests/${testId}?limit=1000`);
    if (detail.summary?.finished_at || detail.summary?.status === 'finished') break;
  }
  for (const r of detail?.results || []) {
    if (r.status !== 'ok' || !r.target) continue;
    const ms = extractMs(r.result || {});
    if (ms === null) continue;
    const k = targetKey(r.target);
    byTarget.set(k, [...(byTarget.get(k) || []), ms]);
  }
}

const speeds = {};
for (const [url, keys] of urlToKeys) {
  const samples = byTarget.get(targetKey(url));
  if (!samples?.length) continue;
  const sorted = [...samples].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)];
  for (const k of keys) speeds[k] = Math.round(median);
}
console.log(`speeds: ${Object.keys(speeds).length} sites`);

const res = await fetch(BASE + '/admin/stable-speeds', {
  method: 'POST',
  headers: { Authorization: `Bearer ${ADMIN}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ speeds }),
});
console.log('writeback:', res.status, await res.text());
if (!res.ok) process.exit(1);
