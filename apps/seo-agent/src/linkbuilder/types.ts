export const SITE_STATUSES = ["unexplored", "workable", "blocked", "unsupported"] as const;
export type SiteStatus = (typeof SITE_STATUSES)[number];

export const JOB_KINDS = ["explore", "publish", "article"] as const;
export type JobKind = (typeof JOB_KINDS)[number];

export const ARTICLE_PUBLISH_MODES = ["publish", "draft"] as const;
export type ArticlePublishMode = (typeof ARTICLE_PUBLISH_MODES)[number];

export const JOB_STATUSES = [
  "queued", "running", "submitted", "live", "explored", "blocked", "failed", "needs_human", "uncertain", "cancelled",
] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];
/** 仅反映公开入口与抓取限制，不代表搜索引擎已抓取或收录。 */
export type Discoverability = {
  status: "discoverable" | "weak" | "suspected_orphan" | "blocked" | "unknown";
  reason: string;
  checkedAt: string;
  pageUrl: string;
  robots: "allowed" | "disallowed" | "unknown";
  noindex: boolean | null;
  canonical: string | null;
  sitemap: "found" | "not_found" | "unknown";
  internal: "found" | "not_found" | "unknown";
  entryUrl?: string;
  sitemapUrl?: string;
};
export type PublicationReview = {
  pageUrl: string;
  reason: string;
  detailUrl?: string;
  checkedAt: string;
};
export const ACTIVE_JOB_STATUSES: JobStatus[] = ["queued", "running"];
/** Statuses after which the same project must never be posted to the same site again automatically. */
export const POSTED_JOB_STATUSES: JobStatus[] = ["submitted", "live", "uncertain"];

/** Fixed reasons so blocked sites can be filtered and counted; `reason` carries the site-specific detail. */
export const BLOCK_CODES = {
  paid: "需要付费",
  captcha_unsolvable: "人机验证无法自动通过",
  no_entry: "找不到可发布入口",
  login_failed: "登录或注册失败",
  account_restricted: "账号待审核或被限制",
  email_verification_timeout: "未收到验证邮件",
  oauth_scope_rejected: "Google 授权要求额外权限",
  missing_project_field: "项目资料缺少站点必填信息",
  listing_draft_conflict: "已有草稿不属于当前项目",
  requires_reciprocal: "要求互换链接",
  link_not_allowed: "站点不允许外链",
  site_broken: "网站失效或无法访问",
  topic_mismatch: "站点主题不接受该项目",
  moderation_rejected: "提交后被拒绝",
  no_hyperlink: "已发出但没有生成超链接",
  spam_site: "垃圾站或外链农场",
  noindex_page: "页面禁止收录（noindex）",
  other: "其他原因",
} as const;
export type BlockCode = keyof typeof BLOCK_CODES;

export type AuthMethod = "none" | "google" | "email_password" | "other" | "unknown";

/** 批次级建设目标（推广特定内页、优先锚文本、目标说明） */
export type CampaignGoal = {
  targetUrl?: string | null;
  anchorTexts?: string[] | null;
  note?: string | null;
};

/** Facts the agent learned about how a site accepts links. Every field is optional because exploration may stop early. */
export type SiteAttributes = {
  entryUrl?: string;
  submitUrl?: string;
  auth?: AuthMethod;
  emailVerification?: boolean;
  moderation?: "none" | "pre_moderated" | "unknown";
  linkRel?: "dofollow" | "nofollow" | "ugc" | "sponsored" | "unknown";
  paid?: boolean;
  captcha?: "none" | "auto" | "manual" | "unknown";
  reciprocal?: boolean;
  requiredFields?: string[];
  language?: string;
  linkPlacement?: string;
  /** 长期发文阵地的自有专栏主页 URL（如 https://xxx.hashnode.dev） */
  blogUrl?: string;
  /** 长期发文阵地的直接新建文章编辑器 URL（如 https://dev.to/new） */
  editorUrl?: string;
  /** 站点权重（DataForSEO Rank，0-100） */
  authorityScore?: number;
  /** 预估月自然流量 (第三方估算) */
  organicTraffic?: number;
  /** 自然排名关键词总数 (DataForSEO organic.count) */
  organicKeywords?: number;
  /** 反链总数 (第三方估算) */
  backlinksCount?: number;
  /** 域名垃圾分（DataForSEO Spam Score，0-100，越高越危险） */
  spamScore?: number;
  /** 垃圾分最近采集时间 (ISO) */
  spamScoreUpdatedAt?: string;
  /** 指标采集库，默认 us */
  metricsDatabase?: string;
  metricsProvider?: "dataforseo";
  /** 异常质量提示（如 high_as_low_organic_traffic / possible_zombie_or_penalized / high_spam_score / spam_farm_page） */
  metricsFlags?: string[];
  /** 权重/流量指标最近一次采集时间 (ISO) */
  metricsUpdatedAt?: string;
};

