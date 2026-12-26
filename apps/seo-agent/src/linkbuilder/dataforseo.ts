import { dataForSeoReadiness } from "../config/local-tools.mjs";
import { z } from "zod";
import { DataForSeoError, MICROS, reserve, usage, type Purpose } from "./dataforseo-budget.js";
import { CliNotStarted, credentialsSchema, runDataForSeo, type CliCall, type Credentials } from "./dataforseo-cli.js";
import type { LinkStore } from "./store.js";
import type { SiteMetricsFetchResult } from "./site-metrics.js";
import { Vault } from "./vault.js";

const CONFIG_KEY = "dataforseo_config";
const limit = z.number().min(0).max(1_000_000).refine((n) => Number(n.toFixed(6)) === n);
const configSchema = z.object({
  enabled: z.boolean(),
  source: z.enum(["cli", "manual"]),
  dailyLimitUsd: limit.nullable(),
  monthlyLimitUsd: limit,
  useForMiner: z.boolean().default(true),
  useForMetrics: z.boolean().default(true),
  encrypted: z.string().nullable(),
});
type Config = z.infer<typeof configSchema>;
const defaults: Config = {
  enabled: false,
  source: "cli",
  dailyLimitUsd: 0.16,
  monthlyLimitUsd: 5,
  useForMiner: true,
  useForMetrics: true,
  encrypted: null,
};
const form = configSchema.omit({ encrypted: true }).extend({
  useForMiner: z.boolean().optional(),
  useForMetrics: z.boolean().optional(),
  credentials: credentialsSchema.optional(),
  clearCredentials: z.boolean().optional(),
}).strict();
const invalidConfig = () => new DataForSeoError("DataForSEO 配置或密钥无效，请重新检查凭据和预算。");
const missingCli = () => new DataForSeoError("无法启动本机 dataforseo CLI，请检查安装及执行权限。");

const record = z.record(z.string(), z.unknown());
const receiptSchema = z.object({
  status_code: z.number(), cost: z.number().nonnegative().optional(),
  tasks: z.array(z.object({
    status_code: z.number(), cost: z.number().nonnegative().optional(),
    result: z.unknown(),
  })).nullish(),
});
type Receipt = z.infer<typeof receiptSchema>;

function results(receipt: Receipt) {
  const task = receipt.tasks?.[0];
  const code = receipt.status_code === 20000 ? task?.status_code : receipt.status_code;
  const result = z.array(record).safeParse(task?.result);
  if (code !== 20000 || !result.success || receipt.tasks?.length !== 1) {
    const hint = code === 40100 ? "请检查 API 凭据" : String(code).startsWith("402") ? "请检查余额、权限或账户限额" : "请检查接口状态和账号权限";
    throw new DataForSeoError(`DataForSEO 未返回有效数据（${code ?? "无状态码"}），${hint}，任务已保留。`);
  }
  return result.data;
}

const accountSchema = z.object({
  login: z.string(), timezone: z.string().nullish(),
  money: z.object({
    balance: z.number(), statistics: z.object({
      day: z.object({ total: z.number(), value: z.string() }).nullish(),
    }).nullish(),
  }),
  price: record,
});
type Account = z.infer<typeof accountSchema>;
type Endpoint =
  | "bulk_ranks"
  | "bulk_backlinks"
  | "bulk_spam_score"
  | "bulk_new_lost_referring_domains"
  | "bulk_traffic_estimation"
  | "backlinks"
  | "competitors"
  | "serp_competitors";
type Query = { endpoint: Endpoint; rows: number; task: Record<string, unknown> };
export type BacklinkCompetitorItem = {
  domain: string;
  authorityScore: number | null;
  intersections: number;
};
export type SerpCompetitorItem = {
  domain: string;
  avgPosition: number | null;
  keywordsCount: number;
  etv: number | null;
};
export type ProjectNewLostDomainItem = {
  target: string;
  newReferringDomains: number;
  lostReferringDomains: number;
  newReferringMainDomains: number;
  lostReferringMainDomains: number;
};
export type ProjectBacklinkItem = {
  urlFrom: string;
  domainFrom: string | null;
  urlTo: string | null;
  title: string | null;
  anchor: string | null;
  domainRank: number | null;
  backlinkSpamScore: number | null;
  dofollow: boolean | null;
  isLost: boolean;
  attributes: string[];
  firstSeen: string | null;
  lastSeen: string | null;
  httpStatus: number | null;
};
const priceSchema = z.object({
  live: z.object({ priority_normal: z.array(z.object({ cost_type: z.enum(["per_request", "per_result"]), cost: z.number().nonnegative() })) }),
});

