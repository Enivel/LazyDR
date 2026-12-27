import fs from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type Page } from "playwright-core";
import { cloudSync } from "./cloud-sync.js";
import { proxyFetch } from "./proxy-fetch.js";
import type { LinkStore } from "./store.js";
import { normalizeHost } from "./store.js";
import type { BlockCode, Site, SiteAttributes, SiteStatus } from "./types.js";

const META_SPEND_KEY = "site_classifier_spend_usd";
const META_BUDGET_KEY = "site_classifier_budget_usd";
const META_RESUME_KEY = "site_classifier_auto_resume";

const DEFAULT_BUDGET_USD = 10;
const DECISION1_INPUT_PRICE_PER_M = 0.10;
const HYDROGEN_INPUT_PRICE_PER_M = 1.50;
const HYDROGEN_OUTPUT_PRICE_PER_M = 7.50;

const SUBMIT_ONLY_HREF_RE =
  /\/(?:submit(?:[-_][\w-]+)?|add[-_](?:tool|site|link|listing|product|app|startup|software|blog)|launch(?:[-_][\w-]+)?|new[-_]listing|get[-_]listed|suggest(?:[-_][\w-]+)?|list[-_]your[-_][\w-]+|write[-_]for[-_]us|guest[-_]post|contribute)(?:\.[a-z0-9]+|\/|\?|$)/i;
const SUBMIT_ONLY_TEXT_RE =
  /^(?:submit(?:\s+(?:a|your))?\s*(?:tool|site|product|app|startup|link|listing|blog|software)?|add\s+(?:a|your)?\s*(?:tool|site|product|listing)|list\s+your|get\s+listed|suggest\s+(?:a|your)?\s*(?:tool|site)|write\s+for\s+us|guest\s+post|contribute)\b/i;
const PRICING_HREF_RE = /\/(?:pricing|plans?)(?:\.[a-z0-9]+|\/|\?|$)/i;
const PRICING_TEXT_RE = /^(?:pricing|plans?)\b/i;
const FORUM_HOST_RE = /^(?:forum|forums|discuss|discourse|community)\./i;
const FORUM_HTML_SIGNAL_RE = /\b(?:discourse|phpbb|xenforo|flarum|vbulletin|nodebb|mybb)\b|meta\s+name=["']generator["'][^>]+(?:discourse|phpbb|xenforo|flarum)/i;

export function isPricingUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    const u = new URL(url);
    return PRICING_HREF_RE.test(u.pathname) || /^#?pricing$/i.test(u.hash);
  } catch {
    return PRICING_HREF_RE.test(url);
  }
}

export function isRealSubmitUrl(url: string | null | undefined): boolean {
  if (!url || isPricingUrl(url)) return false;
  if (/cvgorilla\.com/i.test(url)) return false;
  try {
    const u = new URL(url);
    return SUBMIT_ONLY_HREF_RE.test(u.pathname);
  } catch {
    return SUBMIT_ONLY_HREF_RE.test(url);
  }
}

/** 从页面所有站内链接中挑选最值得继续抓取的第 3 页：真实提交/投稿入口严格优先于价格页（避免 /pricing 抢占 /submit）。 */
export function pickSecondaryCandidateUrl(
  anchors: Array<{ text: string; href: string }>,
  curHost: string,
  excludeUrl?: string | null,
): { submitUrl: string | null; pricingUrl: string | null } {
  let submitUrl: string | null = null;
  let pricingUrl: string | null = null;
  for (const a of anchors) {
    try {
      const u = new URL(a.href);
      if (!/^https?:$/.test(u.protocol)) continue;
      if (u.hostname.replace(/^www\./, "") !== curHost) continue;
      if (excludeUrl && u.href === excludeUrl) continue;
      const text = (a.text || "").trim();
      if (!submitUrl && !isPricingUrl(u.href) && (SUBMIT_ONLY_HREF_RE.test(u.pathname) || SUBMIT_ONLY_TEXT_RE.test(text))) {
        submitUrl = u.href;
        continue;
      }
      if (!pricingUrl && (isPricingUrl(u.href) || PRICING_TEXT_RE.test(text))) {
        pricingUrl = u.href;
      }
    } catch { /* ignore */ }
  }
  return { submitUrl, pricingUrl };
}

export type MainSiteType = "directory" | "product_launch" | "blog_or_media" | "forum_or_qa" | "profile_or_tool" | "corporate_or_org" | "broken_or_blocked";
export type IndustryBucket = "ai" | "tech_dev" | "business_marketing" | "design_creative" | "finance_legal" | "health_edu" | "lifestyle_consumer" | "general";
export type LinkOpportunity = "blog_comment" | "guest_post_or_editorial" | "directory_submit" | "forum_or_qa" | "profile_or_ugc" | "no_entry_or_broken";
export type PricingTier = "free" | "freemium" | "paid_only" | "unknown" | "not_applicable";

export type SiteClassification = {
  mainSiteType: MainSiteType;
  industry: IndustryBucket;
  linkOpportunity: LinkOpportunity;
  pricing: PricingTier;
  authRequired: "none" | "google" | "email_or_account" | "unknown";
  reciprocalRequired: boolean;
  hasCaptcha: boolean;
  language: string;
  title?: string;
  submitUrl?: string;
  reviewedByHydrogen: boolean;
  costUsd: number;
  confidences: {
    siteType: number;
    industry: number;
    linkOpportunity: number;
    pricing: number;
  };
  reason: string;
};

type CleanPageExtract = {
  url: string;
  title: string;
  metaDesc: string;
  navLinks: Array<{ text: string; href: string }>;
  allAnchors?: Array<{ text: string; href: string }>;
  forms: Array<{ id: string; action: string; inputs: string[] }>;
  bodyText: string;
  cleanHtml: string;
};

export type CrawledSiteContext = {
  host: string;
  entryUrl: string;
  existingTitle?: string | null;
  finalUrl: string | null;
  httpStatus: number | null;
  error: string | null;
  entryClean: CleanPageExtract | null;
  rootClean: CleanPageExtract | null;
  submitUrl: string | null;
  submitClean: CleanPageExtract | null;
  pricingUrl?: string | null;
  pricingClean?: CleanPageExtract | null;
};

