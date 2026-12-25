// TVBox JSON 配置完整类型定义

export interface TVBoxSite {
  key: string;
  name?: string;
  type: number; // 0=XML, 1=JSON, 3=JAR, 4=Remote
  api: string;
  searchable?: number; // 0|1
  quickSearch?: number; // 0|1
  filterable?: number; // 0|1
  playUrl?: string;
  playerType?: number; // -1|0|1|2|10
  jar?: string; // per-site JAR override
  ext?: string | Record<string, unknown>;
  categories?: string[];
  click?: string;
  style?: string;
}

export interface TVBoxParse {
  name: string;
  url: string;
  type?: number; // 0=sniffer, 1=JSON, 2=JSON extended, 3=aggregated, 4=super
  ext?: string | Record<string, unknown>;
}

export interface TVBoxLiveChannel {
  name: string;
  urls: string[];
}

export interface TVBoxLiveGroup {
  group: string;
  channels: TVBoxLiveChannel[];
}

export interface TVBoxLive {
  name?: string;
  type?: number; // 0=M3U/TXT, 3=JAR/Python
  url?: string;
  api?: string;
  jar?: string;
  epg?: string;
  ua?: string;
  header?: Record<string, string>;
  playerType?: number;
  ext?: string | Record<string, unknown>;
  // Native 格式（live-merger 产物）— 与 FongMi 共用同一数组元素类型
  group?: string;
  channels?: TVBoxLiveChannel[];
}

export interface TVBoxRule {
  host?: string;
  hosts?: string[];
  rule?: string[];
  filter?: string[];
  regex?: string[];
  script?: string[];
}

export interface TVBoxDoh {
  name: string;
  url: string;
}

export interface TVBoxConfig {
  spider?: string;
  jarCache?: boolean | string;
  wallpaper?: string;
  pic?: string; // 图片代理前缀，TVBox 客户端加载图片时自动拼接
  sites?: TVBoxSite[];
  parses?: TVBoxParse[];
  // lives 兼容两种 TVBox 格式（同一数组类型，字段可选）：
  //   FongMi 格式（含 type/url）— 来自各源 config 的原始 lives
  //   Native 格式（含 group/channels）— live-merger 合并后产物
  lives?: TVBoxLive[];
  hosts?: string[];
  rules?: TVBoxRule[];
  doh?: TVBoxDoh[];
  ads?: string[];
  flags?: string[];
}

// MacCMS 源条目
export interface MacCMSSourceEntry {
  key: string;    // TVBox site key，如 "hongniuzy"
  name: string;   // 显示名，如 "红牛资源站"
  api: string;    // 原始 API，如 "https://www.hongniuzy2.com/api.php/provide/vod/from/hnm3u8/at/json/"
}

// 直播源条目
export interface LiveSourceEntry {
  name: string;
  url: string;
}

// 源条目
export interface SourceEntry {
  name: string;
  url: string;
  configKey?: string; // AES ECB 解密密钥（来自 URL 的 ;pk; 后缀）
}

// 内部处理用：带来源标记的配置
export interface SourcedConfig {
  sourceUrl: string;
  sourceName: string;
  config: TVBoxConfig;
  speedMs?: number; // 配置 URL 响应时间
}

// 名称定制配置
export interface NameTransformConfig {
  prefix?: string;
  suffix?: string;
  promoReplacement?: string;
  extraCleanPatterns?: string[];
}

// JSON 导入结果
export interface ImportResult {
  type: 'multi' | 'single';
  added: number;
  duplicates: number;
  sources: string[];
}

// 单次 fetch 结果（内部传递，不持久化）
export type SourceFetchStatus = 'ok' | 'http_error' | 'decode_error' | 'parse_error' | 'timeout' | 'network_error';

export interface SourceFetchResult {
  url: string;
  name: string;
  status: SourceFetchStatus;
  errorMessage?: string;
  speedMs?: number;
}

// 持久化的源健康记录
export interface SourceHealthRecord {
  url: string;
  name: string;
  latestStatus: SourceFetchStatus;
  consecutiveFailures: number;
  lastSuccessTime?: string;
  lastFailTime?: string;
  lastFailReason?: string;
  lastSpeedMs?: number;
}

// 平台无关的应用配置
export interface AppConfig {
  adminToken?: string;
  refreshToken?: string;
  speedTimeoutMs: number;
  siteTimeoutMs: number;
  fetchTimeoutMs: number;
  cronSchedule?: string;
  workerBaseUrl?: string;  // CF 版设置，如 "https://tvbox.example.com"；本地不设置
  localBaseUrl?: string;   // Node.js 版设置，如 "http://192.168.1.100:5678"；用于 JAR 代理
  dockerMissingBaseUrl?: boolean;  // Docker 环境未配置 BASE_URL 时为 true
  // 自动抓取配置（环境变量驱动，未配置则不启用）
  scrapeSourceUrl?: string;
  scrapeSourceReferer?: string;
  maccmsApiUrl?: string;
  maccmsAesKey?: string;
  maccmsAesIv?: string;
  // 稳定版（约 50 站）环境变量覆盖；未设置时用 KV 配置/默认值
  stableEnabled?: boolean;
  stableMaxSites?: number;
  stableProbeBudget?: number; // 单次聚合允许的探测子请求上限（CF 免费版需克制）
  cloudMeApiKey?: string; // cloud.me 国内节点测速 API Key（Secret 注入，不写代码）
}