function quote(account: Account, query: Query) {
  const labs = query.endpoint === "bulk_traffic_estimation" || query.endpoint === "serp_competitors";
  const section = account.price[labs ? "dataforseo_labs" : "backlinks"] as Record<string, unknown> | undefined;
  const rates = priceSchema.safeParse(section?.[query.endpoint]);
  const price = rates.data?.live.priority_normal;
  const base = price?.find((r) => r.cost_type === "per_request");
  const row = price?.find((r) => r.cost_type === "per_result");
  if (!base || !row || price?.length !== 2 || !Number.isInteger(query.rows) || query.rows < 1 || query.rows > 1000) {
    throw new DataForSeoError("无法核对 DataForSEO 账户单价或批量大小，未发起付费请求。");
  }
  const micros = Math.ceil((base.cost + row.cost * query.rows) * MICROS - 1e-7);
  return { ...query, micros, path: `/v3/${labs ? "dataforseo_labs/google" : "backlinks"}/${query.endpoint}/live` };
}

function billedMicros(receipt: Receipt) {
  const top = receipt.cost;
  const single = receipt.tasks?.length === 1 ? receipt.tasks[0].cost : undefined;
  if (top == null && single == null) return null;
  // 整单总额和单任务金额指向同一笔费用，不相加。
  const cost = Math.max(top ?? 0, single ?? 0);
  return Math.ceil(cost * MICROS - 1e-7);
}

type Item = Record<string, unknown>;
function items(receipt: Receipt) {
  const result = results(receipt)[0];
  if (result?.items === null && result.items_count === 0) return [];
  const parsed = z.array(record).safeParse(result?.items);
  if (!parsed.success) throw new DataForSeoError("DataForSEO 明细缺失，费用已按回执记录，待处理任务保留。");
  return parsed.data;
}

function indexed(rows: Item[]) {
  return new Map(rows.map((item) => [String(item.target).toLowerCase().replace(/^www\./, ""), item]));
}
const numberOrNull = (n: unknown) => typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;

export class DataForSeo {
  private locations = new Map<string, number>();
  constructor(
    private readonly cli: CliCall = runDataForSeo,
    private readonly vault = new Vault(),
    private readonly now: () => number = Date.now,
  ) {}

  private config(store: LinkStore): Config {
    const raw = store.getMeta(CONFIG_KEY);
    if (raw === null) return defaults;
    try { return configSchema.parse(JSON.parse(raw)); } catch { throw invalidConfig(); }
  }
  enabled(store: LinkStore) { return this.config(store).enabled; }
  enabledForMiner(store: LinkStore) {
    const cfg = this.config(store);
    return cfg.enabled && cfg.useForMiner;
  }
  enabledForMetrics(store: LinkStore) {
    const cfg = this.config(store);
    return cfg.enabled && cfg.useForMetrics;
  }

  readiness(store: LinkStore) {
    try {
      const { enabled, source, encrypted } = this.config(store);
      return dataForSeoReadiness({ enabled, source, hasCredentials: Boolean(encrypted) });
    } catch {
      return { state: "invalid", message: "无法读取本机 DataForSEO 设置，请核对凭据与预算。" };
    }
  }

  status(store: LinkStore, month?: string) {
    const { encrypted, ...config } = this.config(store);
    return { config: { ...config, hasCredentials: !!encrypted }, readiness: this.readiness(store), ...usage(store, config, this.now(), month) };
  }

  private credentials(config: Config): Credentials | null {
    if (config.source === "cli") return null;
    if (!config.encrypted) throw new DataForSeoError("请填写 API Login 和 API Key。");
    try { return credentialsSchema.parse(JSON.parse(this.vault.decrypt(config.encrypted))); }
    catch { throw invalidConfig(); }
  }

  private async free(path: string, auth: Credentials | null, signal?: AbortSignal) {
    let receipt: Receipt;
    try {
      receipt = receiptSchema.parse(await this.cli(path, auth, undefined, signal));
    } catch (error) {
      if (error instanceof CliNotStarted) throw missingCli();
      throw new DataForSeoError("DataForSEO 验证失败，请检查本机 CLI、API 凭据和网络连接。");
    }
    return results(receipt);
  }