const EXTRACT_CLEAN_SCRIPT = `(() => {
  const KEEP_ATTRS = new Set(['id', 'class', 'name', 'type', 'placeholder', 'aria-label', 'role', 'data-hook', 'contenteditable', 'href', 'action', 'method', 'value', 'disabled']);
  const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'SVG', 'NOSCRIPT', 'LINK', 'PATH', 'IFRAME']);
  function serialize(node, depth = 0) {
    if (depth > 25) return '';
    if (node.nodeType === 3) {
      const txt = node.nodeValue.replace(/\\s+/g, ' ').trim();
      return txt ? txt + ' ' : '';
    }
    if (node.nodeType !== 1) return '';
    const tag = node.tagName;
    if (SKIP_TAGS.has(tag)) {
      if (tag === 'IFRAME') {
        const src = node.getAttribute('src') || '';
        if (/disqus|comment|recaptcha|turnstile|hcaptcha/i.test(src)) return '<iframe src="' + src.slice(0, 120) + '"></iframe>';
      }
      return '';
    }
    if (tag === 'IMG') {
      const alt = (node.getAttribute('alt') || '').trim().slice(0, 60);
      return alt ? '[img:' + alt + '] ' : '';
    }
    let inner = '';
    for (const child of node.childNodes) inner += serialize(child, depth + 1);
    inner = inner.trim();
    const attrs = [];
    for (const attr of node.attributes) {
      if (!KEEP_ATTRS.has(attr.name)) continue;
      let val = attr.value.replace(/\\s+/g, ' ').trim();
      if (!val) continue;
      if (attr.name === 'href' || attr.name === 'action') val = val.slice(0, 120);
      else if (attr.name === 'class') val = val.split(' ').slice(0, 5).join(' ').slice(0, 80);
      else val = val.slice(0, 80);
      attrs.push(attr.name + '="' + val.replace(/"/g, '&quot;') + '"');
    }
    const isInteractive = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON' || tag === 'FORM';
    if (!inner && !isInteractive) return '';
    if ((tag === 'DIV' || tag === 'SPAN') && attrs.length === 0) return inner + ' ';
    const tagLower = tag.toLowerCase();
    const open = attrs.length ? '<' + tagLower + ' ' + attrs.join(' ') + '>' : '<' + tagLower + '>';
    if (tag === 'INPUT') return open;
    return open + inner + '</' + tagLower + '>';
  }
  const title = (document.title || '').slice(0, 200);
  const metaDesc = (document.querySelector('meta[name="description"], meta[property="og:description"]')?.getAttribute('content') || '').slice(0, 350);
  const navLinks = Array.from(document.querySelectorAll('header a, nav a')).map(a => ({
    text: (a.innerText || '').trim().slice(0, 40),
    href: a.getAttribute('href') || ''
  })).filter(x => x.text).slice(0, 25);
  const allAnchors = Array.from(document.querySelectorAll('a[href]')).map(a => ({
    text: (a.innerText || '').trim().slice(0, 50),
    href: a.href
  })).slice(0, 120);
  const forms = Array.from(document.querySelectorAll('form')).map(f => ({
    id: f.id || '',
    action: (f.getAttribute('action') || '').slice(0, 80),
    inputs: Array.from(f.querySelectorAll('input, textarea, select')).map(i => i.getAttribute('name') || i.getAttribute('type') || i.tagName).slice(0, 12)
  })).slice(0, 8);
  const bodyText = (document.body?.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 3000);
  const cleanHtml = (document.body ? serialize(document.body) : '').replace(/\\s+/g, ' ').trim();
  return { url: location.href, title, metaDesc, navLinks, allAnchors, forms, bodyText, cleanHtml };
})()`;