// 边缘函数代理配置
export interface EdgeProxyConfig {
  cf?: string;      // CF Worker URL，如 "https://your-worker.example.com"
  vercel?: string;  // Vercel 代理 URL，如 "https://your-proxy.example.com"
}

// 网盘平台
export type CloudPlatform =
  | 'aliyun'      // 阿里云盘
  | 'bilibili'    // Bilibili
  | 'quark'       // 夸克网盘
  | 'uc'          // UC 网盘
  | 'pan115'      // 115 网盘
  | 'tianyi'      // 天翼云盘
  | 'baidu'       // 百度网盘
  | 'pan123'      // 123 网盘
  | 'thunder'     // 迅雷
  | 'pikpak';     // PikPak

// 单个平台的凭证
export interface CloudCredential {
  platform: CloudPlatform;
  credential: Record<string, string>;
  obtainedAt: string;   // ISO 时间
  expiresAt?: string;
  status: 'valid' | 'expired' | 'unknown';
}

// 凭证注入策略
export interface CredentialPolicyConfig {
  allowedHighRiskKeys: string[];  // 用户手动放行的高风险源 key
  deniedKeys: string[];           // 用户手动拉黑的源 key
}

// 搜索配额配置（持久化到 KV）
export interface SearchQuotaConfig {
  maxSearchable: number;        // 可搜索源上限，0 = 不限制
  pinnedKeys: string[];         // 置顶源 key 列表（排到 sites 最前面）
}

// 搜索配额报告
export interface SearchQuotaReport {
  totalSites: number;           // 站点总数
  jsExcluded: number;           // JS 源排除数
  searchable: number;           // 最终可搜索数
  pinnedCount: number;          // 置顶源命中数
  truncated: number;            // 被截断数（maxSearchable > 0 时）
}

// ═══ 聚合日志 ══════════════════════════════════════════

export interface AggLogFailedSource {
  url: string;
  name: string;
  status: SourceFetchStatus;
  errorMessage?: string;
}

export interface AggLogSiteChange {
  key: string;
  name?: string;
}

export interface AggregationLog {
  id: string;
  startTime: string;
  endTime: string;
  durationMs: number;
  success: boolean;
  errorMessage?: string;
  totalSources: number;
  okSources: number;
  failedSources: AggLogFailedSource[];
  addedSites: AggLogSiteChange[];
  removedSites: AggLogSiteChange[];
  finalSiteCount: number;
  finalParseCount: number;
  finalLiveCount: number;
  blacklistRemovedSites: number;
  blacklistRemovedParses: number;
  blacklistRemovedLives: number;
}

// ═══ 直播频道级测速（方案 D+）══════════════════════════

// URL → 延迟 ms 的映射（持久化到 KV_CHANNEL_SPEED_MAP）
export interface ChannelSpeedEntry {
  speedMs: number;          // TTFB 或连通耗时
  probedAt: string;         // ISO 时间
  kind: 'm3u8' | 'ts' | 'tcp' | 'fail';
}
export type ChannelSpeedMap = Record<string, ChannelSpeedEntry>;

// 频道测速任务状态
export type ChannelProbeState = 'idle' | 'running' | 'done' | 'error';

export interface ChannelProbeStatus {
  state: ChannelProbeState;
  startedAt?: string;
  finishedAt?: string;
  durationMs?: number;
  totalUrls: number;
  probed: number;            // 当前已测完数
  success: number;           // 成功
  failed: number;            // 超时/失败
  totalChannels: number;     // 合并后频道数
  coverage: number;          // 覆盖率（success/totalUrls，百分比）
  error?: string;
}

// ═══ 稳定版筛选（约 50 站）══════════════════════════════

export interface StableProfileConfig {
  enabled: boolean;        // 是否生成稳定版并作为默认输出
  maxSites: number;        // 稳定版站点上限（默认 50）
  maxParses: number;       // 稳定版解析上限（默认 8）
  maxLives: number;        // 稳定版直播列表上限（默认 12）
  perSourceCap: number;    // 单个母链接在稳定版中的站点上限
  perApiHostCap: number;   // 单个 api 主机在稳定版中的站点上限
  perJarCap: number;       // 单个 JAR（按 md5/url）在稳定版中的站点上限
  probeEnabled: boolean;   // 聚合时是否对候选站点/解析/直播做限量探测
  searchDirectOnly: boolean; // 搜索只开直连站（关则 DRPY 也参与聚合搜索，上限 30）
}

export type StableSiteCategory = 'direct' | 'drpy' | 'csp' | 'other';

export interface StableSelectedSite {
  key: string;
  name?: string;
  category: StableSiteCategory;
  score: number;
  sourceName?: string;
  probed: 'ok' | 'fail' | 'unknown';
  speedMs?: number;
}

export interface StableProfileReport {
  updatedAt: string;
  enabled: boolean;
  targetSites: number;
  totalSites: number;
  selectedSites: number;
  selectedParses: number;
  selectedLives: number;
  byCategory: Record<StableSiteCategory, number>;
  probedOk: number;
  probedFail: number;
  probedUnknown: number;
  rejected: Record<string, number>; // 硬拒绝原因 → 数量
  probeIgnored?: boolean; // 本轮探测系统性全失败，已忽略探测结果
  probeErrorSample?: string; // 探测失败的错误样本（诊断用）
  selected: StableSelectedSite[];
}
