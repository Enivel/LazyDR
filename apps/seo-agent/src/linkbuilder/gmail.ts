import type { BrowserContext, Page } from "playwright-core";
import { GoogleSignedOutError } from "./google-auth.js";

export type MailMessage = { subject: string; from: string; text: string; links: string[]; codes: string[] };

function unwrap(href: string) {
  try {
    const url = new URL(href);
    if (url.hostname.endsWith("google.com") && url.pathname === "/url") return url.searchParams.get("q") ?? href;
    return href;
  } catch { return href; }
}

const CODE_KEYWORD_PREFIX_RE =
  /(?:验证码|校验码|动态码|确认码|verification\s+code|security\s+code|confirmation\s+code|one[- ]time(?:\s+password|\s+code)?|otp|pin(?:\s+code)?|passcode|login\s+code|sign[- ]in\s+code)[\s:：is为是\[\(#]*([0-9]{2,4}[-\s][0-9]{2,4}|[0-9]{4,8}|(?=[A-Z0-9]{5,8}(?:[^A-Z0-9]|$))(?=[A-Z0-9]*\d)[A-Z0-9]{5,8})/gi;

const CODE_KEYWORD_SUFFIX_RE =
  /\b([0-9]{2,4}[-\s][0-9]{2,4}|[0-9]{4,8})\s+(?:is\s+(?:your\s+)?|为您的|是您的)?(?:verification\s+code|security\s+code|confirmation\s+code|one[- ]time(?:\s+password|\s+code)?|otp|pin(?:\s+code)?|passcode|login\s+code|sign[- ]in\s+code|验证码|校验码|动态码|确认码)/gi;

const YEAR_LIKE_RE = /^(?:19\d{2}|20[0-3]\d)$/;

/** 从邮件标题与正文中提取验证码（优先关键词邻近匹配，再兜底纯数字并过滤明显年份）。 */
export function extractVerificationCodes(subject: string, text: string): string[] {
  const combined = [subject, text].filter(Boolean).join("\n");
  if (!combined) return [];

  const codes: string[] = [];
  const push = (raw: string) => {
    const normalized = /^[0-9\-\s]+$/.test(raw) ? raw.replace(/[-\s]+/g, "") : raw.trim();
    if (normalized.length < 4 || normalized.length > 8) return;
    if (!codes.includes(normalized)) codes.push(normalized);
  };

  for (const re of [CODE_KEYWORD_PREFIX_RE, CODE_KEYWORD_SUFFIX_RE]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(combined)) !== null) {
      if (m[1]) push(m[1]);
    }
  }

  for (const raw of combined.match(/\b\d{4,8}\b/g) ?? []) {
    if (YEAR_LIKE_RE.test(raw)) continue;
    push(raw);
  }

  return codes.slice(0, 5);
}

async function readOpenMessage(page: Page): Promise<MailMessage | null> {
  const body = page.locator("div.a3s").last();
  if (!(await body.isVisible({ timeout: 8000 }).catch(() => false))) return null;
  const subject = (await page.locator("h2.hP").first().innerText().catch(() => "")).trim();
  const from = (await page.locator("span.gD").first().getAttribute("email").catch(() => null)) ?? "";
  const text = (await body.innerText().catch(() => "")).replace(/\n{3,}/g, "\n\n").slice(0, 3000);
  const links = [...new Set((await body.locator("a[href]").evaluateAll((anchors) => anchors.map((a) => (a as HTMLAnchorElement).href)).catch(() => [] as string[]))
    .map(unwrap).filter((href) => /^https?:/.test(href) && !/unsubscribe|google\.com\/(?!url)|mail\.google/i.test(href)))].slice(0, 15);
  const codes = extractVerificationCodes(subject, text);
  return { subject, from, text, links, codes };
}

/**
 * Reads recent mail in the profile's signed-in Gmail. Polls because confirmation mail often arrives after a delay.
 * Only the newest few matching messages are opened; nothing is deleted or sent.
 */
export async function searchGmail(context: BrowserContext, query: string, options: { attempts?: number; maxMessages?: number } = {}): Promise<MailMessage[]> {
  const page = await context.newPage();
  try {
    const normalizedQuery = query.trim();
    const isGenericQuery = !normalizedQuery || /^(verify|verification|code|confirm|otp|验证码|激活|确认)$/i.test(normalizedQuery);
    const totalAttempts = options.attempts ?? 5;
    for (let attempt = 0; attempt < totalAttempts; attempt++) {
      // 必须包含 in:anywhere，否则 Gmail 默认忽略 Spam/垃圾箱；第 3 次起自动放宽至近 1 小时通用验证邮件（兜底第三方发信域）。
      const search = attempt >= 2 && !isGenericQuery
        ? "in:anywhere (verify OR verification OR code OR confirm OR otp OR 验证码 OR 激活 OR 确认) newer_than:1h"
        : `in:anywhere ${normalizedQuery} newer_than:2d`.trim();
      await page.goto(`https://mail.google.com/mail/u/0/#search/${encodeURIComponent(search)}`, { waitUntil: "domcontentloaded", timeout: 45_000 });
      if (/accounts\.google\.com/.test(page.url())) throw new GoogleSignedOutError("专用浏览器的 Gmail 未登录，请先点击“登录 Google”");
      await page.waitForTimeout(3500);
      const rows = page.locator("div[role=main] tr.zA");
      const count = Math.min(await rows.count().catch(() => 0), options.maxMessages ?? 3);
      if (count) {
        const messages: MailMessage[] = [];
        for (let index = 0; index < count; index++) {
          await page.locator("div[role=main] tr.zA").nth(index).click();
          const message = await readOpenMessage(page);
          if (message) messages.push(message);
          await page.goBack().catch(() => undefined);
          await page.waitForTimeout(1500);
        }
        if (messages.length) return messages;
      }
      if (attempt < totalAttempts - 1) await page.waitForTimeout(6000);
    }
    return [];
  } finally {
    await page.close().catch(() => undefined);
  }
}