const DECISION1_QUESTIONS = {
  is_dead_or_blocked: { type: "noul", instructions: "Is this page currently broken (404/503), blocked by Cloudflare/WAF/403/429, empty, or a parked domain for sale (like HugeDomains)?" },
  has_open_comment_box: { type: "noul", instructions: "Does the Entry Page HTML contain an open comment form, #respond, comment textarea, or Disqus embed for leaving a blog comment (exclude search bars and email newsletter signups)?" },
  has_directory_submit: { type: "noul", instructions: "Does the site offer a directory/listing submission form or 'Submit/Add Tool/Site/Brand' link to list an external website?" },
  has_guest_post_invite: { type: "noul", instructions: "Does the site explicitly invite external authors/brands to submit guest posts, sponsored content, articles, or news pitches (e.g. 'Write for us', 'Sponsored Content', 'Submit article', 'Contribute')?" },
  has_paid_upgrade_or_featured: { type: "noul", instructions: "Do the pricing snippets or submission page mention BOTH free submission/tier AND paid featured/sponsored/fast-track/VIP/dofollow upgrades or a Pricing link?" },
  is_paid_only_submit: { type: "noul", instructions: "If the site accepts submissions/guest-posts/sponsored-posts, does it REQUIRE payment with NO free option?" },
  is_pricing_explicitly_stated: { type: "noul", instructions: "Does the site explicitly state whether submission/listing/posting is free or paid (e.g. 'free', '$19', 'Pricing', 'VIP', 'Sponsored')? Answer NO if it only has a submit link/form with zero mention of price or free." },
  requires_login_to_submit: { type: "noul", instructions: "Does posting or submitting on this site require logging in / creating an account first?" },
  requires_reciprocal_link: { type: "noul", instructions: "Does the directory/submission page require placing a reciprocal backlink or badge on our site first?" },
  has_captcha: { type: "noul", instructions: "Does the HTML contain reCAPTCHA, Turnstile, hCaptcha, or another anti-bot captcha challenge?" },
  main_site_type: {
    type: "choice",
    instructions: "Classify the OVERALL WEBSITE type.",
    criteria: {
      directory: "Web directory, AI tools directory, bookmark/listing site showcasing external websites or tools.",
      product_launch: "Product launch, showcase, or upvoting community (like Product Hunt).",
      blog_or_media: "Dedicated blog (including corporate/brand blog subdomains like blog.*), news portal, magazine, or content media site.",
      forum_or_qa: "Forum, discussion board, BBS, Discourse/phpBB community, or Q&A site.",
      profile_or_tool: "SaaS app, online utility tool, or self-serve UGC profile/blog builder platform (not just a corporate brochure).",
      corporate_or_org: "Corporate homepage, agency, university, charity, government portal, association, local business, or e-commerce store.",
      broken_or_blocked: "403/404/429/503 error, Cloudflare/WAF block, parked domain for sale, or empty page.",
    },
  },
  industry: {
    type: "choice",
    instructions: "Classify the primary industry/topic of the OVERALL WEBSITE.",
    criteria: {
      ai: "Artificial Intelligence, LLMs, AI tools, machine learning, AI art.",
      tech_dev: "General tech, software, developer tools, programming, SaaS, Linux, open source, brand/tech utilities.",
      business_marketing: "Business, startups, marketing, SEO, advertising, management, B2B services.",
      design_creative: "Design, UI/UX, photography, music, literature, creative arts.",
      finance_legal: "Finance, crypto, legal, law, real estate, insurance.",
      health_edu: "Healthcare, medical, wellness, education, university, research, non-profit, animal rescue.",
      lifestyle_consumer: "Lifestyle, fashion, food, travel, parenting, gardening, sports, gaming, home/relocation.",
      general: "General portal, multi-topic directory, horizontal news/UGC platform, military/memorial charity, or suspended/blocked page with no clear industry.",
    },
  },
  link_opportunity: {
    type: "choice",
    instructions: "What is the ACTUAL backlink opportunity on this site?",
    criteria: {
      blog_comment: "Article/blog post that HAS an open comment box/form (#respond, comment textarea, etc.) for visitors to leave a comment.",
      guest_post_or_editorial: "Site explicitly invites guest posts, sponsored content, write-for-us, or article/startup pitches, with no open comment box.",
      directory_submit: "Directory, listing, or resource site with a submit/add-tool/add-site/add-brand entry or form.",
      forum_or_qa: "Forum or Q&A community where users can register and post threads/replies.",
      profile_or_ugc: "Profile page or self-serve UGC publishing/article-directory/community platform where users register and create public profiles or posts.",
      no_entry_or_broken: "Ordinary corporate/org/store/blog/media page with NO comment box and NO submission/guest-post/UGC invite, OR a broken/blocked/parked page.",
    },
  },
  pricing: {
    type: "choice",
    instructions: "What is the pricing ONLY for submitting a backlink/post/comment? Choose 'unknown' if a submission entry exists but NO free/paid wording is shown.",
    criteria: {
      free: "Explicitly states free submission/listing, OR is an open blog comment / standard free forum / free UGC registration.",
      freemium: "Offers a free submission tier alongside paid featured/fast-track/sponsored/VIP upgrades (or has both free mention and Pricing link).",
      paid_only: "Requires payment to submit a link, listing, or sponsored/guest post (no free option).",
      unknown: "Has a submission/contribution entry, but the available pages do NOT state whether it is free or paid.",
      not_applicable: "No backlink submission/comment/UGC entry exists on this site, or site is broken/blocked.",
    },
  },
};

export function getClassifierBudgetUsd(store?: LinkStore): number {
  if (store) {
    const saved = Number(store.getMeta(META_BUDGET_KEY));
    if (Number.isFinite(saved) && saved > 0) return saved;
  }
  const n = Number(process.env.SITE_CLASSIFIER_BUDGET_USD ?? DEFAULT_BUDGET_USD);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_BUDGET_USD;
}

export function setClassifierBudgetUsd(store: LinkStore, budgetUsd: number): number {
  if (!Number.isFinite(budgetUsd) || budgetUsd <= 0) throw new Error("预算上限必须大于 0");
  const rounded = Number(budgetUsd.toFixed(2));
  store.setMeta(META_BUDGET_KEY, String(rounded));
  return rounded;
}

export function getClassifierSpendUsd(store: LinkStore): number {
  const raw = store.getMeta(META_SPEND_KEY);
  const val = Number(raw ?? 0);
  return Number.isFinite(val) && val >= 0 ? val : 0;
}

function addClassifierSpendUsd(store: LinkStore, deltaUsd: number): number {
  if (!Number.isFinite(deltaUsd) || deltaUsd <= 0) return getClassifierSpendUsd(store);
  const next = Number((getClassifierSpendUsd(store) + deltaUsd).toFixed(8));
  store.setMeta(META_SPEND_KEY, String(next));
  return next;
}

export function isClassifierBudgetExhausted(store: LinkStore): boolean {
  return getClassifierSpendUsd(store) >= getClassifierBudgetUsd(store);
}

function extractSnippets(text: string, regex: RegExp, maxSnippets = 6): string {
  if (!text) return "";
  const matches: string[] = [];
  const re = new RegExp(regex.source, "gi");
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null && matches.length < maxSnippets) {
    const start = Math.max(0, m.index - 45);
    const end = Math.min(text.length, m.index + m[0].length + 65);
    matches.push("..." + text.slice(start, end).trim() + "...");
    re.lastIndex = m.index + m[0].length + 40;
  }
  return matches.join(" | ");
}

