import { normalizeHost } from "./store.js";
import { proxyFetch } from "./proxy-fetch.js";

export type DiscoveredListingSource =
  | "result_link"
  | "homepage_direct"
  | "homepage_link"
  | "sitemap"
  | "rss"
  | "site_search"
  | "slug_probe"
  | "latest_page";

export type DiscoveredListing = {
  url: string;
  source: DiscoveredListingSource;
  score: number;
  hasDirectLandingLink?: boolean;
  note: string;
};

export type DiscoverListingInput = {
  sourceHost: string;
  entryUrl?: string | null;
  resultUrl?: string | null;
  landingUrl: string;
  projectName?: string | null;
  submittedFields?: Record<string, string> | null;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxCandidates?: number;
};

const PROBE_HEADERS: Record<string, string> = {
  "User-Agent":
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
};

const ASSET_EXT_RE = /\.(?:png|jpe?g|gif|svg|webp|ico|css|js|mjs|json|pdf|zip|woff2?|ttf|eot|mp4|webm|xml|txt)(?:\?|$)/i;

const JUNK_PATH_RE =
  /\/(?:submit(?:[-_][\w-]+)?|suggest(?:[-_][\w-]+)?|add[-_](?:tool|site|link|listing|product|app|backlink|startup)|list[-_]your[-_][\w-]+|login|log[-_]in|sign[-_]?(?:in|up)|register|auth|oauth|dashboard|my[-_](?:tools?|submissions?|listings?|posts?|products?|apps?|account)|account|profile\/edit|settings|pricing|plans?|upgrade|advertise|sponsor|featured|contact|about|privacy|terms|tos|cookie|faq|help|support|wp-admin|wp-login|wp-json|cart|checkout|thank[-_]?you|thanks|submitted|confirmation)(?:\.php|\/|\?|$)/i;

const NON_ITEM_PREFIXES = new Set([
  "category", "categories", "cat", "tag", "tags", "page", "pages", "author", "authors",
  "search", "submit", "suggest", "login", "signin", "signup", "register", "auth",
  "dashboard", "account", "user", "users", "pricing", "about", "contact", "privacy",
  "terms", "faq", "help", "support", "blog", "blogs", "news", "articles", "guide", "guides",
  "wp-content", "wp-includes", "wp-admin", "wp-json", "assets", "static", "images", "img",
  "api", "cdn-cgi", "feed", "rss", "sitemap", "out", "go", "visit", "redirect", "click",
  "new", "latest", "recent", "popular", "top", "best", "free", "featured", "trending",
  "en", "zh", "de", "fr", "es", "ja", "ko", "pt", "ru",
]);

const KNOWN_ITEM_PREFIXES = new Set([
  "tool", "tools", "ai", "ai-tool", "ai-tools", "product", "products", "app", "apps",
  "startup", "startups", "company", "companies", "software", "saas", "directory",
  "listing", "listings", "item", "items", "site", "sites", "website", "websites",
  "project", "projects", "skill", "skills", "service", "services", "alternative",
  "alternatives", "resource", "resources", "link", "links", "bookmark", "bookmarks",
  "launch", "launches", "agent", "agents", "plugin", "plugins", "extension", "extensions",
]);

const LATEST_PATH_RE = /\/(?:new|newest|latest|recent|recently[-_]added|just[-_](?:launched|added)|new[-_](?:tools|ai|listings|submissions))\/?$/i;

const GENERIC_DOMAIN_STEMS = new Set(["www", "app", "get", "try", "use", "web", "site", "home", "demo", "test", "blog", "docs"]);

const SOURCE_LABELS: Record<DiscoveredListingSource, string> = {
  result_link: "提交结果中的详情链接",
  homepage_direct: "站点首页直连",
  homepage_link: "站点首页卡片",
  sitemap: "站点 Sitemap",
  rss: "站点 RSS",
  site_search: "站内搜索",
  slug_probe: "详情页路径探测",
  latest_page: "最新收录列表页",
};

export function describeDiscoverySource(source: DiscoveredListingSource): string {
  return SOURCE_LABELS[source] ?? source;
}

export const DIRECTORY_LINK_TYPE_RE = /目录|导航|工具提交|产品提交|提交表单|书签|新闻条目|directory|listing|launch/i;

