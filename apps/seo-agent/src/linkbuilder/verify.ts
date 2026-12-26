import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { Frame, Page } from "playwright-core";
import { normalizeHost } from "./store.js";
import { proxyFetch } from "./proxy-fetch.js";
import type { BrowserManager } from "./browser.js";
import type { IBrowserManager } from "./ego-browser.js";
import { submissionPageReason } from "./submission-page.js";

// 只在本次核验中复用 HTML，禁止将原文写进任务、事件或模型输入。
export const verifiedPages = new WeakMap<LinkCheck, { html: string; xRobotsTag: string | null }>();

export type LinkCheck = {
  found: boolean; checkedUrl: string; href?: string; rel?: string; anchorText?: string; method?: "http" | "browser"; error?: string;
  /** Our posted text is on the page; with found=false it means the URL did not become a hyperlink. */
  textFound?: boolean;
  /** 本次核验是否已成功保存成果截图 */
  screenshotSaved?: boolean;
  /** 免登录公开核验命中时顺带提取的页面标题（供后续语义判断是否值得入待引流池） */
  pageTitle?: string;
  /** 免登录公开核验命中时顺带提取的公开页面正文摘要 */
  pageExcerpt?: string;
  httpStatus?: number;
  intermediateReason?: string;
};
export type CheckLinkOptions = {
  /** 核验命中外链后，将带外链高亮的公开页面成果图保存到该路径 */
  screenshotPath?: string;
  /** 仅做纯 HTTP 公开核验，不降级拉起浏览器（用于 /submit、/dashboard 等提交页，避免无效滚动耗时） */
  httpOnly?: boolean;
  /** 即使页面未命中原始填写长片段，也检查站内跳转型访问外链（用于目录站自动发现的新收录详情页） */
  checkRedirectsAlways?: boolean;
};
export const squashText = (text: string) => text.replace(/\s+/g, " ").trim().toLowerCase();
type Anchor = { href: string; rel: string; text: string };

function decodeBasicHtmlEntities(text: string): string {
  return text
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, "\"")
    .replace(/&#39;|&apos;/gi, "'");
}