export function buildStructuredContext(c: CrawledSiteContext): string {
  const ed = c.entryClean;
  const rd = c.rootClean;
  const sd = c.submitClean;
  const pd = c.pricingClean;
  const stripTags = (html?: string | null) =>
    (html || "").replace(/<[^>]+>/g, " ").replace(/[\uD800-\uDFFF]/g, "").replace(/\s+/g, " ").trim();

  const entryText = stripTags(ed?.cleanHtml);
  const rootText = stripTags(rd?.cleanHtml);
  const formTags = (ed?.cleanHtml || "").match(/<form[\s\S]*?<\/form>|<textarea[^>]*>[\s\S]*?<\/textarea>|<iframe[^>]*>/gi) || [];
  const navText = (ed?.navLinks || []).map((x) => `${x.text}(${x.href})`).slice(0, 22).join(" | ");
  const rootNav = (rd?.navLinks || []).map((x) => `${x.text}(${x.href})`).slice(0, 20).join(" | ");

  const fullCombined = `${entryText} ${rootText} ${sd?.bodyText || ""} ${pd?.bodyText || ""}`;
  const priceSnippets = extractSnippets(fullCombined, /pricing|price|paid|sponsor|featured|fast[- ]?track|vip|free\s*(listing|submit|plan|tier|directory)|dofollow|\$\d+|€\d+|免费|付费|赞助|置顶/i, 6);
  const actionSnippets = extractSnippets(ed?.cleanHtml || "", /#respond|commentform|write[- ]for[- ]us|guest[- ]post|sponsored[- ]content|submit[- ]?(a|your)?[- ]?(tool|site|article|post|story)|contribute|投稿|留言|评论/i, 5);

  return [
    `Host: ${c.host}`,
    `Entry URL: ${c.finalUrl || c.entryUrl}`,
    c.existingTitle ? `Existing Site Summary: ${c.existingTitle}` : "",
    `HTTP Status: ${c.httpStatus ?? "null"}`,
    `Load Error: ${c.error || "none"}`,
    `Entry Title: ${ed?.title || ""}`,
    `Entry Meta: ${ed?.metaDesc || ""}`,
    navText ? `Entry Nav Links: ${navText}` : "",
    actionSnippets ? `Key Action/Comment HTML Snippets: ${actionSnippets.slice(0, 700)}` : "",
    priceSnippets ? `Key Pricing/Tier Snippets: ${priceSnippets.slice(0, 700)}` : "Key Pricing/Tier Snippets: NONE FOUND",
    formTags.length ? `Entry Forms/Textareas HTML: ${formTags.slice(0, 5).join(" | ").slice(0, 1400)}` : "Entry Forms/Textareas HTML: NONE",
    `Entry Text (Head): ${entryText.slice(0, 1800)}`,
    entryText.length > 1800 ? `Entry Text (Tail): ${entryText.slice(-1400)}` : "",
    rd ? `\n=== ROOT HOMEPAGE (${rd.url}) ===\nRoot Title: ${rd.title}\nRoot Meta: ${rd.metaDesc || ""}\nRoot Nav: ${rootNav}\nRoot Text: ${rootText.slice(0, 1400)}` : "",
    sd ? `\n=== SUBMIT PAGE (${c.submitUrl}) ===\nSubmit Title: ${sd.title}\nSubmit Forms: ${JSON.stringify(sd.forms || [])}\nSubmit Text: ${(sd.bodyText || "").slice(0, 1400)}` : "",
    pd ? `\n=== PRICING PAGE (${c.pricingUrl}) ===\nPricing Title: ${pd.title}\nPricing Text: ${(pd.bodyText || "").slice(0, 1000)}` : "",
  ].filter(Boolean).join("\n").replace(/[\uD800-\uDFFF]/g, "");
}

function bestOtherPricing(probs?: Record<string, number>): PricingTier {
  const candidates: PricingTier[] = ["free", "freemium", "paid_only", "unknown"];
  return candidates.sort((a, b) => (probs?.[b] ?? 0) - (probs?.[a] ?? 0))[0];
}

type DecisionApiResponse = {
  answers?: Record<string, { type?: string; choice?: string; noul?: number; confidence?: number; probabilities?: Record<string, number> }>;
  usage?: { total_input_tokens?: number };
};

export function reconcileDecision1(ans: NonNullable<DecisionApiResponse["answers"]>, ctx: CrawledSiteContext) {
  const dead = ans.is_dead_or_blocked?.noul ?? 0;
  const comment = ans.has_open_comment_box?.noul ?? 0;
  const dir = ans.has_directory_submit?.noul ?? 0;
  const gp = ans.has_guest_post_invite?.noul ?? 0;
  const freemiumSignal = ans.has_paid_upgrade_or_featured?.noul ?? 0;
  const paidOnly = ans.is_paid_only_submit?.noul ?? 0;
  const priceExplicit = ans.is_pricing_explicitly_stated?.noul ?? 0.5;
  const loginReq = ans.requires_login_to_submit?.noul ?? 0.5;
  const reciprocal = (ans.requires_reciprocal_link?.noul ?? 0) >= 0.78;
  const hasCaptcha = (ans.has_captcha?.noul ?? 0) >= 0.78;

  let siteType = (ans.main_site_type?.choice || "corporate_or_org") as MainSiteType;
  let opp = (ans.link_opportunity?.choice || "no_entry_or_broken") as LinkOpportunity;
  let pricing = (ans.pricing?.choice || "unknown") as PricingTier;
  const industry = (ans.industry?.choice || "general") as IndustryBucket;

  const combinedHtmlForSignals = `${ctx.entryClean?.title ?? ""} ${ctx.entryClean?.cleanHtml ?? ""} ${ctx.rootClean?.cleanHtml ?? ""}`;
  const isClearForum =
    ctx.httpStatus === 200 &&
    (FORUM_HOST_RE.test(ctx.host) || FORUM_HTML_SIGNAL_RE.test(combinedHtmlForSignals));
  const hasRealSubmitEvidence =
    ctx.httpStatus !== 404 &&
    (isRealSubmitUrl(ctx.submitUrl) || isRealSubmitUrl(ctx.finalUrl) || isRealSubmitUrl(ctx.entryUrl)) &&
    (
      (ctx.submitClean?.forms?.length ?? 0) > 0 ||
      (ctx.entryClean?.forms?.length ?? 0) > 0 ||
      dir >= 0.45 ||
      siteType === "directory" ||
      siteType === "product_launch"
    );

  if (dead >= 0.85) {
    siteType = "broken_or_blocked";
    opp = "no_entry_or_broken";
    pricing = "not_applicable";
  } else {
    if (comment >= 0.75 && opp === "no_entry_or_broken") opp = "blog_comment";
    if (
      (dir >= 0.80 || (dir >= 0.60 && (siteType === "directory" || siteType === "product_launch")) || hasRealSubmitEvidence) &&
      opp === "no_entry_or_broken"
    ) {
      opp = "directory_submit";
    }
    if (gp >= 0.78 && opp === "no_entry_or_broken") opp = "guest_post_or_editorial";
    if ((siteType === "forum_or_qa" || isClearForum) && opp === "no_entry_or_broken") {
      opp = "forum_or_qa";
      if (siteType === "corporate_or_org") siteType = "forum_or_qa";
    }

    if (opp === "no_entry_or_broken") {
      pricing = "not_applicable";
    } else {
      if (pricing === "not_applicable") {
        pricing = opp === "blog_comment" || opp === "forum_or_qa" ? "free" : bestOtherPricing(ans.pricing?.probabilities);
      }
      if (freemiumSignal >= 0.72 && (pricing === "free" || pricing === "unknown")) pricing = "freemium";
      else if (paidOnly >= 0.82 && pricing !== "freemium") pricing = "paid_only";
      else if (opp === "directory_submit" && pricing === "free" && priceExplicit < 0.45) pricing = "unknown";
    }
  }

  return {
    mainSiteType: siteType,
    industry,
    linkOpportunity: opp,
    pricing,
    authRequired: (loginReq >= 0.72 ? "email_or_account" : loginReq <= 0.30 ? "none" : "unknown") as SiteClassification["authRequired"],
    reciprocalRequired: reciprocal,
    hasCaptcha,
    language: "英语",
    title: ctx.entryClean?.title || ctx.rootClean?.title || undefined,
    submitUrl: isRealSubmitUrl(ctx.submitUrl) ? ctx.submitUrl! : undefined,
    confidences: {
      siteType: ans.main_site_type?.confidence ?? 0.5,
      industry: ans.industry?.confidence ?? 0.5,
      linkOpportunity: ans.link_opportunity?.confidence ?? 0.5,
      pricing: ans.pricing?.confidence ?? 0.5,
    },
  };
}

function findChromeExecutable(): string | undefined {
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    join(homedir(), "Library/Caches/ms-playwright/chromium-1248/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    process.env.PUBLISH_CHROME_EXECUTABLE,
    chromium.executablePath(),
  ].filter(Boolean) as string[];
  return candidates.find((p) => fs.existsSync(p));
}

class SharedClassifierBrowser {
  private browser: Browser | null = null;
  private launching: Promise<Browser> | null = null;
  private idleTimer: NodeJS.Timeout | null = null;

  async getBrowser(): Promise<Browser> {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    if (this.browser?.isConnected()) return this.browser;
    if (!this.launching) {
      this.launching = chromium.launch({
        executablePath: findChromeExecutable(),
        headless: true,
        args: ["--no-sandbox", "--disable-blink-features=AutomationControlled"],
      }).then((b) => {
        this.browser = b;
        this.launching = null;
        return b;
      }).catch((err) => {
        this.launching = null;
        throw err;
      });
    }
    return this.launching;
  }

  scheduleIdleClose() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      void this.close();
    }, 30_000);
    this.idleTimer.unref?.();
  }

  async close() {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null; }
    if (this.browser) {
      const b = this.browser;
      this.browser = null;
      await b.close().catch(() => undefined);
    }
  }
}

