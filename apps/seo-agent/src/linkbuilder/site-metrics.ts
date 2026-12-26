import { getDomain } from "tldts";
import { dataForSeo, type DataForSeo } from "./dataforseo.js";
import { DataForSeoError } from "./dataforseo-budget.js";
import { shanghaiDateKey } from "./shanghai-date.js";
export { shanghaiDateKey } from "./shanghai-date.js";
import type { LinkStore } from "./store.js";

const CONFIG_META_KEY = "site_metrics_config";
const DAILY_META_KEY = "site_metrics_daily";
const LAST_BATCH_AT_KEY = "site_metrics_last_batch_at";

export type SiteMetricsMode = "rank_first" | "full";

export type SiteMetricsConfig = {
  /** 是否开启自动补全 */
  autoEnabled: boolean;
  /** 每日最多补全条数（默认 1000） */
  dailyLimit: number;
  /** 每批查询域名数（默认 500，DataForSEO 单次上限 1000，合批大幅省去基础请求费） */
  batchSize: number;
  /** 每批之间的基础间隔秒数（默认 120 秒） */
  intervalSec: number;
  /** 已采集站点多少天内跳过不重查（默认 180 天，避免老站反复花钱重刷） */
  staleDays: number;
  /** 流量估算数据库区域（默认 us） */
  database: string;
  /** 省钱策略：rank_first=先单接口批量查权重，仅对可发/高权站按需补流量；full=每批全查三项 */
  mode: SiteMetricsMode;
  /** rank_first 模式下，Rank >= 该阈值或可发送的站点才补查月自然流量（默认 20） */
  trafficMinRank: number;
  /** 自动攒批门槛：待补全站数未达该值且距上次补全不足 7 天时不发零散小批（默认 100） */
  minBatchToAutoRun: number;
};

export const DEFAULT_SITE_METRICS_CONFIG: SiteMetricsConfig = {
  autoEnabled: true,
  dailyLimit: 1000,
  batchSize: 500,
  intervalSec: 120,
  staleDays: 180,
  database: "us",
  mode: "rank_first",
  trafficMinRank: 20,
  minBatchToAutoRun: 100,
};

export type SiteMetricsDailyProgress = {
  date: string;
  processed: number;
  updated: number;
  failed: number;
  batches: number;
};

export type SiteMetricsPausedKind = "budget" | "dataforseo" | null;

export type SiteMetricsBatchItem = {
  domain: string;
  authorityScore: number | null;
  organicTraffic: number | null;
  organicKeywords?: number | null;
  backlinksCount: number | null;
  qualityFlags: string[];
};

export type SiteMetricsFetchResult = {
  provider?: "dataforseo";
  domains: SiteMetricsBatchItem[];
  capturedAt: string;
  rpcErrors: string[];
};

export type SiteMetricsFetcher = (hosts: string[], database: string) => Promise<SiteMetricsFetchResult>;

export type SiteMetricsStatus = {
  provider: "dataforseo";
  dataForSeoEnabled: boolean;
  running: boolean;
  config: SiteMetricsConfig;
  daily: SiteMetricsDailyProgress;
  stats: ReturnType<LinkStore["metricsStats"]>;
  spamStats: ReturnType<LinkStore["spamCheckStats"]>;
  pausedKind: SiteMetricsPausedKind;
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

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(num)));
}

export function sanitizeConfig(input: Partial<SiteMetricsConfig> | null | undefined, base: SiteMetricsConfig = DEFAULT_SITE_METRICS_CONFIG): SiteMetricsConfig {
  const mode: SiteMetricsMode = input?.mode === "full" || input?.mode === "rank_first" ? input.mode : base.mode;
  return {
    autoEnabled: typeof input?.autoEnabled === "boolean" ? input.autoEnabled : base.autoEnabled,
    dailyLimit: clampInt(input?.dailyLimit, base.dailyLimit, 50, 5000),
    batchSize: clampInt(input?.batchSize, base.batchSize, 5, 1000),
    intervalSec: clampInt(input?.intervalSec, base.intervalSec, 30, 3600),
    staleDays: clampInt(input?.staleDays, base.staleDays, 1, 365),
    database: typeof input?.database === "string" && /^[a-z]{2}$/i.test(input.database.trim()) ? input.database.trim().toLowerCase() : base.database,
    mode,
    trafficMinRank: clampInt(input?.trafficMinRank, base.trafficMinRank, 0, 100),
    minBatchToAutoRun: clampInt(input?.minBatchToAutoRun, base.minBatchToAutoRun, 1, 1000),
  };
}