export const SUBMIT_OR_STATUS_URL_RE =
  /\/(?:submit(?:[-_][\w-]+)?|suggest(?:[-_][\w-]+)?|add[-_](?:tool|site|link|listing|product|app|backlink|startup)|list[-_]your[-_][\w-]+|tool[-_]suggestion|dashboard|my[-_](?:tools?|submissions?|listings?|posts?|products?|apps?)|thank[-_]?you|thanks|submitted|success|confirmation)(?:\.php|\/|\?|$)/i;

/** 判断该待审任务是否属于目录/导航/提交表单类站点，适合在固定页未命中时自动寻找新收录详情页。 */
export function shouldDiscoverDirectoryListing(params: {
  sourceHost: string;
  linkType?: string | null;
  entryUrl?: string | null;
  resultUrl?: string | null;
}): boolean {
  if (params.linkType && DIRECTORY_LINK_TYPE_RE.test(params.linkType)) return true;
  if (params.resultUrl && SUBMIT_OR_STATUS_URL_RE.test(params.resultUrl)) return true;
  if (params.entryUrl && SUBMIT_OR_STATUS_URL_RE.test(params.entryUrl)) return true;
  if (params.resultUrl) {
    try {
      const resultHost = normalizeHost(params.resultUrl).host;
      if (resultHost && resultHost !== params.sourceHost) return true;
    } catch { /* ignore */ }
  }
  return false;
}

type ProjectTokens = {
  landingHost: string;
  domainStem: string | null;
  names: string[];
  slugs: string[];
  searchQueries: string[];
};