const sharedBrowser = new SharedClassifierBrowser();

export async function crawlCleanedSite(entryUrl: string): Promise<CrawledSiteContext> {
  const { host, url: normalizedUrl } = normalizeHost(entryUrl);
  const res: CrawledSiteContext = {
    host,
    entryUrl: normalizedUrl,
    finalUrl: null,
    httpStatus: null,
    error: null,
    entryClean: null,
    rootClean: null,
    submitUrl: null,
    submitClean: null,
  };

  const browser = await sharedBrowser.getBrowser();
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    ignoreHTTPSErrors: true,
  });
  let page: Page | null = null;
  try {
    page = await context.newPage();
    const resp = await page.goto(normalizedUrl, { waitUntil: "domcontentloaded", timeout: 14000 });
    res.httpStatus = resp ? resp.status() : null;
    res.finalUrl = page.url();
    await page.waitForTimeout(1500);
    await page.evaluate("window.scrollTo(0, document.body.scrollHeight)").catch(() => undefined);
    await page.waitForTimeout(1200);
    res.entryClean = (await page.evaluate(EXTRACT_CLEAN_SCRIPT)) as CleanPageExtract;

    const parsed = new URL(res.finalUrl);
    const curHost = parsed.hostname.replace(/^www\./, "");
    if (parsed.pathname && parsed.pathname !== "/" && parsed.pathname.length > 2) {
      try {
        await page.goto(`${parsed.protocol}//${parsed.host}/`, { waitUntil: "domcontentloaded", timeout: 10000 });
        await page.waitForTimeout(1000);
        res.rootClean = (await page.evaluate(EXTRACT_CLEAN_SCRIPT)) as CleanPageExtract;
      } catch { /* ignore root error */ }
    }

    const anchors = [...(res.entryClean?.allAnchors || []), ...(res.rootClean?.allAnchors || [])];
    const { submitUrl: pickedSubmit, pricingUrl: pickedPricing } = pickSecondaryCandidateUrl(anchors, curHost, res.finalUrl);
    if (pickedSubmit) {
      try {
        await page.goto(pickedSubmit, { waitUntil: "domcontentloaded", timeout: 10000 });
        await page.waitForTimeout(1000);
        const landed = page.url();
        if (isRealSubmitUrl(landed) || !isPricingUrl(landed)) {
          res.submitUrl = landed;
          res.submitClean = (await page.evaluate(EXTRACT_CLEAN_SCRIPT)) as CleanPageExtract;
        }
      } catch { /* ignore submit page error */ }
    }
    if (pickedPricing && pickedPricing !== res.submitUrl) {
      try {
        await page.goto(pickedPricing, { waitUntil: "domcontentloaded", timeout: 8000 });
        await page.waitForTimeout(800);
        res.pricingUrl = page.url();
        res.pricingClean = (await page.evaluate(EXTRACT_CLEAN_SCRIPT)) as CleanPageExtract;
      } catch { /* ignore pricing page error */ }
    }
  } catch (err) {
    res.error = err instanceof Error ? err.message.split("\n")[0].slice(0, 180) : String(err);
  } finally {
    if (res.entryClean) delete res.entryClean.allAnchors;
    if (res.rootClean) delete res.rootClean.allAnchors;
    if (res.submitClean) delete res.submitClean.allAnchors;
    if (res.pricingClean) delete res.pricingClean.allAnchors;
    await context.close().catch(() => undefined);
    sharedBrowser.scheduleIdleClose();
  }
  return res;
}

