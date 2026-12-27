import type { BlockCode, Site } from "./types.js";
import { cloudSync } from "./cloud-sync.js";
import { extractDirectHttpTemplateFromHtml } from "./http-submitter.js";
import { proxyFetch } from "./proxy-fetch.js";
import type { LinkStore } from "./store.js";
import { normalizeHost } from "./store.js";

/**
 * 站点录入零 Token 程序化预筛引擎：
 * 凡是新录入（POST /api/publish/sites）或从反链库同步（POST /api/publish/sites/sync）的未探索站点，
 * 都会自动过一遍本策略：
 * 1) 真实 HTTP/TLS 连通性 + 重定向检测：仅把实锤死站（超时/SSL 失效/404/5xx/停服/停放/被黑垃圾页）标为 blocked(site_broken)；
 * 2) SEO 价值检测：仅把明确声明 noindex 或纯付费卖链无免费入口的站标为 unsupported；
 * 3) 所有其余可访问站点（不限主题、不限语种、含评论站与 WAF 站）一律保持 unexplored 可发状态，
 *    自动识别入口能力（有提交入口 / 有评论框 / 需登录发帖 / WAF拦截 / 待探查入口）、主题与语种，
 *    通过 TagStore 写入标签，并在缺失时自动补齐网页标题、linkType 及精准 /submit 入口 URL。
 */

export type EntryCapabilityTag = "有提交入口" | "有评论框" | "需登录发帖" | "WAF拦截" | "待探查入口";

export type PrescreenResult = {
  outcome: "dead" | "unsupported" | "live";
  blockCode?: BlockCode;
  reason: string;
  httpStatus?: number;
  title?: string;
  lang?: string;
  entryTag?: EntryCapabilityTag;
  inferredLinkType?: "目录站收录" | "博客评论外链";
  discoveredSubmitUrl?: string;
  topics: string[];
  languageTag?: string;
  /** 从 HTML 免费提取的页面摘要（meta description + 正文开头），供 AI 打标签复用免二次抓取 */
  pageSample?: string;
  /** 零浏览器预筛直接识别出的免登录无验证码 HTTP 直调表单模板（如标准 WP 评论/POST 表单） */
  directHttpTemplate?: ReturnType<typeof extractDirectHttpTemplateFromHtml>;
};

const PROBE_HEADERS: Record<string, string> = {
  "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9,zh-CN;q=0.8",
};

const MAX_HTML_BYTES = 260_000;

const PARKING_DOMAINS = [
  "sedo.com", "sedoparking.com", "dan.com", "afternic.com", "hugedomains.com",
  "godaddy.com", "bodis.com", "parkingcrew.net", "sav.com", "atom.com",
  "squadhelp.com", "epik.com", "namecheap.com", "undeveloped.com", "domainmarket.com",
  "buydomains.com", "cvgorilla.com", "above.com", "parklogic.com",
];

const PARKED_BODY_RE =
  /(domain (?:is )?for sale|buy this domain|this domain (?:has expired|is parked|may be for sale)|inquire about this domain|make an offer on this domain|sedoparking|parkingcrew|hugedomains|afternic\.com|dan\.com\/buy-domain|godaddy\.com\/domainsearch|renew this domain|expired domain|for sale on atom|acquire this domain)/i;

const UNDER_CONSTRUCTION_RE =
  /(welcome to nginx|apache2 (?:ubuntu|debian) default|index of \/|account suspended|this account has been suspended|website is temporarily unavailable|site not found|default web site page|coming soon|under construction|launching soon|cgi-sys\/defaultwebpage|plesk obsidian|cpanel.*default|future home of something|website coming soon|error 526|invalid ssl certificate|error 522|error 521|error 520|error 523|error 525)/i;

const RETIRED_RE =
  /(has been retired|is no longer available|we have shut down|service has been discontinued|this website is permanently closed|we are closing down|shutting down permanently)/i;

const SPAM_CONTENT_RE =
  /(slot gacor|judionline|togel|sbobet|bandar judi|live casino|online casino bonus|real money slots|buy viagra|buy cialis|cheap xanax|buy adderall|buy tramadol|buy oxycodone|online pharmacy no prescription|escort service|call girls|adult cam|pornhub|xvideos|hentai doujin|free porn videos)/i;

const CF_CHALLENGE_RE =
  /(just a moment\.\.\.|attention required!\s*\|\s*cloudflare|verify you are human|checking your browser before accessing|cf-browser-verification|challenges\.cloudflare\.com\/turnstile|ddos-guard|enable javascript and cookies to continue)/i;

