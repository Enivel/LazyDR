import { z } from "zod";
import { cloudSync, type CloudSyncClient } from "./cloud-sync.js";
import { dataForSeo, type DataForSeo, type ProjectBacklinkItem } from "./dataforseo.js";
import { DataForSeoError } from "./dataforseo-budget.js";
import { prescreenQueue } from "./prescreen.js";
import { normalizeHost, type LinkStore } from "./store.js";
import { DEFAULT_SITE_METRICS_CONFIG, sanitizeConfig as sanitizeMetricsConfig, type SiteMetricsConfig } from "./site-metrics.js";
import {
  DEFAULT_SITE_MINER_CONFIG,
  enrichAndPublishMinedSites,
  isBlockedReferrer,
  sanitizeMinerConfig,
  type MinedSiteEnricher,
  type SiteMinerConfig,
} from "./site-miner.js";
import type { Job, Project } from "./types.js";

const MONITOR_CONFIG_KEY = "dataforseo_project_monitor_config";
const MONITOR_STATE_KEY = "dataforseo_project_monitor_state";

/** 公开标准单价（USD），用于未在线拉取账户价目表前的月度费用估算 */
export const DATAFORSEO_STANDARD_RATES = {
  backlinksBaseUsd: 0.024,
  backlinksRowUsd: 0.000036,
  trafficBaseUsd: 0.012,
  trafficRowUsd: 0.00012,
} as const;

export type ProjectMonitorConfig = {
  /** 是否开启每周定时自动同步（前提：DataForSEO 总开关已启用且勾选了至少 1 个项目） */
  autoEnabled: boolean;
  /** 巡检间隔天数（默认 7 天，即每周 1 次） */
  intervalDays: number;
  /** 勾选启用 DataForSEO 外链监控的项目 ID 列表 */
  projectIds: string[];
  /** 单项目单次最多拉取的新增外链条数（默认 100） */
  maxRowsPerProject: number;
};

export const DEFAULT_PROJECT_MONITOR_CONFIG: ProjectMonitorConfig = {
  autoEnabled: true,
  intervalDays: 7,
  projectIds: [],
  maxRowsPerProject: 100,
};

const monitorConfigSchema = z.object({
  autoEnabled: z.boolean().default(true),
  intervalDays: z.number().int().min(1).max(30).default(7),
  projectIds: z.array(z.string().trim().min(1)).default([]),
  maxRowsPerProject: z.number().int().min(10).max(1000).default(100),
});

export type ProjectMonitorOutcome = "promoted" | "synced" | "unchanged" | "error" | null;

export type ProjectMonitorItemState = {
  projectId: string;
  targetHost: string;
  lastCheckedAt: string | null;
  lastDetailFetchedAt: string | null;
  lastNewDomains: number | null;
  lastLostDomains: number | null;
  lastFetchedLinks: number;
  lastPromotedCount: number;
  totalPromotedCount: number;
  lastOutcome: ProjectMonitorOutcome;
  lastError: string | null;
};

export type ProjectMonitorRunSummary = {
  source: "auto" | "manual";
  startedAt: string;
  finishedAt: string;
  checkedProjects: number;
  fetchedProjects: number;
  skippedUnchanged: number;
  newLinksFound: number;
  promotedLive: number;
  errors: number;
  pausedReason: string | null;
};

type PersistedMonitorState = {
  lastRunAt: string | null;
  lastRunSummary: ProjectMonitorRunSummary | null;
  projects: Record<string, ProjectMonitorItemState>;
};

const EMPTY_STATE: PersistedMonitorState = {
  lastRunAt: null,
  lastRunSummary: null,
  projects: {},
};

export type ProjectMonitorProjectRow = {
  id: string;
  name: string;
  landingPageUrl: string;
  targetHost: string | null;
  selected: boolean;
  pendingSubmitted: number;
  pendingUncertain: number;
  liveCount: number;
  lastCheckedAt: string | null;
  lastDetailFetchedAt: string | null;
  lastNewDomains: number | null;
  lastLostDomains: number | null;
  lastFetchedLinks: number;
  lastPromotedCount: number;
  totalPromotedCount: number;
  lastOutcome: ProjectMonitorOutcome;
  lastError: string | null;
};

export type MonthlyCostBucketEstimate = {
  active: boolean;
  minUsd: number;
  maxUsd: number;
  summary: string;
};

export type DataForSeoMonthlyEstimate = {
  rates: typeof DATAFORSEO_STANDARD_RATES;
  inputs: {
    selectedProjects: number;
    intervalDays: number;
    maxRowsPerProject: number;
    minerAutoEnabled: boolean;
    minerDailySeedLimit: number;
    minerPageSize: number;
    minerScheduleIntervalDays: number;
    minerMaxHighRankUnexplored: number;
    minerHighRankUnexplored: number;
    metricsAutoEnabled: boolean;
    metricsDailyLimit: number;
    metricsBatchSize: number;
    metricsStaleDays: number;
    metricsMode: "rank_first" | "full";
    metricsTrafficMinRank: number;
    metricsPendingSites: number;
    metricsTotalSites: number;
  };
  monitor: MonthlyCostBucketEstimate;
  miner: MonthlyCostBucketEstimate;
  metrics: MonthlyCostBucketEstimate;
  totalMinUsd: number;
  totalMaxUsd: number;
};

export type ProjectMonitorStatus = {
  running: boolean;
  config: ProjectMonitorConfig;
  lastRunAt: string | null;
  nextRunAt: string | null;
  lastRunSummary: ProjectMonitorRunSummary | null;
  pausedReason: string | null;
  resumeOn: string | null;
  progress: {
    totalProjects: number;
    processedProjects: number;
    currentProjectName: string | null;
    promotedLive: number;
  } | null;
  projects: ProjectMonitorProjectRow[];
  estimate: DataForSeoMonthlyEstimate;
};