function slugify(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function compactAlnum(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function extractDomainStem(host: string): string | null {
  const parts = host.toLowerCase().replace(/^www\./, "").split(".").filter(Boolean);
  if (!parts.length) return null;
  // 处理 .co.uk / .com.cn / .org.uk 等二级公共后缀
  const stem = parts.length >= 3 && /^(?:co|com|org|net|gov|edu)$/.test(parts[parts.length - 2])
    ? parts[parts.length - 3]
    : parts.length >= 2
      ? parts[parts.length - 2]
      : parts[0];
  if (!stem || stem.length < 3 || GENERIC_DOMAIN_STEMS.has(stem)) return null;
  return stem;
}

function extractSubmittedTitle(fields: Record<string, string> | null | undefined): string | null {
  if (!fields) return null;
  for (const [k, raw] of Object.entries(fields)) {
    const val = (raw ?? "").trim();
    if (!val || val.length < 2 || val.length > 60) continue;
    if (/^https?:\/\//i.test(val) || val.includes("@")) continue;
    if (/(?:^|\b)(?:name|title|tool|product|startup|app|project|site|brand)(?:\b|_|-)/i.test(k) && !/user|your|author|email|url|link|desc|tagline|category|tag/i.test(k)) {
      return val;
    }
  }
  return null;
}

export function buildProjectTokens(
  landingUrl: string,
  projectName?: string | null,
  submittedFields?: Record<string, string> | null,
): ProjectTokens {
  const landingHost = normalizeHost(landingUrl).host;
  const domainStem = extractDomainStem(landingHost);
  const submittedTitle = extractSubmittedTitle(submittedFields);
  const rawNames = [projectName?.trim(), submittedTitle?.trim()].filter((v): v is string => Boolean(v && v.length >= 2));
  const names: string[] = [];
  for (const n of rawNames) {
    if (!names.some((x) => x.toLowerCase() === n.toLowerCase())) names.push(n);
  }

  const slugSet = new Set<string>();
  const addSlug = (s: string | null | undefined) => {
    if (!s) return;
    const clean = s.trim().toLowerCase().replace(/^-+|-+$/g, "");
    if (clean.length < 3 || GENERIC_DOMAIN_STEMS.has(clean)) return;
    slugSet.add(clean);
  };
  for (const n of names) {
    addSlug(slugify(n));
    const compact = compactAlnum(n);
    if (compact.length >= 4) addSlug(compact);
  }
  addSlug(domainStem);
  addSlug(landingHost.replace(/\./g, "-"));

  const slugs = Array.from(slugSet).slice(0, 5);
  const searchQueries: string[] = [];
  for (const candidate of [names[0], landingHost, domainStem]) {
    if (!candidate || candidate.length < 3) continue;
    if (!searchQueries.some((q) => q.toLowerCase() === candidate.toLowerCase())) {
      searchQueries.push(candidate);
    }
    if (searchQueries.length >= 2) break;
  }

  return { landingHost, domainStem, names, slugs, searchQueries };
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function pathMatchesProject(urlStr: string, tokens: ProjectTokens): boolean {
  let pathname = "";
  try {
    const u = new URL(urlStr);
    pathname = decodeURIComponent(u.pathname).toLowerCase();
  } catch {
    return false;
  }
  if (!pathname || pathname === "/") return false;
  if (pathname.includes(tokens.landingHost)) return true;

  const segments = pathname.split("/").filter(Boolean);
  const lastSeg = segments[segments.length - 1]?.replace(/\.(?:html?|php|aspx?)$/i, "") ?? "";
  for (const slug of tokens.slugs) {
    if (lastSeg === slug) return true;
    // 允许 slug 作为路径段的完整词块（如 /tool/my-app-review 或 /tool/1234-my-app）
    if (slug.length >= 4) {
      const re = new RegExp(`(?:^|[-_/.])${escapeRegExp(slug)}(?:$|[-_/.])`, "i");
      if (re.test(lastSeg) || segments.some((seg) => seg === slug)) return true;
    }
  }
  return false;
}

function textMatchesProject(rawText: string, tokens: ProjectTokens): boolean {
  const text = rawText.replace(/\s+/g, " ").trim().toLowerCase();
  if (!text) return false;
  if (text.includes(tokens.landingHost)) return true;
  for (const name of tokens.names) {
    const lower = name.toLowerCase();
    if (lower.length < 3) continue;
    if (/^[a-z0-9\s._-]+$/i.test(lower)) {
      const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(lower)}(?:$|[^a-z0-9])`, "i");
      if (re.test(text)) return true;
    } else if (text.includes(lower)) {
      return true;
    }
  }
  if (tokens.domainStem && tokens.domainStem.length >= 5) {
    const re = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(tokens.domainStem)}(?:$|[^a-z0-9])`, "i");
    if (re.test(text)) return true;
  }
  return false;
}

function htmlContainsLandingAnchor(html: string, baseUrl: string, landingHost: string): boolean {
  for (const m of html.matchAll(/<a\b[^>]*href\s*=\s*["']([^"']+)["']/gi)) {
    const rawHref = m[1].replace(/&amp;/g, "&").trim();
    if (!rawHref || rawHref.startsWith("#") || rawHref.startsWith("javascript:") || rawHref.startsWith("mailto:")) continue;
    try {
      const resolved = new URL(rawHref, baseUrl);
      if (normalizeHost(resolved.href).host === landingHost) return true;
      for (const key of ["url", "u", "to", "target", "dest", "redirect", "link", "site", "goto", "href"]) {
        const v = resolved.searchParams.get(key);
        if (!v) continue;
        try {
          if (normalizeHost(decodeURIComponent(v)).host === landingHost) return true;
        } catch { /* ignore */ }
      }
    } catch { /* ignore */ }
  }
  return false;
}

function isJunkCandidateUrl(urlStr: string, sourceHost: string): boolean {
  try {
    const u = new URL(urlStr);
    if (!/^https?:$/.test(u.protocol)) return true;
    if (normalizeHost(u.href).host !== sourceHost) return true;
    if (ASSET_EXT_RE.test(u.pathname)) return true;
    if (JUNK_PATH_RE.test(u.pathname)) return true;
    if (/\/(?:rss|feed)(?:\.php|\/|$)/i.test(u.pathname)) return true;
    // 排除搜索筛选/分页回显 URL（如 /tools?search=foo&page=2 或 ?q=foo&pricing=free）
    const sp = u.searchParams;
    if (sp.has("page") || sp.has("p") || sp.has("pricing") || sp.has("sort") || sp.has("filter")) return true;
    return false;
  } catch {
    return true;
  }
}

function normalizeCandidateUrl(urlStr: string): string {
  try {
    const u = new URL(urlStr);
    u.hash = "";
    return u.href;
  } catch {
    return urlStr;
  }
}

/** 仅从提交结果选取同源公开详情链接，不跟随登录、编辑、付款或确认操作。 */
export function findPublicDetailLink(html: string, pageUrl: string, landingUrl: string, projectName?: string): string | undefined {
  const page = new URL(pageUrl);
  const sourceHost = normalizeHost(pageUrl).host;
  const tokens = buildProjectTokens(landingUrl, projectName);
  let fallback: string | undefined;
  for (const { href, text } of extractAnchors(html.replace(/<!--[\s\S]*?-->|<(script|style|template)\b[^>]*>[\s\S]*?<\/\1>/gi, " "), pageUrl)) {
    if (isJunkCandidateUrl(href, sourceHost)) continue;
    const u = new URL(href);
    if (u.origin !== page.origin || u.username || u.password || u.pathname === "/" ||
        u.pathname === page.pathname && u.search === page.search ||
        /\/(?:api|admin|edit|delete|confirm|verify|manage|preview|draft|logout|unsubscribe|pay|payment)(?:[/.]|$)/i.test(u.pathname) ||
        [...u.searchParams.keys()].some(k => !/^(?:id|slug|item|post|listing|product|site|tool|lang)$/i.test(k))) continue;
    if (pathMatchesProject(href, tokens) || textMatchesProject(text, tokens)) return normalizeCandidateUrl(href);
    if (/^(?:details|view (?:details|listing|post|profile|site|article|product)|查看详情|详情|查看(?:文章|帖子|条目))$/i.test(text)) {
      fallback ??= normalizeCandidateUrl(href);
    }
  }
  return fallback;
}

function resolveOrigin(sourceHost: string, entryUrl?: string | null, resultUrl?: string | null): string {
  for (const raw of [entryUrl, resultUrl]) {
    if (!raw) continue;
    try {
      const u = new URL(raw);
      if (/^https?:$/.test(u.protocol) && normalizeHost(u.href).host === sourceHost) {
        return `${u.protocol}//${u.host}`;
      }
    } catch { /* ignore */ }
  }
  return `https://${sourceHost}`;
}

function inferPrefixFromUrl(rawUrl: string | null | undefined, sourceHost: string): string | null {
  if (!rawUrl) return null;
  try {
    const u = new URL(rawUrl);
    if (normalizeHost(u.href).host !== sourceHost) return null;
    if (JUNK_PATH_RE.test(u.pathname)) return null;
    const segs = u.pathname.split("/").filter(Boolean);
    if (segs.length === 2) {
      const first = segs[0].toLowerCase();
      if (!NON_ITEM_PREFIXES.has(first) && /^[a-z0-9-]{2,24}$/.test(first)) {
        return `/${first}`;
      }
    }
  } catch { /* ignore */ }
  return null;
}

type ParsedAnchor = { href: string; text: string };

function extractAnchors(html: string, baseUrl: string): ParsedAnchor[] {
  const out: ParsedAnchor[] = [];
  for (const m of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const hrefMatch = /href\s*=\s*["']([^"']+)["']/i.exec(m[1]);
    if (!hrefMatch) continue;
    const rawHref = hrefMatch[1].replace(/&amp;/g, "&").trim();
    if (!rawHref || rawHref.startsWith("#") || rawHref.startsWith("javascript:") || rawHref.startsWith("mailto:")) continue;
    try {
      const resolved = new URL(rawHref, baseUrl).href;
      const text = m[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 140);
      out.push({ href: resolved, text });
    } catch { /* ignore */ }
  }
  return out;
}

type LearnedSearchForm = { actionUrl: string; paramName: string };

function extractSearchForm(html: string, baseUrl: string, sourceHost: string): LearnedSearchForm | null {
  for (const m of html.matchAll(/<form\b([^>]*)>([\s\S]*?)<\/form>/gi)) {
    const attrs = m[1];
    const inner = m[2];
    const method = /method\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1]?.toLowerCase() ?? "get";
    if (method !== "get") continue;
    const inputMatches = [...inner.matchAll(/<input\b([^>]*)>/gi)];
    let paramName: string | null = null;
    for (const im of inputMatches) {
      const ia = im[1];
      const type = /type\s*=\s*["']([^"']+)["']/i.exec(ia)?.[1]?.toLowerCase() ?? "text";
      const name = /name\s*=\s*["']([^"']+)["']/i.exec(ia)?.[1]?.trim() ?? "";
      const placeholder = /placeholder\s*=\s*["']([^"']+)["']/i.exec(ia)?.[1]?.toLowerCase() ?? "";
      if (!name || type === "hidden" || type === "submit" || type === "checkbox" || type === "radio") continue;
      if (
        type === "search" ||
        /^(?:s|q|search|query|keyword|keywords|term|find|filter|tool|name)$/i.test(name) ||
        /search|find|tool|keyword|搜索/.test(placeholder)
      ) {
        paramName = name;
        break;
      }
    }
    if (!paramName) continue;
    const rawAction = /action\s*=\s*["']([^"']*)["']/i.exec(attrs)?.[1]?.replace(/&amp;/g, "&") ?? "";
    try {
      const actionUrl = new URL(rawAction || "/", baseUrl);
      if (normalizeHost(actionUrl.href).host !== sourceHost) continue;
      actionUrl.search = "";
      actionUrl.hash = "";
      return { actionUrl: actionUrl.href, paramName };
    } catch { /* ignore */ }
  }
  return null;
}

function learnItemPrefixesFromAnchors(anchors: ParsedAnchor[], sourceHost: string): string[] {
  const counts = new Map<string, number>();
  for (const a of anchors) {
    try {
      const u = new URL(a.href);
      if (normalizeHost(u.href).host !== sourceHost) continue;
      if (ASSET_EXT_RE.test(u.pathname) || JUNK_PATH_RE.test(u.pathname)) continue;
      const segs = u.pathname.split("/").filter(Boolean);
      if (segs.length !== 2) continue;
      const first = segs[0].toLowerCase();
      if (NON_ITEM_PREFIXES.has(first) || !/^[a-z0-9-]{2,24}$/.test(first)) continue;
      counts.set(`/${first}`, (counts.get(`/${first}`) ?? 0) + 1);
    } catch { /* ignore */ }
  }
  return Array.from(counts.entries())
    .filter(([prefix, cnt]) => cnt >= 3 || (cnt >= 2 && KNOWN_ITEM_PREFIXES.has(prefix.slice(1))))
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([prefix]) => prefix);
}

function extractRssFeedUrl(html: string, baseUrl: string, sourceHost: string): string | null {
  for (const m of html.matchAll(/<link\b([^>]+)>/gi)) {
    const attrs = m[1];
    if (!/application\/(?:rss|atom)\+xml/i.test(attrs)) continue;
    const href = /href\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1]?.replace(/&amp;/g, "&");
    if (!href) continue;
    try {
      const resolved = new URL(href, baseUrl);
      if (normalizeHost(resolved.href).host === sourceHost) return resolved.href;
    } catch { /* ignore */ }
  }
  return null;
}