const MULTI_PART_SUFFIXES = new Set([
  "co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk",
  "com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn",
  "com.au", "net.au", "org.au", "edu.au",
  "co.jp", "ne.jp", "or.jp", "go.jp", "ac.jp",
  "co.kr", "or.kr", "ne.kr",
  "com.tw", "org.tw", "net.tw", "edu.tw",
  "com.hk", "org.hk", "net.hk",
  "com.sg", "org.sg", "net.sg",
  "com.br", "org.br", "net.br",
  "co.in", "net.in", "org.in", "firm.in",
  "co.nz", "net.nz", "org.nz",
  "co.za", "org.za", "net.za",
  "com.mx", "org.mx", "com.tr", "com.ar", "com.my", "com.ph", "com.vn", "com.ua", "com.pl", "com.es", "co.id", "co.th",
]);

/** 将站点 host（可能含子域名如 community.windy.com、confucius.uwc.ac.za）提取为可注册根域名（windy.com、uwc.ac.za）。 */
export function toRootDomain(host: string): string | null {
  const clean = host.trim().toLowerCase().replace(/^www\./, "").replace(/\.+$/, "");
  if (!clean || clean.includes(":") || /^\d+\.\d+\.\d+\.\d+$/.test(clean)) return null;
  if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(clean)) return null;
  const parsed = getDomain(clean, { allowPrivateDomains: false });
  if (parsed && parsed.includes(".")) return parsed;
  const parts = clean.split(".").filter(Boolean);
  if (parts.length < 2) return null;
  const lastTwo = parts.slice(-2).join(".");
  if (parts.length >= 3 && MULTI_PART_SUFFIXES.has(lastTwo)) {
    return parts.slice(-3).join(".");
  }
  return lastTwo;
}

const AUTO_BATCH_MAX_WAIT_MS = 7 * 86_400_000;

/**
 * 基于 DataForSEO 的省钱大批量站点指标补全队列：
 * - 单批最高 1,000 域名（默认 500），尽量少交 $0.024 基础请求费；
 * - 默认 rank_first 两段式：新站先发 1 次 bulk_ranks 定级（1000 站仅 $0.06），仅对可发/高权站按需补流量；
 * - 刷新周期默认 180 天 + 自动攒批门槛（默认 100 站或满 7 天），避免反复重刷和零散小包浪费。
 */
export class SiteMetricsEnricher {
  private running = false;
  private stopRequested = false;
  private dataForSeoAbort?: AbortController;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  private wakeResolve: (() => void) | null = null;
  private schedulerTimer: ReturnType<typeof setInterval> | null = null;
  private budgetResumeOn?: string;
  private pausedKind: SiteMetricsPausedKind = null;
  private pausedReason: string | null = null;
  private nextBatchAt: string | null = null;
  private startedAt: string | null = null;
  private lastBatchAt: string | null = null;
  private finishedAt: string | null = null;
  private lastError: string | null = null;
  private lastBatchSummary: { requested: number; updated: number; flagged: number } | null = null;

  constructor(
    private readonly customFetcher?: SiteMetricsFetcher,
    private readonly sleepFn?: (ms: number, signal: { cancelled: boolean }) => Promise<void>,
    private readonly jitterFn: () => number = () => Math.random(),
    private readonly nowFn: () => number = () => Date.now(),
    private readonly dfs: DataForSeo = dataForSeo,
  ) {}

