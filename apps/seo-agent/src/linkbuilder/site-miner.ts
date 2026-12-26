import { cloudSync, type CloudEnrichedSitePayload, type CloudMinerStats, type CloudSyncClient } from "./cloud-sync.js";
import { dataForSeo, type BacklinkCompetitorItem, type DataForSeo, type SerpCompetitorItem } from "./dataforseo.js";
import { DataForSeoError } from "./dataforseo-budget.js";
import { z } from "zod";
import { callJsonModel, type ModelUsage } from "./model.js";
import { prescreenQueue, prescreenSite } from "./prescreen.js";
import {
  shanghaiDateKey,
  toRootDomain,
  type SiteMetricsPausedKind,
} from "./site-metrics.js";
import type { LinkStore } from "./store.js";
import { tagSites } from "./tagging.js";

const MINER_CONFIG_KEY = "site_miner_config";
const MINER_DAILY_KEY = "site_miner_daily";
const MINER_SEEN_ARTICLES_KEY = "site_miner_seen_articles";
const MINER_TAG_CURSOR_KEY = "site_miner_tag_cursor";
const MINER_SEEN_HN_KEY = "site_miner_seen_hn";
const MINER_LAST_COLLECT_AT_KEY = "site_miner_last_collect_at";
const MINER_LAST_MINE_AT_KEY = "site_miner_last_mine_at";
const MINER_LAST_SCREEN_AT_KEY = "site_miner_last_screen_at";
const MINER_PROJECT_COMP_AT_KEY = "site_miner_project_comp_at";
const SEED_COLLECT_INTERVAL_MS = 6 * 3600_000;

const DEVTO_TAGS = ["showdev", "ai", "saas", "indiehacker", "launch", "productivity", "aitools", "startup"];

const SEED_CLASSIFY_SYSTEM = `你是独立 AI/SaaS 产品外链挖掘的种子筛选员。
目标：从候选域名中，只保留「面向终端用户的独立 AI 工具、SaaS、在线实用工具或独立开发产品官网」。这类站上线后会去大量 AI 目录站、导航站、工具合集站提交外链，最适合作为反查种子。
必须剔除：
1. 开源代码库、测试框架、编译器、CLI/SDK/语言库（如 pitest.org、checkstyle.org、errorprone.info、junit.org 等）；
2. 学术/论文/大学/教育/公益组织（如 .edu、.org 非商业组织、codenewbie.org、adadevelopersacademy.org）；
3. 大厂/云厂商/老牌软件巨头、新闻媒体、播客、技术博客、个人简历站；
4. 知名大型独角兽/巨头产品（如 Perplexity、Cursor、Runway、Suno、HeyGen、Lovable、v0、Bolt 等大站），优先保留体量中小、近期上线的新独立 AI/SaaS 工具站；
5. 纯导航目录站或论坛社区。
输出严格 JSON：{"keep":["domain1.com","domain2.ai"]}，只返回应保留的域名。`;

const seedClassifySchema = z.object({
  keep: z.array(z.string()).catch([]),
});

/** 用轻量模型过滤候选种子，只保留真正的独立 AI/SaaS 产品站；模型不可用时优雅降级返回原列表。 */
export async function filterIndependentProductSeeds(
  candidates: Array<{ domain: string; url: string; sourceArticleUrl: string; anchorText: string | null }>,
  options: { onUsage?: (usage: ModelUsage) => void } = {},
): Promise<Array<{ domain: string; url: string; sourceArticleUrl: string; anchorText: string | null }>> {
  if (!candidates.length) return [];
  const kept: typeof candidates = [];
  const chunkSize = 40;
  for (let i = 0; i < candidates.length; i += chunkSize) {
    const chunk = candidates.slice(i, i + chunkSize);
    try {
      const raw = await callJsonModel(
        SEED_CLASSIFY_SYSTEM,
        JSON.stringify({
          candidates: chunk.map((c) => ({
            domain: c.domain,
            ...(c.anchorText ? { anchor: c.anchorText } : {}),
            article: c.sourceArticleUrl,
          })),
        }),
        { maxTokens: 1200, timeoutMs: 35_000, enableThinking: false, onUsage: options.onUsage },
      );
      const parsed = seedClassifySchema.parse(raw);
      const allow = new Set(parsed.keep.map((d) => d.trim().toLowerCase().replace(/^www\./, "")));
      for (const c of chunk) {
        if (allow.has(c.domain)) kept.push(c);
      }
    } catch {
      // 模型不可用时退回规则初筛结果，但仍排除 .org / .edu 等高概率非商业产品域名
      for (const c of chunk) {
        if (!/\.(edu|gov|org)$/i.test(c.domain)) kept.push(c);
      }
    }
  }
  return kept;
}

const PROJECT_COMPETITOR_CLASSIFY_SYSTEM = `你是 SEO 外链挖掘的同行业竞品种子筛选员。
目标：从候选域名中，保留「面向真实用户的中小独立产品、在线工具、SaaS、垂直内容站或独立品牌官网」（不限行业与语言）。这类同行业站通常会去垂直目录站、行业社区、评测/榜单站和博客做外链，非常适合作为反查种子。
必须剔除：
1. 巨头门户、搜索引擎、主流社交平台、综合电商平台（如 amazon、ebay、etsy、shopify 等平台主站）、维基百科、新闻通讯社；
2. 学术论文库、大学/政府/非营利公益机构（.edu、.gov、纯非营利组织）；
3. 开源代码托管站、包仓库、技术文档/标准组织、云厂商官网；
4. 明显的通用导航目录站、论坛聚合平台本身。
输出严格 JSON：{"keep":["domain1.com","domain2.io"]}，只返回应保留的域名。`;

/** 用轻量模型筛选项目垂直竞品种子（不限行业与语种）；模型不可用时优雅降级返回规则过滤结果。 */
export async function filterProjectCompetitorSeeds(
  candidates: Array<{ domain: string; hint?: string | null }>,
  options: { onUsage?: (usage: ModelUsage) => void } = {},
): Promise<Array<{ domain: string; hint?: string | null }>> {
  if (!candidates.length) return [];
  const kept: typeof candidates = [];
  const chunkSize = 40;
  for (let i = 0; i < candidates.length; i += chunkSize) {
    const chunk = candidates.slice(i, i + chunkSize);
    try {
      const raw = await callJsonModel(
        PROJECT_COMPETITOR_CLASSIFY_SYSTEM,
        JSON.stringify({
          candidates: chunk.map((c) => ({ domain: c.domain, ...(c.hint ? { hint: c.hint } : {}) })),
        }),
        { maxTokens: 1200, timeoutMs: 35_000, enableThinking: false, onUsage: options.onUsage },
      );
      const parsed = seedClassifySchema.parse(raw);
      const allow = new Set(parsed.keep.map((d) => d.trim().toLowerCase().replace(/^www\./, "")));
      for (const c of chunk) {
        if (allow.has(c.domain)) kept.push(c);
      }
    } catch {
      for (const c of chunk) {
        if (!/\.(edu|gov|mil)$/i.test(c.domain)) kept.push(c);
      }
    }
  }
  return kept;
}

/** 从项目 assets.competitors 提取干净的同行竞品根域名列表（支持数组或分隔文本）。 */
export function parseProjectCompetitors(raw: unknown): string[] {
  const tokens: string[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item === "string") tokens.push(...item.split(/[\s,;，；]+/));
    }
  } else if (typeof raw === "string") {
    tokens.push(...raw.split(/[\s,;，；]+/));
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const token of tokens) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    let host = trimmed;
    if (/^https?:\/\//i.test(trimmed)) {
      try {
        host = new URL(trimmed).hostname;
      } catch {
        continue;
      }
    } else {
      host = trimmed.split("/")[0] ?? "";
    }
    const root = toRootDomain(host);
    if (!root || seen.has(root)) continue;
    seen.add(root);
    out.push(root);
  }
  return out;
}

/** 清洗独立产品种子站时要剔除的巨头/社交/云厂商/媒体/图床/包管理/纯目录域名 */
const SEED_BLOCKED_DOMAINS = new Set([
  "dev.to", "github.com", "gitlab.com", "bitbucket.org", "gist.github.com",
  "twitter.com", "x.com", "facebook.com", "instagram.com", "linkedin.com", "reddit.com", "tiktok.com", "threads.net", "bsky.app", "mastodon.social",
  "youtube.com", "youtu.be", "vimeo.com", "twitch.tv", "discord.com", "discord.gg", "slack.com", "t.me", "telegram.me", "whatsapp.com",
  "medium.com", "substack.com", "hashnode.com", "hashnode.dev", "hackernoon.com", "freecodecamp.org", "stackoverflow.com", "stackexchange.com", "quora.com",
  "wikipedia.org", "wikimedia.org", "arxiv.org", "scholar.google.com", "nature.com", "ieee.org",
  "google.com", "googleapis.com", "gstatic.com", "googleusercontent.com", "g.dev", "chrome.com", "web.dev",
  "apple.com", "microsoft.com", "azure.com", "amazon.com", "aws.amazon.com", "aws.com", "cloudflare.com", "ibm.com", "oracle.com", "meta.com", "nvidia.com", "intel.com", "amd.com",
  "npmjs.com", "pypi.org", "crates.io", "packagist.org", "rubygems.org", "nuget.org", "hub.docker.com", "docker.com", "maven.org", "pkg.go.dev",
  "mozilla.org", "w3.org", "ietf.org", "whatwg.org", "ecma-international.org", "owasp.org", "gutenberg.org", "lean-lang.org", "dafny.org",
  "imgur.com", "giphy.com", "unsplash.com", "pexels.com", "pixabay.com", "cloudinary.com", "amazonaws.com", "cloudfront.net", "jsdelivr.net", "unpkg.com", "cdnjs.cloudflare.com",
  "bit.ly", "t.co", "tinyurl.com", "goo.gl", "ow.ly", "buff.ly", "lnkd.in",
  "ko-fi.com", "patreon.com", "buymeacoffee.com", "tcrf.net", "pokeapi.co", "eth.limo", "ai.engineer",
  "producthunt.com", "news.ycombinator.com", "ycombinator.com", "indiehackers.com", "alternativeto.net", "g2.com", "capterra.com", "trustpilot.com", "crunchbase.com", "theresanaiforthat.com", "futurepedia.io", "toolify.ai",
  "techcrunch.com", "theverge.com", "wired.com", "forbes.com", "bloomberg.com", "nytimes.com", "bbc.com", "cnn.com", "reuters.com", "theregister.com",
  "smartbear.com", "devpost.com", "conventionalcommits.org", "modelcontextprotocol.io", "codenewbie.org",
  "notion.so", "notion.site", "figma.com", "canva.com", "airtable.com", "trello.com", "jira.com", "atlassian.com", "stripe.com", "paypal.com", "shopify.com", "wordpress.org", "wordpress.com", "wix.com", "squarespace.com", "webflow.com", "webflow.io",
  "vercel.com", "vercel.app", "netlify.com", "netlify.app", "herokuapp.com", "pages.dev", "workers.dev", "github.io", "gitlab.io", "blogspot.com", "tumblr.com", "replit.com", "codepen.io", "codesandbox.io", "jsfiddle.net", "huggingface.co", "kaggle.com", "colab.research.google.com",
  "openai.com", "anthropic.com", "claude.ai", "claude.com", "chatgpt.com", "gemini.google.com", "perplexity.ai", "openrouter.ai", "deepseek.com", "mistral.ai",
  "cursor.com", "runwayml.com", "heygen.com", "suno.com", "elevenlabs.io", "lovable.dev", "v0.dev", "bolt.new", "gamma.app", "klingai.com", "luma.ai", "pika.art", "udio.com", "ideogram.ai",
  "localhost", "example.com", "example.org", "example.net", "test.com", "foo.com", "bar.com",
]);

