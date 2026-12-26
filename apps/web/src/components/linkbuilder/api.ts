import { localWorkbench } from "../../../runtime/mode.mjs";

export type {
  Article,
  ArticleChannel,
  ArticlePublication,
  ArticlePublishMode,
  ArticleStats,
  AttentionBucket,
  AttentionSummary,
  Batch,
  BlockCode,
  BoostLink,
  BoostLinkMention,
  BoostLinkSource,
  BoostLinkStatus,
  BoostLinkSummary,
  DailyPublishPoint,
  DailyPublishStats,
  Discoverability,
  Job,
  JobEvent,
  JobKind,
  JobScreenshots,
  JobStatus,
  JobTrackMode,
  LinkTypeDailyBreakdown,
  MonitoredBacklink,
  Page,
  PendingTrackSummary,
  Playbook,
  Project,
  ProjectDailyBreakdown,
  ProjectMediaConfig,
  ProjectMediaItem,
  ProjectMediaKind,
  ProjectMonitorHistoryRow,
  PublicationReview,
  PublishMixBucket,
  PublishMixConfig,
  Site,
  SiteAttributes,
  SiteProjectJob,
  SiteReadiness,
  SiteStatus,
  SiteTag,
  SpamCheckStats,
  Tag,
  TagDimension,
} from "../../../../seo-agent/src/linkbuilder/types";
import type { AttentionSummary, MonitoredBacklink, SiteAttributes, SpamCheckStats, Job, JobStatus, Page, Project, PublishMixBucket, PublishMixConfig, Site, SiteReadiness, Tag, TagDimension } from "../../../../seo-agent/src/linkbuilder/types";

export type MonitoredBacklinksPage = Page<MonitoredBacklink> & {
  stats: { total: number; matchedTotal: number; dofollowTotal: number; highRankTotal: number };
};

export type AttentionPage = Page<Job> & { attentionSummary?: AttentionSummary };
export type SitesPage = Page<Site> & {
  restricted?: boolean;
  maxVisiblePages?: number;
  maxVisibleItems?: number;
  hiddenCount?: number;
  notice?: string;
};
export type JobWithMask = Job & { masked?: boolean };

export function isMaskedJob(job: Pick<Job, "sourceHost"> & { masked?: boolean } | null | undefined): boolean {
  if (!job) return false;
  return Boolean(job.masked) || job.sourceHost === "系统自动分配";
}
export type SubmittedVerifySweepStatus = {
  running: boolean;
  total: number;
  processed: number;
  promotedLive: number;
  discoveredHits: number;
  stillPending: number;
  blockedNoHyperlink: number;
  errors: number;
  startedAt: string | null;
  finishedAt: string | null;
  hits: Array<{ jobId: string; host: string; resultUrl: string; discoveredVia: string | null }>;
};

export const DEFAULT_PUBLISH_MIX: PublishMixConfig = {
  directory: 55,
  community: 25,
  other: 10,
  comment: 10,
};

export type DailyQuota = {
  autoEnabled: boolean;
  limit: number | null;
  spreadEnabled?: boolean;
  windowStartHour?: number;
  windowEndHour?: number;
  publishMix?: PublishMixConfig;
  postedByBucket?: Record<PublishMixBucket, number>;
  postedByStatus?: Record<"live" | "submitted" | "uncertain" | "running", number>;
  targetQuotas?: Record<PublishMixBucket, number> | null;
  inWindow?: boolean;
  nextAutoAt?: string | null;
  nextAutoReason?: "window" | "pacing" | "retry" | "ready" | "done" | null;
  postedToday: number;
  queued: number;
  running?: number;
  attemptsToday: number;
  maxDailyAttempts: number | null;
  manualCandidates: number;
};

export type ProjectWithCounts = Project & {
  counts: Partial<Record<JobStatus, number>>;
  dailyQuota?: DailyQuota;
  attentionCount?: number;
};