  private async account(auth: Credentials | null, signal?: AbortSignal) {
    const raw = await this.free("/v3/appendix/user_data", auth, signal);
    const account = accountSchema.safeParse(raw[0]);
    if (!account.success || (auth && account.data.login.toLowerCase() !== auth.login.toLowerCase())) {
      throw new DataForSeoError("DataForSEO 返回的账号与配置不符或缺少计费信息，未发起付费请求。");
    }
    return account.data;
  }

  /** 测试只请求免费账户接口。保存启用或替换密钥前验证，关停及降低限额不依赖网络。 */
  async configure(store: LinkStore, input: unknown, test = false) {
    const parsed = form.safeParse(input);
    if (!parsed.success) throw invalidConfig();
    const { credentials, clearCredentials, ...next } = parsed.data;
    const before = store.getMeta(CONFIG_KEY);
    const previous = this.config(store);
    if (credentials && (clearCredentials || next.source !== "manual")) throw invalidConfig();
    const config: Config = {
      ...next,
      useForMiner: next.useForMiner ?? previous.useForMiner,
      useForMetrics: next.useForMetrics ?? previous.useForMetrics,
      encrypted: clearCredentials ? null : previous.encrypted,
    };
    const changed = !!credentials || previous.source !== config.source;
    const needsTest = test || !!credentials || (config.enabled && (changed || !previous.enabled));
    let account = null;
    if (needsTest) {
      const info = await this.account(credentials ?? this.credentials(config));
      const day = info.money.statistics?.day;
      account = {
        balanceUsd: info.money.balance, spentUsd: day?.total ?? null, date: day?.value ?? null,
        timezone: info.timezone ?? null, checkedAt: new Date(this.now()).toISOString(),
      };
    }
    if (!test) {
      if (store.getMeta(CONFIG_KEY) !== before) throw new DataForSeoError("配置已被其他操作更新，请刷新后重试。");
      if (credentials) config.encrypted = this.vault.encrypt(JSON.stringify(credentials));
      if (config.enabled && config.source === "manual" && !config.encrypted) throw invalidConfig();
      store.setMeta(CONFIG_KEY, JSON.stringify(config), true);
    }
    return { ...this.status(store), account };
  }

  private async location(database: string, auth: Credentials | null) {
    const country = database.toUpperCase() === "UK" ? "GB" : database.toUpperCase();
    if (!this.locations.size) {
      const rows = await this.free("/v3/dataforseo_labs/locations_and_languages", auth);
      for (const row of rows) {
        if (row.location_type === "Country" && typeof row.country_iso_code === "string" && typeof row.location_code === "number") {
          this.locations.set(row.country_iso_code.toUpperCase(), row.location_code);
        }
      }
    }
    const code = this.locations.get(country);
    if (!code) throw new DataForSeoError("DataForSEO 不支持当前流量市场，未发起付费请求。");
    return code;
  }

  private async batch(store: LinkStore, purpose: Purpose, queries: Query[], signal?: AbortSignal): Promise<Item[][]> {
    try {
      return await this.execute(store, purpose, queries, signal);
    } catch (error) {
      if (error instanceof DataForSeoError) throw error;
      throw new DataForSeoError("DataForSEO 任务中断，已暂停后续请求，请检查本地账本及存储。");
    }
  }

  private async execute(store: LinkStore, purpose: Purpose, queries: Query[], signal?: AbortSignal): Promise<Item[][]> {
    const version = store.getMeta(CONFIG_KEY);
    const config = this.config(store);
    if (!config.enabled) throw new DataForSeoError("DataForSEO 未启用。");
    const auth = this.credentials(config);
    const account = await this.account(auth, signal);
    const plan = queries.map((query) => quote(account, query));
    for (const query of plan) {
      if (query.endpoint === "bulk_traffic_estimation" || query.endpoint === "serp_competitors") {
        query.task.location_code = await this.location(String(query.task.database ?? "us"), auth);
        delete query.task.database;
      }
    }
    let remaining = plan.reduce((sum, entry) => sum + entry.micros, 0);
    if (remaining > Math.round(account.money.balance * MICROS)) throw new DataForSeoError("DataForSEO 账户余额不足，本批未执行。");
    const rows: Item[][] = [];
    for (const entry of plan) {
      if (signal?.aborted || store.getMeta(CONFIG_KEY) !== version) {
        throw new DataForSeoError("操作已停止或 DataForSEO 配置已变化，未继续发送请求。");
      }
      const settle = reserve(store, config, this.now(), purpose, entry.micros, remaining);
      let receipt: Receipt;
      let actual: number | null;
      try {
        const response = await this.cli(entry.path, auth, entry.task, signal);
        receipt = receiptSchema.parse(response);
        actual = billedMicros(receipt);
        if (actual == null) throw new Error();
      } catch (error) {
        if (error instanceof CliNotStarted) {
          settle("not_sent");
          throw missingCli();
        }
        throw new DataForSeoError("DataForSEO 请求费用待核实，已保留本次预算并暂停，请核对账户后再继续。");
      }
      settle(actual);
      remaining -= entry.micros;
      rows.push(items(receipt));
    }
    return rows;
  }