const HYDROGEN_REVIEW_PROMPT = `你是最高级别的 SEO 外链站点复核员。你会收到网站结构化源码摘要和初步决策结果，请仔细核查付费套路（如表面免费注册但发外链需付费）及真实留链入口，输出严格 JSON：
{
  "main_site_type": "directory | product_launch | blog_or_media | forum_or_qa | profile_or_tool | corporate_or_org | broken_or_blocked",
  "industry": "ai | tech_dev | business_marketing | design_creative | finance_legal | health_edu | lifestyle_consumer | general",
  "link_opportunity": "blog_comment | guest_post_or_editorial | directory_submit | forum_or_qa | profile_or_ugc | no_entry_or_broken",
  "pricing": "free | freemium | paid_only | unknown | not_applicable",
  "auth_required": "none | google | email_or_account | unknown",
  "reciprocal_required": true/false,
  "language": "中文语言名，如 英语/中文/法语",
  "reason": "不超过60字的中文依据"
}`;

export async function classifySiteWithFunnel(
  store: LinkStore,
  ctx: CrawledSiteContext,
  options: { fetchImpl?: typeof fetch; apiKey?: string } = {},
): Promise<SiteClassification> {
  const apiKey = options.apiKey ?? process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("未配置 GEMINI_API_KEY");
  if (isClassifierBudgetExhausted(store)) {
    throw new Error(`已达到识别费用上限 $${getClassifierBudgetUsd(store).toFixed(2)}，已暂停识别，请放开额度后再继续`);
  }

  const fetchFn = options.fetchImpl ?? proxyFetch;
  const structuredInput = buildStructuredContext(ctx);

  // Layer 1: Gemini Decision 1
  const decResp = await fetchFn("https://generativelanguage.googleapis.com/v1beta/decisions", {
    method: "POST",
    headers: { "x-goog-api-key": apiKey, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gemini-decision-1", input: structuredInput, questions: DECISION1_QUESTIONS }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!decResp.ok) {
    throw new Error(`Decision-1 API 失败 (${decResp.status}): ${(await decResp.text()).slice(0, 180)}`);
  }
  const decData = (await decResp.json()) as DecisionApiResponse;
  const decInputTokens = decData.usage?.total_input_tokens ?? 0;
  let totalCostUsd = (decInputTokens * DECISION1_INPUT_PRICE_PER_M) / 1_000_000;
  addClassifierSpendUsd(store, totalCostUsd);

  const base = reconcileDecision1(decData.answers ?? {}, ctx);
  let reviewedByHydrogen = false;
  let reason = "Decision-1 源码结构化识别";

  // Layer 2: Upgrade to Gemini 4 Hydrogen for low-confidence or ambiguous directory/product pricing cases
  const needsHydrogenReview =
    base.mainSiteType !== "broken_or_blocked" &&
    (
      base.confidences.linkOpportunity < 0.72 ||
      base.confidences.pricing < 0.70 ||
      (base.pricing === "unknown" && ["directory", "product_launch"].includes(base.mainSiteType))
    );

  if (needsHydrogenReview && !isClassifierBudgetExhausted(store)) {
    try {
      const hResp = await fetchFn(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-4-hydrogen:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: HYDROGEN_REVIEW_PROMPT }] },
            contents: [{ role: "user", parts: [{ text: `${structuredInput}\n\nDecision-1 初判: ${JSON.stringify(base)}` }] }],
            generationConfig: { temperature: 0.1, responseMimeType: "application/json" },
          }),
          signal: AbortSignal.timeout(45_000),
        },
      );
      if (hResp.ok) {
        const hData = (await hResp.json()) as {
          candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
          usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
        };
        const inTok = hData.usageMetadata?.promptTokenCount ?? 0;
        const outTok = hData.usageMetadata?.candidatesTokenCount ?? 0;
        const hCost = (inTok * HYDROGEN_INPUT_PRICE_PER_M + outTok * HYDROGEN_OUTPUT_PRICE_PER_M) / 1_000_000;
        totalCostUsd += hCost;
        addClassifierSpendUsd(store, hCost);

        const rawText = hData.candidates?.[0]?.content?.parts?.[0]?.text;
        if (rawText) {
          const parsed = JSON.parse(rawText) as Record<string, unknown>;
          if (parsed.main_site_type) base.mainSiteType = parsed.main_site_type as MainSiteType;
          if (parsed.industry) base.industry = parsed.industry as IndustryBucket;
          if (parsed.link_opportunity) base.linkOpportunity = parsed.link_opportunity as LinkOpportunity;
          if (parsed.pricing) base.pricing = parsed.pricing as PricingTier;
          if (parsed.auth_required) base.authRequired = parsed.auth_required as SiteClassification["authRequired"];
          if (typeof parsed.reciprocal_required === "boolean") base.reciprocalRequired = parsed.reciprocal_required;
          if (typeof parsed.language === "string" && parsed.language.trim()) base.language = parsed.language.trim();
          if (typeof parsed.reason === "string" && parsed.reason.trim()) reason = `Hydrogen 复核：${parsed.reason.trim()}`;
          reviewedByHydrogen = true;
        }
      }
    } catch {
      /* Hydrogen review is best-effort; keep Decision-1 result on transient error */
    }
  }

  return {
    ...base,
    reviewedByHydrogen,
    costUsd: totalCostUsd,
    reason,
  };
}