const SEED_BLOCKED_TLD_RE = /\.(edu|gov|mil|ac\.[a-z]{2}|edu\.[a-z]{2}|gov\.[a-z]{2})$/i;

/** 判断域名是否属于应剔除的巨头/独角兽/非商业/教育政府等非目标种子站 */
export function isBlockedSeedDomain(hostnameOrDomain: string, source: "devto" | "manual" = "devto"): boolean {
  const hostname = hostnameOrDomain.trim().toLowerCase().replace(/^www\./, "");
  if (!hostname) return true;
  if (SEED_BLOCKED_TLD_RE.test(hostname)) return true;
  const root = toRootDomain(hostname) ?? hostname;
  if (SEED_BLOCKED_DOMAINS.has(hostname) || SEED_BLOCKED_DOMAINS.has(root)) return true;
  if (source === "devto" && /\.org$/i.test(root)) return true;
  return false;
}

/** 反查出来的入站外链来源中，属于不可自助投放的超大巨头/学术/媒体/大厂官博/短链域名 */
const REFERRER_BLOCKED_DOMAINS = new Set([
  "google.com", "bing.com", "yahoo.com", "baidu.com", "yandex.ru", "duckduckgo.com",
  "facebook.com", "instagram.com", "twitter.com", "x.com", "tiktok.com", "youtube.com", "youtu.be",
  "linkedin.com", "apple.com", "microsoft.com", "amazon.com", "wikipedia.org", "wikimedia.org",
  "t.co", "bit.ly", "tinyurl.com", "lnkd.in", "goo.gl", "amzn.to",
  "t.me", "telegram.me", "linktr.ee", "discord.com", "discord.gg", "slack.com", "reddit.com", "quora.com",
  "cloudflare.com", "amazonaws.com", "cloudfront.net", "googleusercontent.com",
  // 学术/论文/标准组织/大厂官方站（几乎不可能自助发外链）
  "arxiv.org", "springer.com", "ieee.org", "acm.org", "sciencedirect.com", "researchgate.net", "nature.com", "nih.gov", "doi.org", "semanticscholar.org", "orcid.org", "biorxiv.org",
  "mdpi.com", "wiley.com", "tandfonline.com", "sagepub.com", "oup.com", "cambridge.org", "frontiersin.org", "plos.org", "ssrn.com", "jstor.org", "academia.edu", "gutenberg.org",
  "jetbrains.com", "circleci.com", "atlassian.com", "oracle.com", "ibm.com", "redhat.com", "apache.org", "mozilla.org", "w3.org", "ietf.org", "debian.org", "ubuntu.com", "gnu.org", "kernel.org",
  "npmjs.com", "pypi.org", "crates.io", "packagist.org", "rubygems.org", "docker.com", "github.com", "gitlab.com",
  // 新闻媒体/科技媒体/VC/大型 SaaS 官网（无自助投稿入口）
  "nytimes.com", "bbc.com", "cnn.com", "forbes.com", "bloomberg.com", "reuters.com", "theverge.com", "techcrunch.com", "wired.com",
  "theguardian.com", "arstechnica.com", "thehackernews.com", "gizmodo.com", "engadget.com", "mashable.com", "zdnet.com", "cnet.com",
  "venturebeat.com", "businessinsider.com", "wsj.com", "ft.com", "economist.com", "washingtonpost.com", "cnbc.com", "axios.com", "semafor.com", "theinformation.com",
  "infoq.com", "infoq.cn", "36kr.com", "huxiu.com", "tmtpost.com",
  "a16z.com", "menlovc.com", "sequoiacap.com", "ycombinator.com",
  "vercel.com", "netlify.com", "supabase.com", "stripe.com", "figma.com", "notion.so", "canva.com",
  "openai.com", "anthropic.com", "claude.com", "google.dev", "blog.google", "antigravity.google",
  "tailwindcss.com", "datacamp.com", "perfectcorp.com", "synthesia.io", "oauth.net", "owasp.org", "lennysnewsletter.com",
]);

const REFERRER_BLOCKED_SUBDOMAIN_RE = /^(docs|doc|ar5iv|scholar|link|dl|api|cdn|static|assets|mail|support|help|status|accounts|login|console|admin)\./i;
const REFERRER_BLOCKED_TLD_RE = /\.(edu|gov|mil|ac\.[a-z]{2}|edu\.[a-z]{2}|gov\.[a-z]{2})$/i;
const REFERRER_BLOCKED_GOOGLE_RE = /\.google$/i;
const REFERRER_BLOCKED_PATH_RE = /\/(privacy[-_]?policy|terms[-_]?of[-_]?(service|use)|cookie[-_]?policy|legal|imprint)\b/i;

/** 判断入站外链来源是否属于媒体/大厂/学术/隐私页等不可自助投放的站点 */
export function isBlockedReferrer(hostnameOrHost: string, sourceUrl?: string): boolean {
  const hostname = hostnameOrHost.trim().toLowerCase().replace(/^www\./, "");
  const root = toRootDomain(hostname);
  if (!hostname || !root) return true;
  if (REFERRER_BLOCKED_TLD_RE.test(hostname) || REFERRER_BLOCKED_SUBDOMAIN_RE.test(hostname) || REFERRER_BLOCKED_GOOGLE_RE.test(hostname)) {
    return true;
  }
  if (REFERRER_BLOCKED_DOMAINS.has(hostname) || REFERRER_BLOCKED_DOMAINS.has(root)) return true;
  if (sourceUrl) {
    try {
      const parsed = new URL(sourceUrl);
      if (REFERRER_BLOCKED_PATH_RE.test(parsed.pathname)) return true;
    } catch {
      /* ignore invalid URL */
    }
  }
  return false;
}

const NON_PRODUCT_SUBDOMAIN_RE = /^(docs|doc|blog|status|api|cdn|static|assets|img|images|media|mail|smtp|ftp|support|help|forum|community|careers|jobs|investor|ir|news|press|about|legal|privacy|terms|login|auth|accounts|console|dashboard|portal|admin|m|mobile)\./i;

export type SiteMinerConfig = {
  /** 是否开启每日自动慢速挖链 */
  autoEnabled: boolean;
  /** 每日最多反查多少个种子站（默认 10） */
  dailySeedLimit: number;
  /** 每个种子站反查之间的基础间隔秒数（默认 120 秒 + 随机抖动） */
  intervalSec: number;
  /** 交集门槛：至少被多少家独立种子站共同引用才入库（默认 2） */
  minSeedCount: number;
  /** 最低权重门槛 Rank（默认 10；查询时由 DataForSEO 服务端直接过滤低权垃圾站） */
  minAuthorityScore: number;
  /** 每个种子站拉取多少条反链（默认 150，上限 500） */
  pageSize: number;
  /** 同一批 dev.to 最多抓多少篇新文章提取种子（默认 30） */
  devtoArticlesPerRun: number;
  /** 种子站多少天内不重复反查（默认 60 天） */
  staleDays: number;
  /** 种子体量预筛：允许的最低 Rank（默认 10） */
  seedMinAs: number;
  /** 种子体量预筛：允许的最高 Rank（默认 35；过滤独角兽和大厂，只留中小工具站） */
  seedMaxAs: number;
  /** 自动精挖周期天数（默认 7 天，即每周 1 轮；免费收种仍每天独立运行） */
  scheduleIntervalDays: number;
  /** 高权（Rank ≥ 20）未探索库存水位上限：库存达到此值时自动反查待机省钱；设为 0 表示不限 */
  maxHighRankUnexplored: number;
  /** 后台自动预筛攒批门槛：新抓取种子攒够该数量才发单接口 Rank 批量预筛（默认 100） */
  minScreenBatch: number;
  /** 反查外链的首次发现回溯天数（默认 90 天） */
  lookbackDays: number;
  /** 是否开启各自项目驱动的垂直竞品种子发现（手填竞品 + 自动发现同赛道中小同行，默认开启） */
  enableProjectCompetitors: boolean;
  /** 是否保留 dev.to + Show HN 公共新品榜单种子收集（默认开启） */
  enablePublicSeeds: boolean;
  /** 是否在接入共享中心时启用云端种子领用锁与跨用户全局交集（默认开启，未接云端自动单机） */
  enableCloudCoordination: boolean;
  /** 单个本地项目自动扩充竞品种子的冷却天数（默认 30 天） */
  projectCompetitorRefreshDays: number;
  /** 单个项目每次自动发现最多引入多少个垂直竞品种子（默认 15） */
  projectCompetitorsPerProject: number;
};

export const DEFAULT_SITE_MINER_CONFIG: SiteMinerConfig = {
  autoEnabled: true,
  dailySeedLimit: 10,
  intervalSec: 120,
  minSeedCount: 2,
  minAuthorityScore: 10,
  pageSize: 150,
  devtoArticlesPerRun: 30,
  staleDays: 60,
  seedMinAs: 10,
  seedMaxAs: 35,
  scheduleIntervalDays: 7,
  maxHighRankUnexplored: 500,
  minScreenBatch: 100,
  lookbackDays: 90,
  enableProjectCompetitors: true,
  enablePublicSeeds: true,
  enableCloudCoordination: true,
  projectCompetitorRefreshDays: 30,
  projectCompetitorsPerProject: 15,
};

export type SiteMinerDailyProgress = {
  date: string;
  seedsMined: number;
  seedsDiscovered: number;
  referrersRecorded: number;
  sitesPromoted: number;
  skippedByCloud?: number;
};

export type ProjectCompetitorFetcher = (
  target: string,
  options: { limit: number; minRank: number; maxRank: number; signal?: AbortSignal },
) => Promise<BacklinkCompetitorItem[]>;

export type ProjectSerpCompetitorFetcher = (
  keywords: string[],
  options: { limit: number; signal?: AbortSignal },
) => Promise<SerpCompetitorItem[]>;

export type MinedSiteEnricherResult = {
  processed: number;
  live: number;
  dead: number;
  unsupported: number;
  aiTagged: number;
  published: number;
};

export type MinedSiteEnricher = (
  store: LinkStore,
  hosts: string[],
  options?: {
    cloud?: CloudSyncClient;
    publishToCloud?: boolean;
    prescreenFn?: typeof prescreenSite;
    tagModel?: typeof callJsonModel;
    concurrency?: number;
  },
) => Promise<MinedSiteEnricherResult>;