/** 共享子域名托管平台：禁止回退到根域名匹配，防止误把别人子站外链张冠李戴 */
const SHARED_HOSTING_ROOTS = new Set([
  "github.io",
  "gitlab.io",
  "pages.dev",
  "vercel.app",
  "netlify.app",
  "blogspot.com",
  "wordpress.com",
  "medium.com",
  "substack.com",
  "notion.site",
  "notion.so",
  "wixsite.com",
  "webflow.io",
  "tumblr.com",
  "carrd.co",
  "hashnode.dev",
  "ghost.io",
  "herokuapp.com",
  "firebaseapp.com",
  "web.app",
  "google.com",
  "appspot.com",
  "blogspot.co.uk",
]);

/** 常见二级公共后缀，提取可注册主域时保留三段 */
const MULTI_LABEL_TLDS = new Set([
  "co.uk", "org.uk", "gov.uk", "ac.uk",
  "com.au", "net.au", "org.au",
  "com.cn", "net.cn", "org.cn", "gov.cn",
  "co.jp", "ne.jp", "or.jp",
  "com.br", "com.hk", "com.tw", "com.sg", "co.in", "co.kr", "co.nz", "co.za", "com.mx",
]);

function roundUsd(value: number): number {
  return Math.round(Math.max(0, value) * 10000) / 10000;
}

export function extractTargetHost(urlInput: string | null | undefined): string | null {
  const raw = (urlInput ?? "").trim();
  if (!raw) return null;
  try {
    const withProto = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    const host = new URL(withProto).hostname.toLowerCase().replace(/^www\./, "");
    if (!host || !host.includes(".") || host === "localhost" || /^\d{1,3}(\.\d{1,3}){3}$/.test(host)) {
      return null;
    }
    return host;
  } catch {
    return null;
  }
}

export function registrableDomain(hostInput: string): string | null {
  const host = hostInput.trim().toLowerCase().replace(/^www\./, "");
  const parts = host.split(".").filter(Boolean);
  if (parts.length < 2) return null;
  const lastTwo = parts.slice(-2).join(".");
  if (MULTI_LABEL_TLDS.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join(".");
  }
  return lastTwo;
}

function classifyLinkRel(row: ProjectBacklinkItem): "dofollow" | "nofollow" | "ugc" | "sponsored" | null {
  const attrs = new Set(row.attributes.map((a) => a.toLowerCase()));
  if (attrs.has("sponsored")) return "sponsored";
  if (attrs.has("ugc")) return "ugc";
  if (attrs.has("nofollow") || row.dofollow === false) return "nofollow";
  if (row.dofollow === true) return "dofollow";
  return null;
}

function extractBacklinkHost(row: ProjectBacklinkItem): string | null {
  return extractTargetHost(row.urlFrom) ?? extractTargetHost(row.domainFrom);
}

/**
 * 将外链监控返回的来源 URL 与项目待审任务做精确/同站根域匹配：
 * 1) 优先匹配精确域名（去 www.），且优先匹配 submitted 状态；
 * 2) 次选匹配同一可注册主域（如 submit.dir.com -> dir.com/tool/xxx），但跳过共享托管平台防误匹配。
 */
export function matchPendingJobForBacklink(row: ProjectBacklinkItem, pendingJobs: Job[]): Job | null {
  if (!pendingJobs.length || row.isLost) return null;
  const urlHost = extractTargetHost(row.urlFrom);
  const domainFrom = row.domainFrom?.trim().toLowerCase().replace(/^www\./, "") || null;
  const exactHosts = new Set([urlHost, domainFrom].filter((v): v is string => Boolean(v)));
  if (!exactHosts.size) return null;

  const statusRank = (job: Job) => (job.status === "submitted" ? 0 : 1);
  const sorted = [...pendingJobs].sort((a, b) => statusRank(a) - statusRank(b));

  for (const job of sorted) {
    const jobHost = normalizeHost(job.sourceHost).host;
    if (exactHosts.has(jobHost)) return job;
  }

  const candidateRoots = new Set<string>();
  for (const h of exactHosts) {
    const root = registrableDomain(h);
    if (root && !SHARED_HOSTING_ROOTS.has(root)) candidateRoots.add(root);
  }
  if (!candidateRoots.size) return null;

  for (const job of sorted) {
    const jobRoot = registrableDomain(normalizeHost(job.sourceHost).host);
    if (jobRoot && !SHARED_HOSTING_ROOTS.has(jobRoot) && candidateRoots.has(jobRoot)) {
      return job;
    }
  }
  return null;
}

function readMinerConfig(store: LinkStore): SiteMinerConfig {
  const raw = store.getMeta("site_miner_config");
  if (!raw) return DEFAULT_SITE_MINER_CONFIG;
  try {
    return sanitizeMinerConfig(JSON.parse(raw) as Partial<SiteMinerConfig>);
  } catch {
    return DEFAULT_SITE_MINER_CONFIG;
  }
}

function readMetricsConfig(store: LinkStore): SiteMetricsConfig {
  const raw = store.getMeta("site_metrics_config");
  if (!raw) return DEFAULT_SITE_METRICS_CONFIG;
  try {
    return sanitizeMetricsConfig(JSON.parse(raw) as Partial<SiteMetricsConfig>);
  } catch {
    return DEFAULT_SITE_METRICS_CONFIG;
  }
}

