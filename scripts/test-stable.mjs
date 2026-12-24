// 稳定版筛选单元测试：npm test
// 用 esbuild 把 TS 模块打包到临时文件后动态 import，不引入测试框架依赖。
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const out = join(mkdtempSync(join(tmpdir(), 'tvbox-test-')), 'stable-profile.mjs');
buildSync({
  entryPoints: ['src/core/stable-profile.ts'],
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  outfile: out,
});
const {
  buildStableConfig,
  selectStableCandidates,
  normalizeUrlLike,
  containsLocalRef,
  DEFAULT_STABLE_PROFILE,
} = await import(pathToFileURL(out).href);

// ── 工具函数 ──
assert.equal(normalizeUrlLike('https://https://example.com/a.m3u'), 'https://example.com/a.m3u');
assert.equal(normalizeUrlLike('http://https://example.com/a'), 'https://example.com/a');
assert.equal(containsLocalRef({ siteUrl: 'http://127.0.0.1:9978/x' }), true);
assert.equal(containsLocalRef({ siteUrl: 'https://example.com' }), false);

// ── 构造全量配置：三类站点各 80 个 + 问题站点 ──
const sites = [];
const siteMeta = new Map();
for (let i = 0; i < 80; i++) {
  sites.push({
    key: `direct_${i}`, name: `直连${i}`, type: 1,
    api: `https://api${i % 20}.example.com/api.php/provide/vod`,
    searchable: 1, quickSearch: 1, filterable: 1, categories: ['电影', '电视剧'],
  });
  siteMeta.set(`direct_${i}`, { sourceName: `母链接${i % 15}`, searchable: 1, quickSearch: 1 });
}
for (let i = 0; i < 80; i++) {
  sites.push({
    key: `drpy_${i}`, name: `DRPY${i}`, type: 3,
    api: `https://lib${i % 10}.example.com/drpy.js`,
    ext: `https://ext${i % 10}.example.com/ext_${i}.json`,
    searchable: 0, quickSearch: 1, categories: ['电影', '电视剧'], // 搜索配额已把 JS 源 searchable 置 0
  });
  siteMeta.set(`drpy_${i}`, { sourceName: `母链接${i % 15}`, searchable: 1, quickSearch: 1 });
}
for (let i = 0; i < 80; i++) {
  sites.push({
    key: `csp_${i}`, name: `CSP${i}`, type: 3,
    api: `csp_Spider${i}`,
    jar: `https://jar.example.com/${i % 5}.jar;md5;${String(i % 5).repeat(32)}`,
    searchable: 1, quickSearch: 1, categories: ['电影', '电视剧'],
  });
  siteMeta.set(`csp_${i}`, { sourceName: `母链接${i % 15}`, searchable: 1, quickSearch: 1 });
}
// 问题站点：http api、ext dict 藏本地地址、指纹重复、探测失败
sites.push({ key: 'http_site', name: '明文', type: 1, api: 'http://insecure.example.com/api', searchable: 1, categories: ['电影'] });
sites.push({
  key: 'local_ext', name: '本地代理', type: 3, api: 'csp_Local',
  ext: { siteUrl: 'http://127.0.0.1:9978/proxy' }, searchable: 1,
});
sites.push({ ...sites[0], key: 'dup_of_direct_0', name: '直连0副本' });
sites.push({ key: 'shortdrama_site', name: '短剧网', type: 3, api: 'csp_Short', searchable: 1, categories: ['短剧'] });
sites.push({ key: 'opera_site', name: '👖戏曲2', type: 3, api: 'https://example.com/js/drpy2.min.js', ext: 'https://example.com/js/戏曲大全.js', searchable: 1, categories: ['豫剧', '黄梅戏'] });
sites.push({ key: 'nocat_site', name: '无分类影视', type: 1, api: 'https://nocat.example.com/api', searchable: 1 });
sites.push({ key: 'netdisk_site', name: '阿里云盘', type: 3, api: 'csp_Ali', searchable: 1 });
sites.push({ key: 'unstable_site', name: '不稳定', type: 1, api: 'https://unstable.example.com/api', searchable: 1, categories: ['电影'] });
sites.push({ key: 'dead_site', name: '已死', type: 1, api: 'https://dead.example.com/api', searchable: 1, categories: ['电影'] });
siteMeta.set('dead_site', { sourceName: '母链接0', searchable: 1, quickSearch: 1 });