export type SiteFilterPayload = {
  search?: string;
  statuses?: string[];
  readiness?: SiteReadiness;
  linkTypes?: string[];
  blockCodes?: string[];
  notPostedFor?: string;
  tags?: number[];
  tagged?: string;
  risky?: "only" | "exclude";
};
export type Stats = {
  siteTotal: number;
  usableSiteTotal?: number;
  unusableSiteTotal?: number;
  readySiteTotal?: number;
  freshSiteTotal?: number;
  autoSkippedSiteTotal?: number;
  excludedSiteTotal?: number;
  sites: Record<string, number>;
  jobs: Record<string, number>;
  blockCodes: Record<string, number>;
  queued: number;
  needsHuman: number;
  tagging: { siteTotal: number; tagged: number; untagged: number; tagCount: number };
};
export type TagDimensionInfo = { key: TagDimension; label: string; hint: string };
export type TagsResponse = { dimensions: TagDimensionInfo[]; tags: Tag[]; stats: Stats["tagging"] };
export type BackfillState = {
  running: boolean; total: number; processed: number; tagged: number; skipped: number; created: number; failed: number;
  batchSize: number; startedAt: string | null; finishedAt: string | null; error: string | null; tokens: number;
};
export type BackfillEstimate = { pending: number; willProcess: number; batchSize: number; batches: number; approxTokens: number };
export type SiteMetricsConfig = {
  autoEnabled: boolean;
  dailyLimit: number;
  batchSize: number;
  intervalSec: number;
  staleDays: number;
  database: string;
  mode?: "rank_first" | "full";
  trafficMinRank?: number;
  minBatchToAutoRun?: number;
};
export type SiteMetricsStatus = {
  running: boolean;
  config: SiteMetricsConfig;
  daily: { date: string; processed: number; updated: number; failed: number; batches: number };
  stats: {
    total: number;
    enriched: number;
    pending: number;
    highAuthority: number;
    flagged: number;
    asBuckets?: { as50Plus: number; as30To49: number; as15To29: number; asUnder15: number; unknown: number };
  };
  spamStats?: SpamCheckStats;
  provider?: "dataforseo";
  dataForSeoEnabled?: boolean;
  pausedKind: "budget" | "dataforseo" | null;
  pausedReason: string | null;
  consecutiveRateLimits: number;
  cooldownUntil: string | null;
  nextBatchAt: string | null;
  startedAt: string | null;
  lastBatchAt: string | null;
  finishedAt: string | null;
  lastError: string | null;
  lastBatchSummary: { requested: number; updated: number; flagged: number } | null;
};
export type SiteMinerConfig = {
  autoEnabled: boolean;
  dailySeedLimit: number;
  intervalSec: number;
  minSeedCount: number;
  minAuthorityScore: number;
  pageSize: number;
  devtoArticlesPerRun: number;
  staleDays: number;
  seedMinAs?: number;
  seedMaxAs?: number;
  scheduleIntervalDays?: number;
  maxHighRankUnexplored?: number;
  minScreenBatch?: number;
  lookbackDays?: number;
  enableProjectCompetitors?: boolean;
  enablePublicSeeds?: boolean;
  enableCloudCoordination?: boolean;
  projectCompetitorRefreshDays?: number;
  projectCompetitorsPerProject?: number;
};
export type CloudMinerStats = {
  totalSeeds: number;
  pendingSeeds: number;
  minedSeeds: number;
  skippedSeeds: number;
  projectCompetitorSeeds: number;
  activeLeases: number;
  referrerPairs: number;
  uniqueReferrers: number;
  contributors: number;
  intersectionHosts: number;
  promotedTotal: number;
  serverTime: string;
};
export type SiteMinerStatus = {
  running: boolean;
  collectingSeeds?: boolean;
  lastSeedCollectAt?: string | null;
  stage: "idle" | "fetching_devto" | "discovering_project_competitors" | "screening_seeds" | "mining_seed" | "enriching_sites" | "waiting" | "cooldown";
  currentSeed: string | null;
  config: SiteMinerConfig;
  daily: { date: string; seedsMined: number; seedsDiscovered: number; referrersRecorded: number; sitesPromoted: number; skippedByCloud?: number };
  stats: {
    totalSeeds: number;
    pendingSeeds: number;
    minedSeeds: number;
    manualSeeds: number;
    projectCompetitorSeeds?: number;
    referrerPairs: number;
    uniqueReferrers: number;
    intersectionHosts: number;
    promotedTotal: number;
    recentSeeds: Array<{ domain: string; source: string; status: string; backlinksFound: number; lastMinedAt: string | null }>;
    topIntersections: Array<{ host: string; seedCount: number; authorityScore: number | null; inLibrary: boolean }>;
    dailyHistory?: Array<{ date: string; seedsAdded: number; seedsMined: number; sitesPromoted: number }>;
  };
  cloud?: {
    enabled: boolean;
    configured: boolean;
    active: boolean;
    nodeId: string | null;
    stats: CloudMinerStats | null;
  };
  provider?: "dataforseo";
  dataForSeoEnabled?: boolean;
  pausedKind: "budget" | "dataforseo" | null;
  pausedReason: string | null;
  consecutiveRateLimits: number;
  cooldownUntil: string | null;
  nextActionAt: string | null;
  startedAt: string | null;
  lastRunAt: string | null;
  nextScheduledMineAt?: string | null;
  highRankUnexplored?: number;
  inventoryStandby?: boolean;
  finishedAt: string | null;
  lastError: string | null;
  recentPromoted: Array<{ host: string; seedCount: number; authorityScore: number | null; entryUrl: string }>;
};
export type Health = {
  dataForSeo?: { state: string; message: string };
  cloud?: {
    deviceChanged?: boolean;
    deviceError?: string | null;
    enabled: boolean;
    configured: boolean;
    credentialSource: "automatic" | "environment" | "local" | null;
    credentialError: boolean;
    revoked: boolean;
    readOnly: boolean;
    pulling: boolean;
    lastPullAt: string | null;
    lastError: string | null;
    pushCount: number;
  };
  model: { provider: string; model: string; configured: boolean; unrestricted?: boolean; endpoint?: string };
  attentionCount?: number;
  needsHumanCount?: number;
  activeHumanCount?: number;
  runner: {
    enabled: boolean;
    pausedReason?: string | null;
    pausedKind?: "balance" | "auth" | "model" | "google" | "ego" | "bridge_offline" | null;
    bypassQueued?: number;
    concurrency: number;
    channels?: {
      http: { concurrency: number; active: number; completed: number; degraded: number; avgMs: number };
      ego_fast: { concurrency: number; active: number; completed: number; degraded: number; avgMs: number };
      ego_interactive: { concurrency: number; active: number; completed: number; degraded: number; avgMs: number };
    };
    running: string[];
    waiting?: string[];
    waitingJobs?: Array<{ jobId: string; sessionId: string | null; since?: string }>;
    waitingRounds?: Array<{ jobId: string; since: string }>;
    active?: number;
    queued?: number;
    browser: {
      driver?: "ego" | "playwright";
      launched: boolean;
      manualLogin: boolean;
      googleSession?: "unknown" | "ok" | "signed_out";
      spaces?: {
        active: number;
        waitingHuman: number;
        zombie: number;
        pinned: number;
        lastSweepAt: string | null;
        totalCleaned: number;
      };
    };
  };
};
export type BrowserSpaceItem = {
  spaceId: number;
  name: string;
  kind: "task" | "pool" | "profile" | "verify" | "login" | "probe" | "legacy" | "external";
  label: string;
  legacy: boolean;
  managed: boolean;
  status: "active" | "waiting_human" | "zombie" | "pinned" | "external";
  canAutoClean: boolean;
  canClose: boolean;
  ownership: string;
  createdBy: string;
  pinned: boolean;
  profileId: string;
  profileName: string;
  recentTabTitles: string[];
  sessionId: string | null;
  purpose: string | null;
  createdAt: number | null;
  ageMs: number | null;
  jobId: string | null;
  jobSourceHost: string | null;
  jobs?: { id: string; sourceHost: string; kind: string }[];
  jobKind: string | null;
};
export type BrowserSpacesResponse = {
  supported: boolean;
  driver: string;
  summary: {
    total: number;
    managedTotal: number;
    active: number;
    waitingHuman: number;
    zombie: number;
    pinned: number;
    external: number;
  };
  spaces: BrowserSpaceItem[];
  autoCleanup: {
    lastRunAt: string | null;
    lastCleanedCount: number;
    totalCleanedCount: number;
    lastError: string | null;
  };
  cleaned?: number;
  skipped?: boolean;
  reason?: string;
  failed?: Array<{ spaceId: number; name: string; reason: string }>;
  closed?: boolean;
};
export type Meta = { linkTypes: string[]; blockCodes: Record<string, string> };
export type Usage = { calls: number; cacheHitTokens: number; cacheMissTokens: number; outputTokens: number; cacheHitRate: number; cost: number | null };