export type Page<T> = { records: T[]; total: number; page: number; pageSize: number; totalPages: number };
export type Pagination = { page?: number; pageSize?: number; search?: string };

/** 外链发布策略分桶：目录/产品发布、论坛/专栏/社区、资料页及其他非评论站、博客评论/留言板（最低优先级） */
export const PUBLISH_MIX_BUCKETS = ["directory", "community", "other", "comment"] as const;
export type PublishMixBucket = (typeof PUBLISH_MIX_BUCKETS)[number];

/** 项目级外链类型配比配置（百分比整数，总和为 100；comment=0 表示博客评论仅作兜底） */
export type PublishMixConfig = Record<PublishMixBucket, number>;

export const DEFAULT_PUBLISH_MIX: PublishMixConfig = {
  directory: 55,
  community: 25,
  other: 10,
  comment: 10,
};

export type ProjectMediaKind = "logo" | "screenshot";
export type ProjectMediaSource = "upload" | "auto_capture" | "url";
export type ProjectMediaItem = {
  id: string;
  kind: ProjectMediaKind;
  fileName: string;
  mimeType: string;
  width?: number;
  height?: number;
  sizeBytes?: number;
  source: ProjectMediaSource;
  sourceUrl?: string | null;
  label?: string;
  updatedAt: string;
};
export type ProjectMediaConfig = {
  logo?: ProjectMediaItem | null;
  screenshots?: ProjectMediaItem[];
};

export type Project = {
  id: string;
  name: string;
  landingPageUrl: string;
  projectSummary: string | null;
  senderEmail: string | null;
  imageUrl: string | null;
  assets: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
};

export type TagDimension = "site_type" | "topic" | "language" | "region" | "audience";
export type TagSource = "ai" | "manual";
export type SiteTag = { id: number; dimension: TagDimension; name: string; source: TagSource; confidence: number | null };
export type Tag = {
  id: number;
  dimension: TagDimension;
  name: string;
  source: TagSource;
  confidence: number | null;
  aliases: string[];
  /** Sites (blacklist excluded) that currently carry the tag. */
  siteCount: number;
  createdAt: string;
};
/** One project's most recent publish job on a site. */
export type SiteProjectJob = { projectId: string; name: string; status: JobStatus; blockCode: BlockCode | null; reason: string | null; resultUrl: string | null; updatedAt: string };

export type Site = {
  sourceHost: string;
  entryUrl: string;
  title: string | null;
  linkType: string | null;
  status: SiteStatus;
  /** 未探索但已被预判为无提交入口/付费/互链，自动发链会默认跳过。 */
  autoSkip?: boolean;
  blockCode: BlockCode | null;
  blockReason: string | null;
  attributes: SiteAttributes;
  hasGuidance: boolean;
  playbookVersion: number | null;
  liveCount: number;
  submittedCount: number;
  lastJobAt: string | null;
  exploredAt: string | null;
  createdAt: string;
  updatedAt: string;
  reference: { targetUrl: string; anchorText: string | null } | null;
  /** Projects that already have a submitted or live link on this site; they are skipped automatically. */
  postedProjects: Array<{ projectId: string; name: string; status: JobStatus; resultUrl: string | null }>;
  tags: SiteTag[];
  /** Every project's publish job on this site, whatever its status. */
  projectJobs: SiteProjectJob[];
  /** Reason of the most recent blocked/failed job on this site, for the library overview. */
  lastFailure: { projectName: string | null; status: JobStatus; blockCode: BlockCode | null; reason: string | null; at: string } | null;
};

