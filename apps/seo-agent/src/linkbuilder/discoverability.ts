import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";
import { detectSystemProxyUrl, proxyFetch } from "./proxy-fetch.js";
import type { Discoverability } from "./types.js";
import { anchorsFromHtml } from "./verify.js";

export type { Discoverability } from "./types.js";

type Page = { html: string; xRobotsTag?: string | null };
type Options = { page?: Page; fetchImpl?: typeof fetch; timeoutMs?: number };
type Probe = Page & { url: string; status: number; partial: boolean };
type ReadPage = (url: string, limit?: number) => Promise<Probe | null>;

const reserved = new BlockList();
for (const cidr of [
  "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
  "172.16.0.0/12", "192.0.0.0/24", "192.0.2.0/24", "192.168.0.0/16", "198.18.0.0/15",
  "198.51.100.0/24", "203.0.113.0/24", "224.0.0.0/3", "::/96", "64:ff9b::/96",
  "2001:2::/48", "2001:db8::/32", "2002::/16", "fc00::/7", "fe80::/10", "ff00::/8",
]) {
  const [address, bits] = cidr.split("/");
  reserved.addSubnet(address, Number(bits), address.includes(":") ? "ipv6" : "ipv4");
}

function safeAddress(address: string) {
  return !reserved.check(address, isIP(address) === 6 ? "ipv6" : "ipv4");
}

async function hasPublicAddress(host: string) {
  const addresses = await lookup(host, { all: true });
  if (!addresses.length) return false;
  if (addresses.every(({ address }) => safeAddress(address))) return true;
  // 本机代理的 Fake-IP 模式会把公网域名统一映射到测试网段，实际由代理按原域名解析。
  // 仅允许这种映射，显式 IP、私网和混合 DNS 结果均不能借此绕过检查。
  const proxy = detectSystemProxyUrl();
  return !!proxy && ["localhost", "127.0.0.1", "[::1]"].includes(new URL(proxy).hostname)
    && addresses.every(({ address }) => /^(198\.1[89]\.|2001:2::)/.test(address));
}

// 仅允许已核验来源的同源公开网页。片段不参与抓取，路径大小写和内容 ID 等查询参数保留。
function publicUrl(raw: string, origin?: string): URL | null {
  try {
    const url = new URL(raw, origin);
    if (url.username || url.password || url.port || !/^https?:$/.test(url.protocol) ||
        (origin && url.origin !== origin) || url.href.length > 4096) return null;
    const host = url.hostname.replace(/^\[|\]$|\.$/g, "");
    if (isIP(host) ? !safeAddress(host) : !host.includes(".") || /\.(?:localhost|local|internal|home\.arpa)$/.test(host)) return null;
    url.hash = "";
    return url;
  } catch {
    return null;
  }
}

function probeReader(origin: string, fetchImpl: typeof fetch, signal: AbortSignal): ReadPage {
  // 最多 1 个目标、1 份 robots、1 个首页、3 个候选入口和 3 份 Sitemap，重定向也计入限额。
  let remaining = 9;
  return async (url, limit = 1_048_576) => {
    try {
      let current = publicUrl(url, origin);
      for (let hop = 0; current && hop <= 2 && remaining > 0 && !signal.aborted; hop++) {
        remaining--;
        const res = await fetchImpl(current.href, {
          method: "GET", redirect: "manual", credentials: "omit", signal,
          headers: { "User-Agent": "Mozilla/5.0 (compatible; SEO-LinkChecker/1.0)", Accept: "text/html,application/xml,text/plain,*/*;q=0.1" },
        });
        if (res.status !== 200) {
          await res.body?.cancel();
          const to = res.headers.get("location");
          if (!to || ![301, 302, 303, 307, 308].includes(res.status)) {
            return { url: current.href, status: res.status, html: "", partial: false };
          }
          current = publicUrl(new URL(to, current).href, origin);
          continue;
        }
        const reader = res.body?.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        while (reader) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value.subarray(0, limit - size));
          size += value.byteLength;
          if (size > limit) {
            await reader.cancel();
            break;
          }
        }
        return {
          url: current.href, status: res.status, xRobotsTag: res.headers.get("x-robots-tag"),
          html: Buffer.concat(chunks).toString("utf8"), partial: size > limit,
        };
      }
    } catch { /* 单个入口不可用时仍保留其余探测证据 */ }
    return null;
  };
}