/** 格式化人民币费用：小额保留 3~4 位小数，避免 0.004 元显示成 ¥0.00 */
export function formatCost(cost: number | null | undefined, empty = "—") {
  if (cost == null || !Number.isFinite(cost) || cost <= 0) return empty;
  if (cost < 0.001) return `¥${cost.toFixed(4)}`;
  if (cost < 0.1) return `¥${cost.toFixed(3)}`;
  return `¥${cost.toFixed(2)}`;
}

/** "12.3 万 token · 缓存 85% · 约 ¥0.42" */
export function usageText(usage: Usage | null | undefined) {
  if (!usage || !usage.calls) return "暂无模型调用";
  const tokens = usage.cacheHitTokens + usage.cacheMissTokens + usage.outputTokens;
  const amount = tokens >= 10000 ? `${(tokens / 10000).toFixed(1)} 万` : String(tokens);
  return `${usage.calls} 次调用 · ${amount} token · 缓存命中 ${Math.round(usage.cacheHitRate * 100)}%${usage.cost != null ? ` · 约 ${formatCost(usage.cost, "¥0.00")}` : ""}`;
}

/**
 * 解析云端 SaaS API 基地址：
 * - 在 app.lazydr.com（或显式配置 NEXT_PUBLIC_SAAS_API_ORIGIN）下直连 https://lazydr.com，
 *   绕过 app.lazydr.com 的 Next.js 代理层，将 Cloudflare Worker 调用量直接减半并消除二次转发延迟；
 * - 在 localhost / 局域网自托管模式下返回空字符串，继续走同源相对路径 `/api/*`。
 */