/**
 * 「谁挖掘，谁先在本地预筛 + 打完标签再传成品上云」统一加工器：
 * 1) 并发纯 HTTP 预筛（验活、抓取标题/提交入口/外链类型/语言/页面摘要/L1 HTTP 模板），暂不推裸站；
 * 2) 对存活站打包调用本机 AI 批量补齐五维标签（复用共享词典；无模型或失败时优雅降级保留预筛标签）；
 * 3) 将成品站点（站点 + 完整属性 + 全套标签 + L1 HTTP 模板）一次性原子提交到 LazyDR 共享库。
 */
export async function enrichAndPublishMinedSites(
  store: LinkStore,
  hosts: string[],
  options: {
    cloud?: CloudSyncClient;
    publishToCloud?: boolean;
    prescreenFn?: typeof prescreenSite;
    tagModel?: typeof callJsonModel;
    concurrency?: number;
  } = {},
): Promise<MinedSiteEnricherResult> {
  const uniqueHosts = [...new Set(hosts.map((h) => h.trim().toLowerCase()).filter(Boolean))];
  const summary: MinedSiteEnricherResult = { processed: 0, live: 0, dead: 0, unsupported: 0, aiTagged: 0, published: 0 };
  if (!uniqueHosts.length) return summary;

  const prescreen = options.prescreenFn ?? prescreenSite;
  const concurrency = Math.max(1, Math.min(12, Math.floor(options.concurrency ?? 6)));
  const samples: Record<string, string> = {};
  const liveHosts: string[] = [];

  // 1. 本地并发纯 HTTP 预筛（syncCloud=false：本地落库，暂不推裸站）
  if (process.env.PUBLISH_PRESCREEN_DISABLED !== "true" || options.prescreenFn) {
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, uniqueHosts.length) }, async () => {
      while (cursor < uniqueHosts.length) {
        const host = uniqueHosts[cursor++];
        try {
          const { site, result } = await prescreen(store, host, { timeoutMs: 10_000, syncCloud: false });
          summary.processed++;
          if (result?.outcome === "dead") {
            summary.dead++;
          } else if (result?.outcome === "unsupported") {
            summary.unsupported++;
          } else {
            summary.live++;
            if (result?.pageSample) samples[host] = result.pageSample;
            if (site?.status === "unexplored") liveHosts.push(host);
          }
        } catch {
          const site = store.getSite(host);
          if (site?.status === "unexplored") liveHosts.push(host);
        }
      }
    });
    await Promise.all(workers);
  } else {
    for (const host of uniqueHosts) {
      const site = store.getSite(host);
      if (site?.status === "unexplored") liveHosts.push(host);
    }
  }

  // 2. 对存活站打包批量调用本机 AI 补全五维标签（复用共享标签词典，syncCloud=false；模型不可用时自动降级）
  if (liveHosts.length) {
    for (let i = 0; i < liveHosts.length; i += 12) {
      const batch = liveHosts.slice(i, i + 12);
      try {
        const tagRes = await tagSites(store, batch, {
          model: options.tagModel,
          samples,
          syncCloud: false,
        });
        summary.aiTagged += tagRes.tagged;
      } catch {
        /* 本机未配模型或模型暂时不可用时优雅降级，保留预筛规则标签继续上传成品 */
      }
    }
  }

  // 3. 打包成品一次性原子上传到 LazyDR 云端共享库
  const cloud = options.cloud ?? cloudSync;
  if (options.publishToCloud && cloud.configured) {
    const payloads: CloudEnrichedSitePayload[] = [];
    for (const host of uniqueHosts) {
      const site = store.getSite(host);
      if (!site) continue;
      const tpl = store.getHttpTemplate(host, true);
      payloads.push({
        sourceHost: site.sourceHost,
        entryUrl: site.entryUrl,
        title: site.title,
        linkType: site.linkType,
        status: site.status,
        blockCode: site.blockCode,
        blockReason: site.blockReason,
        attributes: site.attributes,
        exploredAt: site.exploredAt,
        tags: site.tags.map((t) => ({
          dimension: t.dimension,
          name: t.name,
          source: t.source,
          confidence: t.confidence,
        })),
        httpTemplate: tpl
          ? {
              kind: tpl.kind,
              status: tpl.status,
              pageUrl: tpl.pageUrl,
              endpointUrl: tpl.endpointUrl,
              method: tpl.method,
              payloadFormat: tpl.payloadFormat,
              fieldMap: tpl.fieldMap as Record<string, unknown>,
              staticFields: tpl.staticFields,
              hiddenFieldNames: tpl.hiddenFieldNames,
              successHints: tpl.successHints,
              contentFormat: tpl.contentFormat,
            }
          : null,
      });
    }
    if (payloads.length) {
      const res = await cloud.publishEnrichedSites(payloads);
      if (res) {
        summary.published = res.published;
      } else {
        // 兼容降级：若远程暂不支持 /v1/sites/publish-enriched，回退逐站推送不丢数据
        for (const p of payloads) {
          const site = store.getSite(p.sourceHost);
          if (site) cloud.pushSite(site);
          for (const t of p.tags) cloud.pushSiteTag(p.sourceHost, t.dimension, t.name, t.source, t.confidence);
        }
        summary.published = payloads.length;
      }
    }
  }

  console.log(
    `[site-miner] 挖掘方成品加工完成：处理 ${uniqueHosts.length} 站（存活 ${summary.live} / 死站 ${summary.dead} / 不支持 ${summary.unsupported}），AI 打标 ${summary.aiTagged} 站，上传共享库 ${summary.published} 站`,
  );
  return summary;
}

export type BacklinkRow = {
  referrerHost: string;
  sourceUrl: string;
  sourceTitle: string | null;
  targetUrl: string | null;
  anchorText: string | null;
  authorityScore: number | null;
  linkRel: string | null;
  lang: string | null;
};

export type SeedBacklinksFetcher = (seedDomain: string, pageSize: number, signal?: AbortSignal) => Promise<BacklinkRow[]>;
export type DevtoSeedFetcher = (maxArticles: number, seenIds: Set<number>, tag: string) => Promise<{
  seeds: Array<{ domain: string; url: string; sourceArticleUrl: string; anchorText: string | null }>;
  fetchedArticleIds: number[];
}>;
export type ShowHnSeedFetcher = (maxItems: number, seenIds: Set<string>) => Promise<{
  seeds: Array<{ domain: string; url: string; sourceArticleUrl: string; anchorText: string | null }>;
  fetchedItemIds: string[];
}>;

export type BulkMetricsFetcher = (hosts: string[]) => Promise<{
  domains: Array<{ domain: string; authorityScore: number | null; backlinksCount: number | null }>;
}>;

export type SiteMinerStatus = {
  provider: "dataforseo";
  dataForSeoEnabled: boolean;
  running: boolean;
  collectingSeeds: boolean;
  lastSeedCollectAt: string | null;
  stage: "idle" | "fetching_devto" | "discovering_project_competitors" | "screening_seeds" | "mining_seed" | "enriching_sites" | "waiting" | "cooldown";
  currentSeed: string | null;
  config: SiteMinerConfig;
  daily: SiteMinerDailyProgress;
  stats: ReturnType<LinkStore["mineStats"]>;
  cloud: {
    enabled: boolean;
    configured: boolean;
    active: boolean;
    nodeId: string | null;
    stats: CloudMinerStats | null;
  };
  pausedKind: SiteMetricsPausedKind;
  pausedReason: string | null;
  consecutiveRateLimits: number;
  cooldownUntil: string | null;
  nextActionAt: string | null;
  startedAt: string | null;
  lastRunAt: string | null;
  nextScheduledMineAt: string | null;
  highRankUnexplored: number;
  inventoryStandby: boolean;
  finishedAt: string | null;
  lastError: string | null;
  recentPromoted: Array<{ host: string; seedCount: number; authorityScore: number | null; entryUrl: string }>;
};

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(num)));
}

export function sanitizeMinerConfig(input: Partial<SiteMinerConfig> | null | undefined, base: SiteMinerConfig = DEFAULT_SITE_MINER_CONFIG): SiteMinerConfig {
  const seedMinAs = clampInt(input?.seedMinAs, base.seedMinAs, 0, 100);
  const seedMaxAs = Math.max(seedMinAs, clampInt(input?.seedMaxAs, base.seedMaxAs, 10, 100));
  return {
    autoEnabled: typeof input?.autoEnabled === "boolean" ? input.autoEnabled : base.autoEnabled,
    dailySeedLimit: clampInt(input?.dailySeedLimit, base.dailySeedLimit, 1, 200),
    intervalSec: clampInt(input?.intervalSec, base.intervalSec, 15, 1800),
    minSeedCount: clampInt(input?.minSeedCount, base.minSeedCount, 2, 10),
    minAuthorityScore: clampInt(input?.minAuthorityScore, base.minAuthorityScore, 0, 100),
    pageSize: clampInt(input?.pageSize, base.pageSize, 10, 500),
    devtoArticlesPerRun: clampInt(input?.devtoArticlesPerRun, base.devtoArticlesPerRun, 5, 100),
    staleDays: clampInt(input?.staleDays, base.staleDays, 1, 365),
    seedMinAs,
    seedMaxAs,
    scheduleIntervalDays: clampInt(input?.scheduleIntervalDays, base.scheduleIntervalDays, 1, 30),
    maxHighRankUnexplored: clampInt(input?.maxHighRankUnexplored, base.maxHighRankUnexplored, 0, 100000),
    minScreenBatch: clampInt(input?.minScreenBatch, base.minScreenBatch, 1, 500),
    lookbackDays: clampInt(input?.lookbackDays, base.lookbackDays, 7, 365),
    enableProjectCompetitors:
      typeof input?.enableProjectCompetitors === "boolean" ? input.enableProjectCompetitors : base.enableProjectCompetitors,
    enablePublicSeeds:
      typeof input?.enablePublicSeeds === "boolean" ? input.enablePublicSeeds : base.enablePublicSeeds,
    enableCloudCoordination:
      typeof input?.enableCloudCoordination === "boolean" ? input.enableCloudCoordination : base.enableCloudCoordination,
    projectCompetitorRefreshDays: clampInt(input?.projectCompetitorRefreshDays, base.projectCompetitorRefreshDays, 1, 180),
    projectCompetitorsPerProject: clampInt(input?.projectCompetitorsPerProject, base.projectCompetitorsPerProject, 3, 50),
  };
}