const siteHealth = new Map([
  ['dead_site', { status: 'fail' }],
  ['direct_1', { status: 'ok', speedMs: 200 }],
]);

const full = {
  spider: 'https://jar.example.com/main.jar;md5;' + 'a'.repeat(32),
  sites,
  parses: Array.from({ length: 30 }, (_, i) => ({
    name: `解析${i}`, type: i % 3, url: `https://parse${i}.example.com/?url=`,
  })).concat([{ name: '明文解析', type: 0, url: 'http://parse.example.com/?url=' }]),
  lives: Array.from({ length: 20 }, (_, i) => ({
    name: `直播${i}`, type: 0, url: `https://live${i % 7}.example.com/list_${i}.m3u`,
  })).concat([{ name: '畸形直播', type: 0, url: 'https://https://live.example.com/ok.m3u' }]),
};

const { config: stable, report } = buildStableConfig(full, DEFAULT_STABLE_PROFILE, {
  siteMeta,
  siteHealth,
  pinnedKeys: ['csp_79'],
  healthHistory: new Map([['unstable_site', { ok: 0, fail: 3, streakFail: 3 }]]),
});

// ── 断言 ──
assert.equal(stable.sites.length, 50, '稳定版应为 50 站');
assert.equal(report.selectedSites, 50);
assert.ok(report.byCategory.direct <= 20, `direct 配额超限: ${report.byCategory.direct}`);
assert.ok(report.byCategory.drpy >= 20, `drpy 过少: ${report.byCategory.drpy}`);
assert.ok(report.byCategory.csp >= 5, `csp 过少: ${report.byCategory.csp}`);

const keys = new Set(stable.sites.map((s) => s.key));
assert.ok(!keys.has('http_site'), 'http api 不应进稳定版');
assert.ok(!keys.has('local_ext'), 'ext 本地引用不应进稳定版');
assert.ok(!keys.has('dead_site'), '探测失败不应进稳定版');
assert.ok(!(keys.has('direct_0') && keys.has('dup_of_direct_0')), '指纹重复只应保留一份');
assert.ok(keys.has('csp_79'), '用户置顶站点应优先入选');
assert.ok(report.rejected.http_api >= 1);
assert.ok(report.rejected.local_ref >= 1);
assert.ok(report.rejected.probe_failed >= 1);
assert.ok(!keys.has('netdisk_site'), '网盘源不应进稳定版');
assert.ok(report.rejected.netdisk >= 1);
assert.ok(!keys.has('unstable_site'), '连续失败站点不应进稳定版');
assert.ok(report.rejected.history_unstable >= 1);
assert.ok(!keys.has('shortdrama_site'), '非正常影视不应进稳定版');
assert.ok(!keys.has('opera_site'), '戏曲专站不应进稳定版');
assert.ok(report.rejected.non_film >= 1);
assert.ok(!keys.has('nocat_site'), '无分类不应进稳定版');
assert.ok(report.rejected.no_categories >= 1);
assert.ok(stable.sites.every((x) => x.categories && x.categories.length > 0), '稳定版每站都应有分类');

// 单母链接上限
const perSource = new Map();
for (const s of report.selected) {
  if (s.sourceName) perSource.set(s.sourceName, (perSource.get(s.sourceName) || 0) + 1);
}
for (const [source, count] of perSource) {
  assert.ok(count <= DEFAULT_STABLE_PROFILE.perSourceCap, `${source} 占 ${count} 站超上限`);
}