export const BOOST_LINK_STATUSES = ["active", "done", "paused"] as const;
export type BoostLinkStatus = (typeof BOOST_LINK_STATUSES)[number];
export type BoostLinkSource = "manual" | "auto";
export type BoostLinkMention = {
  jobId: string;
  host: string;
  url: string | null;
  at: string;
};
export type BoostLink = {
  id: string;
  projectId: string;
  url: string;
  host: string;
  title: string | null;
  note: string | null;
  source: BoostLinkSource;
  sourceHost: string | null;
  sourceJobId: string | null;
  mentionCount: number;
  targetMentions: number;
  status: BoostLinkStatus;
  mentionedIn: BoostLinkMention[];
  createdAt: string;
  updatedAt: string;
};
export type BoostLinkSummary = {
  total: number;
  active: number;
  done: number;
  paused: number;
};

export type Playbook = {
  id: number;
  sourceHost: string;
  version: number;
  aiNotes: string;
  humanGuidance: string;
  author: "ai" | "human" | "migration";
  changeNote: string | null;
  createdAt: string;
};

export type JobUsage = {
  calls: number;
  cacheHitTokens: number;
  cacheMissTokens: number;
  outputTokens: number;
  cacheHitRate: number;
  /** 按单价折算的人民币费用（元） */
  cost: number | null;
};

export type Job = {
  id: string;
  /** rel of the published link as seen on the page: dofollow / nofollow / ugc / sponsored. */
  linkRel: string | null;
  siteLinkType: string | null;
  /** 任务创建时确定的推广页，探索任务为空。 */
  targetUrl?: string | null;
  /** 与 siteLinkType 相同，便于跨站点和任务接口查询。 */
  linkType?: string | null;
  batchId: string;
  kind: JobKind;
  projectId: string | null;
  projectName: string | null;
  sourceHost: string;
  entryUrl: string;
  status: JobStatus;
  stage: string;
  blockCode: BlockCode | null;
  reason: string | null;
  attempts: number;
  resultUrl: string | null;
  submissionIntentAt: string | null;
  submittedAt: string | null;
  liveAt: string | null;
  nextCheckAt: string | null;
  content: Record<string, unknown> | null;
  screenshot: boolean;
  /** 是否存在成果截图文件（由接口按证据目录实时补充） */
  resultScreenshot?: boolean;
  /** 该任务累计模型调用与费用（按官方原价或环境变量单价折算，元） */
  usage?: JobUsage | null;
  createdAt: string;
  updatedAt: string;
};

/** 单个任务在磁盘上实际可用的截图种类 */
export type JobScreenshots = {
  result: boolean;
  before: boolean;
  final: boolean;
};

export type JobEvent = { id: number; jobId: string; level: "info" | "warn" | "error"; message: string; data: unknown; createdAt: string };

export type BatchReplenishPlan = {
  targetPerProject: number;
  projectIds: string[];
  filter: SiteFilter;
  publishMix: PublishMixConfig | null;
  quotas: Record<PublishMixBucket, number> | null;
  includeBlocked: boolean;
  skipHuman: boolean;
  campaignGoal: CampaignGoal | null;
  runWhilePaused: boolean;
  maxAttemptsPerProject: number;
  replenishedCount: number;
};

export type BatchReplenishSummary = {
  target: number;
  effective: number;
  failed: number;
  replenished: number;
  maxAttempts: number;
};

export type Batch = {
  id: string;
  name: string;
  kind: JobKind;
  status: "running" | "paused" | "stopped" | "completed";
  counts: Partial<Record<JobStatus, number>>;
  total: number;
  replenish?: BatchReplenishSummary | null;
  createdAt: string;
};

export const SITE_READINESS = ["ready", "fresh", "auto_skipped", "excluded"] as const;
export type SiteReadiness = (typeof SITE_READINESS)[number];

export type SiteFilter = Pagination & {
  statuses?: string[];
  /** 四段投放就绪度筛选：ready(已跑通+可投新站)、fresh(仅可投新站)、auto_skipped(预判跳过)、excluded(预判跳过+不可用)。 */
  readiness?: SiteReadiness;
  linkTypes?: string[];
  blockCodes?: string[];
  guidance?: string[];
  /** Only sites this project has not posted to and has no queued/running job on. */
  notPostedFor?: string;
  /** Tag ids. Tags of the same dimension are alternatives (OR); different dimensions must all match (AND). */
  tags?: number[];
  /** "yes" = has at least one tag, "no" = none. */
  tagged?: string;
  /** 风险站筛选：only=仅看高垃圾分/僵尸/低质风险站；exclude=排除风险站。 */
  risky?: "only" | "exclude";
  /** 自动挑站是否允许包含风险站（默认 false，硬拦截垃圾/僵尸站保护主站权重）。 */
  includeRisky?: boolean;
  sort?: SiteSort;
  order?: "asc" | "desc";
};