/** 透明计算当前 DataForSEO 配置下三大模块的月度预计消耗量级（USD） */
export function estimateMonthlyDataForSeoCost(input: {
  enabled: boolean;
  useForMiner: boolean;
  useForMetrics: boolean;
  monitorAutoEnabled: boolean;
  selectedProjects: number;
  intervalDays: number;
  maxRowsPerProject: number;
  minerAutoEnabled: boolean;
  minerDailySeedLimit: number;
  minerPageSize: number;
  minerScheduleIntervalDays?: number;
  minerMaxHighRankUnexplored?: number;
  minerHighRankUnexplored?: number;
  metricsAutoEnabled: boolean;
  metricsDailyLimit: number;
  metricsBatchSize: number;
  metricsStaleDays: number;
  metricsMode?: "rank_first" | "full";
  metricsTrafficMinRank?: number;
  metricsPendingSites: number;
  metricsTotalSites: number;
}): DataForSeoMonthlyEstimate {
  const r = DATAFORSEO_STANDARD_RATES;
  const selectedProjects = Math.max(0, Math.floor(input.selectedProjects));
  const intervalDays = Math.max(1, Math.min(30, Math.floor(input.intervalDays || 7)));
  const maxRows = Math.max(10, Math.min(1000, Math.floor(input.maxRowsPerProject || 100)));
  const minerScheduleIntervalDays = Math.max(1, Math.min(30, Math.floor(input.minerScheduleIntervalDays ?? 7)));
  const minerMaxHighRankUnexplored = Math.max(0, Math.floor(input.minerMaxHighRankUnexplored ?? 500));
  const minerHighRankUnexplored = Math.max(0, Math.floor(input.minerHighRankUnexplored ?? 0));
  const metricsMode = input.metricsMode === "full" ? "full" : "rank_first";
  const metricsTrafficMinRank = Math.max(0, Math.min(100, Math.floor(input.metricsTrafficMinRank ?? 20)));

  // 1) 项目外链每周监控
  const monitorActive = input.enabled && input.monitorAutoEnabled && selectedProjects > 0;
  let monitorMin = 0;
  let monitorMax = 0;
  if (monitorActive) {
    const runsPerMonth = 30 / intervalDays;
    const probePerRun = r.backlinksBaseUsd + selectedProjects * r.backlinksRowUsd;
    const lowDetailProjects = Math.max(1, Math.ceil(selectedProjects * 0.3));
    const lowDetailPerProject = r.backlinksBaseUsd + Math.min(25, maxRows) * r.backlinksRowUsd;
    const highDetailPerProject = r.backlinksBaseUsd + maxRows * r.backlinksRowUsd;
    monitorMin = runsPerMonth * (probePerRun + lowDetailProjects * lowDetailPerProject);
    monitorMax = runsPerMonth * (probePerRun + selectedProjects * highDetailPerProject);
  }
  const monitorSummary = !input.enabled
    ? "DataForSEO 总开关未启用"
    : !input.monitorAutoEnabled
      ? "每周自动巡检已关闭"
      : selectedProjects === 0
        ? "未选择监控项目"
        : `已选 ${selectedProjects} 个项目 · 每 ${intervalDays} 天 1 次增量对账`;

  // 2) 自动挖链（服务端滤低权 + 大包单接口 Rank 预筛 + 周期/库存水位节流）
  const minerStandby = minerMaxHighRankUnexplored > 0 && minerHighRankUnexplored >= minerMaxHighRankUnexplored;
  const minerActive = input.enabled && input.useForMiner && input.minerAutoEnabled && !minerStandby;
  let minerMin = 0;
  let minerMax = 0;
  if (minerActive) {
    const runsPerMonth = 30 / minerScheduleIntervalDays;
    const roundBacklinkCost = input.minerDailySeedLimit * (r.backlinksBaseUsd + input.minerPageSize * r.backlinksRowUsd);
    // 单接口 bulk_ranks 大包预筛（约每批 200~300 个新种子，每月约 4~8 批）
    const monthlyScreenMin = 4 * (r.backlinksBaseUsd + 200 * r.backlinksRowUsd);
    const monthlyScreenMax = 8 * (r.backlinksBaseUsd + 300 * r.backlinksRowUsd);
    minerMax = runsPerMonth * roundBacklinkCost + monthlyScreenMax;
    minerMin = runsPerMonth * roundBacklinkCost * 0.5 + monthlyScreenMin;
  }
  const minerSummary = !input.enabled
    ? "DataForSEO 总开关未启用"
    : !input.useForMiner
      ? "已关闭，不消耗 DataForSEO 预算"
      : !input.minerAutoEnabled
        ? "自动挖链定时任务未开启"
        : minerStandby
          ? `高权未探索库存充足（${minerHighRankUnexplored}/${minerMaxHighRankUnexplored}），已省钱待机`
          : `每 ${minerScheduleIntervalDays} 天精挖 ${input.minerDailySeedLimit} 种子 · 每站 ${input.minerPageSize} 条（服务端滤低权）`;

  // 3) 站点指标自动补全（大批量合包 + rank_first 两段式省钱策略）
  const metricsActive = input.enabled && input.useForMetrics && input.metricsAutoEnabled;
  let metricsMin = 0;
  let metricsMax = 0;
  if (metricsActive) {
    const batchSize = Math.max(5, Math.min(1000, input.metricsBatchSize));
    const monthlyCapSites = input.metricsDailyLimit * 30;
    const steadySitesPerMonth = Math.max(
      input.metricsPendingSites,
      Math.ceil(input.metricsTotalSites * (30 / Math.max(1, input.metricsStaleDays))),
    );
    const maxSites = Math.min(monthlyCapSites, steadySitesPerMonth);
    const minSites = Math.min(maxSites, input.metricsPendingSites > 0 ? Math.min(input.metricsPendingSites, Math.ceil(maxSites * 0.5)) : Math.ceil(maxSites * 0.25));
    if (metricsMode === "rank_first") {
      // 阶段 1：仅 1 次 bulk_ranks；阶段 2：按约 35% 高权/可发站补流量与反链数
      const rankBatchCost = r.backlinksBaseUsd + batchSize * r.backlinksRowUsd;
      const trafficBatchCost = (r.backlinksBaseUsd + batchSize * r.backlinksRowUsd) + (r.trafficBaseUsd + batchSize * r.trafficRowUsd);
      const calcTwoStage = (sites: number) => {
        if (sites <= 0) return 0;
        const rankBatches = Math.ceil(sites / batchSize);
        const trafficSites = Math.ceil(sites * 0.35);
        const trafficBatches = trafficSites > 0 ? Math.ceil(trafficSites / batchSize) : 0;
        return rankBatches * rankBatchCost + trafficBatches * trafficBatchCost;
      };
      metricsMax = calcTwoStage(maxSites);
      metricsMin = calcTwoStage(minSites);
    } else {
      const costPerBatch =
        2 * (r.backlinksBaseUsd + batchSize * r.backlinksRowUsd) +
        (r.trafficBaseUsd + batchSize * r.trafficRowUsd);
      metricsMax = maxSites > 0 ? Math.ceil(maxSites / batchSize) * costPerBatch : 0;
      metricsMin = minSites > 0 ? Math.ceil(minSites / batchSize) * costPerBatch : 0;
    }
  }
  const metricsSummary = !input.enabled
    ? "DataForSEO 总开关未启用"
    : !input.useForMetrics
      ? "已关闭，不消耗 DataForSEO 预算"
      : !input.metricsAutoEnabled
        ? "站点指标自动补全未开启"
        : `${metricsMode === "rank_first" ? `先查权重、Rank≥${metricsTrafficMinRank} 补流量` : "三项全量"} · 每批 ${input.metricsBatchSize} 站 · ${input.metricsStaleDays} 天周期`;

  const totalMinUsd = roundUsd(monitorMin + minerMin + metricsMin);
  const totalMaxUsd = roundUsd(monitorMax + minerMax + metricsMax);

  return {
    rates: DATAFORSEO_STANDARD_RATES,
    inputs: {
      selectedProjects,
      intervalDays,
      maxRowsPerProject: maxRows,
      minerAutoEnabled: input.minerAutoEnabled,
      minerDailySeedLimit: input.minerDailySeedLimit,
      minerPageSize: input.minerPageSize,
      minerScheduleIntervalDays,
      minerMaxHighRankUnexplored,
      minerHighRankUnexplored,
      metricsAutoEnabled: input.metricsAutoEnabled,
      metricsDailyLimit: input.metricsDailyLimit,
      metricsBatchSize: input.metricsBatchSize,
      metricsStaleDays: input.metricsStaleDays,
      metricsMode,
      metricsTrafficMinRank,
      metricsPendingSites: input.metricsPendingSites,
      metricsTotalSites: input.metricsTotalSites,
    },
    monitor: { active: monitorActive, minUsd: roundUsd(monitorMin), maxUsd: roundUsd(monitorMax), summary: monitorSummary },
    miner: { active: minerActive, minUsd: roundUsd(minerMin), maxUsd: roundUsd(minerMax), summary: minerSummary },
    metrics: { active: metricsActive, minUsd: roundUsd(metricsMin), maxUsd: roundUsd(metricsMax), summary: metricsSummary },
    totalMinUsd,
    totalMaxUsd,
  };
}