// searchable 恢复原始信号，quickSearch 与 searchable 一致
for (const s of stable.sites) {
  assert.equal(s.quickSearch, s.searchable);
}
const drpySelected = stable.sites.filter((s) => s.key.startsWith('drpy_'));
assert.ok(drpySelected.every((s) => s.searchable === 0), '默认搜索只开直连站，DRPY 不参与聚合搜索');
assert.ok(stable.sites.filter((s) => s.searchable === 1).length <= 15,
  '稳定版可搜索站点应上限 15');

// parses / lives 上限与畸形修复
assert.ok(stable.parses.length <= 8, `parses 超限: ${stable.parses.length}`);
assert.ok(stable.parses.every((p) => p.url.startsWith('https://')));
assert.ok(stable.lives.length <= 12, `lives 超限: ${stable.lives.length}`);
assert.ok(stable.lives.every((l) => !(l.url || '').includes('https://https://')));

// 候选池约为目标 3 倍
const candidates = selectStableCandidates(sites, DEFAULT_STABLE_PROFILE, { siteMeta });
assert.ok(candidates.length >= 100 && candidates.length <= 150,
  `候选池大小异常: ${candidates.length}`);
assert.ok(!candidates.some((s) => s.key === 'http_site' || s.key === 'local_ext'));

// 分层排序回归：测速再快，DRPY/CSP 也不能排到直连站前面
// （机房首字节测不到 JS/JAR 加载与上游爬取耗时，纯测速排序会把这类站顶到最前）
const tierSites = [
  { key: 'tier_direct', name: '直连慢站', type: 1, api: 'https://tier-direct.example.com/api', searchable: 1, categories: ['电影', '电视剧'] },
  { key: 'tier_drpy', name: '脚本快站', type: 3, api: 'https://tier-lib.example.com/drpy.js', ext: 'https://tier-ext.example.com/e.json', searchable: 1, categories: ['电影', '电视剧'] },
  { key: 'tier_csp', name: '蜘蛛快站', type: 3, api: 'csp_Tier', jar: 'https://tier-jar.example.com/a.jar;md5;' + 'c'.repeat(32), searchable: 1, categories: ['电影', '电视剧'] },
];
const tierMeta = new Map(tierSites.map((s, i) => [s.key, { sourceName: `层母链接${i}`, searchable: 1, quickSearch: 1 }]));
const { config: tierStable } = buildStableConfig(
  { sites: tierSites, parses: [], lives: [] },
  { ...DEFAULT_STABLE_PROFILE, maxSites: 3 },
  {
    siteMeta: tierMeta,
    siteHealth: new Map([
      ['tier_direct', { status: 'ok', speedMs: 900 }],
      ['tier_drpy', { status: 'ok', speedMs: 10 }],
      ['tier_csp', { status: 'ok', speedMs: 5 }],
    ]),
  },
);
assert.deepEqual(
  tierStable.sites.map((s) => s.key),
  ['tier_direct', 'tier_drpy', 'tier_csp'],
  '稳定版应按直连 > DRPY > CSP 分层，层内再按测速排',
);