// 避免将第三方提供的通配符拼进正则。robots 路径默认匹配前缀，末尾 $ 代表精确结尾。
function matchesPath(path: string, pattern: string) {
  const end = pattern.endsWith("$");
  const parts = (end ? pattern.slice(0, -1) : pattern).split("*");
  if (!path.startsWith(parts[0])) return false;
  if (parts.length === 1) return !end || path === parts[0];
  let offset = parts[0].length;
  for (let i = 1; i < parts.length; i++) {
    if (end && i === parts.length - 1) return path.slice(offset).endsWith(parts[i]);
    const at = path.indexOf(parts[i], offset);
    if (at < 0) return false;
    offset = at + parts[i].length;
  }
  return true;
}

function parseRobots(text: string) {
  const groups: { agents: string[]; rules: { allow: boolean; pattern: string }[] }[] = [];
  const maps: string[] = [];
  let group: typeof groups[number] | undefined;
  for (const line of text.split(/[\r\n]+/)) {
    const [, key, value] = /^\s*([\w-]+)\s*:\s*([^#]*?)\s*(?:#.*)?$/.exec(line) ?? [];
    if (!key) continue;
    switch (key.toLowerCase()) {
      case "sitemap":
        if (value) maps.push(value);
        break;
      case "user-agent":
        if (!group || group.rules.length) groups.push(group = { agents: [], rules: [] });
        group.agents.push(value.toLowerCase());
        break;
      case "allow":
      case "disallow":
        group?.rules.push({ allow: key.toLowerCase() === "allow", pattern: value });
    }
  }
  const agent = groups.some((g) => g.agents.includes("googlebot")) ? "googlebot" : "*";
  const rules = groups.filter((g) => g.agents.includes(agent)).flatMap((g) => g.rules)
    .filter((r) => r.pattern).sort((a, b) => b.pattern.length - a.pattern.length || Number(b.allow) - Number(a.allow));
  const allows = (url: URL) => rules.find((r) => matchesPath(url.pathname + url.search, r.pattern))?.allow ?? true;
  return { allows, maps };
}

function attribute(tag: string, name: string) {
  const match = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i").exec(tag);
  return (match?.[1] ?? match?.[2] ?? match?.[3] ?? "").replace(/&amp;/gi, "&").trim();
}

function metadata(page: Page, url: string) {
  const head = page.html.split(/<\/head\s*>/i, 1)[0].replace(/<!--[\s\S]*?-->|<(script|style|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
  let canonical: string | null = null;
  let agent = "*";
  const rules: string[] = [];
  for (const field of (page.xRobotsTag ?? "").toLowerCase().split(",")) {
    const scope = /^\s*([\w*-]+)\s*:\s*(.*)/.exec(field);
    if (scope && /^(max-|unavailable_after$)/.test(scope[1])) continue;
    if (scope) agent = scope[1];
    if (agent === "*" || agent === "googlebot") rules.push(scope?.[2] ?? field);
  }
  for (const [tag] of head.matchAll(/<(?:meta|link)\b[^>]*>/gi)) {
    if (/^<meta/i.test(tag) && /^(?:googlebot|robots)$/i.test(attribute(tag, "name"))) rules.push(attribute(tag, "content"));
    if (/^<link/i.test(tag) && /\bcanonical\b/i.test(attribute(tag, "rel"))) {
      const href = attribute(tag, "href");
      if (href) {
        try { canonical = publicUrl(new URL(href, url).href)?.href ?? null; } catch { /* 无效 canonical 不作证据 */ }
      }
    }
  }
  const flags = rules.join(" ").toLowerCase().split(/[\s,;]+/);
  return { canonical, noindex: flags.includes("noindex") || flags.includes("none"), nofollow: flags.includes("nofollow") || flags.includes("none") };
}

async function findSitemap(target: URL, maps: string[], read: ReadPage, result: Discoverability) {
  const queue = new Set(maps.length ? maps : [target.origin + "/sitemap.xml"]);
  let complete = true;
  let count = 0;
  for (const raw of queue) {
    const map = publicUrl(raw, target.origin);
    if (!map || ++count > 3) { complete = false; continue; }
    const file = await read(map.href, 2_097_152);
    if (file && [404, 410].includes(file.status) && !maps.length && count === 1) continue;
    if (!file || file.status !== 200 || !/<(?:urlset|sitemapindex)\b/i.test(file.html)) {
      complete = false;
      continue;
    }
    if (file.partial || !/<\/(?:urlset|sitemapindex)\s*>|<(?:urlset|sitemapindex)\b[^>]*\/>/i.test(file.html)) complete = false;
    const index = /<sitemapindex\b/i.test(file.html);
    const xml = file.html.replace(/<!--[\s\S]*?-->/g, "");
    const locs = [...xml.matchAll(/<loc\s*>(?:\s*<!\[CDATA\[)?([^<]*)<\/loc>/gi)]
      .map((m) => m[1].trim().replace(/\]\]>$/, "").replace(/&amp;/gi, "&").trim());
    if (index) {
      // 常见新条目位于最新分片。只取首尾，未覆盖的分片不能作为未命中的证据。
      if (locs.length > 2) complete = false;
      if (locs.length) queue.add(locs[locs.length - 1]).add(locs[0]);
    } else if (locs.some((loc) => loc === target.href || publicUrl(loc, target.origin)?.href === target.href)) {
      result.sitemap = "found";
      result.sitemapUrl = file.url;
      return;
    }
  }
  if (complete) result.sitemap = "not_found";
}

const TEMPORARY = /\/(?:new|newest|latest|recent|recently-added|activity|trending|feed)(?:\/|[?#]|$)|(?:\/page\/|[?&]page=)(?:[2-9]|[1-9]\d+)(?:[\/?&#]|$)/i;
const ARCHIVE = /\/(?:categor(?:y|ies)|tags?|topics?|author|archive|blog|directory|listings?|collections?|articles?)(?:\/|[?#]|$)/i;
const CHALLENGE = /<title[^>]*>\s*(?:just a moment|access denied|verify (?:you|that you) are human|attention required|security verification)|\b(?:cf-chl-|_cf_chl_opt)/i;

async function findInternal(target: URL, page: Page, allows: (url: URL) => boolean, read: ReadPage, result: Discoverability) {
  const root = new URL("/", target);
  if (target.href === root.href) return true;
  const home = allows(root) ? await read(root.href) : null;
  let complete = true;
  const candidates = new Set<string>();
  function check(doc: Probe | null) {
    if (!doc || doc.status !== 200 || !doc.html.trim() || CHALLENGE.test(doc.html) || doc.url === target.href) {
      complete = false;
      return false;
    }
    if (doc.partial) complete = false;
    const anchors = anchorsFromHtml(doc.html, doc.url);
    const hits = anchors.filter((a) => publicUrl(a.href, target.origin)?.href === target.href);
    if (doc === home) addCandidates(anchors);
    if (!hits.length) return false;
    result.internal = "found";
    result.entryUrl = doc.url;
    const tags = metadata(doc, doc.url);
    return !TEMPORARY.test(doc.url) && hits.some((a) => !/\bnofollow\b/i.test(a.rel)) && !tags.nofollow && !tags.noindex;
  }
  function addCandidates(links: ReturnType<typeof anchorsFromHtml>) {
    for (const { href, rel } of links) {
      const url = publicUrl(href, target.origin);
      if (!url || url.href === target.href || url.href === root.href || /\bnofollow\b/i.test(rel)) continue;
      if (!ARCHIVE.test(url.pathname) && !TEMPORARY.test(url.href) && !/\b(author|tag|category)\b/i.test(rel)) continue;
      if (/\/(?:logout|delete|edit|admin|api|login|register|submit|checkout)\b/i.test(url.pathname) ||
          [...url.searchParams.keys()].some((k) => !/^(page|tag|category|lang)$/i.test(k))) continue;
      if (allows(url)) candidates.add(url.href);
    }
  }
  addCandidates(anchorsFromHtml(page.html, target.href));
  if (check(home)) return true;
  const links = [...candidates];
  const stable = links.filter((url) => !TEMPORARY.test(url));
  const temporary = links.filter((url) => TEMPORARY.test(url));
  // 分类较多时也留一个位置抽查最新列表。
  for (const link of [...stable.slice(0, 2), ...temporary, ...stable.slice(2)].slice(0, 3)) {
    if (check(await read(link))) return true;
  }
  if (!result.entryUrl && complete) result.internal = "not_found";
  return false;
}

/** 仅抽样核验公开的发现入口，无法据此断定 Google 是否已抓取或收录。 */
export async function assessDiscoverability(pageUrl: string, options: Options = {}): Promise<Discoverability> {
  const result: Discoverability = {
    pageUrl, checkedAt: new Date().toISOString(), status: "unknown", reason: "未能完成可发现性检测",
    robots: "unknown", noindex: null, canonical: null, sitemap: "unknown", internal: "unknown",
  };
  const finish = (status: Discoverability["status"], reason: string) => ({ ...result, status, reason });
  const target = publicUrl(pageUrl);
  if (!target) return { ...finish("unknown", "网址不是可检测的公开 HTTP(S) 页面"), pageUrl: "" };
  const noindexReason = "页面或 HTTP 响应头明确声明 noindex";
  const stored = options.page && metadata(options.page, target.href);
  if (stored) {
    result.noindex = stored.noindex;
    result.canonical = stored.canonical;
    if (stored.noindex) return finish("blocked", noindexReason);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 12_000);
  let strong = false;
  const summarize = (timedOut: boolean) => {
    if (strong && target.href === target.origin + "/") return finish("discoverable", "该公开页面是站点首页");
    if (result.sitemap === "found" || strong) {
      return finish("discoverable", result.sitemap === "found" ? "Sitemap 含此页网址" : "公开首页或分类归档有指向此页的链接");
    }
    if (result.internal === "found") return finish("weak", "仅发现动态列表、分页或带抓取索引限制的较弱入口");
    if (timedOut) return finish("unknown", "公开入口探测超时，待复查");
    if (result.internal === "unknown" || result.sitemap === "unknown") return finish("unknown", "公开入口探测不完整，待复查");
    return finish("suspected_orphan", "Sitemap 与抽查的站内入口均未发现该页，仍可能存在其他入口");
  };
  const timeout = new Promise<Discoverability>((resolve) => {
    controller.signal.addEventListener("abort", () => resolve(summarize(true)), { once: true });
  });
  const inspect = async () => {
    const read = probeReader(target.origin, options.fetchImpl ?? proxyFetch, controller.signal);
    if (!options.fetchImpl && !isIP(target.hostname.replace(/^\[|\]$/g, "")) && !await hasPublicAddress(target.hostname)) {
      return finish("unknown", "域名未解析到可检测的公网地址");
    }
    const robots = await read(target.origin + "/robots.txt", 512_000);
    const policy = robots && [200, 404, 410].includes(robots.status) && !robots.partial && !/^\s*</.test(robots.html)
      ? parseRobots(robots.html) : null;
    if (policy) result.robots = policy.allows(target) ? "allowed" : "disallowed";
    if (result.robots === "disallowed") return finish("blocked", "robots.txt 限制 Googlebot 抓取此页");
    let page = options.page;
    if (!page) {
      const fetched = await read(target.href);
      if (fetched && fetched.status !== 200) return finish("unknown", `公开页面返回 HTTP ${fetched.status}，待复查`);
      if (!fetched || fetched.url !== target.href || !fetched.html.trim() || CHALLENGE.test(fetched.html)) {
        return finish("unknown", "公开页面无法访问或已跳转，待复查");
      }
      page = fetched;
    }
    const { canonical, noindex } = stored ?? metadata(page, target.href);
    result.noindex = noindex;
    result.canonical = canonical;
    if (noindex) return finish("blocked", noindexReason);
    if (canonical && canonical !== target.href) return finish("unknown", "canonical 指向其他网址，待核验规范页");
    if (!policy) return finish("unknown", "无法确认 robots.txt 抓取规则，待复查");
    await Promise.all([
      findSitemap(target, policy.maps, read, result),
      findInternal(target, page, policy.allows, read, result).then((found) => { strong = found; }),
    ]);
    return summarize(false);
  };
  try {
    return await Promise.race([inspect(), timeout]);
  } catch {
    return finish("unknown", "网络或页面解析异常，待复查");
  } finally {
    clearTimeout(timer);
  }
}