export function isLocalWorkbench(): boolean {
  return typeof document === "undefined"
    ? Reflect.get(globalThis, localWorkbench) === true
    : document.querySelector('[data-local-admin="true"]') !== null;
}

export function getSaasApiOrigin(): string {
  if (isLocalWorkbench()) return "";
  const configured = (process.env.NEXT_PUBLIC_SAAS_API_ORIGIN || "").trim().replace(/\/+$/, "");
  if (configured) return configured;
  if (typeof window !== "undefined") {
    const host = window.location.hostname.toLowerCase();
    if (host === "app.lazydr.com") return "https://lazydr.com";
  }
  return "";
}

export function isCloudSaasMode(): boolean {
  return Boolean(getSaasApiOrigin());
}

export function saasUrl(path: string): string {
  if (/^https?:\/\//i.test(path)) return path;
  const normalized = path.startsWith("/") ? path : `/${path}`;
  const origin = getSaasApiOrigin();
  return origin ? `${origin}${normalized}` : normalized;
}

export function saasFetch(path: string, init?: RequestInit): Promise<Response> {
  return fetch(saasUrl(path), {
    cache: "no-store",
    credentials: "include",
    ...init,
  });
}

export async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const hasBody = init?.body !== undefined;
  const headers: HeadersInit | undefined = hasBody
    ? { "Content-Type": "application/json", ...init?.headers }
    : init?.headers;
  const response = await fetch(saasUrl(`/api/publish/${path}`), {
    ...init,
    ...(headers ? { headers } : {}),
    credentials: "include",
    cache: "no-store",
  });
  const body = await response.json().catch(() => null);
  if (response.status === 401 && !isLocalWorkbench() && typeof window !== "undefined" && !window.location.pathname.startsWith("/login")) {
    window.location.replace(`/login?returnTo=${encodeURIComponent(window.location.href)}`);
  }
  if (!response.ok) throw new Error(body?.error ?? `请求失败（${response.status}）`);
  return body as T;
}

export function send<T>(path: string, body?: unknown, method = "POST") {
  // 同源 /api/publish 代理与本地服务对非 GET/HEAD 写操作都强制要求 application/json。
  const payload = body === undefined && !isCloudSaasMode() && !["GET", "HEAD"].includes(method.toUpperCase()) ? {} : body;
  return api<T>(path, { method, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
}

export function query(params: Record<string, string | number | string[] | undefined>) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item !== undefined && item !== "") search.append(key, String(item));
    }
  }
  return search.toString();
}

export function activeHumanPath(projectId?: string | null, page = 1) {
  return `jobs?${query({ attention: "1", attentionBucket: "active_human", projectId: projectId || undefined, page, pageSize: 25 })}`;
}