// ── 直播频道名归一：同频道变体必须合并，独立频道不能误合并 ──
const liveOut = join(mkdtempSync(join(tmpdir(), 'tvbox-live-')), 'live-tv.mjs');
buildSync({
  entryPoints: ['src/core/live-tv.ts'],
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  outfile: liveOut,
});
const { canonicalChannelName } = await import(pathToFileURL(liveOut).href);
for (const variant of ['CCTV-1', 'CCTV-1 综合', 'CCTV-1综合', 'CCTV1', 'CCTV-1综合频道', 'CCTV1高清']) {
  assert.equal(canonicalChannelName(variant), 'CCTV-1', `${variant} 应归一为 CCTV-1`);
}
assert.equal(canonicalChannelName('CCTV-5 体育'), 'CCTV-5');
assert.equal(canonicalChannelName('CCTV-5+ 体育赛事'), 'CCTV-5+');
assert.equal(canonicalChannelName('CCTV5+'), 'CCTV-5+');
assert.notEqual(canonicalChannelName('CCTV-5+'), canonicalChannelName('CCTV-5'), 'CCTV-5+ 是独立频道');
assert.equal(canonicalChannelName('CCTV-4 中文国际'), 'CCTV-4');
assert.equal(canonicalChannelName('CCTV4美洲'), 'CCTV-4美洲');
assert.equal(canonicalChannelName('CCTV4欧洲'), 'CCTV-4欧洲');
assert.equal(canonicalChannelName('CCTV-4K'), 'CCTV-4K');
assert.equal(canonicalChannelName('CCTV 4K'), 'CCTV-4K');
assert.notEqual(canonicalChannelName('CCTV-4K'), canonicalChannelName('CCTV-4'), 'CCTV-4K 是独立频道');
assert.equal(canonicalChannelName('CCTV-13 新闻'), 'CCTV-13');
assert.equal(canonicalChannelName('湖南卫视高清'), '湖南卫视');
assert.equal(canonicalChannelName('湖南卫视HD'), '湖南卫视');
assert.equal(canonicalChannelName('浙江卫视'), '浙江卫视');
console.log('live-tv canonical name tests passed');

// ── 回归：cloud.me 收集重建必须正确解析 stable_site_meta ──
// 存的是 { siteMeta: [key, meta][], pinnedKeys }；解析错会让所有站点
// 都成同一未知母链接，perSourceCap(6)×1.25 把选站卡死在 7 个。
const jobOut = join(mkdtempSync(join(tmpdir(), 'tvbox-job-')), 'stable-job.mjs');
buildSync({
  entryPoints: ['src/core/stable-job.ts'],
  bundle: true,
  format: 'esm',
  platform: 'neutral',
  outfile: jobOut,
});
const { saveStableSiteMeta, loadStableSiteMeta } = await import(pathToFileURL(jobOut).href);
const metaStore = new Map();
const metaStorage = {
  get: async (k) => (metaStore.has(k) ? metaStore.get(k) : null),
  put: async (k, v) => { metaStore.set(k, v); },
};
await saveStableSiteMeta(metaStorage, siteMeta, ['csp_79']);
const loadedMeta = await loadStableSiteMeta(metaStorage);
assert.equal(loadedMeta.siteMeta.length, siteMeta.size, 'siteMeta 应完整读回');
assert.deepEqual(loadedMeta.pinnedKeys, ['csp_79']);
const { report: rebuildReport } = buildStableConfig(full, DEFAULT_STABLE_PROFILE, {
  siteMeta: new Map(loadedMeta.siteMeta),
  pinnedKeys: loadedMeta.pinnedKeys,
});
assert.equal(rebuildReport.selectedSites, 50,
  `测速收集重建不应只选出个位数站，实际 ${rebuildReport.selectedSites}`);
console.log('stable site meta roundtrip tests passed');

console.log('stable-profile tests passed:', {
  selected: report.selectedSites,
  byCategory: report.byCategory,
  parses: stable.parses.length,
  lives: stable.lives.length,
  candidates: candidates.length,
  rejected: report.rejected,
});

// ── 集成测试：聚合 → 稳定版落库 → 路由默认输出稳定版 ──
const entryOut = join(mkdtempSync(join(tmpdir(), 'tvbox-it-')), 'entry.mjs');
buildSync({
  stdin: {
    contents: `
      export { runAggregation } from './src/aggregator.ts';
      export { createApp } from './src/routes.ts';
    `,
    resolveDir: process.cwd(),
    loader: 'ts',
  },
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile: entryOut,
});
const { runAggregation, createApp } = await import(pathToFileURL(entryOut).href);