const INDUSTRY_TO_TAG: Record<IndustryBucket, string> = {
  ai: "AI",
  tech_dev: "开发者工具",
  business_marketing: "营销",
  design_creative: "设计",
  finance_legal: "金融",
  health_edu: "教育",
  lifestyle_consumer: "生活",
  general: "综合",
};

const SITE_TYPE_TO_TAG: Partial<Record<MainSiteType, string>> = {
  directory: "网站目录",
  product_launch: "产品发布站",
  blog_or_media: "企业博客",
  forum_or_qa: "论坛",
  profile_or_tool: "个人资料页",
};

const OPP_TO_LINK_TYPE: Record<LinkOpportunity, string> = {
  blog_comment: "博客评论外链",
  guest_post_or_editorial: "客座博客/投稿",
  directory_submit: "目录站收录",
  forum_or_qa: "论坛帖子外链",
  profile_or_ugc: "用户资料页",
  no_entry_or_broken: "无提交入口",
};

export function applyClassificationToSite(
  store: LinkStore,
  host: string,
  cls: SiteClassification,
  ctx?: CrawledSiteContext,
): Site | null {
  const site = store.getSite(host);
  if (!site) return null;

  if (!site.title && cls.title) {
    store.setSiteTitleIfMissing(site.sourceHost, cls.title);
  }

  const entryHtmlText = `${ctx?.entryClean?.title ?? ""} ${ctx?.entryClean?.bodyText ?? ""} ${ctx?.entryClean?.cleanHtml ?? ""}`;
  const isWafChallenge =
    ctx?.httpStatus === 403 ||
    ctx?.httpStatus === 429 ||
    /just a moment\.\.\.|verify you are human|attention required!\s*\|\s*cloudflare|cf-turnstile|ddos-guard/i.test(entryHtmlText);
  const isLoadFailed = Boolean(ctx?.error && !ctx?.entryClean && !ctx?.rootClean);
  const inconclusiveDueToGate = isWafChallenge || isLoadFailed;
  let nextStatus: SiteStatus = site.status;
  let blockCode: BlockCode | null | undefined;
  let blockReason: string | null | undefined;

  if (site.status === "unexplored") {
    if (cls.mainSiteType === "broken_or_blocked" && !inconclusiveDueToGate) {
      nextStatus = "blocked";
      blockCode = "site_broken";
      blockReason = `入站智能识别：站点不可用或停放待售 (${cls.reason})`;
    } else if (cls.pricing === "paid_only" && !inconclusiveDueToGate) {
      nextStatus = "unsupported";
      blockCode = "paid";
      blockReason = `入站智能识别：纯付费收录/卖稿，无免费入口 (${cls.reason})`;
    }
  }

  // WAF 拦截页或加载失败未看清页面时，严禁把站点覆盖为「无提交入口」，否则自动发链会被静默跳过
  const mappedLinkType =
    site.linkType === "长期发文阵地"
      ? "长期发文阵地"
      : inconclusiveDueToGate && cls.linkOpportunity === "no_entry_or_broken"
        ? (site.linkType === "无提交入口" ? undefined : site.linkType ?? undefined)
        : OPP_TO_LINK_TYPE[cls.linkOpportunity] ?? site.linkType;

  const cleanSubmitUrl = isRealSubmitUrl(cls.submitUrl) ? cls.submitUrl : undefined;
  const attrs: SiteAttributes = {
    paid: inconclusiveDueToGate ? undefined : cls.pricing === "paid_only" ? true : cls.pricing === "free" || cls.pricing === "freemium" ? false : undefined,
    auth: cls.authRequired === "unknown" ? undefined : cls.authRequired === "email_or_account" ? "email_password" : cls.authRequired,
    reciprocal: inconclusiveDueToGate ? undefined : cls.reciprocalRequired,
    captcha: cls.hasCaptcha ? "manual" : undefined,
    language: cls.language,
    linkPlacement: inconclusiveDueToGate && cls.linkOpportunity === "no_entry_or_broken" ? undefined : cls.linkOpportunity,
    submitUrl: cleanSubmitUrl,
  };

  store.applySiteReport(site.sourceHost, {
    linkType: mappedLinkType,
    status: nextStatus,
    blockCode,
    blockReason,
    attributes: attrs,
  });

  // Update entryUrl ONLY when a real same-host submit/post page was discovered (never overwrite with /pricing)
  if (
    cleanSubmitUrl &&
    ["directory_submit", "guest_post_or_editorial", "profile_or_ugc"].includes(cls.linkOpportunity) &&
    site.status === "unexplored"
  ) {
    try {
      if (normalizeHost(cleanSubmitUrl).host === site.sourceHost) {
        store.updateSite(site.sourceHost, { entryUrl: cleanSubmitUrl });
      }
    } catch { /* ignore */ }
  }

  // Write tags via TagStore (never overwrite manual tags)
  const addTag = (dimension: "site_type" | "topic" | "language", name: string, confidence: number) => {
    try {
      const tag = store.tags.addSiteTag(site.sourceHost, { dimension, name });
      cloudSync.pushSiteTag(site.sourceHost, tag.dimension, tag.name, tag.source, confidence);
    } catch { /* ignore */ }
  };

  const topicName = INDUSTRY_TO_TAG[cls.industry];
  if (topicName) addTag("topic", topicName, cls.confidences.industry);

  const siteTypeName =
    cls.mainSiteType === "directory" && cls.industry === "ai"
      ? "AI 工具目录"
      : isWafChallenge
        ? "WAF拦截"
        : SITE_TYPE_TO_TAG[cls.mainSiteType];
  if (siteTypeName) addTag("site_type", siteTypeName, cls.confidences.siteType);

  if (cls.language) addTag("language", cls.language, 0.9);

  store.contributions.finish(site.sourceHost);
  return store.getSite(site.sourceHost);
}