/** 从一段 Markdown 文本中提取所有干净的独立产品种子域名（剔除巨头、图床、文档子域、静态孤岛）。 */
export function extractCleanSeedsFromMarkdown(markdown: string): Array<{ domain: string; url: string; anchorText: string | null }> {
  const found = new Map<string, { domain: string; url: string; anchorText: string | null }>();
  const addCandidate = (rawUrl: string, anchor: string | null) => {
    const cleanedUrl = rawUrl.replace(/[),.;!?]+$/, "").trim();
    if (!/^https?:\/\//i.test(cleanedUrl)) return;
    let parsed: URL;
    try {
      parsed = new URL(cleanedUrl);
    } catch {
      return;
    }
    const hostname = parsed.hostname.toLowerCase().replace(/^www\./, "");
    if (!hostname || NON_PRODUCT_SUBDOMAIN_RE.test(hostname)) return;
    if (/\.(png|jpg|jpeg|gif|svg|webp|ico|pdf|zip|mp4|mp3|css|js)$/i.test(parsed.pathname)) return;
    const root = toRootDomain(hostname);
    if (!root) return;
    if (isBlockedSeedDomain(hostname, "devto")) return;
    if (!found.has(root)) {
      found.set(root, {
        domain: root,
        url: `https://${root}/`,
        anchorText: anchor ? anchor.replace(/\s+/g, " ").trim().slice(0, 100) || null : null,
      });
    }
  };

  // 1. Markdown links: [text](https://...)
  const mdRe = /\[([^\]\n]{1,120})\]\((https?:\/\/[^\s)>"']+)\)/g;
  for (const m of markdown.matchAll(mdRe)) {
    addCandidate(m[2], m[1]);
  }
  // 2. Bare URLs
  const bareRe = /https?:\/\/[^\s)<>"'`]+/g;
  for (const m of markdown.matchAll(bareRe)) {
    addCandidate(m[0], null);
  }
  return [...found.values()];
}

/** Step 1 + 2：从 dev.to 公开 API 拉取近期热门技术/工具文章正文，洗出干净独立产品种子站。 */
export async function fetchDevtoSeeds(maxArticles: number, seenIds: Set<number>, tag: string) {
  const listUrl = `https://dev.to/api/articles?tag=${encodeURIComponent(tag)}&top=14&per_page=${Math.min(60, Math.max(15, maxArticles * 2))}`;
  const listResp = await fetch(listUrl, {
    headers: { "User-Agent": "seo-linkbuilder-miner/1.0", Accept: "application/json" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!listResp.ok) throw new Error(`dev.to 列表请求失败 (${listResp.status})`);
  const articles = (await listResp.json()) as Array<{ id?: number; url?: string; title?: string }>;
  const fresh = articles.filter((a) => typeof a.id === "number" && !seenIds.has(a.id)).slice(0, maxArticles);

  const seedMap = new Map<string, { domain: string; url: string; sourceArticleUrl: string; anchorText: string | null }>();
  const fetchedArticleIds: number[] = [];

  // 3 并发温和拉取文章详情拿 body_markdown
  const concurrency = 3;
  for (let i = 0; i < fresh.length; i += concurrency) {
    const chunk = fresh.slice(i, i + concurrency);
    await Promise.all(
      chunk.map(async (article) => {
        if (!article.id) return;
        try {
          const resp = await fetch(`https://dev.to/api/articles/${article.id}`, {
            headers: { "User-Agent": "seo-linkbuilder-miner/1.0", Accept: "application/json" },
            signal: AbortSignal.timeout(15_000),
          });
          if (!resp.ok) return;
          const detail = (await resp.json()) as { body_markdown?: string; url?: string };
          fetchedArticleIds.push(article.id);
          const md = detail.body_markdown ?? "";
          if (!md) return;
          const extracted = extractCleanSeedsFromMarkdown(md);
          const articleUrl = detail.url || article.url || `https://dev.to/articles/${article.id}`;
          for (const item of extracted) {
            if (!seedMap.has(item.domain)) {
              seedMap.set(item.domain, {
                domain: item.domain,
                url: item.url,
                sourceArticleUrl: articleUrl,
                anchorText: item.anchorText,
              });
            }
          }
        } catch {
          /* skip single failed article */
        }
      }),
    );
  }
  return { seeds: [...seedMap.values()], fetchedArticleIds };
}

/** 从 Hacker News Show HN 公开 API 拉取近期新上线的独立产品/AI 工具（每天持续产生新鲜种子）。 */
export async function fetchShowHnSeeds(maxItems: number, seenIds: Set<string>): Promise<{
  seeds: Array<{ domain: string; url: string; sourceArticleUrl: string; anchorText: string | null }>;
  fetchedItemIds: string[];
}> {
  const hitsPerPage = Math.min(100, Math.max(30, maxItems));
  const apiUrl = `https://hn.algolia.com/api/v1/search_by_date?tags=show_hn&hitsPerPage=${hitsPerPage}`;
  const resp = await fetch(apiUrl, {
    headers: { "User-Agent": "seo-linkbuilder-miner/1.0", Accept: "application/json" },
    signal: AbortSignal.timeout(20_000),
  });
  if (!resp.ok) throw new Error(`Show HN 请求失败 (${resp.status})`);
  const data = (await resp.json()) as { hits?: Array<{ objectID?: string; title?: string; url?: string }> };
  const hits = Array.isArray(data.hits) ? data.hits : [];

  const seedMap = new Map<string, { domain: string; url: string; sourceArticleUrl: string; anchorText: string | null }>();
  const fetchedItemIds: string[] = [];

  for (const hit of hits) {
    const id = typeof hit.objectID === "string" ? hit.objectID.trim() : "";
    if (!id || seenIds.has(id)) continue;
    fetchedItemIds.push(id);
    const rawUrl = typeof hit.url === "string" ? hit.url.trim() : "";
    if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) continue;
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      continue;
    }
    const hostname = parsed.hostname.toLowerCase().replace(/^www\./, "");
    if (!hostname || NON_PRODUCT_SUBDOMAIN_RE.test(hostname)) continue;
    const root = toRootDomain(hostname);
    if (!root || isBlockedSeedDomain(hostname, "devto")) continue;
    if (!seedMap.has(root)) {
      const cleanTitle = typeof hit.title === "string"
        ? hit.title.replace(/^Show HN:\s*/i, "").replace(/\s+/g, " ").trim().slice(0, 100) || null
        : null;
      seedMap.set(root, {
        domain: root,
        url: `https://${root}/`,
        sourceArticleUrl: `https://news.ycombinator.com/item?id=${id}`,
        anchorText: cleanTitle,
      });
    }
  }
  return { seeds: [...seedMap.values()], fetchedItemIds };
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { code?: unknown; name?: unknown };
  return err.code === "ABORT_ERR" || err.name === "AbortError";
}

function normalizeBacklinks(seedDomain: string, rawRows: Record<string, unknown>[]): BacklinkRow[] {
  const results: BacklinkRow[] = [];
  const seenHosts = new Set<string>();
  for (const row of rawRows) {
    const flags = (row.flags ?? {}) as { lost?: boolean; follow?: boolean; nofollow?: boolean; ugc?: boolean; sponsored?: boolean };
    if (flags.lost) continue;
    const source = (row.source ?? {}) as { url?: string; title?: string; response_code?: number; lang?: string };
    const sourceUrl = String(source.url ?? "").trim();
    if (!sourceUrl || !/^https?:\/\//i.test(sourceUrl)) continue;
    if (typeof source.response_code === "number" && source.response_code >= 400) continue;
    let hostname: string;
    try {
      hostname = new URL(sourceUrl).hostname.toLowerCase().replace(/^www\./, "");
    } catch {
      continue;
    }
    const root = toRootDomain(hostname);
    if (!hostname || !root || hostname === seedDomain || root === seedDomain) continue;
    if (isBlockedReferrer(hostname, sourceUrl)) continue;
    if (seenHosts.has(hostname)) continue;
    seenHosts.add(hostname);

    const target = (row.target ?? {}) as { url?: string };
    const asVal = typeof row.domain_authority_score === "number" && Number.isFinite(row.domain_authority_score)
      ? row.domain_authority_score
      : null;
    const linkRel = flags.sponsored
      ? "sponsored"
      : flags.ugc
        ? "ugc"
        : flags.nofollow
          ? "nofollow"
          : flags.follow
            ? "dofollow"
            : null;
    results.push({
      referrerHost: hostname,
      sourceUrl,
      sourceTitle: typeof source.title === "string" && source.title.trim() ? source.title.trim() : null,
      targetUrl: typeof target.url === "string" && target.url.trim() ? target.url.trim() : null,
      anchorText: typeof row.anchor === "string" && row.anchor.trim() ? row.anchor.trim() : null,
      authorityScore: asVal,
      linkRel,
      lang: typeof source.lang === "string" && source.lang.trim() ? source.lang.trim() : null,
    });
  }
  return results;
}

export class SiteBacklinkMiner {
  private running = false;
  private collectingSeeds = false;
  private collectPromise: Promise<{ added: number; total: number; devtoAdded: number; showhnAdded: number; projectAdded: number }> | null = null;
  private stopRequested = false;
  private stage: SiteMinerStatus["stage"] = "idle";
  private currentSeed: string | null = null;
  private activeCloudLeaseDomain: string | null = null;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  private wakeResolve: (() => void) | null = null;
  private abortController: AbortController | null = null;
  private schedulerTimer: ReturnType<typeof setInterval> | null = null;
  private budgetResumeOn?: string;
  private pausedKind: SiteMetricsPausedKind = null;
  private pausedReason: string | null = null;
  private nextActionAt: string | null = null;
  private startedAt: string | null = null;
  private lastRunAt: string | null = null;
  private finishedAt: string | null = null;
  private lastError: string | null = null;
  private recentPromoted: Array<{ host: string; seedCount: number; authorityScore: number | null; entryUrl: string }> = [];

  constructor(
    private readonly customBacklinksFetcher?: SeedBacklinksFetcher,
    private readonly devtoFetcher: DevtoSeedFetcher = fetchDevtoSeeds,
    private readonly sleepFn?: (ms: number) => Promise<void>,
    private readonly jitterFn: () => number = () => Math.random(),
    private readonly nowFn: () => number = () => Date.now(),
    private readonly seedFilter: typeof filterIndependentProductSeeds = filterIndependentProductSeeds,
    private readonly customBulkMetricsFetcher?: BulkMetricsFetcher,
    private readonly showHnFetcher: ShowHnSeedFetcher = fetchShowHnSeeds,
    private readonly dfs: DataForSeo = dataForSeo,
    private readonly cloud: CloudSyncClient = cloudSync,
    private readonly customCompetitorsFetcher?: ProjectCompetitorFetcher,
    private readonly customSerpCompetitorsFetcher?: ProjectSerpCompetitorFetcher,
    private readonly projectCompetitorFilter: typeof filterProjectCompetitorSeeds = filterProjectCompetitorSeeds,
    private readonly enricher: MinedSiteEnricher = enrichAndPublishMinedSites,
  ) {}

  /** DataForSEO 配置或限额变更后清除预算/配置暂停态，允许按新配置恢复。 */
  dataForSeoChanged(switched: boolean) {
    if (!switched && this.pausedKind !== "budget" && this.pausedKind !== "dataforseo") return;
    this.pausedKind = null;
    this.budgetResumeOn = undefined;
    this.pausedReason = null;
    this.lastError = null;
  }

  getConfig(store: LinkStore): SiteMinerConfig {
    const raw = store.getMeta(MINER_CONFIG_KEY);
    if (!raw) return { ...DEFAULT_SITE_MINER_CONFIG };
    try {
      return sanitizeMinerConfig(JSON.parse(raw) as Partial<SiteMinerConfig>);
    } catch {
      return { ...DEFAULT_SITE_MINER_CONFIG };
    }
  }

  saveConfig(store: LinkStore, patch: Partial<SiteMinerConfig>): SiteMinerConfig {
    const next = sanitizeMinerConfig(patch, this.getConfig(store));
    store.setMeta(MINER_CONFIG_KEY, JSON.stringify(next));
    return next;
  }

  getDailyProgress(store: LinkStore): SiteMinerDailyProgress {
    const today = shanghaiDateKey(this.nowFn());
    const raw = store.getMeta(MINER_DAILY_KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Partial<SiteMinerDailyProgress>;
        if (parsed.date === today) {
          return {
            date: today,
            seedsMined: Number(parsed.seedsMined ?? 0),
            seedsDiscovered: Number(parsed.seedsDiscovered ?? 0),
            referrersRecorded: Number(parsed.referrersRecorded ?? 0),
            sitesPromoted: Number(parsed.sitesPromoted ?? 0),
            skippedByCloud: Number(parsed.skippedByCloud ?? 0),
          };
        }
      } catch {
        /* ignore */
      }
    }
    return { date: today, seedsMined: 0, seedsDiscovered: 0, referrersRecorded: 0, sitesPromoted: 0, skippedByCloud: 0 };
  }

  private saveDailyProgress(store: LinkStore, progress: SiteMinerDailyProgress) {
    store.setMeta(MINER_DAILY_KEY, JSON.stringify(progress));
  }

  /** 手动批量添加同行竞品域名到种子池（支持换行/逗号/空格分隔的域名或 URL）。 */
  addManualSeeds(store: LinkStore, rawText: string): { added: number; total: number; accepted: string[] } {
    const tokens = rawText
      .split(/[\s,;，；]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    const items: Array<{ domain: string; url: string; source: "manual" }> = [];
    const seen = new Set<string>();
    for (const token of tokens) {
      let host = token;
      if (/^https?:\/\//i.test(token)) {
        try {
          host = new URL(token).hostname;
        } catch {
          continue;
        }
      } else {
        host = token.split("/")[0] ?? "";
      }
      const root = toRootDomain(host);
      if (!root || seen.has(root)) continue;
      seen.add(root);
      items.push({ domain: root, url: `https://${root}/`, source: "manual" });
    }
    const res = store.upsertMineSeeds(items);
    const config = this.getConfig(store);
    if (items.length && config.enableCloudCoordination && this.cloud.configured) {
      void this.cloud
        .submitMineSeeds(
          store,
          items.map((i) => ({ domain: i.domain, source: "manual" })),
        )
        .then((cloudRes) => {
          if (cloudRes?.existing.length) store.syncCloudSeedStates(cloudRes.existing);
        })
        .catch(() => undefined);
    }
    return { ...res, accepted: items.map((i) => i.domain) };
  }

  /** 零成本同步所有本地项目里手填的竞品域名（assets.competitors）进入高优先级种子池，并脱敏上报云端。 */
  syncManualProjectCompetitors(store: LinkStore): { added: number; total: number; domains: string[] } {
    const projects = store.listProjects();
    const ownRoots = new Set<string>();
    for (const p of projects) {
      try {
        const host = new URL(p.landingPageUrl).hostname;
        const root = toRootDomain(host);
        if (root) ownRoots.add(root);
      } catch {
        /* ignore invalid project url */
      }
    }
    const items: Array<{ domain: string; url: string; source: "project_competitor" }> = [];
    const seen = new Set<string>();
    for (const project of projects) {
      const competitors = parseProjectCompetitors(project.assets?.competitors);
      for (const domain of competitors) {
        if (ownRoots.has(domain) || seen.has(domain)) continue;
        if (isBlockedSeedDomain(domain, "manual") || isBlockedReferrer(domain)) continue;
        seen.add(domain);
        items.push({ domain, url: `https://${domain}/`, source: "project_competitor" });
      }
    }
    if (!items.length) {
      return { added: 0, total: store.mineStats().totalSeeds, domains: [] };
    }
    const res = store.upsertMineSeeds(items);
    const config = this.getConfig(store);
    if (config.enableCloudCoordination && this.cloud.configured) {
      void this.cloud
        .submitMineSeeds(
          store,
          items.map((i) => ({ domain: i.domain, source: "project_competitor" })),
        )
        .then((cloudRes) => {
          if (cloudRes?.existing.length) store.syncCloudSeedStates(cloudRes.existing);
        })
        .catch(() => undefined);
    }
    return { ...res, domains: items.map((i) => i.domain) };
  }

  private readProjectCompTimestamps(store: LinkStore): Record<string, string> {
    const raw = store.getMeta(MINER_PROJECT_COMP_AT_KEY);
    if (!raw) return {};
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? (parsed as Record<string, string>) : {};
    } catch {
      return {};
    }
  }

  /**
   * 各自项目驱动的垂直竞品种子发现（不暴露项目隐私）：
   * 1) 零成本同步所有项目手填竞品（assets.competitors）；
   * 2) 若启用了 DataForSEO 挖链，按项目冷却周期通过 backlinks/competitors（自带 Rank 免预筛）或关键词 serp_competitors 找出同赛道中小同行；
   * 3) 仅将脱敏后的公共同行域名上报云端共享种子池，绝不上传项目域名、项目名或关键词。
   */
  async collectProjectCompetitorSeeds(
    store: LinkStore,
    options: { source?: "manual" | "auto"; force?: boolean; signal?: AbortSignal } = {},
  ): Promise<{
    manualAdded: number;
    discoveredAdded: number;
    added: number;
    checkedProjects: number;
    total: number;
  }> {
    const config = this.getConfig(store);
    const manualRes = this.syncManualProjectCompetitors(store);
    let discoveredAdded = 0;
    let checkedProjects = 0;

    const canQueryBacklinks = Boolean(this.customCompetitorsFetcher || this.dfs.enabledForMiner(store));
    const canQuerySerp = Boolean(this.customSerpCompetitorsFetcher || this.dfs.enabledForMiner(store));
    if (!canQueryBacklinks && !canQuerySerp) {
      return {
        manualAdded: manualRes.added,
        discoveredAdded: 0,
        added: manualRes.added,
        checkedProjects: 0,
        total: manualRes.total,
      };
    }

    const projects = store.listProjects();
    if (!projects.length) {
      return {
        manualAdded: manualRes.added,
        discoveredAdded: 0,
        added: manualRes.added,
        checkedProjects: 0,
        total: manualRes.total,
      };
    }

    const ownRoots = new Set<string>();
    for (const p of projects) {
      try {
        const root = toRootDomain(new URL(p.landingPageUrl).hostname);
        if (root) ownRoots.add(root);
      } catch {
        /* ignore */
      }
    }

    const nowMs = this.nowFn();
    const refreshMs = config.projectCompetitorRefreshDays * 86_400_000;
    const compTimestamps = this.readProjectCompTimestamps(store);
    const maxProjectsThisRun = options.source === "manual" ? 5 : 3;

    const dueProjects = projects
      .filter((p) => {
        if (options.force) return true;
        const lastIso = compTimestamps[p.id];
        if (!lastIso) return true;
        const lastMs = Date.parse(lastIso);
        return !Number.isFinite(lastMs) || nowMs - lastMs >= refreshMs;
      })
      .slice(0, maxProjectsThisRun);

    const cloudEnabled = config.enableCloudCoordination && this.cloud.configured;

    for (const project of dueProjects) {
      if (options.signal?.aborted || this.stopRequested) break;
      let projectRoot: string | null = null;
      try {
        projectRoot = toRootDomain(new URL(project.landingPageUrl).hostname);
      } catch {
        projectRoot = null;
      }
      const manualCompetitors = parseProjectCompetitors(project.assets?.competitors).filter((d) => !ownRoots.has(d));
      const keywords = Array.isArray(project.assets?.keywords)
        ? project.assets.keywords.map((k) => String(k).trim()).filter((k) => k.length >= 2)
        : [];
      const targetForBacklinks = projectRoot ?? manualCompetitors[0] ?? null;
      if (!targetForBacklinks && !keywords.length) continue;

      const candidateMap = new Map<string, { domain: string; authorityScore: number | null; hint: string | null }>();
      let queriedAny = false;

      // 优先用项目自身域名（或手填竞品）查外链生态竞品：服务端直滤 [seedMinAs, seedMaxAs] 且自带 Rank，免重复预筛
      if (targetForBacklinks && canQueryBacklinks) {
        try {
          queriedAny = true;
          const items = this.customCompetitorsFetcher
            ? await this.customCompetitorsFetcher(targetForBacklinks, {
                limit: Math.min(60, config.projectCompetitorsPerProject * 3),
                minRank: config.seedMinAs,
                maxRank: config.seedMaxAs,
                signal: options.signal,
              })
            : await this.dfs.backlinkCompetitors(store, targetForBacklinks, {
                limit: Math.min(60, config.projectCompetitorsPerProject * 3),
                minRank: config.seedMinAs,
                maxRank: config.seedMaxAs,
                signal: options.signal,
              });
          for (const item of items) {
            const root = toRootDomain(item.domain);
            if (!root || ownRoots.has(root) || isBlockedSeedDomain(root, "manual") || isBlockedReferrer(root)) continue;
            if (!candidateMap.has(root)) {
              candidateMap.set(root, {
                domain: root,
                authorityScore: item.authorityScore,
                hint: item.intersections > 0 ? `外链交集 ${item.intersections}` : null,
              });
            }
          }
          // 如果项目自身刚上线还没有外链竞品，且用户填了竞品域名，再以第 1 个手填竞品顺藤摸瓜扩一批同行
          if (candidateMap.size < 3 && projectRoot && manualCompetitors[0] && manualCompetitors[0] !== projectRoot) {
            const extra = this.customCompetitorsFetcher
              ? await this.customCompetitorsFetcher(manualCompetitors[0], {
                  limit: Math.min(40, config.projectCompetitorsPerProject * 2),
                  minRank: config.seedMinAs,
                  maxRank: config.seedMaxAs,
                  signal: options.signal,
                })
              : await this.dfs.backlinkCompetitors(store, manualCompetitors[0], {
                  limit: Math.min(40, config.projectCompetitorsPerProject * 2),
                  minRank: config.seedMinAs,
                  maxRank: config.seedMaxAs,
                  signal: options.signal,
                });
            for (const item of extra) {
              const root = toRootDomain(item.domain);
              if (!root || ownRoots.has(root) || isBlockedSeedDomain(root, "manual") || isBlockedReferrer(root)) continue;
              if (!candidateMap.has(root)) {
                candidateMap.set(root, {
                  domain: root,
                  authorityScore: item.authorityScore,
                  hint: item.intersections > 0 ? `竞品外链交集 ${item.intersections}` : null,
                });
              }
            }
          }
        } catch (error) {
          if (error instanceof DataForSeoError && error.resumeOn) throw error;
        }
      }

      // 兜底：若新项目外链同行仍不足 3 个，且配置了项目关键词，则用关键词 SERP 找同赛道自然搜索同行
      if (candidateMap.size < 3 && keywords.length && canQuerySerp && !options.signal?.aborted && !this.stopRequested) {
        try {
          queriedAny = true;
          const serpItems = this.customSerpCompetitorsFetcher
            ? await this.customSerpCompetitorsFetcher(keywords.slice(0, 10), {
                limit: Math.min(40, config.projectCompetitorsPerProject * 2),
                signal: options.signal,
              })
            : await this.dfs.serpCompetitors(store, keywords.slice(0, 10), {
                limit: Math.min(40, config.projectCompetitorsPerProject * 2),
                signal: options.signal,
              });
          for (const item of serpItems) {
            const root = toRootDomain(item.domain);
            if (!root || ownRoots.has(root) || isBlockedSeedDomain(root, "manual") || isBlockedReferrer(root)) continue;
            if (!candidateMap.has(root)) {
              candidateMap.set(root, {
                domain: root,
                authorityScore: null,
                hint: item.keywordsCount > 0 ? `SERP 重合词 ${item.keywordsCount}` : null,
              });
            }
          }
        } catch (error) {
          if (error instanceof DataForSeoError && error.resumeOn) throw error;
        }
      }

      if (queriedAny) {
        checkedProjects++;
        compTimestamps[project.id] = new Date(this.nowFn()).toISOString();
        store.setMeta(MINER_PROJECT_COMP_AT_KEY, JSON.stringify(compTimestamps));
      }

      const candidates = [...candidateMap.values()].slice(0, config.projectCompetitorsPerProject * 2);
      if (!candidates.length) continue;

      const filtered = await this.projectCompetitorFilter(candidates, {
        onUsage: (u) => store.recordUsage(null, u),
      });
      const picked = filtered
        .map((f) => candidateMap.get(f.domain))
        .filter((v): v is { domain: string; authorityScore: number | null; hint: string | null } => Boolean(v))
        .slice(0, config.projectCompetitorsPerProject);

      if (!picked.length) continue;

      const res = store.upsertMineSeeds(
        picked.map((p) => ({
          domain: p.domain,
          url: `https://${p.domain}/`,
          source: "project_competitor" as const,
          authorityScore: p.authorityScore,
        })),
      );
      discoveredAdded += res.added;

      if (cloudEnabled) {
        // 严格脱敏：只向云端共享池上传公共同行域名与 Rank，绝不带项目名、项目域名或关键词
        const cloudRes = await this.cloud.submitMineSeeds(
          store,
          picked.map((p) => ({
            domain: p.domain,
            source: "project_competitor",
            authorityScore: p.authorityScore,
          })),
        );
        if (cloudRes?.existing.length) {
          store.syncCloudSeedStates(cloudRes.existing);
        }
      }
    }

    const added = manualRes.added + discoveredAdded;
    if (added > 0) {
      const daily = this.getDailyProgress(store);
      daily.seedsDiscovered += added;
      this.saveDailyProgress(store, daily);
    }
    const total = store.mineStats(config.minSeedCount).totalSeeds;
    if (checkedProjects > 0 || added > 0) {
      console.log(
        `[site-miner] 项目驱动竞品种子同步完成（${options.source ?? "auto"}）：手填 +${manualRes.added}、自动发现 +${discoveredAdded}（扫描 ${checkedProjects} 个项目，池总量 ${total}）`,
      );
    }
    return { manualAdded: manualRes.added, discoveredAdded, added, checkedProjects, total };
  }

  status(store: LinkStore): SiteMinerStatus {
    const config = this.getConfig(store);
    const highRankUnexplored = store.countHighRankUnexploredSites(20);
    const inventoryStandby = config.maxHighRankUnexplored > 0 && highRankUnexplored >= config.maxHighRankUnexplored;
    const lastRunAt = this.lastRunAt ?? store.getMeta(MINER_LAST_MINE_AT_KEY) ?? null;
    let nextScheduledMineAt: string | null = null;
    if (this.dfs.enabledForMiner(store) && config.autoEnabled && !inventoryStandby) {
      if (lastRunAt) {
        const ts = Date.parse(lastRunAt);
        if (Number.isFinite(ts)) {
          nextScheduledMineAt = new Date(ts + config.scheduleIntervalDays * 86_400_000).toISOString();
        }
      } else {
        nextScheduledMineAt = new Date(this.nowFn()).toISOString();
      }
    }
    const cloudConfigured = this.cloud.configured;
    const cloudActive = config.enableCloudCoordination && cloudConfigured;
    if (cloudActive) {
      void this.cloud.fetchMinerStats().catch(() => undefined);
    }
    return {
      running: this.running,
      provider: "dataforseo",
      dataForSeoEnabled: this.dfs.enabledForMiner(store),
      collectingSeeds: this.collectingSeeds,
      lastSeedCollectAt: store.getMeta(MINER_LAST_COLLECT_AT_KEY) ?? null,
      stage: this.stage,
      currentSeed: this.currentSeed,
      config,
      daily: this.getDailyProgress(store),
      stats: store.mineStats(config.minSeedCount),
      cloud: {
        enabled: config.enableCloudCoordination,
        configured: cloudConfigured,
        active: cloudActive,
        nodeId: cloudActive ? this.cloud.getNodeId(store) : null,
        stats: cloudActive ? this.cloud.getCachedMinerStats() : null,
      },
      pausedKind: this.pausedKind,
      pausedReason: this.pausedReason,
      consecutiveRateLimits: 0,
      cooldownUntil: null,
      nextActionAt: this.nextActionAt,
      startedAt: this.startedAt,
      lastRunAt,
      nextScheduledMineAt,
      highRankUnexplored,
      inventoryStandby,
      finishedAt: this.finishedAt,
      lastError: this.lastError,
      recentPromoted: this.recentPromoted.slice(0, 15),
    };
  }

  /** 判断是否需要自动收集一批新的同行种子站（首次、跨天或距离上次超过 6 小时），与反查配额无关。 */
  shouldAutoCollectSeeds(store: LinkStore): boolean {
    if (this.collectingSeeds) return false;
    const last = store.getMeta(MINER_LAST_COLLECT_AT_KEY);
    if (!last) return true;
    const lastMs = Date.parse(last);
    if (!Number.isFinite(lastMs)) return true;
    const nowMs = this.nowFn();
    if (shanghaiDateKey(lastMs) !== shanghaiDateKey(nowMs)) return true;
    return nowMs - lastMs >= SEED_COLLECT_INTERVAL_MS;
  }

  /** 判断后台自动精挖是否应执行（受库存水位保护 + 周期天数控制，绝不盲目天天烧钱）。 */
  shouldAutoMine(store: LinkStore, cfg: SiteMinerConfig): boolean {
    if (!cfg.autoEnabled) return false;
    if (cfg.maxHighRankUnexplored > 0 && store.countHighRankUnexploredSites(20) >= cfg.maxHighRankUnexplored) {
      return false;
    }
    const lastRunAt = this.lastRunAt ?? store.getMeta(MINER_LAST_MINE_AT_KEY);
    if (lastRunAt && cfg.scheduleIntervalDays > 1) {
      const elapsed = this.nowFn() - Date.parse(lastRunAt);
      if (Number.isFinite(elapsed) && elapsed < cfg.scheduleIntervalDays * 86_400_000) {
        return false;
      }
    }
    const daily = this.getDailyProgress(store);
    return daily.seedsMined < cfg.dailySeedLimit;
  }

  /** 启动后台每日轻量调度器：每 5 分钟检查一次，独立执行「每日免费收种」与「按周期/水位节流的 DataForSEO 精挖」。 */
  startScheduler(store: LinkStore) {
    if (this.schedulerTimer) return;
    const tick = () => {
      if (this.shouldAutoCollectSeeds(store)) {
        void this.collectSeeds(store, { source: "auto" }).catch(() => {
          /* ignore */
        });
      }
      if (this.pausedKind === "budget" && this.budgetResumeOn && shanghaiDateKey(this.nowFn()) >= this.budgetResumeOn) {
        this.dataForSeoChanged(false);
      }
      if (this.running || this.pausedKind) return;
      if (!this.customBacklinksFetcher && !this.dfs.enabledForMiner(store)) return;
      const cfg = this.getConfig(store);
      if (!this.shouldAutoMine(store, cfg)) return;
      try {
        this.start(store, { source: "auto" });
      } catch {
        /* ignore */
      }
    };
    setTimeout(tick, 18_000).unref?.();
    this.schedulerTimer = setInterval(tick, 5 * 60_000);
    this.schedulerTimer.unref?.();
  }

  stopScheduler() {
    if (this.schedulerTimer) {
      clearInterval(this.schedulerTimer);
      this.schedulerTimer = null;
    }
  }

  start(store: LinkStore, options: Partial<SiteMinerConfig> & { source?: "manual" | "auto"; resetDaily?: boolean } = {}): SiteMinerStatus {
    if (this.running) return this.status(store);
    const config = this.saveConfig(store, options);
    if (options.resetDaily) {
      this.saveDailyProgress(store, {
        date: shanghaiDateKey(this.nowFn()),
        seedsMined: 0,
        seedsDiscovered: 0,
        referrersRecorded: 0,
        sitesPromoted: 0,
      });
    }
    if (options.source !== "auto") {
      this.pausedKind = null;
      this.pausedReason = null;
      this.lastError = null;
    }
    this.stopRequested = false;
    this.abortController = new AbortController();
    this.running = true;
    this.startedAt = new Date(this.nowFn()).toISOString();
    this.finishedAt = null;
    this.nextActionAt = null;
    void this.runLoop(store, config, options.source !== "auto");
    return this.status(store);
  }

  stop(store: LinkStore): SiteMinerStatus {
    this.stopRequested = true;
    this.nextActionAt = null;
    this.abortController?.abort();
    if (this.activeCloudLeaseDomain && this.cloud.configured) {
      const leased = this.activeCloudLeaseDomain;
      this.activeCloudLeaseDomain = null;
      void this.cloud.releaseMineSeeds(store, [leased]).catch(() => undefined);
    }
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
      await this.sleepFn(ms);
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

  /** 清理待查种子池中明显不属于目标中小独立产品站的域名（巨头/独角兽/教育政府等） */
  cleanPendingSeeds(store: LinkStore): { skipped: number; domains: string[] } {
    return store.purgePendingMineSeeds((domain, source) =>
      isBlockedSeedDomain(domain, source === "manual" ? "manual" : "devto"),
    );
  }

  /** 对尚未测过体量的待查种子做一次大包单接口 Rank 预筛（最多 500 个/次，仅 1 次请求，成本降 90%+）。 */
  private async screenPendingSeeds(store: LinkStore, config: SiteMinerConfig, manual = true) {
    if (this.stopRequested) return;
    const cleaned = this.cleanPendingSeeds(store);
    if (cleaned.skipped > 0) {
      console.log(
        `[site-miner] 清理待查池中 ${cleaned.skipped} 个非目标种子：${cleaned.domains.slice(0, 8).join(", ")}${cleaned.domains.length > 8 ? "…" : ""}`,
      );
    }

    let unchecked = store.listUncheckedPendingMineSeeds(500);
    if (!unchecked.length || this.stopRequested) return;

    // 若开启云端协同，先查询云端是否已有其他节点预筛过这批种子（直接复用 Rank / 状态，省去重复预筛费）
    const cloudActive = config.enableCloudCoordination && this.cloud.configured;
    if (cloudActive) {
      const cloudRes = await this.cloud.submitMineSeeds(
        store,
        unchecked.map((s) => ({
          domain: s.domain,
          source:
            s.source === "manual" || s.source === "project_competitor" || s.source === "showhn"
              ? s.source
              : "devto",
        })),
      );
      if (cloudRes?.existing.length) {
        store.syncCloudSeedStates(cloudRes.existing);
        unchecked = store.listUncheckedPendingMineSeeds(500);
        if (!unchecked.length || this.stopRequested) return;
      }
    }

    // 自动模式下若无手动/项目竞品种子且新种子未攒够批次门槛（且距上次预筛不足 7 天），暂缓攒批省基础费
    const hasPrioritySeed = unchecked.some((s) => s.source === "manual" || s.source === "project_competitor");
    if (!manual && !hasPrioritySeed && unchecked.length < config.minScreenBatch) {
      const lastScreen = store.getMeta(MINER_LAST_SCREEN_AT_KEY);
      const elapsed = lastScreen ? this.nowFn() - Date.parse(lastScreen) : Number.POSITIVE_INFINITY;
      if (Number.isFinite(elapsed) && elapsed < 7 * 86_400_000) return;
    }

    this.stage = "screening_seeds";
    try {
      const hosts = unchecked.map((s) => s.domain);
      const res = this.dfs.enabledForMiner(store)
        ? await this.dfs.bulkRanks(store, hosts, "screening", this.abortController?.signal)
        : this.customBulkMetricsFetcher
          ? await this.customBulkMetricsFetcher(hosts)
          : (() => {
              throw new DataForSeoError("请先在 DataForSEO 配置中启用付费查询并勾选「自动挖链」。");
            })();
      if (!res || this.stopRequested) return;

      const byDomain = new Map<string, { authorityScore: number | null; backlinksCount: number | null }>();
      for (const item of res.domains ?? []) {
        const key = item.domain.trim().toLowerCase().replace(/^www\./, "");
        if (key) byDomain.set(key, { authorityScore: item.authorityScore, backlinksCount: item.backlinksCount });
      }

      let keptCount = 0;
      let skippedCount = 0;
      const updates: Array<{ domain: string; authorityScore: number | null; status?: "pending" | "skipped" }> = [];
      for (const seed of unchecked) {
        const info = byDomain.get(seed.domain);
        const as = info?.authorityScore ?? null;
        const bl = info?.backlinksCount ?? null;
        const tooBig = as != null && as > config.seedMaxAs;
        const tooSmall = as != null && as < config.seedMinAs && (bl == null || bl < 20);
        if (tooBig || tooSmall) {
          skippedCount += 1;
          updates.push({ domain: seed.domain, authorityScore: as, status: "skipped" });
        } else {
          keptCount += 1;
          updates.push({ domain: seed.domain, authorityScore: as, status: "pending" });
        }
      }
      store.updateMineSeedMetrics(updates);
      store.setMeta(MINER_LAST_SCREEN_AT_KEY, new Date(this.nowFn()).toISOString());
      if (cloudActive && updates.length) {
        void this.cloud.reportSeedScreenings(updates).catch(() => undefined);
      }
      console.log(`[site-miner] 种子体量预筛完成：检查 ${unchecked.length} 个，保留 ${keptCount} 个中小工具站，跳过 ${skippedCount} 个大站/无链站`);
    } catch (error: unknown) {
      if (this.stopRequested || isAbortError(error)) return;
      if (error instanceof DataForSeoError) {
        throw error;
      }
      const msg = error instanceof Error ? error.message.split("\n")[0].slice(0, 200) : String(error);
      console.warn(`[site-miner] 种子体量预筛跳过：${msg}`);
    }
  }

  private async handleLoopPause(error: unknown): Promise<"break" | null> {
    if (this.stopRequested || isAbortError(error)) return "break";
    if (error instanceof DataForSeoError) {
      this.pausedKind = error.resumeOn ? "budget" : "dataforseo";
      this.budgetResumeOn = error.resumeOn;
      this.pausedReason = this.lastError = error.message;
      return "break";
    }
    return null;
  }

  private async replenishSeedsFromDevto(store: LinkStore, config: SiteMinerConfig): Promise<number> {
    const seenRaw = store.getMeta(MINER_SEEN_ARTICLES_KEY);
    const seenArr: number[] = seenRaw ? (JSON.parse(seenRaw) as number[]) : [];
    const seenSet = new Set<number>(seenArr);
    const cursor = Number(store.getMeta(MINER_TAG_CURSOR_KEY) ?? "0") % DEVTO_TAGS.length;
    const tag = DEVTO_TAGS[cursor];
    store.setMeta(MINER_TAG_CURSOR_KEY, String((cursor + 1) % DEVTO_TAGS.length));

    try {
      const { seeds, fetchedArticleIds } = await this.devtoFetcher(config.devtoArticlesPerRun, seenSet, tag);
      if (fetchedArticleIds.length) {
        const merged = [...seenArr, ...fetchedArticleIds].slice(-500);
        store.setMeta(MINER_SEEN_ARTICLES_KEY, JSON.stringify(merged));
      }
      if (seeds.length) {
        const filtered = await this.seedFilter(seeds, { onUsage: (u) => store.recordUsage(null, u) });
        const res = store.upsertMineSeeds(
          filtered.map((s) => ({
            domain: s.domain,
            url: s.url,
            source: "devto" as const,
            sourceArticleUrl: s.sourceArticleUrl,
            anchorText: s.anchorText,
          })),
        );
        if (filtered.length && config.enableCloudCoordination && this.cloud.configured) {
          const cloudRes = await this.cloud.submitMineSeeds(
            store,
            filtered.map((s) => ({ domain: s.domain, source: "devto" as const })),
          );
          if (cloudRes?.existing.length) store.syncCloudSeedStates(cloudRes.existing);
        }
        const daily = this.getDailyProgress(store);
        daily.seedsDiscovered += res.added;
        this.saveDailyProgress(store, daily);
        console.log(`[site-miner] 从 dev.to (#${tag}) 抓取 ${fetchedArticleIds.length} 篇文章，初筛 ${seeds.length} -> 精筛 ${filtered.length}，新增独立产品种子 ${res.added} 个（池总量 ${res.total}）`);
        return res.added;
      }
      return 0;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message.split("\n")[0].slice(0, 200) : String(error);
      this.lastError = `dev.to 抓种子提示：${msg}`;
      console.warn(`[site-miner] ${this.lastError}`);
      return 0;
    }
  }

  private async replenishSeedsFromShowHn(store: LinkStore, config: SiteMinerConfig): Promise<number> {
    const seenRaw = store.getMeta(MINER_SEEN_HN_KEY);
    const seenArr: string[] = seenRaw ? (JSON.parse(seenRaw) as string[]) : [];
    const seenSet = new Set<string>(seenArr);

    try {
      const { seeds, fetchedItemIds } = await this.showHnFetcher(Math.max(40, config.devtoArticlesPerRun * 2), seenSet);
      if (fetchedItemIds.length) {
        const merged = [...seenArr, ...fetchedItemIds].slice(-800);
        store.setMeta(MINER_SEEN_HN_KEY, JSON.stringify(merged));
      }
      if (seeds.length) {
        const filtered = await this.seedFilter(seeds, { onUsage: (u) => store.recordUsage(null, u) });
        const res = store.upsertMineSeeds(
          filtered.map((s) => ({
            domain: s.domain,
            url: s.url,
            source: "showhn" as const,
            sourceArticleUrl: s.sourceArticleUrl,
            anchorText: s.anchorText,
          })),
        );
        if (filtered.length && config.enableCloudCoordination && this.cloud.configured) {
          const cloudRes = await this.cloud.submitMineSeeds(
            store,
            filtered.map((s) => ({ domain: s.domain, source: "showhn" as const })),
          );
          if (cloudRes?.existing.length) store.syncCloudSeedStates(cloudRes.existing);
        }
        const daily = this.getDailyProgress(store);
        daily.seedsDiscovered += res.added;
        this.saveDailyProgress(store, daily);
        console.log(`[site-miner] 从 Show HN 抓取 ${fetchedItemIds.length} 条新品，初筛 ${seeds.length} -> 精筛 ${filtered.length}，新增独立产品种子 ${res.added} 个（池总量 ${res.total}）`);
        return res.added;
      }
      return 0;
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message.split("\n")[0].slice(0, 200) : String(error);
      this.lastError = `Show HN 抓种子提示：${msg}`;
      console.warn(`[site-miner] ${this.lastError}`);
      return 0;
    }
  }

  /** 独立收集并持久保存同行种子站（项目竞品 + dev.to + Show HN），不受每日反查配额或暂停状态限制。 */
  async collectSeeds(
    store: LinkStore,
    options: { source?: "manual" | "auto" } = {},
  ): Promise<{ added: number; total: number; devtoAdded: number; showhnAdded: number; projectAdded: number }> {
    if (this.collectPromise) return this.collectPromise;
    this.collectingSeeds = true;
    const run = (async () => {
      try {
        const config = this.getConfig(store);
        const projectAdded = config.enableProjectCompetitors ? this.syncManualProjectCompetitors(store).added : 0;
        const devtoAdded = config.enablePublicSeeds ? await this.replenishSeedsFromDevto(store, config) : 0;
        const showhnAdded = config.enablePublicSeeds ? await this.replenishSeedsFromShowHn(store, config) : 0;
        store.setMeta(MINER_LAST_COLLECT_AT_KEY, new Date(this.nowFn()).toISOString());
        const added = projectAdded + devtoAdded + showhnAdded;
        const total = store.mineStats(config.minSeedCount).totalSeeds;
        console.log(
          `[site-miner] 同行种子收集完成（${options.source ?? "auto"}）：项目竞品 +${projectAdded}、dev.to +${devtoAdded}、Show HN +${showhnAdded}，共新增 ${added} 个（种子池总量 ${total}）`,
        );
        return { added, total, devtoAdded, showhnAdded, projectAdded };
      } finally {
        this.collectingSeeds = false;
        this.collectPromise = null;
      }
    })();
    this.collectPromise = run;
    return run;
  }

  private async pickNextSeed(
    store: LinkStore,
    config: SiteMinerConfig,
    leasedSkipSet: Set<string>,
  ): Promise<{ domain: string; url: string; source: string; fromCloudLease: boolean } | null> {
    const cloudActive = config.enableCloudCoordination && this.cloud.configured;
    const localCandidates = store
      .pendingMineSeeds(25, config.staleDays)
      .filter((s) => !cloudActive || !leasedSkipSet.has(s.domain));

    if (!cloudActive) {
      const first = localCandidates[0];
      return first ? { ...first, fromCloudLease: false } : null;
    }

    // 先把本地高优先待查种子脱敏登记到云端（确保云端能统一加租约锁与共享状态）
    if (localCandidates.length) {
      const reg = await this.cloud.submitMineSeeds(
        store,
        localCandidates.map((s) => ({
          domain: s.domain,
          source:
            s.source === "manual" || s.source === "project_competitor" || s.source === "showhn"
              ? s.source
              : "devto",
        })),
      );
      if (reg?.existing.length) store.syncCloudSeedStates(reg.existing);
    }

    const claim = await this.cloud.claimMineSeeds(store, {
      limit: 1,
      staleDays: config.staleDays,
      leaseMinutes: 30,
      preferDomains: localCandidates.map((s) => s.domain),
      seedMinAs: config.seedMinAs,
      seedMaxAs: config.seedMaxAs,
    });

    // 云端不可达或旧版接口不支持时，优雅退回本地单机挑选，绝不卡死挖掘
    if (!claim) {
      const first = localCandidates[0];
      return first ? { ...first, fromCloudLease: false } : null;
    }

    if (claim.skippedHandled.length) {
      const syncItems = claim.skippedHandled.filter((s) => s.reason !== "leased_by_other");
      if (syncItems.length) store.syncCloudSeedStates(syncItems);
      for (const s of claim.skippedHandled) {
        if (s.reason === "leased_by_other") leasedSkipSet.add(s.domain);
      }
      const daily = this.getDailyProgress(store);
      daily.skippedByCloud = (daily.skippedByCloud ?? 0) + claim.skippedHandled.length;
      this.saveDailyProgress(store, daily);
    }

    const claimed = claim.claimed[0];
    if (!claimed) return null;

    // 如果云端分配了其他节点贡献的新种子，本地也记一笔以便统计与本地交集一致
    const seedSource =
      claimed.source === "manual" || claimed.source === "project_competitor" || claimed.source === "showhn"
        ? claimed.source
        : "devto";
    store.upsertMineSeeds([
      {
        domain: claimed.domain,
        url: claimed.url,
        source: seedSource,
        authorityScore: claimed.authorityScore,
      },
    ]);
    return { domain: claimed.domain, url: claimed.url, source: claimed.source, fromCloudLease: true };
  }

  private async runLoop(store: LinkStore, initialConfig: SiteMinerConfig, manual = true) {
    const leasedSkipSet = new Set<string>();
    try {
      this.cleanPendingSeeds(store);

      // 1) 始终零成本同步项目手填竞品进入高优先级池
      if (initialConfig.enableProjectCompetitors && !this.stopRequested) {
        this.syncManualProjectCompetitors(store);
      }

      // 2) 待查种子不足时，优先按本地项目自动扩充垂直竞品，再视情况补公共榜单种子
      let pendingBefore = store.pendingMineSeeds(initialConfig.dailySeedLimit, initialConfig.staleDays);
      if (pendingBefore.length < initialConfig.dailySeedLimit && initialConfig.enableProjectCompetitors && !this.stopRequested) {
        this.stage = "discovering_project_competitors";
        try {
          await this.collectProjectCompetitorSeeds(store, {
            source: manual ? "manual" : "auto",
            signal: this.abortController?.signal,
          });
        } catch (error: unknown) {
          const action = await this.handleLoopPause(error);
          if (action === "break") return;
        }
        pendingBefore = store.pendingMineSeeds(initialConfig.dailySeedLimit, initialConfig.staleDays);
      }
      if (pendingBefore.length < initialConfig.dailySeedLimit && initialConfig.enablePublicSeeds && !this.stopRequested) {
        this.stage = "fetching_devto";
        await this.collectSeeds(store, { source: "auto" });
      }

      while (!this.stopRequested) {
        const config = this.getConfig(store);
        const daily = this.getDailyProgress(store);
        if (daily.seedsMined >= config.dailySeedLimit) {
          this.nextActionAt = null;
          break;
        }
        try {
          await this.screenPendingSeeds(store, config, manual);
        } catch (error: unknown) {
          const action = await this.handleLoopPause(error);
          if (action === "break") break;
        }
        if (this.stopRequested) break;

        let seed = await this.pickNextSeed(store, config, leasedSkipSet);
        if (!seed && config.enablePublicSeeds) {
          this.stage = "fetching_devto";
          await this.collectSeeds(store, { source: "auto" });
          if (this.stopRequested) break;
          try {
            await this.screenPendingSeeds(store, config, manual);
          } catch (error: unknown) {
            const action = await this.handleLoopPause(error);
            if (action === "break") break;
          }
          if (this.stopRequested) break;
          seed = await this.pickNextSeed(store, config, leasedSkipSet);
        }
        if (!seed) break;

        this.stage = "mining_seed";
        this.currentSeed = seed.domain;
        this.activeCloudLeaseDomain = seed.fromCloudLease ? seed.domain : null;

        try {
          const rows = this.dfs.enabledForMiner(store)
            ? normalizeBacklinks(
                seed.domain,
                await this.dfs.backlinks(store, seed.domain, config.pageSize, this.abortController?.signal, {
                  minRank: config.minAuthorityScore,
                  lookbackDays: config.lookbackDays,
                }),
              )
            : this.customBacklinksFetcher
              ? await this.customBacklinksFetcher(seed.domain, config.pageSize, this.abortController?.signal)
              : (() => {
                  throw new DataForSeoError("请先在 DataForSEO 配置中启用付费查询并勾选「自动挖链」。");
                })();
          if (this.stopRequested) break;

          const recorded = store.recordMineReferrers(seed.domain, rows);
          store.markMineSeed(seed.domain, "mined", recorded);

          const cloudActive = config.enableCloudCoordination && this.cloud.configured;
          // 启用云端协同时暂不推送裸站：等本机先做完预筛 + AI 打标签，再一次性打包成品传进 LazyDR
          const localPromoted = store.promoteMineCandidates({
            minSeedCount: config.minSeedCount,
            minAuthorityScore: config.minAuthorityScore,
            limit: 100,
            excludeHost: isBlockedReferrer,
            syncCloud: !cloudActive,
          });

          // 上报云端做跨用户全局交集；deferPromotion=true 让云端先返回待加工清单，由当前挖掘方打完标签再上传成品
          let cloudCandidates: Array<{ host: string; seedCount: number; authorityScore: number | null; entryUrl: string }> = [];
          if (cloudActive) {
            const reportRes = await this.cloud.reportMineResult(store, {
              seedDomain: seed.domain,
              source:
                seed.source === "manual" || seed.source === "project_competitor" || seed.source === "showhn"
                  ? seed.source
                  : "devto",
              status: "mined",
              referrers: rows.map((r) => ({
                referrerHost: r.referrerHost,
                sourceUrl: r.sourceUrl,
                sourceTitle: r.sourceTitle,
                authorityScore: r.authorityScore,
                linkRel: r.linkRel,
                lang: r.lang,
              })),
              minSeedCount: config.minSeedCount,
              minAuthorityScore: config.minAuthorityScore,
              deferPromotion: true,
            });
            this.activeCloudLeaseDomain = null;
            const cloudList = [
              ...(reportRes?.readyToEnrich ?? []),
              ...(reportRes?.promoted ?? []),
            ];
            if (cloudList.length) {
              cloudCandidates = store.applyCloudPromotedSites(cloudList, isBlockedReferrer);
            }
          }

          const promotedByHost = new Map<string, { host: string; seedCount: number; authorityScore: number | null; entryUrl: string }>();
          for (const item of [...localPromoted, ...cloudCandidates]) {
            if (!promotedByHost.has(item.host)) promotedByHost.set(item.host, item);
          }
          const promoted = [...promotedByHost.values()];

          if (promoted.length) {
            this.recentPromoted = [...promoted, ...this.recentPromoted].slice(0, 30);
            if (cloudActive && this.cloud.configured) {
              // 挖掘方先在本机完成预筛验活 + AI 五维打标签，再一次性把成品打包上传 LazyDR 共享库
              this.stage = "enriching_sites";
              try {
                await this.enricher(store, promoted.map((p) => p.host), {
                  cloud: this.cloud,
                  publishToCloud: true,
                });
              } catch {
                /* 加工异常不阻断挖链主循环 */
              }
            } else {
              // 纯单机模式：送入后台零 Token 预筛队列
              try {
                prescreenQueue.enqueue(store, promoted.map((p) => p.host));
              } catch {
                /* ignore */
              }
            }
          }

          const latestDaily = this.getDailyProgress(store);
          latestDaily.seedsMined += 1;
          latestDaily.referrersRecorded += recorded;
          latestDaily.sitesPromoted += promoted.length;
          this.saveDailyProgress(store, latestDaily);

          this.lastError = null;
          this.lastRunAt = new Date(this.nowFn()).toISOString();
          store.setMeta(MINER_LAST_MINE_AT_KEY, this.lastRunAt);
          console.log(
            `[site-miner] 种子 ${seed.domain}（${seed.source}）反查完成：记录 ${recorded} 条反链源，本次新入库 ${promoted.length} 站（今日 ${latestDaily.seedsMined}/${config.dailySeedLimit}）`,
          );

          if (latestDaily.seedsMined >= config.dailySeedLimit) break;

          // 温和节流：基础间隔 + 0~25%（上限 20 秒）随机抖动
          const jitterSec = Math.round(Math.min(20, config.intervalSec * 0.25) * this.jitterFn());
          const waitMs = (config.intervalSec + jitterSec) * 1000;
          this.stage = "waiting";
          this.currentSeed = null;
          this.nextActionAt = new Date(this.nowFn() + waitMs).toISOString();
          await this.sleepInterruptible(waitMs);
          this.nextActionAt = null;
        } catch (error: unknown) {
          if (this.activeCloudLeaseDomain && this.cloud.configured) {
            const leased = this.activeCloudLeaseDomain;
            this.activeCloudLeaseDomain = null;
            void this.cloud.releaseMineSeeds(store, [leased]).catch(() => undefined);
          }
          const action = await this.handleLoopPause(error);
          if (action === "break") break;
          // 单个种子站异常（如无效域名）标记跳过，不中断整轮任务
          const msg = error instanceof Error ? error.message.split("\n")[0].slice(0, 260) : String(error);
          this.lastError = `种子 ${seed.domain} 跳过：${msg}`;
          store.markMineSeed(seed.domain, "skipped", 0);
          if (config.enableCloudCoordination && this.cloud.configured) {
            void this.cloud
              .reportMineResult(store, {
                seedDomain: seed.domain,
                status: "skipped",
                referrers: [],
                minSeedCount: config.minSeedCount,
                minAuthorityScore: config.minAuthorityScore,
              })
              .catch(() => undefined);
          }
          console.warn(`[site-miner] ${this.lastError}`);
        }
      }
    } finally {
      if (this.activeCloudLeaseDomain && this.cloud.configured) {
        const leased = this.activeCloudLeaseDomain;
        this.activeCloudLeaseDomain = null;
        void this.cloud.releaseMineSeeds(store, [leased]).catch(() => undefined);
      }
      this.abortController = null;
      this.running = false;
      this.stage = "idle";
      this.currentSeed = null;
      this.nextActionAt = null;
      this.finishedAt = new Date(this.nowFn()).toISOString();
    }
  }
}

export const siteMiner = new SiteBacklinkMiner();