const store = new Map();
const storage = {
  get: async (k) => (store.has(k) ? store.get(k) : null),
  put: async (k, v) => { store.set(k, v); },
};
const inlineSites = [];
for (let i = 0; i < 40; i++) {
  inlineSites.push({
    key: `d${i}`, name: `直连站${i}号`, type: 1,
    api: `https://d${i}.example.com/api.php/provide/vod`,
    searchable: 1, quickSearch: 1, categories: ['电影', '电视剧'],
  });
  inlineSites.push({
    key: `j${i}`, name: `脚本站${i}号`, type: 3,
    api: `https://lib${i % 10}.example.com/drpy.js`,
    ext: `https://ext${i % 10}.example.com/e${i}.json`,
    searchable: 1, quickSearch: 1, categories: ['电影', '电视剧'], categories: ['电影', '电视剧'],
  });
  inlineSites.push({
    key: `c${i}`, name: `蜘蛛站${i}号`, type: 3, api: `csp_S${i}`,
    jar: `https://jar.example.com/${i % 4}.jar;md5;${String(i % 4).repeat(32)}`,
    searchable: 1, quickSearch: 1, categories: ['电影', '电视剧'],
  });
}
store.set('dedup_config', JSON.stringify({ similarDedup: false }));
// 集成测试只有一个母链接，放宽防集中上限以验证 50 站目标
store.set('stable_profile', JSON.stringify({ perSourceCap: 50, perApiHostCap: 50, perJarCap: 50 }));
store.set('manual_sources', JSON.stringify([{ name: '母链接A', url: 'inline://inline_config_test' }]));
store.set('inline_config_test', JSON.stringify({
  spider: 'https://jar.example.com/main.jar;md5;' + 'b'.repeat(32),
  sites: inlineSites,
  parses: Array.from({ length: 20 }, (_, i) => ({
    name: `解析${i}`, type: 0, url: `https://p${i}.example.com/?url=`,
  })),
  lives: Array.from({ length: 10 }, (_, i) => ({
    name: `直播${i}`, type: 0, url: `https://l${i}.example.com/list.m3u`,
  })),
}));

const appConfig = {
  adminToken: 'test-token',
  speedTimeoutMs: 5000,
  siteTimeoutMs: 3000,
  fetchTimeoutMs: 5000,
  workerBaseUrl: 'https://tvbox.example.com',
  stableProbeBudget: 0, // 集成测试不发真实网络请求
};
await runAggregation(storage, appConfig);

const app = createApp({ storage, config: appConfig, triggerRefresh: async () => {} });
const stableRes = await app.request('/');
assert.equal(stableRes.status, 200);
const stableJson = await stableRes.json();
assert.equal(stableJson.sites.length, 50, `默认输出应为稳定版 50 站，实际 ${stableJson.sites.length}`);
assert.ok(stableJson.parses.length <= 8);
assert.ok(stableJson.lives.length <= 12);
assert.ok(
  stableJson.sites.every((s) => !s.jar || !s.jar.includes('tvbox.example.com')),
  'https JAR 应保留原始地址，不改写到自己域名',
);

const fullRes = await app.request('/full');
const fullJson = await fullRes.json();
assert.ok(fullJson.sites.length > 50, `全量版应保留全部站点，实际 ${fullJson.sites.length}`);

const statusRes = await app.request('/status-data');
const statusJson = await statusRes.json();
assert.equal(statusJson.stableSites, 50);
assert.equal(statusJson.sites, fullJson.sites.length);
assert.ok(statusJson.stableReport && !('selected' in statusJson.stableReport),
  '公开状态不应暴露入选名单');

const adminRes = await app.request('/admin/stable-profile', {
  headers: { Authorization: 'Bearer test-token' },
});
assert.equal(adminRes.status, 200);
const adminJson = await adminRes.json();
assert.equal(adminJson.profile.maxSites, 50);
assert.equal(adminJson.report.selected.length, 50);

console.log('integration tests passed:', {
  stable: stableJson.sites.length,
  full: fullJson.sites.length,
  stableParses: stableJson.parses.length,
  stableLives: stableJson.lives.length,
});