export class ProjectBacklinkMonitor {
  private running = false;
  private abortController: AbortController | null = null;
  private schedulerTimer: ReturnType<typeof setInterval> | null = null;
  private pausedReason: string | null = null;
  private resumeOn: string | null = null;
  private progress: ProjectMonitorStatus["progress"] = null;
  private activePromise: Promise<ProjectMonitorRunSummary> | null = null;

  constructor(
    private readonly dfs: DataForSeo = dataForSeo,
    private readonly now: () => number = Date.now,
    private readonly cloud: CloudSyncClient = cloudSync,
    private readonly enricher: MinedSiteEnricher = enrichAndPublishMinedSites,
  ) {}

  getConfig(store: LinkStore): ProjectMonitorConfig {
    const raw = store.getMeta(MONITOR_CONFIG_KEY);
    if (!raw) return { ...DEFAULT_PROJECT_MONITOR_CONFIG, projectIds: [] };
    try {
      const parsed = monitorConfigSchema.parse(JSON.parse(raw));
      return {
        ...parsed,
        projectIds: [...new Set(parsed.projectIds)],
      };
    } catch {
      return { ...DEFAULT_PROJECT_MONITOR_CONFIG, projectIds: [] };
    }
  }

  saveConfig(store: LinkStore, input: Partial<ProjectMonitorConfig>): ProjectMonitorConfig {
    const current = this.getConfig(store);
    const merged = monitorConfigSchema.parse({
      autoEnabled: input.autoEnabled ?? current.autoEnabled,
      intervalDays: input.intervalDays ?? current.intervalDays,
      projectIds: input.projectIds !== undefined ? [...new Set(input.projectIds)] : current.projectIds,
      maxRowsPerProject: input.maxRowsPerProject ?? current.maxRowsPerProject,
    });
    // 仅保留实际存在的项目 ID
    const validIds = new Set(store.listProjects().map((p) => p.id));
    merged.projectIds = merged.projectIds.filter((id) => validIds.has(id));
    store.setMeta(MONITOR_CONFIG_KEY, JSON.stringify(merged), true);
    this.pausedReason = null;
    this.resumeOn = null;
    return merged;
  }

  private getState(store: LinkStore): PersistedMonitorState {
    const raw = store.getMeta(MONITOR_STATE_KEY);
    if (!raw) return { ...EMPTY_STATE, projects: {} };
    try {
      const parsed = JSON.parse(raw) as Partial<PersistedMonitorState>;
      return {
        lastRunAt: typeof parsed.lastRunAt === "string" ? parsed.lastRunAt : null,
        lastRunSummary: parsed.lastRunSummary ?? null,
        projects: parsed.projects && typeof parsed.projects === "object" ? { ...parsed.projects } : {},
      };
    } catch {
      return { ...EMPTY_STATE, projects: {} };
    }
  }

  private saveState(store: LinkStore, state: PersistedMonitorState) {
    store.setMeta(MONITOR_STATE_KEY, JSON.stringify(state), true);
  }

  dataForSeoChanged(switched: boolean) {
    this.pausedReason = null;
    this.resumeOn = null;
    if (switched && this.running) {
      this.abortController?.abort();
    }
  }

  stop() {
    if (this.running) {
      this.abortController?.abort();
    }
  }

  idle(): Promise<unknown> {
    return this.activePromise ?? Promise.resolve();
  }