export const humanKindLabels: Record<string, string> = {
  captcha: "验证码",
  cloudflare: "Cloudflare 真人验证",
  phone: "短信 / 电话验证",
  email_code: "邮箱验证",
  login: "登录授权",
  other: "需要人工",
};
export type HumanHint = { kind: string; instruction: string; since: string; expiresAt?: string };
/** The parked-for-a-person marker the agent leaves on a job while it keeps the browser page open. */
export function humanHint(job: {
  content: unknown;
  status?: string;
  activeSessionId?: string | null;
  humanPrompt?: string | null;
  updatedAt?: string;
}): HumanHint | null {
  const hint = (job.content as { human?: HumanHint } | null)?.human;
  if (hint?.instruction && (!job.status || job.status === "needs_human")) return hint;
  if (job.status !== "needs_human" || !job.activeSessionId) return null;
  return {
    kind: "other",
    instruction: job.humanPrompt?.trim() || "请在保留的浏览器页面完成验证后点击继续。",
    since: job.updatedAt ?? "",
  };
}

export const siteStatusLabels: Record<string, string> = {
  unexplored: "未探索",
  workable: "已跑通",
  blocked: "无法发送",
  unsupported: "不支持",
};
export const jobStatusLabels: Record<string, string> = {
  queued: "排队中",
  running: "执行中",
  submitted: "已提交待上线",
  live: "已上线",
  explored: "已探索",
  blocked: "无法发送",
  failed: "执行失败",
  needs_human: "需要人工",
  uncertain: "结果待核实",
  cancelled: "已取消",
};
export const attributeLabels: Record<string, (value: unknown) => string | null> = {
  auth: (v) => ({ none: "无需登录", google: "Google 登录", email_password: "邮箱注册登录", other: "其他登录", unknown: null })[String(v)] ?? null,
  emailVerification: (v) => (v ? "需邮件验证" : null),
  moderation: (v) => ({ none: "即时显示", pre_moderated: "先审后发", unknown: null })[String(v)] ?? null,
  linkRel: (v) => (v && v !== "unknown" ? String(v) : null),
  paid: (v) => (v ? "付费" : null),
  captcha: (v) => ({ auto: "简单验证码", manual: "人工验证码", none: null, unknown: null })[String(v)] ?? null,
  reciprocal: (v) => (v ? "需互链" : null),
  language: (v) => (v ? `语言 ${String(v)}` : null),
};

export function safeUrl(value: string | null | undefined) {
  try {
    const url = new URL(value ?? "");
    return /^https?:$/.test(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

export function shortDate(value: string | null | undefined) {
  return value
    ? new Date(value).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
    : "—";
}

export function relativeTime(iso: string | null | undefined) {
  if (!iso) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 1000));
  if (!Number.isFinite(diffSec)) return "";
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}

/** 任务在列表中的主展示时间：已上线看上线时间、已提交待审看真实提交时间，避免后台例行巡检把老任务显示成刚刚发送。 */
export function jobDisplayTime(job: Pick<Job, "status" | "liveAt" | "submittedAt" | "updatedAt">) {
  if (job.status === "live") return job.liveAt ?? job.submittedAt ?? job.updatedAt;
  if (job.status === "submitted") return job.submittedAt ?? job.updatedAt;
  return job.updatedAt;
}

export function formatCompactCount(value: number | null | undefined, empty = "—") {
  if (value == null || !Number.isFinite(value)) return empty;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
  if (value >= 10_000) return `${(value / 1000).toFixed(value >= 100_000 ? 0 : 1)}K`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)}K`;
  return value.toLocaleString();
}

export function scoreLabel(attrs?: SiteAttributes) {
  if (attrs?.metricsFlags?.includes("missing_rank")) return "权重待核实";
  return attrs?.metricsProvider === "dataforseo" ? "DataForSEO Rank" : "权重";
}

const METRICS_FLAG_LABELS: Record<string, string> = {
  missing_rank: "本次权重待核实",
  missing_backlinks: "本次反链数待核实",
  missing_traffic: "本次自然流量待核实",
  high_as_low_organic_traffic: "高权重低流量",
  possible_zombie_or_penalized: "疑似僵尸/被降权",
  zero_organic_traffic: "无自然流量",
  high_spam_score: "高垃圾分风险",
  spam_farm_page: "垃圾外链页",
};

export function metricsFlagLabel(flag: string) {
  return METRICS_FLAG_LABELS[flag] ?? flag;
}