export async function classifyAndSaveSite(
  store: LinkStore,
  host: string,
  options: { crawlFn?: (url: string) => Promise<CrawledSiteContext>; fetchImpl?: typeof fetch; apiKey?: string } = {},
): Promise<{ site: Site | null; classification: SiteClassification | null; skippedReason?: string }> {
  const site = store.getSite(host);
  if (!site) return { site: null, classification: null, skippedReason: "站点不存在" };
  if (isClassifierBudgetExhausted(store)) {
    return { site, classification: null, skippedReason: `已达 $${getClassifierBudgetUsd(store).toFixed(2)} 预算上限，等待放开额度` };
  }
  const ctx = await (options.crawlFn ?? crawlCleanedSite)(site.entryUrl);
  if (!ctx.existingTitle && site.title) ctx.existingTitle = site.title;
  const cls = await classifySiteWithFunnel(store, ctx, { fetchImpl: options.fetchImpl, apiKey: options.apiKey });
  const updated = applyClassificationToSite(store, site.sourceHost, cls, ctx);
  return { site: updated, classification: cls };
}

/**
 * 入站外链智能识别与监听队列：
 * - 任何新入站的外链默认自动进入本队列（受控并发 3）；
 * - 采用「清洗源码 + Decision 1 主跑 + 低置信度升级 Gemini 4 Hydrogen 复核」；
 * - 严格受 $10 硬预算熔断保护，达到上限立即自动停止。
 */
export class SiteIntelligenceQueue {
  private readonly pending: string[] = [];
  private readonly pendingSet = new Set<string>();
  private readonly active = new Set<string>();
  private store: LinkStore | null = null;
  private processed = 0;
  private hydrogenReviewed = 0;
  private failed = 0;
  private lastError: string | null = null;
  private stoppedByBudget = false;
  private readonly concurrency: number;

  constructor(concurrency = Number(process.env.SITE_CLASSIFIER_CONCURRENCY ?? 3)) {
    this.concurrency = Math.max(1, Math.min(6, concurrency));
  }

  enqueue(store: LinkStore, hosts: string[], options: { force?: boolean; persistResume?: boolean } = {}): number {
    if (process.env.SITE_CLASSIFIER_DISABLED === "true") return 0;
    if (!process.env.GEMINI_API_KEY) return 0;
    this.store = store;
    if (options.persistResume) store.setMeta(META_RESUME_KEY, "1");
    if (isClassifierBudgetExhausted(store)) {
      this.stoppedByBudget = true;
      store.setMeta(META_RESUME_KEY, "0");
      this.lastError = `智能识别已达 $${getClassifierBudgetUsd(store).toFixed(2)} 预算上限，已停止，请放开额度后再继续`;
      return 0;
    }
    let added = 0;
    for (const raw of hosts) {
      let host = raw.trim().toLowerCase();
      try { host = normalizeHost(raw).host; } catch { /* use raw */ }
      if (!host || this.pendingSet.has(host) || this.active.has(host)) continue;
      const site = store.getSite(host);
      if (!site) continue;
      if (!options.force && (site.status !== "unexplored" || Boolean(site.attributes?.linkPlacement))) continue;
      this.pending.push(host);
      this.pendingSet.add(host);
      added++;
    }
    this.pump();
    return added;
  }

  stop() {
    for (const host of this.pending) this.store?.contributions.finish(host, "本机已停止识别");
    this.pending.length = 0;
    this.pendingSet.clear();
    this.store?.setMeta(META_RESUME_KEY, "0");
    return this.status();
  }

  resumeIfPending(store: LinkStore) {
    this.store = store;
    if (store.getMeta(META_RESUME_KEY) !== "1") return 0;
    if (isClassifierBudgetExhausted(store)) return 0;
    const hosts = store.listSiteHosts({ statuses: ["unexplored"] }, 10000);
    return this.enqueue(store, hosts, { persistResume: true });
  }

  resetBudgetPause(store: LinkStore) {
    this.store = store;
    if (!isClassifierBudgetExhausted(store)) {
      this.stoppedByBudget = false;
      const deferred = store.contributions.pending("classify");
      if (deferred.length) this.enqueue(store, deferred);
      this.lastError = null;
      this.pump();
    }
    return this.status();
  }

  status() {
    const spentUsd = this.store ? getClassifierSpendUsd(this.store) : 0;
    const budgetUsd = getClassifierBudgetUsd(this.store ?? undefined);
    const budgetExhausted = spentUsd >= budgetUsd || this.stoppedByBudget;
    return {
      configured: Boolean(process.env.GEMINI_API_KEY),
      running: this.active.size > 0 || this.pending.length > 0,
      active: this.active.size,
      queued: this.pending.length,
      processed: this.processed,
      hydrogenReviewed: this.hydrogenReviewed,
      failed: this.failed,
      spentUsd,
      budgetUsd,
      budgetExhausted,
      lastError: this.lastError,
    };
  }

  private pump() {
    const store = this.store;
    if (!store) return;
    if (isClassifierBudgetExhausted(store)) {
      this.stoppedByBudget = true;
      this.lastError = `智能识别已达 $${getClassifierBudgetUsd(store).toFixed(2)} 预算上限，已停止，请放开额度后再继续`;
      this.pending.length = 0;
      this.pendingSet.clear();
      return;
    }
    while (this.active.size < this.concurrency && this.pending.length > 0) {
      if (isClassifierBudgetExhausted(store)) {
        this.stoppedByBudget = true;
        this.lastError = `智能识别已达 $${getClassifierBudgetUsd(store).toFixed(2)} 预算上限，已停止，请放开额度后再继续`;
        this.pending.length = 0;
        this.pendingSet.clear();
        break;
      }
      const host = this.pending.shift()!;
      this.pendingSet.delete(host);
      this.active.add(host);
      void classifyAndSaveSite(store, host)
        .then(({ classification }) => {
          if (!classification) return;
          this.processed++;
          if (classification.reviewedByHydrogen) this.hydrogenReviewed++;
        })
        .catch((err) => {
          store.contributions.finish(host, "本地识别失败，等待重新处理");
          this.failed++;
          this.lastError = err instanceof Error ? err.message.split("\n")[0].slice(0, 180) : String(err);
        })
        .finally(() => {
          this.active.delete(host);
          this.pump();
        });
    }
  }
}

export const siteIntelligenceQueue = new SiteIntelligenceQueue();