  /** 预筛只用权重和反链数，正式补全才读取指定市场的 Google 自然流量。 */
  async metrics(store: LinkStore, hosts: string[], database?: string, signal?: AbortSignal): Promise<SiteMetricsFetchResult> {
    const targets = [...new Set(hosts.map((host) => host.toLowerCase().replace(/^www\./, "")))];
    const rows = targets.length;
    const queries: Query[] = [
      { endpoint: "bulk_ranks", rows, task: { targets, rank_scale: "one_hundred" } },
      { endpoint: "bulk_backlinks", rows, task: { targets } },
    ];
    if (database) queries.push({ endpoint: "bulk_traffic_estimation", rows, task: { targets, database } });
    const data = await this.batch(store, database ? "metrics" : "screening", queries, signal);
    const [ranks, counts, traffic] = data.map(indexed);
    const domains = targets.map((domain) => {
      const organic = (traffic?.get(domain)?.metrics as { organic?: { etv?: unknown; count?: unknown } } | null)?.organic;
      const authorityScore = numberOrNull(ranks.get(domain)?.rank);
      const backlinksCount = numberOrNull(counts.get(domain)?.backlinks);
      const organicTraffic = numberOrNull(organic?.etv);
      const organicKeywords = numberOrNull(organic?.count);
      const qualityFlags: string[] = [];
      if (authorityScore == null) qualityFlags.push("missing_rank");
      if (backlinksCount == null) qualityFlags.push("missing_backlinks");
      if (database && organicTraffic == null) qualityFlags.push("missing_traffic");
      return { domain, authorityScore, backlinksCount, organicTraffic, organicKeywords, qualityFlags };
    });
    const missing = domains.filter((row) => row.qualityFlags.length);
    if ((!database && missing.length) || domains.every((row) => row.qualityFlags.length === 3)) {
      throw new DataForSeoError("DataForSEO 返回的指标不足以完成本批判断，已保留任务，缺数待核实。");
    }
    return {
      domains, capturedAt: new Date(this.now()).toISOString(), provider: "dataforseo",
      rpcErrors: missing.length ? [`${missing.length} 个域名指标不全，缺失项待核实`] : [],
    };
  }

  /** 单接口极低成本批量查询权重 Rank（最多 1000 域名/次，仅 1 次请求，适合种子预筛与新站初筛）。 */
  async bulkRanks(
    store: LinkStore,
    hosts: string[],
    purpose: "screening" | "metrics" = "screening",
    signal?: AbortSignal,
  ): Promise<SiteMetricsFetchResult> {
    const targets = [...new Set(hosts.map((host) => host.toLowerCase().replace(/^www\./, "")).filter(Boolean))].slice(0, 1000);
    if (!targets.length) {
      return { domains: [], capturedAt: new Date(this.now()).toISOString(), provider: "dataforseo", rpcErrors: [] };
    }
    const [rankRows] = await this.batch(store, purpose, [
      { endpoint: "bulk_ranks", rows: targets.length, task: { targets, rank_scale: "one_hundred" } },
    ], signal);
    const ranks = indexed(rankRows);
    const domains = targets.map((domain) => {
      const authorityScore = numberOrNull(ranks.get(domain)?.rank);
      const qualityFlags = authorityScore == null ? ["missing_rank"] : [];
      return { domain, authorityScore, backlinksCount: null, organicTraffic: null, qualityFlags };
    });
    const missing = domains.filter((row) => row.qualityFlags.length);
    if (missing.length === domains.length) {
      throw new DataForSeoError("DataForSEO 返回的权重数据不足以完成本批判断，已保留任务，缺数待核实。");
    }
    return {
      domains,
      capturedAt: new Date(this.now()).toISOString(),
      provider: "dataforseo",
      rpcErrors: missing.length ? [`${missing.length} 个域名权重缺失，待核实`] : [],
    };
  }

