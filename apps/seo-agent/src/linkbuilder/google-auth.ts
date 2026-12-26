import type { Page } from "playwright-core";
import type { BrowserSession } from "./browser.js";
import type { BlockCode } from "./types.js";

/** The dedicated browser holds no Google session. It affects every job that needs Google, so the runner pauses as a whole. */
export class GoogleSignedOutError extends Error {
  constructor(message: string) { super(message); }
}

export type GoogleAuthResult =
  | { status: "ok"; detail: string }
  | { status: "needs_human" | "blocked" | "failed"; reason: string; blockCode?: BlockCode; /** the dedicated browser has no Google session at all */ signedOut?: boolean };

const isGoogle = (url: string) => { try { return new URL(url).hostname === "accounts.google.com"; } catch { return false; } };
// Basic sign-in only needs name, email, profile picture and language. Anything else is refused.
const SENSITIVE_SCOPE = /\b(gmail|google drive|your drive|contacts|calendar|youtube|google photos|send email|delete|see, edit, create)\b|查看、修改|管理您的|云端硬盘|通讯录|日历/i;
// 目标网站自身在 Google Cloud 配置损坏（如 redirect_uri_mismatch / invalid_client / 此应用的请求无效），与本地浏览器 Google 登录态无关，应关闭弹窗并允许回退邮箱注册。
export const OAUTH_APP_ERROR_TEXT =
  /\b(redirect_uri_mismatch|invalid_client|unauthorized_client|unsupported_response_type|invalid_scope|deleted_client|org_internal|disallowed_useragent)\b|access\s+blocked:\s*(?:this\s+app['’]?s\s+request\s+is\s+invalid|.*has\s+not\s+completed\s+the\s+google\s+verification)|app\s+is\s+currently\s+being\s+tested|doesn['’]t\s+comply\s+with\s+google['’]s\s+oauth\s*2\.0\s+policy|此应用的请求无效|应用发送的请求无效|不符合\s*Google\s*的\s*OAuth|未完成\s*Google\s*验证|错误\s*400[:：]\s*[a-z_]+|error\s*400[:：]\s*[a-z_]+|error\s*401[:：]\s*(?:deleted_client|invalid_client)/i;
const BLOCKING_TEXT = /couldn['’]t sign you in|this browser or app may not be secure|verify it['’]s you|2-step verification|use your passkey|confirm your identity|无法登录|此浏览器或应用可能不安全|验证您的身份|两步验证|通行密钥/i;
const CONTINUE = /^(continue|allow|confirm|i understand|next|继续|允许|确认|我了解|下一步)$/i;
// Google asks for an e-mail address first when the browser holds no session. Pressing "Next" there achieves nothing.
const SIGNED_OUT_URL = /\/signin\/(v\d+\/)?identifier|\/v3\/signin\/identifier/;
const SIGNED_OUT_TEXT = /email or phone|forgot email|邮箱或电话|电子邮件地址或电话|忘记了电子邮件地址/i;
// Passkey (/challenge/pk)、设备确认 (/challenge/dp)、短信/TOTP 等二次验证页面无法由程序自动点击通过，必须立即识别并停止循环。
const CHALLENGE_URL = /\/signin\/(v\d+\/)?challenge\//i;

async function visible(page: Page, selector: string) {
  return page.locator(selector).first().isVisible({ timeout: 300 }).catch(() => false);
}

/** Drives Google's account chooser and consent pages in a popup, a full redirect or a One Tap iframe. */
async function googleStep(page: Page, email: string): Promise<GoogleAuthResult | "acted" | "waiting"> {
  await page.waitForLoadState("domcontentloaded", { timeout: 8000 }).catch(() => undefined);
  const text = await page.evaluate(() => document.body?.innerText ?? "").catch(() => "");
  if (CHALLENGE_URL.test(page.url())) {
    return { status: "needs_human", reason: "Google 要求额外身份验证（Passkey / 两步验证）。请点击“登录 Google”在专用浏览器中完成一次。" };
  }
  if (OAUTH_APP_ERROR_TEXT.test(text)) {
    const matched = text.match(OAUTH_APP_ERROR_TEXT)?.[0] ?? "OAuth 400";
    return {
      status: "failed",
      reason: `目标网站自身的 Google 登录配置损坏（${matched}），无法通过 Google 登录；请直接改用页面上的邮箱密码注册/登录（fill_password）`,
    };
  }
  if (BLOCKING_TEXT.test(text)) return { status: "needs_human", reason: `Google 要求额外验证：${text.match(BLOCKING_TEXT)?.[0]}。请点击“登录 Google”在专用浏览器中完成一次。` };
  if (await visible(page, "input[type=password]")) return { status: "needs_human", reason: "Google 要求重新输入密码。请点击“登录 Google”在专用浏览器中登录一次。" };
  if (SIGNED_OUT_URL.test(page.url()) || SIGNED_OUT_TEXT.test(text) || await visible(page, "input#identifierId, input[name=identifier], input[name=Email]")) {
    return { status: "needs_human", signedOut: true, reason: `专用浏览器没有登录 Google（页面在要求输入邮箱）。请点击顶部“登录 Google”，用 ${email || "自己的账号"} 登录一次后再重试。` };
  }
  const account = page.locator(`[data-identifier="${email}" i], [data-email="${email}" i]`).first();
  if (email && await account.isVisible({ timeout: 500 }).catch(() => false)) { await account.click(); return "acted"; }
  if (await visible(page, "input[type=email]")) return { status: "needs_human", reason: `专用浏览器尚未登录 ${email}。请点击“登录 Google”完成一次登录。` };
  if (/choose an account|选择账号|选择帐号/i.test(text)) {
    const byText = page.getByText(email, { exact: false }).first();
    if (email && await byText.isVisible({ timeout: 500 }).catch(() => false)) { await byText.click(); return "acted"; }
    // 专用浏览器里如果只登录了唯一一个 Google 账号（即使与默认环境变量邮箱不同），直接选用它，避免白白卡死。
    const signedAccounts = page.locator("[data-identifier]:visible, [data-email]:visible");
    if ((await signedAccounts.count().catch(() => 0)) === 1) {
      await signedAccounts.first().click();
      return "acted";
    }
    return { status: "needs_human", reason: email ? `Google 账号列表中没有 ${email}` : "请在本机选择 Google 账号或设置 PUBLISH_ACCOUNT_EMAIL" };
  }
  if (SENSITIVE_SCOPE.test(text) && /(wants|would like) (access|to access)|想要访问|请求访问/i.test(text)) {
    const cancel = page.getByRole("button", { name: /^(cancel|deny|取消|拒绝)$/i }).first();
    await cancel.click({ timeout: 2000 }).catch(() => undefined);
    return { status: "blocked", blockCode: "oauth_scope_rejected", reason: "网站的 Google 授权要求访问邮件/云盘等额外权限，已拒绝" };
  }
  const button = page.getByRole("button", { name: CONTINUE }).first();
  if (await button.isVisible({ timeout: 500 }).catch(() => false)) { await button.click(); return "acted"; }
  return "waiting";
}

export async function googleSignIn(session: BrowserSession, email: string, clickRef?: string): Promise<GoogleAuthResult> {
  const homeId = session.activeId;
  const before = new Set(session.pages.keys());
  /** 失败或被拒绝时关闭本次新开的 Google 弹窗并切回主站，避免模型留在 Google 登录页继续盲点浪费步数。 */
  const leavePopup = async (result: GoogleAuthResult): Promise<GoogleAuthResult> => {
    if (result.status !== "ok" && !(result.status === "needs_human" && result.signedOut)) {
      for (const [id, p] of [...session.pages.entries()]) {
        if (!before.has(id) && !p.isClosed() && isGoogle(p.url())) await p.close().catch(() => undefined);
      }
      if (session.pages.has(homeId)) await session.switchTo(homeId).catch(() => undefined);
    }
    return result;
  };
  if (clickRef) await session.click(clickRef);
  const deadline = Date.now() + 60_000;
  let sawGoogle = false;
  let actions = 0;
  let idle = 0;
  while (Date.now() < deadline) {
    const googlePage = [...session.pages.values()].reverse().find((page) => !page.isClosed() && isGoogle(page.url()));
    if (googlePage) {
      sawGoogle = true;
      const step = await googleStep(googlePage, email);
      if (step === "acted") {
        if (++actions > 8) return leavePopup({ status: "failed", reason: "Google 授权步骤循环，未能完成" });
        idle = 0;
        await googlePage.waitForTimeout(2000).catch(() => undefined);
        continue;
      }
      if (step !== "waiting") return leavePopup(step);
      if (++idle > 10) return leavePopup({ status: "failed", reason: `Google 页面停留在未识别状态：${googlePage.url().slice(0, 120)}` });
      await googlePage.waitForTimeout(1000).catch(() => undefined);
      continue;
    }
    // One Tap renders an iframe inside the site page instead of a popup.
    const oneTap = session.page.frames().find((frame) => /accounts\.google\.com\/gsi\/iframe/.test(frame.url()));
    if (oneTap && actions < 3) {
      const pick = oneTap.locator(`[data-email="${email}" i], #continue-as, [role=button]:has-text("Continue as")`).first();
      if (await pick.isVisible({ timeout: 800 }).catch(() => false)) { await pick.click(); sawGoogle = true; actions++; await session.page.waitForTimeout(2500); continue; }
    }
    if (sawGoogle) break;
    const opened = [...session.pages.keys()].some((id) => !before.has(id));
    if (!opened && Date.now() > deadline - 50_000) return leavePopup({ status: "failed", reason: "点击后没有出现 Google 登录窗口，可能点错了按钮" });
    await session.page.waitForTimeout(800);
  }
  if (!sawGoogle) return leavePopup({ status: "failed", reason: "等待 Google 登录窗口超时" });
  if (session.pages.has(homeId)) await session.switchTo(homeId);
  await session.settle(2500);
  return { status: "ok", detail: `已通过 Google 账号 ${email} 授权，执行了 ${actions} 个步骤` };
}