  /** DataForSEO 配置或限额变更后清除预算/配置暂停态，允许按新配置恢复。 */
  dataForSeoChanged(switched: boolean) {
    if (!switched && this.pausedKind !== "budget" && this.pausedKind !== "dataforseo") return;
    this.pausedKind = null;
    this.budgetResumeOn = undefined;
    this.pausedReason = null;
    this.lastError = null;
  }

  getConfig(store: LinkStore): SiteMetricsConfig {
    const raw = store.getMeta(CONFIG_META_KEY);
    if (!raw) return { ...DEFAULT_SITE_METRICS_CONFIG };
    try {
      return sanitizeConfig(JSON.parse(raw) as Partial<SiteMetricsConfig>);
    } catch {
      return { ...DEFAULT_SITE_METRICS_CONFIG };
    }
  }

  saveConfig(store: LinkStore, patch: Partial<SiteMetricsConfig>): SiteMetricsConfig {
    const current = this.getConfig(store);
    const next = sanitizeConfig(patch, current);
    store.setMeta(CONFIG_META_KEY, JSON.stringify(next));
    return next;
  }

  getDailyProgress(store: LinkStore): SiteMetricsDailyProgress {
    const today = shanghaiDateKey(this.nowFn());
    const raw = store.getMeta(DAILY_META_KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Partial<SiteMetricsDailyProgress>;
        if (parsed.date === today) {
          return {
            date: today,
            processed: Number(parsed.processed ?? 0),
            updated: Number(parsed.updated ?? 0),
            failed: Number(parsed.failed ?? 0),
            batches: Number(parsed.batches ?? 0),
          };
        }
      } catch {
        /* ignore */
      }
    }
    return { date: today, processed: 0, updated: 0, failed: 0, batches: 0 };
  }

  private saveDailyProgress(store: LinkStore, progress: SiteMetricsDailyProgress) {
    store.setMeta(DAILY_META_KEY, JSON.stringify(progress));
  }

  status(store: LinkStore): SiteMetricsStatus {
    const config = this.getConfig(store);
    const daily = this.getDailyProgress(store);
    const stats = store.metricsStats(config.staleDays);
    const spamStats = store.spamCheckStats(config.staleDays);
    return {
      running: this.running,
      provider: "dataforseo",
      dataForSeoEnabled: this.dfs.enabledForMetrics(store),
      config,
      daily,
      stats,
      spamStats,
      pausedKind: this.pausedKind,
      pausedReason: this.pausedReason,
      consecutiveRateLimits: 0,
      cooldownUntil: null,
      nextBatchAt: this.nextBatchAt,
      startedAt: this.startedAt,
      lastBatchAt: this.lastBatchAt ?? store.getMeta(LAST_BATCH_AT_KEY) ?? null,
      finishedAt: this.finishedAt,
      lastError: this.lastError,
      lastBatchSummary: this.lastBatchSummary ? { ...this.lastBatchSummary } : null,
    };
  }

  /** 判断后台自动调度是否达到攒批门槛（避免为极少量新站零散花基础费） */
  shouldAutoTrigger(store: LinkStore, cfg: SiteMetricsConfig): boolean {
    const pendingRank = store.pendingMetricsHosts({
      limit: cfg.minBatchToAutoRun,
      staleDays: cfg.staleDays,
      statuses: ["workable", "unexplored"],
    }).length;
    const pendingTraffic = cfg.mode === "rank_first"
      ? store.pendingTrafficHosts({
          limit: cfg.minBatchToAutoRun,
          minRank: cfg.trafficMinRank,
          statuses: ["workable", "unexplored"],
        }).length
      : 0;
    const totalPending = Math.max(pendingRank, pendingTraffic);
    if (totalPending === 0) return false;
    if (totalPending >= cfg.minBatchToAutoRun) return true;
    const lastIso = this.lastBatchAt ?? store.getMeta(LAST_BATCH_AT_KEY);
    if (!lastIso) return true;
    const lastMs = Date.parse(lastIso);
    return !Number.isFinite(lastMs) || this.nowFn() - lastMs >= AUTO_BATCH_MAX_WAIT_MS;
  }

  /** 启动后台轻量调度器：开启 autoEnabled 且 DataForSEO 勾选了站点指标补全时，按攒批门槛合并查询。 */
  startScheduler(store: LinkStore) {
    if (this.schedulerTimer) return;
    const tick = () => {
      if (this.pausedKind === "budget" && this.budgetResumeOn && shanghaiDateKey(this.nowFn()) >= this.budgetResumeOn) {
        this.dataForSeoChanged(false);
      }
      if (this.running || this.pausedKind) return;
      if (!this.customFetcher && !this.dfs.enabledForMetrics(store)) return;
      const cfg = this.getConfig(store);
      if (!cfg.autoEnabled) return;
      const daily = this.getDailyProgress(store);
      if (daily.processed >= cfg.dailyLimit) return;
      if (!this.shouldAutoTrigger(store, cfg)) return;
      try {
        this.start(store, { source: "auto" });
      } catch {
        /* ignore */
      }
    };
    setTimeout(tick, 5000).unref?.();
    this.schedulerTimer = setInterval(tick, 60_000);
    this.schedulerTimer.unref?.();
  }

  stopScheduler() {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
  }

  start(
    store: LinkStore,
    options: Partial<SiteMetricsConfig> & { hosts?: string[]; force?: boolean; source?: "manual" | "auto" } = {},
  ): SiteMetricsStatus {
    if (this.running) return this.status(store);
    const config = this.saveConfig(store, options);
    if (options.source !== "auto") {
      this.pausedKind = null;
      this.pausedReason = null;
      this.lastError = null;
    }
    this.stopRequested = false;
    this.dataForSeoAbort = new AbortController();
    this.running = true;
    this.startedAt = new Date(this.nowFn()).toISOString();
    this.finishedAt = null;
    this.nextBatchAt = null;
    void this.runLoop(store, config, { hosts: options.hosts, force: Boolean(options.force) });
    return this.status(store);
  }

  stop(store: LinkStore): SiteMetricsStatus {
    this.stopRequested = true;
    this.dataForSeoAbort?.abort();
    this.nextBatchAt = null;
    if (this.wakeTimer) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
    }
    if (this.wakeResolve) {
      const resolve = this.wakeResolve;
      this.wakeResolve = null;
      resolve();
    }
    return this.status(store);
  }

  async idle() {
    while (this.running) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  private async sleepInterruptible(ms: number) {
    if (ms <= 0 || this.stopRequested) return;
    if (this.sleepFn) {
      const signal = { cancelled: this.stopRequested };
      await this.sleepFn(ms, signal);
      return;
    }
    await new Promise<void>((resolve) => {
      this.wakeResolve = resolve;
      this.wakeTimer = setTimeout(() => {
        this.wakeTimer = null;
        this.wakeResolve = null;
        resolve();
      }, ms);
      this.wakeTimer.unref?.();
    });
  }

  private mapRoots(batch: string[]) {
    const hostToRoot = new Map<string, string | null>();
    const uniqueRoots: string[] = [];
    const seenRoots = new Set<string>();
    for (const host of batch) {
      const root = toRootDomain(host);
      hostToRoot.set(host, root);
      if (root && !seenRoots.has(root)) {
        seenRoots.add(root);
        uniqueRoots.push(root);
      }
    }
    return { hostToRoot, uniqueRoots };
  }

  private async runLoop(store: LinkStore, initialConfig: SiteMetricsConfig, options: { hosts?: string[]; force: boolean }) {
    let customQueue = options.hosts?.length ? [...new Set(options.hosts)] : null;
    try {
      while (!this.stopRequested) {
        const config = this.getConfig(store);
        const daily = this.getDailyProgress(store);
        const remainingToday = config.dailyLimit - daily.processed;
        if (remainingToday <= 0) {
          this.nextBatchAt = null;
          break;
        }
        const batchCap = Math.min(config.batchSize, remainingToday);
        const useFull = Boolean(this.customFetcher || customQueue || config.mode === "full");

        // 阶段判定：先补缺失权重；rank_first 模式下权重补完后再按需给可发/高权站补流量
        let phase: "full" | "ranks" | "traffic" = useFull ? "full" : "ranks";
        let batch: string[];
        if (customQueue) {
          batch = customQueue.splice(0, batchCap);
        } else {
          batch = store.pendingMetricsHosts({
            limit: batchCap,
            staleDays: config.staleDays,
            force: options.force,
            statuses: ["workable", "unexplored"],
          });
          if (!batch.length && !useFull) {
            phase = "traffic";
            batch = store.pendingTrafficHosts({
              limit: batchCap,
              minRank: config.trafficMinRank,
              statuses: ["workable", "unexplored"],
            });
          }
        }
        if (!batch.length) {
          this.nextBatchAt = null;
          break;
        }

        try {
          const { hostToRoot, uniqueRoots } = this.mapRoots(batch);
          const database = config.database || initialConfig.database;
          let result: SiteMetricsFetchResult;
          if (!uniqueRoots.length) {
            result = { domains: [], capturedAt: new Date(this.nowFn()).toISOString(), rpcErrors: [] };
          } else if (this.dfs.enabledForMetrics(store)) {
            if (phase === "full") {
              result = await this.dfs.metrics(store, uniqueRoots, database, this.dataForSeoAbort?.signal);
            } else if (phase === "ranks") {
              result = await this.dfs.bulkRanks(store, uniqueRoots, "metrics", this.dataForSeoAbort?.signal);
            } else {
              result = await this.dfs.bulkTrafficAndBacklinks(store, uniqueRoots, database, this.dataForSeoAbort?.signal);
            }
          } else if (this.customFetcher) {
            result = await this.customFetcher(uniqueRoots, database);
          } else {
            throw new DataForSeoError("请先在 DataForSEO 配置中启用付费查询并勾选「反链库站点指标自动补全」。");
          }

          const byDomain = new Map(result.domains.map((d) => [d.domain, d]));
          const entries = batch.map((host) => {
            const root = hostToRoot.get(host);
            const matched = root ? byDomain.get(root) : undefined;
            return {
              host,
              authorityScore: matched?.authorityScore ?? null,
              organicTraffic: matched?.organicTraffic ?? null,
              organicKeywords: matched?.organicKeywords ?? null,
              backlinksCount: matched?.backlinksCount ?? null,
              database,
              provider: result.provider ?? ("dataforseo" as const),
              qualityFlags: matched?.qualityFlags ?? [],
              capturedAt: result.capturedAt,
            };
          });
          const updated = store.updateSiteMetrics(entries);
          const flagged = entries.filter((e) => e.qualityFlags.length > 0).length;

          const latestDaily = this.getDailyProgress(store);
          latestDaily.processed += batch.length;
          latestDaily.updated += updated;
          latestDaily.batches += 1;
          this.saveDailyProgress(store, latestDaily);

          const batchTs = new Date(this.nowFn()).toISOString();
          this.lastError = result.rpcErrors.length ? `部分指标提示：${result.rpcErrors[0]}` : null;
          this.lastBatchAt = batchTs;
          store.setMeta(LAST_BATCH_AT_KEY, batchTs);
          this.lastBatchSummary = { requested: batch.length, updated, flagged };
          const phaseLabel = phase === "ranks" ? "权重初筛" : phase === "traffic" ? "高权流量补全" : "全量补全";
          console.log(`[site-metrics] ${phaseLabel}批次完成：请求 ${batch.length}，写入 ${updated}，今日累计 ${latestDaily.processed}/${config.dailyLimit}`);

          if (latestDaily.processed >= config.dailyLimit) break;
          if (customQueue && !customQueue.length) break;
          const hasMoreRanks = !customQueue && store.pendingMetricsHosts({
            limit: 1,
            staleDays: config.staleDays,
            force: options.force,
            statuses: ["workable", "unexplored"],
          }).length > 0;
          const hasMoreTraffic = !customQueue && !useFull && store.pendingTrafficHosts({
            limit: 1,
            minRank: config.trafficMinRank,
            statuses: ["workable", "unexplored"],
          }).length > 0;
          if (!customQueue && !hasMoreRanks && !hasMoreTraffic) break;

          const jitterSec = Math.round(Math.min(45, config.intervalSec * 0.25) * this.jitterFn());
          const waitMs = (config.intervalSec + jitterSec) * 1000;
          this.nextBatchAt = new Date(this.nowFn() + waitMs).toISOString();
          await this.sleepInterruptible(waitMs);
          this.nextBatchAt = null;
        } catch (error: unknown) {
          if (error instanceof DataForSeoError) {
            if (this.stopRequested) break;
            this.pausedKind = error.resumeOn ? "budget" : "dataforseo";
            this.budgetResumeOn = error.resumeOn;
            this.pausedReason = this.lastError = error.message;
            break;
          }
          const msg = error instanceof Error ? error.message.split("\n")[0].slice(0, 260) : String(error);
          const latestDaily = this.getDailyProgress(store);
          latestDaily.failed += batch.length;
          this.saveDailyProgress(store, latestDaily);
          this.lastError = msg;
          this.pausedKind = "dataforseo";
          this.pausedReason = `批量查询异常已暂停：${msg}`;
          console.error(`[site-metrics] ${this.pausedReason}`);
          break;
        }
      }
    } finally {
      this.running = false;
      this.dataForSeoAbort = undefined;
      this.nextBatchAt = null;
      this.finishedAt = new Date(this.nowFn()).toISOString();
    }
  }

  /** 对指定站点或待检「可发送」主力站执行一次 DataForSEO 批量垃圾分体检（最多 1000 域名/次，约 $0.024+$0.000036/站）。 */
  async runSpamScoreCheck(
    store: LinkStore,
    options: { hosts?: string[]; statuses?: string[]; limit?: number; force?: boolean } = {},
  ): Promise<{ checked: number; updated: number; highSpamCount: number; highSpamHosts: string[]; status: SiteMetricsStatus }> {
    const config = this.getConfig(store);
    const limit = clampInt(options.limit, 1000, 1, 1000);
    const targets = store.pendingSpamCheckHosts({
      hosts: options.hosts?.length ? options.hosts : undefined,
      statuses: options.hosts?.length ? undefined : (options.statuses?.length ? options.statuses : ["workable"]),
      limit,
      staleDays: config.staleDays,
      force: Boolean(options.force),
    });
    if (!targets.length) {
      return { checked: 0, updated: 0, highSpamCount: 0, highSpamHosts: [], status: this.status(store) };
    }
    const { hostToRoot, uniqueRoots } = this.mapRoots(targets);
    const fetched = await this.dfs.bulkSpamScores(store, uniqueRoots);
    const byDomain = new Map(fetched.domains.map((d) => [d.domain, d.spamScore]));
    const entries = targets.map((host) => {
      const root = hostToRoot.get(host);
      return {
        host,
        spamScore: root ? (byDomain.get(root) ?? null) : null,
        capturedAt: fetched.capturedAt,
      };
    });
    const { updated, highSpamHosts } = store.updateSiteSpamScores(entries);
    console.log(`[site-metrics] 垃圾分体检完成：请求 ${targets.length} 站（${uniqueRoots.length} 主域），写入 ${updated}，高风险(>=60) ${highSpamHosts.length} 站`);
    return {
      checked: targets.length,
      updated,
      highSpamCount: highSpamHosts.length,
      highSpamHosts,
      status: this.status(store),
    };
  }
}

export const siteMetricsEnricher = new SiteMetricsEnricher();