export type MonitoredBacklink = {
  id: string;
  projectId: string;
  projectName?: string | null;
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
  updatedAt: string;
};

export type ProjectMonitorHistoryRow = {
  id: string;
  projectId: string;
  projectName?: string | null;
  targetHost: string;
  newReferringDomains: number | null;
  lostReferringDomains: number | null;
  fetchedLinks: number;
  promotedCount: number;
  outcome: string;
  checkedAt: string;
};

export type SpamCheckStats = {
  workableTotal: number;
  workableChecked: number;
  workablePending: number;
  workableHighSpam: number;
  totalChecked: number;
  totalHighSpam: number;
  activeRiskyTotal: number;
  workableRiskyTotal: number;
};
export const SITE_SORTS = ["default", "host", "status", "linkType", "exploredAt", "createdAt", "updatedAt", "liveCount", "lastJobAt", "authorityScore", "organicTraffic"] as const;
export type SiteSort = (typeof SITE_SORTS)[number];

export type JobPatch = Partial<Pick<Job, "status" | "stage" | "blockCode" | "reason" | "resultUrl" | "content" | "nextCheckAt" | "screenshot" | "linkRel">> & {
  /** 后台例行巡检未改变状态时保留原 updated_at，避免历史待审任务被顶到最新动态顶部 */
  preserveUpdatedAt?: boolean;
  /** 全局故障（模型异常、Google 未登录等）将未提交任务放回队列时退还本次尝试计数 */
  refundAttempt?: boolean;
};

export const ATTENTION_BUCKETS = ["all", "verification", "active_human", "needs_human", "blocked", "uncertain_blocked", "uncertain_unverified", "submitted_stale", "failed"] as const;
export type AttentionBucket = (typeof ATTENTION_BUCKETS)[number];

export type AttentionSummary = {
  total: number;
  /** 需要人工和验证受阻的待办并集，不能与其他分组相加。 */
  verification: number;
  needsHuman: number;
  activeHuman: number;
  lostHuman: number;
  blocked: number;
  uncertainBlocked: number;
  uncertainUnverified: number;
  totalUncertain: number;
  submittedStale: number;
  failed: number;
};

export type SiteReport = {
  linkType?: string | null;
  status?: SiteStatus;
  blockCode?: BlockCode | null;
  blockReason?: string | null;
  attributes?: SiteAttributes;
};

/** 推送到系统的标准长文实体 */
export type Article = {
  id: string;
  externalId: string | null;
  projectId: string | null;
  projectName: string | null;
  title: string;
  slug: string;
  summary: string | null;
  bodyMarkdown: string;
  bodyHtml: string;
  tags: string[];
  coverImageUrl: string | null;
  canonicalUrl: string | null;
  targetUrl: string | null;
  createdAt: string;
  updatedAt: string;
  publications: ArticlePublication[];
  counts: { total: number; live: number; drafted: number; active: number; failed: number };
};

/** 一篇文章在某个长期发文阵地上的分发记录 */
export type ArticlePublication = {
  id: string;
  articleId: string;
  sourceHost: string;
  jobId: string | null;
  publishMode: ArticlePublishMode;
  status: JobStatus;
  stage: string;
  reason: string | null;
  publishedUrl: string | null;
  linkRel: string | null;
  resultScreenshot?: boolean;
  createdAt: string;
  updatedAt: string;
};

/** 长期发文阵地（平台专栏档案与统计） */
export type ArticleChannel = {
  sourceHost: string;
  entryUrl: string;
  title: string | null;
  status: SiteStatus;
  linkType: string | null;
  blogUrl: string | null;
  editorUrl: string | null;
  publishedCount: number;
  totalJobs: number;
  lastPublishedAt: string | null;
  accountMethod: string | null;
  accountStatus: string | null;
  humanGuidance: string;
};

export type ArticleStats = {
  articleTotal: number;
  channelTotal: number;
  publicationsTotal: number;
  liveTotal: number;
  activeTotal: number;
};