  /** 判断指定项目是否已纳入每周 DataForSEO 外链监控（DataForSEO 总开关 + 自动巡检 + 已勾选且有有效域名） */
  isProjectMonitored(store: LinkStore, projectId: string | null | undefined): boolean {
    if (!projectId) return false;
    if (!this.dfs.enabled(store)) return false;
    const cfg = this.getConfig(store);
    if (!cfg.autoEnabled || !cfg.projectIds.includes(projectId)) return false;
    const project = store.getProject(projectId);
    return Boolean(extractTargetHost(project?.landingPageUrl));
  }

  private computeNextRunAt(store: LinkStore, config: ProjectMonitorConfig, state: PersistedMonitorState, selectedValidCount: number): string | null {
    if (!this.dfs.enabled(store) || !config.autoEnabled || selectedValidCount === 0) return null;
    if (state.lastRunAt) {
      const ts = Date.parse(state.lastRunAt);
      if (Number.isFinite(ts)) {
        return new Date(ts + config.intervalDays * 86_400_000).toISOString();
      }
    }
    return new Date(this.now()).toISOString();
  }

  status(store: LinkStore): ProjectMonitorStatus {
    const config = this.getConfig(store);
    const state = this.getState(store);
    const projects = store.listProjects();
    const selectedSet = new Set(config.projectIds);
    const countsByProject = this.pendingCountsByProject(store);

    const rows: ProjectMonitorProjectRow[] = projects.map((project) => {
      const targetHost = extractTargetHost(project.landingPageUrl);
      const item = state.projects[project.id];
      const counts = countsByProject.get(project.id) ?? { submitted: 0, uncertain: 0, live: 0 };
      return {
        id: project.id,
        name: project.name,
        landingPageUrl: project.landingPageUrl,
        targetHost,
        selected: Boolean(targetHost && selectedSet.has(project.id)),
        pendingSubmitted: counts.submitted,
        pendingUncertain: counts.uncertain,
        liveCount: counts.live,
        lastCheckedAt: item?.lastCheckedAt ?? null,
        lastDetailFetchedAt: item?.lastDetailFetchedAt ?? null,
        lastNewDomains: item?.lastNewDomains ?? null,
        lastLostDomains: item?.lastLostDomains ?? null,
        lastFetchedLinks: item?.lastFetchedLinks ?? 0,
        lastPromotedCount: item?.lastPromotedCount ?? 0,
        totalPromotedCount: item?.totalPromotedCount ?? 0,
        lastOutcome: item?.lastOutcome ?? null,
        lastError: item?.lastError ?? null,
      };
    });

    const selectedValidCount = rows.filter((r) => r.selected).length;
    const dfsStatus = this.dfs.status(store);
    const minerCfg = readMinerConfig(store);
    const metricsCfg = readMetricsConfig(store);
    const metricsStats = store.metricsStats(metricsCfg.staleDays);

    const estimate = estimateMonthlyDataForSeoCost({
      enabled: dfsStatus.config.enabled,
      useForMiner: dfsStatus.config.useForMiner,
      useForMetrics: dfsStatus.config.useForMetrics,
      monitorAutoEnabled: config.autoEnabled,
      selectedProjects: selectedValidCount,
      intervalDays: config.intervalDays,
      maxRowsPerProject: config.maxRowsPerProject,
      minerAutoEnabled: minerCfg.autoEnabled,
      minerDailySeedLimit: minerCfg.dailySeedLimit,
      minerPageSize: minerCfg.pageSize,
      minerScheduleIntervalDays: minerCfg.scheduleIntervalDays,
      minerMaxHighRankUnexplored: minerCfg.maxHighRankUnexplored,
      minerHighRankUnexplored: metricsStats.highRankUnexplored,
      metricsAutoEnabled: metricsCfg.autoEnabled,
      metricsDailyLimit: metricsCfg.dailyLimit,
      metricsBatchSize: metricsCfg.batchSize,
      metricsStaleDays: metricsCfg.staleDays,
      metricsMode: metricsCfg.mode,
      metricsTrafficMinRank: metricsCfg.trafficMinRank,
      metricsPendingSites: metricsStats.pendingActive,
      metricsTotalSites: metricsStats.total,
    });

    return {
      running: this.running,
      config,
      lastRunAt: state.lastRunAt,
      nextRunAt: this.computeNextRunAt(store, config, state, selectedValidCount),
      lastRunSummary: state.lastRunSummary,
      pausedReason: this.pausedReason,
      resumeOn: this.resumeOn,
      progress: this.progress ? { ...this.progress } : null,
      projects: rows,
      estimate,
    };
  }

  private pendingCountsByProject(store: LinkStore): Map<string, { submitted: number; uncertain: number; live: number }> {
    const map = new Map<string, { submitted: number; uncertain: number; live: number }>();
    for (const project of store.listProjects()) {
      const summary = store.getPendingTrackSummary(project.id);
      map.set(project.id, {
        submitted: summary.submittedTotal,
        uncertain: summary.uncertainTotal,
        live: summary.liveTotal,
      });
    }
    return map;
  }

  /** 启动每周定时调度器（每 10 分钟轻量检查一次是否到期） */
  startScheduler(store: LinkStore) {
    if (this.schedulerTimer) return;
    const tick = () => {
      void this.tickAuto(store);
    };
    this.schedulerTimer = setInterval(tick, 10 * 60_000);
    this.schedulerTimer.unref?.();
    setTimeout(tick, 90_000).unref?.();
  }

  stopScheduler() {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
  }

  async tickAuto(store: LinkStore): Promise<boolean> {
    if (this.running) return false;
    if (!this.dfs.enabled(store)) return false;
    const config = this.getConfig(store);
    if (!config.autoEnabled || !config.projectIds.length) return false;
    if (this.resumeOn) {
      const todayIso = new Date(this.now()).toISOString().slice(0, 10);
      if (todayIso < this.resumeOn) return false;
      this.pausedReason = null;
      this.resumeOn = null;
    }
    const state = this.getState(store);
    if (state.lastRunAt) {
      const elapsed = this.now() - Date.parse(state.lastRunAt);
      if (Number.isFinite(elapsed) && elapsed < config.intervalDays * 86_400_000) {
        return false;
      }
    }
    const targets = this.resolveTargets(store, config.projectIds);
    if (!targets.length) return false;
    await this.run(store, { source: "auto" });
    return true;
  }

