import { notBlacklisted } from "./blacklist-sql.js";
import { randomUUID } from "node:crypto";
import type { Database, SqlValue } from "sql.js";
import { getDomain } from "tldts";
import { cloudSync, type CloudPullDelta } from "./cloud-sync.js";
import type { Recipe, RecipeStep } from "./replay.js";
import type { ClickScheme } from "./click-scheme.js";
import { extractMarkdownLinks, markdownToHtml, slugify } from "./markdown.js";
import { TagStore } from "./tag-store.js";
import {
  BLOCK_CODES, BOOST_LINK_STATUSES, DEFAULT_PUBLISH_MIX, JOB_STATUSES, POSTED_JOB_STATUSES, PUBLISH_MIX_BUCKETS,
  type Article, type ArticleChannel, type ArticlePublication, type ArticlePublishMode, type ArticleStats,
  type AttentionBucket, type AttentionSummary,
  type Batch, type BatchReplenishPlan, type BatchReplenishSummary, type BlockCode, type BoostLink, type BoostLinkMention, type BoostLinkSource, type BoostLinkStatus, type BoostLinkSummary,
  type CampaignGoal, type DailyPublishPoint, type DailyPublishStats, type DispatchChannel, type HttpSubmitTemplate, type HttpTemplateKind, type HttpTemplateSlot, type Job, type JobEvent, type JobKind, type JobPatch, type JobStatus, type JobTrackMode, type JobUsage, type LinkTypeDailyBreakdown, type MonitoredBacklink, type Page,
  type Pagination, type PendingTrackSummary, type Playbook, type PrefetchedReplayPayload, type Project, type ProjectDailyBreakdown, type ProjectMonitorHistoryRow, type PublishMixBucket, type PublishMixConfig, type Site, type SiteAttributes, type SiteFilter, type SiteReport, type SiteStatus,
  type SiteTag, type SpamCheckStats,
} from "./types.js";

/** 规范化批次级建设目标（推广内页 URL、优先锚文本、目标说明）；三项均空返回 null。 */
export function normalizeCampaignGoal(raw?: CampaignGoal | null): CampaignGoal | null {
  if (!raw || typeof raw !== "object") return null;
  let targetUrl: string | null = null;
  if (typeof raw.targetUrl === "string" && raw.targetUrl.trim()) {
    const trimmed = raw.targetUrl.trim();
    try {
      const parsed = new URL(trimmed);
      if (!/^https?:$/.test(parsed.protocol)) throw new Error("protocol");
      targetUrl = parsed.href;
    } catch {
      throw new Error("建设目标链接仅支持完整 http(s):// 网址");
    }
  }
  const anchorTexts = Array.isArray(raw.anchorTexts)
    ? [...new Set(raw.anchorTexts.map((v) => String(v ?? "").trim()).filter(Boolean))].slice(0, 12)
    : [];
  const note = typeof raw.note === "string" ? raw.note.trim().slice(0, 1000) : "";
  if (!targetUrl && !anchorTexts.length && !note) return null;
  return {
    ...(targetUrl ? { targetUrl } : {}),
    ...(anchorTexts.length ? { anchorTexts } : {}),
    ...(note ? { note } : {}),
  };
}

/** 将批次级建设目标应用到任务级项目快照（覆写落地页 URL 与优先锚文本，不修改原项目配置）。 */
export function applyCampaignGoalToProject(project: Project, goal?: CampaignGoal | null): Project {
  if (!goal) return project;
  return {
    ...project,
    landingPageUrl: goal.targetUrl || project.landingPageUrl,
    assets: {
      ...(project.assets ?? {}),
      ...(goal.anchorTexts?.length ? { anchorTexts: goal.anchorTexts } : {}),
      campaignGoal: goal,
    },
  };
}

/** DeepSeek-V4.1-Flash 官方标准原价（人民币元 / 百万 tokens）：缓存命中 0.04、未命中 2.00、输出 8.00。可通过环境变量覆盖。 */
const DEFAULT_MODEL_PRICE_CNY = {
  cacheHit: 0.04,
  cacheMiss: 2.0,
  output: 8.0,
} as const;

function readPriceCny(envName: string, fallback: number): number {
  const raw = process.env[envName];
  if (raw == null || raw.trim() === "") return fallback;
  const num = Number(raw);
  return Number.isFinite(num) && num >= 0 ? num : fallback;
}

function computeUsageCostCny(cacheHit: number, cacheMiss: number, output: number): number {
  const hitPrice = readPriceCny("PUBLISH_PRICE_CACHE_HIT", DEFAULT_MODEL_PRICE_CNY.cacheHit);
  const missPrice = readPriceCny("PUBLISH_PRICE_CACHE_MISS", DEFAULT_MODEL_PRICE_CNY.cacheMiss);
  const outPrice = readPriceCny("PUBLISH_PRICE_OUTPUT", DEFAULT_MODEL_PRICE_CNY.output);
  return (cacheHit * hitPrice + cacheMiss * missPrice + output * outPrice) / 1e6;
}

type Row = Record<string, unknown>;
type ClaimOptions = { onlyJobIds?: string[]; excludeJobIds?: string[]; channel?: DispatchChannel };
const now = () => new Date().toISOString();
const json = (value: unknown) => JSON.stringify(value);
function parse<T>(value: unknown, empty: T): T {
  if (typeof value !== "string" || !value) return empty;
  try { return JSON.parse(value) as T; } catch { return empty; }
}
const str = (value: unknown) => (value == null ? null : String(value));
const placeholders = (values: unknown[]) => values.map(() => "?").join(",");
function pageParams(input: Pagination = {}) {
  const page = Math.max(1, Math.floor(Number(input.page) || 1));
  const pageSize = Math.max(1, Math.min(200, Math.floor(Number(input.pageSize) || 25)));
  return { page, pageSize, offset: (page - 1) * pageSize };
}
const like = (value?: string) => `%${(value ?? "").trim().replace(/[\\%_]/g, "\\$&")}%`;

/** 外链类型同义词归一化映射表，防止模型写入近义词导致统计与筛选分裂 */
const LINK_TYPE_ALIASES: Record<string, string> = {
  博客评论: "博客评论外链",
  评论外链: "博客评论外链",
  文章评论: "博客评论外链",
  博客文章: "博客正文外链",
  专栏文章: "博客正文外链",
  客座博客: "博客正文外链",
  论坛帖子: "论坛帖子外链",
  论坛回复: "论坛帖子外链",
  论坛外链: "论坛帖子外链",
  目录提交: "目录站收录",
  目录收录: "目录站收录",
  导航站收录: "目录站收录",
  资料页: "用户资料页",
  个人主页: "用户资料页",
  用户主页: "用户资料页",
  留言板: "留言板外链",
};

/** 归一化外链类型名称（保留“长期发文阵地”等标准类型，归并散落近义词） */
export function normalizeLinkType(raw?: string | null): string | null {
  if (raw == null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  return LINK_TYPE_ALIASES[trimmed] ?? trimmed;
}

export function normalizeHost(value: string) {
  const url = new URL(/^https?:\/\//i.test(value.trim()) ? value.trim() : `https://${value.trim()}`);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || !url.hostname.includes(".")) {
    throw new Error("请输入有效的 HTTP(S) 网址，且不得包含凭据");
  }
  url.hash = "";
  return { host: url.hostname.toLowerCase().replace(/^www\./, "").replace(/\.$/, ""), url: url.href };
}
/** 规范化待引流链接，用于去重与避免与项目主落地页重复 */
export function normalizeBoostUrl(raw: string) {
  const { host, url } = normalizeHost(raw);
  const parsed = new URL(url);
  const path = parsed.pathname.replace(/\/+$/, "") || "/";
  const normalizedUrl = `${host}${path}${parsed.search}`.toLowerCase();
  return { url, normalizedUrl, host };
}
function sameOrSubHost(a?: string | null, b?: string | null) {
  if (!a || !b) return false;
  const x = a.toLowerCase().replace(/^www\./, "");
  const y = b.toLowerCase().replace(/^www\./, "");
  return x === y || x.endsWith(`.${y}`) || y.endsWith(`.${x}`);
}
/** Accounts are shared by subdomains of one registrable domain. */
export function accountDomain(value: string) {
  const host = normalizeHost(value).host;
  return getDomain(host, { allowPrivateDomains: true }) ?? host;
}

/** Jobs the automation cannot resolve on its own: a person has to look at them. */
const ATTENTION_BLOCKED = "j.status = 'blocked' AND COALESCE(json_extract(j.content_json, '$.blockedReviewed'), 0) != 1 AND NOT EXISTS (SELECT 1 FROM lb_sites s_u WHERE s_u.source_host = j.source_host AND s_u.status = 'unsupported')";
export function maxJobAttempts() {
  const count = Number(process.env.PUBLISH_MAX_ATTEMPTS ?? 2);
  return Number.isSafeInteger(count) && count > 0 ? count : 2;
}

const TRACKED_JOB = "(j.kind = 'publish' OR (j.kind = 'article' AND COALESCE(json_extract(j.content_json, '$.publishMode'), 'publish') <> 'draft'))";
const ACTIVE_HUMAN = `j.status = 'needs_human' AND json_extract(j.content_json, '$.human.instruction') IS NOT NULL
  AND (json_extract(j.content_json, '$.human.expiresAt') IS NULL
       OR json_extract(j.content_json, '$.human.expiresAt') > strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`;
const attentionSql = () => `(j.status = 'needs_human' OR ${ATTENTION_BLOCKED} OR (${ATTENTION_BUCKET_SQL.failed}) OR (j.kind = 'publish' AND j.status IN ('submitted','uncertain') AND j.next_check_at IS NULL))`;
const ATTENTION_BUCKET_SQL: Record<Exclude<AttentionBucket, "all">, string> = {
  needs_human: "j.status = 'needs_human'",
  active_human: ACTIVE_HUMAN,
  verification: "j.status = 'needs_human' OR j.block_code = 'captcha_unsolvable'",
  blocked: ATTENTION_BLOCKED,
  uncertain_blocked: "j.kind = 'publish' AND j.status = 'uncertain' AND j.block_code IS NOT NULL AND j.next_check_at IS NULL",
  uncertain_unverified: "j.kind = 'publish' AND j.status = 'uncertain' AND j.block_code IS NULL AND j.next_check_at IS NULL",
  submitted_stale: "j.kind = 'publish' AND j.status = 'submitted' AND j.next_check_at IS NULL",
  get failed() { return `j.status = 'failed' AND j.attempts >= ${maxJobAttempts()}`; },
};
const NOT_BLACKLISTED = notBlacklisted("site.source_host");
const NOT_BLACKLISTED_JOB = notBlacklisted("j.source_host");
/** 判定“待审转正上线”：submitted_at 与 live_at 均存在且间隔不少于 5 分钟（区分提交即刻直出与经过审核/复查转正） */
const PROMOTED_LIVE_MS = 300_000;
// 新事件直接记录是否从待审池转入上线。旧版自动事件含前后状态，旧版人工确认另查上一次状态。
// 事件附加数据可能被截断，只有合法 JSON 才能读取。部分索引避免每次刷新遍历全部日志。
const VERIFIED_EVENT_CANDIDATE = `(CASE
  WHEN data_json IS NULL THEN message GLOB '状态：submitted → live*'
    OR message GLOB '状态：uncertain → live*' OR message = '人工确认链接已上线'
  WHEN json_valid(data_json) THEN json_extract(data_json, '$.pendingToLive') = 1
END)`;
const liveEventData = (previous: JobStatus) => json({ pendingToLive: previous === "submitted" || previous === "uncertain" });
const PROMOTED_LIVE_SQL = `j.status = 'live' AND j.submitted_at IS NOT NULL AND j.live_at IS NOT NULL AND ROUND((julianday(j.live_at) - julianday(j.submitted_at)) * 86400000) >= ${PROMOTED_LIVE_MS}`;
/** 自动选站会默认跳过的“预判明坑”未探索站（与 collectStratifiedPools / getStats / siteWhere / autoSkip 字段严格同源）。 */
const AUTO_SKIP_UNEXPLORED_PREDICATE = `(
  site.status = 'unexplored' AND (
    COALESCE(json_extract(site.attributes_json, '$.paid'), 0) = 1
    OR COALESCE(json_extract(site.attributes_json, '$.reciprocal'), 0) = 1
    OR COALESCE(site.link_type, '') IN (
      '无提交入口','付费收录','联系表单','人工提交外链','无法判断',
      '目录站收录（需付费）','目录站收录（需反链交换）','目录站收录（需付费或需反链交换）',
      '目录站收录（需域名所有权验证）','目录站收录（需 GitHub PR 人工提交）',
      '客座博客/投稿（仅邮件投递，无自助入口）','客座博客/投稿（仅邮件投递，需强制互惠反链）'
    )
  )
)`;

/**
 * 垃圾/低质风险站硬门槛（用于自动挑站防雷，保护主站权重；不影响用户手动指定发送）：
 * 1) 已被现场安检标为垃圾站/外链农场或禁止收录页；
 * 2) DataForSEO 垃圾分 >= 60；
 * 3) 带「疑似僵尸/被惩罚」「高权低流量」「高垃圾分」「垃圾外链页」风控标记；
 * 4) 已确认低权（Rank < 10）且月自然流量为 0（未查过指标的 NULL 站不误杀）。
 */
export const HIGH_SPAM_SCORE_THRESHOLD = 60;
const AUTO_SKIP_RISKY_SITE_PREDICATE = `(
  COALESCE(site.block_code, '') IN ('spam_site', 'noindex_page')
  OR (
    json_extract(site.attributes_json, '$.spamScore') IS NOT NULL
    AND CAST(json_extract(site.attributes_json, '$.spamScore') AS INTEGER) >= ${HIGH_SPAM_SCORE_THRESHOLD}
  )
  OR COALESCE(json_extract(site.attributes_json, '$.metricsFlags'), '') LIKE '%possible_zombie_or_penalized%'
  OR COALESCE(json_extract(site.attributes_json, '$.metricsFlags'), '') LIKE '%high_as_low_organic_traffic%'
  OR COALESCE(json_extract(site.attributes_json, '$.metricsFlags'), '') LIKE '%high_spam_score%'
  OR COALESCE(json_extract(site.attributes_json, '$.metricsFlags'), '') LIKE '%spam_farm_page%'
  OR (
    json_extract(site.attributes_json, '$.authorityScore') IS NOT NULL
    AND CAST(json_extract(site.attributes_json, '$.authorityScore') AS INTEGER) < 10
    AND json_extract(site.attributes_json, '$.organicTraffic') IS NOT NULL
    AND CAST(json_extract(site.attributes_json, '$.organicTraffic') AS INTEGER) = 0
  )
)`;

const AUTO_RISK_FLAG_SET = new Set([
  "possible_zombie_or_penalized",
  "high_as_low_organic_traffic",
  "high_spam_score",
]);

/** 按权重、自然流量、反链数与垃圾分自动推导站点质量风控标记，保留非自动类标记（如缺失项与现场垃圾页标记）。 */
export function computeAutoQualityFlags(attrs: SiteAttributes, extraFlags: string[] = []): string[] {
  const preserved = new Set<string>(
    [...(attrs.metricsFlags ?? []), ...extraFlags].filter((f) => f && !AUTO_RISK_FLAG_SET.has(f)),
  );
  const as = typeof attrs.authorityScore === "number" && Number.isFinite(attrs.authorityScore) ? attrs.authorityScore : null;
  const traffic = typeof attrs.organicTraffic === "number" && Number.isFinite(attrs.organicTraffic) ? attrs.organicTraffic : null;
  const bl = typeof attrs.backlinksCount === "number" && Number.isFinite(attrs.backlinksCount) ? attrs.backlinksCount : null;
  const spam = typeof attrs.spamScore === "number" && Number.isFinite(attrs.spamScore) ? attrs.spamScore : null;

  if (traffic === 0 && as !== null && (as <= 5 || (as >= 10 && (bl === null || bl >= 20)))) {
    preserved.add("possible_zombie_or_penalized");
  }
  if (as !== null && as >= 20 && traffic !== null && traffic < 50) {
    preserved.add("high_as_low_organic_traffic");
  }
  if (spam !== null && spam >= HIGH_SPAM_SCORE_THRESHOLD) {
    preserved.add("high_spam_score");
  }
  return [...preserved];
}

/**
 * 智能默认排序：把“最容易全自动成功”的站点排在前面。
 * 优先级：workable（有可回放流程 > 免登录无人工验证码 > 其他）
 *      > unexplored（明确可自助发链类型：评论/论坛/目录/资料页 > 其他已分类 > 未知/人工提交）
 *      > blocked > unsupported。
 */
const SMART_SITE_ORDER = `CASE site.status WHEN 'workable' THEN 0 WHEN 'unexplored' THEN 1 WHEN 'blocked' THEN 2 ELSE 3 END,
  CASE WHEN EXISTS (SELECT 1 FROM lb_recipes r WHERE r.source_host = site.source_host AND r.status = 'active') THEN 0 ELSE 1 END,
  CASE WHEN site.status = 'workable' AND COALESCE(json_extract(site.attributes_json, '$.captcha'), '') != 'manual' AND COALESCE(json_extract(site.attributes_json, '$.auth'), '') = 'none' THEN 0
       WHEN site.status = 'workable' AND COALESCE(json_extract(site.attributes_json, '$.captcha'), '') != 'manual' THEN 1
       WHEN site.status = 'unexplored' AND site.link_type IN ('博客评论外链','论坛帖子外链','目录站收录','用户资料页','博客文章') THEN 0
       WHEN site.status = 'unexplored' AND site.link_type IS NOT NULL AND site.link_type NOT IN ('无法判断','人工提交外链','联系表单','无提交入口') THEN 1
       ELSE 2 END,
  site.updated_at DESC, site.source_host`;

/** Whitelisted ORDER BY for the site list; unknown values fall back to the smart automation-friendly order. */
function siteOrder(filter: SiteFilter) {
  const direction = filter.order === "asc" ? "ASC" : "DESC";
  if (filter.sort === "authorityScore") {
    return `CASE WHEN json_extract(site.attributes_json, '$.authorityScore') IS NULL THEN 1 ELSE 0 END, CAST(json_extract(site.attributes_json, '$.authorityScore') AS INTEGER) ${direction}, site.source_host`;
  }
  if (filter.sort === "organicTraffic") {
    return `CASE WHEN json_extract(site.attributes_json, '$.organicTraffic') IS NULL THEN 1 ELSE 0 END, CAST(json_extract(site.attributes_json, '$.organicTraffic') AS INTEGER) ${direction}, site.source_host`;
  }
  const columns: Record<string, string> = {
    host: "site.source_host", status: "CASE site.status WHEN 'workable' THEN 0 WHEN 'unexplored' THEN 1 WHEN 'blocked' THEN 2 ELSE 3 END",
    linkType: "COALESCE(site.link_type, '')", exploredAt: "COALESCE(site.explored_at, '')", createdAt: "site.created_at", updatedAt: "site.updated_at",
    liveCount: "live_count", lastJobAt: "COALESCE(last_job_at, '')",
  };
  const column = columns[filter.sort ?? ""];
  if (!column) return SMART_SITE_ORDER;
  return `${column} ${filter.sort === "host" || filter.sort === "status" || filter.sort === "linkType" ? (filter.order === "desc" ? "DESC" : "ASC") : direction}, site.source_host`;
}

/** 默认夜间发布时段：北京时间 22:00 到次日 09:00（刚好对应欧美白天活跃时段，且白天不打扰本机使用） */
const DEFAULT_AUTO_START_HOUR = 22;
const DEFAULT_AUTO_END_HOUR = 9;

type PublishWindowInfo = {
  startHour: number;
  endHour: number;
  inWindow: boolean;
  windowStartMs: number;
  windowEndMs: number;
  nextWindowStartMs: number;
  windowKey: string;
};

/**
 * 计算本地时区下的定时发布窗口（支持跨午夜，如 22:00 → 次日 09:00；startHour === endHour 表示全天 24 小时）。
 * 跨午夜窗口以开始时间（如昨晚 22:00）作为同一轮配额起点，防止 00:00 跨天后单夜翻倍发超。
 */
export function computePublishWindow(nowMs: number, tzOffsetMinutes: number, startHour: number, endHour: number): PublishWindowInfo {
  const s = ((Math.floor(startHour) % 24) + 24) % 24;
  const e = ((Math.floor(endHour) % 24) + 24) % 24;
  const shiftMs = -tzOffsetMinutes * 60_000;
  const localMs = nowMs + shiftMs;
  const localDayStartMs = Math.floor(localMs / 86_400_000) * 86_400_000;
  const localHour = Math.floor((localMs - localDayStartMs) / 3_600_000);
  const dayStr = (shiftedMs: number) => new Date(shiftedMs).toISOString().slice(0, 10);

  if (s === e) {
    const windowStartMs = localDayStartMs - shiftMs;
    const windowEndMs = localDayStartMs + 86_400_000 - shiftMs;
    return { startHour: s, endHour: e, inWindow: true, windowStartMs, windowEndMs, nextWindowStartMs: windowStartMs, windowKey: `${dayStr(localDayStartMs)}:all` };
  }
  if (s < e) {
    const windowStartMs = localDayStartMs + s * 3_600_000 - shiftMs;
    const windowEndMs = localDayStartMs + e * 3_600_000 - shiftMs;
    const inWindow = localHour >= s && localHour < e;
    const nextWindowStartMs = localHour < s ? windowStartMs : localDayStartMs + 86_400_000 + s * 3_600_000 - shiftMs;
    return { startHour: s, endHour: e, inWindow, windowStartMs, windowEndMs, nextWindowStartMs, windowKey: `${dayStr(localDayStartMs)}:${s}-${e}` };
  }
  // 跨午夜窗口（如 22:00 → 09:00）
  if (localHour >= s) {
    const windowStartMs = localDayStartMs + s * 3_600_000 - shiftMs;
    const windowEndMs = localDayStartMs + 86_400_000 + e * 3_600_000 - shiftMs;
    return { startHour: s, endHour: e, inWindow: true, windowStartMs, windowEndMs, nextWindowStartMs: windowStartMs, windowKey: `${dayStr(localDayStartMs)}:${s}-${e}` };
  }
  if (localHour < e) {
    const prevDayStartMs = localDayStartMs - 86_400_000;
    const windowStartMs = prevDayStartMs + s * 3_600_000 - shiftMs;
    const windowEndMs = localDayStartMs + e * 3_600_000 - shiftMs;
    return { startHour: s, endHour: e, inWindow: true, windowStartMs, windowEndMs, nextWindowStartMs: windowStartMs, windowKey: `${dayStr(prevDayStartMs)}:${s}-${e}` };
  }
  // 白天非发布时段（如 09:00..21:59）：展示上一夜成果，下次启动指向今晚 startHour:00
  const prevDayStartMs = localDayStartMs - 86_400_000;
  const windowStartMs = prevDayStartMs + s * 3_600_000 - shiftMs;
  const windowEndMs = localDayStartMs + e * 3_600_000 - shiftMs;
  const nextWindowStartMs = localDayStartMs + s * 3_600_000 - shiftMs;
  return { startHour: s, endHour: e, inWindow: false, windowStartMs, windowEndMs, nextWindowStartMs, windowKey: `${dayStr(localDayStartMs)}:${s}-${e}` };
}

type AutoScheduleState = { at: string; windowKey: string; afterJobId: string | null; reason: "pacing" | "retry" | "start" };

/** 定时任务单轮发布计划：窗口启动（或用户修改项目配比）时一次性计算并持久化，本轮滴灌期间直接按池顺延取站，不再每条重读重算。 */
type AutoRoundPlan = {
  windowKey: string;
  configHash: string;
  limit: number;
  mix: PublishMixConfig;
  quotas: Record<PublishMixBucket, number>;
  pools: Record<PublishMixBucket, string[]>;
  createdAt: string;
};

const COMMENT_LINK_TYPES = new Set(["博客评论外链", "留言板外链"]);
const DIRECTORY_LINK_TYPES = new Set(["目录站收录", "工具站产品介绍", "资源页推荐", "公开提交表单", "网站目录"]);
const COMMUNITY_LINK_TYPES = new Set(["论坛帖子外链", "博客正文外链", "博客文章", "新闻条目外链"]);
const NON_COMMENT_BUCKETS: PublishMixBucket[] = ["directory", "community", "other"];

/** 将站点的 link_type 映射到 4 个发布策略桶，博客评论/留言板单独归为最低优先级的 comment 桶。 */
export function classifyPublishBucket(linkType?: string | null): PublishMixBucket {
  const normalized = normalizeLinkType(linkType);
  if (!normalized) return "other";
  if (COMMENT_LINK_TYPES.has(normalized)) return "comment";
  if (DIRECTORY_LINK_TYPES.has(normalized)) return "directory";
  if (COMMUNITY_LINK_TYPES.has(normalized)) return "community";
  return "other";
}

/** 归一化项目级外链配比配置（保持总和为 100；显式为 0 的桶严格保持为 0，绝不向上取整偷塞评论）。 */
export function normalizePublishMix(raw: unknown): PublishMixConfig {
  if (!raw || typeof raw !== "object") return { ...DEFAULT_PUBLISH_MIX };
  const obj = raw as Record<string, unknown>;
  const values: Record<PublishMixBucket, number> = { directory: 0, community: 0, other: 0, comment: 0 };
  let sum = 0;
  for (const key of PUBLISH_MIX_BUCKETS) {
    const n = Number(obj[key]);
    const clean = Number.isFinite(n) && n > 0 ? Math.min(1000, n) : 0;
    values[key] = clean;
    sum += clean;
  }
  if (sum <= 0) return { ...DEFAULT_PUBLISH_MIX };

  // 最大余数法按比例归一化至整数 100，仅在原本 >0 的桶上分配余数
  const exact: Record<PublishMixBucket, number> = { directory: 0, community: 0, other: 0, comment: 0 };
  const out: PublishMixConfig = { directory: 0, community: 0, other: 0, comment: 0 };
  let floored = 0;
  for (const key of PUBLISH_MIX_BUCKETS) {
    exact[key] = (values[key] / sum) * 100;
    out[key] = Math.floor(exact[key]);
    floored += out[key];
  }
  const remainders = PUBLISH_MIX_BUCKETS
    .filter((k) => values[k] > 0)
    .sort((a, b) => (exact[b] - out[b]) - (exact[a] - out[a]));
  let rem = 100 - floored;
  for (let i = 0; i < rem && remainders.length > 0; i++) {
    out[remainders[i % remainders.length]] += 1;
  }
  return out;
}

/**
 * 按项目配比将本批/本轮限额拆分为各桶目标条数：
 * - comment 桶采用向下取整（comment=0 时恒为 0；comment=100 时占满），避免小批次超额塞入博客评论；
 * - 其余额度按 directory/community/other 权重比例用最大余数法分配。
 */
export function allocateMixQuotas(limit: number, rawMix: PublishMixConfig): Record<PublishMixBucket, number> {
  const total = Math.max(0, Math.floor(limit));
  const quotas: Record<PublishMixBucket, number> = { directory: 0, community: 0, other: 0, comment: 0 };
  if (total <= 0) return quotas;
  const mix = normalizePublishMix(rawMix);

  const commentQuota = mix.comment <= 0
    ? 0
    : mix.comment >= 100
      ? total
      : Math.floor((total * mix.comment) / 100);
  quotas.comment = commentQuota;

  const nonCommentTotal = total - commentQuota;
  if (nonCommentTotal <= 0) return quotas;

  const nonCommentSum = NON_COMMENT_BUCKETS.reduce((acc, k) => acc + mix[k], 0);
  if (nonCommentSum <= 0) {
    quotas.directory = nonCommentTotal;
    return quotas;
  }
  const exact: Record<string, number> = {};
  let floored = 0;
  for (const k of NON_COMMENT_BUCKETS) {
    exact[k] = (mix[k] / nonCommentSum) * nonCommentTotal;
    quotas[k] = Math.floor(exact[k]);
    floored += quotas[k];
  }
  const remainders = NON_COMMENT_BUCKETS
    .filter((k) => mix[k] > 0)
    .sort((a, b) => (exact[b] - quotas[b]) - (exact[a] - quotas[a]));
  let rem = nonCommentTotal - floored;
  for (let i = 0; i < rem && remainders.length > 0; i++) {
    quotas[remainders[i % remainders.length]] += 1;
  }
  return quotas;
}

function publishMixHash(limit: number, mix: PublishMixConfig): string {
  return `${limit}|${mix.directory},${mix.community},${mix.other},${mix.comment}`;
}

/** Fisher-Yates 原地洗牌：用于同优先级站点池内随机抽样，避免多项目总是扎堆命中同一批前排站点。 */
function shuffleInPlace<T>(items: T[], rand: () => number = Math.random): T[] {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [items[i], items[j]] = [items[j], items[i]];
  }
  return items;
}

export class LinkStore {
  /** Tag dictionary and site tags (shares this database). */
  readonly tags: TagStore;
  private onBatchReplenished: ((jobIds: string[], runWhilePaused: boolean) => void) | null = null;

  setOnBatchReplenished(handler: ((jobIds: string[], runWhilePaused: boolean) => void) | null) {
    this.onBatchReplenished = handler;
  }

  constructor(private readonly db: Database, private readonly persist: () => void, private readonly persistNow: () => void = persist) {
    this.db.run(`
      CREATE TABLE IF NOT EXISTS lb_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS lb_sites (
        source_host TEXT PRIMARY KEY, entry_url TEXT NOT NULL, title TEXT, link_type TEXT,
        status TEXT NOT NULL DEFAULT 'unexplored' CHECK(status IN ('unexplored','workable','blocked','unsupported')),
        block_code TEXT, block_reason TEXT, attributes_json TEXT NOT NULL DEFAULT '{}',
        explored_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS lb_sites_status ON lb_sites(status, link_type);
      CREATE TABLE IF NOT EXISTS lb_playbooks (
        id INTEGER PRIMARY KEY AUTOINCREMENT, source_host TEXT NOT NULL, version INTEGER NOT NULL,
        ai_notes TEXT NOT NULL DEFAULT '', human_guidance TEXT NOT NULL DEFAULT '',
        author TEXT NOT NULL CHECK(author IN ('ai','human','migration')), change_note TEXT, created_at TEXT NOT NULL,
        UNIQUE(source_host, version)
      );
      CREATE TABLE IF NOT EXISTS lb_batches (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('explore','publish','article')),
        status TEXT NOT NULL CHECK(status IN ('running','paused','stopped','completed')),
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS lb_jobs (
        id TEXT PRIMARY KEY, batch_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('explore','publish','article')),
        project_id TEXT, source_host TEXT NOT NULL, entry_url TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN (${JOB_STATUSES.map((s) => `'${s}'`).join(",")})),
        stage TEXT NOT NULL DEFAULT '', block_code TEXT, reason TEXT, attempts INTEGER NOT NULL DEFAULT 0,
        result_url TEXT, submission_intent_at TEXT, submitted_at TEXT, live_at TEXT, next_check_at TEXT,
        project_snapshot_json TEXT, content_json TEXT, screenshot INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS lb_jobs_publish_pair ON lb_jobs(project_id, source_host) WHERE kind = 'publish';
      CREATE INDEX IF NOT EXISTS lb_jobs_status ON lb_jobs(status, batch_id);
      CREATE INDEX IF NOT EXISTS lb_jobs_host ON lb_jobs(source_host, status);
      CREATE TABLE IF NOT EXISTS lb_articles (
        id TEXT PRIMARY KEY, external_id TEXT, project_id TEXT, title TEXT NOT NULL, slug TEXT NOT NULL,
        summary TEXT, body_markdown TEXT NOT NULL, body_html TEXT NOT NULL, tags_json TEXT NOT NULL DEFAULT '[]',
        cover_image_url TEXT, canonical_url TEXT, target_url TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS lb_articles_external ON lb_articles(external_id) WHERE external_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS lb_articles_created ON lb_articles(created_at DESC);
      CREATE TABLE IF NOT EXISTS lb_article_publications (
        id TEXT PRIMARY KEY, article_id TEXT NOT NULL, source_host TEXT NOT NULL, job_id TEXT,
        publish_mode TEXT NOT NULL DEFAULT 'publish' CHECK(publish_mode IN ('publish','draft')),
        status TEXT NOT NULL CHECK(status IN (${JOB_STATUSES.map((s) => `'${s}'`).join(",")})),
        stage TEXT NOT NULL DEFAULT '', reason TEXT, published_url TEXT, link_rel TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        UNIQUE(article_id, source_host)
      );
      CREATE INDEX IF NOT EXISTS lb_article_pubs_job ON lb_article_publications(job_id);
      CREATE INDEX IF NOT EXISTS lb_article_pubs_host ON lb_article_publications(source_host, status);
      CREATE TABLE IF NOT EXISTS lb_job_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL, level TEXT NOT NULL, message TEXT NOT NULL,
        data_json TEXT, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS lb_job_events_job ON lb_job_events(job_id, id);
      CREATE INDEX IF NOT EXISTS lb_job_events_verified ON lb_job_events(created_at, job_id) WHERE ${VERIFIED_EVENT_CANDIDATE};
      CREATE TABLE IF NOT EXISTS lb_recipes (
        id INTEGER PRIMARY KEY AUTOINCREMENT, source_host TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('active','disabled','stale')),
        start_url TEXT NOT NULL, steps_json TEXT NOT NULL, source_job_id TEXT, success_count INTEGER NOT NULL DEFAULT 0,
        failure_count INTEGER NOT NULL DEFAULT 0, consecutive_failures INTEGER NOT NULL DEFAULT 0, last_used_at TEXT,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS lb_recipes_host ON lb_recipes(source_host, status);
      CREATE TABLE IF NOT EXISTS lb_model_usage (
        id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT, project_id TEXT, cache_hit INTEGER NOT NULL, cache_miss INTEGER NOT NULL,
        output INTEGER NOT NULL, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS lb_model_usage_time ON lb_model_usage(created_at);
      CREATE INDEX IF NOT EXISTS lb_model_usage_job ON lb_model_usage(job_id);
      CREATE TABLE IF NOT EXISTS lb_click_schemes (
        id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
        site_host TEXT, project_id TEXT, match_kind TEXT, match_reason TEXT,
        anchor_png TEXT NOT NULL, anchor_scale REAL NOT NULL DEFAULT 1, secondary_png TEXT,
        roi_json TEXT, min_score REAL NOT NULL DEFAULT 0.72, offset_x REAL NOT NULL DEFAULT 0, offset_y REAL NOT NULL DEFAULT 0,
        action TEXT NOT NULL DEFAULT 'click', enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, last_used_at TEXT,
        success_count INTEGER NOT NULL DEFAULT 0, fail_count INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS lb_click_schemes_host ON lb_click_schemes(site_host, enabled);
      CREATE TABLE IF NOT EXISTS lb_accounts (
        domain TEXT PRIMARY KEY, email TEXT NOT NULL, password_cipher TEXT,
        method TEXT NOT NULL CHECK(method IN ('google','email_password')),
        status TEXT NOT NULL CHECK(status IN ('pending','verified','rejected')), note TEXT, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS lb_mine_seeds (
        domain TEXT PRIMARY KEY, url TEXT NOT NULL, source TEXT NOT NULL,
        source_article_url TEXT, anchor_text TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        backlinks_found INTEGER NOT NULL DEFAULT 0,
        last_mined_at TEXT, created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS lb_mine_seeds_status ON lb_mine_seeds(status, last_mined_at);
      CREATE TABLE IF NOT EXISTS lb_mine_referrers (
        referrer_host TEXT NOT NULL, seed_domain TEXT NOT NULL,
        source_url TEXT NOT NULL, source_title TEXT, target_url TEXT, anchor_text TEXT,
        authority_score INTEGER, link_rel TEXT, lang TEXT, first_seen_at TEXT NOT NULL,
        PRIMARY KEY (referrer_host, seed_domain)
      );
      CREATE INDEX IF NOT EXISTS lb_mine_referrers_host ON lb_mine_referrers(referrer_host);
      CREATE TABLE IF NOT EXISTS lb_boost_links (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        url TEXT NOT NULL,
        normalized_url TEXT NOT NULL,
        host TEXT NOT NULL,
        title TEXT,
        note TEXT,
        source TEXT NOT NULL CHECK(source IN ('manual','auto')),
        source_host TEXT,
        source_job_id TEXT,
        mention_count INTEGER NOT NULL DEFAULT 0,
        target_mentions INTEGER NOT NULL DEFAULT 3,
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','done','paused')),
        mentioned_in_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, normalized_url)
      );
      CREATE INDEX IF NOT EXISTS lb_boost_links_project_status
        ON lb_boost_links(project_id, status, mention_count, created_at);
      CREATE TABLE IF NOT EXISTS lb_http_templates (
        source_host TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK(kind IN ('wp_comment','html_form','captured_api')),
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','disabled')),
        page_url TEXT NOT NULL,
        endpoint_url TEXT NOT NULL,
        method TEXT NOT NULL DEFAULT 'POST',
        payload_format TEXT NOT NULL DEFAULT 'form',
        field_map_json TEXT NOT NULL,
        static_fields_json TEXT NOT NULL DEFAULT '{}',
        hidden_field_names_json TEXT NOT NULL DEFAULT '[]',
        success_hints_json TEXT NOT NULL DEFAULT '[]',
        content_format TEXT NOT NULL DEFAULT 'plain',
        success_count INTEGER NOT NULL DEFAULT 0,
        failure_count INTEGER NOT NULL DEFAULT 0,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        last_used_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS lb_http_templates_status ON lb_http_templates(status, source_host);
      CREATE TABLE IF NOT EXISTS lb_project_backlinks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        source_host TEXT NOT NULL,
        url_from TEXT NOT NULL,
        url_to TEXT,
        title TEXT,
        anchor TEXT,
        domain_rank INTEGER,
        backlink_spam_score INTEGER,
        link_rel TEXT,
        is_lost INTEGER NOT NULL DEFAULT 0,
        http_status INTEGER,
        first_seen TEXT,
        last_seen TEXT,
        matched_job_id TEXT,
        captured_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(project_id, url_from)
      );
      CREATE INDEX IF NOT EXISTS idx_lb_proj_bl_project_seen
        ON lb_project_backlinks(project_id, first_seen DESC, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_lb_proj_bl_host
        ON lb_project_backlinks(source_host);
      CREATE TABLE IF NOT EXISTS lb_project_monitor_history (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        target_host TEXT NOT NULL,
        new_referring_domains INTEGER,
        lost_referring_domains INTEGER,
        fetched_links INTEGER NOT NULL DEFAULT 0,
        promoted_count INTEGER NOT NULL DEFAULT 0,
        outcome TEXT NOT NULL,
        checked_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_lb_proj_mon_hist
        ON lb_project_monitor_history(project_id, checked_at DESC);
    `);
    this.tags = new TagStore(this.db, this.persist);
  }

  /** Runs after the backlink tables exist. */
  init() {
    cloudSync.bind(this);
    if (!this.all("PRAGMA table_info(lb_jobs)").some((column) => column.name === "link_rel")) this.db.run("ALTER TABLE lb_jobs ADD COLUMN link_rel TEXT");
    const schemeCols = new Set(this.all("PRAGMA table_info(lb_click_schemes)").map((column) => String(column.name)));
    if (schemeCols.size && !schemeCols.has("success_png")) this.db.run("ALTER TABLE lb_click_schemes ADD COLUMN success_png TEXT");
    if (schemeCols.size && !schemeCols.has("anchor_disappear")) this.db.run("ALTER TABLE lb_click_schemes ADD COLUMN anchor_disappear INTEGER NOT NULL DEFAULT 0");
    if (schemeCols.size && !schemeCols.has("target_disappear")) this.db.run("ALTER TABLE lb_click_schemes ADD COLUMN target_disappear INTEGER NOT NULL DEFAULT 0");
    const mineSeedCols = new Set(this.all("PRAGMA table_info(lb_mine_seeds)").map((column) => String(column.name)));
    if (mineSeedCols.size && !mineSeedCols.has("authority_score")) {
      this.db.run("ALTER TABLE lb_mine_seeds ADD COLUMN authority_score INTEGER");
    }
    this.migrateArticleKind();
    this.purgeMigratedData();
    this.syncSitesFromBacklinks();
    this.normalizeStoredLinkTypes();
    this.tags.init();
  }

  /** 将库中已有的散落近义外链类型（如“博客评论”→“博客评论外链”）幂等归并，保持统计口径干净 */
  private normalizeStoredLinkTypes() {
    const entries = Object.entries(LINK_TYPE_ALIASES);
    let changed = false;
    for (const [alias, canonical] of entries) {
      const hit = this.one("SELECT 1 FROM lb_sites WHERE link_type = ? LIMIT 1", [alias]);
      if (hit) {
        this.db.run("UPDATE lb_sites SET link_type = ? WHERE link_type = ?", [canonical, alias]);
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  /** 将旧库 lb_batches / lb_jobs 的 kind 约束无损升级为支持 'article'（幂等，仅首次执行） */
  private migrateArticleKind() {
    const batchSql = String(this.one("SELECT sql FROM sqlite_master WHERE type='table' AND name='lb_batches'")?.sql ?? "");
    const jobSql = String(this.one("SELECT sql FROM sqlite_master WHERE type='table' AND name='lb_jobs'")?.sql ?? "");
    if (batchSql.includes("'article'") && jobSql.includes("'article'")) return;
    this.tx(() => {
      if (batchSql && !batchSql.includes("'article'")) {
        this.db.run(`
          CREATE TABLE lb_batches_v2 (
            id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('explore','publish','article')),
            status TEXT NOT NULL CHECK(status IN ('running','paused','stopped','completed')),
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL
          );
          INSERT INTO lb_batches_v2 (id, name, kind, status, created_at, updated_at)
          SELECT id, name, kind, status, created_at, updated_at FROM lb_batches;
          DROP TABLE lb_batches;
          ALTER TABLE lb_batches_v2 RENAME TO lb_batches;
        `);
      }
      if (jobSql && !jobSql.includes("'article'")) {
        this.db.run(`
          CREATE TABLE lb_jobs_v2 (
            id TEXT PRIMARY KEY, batch_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('explore','publish','article')),
            project_id TEXT, source_host TEXT NOT NULL, entry_url TEXT NOT NULL,
            status TEXT NOT NULL CHECK(status IN (${JOB_STATUSES.map((s) => `'${s}'`).join(",")})),
            stage TEXT NOT NULL DEFAULT '', block_code TEXT, reason TEXT, attempts INTEGER NOT NULL DEFAULT 0,
            result_url TEXT, submission_intent_at TEXT, submitted_at TEXT, live_at TEXT, next_check_at TEXT,
            project_snapshot_json TEXT, content_json TEXT, screenshot INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL, link_rel TEXT
          );
          INSERT INTO lb_jobs_v2 (id, batch_id, kind, project_id, source_host, entry_url, status, stage, block_code, reason, attempts, result_url, submission_intent_at, submitted_at, live_at, next_check_at, project_snapshot_json, content_json, screenshot, created_at, updated_at, link_rel)
          SELECT id, batch_id, kind, project_id, source_host, entry_url, status, stage, block_code, reason, attempts, result_url, submission_intent_at, submitted_at, live_at, next_check_at, project_snapshot_json, content_json, screenshot, created_at, updated_at, link_rel FROM lb_jobs;
          DROP TABLE lb_jobs;
          ALTER TABLE lb_jobs_v2 RENAME TO lb_jobs;
          CREATE UNIQUE INDEX IF NOT EXISTS lb_jobs_publish_pair ON lb_jobs(project_id, source_host) WHERE kind = 'publish';
          CREATE INDEX IF NOT EXISTS lb_jobs_status ON lb_jobs(status, batch_id);
          CREATE INDEX IF NOT EXISTS lb_jobs_host ON lb_jobs(source_host, status);
        `);
      }
    });
  }

  /** Earlier builds imported old publication records; they are not used any more. Runs once. */
  private purgeMigratedData() {
    if (this.one("SELECT 1 FROM lb_meta WHERE key='migrated_data_purged'")) return;
    this.tx(() => {
      const batches = this.all("SELECT id FROM lb_batches WHERE name = '旧发布记录（迁移）'").map((row) => String(row.id));
      for (const id of batches) {
        this.db.run("DELETE FROM lb_job_events WHERE job_id IN (SELECT id FROM lb_jobs WHERE batch_id = ?)", [id]);
        this.db.run("DELETE FROM lb_jobs WHERE batch_id = ?", [id]);
        this.db.run("DELETE FROM lb_batches WHERE id = ?", [id]);
      }
      this.db.run("DELETE FROM lb_playbooks WHERE author = 'migration'");
      this.db.run("UPDATE lb_sites SET status = 'unexplored', block_code = NULL, block_reason = NULL WHERE status = 'workable' AND explored_at IS NULL");
      this.db.run("UPDATE lb_sites SET link_type = NULL WHERE link_type LIKE 'page:%'");
      this.db.run("INSERT INTO lb_meta (key,value) VALUES ('migrated_data_purged', ?)", [now()]);
    });
  }

  // ---------- sql helpers ----------
  private all(sql: string, params: SqlValue[] = []): Row[] {
    const statement = this.db.prepare(sql);
    try {
      statement.bind(params);
      const rows: Row[] = [];
      while (statement.step()) rows.push(statement.getAsObject());
      return rows;
    } finally { statement.free(); }
  }
  private one(sql: string, params: SqlValue[] = []) { return this.all(sql, params)[0]; }
  private count(sql: string, params: SqlValue[] = []) { return Number(this.one(sql, params)?.count ?? 0); }
  private tx<T>(run: () => T): T {
    this.db.run("BEGIN IMMEDIATE");
    let result: T;
    try { result = run(); this.db.run("COMMIT"); } catch (error) { this.db.run("ROLLBACK"); throw error; }
    this.persist();
    return result;
  }

  /** Every backlink source host becomes a site; pre-analysis only seeds hints, exploration decides the real status. */
  syncSitesFromBacklinks() {
    return this.syncSitesFromBacklinksWithHosts().added;
  }
  /** 同步反链库来源域名至外链库并返回新增域名列表（便于同步后自动触发零 Token 入库预筛）。 */
  syncSitesFromBacklinksWithHosts(): { added: number; hosts: string[] } {
    const ts = now();
    const newlyAdded = this.all(`
      SELECT r.source_host FROM backlink_records r
      WHERE NOT EXISTS (SELECT 1 FROM lb_sites s WHERE s.source_host = r.source_host)
      GROUP BY r.source_host`).map((row) => String(row.source_host));
    if (!newlyAdded.length) return { added: 0, hosts: [] };
    this.db.run(`
      INSERT OR IGNORE INTO lb_sites (source_host, entry_url, title, link_type, status, block_code, block_reason, created_at, updated_at)
      SELECT r.source_host, MIN(r.source_url), MAX(r.source_title), lt.name,
        CASE WHEN a.reusable_placement = 0 THEN 'unsupported' ELSE 'unexplored' END,
        CASE WHEN a.reusable_placement = 0 THEN 'link_not_allowed' END,
        CASE WHEN a.reusable_placement = 0 THEN '预分析判定为不可自助发布的位置，可手动发起探索复核：' || COALESCE(a.summary, '') END,
        ?, ?
      FROM backlink_records r
      LEFT JOIN backlink_domain_analysis a ON a.source_host = r.source_host
      LEFT JOIN backlink_link_type_tags lt ON lt.id = a.link_type_tag_id
      GROUP BY r.source_host`, [ts, ts]);
    this.persist();
    return { added: newlyAdded.length, hosts: newlyAdded };
  }

  // ---------- projects ----------
  private project(row: Row): Project {
    const date = (value: unknown) => (String(value).includes("T") ? String(value) : `${String(value).replace(" ", "T")}Z`);
    return {
      id: String(row.id), name: String(row.name), landingPageUrl: String(row.landing_page_url), projectSummary: str(row.project_summary),
      senderEmail: str(row.sender_email), imageUrl: str(row.image_url), assets: parse(row.project_assets_json, null),
      createdAt: date(row.created_at), updatedAt: date(row.updated_at),
    };
  }
  listProjects(): Project[] { return this.all("SELECT * FROM outreach_tasks ORDER BY created_at DESC").map((row) => this.project(row)); }
  /** 只供本机过滤共享副本。任务级目标和旧项目名可能已与当前项目不同。 */
  siteRedactionInputs(host: string) {
    const projects: Project[] = [];
    const submittedValues: unknown[] = [];
    for (const row of this.all("SELECT project_snapshot_json, content_json FROM lb_jobs WHERE source_host = ? AND project_id IS NOT NULL", [host])) {
      const project = parse<Project | null>(row.project_snapshot_json, null);
      if (project) projects.push(project);
      const content = parse<{ fields?: Record<string, string> } | null>(row.content_json, null);
      if (content?.fields) submittedValues.push(content.fields);
    }
    return { projects, submittedValues };
  }
  getProject(id: string): Project | null { const row = this.one("SELECT * FROM outreach_tasks WHERE id = ?", [id]); return row ? this.project(row) : null; }
  saveProject(id: string | null, input: Partial<Omit<Project, "id" | "createdAt" | "updatedAt">>): Project {
    const ts = now();
    const projectId = id ?? randomUUID();
    this.tx(() => {
      const current = id ? this.getProject(id) : null;
      if (id && !current) throw new Error("项目不存在");
      const next = { ...current, ...input } as Project;
      if (!next.name?.trim() || !next.landingPageUrl) throw new Error("项目名称和落地页必填");
      if (current) {
        this.db.run("UPDATE outreach_tasks SET name=?,landing_page_url=?,project_summary=?,sender_email=?,image_url=?,project_assets_json=?,updated_at=? WHERE id=?",
          [next.name.trim(), next.landingPageUrl, next.projectSummary ?? null, next.senderEmail ?? null, next.imageUrl ?? null, next.assets ? json(next.assets) : null, ts, projectId]);
        // 修改项目配额或发布时段后清空旧滴灌计时点，让新策略立即按新窗口重新计算
        this.db.run("DELETE FROM lb_meta WHERE key = ?", [`auto_next:${projectId}`]);
      } else {
        this.db.run("INSERT INTO outreach_tasks (id,name,landing_page_url,project_summary,sender_email,image_url,project_assets_json,status,created_at,updated_at) VALUES (?,?,?,?,?,?,?,'active',?,?)",
          [projectId, next.name.trim(), next.landingPageUrl, next.projectSummary ?? null, next.senderEmail ?? null, next.imageUrl ?? null, next.assets ? json(next.assets) : null, ts, ts]);
      }
    });
    return this.getProject(projectId)!;
  }
  /** Removes the project together with all of its publish jobs. A running job must be stopped first. */
  deleteProject(id: string) {
    if (!this.getProject(id)) throw new Error("项目不存在");
    if (this.one("SELECT 1 FROM lb_jobs WHERE project_id = ? AND status = 'running'", [id])) throw new Error("该项目有正在执行的任务，请先停止");
    this.tx(() => {
      this.db.run("DELETE FROM lb_job_events WHERE job_id IN (SELECT id FROM lb_jobs WHERE project_id = ?)", [id]);
      this.db.run("DELETE FROM lb_jobs WHERE project_id = ?", [id]);
      this.db.run("DELETE FROM outreach_task_targets WHERE task_id = ?", [id]);
      this.db.run("DELETE FROM outreach_tasks WHERE id = ?", [id]);
      this.db.run("DELETE FROM lb_boost_links WHERE project_id = ?", [id]);
      this.db.run("DELETE FROM lb_meta WHERE key = ?", [`auto_next:${id}`]);
      this.db.run("DELETE FROM lb_batches WHERE NOT EXISTS (SELECT 1 FROM lb_jobs j WHERE j.batch_id = lb_batches.id)");
    });
  }
  /** Sites where the project already has a submitted or live link. */
  postedSites(projectId: string) {
    return this.all(`SELECT id, source_host, status, result_url, entry_url, submitted_at, live_at FROM lb_jobs
      WHERE project_id = ? AND kind = 'publish' AND status IN ('live','submitted','uncertain')
      ORDER BY CASE status WHEN 'live' THEN 0 WHEN 'submitted' THEN 1 ELSE 2 END, COALESCE(live_at, submitted_at) DESC`, [projectId])
      .map((row) => ({ jobId: String(row.id), sourceHost: String(row.source_host), status: row.status as JobStatus, resultUrl: str(row.result_url) ?? String(row.entry_url), at: str(row.live_at) ?? str(row.submitted_at) }));
  }
  /** Everything the project page shows at a glance. */
  /**
   * 单个项目的全维度外链结构画像：
   * 返回实际已发外链按四大策略桶/具体外链类型/rel属性/权重AS/锚文本/目标落地页的占比，
   * 对比项目当前目标配比（publishMix），并盘点各桶该项目尚未发过的可用库存，给出可执行的调整建议。
   */
  projectBacklinkProfile(projectId: string, options: { includeLinks?: boolean; linksLimit?: number } = {}) {
    const project = this.getProject(projectId);
    if (!project) throw new Error("项目不存在");
    const quota = this.getProjectDailyQuota(projectId);
    const pct = (part: number, total: number) => (total > 0 ? Math.round((part / total) * 1000) / 10 : 0);

    const rows = this.all(
      `SELECT j.id, j.source_host, j.entry_url, j.status, j.result_url, j.link_rel, j.content_json,
        j.live_at, j.submitted_at, j.updated_at, s.link_type, s.attributes_json
       FROM lb_jobs j
       LEFT JOIN lb_sites s ON s.source_host = j.source_host
       WHERE j.project_id = ? AND j.kind IN ('publish', 'article') AND j.status IN ('live', 'submitted')
       ORDER BY COALESCE(j.live_at, j.submitted_at, j.updated_at) DESC`,
      [projectId],
    );

    const nowMs = Date.now();
    const d7Ms = nowMs - 7 * 86_400_000;
    const d30Ms = nowMs - 30 * 86_400_000;
    let liveCount = 0;
    let submittedCount = 0;
    let last7DaysPosted = 0;
    let last30DaysPosted = 0;

    const bucketMap: Record<PublishMixBucket, { posted: number; live: number; submitted: number; dofollow: number }> = {
      directory: { posted: 0, live: 0, submitted: 0, dofollow: 0 },
      community: { posted: 0, live: 0, submitted: 0, dofollow: 0 },
      other: { posted: 0, live: 0, submitted: 0, dofollow: 0 },
      comment: { posted: 0, live: 0, submitted: 0, dofollow: 0 },
    };
    const linkTypeMap = new Map<string, { linkType: string; bucket: PublishMixBucket; posted: number; live: number; submitted: number; dofollow: number }>();
    const relMap: Record<string, number> = { dofollow: 0, nofollow: 0, ugc: 0, sponsored: 0, unknown: 0 };
    const authBuckets = { as50Plus: 0, as30To49: 0, as15To29: 0, asUnder15: 0, unknown: 0 };
    let asSum = 0;
    let asKnownCount = 0;

    const anchorCounts = new Map<string, number>();
    const targetUrlCounts = new Map<string, number>();
    let homepageTargetCount = 0;
    let innerPageTargetCount = 0;

    let projectHomePath = "/";
    try {
      const u = new URL(project.landingPageUrl);
      projectHomePath = u.pathname.replace(/\/+$/, "") || "/";
    } catch {
      /* ignore */
    }

    const links: Array<{
      jobId: string;
      sourceHost: string;
      resultUrl: string | null;
      status: string;
      linkType: string;
      bucket: PublishMixBucket;
      linkRel: string;
      authorityScore: number | null;
      organicTraffic: number | null;
      postedAt: string;
    }> = [];

    for (const row of rows) {
      const status = String(row.status);
      const isLive = status === "live";
      if (isLive) liveCount++;
      else submittedCount++;

      const postedAt = String(row.live_at || row.submitted_at || row.updated_at);
      const postedMs = Date.parse(postedAt);
      if (Number.isFinite(postedMs)) {
        if (postedMs >= d7Ms) last7DaysPosted++;
        if (postedMs >= d30Ms) last30DaysPosted++;
      }

      const rawLinkType = row.link_type ? String(row.link_type) : "未分类";
      const bucket = classifyPublishBucket(row.link_type ? String(row.link_type) : null);
      const attrs = parse<SiteAttributes>(row.attributes_json, {});
      const rawRel = String(row.link_rel || attrs.linkRel || "unknown").toLowerCase();
      const rel = ["dofollow", "nofollow", "ugc", "sponsored"].includes(rawRel) ? rawRel : "unknown";
      relMap[rel] = (relMap[rel] ?? 0) + 1;

      bucketMap[bucket].posted++;
      if (isLive) bucketMap[bucket].live++;
      else bucketMap[bucket].submitted++;
      if (rel === "dofollow") bucketMap[bucket].dofollow++;

      let lt = linkTypeMap.get(rawLinkType);
      if (!lt) {
        lt = { linkType: rawLinkType, bucket, posted: 0, live: 0, submitted: 0, dofollow: 0 };
        linkTypeMap.set(rawLinkType, lt);
      }
      lt.posted++;
      if (isLive) lt.live++;
      else lt.submitted++;
      if (rel === "dofollow") lt.dofollow++;

      const asVal = typeof attrs.authorityScore === "number" && Number.isFinite(attrs.authorityScore) ? attrs.authorityScore : null;
      if (asVal == null) authBuckets.unknown++;
      else {
        asSum += asVal;
        asKnownCount++;
        if (asVal >= 50) authBuckets.as50Plus++;
        else if (asVal >= 30) authBuckets.as30To49++;
        else if (asVal >= 15) authBuckets.as15To29++;
        else authBuckets.asUnder15++;
      }

      // 提取锚文本与目标落地页
      const content = parse<Record<string, unknown>>(row.content_json, {});
      const anchorRaw = content.anchorText ?? content.anchor ?? content.title;
      if (typeof anchorRaw === "string" && anchorRaw.trim()) {
        const key = anchorRaw.trim().slice(0, 80);
        anchorCounts.set(key, (anchorCounts.get(key) ?? 0) + 1);
      }
      const targetRaw = content.targetUrl ?? content.url ?? project.landingPageUrl;
      if (typeof targetRaw === "string" && /^https?:\/\//i.test(targetRaw.trim())) {
        const cleanTarget = targetRaw.trim().replace(/\/+$/, "");
        targetUrlCounts.set(cleanTarget, (targetUrlCounts.get(cleanTarget) ?? 0) + 1);
        try {
          const p = new URL(cleanTarget).pathname.replace(/\/+$/, "") || "/";
          if (p === "/" || p === projectHomePath) homepageTargetCount++;
          else innerPageTargetCount++;
        } catch {
          homepageTargetCount++;
        }
      }

      if (options.includeLinks) {
        links.push({
          jobId: String(row.id),
          sourceHost: String(row.source_host),
          resultUrl: row.result_url ? String(row.result_url) : null,
          status,
          linkType: rawLinkType,
          bucket,
          linkRel: rel,
          authorityScore: asVal,
          organicTraffic: typeof attrs.organicTraffic === "number" && Number.isFinite(attrs.organicTraffic) ? attrs.organicTraffic : null,
          postedAt,
        });
      }
    }

    // 盘点全库中该项目尚未发过的各桶剩余库存（排除黑名单、排除已有已发/排队任务的站）
    const availRows = this.all(
      `SELECT site.status, site.link_type, COUNT(*) AS c
       FROM lb_sites site
       WHERE ${NOT_BLACKLISTED}
         AND site.status IN ('workable', 'unexplored')
         AND NOT EXISTS (
           SELECT 1 FROM lb_jobs j
           WHERE j.project_id = ? AND j.source_host = site.source_host
             AND j.kind IN ('publish', 'article')
             AND j.status IN ('queued', 'running', 'submitted', 'live', 'uncertain')
         )
       GROUP BY site.status, site.link_type`,
      [projectId],
    );
    const availableByBucket: Record<PublishMixBucket, { workable: number; unexplored: number }> = {
      directory: { workable: 0, unexplored: 0 },
      community: { workable: 0, unexplored: 0 },
      other: { workable: 0, unexplored: 0 },
      comment: { workable: 0, unexplored: 0 },
    };
    for (const r of availRows) {
      const b = classifyPublishBucket(r.link_type ? String(r.link_type) : null);
      const count = Number(r.c ?? 0);
      if (String(r.status) === "workable") availableByBucket[b].workable += count;
      else availableByBucket[b].unexplored += count;
    }

    const totalPosted = rows.length;
    const bucketLabels: Record<PublishMixBucket, string> = {
      directory: "目录/产品发布站",
      community: "社区/论坛/专栏",
      other: "资料页及其他",
      comment: "博客评论/留言板",
    };

    const byBucket = PUBLISH_MIX_BUCKETS.map((bucket) => {
      const item = bucketMap[bucket];
      const actualPct = pct(item.posted, totalPosted);
      const targetPct = quota.publishMix[bucket];
      const gapPct = Math.round((actualPct - targetPct) * 10) / 10;
      return {
        bucket,
        label: bucketLabels[bucket],
        posted: item.posted,
        live: item.live,
        submitted: item.submitted,
        dofollow: item.dofollow,
        actualPct,
        targetPct,
        gapPct,
        availableWorkable: availableByBucket[bucket].workable,
        availableUnexplored: availableByBucket[bucket].unexplored,
      };
    });

    const byLinkType = [...linkTypeMap.values()]
      .sort((a, b) => b.posted - a.posted)
      .map((item) => ({
        ...item,
        pct: pct(item.posted, totalPosted),
      }));

    const knownRelTotal = relMap.dofollow + relMap.nofollow + relMap.ugc + relMap.sponsored;
    const byLinkRel = {
      dofollow: { count: relMap.dofollow, pct: pct(relMap.dofollow, totalPosted) },
      nofollow: { count: relMap.nofollow, pct: pct(relMap.nofollow, totalPosted) },
      ugc: { count: relMap.ugc, pct: pct(relMap.ugc, totalPosted) },
      sponsored: { count: relMap.sponsored, pct: pct(relMap.sponsored, totalPosted) },
      unknown: { count: relMap.unknown, pct: pct(relMap.unknown, totalPosted) },
      dofollowShareOfKnownPct: pct(relMap.dofollow, knownRelTotal),
    };

    const byAuthority = {
      as50Plus: { count: authBuckets.as50Plus, pct: pct(authBuckets.as50Plus, totalPosted) },
      as30To49: { count: authBuckets.as30To49, pct: pct(authBuckets.as30To49, totalPosted) },
      as15To29: { count: authBuckets.as15To29, pct: pct(authBuckets.as15To29, totalPosted) },
      asUnder15: { count: authBuckets.asUnder15, pct: pct(authBuckets.asUnder15, totalPosted) },
      unknown: { count: authBuckets.unknown, pct: pct(authBuckets.unknown, totalPosted) },
      avgAuthorityScore: asKnownCount > 0 ? Math.round((asSum / asKnownCount) * 10) / 10 : null,
    };

    // 自动诊断建议
    const recommendations: string[] = [];
    if (totalPosted === 0) {
      recommendations.push("该项目尚无已发外链，建议先按默认配比（目录 55% / 社区 25% / 其他 10% / 评论 10%）启动冷启动滴灌。");
    } else {
      const underServed = [...byBucket].filter((b) => b.gapPct <= -10).sort((a, b) => a.gapPct - b.gapPct);
      for (const b of underServed.slice(0, 2)) {
        recommendations.push(
          `${b.label}占比偏低（当前 ${b.actualPct}% vs 目标 ${b.targetPct}%，缺口 ${b.gapPct}%），库中尚有 ${b.availableWorkable} 个可发 / ${b.availableUnexplored} 个未探索站点可补充。`,
        );
      }
      const commentBucket = byBucket.find((b) => b.bucket === "comment");
      if (commentBucket && commentBucket.actualPct > Math.max(25, commentBucket.targetPct + 15)) {
        recommendations.push(
          `博客评论占比偏高（当前 ${commentBucket.actualPct}%，目标 ${commentBucket.targetPct}%），建议调低评论权重或临时将 comment 配比设为 0，把名额让给目录站与社区专栏。`,
        );
      }
      if (knownRelTotal >= 5 && byLinkRel.dofollowShareOfKnownPct < 30) {
        recommendations.push(`当前已知属性外链中 dofollow 占比偏低（${byLinkRel.dofollowShareOfKnownPct}%），建议补充高权重目录站与专栏长文。`);
      }
      const targetTotal = homepageTargetCount + innerPageTargetCount;
      if (targetTotal >= 10 && pct(innerPageTargetCount, targetTotal) < 15) {
        recommendations.push(`外链落地页过于集中在首页（首页占比 ${pct(homepageTargetCount, targetTotal)}%），建议逐步增加核心功能页/落地内页的外链比例。`);
      }
    }

    const cap = Math.max(1, Math.min(200, Math.floor(options.linksLimit ?? 50)));
    return {
      project: {
        id: project.id,
        name: project.name,
        landingPageUrl: project.landingPageUrl,
      },
      summary: {
        totalPosted,
        liveCount,
        submittedCount,
        last7DaysPosted,
        last30DaysPosted,
      },
      strategy: {
        autoEnabled: quota.autoEnabled,
        dailyPublishLimit: quota.limit,
        dailyMaxAttempts: quota.maxDailyAttempts,
        spreadEnabled: quota.spreadEnabled,
        windowStartHour: quota.windowStartHour,
        windowEndHour: quota.windowEndHour,
        publishMix: quota.publishMix,
        postedToday: quota.postedToday,
        postedByBucketToday: quota.postedByBucket,
      },
      byBucket,
      byLinkType,
      byLinkRel,
      byAuthority,
      targetUrlProfile: {
        homepageCount: homepageTargetCount,
        innerPageCount: innerPageTargetCount,
        homepagePct: pct(homepageTargetCount, homepageTargetCount + innerPageTargetCount),
        topUrls: [...targetUrlCounts.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 10)
          .map(([url, count]) => ({ url, count, pct: pct(count, totalPosted) })),
      },
      anchorProfile: {
        uniqueAnchors: anchorCounts.size,
        topAnchors: [...anchorCounts.entries()]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 10)
          .map(([anchor, count]) => ({ anchor, count, pct: pct(count, totalPosted) })),
      },
      recommendations,
      ...(options.includeLinks ? { links: links.slice(0, cap), linksTotal: links.length } : {}),
    };
  }
  projectOverview(projectId: string) {
    if (!this.getProject(projectId)) throw new Error("项目不存在");
    const counts = this.projectStats(projectId);
    const liveHosts = this.count(
      `SELECT COUNT(DISTINCT j.source_host) count FROM lb_jobs j
       WHERE j.project_id = ? AND j.kind = 'publish' AND j.status = 'live' AND ${NOT_BLACKLISTED_JOB}`,
      [projectId],
    );
    // 直接复用建批的过滤条件，统计时不排序或装载整库域名。
    const { where, params } = this.batchSiteWhere({ notPostedFor: projectId });
    const candidates = this.one(
      `SELECT COUNT(CASE WHEN site.status = 'workable' THEN 1 END) workable,
              COUNT(CASE WHEN site.status = 'unexplored' THEN 1 END) unexplored,
              COUNT(CASE WHEN site.status IN ('blocked','unsupported') THEN 1 END) blocked
       FROM lb_sites site ${where}`, params,
    );
    return {
      counts,
      liveHosts,
      usage: this.usage({ projectId }),
      // 当前项目的待处理数与全局待处理数分开返回，确保项目卡片口径严格归属当前项目
      attention: this.attentionCount(projectId),
      globalAttention: this.attentionCount(),
      candidates: {
        workable: Number(candidates?.workable ?? 0),
        unexplored: Number(candidates?.unexplored ?? 0),
        blocked: Number(candidates?.blocked ?? 0),
      },
      dailyQuota: this.getProjectDailyQuota(projectId),
      boostLinks: this.boostLinkSummary(projectId),
    };
  }
  /** A person confirmed the link never went out: the site becomes available again for this project. Nothing is resent automatically. */
  markNotPosted(id: string) {
    const job = this.getJob(id);
    if (!job || !["submitted", "uncertain", "needs_human"].includes(job.status)) throw new Error("只有待上线、待核实或需要人工的任务可以确认未发出");
    this.tx(() => {
      this.db.run("UPDATE lb_jobs SET status='cancelled', stage='人工确认未发出', content_json=json_remove(content_json,'$.human'), submission_intent_at=NULL, submitted_at=NULL, next_check_at=NULL, reason='人工确认链接没有发出，可重新发布', updated_at=? WHERE id=?", [now(), id]);
      this.db.run("INSERT INTO lb_job_events (job_id,level,message,created_at) VALUES (?,?,?,?)", [id, "warn", "人工确认链接没有发出", now()]);
    });
    return this.getJob(id)!;
  }
  /** A person checked the page and saw the link. */
  markLive(id: string, resultUrl?: string | null) {
    const job = this.getJob(id);
    if (!job || (job.kind !== "publish" && job.kind !== "article") || !["submitted", "uncertain", "needs_human"].includes(job.status)) throw new Error("只有待上线、待核实或需要人工的发布任务可以确认上线");
    if (resultUrl && normalizeHost(resultUrl).host !== job.sourceHost && !normalizeHost(resultUrl).host.endsWith(`.${job.sourceHost}`)) throw new Error("外链页面必须属于该站点");
    this.tx(() => {
      const ts = now();
      this.db.run("UPDATE lb_jobs SET status='live', stage='人工确认上线', content_json=json_remove(content_json,'$.human'), result_url=COALESCE(?, result_url), live_at=COALESCE(live_at, ?), submitted_at=COALESCE(submitted_at, ?), next_check_at=NULL, reason='人工确认链接已上线', updated_at=? WHERE id=?", [resultUrl ?? null, ts, ts, ts, id]);
      this.db.run("INSERT INTO lb_job_events (job_id,level,message,data_json,created_at) VALUES (?,?,?,?,?)", [id, "info", "人工确认链接已上线", liveEventData(job.status), ts]);
    });
    return this.getJob(id)!;
  }
  /** 人工可能已提交。原子结束现场并落盘防重，只安排公开核验，不把操作声明当作上线证据。 */
  markManualSubmission(id: string): Job {
    const job = this.getJob(id);
    if (!job || job.status !== "needs_human") throw new Error("任务已不在等待人工处理，请刷新");
    if (job.kind === "explore" || (job.kind === "article" && job.content?.publishMode === "draft")) {
      throw new Error("探索和平台草稿不能按公开发布核验");
    }
    const { human: _human, ...content } = job.content ?? {};
    const article = job.kind === "article" && typeof content.articleId === "string" ? this.getArticle(content.articleId) : null;
    const hasTarget = Boolean(article?.targetUrl || this.getJobProject(id)?.landingPageUrl);
    const updated = this.writeJob(id, {
      status: "uncertain", blockCode: null, stage: "人工已提交，待核实",
      reason: hasTarget ? "人工已提交，等待公开核验，不会重复发送" : "人工已提交，没有可自动核验的目标链接，请人工核实上线情况",
      nextCheckAt: hasTarget ? now() : null,
      content: { ...content, verifyOnly: true, manualSubmission: true },
    }, true);
    this.persistNow();
    return updated;
  }
  /**
   * The person answered a parked job but the page is gone (service restarted). "continue" queues it again;
   * "abandon" marks the job and the site as blocked so later sends skip it.
   */
  resolveHumanWithoutSession(id: string, action: "continue" | "abandon") {
    const job = this.getJob(id);
    if (!job || job.status !== "needs_human") throw new Error("该任务不在等待人工处理");
    if (action === "continue") return this.retryJob(id);
    const kind = (job.content as { human?: { kind?: string } } | null)?.human?.kind;
    const code: BlockCode = kind === "email_code" ? "email_verification_timeout" : kind === "login" ? "login_failed" : kind === "captcha" || kind === "cloudflare" ? "captcha_unsolvable" : "other";
    const reason = `需要人工处理但用户放弃：${job.reason ?? ""}`.slice(0, 300);
    const existing = (job.content ?? {}) as Record<string, unknown>;
    const { human: _drop, ...rest } = existing;
    const updated = this.updateJob(id, { status: "blocked", blockCode: code, reason, stage: "用户放弃", content: { ...rest, blockedReviewed: true } });
    // 全局 Google 未登录导致的旧任务、或站点后续已确认可发送（workable）时，放弃旧任务不能倒退覆盖站点状态。
    const googleGlobal = (job.reason ?? "").startsWith("专用浏览器没有登录 Google");
    const site = this.getSite(job.sourceHost);
    if (!googleGlobal && site?.status !== "workable") {
      this.applySiteReport(job.sourceHost, { status: "blocked", blockCode: code, blockReason: reason });
    }
    return updated;
  }
  /** 一键把提交阶段明确遇阻（带 block_code 且已停止复查）的 uncertain 任务标记为「确认未发出」，不自动重发；传 projectId 时仅处理该项目。 */
  markBlockedUncertainNotPosted(projectId?: string) {
    const rows = projectId
      ? this.all("SELECT id FROM lb_jobs WHERE project_id = ? AND kind = 'publish' AND status = 'uncertain' AND block_code IS NOT NULL AND next_check_at IS NULL", [projectId])
      : this.all("SELECT id FROM lb_jobs WHERE kind = 'publish' AND status = 'uncertain' AND block_code IS NOT NULL AND next_check_at IS NULL");
    let count = 0;
    for (const row of rows) {
      try {
        this.markNotPosted(String(row.id));
        count++;
      } catch { /* ignore concurrent state change */ }
    }
    return count;
  }
  /**
   * 流程迭代后一键重置待处理与历史失败积压任务：
   * - 将所有待处理事项（needs_human / 未复核 blocked / 已停检 uncertain & submitted / failed）统一释放为 cancelled 并清空提交锁定与重试计数；
   * - 同步将这些任务涉及且当前处于 blocked（非人工标为 unsupported）的站点恢复为 workable（曾有成功记录/配方）或 unexplored，确保后续自动发与批量选站可重新拉出；
   * - 清空各项目缓存的本轮候选池计划（auto_plan / auto_next），使新候选池即时生效。
   */
  resetAttentionForIteration(projectId?: string) {
    const rows = projectId
      ? this.all(
          `SELECT j.id, j.source_host, j.kind, j.content_json FROM lb_jobs j
           WHERE j.project_id = ? AND (${attentionSql()} OR j.status = 'failed')`,
          [projectId],
        )
      : this.all(
          `SELECT j.id, j.source_host, j.kind, j.content_json FROM lb_jobs j
           WHERE (${attentionSql()} OR j.status = 'failed')`,
        );

    let jobsReset = 0;
    let sitesReopened = 0;
    const affectedHosts = new Set<string>();
    const ts = now();

    this.tx(() => {
      for (const row of rows) {
        const id = String(row.id);
        const host = String(row.source_host);
        affectedHosts.add(host);
        const prevContent = parse<Record<string, unknown>>(row.content_json, {});
        const { human: _h, blockedReviewed: _b, failStage: _fs, failStageLabel: _fl, ...keptContent } = prevContent;
        const nextContentJson = Object.keys(keptContent).length ? json(keptContent) : null;
        this.db.run(
          `UPDATE lb_jobs
           SET status = 'cancelled',
               stage = '流程迭代重置',
               attempts = 0,
               block_code = NULL,
               submission_intent_at = NULL,
               submitted_at = NULL,
               next_check_at = NULL,
               reason = '流程迭代重置清空，后续可重新选站发送',
               content_json = ?,
               updated_at = ?
           WHERE id = ?`,
          [nextContentJson, ts, id],
        );
        if (String(row.kind) === "article") {
          this.db.run(
            "UPDATE lb_article_publications SET status = 'cancelled', stage = '流程迭代重置', reason = '流程迭代重置清空', updated_at = ? WHERE job_id = ?",
            [ts, id],
          );
        }
        this.db.run(
          "INSERT INTO lb_job_events (job_id, level, message, created_at) VALUES (?, 'info', '流程迭代重置：已清空阻塞/待处理状态并释放站点额度，后续可重新选站发送', ?)",
          [id, ts],
        );
        jobsReset++;
      }

      const reopenedHosts: string[] = [];
      for (const host of affectedHosts) {
        const siteRow = this.one("SELECT status, attributes_json FROM lb_sites WHERE source_host = ?", [host]);
        if (!siteRow || String(siteRow.status) !== "blocked") continue;
        const hasProvenSuccess = Boolean(
          this.one(
            `SELECT 1 FROM lb_jobs WHERE source_host = ? AND status IN ('live', 'submitted')
             UNION ALL
             SELECT 1 FROM lb_recipes WHERE source_host = ? AND status = 'active'
             LIMIT 1`,
            [host, host],
          ),
        );
        const nextStatus: SiteStatus = hasProvenSuccess ? "workable" : "unexplored";
        const attrs = parse<SiteAttributes>(siteRow.attributes_json, {});
        if (attrs.captcha === "manual" && !hasProvenSuccess) {
          delete attrs.captcha;
        }
        this.db.run(
          "UPDATE lb_sites SET status = ?, block_code = NULL, block_reason = NULL, attributes_json = ?, updated_at = ? WHERE source_host = ?",
          [nextStatus, json(attrs), ts, host],
        );
        reopenedHosts.push(host);
        sitesReopened++;
      }

      if (projectId) {
        this.db.run("DELETE FROM lb_meta WHERE key IN (?, ?)", [`auto_plan:${projectId}`, `auto_next:${projectId}`]);
      } else {
        this.db.run("DELETE FROM lb_meta WHERE key LIKE 'auto_plan:%' OR key LIKE 'auto_next:%'");
      }
      for (const host of reopenedHosts) {
        const updated = this.getSite(host);
        if (updated) cloudSync.pushSite(updated);
      }
    });

    this.persistNow();
    return { jobsReset, sitesReopened };
  }
  /** 批量处理已失去浏览器现场的 needs_human 任务（全部重试或全部放弃）；传 projectId 时仅处理该项目。 */
  resolveAllLostHumanJobs(action: "continue" | "abandon", projectId?: string) {
    const rows = projectId
      ? this.all("SELECT id FROM lb_jobs WHERE project_id = ? AND status = 'needs_human' AND submission_intent_at IS NULL AND COALESCE(content_json, '') NOT LIKE '%\"human\":%'", [projectId])
      : this.all("SELECT id FROM lb_jobs WHERE status = 'needs_human' AND submission_intent_at IS NULL AND COALESCE(content_json, '') NOT LIKE '%\"human\":%'");
    let count = 0;
    for (const row of rows) {
      try {
        this.resolveHumanWithoutSession(String(row.id), action);
        count++;
      } catch { /* ignore concurrent state change */ }
    }
    return count;
  }
  /** Jobs that stopped only because Google was signed out go back to the queue once a login is confirmed. */
  requeueGoogleSignedOutJobs() {
    const rows = this.all("SELECT id FROM lb_jobs WHERE status = 'needs_human' AND submission_intent_at IS NULL AND reason LIKE '专用浏览器没有登录 Google%'");
    if (!rows.length) return 0;
    this.tx(() => {
      for (const row of rows) {
        this.db.run("UPDATE lb_jobs SET status='queued', stage='', reason=NULL, updated_at=? WHERE id=?", [now(), String(row.id)]);
        this.db.run("INSERT INTO lb_job_events (job_id,level,message,created_at) VALUES (?,?,?,?)", [String(row.id), "info", "已确认 Google 登录，任务重新排队", now()]);
      }
    });
    return rows.length;
  }
  /** Removes an unposted job from the attention list. */
  dismissJob(id: string) {
    const job = this.getJob(id);
    if (!job) throw new Error("任务不存在");
    if (job.submissionIntentAt) throw new Error("该任务已点击过提交，请确认已上线或未发出");
    if (["queued", "running"].includes(job.status)) throw new Error("任务还在执行，请先停止");
    this.tx(() => this.db.run("UPDATE lb_jobs SET status='cancelled', stage='已忽略', content_json=json_remove(content_json,'$.human'), reason=COALESCE(reason,'') || '（已忽略）', updated_at=? WHERE id=?", [now(), id]));
    return this.getJob(id)!;
  }
  projectStats(projectId: string) {
    const counts: Partial<Record<JobStatus, number>> = {};
    for (const row of this.all(`SELECT j.status, COUNT(*) count FROM lb_jobs j WHERE j.project_id = ? AND ${NOT_BLACKLISTED_JOB} GROUP BY j.status`, [projectId])) counts[row.status as JobStatus] = Number(row.count);
    return counts;
  }

  // ---------- sites ----------
  private site(row: Row): Site {
    return {
      sourceHost: String(row.source_host), entryUrl: String(row.entry_url), title: str(row.title), linkType: str(row.link_type),
      status: row.status as SiteStatus, autoSkip: Boolean(row.auto_skip), blockCode: str(row.block_code) as BlockCode | null, blockReason: str(row.block_reason),
      attributes: parse<SiteAttributes>(row.attributes_json, {}), hasGuidance: Boolean(row.has_guidance),
      playbookVersion: row.playbook_version == null ? null : Number(row.playbook_version),
      liveCount: Number(row.live_count ?? 0), submittedCount: Number(row.submitted_count ?? 0), lastJobAt: str(row.last_job_at),
      exploredAt: str(row.explored_at), createdAt: String(row.created_at), updatedAt: String(row.updated_at),
      reference: row.ref_target ? { targetUrl: String(row.ref_target), anchorText: str(row.ref_anchor) } : null,
      postedProjects: parse<Site["postedProjects"]>(row.posted_json, []).filter((entry) => entry.projectId),
      tags: parse<Array<SiteTag | { id: null }>>(row.tags_json, []).filter((tag): tag is SiteTag => tag.id != null),
      projectJobs: parse<Site["projectJobs"]>(row.project_jobs_json, []).filter((entry) => entry.projectId),
      lastFailure: parse<Site["lastFailure"]>(row.last_failure_json, null),
    };
  }
  private siteSelect = `SELECT site.*,
      CASE WHEN ${AUTO_SKIP_UNEXPLORED_PREDICATE} THEN 1 ELSE 0 END auto_skip,
      (SELECT MAX(version) FROM lb_playbooks p WHERE p.source_host = site.source_host) playbook_version,
      (SELECT human_guidance != '' FROM lb_playbooks p WHERE p.source_host = site.source_host ORDER BY version DESC LIMIT 1) has_guidance,
      (SELECT COUNT(*) FROM lb_jobs j WHERE j.source_host = site.source_host AND j.status = 'live') live_count,
      (SELECT COUNT(*) FROM lb_jobs j WHERE j.source_host = site.source_host AND j.status = 'submitted') submitted_count,
      (SELECT MAX(updated_at) FROM lb_jobs j WHERE j.source_host = site.source_host) last_job_at,
      (SELECT target_url FROM backlink_records r WHERE r.source_host = site.source_host ORDER BY authority_score DESC LIMIT 1) ref_target,
      (SELECT anchor_text FROM backlink_records r WHERE r.source_host = site.source_host ORDER BY authority_score DESC LIMIT 1) ref_anchor,
      (SELECT json_group_array(json_object('projectId', j.project_id, 'name', p.name, 'status', j.status, 'resultUrl', j.result_url))
        FROM lb_jobs j JOIN outreach_tasks p ON p.id = j.project_id
        WHERE j.source_host = site.source_host AND j.kind = 'publish' AND j.status IN ('submitted','live','uncertain')) posted_json,
      (SELECT json_group_array(json_object('id', t.id, 'dimension', t.dimension, 'name', t.name, 'source', st.source, 'confidence', st.confidence))
        FROM lb_site_tags st JOIN lb_tags t ON t.id = st.tag_id WHERE st.source_host = site.source_host AND st.state = 'active') tags_json,
      (SELECT json_group_array(json_object('projectId', j.project_id, 'name', p.name, 'status', j.status, 'blockCode', j.block_code, 'reason', j.reason, 'resultUrl', j.result_url, 'updatedAt', j.updated_at))
        FROM lb_jobs j JOIN outreach_tasks p ON p.id = j.project_id WHERE j.source_host = site.source_host AND j.kind = 'publish' AND j.project_id IS NOT NULL) project_jobs_json,
      (SELECT json_object('projectName', p.name, 'status', j.status, 'blockCode', j.block_code, 'reason', j.reason, 'at', j.updated_at)
        FROM lb_jobs j LEFT JOIN outreach_tasks p ON p.id = j.project_id WHERE j.source_host = site.source_host AND j.status IN ('blocked','failed','needs_human')
        ORDER BY j.updated_at DESC LIMIT 1) last_failure_json
    FROM lb_sites site`;
  private siteWhere(filter: SiteFilter) {
    const conditions = [NOT_BLACKLISTED, "(site.source_host LIKE ? ESCAPE '\\' OR COALESCE(site.title,'') LIKE ? ESCAPE '\\')"];
    const params: SqlValue[] = [like(filter.search), like(filter.search)];
    if (filter.statuses?.length) { conditions.push(`site.status IN (${placeholders(filter.statuses)})`); params.push(...filter.statuses); }
    if (filter.readiness === "ready") {
      conditions.push(`(site.status = 'workable' OR (site.status = 'unexplored' AND NOT ${AUTO_SKIP_UNEXPLORED_PREDICATE}))`);
    } else if (filter.readiness === "fresh") {
      conditions.push(`(site.status = 'unexplored' AND NOT ${AUTO_SKIP_UNEXPLORED_PREDICATE})`);
    } else if (filter.readiness === "auto_skipped") {
      conditions.push(AUTO_SKIP_UNEXPLORED_PREDICATE);
    } else if (filter.readiness === "excluded") {
      conditions.push(`(site.status IN ('blocked','unsupported') OR ${AUTO_SKIP_UNEXPLORED_PREDICATE})`);
    }
    if (filter.blockCodes?.length) { conditions.push(`site.block_code IN (${placeholders(filter.blockCodes)})`); params.push(...filter.blockCodes); }
    if (filter.linkTypes?.length) {
      const named = filter.linkTypes.filter((type) => type !== "__none");
      const clauses = named.length ? [`site.link_type IN (${placeholders(named)})`] : [];
      if (filter.linkTypes.includes("__none")) clauses.push("site.link_type IS NULL");
      conditions.push(`(${clauses.join(" OR ")})`); params.push(...named);
    }
    if (filter.notPostedFor) {
      conditions.push("NOT EXISTS (SELECT 1 FROM lb_jobs j WHERE j.source_host = site.source_host AND j.kind = 'publish' AND j.project_id = ? AND j.status IN ('submitted','live','uncertain','queued','running'))");
      params.push(filter.notPostedFor);
    }
    if (filter.tags?.length) {
      // Tags of one dimension are alternatives; every dimension that has a selection must match.
      const byDimension = new Map<string, number[]>();
      for (const row of this.all(`SELECT id, dimension FROM lb_tags WHERE id IN (${placeholders(filter.tags)})`, filter.tags)) {
        byDimension.set(String(row.dimension), [...(byDimension.get(String(row.dimension)) ?? []), Number(row.id)]);
      }
      if (!byDimension.size) conditions.push("0");
      for (const ids of byDimension.values()) {
        conditions.push(`EXISTS (SELECT 1 FROM lb_site_tags st WHERE st.source_host = site.source_host AND st.state = 'active' AND st.tag_id IN (${placeholders(ids)}))`);
        params.push(...ids);
      }
    }
    if (filter.tagged === "yes" || filter.tagged === "no") {
      const sql = "EXISTS (SELECT 1 FROM lb_site_tags st WHERE st.source_host = site.source_host AND st.state = 'active')";
      conditions.push(filter.tagged === "yes" ? sql : `NOT ${sql}`);
    }
    if (filter.guidance?.length === 1) {
      const sql = "EXISTS (SELECT 1 FROM lb_playbooks p WHERE p.source_host = site.source_host AND p.human_guidance != '' AND p.version = (SELECT MAX(version) FROM lb_playbooks q WHERE q.source_host = site.source_host))";
      conditions.push(filter.guidance[0] === "yes" ? sql : `NOT ${sql}`);
    }
    if (filter.risky === "only") {
      conditions.push(AUTO_SKIP_RISKY_SITE_PREDICATE);
    } else if (filter.risky === "exclude") {
      conditions.push(`NOT ${AUTO_SKIP_RISKY_SITE_PREDICATE}`);
    }
    return { where: `WHERE ${conditions.join(" AND ")}`, params };
  }
  listSites(filter: SiteFilter = {}): Page<Site> {
    const { page, pageSize, offset } = pageParams(filter);
    const { where, params } = this.siteWhere(filter);
    const records = this.all(`${this.siteSelect} ${where} ORDER BY ${siteOrder(filter)} LIMIT ? OFFSET ?`, [...params, pageSize, offset]).map((row) => this.site(row));
    const total = this.count(`SELECT COUNT(*) count FROM lb_sites site ${where}`, params);
    return { records, total, page, pageSize, totalPages: Math.ceil(total / pageSize) };
  }
  private includesLongTerm(filter: SiteFilter): boolean {
    if (filter.linkTypes?.includes("长期发文阵地")) return true;
    return Boolean(filter.tags?.length && this.one(
      `SELECT 1 FROM lb_tags WHERE name = '长期发文阵地' AND id IN (${placeholders(filter.tags)})`, filter.tags,
    ));
  }
  private batchSiteWhere(filter: SiteFilter) {
    const { where, params } = this.siteWhere(filter);
    const excludeLongTerm = this.includesLongTerm(filter) ? "" : " AND COALESCE(site.link_type, '') != '长期发文阵地'";
    // 自动选站跳过已知付费、互链等不可用的未探索站。显式按类型筛选仍可选。
    const skipUnusable = filter.linkTypes?.length ? "" : ` AND NOT ${AUTO_SKIP_UNEXPLORED_PREDICATE}`;
    // 自动选站默认硬拦截垃圾站、高垃圾分与僵尸零流量风险站，保护主站权重。
    const skipRisky = filter.includeRisky || filter.risky === "only" ? "" : ` AND NOT ${AUTO_SKIP_RISKY_SITE_PREDICATE}`;
    return { where: where + excludeLongTerm + skipUnusable + skipRisky, params };
  }
  countBatchSites(filter: SiteFilter): Page<Site> {
    const { page, pageSize } = pageParams(filter);
    const { where, params } = this.batchSiteWhere(filter);
    const total = this.count(`SELECT COUNT(*) count FROM lb_sites site ${where}`, params);
    return { records: [], total, page, pageSize, totalPages: Math.ceil(total / pageSize) };
  }
  /** Full matching host list (sorted by automation friendliness) for "all filtered sites" or top-N batch creation. */
  listSiteHosts(filter: SiteFilter, limit?: number): string[] {
    const { where, params } = this.siteWhere(filter);
    // 长期发文阵地按独立文章运营逻辑维护；除非显式按外链类型或标签筛选，否则普通「一键发外链」自动挑站不混入它们
    const explicitLongTerm = this.includesLongTerm(filter);
    const extraWhere = explicitLongTerm ? "" : " AND COALESCE(site.link_type, '') != '长期发文阵地'";
    const sql = `SELECT site.source_host FROM lb_sites site ${where}${extraWhere} ORDER BY ${SMART_SITE_ORDER}${limit && limit > 0 ? " LIMIT ?" : ""}`;
    return this.all(sql, limit && limit > 0 ? [...params, Math.floor(limit)] : params).map((row) => String(row.source_host));
  }
  /**
   * 查询候选站点并按 (72h跨项目同站冷却, 质量分层, 已被其他项目发过的次数) 分层随机打散，
   * 同时返回全局队列与按 4 个外链类型桶拆分后的有序随机池。
   */
  private collectStratifiedPools(
    filter: SiteFilter,
    options: { cooldownHours?: number; excludeHosts?: Set<string>; random?: () => number } = {},
  ): { all: string[]; byBucket: Record<PublishMixBucket, string[]> } {
    const { where, params } = this.batchSiteWhere(filter);
    const cooldownHours = options.cooldownHours ?? 72;
    const cutoffIso = new Date(Date.now() - cooldownHours * 3600_000).toISOString();

    const rows = this.all(
      `SELECT site.source_host, site.link_type,
         CASE site.status WHEN 'workable' THEN 0 WHEN 'unexplored' THEN 1 ELSE 2 END AS status_group,
         CASE
           WHEN EXISTS (
             SELECT 1 FROM lb_jobs j
             WHERE j.source_host = site.source_host AND j.kind = 'publish'
               AND (
                 j.status IN ('queued','running')
                 OR (j.status IN ('live','submitted','uncertain') AND COALESCE(j.live_at, j.submitted_at, j.updated_at) >= ?)
               )
           ) THEN 1 ELSE 0 END AS cooldown_bucket,
         CASE
           WHEN site.status = 'workable' AND EXISTS (SELECT 1 FROM lb_recipes r WHERE r.source_host = site.source_host AND r.status = 'active') THEN 0
           WHEN site.status = 'workable' AND COALESCE(json_extract(site.attributes_json, '$.captcha'), '') != 'manual' THEN 1
           WHEN site.status = 'workable' THEN 2
           WHEN site.status = 'unexplored' AND EXISTS (
             SELECT 1 FROM lb_site_tags st JOIN lb_tags t ON t.id = st.tag_id
             WHERE st.source_host = site.source_host AND st.state = 'active'
               AND t.name IN ('有提交入口','有评论框','每日全网采集','GitHub精选','Notion外链库')
           ) AND NOT EXISTS (
             SELECT 1 FROM lb_site_tags st JOIN lb_tags t ON t.id = st.tag_id
             WHERE st.source_host = site.source_host AND st.state = 'active'
               AND t.name IN ('WAF拦截','待探查入口')
           ) AND COALESCE(site.link_type, '') != '论坛帖子外链' THEN 1
           WHEN site.status = 'unexplored' AND NOT EXISTS (
             SELECT 1 FROM lb_site_tags st JOIN lb_tags t ON t.id = st.tag_id
             WHERE st.source_host = site.source_host AND st.state = 'active'
               AND t.name IN ('WAF拦截','待探查入口')
           ) AND site.link_type IN ('目录站收录','工具站产品介绍','资源页推荐','公开提交表单','博客正文外链','博客文章','用户资料页','博客评论外链') THEN 2
           WHEN site.status = 'unexplored' AND site.link_type = '论坛帖子外链' THEN 3
           WHEN site.status = 'unexplored' THEN 4
           ELSE 5 END AS quality_tier,
         CASE
           WHEN COALESCE(json_extract(site.attributes_json, '$.linkRel'), '') = 'dofollow'
             AND COALESCE(CAST(json_extract(site.attributes_json, '$.authorityScore') AS INTEGER), 0) >= 15 THEN 0
           WHEN COALESCE(json_extract(site.attributes_json, '$.linkRel'), '') IN ('', 'unknown')
             AND site.link_type IN ('目录站收录','工具站产品介绍','资源页推荐','公开提交表单','用户资料页','论坛帖子外链','社区发帖')
             AND COALESCE(CAST(json_extract(site.attributes_json, '$.authorityScore') AS INTEGER), 0) >= 25 THEN 0
           WHEN COALESCE(json_extract(site.attributes_json, '$.linkRel'), '') IN ('nofollow', 'ugc')
             AND COALESCE(CAST(json_extract(site.attributes_json, '$.authorityScore') AS INTEGER), 0) >= 30 THEN 1
           WHEN COALESCE(json_extract(site.attributes_json, '$.linkRel'), '') = 'dofollow'
             AND COALESCE(CAST(json_extract(site.attributes_json, '$.authorityScore') AS INTEGER), 0) >= 10 THEN 1
           WHEN COALESCE(json_extract(site.attributes_json, '$.linkRel'), '') IN ('', 'unknown')
             AND COALESCE(CAST(json_extract(site.attributes_json, '$.authorityScore') AS INTEGER), 0) >= 15 THEN 1
           WHEN json_extract(site.attributes_json, '$.authorityScore') IS NOT NULL
             AND CAST(json_extract(site.attributes_json, '$.authorityScore') AS INTEGER) < 10 THEN 3
           ELSE 2 END AS value_band,
         (SELECT COUNT(DISTINCT j.project_id) FROM lb_jobs j
           WHERE j.source_host = site.source_host AND j.kind = 'publish' AND j.status IN ('live','submitted','uncertain')) AS posted_projects
       FROM lb_sites site ${where}`,
      [cutoffIso, ...params],
    );

    const buildOrdered = (items: Array<{ host: string; sortKey: [number, number, number, number, number] }>) => {
      const grouped = new Map<string, { sortKey: [number, number, number, number, number]; hosts: string[] }>();
      for (const item of items) {
        const key = `${item.sortKey[0]}:${item.sortKey[1]}:${item.sortKey[2]}:${item.sortKey[3]}:${item.sortKey[4]}`;
        let g = grouped.get(key);
        if (!g) {
          g = { sortKey: item.sortKey, hosts: [] };
          grouped.set(key, g);
        }
        g.hosts.push(item.host);
      }
      const ordered = [...grouped.values()].sort(
        (a, b) =>
          a.sortKey[0] - b.sortKey[0] ||
          a.sortKey[1] - b.sortKey[1] ||
          a.sortKey[2] - b.sortKey[2] ||
          a.sortKey[3] - b.sortKey[3] ||
          a.sortKey[4] - b.sortKey[4],
      );
      const out: string[] = [];
      for (const g of ordered) {
        shuffleInPlace(g.hosts, options.random);
        out.push(...g.hosts);
      }
      return out;
    };

    const allEntries: Array<{ host: string; sortKey: [number, number, number, number, number] }> = [];
    const bucketEntries: Record<PublishMixBucket, Array<{ host: string; sortKey: [number, number, number, number, number] }>> = {
      directory: [],
      community: [],
      other: [],
      comment: [],
    };
    for (const row of rows) {
      const host = String(row.source_host);
      if (options.excludeHosts?.has(host)) continue;
      // 优先消化 workable（尤其是已有 active 配方的高胜率坑位，内部仍遵守跨项目冷却），同梯队内按综合外链价值（dofollow+AS）优先
      const sortKey: [number, number, number, number, number] = [
        Number(row.status_group ?? 1),
        Number(row.cooldown_bucket ?? 0),
        Number(row.quality_tier ?? 3),
        Number(row.value_band ?? 2),
        Math.min(3, Number(row.posted_projects ?? 0)),
      ];
      const bucket = classifyPublishBucket(str(row.link_type));
      allEntries.push({ host, sortKey });
      bucketEntries[bucket].push({ host, sortKey });
    }

    return {
      all: buildOrdered(allEntries),
      byBucket: {
        directory: buildOrdered(bucketEntries.directory),
        community: buildOrdered(bucketEntries.community),
        other: buildOrdered(bucketEntries.other),
        comment: buildOrdered(bucketEntries.comment),
      },
    };
  }
  /**
   * 为批量发布/每日自动发做「项目配比 + 分层随机 + 跨项目同站冷却」抽样：
   * 1) 若传入项目级 publishMix 且用户未显式限定 filter.linkTypes，按配置比例优先分配目录/社区/资料与探索池，
   *    博客评论/留言板（comment 桶）严格按占比上限混入（0% 时绝不主动混入），仅当所有非评论候选站耗尽时才兜底；
   * 2) 每个桶内保持高成功率分层 + 72h 跨项目同站冷却 + Fisher-Yates 随机洗牌；
   * 3) 输出时非评论站按桶交错排在前列，少量评论站排在末尾，确保高价值外链始终优先发出。
   */
  pickSiteHostsForBatch(
    filter: SiteFilter,
    limit?: number,
    options: { cooldownHours?: number; excludeHosts?: Set<string>; random?: () => number; publishMix?: PublishMixConfig | null } = {},
  ): string[] {
    const cap = limit && limit > 0 ? Math.floor(limit) : Infinity;
    const { all, byBucket } = this.collectStratifiedPools(filter, options);
    const useMix = Boolean(options.publishMix && !(filter.linkTypes && filter.linkTypes.length > 0));
    if (!useMix) {
      return cap === Infinity ? all : all.slice(0, cap);
    }

    const mix = normalizePublishMix(options.publishMix);
    if (cap === Infinity) {
      // 不限条数时：非评论桶全部排在前面，博客评论永远排最后兜底
      return [...byBucket.directory, ...byBucket.community, ...byBucket.other, ...byBucket.comment];
    }

    const quotas = allocateMixQuotas(cap, mix);
    const cursor: Record<PublishMixBucket, number> = { directory: 0, community: 0, other: 0, comment: 0 };
    const pickedByBucket: Record<PublishMixBucket, string[]> = { directory: [], community: [], other: [], comment: [] };

    const takeFrom = (bucket: PublishMixBucket, count: number) => {
      let taken = 0;
      const pool = byBucket[bucket];
      while (taken < count && cursor[bucket] < pool.length) {
        pickedByBucket[bucket].push(pool[cursor[bucket]++]);
        taken++;
      }
      return taken;
    };

    // 第一步：按配比先满足 3 个非评论高优先级桶
    let totalPicked = 0;
    let nonCommentDeficit = 0;
    for (const bucket of NON_COMMENT_BUCKETS) {
      const taken = takeFrom(bucket, quotas[bucket]);
      totalPicked += taken;
      nonCommentDeficit += quotas[bucket] - taken;
    }

    // 第二步：若有某个非评论桶不够（例如用户资料页较少），优先由其余非评论桶补齐，绝不提前拿博客评论顶替
    if (nonCommentDeficit > 0) {
      for (const bucket of NON_COMMENT_BUCKETS) {
        if (nonCommentDeficit <= 0) break;
        const extra = takeFrom(bucket, nonCommentDeficit);
        totalPicked += extra;
        nonCommentDeficit -= extra;
      }
    }

    // 第三步：按配置比例混入博客评论（comment=0 时此处取 0 条）
    if (quotas.comment > 0 && totalPicked < cap) {
      totalPicked += takeFrom("comment", Math.min(quotas.comment, cap - totalPicked));
    }

    // 第四步：实在没有非评论站可发时，才用博客评论兜底补足剩余额度
    if (totalPicked < cap) {
      totalPicked += takeFrom("comment", cap - totalPicked);
    }

    // 输出排序：非评论桶轮询交错排在前面，少量评论站排在最后
    const result: string[] = [];
    const idx: Record<PublishMixBucket, number> = { directory: 0, community: 0, other: 0, comment: 0 };
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const bucket of NON_COMMENT_BUCKETS) {
        if (idx[bucket] < pickedByBucket[bucket].length) {
          result.push(pickedByBucket[bucket][idx[bucket]++]);
          progressed = true;
        }
      }
    }
    result.push(...pickedByBucket.comment);
    return result.slice(0, cap);
  }
  getSite(host: string): Site | null {
    const row = this.one(`${this.siteSelect} WHERE site.source_host = ?`, [normalizeHost(host).host]);
    return row ? this.site(row) : null;
  }
  addSite(url: string, title?: string | null): Site {
    const { host, url: entryUrl } = normalizeHost(url);
    this.tx(() => {
      const ts = now();
      this.db.run("INSERT INTO lb_sites (source_host,entry_url,title,created_at,updated_at) VALUES (?,?,?,?,?) ON CONFLICT(source_host) DO UPDATE SET entry_url=excluded.entry_url, updated_at=excluded.updated_at", [host, entryUrl, title ?? null, ts, ts]);
    });
    const site = this.getSite(host)!;
    cloudSync.pushSite(site);
    return site;
  }
  /** 仅在站点标题为空时回填抓取到的网页标题（不覆盖已有中文说明或人工标题）。 */
  setSiteTitleIfMissing(host: string, title: string, options: { syncCloud?: boolean } = {}) {
    const trimmed = title.trim().slice(0, 200);
    if (!trimmed) return;
    const norm = normalizeHost(host).host;
    this.tx(() => {
      this.db.run("UPDATE lb_sites SET title = ?, updated_at = ? WHERE source_host = ? AND (title IS NULL OR TRIM(title) = '')", [trimmed, now(), norm]);
    });
    if (options.syncCloud !== false) {
      const site = this.getSite(norm);
      if (site) cloudSync.pushSite(site);
    }
  }
  updateSite(
    host: string,
    patch: { entryUrl?: string; linkType?: string | null; status?: SiteStatus; blockCode?: BlockCode | null; blockReason?: string | null },
    options: { syncCloud?: boolean } = {},
  ) {
    const site = this.getSite(host);
    if (!site) throw new Error("站点不存在");
    if (patch.entryUrl && normalizeHost(patch.entryUrl).host !== site.sourceHost) throw new Error("入口必须属于同一站点");
    if (patch.blockCode && !(patch.blockCode in BLOCK_CODES)) throw new Error("未知的阻塞原因码");
    const ts = now();
    this.tx(() => {
      this.db.run("UPDATE lb_sites SET entry_url=?, link_type=?, status=?, block_code=?, block_reason=?, updated_at=? WHERE source_host=?", [
        patch.entryUrl ?? site.entryUrl, patch.linkType === undefined ? site.linkType : normalizeLinkType(patch.linkType), patch.status ?? site.status,
        patch.blockCode === undefined ? site.blockCode : patch.blockCode, patch.blockReason === undefined ? site.blockReason : patch.blockReason,
        ts, site.sourceHost,
      ]);
      if (patch.status === "unsupported") this.markSiteBlockedJobsReviewed(site.sourceHost, ts);
    });
    const updated = this.getSite(site.sourceHost)!;
    if (options.syncCloud !== false) cloudSync.pushSite(updated);
    return updated;
  }
  /** 在同一事务内取消指定站点下所有尚未开始的跨项目普通排队任务（保留人工 retryGuidance 专项任务），返回受影响的批次 ID。 */
  private cancelQueuedSiblingJobsInTx(
    host: string,
    blockCode: BlockCode | null,
    cancelReason: string,
    ts: string,
    excludeJobId?: string,
  ): string[] {
    const queuedRows = this.all(
      `SELECT id, batch_id, content_json FROM lb_jobs
       WHERE source_host = ? AND kind = 'publish' AND status = 'queued'`,
      [host],
    );
    const affectedBatches = new Set<string>();
    for (const r of queuedRows) {
      const jid = String(r.id);
      if (excludeJobId && jid === excludeJobId) continue;
      const content = parse<{ retryGuidance?: string | null } | null>(r.content_json, null);
      if (content?.retryGuidance) continue;
      this.db.run(
        "UPDATE lb_jobs SET status = 'cancelled', stage = '跨项目阻塞隔离', block_code = ?, reason = ?, updated_at = ? WHERE id = ?",
        [blockCode, cancelReason, ts, jid],
      );
      this.db.run(
        "INSERT INTO lb_job_events (job_id, level, message, created_at) VALUES (?,?,?,?)",
        [jid, "warn", cancelReason, ts],
      );
      affectedBatches.add(String(r.batch_id));
    }
    for (const batchId of affectedBatches) {
      this.refreshBatch(batchId);
    }
    return [...affectedBatches];
  }
  /** Writes what the agent learned. Attributes merge so a short run does not erase earlier facts. */
  applySiteReport(host: string, report: SiteReport) {
    const site = this.getSite(host);
    if (!site) return;
    const attributes = { ...site.attributes, ...Object.fromEntries(Object.entries(report.attributes ?? {}).filter(([, value]) => value != null && value !== "")) };
    const status = report.status ?? site.status;
    const effectiveCode = status === "workable" ? null : (report.blockCode ?? site.blockCode);
    const effectiveReason = status === "workable" ? null : (report.blockReason ?? site.blockReason);
    const affectedBatches = new Set<string>();
    this.tx(() => {
      const ts = now();
      this.db.run("UPDATE lb_sites SET link_type=?, status=?, block_code=?, block_reason=?, attributes_json=?, explored_at=?, updated_at=? WHERE source_host=?", [
        normalizeLinkType(report.linkType) || site.linkType, status,
        effectiveCode, effectiveReason,
        json(attributes), ts, ts, site.sourceHost,
      ]);
      // 跨项目硬阻塞隔离：一旦站点确认付费/强制互链/无入口/邮件超时/不可访问/禁止外链/登录失败/无超链接，
      // 或 other 原因明确显示封号/IP限制/控件死锁，自动取消其他项目队列里尚未执行的同站排队任务，杜绝同一坑站连撞多个项目烧 Token
      const siteWideBlockCodes = new Set([
        "paid",
        "requires_reciprocal",
        "no_entry",
        "email_verification_timeout",
        "site_broken",
        "link_not_allowed",
        "login_failed",
        "no_hyperlink",
      ]);
      const isFatalOtherSiteBlock =
        effectiveCode === "other" &&
        Boolean(
          effectiveReason &&
            /(?:permanently\s+banned|banned\s+from|banned\s+for|not\s+allowed\s+from\s+your\s+ip|ip\s*(?:被|受)?限制|账号.{0,12}(?:封禁|禁用)|无法完成发布|连续多次点击无响应|无头提交|未捕获.*POST)/i.test(
              effectiveReason,
            ),
        );
      const hardGlobalBlock =
        (status === "blocked" && Boolean(effectiveCode && (siteWideBlockCodes.has(effectiveCode) || isFatalOtherSiteBlock))) ||
        status === "unsupported";
      if (hardGlobalBlock) {
        const cancelReason = status === "unsupported"
          ? `同站点已标为不支持（${effectiveCode ?? "unsupported"}），自动取消排队任务避免跨项目重复消耗`
          : `同站点已确认阻塞（${effectiveCode}），自动取消排队任务避免跨项目重复消耗`;
        for (const batchId of this.cancelQueuedSiblingJobsInTx(site.sourceHost, effectiveCode, cancelReason, ts)) {
          affectedBatches.add(batchId);
        }
      }
    });
    for (const batchId of affectedBatches) {
      this.replenishBatch(batchId);
    }
    const updated = this.getSite(site.sourceHost);
    if (updated) cloudSync.pushSite(updated);
  }
  /** 统计同一站点在不同项目上累计命中 topic_mismatch 的去重项目数以及历史成功发布次数（submitted/live）。 */
  countTopicMismatchSpread(host: string, includeProjectId?: string | null): { mismatchProjects: number; successCount: number } {
    const normalized = normalizeHost(host).host;
    const mismatchRows = this.all(
      "SELECT DISTINCT project_id FROM lb_jobs WHERE source_host = ? AND block_code = 'topic_mismatch' AND project_id IS NOT NULL",
      [normalized],
    );
    const projects = new Set(mismatchRows.map((row) => String(row.project_id)));
    if (includeProjectId) projects.add(includeProjectId);
    const okRow = this.one(
      "SELECT COUNT(*) AS c FROM lb_jobs WHERE source_host = ? AND status IN ('submitted', 'live')",
      [normalized],
    );
    return { mismatchProjects: projects.size, successCount: Number(okRow?.c ?? 0) };
  }
  /** 批量合并写入第三方权重/流量指标（只更新 attributes_json，不覆盖探索状态与历史属性），并自动补打风控标记。 */
  updateSiteMetrics(entries: Array<{
    host: string;
    authorityScore: number | null;
    organicTraffic: number | null;
    organicKeywords?: number | null;
    backlinksCount: number | null;
    database: string;
    provider?: "dataforseo";
    qualityFlags: string[];
    capturedAt: string;
  }>): number {
    if (!entries.length) return 0;
    const updatedHosts: string[] = [];
    this.tx(() => {
      const ts = now();
      for (const entry of entries) {
        const host = normalizeHost(entry.host).host;
        const row = this.one("SELECT attributes_json FROM lb_sites WHERE source_host = ?", [host]);
        if (!row) continue;
        const current = parse<SiteAttributes>(row.attributes_json, {});
        const next: SiteAttributes = {
          ...current,
          ...(entry.authorityScore != null && Number.isFinite(entry.authorityScore) ? { authorityScore: Math.round(entry.authorityScore) } : {}),
          ...(entry.organicTraffic != null && Number.isFinite(entry.organicTraffic) ? { organicTraffic: Math.round(entry.organicTraffic) } : {}),
          ...(entry.organicKeywords != null && Number.isFinite(entry.organicKeywords) ? { organicKeywords: Math.round(entry.organicKeywords) } : {}),
          ...(entry.backlinksCount != null && Number.isFinite(entry.backlinksCount) ? { backlinksCount: Math.round(entry.backlinksCount) } : {}),
          metricsDatabase: entry.database,
          metricsProvider: entry.provider ?? "dataforseo",
          metricsUpdatedAt: entry.capturedAt,
        };
        // 清理已补齐的 missing_* 标记，保留非缺失风控标记，并重新按最新数值推导僵尸/高权低流量/高垃圾分标记
        const retainedNonMissing = (current.metricsFlags ?? []).filter((f) => !f.startsWith("missing_"));
        const mergedFlags = computeAutoQualityFlags({ ...next, metricsFlags: retainedNonMissing }, entry.qualityFlags);
        if (mergedFlags.length) next.metricsFlags = mergedFlags;
        else delete next.metricsFlags;
        this.db.run("UPDATE lb_sites SET attributes_json = ?, updated_at = ? WHERE source_host = ?", [json(next), ts, host]);
        updatedHosts.push(host);
      }
    });
    for (const host of updatedHosts) {
      const site = this.getSite(host);
      if (site) cloudSync.pushSite(site);
    }
    return updatedHosts.length;
  }
  /** 批量写入域名垃圾分（Spam Score 0-100），并自动联动 high_spam_score 风险标记。 */
  updateSiteSpamScores(entries: Array<{ host: string; spamScore: number | null; capturedAt: string }>): { updated: number; highSpamHosts: string[] } {
    if (!entries.length) return { updated: 0, highSpamHosts: [] };
    const updatedHosts: string[] = [];
    const highSpamHosts: string[] = [];
    this.tx(() => {
      const ts = now();
      for (const entry of entries) {
        const host = normalizeHost(entry.host).host;
        const row = this.one("SELECT attributes_json FROM lb_sites WHERE source_host = ?", [host]);
        if (!row) continue;
        const current = parse<SiteAttributes>(row.attributes_json, {});
        const spam = entry.spamScore != null && Number.isFinite(entry.spamScore)
          ? Math.max(0, Math.min(100, Math.round(entry.spamScore)))
          : null;
        const next: SiteAttributes = {
          ...current,
          ...(spam != null ? { spamScore: spam } : {}),
          spamScoreUpdatedAt: entry.capturedAt,
        };
        const mergedFlags = computeAutoQualityFlags(next);
        if (mergedFlags.length) next.metricsFlags = mergedFlags;
        else delete next.metricsFlags;
        this.db.run("UPDATE lb_sites SET attributes_json = ?, updated_at = ? WHERE source_host = ?", [json(next), ts, host]);
        updatedHosts.push(host);
        if (spam != null && spam >= HIGH_SPAM_SCORE_THRESHOLD) highSpamHosts.push(host);
      }
    });
    for (const host of updatedHosts) {
      const site = this.getSite(host);
      if (site) cloudSync.pushSite(site);
    }
    return { updated: updatedHosts.length, highSpamHosts };
  }
  /** 将项目外链监控顺带拿到的来源域名 Rank 免费回填至外链库中缺权重或权重较旧的已有站点（不覆盖已有流量）。 */
  backfillSiteRanksFromMonitor(entries: Array<{ host: string; rank: number; capturedAt: string }>): number {
    if (!entries.length) return 0;
    const staleCutoff = Date.now() - 30 * 86_400_000;
    const dedup = new Map<string, { rank: number; capturedAt: string }>();
    for (const item of entries) {
      if (!Number.isFinite(item.rank)) continue;
      let cleanHost: string;
      try {
        cleanHost = normalizeHost(item.host).host;
      } catch {
        continue;
      }
      const prev = dedup.get(cleanHost);
      if (!prev || item.rank > prev.rank) {
        dedup.set(cleanHost, { rank: Math.max(0, Math.min(100, Math.round(item.rank))), capturedAt: item.capturedAt });
      }
    }
    if (!dedup.size) return 0;
    const updatedHosts: string[] = [];
    this.tx(() => {
      const ts = now();
      for (const [host, item] of dedup) {
        const row = this.one("SELECT attributes_json FROM lb_sites WHERE source_host = ?", [host]);
        if (!row) continue;
        const current = parse<SiteAttributes>(row.attributes_json, {});
        const prevUpdated = current.metricsUpdatedAt ? Date.parse(current.metricsUpdatedAt) : Number.NaN;
        if (current.authorityScore != null && Number.isFinite(prevUpdated) && prevUpdated >= staleCutoff) continue;
        const next: SiteAttributes = {
          ...current,
          authorityScore: item.rank,
          metricsProvider: "dataforseo",
          metricsUpdatedAt: current.metricsUpdatedAt ?? item.capturedAt,
        };
        const mergedFlags = computeAutoQualityFlags(next);
        if (mergedFlags.length) next.metricsFlags = mergedFlags;
        else delete next.metricsFlags;
        this.db.run("UPDATE lb_sites SET attributes_json = ?, updated_at = ? WHERE source_host = ?", [json(next), ts, host]);
        updatedHosts.push(host);
      }
    });
    for (const host of updatedHosts) {
      const updatedSite = this.getSite(host);
      if (updatedSite) cloudSync.pushSite(updatedSite);
    }
    return updatedHosts.length;
  }
  /** 挑出待做垃圾分体检的站点（默认优先查「可发送」主力站） */
  pendingSpamCheckHosts(options: { statuses?: string[]; limit?: number; staleDays?: number; force?: boolean; hosts?: string[] } = {}): string[] {
    const staleDays = Math.max(1, Math.floor(options.staleDays ?? 180));
    const cutoff = new Date(Date.now() - staleDays * 86_400_000).toISOString();
    const conditions = [NOT_BLACKLISTED];
    const params: Array<string | number> = [];
    if (!options.force) {
      conditions.push("(json_extract(site.attributes_json, '$.spamScoreUpdatedAt') IS NULL OR json_extract(site.attributes_json, '$.spamScoreUpdatedAt') < ?)");
      params.push(cutoff);
    }
    if (options.statuses?.length) {
      conditions.push(`site.status IN (${options.statuses.map(() => "?").join(",")})`);
      params.push(...options.statuses);
    }
    if (options.hosts?.length) {
      const normalized = [...new Set(options.hosts.map((h) => normalizeHost(h).host).filter(Boolean))];
      if (!normalized.length) return [];
      conditions.push(`site.source_host IN (${normalized.map(() => "?").join(",")})`);
      params.push(...normalized);
    }
    const limitSql = options.limit && options.limit > 0 ? " LIMIT ?" : "";
    if (options.limit && options.limit > 0) params.push(Math.floor(options.limit));
    return this.all(
      `SELECT site.source_host FROM lb_sites site
       WHERE ${conditions.join(" AND ")}
       ORDER BY CASE site.status WHEN 'workable' THEN 0 WHEN 'unexplored' THEN 1 ELSE 2 END,
         CAST(COALESCE(json_extract(site.attributes_json, '$.authorityScore'), 0) AS INTEGER) DESC,
         site.source_host${limitSql}`,
      params,
    ).map((row) => String(row.source_host));
  }
  /** 统计垃圾分体检覆盖与风险站规模（排除黑名单） */
  spamCheckStats(staleDays = 180): SpamCheckStats {
    const cutoff = new Date(Date.now() - Math.max(1, Math.floor(staleDays)) * 86_400_000).toISOString();
    const row = this.one(
      `SELECT
        SUM(CASE WHEN site.status = 'workable' THEN 1 ELSE 0 END) AS workable_total,
        SUM(CASE WHEN site.status = 'workable' AND json_extract(site.attributes_json, '$.spamScoreUpdatedAt') IS NOT NULL AND json_extract(site.attributes_json, '$.spamScoreUpdatedAt') >= ? THEN 1 ELSE 0 END) AS workable_checked,
        SUM(CASE WHEN site.status = 'workable' AND (json_extract(site.attributes_json, '$.spamScoreUpdatedAt') IS NULL OR json_extract(site.attributes_json, '$.spamScoreUpdatedAt') < ?) THEN 1 ELSE 0 END) AS workable_pending,
        SUM(CASE WHEN site.status = 'workable' AND json_extract(site.attributes_json, '$.spamScore') IS NOT NULL AND CAST(json_extract(site.attributes_json, '$.spamScore') AS INTEGER) >= ${HIGH_SPAM_SCORE_THRESHOLD} THEN 1 ELSE 0 END) AS workable_high_spam,
        SUM(CASE WHEN json_extract(site.attributes_json, '$.spamScore') IS NOT NULL THEN 1 ELSE 0 END) AS total_checked,
        SUM(CASE WHEN json_extract(site.attributes_json, '$.spamScore') IS NOT NULL AND CAST(json_extract(site.attributes_json, '$.spamScore') AS INTEGER) >= ${HIGH_SPAM_SCORE_THRESHOLD} THEN 1 ELSE 0 END) AS total_high_spam,
        SUM(CASE WHEN site.status IN ('workable','unexplored') AND ${AUTO_SKIP_RISKY_SITE_PREDICATE} THEN 1 ELSE 0 END) AS active_risky_total,
        SUM(CASE WHEN site.status = 'workable' AND ${AUTO_SKIP_RISKY_SITE_PREDICATE} THEN 1 ELSE 0 END) AS workable_risky_total
      FROM lb_sites site WHERE ${NOT_BLACKLISTED}`,
      [cutoff, cutoff],
    );
    return {
      workableTotal: Number(row?.workable_total ?? 0),
      workableChecked: Number(row?.workable_checked ?? 0),
      workablePending: Number(row?.workable_pending ?? 0),
      workableHighSpam: Number(row?.workable_high_spam ?? 0),
      totalChecked: Number(row?.total_checked ?? 0),
      totalHighSpam: Number(row?.total_high_spam ?? 0),
      activeRiskyTotal: Number(row?.active_risky_total ?? 0),
      workableRiskyTotal: Number(row?.workable_risky_total ?? 0),
    };
  }
  /** 批量持久化项目外链监控抓回的全部最新外链明细（含未命中待审的自然外链与外部外链） */
  upsertProjectBacklinks(
    projectId: string,
    rows: Array<{
      sourceHost: string;
      urlFrom: string;
      urlTo: string | null;
      title: string | null;
      anchor: string | null;
      domainRank: number | null;
      backlinkSpamScore: number | null;
      linkRel: string | null;
      isLost: boolean;
      httpStatus: number | null;
      firstSeen: string | null;
      lastSeen: string | null;
      matchedJobId: string | null;
      capturedAt: string;
    }>,
  ): number {
    if (!rows.length) return 0;
    let saved = 0;
    this.tx(() => {
      const ts = now();
      for (const row of rows) {
        if (!row.urlFrom) continue;
        this.db.run(
          `INSERT INTO lb_project_backlinks (
             id, project_id, source_host, url_from, url_to, title, anchor,
             domain_rank, backlink_spam_score, link_rel, is_lost, http_status,
             first_seen, last_seen, matched_job_id, captured_at, updated_at
           ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
           ON CONFLICT(project_id, url_from) DO UPDATE SET
             source_host = excluded.source_host,
             url_to = COALESCE(excluded.url_to, lb_project_backlinks.url_to),
             title = COALESCE(excluded.title, lb_project_backlinks.title),
             anchor = COALESCE(excluded.anchor, lb_project_backlinks.anchor),
             domain_rank = COALESCE(excluded.domain_rank, lb_project_backlinks.domain_rank),
             backlink_spam_score = COALESCE(excluded.backlink_spam_score, lb_project_backlinks.backlink_spam_score),
             link_rel = COALESCE(excluded.link_rel, lb_project_backlinks.link_rel),
             is_lost = excluded.is_lost,
             http_status = COALESCE(excluded.http_status, lb_project_backlinks.http_status),
             first_seen = COALESCE(lb_project_backlinks.first_seen, excluded.first_seen),
             last_seen = COALESCE(excluded.last_seen, lb_project_backlinks.last_seen),
             matched_job_id = COALESCE(excluded.matched_job_id, lb_project_backlinks.matched_job_id),
             updated_at = excluded.updated_at`,
          [
            randomUUID(),
            projectId,
            row.sourceHost.toLowerCase().replace(/^www\./, ""),
            row.urlFrom,
            row.urlTo,
            row.title,
            row.anchor,
            row.domainRank != null && Number.isFinite(row.domainRank) ? Math.round(row.domainRank) : null,
            row.backlinkSpamScore != null && Number.isFinite(row.backlinkSpamScore) ? Math.round(row.backlinkSpamScore) : null,
            row.linkRel,
            row.isLost ? 1 : 0,
            row.httpStatus != null && Number.isFinite(row.httpStatus) ? Math.round(row.httpStatus) : null,
            row.firstSeen,
            row.lastSeen,
            row.matchedJobId,
            row.capturedAt,
            ts,
          ],
        );
        saved++;
      }
    });
    return saved;
  }
  /** 记录每次项目外链监控的新增/丢失域名快照历史 */
  recordProjectMonitorHistory(entry: {
    projectId: string;
    targetHost: string;
    newReferringDomains: number | null;
    lostReferringDomains: number | null;
    fetchedLinks: number;
    promotedCount: number;
    outcome: string;
    checkedAt: string;
  }) {
    this.db.run(
      `INSERT INTO lb_project_monitor_history (
         id, project_id, target_host, new_referring_domains, lost_referring_domains,
         fetched_links, promoted_count, outcome, checked_at
       ) VALUES (?,?,?,?,?,?,?,?,?)`,
      [
        randomUUID(),
        entry.projectId,
        entry.targetHost,
        entry.newReferringDomains,
        entry.lostReferringDomains,
        entry.fetchedLinks,
        entry.promotedCount,
        entry.outcome,
        entry.checkedAt,
      ],
    );
    this.persist();
  }
  /** 分页查询项目外链监控已落库的全部外链明细（含汇总统计） */
  listProjectBacklinks(filter: {
    projectIds?: string[];
    search?: string;
    linkRels?: string[];
    matched?: "all" | "matched" | "organic";
    page?: number;
    pageSize?: number;
  } = {}): Page<MonitoredBacklink> & { stats: { total: number; matchedTotal: number; dofollowTotal: number; highRankTotal: number } } {
    const { page, pageSize, offset } = pageParams(filter);
    const conditions: string[] = ["1=1"];
    const params: SqlValue[] = [];
    if (filter.projectIds?.length) {
      conditions.push(`b.project_id IN (${placeholders(filter.projectIds)})`);
      params.push(...filter.projectIds);
    }
    if (filter.search?.trim()) {
      const q = like(filter.search);
      conditions.push("(b.source_host LIKE ? ESCAPE '\\' OR b.url_from LIKE ? ESCAPE '\\' OR COALESCE(b.anchor,'') LIKE ? ESCAPE '\\' OR COALESCE(b.title,'') LIKE ? ESCAPE '\\')");
      params.push(q, q, q, q);
    }
    if (filter.linkRels?.length) {
      const named = filter.linkRels.filter((r) => r !== "__none");
      const parts: string[] = [];
      if (named.length) {
        parts.push(`b.link_rel IN (${placeholders(named)})`);
        params.push(...named);
      }
      if (filter.linkRels.includes("__none")) parts.push("b.link_rel IS NULL");
      if (parts.length) conditions.push(`(${parts.join(" OR ")})`);
    }
    if (filter.matched === "matched") conditions.push("b.matched_job_id IS NOT NULL");
    else if (filter.matched === "organic") conditions.push("b.matched_job_id IS NULL");
    const where = `WHERE ${conditions.join(" AND ")}`;

    const summary = this.one(
      `SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN b.matched_job_id IS NOT NULL THEN 1 ELSE 0 END) AS matched_total,
        SUM(CASE WHEN b.link_rel = 'dofollow' THEN 1 ELSE 0 END) AS dofollow_total,
        SUM(CASE WHEN b.domain_rank IS NOT NULL AND b.domain_rank >= 20 THEN 1 ELSE 0 END) AS high_rank_total
       FROM lb_project_backlinks b ${where}`,
      params,
    );
    const total = Number(summary?.total ?? 0);
    const rows = this.all(
      `SELECT b.*, p.name AS project_name
       FROM lb_project_backlinks b
       LEFT JOIN outreach_tasks p ON p.id = b.project_id
       ${where}
       ORDER BY COALESCE(b.first_seen, b.captured_at) DESC, b.updated_at DESC
       LIMIT ? OFFSET ?`,
      [...params, pageSize, offset],
    );
    const records: MonitoredBacklink[] = rows.map((r) => ({
      id: String(r.id),
      projectId: String(r.project_id),
      projectName: str(r.project_name),
      sourceHost: String(r.source_host),
      urlFrom: String(r.url_from),
      urlTo: str(r.url_to),
      title: str(r.title),
      anchor: str(r.anchor),
      domainRank: r.domain_rank == null ? null : Number(r.domain_rank),
      backlinkSpamScore: r.backlink_spam_score == null ? null : Number(r.backlink_spam_score),
      linkRel: str(r.link_rel),
      isLost: Boolean(r.is_lost),
      httpStatus: r.http_status == null ? null : Number(r.http_status),
      firstSeen: str(r.first_seen),
      lastSeen: str(r.last_seen),
      matchedJobId: str(r.matched_job_id),
      capturedAt: String(r.captured_at),
      updatedAt: String(r.updated_at),
    }));
    return {
      records,
      total,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
      stats: {
        total,
        matchedTotal: Number(summary?.matched_total ?? 0),
        dofollowTotal: Number(summary?.dofollow_total ?? 0),
        highRankTotal: Number(summary?.high_rank_total ?? 0),
      },
    };
  }
  /** 查询项目外链监控历史记录 */
  listProjectMonitorHistory(projectId?: string, limit = 30): ProjectMonitorHistoryRow[] {
    const cap = Math.max(1, Math.min(200, Math.floor(limit)));
    const rows = projectId
      ? this.all(
          `SELECT h.*, p.name AS project_name FROM lb_project_monitor_history h
           LEFT JOIN outreach_tasks p ON p.id = h.project_id
           WHERE h.project_id = ? ORDER BY h.checked_at DESC LIMIT ?`,
          [projectId, cap],
        )
      : this.all(
          `SELECT h.*, p.name AS project_name FROM lb_project_monitor_history h
           LEFT JOIN outreach_tasks p ON p.id = h.project_id
           ORDER BY h.checked_at DESC LIMIT ?`,
          [cap],
        );
    return rows.map((r) => ({
      id: String(r.id),
      projectId: String(r.project_id),
      projectName: str(r.project_name),
      targetHost: String(r.target_host),
      newReferringDomains: r.new_referring_domains == null ? null : Number(r.new_referring_domains),
      lostReferringDomains: r.lost_referring_domains == null ? null : Number(r.lost_referring_domains),
      fetchedLinks: Number(r.fetched_links ?? 0),
      promotedCount: Number(r.promoted_count ?? 0),
      outcome: String(r.outcome),
      checkedAt: String(r.checked_at),
    }));
  }
  /** 统计当前外链库中「未探索且权重 >= minRank」的高权待探索库存数（用于自动挖链库存水位保护） */
  countHighRankUnexploredSites(minRank = 20): number {
    const row = this.one(
      `SELECT COUNT(*) AS count FROM lb_sites site
       WHERE ${NOT_BLACKLISTED}
         AND site.status = 'unexplored'
         AND json_extract(site.attributes_json, '$.authorityScore') IS NOT NULL
         AND CAST(json_extract(site.attributes_json, '$.authorityScore') AS INTEGER) >= ?`,
      [Math.max(0, Math.floor(minRank))],
    );
    return Number(row?.count ?? 0);
  }
  /** 挑出满足「可发送或权重 >= minRank」但尚未补全月自然流量的高潜站点（用于两段式按需补全） */
  pendingTrafficHosts(options: { limit?: number; minRank?: number; statuses?: string[] } = {}): string[] {
    const minRank = Math.max(0, Math.min(100, Math.floor(options.minRank ?? 20)));
    const conditions = [
      NOT_BLACKLISTED,
      "json_extract(site.attributes_json, '$.organicTraffic') IS NULL",
      `(site.status = 'workable' OR (json_extract(site.attributes_json, '$.authorityScore') IS NOT NULL AND CAST(json_extract(site.attributes_json, '$.authorityScore') AS INTEGER) >= ?))`,
    ];
    const params: Array<string | number> = [minRank];
    if (options.statuses?.length) {
      conditions.push(`site.status IN (${options.statuses.map(() => "?").join(",")})`);
      params.push(...options.statuses);
    }
    const limitSql = options.limit && options.limit > 0 ? " LIMIT ?" : "";
    if (options.limit && options.limit > 0) params.push(Math.floor(options.limit));
    return this.all(
      `SELECT site.source_host FROM lb_sites site
       WHERE ${conditions.join(" AND ")}
       ORDER BY CASE site.status WHEN 'workable' THEN 0 ELSE 1 END,
         CAST(COALESCE(json_extract(site.attributes_json, '$.authorityScore'), 0) AS INTEGER) DESC,
         site.source_host${limitSql}`,
      params,
    ).map((row) => String(row.source_host));
  }
  /** 按价值优先级（可发送 > 未探索 > 阻塞 > 不支持）挑出尚未采集或已过期的站点域名（排除黑名单）。 */
  pendingMetricsHosts(options: { limit?: number; staleDays?: number; force?: boolean; hosts?: string[]; statuses?: string[] } = {}): string[] {
    const staleDays = Math.max(1, Math.floor(options.staleDays ?? 30));
    const cutoff = new Date(Date.now() - staleDays * 86_400_000).toISOString();
    const conditions = [NOT_BLACKLISTED];
    const params: Array<string | number | null> = [];
    if (!options.force) {
      conditions.push("(json_extract(site.attributes_json, '$.metricsUpdatedAt') IS NULL OR json_extract(site.attributes_json, '$.metricsUpdatedAt') < ?)");
      params.push(cutoff);
    }
    if (options.statuses?.length) {
      conditions.push(`site.status IN (${options.statuses.map(() => "?").join(",")})`);
      params.push(...options.statuses);
    }
    if (options.hosts?.length) {
      const normalized = [...new Set(options.hosts.map((h) => normalizeHost(h).host).filter(Boolean))];
      if (!normalized.length) return [];
      conditions.push(`site.source_host IN (${normalized.map(() => "?").join(",")})`);
      params.push(...normalized);
    }
    const limitSql = options.limit && options.limit > 0 ? " LIMIT ?" : "";
    if (options.limit && options.limit > 0) params.push(Math.floor(options.limit));
    const sql = `SELECT site.source_host FROM lb_sites site
      WHERE ${conditions.join(" AND ")}
      ORDER BY CASE site.status WHEN 'workable' THEN 0 WHEN 'unexplored' THEN 1 WHEN 'blocked' THEN 2 ELSE 3 END,
        CASE WHEN json_extract(site.attributes_json, '$.metricsUpdatedAt') IS NULL THEN 0 ELSE 1 END,
        COALESCE(json_extract(site.attributes_json, '$.metricsUpdatedAt'), ''),
        site.updated_at DESC, site.source_host${limitSql}`;
    return this.all(sql, params).map((row) => String(row.source_host));
  }
  /** 全库权重/流量指标补全覆盖率与 AS 区间分布聚合统计（已排除黑名单）。 */
  metricsStats(staleDays = 30) {
    const cutoff = new Date(Date.now() - Math.max(1, Math.floor(staleDays)) * 86_400_000).toISOString();
    const row = this.one(
      `SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN json_extract(site.attributes_json, '$.metricsUpdatedAt') IS NOT NULL THEN 1 ELSE 0 END) AS enriched,
        SUM(CASE WHEN json_extract(site.attributes_json, '$.metricsUpdatedAt') IS NULL OR json_extract(site.attributes_json, '$.metricsUpdatedAt') < ? THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN site.status IN ('workable','unexplored') AND (json_extract(site.attributes_json, '$.metricsUpdatedAt') IS NULL OR json_extract(site.attributes_json, '$.metricsUpdatedAt') < ?) THEN 1 ELSE 0 END) AS pending_active,
        SUM(CASE WHEN site.status = 'unexplored' AND json_extract(site.attributes_json, '$.authorityScore') IS NOT NULL AND CAST(json_extract(site.attributes_json, '$.authorityScore') AS INTEGER) >= 20 THEN 1 ELSE 0 END) AS high_rank_unexplored,
        SUM(CASE WHEN CAST(COALESCE(json_extract(site.attributes_json, '$.authorityScore'), -1) AS INTEGER) >= 30 THEN 1 ELSE 0 END) AS high_authority,
        SUM(CASE WHEN json_array_length(json_extract(site.attributes_json, '$.metricsFlags')) > 0 THEN 1 ELSE 0 END) AS flagged,
        SUM(CASE WHEN json_extract(site.attributes_json, '$.authorityScore') IS NOT NULL AND CAST(json_extract(site.attributes_json, '$.authorityScore') AS INTEGER) >= 50 THEN 1 ELSE 0 END) AS as_50_plus,
        SUM(CASE WHEN json_extract(site.attributes_json, '$.authorityScore') IS NOT NULL AND CAST(json_extract(site.attributes_json, '$.authorityScore') AS INTEGER) BETWEEN 30 AND 49 THEN 1 ELSE 0 END) AS as_30_49,
        SUM(CASE WHEN json_extract(site.attributes_json, '$.authorityScore') IS NOT NULL AND CAST(json_extract(site.attributes_json, '$.authorityScore') AS INTEGER) BETWEEN 15 AND 29 THEN 1 ELSE 0 END) AS as_15_29,
        SUM(CASE WHEN json_extract(site.attributes_json, '$.authorityScore') IS NOT NULL AND CAST(json_extract(site.attributes_json, '$.authorityScore') AS INTEGER) < 15 THEN 1 ELSE 0 END) AS as_under_15
      FROM lb_sites site WHERE ${NOT_BLACKLISTED}`,
      [cutoff, cutoff],
    );
    const total = Number(row?.total ?? 0);
    const as50Plus = Number(row?.as_50_plus ?? 0);
    const as30To49 = Number(row?.as_30_49 ?? 0);
    const as15To29 = Number(row?.as_15_29 ?? 0);
    const asUnder15 = Number(row?.as_under_15 ?? 0);
    return {
      total,
      enriched: Number(row?.enriched ?? 0),
      pending: Number(row?.pending ?? 0),
      pendingActive: Number(row?.pending_active ?? 0),
      highRankUnexplored: Number(row?.high_rank_unexplored ?? 0),
      highAuthority: Number(row?.high_authority ?? 0),
      flagged: Number(row?.flagged ?? 0),
      asBuckets: {
        as50Plus,
        as30To49,
        as15To29,
        asUnder15,
        unknown: Math.max(0, total - as50Plus - as30To49 - as15To29 - asUnder15),
      },
    };
  }
  // ---------- 三步自动挖链（种子池 + 反链交集 + 自动晋升入库） ----------
  upsertMineSeeds(
    seeds: Array<{
      domain: string;
      url: string;
      source: "devto" | "showhn" | "manual" | "project_competitor";
      sourceArticleUrl?: string | null;
      anchorText?: string | null;
      authorityScore?: number | null;
    }>,
  ): { added: number; total: number } {
    let added = 0;
    this.tx(() => {
      const ts = now();
      for (const seed of seeds) {
        const domain = seed.domain.trim().toLowerCase().replace(/^www\./, "");
        if (!domain) continue;
        const asVal =
          seed.authorityScore != null && Number.isFinite(seed.authorityScore)
            ? Math.max(-1, Math.min(100, Math.round(seed.authorityScore)))
            : null;
        const exists = this.one("SELECT status, source, authority_score FROM lb_mine_seeds WHERE domain = ?", [domain]);
        if (exists) {
          if ((seed.source === "manual" || seed.source === "project_competitor") && exists.status === "skipped" && seed.source === "manual") {
            this.db.run("UPDATE lb_mine_seeds SET status = 'pending', source = 'manual' WHERE domain = ?", [domain]);
          } else if (seed.source === "project_competitor" && exists.source !== "manual" && exists.source !== "project_competitor") {
            this.db.run("UPDATE lb_mine_seeds SET source = 'project_competitor' WHERE domain = ?", [domain]);
          }
          if (asVal != null && exists.authority_score == null) {
            this.db.run("UPDATE lb_mine_seeds SET authority_score = ? WHERE domain = ?", [asVal, domain]);
          }
          continue;
        }
        this.db.run(
          "INSERT INTO lb_mine_seeds (domain, url, source, source_article_url, anchor_text, authority_score, status, backlinks_found, created_at) VALUES (?, ?, ?, ?, ?, ?, 'pending', 0, ?)",
          [domain, seed.url, seed.source, seed.sourceArticleUrl ?? null, seed.anchorText ?? null, asVal, ts],
        );
        added++;
      }
    });
    const total = Number(this.one("SELECT COUNT(*) c FROM lb_mine_seeds")?.c ?? 0);
    return { added, total };
  }
  /** 将云端已知的种子状态（其他节点已查过/已预筛/已跳过）合并进本地种子池，避免重复预筛与重复反查。 */
  syncCloudSeedStates(
    items: Array<{
      domain: string;
      status?: string;
      authorityScore?: number | null;
      lastMinedAt?: string | null;
      reason?: string;
    }>,
  ) {
    if (!items.length) return;
    this.tx(() => {
      const ts = now();
      for (const item of items) {
        const domain = item.domain.trim().toLowerCase().replace(/^www\./, "");
        if (!domain) continue;
        const exists = this.one("SELECT status, authority_score, last_mined_at FROM lb_mine_seeds WHERE domain = ?", [domain]);
        const asVal =
          item.authorityScore != null && Number.isFinite(item.authorityScore)
            ? Math.max(-1, Math.min(100, Math.round(item.authorityScore)))
            : null;
        if (!exists) {
          const st = item.status === "mined" || item.status === "skipped" ? item.status : "pending";
          this.db.run(
            "INSERT OR IGNORE INTO lb_mine_seeds (domain, url, source, authority_score, status, backlinks_found, last_mined_at, created_at) VALUES (?, ?, 'devto', ?, ?, 0, ?, ?)",
            [domain, `https://${domain}/`, asVal, st, item.lastMinedAt ?? (st === "pending" ? null : ts), ts],
          );
          continue;
        }
        if (asVal != null && exists.authority_score == null) {
          this.db.run("UPDATE lb_mine_seeds SET authority_score = ? WHERE domain = ?", [asVal, domain]);
        }
        if (item.status === "mined" || item.reason === "recently_mined") {
          const minedAt = item.lastMinedAt ?? ts;
          if (!exists.last_mined_at || String(minedAt) > String(exists.last_mined_at)) {
            this.db.run("UPDATE lb_mine_seeds SET status = 'mined', last_mined_at = ? WHERE domain = ?", [minedAt, domain]);
          }
        } else if (item.status === "skipped" || item.reason === "skipped") {
          if (exists.status === "pending") {
            this.db.run("UPDATE lb_mine_seeds SET status = 'skipped', last_mined_at = COALESCE(last_mined_at, ?) WHERE domain = ?", [ts, domain]);
          }
        }
      }
    });
  }
  /** 将云端跨用户交集新晋升的站点落地到本地库并打上标签（不重复推送云端）。 */
  applyCloudPromotedSites(
    items: Array<{
      host: string;
      entryUrl: string;
      title?: string | null;
      seedCount: number;
      authorityScore: number | null;
      linkRel?: string | null;
    }>,
    excludeHost?: (host: string, entryUrl: string) => boolean,
  ): Array<{ host: string; seedCount: number; authorityScore: number | null; entryUrl: string }> {
    const applied: Array<{ host: string; seedCount: number; authorityScore: number | null; entryUrl: string }> = [];
    const ts = now();
    for (const item of items) {
      let normalized: { host: string; url: string };
      try {
        normalized = normalizeHost(item.entryUrl || `https://${item.host}/`);
      } catch {
        continue;
      }
      if (excludeHost?.(normalized.host, normalized.url)) continue;
      if (this.getSite(normalized.host) || this.isBlacklisted(normalized.host)) continue;
      const attrs: SiteAttributes = {
        ...(item.authorityScore != null && Number.isFinite(item.authorityScore) ? { authorityScore: Math.round(item.authorityScore) } : {}),
        ...(item.linkRel && ["dofollow", "nofollow", "ugc", "sponsored"].includes(item.linkRel)
          ? { linkRel: item.linkRel as SiteAttributes["linkRel"] }
          : {}),
      };
      const title = item.title?.trim() ? item.title.trim().slice(0, 180) : null;
      this.tx(() => {
        this.db.run(
          "INSERT OR IGNORE INTO lb_sites (source_host, entry_url, title, attributes_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
          [normalized.host, normalized.url, title, json(attrs), ts, ts],
        );
      });
      const site = this.getSite(normalized.host);
      if (!site) continue;
      try {
        this.tags.addSiteTag(normalized.host, { dimension: "site_type", name: "竞品反链挖掘" });
      } catch {
        /* ignore tagging errors */
      }
      applied.push({
        host: normalized.host,
        seedCount: item.seedCount,
        authorityScore: item.authorityScore,
        entryUrl: normalized.url,
      });
    }
    return applied;
  }
  pendingMineSeeds(limit = 20, staleDays = 30): Array<{ domain: string; url: string; source: string }> {
    const cutoff = new Date(Date.now() - Math.max(1, Math.floor(staleDays)) * 86_400_000).toISOString();
    // 新种子优先（手动 > 项目竞品 > 公共源；AS 10~35 活跃中小工具站排最前）；过期老种子仅对高产出老种子做增量复查
    return this.all(
      `SELECT domain, url, source FROM lb_mine_seeds
       WHERE status = 'pending'
          OR (
            status = 'mined'
            AND (last_mined_at IS NULL OR last_mined_at < ?)
            AND COALESCE(backlinks_found, 0) > 0
            AND EXISTS (
              SELECT 1 FROM lb_mine_referrers r
              WHERE r.seed_domain = lb_mine_seeds.domain
                AND COALESCE(r.authority_score, 0) >= 10
            )
          )
       ORDER BY CASE source WHEN 'manual' THEN 0 WHEN 'project_competitor' THEN 1 ELSE 2 END,
                CASE status WHEN 'pending' THEN 0 ELSE 1 END,
                CASE
                  WHEN authority_score BETWEEN 10 AND 35 THEN 0
                  WHEN authority_score IS NULL THEN 1
                  ELSE 2
                END,
                COALESCE(last_mined_at, ''), created_at DESC
       LIMIT ?`,
      [cutoff, Math.max(1, Math.floor(limit))],
    ).map((r) => ({ domain: String(r.domain), url: String(r.url), source: String(r.source) }));
  }
  markMineSeed(domain: string, status: "mined" | "skipped", backlinksFound = 0) {
    const clean = domain.trim().toLowerCase().replace(/^www\./, "");
    this.tx(() => {
      this.db.run(
        "UPDATE lb_mine_seeds SET status = ?, backlinks_found = ?, last_mined_at = ? WHERE domain = ?",
        [status, Math.max(0, Math.floor(backlinksFound)), now(), clean],
      );
    });
  }
  listUncheckedPendingMineSeeds(limit = 50): Array<{ domain: string; source: string }> {
    return this.all(
      `SELECT domain, source FROM lb_mine_seeds
       WHERE status = 'pending' AND authority_score IS NULL
       ORDER BY CASE source WHEN 'manual' THEN 0 WHEN 'project_competitor' THEN 1 ELSE 2 END, created_at DESC
       LIMIT ?`,
      [Math.max(1, Math.min(200, Math.floor(limit)))],
    ).map((r) => ({ domain: String(r.domain), source: String(r.source) }));
  }
  updateMineSeedMetrics(items: Array<{ domain: string; authorityScore: number | null; status?: "pending" | "skipped" }>) {
    if (!items.length) return;
    this.tx(() => {
      const ts = now();
      for (const item of items) {
        const clean = item.domain.trim().toLowerCase().replace(/^www\./, "");
        if (!clean) continue;
        const asVal = item.authorityScore != null && Number.isFinite(item.authorityScore)
          ? Math.max(0, Math.round(item.authorityScore))
          : -1;
        if (item.status === "skipped") {
          this.db.run(
            "UPDATE lb_mine_seeds SET authority_score = ?, status = 'skipped', last_mined_at = ? WHERE domain = ?",
            [asVal, ts, clean],
          );
        } else {
          this.db.run(
            "UPDATE lb_mine_seeds SET authority_score = ? WHERE domain = ?",
            [asVal, clean],
          );
        }
      }
    });
  }
  purgePendingMineSeeds(predicate: (domain: string, source: string) => boolean): { skipped: number; domains: string[] } {
    const rows = this.all("SELECT domain, source FROM lb_mine_seeds WHERE status = 'pending'");
    const matched: string[] = [];
    for (const r of rows) {
      const domain = String(r.domain);
      const source = String(r.source);
      if (predicate(domain, source)) matched.push(domain);
    }
    if (matched.length) {
      this.tx(() => {
        const ts = now();
        for (const domain of matched) {
          this.db.run("UPDATE lb_mine_seeds SET status = 'skipped', last_mined_at = ? WHERE domain = ?", [ts, domain]);
        }
      });
    }
    return { skipped: matched.length, domains: matched };
  }
  recordMineReferrers(
    seedDomain: string,
    rows: Array<{
      referrerHost: string;
      sourceUrl: string;
      sourceTitle?: string | null;
      targetUrl?: string | null;
      anchorText?: string | null;
      authorityScore?: number | null;
      linkRel?: string | null;
      lang?: string | null;
    }>,
  ): number {
    if (!rows.length) return 0;
    const cleanSeed = seedDomain.trim().toLowerCase().replace(/^www\./, "");
    let inserted = 0;
    this.tx(() => {
      const ts = now();
      for (const row of rows) {
        const host = row.referrerHost.trim().toLowerCase().replace(/^www\./, "");
        if (!host || host === cleanSeed) continue;
        this.db.run(
          `INSERT INTO lb_mine_referrers (referrer_host, seed_domain, source_url, source_title, target_url, anchor_text, authority_score, link_rel, lang, first_seen_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(referrer_host, seed_domain) DO UPDATE SET
             source_url = CASE WHEN COALESCE(excluded.authority_score, 0) > COALESCE(lb_mine_referrers.authority_score, 0) THEN excluded.source_url ELSE lb_mine_referrers.source_url END,
             authority_score = MAX(COALESCE(lb_mine_referrers.authority_score, 0), COALESCE(excluded.authority_score, 0)),
             link_rel = COALESCE(excluded.link_rel, lb_mine_referrers.link_rel)`,
          [
            host,
            cleanSeed,
            row.sourceUrl,
            row.sourceTitle?.slice(0, 200) ?? null,
            row.targetUrl ?? null,
            row.anchorText?.slice(0, 120) ?? null,
            row.authorityScore != null && Number.isFinite(row.authorityScore) ? Math.round(row.authorityScore) : null,
            row.linkRel ?? null,
            row.lang ?? null,
            ts,
          ],
        );
        inserted++;
      }
    });
    return inserted;
  }
  /** 将达到交集门槛（被 >= minSeedCount 家种子站共同引用）且满足最低 AS 的新站自动晋升写入 lb_sites；传 syncCloud=false 时由调用方完成预筛打标再打包上传。 */
  promoteMineCandidates(options: {
    minSeedCount: number;
    minAuthorityScore: number;
    limit?: number;
    excludeHost?: (host: string, entryUrl: string) => boolean;
    syncCloud?: boolean;
  }): Array<{ host: string; seedCount: number; authorityScore: number | null; entryUrl: string }> {
    const minSeeds = Math.max(2, Math.floor(options.minSeedCount));
    const minAs = Math.max(0, Math.floor(options.minAuthorityScore));
    const cap = Math.max(1, Math.min(500, Math.floor(options.limit ?? 200)));
    const queryCap = Math.min(500, cap * 2);
    const candidates = this.all(
      `SELECT
        r.referrer_host,
        COUNT(DISTINCT r.seed_domain) AS seed_count,
        MAX(r.authority_score) AS max_as,
        (SELECT r2.source_url FROM lb_mine_referrers r2 WHERE r2.referrer_host = r.referrer_host ORDER BY COALESCE(r2.authority_score, 0) DESC, r2.first_seen_at DESC LIMIT 1) AS best_url,
        (SELECT r2.source_title FROM lb_mine_referrers r2 WHERE r2.referrer_host = r.referrer_host ORDER BY COALESCE(r2.authority_score, 0) DESC, r2.first_seen_at DESC LIMIT 1) AS best_title,
        (SELECT r2.link_rel FROM lb_mine_referrers r2 WHERE r2.referrer_host = r.referrer_host ORDER BY CASE r2.link_rel WHEN 'dofollow' THEN 0 ELSE 1 END, COALESCE(r2.authority_score, 0) DESC LIMIT 1) AS best_rel
      FROM lb_mine_referrers r
      WHERE NOT EXISTS (SELECT 1 FROM lb_sites s WHERE s.source_host = r.referrer_host)
        AND ${notBlacklisted("r.referrer_host")}
      GROUP BY r.referrer_host
      HAVING COUNT(DISTINCT r.seed_domain) >= ?
        AND (? = 0 OR COALESCE(MAX(r.authority_score), 0) >= ?)
      ORDER BY seed_count DESC, COALESCE(max_as, 0) DESC, r.referrer_host
      LIMIT ?`,
      [minSeeds, minAs, minAs, queryCap],
    );
    const promoted: Array<{ host: string; seedCount: number; authorityScore: number | null; entryUrl: string }> = [];
    const ts = now();
    for (const row of candidates) {
      if (promoted.length >= cap) break;
      const rawHost = String(row.referrer_host);
      const bestUrl = String(row.best_url || `https://${rawHost}/`);
      let normalized: { host: string; url: string };
      try {
        normalized = normalizeHost(bestUrl);
      } catch {
        continue;
      }
      if (options.excludeHost?.(normalized.host, normalized.url)) continue;
      if (this.getSite(normalized.host) || this.isBlacklisted(normalized.host)) continue;
      const maxAs = row.max_as != null ? Number(row.max_as) : null;
      const rel = typeof row.best_rel === "string" && ["dofollow", "nofollow", "ugc", "sponsored"].includes(row.best_rel) ? row.best_rel : undefined;
      const attrs: SiteAttributes = {
        ...(maxAs != null ? { authorityScore: Math.round(maxAs) } : {}),
        ...(rel ? { linkRel: rel as SiteAttributes["linkRel"] } : {}),
      };
      const title = typeof row.best_title === "string" && row.best_title.trim() ? row.best_title.trim().slice(0, 180) : null;
      this.tx(() => {
        this.db.run(
          "INSERT OR IGNORE INTO lb_sites (source_host, entry_url, title, attributes_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
          [normalized.host, normalized.url, title, json(attrs), ts, ts],
        );
      });
      const site = this.getSite(normalized.host);
      if (!site) continue;
      try {
        this.tags.addSiteTag(normalized.host, { dimension: "site_type", name: "竞品反链挖掘" });
        if (options.syncCloud !== false) {
          cloudSync.pushSiteTag(normalized.host, "site_type", "竞品反链挖掘", "manual", null);
        }
      } catch {
        /* ignore tagging errors */
      }
      if (options.syncCloud !== false) cloudSync.pushSite(site);
      promoted.push({
        host: normalized.host,
        seedCount: Number(row.seed_count),
        authorityScore: maxAs,
        entryUrl: normalized.url,
      });
    }
    return promoted;
  }
  mineStats(minSeedCount = 3) {
    const seedRow = this.one(
      `SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
        SUM(CASE WHEN status = 'mined' THEN 1 ELSE 0 END) AS mined,
        SUM(CASE WHEN source = 'manual' THEN 1 ELSE 0 END) AS manual_count,
        SUM(CASE WHEN source = 'project_competitor' THEN 1 ELSE 0 END) AS project_competitor_count
      FROM lb_mine_seeds`,
    );
    const refRow = this.one("SELECT COUNT(*) AS pairs, COUNT(DISTINCT referrer_host) AS unique_hosts FROM lb_mine_referrers");
    const readyRow = this.one(
      `SELECT COUNT(*) AS c FROM (
        SELECT referrer_host FROM lb_mine_referrers GROUP BY referrer_host HAVING COUNT(DISTINCT seed_domain) >= ?
      )`,
      [Math.max(2, Math.floor(minSeedCount))],
    );
    const taggedRow = this.one(
      `SELECT COUNT(*) AS c FROM lb_site_tags st
       JOIN lb_tags t ON t.id = st.tag_id
       JOIN lb_sites site ON site.source_host = st.source_host
       WHERE t.name = '竞品反链挖掘' AND st.state = 'active' AND ${NOT_BLACKLISTED}`,
    );
    const recentSeeds = this.all(
      "SELECT domain, source, status, backlinks_found, last_mined_at FROM lb_mine_seeds ORDER BY COALESCE(last_mined_at, created_at) DESC LIMIT 8",
    ).map((r) => ({
      domain: String(r.domain),
      source: String(r.source),
      status: String(r.status),
      backlinksFound: Number(r.backlinks_found ?? 0),
      lastMinedAt: r.last_mined_at ? String(r.last_mined_at) : null,
    }));
    const topIntersections = this.all(
      `SELECT r.referrer_host, COUNT(DISTINCT r.seed_domain) AS seed_count, MAX(r.authority_score) AS max_as,
        EXISTS (SELECT 1 FROM lb_sites s WHERE s.source_host = r.referrer_host) AS in_library
       FROM lb_mine_referrers r
       GROUP BY r.referrer_host
       HAVING COUNT(DISTINCT r.seed_domain) >= 2
       ORDER BY seed_count DESC, COALESCE(max_as, 0) DESC
       LIMIT 10`,
    ).map((r) => ({
      host: String(r.referrer_host),
      seedCount: Number(r.seed_count),
      authorityScore: r.max_as != null ? Number(r.max_as) : null,
      inLibrary: Boolean(r.in_library),
    }));
    // 近 14 天每日统计：新发现种子、已反查种子、新挖掘入库站点（按北京时间 YYYY-MM-DD 聚合）
    const dayMap = new Map<string, { date: string; seedsAdded: number; seedsMined: number; sitesPromoted: number }>();
    const ensureDay = (d: string) => {
      let item = dayMap.get(d);
      if (!item) {
        item = { date: d, seedsAdded: 0, seedsMined: 0, sitesPromoted: 0 };
        dayMap.set(d, item);
      }
      return item;
    };
    const sinceIso = new Date(Date.now() - 14 * 86_400_000).toISOString();
    for (const r of this.all(
      "SELECT substr(datetime(created_at, '+8 hours'), 1, 10) AS d, COUNT(*) AS c FROM lb_mine_seeds WHERE created_at >= ? GROUP BY d",
      [sinceIso],
    )) {
      if (r.d) ensureDay(String(r.d)).seedsAdded = Number(r.c ?? 0);
    }
    for (const r of this.all(
      "SELECT substr(datetime(last_mined_at, '+8 hours'), 1, 10) AS d, COUNT(*) AS c FROM lb_mine_seeds WHERE status = 'mined' AND last_mined_at >= ? GROUP BY d",
      [sinceIso],
    )) {
      if (r.d) ensureDay(String(r.d)).seedsMined = Number(r.c ?? 0);
    }
    for (const r of this.all(
      `SELECT substr(datetime(site.created_at, '+8 hours'), 1, 10) AS d, COUNT(*) AS c
       FROM lb_site_tags st
       JOIN lb_tags t ON t.id = st.tag_id
       JOIN lb_sites site ON site.source_host = st.source_host
       WHERE t.name = '竞品反链挖掘' AND st.state = 'active' AND site.created_at >= ? AND ${NOT_BLACKLISTED}
       GROUP BY d`,
      [sinceIso],
    )) {
      if (r.d) ensureDay(String(r.d)).sitesPromoted = Number(r.c ?? 0);
    }
    const dailyHistory = [...dayMap.values()].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 14);
    return {
      totalSeeds: Number(seedRow?.total ?? 0),
      pendingSeeds: Number(seedRow?.pending ?? 0),
      minedSeeds: Number(seedRow?.mined ?? 0),
      manualSeeds: Number(seedRow?.manual_count ?? 0),
      projectCompetitorSeeds: Number(seedRow?.project_competitor_count ?? 0),
      referrerPairs: Number(refRow?.pairs ?? 0),
      uniqueReferrers: Number(refRow?.unique_hosts ?? 0),
      intersectionHosts: Number(readyRow?.c ?? 0),
      promotedTotal: Number(taggedRow?.c ?? 0),
      recentSeeds,
      topIntersections,
      dailyHistory,
    };
  }
  linkTypes(): string[] {
    const names = new Set(this.all("SELECT name FROM backlink_link_type_tags ORDER BY id").map((row) => String(row.name)));
    for (const row of this.all("SELECT DISTINCT link_type FROM lb_sites WHERE link_type IS NOT NULL")) names.add(String(row.link_type));
    return [...names];
  }
  isBlacklisted(host: string) {
    return Boolean(this.one(`SELECT 1 WHERE NOT ${notBlacklisted("?")}`, [host]));
  }

  // ---------- playbooks ----------
  private playbook(row: Row): Playbook {
    return {
      id: Number(row.id), sourceHost: String(row.source_host), version: Number(row.version), aiNotes: String(row.ai_notes ?? ""),
      humanGuidance: String(row.human_guidance ?? ""), author: row.author as Playbook["author"], changeNote: str(row.change_note), createdAt: String(row.created_at),
    };
  }
  private insertPlaybook(host: string, aiNotes: string, humanGuidance: string, author: Playbook["author"], changeNote: string | null) {
    const version = Number(this.one("SELECT MAX(version) v FROM lb_playbooks WHERE source_host = ?", [host])?.v ?? 0) + 1;
    this.db.run("INSERT INTO lb_playbooks (source_host,version,ai_notes,human_guidance,author,change_note,created_at) VALUES (?,?,?,?,?,?,?)", [host, version, aiNotes, humanGuidance, author, changeNote, now()]);
  }
  /** Adds a section to the AI notes without touching human guidance. */
  appendAiNote(host: string, note: string, changeNote: string) {
    const current = this.getPlaybook(host);
    if (current?.aiNotes.includes(note)) return current;
    return this.savePlaybook(host, { aiNotes: [current?.aiNotes, note].filter(Boolean).join("\n\n"), author: "ai", changeNote });
  }
  getPlaybook(host: string): Playbook | null {
    const row = this.one("SELECT * FROM lb_playbooks WHERE source_host = ? ORDER BY version DESC LIMIT 1", [normalizeHost(host).host]);
    return row ? this.playbook(row) : null;
  }
  getLatestHumanGuidanceAt(host: string): string | null {
    const row = this.one(
      "SELECT created_at FROM lb_playbooks WHERE source_host = ? AND author = 'human' AND TRIM(human_guidance) <> '' ORDER BY version DESC LIMIT 1",
      [normalizeHost(host).host],
    );
    return row ? String(row.created_at) : null;
  }
  listPlaybookVersions(host: string): Playbook[] {
    return this.all("SELECT * FROM lb_playbooks WHERE source_host = ? ORDER BY version DESC LIMIT 50", [normalizeHost(host).host]).map((row) => this.playbook(row));
  }
  /** Each save is a new version. AI saves never touch human guidance; human saves may edit both. */
  savePlaybook(host: string, input: { aiNotes?: string; humanGuidance?: string; author: "ai" | "human"; changeNote?: string | null }): Playbook {
    const { host: sourceHost } = normalizeHost(host);
    const current = this.getPlaybook(sourceHost);
    const aiNotes = input.aiNotes ?? current?.aiNotes ?? "";
    const humanGuidance = input.author === "ai" ? current?.humanGuidance ?? "" : input.humanGuidance ?? current?.humanGuidance ?? "";
    if (current && current.aiNotes === aiNotes && current.humanGuidance === humanGuidance) return current;
    if (aiNotes.length > 20000 || humanGuidance.length > 20000) throw new Error("笔记过长（上限 20000 字）");
    this.tx(() => this.insertPlaybook(sourceHost, aiNotes, humanGuidance, input.author, input.changeNote ?? null));
    const saved = this.getPlaybook(sourceHost)!;
    cloudSync.pushPlaybook(saved);
    return saved;
  }

  // ---------- 点击方案 ----------
  listClickSchemes(filter: { siteHost?: string | null; projectId?: string | null; enabledOnly?: boolean } = {}): ClickScheme[] {
    const where: string[] = [];
    const params: SqlValue[] = [];
    if (filter.siteHost) { where.push("(site_host IS NULL OR site_host = ?)"); params.push(normalizeHost(filter.siteHost).host); }
    if (filter.projectId) { where.push("(project_id IS NULL OR project_id = ?)"); params.push(filter.projectId); }
    if (filter.enabledOnly) where.push("enabled = 1");
    const sql = `SELECT * FROM lb_click_schemes${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT 500`;
    return this.all(sql, params).map((row) => this.clickScheme(row));
  }
  getClickScheme(id: number): ClickScheme | null {
    const row = this.one("SELECT * FROM lb_click_schemes WHERE id = ?", [id]);
    return row ? this.clickScheme(row) : null;
  }
  saveClickScheme(input: Partial<ClickScheme> & { name: string; anchorPng: string }): ClickScheme {
    const nowAt = now();
    const host = input.siteHost ? normalizeHost(input.siteHost).host : null;
    if (input.id) {
      const current = this.getClickScheme(input.id);
      if (!current) throw new Error("方案不存在");
      this.db.run(
        `UPDATE lb_click_schemes SET name=?, site_host=?, project_id=?, match_kind=?, match_reason=?, anchor_png=?, anchor_scale=?,
         secondary_png=?, success_png=?, anchor_disappear=?, target_disappear=?, roi_json=?, min_score=?, offset_x=?, offset_y=?, action=?, enabled=?, updated_at=? WHERE id=?`,
        [
          input.name, host, input.projectId ?? current.projectId, input.matchKind ?? current.matchKind, input.matchReason ?? current.matchReason,
          input.anchorPng, input.anchorScale ?? current.anchorScale, input.secondaryPng ?? current.secondaryPng,
          input.successPng ?? current.successPng,
          (input.anchorDisappear ?? current.anchorDisappear) ? 1 : 0,
          (input.targetDisappear ?? current.targetDisappear) ? 1 : 0,
          input.roi ? json(input.roi) : current.roi ? json(current.roi) : null,
          input.minScore ?? current.minScore, input.offsetX ?? current.offsetX, input.offsetY ?? current.offsetY,
          input.action ?? current.action, input.enabled === false ? 0 : 1, nowAt, input.id,
        ],
      );
      this.persist();
      return this.getClickScheme(input.id)!;
    }
    this.db.run(
      `INSERT INTO lb_click_schemes (name,site_host,project_id,match_kind,match_reason,anchor_png,anchor_scale,secondary_png,
        success_png,anchor_disappear,target_disappear,roi_json,min_score,offset_x,offset_y,action,enabled,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      [
        input.name, host, input.projectId ?? null, input.matchKind ?? null, input.matchReason ?? null,
        input.anchorPng, input.anchorScale ?? 1, input.secondaryPng ?? null,
        input.successPng ?? null, input.anchorDisappear ? 1 : 0, input.targetDisappear ? 1 : 0,
        input.roi ? json(input.roi) : null, input.minScore ?? 0.72, input.offsetX ?? 0, input.offsetY ?? 0,
        input.action ?? "click", input.enabled === false ? 0 : 1, nowAt, nowAt,
      ],
    );
    this.persist();
    const created = this.all("SELECT * FROM lb_click_schemes ORDER BY id DESC LIMIT 1")[0];
    return this.clickScheme(created);
  }
  deleteClickScheme(id: number) {
    this.db.run("DELETE FROM lb_click_schemes WHERE id = ?", [id]);
    this.persist();
  }
  recordClickSchemeResult(id: number, ok: boolean) {
    this.db.run(
      `UPDATE lb_click_schemes SET last_used_at = ?, success_count = success_count + ?, fail_count = fail_count + ? WHERE id = ?`,
      [now(), ok ? 1 : 0, ok ? 0 : 1, id],
    );
    this.persist();
  }
  private clickScheme(row: Row): ClickScheme {
    return {
      id: Number(row.id),
      name: String(row.name),
      siteHost: str(row.site_host),
      projectId: str(row.project_id),
      matchKind: str(row.match_kind),
      matchReason: str(row.match_reason),
      anchorPng: String(row.anchor_png),
      anchorScale: Number(row.anchor_scale ?? 1),
      secondaryPng: str(row.secondary_png),
      successPng: str(row.success_png),
      anchorDisappear: Number(row.anchor_disappear ?? 0) === 1,
      targetDisappear: Number(row.target_disappear ?? 0) === 1,
      roi: parse(row.roi_json, null as ClickScheme["roi"]),
      minScore: Number(row.min_score ?? 0.72),
      offsetX: Number(row.offset_x ?? 0),
      offsetY: Number(row.offset_y ?? 0),
      action: (str(row.action) as ClickScheme["action"]) ?? "click",
      enabled: Number(row.enabled ?? 1) === 1,
      createdAt: String(row.created_at ?? ""),
      updatedAt: String(row.updated_at ?? ""),
      lastUsedAt: str(row.last_used_at),
      successCount: Number(row.success_count ?? 0),
      failCount: Number(row.fail_count ?? 0),
    };
  }

  // ---------- accounts ----------
  getAccount(siteUrl: string) {
    const row = this.one("SELECT * FROM lb_accounts WHERE domain = ?", [accountDomain(siteUrl)]);
    return row ? { domain: String(row.domain), email: String(row.email), passwordCipher: str(row.password_cipher), method: row.method as "google" | "email_password", status: row.status as "pending" | "verified" | "rejected", note: str(row.note) } : null;
  }
  saveAccount(siteUrl: string, account: { email: string; passwordCipher?: string | null; method: "google" | "email_password"; status: "pending" | "verified" | "rejected"; note?: string | null }) {
    const current = this.getAccount(siteUrl);
    this.tx(() => {
      this.db.run(`INSERT INTO lb_accounts (domain,email,password_cipher,method,status,note,updated_at) VALUES (?,?,?,?,?,?,?)
        ON CONFLICT(domain) DO UPDATE SET email=excluded.email,password_cipher=excluded.password_cipher,method=excluded.method,status=excluded.status,note=excluded.note,updated_at=excluded.updated_at`,
      [accountDomain(siteUrl), account.email, account.passwordCipher === undefined ? current?.passwordCipher ?? null : account.passwordCipher, account.method, account.status, account.note ?? null, now()]);
    });
  }

  // ---------- batches & jobs ----------
  private job(row: Row): Job {
    const snapshot = parse<Project | null>(row.project_snapshot_json, null);
    return {
      id: String(row.id), linkRel: str(row.link_rel), siteLinkType: str(row.site_link_type), batchId: String(row.batch_id), kind: row.kind as JobKind, projectId: str(row.project_id),
      projectName: snapshot?.name ?? str(row.project_name), sourceHost: String(row.source_host), entryUrl: String(row.entry_url),
      status: row.status as JobStatus, stage: String(row.stage ?? ""), blockCode: str(row.block_code) as BlockCode | null, reason: str(row.reason),
      attempts: Number(row.attempts ?? 0), resultUrl: str(row.result_url), submissionIntentAt: str(row.submission_intent_at),
      submittedAt: str(row.submitted_at), liveAt: str(row.live_at), nextCheckAt: str(row.next_check_at),
      content: parse(row.content_json, null), screenshot: Boolean(row.screenshot), createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    };
  }
  /** 批量为任务列表补齐单任务模型调用与费用信息，避免 N+1 查询 */
  private attachJobUsage(jobs: Job[]): Job[] {
    if (!jobs.length) return jobs;
    const ids = jobs.map((j) => j.id);
    const usageMap = new Map<string, JobUsage>();
    // 分块避免超长 IN 参数列表
    for (let i = 0; i < ids.length; i += 400) {
      const chunk = ids.slice(i, i + 400);
      const rows = this.all(
        `SELECT job_id, COUNT(*) calls, COALESCE(SUM(cache_hit),0) hit, COALESCE(SUM(cache_miss),0) miss, COALESCE(SUM(output),0) output
         FROM lb_model_usage
         WHERE job_id IN (${placeholders(chunk)})
         GROUP BY job_id`,
        chunk,
      );
      for (const row of rows) {
        const calls = Number(row.calls);
        const hit = Number(row.hit);
        const miss = Number(row.miss);
        const output = Number(row.output);
        const cost = computeUsageCostCny(hit, miss, output);
        usageMap.set(String(row.job_id), {
          calls,
          cacheHitTokens: hit,
          cacheMissTokens: miss,
          outputTokens: output,
          cacheHitRate: hit + miss ? hit / (hit + miss) : 0,
          cost: calls > 0 ? cost : null,
        });
      }
    }
    return jobs.map((job) => ({ ...job, usage: usageMap.get(job.id) ?? null }));
  }
  getJob(id: string): Job | null {
    const row = this.one("SELECT * FROM lb_jobs WHERE id = ?", [id]);
    if (!row) return null;
    return this.attachJobUsage([this.job(row)])[0];
  }
  /** 仅核对正在核验的执行轮次，不受引流判定等并行写入的影响。 */
  isCurrentVerification(job: Job): boolean {
    return Boolean(this.one(
      `SELECT 1 FROM lb_jobs WHERE id=? AND batch_id=? AND status=? AND attempts=?
       AND submission_intent_at IS ? AND submitted_at IS ?`,
      [job.id, job.batchId, job.status, job.attempts, job.submissionIntentAt, job.submittedAt],
    ));
  }
  getJobProject(id: string): Project | null {
    const row = this.one("SELECT project_snapshot_json FROM lb_jobs WHERE id = ?", [id]);
    return parse<Project | null>(row?.project_snapshot_json, null);
  }
  /** 待处理任务数量：传 projectId 时按项目统计，不传时返回全库跨项目总数 */
  attentionCount(projectId?: string): number {
    if (projectId) return this.count(`SELECT COUNT(*) count FROM lb_jobs j WHERE j.project_id = ? AND ${attentionSql()}`, [projectId]);
    return this.count(`SELECT COUNT(*) count FROM lb_jobs j WHERE ${attentionSql()}`);
  }
  /** 待处理事项的全量分组统计（不受当前列表筛选与分页影响） */
  attentionSummary(projectIds?: string[]): AttentionSummary {
    const conds = [attentionSql()];
    const params: SqlValue[] = [];
    if (projectIds?.length) {
      conds.push(`j.project_id IN (${placeholders(projectIds)})`);
      params.push(...projectIds);
    }
    const row = this.one(
      `SELECT
        COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN ${ATTENTION_BUCKET_SQL.needs_human} THEN 1 ELSE 0 END), 0) AS needs_human,
        COALESCE(SUM(CASE WHEN ${ACTIVE_HUMAN} AND ${NOT_BLACKLISTED_JOB} THEN 1 ELSE 0 END), 0) AS active_human,
        COALESCE(SUM(CASE WHEN (${ATTENTION_BUCKET_SQL.verification}) AND ${NOT_BLACKLISTED_JOB} THEN 1 ELSE 0 END), 0) AS verification,
        COALESCE(SUM(CASE WHEN j.status = 'needs_human' AND j.submission_intent_at IS NULL AND (j.content_json IS NULL OR json_extract(j.content_json, '$.human.instruction') IS NULL) THEN 1 ELSE 0 END), 0) AS lost_human,
        COALESCE(SUM(CASE WHEN ${ATTENTION_BUCKET_SQL.blocked} THEN 1 ELSE 0 END), 0) AS blocked,
        COALESCE(SUM(CASE WHEN ${ATTENTION_BUCKET_SQL.uncertain_blocked} THEN 1 ELSE 0 END), 0) AS uncertain_blocked,
        COALESCE(SUM(CASE WHEN ${ATTENTION_BUCKET_SQL.uncertain_unverified} THEN 1 ELSE 0 END), 0) AS uncertain_unverified,
        COALESCE(SUM(CASE WHEN ${ATTENTION_BUCKET_SQL.submitted_stale} THEN 1 ELSE 0 END), 0) AS submitted_stale,
        COALESCE(SUM(CASE WHEN ${ATTENTION_BUCKET_SQL.failed} THEN 1 ELSE 0 END), 0) AS failed
      FROM lb_jobs j WHERE ${conds.join(" AND ")}`,
      params,
    );
    const uncertainBlocked = Number(row?.uncertain_blocked ?? 0);
    const uncertainUnverified = Number(row?.uncertain_unverified ?? 0);
    return {
      total: Number(row?.total ?? 0),
      needsHuman: Number(row?.needs_human ?? 0),
      activeHuman: Number(row?.active_human ?? 0),
      verification: Number(row?.verification ?? 0),
      lostHuman: Number(row?.lost_human ?? 0),
      blocked: Number(row?.blocked ?? 0),
      uncertainBlocked,
      uncertainUnverified,
      totalUncertain: uncertainBlocked + uncertainUnverified,
      submittedStale: Number(row?.submitted_stale ?? 0),
      failed: Number(row?.failed ?? 0),
    };
  }
  private jobWhere(input: { search?: string; statuses?: string[]; kinds?: string[]; batchId?: string; projectIds?: string[]; sourceHost?: string; attention?: boolean; attentionBucket?: AttentionBucket; posted?: boolean; includeNoHyperlink?: boolean; excludeCancelled?: boolean; excludeBlacklist?: boolean; dateFrom?: string; dateTo?: string; tzOffsetMinutes?: number; linkRels?: string[]; linkTypes?: string[]; trackMode?: JobTrackMode }) {
    const conditions = ["(j.source_host LIKE ? ESCAPE '\\' OR COALESCE(p.name,'') LIKE ? ESCAPE '\\' OR COALESCE(j.reason,'') LIKE ? ESCAPE '\\' OR COALESCE(j.result_url,'') LIKE ? ESCAPE '\\' OR COALESCE(j.entry_url,'') LIKE ? ESCAPE '\\')"];
    const params: SqlValue[] = [like(input.search), like(input.search), like(input.search), like(input.search), like(input.search)];
    for (const [values, column] of [[input.statuses, "j.status"], [input.kinds, "j.kind"], [input.projectIds, "j.project_id"]] as const) {
      if (values?.length) { conditions.push(`${column} IN (${placeholders(values)})`); params.push(...values); }
    }
    if (input.excludeCancelled && !input.statuses?.length) conditions.push("j.status != 'cancelled'");
    if (input.batchId) { conditions.push("j.batch_id = ?"); params.push(input.batchId); }
    if (input.sourceHost) { conditions.push("j.source_host = ?"); params.push(normalizeHost(input.sourceHost).host); }
    const verificationQueue = input.attentionBucket === "verification" || input.attentionBucket === "active_human";
    if (input.attention || verificationQueue) {
      conditions.push(attentionSql());
      if (input.attentionBucket && input.attentionBucket !== "all") {
        conditions.push(`(${ATTENTION_BUCKET_SQL[input.attentionBucket]})`);
      }
    }
    // 默认成果口径与指标卡（已上线 + 待上线）严格一致；仅在显式要求时附带 no_hyperlink 失败记录。
    if (input.posted) {
      conditions.push(input.includeNoHyperlink ? "(j.status IN ('live','submitted','uncertain') OR j.block_code = 'no_hyperlink')" : "j.status IN ('live','submitted','uncertain')");
    }
    if (input.trackMode) {
      conditions.push(TRACKED_JOB);
      conditions.push(NOT_BLACKLISTED_JOB);
      if (input.trackMode === "promoted") {
        conditions.push(PROMOTED_LIVE_SQL);
      } else if (input.trackMode === "live") {
        conditions.push("j.status = 'live'");
      } else if (input.trackMode === "rechecking") {
        conditions.push("j.status IN ('submitted','uncertain') AND j.next_check_at IS NOT NULL");
      } else if (input.trackMode === "stale") {
        conditions.push("j.status IN ('submitted','uncertain') AND j.next_check_at IS NULL");
      } else if (input.trackMode === "submitted") {
        conditions.push("j.status = 'submitted'");
      } else if (input.trackMode === "uncertain") {
        conditions.push("j.status = 'uncertain'");
      }
    }
    const effectiveDateTsSql =
      "CASE j.status WHEN 'live' THEN COALESCE(j.live_at, j.updated_at) WHEN 'submitted' THEN COALESCE(j.submitted_at, j.updated_at) ELSE j.updated_at END";
    const tzOffset = Number.isFinite(input.tzOffsetMinutes)
      ? Math.max(-840, Math.min(840, Math.round(input.tzOffsetMinutes!)))
      : -480;
    if (input.dateFrom && /^\d{4}-\d{2}-\d{2}$/.test(input.dateFrom)) {
      const startIso = new Date(Date.parse(`${input.dateFrom}T00:00:00.000Z`) + tzOffset * 60_000).toISOString();
      conditions.push(`(${effectiveDateTsSql}) >= ?`);
      params.push(startIso);
    }
    if (input.dateTo && /^\d{4}-\d{2}-\d{2}$/.test(input.dateTo)) {
      const endExclusiveIso = new Date(Date.parse(`${input.dateTo}T00:00:00.000Z`) + 86_400_000 + tzOffset * 60_000).toISOString();
      conditions.push(`(${effectiveDateTsSql}) < ?`);
      params.push(endExclusiveIso);
    }
    if (input.excludeBlacklist || input.dateFrom || input.dateTo || verificationQueue) {
      conditions.push(NOT_BLACKLISTED_JOB);
    }
    if (input.linkRels?.length) {
      const named = input.linkRels.filter((r) => r !== "__none" && r !== "__non_dofollow");
      const clauses = named.length ? [`j.link_rel IN (${placeholders(named)})`] : [];
      if (input.linkRels.includes("__none")) clauses.push("(j.link_rel IS NULL OR j.link_rel = '')");
      if (input.linkRels.includes("__non_dofollow")) clauses.push("(j.link_rel IS NULL OR j.link_rel = '' OR LOWER(j.link_rel) != 'dofollow')");
      conditions.push(`(${clauses.join(" OR ")})`);
      params.push(...named);
    }
    if (input.linkTypes?.length) {
      const named = input.linkTypes.filter((t) => t !== "__none");
      const clauses = named.length ? [`s.link_type IN (${placeholders(named)})`] : [];
      if (input.linkTypes.includes("__none")) clauses.push("(s.link_type IS NULL OR s.link_type = '')");
      conditions.push(`(${clauses.join(" OR ")})`);
      params.push(...named);
    }
    return { from: `FROM lb_jobs j LEFT JOIN outreach_tasks p ON p.id = j.project_id LEFT JOIN lb_sites s ON s.source_host = j.source_host WHERE ${conditions.join(" AND ")}`, params };
  }
  listJobs(input: Pagination & { statuses?: string[]; kinds?: string[]; batchId?: string; projectIds?: string[]; sourceHost?: string; attention?: boolean; attentionBucket?: AttentionBucket; posted?: boolean; includeNoHyperlink?: boolean; excludeCancelled?: boolean; excludeBlacklist?: boolean; dateFrom?: string; dateTo?: string; tzOffsetMinutes?: number; linkRels?: string[]; linkTypes?: string[]; trackMode?: JobTrackMode; sort?: "default" | "recent" | "live_recent" | "next_check" } = {}): Page<Job> {
    const { page, pageSize, offset } = pageParams(input);
    const { from, params } = this.jobWhere(input);
    const effectiveTsSql = "CASE j.status WHEN 'live' THEN COALESCE(j.live_at, j.submitted_at, j.updated_at) WHEN 'submitted' THEN COALESCE(j.submitted_at, j.updated_at) ELSE j.updated_at END";
    const orderSql = input.attentionBucket === "verification" || input.attentionBucket === "active_human"
      ? `CASE WHEN ${ACTIVE_HUMAN} THEN 0 ELSE 1 END,
         CASE WHEN ${ACTIVE_HUMAN} THEN COALESCE(json_extract(j.content_json, '$.human.since'), j.updated_at) END ASC, j.updated_at DESC`
      : input.sort === "live_recent"
      ? "COALESCE(j.live_at, j.submitted_at, j.updated_at) DESC"
      : input.sort === "next_check"
        ? "CASE WHEN j.next_check_at IS NULL THEN 1 ELSE 0 END, j.next_check_at ASC, COALESCE(j.submitted_at, j.updated_at) DESC"
        : input.sort === "recent"
          ? `CASE j.status WHEN 'running' THEN 0 ELSE 1 END, ${effectiveTsSql} DESC`
          : `CASE j.status WHEN 'running' THEN 0 WHEN 'needs_human' THEN 1 ELSE 2 END, ${effectiveTsSql} DESC`;
    const records = this.attachJobUsage(
      this.all(`SELECT j.*, p.name project_name, s.link_type site_link_type ${from} ORDER BY ${orderSql}, j.id LIMIT ? OFFSET ?`, [...params, pageSize, offset]).map((row) => this.job(row)),
    );
    const total = this.count(`SELECT COUNT(*) count ${from}`, params);
    return { records, total, page, pageSize, totalPages: Math.ceil(total / pageSize) };
  }
  /** 固定筛选命中的任务 ID 和顺序，按块取详情，避免导出时翻页因任务更新漏行或重复。 */
  prepareJobExport(input: Parameters<LinkStore["listJobs"]>[0] = {}, limit?: number) {
    const { from, params } = this.jobWhere(input);
    const ids = this.all(`SELECT j.id ${from}
      ORDER BY CASE j.status WHEN 'live' THEN 0 WHEN 'submitted' THEN 1 ELSE 2 END,
        COALESCE(j.live_at, j.submitted_at, j.updated_at) DESC, j.id`, params).map(row => String(row.id));
    const size = limit && Number.isSafeInteger(limit) && limit > 0 ? Math.min(limit, ids.length) : ids.length;
    const read = (offset: number) => {
      const chunk = ids.slice(offset, Math.min(offset + 200, size));
      const rows = this.all(
        `SELECT j.*, p.name project_name, s.link_type site_link_type
         FROM lb_jobs j LEFT JOIN outreach_tasks p ON p.id = j.project_id LEFT JOIN lb_sites s ON s.source_host = j.source_host
         WHERE j.id IN (${placeholders(chunk)})`, chunk,
      );
      const byId = new Map(rows.map(row => [String(row.id), this.job(row)]));
      return this.attachJobUsage(chunk.map(id => byId.get(id)).filter((job): job is Job => Boolean(job)));
    };
    function* pages() {
      for (let offset = 0; offset < size; offset += 200) yield read(offset);
    }
    return { total: ids.length, pages: pages() };
  }
  exportJobs(input: Parameters<LinkStore["listJobs"]>[0] = {}, limit?: number): Job[] {
    return Array.from(this.prepareJobExport(input, limit).pages).flat();
  }
  private getBatchReplenishPlan(batchId: string): BatchReplenishPlan | null {
    const row = this.one("SELECT value FROM lb_meta WHERE key = ?", [`batch_plan:${batchId}`]);
    return parse<BatchReplenishPlan | null>(row?.value, null);
  }
  private writeBatchReplenishPlan(batchId: string, plan: BatchReplenishPlan) {
    this.db.run("INSERT OR REPLACE INTO lb_meta (key,value) VALUES (?,?)", [`batch_plan:${batchId}`, json(plan)]);
  }
  private batch(row: Row, projectId?: string): Batch {
    const counts: Partial<Record<JobStatus, number>> = {};
    const rows = projectId
      ? this.all("SELECT status, COUNT(*) count FROM lb_jobs WHERE batch_id = ? AND project_id = ? GROUP BY status", [String(row.id), projectId])
      : this.all("SELECT status, COUNT(*) count FROM lb_jobs WHERE batch_id = ? GROUP BY status", [String(row.id)]);
    for (const c of rows) counts[c.status as JobStatus] = Number(c.count);
    const id = String(row.id);
    const plan = this.getBatchReplenishPlan(id);
    const projectFactor = projectId ? 1 : Math.max(1, plan?.projectIds.length ?? 1);
    const uncertainBlocked = plan
      ? this.count(
          projectId
            ? "SELECT COUNT(*) count FROM lb_jobs WHERE batch_id = ? AND project_id = ? AND status = 'uncertain' AND COALESCE(block_code, '') != ''"
            : "SELECT COUNT(*) count FROM lb_jobs WHERE batch_id = ? AND status = 'uncertain' AND COALESCE(block_code, '') != ''",
          projectId ? [id, projectId] : [id],
        )
      : 0;
    const replenish: BatchReplenishSummary | null = plan
      ? {
          target: plan.targetPerProject * projectFactor,
          effective: (counts.live ?? 0) + (counts.submitted ?? 0) + Math.max(0, (counts.uncertain ?? 0) - uncertainBlocked),
          failed: (counts.blocked ?? 0) + (counts.failed ?? 0) + uncertainBlocked,
          replenished: plan.replenishedCount,
          maxAttempts: plan.maxAttemptsPerProject * projectFactor,
        }
      : null;
    return {
      id,
      name: String(row.name),
      kind: row.kind as JobKind,
      status: row.status as Batch["status"],
      counts,
      total: Object.values(counts).reduce((a, b) => a + (b ?? 0), 0),
      ...(replenish ? { replenish } : {}),
      createdAt: String(row.created_at),
    };
  }
  listBatches(limit = 50, projectId?: string): Batch[] {
    if (projectId) {
      return this.all(
        "SELECT b.* FROM lb_batches b WHERE EXISTS (SELECT 1 FROM lb_jobs j WHERE j.batch_id = b.id AND j.project_id = ?) ORDER BY b.created_at DESC LIMIT ?",
        [projectId, limit],
      ).map((row) => this.batch(row, projectId));
    }
    return this.all("SELECT * FROM lb_batches ORDER BY created_at DESC LIMIT ?", [limit]).map((row) => this.batch(row));
  }
  getBatch(id: string): Batch | null { const row = this.one("SELECT * FROM lb_batches WHERE id = ?", [id]); return row ? this.batch(row) : null; }
  setBatchStatus(id: string, status: Batch["status"]) {
    this.tx(() => {
      if (!this.one("SELECT 1 FROM lb_batches WHERE id = ?", [id])) throw new Error("任务不存在");
      this.db.run("UPDATE lb_batches SET status = ?, updated_at = ? WHERE id = ?", [status, now(), id]);
      if (status === "stopped") {
        this.db.run("UPDATE lb_jobs SET status = 'cancelled', reason = '任务已停止', updated_at = ? WHERE batch_id = ? AND status = 'queued'", [now(), id]);
      }
    });
    return this.getBatch(id)!;
  }

  /**
   * 一键停止/清空全库（或指定项目）所有进行中和暂停的批次：
   * - 取消全部排队中任务，返回正在执行/等待人工的任务 ID 交由调度器取消；
   * - 保留所有已上线、已提交待审和待核实的历史外链记录，绝不丢失成果或引发重复发站；
   * - 指定单项目时，跨项目共享批次只取消本项目的排队/活跃任务，不误伤其他项目。
   */
  stopAllActiveBatches(options: { projectId?: string; kinds?: JobKind[] } = {}): {
    stoppedBatches: number;
    cancelledQueued: number;
    cancelJobIds: string[];
  } {
    const projectId = options.projectId?.trim() || undefined;
    const kinds = options.kinds?.length ? options.kinds : undefined;
    const conditions = ["b.status IN ('running', 'paused')"];
    const params: SqlValue[] = [];
    if (kinds) {
      conditions.push(`b.kind IN (${placeholders(kinds)})`);
      params.push(...kinds);
    }
    if (projectId) {
      conditions.push("EXISTS (SELECT 1 FROM lb_jobs j WHERE j.batch_id = b.id AND j.project_id = ?)");
      params.push(projectId);
    }
    const targets = this.all(`SELECT b.id FROM lb_batches b WHERE ${conditions.join(" AND ")}`, params).map((r) => String(r.id));
    if (!targets.length) return { stoppedBatches: 0, cancelledQueued: 0, cancelJobIds: [] };

    let stoppedBatches = 0;
    let cancelledQueued = 0;
    const cancelJobIds: string[] = [];
    this.tx(() => {
      const ts = now();
      for (const batchId of targets) {
        const runningRows = projectId
          ? this.all("SELECT id FROM lb_jobs WHERE batch_id = ? AND project_id = ? AND status IN ('running', 'needs_human')", [batchId, projectId])
          : this.all("SELECT id FROM lb_jobs WHERE batch_id = ? AND status IN ('running', 'needs_human')", [batchId]);
        for (const r of runningRows) cancelJobIds.push(String(r.id));

        const queuedCount = projectId
          ? this.count("SELECT COUNT(*) count FROM lb_jobs WHERE batch_id = ? AND project_id = ? AND status = 'queued'", [batchId, projectId])
          : this.count("SELECT COUNT(*) count FROM lb_jobs WHERE batch_id = ? AND status = 'queued'", [batchId]);
        if (queuedCount > 0) {
          if (projectId) {
            this.db.run("UPDATE lb_jobs SET status = 'cancelled', reason = '批次已清空', updated_at = ? WHERE batch_id = ? AND project_id = ? AND status = 'queued'", [ts, batchId, projectId]);
          } else {
            this.db.run("UPDATE lb_jobs SET status = 'cancelled', reason = '批次已清空', updated_at = ? WHERE batch_id = ? AND status = 'queued'", [ts, batchId]);
          }
          cancelledQueued += queuedCount;
        }

        // 单项目清理时，仅当该批次没有其他项目仍在排队/执行的任务，才把整个批次置为 stopped
        const otherProjectActive = projectId
          ? this.count(
              "SELECT COUNT(*) count FROM lb_jobs WHERE batch_id = ? AND COALESCE(project_id, '') != ? AND status IN ('queued', 'running', 'needs_human')",
              [batchId, projectId],
            )
          : 0;
        if (otherProjectActive === 0) {
          this.db.run("UPDATE lb_batches SET status = 'stopped', updated_at = ? WHERE id = ?", [ts, batchId]);
          stoppedBatches++;
        }
      }
    });
    return { stoppedBatches, cancelledQueued, cancelJobIds };
  }

  /** Why a publish pair must not be created. Posted jobs are permanent duplicates. */
  private publishExclusion(project: Project, host: string): string | null {
    if (this.isBlacklisted(host)) return "黑名单";
    const existing = this.one("SELECT status FROM lb_jobs WHERE kind = 'publish' AND project_id = ? AND source_host = ?", [project.id, host]);
    if (existing && POSTED_JOB_STATUSES.includes(existing.status as JobStatus)) return "已发送过";
    if (existing && ["queued", "running"].includes(String(existing.status))) return "已在队列中";
    return null;
  }

  createBatch(input: {
    name: string;
    kind: JobKind;
    hosts: string[];
    projectIds?: string[];
    includeBlocked?: boolean;
    skipHuman?: boolean;
    campaignGoal?: CampaignGoal | null;
    replenishPlan?: (Omit<BatchReplenishPlan, "projectIds" | "replenishedCount" | "maxAttemptsPerProject"> & { maxAttemptsPerProject?: number }) | null;
  }) {
    const hosts = [...new Set(input.hosts.map((host) => normalizeHost(host).host))];
    if (!hosts.length) throw new Error("至少选择一个站点");
    const projects = input.kind === "publish" ? [...new Set(input.projectIds ?? [])].map((id) => {
      const project = this.getProject(id);
      if (!project) throw new Error(`项目不存在：${id}`);
      return project;
    }) : [];
    if (input.kind === "publish" && !projects.length) throw new Error("发布任务至少选择一个项目");
    if (hosts.length * Math.max(1, projects.length) > 20000) throw new Error("单个任务最多 20000 个站点组合");
    const normalizedGoal = input.kind === "publish" ? normalizeCampaignGoal(input.campaignGoal) : null;
    const batchId = randomUUID();
    const skipped: Record<string, number> = {};
    const skip = (reason: string) => { skipped[reason] = (skipped[reason] ?? 0) + 1; };
    const baseContentObj = {
      ...(input.skipHuman ? { skipHuman: true } : {}),
      ...(normalizedGoal ? { campaignGoal: normalizedGoal } : {}),
    };
    const initialContent = Object.keys(baseContentObj).length ? json(baseContentObj) : null;
    let created = 0;
    this.tx(() => {
      const ts = now();
      this.db.run("INSERT INTO lb_batches (id,name,kind,status,created_at,updated_at) VALUES (?,?,?,'running',?,?)", [batchId, input.name.trim() || "未命名任务", input.kind, ts, ts]);
      for (const host of hosts) {
        const site = this.one("SELECT * FROM lb_sites WHERE source_host = ?", [host]);
        if (!site) { skip("站点不存在"); continue; }
        if (this.isBlacklisted(host)) { skip("黑名单"); continue; }
        if (input.kind === "explore") {
          if (this.one("SELECT 1 FROM lb_jobs WHERE kind = 'explore' AND source_host = ? AND status IN ('queued','running')", [host])) { skip("已在探索队列"); continue; }
          this.db.run("INSERT INTO lb_jobs (id,batch_id,kind,source_host,entry_url,status,content_json,created_at,updated_at) VALUES (?,?,'explore',?,?,'queued',?,?,?)", [randomUUID(), batchId, host, String(site.entry_url), initialContent, ts, ts]);
          created++;
          continue;
        }
        if (!input.includeBlocked && ["blocked", "unsupported"].includes(String(site.status))) { skip(site.status === "blocked" ? "站点阻塞" : "站点不支持"); continue; }
        for (const project of projects) {
          const reason = this.publishExclusion(project, host);
          if (reason) { skip(reason); continue; }
          const effectiveProject = applyCampaignGoalToProject(project, normalizedGoal);
          const existing = this.one("SELECT id FROM lb_jobs WHERE kind = 'publish' AND project_id = ? AND source_host = ?", [project.id, host]);
          if (existing) {
            // Unposted earlier attempts are requeued under the new batch instead of violating the pair uniqueness.
            this.requeue(String(existing.id), batchId, String(site.entry_url), effectiveProject, { skipHuman: Boolean(input.skipHuman), campaignGoal: normalizedGoal });
            this.db.run("INSERT INTO lb_job_events (job_id,level,message,created_at) VALUES (?,?,?,?)", [String(existing.id), "info", `重新加入任务「${input.name}」`, ts]);
          } else {
            this.db.run("INSERT INTO lb_jobs (id,batch_id,kind,project_id,source_host,entry_url,status,project_snapshot_json,content_json,created_at,updated_at) VALUES (?,?,'publish',?,?,?,'queued',?,?,?,?)",
              [randomUUID(), batchId, project.id, host, String(site.entry_url), json(effectiveProject), initialContent, ts, ts]);
          }
          created++;
        }
      }
      if (!created) throw new Error(`没有可创建的任务：${Object.entries(skipped).map(([reason, count]) => `${reason} ${count}`).join("，") || "无"}`);
      if (input.kind === "publish" && input.replenishPlan && input.replenishPlan.targetPerProject > 0) {
        const target = Math.max(1, Math.floor(input.replenishPlan.targetPerProject));
        const maxAttempts = input.replenishPlan.maxAttemptsPerProject
          ? Math.max(target, Math.floor(input.replenishPlan.maxAttemptsPerProject))
          : Math.max(target * 12, 180);
        this.writeBatchReplenishPlan(batchId, {
          ...input.replenishPlan,
          targetPerProject: target,
          projectIds: projects.map((p) => p.id),
          campaignGoal: normalizedGoal,
          maxAttemptsPerProject: maxAttempts,
          replenishedCount: 0,
        });
      }
    });
    return { batch: this.getBatch(batchId)!, created, skipped };
  }

  private pickHostsForReplenish(
    projectFilter: SiteFilter,
    plan: BatchReplenishPlan,
    excludeHosts: Set<string>,
    occupiedByBucket: Record<PublishMixBucket, number>,
    failedByBucket: Record<PublishMixBucket, number>,
    needCount: number,
  ): string[] {
    if (needCount <= 0) return [];
    const { all, byBucket } = this.collectStratifiedPools(projectFilter, { excludeHosts });
    if (!plan.quotas) return all.slice(0, needCount);

    const quotas = plan.quotas;
    const runningOccupied = { ...occupiedByBucket };
    const used = new Set<string>();
    const picked: string[] = [];
    const isTripped = (b: PublishMixBucket) => {
      const fails = failedByBucket[b] ?? 0;
      const ok = runningOccupied[b] ?? 0;
      return (ok === 0 && fails >= 6) || fails >= Math.max(8, (ok + 1) * 6);
    };
    const takeNextFrom = (bucket: PublishMixBucket): string | null => {
      for (const host of byBucket[bucket]) {
        if (!used.has(host)) {
          used.add(host);
          return host;
        }
      }
      return null;
    };
    const hasAvailable = (bucket: PublishMixBucket) => byBucket[bucket].some((h) => !used.has(h));
    const nonCommentTarget = quotas.directory + quotas.community + quotas.other;

    for (let i = 0; i < needCount; i++) {
      const nonCommentOccupied = runningOccupied.directory + runningOccupied.community + runningOccupied.other;
      const eligibleNonComment = NON_COMMENT_BUCKETS
        .filter((b) => !isTripped(b) && quotas[b] - runningOccupied[b] > 0 && hasAvailable(b))
        .sort((a, b) => {
          const ratioA = (quotas[a] - runningOccupied[a]) / Math.max(1, quotas[a]);
          const ratioB = (quotas[b] - runningOccupied[b]) / Math.max(1, quotas[b]);
          return ratioB - ratioA;
        });

      let chosenHost: string | null = null;
      let chosenBucket: PublishMixBucket | null = null;
      if (eligibleNonComment.length > 0) {
        chosenBucket = eligibleNonComment[0];
        chosenHost = takeNextFrom(chosenBucket);
      }
      if (!chosenHost && nonCommentOccupied < nonCommentTarget) {
        for (const b of NON_COMMENT_BUCKETS) {
          if (isTripped(b)) continue;
          const h = takeNextFrom(b);
          if (h) {
            chosenHost = h;
            chosenBucket = b;
            break;
          }
        }
      }
      if (!chosenHost && !isTripped("comment") && quotas.comment - runningOccupied.comment > 0) {
        const h = takeNextFrom("comment");
        if (h) {
          chosenHost = h;
          chosenBucket = "comment";
        }
      }
      if (!chosenHost) {
        for (const b of [...NON_COMMENT_BUCKETS.filter((x) => !isTripped(x)), ...NON_COMMENT_BUCKETS.filter((x) => isTripped(x)), "comment" as const]) {
          const h = takeNextFrom(b);
          if (h) {
            chosenHost = h;
            chosenBucket = b;
            break;
          }
        }
      }
      if (!chosenHost || !chosenBucket) break;
      picked.push(chosenHost);
      runningOccupied[chosenBucket] += 1;
    }
    return picked;
  }

  /** 在当前事务内检查并按类目配比补齐明确失败空缺的批次名额（仅作用于 running 状态批次）。 */
  private replenishBatchInTx(batchId: string, maxRetries: number): { addedIds: string[]; runWhilePaused: boolean } {
    const plan = this.getBatchReplenishPlan(batchId);
    if (!plan) return { addedIds: [], runWhilePaused: false };
    const batchRow = this.one("SELECT status FROM lb_batches WHERE id = ?", [batchId]);
    if (!batchRow || String(batchRow.status) !== "running") return { addedIds: [], runWhilePaused: false };

    const ts = now();
    const addedIds: string[] = [];
    const baseContentObj = {
      ...(plan.skipHuman ? { skipHuman: true } : {}),
      ...(plan.campaignGoal ? { campaignGoal: plan.campaignGoal } : {}),
    };
    const initialContent = Object.keys(baseContentObj).length ? json(baseContentObj) : null;

    for (const projectId of plan.projectIds) {
      const project = this.getProject(projectId);
      if (!project) continue;
      const batchRows = this.all(
        `SELECT j.source_host, j.status, j.block_code, j.attempts, s.link_type
         FROM lb_jobs j LEFT JOIN lb_sites s ON s.source_host = j.source_host
         WHERE j.batch_id = ? AND j.project_id = ?`,
        [batchId, projectId],
      );
      const occupiedByBucket: Record<PublishMixBucket, number> = { directory: 0, community: 0, other: 0, comment: 0 };
      const failedByBucket: Record<PublishMixBucket, number> = { directory: 0, community: 0, other: 0, comment: 0 };
      let occupiedTotal = 0;
      let activeAttemptCount = 0;

      for (const r of batchRows) {
        const st = String(r.status);
        const bucket = classifyPublishBucket(str(r.link_type));
        if (st !== "cancelled") activeAttemptCount += 1;
        const isRetryableFail = st === "failed" && Number(r.attempts) < maxRetries;
        const isBlockedUncertain = st === "uncertain" && Boolean(str(r.block_code));
        // 严格只把「直接上线(live) + 待审核公开(submitted) + 无错误码的正常待核实(uncertain)」以及当前在途排队/执行/待重试计入占额；
        // 凡是 blocked / 带错误码的提交遇阻(uncertain_blocked) / 彻底 failed / needs_human / cancelled 一律算缺口补齐，直到有效条数真正凑满 targetPerProject。
        const isEffectiveOrInFlight =
          st === "live" ||
          st === "submitted" ||
          (st === "uncertain" && !isBlockedUncertain) ||
          st === "queued" ||
          st === "running" ||
          isRetryableFail;
        if (isEffectiveOrInFlight) {
          occupiedByBucket[bucket] += 1;
          occupiedTotal += 1;
        } else if (st === "blocked" || st === "failed" || isBlockedUncertain) {
          failedByBucket[bucket] += 1;
        }
      }

      if (activeAttemptCount >= plan.maxAttemptsPerProject) continue;

      const deficit = Math.max(0, plan.targetPerProject - occupiedTotal);
      const room = Math.max(0, plan.maxAttemptsPerProject - activeAttemptCount);
      const needCount = Math.min(deficit, room);
      if (needCount <= 0) continue;

      const excludeHosts = new Set<string>();
      for (const r of this.all("SELECT source_host, status, batch_id FROM lb_jobs WHERE kind = 'publish' AND project_id = ?", [projectId])) {
        if (String(r.status) !== "cancelled" || String(r.batch_id) === batchId) {
          excludeHosts.add(String(r.source_host));
        }
      }

      const projectFilter: SiteFilter = { ...plan.filter, notPostedFor: projectId };
      const candidateHosts = this.pickHostsForReplenish(projectFilter, plan, excludeHosts, occupiedByBucket, failedByBucket, needCount);
      const effectiveProject = applyCampaignGoalToProject(project, plan.campaignGoal);

      for (const host of candidateHosts) {
        const site = this.one("SELECT entry_url, status FROM lb_sites WHERE source_host = ?", [host]);
        if (!site || this.isBlacklisted(host)) continue;
        if (!plan.includeBlocked && ["blocked", "unsupported"].includes(String(site.status))) continue;
        if (this.publishExclusion(project, host)) continue;

        const existing = this.one("SELECT id FROM lb_jobs WHERE kind = 'publish' AND project_id = ? AND source_host = ?", [project.id, host]);
        let jobId: string;
        if (existing) {
          jobId = String(existing.id);
          this.requeue(jobId, batchId, String(site.entry_url), effectiveProject, { skipHuman: Boolean(plan.skipHuman), campaignGoal: plan.campaignGoal });
        } else {
          jobId = randomUUID();
          this.db.run(
            "INSERT INTO lb_jobs (id,batch_id,kind,project_id,source_host,entry_url,status,project_snapshot_json,content_json,created_at,updated_at) VALUES (?,?,'publish',?,?,?,'queued',?,?,?,?)",
            [jobId, batchId, project.id, host, String(site.entry_url), json(effectiveProject), initialContent, ts, ts],
          );
        }
        this.db.run("INSERT INTO lb_job_events (job_id,level,message,created_at) VALUES (?,?,?,?)", [jobId, "info", `批次明确失败自动补站（目标 ${plan.targetPerProject} 个）`, ts]);
        addedIds.push(jobId);
      }
    }

    if (addedIds.length > 0) {
      this.writeBatchReplenishPlan(batchId, {
        ...plan,
        replenishedCount: plan.replenishedCount + addedIds.length,
      });
    }
    return { addedIds, runWhilePaused: plan.runWhilePaused };
  }

  /** 手动或测试触发一次批次缺口自动补站，并返回新增任务 ID。 */
  replenishBatch(batchId: string, maxRetries = maxJobAttempts()): { addedIds: string[]; runWhilePaused: boolean } {
    const result = this.tx(() => this.replenishBatchInTx(batchId, maxRetries));
    if (result.addedIds.length > 0) {
      this.onBatchReplenished?.(result.addedIds, result.runWhilePaused);
    }
    return result;
  }

  /** 重新激活指定目标批次并按目标有效条数（live + submitted + uncertain）立即补齐缺口。 */
  resumeBatchToTarget(batchId: string, targetPerProject = 15, maxAttemptsPerProject = 200) {
    const batch = this.one("SELECT * FROM lb_batches WHERE id = ?", [batchId]);
    if (!batch) throw new Error("批次不存在");
    const plan = this.getBatchReplenishPlan(batchId);
    if (!plan) throw new Error("该批次未配置自动补站计划");
    const nextTarget = Math.max(1, Math.floor(targetPerProject));
    const nextMax = Math.max(nextTarget * 8, Math.floor(maxAttemptsPerProject), plan.maxAttemptsPerProject);
    const quotas = plan.publishMix ? allocateMixQuotas(nextTarget, plan.publishMix) : plan.quotas;
    this.tx(() => {
      this.writeBatchReplenishPlan(batchId, {
        ...plan,
        targetPerProject: nextTarget,
        maxAttemptsPerProject: nextMax,
        quotas,
      });
      this.db.run("UPDATE lb_batches SET status = 'running', updated_at = ? WHERE id = ?", [now(), batchId]);
    });
    const replenished = this.replenishBatch(batchId);
    this.tx(() => this.refreshBatch(batchId));
    this.persistNow();
    return {
      batch: this.getBatch(batchId)!,
      addedCount: replenished.addedIds.length,
      addedIds: replenished.addedIds,
    };
  }

  /** Claims the oldest runnable job whose site is not already being worked on. */
  /** 读取项目配置的每日匀速发布上限（assets.dailyPublishLimit，未配置或 <=0 表示不限） */
  getProjectDailyLimit(projectId: string): number | null {
    const project = this.getProject(projectId);
    const limit = Number(project?.assets?.dailyPublishLimit);
    return Number.isInteger(limit) && limit > 0 ? limit : null;
  }
  /** 读取项目级外链类型配比配置（未配置时返回默认配比：目录 55% / 社区 25% / 资料与探索 10% / 博客评论 10%）。 */
  getProjectPublishMix(projectOrId: Project | string | null): PublishMixConfig {
    const project = typeof projectOrId === "string" ? this.getProject(projectOrId) : projectOrId;
    return normalizePublishMix(project?.assets?.publishMix);
  }
  private getProjectAutoConfig(project: Project | null) {
    const assets = project?.assets ?? {};
    const limitRaw = Number(assets.dailyPublishLimit);
    const limit = Number.isInteger(limitRaw) && limitRaw > 0 ? limitRaw : null;
    const maxAttemptsRaw = Number(assets.dailyMaxAttempts);
    // 单轮总尝试硬上限（含失败与跳过）：默认 100（若目标成功数高于 25 则自动放宽至 limit * 4），可由项目级配置自由覆盖
    const maxAttempts = Number.isInteger(maxAttemptsRaw) && maxAttemptsRaw > 0
      ? Math.max(limit ?? 1, maxAttemptsRaw)
      : limit
        ? Math.max(100, limit * 4)
        : null;
    const autoEnabled = Boolean(assets.autoDailyPublish && limit && limit > 0);
    const spreadEnabled = assets.autoPublishSpread === undefined ? true : Boolean(assets.autoPublishSpread);
    const startRaw = Number(assets.autoPublishStartHour);
    const endRaw = Number(assets.autoPublishEndHour);
    const windowStartHour = Number.isInteger(startRaw) && startRaw >= 0 && startRaw <= 23 ? startRaw : DEFAULT_AUTO_START_HOUR;
    const windowEndHour = Number.isInteger(endRaw) && endRaw >= 0 && endRaw <= 23 ? endRaw : DEFAULT_AUTO_END_HOUR;
    const publishMix = normalizePublishMix(assets.publishMix);
    return { autoEnabled, limit, maxAttempts, spreadEnabled, windowStartHour, windowEndHour, publishMix };
  }
  private getAutoScheduleState(projectId: string): AutoScheduleState | null {
    const row = this.one("SELECT value FROM lb_meta WHERE key = ?", [`auto_next:${projectId}`]);
    return parse<AutoScheduleState | null>(row?.value, null);
  }
  private setAutoScheduleState(projectId: string, state: AutoScheduleState) {
    this.tx(() => {
      this.db.run("INSERT OR REPLACE INTO lb_meta (key,value) VALUES (?,?)", [`auto_next:${projectId}`, json(state)]);
    });
  }
  private getAutoRoundPlan(projectId: string): AutoRoundPlan | null {
    const row = this.one("SELECT value FROM lb_meta WHERE key = ?", [`auto_plan:${projectId}`]);
    return parse<AutoRoundPlan | null>(row?.value, null);
  }
  private setAutoRoundPlan(projectId: string, plan: AutoRoundPlan) {
    this.tx(() => {
      this.db.run("INSERT OR REPLACE INTO lb_meta (key,value) VALUES (?,?)", [`auto_plan:${projectId}`, json(plan)]);
    });
  }
  /**
   * 统计项目在本轮发布窗口内各策略桶的「有效占额发布数」：
   * - 计入：已上线 (live) + 提交待审 (submitted) + 已点提交结果待核实 (uncertain) + 执行中 (running)；
   *   （将 uncertain 保守计入额度，防止“实际已发出但系统未确认”导致当日外链超标；人工点“确认未发出”取消后自动释放额度）
   * - 不计入：明确失败 (failed)、无法发送/跳过 (blocked)、已取消 (cancelled)——这些仅计入总尝试硬上限 attemptsToday。
   */
  private getProjectRoundCounts(projectId: string, tzOffsetMinutes: number, nowMs: number) {
    const project = this.getProject(projectId);
    const cfg = this.getProjectAutoConfig(project);
    const win = computePublishWindow(nowMs, tzOffsetMinutes, cfg.windowStartHour, cfg.windowEndHour);
    const startMs = cfg.windowStartHour > cfg.windowEndHour
      ? win.windowStartMs
      : Math.floor((nowMs - tzOffsetMinutes * 60_000) / 86_400_000) * 86_400_000 + tzOffsetMinutes * 60_000;
    const earliestIso = new Date(startMs - 60_000).toISOString();
    const rows = this.all(
      `SELECT j.status, j.live_at, j.submitted_at, j.submission_intent_at, j.updated_at, s.link_type
       FROM lb_jobs j LEFT JOIN lb_sites s ON s.source_host = j.source_host
       WHERE j.project_id = ? AND j.kind = 'publish' AND j.status IN ('live','submitted','uncertain','running') AND COALESCE(j.live_at, j.submitted_at, j.submission_intent_at, j.updated_at) >= ?`,
      [projectId, earliestIso],
    );
    const counts: Record<PublishMixBucket, number> = { directory: 0, community: 0, other: 0, comment: 0 };
    const postedByStatus = { live: 0, submitted: 0, uncertain: 0, running: 0 };
    for (const r of rows) {
      const status = r.status as keyof typeof postedByStatus;
      if (status !== "running") {
        const ms = Date.parse(String(r.live_at || r.submitted_at || r.submission_intent_at || r.updated_at));
        if (!Number.isFinite(ms) || ms < startMs || ms > nowMs + 60_000) continue;
      }
      counts[classifyPublishBucket(str(r.link_type))]++;
      postedByStatus[status]++;
    }
    return { postedByBucket: counts, postedByStatus };
  }
  /** 统计项目在本轮发布窗口（或今日自然日）内有效占额发布数（live + submitted + uncertain + running，不含明确失败） */
  getProjectTodayPostedCount(projectId: string, tzOffsetMinutes = -480, nowMs = Date.now()): number {
    const { postedByBucket: byBucket } = this.getProjectRoundCounts(projectId, tzOffsetMinutes, nowMs);
    return byBucket.directory + byBucket.community + byBucket.other + byBucket.comment;
  }
  /** 获取项目每日自动发与当前窗口配额状态（含夜间滴灌下次触发时间、各类型配比进度与待手工验证码候选站数） */
  getProjectDailyQuota(projectId: string, tzOffsetMinutes = -480, nowMs = Date.now()) {
    const project = this.getProject(projectId);
    const cfg = this.getProjectAutoConfig(project);
    const win = computePublishWindow(nowMs, tzOffsetMinutes, cfg.windowStartHour, cfg.windowEndHour);
    const { postedByBucket, postedByStatus } = this.getProjectRoundCounts(projectId, tzOffsetMinutes, nowMs);
    const postedToday = postedByBucket.directory + postedByBucket.community + postedByBucket.other + postedByBucket.comment;
    const queued = this.count(
      "SELECT COUNT(*) count FROM lb_jobs j JOIN lb_batches b ON b.id = j.batch_id WHERE j.project_id = ? AND j.kind = 'publish' AND j.status = 'queued' AND b.status = 'running'",
      [projectId],
    );
    const running = this.count(
      "SELECT COUNT(*) count FROM lb_jobs WHERE project_id = ? AND kind = 'publish' AND status = 'running'",
      [projectId],
    );
    const countSinceMs = cfg.windowStartHour > cfg.windowEndHour
      ? win.windowStartMs
      : Math.floor((nowMs - tzOffsetMinutes * 60_000) / 86_400_000) * 86_400_000 + tzOffsetMinutes * 60_000;
    const attemptRows = this.all(
      "SELECT updated_at FROM lb_jobs WHERE project_id = ? AND kind = 'publish' AND status IN ('live','submitted','blocked','failed','uncertain','running') AND updated_at >= ?",
      [projectId, new Date(countSinceMs - 60_000).toISOString()],
    );
    let attemptsToday = 0;
    for (const r of attemptRows) {
      const ms = Date.parse(String(r.updated_at));
      if (Number.isFinite(ms) && ms >= countSinceMs) attemptsToday++;
    }
    const maxDailyAttempts = cfg.maxAttempts;
    const manualCandidates = this.countBatchSites({ statuses: ["blocked"], blockCodes: ["captcha_unsolvable"], notPostedFor: projectId }).total;
    const targetQuotas = cfg.limit ? allocateMixQuotas(cfg.limit, cfg.publishMix) : null;

    let nextAutoAt: string | null = null;
    let nextAutoReason: "window" | "pacing" | "retry" | "ready" | "done" | null = null;
    if (cfg.autoEnabled && cfg.limit) {
      if (!win.inWindow) {
        nextAutoAt = new Date(win.nextWindowStartMs).toISOString();
        nextAutoReason = "window";
      } else if (postedToday >= cfg.limit || (maxDailyAttempts != null && attemptsToday >= maxDailyAttempts)) {
        nextAutoReason = "done";
      } else if (cfg.spreadEnabled) {
        const saved = this.getAutoScheduleState(projectId);
        if (saved && saved.windowKey === win.windowKey && Date.parse(saved.at) > nowMs) {
          nextAutoAt = saved.at;
          nextAutoReason = saved.reason === "retry" ? "retry" : "pacing";
        } else {
          nextAutoReason = "ready";
        }
      } else {
        nextAutoReason = "ready";
      }
    }

    return {
      autoEnabled: cfg.autoEnabled,
      limit: cfg.limit,
      spreadEnabled: cfg.spreadEnabled,
      windowStartHour: cfg.windowStartHour,
      windowEndHour: cfg.windowEndHour,
      publishMix: cfg.publishMix,
      postedByBucket,
      postedByStatus,
      targetQuotas,
      inWindow: win.inWindow,
      nextAutoAt,
      nextAutoReason,
      postedToday,
      queued,
      running,
      attemptsToday,
      maxDailyAttempts,
      manualCandidates,
    };
  }
  /**
   * 为当前项目获取或初始化本轮定时发布计划（AutoRoundPlan）：
   * 仅在新一轮窗口启动、或用户修改了项目配比/每轮上限导致 configHash 变化时一次性读取配置并抽好各桶候选池；
   * 同轮后续滴灌直接复用已落盘的计划，不再每次发一条都重读配置或全库重算。
   */
  private ensureAutoRoundPlan(
    project: Project,
    windowKey: string,
    limit: number,
    attempted: Set<string>,
    random: () => number,
  ): AutoRoundPlan {
    const mix = this.getProjectPublishMix(project);
    const configHash = publishMixHash(limit, mix);
    const existing = this.getAutoRoundPlan(project.id);
    if (existing && existing.windowKey === windowKey && existing.configHash === configHash) {
      return existing;
    }
    const quotas = allocateMixQuotas(limit, mix);
    const { byBucket } = this.collectStratifiedPools(
      { notPostedFor: project.id, statuses: ["workable", "unexplored"] },
      { excludeHosts: attempted, random },
    );
    // 每桶预留足够替补（至少 limit * 3 或 60 个），确保遇到坏站/验证码跳过时同桶内可顺延补给
    const perBucketCap = Math.max(limit * 3, 60);
    const plan: AutoRoundPlan = {
      windowKey,
      configHash,
      limit,
      mix,
      quotas,
      pools: {
        directory: byBucket.directory.slice(0, perBucketCap),
        community: byBucket.community.slice(0, perBucketCap),
        other: byBucket.other.slice(0, perBucketCap),
        comment: byBucket.comment.slice(0, perBucketCap),
      },
      createdAt: now(),
    };
    this.setAutoRoundPlan(project.id, plan);
    return plan;
  }
  /** 统计项目在本轮发布窗口内各策略桶的明确失败/阻塞次数，用于单桶连败熔断（避免坏池子一夜连撞几十次） */
  private getProjectTodayFailedByBucket(projectId: string, tzOffsetMinutes = -480, nowMs = Date.now()): Record<PublishMixBucket, number> {
    const project = this.getProject(projectId);
    const cfg = this.getProjectAutoConfig(project);
    const win = computePublishWindow(nowMs, tzOffsetMinutes, cfg.windowStartHour, cfg.windowEndHour);
    const startMs = cfg.windowStartHour > cfg.windowEndHour
      ? win.windowStartMs
      : Math.floor((nowMs - tzOffsetMinutes * 60_000) / 86_400_000) * 86_400_000 + tzOffsetMinutes * 60_000;
    const earliestIso = new Date(startMs - 60_000).toISOString();
    const rows = this.all(
      `SELECT j.updated_at, s.link_type
       FROM lb_jobs j LEFT JOIN lb_sites s ON s.source_host = j.source_host
       WHERE j.project_id = ? AND j.kind = 'publish' AND j.status IN ('blocked','failed') AND j.updated_at >= ?`,
      [projectId, earliestIso],
    );
    const counts: Record<PublishMixBucket, number> = { directory: 0, community: 0, other: 0, comment: 0 };
    for (const r of rows) {
      const ms = Date.parse(String(r.updated_at));
      if (Number.isFinite(ms) && ms >= startMs && ms <= nowMs + 60_000) {
        counts[classifyPublishBucket(str(r.link_type))]++;
      }
    }
    return counts;
  }
  /** 从本轮已规划的 AutoRoundPlan 中按桶剩余配额选出下一批站点（非评论绝对优先，支持单桶连败熔断，博客评论仅按配额或兜底） */
  private pickFromAutoRoundPlan(
    plan: AutoRoundPlan,
    postedByBucket: Record<PublishMixBucket, number>,
    attempted: Set<string>,
    count: number,
    failedByBucket: Record<PublishMixBucket, number> = { directory: 0, community: 0, other: 0, comment: 0 },
  ): string[] {
    const picked: string[] = [];
    const used = new Set(attempted);
    const runningPosted = { ...postedByBucket };
    // 单桶连败熔断：本轮某桶已失败 >= 6 次且 0 成功，或失败数远高于成功数（>= max(8, (成功+1)*6)），本轮暂跳过该桶把名额让给健康桶
    const isTripped = (b: PublishMixBucket) => {
      const fails = failedByBucket[b] ?? 0;
      const ok = runningPosted[b] ?? 0;
      return (ok === 0 && fails >= 6) || (fails >= Math.max(8, (ok + 1) * 6));
    };

    const takeNextFrom = (bucket: PublishMixBucket): string | null => {
      for (const host of plan.pools[bucket]) {
        if (!used.has(host)) {
          used.add(host);
          return host;
        }
      }
      return null;
    };

    const hasAvailable = (bucket: PublishMixBucket) => plan.pools[bucket].some((h) => !used.has(h));

    const nonCommentTarget = plan.quotas.directory + plan.quotas.community + plan.quotas.other;

    for (let i = 0; i < count; i++) {
      const nonCommentPosted = runningPosted.directory + runningPosted.community + runningPosted.other;
      // 1. 优先在未熔断且还有剩余配额的非评论桶中，挑“剩余占比最高”的桶，保证目录/社区/资料自然交错
      const eligibleNonComment = NON_COMMENT_BUCKETS
        .filter((b) => !isTripped(b) && plan.quotas[b] - runningPosted[b] > 0 && hasAvailable(b))
        .sort((a, b) => {
          const ratioA = (plan.quotas[a] - runningPosted[a]) / Math.max(1, plan.quotas[a]);
          const ratioB = (plan.quotas[b] - runningPosted[b]) / Math.max(1, plan.quotas[b]);
          return ratioB - ratioA;
        });

      let chosenHost: string | null = null;
      let chosenBucket: PublishMixBucket | null = null;
      if (eligibleNonComment.length > 0) {
        chosenBucket = eligibleNonComment[0];
        chosenHost = takeNextFrom(chosenBucket);
      }

      // 2. 若某非评论桶池子不够或触发熔断导致非评论总配额未满，优先从其余未熔断的非评论桶补齐，绝不提前拿博客评论顶替
      if (!chosenHost && nonCommentPosted < nonCommentTarget) {
        for (const b of NON_COMMENT_BUCKETS) {
          if (isTripped(b)) continue;
          const h = takeNextFrom(b);
          if (h) {
            chosenHost = h;
            chosenBucket = b;
            break;
          }
        }
      }

      // 3. 非评论总配额已满足（或未熔断非评论已无余量），且博客评论仍有配置配额（comment>0）时，按比例混入博客评论
      if (!chosenHost && !isTripped("comment") && plan.quotas.comment - runningPosted.comment > 0) {
        const h = takeNextFrom("comment");
        if (h) {
          chosenHost = h;
          chosenBucket = "comment";
        }
      }

      // 4. 最终兜底：先从未熔断的非评论桶补，再放宽熔断的非评论桶，最后才用额外博客评论兜底
      if (!chosenHost) {
        for (const b of [...NON_COMMENT_BUCKETS.filter((x) => !isTripped(x)), ...NON_COMMENT_BUCKETS.filter((x) => isTripped(x)), "comment" as const]) {
          const h = takeNextFrom(b);
          if (h) {
            chosenHost = h;
            chosenBucket = b;
            break;
          }
        }
      }

      if (!chosenHost || !chosenBucket) break;
      picked.push(chosenHost);
      runningPosted[chosenBucket] += 1;
    }

    return picked;
  }
  /**
   * 每日自动发定时滴灌补给：
   * - 仅在项目设定的发布时段内执行（默认 22:00 → 次日 09:00，匹配欧美白天且白天不打扰电脑）；
   * - 本轮窗口启动时一次性读取项目配比（publishMix）并生成本轮计划（AutoRoundPlan），后续滴灌按计划取站，非评论优先、评论最低优先级兜底；
   * - 默认开启「分散滴灌」（spreadEnabled=true）：每次只补 1 条，按窗口剩余时长与剩余额度自适应计算间隔并加 ±35% 随机抖动；
   * - 成功发出（live/submitted）进入长随机间隔；若抽到坏站/验证码跳过仅短休 2~4 分钟自动换下一站，保证既分散又能发满；
   * - 双重护栏：本轮已发达到 limit 或总尝试达到 maxDailyAttempts 时自动停止，下一轮窗口自动恢复。
   */
  enqueueAutoDailyJobs(tzOffsetMinutes = -480, nowMs = Date.now(), random: () => number = Math.random): number {
    const shiftMs = -tzOffsetMinutes * 60_000;
    const todayKey = new Date(nowMs + shiftMs).toISOString().slice(0, 10);
    let totalCreated = 0;
    for (const project of this.listProjects()) {
      const q = this.getProjectDailyQuota(project.id, tzOffsetMinutes, nowMs);
      if (!q.autoEnabled || !q.limit) continue;
      if (!q.inWindow) continue; // 不在设定发布时段内（如白天），静默等待到点再发
      if (q.queued > 0 || q.running > 0) continue; // 当前已有任务排队或执行中，绝不重叠补给
      if (q.postedToday >= q.limit) continue;
      if (q.maxDailyAttempts != null && q.attemptsToday >= q.maxDailyAttempts) continue;

      const win = computePublishWindow(nowMs, tzOffsetMinutes, q.windowStartHour, q.windowEndHour);
      if (q.spreadEnabled) {
        const saved = this.getAutoScheduleState(project.id);
        // 查该项目最近一条已结束的发布任务，判断是否需要为本轮计算下一次随机滴灌时间
        const lastJob = this.one(
          `SELECT id, status, live_at, submitted_at, updated_at FROM lb_jobs
           WHERE project_id = ? AND kind = 'publish' AND status IN ('live','submitted','blocked','failed','uncertain')
           ORDER BY updated_at DESC LIMIT 1`,
          [project.id],
        );
        const lastJobMs = lastJob ? Date.parse(String(lastJob.live_at || lastJob.submitted_at || lastJob.updated_at)) : 0;
        const lastInThisWindow = Boolean(lastJob && Number.isFinite(lastJobMs) && lastJobMs >= win.windowStartMs);

        if (lastInThisWindow && lastJob && saved?.afterJobId !== String(lastJob.id)) {
          // live / submitted / uncertain（已点提交待核实）都按“可能已发出”进入长随机间隔；仅明确失败/跳过才走 2~4 分钟快换下一站
          const succeeded = ["live", "submitted", "uncertain"].includes(String(lastJob.status));
          let delayMin: number;
          if (succeeded) {
            const remainingMin = Math.max(10, (win.windowEndMs - nowMs) / 60_000);
            const remainQuota = Math.max(1, q.limit - q.postedToday);
            const baseMin = Math.max(8, Math.min(150, remainingMin / (remainQuota + 0.5)));
            // ±35% 随机抖动，且不超过窗口剩余时间的 85%，确保临近结束也能平稳发完
            const jittered = baseMin * (0.65 + random() * 0.7);
            delayMin = Math.max(6, Math.min(jittered, Math.max(6, remainingMin * 0.85)));
          } else {
            // 遇到坏站/无入口/验证码跳过：短冷却 2~4 分钟后自动换下一个站，避免拖垮每日产出
            delayMin = 2 + random() * 2;
          }
          const nextMs = Math.max(nowMs, lastJobMs) + Math.round(delayMin * 60_000);
          this.setAutoScheduleState(project.id, {
            at: new Date(nextMs).toISOString(),
            windowKey: win.windowKey,
            afterJobId: String(lastJob.id),
            reason: succeeded ? "pacing" : "retry",
          });
          if (nextMs > nowMs) continue;
        } else if (saved && saved.windowKey === win.windowKey && Date.parse(saved.at) > nowMs) {
          continue;
        }
      }

      const remainSuccess = q.limit - q.postedToday;
      const remainAttempts = q.maxDailyAttempts != null ? Math.max(0, q.maxDailyAttempts - q.attemptsToday) : remainSuccess;
      // 分散滴灌模式每次严格只补 1 条，完全杜绝集中连发；非滴灌模式最多补 5 条
      const batchLimit = q.spreadEnabled ? 1 : Math.min(remainSuccess, remainAttempts, 5);
      if (batchLimit <= 0) continue;
      // 跳过该项目此前已尝试过的站点（含 failed/blocked/needs_human）
      const attempted = new Set(
        this.all(
          "SELECT source_host FROM lb_jobs WHERE kind = 'publish' AND project_id = ? AND status != 'cancelled'",
          [project.id],
        ).map((r) => String(r.source_host)),
      );
      // 轮次启动（或项目配比变更）时一次性建好本轮计划，本轮滴灌直接按计划顺延取站（含单桶连败熔断）
      const plan = this.ensureAutoRoundPlan(project, win.windowKey, q.limit, attempted, random);
      const failedByBucket = this.getProjectTodayFailedByBucket(project.id, tzOffsetMinutes, nowMs);
      const hosts = this.pickFromAutoRoundPlan(plan, q.postedByBucket, attempted, batchLimit, failedByBucket);
      if (!hosts.length) continue;
      try {
        const res = this.createBatch({
          name: `${q.spreadEnabled ? "夜间滴灌" : "每日自动发"} · ${todayKey}`,
          kind: "publish",
          projectIds: [project.id],
          hosts,
          skipHuman: true,
        });
        totalCreated += res.created;
      } catch {
        /* 候选站已全部发完时忽略 */
      }
    }
    return totalCreated;
  }
  /** 判断某条排队任务所属的三通道执行路由：L1 纯 HTTP 直调 / L2 Ego 常驻多 Tab 极速池 / L3 Ego 独立交互登录通道 */
  classifyJobChannel(
    job: { kind: string; sourceHost: string; content?: Record<string, unknown> | null },
    siteAttrs?: SiteAttributes | null,
    hasActiveHttpTemplate?: boolean,
  ): DispatchChannel {
    const content = (job.content ?? {}) as {
      retryGuidance?: string | null;
      skipHuman?: boolean;
      httpAttempted?: boolean;
    };
    const httpDirectEnabled = process.env.PUBLISH_HTTP_DIRECT !== "false";
    if (
      httpDirectEnabled &&
      job.kind === "publish" &&
      !content.retryGuidance &&
      !content.httpAttempted &&
      hasActiveHttpTemplate
    ) {
      return "http";
    }
    const auth = siteAttrs?.auth ?? "";
    const captcha = siteAttrs?.captcha ?? "";
    if (
      job.kind === "article" ||
      Boolean(content.retryGuidance) ||
      auth === "google" ||
      captcha === "manual" ||
      content.skipHuman === false
    ) {
      return "ego_interactive";
    }
    return "ego_fast";
  }

  claimNextJob(options?: ClaimOptions): Job | null {
    return this.claimNextJobs(1, options)[0] ?? null;
  }

  private *scanJobs(sql: string, params: SqlValue[]): Generator<Row> {
    const db = this.db as Database & { iterate?: (sql: string, params: SqlValue[]) => Iterable<Row> };
    if (db.iterate) {
      yield* db.iterate(sql, params);
      return;
    }
    const stmt = db.prepare(sql);
    try {
      stmt.bind(params);
      while (stmt.step()) yield stmt.getAsObject();
    } finally {
      stmt.free();
    }
  }

  /** 同一批空槽只排序一次，按需扫描到填满或游标耗尽。完成选取后再更新任务，保持扫描顺序稳定。 */
  claimNextJobs(limit: number, options: ClaimOptions = {}): Job[] {
    const onlyIds = options.onlyJobIds ? [...new Set(options.onlyJobIds.filter(Boolean))] : null;
    if (!(limit > 0) || (onlyIds && !onlyIds.length)) return [];
    if (options.channel === "http" && process.env.PUBLISH_HTTP_DIRECT === "false") return [];
    const conditions = ["j.status = 'queued'", "b.status = 'running'", "j.submission_intent_at IS NULL"];
    const params: SqlValue[] = [];
    if (onlyIds) {
      conditions.push("j.id IN (SELECT value FROM json_each(?))");
      params.push(json(onlyIds));
    }
    if (options.excludeJobIds?.length) {
      conditions.push("j.id NOT IN (SELECT value FROM json_each(?))");
      params.push(json(options.excludeJobIds.filter(Boolean)));
    }
    const templateHosts = "j.source_host IN (SELECT source_host FROM lb_http_templates WHERE status = 'active')";
    if (options.channel === "http") conditions.push("j.kind = 'publish'", templateHosts);
    if (options.channel === "ego_fast") conditions.push("j.kind != 'article'");

    const picked: Row[] = [];
    this.tx(() => {
      const candidates = this.scanJobs(`SELECT j.id, j.batch_id, j.project_id, j.kind, j.source_host, j.content_json,
          s.attributes_json AS site_attrs_json, ${templateHosts} AS has_http_tpl
        FROM lb_jobs j
        JOIN lb_batches b ON b.id = j.batch_id
        LEFT JOIN lb_sites s ON s.source_host = j.source_host
        WHERE ${conditions.join(" AND ")}
          AND NOT EXISTS (SELECT 1 FROM lb_jobs a WHERE a.source_host = j.source_host AND (a.status = 'running' OR (a.status = 'needs_human' AND a.content_json LIKE '%"human":%')) AND a.id != j.id)
        ORDER BY CASE WHEN COALESCE(j.content_json, '') LIKE '%"prioritizeAt":%' THEN 0 ELSE 1 END,
          CASE WHEN COALESCE(j.content_json, '') LIKE '%"prioritizeAt":%' THEN j.updated_at ELSE '' END DESC,
          CASE j.kind WHEN 'explore' THEN 0 ELSE 1 END,
          CASE WHEN COALESCE(j.content_json, '') LIKE '%"skipHuman":true%' THEN 1 ELSE 0 END,
          ROW_NUMBER() OVER (PARTITION BY COALESCE(j.project_id, j.batch_id) ORDER BY j.created_at, j.rowid),
          j.created_at, j.rowid`, params);

      const hosts = new Set<string>();
      const reserved = new Map<string, number>();
      const available = new Map<string, number>();
      const hasPlan = new Map<string, boolean>();
      const deferred: Array<{ row: Row; capped: boolean }> = [];
      const cutoff = new Date(Date.now() - 24 * 3600_000).toISOString();
      const reserve = (row: Row, capped: boolean) => {
        const host = String(row.source_host);
        const pid = String(row.project_id);
        if (hosts.has(host) || (capped && (reserved.get(pid) ?? 0) >= available.get(pid)!)) return;
        picked.push(row);
        hosts.add(host);
        if (row.kind === "publish") reserved.set(pid, (reserved.get(pid) ?? 0) + 1);
      };
      for (const row of candidates) {
        const host = String(row.source_host);
        if (hosts.has(host)) continue;
        const content = parse<Record<string, unknown> | null>(row.content_json, null);
        if (options.channel && this.classifyJobChannel(
          { kind: String(row.kind), sourceHost: host, content },
          parse<SiteAttributes | null>(row.site_attrs_json, null),
          Number(row.has_http_tpl) === 1,
        ) !== options.channel) continue;
        let capped = false;
        // 暂停时单跑与人工置顶均保留优先权。目标批次使用自身补站上限。
        if (!onlyIds && !content?.prioritizeAt && row.kind === "publish" && row.project_id) {
          const pid = String(row.project_id);
          const bid = String(row.batch_id);
          if (content?.skipHuman) {
            if (!hasPlan.has(bid)) hasPlan.set(bid, Boolean(this.one("SELECT 1 FROM lb_meta WHERE key = ?", [`batch_plan:${bid}`])));
            capped = !hasPlan.get(bid);
            if (capped) {
              if (!available.has(pid)) {
                const q = this.getProjectDailyQuota(pid);
                available.set(pid, Math.min((q.limit ?? Infinity) - q.postedToday, (q.maxDailyAttempts ?? Infinity) - q.attemptsToday));
              }
              if ((reserved.get(pid) ?? 0) >= available.get(pid)!) continue;
            }
          }
          // 24 小时内跨项目发过的站点排到末尾，仍有空位时按原顺序回填。
          if (this.one(`SELECT 1 FROM lb_jobs a
              WHERE a.source_host = ? AND a.kind = 'publish' AND a.project_id != ?
                AND a.status IN ('live','submitted','uncertain')
                AND COALESCE(a.live_at, a.submitted_at, a.updated_at) >= ? LIMIT 1`, [host, pid, cutoff])) {
            deferred.push({ row, capped });
            continue;
          }
        }
        reserve(row, capped);
        if (picked.length >= limit) break;
      }
      for (const { row, capped } of deferred) {
        if (picked.length >= limit) break;
        reserve(row, capped);
      }
      const ts = now();
      for (const row of picked) {
        const id = String(row.id);
        this.db.run("UPDATE lb_jobs SET status='running', stage='启动中', attempts = attempts + 1, block_code=NULL, reason=NULL, updated_at=? WHERE id=?", [ts, id]);
        if (row.kind === "article") {
          this.db.run("UPDATE lb_article_publications SET status='running', stage='启动中', reason=NULL, updated_at=? WHERE job_id=?", [ts, id]);
        }
      }
    });
    return picked.map((row) => this.getJob(String(row.id))!);
  }

  /** 将 L1 纯 HTTP 直调未发出的任务安全降级回队列，由 L2 Ego 浏览器无缝接手（不消耗重试次数，不留假提交意图）。 */
  requeueFromHttpDegrade(jobId: string, reason: string, options?: { confirmedRejected: true }): Job | null {
    const job = this.getJob(jobId);
    if (!job || job.status !== "running" || job.submittedAt || job.liveAt) return job;
    if (job.submissionIntentAt && !options?.confirmedRejected) {
      return this.updateJob(jobId, {
        status: "uncertain", stage: "待核实", reason, nextCheckAt: new Date(Date.now() + 300_000).toISOString(),
        content: { ...job.content, verifyOnly: true },
      });
    }
    const nextContent = { ...(job.content ?? {}), httpAttempted: true, httpDegradeReason: reason.slice(0, 240) };
    const ts = now();
    this.tx(() => {
      this.db.run(
        `UPDATE lb_jobs
         SET status = 'queued', stage = 'HTTP降级→Ego队列', submission_intent_at = NULL,
             attempts = MAX(0, attempts - 1), block_code = NULL, reason = NULL,
             content_json = ?, updated_at = ?
         WHERE id = ?`,
        [json(nextContent), ts, jobId],
      );
      this.db.run(
        "INSERT INTO lb_job_events (job_id, level, message, created_at) VALUES (?,?,?,?)",
        [jobId, "warn", `L1 HTTP 直调安全降级回 Ego 浏览器：${reason.slice(0, 240)}`, ts],
      );
    });
    return this.getJob(jobId);
  }

  /** 读取可直调 HTTP 模板（仅返回 active，除非 includeDisabled=true）。 */
  getHttpTemplate(host: string, includeDisabled = false): HttpSubmitTemplate | null {
    const normalized = normalizeHost(host).host;
    const row = includeDisabled
      ? this.one("SELECT * FROM lb_http_templates WHERE source_host = ?", [normalized])
      : this.one("SELECT * FROM lb_http_templates WHERE source_host = ? AND status = 'active'", [normalized]);
    if (!row) return null;
    return {
      sourceHost: String(row.source_host),
      kind: String(row.kind) as HttpTemplateKind,
      status: String(row.status) as "active" | "disabled",
      pageUrl: String(row.page_url),
      endpointUrl: String(row.endpoint_url),
      method: (String(row.method || "POST").toUpperCase() as "POST" | "PUT" | "PATCH"),
      payloadFormat: (String(row.payload_format || "form") as "form" | "json" | "multipart"),
      fieldMap: parse<Record<string, HttpTemplateSlot>>(row.field_map_json, {}),
      staticFields: parse<Record<string, string>>(row.static_fields_json, {}),
      hiddenFieldNames: parse<string[]>(row.hidden_field_names_json, []),
      successHints: parse<string[]>(row.success_hints_json, []),
      contentFormat: (String(row.content_format || "plain") as "html" | "bbcode" | "markdown" | "plain"),
      successCount: Number(row.success_count ?? 0),
      failureCount: Number(row.failure_count ?? 0),
      consecutiveFailures: Number(row.consecutive_failures ?? 0),
      lastUsedAt: str(row.last_used_at),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  /** 保存或更新站点 L1 HTTP 直调模板（仅保存脱敏字段映射，绝不存任何密码/敏感值）。 */
  saveHttpTemplate(input: {
    sourceHost: string;
    kind: HttpTemplateKind;
    pageUrl: string;
    endpointUrl: string;
    method?: "POST" | "PUT" | "PATCH";
    payloadFormat?: "form" | "json" | "multipart";
    fieldMap: Record<string, HttpTemplateSlot>;
    staticFields?: Record<string, string>;
    hiddenFieldNames?: string[];
    successHints?: string[];
    contentFormat?: "html" | "bbcode" | "markdown" | "plain";
  }): HttpSubmitTemplate {
    const host = normalizeHost(input.sourceHost).host;
    const ts = now();
    const existing = this.getHttpTemplate(host, true);
    this.tx(() => {
      this.db.run(
        `INSERT INTO lb_http_templates (
          source_host, kind, status, page_url, endpoint_url, method, payload_format,
          field_map_json, static_fields_json, hidden_field_names_json, success_hints_json,
          content_format, success_count, failure_count, consecutive_failures, last_used_at, created_at, updated_at
        ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(source_host) DO UPDATE SET
          kind = excluded.kind,
          status = 'active',
          page_url = excluded.page_url,
          endpoint_url = excluded.endpoint_url,
          method = excluded.method,
          payload_format = excluded.payload_format,
          field_map_json = excluded.field_map_json,
          static_fields_json = excluded.static_fields_json,
          hidden_field_names_json = excluded.hidden_field_names_json,
          success_hints_json = excluded.success_hints_json,
          content_format = excluded.content_format,
          consecutive_failures = 0,
          updated_at = excluded.updated_at`,
        [
          host,
          input.kind,
          "active",
          input.pageUrl,
          input.endpointUrl,
          input.method ?? "POST",
          input.payloadFormat ?? "form",
          json(input.fieldMap),
          json(input.staticFields ?? {}),
          json(input.hiddenFieldNames ?? []),
          json(input.successHints ?? []),
          input.contentFormat ?? "plain",
          existing?.successCount ?? 0,
          existing?.failureCount ?? 0,
          0,
          existing?.lastUsedAt ?? null,
          existing?.createdAt ?? ts,
          ts,
        ],
      );
    });
    return this.getHttpTemplate(host, true)!;
  }

  /** 记录 HTTP 直调成败；连续 2 次降级/失败自动停用模板，避免反复无效尝试。 */
  recordHttpTemplateOutcome(host: string, succeeded: boolean, options?: { immediateDisable?: boolean }) {
    const normalized = normalizeHost(host).host;
    const ts = now();
    this.tx(() => {
      if (succeeded) {
        this.db.run(
          `UPDATE lb_http_templates
           SET success_count = success_count + 1, consecutive_failures = 0, last_used_at = ?, updated_at = ?
           WHERE source_host = ?`,
          [ts, ts, normalized],
        );
      } else {
        this.db.run(
          `UPDATE lb_http_templates
           SET failure_count = failure_count + 1,
               consecutive_failures = consecutive_failures + 1,
               status = CASE WHEN ? OR consecutive_failures + 1 >= 2 THEN 'disabled' ELSE status END,
               last_used_at = ?, updated_at = ?
           WHERE source_host = ?`,
          [options?.immediateDisable ? 1 : 0, ts, ts, normalized],
        );
      }
    });
  }

  listHttpTemplateStats(): { total: number; active: number; disabled: number; totalSuccess: number } {
    const row = this.one(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
              SUM(CASE WHEN status = 'disabled' THEN 1 ELSE 0 END) AS disabled,
              COALESCE(SUM(success_count), 0) AS total_success
       FROM lb_http_templates`,
    );
    return {
      total: Number(row?.total ?? 0),
      active: Number(row?.active ?? 0),
      disabled: Number(row?.disabled ?? 0),
      totalSuccess: Number(row?.total_success ?? 0),
    };
  }

  /** 扫描适合后台异步预生成正文的排队 publish 任务（命中有活跃配方或 HTTP 直调模板且尚未预生成）。 */
  listPrefetchCandidates(limit = 20): Job[] {
    const cap = Math.max(1, Math.min(100, Math.floor(limit)));
    const rows = this.all(
      `SELECT j.*, s.link_type AS site_link_type, p.name AS project_name
       FROM lb_jobs j
       JOIN lb_batches b ON b.id = j.batch_id
       LEFT JOIN lb_sites s ON s.source_host = j.source_host
       LEFT JOIN outreach_tasks p ON p.id = j.project_id
       WHERE j.status = 'queued' AND b.status = 'running' AND j.kind = 'publish'
         AND COALESCE(j.content_json, '') NOT LIKE '%"prefetchedTexts":%'
         AND COALESCE(j.content_json, '') NOT LIKE '%"retryGuidance":%'
         AND (
           EXISTS (SELECT 1 FROM lb_recipes r WHERE r.source_host = j.source_host AND r.status = 'active')
           OR EXISTS (SELECT 1 FROM lb_http_templates t WHERE t.source_host = j.source_host AND t.status = 'active')
         )
       ORDER BY j.created_at, j.rowid
       LIMIT ?`,
      [cap],
    );
    return rows.map((row) => this.job(row));
  }

  /** 原子写入预生成正文（仅在任务仍为 queued 时生效，绝不覆盖执行中的任务内容）。 */
  savePrefetchedTexts(jobId: string, payload: PrefetchedReplayPayload): boolean {
    let saved = false;
    this.tx(() => {
      const row = this.one("SELECT status, content_json FROM lb_jobs WHERE id = ?", [jobId]);
      if (!row || String(row.status) !== "queued") return;
      const current = parse<Record<string, unknown>>(row.content_json, {});
      const next = { ...current, prefetchedTexts: payload };
      this.db.run("UPDATE lb_jobs SET content_json = ?, updated_at = ? WHERE id = ? AND status = 'queued'", [json(next), now(), jobId]);
      saved = true;
    });
    return saved;
  }

  /**
   * 批量恢复因无代理/过短超时被预筛误判为 site_broken 的站点回 unexplored：
   * - 默认恢复所有「入库自动预筛：连接或读取超时%」；
   * - 可选 includeHistoricalSsl=true 一并恢复历史「程序化连通性检测：SSL错误 UNEXPECTED_EOF / handshake / 读取超时」误杀站。
   */
  restoreFalsePrescreenBlocks(options: { includeHistoricalSsl?: boolean } = {}): { restoredPrescreenTimeouts: number; restoredHistoricalSsl: number; totalRestored: number } {
    const ts = now();
    let restoredPrescreenTimeouts = 0;
    let restoredHistoricalSsl = 0;
    const restoredHosts = new Set<string>();
    this.tx(() => {
      const prescreenRows = this.all(
        `SELECT source_host FROM lb_sites
         WHERE status = 'blocked' AND block_code = 'site_broken'
           AND (
             block_reason LIKE '入库自动预筛：连接或读取超时%'
             OR (
               block_reason LIKE '入库自动预筛：无法连接或 SSL/TLS 握手失败%'
               AND (
                 block_reason LIKE '%ECONNRESET%'
                 OR block_reason LIKE '%UNEXPECTED_EOF%'
                 OR block_reason LIKE '%socket disconnected%'
               )
             )
           )`,
      );
      for (const r of prescreenRows) restoredHosts.add(String(r.source_host));
      this.db.run(
        `UPDATE lb_sites
         SET status = 'unexplored', block_code = NULL, block_reason = NULL, updated_at = ?
         WHERE status = 'blocked' AND block_code = 'site_broken'
           AND (
             block_reason LIKE '入库自动预筛：连接或读取超时%'
             OR (
               block_reason LIKE '入库自动预筛：无法连接或 SSL/TLS 握手失败%'
               AND (
                 block_reason LIKE '%ECONNRESET%'
                 OR block_reason LIKE '%UNEXPECTED_EOF%'
                 OR block_reason LIKE '%socket disconnected%'
               )
             )
           )`,
        [ts],
      );
      restoredPrescreenTimeouts = this.db.getRowsModified();
      if (options.includeHistoricalSsl) {
        const sslRows = this.all(
          `SELECT source_host FROM lb_sites
           WHERE status = 'blocked' AND block_code = 'site_broken'
             AND (
               block_reason LIKE '程序化连通性检测：SSL错误: [SSL: UNEXPECTED_EO%'
               OR block_reason LIKE '程序化连通性检测：SSL错误: _ssl.c:1063: The handshake%'
               OR block_reason LIKE '程序化连通性检测：读取超时%'
             )`,
        );
        for (const r of sslRows) restoredHosts.add(String(r.source_host));
        this.db.run(
          `UPDATE lb_sites
           SET status = 'unexplored', block_code = NULL, block_reason = NULL, updated_at = ?
           WHERE status = 'blocked' AND block_code = 'site_broken'
             AND (
               block_reason LIKE '程序化连通性检测：SSL错误: [SSL: UNEXPECTED_EO%'
               OR block_reason LIKE '程序化连通性检测：SSL错误: _ssl.c:1063: The handshake%'
               OR block_reason LIKE '程序化连通性检测：读取超时%'
             )`,
          [ts],
        );
        restoredHistoricalSsl = this.db.getRowsModified();
      }
    });
    for (const host of restoredHosts) {
      const updated = this.getSite(host);
      if (updated) cloudSync.pushSite(updated);
    }
    return {
      restoredPrescreenTimeouts,
      restoredHistoricalSsl,
      totalRestored: restoredPrescreenTimeouts + restoredHistoricalSsl,
    };
  }
  /** 列出历史「程序化连通性检测」因 SSL/超时被标记为 site_broken 的非黑名单站点，供代理逐个复检而非盲目恢复。 */
  listHistoricalConnectivityBlockedHosts(limit = 5000): string[] {
    const cap = Math.max(1, Math.min(20_000, Math.floor(limit)));
    return this.all(
      `SELECT site.source_host
       FROM lb_sites site
       WHERE site.status = 'blocked'
         AND site.block_code = 'site_broken'
         AND ${NOT_BLACKLISTED}
         AND (
           site.block_reason LIKE '程序化连通性检测：SSL%'
           OR site.block_reason LIKE '程序化连通性检测：读取超时%'
           OR site.block_reason LIKE '程序化连通性检测：连接超时%'
         )
       ORDER BY site.updated_at ASC
       LIMIT ?`,
      [cap],
    ).map((row) => String(row.source_host));
  }
  /**
   * 精准释放历史上因分类器 3 个 Bug 被误标为「无提交入口」的未探索站，并顺手修正被改写成 /pricing 的入口 URL：
   * 1) 已有真实 /submit 路径（非 /pricing、非 cvgorilla）的站 -> 升格为「目录站收录」；
   * 2) 明确论坛站点（forum./discuss./community. 子域或带「论坛」标签） -> 升格为「论坛帖子外链」；
   * 3) WAF 拦截导致未看清页面的站（带「WAF拦截」标签） -> 清空「无提交入口」与 no_entry_or_broken，放回正常待探索；
   * 4) entry_url 被误改写为 /pricing 的未探索站 -> 恢复为站根目录，并清理误存的 pricing submitUrl。
   */
  releaseMislabeledNoEntrySites(): {
    upgradedDirectories: number;
    upgradedForums: number;
    releasedWaf: number;
    fixedPricingEntries: number;
    totalUpdated: number;
  } {
    const ts = now();
    let upgradedDirectories = 0;
    let upgradedForums = 0;
    let releasedWaf = 0;
    let fixedPricingEntries = 0;
    const touchedHosts = new Set<string>();

    const updateAttrs = (rawJson: unknown, mutator: (attrs: Record<string, unknown>) => void) => {
      let attrs: Record<string, unknown> = {};
      try {
        attrs = rawJson ? (JSON.parse(String(rawJson)) as Record<string, unknown>) : {};
      } catch { attrs = {}; }
      mutator(attrs);
      return JSON.stringify(attrs);
    };

    this.tx(() => {
      // 1) 已有真实 /submit 路径的「无提交入口」站 -> 目录站收录
      const dirRows = this.all(
        `SELECT site.source_host, site.entry_url, site.attributes_json
         FROM lb_sites site
         WHERE site.status = 'unexplored' AND site.link_type = '无提交入口' AND ${NOT_BLACKLISTED}
           AND (
             json_extract(site.attributes_json, '$.submitUrl') LIKE '%/submit%'
             OR json_extract(site.attributes_json, '$.submitUrl') LIKE '%/add-tool%'
             OR json_extract(site.attributes_json, '$.submitUrl') LIKE '%/add-site%'
             OR json_extract(site.attributes_json, '$.submitUrl') LIKE '%/get-listed%'
             OR json_extract(site.attributes_json, '$.submitUrl') LIKE '%/suggest%'
             OR site.entry_url LIKE '%/submit%'
           )
           AND COALESCE(json_extract(site.attributes_json, '$.submitUrl'), '') NOT LIKE '%cvgorilla%'
           AND COALESCE(json_extract(site.attributes_json, '$.submitUrl'), '') NOT LIKE '%/pricing%'`,
      );
      for (const row of dirRows) {
        const host = String(row.source_host);
        const nextAttrs = updateAttrs(row.attributes_json, (a) => { a.linkPlacement = "directory_submit"; });
        this.db.run(
          "UPDATE lb_sites SET link_type = '目录站收录', attributes_json = ?, updated_at = ? WHERE source_host = ?",
          [nextAttrs, ts, host],
        );
        upgradedDirectories++;
        touchedHosts.add(host);
      }

      // 2) 明确论坛站点（forum./forums./discuss./discourse./community. 或带「论坛」标签） -> 论坛帖子外链
      const forumRows = this.all(
        `SELECT site.source_host, site.attributes_json
         FROM lb_sites site
         WHERE site.status = 'unexplored' AND site.link_type = '无提交入口' AND ${NOT_BLACKLISTED}
           AND (
             site.source_host LIKE 'forum.%'
             OR site.source_host LIKE 'forums.%'
             OR site.source_host LIKE 'discuss.%'
             OR site.source_host LIKE 'discourse.%'
             OR site.source_host LIKE 'community.%'
             OR EXISTS (
               SELECT 1 FROM lb_site_tags st JOIN lb_tags t ON t.id = st.tag_id
               WHERE st.source_host = site.source_host AND t.name = '论坛'
             )
           )`,
      );
      for (const row of forumRows) {
        const host = String(row.source_host);
        const nextAttrs = updateAttrs(row.attributes_json, (a) => { a.linkPlacement = "forum_or_qa"; });
        this.db.run(
          "UPDATE lb_sites SET link_type = '论坛帖子外链', attributes_json = ?, updated_at = ? WHERE source_host = ?",
          [nextAttrs, ts, host],
        );
        upgradedForums++;
        touchedHosts.add(host);
      }

      // 3) WAF 拦截未看清页面的「无提交入口」站 -> 清空无提交入口，放回正常待探索
      const wafRows = this.all(
        `SELECT site.source_host, site.attributes_json
         FROM lb_sites site
         WHERE site.status = 'unexplored' AND site.link_type = '无提交入口' AND ${NOT_BLACKLISTED}
           AND EXISTS (
             SELECT 1 FROM lb_site_tags st JOIN lb_tags t ON t.id = st.tag_id
             WHERE st.source_host = site.source_host AND t.name = 'WAF拦截'
           )`,
      );
      for (const row of wafRows) {
        const host = String(row.source_host);
        const nextAttrs = updateAttrs(row.attributes_json, (a) => {
          if (a.linkPlacement === "no_entry_or_broken") delete a.linkPlacement;
        });
        this.db.run(
          "UPDATE lb_sites SET link_type = NULL, attributes_json = ?, updated_at = ? WHERE source_host = ?",
          [nextAttrs, ts, host],
        );
        releasedWaf++;
        touchedHosts.add(host);
      }

      // 4) 修正 entry_url 被分类器误改写为 /pricing 的未探索站点
      const pricingRows = this.all(
        `SELECT site.source_host, site.entry_url, site.attributes_json
         FROM lb_sites site
         WHERE site.status = 'unexplored' AND ${NOT_BLACKLISTED}
           AND (site.entry_url LIKE '%/pricing%' OR site.entry_url LIKE '%/plans%')`,
      );
      for (const row of pricingRows) {
        const host = String(row.source_host);
        let rootUrl = `https://${host}/`;
        try {
          const parsed = new URL(String(row.entry_url));
          rootUrl = `${parsed.protocol}//${parsed.host}/`;
        } catch { /* use default */ }
        const nextAttrs = updateAttrs(row.attributes_json, (a) => {
          if (typeof a.submitUrl === "string" && /\/(?:pricing|plans?)(?:\/|\?|$|#)/i.test(a.submitUrl)) {
            delete a.submitUrl;
          }
        });
        this.db.run(
          "UPDATE lb_sites SET entry_url = ?, attributes_json = ?, updated_at = ? WHERE source_host = ?",
          [rootUrl, nextAttrs, ts, host],
        );
        fixedPricingEntries++;
        touchedHosts.add(host);
      }
    });

    for (const host of touchedHosts) {
      const updated = this.getSite(host);
      if (updated) cloudSync.pushSite(updated);
    }

    return {
      upgradedDirectories,
      upgradedForums,
      releasedWaf,
      fixedPricingEntries,
      totalUpdated: touchedHosts.size,
    };
  }
  markSubmissionIntent(id: string) {
    this.tx(() => {
      const job = this.getJob(id);
      if (!job || job.status !== "running") throw new Error("任务已停止，禁止提交");
      if (job.kind === "explore") throw new Error("探索任务不能提交");
      if (job.submissionIntentAt) throw new Error("该任务已提交过一次，禁止重复提交");
      this.db.run("UPDATE lb_jobs SET submission_intent_at = ?, updated_at = ? WHERE id = ?", [now(), now(), id]);
    });
    // The intent must be on disk before the submit button is clicked, otherwise a crash could allow a second post.
    this.persistNow();
  }
  /** 仅当确认提交根本未发出（如 0 POST 且无成功变化，或纯 4xx 拦截）时撤销提交意图锁定，避免后续误入待核验。 */
  clearSubmissionIntent(id: string) {
    this.tx(() => {
      const job = this.getJob(id);
      if (!job || job.status !== "running" || job.submittedAt || job.liveAt) return;
      this.db.run("UPDATE lb_jobs SET submission_intent_at = NULL, updated_at = ? WHERE id = ?", [now(), id]);
    });
    this.persistNow();
  }
  updateJob(id: string, patch: JobPatch): Job {
    return this.writeJob(id, patch, false);
  }
  private writeJob(id: string, patch: JobPatch, manualSubmission: boolean): Job {
    const maxRetries = maxJobAttempts();
    const { updated, replenishResult, siblingAffectedBatches, siteTripped } = this.tx(() => {
      const job = this.getJob(id);
      if (!job) throw new Error("任务不存在");
      let status = patch.status ?? job.status;
      const blockCode = patch.blockCode === undefined ? job.blockCode : patch.blockCode;
      // Once a submit click happened, a failure can no longer prove the link was not posted.
      // Exception: "posted without a hyperlink" is a confirmed outcome, not an uncertain one.
      if (job.submissionIntentAt && ["queued", "failed", "blocked", "cancelled"].includes(status) && !(status === "blocked" && blockCode === "no_hyperlink")) {
        // 明确遇阻且已停止复查的任务保留在人工确认列表，尊重调用方显式传入的停检计划。
        if (patch.nextCheckAt === undefined && !(status === "blocked" && blockCode)) {
          patch = { ...patch, stage: "待核实", nextCheckAt: job.nextCheckAt ?? new Date(Date.now() + 300_000).toISOString() };
        }
        status = "uncertain";
      }
      const ts = now();
      const updatedAt = patch.preserveUpdatedAt ? job.updatedAt : ts;
      const refundAttempt = Boolean(patch.refundAttempt && status === "queued" && !job.submissionIntentAt);
      this.db.run(`UPDATE lb_jobs SET status=?, stage=?, block_code=?, reason=?, result_url=?, content_json=?, next_check_at=?, screenshot=?, link_rel=?,
        attempts = CASE WHEN ? THEN MAX(0, attempts - 1) ELSE attempts END,
        submission_intent_at = COALESCE(submission_intent_at, ?),
        submitted_at = CASE WHEN ? IN ('submitted','live') THEN COALESCE(submitted_at, ?) ELSE submitted_at END,
        live_at = CASE WHEN ? = 'live' THEN COALESCE(live_at, ?) ELSE live_at END, updated_at=? WHERE id=?`, [
        status, patch.stage ?? job.stage, blockCode, patch.reason === undefined ? job.reason : patch.reason,
        patch.resultUrl === undefined ? job.resultUrl : patch.resultUrl, patch.content === undefined ? (job.content ? json(job.content) : null) : json(patch.content),
        patch.nextCheckAt === undefined ? job.nextCheckAt : patch.nextCheckAt, (patch.screenshot ?? job.screenshot) ? 1 : 0, patch.linkRel === undefined ? job.linkRel : patch.linkRel,
        refundAttempt ? 1 : 0,
        manualSubmission ? ts : null, status, ts, status, ts, updatedAt, id,
      ]);
      if (status !== job.status) this.db.run("INSERT INTO lb_job_events (job_id,level,message,data_json,created_at) VALUES (?,?,?,?,?)", [
        id, ["failed", "blocked", "uncertain"].includes(status) ? "warn" : "info",
        `状态：${job.status} → ${status}${patch.reason ? `（${patch.reason}）` : ""}`,
        status === "live" ? liveEventData(job.status) : null, ts,
      ]);
      if (job.kind === "article") {
        // 实时同步文章分发记录的状态、发布 URL 与链接 rel
        this.db.run(
          "UPDATE lb_article_publications SET status=?, stage=?, reason=?, published_url=?, link_rel=?, updated_at=? WHERE job_id=?",
          [
            status,
            patch.stage ?? job.stage,
            patch.reason === undefined ? job.reason : patch.reason,
            patch.resultUrl === undefined ? job.resultUrl : patch.resultUrl,
            patch.linkRel === undefined ? job.linkRel : patch.linkRel,
            ts,
            id,
          ],
        );
      }
      if (status === "running" || status === "queued") {
        this.db.run("UPDATE lb_batches SET status='running', updated_at=? WHERE id=? AND status='completed'", [ts, job.batchId]);
      }
      // 连续失败熔断：同一站点最近 2 次 publish 任务连续落入带明确失败码的 uncertain/blocked（排除普通待核实 block_code=NULL、项目特有原因与验证码类原因），
      // 自动熔断站点并取消同站其余项目排队任务，避免同一异常站点连续消耗 3~6 个项目预算
      const skipCircuitBreakerCodes = new Set(["missing_project_field", "topic_mismatch", "captcha_unsolvable", "cloudflare_blocked"]);
      let tripped = false;
      let siblingBatches: string[] = [];
      if (
        job.kind === "publish" &&
        status !== job.status &&
        (status === "uncertain" || status === "blocked") &&
        Boolean(blockCode) &&
        !skipCircuitBreakerCodes.has(blockCode!)
      ) {
        const recent = this.all(
          `SELECT status, block_code FROM lb_jobs
           WHERE source_host = ? AND kind = 'publish' AND status IN ('live','submitted','uncertain','blocked','failed')
           ORDER BY updated_at DESC, rowid DESC LIMIT 2`,
          [job.sourceHost],
        );
        const twoConsecutiveFailures =
          recent.length >= 2 &&
          recent.every((r) => {
            const st = String(r.status);
            const bc = r.block_code ? String(r.block_code) : null;
            return (st === "uncertain" || st === "blocked") && Boolean(bc) && !skipCircuitBreakerCodes.has(bc!);
          });
        if (twoConsecutiveFailures) {
          const circuitCode: BlockCode = (blockCode ?? "other") as BlockCode;
          const circuitReason = `同站点已连续 2 次发布失败/待核实（${circuitCode}），自动熔断避免跨项目重复消耗`;
          const siteRow = this.one("SELECT status FROM lb_sites WHERE source_host = ?", [job.sourceHost]);
          if (siteRow && (String(siteRow.status) === "workable" || String(siteRow.status) === "unexplored")) {
            this.db.run(
              "UPDATE lb_sites SET status = 'blocked', block_code = ?, block_reason = ?, updated_at = ? WHERE source_host = ?",
              [circuitCode, circuitReason, ts, job.sourceHost],
            );
            tripped = true;
          }
          siblingBatches = this.cancelQueuedSiblingJobsInTx(job.sourceHost, circuitCode, circuitReason, ts, id);
        }
      }
      let nextReplenish: { addedIds: string[]; runWhilePaused: boolean } | null = null;
      if (
        job.kind === "publish" &&
        (status === "blocked" ||
          status === "cancelled" ||
          status === "needs_human" ||
          (status === "uncertain" && Boolean(blockCode)) ||
          (status === "failed" && job.attempts >= maxRetries))
      ) {
        nextReplenish = this.replenishBatchInTx(job.batchId, maxRetries);
      }
      this.refreshBatch(job.batchId);
      return { updated: this.getJob(id)!, replenishResult: nextReplenish, siblingAffectedBatches: siblingBatches, siteTripped: tripped };
    });
    if (replenishResult && replenishResult.addedIds.length > 0) {
      this.onBatchReplenished?.(replenishResult.addedIds, replenishResult.runWhilePaused);
    }
    for (const batchId of siblingAffectedBatches) {
      if (batchId !== updated.batchId) this.replenishBatch(batchId);
    }
    if (siteTripped) {
      const updatedSite = this.getSite(updated.sourceHost);
      if (updatedSite) cloudSync.pushSite(updatedSite);
    }
    return updated;
  }
  /** Manual or human-guided retry. Jobs with a submit click are only re-verified, never resubmitted. */
  /**
   * Puts a job back in the queue with a clean submission state, keeping what happened last time so the agent can do better.
   * A post that went out without a hyperlink is allowed to be redone: that is the only way to get a working link.
   */
  private requeue(
    id: string,
    batchId: string | null,
    entryUrl: string | null,
    project: Project | null,
    { skipHuman, retryGuidance, campaignGoal, prioritize, publishMode }: {
      skipHuman?: boolean;
      retryGuidance?: string | null;
      campaignGoal?: CampaignGoal | null;
      prioritize?: boolean;
      publishMode?: ArticlePublishMode;
    },
  ) {
    const job = this.getJob(id)!;
    const prevContent = (job.content ?? {}) as {
      previous?: unknown;
      skipHuman?: boolean;
      linkFormat?: string | null;
      articleId?: string;
      publishMode?: ArticlePublishMode;
      campaignGoal?: CampaignGoal;
    };
    const previous = job.status === "queued" ? prevContent.previous ?? null
      : { status: job.status, blockCode: job.blockCode, reason: job.reason, resultUrl: job.resultUrl, linkFormat: prevContent.linkFormat ?? null };
    const keepSkip = skipHuman ?? Boolean(prevContent.skipHuman);
    const trimmedGuidance = retryGuidance?.trim() || null;
    const effectiveGoal = campaignGoal === undefined ? (prevContent.campaignGoal ?? null) : normalizeCampaignGoal(campaignGoal);
    // 仅明确重新分发文章时使用新模式。普通重试和补充指导继续沿用原模式。
    const articleMode = publishMode ?? prevContent.publishMode;
    const effectiveProject = project ? applyCampaignGoalToProject(project, effectiveGoal) : null;
    const ts = now();
    const nextContent = {
      ...(previous ? { previous } : {}),
      ...(keepSkip ? { skipHuman: true } : {}),
      ...(trimmedGuidance ? { retryGuidance: trimmedGuidance } : {}),
      ...(prevContent.articleId ? { articleId: prevContent.articleId } : {}),
      ...(articleMode ? { publishMode: articleMode } : {}),
      ...(effectiveGoal ? { campaignGoal: effectiveGoal } : {}),
      ...(prioritize ? { prioritizeAt: ts } : {}),
    };
    this.db.run(`UPDATE lb_jobs SET batch_id=COALESCE(?, batch_id), entry_url=COALESCE(?, entry_url), project_snapshot_json=COALESCE(?, project_snapshot_json),
      status='queued', stage='', block_code=NULL, reason=NULL, submission_intent_at=NULL, submitted_at=NULL, live_at=NULL, next_check_at=NULL,
      link_rel=NULL, result_url=NULL, content_json=?, updated_at=? WHERE id=?`,
    [batchId, entryUrl, effectiveProject ? json(effectiveProject) : null, Object.keys(nextContent).length ? json(nextContent) : null, ts, id]);
    if (job.kind === "article") {
      this.db.run("UPDATE lb_article_publications SET status='queued', stage='', reason=NULL, published_url=NULL, link_rel=NULL, updated_at=? WHERE job_id=?", [ts, id]);
    }
  }
  retryJob(id: string, options?: { skipHuman?: boolean; prioritize?: boolean }): Job {
    const job = this.getJob(id);
    if (!job) throw new Error("任务不存在");
    if (job.submissionIntentAt && job.blockCode !== "no_hyperlink") throw new Error("该任务已经点击过提交，只能核验结果，不能重发");
    if (!["failed", "blocked", "needs_human", "cancelled", "explored"].includes(job.status)) throw new Error("当前状态不能重试");
    this.tx(() => {
      this.requeue(id, null, null, null, { skipHuman: options?.skipHuman ?? false, prioritize: options?.prioritize });
      this.db.run("UPDATE lb_batches SET status='running', updated_at=? WHERE id=? AND status IN ('completed','stopped','paused')", [now(), job.batchId]);
      this.db.run("INSERT INTO lb_job_events (job_id,level,message,created_at) VALUES (?,?,?,?)", [
        id,
        "info",
        options?.prioritize ? "手动立即重试（已置顶至队列最前）" : "手动重新加入队列",
        now(),
      ]);
    });
    return this.getJob(id)!;
  }
  private markSiteBlockedJobsReviewed(sourceHost: string, ts: string) {
    const rows = this.all("SELECT id, content_json FROM lb_jobs WHERE source_host = ? AND status = 'blocked'", [sourceHost]);
    for (const row of rows) {
      const content = parse<Record<string, unknown>>(row.content_json, {});
      if (content.blockedReviewed === true) continue;
      this.db.run("UPDATE lb_jobs SET content_json = ?, updated_at = ? WHERE id = ?", [json({ ...content, blockedReviewed: true }), ts, String(row.id)]);
    }
  }
  private mergeHumanGuidance(sourceHost: string, guidance: string, changeNote: string): boolean {
    if (!guidance) return false;
    const currentPlaybook = this.getPlaybook(sourceHost);
    const existingGuidance = currentPlaybook?.humanGuidance?.trim() ?? "";
    if (existingGuidance.includes(guidance)) return false;
    const mergedGuidance = existingGuidance ? `${existingGuidance}\n${guidance}` : guidance;
    const aiNotes = currentPlaybook?.aiNotes ?? "";
    if (aiNotes.length > 20000 || mergedGuidance.length > 20000) throw new Error("笔记过长（上限 20000 字）");
    this.insertPlaybook(sourceHost, aiNotes, mergedGuidance, "human", changeNote);
    return true;
  }
  private resolveSameSiteEntryUrl(sourceHost: string, entryUrl?: string | null): string | null {
    if (!entryUrl?.trim()) return null;
    const normalized = normalizeHost(entryUrl);
    if (normalized.host !== sourceHost && !normalized.host.endsWith(`.${sourceHost}`)) {
      throw new Error("入口地址必须属于该站点");
    }
    return normalized.url;
  }
  /**
   * 人工介入并带新指引重新排队：
   * - 若此前点击过提交（非 no_hyperlink），必须显式 confirmNotPosted=true 才会清掉提交意图并允许重发；
   * - 可选追加写入站点长期人工指导与更新同站入口 URL；
   * - 单次指引同步写入 job.content.retryGuidance，确保本次重跑必然遵循并跳过旧回放配方。
   */
  requeueWithGuidance(
    id: string,
    input: { confirmNotPosted?: boolean; guidance?: string; saveToSitePlaybook?: boolean; entryUrl?: string | null },
  ): { job: Job; playbookSaved: boolean; playbookVersion: number | null } {
    const job = this.getJob(id);
    if (!job) throw new Error("任务不存在");
    if (!["uncertain", "submitted", "needs_human", "failed", "blocked", "cancelled", "explored"].includes(job.status)) {
      throw new Error("当前状态不能重新排队");
    }
    const needsConfirmNotPosted = Boolean(job.submissionIntentAt && job.blockCode !== "no_hyperlink");
    if (needsConfirmNotPosted && !input.confirmNotPosted) {
      throw new Error("该任务已点击过提交，必须先确认未发出才能重发");
    }
    const trimmedGuidance = input.guidance?.trim() ?? "";
    const saveToSite = input.saveToSitePlaybook !== false;
    const nextEntryUrl = this.resolveSameSiteEntryUrl(job.sourceHost, input.entryUrl);

    let playbookSaved = false;
    const ts = now();
    this.tx(() => {
      if (trimmedGuidance && saveToSite) {
        playbookSaved = this.mergeHumanGuidance(job.sourceHost, trimmedGuidance, "待处理补充指导并重发");
      }
      if (nextEntryUrl && saveToSite) {
        const site = this.getSite(job.sourceHost);
        if (site && site.entryUrl !== nextEntryUrl) {
          this.db.run("UPDATE lb_sites SET entry_url = ?, updated_at = ? WHERE source_host = ?", [nextEntryUrl, ts, job.sourceHost]);
        }
      }
      this.requeue(id, null, nextEntryUrl, null, { skipHuman: false, retryGuidance: trimmedGuidance || null });
      this.db.run("UPDATE lb_batches SET status='running', updated_at=? WHERE id=? AND status IN ('completed','stopped','paused')", [ts, job.batchId]);
      const site = this.getSite(job.sourceHost);
      if (site && (site.status === "blocked" || site.status === "unsupported")) {
        this.db.run("UPDATE lb_sites SET status='unexplored', block_code=NULL, block_reason=NULL, updated_at=? WHERE source_host=?", [ts, job.sourceHost]);
      }
      const parts: string[] = [];
      if (needsConfirmNotPosted) parts.push("人工确认未发出");
      if (trimmedGuidance) parts.push(saveToSite ? "补充站点指导" : "附带本次指引");
      if (nextEntryUrl) parts.push("修正入口地址");
      const summary = parts.length ? `${parts.join("并")}重新排队` : "手动重新加入队列";
      const detail = trimmedGuidance ? `：${trimmedGuidance.slice(0, 120)}${trimmedGuidance.length > 120 ? "…" : ""}` : "";
      this.db.run("INSERT INTO lb_job_events (job_id,level,message,created_at) VALUES (?,?,?,?)", [id, "info", `${summary}${detail}`, ts]);
    });

    const saved = playbookSaved ? this.getPlaybook(job.sourceHost) : null;
    if (saved) cloudSync.pushPlaybook(saved);
    return { job: this.getJob(id)!, playbookSaved, playbookVersion: saved?.version ?? null };
  }
  /** 仅保存人工指导供下次发送使用（不立刻重排，blocked 任务标记已复核移出待处理） */
  saveJobGuidanceOnly(
    id: string,
    input: { guidance?: string; entryUrl?: string | null; markReviewed?: boolean },
  ): { job: Job; playbookSaved: boolean; playbookVersion: number | null; siteStatus: SiteStatus | null } {
    const job = this.getJob(id);
    if (!job) throw new Error("任务不存在");
    const trimmedGuidance = input.guidance?.trim() ?? "";
    const nextEntryUrl = this.resolveSameSiteEntryUrl(job.sourceHost, input.entryUrl);
    if (!trimmedGuidance && !nextEntryUrl) {
      throw new Error("请填写指导内容或修改入口地址");
    }

    let playbookSaved = false;
    let siteChanged = false;
    const ts = now();
    this.tx(() => {
      if (trimmedGuidance) {
        playbookSaved = this.mergeHumanGuidance(job.sourceHost, trimmedGuidance, "人工补充指导（供后续使用）");
      }
      const site = this.getSite(job.sourceHost);
      if (site) {
        const entryChanged = Boolean(nextEntryUrl && site.entryUrl !== nextEntryUrl);
        if (entryChanged) {
          this.db.run("UPDATE lb_sites SET entry_url = ?, updated_at = ? WHERE source_host = ?", [nextEntryUrl, ts, job.sourceHost]);
          siteChanged = true;
        }
        if (site.status === "blocked") {
          this.db.run("UPDATE lb_sites SET status='unexplored', block_code=NULL, block_reason=NULL, updated_at=? WHERE source_host=?", [ts, job.sourceHost]);
          siteChanged = true;
        }
      }
      if (input.markReviewed !== false && job.status === "blocked") {
        const nextContent = { ...((job.content ?? {}) as Record<string, unknown>), blockedReviewed: true };
        this.db.run("UPDATE lb_jobs SET content_json = ?, updated_at = ? WHERE id = ?", [json(nextContent), ts, id]);
      }
      const detail = trimmedGuidance ? `：${trimmedGuidance.slice(0, 120)}${trimmedGuidance.length > 120 ? "…" : ""}` : "";
      this.db.run("INSERT INTO lb_job_events (job_id,level,message,created_at) VALUES (?,?,?,?)", [id, "info", `已保存站点人工指导（供下次使用），暂不重试${detail}`, ts]);
    });

    const saved = playbookSaved ? this.getPlaybook(job.sourceHost) : null;
    if (saved) cloudSync.pushPlaybook(saved);
    const updatedSite = siteChanged ? this.getSite(job.sourceHost) : null;
    if (updatedSite) cloudSync.pushSite(updatedSite);
    return {
      job: this.getJob(id)!,
      playbookSaved,
      playbookVersion: saved?.version ?? null,
      siteStatus: this.getSite(job.sourceHost)?.status ?? null,
    };
  }
  /** 人工确认该站点确实无法发送：标为 unsupported 并在后续选站中永久排除，同时清理该站 blocked 待处理项 */
  confirmJobSiteUnpublishable(id: string, input?: { reason?: string; blockCode?: BlockCode }) {
    const job = this.getJob(id);
    if (!job) throw new Error("任务不存在");
    if (["queued", "running"].includes(job.status)) throw new Error("任务还在执行，请先停止");
    if (job.submissionIntentAt && job.blockCode !== "no_hyperlink") throw new Error("该任务已点击过提交，请先确认已上线或未发出");
    if (input?.blockCode && !(input.blockCode in BLOCK_CODES)) throw new Error("未知的阻塞原因码");

    const code: BlockCode = input?.blockCode ?? job.blockCode ?? "other";
    const reason = (input?.reason?.trim() || job.reason || "人工确认该站点无法发送外链").slice(0, 1000);
    const ts = now();

    this.tx(() => {
      this.db.run("UPDATE lb_sites SET status='unsupported', block_code=?, block_reason=?, updated_at=? WHERE source_host=?", [code, reason, ts, job.sourceHost]);
      this.markSiteBlockedJobsReviewed(job.sourceHost, ts);
      if (job.status === "failed" || job.status === "needs_human") {
        const { human: _drop, ...rest } = (job.content ?? {}) as Record<string, unknown>;
        this.db.run(
          "UPDATE lb_jobs SET status='blocked', stage='人工确认不可发', block_code=?, reason=?, content_json=?, updated_at=? WHERE id=?",
          [code, reason, json({ ...rest, blockedReviewed: true }), ts, id],
        );
      }
      this.db.run("INSERT INTO lb_job_events (job_id,level,message,created_at) VALUES (?,?,?,?)", [id, "warn", "人工确认该站点无法发送，已标记为不支持（后续不再拉取）", ts]);
    });

    const updatedSite = this.getSite(job.sourceHost);
    if (updatedSite) cloudSync.pushSite(updatedSite);
    return { job: this.getJob(id)!, site: updatedSite };
  }
  /** After a human edits guidance, every unposted blocked/failed job of that site is retried with the new notes. */
  retrySiteJobs(host: string, onRetried?: (jobId: string) => void) {
    const { host: sourceHost } = normalizeHost(host);
    const ids = this.all("SELECT id FROM lb_jobs WHERE source_host = ? AND (submission_intent_at IS NULL OR block_code = 'no_hyperlink') AND status IN ('failed','blocked','needs_human')", [sourceHost]).map((row) => String(row.id));
    for (const id of ids) {
      this.retryJob(id);
      onRetried?.(id);
    }
    this.updateSite(sourceHost, { status: "unexplored", blockCode: null, blockReason: null });
    return ids.length;
  }
  /** 批量重试所有安全可重发的 failed 任务（严格排除已有提交意图的任务与黑名单域名） */
  retryFailedJobs(projectId?: string) {
    const params: SqlValue[] = [];
    const conds = [
      "j.status = 'failed'",
      "j.submission_intent_at IS NULL",
      NOT_BLACKLISTED_JOB,
    ];
    if (projectId) {
      conds.push("j.project_id = ?");
      params.push(projectId);
    }
    const rows = this.all(
      `SELECT j.id, j.source_host, j.batch_id FROM lb_jobs j WHERE ${conds.join(" AND ")} ORDER BY j.updated_at DESC`,
      params,
    );
    if (!rows.length) return { count: 0, jobIds: [] as string[], hosts: [] as string[] };
    const ts = now();
    const jobIds: string[] = [];
    const hostSet = new Set<string>();
    const batchSet = new Set<string>();
    this.tx(() => {
      for (const row of rows) {
        const id = String(row.id);
        const host = String(row.source_host);
        const batchId = String(row.batch_id);
        jobIds.push(id);
        hostSet.add(host);
        batchSet.add(batchId);
        // 复位为 queued 并清零错误字段与重试计数，让调度器立即按最新引擎重新执行
        this.db.run(
          "UPDATE lb_jobs SET status='queued', stage='', block_code=NULL, reason=NULL, next_check_at=NULL, attempts=0, updated_at=? WHERE id=?",
          [ts, id],
        );
        this.db.run(
          "INSERT INTO lb_job_events (job_id,level,message,created_at) VALUES (?,?,?,?)",
          [id, "info", "批量重试失败任务，重新加入队列", ts],
        );
      }
      for (const batchId of batchSet) {
        this.db.run(
          "UPDATE lb_batches SET status='running', updated_at=? WHERE id=? AND status IN ('completed','stopped','paused')",
          [ts, batchId],
        );
      }
      // 若关联站点此前曾被误标 blocked，则复位为 unexplored，不影响原本 workable 的站点
      const resetHosts: string[] = [];
      for (const host of hostSet) {
        this.db.run(
          "UPDATE lb_sites SET status='unexplored', block_code=NULL, block_reason=NULL, updated_at=? WHERE source_host=? AND status='blocked'",
          [ts, host],
        );
        if (this.db.getRowsModified() > 0) resetHosts.push(host);
      }
      for (const host of resetHosts) {
        const updated = this.getSite(host);
        if (updated) cloudSync.pushSite(updated);
      }
    });
    return { count: jobIds.length, jobIds, hosts: [...hostSet] };
  }
  dueVerifications(limit = 10): Job[] {
    return this.all("SELECT * FROM lb_jobs WHERE status IN ('submitted','uncertain') AND next_check_at IS NOT NULL AND next_check_at <= ? ORDER BY next_check_at LIMIT ?", [now(), limit]).map((row) => this.job(row));
  }
  /** 已上线页独立延迟复查。只取曾安排过的检测，避免启动时扫描并重新请求所有历史站点。 */
  dueDiscoveryAudits(limit = 6): Job[] {
    return this.all(
      `SELECT j.* FROM lb_jobs j WHERE j.status = 'live' AND j.result_url IS NOT NULL
         AND (json_extract(j.content_json, '$.discoveryRetry.at') <= ? OR json_extract(j.content_json, '$.discoveryPendingAt') <= ?)
         AND json_extract(j.content_json, '$.verification.checkedUrl') = j.result_url
         AND json_extract(j.content_json, '$.verification.found') = 1 AND ${NOT_BLACKLISTED_JOB}
       ORDER BY j.updated_at LIMIT ?`,
      [now(), new Date(Date.now() - 180_000).toISOString(), limit],
    ).map(row => this.job(row));
  }
  /** Failed tool runs retry automatically with backoff; blocked results wait for a human. */
  autoRequeueFailed(maxAttempts: number) {
    const rows = this.all(
      `SELECT j.id, j.batch_id FROM lb_jobs j JOIN lb_batches b ON b.id = j.batch_id
       WHERE j.status = 'failed' AND b.status IN ('running', 'completed')
         AND j.submission_intent_at IS NULL AND j.attempts < ? AND j.updated_at <= ?`,
      [maxAttempts, new Date(Date.now() - 3 * 60_000).toISOString()],
    );
    if (!rows.length) return 0;
    this.tx(() => {
      const ts = now();
      for (const row of rows) {
        this.db.run("UPDATE lb_jobs SET status='queued', stage='自动重试', updated_at=? WHERE id=?", [ts, String(row.id)]);
        this.db.run("UPDATE lb_batches SET status='running', updated_at=? WHERE id=? AND status='completed'", [ts, String(row.batch_id)]);
      }
    });
    return rows.length;
  }
  recoverInterruptedDetails(): { count: number; requeuedIds: string[] } {
    // A parked job loses its browser page when the service restarts: it stays in the attention list as a plain "needs a person" job.
    const parked = this.all("SELECT id, content_json FROM lb_jobs WHERE status = 'needs_human' AND content_json LIKE '%\"human\":%'");
    if (parked.length) this.tx(() => {
      for (const row of parked) {
        const { human: _gone, ...rest } = parse<Record<string, unknown>>(row.content_json, {});
        this.db.run(`UPDATE lb_jobs SET content_json = ?, stage = CASE WHEN submission_intent_at IS NOT NULL
          THEN '服务重启，页面已丢失。已有提交记录，请核验，勿重复提交'
          ELSE '服务重启，页面已丢失，处理后请点「重试」' END, updated_at = ? WHERE id = ?`, [json(rest), now(), String(row.id)]);
      }
    });
    // 旧版本的模型中断可能留下带意图的排队任务。与提交时中断一样，只允许后续核验。
    const rows = this.all(`SELECT id, batch_id, submission_intent_at FROM lb_jobs
      WHERE status = 'running' OR (status = 'queued' AND submission_intent_at IS NOT NULL)`);
    const requeuedIds: string[] = [];
    this.tx(() => {
      const ts = now();
      for (const row of rows) {
        const id = String(row.id);
        const batchId = String(row.batch_id);
        const uncertain = row.submission_intent_at != null;
        this.db.run("UPDATE lb_jobs SET status=?, reason=?, next_check_at=?, updated_at=? WHERE id=?", [uncertain ? "uncertain" : "queued", uncertain ? "服务在提交后中断，等待自动核验" : "服务重启，重新排队", uncertain ? ts : null, ts, id]);
        if (!uncertain) {
          requeuedIds.push(id);
          this.db.run("UPDATE lb_batches SET status='running', updated_at=? WHERE id=? AND status='completed'", [ts, batchId]);
        }
      }
      // 兜底修复：仅当批次误标为 completed 且内部仍有排队/运行任务时重开，绝不触碰 paused 或 stopped 批次
      this.db.run(
        `UPDATE lb_batches SET status = 'running', updated_at = ?
         WHERE status = 'completed'
           AND EXISTS (SELECT 1 FROM lb_jobs j WHERE j.batch_id = lb_batches.id AND j.status IN ('queued', 'running'))`,
        [ts],
      );
    });
    return { count: rows.length, requeuedIds };
  }
  recoverInterrupted() {
    return this.recoverInterruptedDetails().count;
  }
  private refreshBatch(id: string) {
    const batch = this.one("SELECT status FROM lb_batches WHERE id = ?", [id]);
    if (!batch || batch.status !== "running") return;
    const maxRetries = maxJobAttempts();
    const activeOrRetryable = this.count(
      "SELECT COUNT(*) count FROM lb_jobs WHERE batch_id = ? AND (status IN ('queued','running') OR (status = 'failed' AND submission_intent_at IS NULL AND attempts < ?))",
      [id, maxRetries],
    );
    if (!activeOrRetryable) {
      this.db.run("UPDATE lb_batches SET status='completed', updated_at=? WHERE id=?", [now(), id]);
    }
  }

  // ---------- replayable recipes ----------
  private recipe(row: Row): Recipe {
    return {
      id: Number(row.id), sourceHost: String(row.source_host), status: row.status as Recipe["status"], startUrl: String(row.start_url),
      steps: parse<RecipeStep[]>(row.steps_json, []), successCount: Number(row.success_count), failureCount: Number(row.failure_count),
      consecutiveFailures: Number(row.consecutive_failures), lastUsedAt: str(row.last_used_at), sourceJobId: str(row.source_job_id), createdAt: String(row.created_at),
    };
  }
  /** The recipe a new job may replay: the newest active one for the site. */
  getRecipe(host: string): Recipe | null {
    const row = this.one("SELECT * FROM lb_recipes WHERE source_host = ? AND status = 'active' ORDER BY id DESC LIMIT 1", [normalizeHost(host).host]);
    return row ? this.recipe(row) : null;
  }
  /**
   * 跨域名平台级通用配方复用：
   * 从已成功验证的同平台活跃配方中，挑选最简洁通用的一条（不含跨站 navigate，且清空 startUrl 仅在当前页原地回放）。
   * 任何一步不匹配会自动交回通用 Agent，且不污染源站配方健康度。
   */
  findPlatformRecipe(platform: "wix-blog" | "wordpress-comment", excludeHost: string): { recipe: Recipe; templateHost: string } | null {
    const excluded = normalizeHost(excludeHost).host;
    const rows = platform === "wix-blog"
      ? this.all(
          `SELECT r.* FROM lb_recipes r
           JOIN lb_sites s ON s.source_host = r.source_host
           WHERE r.status = 'active' AND r.source_host != ? AND r.consecutive_failures = 0
             AND (s.entry_url LIKE '%/post/%' OR s.entry_url LIKE '%/single-post/%')
             AND r.steps_json LIKE '%"paste_link"%'
             AND r.steps_json NOT LIKE '%"navigate"%'
           ORDER BY r.success_count DESC, length(r.steps_json) ASC LIMIT 12`,
          [excluded],
        )
      : this.all(
          `SELECT r.* FROM lb_recipes r
           JOIN lb_sites s ON s.source_host = r.source_host
           WHERE r.status = 'active' AND r.source_host != ? AND r.consecutive_failures = 0
             AND s.link_type = '博客评论外链'
             AND r.steps_json NOT LIKE '%"navigate"%'
             AND r.steps_json NOT LIKE '%"google_login"%'
             AND r.steps_json NOT LIKE '%"fill_password"%'
             AND (r.steps_json LIKE '%Post Comment%' OR r.steps_json LIKE '%Website%' OR r.steps_json LIKE '%"slot":"url"%')
           ORDER BY r.success_count DESC, length(r.steps_json) ASC LIMIT 12`,
          [excluded],
        );
    for (const row of rows) {
      const parsed = this.recipe(row);
      // 过滤过长或包含复杂异常修复步骤的配方，只复用清晰简洁的通用路径
      if (parsed.steps.length < 2 || parsed.steps.length > 10) continue;
      if (!parsed.steps.some((step) => step.submit)) continue;
      return { recipe: { ...parsed, startUrl: "" }, templateHost: parsed.sourceHost };
    }
    return null;
  }
  /** Latest recipe in any state, for display. */
  getRecipeAny(host: string): Recipe | null {
    const row = this.one("SELECT * FROM lb_recipes WHERE source_host = ? ORDER BY id DESC LIMIT 1", [normalizeHost(host).host]);
    return row ? this.recipe(row) : null;
  }
  /** A newer successful path replaces the older one (which is kept as stale for reference). */
  saveRecipe(host: string, data: { startUrl: string; steps: RecipeStep[]; sourceJobId: string }) {
    const sourceHost = normalizeHost(host).host;
    this.tx(() => {
      const ts = now();
      this.db.run("UPDATE lb_recipes SET status = 'stale', updated_at = ? WHERE source_host = ? AND status = 'active'", [ts, sourceHost]);
      this.db.run("INSERT INTO lb_recipes (source_host,status,start_url,steps_json,source_job_id,success_count,created_at,updated_at) VALUES (?,'active',?,?,?,1,?,?)",
        [sourceHost, data.startUrl, json(data.steps), data.sourceJobId, ts, ts]);
    });
    cloudSync.pushRecipeSave(sourceHost, data.startUrl, data.steps);
  }
  /** Two replays in a row that needed the agent to take over retire the recipe so it is re-learned. */
  recordRecipeOutcome(host: string, success: boolean) {
    const recipe = this.getRecipe(host);
    if (!recipe) return;
    this.tx(() => {
      const failures = success ? 0 : recipe.consecutiveFailures + 1;
      this.db.run("UPDATE lb_recipes SET success_count = success_count + ?, failure_count = failure_count + ?, consecutive_failures = ?, status = ?, last_used_at = ?, updated_at = ? WHERE id = ?",
        [success ? 1 : 0, success ? 0 : 1, failures, failures >= 2 ? "stale" : "active", now(), now(), recipe.id]);
    });
    cloudSync.pushRecipeOutcome(recipe.sourceHost, success);
  }
  setRecipeStatus(host: string, status: "active" | "disabled") {
    const recipe = this.getRecipeAny(host);
    if (!recipe) throw new Error("该站点还没有可回放的流程");
    this.tx(() => this.db.run("UPDATE lb_recipes SET status = ?, consecutive_failures = 0, updated_at = ? WHERE id = ?", [status, now(), recipe.id]));
    const updated = this.getRecipeAny(host)!;
    cloudSync.pushRecipeStatus(updated.sourceHost, status);
    return updated;
  }

  // ---------- cloud hub sync helpers (shared data only; projects/jobs/accounts stay strictly local) ----------
  getMeta(key: string): string | null {
    const row = this.one("SELECT value FROM lb_meta WHERE key = ?", [key]);
    return row ? String(row.value) : null;
  }
  setMeta(key: string, value: string, flush = false) {
    this.tx(() => {
      this.db.run("INSERT OR REPLACE INTO lb_meta (key,value) VALUES (?,?)", [key, value]);
    });
    if (flush) this.persistNow();
  }
  /** 导出全量共享数据（外链站点、标签、黑名单、站点笔记、回放配方、HTTP 模板、公共点击方案），严格不包含项目、任务、账密或统计。 */
  exportSharedSnapshot() {
    return {
      dimensions: this.all("SELECT key, label, hint, sort FROM lb_tag_dimensions ORDER BY sort ASC"),
      tags: this.all("SELECT dimension, name, name_key, source, confidence, created_at, updated_at FROM lb_tags ORDER BY id ASC"),
      aliases: this.all("SELECT a.dimension, a.alias_key, a.alias, t.name AS tag_name FROM lb_tag_aliases a JOIN lb_tags t ON t.id = a.tag_id"),
      blacklist: this.all("SELECT domain, created_at FROM backlink_domain_blacklist ORDER BY domain ASC"),
      sites: this.all("SELECT source_host, entry_url, title, link_type, status, block_code, block_reason, attributes_json, explored_at, created_at, updated_at FROM lb_sites ORDER BY source_host ASC"),
      siteTags: this.all("SELECT st.source_host, t.dimension, t.name AS tag_name, st.source, st.state, st.confidence, st.created_at FROM lb_site_tags st JOIN lb_tags t ON t.id = st.tag_id"),
      playbooks: this.all("SELECT source_host, version, ai_notes, human_guidance, author, change_note, created_at FROM lb_playbooks ORDER BY source_host ASC, version ASC"),
      recipes: this.all("SELECT source_host, status, start_url, steps_json, success_count, failure_count, consecutive_failures, last_used_at, created_at, updated_at FROM lb_recipes ORDER BY id ASC"),
      httpTemplates: this.all("SELECT source_host, kind, status, page_url, endpoint_url, method, payload_format, field_map_json, static_fields_json, hidden_field_names_json, success_hints_json, content_format, success_count, failure_count, consecutive_failures, last_used_at, created_at, updated_at FROM lb_http_templates ORDER BY source_host ASC"),
      clickSchemes: this.all("SELECT id, name, site_host, match_kind, match_reason, anchor_png, anchor_scale, secondary_png, roi_json, min_score, offset_x, offset_y, action, enabled, created_at, updated_at, last_used_at, success_count, fail_count, success_png, anchor_disappear, target_disappear FROM lb_click_schemes WHERE project_id IS NULL ORDER BY id ASC"),
    };
  }
  /** 将 Cloudflare Hub 下发的共享增量安全合并入本地镜像库（不覆盖本地更强的人工指导，不动项目与任务表）。 */
  mergeCloudSnapshot(delta: CloudPullDelta) {
    this.tx(() => {
      for (const d of delta.dimensions ?? []) {
        this.db.run(
          "INSERT INTO lb_tag_dimensions (key,label,hint,sort) VALUES (?,?,?,?) ON CONFLICT(key) DO UPDATE SET label=excluded.label, hint=excluded.hint, sort=excluded.sort",
          [d.key, d.label, d.hint, d.sort],
        );
      }
      for (const t of delta.tags ?? []) {
        this.db.run(
          "INSERT INTO lb_tags (dimension,name,name_key,source,confidence,created_at,updated_at) VALUES (?,?,?,?,?,?,?) ON CONFLICT(dimension,name_key) DO UPDATE SET name=excluded.name, updated_at=excluded.updated_at",
          [t.dimension, t.name, t.name_key, t.source, t.confidence, t.created_at, t.updated_at],
        );
      }
      const tagMap = new Map<string, number>();
      for (const row of this.all("SELECT id, dimension, name, name_key FROM lb_tags")) {
        tagMap.set(`${row.dimension}:${row.name}`, Number(row.id));
        tagMap.set(`${row.dimension}:${row.name_key}`, Number(row.id));
      }
      for (const a of delta.aliases ?? []) {
        const tid = tagMap.get(`${a.dimension}:${a.tag_name}`);
        if (tid) this.db.run("INSERT OR IGNORE INTO lb_tag_aliases (dimension,alias_key,alias,tag_id) VALUES (?,?,?,?)", [a.dimension, a.alias_key, a.alias, tid]);
      }
      for (const b of delta.blacklist ?? []) {
        this.db.run("INSERT OR IGNORE INTO backlink_domain_blacklist (domain,created_at) VALUES (?,?)", [b.domain, b.created_at]);
      }
      for (const s of delta.sites ?? []) {
        const existing = this.one("SELECT updated_at, status FROM lb_sites WHERE source_host = ?", [s.sourceHost]);
        if (!existing || String(s.updatedAt) >= String(existing.updated_at ?? "")) {
          this.db.run(
            `INSERT INTO lb_sites (source_host,entry_url,title,link_type,status,block_code,block_reason,attributes_json,explored_at,created_at,updated_at)
             VALUES (?,?,?,?,?,?,?,?,?,?,?)
             ON CONFLICT(source_host) DO UPDATE SET
               entry_url=excluded.entry_url, title=COALESCE(excluded.title, lb_sites.title),
               link_type=COALESCE(excluded.link_type, lb_sites.link_type), status=excluded.status,
               block_code=excluded.block_code, block_reason=excluded.block_reason,
               attributes_json=excluded.attributes_json, explored_at=COALESCE(excluded.explored_at, lb_sites.explored_at),
               updated_at=excluded.updated_at`,
            [s.sourceHost, s.entryUrl, s.title, s.linkType, s.status, s.blockCode, s.blockReason, json(s.attributes ?? {}), s.exploredAt, s.createdAt, s.updatedAt],
          );
        }
      }
      for (const st of delta.siteTags ?? []) {
        const tid = tagMap.get(`${st.dimension}:${st.tagName}`);
        if (!tid) continue;
        this.db.run(
          `INSERT INTO lb_site_tags (source_host,tag_id,source,state,confidence,created_at)
           VALUES (?,?,?,?,?,?)
           ON CONFLICT(source_host,tag_id) DO UPDATE SET source=excluded.source, state=excluded.state, confidence=excluded.confidence`,
          [st.sourceHost, tid, st.source, st.state, st.confidence, st.createdAt],
        );
      }
      for (const p of delta.playbooks ?? []) {
        this.db.run(
          "INSERT OR IGNORE INTO lb_playbooks (source_host,version,ai_notes,human_guidance,author,change_note,created_at) VALUES (?,?,?,?,?,?,?)",
          [p.sourceHost, p.version, p.aiNotes, p.humanGuidance, p.author, p.changeNote, p.createdAt],
        );
      }
      for (const r of delta.recipes ?? []) {
        const found = this.one("SELECT id FROM lb_recipes WHERE source_host = ? AND start_url = ? AND created_at = ?", [r.sourceHost, r.startUrl, r.createdAt]);
        if (found) {
          this.db.run(
            "UPDATE lb_recipes SET status=?, steps_json=?, success_count=?, failure_count=?, consecutive_failures=?, last_used_at=?, updated_at=? WHERE id=?",
            [r.status, json(r.steps), r.successCount, r.failureCount, r.consecutiveFailures, r.lastUsedAt, r.updatedAt, Number(found.id)],
          );
        } else {
          if (r.status === "active") {
            this.db.run("UPDATE lb_recipes SET status='stale' WHERE source_host = ? AND status = 'active'", [r.sourceHost]);
          }
          this.db.run(
            "INSERT INTO lb_recipes (source_host,status,start_url,steps_json,source_job_id,success_count,failure_count,consecutive_failures,last_used_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
            [r.sourceHost, r.status, r.startUrl, json(r.steps), null, r.successCount, r.failureCount, r.consecutiveFailures, r.lastUsedAt, r.createdAt, r.updatedAt],
          );
        }
      }
      for (const h of delta.httpTemplates ?? []) {
        const existing = this.one("SELECT updated_at FROM lb_http_templates WHERE source_host = ?", [h.source_host]);
        if (!existing || String(h.updated_at) >= String(existing.updated_at ?? "")) {
          this.db.run(
            `INSERT INTO lb_http_templates (
              source_host, kind, status, page_url, endpoint_url, method, payload_format, field_map_json,
              static_fields_json, hidden_field_names_json, success_hints_json, content_format,
              success_count, failure_count, consecutive_failures, last_used_at, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(source_host) DO UPDATE SET
               kind = excluded.kind, status = excluded.status, page_url = excluded.page_url, endpoint_url = excluded.endpoint_url,
               method = excluded.method, payload_format = excluded.payload_format, field_map_json = excluded.field_map_json,
               static_fields_json = excluded.static_fields_json, hidden_field_names_json = excluded.hidden_field_names_json,
               success_hints_json = excluded.success_hints_json, content_format = excluded.content_format,
               success_count = MAX(lb_http_templates.success_count, excluded.success_count),
               failure_count = MAX(lb_http_templates.failure_count, excluded.failure_count),
               consecutive_failures = excluded.consecutive_failures,
               last_used_at = COALESCE(excluded.last_used_at, lb_http_templates.last_used_at),
               updated_at = excluded.updated_at`,
            [
              h.source_host,
              h.kind,
              h.status || "active",
              h.page_url,
              h.endpoint_url,
              h.method || "POST",
              h.payload_format || "form",
              h.field_map_json || "{}",
              h.static_fields_json || "{}",
              h.hidden_field_names_json || "[]",
              h.success_hints_json || "[]",
              h.content_format || "plain",
              Number(h.success_count ?? 0),
              Number(h.failure_count ?? 0),
              Number(h.consecutive_failures ?? 0),
              h.last_used_at ?? null,
              h.created_at,
              h.updated_at,
            ],
          );
        }
      }
      // 应用云端管理员清理下发的墓碑（只清共享资产，绝不触碰本机用户项目与历史任务记录）
      for (const tomb of delta.tombstones ?? []) {
        const p = tomb.payload ?? {};
        if (tomb.entityType === "site" && typeof p.sourceHost === "string" && p.sourceHost) {
          const host = p.sourceHost;
          this.db.run("DELETE FROM lb_playbooks WHERE source_host = ?", [host]);
          this.db.run("DELETE FROM lb_recipes WHERE source_host = ?", [host]);
          this.db.run("DELETE FROM lb_site_tags WHERE source_host = ?", [host]);
          this.db.run("DELETE FROM lb_http_templates WHERE source_host = ?", [host]);
          this.db.run("DELETE FROM lb_sites WHERE source_host = ?", [host]);
        } else if (tomb.entityType === "playbook" && typeof p.sourceHost === "string" && p.version != null) {
          this.db.run("DELETE FROM lb_playbooks WHERE source_host = ? AND version = ?", [p.sourceHost, Number(p.version)]);
        } else if (
          tomb.entityType === "recipe" &&
          typeof p.sourceHost === "string" &&
          typeof p.startUrl === "string" &&
          typeof p.createdAt === "string"
        ) {
          this.db.run("DELETE FROM lb_recipes WHERE source_host = ? AND start_url = ? AND created_at = ?", [
            p.sourceHost,
            p.startUrl,
            p.createdAt,
          ]);
        } else if (tomb.entityType === "http_template" && typeof p.sourceHost === "string" && p.sourceHost) {
          this.db.run("DELETE FROM lb_http_templates WHERE source_host = ?", [p.sourceHost]);
        } else if (
          tomb.entityType === "site_tag" &&
          typeof p.sourceHost === "string" &&
          typeof p.dimension === "string" &&
          typeof p.tagName === "string"
        ) {
          const tid = tagMap.get(`${p.dimension}:${p.tagName}`);
          if (tid) this.db.run("DELETE FROM lb_site_tags WHERE source_host = ? AND tag_id = ?", [p.sourceHost, tid]);
        } else if (tomb.entityType === "tag" && typeof p.dimension === "string" && (typeof p.nameKey === "string" || typeof p.name === "string")) {
          const tagRow = this.one(
            "SELECT id FROM lb_tags WHERE dimension = ? AND (name_key = ? OR name = ?)",
            [p.dimension, typeof p.nameKey === "string" ? p.nameKey : "", typeof p.name === "string" ? p.name : ""],
          );
          if (tagRow) {
            const ref = this.one("SELECT COUNT(*) AS c FROM lb_site_tags WHERE tag_id = ?", [Number(tagRow.id)]);
            if (Number(ref?.c ?? 0) === 0) {
              this.db.run("DELETE FROM lb_tag_aliases WHERE tag_id = ?", [Number(tagRow.id)]);
              this.db.run("DELETE FROM lb_tags WHERE id = ?", [Number(tagRow.id)]);
            }
          }
        }
      }
    });
  }

  /** One row per model call; written without a full persist because the next job event persists anyway. */
  recordUsage(jobId: string | null, usage: { cacheHitTokens: number; cacheMissTokens: number; outputTokens: number }) {
    const projectId = jobId ? str(this.one("SELECT project_id FROM lb_jobs WHERE id = ?", [jobId])?.project_id) : null;
    this.db.run("INSERT INTO lb_model_usage (job_id,project_id,cache_hit,cache_miss,output,created_at) VALUES (?,?,?,?,?,?)", [jobId, projectId, usage.cacheHitTokens, usage.cacheMissTokens, usage.outputTokens, now()]);
  }
  /** Token totals, optionally for one project / one job / since a time. */
  usage(filter: { projectId?: string; jobId?: string; since?: string } = {}) {
    const conditions: string[] = [];
    const params: SqlValue[] = [];
    if (filter.projectId) { conditions.push("project_id = ?"); params.push(filter.projectId); }
    if (filter.jobId) { conditions.push("job_id = ?"); params.push(filter.jobId); }
    if (filter.since) { conditions.push("created_at >= ?"); params.push(filter.since); }
    const row = this.one(`SELECT COUNT(*) calls, COALESCE(SUM(cache_hit),0) hit, COALESCE(SUM(cache_miss),0) miss, COALESCE(SUM(output),0) output FROM lb_model_usage ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""}`, params)!;
    const calls = Number(row.calls), hit = Number(row.hit), miss = Number(row.miss), output = Number(row.output);
    const cost = computeUsageCostCny(hit, miss, output);
    return { calls, cacheHitTokens: hit, cacheMissTokens: miss, outputTokens: output, cacheHitRate: hit + miss ? hit / (hit + miss) : 0, cost: calls > 0 ? cost : null };
  }
  addEvent(jobId: string, message: string, level: JobEvent["level"] = "info", data: unknown = null) {
    this.db.run("INSERT INTO lb_job_events (job_id,level,message,data_json,created_at) VALUES (?,?,?,?,?)", [jobId, level, message.slice(0, 2000), data == null ? null : json(data).slice(0, 8000), now()]);
    this.persist();
  }
  listEvents(jobId: string, afterId = 0): JobEvent[] {
    return this.all("SELECT * FROM lb_job_events WHERE job_id = ? AND id > ? ORDER BY id LIMIT 1000", [jobId, afterId]).map((row) => ({
      id: Number(row.id), jobId: String(row.job_id), level: row.level as JobEvent["level"], message: String(row.message), data: parse(row.data_json, null), createdAt: String(row.created_at),
    }));
  }

  // ---------- articles & long-term channels ----------
  private publication(row: Row): ArticlePublication {
    return {
      id: String(row.id),
      articleId: String(row.article_id),
      sourceHost: String(row.source_host),
      jobId: str(row.job_id),
      publishMode: (row.publish_mode === "draft" ? "draft" : "publish") as ArticlePublishMode,
      status: row.status as JobStatus,
      stage: String(row.stage ?? ""),
      reason: str(row.reason),
      publishedUrl: str(row.published_url),
      linkRel: str(row.link_rel),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  private article(row: Row, pubs: ArticlePublication[]): Article {
    const counts = { total: pubs.length, live: 0, drafted: 0, active: 0, failed: 0 };
    for (const p of pubs) {
      if (p.status === "live") counts.live++;
      else if (p.status === "submitted" && p.publishMode === "draft") counts.drafted++;
      else if (p.status === "queued" || p.status === "running" || p.status === "submitted") counts.active++;
      else if (["failed", "blocked", "needs_human", "uncertain"].includes(p.status)) counts.failed++;
    }
    return {
      id: String(row.id),
      externalId: str(row.external_id),
      projectId: str(row.project_id),
      projectName: str(row.project_name),
      title: String(row.title),
      slug: String(row.slug),
      summary: str(row.summary),
      bodyMarkdown: String(row.body_markdown),
      bodyHtml: String(row.body_html),
      tags: parse<string[]>(row.tags_json, []),
      coverImageUrl: str(row.cover_image_url),
      canonicalUrl: str(row.canonical_url),
      targetUrl: str(row.target_url),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
      publications: pubs,
      counts,
    };
  }

  /** 创建或按 externalId 幂等更新一篇标准文章；若传入 platforms 则立刻创建分发任务队列 */
  createArticle(input: {
    externalId?: string | null;
    projectId?: string | null;
    title: string;
    slug?: string | null;
    summary?: string | null;
    bodyMarkdown: string;
    tags?: string[];
    coverImageUrl?: string | null;
    canonicalUrl?: string | null;
    targetUrl?: string | null;
    platforms?: string[];
    publishMode?: ArticlePublishMode;
    skipHuman?: boolean;
  }): { article: Article; dispatch?: { batch: Batch; created: number; skipped: Record<string, number> } } {
    const title = input.title.trim();
    const bodyMarkdown = input.bodyMarkdown.trim();
    if (!title) throw new Error("文章标题不能为空");
    if (bodyMarkdown.length < 20) throw new Error("文章正文过短（至少 20 字）");
    const project = input.projectId ? this.getProject(input.projectId) : null;
    if (input.projectId && !project) throw new Error("关联项目不存在");
    const slug = (input.slug?.trim() || slugify(title)).slice(0, 120);
    const bodyHtml = markdownToHtml(bodyMarkdown);
    const tags = [...new Set((input.tags ?? []).map((t) => t.trim()).filter(Boolean))].slice(0, 8);
    // 目标核验外链优先级：显式 targetUrl > 关联项目落地页 > 正文首条外链
    const targetUrl = input.targetUrl?.trim() || project?.landingPageUrl || extractMarkdownLinks(bodyMarkdown)[0] || null;
    const externalId = input.externalId?.trim() || null;

    let articleId = "";
    this.tx(() => {
      const ts = now();
      const existing = externalId ? this.one("SELECT id FROM lb_articles WHERE external_id = ?", [externalId]) : null;
      if (existing) {
        articleId = String(existing.id);
        this.db.run(
          `UPDATE lb_articles SET project_id=?, title=?, slug=?, summary=?, body_markdown=?, body_html=?, tags_json=?, cover_image_url=?, canonical_url=?, target_url=?, updated_at=? WHERE id=?`,
          [project?.id ?? null, title, slug, input.summary?.trim() || null, bodyMarkdown, bodyHtml, json(tags), input.coverImageUrl?.trim() || null, input.canonicalUrl?.trim() || null, targetUrl, ts, articleId],
        );
      } else {
        articleId = randomUUID();
        this.db.run(
          `INSERT INTO lb_articles (id, external_id, project_id, title, slug, summary, body_markdown, body_html, tags_json, cover_image_url, canonical_url, target_url, created_at, updated_at)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
          [articleId, externalId, project?.id ?? null, title, slug, input.summary?.trim() || null, bodyMarkdown, bodyHtml, json(tags), input.coverImageUrl?.trim() || null, input.canonicalUrl?.trim() || null, targetUrl, ts, ts],
        );
      }
    });

    let dispatch: { batch: Batch; created: number; skipped: Record<string, number> } | undefined;
    if (input.platforms && input.platforms.length > 0) {
      dispatch = this.publishArticle(articleId, input.platforms, input.publishMode ?? "publish", Boolean(input.skipHuman));
    }
    return { article: this.getArticle(articleId)!, dispatch };
  }

  getArticle(id: string): Article | null {
    const row = this.one(
      `SELECT a.*, p.name AS project_name FROM lb_articles a LEFT JOIN outreach_tasks p ON p.id = a.project_id WHERE a.id = ?`,
      [id],
    );
    if (!row) return null;
    const pubs = this.all("SELECT * FROM lb_article_publications WHERE article_id = ? ORDER BY updated_at DESC, source_host", [id]).map((r) => this.publication(r));
    return this.article(row, pubs);
  }

  listArticles(filter: Pagination & { projectId?: string } = {}): Page<Article> {
    const { page, pageSize, offset } = pageParams(filter);
    const conditions: string[] = ["1=1"];
    const params: SqlValue[] = [];
    if (filter.search?.trim()) {
      const q = like(filter.search);
      conditions.push("(a.title LIKE ? ESCAPE '\\' OR COALESCE(a.summary,'') LIKE ? ESCAPE '\\' OR COALESCE(a.tags_json,'') LIKE ? ESCAPE '\\')");
      params.push(q, q, q);
    }
    if (filter.projectId) {
      conditions.push("a.project_id = ?");
      params.push(filter.projectId);
    }
    const where = `WHERE ${conditions.join(" AND ")}`;
    const rows = this.all(
      `SELECT a.*, p.name AS project_name FROM lb_articles a LEFT JOIN outreach_tasks p ON p.id = a.project_id ${where} ORDER BY a.updated_at DESC LIMIT ? OFFSET ?`,
      [...params, pageSize, offset],
    );
    const ids = rows.map((r) => String(r.id));
    const pubsByArticle = new Map<string, ArticlePublication[]>();
    if (ids.length) {
      for (const pubRow of this.all(`SELECT * FROM lb_article_publications WHERE article_id IN (${placeholders(ids)}) ORDER BY updated_at DESC, source_host`, ids)) {
        const pub = this.publication(pubRow);
        const list = pubsByArticle.get(pub.articleId) ?? [];
        list.push(pub);
        pubsByArticle.set(pub.articleId, list);
      }
    }
    const total = this.count(`SELECT COUNT(*) count FROM lb_articles a ${where}`, params);
    return {
      records: rows.map((r) => this.article(r, pubsByArticle.get(String(r.id)) ?? [])),
      total, page, pageSize, totalPages: Math.ceil(total / pageSize),
    };
  }

  deleteArticle(id: string) {
    this.tx(() => {
      const jobIds = this.all("SELECT job_id FROM lb_article_publications WHERE article_id = ? AND job_id IS NOT NULL", [id]).map((r) => String(r.job_id));
      for (const jobId of jobIds) {
        this.db.run("DELETE FROM lb_job_events WHERE job_id = ?", [jobId]);
        this.db.run("DELETE FROM lb_jobs WHERE id = ?", [jobId]);
      }
      this.db.run("DELETE FROM lb_article_publications WHERE article_id = ?", [id]);
      this.db.run("DELETE FROM lb_articles WHERE id = ?", [id]);
    });
  }

  /** 将指定文章下发到一个或多个长期发文阵地（按 article_id × source_host 去重，同一平台可无限发不同文章） */
  publishArticle(articleId: string, hostsInput: string[], publishMode: ArticlePublishMode = "publish", skipHuman = false) {
    const article = this.getArticle(articleId);
    if (!article) throw new Error("文章不存在");
    const hosts = [...new Set(hostsInput.map((h) => normalizeHost(h).host))];
    if (!hosts.length) throw new Error("请至少选择一个发布阵地");
    const project = article.projectId ? this.getProject(article.projectId) : null;
    const batchId = randomUUID();
    const skipped: Record<string, number> = {};
    const skip = (reason: string) => { skipped[reason] = (skipped[reason] ?? 0) + 1; };
    let created = 0;

    this.tx(() => {
      const ts = now();
      const batchName = `文章分发：${article.title.slice(0, 48)}（${hosts.length} 阵地）`;
      this.db.run("INSERT INTO lb_batches (id,name,kind,status,created_at,updated_at) VALUES (?,?,'article','running',?,?)", [batchId, batchName, ts, ts]);

      for (const host of hosts) {
        const site = this.getSite(host);
        if (!site) { skip("阵地不存在"); continue; }
        if (this.isBlacklisted(host)) { skip("黑名单"); continue; }
        if (site.status === "unsupported") { skip("阵地不支持"); continue; }

        const existingPub = this.one("SELECT * FROM lb_article_publications WHERE article_id = ? AND source_host = ?", [articleId, host]);
        const entryUrl = site.attributes.editorUrl || site.entryUrl;
        const jobContent = { articleId, publishMode, ...(skipHuman ? { skipHuman: true } : {}) };

        if (existingPub) {
          const existingJob = existingPub.job_id ? this.getJob(String(existingPub.job_id)) : null;
          if (existingJob && ["queued", "running"].includes(existingJob.status)) {
            skip("已在队列中");
            continue;
          }
          if (existingJob && (existingJob.submissionIntentAt || POSTED_JOB_STATUSES.includes(existingJob.status))) {
            skip("本篇已发布到该阵地");
            continue;
          }
          if (existingJob) {
            this.requeue(existingJob.id, batchId, entryUrl, project, { skipHuman, publishMode });
            this.db.run(
              "UPDATE lb_article_publications SET publish_mode=?, status='queued', stage='', reason=NULL, updated_at=? WHERE id=?",
              [publishMode, ts, String(existingPub.id)],
            );
            this.db.run("INSERT INTO lb_job_events (job_id,level,message,created_at) VALUES (?,?,?,?)", [existingJob.id, "info", `重新下发文章《${article.title.slice(0, 40)}》`, ts]);
            created++;
            continue;
          }
        }

        const jobId = randomUUID();
        this.db.run(
          `INSERT INTO lb_jobs (id,batch_id,kind,project_id,source_host,entry_url,status,project_snapshot_json,content_json,created_at,updated_at)
           VALUES (?,?,'article',?,?,?,'queued',?,?,?,?)`,
          [jobId, batchId, project?.id ?? null, host, entryUrl, project ? json(project) : null, json(jobContent), ts, ts],
        );
        if (existingPub) {
          this.db.run(
            "UPDATE lb_article_publications SET job_id=?, publish_mode=?, status='queued', stage='', reason=NULL, updated_at=? WHERE id=?",
            [jobId, publishMode, ts, String(existingPub.id)],
          );
        } else {
          this.db.run(
            `INSERT INTO lb_article_publications (id,article_id,source_host,job_id,publish_mode,status,stage,created_at,updated_at)
             VALUES (?,?,?,?,?,'queued','',?,?)`,
            [randomUUID(), articleId, host, jobId, publishMode, ts, ts],
          );
        }
        created++;
      }

      if (!created) {
        this.db.run("DELETE FROM lb_batches WHERE id = ?", [batchId]);
        throw new Error(`没有可创建的文章分发任务：${Object.entries(skipped).map(([r, c]) => `${r} ${c}`).join("，") || "无"}`);
      }
    });

    return { batch: this.getBatch(batchId)!, created, skipped };
  }

  /** 列出全部合规「长期发文阵地」及其专栏地址、累计上线篇数、最近发文时间 */
  listArticleChannels(): ArticleChannel[] {
    const rows = this.all(`
      SELECT site.*,
        (SELECT COUNT(*) FROM lb_article_publications ap WHERE ap.source_host = site.source_host AND ap.status = 'live') AS published_count,
        (SELECT COUNT(*) FROM lb_article_publications ap WHERE ap.source_host = site.source_host) AS total_jobs,
        (SELECT MAX(ap.updated_at) FROM lb_article_publications ap WHERE ap.source_host = site.source_host AND ap.status IN ('live','submitted')) AS last_published_at,
        (SELECT p.human_guidance FROM lb_playbooks p WHERE p.source_host = site.source_host ORDER BY p.version DESC LIMIT 1) AS human_guidance
      FROM lb_sites site
      WHERE ${NOT_BLACKLISTED}
        AND site.status != 'unsupported'
        AND (
          site.link_type = '长期发文阵地'
          OR EXISTS (
            SELECT 1 FROM lb_site_tags st JOIN lb_tags t ON t.id = st.tag_id
            WHERE st.source_host = site.source_host AND t.name = '长期发文阵地'
          )
        )
      ORDER BY published_count DESC, site.updated_at DESC, site.source_host
    `);
    return rows.map((row) => {
      const attrs = parse<SiteAttributes>(row.attributes_json, {});
      const account = this.getAccount(String(row.entry_url));
      return {
        sourceHost: String(row.source_host),
        entryUrl: String(row.entry_url),
        title: str(row.title),
        status: row.status as SiteStatus,
        linkType: str(row.link_type),
        blogUrl: attrs.blogUrl ?? null,
        editorUrl: attrs.editorUrl ?? null,
        publishedCount: Number(row.published_count ?? 0),
        totalJobs: Number(row.total_jobs ?? 0),
        lastPublishedAt: str(row.last_published_at),
        accountMethod: account?.method ?? null,
        accountStatus: account?.status ?? null,
        humanGuidance: String(row.human_guidance ?? ""),
      };
    });
  }

  /** 更新长期发文阵地的自有专栏地址与直接新建文章入口 URL */
  updateChannelUrls(host: string, patch: { blogUrl?: string | null; editorUrl?: string | null }) {
    const site = this.getSite(host);
    if (!site) throw new Error("阵地不存在");
    const nextAttrs: SiteAttributes = { ...site.attributes };
    if (patch.blogUrl !== undefined) {
      if (patch.blogUrl) nextAttrs.blogUrl = patch.blogUrl;
      else delete nextAttrs.blogUrl;
    }
    if (patch.editorUrl !== undefined) {
      if (patch.editorUrl) nextAttrs.editorUrl = patch.editorUrl;
      else delete nextAttrs.editorUrl;
    }
    this.tx(() => {
      this.db.run("UPDATE lb_sites SET attributes_json = ?, updated_at = ? WHERE source_host = ?", [json(nextAttrs), now(), site.sourceHost]);
    });
    const updated = this.getSite(site.sourceHost);
    if (updated) cloudSync.pushSite(updated);
    return this.listArticleChannels().find((c) => c.sourceHost === site.sourceHost) ?? null;
  }

  /** 文章分发总览统计（全库聚合，排除黑名单） */
  getArticleStats(): ArticleStats {
    const channelTotal = this.listArticleChannels().length;
    return {
      articleTotal: this.count("SELECT COUNT(*) count FROM lb_articles"),
      channelTotal,
      publicationsTotal: this.count("SELECT COUNT(*) count FROM lb_article_publications"),
      liveTotal: this.count("SELECT COUNT(*) count FROM lb_article_publications WHERE status = 'live'"),
      activeTotal: this.count("SELECT COUNT(*) count FROM lb_article_publications WHERE status IN ('queued','running')"),
    };
  }

  // ---------- overview ----------
  getStats() {
    const sites: Record<string, number> = {};
    for (const row of this.all(`SELECT site.status, COUNT(*) count FROM lb_sites site WHERE ${NOT_BLACKLISTED} GROUP BY site.status`)) sites[String(row.status)] = Number(row.count);
    const jobs: Record<string, number> = {};
    for (const row of this.all("SELECT status, COUNT(*) count FROM lb_jobs WHERE kind = 'publish' GROUP BY status")) jobs[String(row.status)] = Number(row.count);
    const blockCodes: Record<string, number> = {};
    for (const row of this.all(`SELECT site.block_code, COUNT(*) count FROM lb_sites site WHERE ${NOT_BLACKLISTED} AND site.block_code IS NOT NULL GROUP BY site.block_code`)) blockCodes[String(row.block_code)] = Number(row.count);
    const usableSiteTotal = (sites.workable ?? 0) + (sites.unexplored ?? 0);
    const unusableSiteTotal = (sites.blocked ?? 0) + (sites.unsupported ?? 0);
    const autoSkippedSiteTotal = this.count(
      `SELECT COUNT(*) count FROM lb_sites site WHERE ${NOT_BLACKLISTED} AND ${AUTO_SKIP_UNEXPLORED_PREDICATE}`,
    );
    const freshSiteTotal = Math.max(0, (sites.unexplored ?? 0) - autoSkippedSiteTotal);
    const readySiteTotal = (sites.workable ?? 0) + freshSiteTotal;
    const excludedSiteTotal = autoSkippedSiteTotal + unusableSiteTotal;
    return {
      siteTotal: Object.values(sites).reduce((a, b) => a + b, 0),
      usableSiteTotal,
      unusableSiteTotal,
      readySiteTotal,
      freshSiteTotal,
      autoSkippedSiteTotal,
      excludedSiteTotal,
      sites, jobs, blockCodes, tagging: this.tags.stats(),
      queued: this.count("SELECT COUNT(*) count FROM lb_jobs j JOIN lb_batches b ON b.id = j.batch_id WHERE j.status = 'queued' AND b.status = 'running'"),
      needsHuman: this.count("SELECT COUNT(*) count FROM lb_jobs WHERE status = 'needs_human'"),
    };
  }

  /**
   * 每日发布统计聚合（供「数据统计」图表使用）：
   * - 按用户本地时区偏移（tzOffsetMinutes，同 JS Date.getTimezoneOffset，东八区为 -480）精确分日；
   * - 统计全库 publish + article 任务并排除黑名单，补齐区间内每一天（含 0 值日）；
   * - 同步返回今日/昨日/近7天/区间总览以及按项目分布。
   */
  getDailyStats(options: { days?: number; projectId?: string; tzOffsetMinutes?: number } = {}): DailyPublishStats {
    const days = Math.max(1, Math.min(90, Math.round(options.days ?? 14)));
    const projectId = options.projectId?.trim() || null;
    const tzOffsetMinutes = Number.isFinite(options.tzOffsetMinutes) ? Math.max(-840, Math.min(840, Math.round(options.tzOffsetMinutes!))) : -480;
    const shiftMs = -tzOffsetMinutes * 60_000;
    const toLocalDateKey = (ms: number) => new Date(ms + shiftMs).toISOString().slice(0, 10);

    const nowMs = Date.now();
    const todayKey = toLocalDateKey(nowMs);
    const yesterdayKey = toLocalDateKey(nowMs - 86_400_000);
    // 生成连续的日期序列（从 days-1 天前到今天）
    const dateKeys: string[] = [];
    for (let i = days - 1; i >= 0; i--) {
      dateKeys.push(toLocalDateKey(nowMs - i * 86_400_000));
    }
    const last7Set = new Set<string>();
    for (let i = 0; i < 7; i++) last7Set.add(toLocalDateKey(nowMs - i * 86_400_000));

    const map = new Map<string, DailyPublishPoint>();
    for (const date of dateKeys) {
      map.set(date, { date, live: 0, verified: 0, promoted: 0, submitted: 0, failed: 0, attempts: 0, dofollow: 0, tokens: 0, cost: 0 });
    }
    const startKey = dateKeys[0];
    // live_at 保留首次上线时间。再次待审后转回上线时，按实际变更日独立计数。
    const startMs = Date.parse(`${startKey}T00:00:00.000Z`) - shiftMs;
    const verified = this.all(
      `SELECT date(e.created_at, ?) AS day, COUNT(DISTINCT e.job_id) AS total
       FROM lb_job_events e JOIN lb_jobs j ON j.id = e.job_id
       WHERE ${VERIFIED_EVENT_CANDIDATE} AND e.created_at >= ? AND e.created_at < ?
         AND ${TRACKED_JOB} AND ${NOT_BLACKLISTED_JOB} ${projectId ? "AND j.project_id = ?" : ""}
         AND (e.data_json IS NOT NULL OR e.message <> '人工确认链接已上线' OR (
           SELECT (p.message GLOB '状态：* → submitted*' OR p.message GLOB '状态：* → uncertain*')
           FROM lb_job_events p WHERE p.job_id = e.job_id AND p.id < e.id AND p.message GLOB '状态：* → *'
           ORDER BY p.id DESC LIMIT 1
         ))
       GROUP BY day`,
      [`${-tzOffsetMinutes} minutes`, new Date(startMs).toISOString(), new Date(startMs + days * 86_400_000).toISOString(), ...(projectId ? [projectId] : [])],
    );
    for (const row of verified) {
      const point = map.get(String(row.day));
      if (point) point.verified = Number(row.total);
    }
    // SQL 预筛选留出 1 天时区缓冲，精确归天在 JS 里按用户本地时区计算
    const earliestIso = new Date(nowMs - (Math.max(days, 7) + 2) * 86_400_000).toISOString();

    const params: SqlValue[] = [earliestIso];
    const conds = [
      "j.kind IN ('publish', 'article')",
      NOT_BLACKLISTED_JOB,
      "COALESCE(j.live_at, j.submitted_at, j.updated_at) >= ?",
    ];
    if (projectId) {
      conds.push("j.project_id = ?");
      params.push(projectId);
    }

    const jobRows = this.all(
      `SELECT j.project_id, COALESCE(p.name, '文章阵地') project_name, j.kind, j.status, j.link_rel, j.live_at, j.submitted_at, j.updated_at,
              COALESCE(NULLIF(TRIM(s.link_type), ''), CASE WHEN j.kind = 'article' THEN '长期发文阵地' ELSE '未分类' END) link_type
       FROM lb_jobs j
       LEFT JOIN outreach_tasks p ON p.id = j.project_id
       LEFT JOIN lb_sites s ON s.source_host = j.source_host
       WHERE ${conds.join(" AND ")}`,
      params,
    );

    const projectMap = new Map<string, ProjectDailyBreakdown>();
    const linkTypeMap = new Map<string, LinkTypeDailyBreakdown>();
    let todayLive = 0, todayPromoted = 0, todaySubmitted = 0, todayTotal = 0, todayDofollow = 0, yesterdayLive = 0, last7DaysLive = 0, promotedLast7Days = 0;
    let promoteHoursSum = 0, promoteHoursCount = 0;

    for (const row of jobRows) {
      const status = String(row.status);
      if (!["live", "submitted", "blocked", "failed", "uncertain"].includes(status)) continue;
      const rawTime = status === "live"
        ? String(row.live_at || row.updated_at)
        : status === "submitted"
          ? String(row.submitted_at || row.updated_at)
          : String(row.updated_at);
      const parsedMs = Date.parse(rawTime);
      if (!Number.isFinite(parsedMs)) continue;
      const key = toLocalDateKey(parsedMs);
      const isDofollow = status === "live" && String(row.link_rel || "").toLowerCase() === "dofollow";
      const submittedMs = row.submitted_at ? Date.parse(String(row.submitted_at)) : Number.NaN;
      const liveMs = row.live_at ? Date.parse(String(row.live_at)) : Number.NaN;
      const isPromoted = status === "live" && Number.isFinite(submittedMs) && Number.isFinite(liveMs) && (liveMs - submittedMs) >= PROMOTED_LIVE_MS;

      if (key === todayKey) {
        todayTotal++;
        if (status === "live") {
          todayLive++;
          if (isDofollow) todayDofollow++;
          if (isPromoted) todayPromoted++;
        } else if (status === "submitted") {
          todaySubmitted++;
        }
      }
      if (key === yesterdayKey && status === "live") yesterdayLive++;
      if (last7Set.has(key) && status === "live") {
        last7DaysLive++;
        if (isPromoted) promotedLast7Days++;
      }

      const bucket = map.get(key);
      if (!bucket) continue;
      bucket.attempts++;
      if (status === "live") {
        bucket.live++;
        if (isDofollow) bucket.dofollow++;
        if (isPromoted) {
          bucket.promoted++;
          promoteHoursSum += (liveMs - submittedMs) / 3_600_000;
          promoteHoursCount++;
        }
      } else if (status === "submitted") {
        bucket.submitted++;
      } else {
        bucket.failed++;
      }

      if (key >= startKey) {
        const pid = row.project_id ? String(row.project_id) : "__article__";
        const pname = String(row.project_name || "文章阵地");
        let pstat = projectMap.get(pid);
        if (!pstat) {
          pstat = { projectId: pid, projectName: pname, live: 0, promoted: 0, submitted: 0, failed: 0, dofollow: 0, tokens: 0, cost: 0 };
          projectMap.set(pid, pstat);
        }
        if (status === "live") {
          pstat.live++;
          if (isDofollow) pstat.dofollow++;
          if (isPromoted) pstat.promoted++;
        } else if (status === "submitted") {
          pstat.submitted++;
        } else {
          pstat.failed++;
        }

        // 按外链类型聚合统计（用于数据统计页的外链类型分布卡片）
        const lt = String(row.link_type || "未分类");
        let lstat = linkTypeMap.get(lt);
        if (!lstat) {
          lstat = { linkType: lt, live: 0, submitted: 0, failed: 0, dofollow: 0 };
          linkTypeMap.set(lt, lstat);
        }
        if (status === "live") {
          lstat.live++;
          if (isDofollow) lstat.dofollow++;
        } else if (status === "submitted") {
          lstat.submitted++;
        } else {
          lstat.failed++;
        }
      }
    }

    // 聚合每日 Token 与模型费用消耗（含今日/昨日/近7天及按项目归属）
    const usageParams: SqlValue[] = [earliestIso];
    const usageConds = ["u.created_at >= ?"];
    if (projectId) {
      usageConds.push("u.project_id = ?");
      usageParams.push(projectId);
    }
    const usageRows = this.all(
      `SELECT u.project_id, COALESCE(p.name, '系统/探索') project_name, u.created_at,
              COALESCE(u.cache_hit, 0) hit, COALESCE(u.cache_miss, 0) miss, COALESCE(u.output, 0) output
       FROM lb_model_usage u
       LEFT JOIN outreach_tasks p ON p.id = u.project_id
       WHERE ${usageConds.join(" AND ")}`,
      usageParams,
    );
    let todayCost = 0, yesterdayCost = 0, last7DaysCost = 0;
    for (const row of usageRows) {
      const ms = Date.parse(String(row.created_at));
      if (!Number.isFinite(ms)) continue;
      const key = toLocalDateKey(ms);
      const hit = Number(row.hit) || 0;
      const miss = Number(row.miss) || 0;
      const output = Number(row.output) || 0;
      const tokens = hit + miss + output;
      const cost = computeUsageCostCny(hit, miss, output);

      if (key === todayKey) todayCost += cost;
      if (key === yesterdayKey) yesterdayCost += cost;
      if (last7Set.has(key)) last7DaysCost += cost;

      const bucket = map.get(key);
      if (bucket) {
        bucket.tokens += tokens;
        bucket.cost += cost;
      }

      if (key >= startKey && row.project_id) {
        const pid = String(row.project_id);
        let pstat = projectMap.get(pid);
        if (!pstat) {
          pstat = { projectId: pid, projectName: String(row.project_name || pid), live: 0, promoted: 0, submitted: 0, failed: 0, dofollow: 0, tokens: 0, cost: 0 };
          projectMap.set(pid, pstat);
        }
        pstat.tokens += tokens;
        pstat.cost += cost;
      }
    }

    // 实时待审池存量（全库或当前项目，不受统计天数窗口截断）
    const pendingConds = [TRACKED_JOB, "j.status IN ('submitted', 'uncertain')", NOT_BLACKLISTED_JOB];
    const pendingParams: SqlValue[] = [];
    if (projectId) {
      pendingConds.push("j.project_id = ?");
      pendingParams.push(projectId);
    }
    const pendingRow = this.one(
      `SELECT COUNT(*) total,
              SUM(CASE WHEN j.next_check_at IS NOT NULL THEN 1 ELSE 0 END) rechecking,
              SUM(CASE WHEN j.next_check_at IS NULL THEN 1 ELSE 0 END) stale,
              SUM(CASE WHEN j.status = 'submitted' THEN 1 ELSE 0 END) submitted,
              SUM(CASE WHEN j.status = 'uncertain' THEN 1 ELSE 0 END) uncertain
       FROM lb_jobs j WHERE ${pendingConds.join(" AND ")}`,
      pendingParams,
    );
    const pendingTotal = Number(pendingRow?.total ?? 0);
    const pendingRechecking = Number(pendingRow?.rechecking ?? 0);
    const pendingStale = Number(pendingRow?.stale ?? 0);
    const pendingSubmitted = Number(pendingRow?.submitted ?? 0);
    const pendingUncertain = Number(pendingRow?.uncertain ?? 0);

    const daily = dateKeys.map((k) => map.get(k)!);
    let rangeLive = 0, rangePromoted = 0, rangeSubmitted = 0, rangeFailed = 0, rangeDofollow = 0, rangeTokens = 0, rangeCost = 0;
    let peakDay: { date: string; live: number } | null = null;
    for (const pt of daily) {
      rangeLive += pt.live;
      rangePromoted += pt.promoted;
      rangeSubmitted += pt.submitted;
      rangeFailed += pt.failed;
      rangeDofollow += pt.dofollow;
      rangeTokens += pt.tokens;
      rangeCost += pt.cost;
      if (pt.live > 0 && (!peakDay || pt.live > peakDay.live)) {
        peakDay = { date: pt.date, live: pt.live };
      }
    }
    const denom = rangeLive + rangeSubmitted + rangeFailed;
    const rangeSuccessRate = denom > 0 ? Math.round(((rangeLive + rangeSubmitted) / denom) * 100) : 0;
    const avgPromoteHours = promoteHoursCount > 0 ? Math.round((promoteHoursSum / promoteHoursCount) * 10) / 10 : null;
    const byProject = [...projectMap.values()].sort((a, b) => (b.live + b.submitted) - (a.live + a.submitted) || b.cost - a.cost);
    const byLinkType = [...linkTypeMap.values()].sort(
      (a, b) => (b.live - a.live) || ((b.live + b.submitted) - (a.live + a.submitted)) || (b.failed - a.failed),
    );

    return {
      days,
      projectId,
      daily,
      summary: {
        todayLive,
        todayPromoted,
        todaySubmitted,
        todayTotal,
        todayDofollow,
        todayCost,
        yesterdayLive,
        yesterdayCost,
        last7DaysLive,
        last7DaysCost,
        rangeLive,
        rangePromoted,
        promotedLast7Days,
        rangeSubmitted,
        rangeFailed,
        rangeDofollow,
        rangeTokens,
        rangeCost,
        rangeSuccessRate,
        pendingTotal,
        pendingRechecking,
        pendingStale,
        pendingSubmitted,
        pendingUncertain,
        avgPromoteHours,
        peakDay,
      },
      byProject,
      byLinkType,
    };
  }

  /** 聚合待审与上线追踪 4 个状态桶的真实数量（排除黑名单，全库实时口径） */
  getPendingTrackSummary(projectId?: string): PendingTrackSummary {
    const pid = projectId?.trim() || null;
    const sevenDaysAgoIso = new Date(Date.now() - 7 * 86_400_000).toISOString();
    const nowIso = now();
    const conds = [TRACKED_JOB, NOT_BLACKLISTED_JOB];
    const params: SqlValue[] = [sevenDaysAgoIso, nowIso];
    if (pid) {
      conds.push("j.project_id = ?");
      params.push(pid);
    }
    const row = this.one(
      `SELECT
         SUM(CASE WHEN ${PROMOTED_LIVE_SQL} THEN 1 ELSE 0 END) promoted_total,
         SUM(CASE WHEN ${PROMOTED_LIVE_SQL} AND j.live_at >= ? THEN 1 ELSE 0 END) promoted_last_7_days,
         SUM(CASE WHEN j.status = 'live' THEN 1 ELSE 0 END) live_total,
         SUM(CASE WHEN j.status IN ('submitted','uncertain') AND j.next_check_at IS NOT NULL THEN 1 ELSE 0 END) rechecking_total,
         SUM(CASE WHEN j.status IN ('submitted','uncertain') AND j.next_check_at IS NULL THEN 1 ELSE 0 END) stale_total,
         SUM(CASE WHEN j.status = 'submitted' THEN 1 ELSE 0 END) submitted_total,
         SUM(CASE WHEN j.status = 'uncertain' THEN 1 ELSE 0 END) uncertain_total,
         SUM(CASE WHEN j.status IN ('submitted','uncertain') AND j.next_check_at IS NOT NULL AND j.next_check_at <= ? THEN 1 ELSE 0 END) due_now
       FROM lb_jobs j
       WHERE ${conds.join(" AND ")}`,
      params,
    );
    return {
      projectId: pid,
      promotedTotal: Number(row?.promoted_total ?? 0),
      promotedLast7Days: Number(row?.promoted_last_7_days ?? 0),
      liveTotal: Number(row?.live_total ?? 0),
      recheckingTotal: Number(row?.rechecking_total ?? 0),
      staleTotal: Number(row?.stale_total ?? 0),
      submittedTotal: Number(row?.submitted_total ?? 0),
      uncertainTotal: Number(row?.uncertain_total ?? 0),
      dueNow: Number(row?.due_now ?? 0),
    };
  }

  private mapBoostLink(row: Row): BoostLink {
    return {
      id: String(row.id),
      projectId: String(row.project_id),
      url: String(row.url),
      host: String(row.host),
      title: str(row.title),
      note: str(row.note),
      source: (String(row.source) === "auto" ? "auto" : "manual") as BoostLinkSource,
      sourceHost: str(row.source_host),
      sourceJobId: str(row.source_job_id),
      mentionCount: Number(row.mention_count ?? 0),
      targetMentions: Number(row.target_mentions ?? 3),
      status: (BOOST_LINK_STATUSES.includes(String(row.status) as BoostLinkStatus) ? String(row.status) : "active") as BoostLinkStatus,
      mentionedIn: parse<BoostLinkMention[]>(row.mentioned_in_json, []),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  boostLinkSummary(projectId: string): BoostLinkSummary {
    const row = this.one(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0) AS active,
              COALESCE(SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END), 0) AS done,
              COALESCE(SUM(CASE WHEN status = 'paused' THEN 1 ELSE 0 END), 0) AS paused
       FROM lb_boost_links WHERE project_id = ?`,
      [projectId],
    );
    return {
      total: Number(row?.total ?? 0),
      active: Number(row?.active ?? 0),
      done: Number(row?.done ?? 0),
      paused: Number(row?.paused ?? 0),
    };
  }

  listBoostLinks(projectId: string, status: BoostLinkStatus | "all" = "all"): { records: BoostLink[]; summary: BoostLinkSummary } {
    if (!this.getProject(projectId)) throw new Error("项目不存在");
    const whereStatus = status !== "all" && BOOST_LINK_STATUSES.includes(status) ? "AND status = ?" : "";
    const params: SqlValue[] = whereStatus ? [projectId, status] : [projectId];
    const rows = this.all(
      `SELECT * FROM lb_boost_links
       WHERE project_id = ? ${whereStatus}
       ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END, updated_at DESC, created_at DESC`,
      params,
    );
    return {
      records: rows.map((row) => this.mapBoostLink(row)),
      summary: this.boostLinkSummary(projectId),
    };
  }

  hasBoostLink(projectId: string, url: string): boolean {
    try {
      const { normalizedUrl } = normalizeBoostUrl(url);
      return Boolean(this.one("SELECT id FROM lb_boost_links WHERE project_id = ? AND normalized_url = ?", [projectId, normalizedUrl]));
    } catch {
      return false;
    }
  }

  addBoostLink(
    projectId: string,
    input: {
      url: string;
      title?: string | null;
      note?: string | null;
      targetMentions?: number;
      source?: BoostLinkSource;
      sourceHost?: string | null;
      sourceJobId?: string | null;
    },
  ): { link: BoostLink; created: boolean } {
    const project = this.getProject(projectId);
    if (!project) throw new Error("项目不存在");
    const { url, normalizedUrl, host } = normalizeBoostUrl(input.url);
    try {
      if (normalizeBoostUrl(project.landingPageUrl).normalizedUrl === normalizedUrl) {
        throw new Error("不能把项目主官网直接作为待引流链接");
      }
    } catch (error) {
      if (error instanceof Error && error.message.includes("主官网")) throw error;
    }
    const source: BoostLinkSource = input.source === "auto" ? "auto" : "manual";
    const targetMentions = Math.min(20, Math.max(1, Math.floor(Number(input.targetMentions) || 3)));
    const title = input.title?.trim() ? input.title.trim().slice(0, 120) : null;
    const note = input.note?.trim() ? input.note.trim().slice(0, 240) : null;
    const existingRow = this.one("SELECT * FROM lb_boost_links WHERE project_id = ? AND normalized_url = ?", [projectId, normalizedUrl]);
    const ts = now();
    if (existingRow) {
      const existing = this.mapBoostLink(existingRow);
      if (source === "auto") {
        // 已有人工完成或暂停记录时不得覆盖
        return { link: existing, created: false };
      }
      const nextTarget = input.targetMentions != null ? targetMentions : existing.targetMentions;
      const nextStatus: BoostLinkStatus = existing.status === "done" && nextTarget > existing.mentionCount ? "active" : existing.status;
      this.tx(() => {
        this.db.run(
          `UPDATE lb_boost_links
           SET title = COALESCE(?, title), note = COALESCE(?, note), target_mentions = ?, status = ?, updated_at = ?
           WHERE id = ?`,
          [title, note, nextTarget, nextStatus, ts, existing.id],
        );
      });
      return { link: this.mapBoostLink(this.one("SELECT * FROM lb_boost_links WHERE id = ?", [existing.id])!), created: false };
    }
    const id = randomUUID();
    this.tx(() => {
      this.db.run(
        `INSERT INTO lb_boost_links (id, project_id, url, normalized_url, host, title, note, source, source_host, source_job_id, mention_count, target_mentions, status, mentioned_in_json, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?,?,0,?,'active','[]',?,?)`,
        [id, projectId, url, normalizedUrl, host, title, note, source, input.sourceHost ?? host, input.sourceJobId ?? null, targetMentions, ts, ts],
      );
    });
    return { link: this.mapBoostLink(this.one("SELECT * FROM lb_boost_links WHERE id = ?", [id])!), created: true };
  }

  updateBoostLink(
    projectId: string,
    linkId: string,
    patch: { title?: string | null; note?: string | null; targetMentions?: number; status?: BoostLinkStatus },
  ): BoostLink {
    const existingRow = this.one("SELECT * FROM lb_boost_links WHERE id = ? AND project_id = ?", [linkId, projectId]);
    if (!existingRow) throw new Error("待引流链接不存在");
    const existing = this.mapBoostLink(existingRow);
    const title = patch.title !== undefined ? (patch.title?.trim() ? patch.title.trim().slice(0, 120) : null) : existing.title;
    const note = patch.note !== undefined ? (patch.note?.trim() ? patch.note.trim().slice(0, 240) : null) : existing.note;
    let targetMentions = patch.targetMentions != null
      ? Math.min(20, Math.max(1, Math.floor(Number(patch.targetMentions))))
      : existing.targetMentions;
    let status: BoostLinkStatus = patch.status && BOOST_LINK_STATUSES.includes(patch.status) ? patch.status : existing.status;
    if (status === "active" && existing.mentionCount >= targetMentions) {
      if (patch.status === "active") {
        targetMentions = Math.min(20, Math.max(targetMentions, existing.mentionCount + 1));
      } else {
        status = "done";
      }
    }
    const ts = now();
    this.tx(() => {
      this.db.run(
        "UPDATE lb_boost_links SET title = ?, note = ?, target_mentions = ?, status = ?, updated_at = ? WHERE id = ? AND project_id = ?",
        [title, note, targetMentions, status, ts, linkId, projectId],
      );
    });
    return this.mapBoostLink(this.one("SELECT * FROM lb_boost_links WHERE id = ?", [linkId])!);
  }

  deleteBoostLink(projectId: string, linkId: string): void {
    const row = this.one("SELECT id FROM lb_boost_links WHERE id = ? AND project_id = ?", [linkId, projectId]);
    if (!row) throw new Error("待引流链接不存在");
    this.tx(() => {
      this.db.run("DELETE FROM lb_boost_links WHERE id = ? AND project_id = ?", [linkId, projectId]);
    });
  }

  pickBoostLinks(projectId: string, excludeHost?: string | null, limit = 3): BoostLink[] {
    const cap = Math.max(1, Math.min(5, Math.floor(limit) || 3));
    const rows = this.all(
      `SELECT * FROM lb_boost_links
       WHERE project_id = ? AND status = 'active' AND mention_count < target_mentions
         AND NOT EXISTS (
           SELECT 1 FROM lb_jobs j WHERE lb_boost_links.source = 'auto' AND j.id = lb_boost_links.source_job_id
             AND (j.status <> 'live' OR substr(j.result_url, 1, instr(j.result_url || '#', '#') - 1) IS NOT lb_boost_links.url
             OR json_extract(j.content_json, '$.publicationReview.pageUrl') = lb_boost_links.url
             OR (json_extract(j.content_json, '$.discoverability.pageUrl') = lb_boost_links.url
               AND json_extract(j.content_json, '$.discoverability.status') = 'blocked'))
         )
       ORDER BY mention_count ASC, created_at ASC`,
      [projectId],
    );
    const picked: BoostLink[] = [];
    const seenHosts = new Set<string>();
    for (const row of rows) {
      const link = this.mapBoostLink(row);
      if (excludeHost && (sameOrSubHost(excludeHost, link.host) || sameOrSubHost(excludeHost, link.sourceHost))) {
        continue;
      }
      if (excludeHost && link.mentionedIn.some((m) => sameOrSubHost(excludeHost, m.host))) {
        continue;
      }
      if (seenHosts.has(link.host)) continue;
      seenHosts.add(link.host);
      picked.push(link);
      if (picked.length >= cap) break;
    }
    return picked;
  }

  pickBoostLink(projectId: string, excludeHost?: string | null): BoostLink | null {
    return this.pickBoostLinks(projectId, excludeHost, 1)[0] ?? null;
  }

  recordBoostMention(
    linkId: string,
    mention: { jobId: string; host: string; url?: string | null },
  ): { link: BoostLink; completedNow: boolean } | null {
    const row = this.one("SELECT * FROM lb_boost_links WHERE id = ?", [linkId]);
    if (!row) return null;
    const existing = this.mapBoostLink(row);
    if (existing.mentionedIn.some((m) => m.jobId === mention.jobId)) {
      return { link: existing, completedNow: false };
    }
    const nextCount = existing.mentionCount + 1;
    const nextMentions: BoostLinkMention[] = [
      ...existing.mentionedIn,
      { jobId: mention.jobId, host: mention.host, url: mention.url ?? null, at: now() },
    ];
    const nextStatus: BoostLinkStatus = nextCount >= existing.targetMentions ? "done" : existing.status;
    const completedNow = existing.status !== "done" && nextStatus === "done";
    const ts = now();
    this.tx(() => {
      this.db.run(
        "UPDATE lb_boost_links SET mention_count = ?, status = ?, mentioned_in_json = ?, updated_at = ? WHERE id = ?",
        [nextCount, nextStatus, json(nextMentions), ts, linkId],
      );
    });
    return { link: this.mapBoostLink(this.one("SELECT * FROM lb_boost_links WHERE id = ?", [linkId])!), completedNow };
  }
}