/** 每日发布趋势单日统计点 */
export type DailyPublishPoint = {
  date: string;
  live: number;
  /** 当天从待审或待核实转到已上线的任务数，同任务同日去重。未记录状态变更的日期为 null。 */
  verified: number | null;
  /** 当天由待审（submitted/uncertain）经过审核或复查转正上线的条数（提交到上线 ≥ 5 分钟） */
  promoted: number;
  submitted: number;
  failed: number;
  attempts: number;
  dofollow: number;
  tokens: number;
  /** 当日模型费用（人民币元） */
  cost: number;
};

/** 统计区间内按项目拆分的发布汇总 */
export type ProjectDailyBreakdown = {
  projectId: string;
  projectName: string;
  live: number;
  promoted: number;
  submitted: number;
  failed: number;
  dofollow: number;
  tokens: number;
  /** 区间内该项目模型费用（人民币元） */
  cost: number;
};

/** 统计区间内按外链类型拆分的发布汇总 */
export type LinkTypeDailyBreakdown = {
  linkType: string;
  live: number;
  submitted: number;
  failed: number;
  dofollow: number;
};

/** 每日发布统计图表后端聚合响应 */
export type DailyPublishStats = {
  days: number;
  projectId: string | null;
  /** 仅部分日期有状态变更记录时，返回开始记录的 UTC 时间。 */
  verifiedSince?: string;
  daily: DailyPublishPoint[];
  summary: {
    todayLive: number;
    todayPromoted: number;
    todaySubmitted: number;
    todayTotal: number;
    todayDofollow: number;
    todayCost: number;
    yesterdayLive: number;
    yesterdayCost: number;
    last7DaysLive: number;
    last7DaysCost: number;
    rangeLive: number;
    rangePromoted: number;
    promotedLast7Days: number;
    rangeSubmitted: number;
    rangeFailed: number;
    rangeDofollow: number;
    rangeTokens: number;
    rangeCost: number;
    rangeSuccessRate: number;
    /** 当前实时待审池存量（排除黑名单，不受统计天数窗口截断） */
    pendingTotal: number;
    pendingRechecking: number;
    pendingStale: number;
    pendingSubmitted: number;
    pendingUncertain: number;
    /** 区间内待审转正记录的平均等待耗时（小时，保留 1 位小数，无数据时为 null） */
    avgPromoteHours: number | null;
    peakDay: { date: string; live: number } | null;
  };
  byProject: ProjectDailyBreakdown[];
  byLinkType: LinkTypeDailyBreakdown[];
};

export const JOB_TRACK_MODES = ["promoted", "live", "rechecking", "stale", "submitted", "uncertain"] as const;
export type JobTrackMode = (typeof JOB_TRACK_MODES)[number];

export type PendingTrackSummary = {
  projectId: string | null;
  promotedTotal: number;
  promotedLast7Days: number;
  liveTotal: number;
  recheckingTotal: number;
  staleTotal: number;
  submittedTotal: number;
  uncertainTotal: number;
  dueNow: number;
};

/** 三通道并发调度路由：L1 纯 HTTP 直调、L2 Ego 常驻多 Tab 极速池、L3 Ego 独立交互/登录通道 */
export type DispatchChannel = "http" | "ego_fast" | "ego_interactive";

export type RunnerChannelConfig = {
  httpConcurrency: number;
  egoFastConcurrency: number;
  egoInteractiveConcurrency: number;
};

export type HttpTemplateKind = "wp_comment" | "html_form" | "captured_api";

export type HttpTemplateSlot = "email" | "displayName" | "contactEmail" | "landingUrl" | "projectName" | "username" | "content" | "title";

export type HttpSubmitTemplate = {
  sourceHost: string;
  kind: HttpTemplateKind;
  status: "active" | "disabled";
  pageUrl: string;
  endpointUrl: string;
  method: "POST" | "PUT" | "PATCH";
  payloadFormat: "form" | "json" | "multipart";
  fieldMap: Record<string, HttpTemplateSlot>;
  staticFields: Record<string, string>;
  hiddenFieldNames: string[];
  successHints: string[];
  contentFormat: "html" | "bbcode" | "markdown" | "plain";
  successCount: number;
  failureCount: number;
  consecutiveFailures: number;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

export type PrefetchedReplayEntry = {
  key: string;
  text: string;
  anchorText: string;
};

export type PrefetchedReplayPayload = {
  recipeId: number | null;
  templateHost?: string | null;
  targetLandingUrl: string;
  generatedAt: string;
  entries: PrefetchedReplayEntry[];
};