  /** 两段式按需补全第二阶段：仅对高权或可发站点批量补齐月自然流量与反链数（最多 1000 域名/次）。 */
  async bulkTrafficAndBacklinks(
    store: LinkStore,
    hosts: string[],
    database = "us",
    signal?: AbortSignal,
  ): Promise<SiteMetricsFetchResult> {
    const targets = [...new Set(hosts.map((host) => host.toLowerCase().replace(/^www\./, "")).filter(Boolean))].slice(0, 1000);
    if (!targets.length) {
      return { domains: [], capturedAt: new Date(this.now()).toISOString(), provider: "dataforseo", rpcErrors: [] };
    }
    const rows = targets.length;
    const [countRows, trafficRows] = await this.batch(store, "metrics", [
      { endpoint: "bulk_backlinks", rows, task: { targets } },
      { endpoint: "bulk_traffic_estimation", rows, task: { targets, database } },
    ], signal);
    const counts = indexed(countRows);
    const traffic = indexed(trafficRows);
    const domains = targets.map((domain) => {
      const organic = (traffic?.get(domain)?.metrics as { organic?: { etv?: unknown; count?: unknown } } | null)?.organic;
      const backlinksCount = numberOrNull(counts.get(domain)?.backlinks);
      const organicTraffic = numberOrNull(organic?.etv);
      const organicKeywords = numberOrNull(organic?.count);
      const qualityFlags: string[] = [];
      if (backlinksCount == null) qualityFlags.push("missing_backlinks");
      if (organicTraffic == null) qualityFlags.push("missing_traffic");
      return { domain, authorityScore: null, backlinksCount, organicTraffic, organicKeywords, qualityFlags };
    });
    const missing = domains.filter((row) => row.qualityFlags.length);
    if (domains.every((row) => row.qualityFlags.length === 2)) {
      throw new DataForSeoError("DataForSEO 返回的流量与反链指标不足，已保留任务，缺数待核实。");
    }
    return {
      domains,
      capturedAt: new Date(this.now()).toISOString(),
      provider: "dataforseo",
      rpcErrors: missing.length ? [`${missing.length} 个域名流量/反链指标不全，待核实`] : [],
    };
  }

  /** 批量查询域名垃圾分（Spam Score，0-100，最多 1000 域名/次，单次约 $0.024 + N*$0.000036） */
  async bulkSpamScores(
    store: LinkStore,
    hosts: string[],
    signal?: AbortSignal,
  ): Promise<{ domains: Array<{ domain: string; spamScore: number | null }>; capturedAt: string; provider: "dataforseo" }> {
    const targets = [...new Set(hosts.map((host) => host.toLowerCase().replace(/^www\./, "")).filter(Boolean))].slice(0, 1000);
    if (!targets.length) {
      return { domains: [], capturedAt: new Date(this.now()).toISOString(), provider: "dataforseo" };
    }
    const [rows] = await this.batch(store, "metrics", [
      { endpoint: "bulk_spam_score", rows: targets.length, task: { targets } },
    ], signal);
    const byTarget = indexed(rows);
    const domains = targets.map((domain) => ({
      domain,
      spamScore: numberOrNull(byTarget.get(domain)?.spam_score),
    }));
    return {
      domains,
      capturedAt: new Date(this.now()).toISOString(),
      provider: "dataforseo",
    };
  }