/** 静态抓取不渲染 HTML，至少要剔除明确不可见的模板、输入区、脚本和隐藏容器。 */
function visibleMarkup(html: string) {
  return html.replace(/<!--[\s\S]*?-->|<(script|style|noscript|template|textarea)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<(div|section|article|span|li|aside|a)\b[^>]*(?:\shidden\b|\sstyle\s*=\s*["'][^"']*(?:display\s*:\s*none|visibility\s*:\s*hidden))[^>]*>[\s\S]*?<\/\1\s*>/gi, " ");
}

/** 从免登录公开抓取的 HTML 中提取标题与正文摘要，零额外请求供语义判断使用；同时返回完整纯文本供原文匹配。 */
export function extractHtmlTitleAndExcerpt(html: string): { pageTitle: string; pageExcerpt: string; fullText: string } {
  const titleRaw = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "";
  const pageTitle = decodeBasicHtmlEntities(titleRaw).replace(/\s+/g, " ").trim().slice(0, 200);
  const bodyRaw = visibleMarkup(html)
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, " ")
    .replace(/<[^>]+>/g, " ");
  const fullText = decodeBasicHtmlEntities(bodyRaw).replace(/\s+/g, " ").trim();
  const pageExcerpt = fullText.slice(0, 1800);
  return { pageTitle, pageExcerpt, fullText };
}

/**
 * 在页面中定位指向 landingHost 的已发布超链接，将其滚入视口中央并临时高亮后截图。
 * 注意：脚本中不声明嵌套函数，避免 tsx 注入 __name 导致浏览器端报错。
 */
export async function captureLinkScreenshot(page: Page, landingHost: string, outputPath: string): Promise<boolean> {
  try {
    mkdirSync(dirname(outputPath), { recursive: true });
    let highlightedFrame: Frame | null = null;
    for (const frame of page.frames()) {
      const matched = await frame.evaluate((host) => {
        if (document.body?.isContentEditable || document.designMode === "on") return false;
        const anchors = Array.from(document.querySelectorAll("a[href]"));
        let target: HTMLAnchorElement | null = null;
        for (const el of anchors) {
          if (el.closest("[contenteditable='true'], [contenteditable='']")) continue;
          try {
            if (new URL((el as HTMLAnchorElement).href).hostname.replace(/^www\./, "") === host) {
              target = el as HTMLAnchorElement;
              break;
            }
          } catch { /* ignore */ }
        }
        if (!target) return false;
        // 暂存原始内联样式，截完图立即还原，避免污染页面状态
        target.dataset.__seoPrevOutline = target.style.outline;
        target.dataset.__seoPrevOutlineOffset = target.style.outlineOffset;
        target.dataset.__seoPrevBg = target.style.backgroundColor;
        target.dataset.__seoPrevRadius = target.style.borderRadius;
        target.dataset.__seoHighlight = "1";
        target.style.outline = "3px solid #16a34a";
        target.style.outlineOffset = "3px";
        target.style.backgroundColor = "rgba(34, 197, 94, 0.18)";
        target.style.borderRadius = "4px";
        target.scrollIntoView({ behavior: "instant", block: "center", inline: "nearest" });
        return true;
      }, landingHost).catch(() => false);
      if (matched) {
        highlightedFrame = frame;
        if (frame !== page.mainFrame()) {
          // 子 iframe 命中时，顺便把 iframe 容器滚入主视口中央
          const frameEl = await frame.frameElement().catch(() => null);
          await frameEl?.scrollIntoViewIfNeeded().catch(() => undefined);
        }
        break;
      }
    }
    await page.waitForTimeout(250);
    await page.screenshot({ path: outputPath, fullPage: false });
    if (highlightedFrame) {
      await highlightedFrame.evaluate(() => {
        for (const el of Array.from(document.querySelectorAll<HTMLElement>("[data-__seo-highlight='1']"))) {
          el.style.outline = el.dataset.__seoPrevOutline ?? "";
          el.style.outlineOffset = el.dataset.__seoPrevOutlineOffset ?? "";
          el.style.backgroundColor = el.dataset.__seoPrevBg ?? "";
          el.style.borderRadius = el.dataset.__seoPrevRadius ?? "";
          delete el.dataset.__seoHighlight;
          delete el.dataset.__seoPrevOutline;
          delete el.dataset.__seoPrevOutlineOffset;
          delete el.dataset.__seoPrevBg;
          delete el.dataset.__seoPrevRadius;
        }
      }).catch(() => undefined);
    }
    return existsSync(outputPath);
  } catch {
    return false;
  }
}

/** 用无登录公开浏览器打开页面并截取外链成果图（用于 HTTP 命中后的补拍，失败不影响上线判定）。 */
async function capturePublicPageScreenshot(browser: BrowserManager, pageUrl: string, landingHost: string, outputPath: string): Promise<boolean> {
  const { page, close } = await browser.publicPage();
  try {
    await page.goto(pageUrl, { waitUntil: "domcontentloaded", timeout: 25_000 });
    await page.waitForTimeout(1200);
    return await captureLinkScreenshot(page, landingHost, outputPath);
  } catch {
    return false;
  } finally {
    await close().catch(() => undefined);
  }
}

function hrefMatchesLandingHost(rawHref: string, landingHost: string): boolean {
  try {
    if (normalizeHost(rawHref).host === landingHost) return true;
  } catch { /* ignore */ }
  try {
    const parsed = new URL(rawHref);
    for (const key of ["url", "u", "to", "target", "dest", "redirect", "link", "site", "goto", "href"]) {
      const val = parsed.searchParams.get(key);
      if (!val) continue;
      const candidates = [val];
      try { candidates.push(decodeURIComponent(val)); } catch { /* ignore */ }
      if (/^[A-Za-z0-9+/=_-]{12,}$/.test(val)) {
        try { candidates.push(Buffer.from(val.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8")); } catch { /* ignore */ }
      }
      for (const candidate of candidates) {
        try {
          if (normalizeHost(candidate).host === landingHost) return true;
        } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
  return false;
}

const OUTBOUND_VISIT_TEXT_RE =
  /\b(click\s+to\s+visit|visit\s+(?:site|website|tool|page|link|app|product)|open\s+(?:site|website|tool)|go\s+to\s+(?:site|website)|official\s+(?:site|website)|launch\s+(?:site|app|tool)|try\s+(?:it|now|free)|check\s+it\s+out)\b|打开网站|访问(?:网站|官网)|直达(?:链接|官网|网站)/i;
const OUTBOUND_REDIRECT_PATH_RE =
  /(?:\/|^)(?:go|out|visit|jump|redirect|click|outbound|leave|external)(?:\.php|\/|\?|$)/i;

/** 针对书签站/目录站常见的站内跳转外链（如 out.php?id=... / Click to Visit Site），做单跳 Location 核验确认真实指向目标域名。 */
async function matchRedirectAnchor(anchors: Anchor[], pageHost: string, landingHost: string): Promise<Anchor | undefined> {
  const candidates = anchors.filter((anchor) => {
    try {
      const u = new URL(anchor.href);
      const sameSite = u.hostname.toLowerCase().replace(/^www\./, "") === pageHost;
      if (!sameSite) return false;
      return OUTBOUND_VISIT_TEXT_RE.test(anchor.text) || OUTBOUND_REDIRECT_PATH_RE.test(u.pathname);
    } catch {
      return false;
    }
  }).slice(0, 4);
  for (const cand of candidates) {
    try {
      const res = await proxyFetch(cand.href, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(8_000),
        headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36" },
      });
      const loc = res.headers.get("location");
      if (loc) {
        const resolved = new URL(loc, cand.href).href;
        if (hrefMatchesLandingHost(resolved, landingHost)) return cand;
      }
    } catch { /* ignore network failure */ }
  }
  return undefined;
}

function matchAnchor(anchors: Anchor[], landingHost: string): Anchor | undefined {
  return anchors.find((anchor) => hrefMatchesLandingHost(anchor.href, landingHost));
}

export function anchorsFromHtml(html: string, base: string): Anchor[] {
  const anchors: Anchor[] = [];
  const visible = visibleMarkup(html);
  for (const match of visible.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
    const attrs = match[1];
    const href = /\shref\s*=\s*["']([^"']+)["']/i.exec(attrs)?.[1];
    if (!href) continue;
    try {
      anchors.push({ href: new URL(href.replace(/&amp;/g, "&"), base).href, rel: /rel\s*=\s*["']([^"']*)["']/i.exec(attrs)?.[1] ?? "", text: match[2].replace(/<[^>]+>/g, "").trim().slice(0, 120) });
    } catch { /* ignore malformed href */ }
  }
  return anchors;
}

export function relKind(rel: string | undefined): "dofollow" | "nofollow" | "ugc" | "sponsored" {
  const value = (rel ?? "").toLowerCase();
  if (value.includes("sponsored")) return "sponsored";
  if (value.includes("ugc")) return "ugc";
  if (value.includes("nofollow")) return "nofollow";
  return "dofollow";
}

type VerifierBrowser = (IBrowserManager & { supportsEgoVerify?: boolean; publicPage?: BrowserManager["publicPage"] }) | BrowserManager;

/** Proves a link is publicly visible: no cookies, no login. Plain HTTP first, then a browser for JS-rendered pages. */
export async function checkPublicLink(browser: VerifierBrowser, pageUrl: string, landingUrl: string, snippets: string[] = [], options: CheckLinkOptions = {}): Promise<LinkCheck> {
  const landingHost = normalizeHost(landingUrl).host;
  const needles = snippets.map(squashText);
  const useEgoVerify = Boolean("supportsEgoVerify" in browser ? browser.supportsEgoVerify : ("verifyUrl" in browser && typeof browser.verifyUrl === "function"));
  let httpStatus: number | undefined;
  let intermediate: LinkCheck | undefined;
  let textFound = false;
  const seeText = (text: string) => { const page = squashText(text); if (needles.some((needle) => page.includes(needle))) textFound = true; };
  try {
    const response = await proxyFetch(pageUrl, { signal: AbortSignal.timeout(20_000), redirect: "follow", headers: { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130 Safari/537.36", Accept: "text/html" } });
    httpStatus = response.status;
    if (response.ok) {
      const html = await response.text();
      const { pageTitle, pageExcerpt, fullText } = extractHtmlTitleAndExcerpt(html);
      seeText(fullText);
      const anchors = anchorsFromHtml(html, response.url);
      const pageHost = (() => { try { return normalizeHost(response.url).host; } catch { return ""; } })();
      const hit = matchAnchor(anchors, landingHost) ?? ((textFound || options.checkRedirectsAlways) && pageHost ? await matchRedirectAnchor(anchors, pageHost, landingHost) : undefined);
      const reason = submissionPageReason({ url: response.url, title: pageTitle, text: fullText });
      if (!hit && reason) {
        intermediate = { found: false, checkedUrl: response.url, pageTitle, pageExcerpt, textFound, method: "http", intermediateReason: reason };
        verifiedPages.set(intermediate, { html, xRobotsTag: response.headers.get("x-robots-tag") });
      }
      if (hit) {
        let screenshotSaved = false;
        if (options.screenshotPath && !reason) {
          const egoReady =
            useEgoVerify &&
            "verifyUrl" in browser &&
            typeof browser.verifyUrl === "function" &&
            (!("isBridgeRunning" in browser) || !browser.isBridgeRunning || browser.isBridgeRunning());
          if (egoReady) {
            const shot = await browser.verifyUrl!(response.url, landingUrl, snippets, { screenshotPath: options.screenshotPath, captureOnly: true }).catch(() => null);
            screenshotSaved = Boolean(shot?.screenshotSaved);
          } else if (!useEgoVerify && "publicPage" in browser && browser.publicPage) {
            screenshotSaved = await capturePublicPageScreenshot(browser as BrowserManager, response.url, landingHost, options.screenshotPath);
          }
        }
        const result: LinkCheck = {
          found: true,
          checkedUrl: response.url,
          href: hit.href,
          rel: hit.rel,
          anchorText: hit.text,
          method: "http",
          textFound,
          screenshotSaved,
          ...(reason ? { intermediateReason: reason } : {}),
          ...(pageTitle ? { pageTitle } : {}),
          ...(pageExcerpt ? { pageExcerpt } : {}),
        };
        if (html.length <= 512_000 || reason) verifiedPages.set(result, { html, xRobotsTag: response.headers.get("x-robots-tag") });
        return result;
      }
    }
  } catch { /* fall through to the browser */ }
  if (options.httpOnly) {
    return intermediate ?? { found: false, checkedUrl: pageUrl, method: "http", textFound, httpStatus };
  }
  if (useEgoVerify && "verifyUrl" in browser && browser.verifyUrl) {
    const res = await browser.verifyUrl(pageUrl, landingUrl, snippets, options);
    if (!res.found && intermediate) return intermediate;
    return { ...res, textFound: Boolean(res.textFound || textFound) };
  }
  const { page, close } = await (browser as BrowserManager).publicPage();
  try {
    await page.goto(pageUrl, { waitUntil: "domcontentloaded", timeout: 45_000 });
    // Lazy widgets (Wix comments, Disqus) only mount when scrolled into view: jump to comment anchor first, then sweep proportionally.
    const stops: Array<"comment" | number> = ["comment", 0.45, 0.72, 0.9, 1.0, 1.0];
    for (let round = 0; round < stops.length; round++) {
      const stop = stops[round];
      if (stop === "comment") {
        await page.evaluate(() => {
          const anchor = document.querySelector("[data-hook*='comment' i], [data-testid*='comment' i], #comments, .comments-area, #disqus_thread, #respond");
          if (anchor) anchor.scrollIntoView({ behavior: "instant", block: "start" });
        }).catch(() => undefined);
        await page.waitForTimeout(3000);
      } else {
        await page.evaluate((ratio) => {
          const h = Math.max(document.body?.scrollHeight || 0, document.documentElement?.scrollHeight || 0);
          window.scrollTo(0, Math.max(0, Math.round((h - window.innerHeight) * ratio)));
        }, stop).catch(() => undefined);
        await page.waitForTimeout(stop >= 0.9 ? 2500 : 1200);
      }
      const anchors: Anchor[] = [];
      for (const frame of page.frames()) {
        seeText(await frame.evaluate(() => document.body?.innerText ?? "").catch(() => ""));
        anchors.push(...await frame.evaluate(() => Array.from(document.querySelectorAll("a[href]")).filter((a) => a.getClientRects().length && getComputedStyle(a).visibility !== "hidden").map((a) => ({ href: (a as HTMLAnchorElement).href, rel: a.getAttribute("rel") ?? "", text: (a.textContent ?? "").trim().slice(0, 120) }))).catch(() => [] as Anchor[]));
      }
      const pageHost = (() => { try { return normalizeHost(page.url()).host; } catch { return ""; } })();
      const hit = matchAnchor(anchors, landingHost) ?? ((textFound || options.checkRedirectsAlways) && pageHost ? await matchRedirectAnchor(anchors, pageHost, landingHost) : undefined);
      if (hit) {
        const screenshotSaved = options.screenshotPath
          ? await captureLinkScreenshot(page, landingHost, options.screenshotPath)
          : false;
        const pageMeta = await page.evaluate(() => ({
          pageTitle: (document.title ?? "").replace(/\s+/g, " ").trim().slice(0, 200),
          pageExcerpt: (document.body?.innerText ?? "").replace(/\s+/g, " ").trim().slice(0, 1800),
        })).catch(() => ({ pageTitle: "", pageExcerpt: "" }));
        return {
          found: true,
          checkedUrl: page.url(),
          href: hit.href,
          rel: hit.rel,
          anchorText: hit.text,
          method: "browser",
          textFound,
          screenshotSaved,
          ...(pageMeta.pageTitle ? { pageTitle: pageMeta.pageTitle } : {}),
          ...(pageMeta.pageExcerpt ? { pageExcerpt: pageMeta.pageExcerpt } : {}),
        };
      }
    }
    return intermediate ?? { found: false, checkedUrl: page.url(), method: "browser", textFound, httpStatus };
  } catch (error) {
    return intermediate ?? { found: false, checkedUrl: pageUrl, error: error instanceof Error ? error.message : String(error), textFound, httpStatus };
  } finally {
    await close().catch(() => undefined);
  }
}