async function fetchBoundedText(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number,
  maxBytes = 1_200_000,
): Promise<{ status: number; finalUrl: string; contentType: string; text: string } | null> {
  try {
    const res = await fetchImpl(url, {
      method: "GET",
      redirect: "follow",
      headers: PROBE_HEADERS,
      signal: AbortSignal.timeout(timeoutMs),
    });
    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    if (!res.ok) {
      res.body?.cancel().catch(() => undefined);
      return { status: res.status, finalUrl: res.url || url, contentType, text: "" };
    }
    const raw = await res.text();
    const text = raw.length > maxBytes ? raw.slice(0, maxBytes) : raw;
    return { status: res.status, finalUrl: res.url || url, contentType, text };
  } catch {
    return null;
  }
}

function extractXmlLocs(xml: string): string[] {
  const locs: string[] = [];
  for (const m of xml.matchAll(/<loc>\s*(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?\s*<\/loc>/gi)) {
    const loc = m[1].replace(/&amp;/g, "&").trim();
    if (loc && /^https?:\/\//i.test(loc)) locs.push(loc);
  }
  return locs;
}

async function discoverFromSitemaps(
  origin: string,
  sourceHost: string,
  tokens: ProjectTokens,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<DiscoveredListing[]> {
  const hits: DiscoveredListing[] = [];
  let primaryXml = await fetchBoundedText(fetchImpl, `${origin}/sitemap.xml`, timeoutMs, 1_500_000);
  if (!primaryXml || primaryXml.status !== 200 || !primaryXml.text.includes("<loc>")) {
    // 尝试从 robots.txt 读取真实 Sitemap 路径
    const robots = await fetchBoundedText(fetchImpl, `${origin}/robots.txt`, Math.min(timeoutMs, 5000), 64_000);
    const sitemapUrl = robots?.status === 200
      ? /^\s*Sitemap:\s*(\S+)/im.exec(robots.text)?.[1]?.trim()
      : undefined;
    if (sitemapUrl && /^https?:\/\//i.test(sitemapUrl)) {
      primaryXml = await fetchBoundedText(fetchImpl, sitemapUrl, timeoutMs, 1_500_000);
    }
  }
  if (!primaryXml || primaryXml.status !== 200 || !primaryXml.text.includes("<loc>")) return hits;

  const isIndex = /<sitemapindex\b/i.test(primaryXml.text);
  const scanXml = (xml: string, sourceUrl: string) => {
    for (const loc of extractXmlLocs(xml)) {
      if (isJunkCandidateUrl(loc, sourceHost)) continue;
      if (pathMatchesProject(loc, tokens)) {
        hits.push({
          url: normalizeCandidateUrl(loc),
          source: "sitemap",
          score: 96,
          note: `Sitemap (${new URL(sourceUrl).pathname}) 匹配项目 slug`,
        });
      }
    }
  };

  if (!isIndex) {
    scanXml(primaryXml.text, primaryXml.finalUrl);
    return hits;
  }

  // Sitemap Index：优先挑选像工具/产品/列表或最新分页的子 sitemap（最多 3 个并行）
  const childLocs = extractXmlLocs(primaryXml.text).filter((u) => {
    try { return normalizeHost(u).host === sourceHost; } catch { return false; }
  });
  const prioritized = childLocs.filter((u) =>
    /(?:tool|ai|product|startup|listing|app|item|dir|software|saas|company|skill|post|site)/i.test(u),
  );
  const selected: string[] = [];
  const pushUnique = (u: string | undefined) => {
    if (u && !selected.includes(u) && selected.length < 3) selected.push(u);
  };
  // 倒序优先最新分片（很多目录站新收录写在最后一个 sitemap 分片里）
  for (let i = prioritized.length - 1; i >= 0 && selected.length < 2; i--) pushUnique(prioritized[i]);
  pushUnique(prioritized[0]);
  pushUnique(childLocs[childLocs.length - 1]);
  pushUnique(childLocs[0]);

  const childPages = await Promise.all(selected.map((u) => fetchBoundedText(fetchImpl, u, Math.min(timeoutMs, 6500), 1_500_000)));
  for (const cp of childPages) {
    if (cp && cp.status === 200 && cp.text.includes("<loc>")) {
      scanXml(cp.text, cp.finalUrl);
    }
  }
  return hits;
}

async function discoverFromRss(
  rssUrl: string,
  sourceHost: string,
  tokens: ProjectTokens,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<DiscoveredListing[]> {
  const res = await fetchBoundedText(fetchImpl, rssUrl, Math.min(timeoutMs, 6000), 500_000);
  if (!res || res.status !== 200 || !res.text) return [];
  const hits: DiscoveredListing[] = [];
  for (const m of res.text.matchAll(/<(?:item|entry)\b[^>]*>([\s\S]*?)<\/(?:item|entry)>/gi)) {
    const block = m[1];
    if (!textMatchesProject(block, tokens)) continue;
    const linkMatch =
      /<link[^>]*href\s*=\s*["']([^"']+)["']/i.exec(block)?.[1] ??
      /<link>\s*(?:<!\[CDATA\[)?(https?:\/\/[^<\s]+)(?:\]\]>)?\s*<\/link>/i.exec(block)?.[1];
    if (!linkMatch) continue;
    const clean = linkMatch.replace(/&amp;/g, "&").trim();
    if (isJunkCandidateUrl(clean, sourceHost)) continue;
    hits.push({
      url: normalizeCandidateUrl(clean),
      source: "rss",
      score: 92,
      note: "站点 RSS 最新条目命中项目",
    });
  }
  return hits;
}

/**
 * 面向目录站/导航站的纯 HTTP（0 Token、0 浏览器）收录详情页自动发现器：
 * 1) 并行抓取首页与 Sitemap：识别首页直连/新上榜卡片、从首页与入口 URL 自动学习详情页前缀与站内搜索表单；
 * 2) 若未高置信命中，并行执行站内搜索、推测前缀直探（拒绝软 404）与最新收录页/RSS 扫描；
 * 3) 返回按置信度排序的候选公开页，由调用方交给权威公开核验 `checkPublicLink` 做最终外链确认。
 */
export async function discoverDirectoryListings(input: DiscoverListingInput): Promise<DiscoveredListing[]> {
  const fetchImpl = input.fetchImpl ?? proxyFetch;
  const timeoutMs = input.timeoutMs ?? 7_500;
  const maxCandidates = Math.max(1, Math.min(8, input.maxCandidates ?? 3));
  const tokens = buildProjectTokens(input.landingUrl, input.projectName, input.submittedFields);
  const origin = resolveOrigin(input.sourceHost, input.entryUrl, input.resultUrl);

  const alreadyChecked = new Set<string>();
  for (const raw of [input.entryUrl, input.resultUrl]) {
    if (raw) alreadyChecked.add(normalizeCandidateUrl(raw));
  }

  const candidateMap = new Map<string, DiscoveredListing>();
  const addCandidate = (cand: DiscoveredListing) => {
    const key = normalizeCandidateUrl(cand.url);
    if (cand.source !== "homepage_direct" && alreadyChecked.has(key)) return;
    const prev = candidateMap.get(key);
    if (!prev || cand.score > prev.score) {
      candidateMap.set(key, { ...cand, url: key });
    }
  };

  // Phase 1：并行抓取首页 + Sitemap
  const [homepageRes, sitemapHits] = await Promise.all([
    fetchBoundedText(fetchImpl, `${origin}/`, timeoutMs, 900_000),
    discoverFromSitemaps(origin, input.sourceHost, tokens, fetchImpl, timeoutMs),
  ]);

  for (const h of sitemapHits) addCandidate(h);

  let learnedSearchForm: LearnedSearchForm | null = null;
  const learnedPrefixes: string[] = [];
  const entryPrefix = inferPrefixFromUrl(input.entryUrl, input.sourceHost);
  if (entryPrefix) learnedPrefixes.push(entryPrefix);
  let latestPageUrl: string | null = null;
  let rssUrl: string | null = null;

  if (homepageRes && homepageRes.status === 200 && homepageRes.text) {
    const homeUrl = homepageRes.finalUrl;
    if (htmlContainsLandingAnchor(homepageRes.text, homeUrl, tokens.landingHost)) {
      addCandidate({
        url: homeUrl,
        source: "homepage_direct",
        score: 100,
        hasDirectLandingLink: true,
        note: "站点首页直接包含指向项目的外链",
      });
    }
    const anchors = extractAnchors(homepageRes.text, homeUrl);
    for (const a of anchors) {
      if (isJunkCandidateUrl(a.href, input.sourceHost)) continue;
      if (LATEST_PATH_RE.test(new URL(a.href).pathname) && !latestPageUrl) {
        latestPageUrl = a.href;
      }
      const urlHit = pathMatchesProject(a.href, tokens);
      const textHit = !urlHit && textMatchesProject(a.text, tokens);
      if (urlHit || textHit) {
        addCandidate({
          url: a.href,
          source: "homepage_link",
          score: urlHit ? 92 : 82,
          note: urlHit ? "站点首页发现匹配项目 slug 的详情页链接" : `站点首页发现匹配项目名的卡片链接（${a.text.slice(0, 40)}）`,
        });
      }
    }
    learnedSearchForm = extractSearchForm(homepageRes.text, homeUrl, input.sourceHost);
    for (const p of learnItemPrefixesFromAnchors(anchors, input.sourceHost)) {
      if (!learnedPrefixes.includes(p)) learnedPrefixes.push(p);
    }
    rssUrl = extractRssFeedUrl(homepageRes.text, homeUrl, input.sourceHost);
  }

  const hasHighConfidenceHit = () => Array.from(candidateMap.values()).some((c) => c.score >= 92);

  // 若 Phase 1 已找到高置信度候选（首页直连 / Sitemap 精确匹配 / 首页精确 slug），直接返回提速
  if (!hasHighConfidenceHit()) {
    const phase2Tasks: Array<Promise<void>> = [];

    // 2A：站内搜索（优先用从首页自动学到的真实搜索表单，否则回退常见目录搜索接口）
    const searchUrls: string[] = [];
    const primaryQuery = tokens.searchQueries[0];
    if (primaryQuery) {
      if (learnedSearchForm) {
        for (const q of tokens.searchQueries) {
          const u = new URL(learnedSearchForm.actionUrl);
          u.searchParams.set(learnedSearchForm.paramName, q);
          searchUrls.push(u.href);
        }
      } else {
        searchUrls.push(`${origin}/?s=${encodeURIComponent(primaryQuery)}`);
        searchUrls.push(`${origin}/search?q=${encodeURIComponent(primaryQuery)}`);
        if (learnedPrefixes.includes("/tools")) {
          searchUrls.push(`${origin}/tools?search=${encodeURIComponent(primaryQuery)}`);
        }
      }
    }
    for (const searchUrl of [...new Set(searchUrls)].slice(0, 3)) {
      phase2Tasks.push(
        fetchBoundedText(fetchImpl, searchUrl, Math.min(timeoutMs, 6500), 700_000).then((res) => {
          if (!res || res.status !== 200 || !res.text) return;
          if (htmlContainsLandingAnchor(res.text, res.finalUrl, tokens.landingHost)) {
            addCandidate({
              url: res.finalUrl,
              source: "site_search",
              score: 88,
              hasDirectLandingLink: true,
              note: `站内搜索结果页直接包含项目外链 (${new URL(searchUrl).pathname}${new URL(searchUrl).search})`,
            });
          }
          const anchors = extractAnchors(res.text, res.finalUrl);
          for (const a of anchors) {
            if (isJunkCandidateUrl(a.href, input.sourceHost)) continue;
            if (normalizeCandidateUrl(a.href) === normalizeCandidateUrl(res.finalUrl)) continue;
            // 跳过指向另一个搜索查询页的链接，专注提取真正的详情页
            try {
              const ap = new URL(a.href);
              if (ap.searchParams.has("q") || ap.searchParams.has("s") || ap.searchParams.has("search") || ap.searchParams.has("query")) continue;
            } catch { continue; }
            const urlHit = pathMatchesProject(a.href, tokens);
            const textHit = !urlHit && textMatchesProject(a.text, tokens);
            if (urlHit || textHit) {
              addCandidate({
                url: a.href,
                source: "site_search",
                score: urlHit ? 94 : 84,
                note: `站内搜索命中候选详情页 (${new URL(searchUrl).pathname}${new URL(searchUrl).search})`,
              });
            }
          }
        }),
      );
    }

    // 2B：智能详情页前缀直探（结合入口 URL / 首页学到的前缀 + Top 通用目录前缀，防软 404）
    const probePrefixes = [...learnedPrefixes];
    for (const fallback of ["/tool", "/tools", "/ai", "/product"]) {
      if (probePrefixes.length >= 3) break;
      if (!probePrefixes.includes(fallback)) probePrefixes.push(fallback);
    }
    const probeUrls: string[] = [];
    for (const prefix of probePrefixes.slice(0, 3)) {
      for (const slug of tokens.slugs.slice(0, 2)) {
        probeUrls.push(`${origin}${prefix}/${slug}`);
      }
    }
    for (const probeUrl of [...new Set(probeUrls)].slice(0, 6)) {
      phase2Tasks.push(
        fetchBoundedText(fetchImpl, probeUrl, Math.min(timeoutMs, 6000), 600_000).then((res) => {
          if (!res || res.status !== 200 || !res.text) return;
          // 拒绝跳回首页或搜索/提交/错误页的软 404 重定向
          try {
            const finalParsed = new URL(res.finalUrl);
            if (finalParsed.pathname === "/" || JUNK_PATH_RE.test(finalParsed.pathname) || /\/404(?:\/|$)/.test(finalParsed.pathname)) {
              return;
            }
          } catch { return; }
          const directAnchor = htmlContainsLandingAnchor(res.text, res.finalUrl, tokens.landingHost);
          const visibleText = res.text
            .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ")
            .replace(/<[^>]+>/g, " ");
          const mentionsProject = directAnchor || textMatchesProject(visibleText, tokens);
          if (!mentionsProject) return;
          addCandidate({
            url: res.finalUrl,
            source: "slug_probe",
            score: directAnchor ? 98 : 84,
            hasDirectLandingLink: directAnchor,
            note: directAnchor ? "详情页路径探测命中且含直达外链" : "详情页路径探测返回 200 且正文提及项目",
          });
        }),
      );
    }

    // 2C：最新列表页或 RSS 扫描（最多各 1 次）
    if (latestPageUrl) {
      phase2Tasks.push(
        fetchBoundedText(fetchImpl, latestPageUrl, Math.min(timeoutMs, 6000), 700_000).then((res) => {
          if (!res || res.status !== 200 || !res.text) return;
          if (htmlContainsLandingAnchor(res.text, res.finalUrl, tokens.landingHost)) {
            addCandidate({
              url: res.finalUrl,
              source: "latest_page",
              score: 94,
              hasDirectLandingLink: true,
              note: "站点最新收录页直接包含项目外链",
            });
          }
          for (const a of extractAnchors(res.text, res.finalUrl)) {
            if (isJunkCandidateUrl(a.href, input.sourceHost)) continue;
            if (pathMatchesProject(a.href, tokens) || textMatchesProject(a.text, tokens)) {
              addCandidate({
                url: a.href,
                source: "latest_page",
                score: pathMatchesProject(a.href, tokens) ? 89 : 79,
                note: "站点最新收录页命中候选详情页",
              });
            }
          }
        }),
      );
    }

    if (rssUrl) {
      phase2Tasks.push(
        discoverFromRss(rssUrl, input.sourceHost, tokens, fetchImpl, timeoutMs).then((rssHits) => {
          for (const h of rssHits) addCandidate(h);
        }),
      );
    }

    await Promise.all(phase2Tasks);
  }

  return Array.from(candidateMap.values())
    .sort((a, b) => b.score - a.score)
    .slice(0, maxCandidates);
}