  async backlinks(
    store: LinkStore,
    target: string,
    size: number,
    signal?: AbortSignal,
    options: { minRank?: number; lookbackDays?: number } = {},
  ) {
    const limit = Math.max(10, Math.min(500, Math.floor(size)));
    const lookbackDays = Math.max(7, Math.min(365, Math.floor(options.lookbackDays ?? 30)));
    const minRank = typeof options.minRank === "number" && Number.isFinite(options.minRank) && options.minRank > 0
      ? Math.min(100, Math.floor(options.minRank))
      : 0;
    const since = new Date(this.now() - lookbackDays * 86_400_000).toISOString().slice(0, 19).replace("T", " ") + " +00:00";
    const filters = minRank > 0
      ? [["first_seen", ">", since], "and", ["domain_from_rank", ">=", minRank]]
      : ["first_seen", ">", since];
    const [rows] = await this.batch(store, "backlinks", [{
      endpoint: "backlinks", rows: limit, task: {
        target, limit, mode: "one_per_domain", rank_scale: "one_hundred", backlinks_status_type: "live",
        order_by: ["first_seen,desc"], filters,
      },
    }], signal);
    return rows.map((row) => {
      const attrs = Array.isArray(row.attributes) ? row.attributes : [];
      return {
        source: { url: row.url_from, title: row.page_from_title, response_code: row.page_from_status_code, lang: row.page_from_language },
        target: { url: row.url_to }, anchor: row.anchor, domain_authority_score: numberOrNull(row.domain_from_rank),
        flags: {
          lost: row.is_lost === true, follow: row.dofollow === true, nofollow: row.dofollow === false || attrs.includes("nofollow"),
          ugc: attrs.includes("ugc"), sponsored: attrs.includes("sponsored"),
        },
      };
    });
  }

  /** 批量探测多个项目域名自 dateFrom 起的新增/丢失来源域名数（单次请求，用于增量预检） */
  async newLostReferringDomains(
    store: LinkStore,
    hosts: string[],
    dateFrom: string,
    signal?: AbortSignal,
  ): Promise<Map<string, ProjectNewLostDomainItem>> {
    const targets = [...new Set(hosts.map((host) => host.trim().toLowerCase().replace(/^www\./, "")).filter(Boolean))];
    if (!targets.length) return new Map();
    const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(dateFrom)
      ? dateFrom
      : new Date(this.now() - 30 * 86_400_000).toISOString().slice(0, 10);
    const [rows] = await this.batch(store, "monitor", [{
      endpoint: "bulk_new_lost_referring_domains",
      rows: targets.length,
      task: { targets, date_from: safeDate },
    }], signal);
    const out = new Map<string, ProjectNewLostDomainItem>();
    for (const row of rows) {
      const target = String(row.target ?? "").trim().toLowerCase().replace(/^www\./, "");
      if (!target) continue;
      out.set(target, {
        target,
        newReferringDomains: numberOrNull(row.new_referring_domains) ?? 0,
        lostReferringDomains: numberOrNull(row.lost_referring_domains) ?? 0,
        newReferringMainDomains: numberOrNull(row.new_referring_main_domains) ?? 0,
        lostReferringMainDomains: numberOrNull(row.lost_referring_main_domains) ?? 0,
      });
    }
    return out;
  }

  /** 按首次发现时间倒序增量获取单个项目域名的最新有效外链明细（每来源域名 1 条） */
  async projectNewBacklinks(
    store: LinkStore,
    target: string,
    options: { sinceIso?: string; limit?: number; signal?: AbortSignal } = {},
  ): Promise<ProjectBacklinkItem[]> {
    const cleanTarget = target.trim().toLowerCase().replace(/^www\./, "");
    const rowLimit = Math.max(10, Math.min(1000, Math.floor(options.limit ?? 100)));
    const parsedSince = options.sinceIso ? Date.parse(options.sinceIso) : Number.NaN;
    const sinceMs = Number.isFinite(parsedSince) ? parsedSince : this.now() - 90 * 86_400_000;
    const since = new Date(sinceMs).toISOString().slice(0, 19).replace("T", " ") + " +00:00";
    const [rows] = await this.batch(store, "monitor", [{
      endpoint: "backlinks",
      rows: rowLimit,
      task: {
        target: cleanTarget,
        limit: rowLimit,
        mode: "one_per_domain",
        rank_scale: "one_hundred",
        backlinks_status_type: "live",
        order_by: ["first_seen,desc"],
        filters: ["first_seen", ">", since],
      },
    }], options.signal);
    const itemsList: ProjectBacklinkItem[] = [];
    for (const row of rows) {
      const urlFrom = typeof row.url_from === "string" ? row.url_from.trim() : "";
      if (!urlFrom) continue;
      const attrs = Array.isArray(row.attributes) ? row.attributes.map((v) => String(v).toLowerCase()) : [];
      itemsList.push({
        urlFrom,
        domainFrom: typeof row.domain_from === "string" ? row.domain_from.trim().toLowerCase().replace(/^www\./, "") : null,
        urlTo: typeof row.url_to === "string" ? row.url_to.trim() : null,
        title: typeof row.page_from_title === "string" ? row.page_from_title.trim() : null,
        anchor: typeof row.anchor === "string" ? row.anchor.trim() : null,
        domainRank: numberOrNull(row.domain_from_rank),
        backlinkSpamScore: numberOrNull(row.backlink_spam_score),
        dofollow: typeof row.dofollow === "boolean" ? row.dofollow : null,
        isLost: row.is_lost === true,
        attributes: attrs,
        firstSeen: typeof row.first_seen === "string" ? row.first_seen : null,
        lastSeen: typeof row.last_seen === "string" ? row.last_seen : null,
        httpStatus: numberOrNull(row.page_from_status_code),
      });
    }
    return itemsList;
  }