const PAID_ONLY_RE =
  /(buy guest post|guest post packages|sponsored post pricing|buy high da backlinks|order backlinks|link building packages|buy dofollow links|paid guest posting service)/i;

const TECH_SAAS_RE =
  /\b(ai|artificial intelligence|saas|startup|startups|software|app|apps|tool|tools|web\s*app|developer|developers|devtool|devtools|indie|maker|makers|product|products|launch|directory|directories|listings?|catalog|catalogue|alternatives?|comparison|reviews?|tech|technology|digital|marketing|seo|design|productivity|automation|no-?code|open\s*source|api|cloud|browser|extension|plugin|mac|macos|chrome|webmaster|business|entrepreneur|founder)\b|(工具|导航|收录|人工智能|独立开发|产品|软件|科技|建站|网站目录|创业)/i;

const SUBMIT_RE =
  /(href=["'][^"']*(submit|add[-_]?(tool|site|url|listing|product|app|startup|link|business|resource|project|website)|suggest[-_]?(a|site|tool|link)?|list[-_]?your|get[-_]?listed|free[-_]?listing|launch|new[-_]?listing|post[-_]?product|create[-_]?listing|write[-_]?for[-_]?us|contribute|guest[-_]?post|proposer|einreichen|enviar|inviar|投稿|提交|收录|发布产品)[^"']*["']|>\s*(submit(\s+(a|your|free))?\s*(tool|site|url|product|app|startup|listing|link|website|software|ai|project|resource|article|story)?|add\s+(your\s+|a\s+)?(tool|site|url|listing|product|app|startup|link|website|business|resource|project)|list\s+your\s+(product|tool|app|business|startup|site|ai)|get\s+listed|suggest\s+(a\s+)?(tool|site|link|resource)|launch(\s+your)?\s+(product|startup|app)?|write\s+for\s+us|guest\s+post|contribute|免费提交|提交网站|提交工具|申请收录|提交产品|产品发布|免费收录|投稿)\s*<)/i;

const COMMENT_RE =
  /(id=["'](commentform|respond|comments|disqus_thread|wp-comment)["']|name=["'](comment|comments|comment_content)["']|wp-comments-post\.php|disqus\.com\/embed|utteranc\.es|giscus\.app|commento|hyvor|intensedebate|data-hook=["'][^"']*comment|class=["'][^"']*(comment-respond|comment-form|comments-area|disqus)[^"']*["']|leave a (reply|comment)|post a comment|add a comment|write a comment|發表迴響|发表评论|留下评论|评论区|laisser un commentaire|kommentar schreiben|dejar un comentario)/i;

const FORUM_OR_AUTH_RE =
  /(href=["'][^"']*(register|signup|sign-up|join|login|sign-in|create-account|ucp\.php\?mode=register|forum|forums|community|discussions|new-topic|new-thread|create-post|members\/register)[^"']*["']|(powered by (phpbb|xenforo|vbulletin|discourse|mybb|flarum|nodebb|simple machines|invision community))|>\s*(sign\s*up|register|join(\s+free)?|create\s+account|new\s+topic|start\s+a\s+discussion|发帖|注册|加入社区)\s*<)/i;

const LANG_PREFIX_MAP: Record<string, string> = {
  en: "英语", zh: "中文", de: "德语", fr: "法语", es: "西班牙语",
  ja: "日语", it: "意大利语", pt: "葡萄牙语", ru: "俄语", cs: "捷克语",
  tr: "土耳其语", th: "泰语", id: "印尼语", uk: "乌克兰语", da: "丹麦语",
  fi: "芬兰语", he: "希伯来语", iw: "希伯来语", ar: "阿拉伯语", et: "爱沙尼亚语",
};

const CLEAN_SUBMIT_PATHS = new Set([
  "/submit", "/submit-tool", "/submit-site", "/submit-guest-post",
  "/add-it", "/add", "/add-tool", "/launch",
]);

function extractTextSnippet(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg)[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function decodeHtmlTitle(raw: string): string {
  return raw
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/gi, "'")
    .replace(/&#8211;|&ndash;/gi, "–")
    .replace(/&#8212;|&mdash;/gi, "—")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 140);
}

function inferTopics(host: string, title: string, isTech: boolean): string[] {
  const text = `${host} ${title}`.toLowerCase();
  const topics: string[] = [];
  if (/\b(ai|gpt|llm|agent|chatgpt)\b|人工智能|大模型/i.test(text)) topics.push("AI");
  if (/\b(saas|startup|startups|indie|founder|entrepreneur)\b|创业/i.test(text)) topics.push("创业");
  if (/\b(developer|devtool|github|open\s*source|coding|programming|api|mcp)\b|开发者/i.test(text)) topics.push("开发者工具");
  if (/\b(design|ui|ux|figma|font|icon|logo)\b|设计/i.test(text)) topics.push("设计");
  if (/\b(seo|marketing|backlink|growth)\b|营销/i.test(text)) topics.push("营销");
  if (/\b(game|gaming|ps5|xbox|nintendo|minecraft|roblox|esports|rpg)\b|游戏/i.test(text)) topics.push("游戏");
  if (/\b(pet|dog|cat|recipe|cooking|garden|travel|wedding|music|guitar|car|motorcycle|fishing|sport|football)\b/i.test(text)) topics.push("生活");
  if (!topics.length && isTech) topics.push("科技");
  return topics.slice(0, 2);
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return (await response.text()).slice(0, maxBytes);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const remain = maxBytes - total;
      chunks.push(value.byteLength > remain ? value.subarray(0, remain) : value);
      total += Math.min(value.byteLength, remain);
    }
  } finally {
    reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** 针对疑似科技/目录站但首页没找到提交按钮的情况，轻探测 /submit、/submit-tool 是否存在真实表单页。 */
async function probeCleanSubmitPath(host: string, fetchImpl: typeof fetch, timeoutMs: number): Promise<string | undefined> {
  for (const path of ["/submit", "/submit-tool"]) {
    const candidate = `https://${host}${path}`;
    try {
      const resp = await fetchImpl(candidate, {
        method: "GET",
        headers: PROBE_HEADERS,
        redirect: "follow",
        signal: AbortSignal.timeout(Math.min(5000, timeoutMs)),
      });
      if (resp.status !== 200) { resp.body?.cancel().catch(() => undefined); continue; }
      const finalUrl = resp.url || candidate;
      const parsed = new URL(finalUrl);
      const finalHost = parsed.hostname.toLowerCase().replace(/^www\./, "");
      const finalPath = parsed.pathname.toLowerCase().replace(/\/+$/, "");
      if (finalHost !== host || !CLEAN_SUBMIT_PATHS.has(finalPath)) {
        resp.body?.cancel().catch(() => undefined);
        continue;
      }
      const html = await readBoundedText(resp, 60_000);
      if (/<(form|input|textarea)\b/i.test(html) && !/(404|page not found|not found)<\/title>/i.test(html)) {
        return finalUrl;
      }
    } catch {
      /* ignore probe errors */
    }
  }
  return undefined;
}

/** 对单个 URL 执行零 Token 程序化预筛（支持注入 fetchImpl 便于离线单测）。 */
export async function probeSite(
  entryUrl: string,
  options: { timeoutMs?: number; fetchImpl?: typeof fetch; probeSubmit?: boolean; existingLinkType?: string | null } = {},
): Promise<PrescreenResult> {
  const fetchImpl = options.fetchImpl ?? proxyFetch;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const { host } = normalizeHost(entryUrl);

  let resp: Response;
  try {
    resp = await fetchImpl(entryUrl, {
      method: "GET",
      headers: PROBE_HEADERS,
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const msg = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    const cause = error instanceof Error && error.cause ? ` (${String((error.cause as { code?: string; message?: string }).code ?? error.cause)})` : "";
    const combined = `${msg}${cause}`;
    const isTransientTimeoutOrReset =
      /TimeoutError|AbortError|timed out|ETIMEDOUT|ECONNRESET|EPIPE|UND_ERR_CONNECT_TIMEOUT|UNEXPECTED_EOF|socket disconnected|Proxy CONNECT/i.test(
        combined,
      ) && !/ENOTFOUND|EAI_NONAME|CERT_HAS_EXPIRED|ERR_TLS_CERT_ALTNAME_INVALID/i.test(combined);
    // 超时或瞬态连接重置绝不永久把正常海外站标为死站，保留为 unexplored 待浏览器/后续复查
    if (isTransientTimeoutOrReset) {
      return {
        outcome: "live",
        entryTag: "待探查入口",
        reason: `预筛连接超时或网络波动（>${Math.round(timeoutMs / 1000)}s），保留待浏览器核验`,
        topics: [],
      };
    }
    return {
      outcome: "dead",
      blockCode: "site_broken",
      reason: `无法连接或 SSL/TLS 握手失败：${combined.slice(0, 140)}`,
      topics: [],
    };
  }

  const status = resp.status;
  const finalUrl = resp.url || entryUrl;
  const ct = (resp.headers.get("content-type") ?? "").toLowerCase();
  const serverHeader = (resp.headers.get("server") ?? "").toLowerCase();

  // HTTP 403/429/503 带 WAF/Cloudflare 特征不判死站，标为 WAF拦截（保留可发）
  if (status === 403 || status === 429 || status === 503) {
    const snippet = await readBoundedText(resp, 16_000).catch(() => "");
    if (status === 403 || status === 429 || CF_CHALLENGE_RE.test(snippet) || serverHeader.includes("cloudflare")) {
      return {
        outcome: "live",
        httpStatus: status,
        entryTag: "WAF拦截",
        reason: `HTTP ${status}（WAF/Cloudflare 拦截，浏览器可能可正常打开）`,
        topics: [],
      };
    }
    return { outcome: "dead", blockCode: "site_broken", httpStatus: status, reason: `HTTP ${status}`, topics: [] };
  }

  if (status >= 400) {
    resp.body?.cancel().catch(() => undefined);
    return { outcome: "dead", blockCode: "site_broken", httpStatus: status, reason: `HTTP ${status}`, topics: [] };
  }

  // 跳转至域名停放/卖链站
  let finalHost = host;
  try {
    finalHost = new URL(finalUrl).hostname.toLowerCase().replace(/^www\./, "");
  } catch { /* ignore */ }
  if (PARKING_DOMAINS.some((pd) => finalHost === pd || finalHost.endsWith(`.${pd}`))) {
    resp.body?.cancel().catch(() => undefined);
    return { outcome: "dead", blockCode: "site_broken", httpStatus: status, reason: `跳转到停放或卖链域名 ${finalHost}`, topics: [] };
  }

  if (ct && !ct.includes("text/html") && !ct.includes("application/xhtml") && !ct.includes("text/plain")) {
    resp.body?.cancel().catch(() => undefined);
    return { outcome: "dead", blockCode: "site_broken", httpStatus: status, reason: `非网页内容 (${ct.slice(0, 40)})`, topics: [] };
  }

  const html = await readBoundedText(resp, MAX_HTML_BYTES);
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeHtmlTitle(titleMatch[1]) : "";
  const descMatch =
    html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']{1,300})["']/i) ??
    html.match(/<meta[^>]+content=["']([^"']{1,300})["'][^>]+name=["']description["']/i);
  const desc = descMatch?.[1]?.trim() ?? "";
  const langMatch = html.match(/<html[^>]+lang=["']([a-zA-Z-]{2,12})["']/i);
  const lang = langMatch?.[1]?.toLowerCase() ?? "";
  const langPrefix = lang.split("-")[0];
  const languageTag = LANG_PREFIX_MAP[langPrefix];

  if (CF_CHALLENGE_RE.test(title) || CF_CHALLENGE_RE.test(html.slice(0, 4000))) {
    return { outcome: "live", httpStatus: status, title, lang, languageTag, entryTag: "WAF拦截", reason: "Cloudflare 人机质检页", topics: [] };
  }

  const textSnippet = extractTextSnippet(html).slice(0, 3500);
  const headMeta = `${title} ${desc}`;
  const fullCheck = `${headMeta} ${textSnippet.slice(0, 2000)}`;

  if (PARKED_BODY_RE.test(fullCheck)) {
    return { outcome: "dead", blockCode: "site_broken", httpStatus: status, title, reason: `域名停放/出售页 (${title.slice(0, 40)})`, topics: [] };
  }
  if (RETIRED_RE.test(title) || RETIRED_RE.test(html.slice(0, 4000))) {
    return { outcome: "dead", blockCode: "site_broken", httpStatus: status, title, reason: `站点已宣布停服关停 (${title.slice(0, 40)})`, topics: [] };
  }
  if (UNDER_CONSTRUCTION_RE.test(headMeta) || (textSnippet.length < 400 && UNDER_CONSTRUCTION_RE.test(textSnippet))) {
    return { outcome: "dead", blockCode: "site_broken", httpStatus: status, title, reason: `停服或默认占位页 (${title.slice(0, 40)})`, topics: [] };
  }
  const isSpa = /(__NEXT_DATA__|id=["'](root|app|__nuxt)["']|type=["']module["'])/i.test(html);
  if (textSnippet.length < 80 && !isSpa) {
    return { outcome: "dead", blockCode: "site_broken", httpStatus: status, title, reason: "页面几乎无正文内容", topics: [] };
  }
  if (SPAM_CONTENT_RE.test(fullCheck)) {
    return { outcome: "dead", blockCode: "site_broken", httpStatus: status, title, reason: "正文含博彩/灰产医药/成人垃圾内容", topics: [] };
  }

  // SEO 价值硬门槛：仅剔除明确声明 noindex 或纯付费卖链且无免费选项的站点
  const robotsMatch = html.match(/<meta[^>]+name=["']robots["'][^>]+content=["']([^"']+)["']/i);
  if (robotsMatch && /noindex/i.test(robotsMatch[1])) {
    return { outcome: "unsupported", blockCode: "link_not_allowed", httpStatus: status, title, reason: "页面声明 meta robots noindex（搜索引擎不收录）", topics: [] };
  }
  if (PAID_ONLY_RE.test(fullCheck) && !/\bfree\b/i.test(fullCheck)) {
    return { outcome: "unsupported", blockCode: "paid", httpStatus: status, title, reason: "纯付费卖链/收费投稿服务站", topics: [] };
  }

  // 所有其余可访问站点一律保留可发（不按主题/语种拒收），仅精准识别入口、主题和语种用于标注
  const isTech = TECH_SAAS_RE.test(`${host} ${headMeta}`);
  const topics = inferTopics(host, title, isTech);
  let hasSubmit = SUBMIT_RE.test(html);
  const hasComment = COMMENT_RE.test(html);
  const hasAuthOrPost = FORUM_OR_AUTH_RE.test(html);
  let discoveredSubmitUrl: string | undefined;

  if (!hasSubmit && options.probeSubmit !== false && (isTech || options.existingLinkType === "目录站收录")) {
    discoveredSubmitUrl = await probeCleanSubmitPath(host, fetchImpl, timeoutMs);
    if (discoveredSubmitUrl) hasSubmit = true;
  }

  let entryTag: EntryCapabilityTag = "待探查入口";
  let inferredLinkType: "目录站收录" | "博客评论外链" | undefined;
  if (hasSubmit) {
    entryTag = "有提交入口";
    inferredLinkType = "目录站收录";
  } else if (hasComment) {
    entryTag = "有评论框";
    inferredLinkType = "博客评论外链";
  } else if (hasAuthOrPost) {
    entryTag = "需登录发帖";
  }

  const directHttpTemplate = extractDirectHttpTemplateFromHtml(finalUrl, html);
  const pageSample = `${desc ? `${desc} ` : ""}${textSnippet}`.replace(/\s+/g, " ").trim().slice(0, 400) || undefined;
  return {
    outcome: "live",
    httpStatus: status,
    title,
    lang,
    languageTag,
    entryTag,
    inferredLinkType,
    discoveredSubmitUrl,
    topics,
    pageSample,
    directHttpTemplate,
    reason: `预筛通过（${entryTag}${directHttpTemplate ? " · 支持 L1 HTTP 直调" : ""}）`,
  };
}

/** 将预筛结果安全落库：绝不覆盖已探索/已可发站点状态，所有标签严格走 TagStore。 */
export function applyPrescreenToSite(
  store: LinkStore,
  host: string,
  result: PrescreenResult,
  options: { syncCloud?: boolean } = {},
): Site | null {
  const syncCloud = options.syncCloud !== false;
  const site = store.getSite(host);
  if (!site) return null;
  // 已人工标记或已探索的站点不再改写状态，避免覆盖已有结论
  if (site.status !== "unexplored") return site;

  if (result.outcome === "dead") {
    return store.updateSite(
      site.sourceHost,
      {
        status: "blocked",
        blockCode: result.blockCode ?? "site_broken",
        blockReason: `入库自动预筛：${result.reason}`,
      },
      { syncCloud },
    );
  }
  if (result.outcome === "unsupported") {
    return store.updateSite(
      site.sourceHost,
      {
        status: "unsupported",
        blockCode: result.blockCode ?? "link_not_allowed",
        blockReason: `入库自动预筛：${result.reason}`,
      },
      { syncCloud },
    );
  }

  // 存活站保持 unexplored，按需补齐缺失的 linkType、精准 /submit 入口 URL 与网页标题
  const patch: { entryUrl?: string; linkType?: string } = {};
  if (!site.linkType && result.inferredLinkType) patch.linkType = result.inferredLinkType;
  if (result.discoveredSubmitUrl) {
    try {
      if (normalizeHost(result.discoveredSubmitUrl).host === site.sourceHost) patch.entryUrl = result.discoveredSubmitUrl;
    } catch { /* ignore */ }
  }
  if (Object.keys(patch).length) store.updateSite(site.sourceHost, patch, { syncCloud });
  if (!site.title && result.title) store.setSiteTitleIfMissing(site.sourceHost, result.title, { syncCloud });
  // 若零浏览器预筛直接解析出免登录无验证码的标准 POST/WP 评论表单，自动注册 L1 HTTP 直调模板
  if (result.directHttpTemplate && !store.getHttpTemplate(site.sourceHost, true)) {
    try {
      store.saveHttpTemplate({
        sourceHost: site.sourceHost,
        ...result.directHttpTemplate,
      });
    } catch { /* 模板保存失败不影响预筛 */ }
  }

  // 标签严格走 TagStore：先确保入口能力标签写入，主题与语种优先复用现有词典
  const existingTagKeys = new Set(site.tags.map((t) => `${t.dimension}:${t.name}`));
  if (result.entryTag && !existingTagKeys.has(`site_type:${result.entryTag}`)) {
    try {
      const tag = store.tags.addSiteTag(site.sourceHost, { dimension: "site_type", name: result.entryTag });
      if (syncCloud) cloudSync.pushSiteTag(site.sourceHost, tag.dimension, tag.name, tag.source, tag.confidence);
    } catch { /* ignore */ }
  }
  const allTags = store.tags.listTags();
  const dict = new Map(allTags.map((t) => [`${t.dimension}:${t.name}`, t.id]));
  for (const topic of result.topics) {
    const key = `topic:${topic}`;
    const tid = dict.get(key);
    if (tid && !existingTagKeys.has(key)) {
      try {
        const tag = store.tags.addSiteTag(site.sourceHost, { tagId: tid });
        if (syncCloud) cloudSync.pushSiteTag(site.sourceHost, tag.dimension, tag.name, tag.source, tag.confidence);
      } catch { /* ignore */ }
    }
  }
  if (result.languageTag) {
    const key = `language:${result.languageTag}`;
    const tid = dict.get(key);
    if (tid && !existingTagKeys.has(key)) {
      try {
        const tag = store.tags.addSiteTag(site.sourceHost, { tagId: tid });
        if (syncCloud) cloudSync.pushSiteTag(site.sourceHost, tag.dimension, tag.name, tag.source, tag.confidence);
      } catch { /* ignore */ }
    }
  }
  return store.getSite(site.sourceHost);
}

/** 对单个已入库站点执行完整预筛并落库（供同步等待或测试直接调用）。 */
export async function prescreenSite(
  store: LinkStore,
  host: string,
  options: { timeoutMs?: number; fetchImpl?: typeof fetch; probeSubmit?: boolean; syncCloud?: boolean } = {},
): Promise<{ site: Site | null; result: PrescreenResult | null }> {
  const site = store.getSite(host);
  if (!site || site.status !== "unexplored") {
    if (site && options.syncCloud !== false) store.contributions.finish(site.sourceHost);
    return { site, result: null };
  }
  const result = await probeSite(site.entryUrl, { ...options, existingLinkType: site.linkType });
  const updated = applyPrescreenToSite(store, site.sourceHost, result, { syncCloud: options.syncCloud });
  if (options.syncCloud !== false) store.contributions.finish(site.sourceHost);
  return { site: updated, result };
}

/**
 * 后台高并发零浏览器预筛队列（默认 60 并发，上限 100）：
 * 任何外链录入、反链库同步或手动触发历史积压预筛后，以极速纯 HTTP 并行完成存活检测、入口/主题/语种打标
 * 以及 L1 纯 HTTP 直调模板自动识别，1~2 分钟内可清扫数千个未探索站点。
 */
export class PrescreenQueue {
  private readonly pending: string[] = [];
  private readonly pendingSet = new Set<string>();
  private readonly active = new Set<string>();
  private store: LinkStore | null = null;
  private processed = 0;
  private dead = 0;
  private unsupported = 0;
  private live = 0;
  private httpTemplatesFound = 0;
  private startedAt: number | null = null;
  private readonly concurrency: number;

  constructor(concurrency = Number(process.env.PUBLISH_PRESCREEN_CONCURRENCY ?? 24)) {
    this.concurrency = Math.max(1, Math.min(40, concurrency));
  }

  enqueue(store: LinkStore, hosts: string[]): number {
    if (process.env.PUBLISH_PRESCREEN_DISABLED === "true") return 0;
    this.store = store;
    if (this.startedAt === null && this.active.size === 0 && this.pending.length === 0) {
      this.startedAt = Date.now();
    }
    let added = 0;
    for (const raw of hosts) {
      let host = raw.trim().toLowerCase();
      try { host = normalizeHost(raw).host; } catch { /* use raw */ }
      if (!host || this.pendingSet.has(host) || this.active.has(host)) continue;
      const site = store.getSite(host);
      if (!site || site.status !== "unexplored") continue;
      this.pending.push(host);
      this.pendingSet.add(host);
      added++;
    }
    this.pump();
    return added;
  }

  /** 一键将库中积压的未探索站点全部送入高并发零浏览器预筛队列。 */
  enqueueBacklog(store: LinkStore, options: { limit?: number; onlyUntagged?: boolean } = {}): { queued: number; totalCandidates: number } {
    const cap = Math.max(1, Math.min(20_000, Math.floor(options.limit ?? 5000)));
    const hosts = store.listSiteHosts(
      {
        statuses: ["unexplored"],
        ...(options.onlyUntagged ? { tagged: "no" as const } : {}),
      },
      cap,
    );
    const queued = this.enqueue(store, hosts);
    return { queued, totalCandidates: hosts.length };
  }

  status() {
    const elapsedSec = this.startedAt ? Math.max(0.1, (Date.now() - this.startedAt) / 1000) : 0;
    const ratePerSec = elapsedSec > 0 ? Math.round((this.processed / elapsedSec) * 10) / 10 : 0;
    return {
      running: this.active.size > 0 || this.pending.length > 0,
      concurrency: this.concurrency,
      active: this.active.size,
      queued: this.pending.length,
      processed: this.processed,
      live: this.live,
      dead: this.dead,
      unsupported: this.unsupported,
      httpTemplatesFound: this.httpTemplatesFound,
      ratePerSec,
    };
  }

  private pump() {
    const store = this.store;
    if (!store) return;
    while (this.active.size < this.concurrency && this.pending.length > 0) {
      const host = this.pending.shift()!;
      this.pendingSet.delete(host);
      this.active.add(host);
      void prescreenSite(store, host, { timeoutMs: 10_000 })
        .then(({ result }) => {
          if (!result) return;
          this.processed++;
          if (result.outcome === "dead") this.dead++;
          else if (result.outcome === "unsupported") this.unsupported++;
          else {
            this.live++;
            if (result.directHttpTemplate) this.httpTemplatesFound++;
          }
        })
        .catch(() => store.contributions.finish(host, "本地预筛失败，等待重新预筛"))
        .finally(() => {
          this.active.delete(host);
          this.pump();
        });
    }
  }
}

export const prescreenQueue = new PrescreenQueue();

export type RecheckOutcome = "restored" | "still_blocked" | "unsupported" | "skipped";

/**
 * 对单个已标为 blocked(site_broken) 的历史站点通过系统代理重新做真实探测：
 * - 只有确实收到有效 HTTP 响应（存活网页或明确 WAF 状态码）才恢复回 unexplored 并补齐标题/入口/标签/L1 模板；
 * - 走代理依然超时/断连或确认死站/停放/404/5xx/证书无效的，保持 blocked 并刷新为「代理复检仍不可用」；
 * - 确认 noindex 或纯付费卖链的，归类为 unsupported。
 */
export async function recheckBlockedSite(
  store: LinkStore,
  host: string,
  options: { timeoutMs?: number; fetchImpl?: typeof fetch; probeSubmit?: boolean } = {},
): Promise<{ site: Site | null; outcome: RecheckOutcome; result: PrescreenResult | null }> {
  const site = store.getSite(host);
  if (!site || site.status !== "blocked" || site.blockCode !== "site_broken") {
    return { site, outcome: "skipped", result: null };
  }
  const result = await probeSite(site.entryUrl, { ...options, existingLinkType: site.linkType });
  if (result.outcome === "live" && typeof result.httpStatus === "number") {
    store.updateSite(site.sourceHost, { status: "unexplored", blockCode: null, blockReason: null });
    const enriched = applyPrescreenToSite(store, site.sourceHost, result);
    return { site: enriched, outcome: "restored", result };
  }
  if (result.outcome === "unsupported") {
    const updated = store.updateSite(site.sourceHost, {
      status: "unsupported",
      blockCode: result.blockCode ?? "link_not_allowed",
      blockReason: `代理复检确认不支持：${result.reason}`,
    });
    return { site: updated, outcome: "unsupported", result };
  }
  const updated = store.updateSite(site.sourceHost, {
    status: "blocked",
    blockCode: "site_broken",
    blockReason: `代理复检仍不可用：${result.reason}`,
  });
  return { site: updated, outcome: "still_blocked", result };
}

/** 历史误杀疑点站点代理复检队列（先验活、再按实测结果恢复或维持拦截，绝不盲目批量解封）。 */
export class BlockedRecheckQueue {
  private readonly pending: string[] = [];
  private readonly pendingSet = new Set<string>();
  private readonly active = new Set<string>();
  private store: LinkStore | null = null;
  private processed = 0;
  private restored = 0;
  private stillBlocked = 0;
  private unsupported = 0;
  private skipped = 0;
  private httpTemplatesFound = 0;
  private startedAt: number | null = null;
  private finishedAt: number | null = null;
  private readonly concurrency: number;

  constructor(concurrency = Number(process.env.PUBLISH_PRESCREEN_CONCURRENCY ?? 24)) {
    this.concurrency = Math.max(1, Math.min(40, concurrency));
  }

  enqueue(store: LinkStore, hosts: string[]): number {
    this.store = store;
    if (this.active.size === 0 && this.pending.length === 0) {
      this.processed = 0;
      this.restored = 0;
      this.stillBlocked = 0;
      this.unsupported = 0;
      this.skipped = 0;
      this.httpTemplatesFound = 0;
      this.startedAt = Date.now();
      this.finishedAt = null;
    }
    let added = 0;
    for (const raw of hosts) {
      let host = raw.trim().toLowerCase();
      try { host = normalizeHost(raw).host; } catch { /* use raw */ }
      if (!host || this.pendingSet.has(host) || this.active.has(host)) continue;
      this.pending.push(host);
      this.pendingSet.add(host);
      added++;
    }
    this.pump();
    return added;
  }

  enqueueHistorical(store: LinkStore, limit = 5000): { queued: number; totalCandidates: number } {
    const hosts = store.listHistoricalConnectivityBlockedHosts(limit);
    const queued = this.enqueue(store, hosts);
    return { queued, totalCandidates: hosts.length };
  }

  status() {
    const running = this.active.size > 0 || this.pending.length > 0;
    const endTs = running ? Date.now() : (this.finishedAt ?? Date.now());
    const elapsedSec = this.startedAt ? Math.max(0.1, (endTs - this.startedAt) / 1000) : 0;
    const ratePerSec = elapsedSec > 0 ? Math.round((this.processed / elapsedSec) * 10) / 10 : 0;
    return {
      running,
      concurrency: this.concurrency,
      active: this.active.size,
      queued: this.pending.length,
      processed: this.processed,
      restored: this.restored,
      stillBlocked: this.stillBlocked,
      unsupported: this.unsupported,
      skipped: this.skipped,
      httpTemplatesFound: this.httpTemplatesFound,
      ratePerSec,
      elapsedSec: Math.round(elapsedSec * 10) / 10,
    };
  }

  private pump() {
    const store = this.store;
    if (!store) return;
    while (this.active.size < this.concurrency && this.pending.length > 0) {
      const host = this.pending.shift()!;
      this.pendingSet.delete(host);
      this.active.add(host);
      void recheckBlockedSite(store, host, { timeoutMs: 10_000 })
        .then(({ outcome, result }) => {
          this.processed++;
          if (outcome === "restored") {
            this.restored++;
            if (result?.directHttpTemplate) this.httpTemplatesFound++;
          } else if (outcome === "still_blocked") {
            this.stillBlocked++;
          } else if (outcome === "unsupported") {
            this.unsupported++;
          } else {
            this.skipped++;
          }
        })
        .catch(() => {
          this.processed++;
          this.stillBlocked++;
        })
        .finally(() => {
          this.active.delete(host);
          if (this.active.size === 0 && this.pending.length === 0) {
            this.finishedAt = Date.now();
          }
          this.pump();
        });
    }
  }
}

export const blockedRecheckQueue = new BlockedRecheckQueue();