  private resolveTargets(store: LinkStore, projectIds: string[]): Array<{ project: Project; targetHost: string }> {
    const wanted = new Set(projectIds);
    const out: Array<{ project: Project; targetHost: string }> = [];
    for (const project of store.listProjects()) {
      if (!wanted.has(project.id)) continue;
      const targetHost = extractTargetHost(project.landingPageUrl);
      if (!targetHost) continue;
      out.push({ project, targetHost });
    }
    return out;
  }

  /**
   * 立即执行一轮项目外链增量监控与待审自动对账：
   * 1) 打包全部目标项目发 1 次 bulk_new_lost_referring_domains 预检（除非 forceDetail=true）；
   * 2) 仅对检测到新增来源域名的项目，按首次发现时间倒序拉取最新有效外链明细；
   * 3) 自动比对项目下全部 submitted/uncertain 任务，命中后直接标为 live 并回填真实来源页 URL 与 rel 属性。
   */
  run(
    store: LinkStore,
    options: { source?: "auto" | "manual"; projectIds?: string[]; forceDetail?: boolean } = {},
  ): Promise<ProjectMonitorRunSummary> {
    if (this.running && this.activePromise) {
      return this.activePromise;
    }
    const source = options.source ?? "manual";
    const promise = this.executeRun(store, source, options.projectIds, Boolean(options.forceDetail));
    this.activePromise = promise;
    void promise.finally(() => {
      if (this.activePromise === promise) this.activePromise = null;
    });
    return promise;
  }