  /** 按外链生态交集发现与项目（或其已知竞品）共享外链盘子的中小同行域名，自带 0-100 Rank，免重复预筛。 */
  async backlinkCompetitors(
    store: LinkStore,
    target: string,
    options: { limit?: number; minRank?: number; maxRank?: number; signal?: AbortSignal } = {},
  ): Promise<BacklinkCompetitorItem[]> {
    const cleanTarget = target.trim().toLowerCase().replace(/^www\./, "");
    if (!cleanTarget) return [];
    const limit = Math.max(5, Math.min(100, Math.floor(options.limit ?? 25)));
    const minRank = typeof options.minRank === "number" && Number.isFinite(options.minRank) ? Math.max(0, Math.min(100, Math.floor(options.minRank))) : 5;
    const maxRank = typeof options.maxRank === "number" && Number.isFinite(options.maxRank) ? Math.max(minRank, Math.min(100, Math.floor(options.maxRank))) : 45;
    const filters = [
      ["rank", ">=", minRank],
      "and",
      ["rank", "<=", maxRank],
    ];
    const [rows] = await this.batch(store, "screening", [{
      endpoint: "competitors",
      rows: limit,
      task: {
        target: cleanTarget,
        limit,
        main_domain: true,
        exclude_large_domains: true,
        exclude_internal_backlinks: true,
        rank_scale: "one_hundred",
        order_by: ["intersections,desc"],
        filters,
      },
    }], options.signal);
    const out: BacklinkCompetitorItem[] = [];
    for (const row of rows) {
      const domain = typeof row.target === "string" ? row.target.trim().toLowerCase().replace(/^www\./, "") : "";
      if (!domain || domain === cleanTarget) continue;
      out.push({
        domain,
        authorityScore: numberOrNull(row.rank),
        intersections: numberOrNull(row.intersections) ?? 0,
      });
    }
    return out;
  }

  /** 按项目核心关键词在 Google 自然搜索中发现同赛道竞品域名（适合刚上线、尚未积累外链的新项目）。 */
  async serpCompetitors(
    store: LinkStore,
    keywords: string[],
    options: { limit?: number; database?: string; languageCode?: string; signal?: AbortSignal } = {},
  ): Promise<SerpCompetitorItem[]> {
    const cleanKeywords = [...new Set(keywords.map((k) => k.trim().toLowerCase()).filter((k) => k.length >= 2 && k.length <= 80))].slice(0, 12);
    if (!cleanKeywords.length) return [];
    const limit = Math.max(5, Math.min(100, Math.floor(options.limit ?? 25)));
    const database = (options.database ?? "us").trim().toLowerCase() || "us";
    const languageCode = (options.languageCode ?? "en").trim().toLowerCase() || "en";
    const [rows] = await this.batch(store, "screening", [{
      endpoint: "serp_competitors",
      rows: limit,
      task: {
        keywords: cleanKeywords,
        database,
        language_code: languageCode,
        include_subdomains: false,
        item_types: ["organic"],
        order_by: ["rating,desc"],
        limit,
      },
    }], options.signal);
    const out: SerpCompetitorItem[] = [];
    for (const row of rows) {
      const domain = typeof row.domain === "string" ? row.domain.trim().toLowerCase().replace(/^www\./, "") : "";
      if (!domain) continue;
      out.push({
        domain,
        avgPosition: numberOrNull(row.avg_position),
        keywordsCount: numberOrNull(row.keywords_count) ?? 0,
        etv: numberOrNull(row.etv),
      });
    }
    return out;
  }
}

export const dataForSeo = new DataForSeo();