  private async executeRun(
    store: LinkStore,
    source: "auto" | "manual",
    explicitProjectIds?: string[],
    forceDetail = false,
  ): Promise<ProjectMonitorRunSummary> {
    if (!this.dfs.enabled(store)) {
      throw new DataForSeoError("请先启用 DataForSEO 付费查询，再同步项目外链。");
    }
    const config = this.getConfig(store);
    const wantedIds = explicitProjectIds?.length ? explicitProjectIds : config.projectIds;
    const targets = this.resolveTargets(store, wantedIds);
    if (!targets.length) {
      throw new DataForSeoError("请先在 DataForSEO 配置中至少勾选 1 个已填写网站域名的项目。");
    }

    this.running = true;
    this.pausedReason = null;
    this.resumeOn = null;
    this.abortController = new AbortController();
    const signal = this.abortController.signal;

    const startedAt = new Date(this.now()).toISOString();
    const state = this.getState(store);
    let checkedProjects = 0;
    let fetchedProjects = 0;
    let skippedUnchanged = 0;
    let newLinksFound = 0;
    let promotedLive = 0;
    let errors = 0;
    let pausedReason: string | null = null;

    this.progress = {
      totalProjects: targets.length,
      processedProjects: 0,
      currentProjectName: targets.length > 1 ? "批量预检新增来源域名…" : targets[0].project.name,
      promotedLive: 0,
    };

    try {
      // 计算 1 次合并批量预检的起始日期：取所有目标项目最早的增量起点（往前多留 2 天安全缓冲），首次最长回溯 90 天
      const nowMs = this.now();
      const maxLookbackMs = 365 * 86_400_000;
      const defaultInitialMs = 90 * 86_400_000;
      let earliestSinceMs = nowMs - config.intervalDays * 86_400_000;
      for (const { project } of targets) {
        const prev = state.projects[project.id];
        if (!prev?.lastDetailFetchedAt) {
          earliestSinceMs = Math.min(earliestSinceMs, nowMs - defaultInitialMs);
        } else {
          const parsed = Date.parse(prev.lastDetailFetchedAt);
          if (Number.isFinite(parsed)) {
            earliestSinceMs = Math.min(earliestSinceMs, parsed - 2 * 86_400_000);
          }
        }
      }
      earliestSinceMs = Math.max(nowMs - maxLookbackMs, earliestSinceMs);
      const probeDateFrom = new Date(earliestSinceMs).toISOString().slice(0, 10);

      let probeMap: Map<string, { newReferringDomains: number; lostReferringDomains: number; newReferringMainDomains: number; lostReferringMainDomains: number }> | null = null;
      if (!forceDetail) {
        probeMap = await this.dfs.newLostReferringDomains(
          store,
          targets.map((t) => t.targetHost),
          probeDateFrom,
          signal,
        );
      }

      for (const { project, targetHost } of targets) {
        if (signal.aborted) {
          pausedReason = "已手动停止本次项目外链同步。";
          break;
        }
        this.progress = {
          totalProjects: targets.length,
          processedProjects: checkedProjects,
          currentProjectName: project.name,
          promotedLive,
        };

        const prev = state.projects[project.id] ?? {
          projectId: project.id,
          targetHost,
          lastCheckedAt: null,
          lastDetailFetchedAt: null,
          lastNewDomains: null,
          lastLostDomains: null,
          lastFetchedLinks: 0,
          lastPromotedCount: 0,
          totalPromotedCount: 0,
          lastOutcome: null,
          lastError: null,
        };

        const probe = probeMap?.get(targetHost);
        const newCount = probe ? Math.max(probe.newReferringDomains, probe.newReferringMainDomains) : null;
        const lostCount = probe ? Math.max(probe.lostReferringDomains, probe.lostReferringMainDomains) : null;
        const checkTs = new Date(this.now()).toISOString();

        // 若预检确认无新增来源域名，且非手动强制拉明细，直接跳过省掉明细请求费
        if (!forceDetail && probe && newCount === 0) {
          skippedUnchanged++;
          checkedProjects++;
          state.projects[project.id] = {
            ...prev,
            targetHost,
            lastCheckedAt: checkTs,
            lastNewDomains: 0,
            lastLostDomains: lostCount,
            lastFetchedLinks: 0,
            lastPromotedCount: 0,
            lastOutcome: "unchanged",
            lastError: null,
          };
          this.saveState(store, state);
          store.recordProjectMonitorHistory({
            projectId: project.id,
            targetHost,
            newReferringDomains: 0,
            lostReferringDomains: lostCount,
            fetchedLinks: 0,
            promotedCount: 0,
            outcome: "unchanged",
            checkedAt: checkTs,
          });
          continue;
        }

        // 计算该项目的增量明细窗口：已有锚点回退 48h 防遗漏；首次覆盖项目最早待审前 2 天（保底 90 天、最多 365 天）
        const pendingJobs = this.loadPendingJobs(store, project.id);
        let detailSinceMs: number;
        if (prev.lastDetailFetchedAt && !forceDetail) {
          const parsed = Date.parse(prev.lastDetailFetchedAt);
          detailSinceMs = Number.isFinite(parsed) ? parsed - 48 * 3600_000 : nowMs - defaultInitialMs;
        } else {
          let oldestPendingMs = nowMs - defaultInitialMs;
          for (const job of pendingJobs) {
            const t = Date.parse(job.submittedAt ?? job.createdAt);
            if (Number.isFinite(t)) oldestPendingMs = Math.min(oldestPendingMs, t - 2 * 86_400_000);
          }
          detailSinceMs = Math.max(nowMs - maxLookbackMs, oldestPendingMs);
        }

        // 若预检已知新增来源域名数，按需设定条数上限（留 2 倍余量且不少于 20 条），进一步节省每条费用
        const dynamicLimit =
          !forceDetail && newCount !== null && newCount > 0
            ? Math.min(config.maxRowsPerProject, Math.max(20, newCount * 2))
            : config.maxRowsPerProject;

        try {
          const rows = await this.dfs.projectNewBacklinks(store, targetHost, {
            sinceIso: new Date(detailSinceMs).toISOString(),
            limit: dynamicLimit,
            signal,
          });
          fetchedProjects++;
          newLinksFound += rows.length;
          const { promoted: promotedHere, matchedByUrlFrom } = this.reconcileProjectBacklinks(store, pendingJobs, rows);
          promotedLive += promotedHere;
          checkedProjects++;

          const doneTs = new Date(this.now()).toISOString();
          // 全量持久化本次抓回的全部最新外链明细（含自然外链与外部外链，不再丢弃未命中待审的记录）
          store.upsertProjectBacklinks(
            project.id,
            rows.map((row) => ({
              sourceHost: extractBacklinkHost(row) ?? "",
              urlFrom: row.urlFrom,
              urlTo: row.urlTo,
              title: row.title,
              anchor: row.anchor,
              domainRank: row.domainRank,
              backlinkSpamScore: row.backlinkSpamScore ?? null,
              linkRel: classifyLinkRel(row),
              isLost: row.isLost,
              httpStatus: row.httpStatus,
              firstSeen: row.firstSeen,
              lastSeen: row.lastSeen,
              matchedJobId: matchedByUrlFrom.get(row.urlFrom) ?? null,
              capturedAt: doneTs,
            })).filter((r) => Boolean(r.sourceHost)),
          );
          // 将明细中自带的来源域名 Rank 免费回填至外链库中缺权重或权重较旧的已有站点
          const rankBackfill = rows
            .map((row) => ({ host: extractBacklinkHost(row), rank: row.domainRank }))
            .filter((item): item is { host: string; rank: number } => Boolean(item.host) && item.rank != null && Number.isFinite(item.rank))
            .map((item) => ({ host: item.host, rank: item.rank, capturedAt: doneTs }));
          if (rankBackfill.length) {
            store.backfillSiteRanksFromMonitor(rankBackfill);
          }

          // 零额外费用副产品反哺：将监控中发现的有效高权公共来源站脱敏汇报进候选交集池（绝不上传项目域名）
          try {
            const minerCfg = readMinerConfig(store);
            const targetRoot = registrableDomain(targetHost) ?? targetHost;
            const feedbackCandidates = rows
              .filter((row) => !row.isLost && (row.httpStatus == null || row.httpStatus < 400))
              .map((row) => {
                const host = extractBacklinkHost(row);
                if (!host || host === targetHost || registrableDomain(host) === targetRoot) return null;
                if (isBlockedReferrer(host, row.urlFrom) || store.isBlacklisted(host)) return null;
                if (row.domainRank != null && row.domainRank < minerCfg.minAuthorityScore) return null;
                return {
                  referrerHost: host,
                  sourceUrl: row.urlFrom,
                  sourceTitle: row.title,
                  authorityScore: row.domainRank,
                  linkRel: classifyLinkRel(row),
                  lang: null,
                };
              })
              .filter((item): item is NonNullable<typeof item> => Boolean(item));

            if (feedbackCandidates.length) {
              const cloudActive = minerCfg.enableCloudCoordination && this.cloud.configured;
              const anonSeedKey = this.cloud.anonymizeMonitorTarget(store, targetHost);
              store.recordMineReferrers(anonSeedKey, feedbackCandidates);
              const localPromoted = store.promoteMineCandidates({
                minSeedCount: minerCfg.minSeedCount,
                minAuthorityScore: minerCfg.minAuthorityScore,
                limit: 30,
                excludeHost: isBlockedReferrer,
                syncCloud: !cloudActive,
              });
              let cloudCandidates: Array<{ host: string; seedCount: number; authorityScore: number | null; entryUrl: string }> = [];
              if (cloudActive) {
                const fbRes = await this.cloud.reportMonitorFeedback(store, {
                  targetHost,
                  referrers: feedbackCandidates,
                  minSeedCount: minerCfg.minSeedCount,
                  minAuthorityScore: minerCfg.minAuthorityScore,
                  deferPromotion: true,
                });
                const cloudList = [
                  ...(fbRes?.readyToEnrich ?? []),
                  ...(fbRes?.promoted ?? []),
                ];
                if (cloudList.length) {
                  cloudCandidates = store.applyCloudPromotedSites(cloudList, isBlockedReferrer);
                }
              }
              const newlyAddedHosts = [...new Set([...localPromoted, ...cloudCandidates].map((p) => p.host))];
              if (newlyAddedHosts.length) {
                if (cloudActive && this.cloud.configured) {
                  // 发现方先在本机完成预筛 + AI 打标签，再一次性打包成品传进 LazyDR 共享库
                  try {
                    await this.enricher(store, newlyAddedHosts, {
                      cloud: this.cloud,
                      publishToCloud: true,
                    });
                  } catch {
                    /* ignore */
                  }
                } else {
                  try {
                    prescreenQueue.enqueue(store, newlyAddedHosts);
                  } catch {
                    /* ignore */
                  }
                }
              }
            }
          } catch {
            /* 监控反哺失败绝不影响主对账流程 */
          }

          state.projects[project.id] = {
            ...prev,
            targetHost,
            lastCheckedAt: doneTs,
            lastDetailFetchedAt: doneTs,
            lastNewDomains: newCount,
            lastLostDomains: lostCount,
            lastFetchedLinks: rows.length,
            lastPromotedCount: promotedHere,
            totalPromotedCount: prev.totalPromotedCount + promotedHere,
            lastOutcome: promotedHere > 0 ? "promoted" : "synced",
            lastError: null,
          };
          this.saveState(store, state);
          store.recordProjectMonitorHistory({
            projectId: project.id,
            targetHost,
            newReferringDomains: newCount,
            lostReferringDomains: lostCount,
            fetchedLinks: rows.length,
            promotedCount: promotedHere,
            outcome: promotedHere > 0 ? "promoted" : "synced",
            checkedAt: doneTs,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          errors++;
          state.projects[project.id] = {
            ...prev,
            targetHost,
            lastCheckedAt: checkTs,
            lastOutcome: "error",
            lastError: message,
          };
          this.saveState(store, state);
          if (error instanceof DataForSeoError) {
            this.pausedReason = error.message;
            this.resumeOn = error.resumeOn ?? null;
            pausedReason = error.message;
            break;
          }
        }
      }
    } catch (error) {
      if (error instanceof DataForSeoError) {
        this.pausedReason = error.message;
        this.resumeOn = error.resumeOn ?? null;
        pausedReason = error.message;
        errors++;
      } else {
        throw error;
      }
    } finally {
      this.running = false;
      this.abortController = null;
      this.progress = null;
    }

    const finishedAt = new Date(this.now()).toISOString();
    const summary: ProjectMonitorRunSummary = {
      source,
      startedAt,
      finishedAt,
      checkedProjects,
      fetchedProjects,
      skippedUnchanged,
      newLinksFound,
      promotedLive,
      errors,
      pausedReason,
    };
    if (checkedProjects > 0 || !pausedReason) {
      state.lastRunAt = finishedAt;
    }
    state.lastRunSummary = summary;
    this.saveState(store, state);
    return summary;
  }

  private loadPendingJobs(store: LinkStore, projectId: string): Job[] {
    const out: Job[] = [];
    for (let page = 1; ; page++) {
      const res = store.listJobs({
        projectIds: [projectId],
        statuses: ["submitted", "uncertain"],
        kinds: ["publish"],
        excludeBlacklist: true,
        page,
        pageSize: 200,
      });
      out.push(...res.records);
      if (page >= res.totalPages || !res.records.length) break;
    }
    return out;
  }

  private reconcileProjectBacklinks(store: LinkStore, pendingJobs: Job[], rows: ProjectBacklinkItem[]): { promoted: number; matchedByUrlFrom: Map<string, string> } {
    const matchedByUrlFrom = new Map<string, string>();
    if (!pendingJobs.length || !rows.length) return { promoted: 0, matchedByUrlFrom };
    const remaining = [...pendingJobs];
    let promoted = 0;
    const checkedAt = new Date(this.now()).toISOString();

    for (const row of rows) {
      const matched = matchPendingJobForBacklink(row, remaining);
      if (!matched) continue;
      const idx = remaining.findIndex((item) => item.id === matched.id);
      if (idx >= 0) remaining.splice(idx, 1);

      const latest = store.getJob(matched.id);
      if (!latest || (latest.status !== "submitted" && latest.status !== "uncertain")) continue;

      const rel = classifyLinkRel(row);
      const nextContent: Record<string, unknown> = {
        ...(latest.content ?? {}),
        monitorMatch: {
          provider: "dataforseo",
          urlFrom: row.urlFrom,
          urlTo: row.urlTo,
          firstSeen: row.firstSeen,
          lastSeen: row.lastSeen,
          anchor: row.anchor,
          domainRank: row.domainRank,
          checkedAt,
        },
      };
      delete nextContent.publicationReview;

      const relText = rel ? `（${rel}）` : "";
      const firstSeenText = row.firstSeen ? `，首次发现于 ${row.firstSeen.slice(0, 10)}` : "";
      store.updateJob(latest.id, {
        status: "live",
        stage: "已上线",
        blockCode: null,
        linkRel: rel,
        resultUrl: row.urlFrom,
        nextCheckAt: null,
        reason: `项目外链监控确认已上线${relText}${firstSeenText}：${row.urlFrom}`,
        content: nextContent,
      });
      store.addEvent(
        latest.id,
        `✅ DataForSEO 项目外链监控自动对账命中${relText}：${row.urlFrom}${firstSeenText}`,
        "info",
        { provider: "dataforseo", urlFrom: row.urlFrom, urlTo: row.urlTo, firstSeen: row.firstSeen, rel },
      );
      store.applySiteReport(latest.sourceHost, {
        status: "workable",
        ...(rel ? { attributes: { linkRel: rel } } : {}),
      });
      matchedByUrlFrom.set(row.urlFrom, latest.id);
      promoted++;
    }
    return { promoted, matchedByUrlFrom };
  }
}

export const projectBacklinkMonitor = new ProjectBacklinkMonitor();
