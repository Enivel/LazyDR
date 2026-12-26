import { execFileSync, spawn } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import initSqlJs from "sql.js";
import { resolve } from "node:path";
import { chromium, type Browser, type BrowserContext, type Frame, type Page, type Request } from "playwright-core";
import { appRoot } from "../config/env.js";
import {
  EgoBrowserManager,
  type BrowserStatus,
  type EgoSpaceCloseResult,
  type EgoSpacesCleanupResult,
  type EgoSpacesView,
  type IBrowserManager,
  type IBrowserSession,
  type SessionCreateOptions,
} from "./ego-browser.js";
import { isNoiseIframeUrl } from "./ego-iframe-parser.mjs";
import { submissionContextScript, type SubmissionContext } from "./ego-session-guards.mjs";
import { searchGmail } from "./gmail.js";
import { googleSignIn } from "./google-auth.js";
import { planTrajectory } from "./human-pointer.js";
import {
  detectPayloadFormat,
  extractRequestFieldKeys,
  isNoiseNetworkUrl,
  sanitizeEndpointUrl,
  sanitizeResponsePreview,
  sortAndCapCapturedRequests,
  type CapturedSubmitRequest,
} from "./network-capture.mjs";
import { captureLinkScreenshot } from "./verify.js";

export type {
  BrowserStatus,
  EgoSpaceCloseResult,
  EgoSpacesCleanupResult,
  EgoSpacesView,
  IBrowserManager,
  IBrowserSession,
  SessionCreateOptions,
};

export const PROFILE_DIR = resolve(appRoot, process.env.PUBLISH_BROWSER_PROFILE ?? "data/publish-browser-profile");

export function chromeExecutable() {
  const configured = process.env.PUBLISH_CHROME_EXECUTABLE ?? process.env.BROWSER_HARNESS_CHROME_EXECUTABLE;
  if (configured) return configured;
  const mac = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  if (existsSync(mac)) return mac;
  throw new Error("找不到 Google Chrome，请设置 PUBLISH_CHROME_EXECUTABLE");
}

// FedCM is native browser UI that page automation cannot click; disabling it makes Google Identity fall back to popups/iframes.
// The manual Google login window and the automated browser share one profile, so they MUST use the same cookie
// encryption key. Playwright runs Chrome with a fake keychain by default; a plain Chrome uses the real macOS keychain.
// Cookies written by one are unreadable to the other and Chrome silently drops them, which logged Google out every time.
// Forcing the fake keychain on both sides keeps the login (and avoids Keychain prompts for this throwaway profile).
export const KEYCHAIN_ARGS = ["--use-mock-keychain", "--password-store=basic"];
const CHROME_ARGS = [...KEYCHAIN_ARGS, "--disable-features=FedCm,FedCmIdpSigninStatusEnabled", "--disable-blink-features=AutomationControlled", "--no-first-run", "--no-default-browser-check"];

/** Arguments of the plain Chrome used for the one-time manual login; same profile, same keychain mode as automation. */
export function manualChromeArgs(profileDir: string, url: string, extra: string[] = []) {
  return [`--user-data-dir=${profileDir}`, ...CHROME_ARGS.filter((arg) => !arg.includes("AutomationControlled")), ...extra, url];
}

export type ElementInfo = {
  ref: string; tag: string; role?: string; type?: string; name: string; value?: string; placeholder?: string;
  /** 稳定 DOM 控件标识（优先 name 属性，其次 id），仅供回放配方定位，不发给大模型 */
  fieldKey?: string;
  href?: string; checked?: boolean; required?: boolean; disabled?: boolean; inViewport?: boolean;
  /** 是否位于模态弹窗 / 登录注册弹层内（用于在快照裁剪时优先保留弹窗控件） */
  inModal?: boolean;
  maxLength?: number;
};
export type PageRiskHint = {
  noindex?: boolean;
  robotsMeta?: string;
  spamSignals?: string[];
  spamExternalLinks?: number;
};
export type Snapshot = {
  pageId: number; url: string; title: string; pages: Array<{ id: number; url: number | string; title: string } extends never ? never : { id: number; url: string; title: string }>;
  text: string; elements: ElementInfo[]; dialogs: string[];
  /** 页面上检测到的人机验证控件提示（含跨站 iframe），避免纯文本快照遗漏验证码。 */
  captchas?: string[];
  /** 页面原生校验未通过或显式错误提示摘要（辅助排查静默拦截与异常归档） */
  validationHints?: string[];
  /** 发帖前页面安全风险信号（如 meta noindex 或垃圾外链农场特征），零额外成本检测 */
  pageRisk?: PageRiskHint;
  /** 页面当前滚动位置与总高度（Ego 驱动实时提供，用于判断是否已探底） */
  scroll?: { y: number; height: number; viewport: number };
};

/** 零成本 DOM 页面风控探测：检测 robots noindex（仅限非提交/登录/编辑中间页）与典型灰产/垃圾外链农场特征（写成字符串避免 tsx __name 注入） */
const DETECT_PAGE_RISK_JS = String.raw`() => {
  const metas = Array.from(document.querySelectorAll('meta[name="robots" i], meta[name="googlebot" i]'))
    .map((m) => (m.getAttribute("content") || "").trim())
    .filter(Boolean);
  const robotsMeta = metas.join("; ");
  const rawNoindex = /\bnoindex\b/i.test(robotsMeta);
  const pathStr = (location.pathname || "").toLowerCase();
  const searchStr = (location.search || "").toLowerCase();
  const hostLower = (location.hostname || "").toLowerCase();
  const isIntermediatePage =
    /\/(?:submit(?:[-_]?tool|[-_]?site|[-_]?app|[-_]?product|[-_]?link|[-_]?form|[-_]?project|[-_]?resource|[-_]?listing|app)?|new[-_]?collection|new[-_]?post|new[-_]?topic|add[-_]?(?:tool|site|app|product|listing|community|resource|project|link)|create[-_]?(?:account|collection|post|topic|listing|project)|login|signin|sign-in|sign_in|signup|sign-up|sign_up|register|auth|oauth|sso|forgot[-_]?password|reset[-_]?password|account|settings|preferences|dashboard|workspace|onboarding|checkout|cart|payment|plans|pricing|firma[-_]?eintragen|eintragen|beitrag[-_]?erstellen|contribute|compose|new|create|add|edit)(?:\/|$)/i.test(pathStr) ||
    /[?&](?:action|veaction)=edit\b/i.test(searchStr) ||
    /[?&]mode=(?:login|register|signup)\b/i.test(searchStr) ||
    /^(?:admin|auth|login|signin|accounts|submit)\./i.test(hostLower);
  const noindex = rawNoindex && !isIntermediatePage;
  const curHost = hostLower.replace(/^www\./, "");
  const spamRe = /\b(casino|gambling|slot\s*gacor|poker|sportsbook|betting|escort|viagra|cialis|levitra|payday\s*loan|porn|xxx|sex\s*cam|adult\s*dating|buy\s*backlinks|link\s*farm)\b|博彩|赌博|六合彩|色情|约炮|代孕|办证|发票代开|刷单兼职/i;
  const spamHosts = new Set();
  const sampleHits = new Set();
  for (const a of Array.from(document.querySelectorAll("a[href]")).slice(0, 600)) {
    const href = a.getAttribute("href") || "";
    if (!/^https?:/i.test(href)) continue;
    let h = "";
    try { h = new URL(href).hostname.toLowerCase().replace(/^www\./, ""); } catch { continue; }
    if (!h || h === curHost || h.endsWith("." + curHost)) continue;
    const label = ((a.innerText || "") + " " + href).slice(0, 180);
    const m = spamRe.exec(label);
    if (m) {
      spamHosts.add(h);
      if (sampleHits.size < 4) sampleHits.add(m[0].toLowerCase());
    }
  }
  const spamSignals = [];
  if (noindex) spamSignals.push("meta_noindex");
  if (spamHosts.size >= 3) spamSignals.push("spam_external_links:" + spamHosts.size + "(" + Array.from(sampleHits).join(",") + ")");
  if (!noindex && spamSignals.length === 0) return null;
  return {
    ...(noindex ? { noindex: true, robotsMeta: robotsMeta.slice(0, 120) } : {}),
    ...(spamSignals.length ? { spamSignals } : {}),
    ...(spamHosts.size >= 3 ? { spamExternalLinks: spamHosts.size } : {}),
  };
}`;

/**
 * Collects interactive elements of one frame (including open Shadow DOM) and tags them with data-lb-ref so actions can find them again.
 * 分三轮采集：1) 按钮/输入框/下拉弹层选项（永不被复选框淹没）；2) 单选/复选框（限额保留已选与视口内项）；3) 普通链接。
 * Kept as a plain JS string: dev transpilers inject helpers into nested functions that do not exist in the page.
 */
const COLLECT = String.raw`(prefix) => {
  const customOptionSelector = ".select-kit-row,.select-kit-collection > li,[role=menuitemradio],[role=menuitemcheckbox],.chosen-results li.active-result,.select2-results__option,.ui-menu-item,.autocomplete-suggestion,.ant-select-item-option,.el-select-dropdown__item,.MuiAutocomplete-option,.MuiMenuItem-root,[data-radix-collection-item],[cmdk-item],*:not(summary)[role=listbox] > *,[role=menu] > *";
  const coreSelector = "button,input:not([type=hidden]):not([type=checkbox]):not([type=radio]),textarea,select,[contenteditable=''],[contenteditable='true'],[role=option],[role=menuitem]," + customOptionSelector + ",[role=textbox],[role=combobox],[role=button],summary";
  const choiceSelector = "input[type=checkbox],input[type=radio],[role=checkbox],[role=radio],[role=switch],[role=tab]";
  const secondarySelector = "a[href],[role=link],[onclick],[tabindex='0']";
  const out = [];
  let n = 0;
  let choiceCount = 0;
  const text = (value) => (value || "").replace(/\s+/g, " ").trim();
  const isVisible = (node) => {
    if (!node) return false;
    const r = node.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const s = getComputedStyle(node);
    return s.display !== "none" && s.visibility !== "hidden" && Number(s.opacity) !== 0;
  };
  const associatedLabel = (el) => {
    if (el.labels && el.labels.length > 0) return el.labels[0];
    const id = el.getAttribute("id");
    if (id) {
      const l = el.getRootNode()?.querySelector?.('label[for="' + CSS.escape(id) + '"]') || document.querySelector('label[for="' + CSS.escape(id) + '"]');
      if (l) return l;
    }
    return el.closest("label");
  };
  const isChoiceVisible = (el) => {
    const s = getComputedStyle(el);
    if (s.display === "none" || s.visibility === "hidden") return false;
    const lbl = associatedLabel(el);
    if (lbl && isVisible(lbl)) return true;
    const r = el.getBoundingClientRect();
    if (r.width >= 2 && r.height >= 2) {
      const p = el.parentElement;
      return !p || isVisible(p);
    }
    return false;
  };
  const seen = new Set();
  const roots = [];
  // 先收集主文档与所有 open Shadow DOM 根节点
  const gatherRoots = (root) => {
    if (!root) return;
    roots.push(root);
    for (const host of Array.from(root.querySelectorAll("*"))) {
      if (host.shadowRoot) gatherRoots(host.shadowRoot);
    }
  };
  gatherRoots(document);
  const collectPass = (selector, maxPassCount) => {
    for (const root of roots) {
      if (n >= 400) return;
      for (const el of Array.from(root.querySelectorAll(selector))) {
        if (n >= 400) return;
        if (maxPassCount && choiceCount >= maxPassCount && !(el.checked || el.getAttribute("aria-checked") === "true")) continue;
        if (seen.has(el)) continue;
        seen.add(el);
        const editableRoot = el.closest("[contenteditable='true']");
        if (editableRoot && editableRoot !== el) continue;
        const rect = el.getBoundingClientRect();
        const fileInput = el instanceof HTMLInputElement && el.type === "file";
        const role = el.getAttribute("role");
        const choiceInput = (el instanceof HTMLInputElement && (el.type === "radio" || el.type === "checkbox")) || role === "checkbox" || role === "radio" || role === "switch";
        if (!fileInput && !(choiceInput ? isChoiceVisible(el) : isVisible(el))) continue;
        if (maxPassCount) choiceCount++;
        const ref = prefix + (++n);
        el.setAttribute("data-lb-ref", ref);
        const labels = el.labels ? Array.from(el.labels).map((l) => text(l.innerText)).join(" ") : "";
        const img = el.querySelector("img");
        const isEditableControl =
          el instanceof HTMLTextAreaElement ||
          el instanceof HTMLSelectElement ||
          el.isContentEditable ||
          (el instanceof HTMLInputElement && !["submit", "button", "reset"].includes(el.type));
        let name = text(el.getAttribute("aria-label")) || labels || text(el.getAttribute("placeholder"))
          || (isEditableControl ? "" : text(el.innerText).slice(0, 100))
          || text(el.getAttribute("title")) || text(el.getAttribute("alt")) || text(img && img.alt)
          || text(el.getAttribute("name")) || text(el.id) || (el instanceof HTMLInputElement && ["submit", "button"].includes(el.type) ? text(el.value) : "");
        if (fileInput) {
          if (!name || /^(file|input|choose file|no file chosen)$/i.test(name)) {
            let p = el.parentElement;
            for (let d = 0; d < 3 && p && p !== document.body; d++, p = p.parentElement) {
              const hint = text(p.innerText || p.getAttribute("aria-label") || "");
              if (hint && hint.length <= 120) { name = hint; break; }
            }
          }
          const accept = el.getAttribute("accept");
          if (accept && !name.includes(accept)) name = ((name || "file") + " [" + accept.slice(0, 32) + "]").slice(0, 120);
        }
        const info = { ref, tag: el.tagName.toLowerCase(), name: name.slice(0, 120) };
        const rawFieldKey = text(el.getAttribute("name")) || text(el.id);
        if (rawFieldKey) info.fieldKey = rawFieldKey.slice(0, 80);
        if (role === "menuitemradio" || role === "menuitemcheckbox") info.role = "option";
        else if (role) info.role = role;
        else if (el.matches && el.matches(customOptionSelector)) info.role = "option";
        if (el instanceof HTMLInputElement) {
          info.type = el.type;
          if (!["password", "file"].includes(el.type) && el.value) info.value = el.value.slice(0, 120);
          if (el.type === "file" && el.files && el.files.length > 0) info.value = Array.from(el.files).map((f) => f.name).join(", ").slice(0, 120);
          if (["checkbox", "radio"].includes(el.type)) info.checked = el.checked;
          if (el.maxLength > 0 && el.maxLength <= 128) info.maxLength = el.maxLength;
        } else if (choiceInput && el.getAttribute("aria-checked") !== null) {
          info.checked = el.getAttribute("aria-checked") === "true";
        }
        if (el instanceof HTMLTextAreaElement) {
          if (el.value) info.value = el.value.slice(0, 200);
          if (el.maxLength > 0 && el.maxLength <= 5000) info.maxLength = el.maxLength;
        }
        if (el instanceof HTMLSelectElement) {
          const allOpts = Array.from(el.options).map((o) => text(o.text) || text(o.value)).filter(Boolean);
          const shown = allOpts.slice(0, 45).join(" / ");
          const suffix = allOpts.length > 45 ? " …(共" + allOpts.length + "项)" : "";
          const raw = el.value + " | options: " + shown + suffix;
          info.value = raw.length > 700 ? raw.slice(0, 680) + "…(共" + allOpts.length + "项)" : raw;
        }
        if (el.isContentEditable) { info.type = "richtext"; const v = text(el.innerText); if (v) info.value = v.slice(0, 200); }
        const placeholder = el.getAttribute("placeholder"); if (placeholder && placeholder !== name) info.placeholder = placeholder.slice(0, 80);
        if (el instanceof HTMLAnchorElement) info.href = el.href.slice(0, 200);
        if (el.required || el.getAttribute("aria-required") === "true") info.required = true;
        if (el.disabled || el.getAttribute("aria-disabled") === "true") info.disabled = true;
        const lblRect = choiceInput && (rect.width < 2 || rect.height < 2) ? associatedLabel(el)?.getBoundingClientRect() : null;
        const visRect = lblRect || rect;
        info.inViewport = visRect.bottom > 0 && visRect.top < innerHeight;
        if (el.closest && el.closest("[role='dialog'], [aria-modal='true'], dialog[open], #POPUPS_ROOT, [data-hook*='login' i], [data-hook*='signup' i], [data-testid*='signUp' i], [data-testid*='login' i]")) {
          info.inModal = true;
        }
        out.push(info);
      }
    }
  };
  collectPass(coreSelector, 0);
  collectPass(choiceSelector, 110);
  collectPass(secondarySelector, 0);
  return out;
}`;

/** 检测页面中存在的第三方人机验证特征（跨站 iframe 即使无法抓到内部按钮也能被模型感知）。 */
const DETECT_CAPTCHAS = String.raw`() => {
  const found = new Set();
  const hasSolvedToken = (sel) => {
    const el = document.querySelector(sel);
    return Boolean(el && String(el.value || "").trim().length > 10);
  };
  for (const frame of Array.from(document.querySelectorAll("iframe"))) {
    const src = (frame.getAttribute("src") || "").toLowerCase();
    const title = (frame.getAttribute("title") || "").toLowerCase();
    const isV2Anchor = src.includes("recaptcha/api2/anchor") || src.includes("recaptcha/enterprise/anchor");
    if ((isV2Anchor || title.includes("recaptcha")) && !hasSolvedToken("[name='g-recaptcha-response']")) found.add("reCAPTCHA");
    if ((src.includes("hcaptcha") || title.includes("hcaptcha")) && !hasSolvedToken("[name='h-captcha-response']")) found.add("hCaptcha");
    if ((src.includes("challenges.cloudflare.com") || src.includes("turnstile")) && !hasSolvedToken("input[name='cf-turnstile-response']")) found.add("Cloudflare Turnstile");
  }
  // 有 .g-recaptcha / data-sitekey 才是 v2 可点框；只有徽标或 api.js?render= 的是 v3 隐形校验，点不到
  if (!hasSolvedToken("[name='g-recaptcha-response']") && document.querySelector(".g-recaptcha,[data-sitekey][class*='recaptcha']")) found.add("reCAPTCHA");
  if (!hasSolvedToken("[name='g-recaptcha-response']") && (document.querySelector(".grecaptcha-badge") || document.querySelector("script[src*='recaptcha/api.js'][src*='render=']"))) {
    found.add("reCAPTCHA v3");
  }
  if (!hasSolvedToken("[name='h-captcha-response']") && document.querySelector(".h-captcha,[name='h-captcha-response']")) found.add("hCaptcha");
  if (!hasSolvedToken("input[name='cf-turnstile-response']") && document.querySelector(".cf-turnstile,#challenge-running,#challenge-form,[data-ts]:not([data-ts-failed]),input[name='cf-turnstile-response'],script[src*='challenges.cloudflare.com/turnstile']")) found.add("Cloudflare Turnstile");
  return Array.from(found);
}`;

/**
 * 探测懒加载评论区（Wix Comments / Disqus / Utterances / Giscus / Facebook 等）的挂载状态：
 * - hasHint: 页面存在懒加载评论或 Wix/Disqus 特征
 * - loading: 页面正显示 Loading 占位或评论容器尚未撑开
 * - ready:   评论输入/触发按钮或第三方评论 iframe 已可见就绪
 */
const PROBE_LAZY_COMMENTS = String.raw`() => {
  const isVisible = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const s = getComputedStyle(el);
    return r.width > 10 && r.height > 10 && s.display !== "none" && s.visibility !== "hidden" && Number(s.opacity) !== 0;
  };
  const bodyText = document.body?.innerText || "";
  const isWix = Boolean(document.querySelector('meta[name="generator"][content*="Wix" i], #SITE_CONTAINER, [data-hook="post-page-root"]'));
  const disqusEl = document.querySelector('#disqus_thread, iframe[src*="disqus.com"], script[src*="disqus.com"]');
  const commentContainer = document.querySelector('[data-hook*="comment" i], #comments, #respond, .comments-area, [id*="disqus" i], iframe[src*="utteranc"], iframe[src*="giscus"], iframe[src*="facebook.com/plugins/comments"]');
  const hasHint = Boolean(isWix || disqusEl || commentContainer);

  const readyControl = Array.from(document.querySelectorAll(
    '[data-hook*="comment-box" i], [data-hook*="comment-input" i], textarea[name*="comment" i], textarea[id*="comment" i], #respond textarea, #commentform textarea, [contenteditable="true"]'
  )).some(isVisible);
  const readyButton = Array.from(document.querySelectorAll("button, a, [role=button]")).some((el) =>
    isVisible(el) && /write a comment|leave a comment|add a comment|post comment|写评论|发表评论/i.test((el.innerText || el.getAttribute("aria-label") || "").trim())
  );
  const readyIframe = Array.from(document.querySelectorAll('iframe[src*="disqus.com/embed"], iframe[src*="utteranc.es"], iframe[src*="giscus.app"], iframe[src*="facebook.com/plugins/comments"]')).some((f) => {
    const r = f.getBoundingClientRect();
    return r.width > 100 && r.height > 80;
  });
  const ready = readyControl || readyButton || readyIframe;

  const loadingText = /\bloading(\s+comments)?\s*(\.\.\.|…)/i.test(bodyText) || /评论加载中|正在加载评论/.test(bodyText);
  const disqusPending = Boolean(document.querySelector("#disqus_thread") && !readyIframe);
  const loading = !ready && (loadingText || disqusPending);
  return { hasHint, loading, ready };
}`;

const TEXT = () => {
  const body = document.body?.innerText?.replace(/\n{3,}/g, "\n\n").trim() ?? "";
  return body.length > 7000 ? `${body.slice(0, 4500)}\n…（中间省略 ${body.length - 7000} 字）…\n${body.slice(-2500)}` : body;
};

export class BrowserManager {
  private context: BrowserContext | null = null;
  private launching: Promise<BrowserContext> | null = null;
  private verifier: Browser | null = null;
  private manualLogin = false;
  /** What the last Google sign-in attempt learned about the dedicated profile. */
  private googleSession: "unknown" | "ok" | "signed_out" = "unknown";

  /** True when a Chrome we did not launch (e.g. the manual login window, possibly from before a restart) holds the profile. */
  private profileHeldElsewhere() {
    return this.foreignProfilePid() != null;
  }

  /** PID of a Chrome we did not launch that holds the dedicated profile; macOS keeps it running after its windows close. */
  private foreignProfilePid(): number | null {
    if (this.context || this.launching) return null;
    try {
      const pid = Number(readlinkSync(resolve(PROFILE_DIR, "SingletonLock")).split("-").at(-1));
      if (!pid) return null;
      process.kill(pid, 0);
      return pid;
    } catch { return null; }
  }

  /** Quits the manual-login Chrome so automation can take the profile. Only a process started with this profile is touched. */
  async finishManualLogin() {
    const pid = this.foreignProfilePid();
    if (pid) {
      const command = execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8" });
      if (!command.includes(`--user-data-dir=${PROFILE_DIR}`)) throw new Error("占用专用配置目录的不是专用浏览器进程，请手动关闭");
      process.kill(pid, "SIGTERM");
      for (let i = 0; i < 40 && this.foreignProfilePid(); i++) await new Promise((r) => setTimeout(r, 250));
      if (this.foreignProfilePid()) throw new Error("专用浏览器没有在 10 秒内退出，请手动退出该 Chrome（⌘Q）");
    }
    this.manualLogin = false;
    // Verify instead of assuming: the person may have closed the window without finishing the sign-in.
    const loggedIn = await this.hasGoogleSession();
    this.googleSession = loggedIn ? "unknown" : "signed_out";
    return { ...this.status(), loggedIn };
  }

  async getContext(): Promise<BrowserContext> {
    if (this.manualLogin || this.profileHeldElsewhere()) throw new Error("专用浏览器的登录窗口还开着，请关闭该 Chrome 窗口后继续");
    if (this.context) return this.context;
    this.launching ??= (async () => {
      mkdirSync(PROFILE_DIR, { recursive: true });
      const context = await chromium.launchPersistentContext(PROFILE_DIR, {
        executablePath: chromeExecutable(),
        headless: process.env.PUBLISH_HEADLESS === "true",
        viewport: { width: 1366, height: 900 },
        args: CHROME_ARGS,
        ignoreDefaultArgs: ["--enable-automation"],
        locale: "en-US",
      });
      context.on("close", () => { this.context = null; });
      for (const page of context.pages().slice(1)) await page.close().catch(() => undefined);
      this.context = context;
      return context;
    })().finally(() => { this.launching = null; });
    return this.launching;
  }

  async newSession(allowedDomains: string[], _options?: SessionCreateOptions) {
    const context = await this.getContext();
    return new BrowserSession(context, await context.newPage(), allowedDomains);
  }

  /**
   * Google refuses sign-in inside automation-controlled browsers, so the one-time login uses a plain Chrome
   * process on the same profile. Automation resumes with the saved cookies after the window is closed.
   */
  async openManualLogin(url = "https://accounts.google.com/") {
    if (this.manualLogin) return;
    if (this.context) { await this.context.close().catch(() => undefined); this.context = null; }
    this.manualLogin = true;
    const child = spawn(chromeExecutable(), manualChromeArgs(PROFILE_DIR, url), { stdio: "ignore" });
    child.on("exit", () => { this.manualLogin = false; });
    child.on("error", () => { this.manualLogin = false; });
  }

  setGoogleSession(state: "ok" | "signed_out" | "unknown") { this.googleSession = state; }

  /**
   * Proves the session works by opening a page that needs a login: a signed-in browser stays on myaccount.google.com,
   * a signed-out one is sent to the sign-in page. Visiting also lets Google rotate the session's refresh cookie, which
   * keeps a long-lived profile logged in, so this doubles as the keep-alive.
   */
  async checkGoogleSession(context?: BrowserContext): Promise<"ok" | "signed_out"> {
    const target = context ?? (await this.getContext());
    const page = await target.newPage();
    try {
      await page.goto("https://myaccount.google.com/", { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.waitForTimeout(1500);
      const signedIn = new URL(page.url()).hostname === "myaccount.google.com";
      if (!context) this.googleSession = signedIn ? "ok" : "signed_out";
      return signedIn ? "ok" : "signed_out";
    } finally {
      await page.close().catch(() => undefined);
    }
  }

  /**
   * Whether the profile holds a Google sign-in. Cookie names and expiry are stored in clear (only values are encrypted),
   * so this reads a copy of the cookie file and never starts or disturbs a browser. Call it after Chrome has exited:
   * it writes cookies to disk with a delay.
   */
  async hasGoogleSession(profileDir = PROFILE_DIR): Promise<boolean> {
    const source = resolve(profileDir, "Default/Cookies");
    if (!existsSync(source)) return false;
    const copy = mkdtempSync(resolve(tmpdir(), "lb-cookies-"));
    try {
      copyFileSync(source, resolve(copy, "Cookies"));
      const require = createRequire(import.meta.url);
      const SQL = await initSqlJs({ locateFile: () => require.resolve("sql.js/dist/sql-wasm.wasm") });
      const db = new SQL.Database(readFileSync(resolve(copy, "Cookies")));
      try {
        const chromeNow = (Math.floor(Date.now() / 1000) + 11644473600) * 1_000_000; // Chrome counts microseconds since 1601
        const rows = db.exec(`SELECT COUNT(*) FROM cookies WHERE host_key LIKE '%google.com' AND name IN ('SID','__Secure-1PSID','__Secure-3PSID','SAPISID','__Secure-1PAPISID')
          AND (has_expires = 0 OR expires_utc > ${chromeNow})`);
        return Number(rows[0]?.values[0]?.[0] ?? 0) > 0;
      } finally { db.close(); }
    } catch { return false; } finally { rmSync(copy, { recursive: true, force: true }); }
  }

  status(): BrowserStatus { return { driver: "playwright", launched: Boolean(this.context), manualLogin: this.manualLogin || this.profileHeldElsewhere(), googleSession: this.googleSession, profileDir: PROFILE_DIR }; }

  /** A cookie-less headless browser for checking that a link is publicly visible. */
  async publicPage(): Promise<{ page: Page; close: () => Promise<void> }> {
    this.verifier ??= await chromium.launch({ executablePath: chromeExecutable(), headless: true });
    const context = await this.verifier.newContext({ viewport: { width: 1366, height: 900 } });
    return { page: await context.newPage(), close: () => context.close() };
  }

  async close() {
    await this.context?.close().catch(() => undefined);
    await this.verifier?.close().catch(() => undefined);
    this.context = null; this.verifier = null;
  }
}

/** One job's tabs: the main page plus every popup it opens. */
export class BrowserSession implements IBrowserSession {
  readonly pages = new Map<number, Page>();
  private nextId = 1;
  activeId: number;
  readonly dialogs: string[] = [];
  readonly extraAllowedUrls = new Set<string>();
  private pointerAt: { x: number; y: number } | null = null;
  private networkCaptureActive = false;
  private submissionFrame?: Frame;
  private capturedRequests = new Map<Request, { item: CapturedSubmitRequest; bodyPromise?: Promise<void> }>();

  constructor(readonly context: BrowserContext, main: Page, private readonly allowedDomains: string[]) {
    this.activeId = this.track(main);
  }

  private track(page: Page) {
    const id = this.nextId++;
    this.pages.set(id, page);
    page.setDefaultTimeout(15_000);
    page.on("popup", (popup) => { const popupId = this.track(popup); this.activeId = popupId; });
    page.on("dialog", (dialog) => { this.dialogs.push(`${dialog.type()}: ${dialog.message()}`.slice(0, 300)); void dialog.accept().catch(() => undefined); });
    page.on("request", (req) => {
      if (!this.networkCaptureActive) return;
      const method = req.method().toUpperCase();
      const resourceType = req.resourceType();
      if (/^(?:ping|beacon|cspviolationreport|preflight)$/i.test(resourceType)) return;
      const isInteresting = /^(POST|PUT|PATCH)$/.test(method) || resourceType === "xhr" || resourceType === "fetch";
      const rawUrl = req.url();
      if (!isInteresting || isNoiseNetworkUrl(rawUrl)) return;
      const headers = req.headers();
      const contentType = headers["content-type"] ?? "";
      const postData = req.postData() ?? "";
      const extracted = extractRequestFieldKeys(postData, contentType);
      this.capturedRequests.set(req, {
        item: {
          method,
          url: sanitizeEndpointUrl(rawUrl),
          resourceType: resourceType.toUpperCase(),
          payloadFormat: /^(POST|PUT|PATCH)$/.test(method) ? detectPayloadFormat(contentType, postData) : "unknown",
          fieldKeys: extracted.fieldKeys,
          hasCsrfOrNonce: extracted.hasCsrfOrNonce,
          hasCaptchaField: extracted.hasCaptchaField,
          status: null,
          mimeType: "",
          state: "pending",
          errorText: "",
          responsePreview: "",
        },
      });
    });
    page.on("response", (res) => {
      const entry = this.capturedRequests.get(res.request());
      if (!entry) return;
      const status = res.status();
      const mimeType = res.headers()["content-type"] ?? "";
      entry.item.status = status;
      entry.item.mimeType = mimeType;
      entry.item.state = status >= 400 ? "error" : "ok";
      const mt = mimeType.toLowerCase();
      const canReadBody =
        mt.includes("json") ||
        mt.includes("text/plain") ||
        mt.includes("xml") ||
        (mt.includes("html") && (entry.item.resourceType === "XHR" || entry.item.resourceType === "FETCH" || /^(POST|PUT|PATCH)$/.test(entry.item.method)));
      if (canReadBody) {
        entry.bodyPromise = res
          .text()
          .then((body) => {
            entry.item.responsePreview = sanitizeResponsePreview(body, mimeType);
          })
          .catch(() => undefined);
      }
    });
    page.on("requestfailed", (req) => {
      const entry = this.capturedRequests.get(req);
      if (!entry) return;
      entry.item.state = "error";
      entry.item.errorText = (req.failure()?.errorText || "请求失败").slice(0, 80);
    });
    page.on("close", () => { this.pages.delete(id); if (this.activeId === id) this.activeId = [...this.pages.keys()].at(-1) ?? 0; });
    return id;
  }

  /** 强制将页面上的 TinyMCE / CKEditor / SCEditor(MyBB) 及同源富文本 iframe 内容同步回隐藏 textarea（字符串形式避免 tsx 注入 __name）。 */
  private async syncRichEditors() {
    await this.page.evaluate(`(() => {
      const writeTa = (ta, nextVal) => {
        if (!ta || !("value" in ta)) return;
        const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set;
        if (setter) setter.call(ta, nextVal);
        else ta.value = nextVal;
        ta.setCustomValidity?.("");
        ta.dispatchEvent(new Event("input", { bubbles: true }));
        ta.dispatchEvent(new Event("change", { bubbles: true }));
      };
      const isHiddenTextarea = (ta) => {
        if (!ta) return false;
        const st = getComputedStyle(ta);
        return st.display === "none" || st.visibility === "hidden" || ta.offsetParent === null || ta.getBoundingClientRect().height < 4;
      };
      const bodyNeedsSync = (ta, fBody) => {
        if (!ta || !fBody) return false;
        const bodyText = (fBody.innerText || "").trim();
        if (!bodyText) return false;
        const curVal = String(ta.value || "").trim();
        if (!curVal) return true;
        const firstHref = fBody.querySelector("a[href]")?.getAttribute("href")?.trim();
        if (firstHref && !curVal.includes(firstHref)) return true;
        return false;
      };
      const htmlToBbcode = (root) => {
        const walk = (node) => {
          if (!node) return "";
          if (node.nodeType === 3) return node.nodeValue || "";
          if (node.nodeType !== 1) return "";
          const tag = (node.tagName || "").toLowerCase();
          if (tag === "br") return "\\n";
          if (tag === "script" || tag === "style") return "";
          const inner = Array.from(node.childNodes).map(walk).join("");
          if (tag === "a") {
            const href = (node.getAttribute("href") || "").trim();
            const label = inner.trim() || href;
            return href ? "[url=" + href + "]" + label + "[/url]" : inner;
          }
          if (tag === "p" || tag === "div" || tag === "li") return inner ? inner + "\\n" : "";
          return inner;
        };
        return walk(root).replace(/\\n{3,}/g, "\\n\\n").trim();
      };
      try {
        window.tinymce?.triggerSave?.();
        if (Array.isArray(window.tinymce?.editors)) {
          for (const ed of window.tinymce.editors) {
            try {
              const fBody = ed?.getBody?.();
              ed?.setDirty?.(true);
              ed?.save?.();
              const target = ed?.getElement?.() || (ed?.id ? document.getElementById(ed.id) : null);
              if (target && bodyNeedsSync(target, fBody)) writeTa(target, fBody.innerHTML);
            } catch {}
          }
        }
        for (const wrap of Array.from(document.querySelectorAll(".tox-tinymce,.mce-tinymce,.wp-editor-wrap"))) {
          const parent = wrap.parentElement;
          const ta = parent?.querySelector("textarea");
          const frame = wrap.querySelector("iframe") || parent?.querySelector("iframe");
          let fBody = null;
          try { fBody = frame?.contentDocument?.body ?? null; } catch {}
          if (ta && fBody && bodyNeedsSync(ta, fBody)) writeTa(ta, fBody.innerHTML);
        }
      } catch {}
      try {
        if (window.CKEDITOR?.instances) {
          for (const inst of Object.values(window.CKEDITOR.instances)) inst?.updateElement?.();
        }
      } catch {}
      try {
        for (const ta of Array.from(document.querySelectorAll("textarea"))) {
          try { window.sceditor?.instance?.(ta)?.updateOriginal?.(); } catch {}
          try { window.jQuery?.(ta)?.sceditor?.("instance")?.updateOriginal?.(); } catch {}
        }
        for (const wrap of Array.from(document.querySelectorAll(".sceditor-container"))) {
          const parent = wrap.parentElement;
          const ta = wrap.querySelector("textarea") || (wrap.previousElementSibling?.matches?.("textarea") && wrap.previousElementSibling) || parent?.querySelector("textarea");
          const frame = wrap.querySelector("iframe");
          let fBody = null;
          try { fBody = frame?.contentDocument?.body ?? null; } catch {}
          if (ta && fBody && bodyNeedsSync(ta, fBody)) {
            const bb = htmlToBbcode(fBody);
            if (bb) writeTa(ta, bb);
          }
        }
      } catch {}
      try {
        for (const form of Array.from(document.querySelectorAll("form"))) {
          const hiddenTas = Array.from(form.querySelectorAll("textarea")).filter(isHiddenTextarea);
          if (!hiddenTas.length) continue;
          for (const frame of Array.from(form.querySelectorAll("iframe"))) {
            let fDoc = null;
            let fBody = null;
            try { fDoc = frame.contentDocument; fBody = fDoc?.body ?? null; } catch {}
            if (!fDoc || !fBody) continue;
            const isEditable = fBody.isContentEditable || String(fDoc.designMode || "").toLowerCase() === "on";
            if (!isEditable || !(fBody.innerText || "").trim()) continue;
            const ta = hiddenTas.find((item) => bodyNeedsSync(item, fBody));
            if (ta) {
              const isBbcodeEditor = Boolean(frame.closest(".sceditor-container") || /mybb/i.test(document.body?.className || ""));
              writeTa(ta, isBbcodeEditor ? htmlToBbcode(fBody) : fBody.innerHTML);
            }
          }
        }
      } catch {}
    })()`).catch(() => undefined);
  }

  async submissionContext(action: { ref?: string; key?: string } = {}): Promise<SubmissionContext> {
    const match = /^f(\d+)e\d+$/.exec(action.ref ?? "");
    const frame = match ? this.frames()[Number(match[1])] : action.key || action.ref ? this.page.mainFrame() : this.submissionFrame;
    this.submissionFrame = action.key || action.ref ? frame : undefined;
    if (!frame) return { kind: "unknown", validationBlocked: false, validationErrors: [], url: "" };
    return frame.evaluate(submissionContextScript(action)) as Promise<SubmissionContext>;
  }

  async beginNetworkCapture() {
    await this.syncRichEditors();
    this.capturedRequests.clear();
    this.networkCaptureActive = true;
  }

  async collectSubmitNetwork(): Promise<CapturedSubmitRequest[]> {
    this.networkCaptureActive = false;
    const pendingBodies = [...this.capturedRequests.values()]
      .map((entry) => entry.bodyPromise)
      .filter((p): p is Promise<void> => Boolean(p));
    if (pendingBodies.length) {
      await Promise.race([
        Promise.allSettled(pendingBodies),
        new Promise((resolve) => setTimeout(resolve, 500)),
      ]);
    }
    const items = [...this.capturedRequests.values()].map((entry) => entry.item);
    this.capturedRequests.clear();
    return sortAndCapCapturedRequests(items) as CapturedSubmitRequest[];
  }

  get page(): Page {
    const page = this.pages.get(this.activeId) ?? [...this.pages.values()].at(-1);
    if (!page) throw new Error("浏览器标签页已全部关闭");
    return page;
  }

  isAllowedUrl(url: string) {
    try {
      const parsed = new URL(url);
      if (!/^https?:$/.test(parsed.protocol) || parsed.username || parsed.password) return false;
      if (this.extraAllowedUrls.has(parsed.href)) return true;
      return this.allowedDomains.some((domain) => parsed.hostname === domain || parsed.hostname.endsWith(`.${domain}`));
    } catch { return false; }
  }

  async goto(url: string) {
    await this.page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });
    await this.settle();
  }

  async settle(ms = 1200) {
    await this.page.waitForLoadState("domcontentloaded", { timeout: 8000 }).catch(() => undefined);
    await this.page.waitForTimeout(ms);
  }

  private frames(): Frame[] {
    // Rich editors (CKEditor, TinyMCE, Wix) often live in about:blank iframes, so those are kept too.
    return this.page.frames().filter((frame) => frame === this.page.mainFrame() || !frame.isDetached());
  }

  async snapshot(): Promise<Snapshot> {
    const page = this.page;
    const elements: ElementInfo[] = [];
    const captchas = new Set<string>();
    const frames = this.frames();
    const frameTexts: string[] = [];
    let frameTextTotal = 0;
    for (let index = 0; index < frames.length && elements.length < 400; index++) {
      const frame = frames[index];
      const fUrl = frame.url();
      const isBlank = !fUrl || fUrl === "about:blank";
      // 保留 about:blank（CKEditor/TinyMCE 等富文本编辑器常在 about:blank iframe 中），仅跳过真实广告/统计/验证码外链子框
      if (index > 0 && !isBlank && isNoiseIframeUrl(fUrl, { allowCaptcha: true })) continue;
      const found = await frame.evaluate(`(${COLLECT})(${JSON.stringify(index === 0 ? "e" : `f${index}e`)})`).catch(() => [] as Array<Record<string, unknown>>);
      elements.push(...(found as ElementInfo[]));
      const detected = await frame.evaluate(`(${DETECT_CAPTCHAS})()`).catch(() => [] as string[]) as string[];
      for (const item of detected) captchas.add(item);
      if (index > 0 && !isBlank && frameTextTotal < 2600) {
        const fBody = await frame
          .evaluate(() => (document.body?.innerText || "").replace(/\n{3,}/g, "\n\n").trim())
          .catch(() => "");
        if (fBody && fBody.length >= 20) {
          let fHost = "iframe";
          try { fHost = new URL(fUrl).hostname.toLowerCase().replace(/^www\./, "") || "iframe"; } catch { /* ignore */ }
          const chunk = fBody.slice(0, Math.min(1600, 2600 - frameTextTotal));
          if (chunk) {
            frameTexts.push(`[内嵌子框 ${fHost}]\n${chunk}`);
            frameTextTotal += chunk.length + 20;
          }
        }
      }
    }
    const pages = [];
    for (const [id, p] of this.pages) pages.push({ id, url: p.url(), title: await p.title().catch(() => "") });
    const dialogs = this.dialogs.splice(0);
    const mainText = await page.evaluate(TEXT).catch(() => "");
    const pageRisk = await page.evaluate(`(${DETECT_PAGE_RISK_JS})()`).catch(() => null) as PageRiskHint | null;
    const combinedText = frameTexts.length ? [mainText, frameTexts.join("\n\n")].filter(Boolean).join("\n\n") : mainText;
    return {
      pageId: this.activeId, url: page.url(), title: await page.title().catch(() => ""), pages,
      text: combinedText, elements, dialogs,
      ...(captchas.size ? { captchas: [...captchas] } : {}),
      ...(pageRisk ? { pageRisk } : {}),
    };
  }

  /** Resolves a snapshot ref (e12 or f2e5) to a locator in the right frame. */
  locate(ref: string) {
    const match = /^(?:f(\d+))?e\d+$/.exec(ref);
    if (!match) throw new Error(`无效的元素编号：${ref}`);
    const frames = this.frames();
    const frame = match[1] ? frames[Number(match[1])] : this.page.mainFrame();
    if (!frame) throw new Error(`元素 ${ref} 所在的框架已不存在，请重新观察页面`);
    return frame.locator(`[data-lb-ref="${ref}"]`).first();
  }

  async input(events: unknown[]) {
    const page = this.page;
    let sent = 0;
    for (const raw of Array.isArray(events) ? events : []) {
      const ev = raw as Record<string, unknown>;
      try {
        if (ev.kind === "mouse") {
          const hasPos = ev.x !== undefined && ev.y !== undefined;
          const x = Number(ev.x) || 0;
          const y = Number(ev.y) || 0;
          if (ev.type === "mouseMoved") await page.mouse.move(x, y);
          else if (ev.type === "mousePressed") {
            if (hasPos) await page.mouse.move(x, y);
            await page.mouse.down({ button: (ev.button as "left") ?? "left" });
          } else if (ev.type === "mouseReleased") {
            if (hasPos) await page.mouse.move(x, y);
            await page.mouse.up({ button: (ev.button as "left") ?? "left" });
          } else if (ev.type === "mouseWheel") await page.mouse.wheel(Number(ev.deltaX) || 0, Number(ev.deltaY) || 0);
          sent++;
        } else if (ev.kind === "text" && ev.text) {
          await page.keyboard.insertText(String(ev.text));
          sent++;
        } else if (ev.kind === "key" && ev.key) {
          if (ev.type === "keyUp") continue;
          await page.keyboard.press(String(ev.key)).catch(() => undefined);
          sent++;
        }
      } catch { /* ignore */ }
    }
    return { sent };
  }

  async frameJpeg(quality = 55) {
    const buf = await this.page.screenshot({ type: "jpeg", quality, fullPage: false }).catch(() => null);
    return buf ?? Buffer.alloc(0);
  }

  /** Playwright 驱动的坐标点击：分步移动后按下抬起 */
  async pointerClick(x: number, y: number, options: { button?: "left" | "right" | "middle" } = {}) {
    const from = this.pointerAt ?? { x: Math.max(2, x - 180), y: Math.max(2, y - 120) };
    const seed = (Date.now() ^ (x * 31 + y)) >>> 0;
    const trajectory = planTrajectory(from, { x, y }, { seed, targetWidthPx: 24 });
    for (let i = 0; i < trajectory.length; i++) {
      if (i > 0) {
        const dt = trajectory[i].t - trajectory[i - 1].t;
        if (dt > 0) await new Promise((r) => setTimeout(r, dt));
      }
      await this.page.mouse.move(trajectory[i].x, trajectory[i].y).catch(() => undefined);
    }
    const preDownMs = 40 + Math.floor(Math.random() * 91);
    await new Promise((r) => setTimeout(r, preDownMs));
    await this.page.mouse.down({ button: options.button ?? "left" }).catch(() => undefined);
    await this.page.mouse.up({ button: options.button ?? "left" }).catch(() => undefined);
    this.pointerAt = { x, y };
    const durationMs = trajectory.length > 1 ? trajectory[trajectory.length - 1].t - trajectory[0].t : 0;
    const hz = durationMs > 0 ? Math.round(((trajectory.length - 1) * 1000) / durationMs) : 0;
    return { landedAt: { x, y }, points: trajectory.length, hz };
  }

  async pointerDrag(
    from: { x: number; y: number },
    to: { x: number; y: number },
    options: { button?: "left" | "right" | "middle" } = {},
  ) {
    const button = options.button ?? "left";
    const seed = (Date.now() ^ (to.x * 31 + to.y)) >>> 0;
    const approach = planTrajectory(from, to, { seed, targetWidthPx: 24 });
    let movedPoints = 0;
    for (let i = 0; i < approach.length; i++) {
      if (i > 0) {
        const dt = approach[i].t - approach[i - 1].t;
        if (dt > 0) await new Promise((r) => setTimeout(r, dt));
      }
      await this.page.mouse.move(approach[i].x, approach[i].y).catch(() => undefined);
      movedPoints++;
    }
    await this.page.mouse.down({ button }).catch(() => undefined);

    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const dist = Math.hypot(dx, dy);
    const ux = dist > 0 ? dx / dist : 1;
    const uy = dist > 0 ? dy / dist : 0;
    const nudgePx = 2.5 + Math.random() * 2.7;
    const shortTarget = {
      x: Math.round(to.x + ux * nudgePx),
      y: Math.round(to.y + uy * nudgePx),
    };
    const shortTrajectory = planTrajectory(to, shortTarget, {
      seed: (seed ^ 0x9e3779b9) >>> 0,
      targetWidthPx: 24,
    });
    const startIdx = shortTrajectory.length > 1 ? 1 : 0;
    for (let i = startIdx; i < shortTrajectory.length; i++) {
      if (i > 0) {
        const dt = shortTrajectory[i].t - shortTrajectory[i - 1].t;
        if (dt > 0) await new Promise((r) => setTimeout(r, dt));
      }
      await this.page.mouse.move(shortTrajectory[i].x, shortTrajectory[i].y).catch(() => undefined);
      movedPoints++;
    }
    await this.page.mouse.up({ button }).catch(() => undefined);
    const last = shortTrajectory[shortTrajectory.length - 1] ?? shortTarget;
    const landedAt = { x: last.x, y: last.y };
    this.pointerAt = landedAt;
    return { landedAt, points: movedPoints };
  }

  async click(ref: string) {
    const locator = this.locate(ref);
    await locator.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => undefined);
    const before = this.page.url();
    try {
      await locator.click({ timeout: 8000 });
    } catch (error) {
      // A click that starts a navigation can time out while the page unloads; clicking again would submit twice.
      if (this.page.url() !== before || !(await locator.count().catch(() => 0))) { await this.settle(2000); return; }
      if (this.networkCaptureActive && !/intercepts pointer events|not visible|not enabled/i.test(String(error))) {
        const untouched = await this.submissionFrame?.evaluate("window.__lbSubmissionProbe?.dispatched === false").catch(() => false);
        if (!untouched) throw error;
      }
      try {
        await locator.evaluate((el) => {
          const input = el as HTMLInputElement;
          const lbl = input.labels?.[0] ?? input.closest("label");
          if (lbl && input.getBoundingClientRect().width < 2) (lbl as HTMLElement).click();
          else (el as HTMLElement).click();
        }, undefined, { timeout: 3000 });
      }
      catch {
        if (this.page.url() !== before) { await this.settle(2000); return; }
        throw error;
      }
    }
    // 自定义下拉/combobox 点击后若仍保持 aria-expanded="false" 且无可见选项，尝试键盘展开
    const comboboxTag = await locator.evaluate((el) => {
      const isDropdownTrigger =
        el.matches?.('[role="combobox"], [aria-haspopup="listbox"], [aria-haspopup="menu"], summary.select-kit-header, .select-kit-header') ||
        Boolean(el.closest?.(".select-kit-header"));
      if (!isDropdownTrigger) return null;
      if (el.getAttribute("aria-expanded") === "true" || el.closest?.("details")?.hasAttribute("open")) return null;
      const hasVisOpts = Array.from(
        document.querySelectorAll('[role="option"], [role="menuitem"], .select-kit-row, .select-kit-collection > li, [data-radix-collection-item], [cmdk-item]'),
      ).some((opt) => {
        const r = opt.getBoundingClientRect();
        const st = getComputedStyle(opt);
        return r.width > 4 && r.height > 4 && st.display !== "none" && st.visibility !== "hidden";
      });
      if (hasVisOpts) return null;
      const focusTarget = (el.querySelector("input") as HTMLElement | null) ?? (el as HTMLElement);
      focusTarget.focus?.();
      return el.tagName.toLowerCase();
    }).catch(() => null);
    if (comboboxTag) {
      await this.page.keyboard.press(comboboxTag === "summary" ? "Enter" : "ArrowDown").catch(() => undefined);
      await this.page.waitForTimeout(220);
    }
    await this.settle();
  }

  async type(ref: string, text: string) {
    const locator = this.locate(ref);
    await locator.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => undefined);
    const editable = await locator.evaluate((el) => (el as HTMLElement).isContentEditable);
    if (editable) {
      await locator.click({ timeout: 5000 }).catch(() => locator.evaluate((el) => (el as HTMLElement).focus(), undefined, { timeout: 3000 }));
      await this.page.keyboard.press(process.platform === "darwin" ? "Meta+A" : "Control+A");
      await this.page.keyboard.press("Backspace");
      if (text) await this.page.keyboard.insertText(text);
    } else {
      await locator.fill(text);
    }
    const expected = text.replace(/\s+/g, " ").trim().slice(0, 30);
    if (!expected) return;
    const written = await locator.evaluate((el) => (el as HTMLElement).isContentEditable ? (el as HTMLElement).innerText : (el as HTMLInputElement).value);
    if (!written.replace(/\s+/g, " ").includes(expected)) throw new Error("输入后读回内容不一致，编辑器可能不接受直接输入");
    if (editable || /^f\d+e\d+$/.test(ref)) await this.syncRichEditors();
  }

  /**
   * Writes HTML containing a link into a rich editor and proves an <a href> to the landing site now exists inside it.
   * Editors differ (TinyMCE/CKEditor ignore synthetic paste; ProseMirror ignores execCommand), so several ways are tried.
   * Never touches the system clipboard.
   */
  async insertLinkedHtml(ref: string, html: string, plain: string, landingUrl: string): Promise<string> {
    const locator = this.locate(ref);
    const host = new URL(landingUrl).hostname.replace(/^www\./, "");
    const hasLink = () => locator.evaluate((el, h) => Array.from(el.querySelectorAll("a[href]")).some((a) => {
      try { return new URL((a as HTMLAnchorElement).href).hostname.replace(/^www\./, "") === h; } catch { return false; }
    }), host).catch(() => false);
    await locator.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => undefined);
    const api = await locator.evaluate((el, content) => {
      const doc = el.ownerDocument;
      const win = doc.defaultView as (Window & Record<string, unknown>) | null;
      for (const w of [win, win?.parent, win?.top] as Array<(Window & Record<string, any>) | null | undefined>) {
        try {
          const tiny = w?.tinymce;
          if (tiny) {
            const editor = (tiny.get?.() ?? []).find((e: any) => e.getBody?.() === el || e.getDoc?.() === doc) ?? tiny.activeEditor;
            if (editor) { editor.setContent(content); editor.save?.(); editor.fire?.("change"); return "TinyMCE 接口"; }
          }
          const ck = w?.CKEDITOR;
          if (ck?.instances) {
            for (const name of Object.keys(ck.instances)) {
              const instance = ck.instances[name];
              if (instance.document?.$ === doc || instance.editable?.()?.$ === el) { instance.setData(content); instance.updateElement?.(); return "CKEditor 接口"; }
            }
          }
        } catch { /* cross-origin parent or editor API mismatch */ }
      }
      return null;
    }, html).catch(() => null);
    if (api && await hasLink()) { await this.syncRichEditors(); return api; }
    await locator.click({ timeout: 5000 }).catch(() => locator.evaluate((el) => (el as HTMLElement).focus(), undefined, { timeout: 3000 }));
    await locator.evaluate((el, content) => {
      const doc = el.ownerDocument;
      (el as HTMLElement).focus();
      const range = doc.createRange();
      range.selectNodeContents(el);
      const selection = doc.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      doc.execCommand("insertHTML", false, content);
      // 通知富文本外壳及底层隐藏 textarea 同步最新 HTML，防止提交时站方校验报“内容为空”。
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      const win = doc.defaultView as (Window & Record<string, any>) | null;
      for (const w of [win, win?.parent, win?.top] as Array<(Window & Record<string, any>) | null | undefined>) {
        try {
          w?.tinymce?.triggerSave?.();
          if (w?.CKEDITOR?.instances) {
            for (const inst of Object.values(w.CKEDITOR.instances) as Array<any>) inst.updateElement?.();
          }
        } catch { /* ignore cross-origin */ }
      }
    }, html);
    await this.syncRichEditors();
    await this.page.waitForTimeout(300);
    if (await hasLink()) return "insertHTML";
    await locator.evaluate((el, data) => {
      const transfer = new DataTransfer();
      transfer.setData("text/html", data.html);
      transfer.setData("text/plain", data.plain);
      el.dispatchEvent(new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true }));
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    }, { html, plain });
    await this.syncRichEditors();
    await this.page.waitForTimeout(500);
    if (await hasLink()) return "粘贴事件";
    throw new Error("编辑器没有接受超链接（已尝试编辑器接口、insertHTML、粘贴）。可改用编辑器自带的插入链接按钮，或换其他写法");
  }

  /** How many times each text occurs on the page right now (all frames). */
  async countTexts(texts: string[]) {
    const page = (await this.pageText()).replace(/\s+/g, " ").toLowerCase();
    return texts.map((text) => page.split(text.replace(/\s+/g, " ").toLowerCase()).length - 1);
  }

  /**
   * 支持原生 <select> 以及现代前端自定义下拉框（combobox / dropdown）：
   * 原生 selectOption 失败时，自动点击展开并按文案匹配选项。
   */
  async select(ref: string, value: string) {
    const locator = this.locate(ref);
    await locator.scrollIntoViewIfNeeded({ timeout: 5000 }).catch(() => undefined);
    const isNativeSelect = await locator.evaluate((el) => el.tagName.toLowerCase() === "select").catch(() => false);
    if (isNativeSelect) {
      try {
        await locator.selectOption({ label: value }, { timeout: 5000 });
        return;
      } catch {
        try {
          await locator.selectOption(value, { timeout: 5000 });
          return;
        } catch {
          // 某些站点的原生 select 被自定义组件隐藏覆盖，继续尝试模糊匹配 option
          const matched = await locator.evaluate((el, target) => {
            const needle = target.replace(/\s+/g, " ").trim().toLowerCase();
            const opts = Array.from((el as HTMLSelectElement).options);
            const option =
              opts.find((o) => o.text.replace(/\s+/g, " ").trim().toLowerCase() === needle || o.value.trim().toLowerCase() === needle) ??
              opts.find((o) => o.text.replace(/\s+/g, " ").trim().toLowerCase().includes(needle) || o.value.trim().toLowerCase().includes(needle));
            if (!option) return false;
            (el as HTMLSelectElement).value = option.value;
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
            return true;
          }, value).catch(() => false);
          if (matched) return;
          const available = await locator.evaluate((el) => {
            const opts = Array.from((el as HTMLSelectElement).options)
              .filter((o) => !o.disabled)
              .map((o) => ({ label: o.text.replace(/\s+/g, " ").trim(), value: o.value.trim() }))
              .filter((o) => o.label || o.value)
              .filter((o, idx) => !(idx === 0 && !o.value && /^(select|choose|please|--|请选择)/i.test(o.label)));
            return { total: opts.length, items: opts.slice(0, 150).map((o) => o.label || o.value) };
          }).catch(() => ({ total: 0, items: [] as string[] }));
          const joined = available.items.join(" | ");
          const preview = joined.length > 1500 ? `${joined.slice(0, 1500)}…` : joined;
          throw new Error(
            available.total > 0
              ? `下拉框中找不到选项「${value}」。该下拉框全部可选项（共 ${available.total} 项，请直接选用以下原名之一）：${preview}`
              : `下拉框中找不到选项「${value}」（该下拉框当前无可选选项）`,
          );
        }
      }
    }
    // 自定义下拉框：点击展开（含键盘兜底）后在弹出的菜单选项中按名称点击
    await locator.click({ timeout: 5000 });
    await this.page.waitForTimeout(350);
    const optSel = "[role=option], [role=menuitem], .select-kit-row, .select-kit-collection > li, [data-radix-collection-item], [cmdk-item], li, [data-value]";
    const exact = this.page.locator(optSel).filter({ hasText: new RegExp(`^\\s*${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i") }).first();
    if (await exact.isVisible({ timeout: 1200 }).catch(() => false)) {
      await exact.click({ timeout: 5000 });
      await this.settle(500);
      return;
    }
    const partial = this.page.locator(optSel).filter({ hasText: value }).first();
    if (await partial.isVisible({ timeout: 1000 }).catch(() => false)) {
      await partial.click({ timeout: 5000 });
      await this.settle(500);
      return;
    }
    await locator.focus().catch(() => undefined);
    await this.page.keyboard.press("ArrowDown").catch(() => undefined);
    await this.page.waitForTimeout(300);
    if (await exact.isVisible({ timeout: 1000 }).catch(() => false)) {
      await exact.click({ timeout: 5000 });
      await this.settle(500);
      return;
    }
    if (await partial.isVisible({ timeout: 1000 }).catch(() => false)) {
      await partial.click({ timeout: 5000 });
      await this.settle(500);
      return;
    }
    const visibleOptions = await this.page.evaluate((selector) => {
      const seen = new Set<string>();
      const out: string[] = [];
      for (const el of Array.from(document.querySelectorAll(selector))) {
        const r = el.getBoundingClientRect();
        const st = getComputedStyle(el);
        if (r.width <= 4 || r.height <= 4 || st.display === "none" || st.visibility === "hidden") continue;
        const t = ((el as HTMLElement).innerText || "").replace(/\s+/g, " ").trim();
        if (!t || t.length > 80 || seen.has(t)) continue;
        seen.add(t);
        out.push(t);
        if (out.length >= 60) break;
      }
      return out;
    }, optSel).catch(() => [] as string[]);
    const preview = visibleOptions.join(" | ").slice(0, 1400);
    throw new Error(
      visibleOptions.length > 0
        ? `下拉框中找不到选项「${value}」。当前展开的可见选项（共 ${visibleOptions.length} 项，请直接选用其一）：${preview}`
        : `下拉框中找不到选项「${value}」（展开后未检测到可见选项，可能是普通输入框或需先输入关键词筛选）`,
    );
  }
  async check(ref: string, checked: boolean) {
    try {
      await this.locate(ref).setChecked(checked, { force: true });
    } catch {
      await this.click(ref);
    }
  }
  async upload(ref: string, file: string) {
    const locator = this.locate(ref);
    const tagged = await locator.evaluate((el, token) => {
      const doc = el.ownerDocument;
      for (const old of doc.querySelectorAll("[data-lb-upload-target]")) old.removeAttribute("data-lb-upload-target");
      let target: HTMLInputElement | null = null;
      if (el.tagName === "INPUT" && (el as HTMLInputElement).type === "file") {
        target = el as HTMLInputElement;
      } else {
        const forId = el.getAttribute("for") || el.closest("label")?.getAttribute("for");
        if (forId) {
          const byId = doc.getElementById(forId);
          if (byId && byId.tagName === "INPUT" && (byId as HTMLInputElement).type === "file") target = byId as HTMLInputElement;
        }
        if (!target) {
          const inside = el.querySelectorAll('input[type="file"]');
          if (inside.length === 1) target = inside[0] as HTMLInputElement;
        }
        if (!target) {
          let p = el.parentElement;
          for (let d = 0; d < 2 && p && p !== doc.body; d++, p = p.parentElement) {
            const nearby = p.querySelectorAll('input[type="file"]');
            if (nearby.length === 1) { target = nearby[0] as HTMLInputElement; break; }
          }
        }
      }
      if (!target) return false;
      target.setAttribute("data-lb-upload-target", token);
      return true;
    }, ref).catch(() => false);

    if (tagged) {
      const match = /^(?:f(\d+))?e\d+$/.exec(ref);
      const frames = this.frames();
      const frame = match?.[1] ? frames[Number(match[1])] : this.page.mainFrame();
      const targetLocator = frame.locator(`[data-lb-upload-target="${ref}"]`).first();
      try {
        await targetLocator.setInputFiles(file);
        await targetLocator.evaluate((el) => {
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          el.removeAttribute("data-lb-upload-target");
        }).catch(() => undefined);
        await this.settle(1200);
        return;
      } catch { /* fall back to filechooser */ }
    }

    let chooserErr: unknown = null;
    const chooserPromise = this.page.waitForEvent("filechooser", { timeout: 6000 }).catch((err) => {
      chooserErr = err;
      return null;
    });
    await locator.click({ timeout: 6000 }).catch(() => locator.click({ force: true, timeout: 4000 }));
    const chooser = await chooserPromise;
    if (!chooser) throw (chooserErr instanceof Error ? chooserErr : new Error("点击后未弹出文件选择框"));
    await chooser.setFiles(file);
    await this.settle(1200);
  }
  async press(key: string) { await this.page.keyboard.press(key); await this.settle(800); }
  /**
   * 针对 Wix / Disqus 等懒加载评论区做条件等待，避免固定等待时间导致“快站浪费时间、慢站漏挂载”：
   * - 普通无特征页面：短暂稳定后立即返回（~600ms）；
   * - 存在 Wix/Disqus/评论容器特征：等待最多 3.5s（若进入 Loading 状态则顺延至 maxWaitMs，默认 8s），一旦评论控件就绪立即返回。
   */
  async waitForLazyComments(maxWaitMs = Number(process.env.PUBLISH_LAZY_WAIT_MS ?? 8000)) {
    const start = Date.now();
    const hintCap = Math.min(maxWaitMs, 3500);
    // 先把已存在的评论占位容器滚入视口中央，确保 IntersectionObserver 触发
    await this.page.evaluate(() => {
      const target = document.querySelector('#disqus_thread, [data-hook*="comment" i], #comments, #respond');
      if (target) target.scrollIntoView({ block: "center" });
    }).catch(() => undefined);

    while (true) {
      const state = await this.page.evaluate(`(${PROBE_LAZY_COMMENTS})()`).catch(() => ({ hasHint: false, loading: false, ready: false })) as {
        hasHint: boolean; loading: boolean; ready: boolean;
      };
      if (state.ready && !state.loading) return;
      const elapsed = Date.now() - start;
      if (!state.hasHint && !state.loading) {
        if (elapsed >= 600) return;
      } else if (state.loading) {
        if (elapsed >= maxWaitMs) return;
      } else {
        // 有 Wix/Disqus 特征但暂未见到 Loading 文本：给异步脚本挂载留出窗口，期间一旦进入 loading 会自动延至 maxWaitMs
        if (elapsed >= hintCap) return;
      }
      await this.page.waitForTimeout(400);
    }
  }

  async scroll(direction: "down" | "up" | "bottom" | "top"): Promise<string | void> {
    // 使用字符串脚本避免 tsx 运行时 __name 未定义问题
    const anchorScript = `(() => {
      const isCandidate = (el) => {
        if (!el || el.closest("header, nav")) return false;
        const s = getComputedStyle(el);
        if (s.display === "none" || s.visibility === "hidden" || Number(s.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width >= 60 && r.height >= 24;
      };
      const selectors = [
        '#respond', '#commentform', '#disqus_thread', '#comments', '.comments-area',
        '[data-hook*="comment-box" i]', '[data-hook*="comment-input" i]',
        '[data-hook*="comments-section" i]', '[data-hook*="comment-section" i]',
        '[class*="comments-section" i]', '[class*="comment-section" i]',
        'iframe[src*="disqus.com"]', 'iframe[src*="utteranc"]', 'iframe[src*="giscus"]', 'iframe[src*="facebook.com/plugins/comments"]'
      ];
      let target = null;
      for (const sel of selectors) {
        const els = Array.from(document.querySelectorAll(sel)).filter(isCandidate);
        if (els.length) { target = els[els.length - 1]; break; }
      }
      if (!target) {
        target = Array.from(document.querySelectorAll("button, a, [role=button]")).find((el) =>
          isCandidate(el) && /write a comment|leave a comment|add a comment|post comment|写评论|发表评论/i.test((el.innerText || el.getAttribute("aria-label") || "").trim())
        ) || null;
      }
      if (!target) return { found: false };
      target.scrollIntoView({ behavior: "instant", block: "center" });
      const height = Math.max(document.documentElement?.scrollHeight ?? 0, document.body?.scrollHeight ?? 0, innerHeight);
      const y = Math.round(scrollY);
      const pct = Math.min(100, Math.round(((y + innerHeight) / Math.max(height, 1)) * 100));
      return { found: true, y, height, pct };
    })()`;
    const progressScript = `(() => {
      const height = Math.max(document.documentElement?.scrollHeight ?? 0, document.body?.scrollHeight ?? 0, innerHeight);
      const y = Math.round(scrollY);
      const pct = Math.min(100, Math.round(((y + innerHeight) / Math.max(height, 1)) * 100));
      return { y, height, pct };
    })()`;

    if (direction === "bottom") {
      // 1. 优先 DOM 锚点直达；2. 兜底 4 点比例瞬跳（55%→75%→90%→100%）触发懒加载且不越过评论区
      let anchored = await this.page.evaluate(anchorScript).catch(() => ({ found: false })) as { found: boolean; y?: number; height?: number; pct?: number };
      const beforeWait = await this.page.evaluate(progressScript).catch(() => null) as { y: number; height: number; pct: number } | null;
      if (!anchored?.found) {
        for (const ratio of [0.55, 0.75, 0.9, 1.0]) {
          await this.page.evaluate((r) => {
            const h = Math.max(document.documentElement?.scrollHeight ?? 0, document.body?.scrollHeight ?? 0, innerHeight);
            window.scrollTo({ top: Math.round(Math.max(0, h - innerHeight) * r), behavior: "instant" });
          }, ratio).catch(() => undefined);
          await this.page.waitForTimeout(240);
          anchored = await this.page.evaluate(anchorScript).catch(() => ({ found: false })) as { found: boolean; y?: number; height?: number; pct?: number };
          if (anchored?.found) break;
        }
      }
      await this.waitForLazyComments();
      const finalAnchor = await this.page.evaluate(anchorScript).catch(() => ({ found: false })) as { found: boolean; y?: number; height?: number; pct?: number };
      let progress = await this.page.evaluate(progressScript).catch(() => null) as { y: number; height: number; pct: number } | null;
      if (!finalAnchor?.found && beforeWait && progress && progress.height > beforeWait.height + 120 && progress.pct < 98) {
        await this.page.evaluate(() => {
          const h = Math.max(document.documentElement?.scrollHeight ?? 0, document.body?.scrollHeight ?? 0, innerHeight);
          window.scrollTo({ top: Math.max(0, h - innerHeight), behavior: "instant" });
        }).catch(() => undefined);
        await this.page.waitForTimeout(250);
        progress = await this.page.evaluate(progressScript).catch(() => progress) as { y: number; height: number; pct: number } | null;
      }
      return finalAnchor?.found
        ? `已直接定位到评论区（${finalAnchor.pct}%，${finalAnchor.y}/${finalAnchor.height}px）`
        : progress
          ? `已滚动至页面底部（${progress.pct}%，${progress.y}/${progress.height}px）`
          : "已滚动至页面底部";
    }
    await this.page.evaluate((d) => {
      if (d === "top") scrollTo(0, 0);
      else scrollBy(0, (d === "down" ? 1 : -1) * innerHeight * 0.85);
    }, direction);
    await this.page.waitForTimeout(600);
    const progress = await this.page.evaluate(progressScript).catch(() => null) as { y: number; height: number; pct: number } | null;
    return progress ? `已滚动（当前 ${progress.pct}%，${progress.y}/${progress.height}px）` : "已滚动";
  }
  switchTo(pageId: number) {
    if (!this.pages.has(pageId)) throw new Error(`标签页 ${pageId} 不存在`);
    this.activeId = pageId;
    return this.page.bringToFront();
  }
  /**
   * First published hyperlink on the current page (any frame) pointing at the given site, with its rel.
   * 排除富文本编辑器（contenteditable）内部自己刚输入的草稿链接，避免提交被拒时误报“已出现超链接”。
   */
  async findLink(url: string): Promise<{ href: string; rel: string } | null> {
    const host = new URL(url).hostname.replace(/^www\./, "");
    const script = `(() => {
      if (document.body?.isContentEditable || document.designMode === "on") return null;
      const FAIL_RE = /unable to publish|failed to publish|could not post|error posting|try again or edit|unknown member|publishing\\.\\.\\.|posting\\.\\.\\.|submitting\\.\\.\\.|publication en cours|publicando\\.\\.\\.|wird veröffentlicht|发布失败|提交失败|正在发布/i;
      const AUTH_MODAL_RE = /sign up with google|sign in with google|already a member|log in to comment|sign up to comment|create an account/i;
      const hasAuthModal = Array.from(document.querySelectorAll("[role='dialog'], [aria-modal='true'], [data-hook*='login' i], [data-hook*='signup' i], [data-testid*='signUp' i], [class*='modal' i]")).some((m) => {
        const s = getComputedStyle(m);
        if (s.display === "none" || s.visibility === "hidden" || Number(s.opacity) === 0) return false;
        const r = m.getBoundingClientRect();
        return r.width > 200 && r.height > 180 && AUTH_MODAL_RE.test(m.innerText || "");
      });
      if (hasAuthModal) return null;
      for (const a of Array.from(document.querySelectorAll("a[href]"))) {
        if (a.closest("[contenteditable='true'], [contenteditable='']")) continue;
        let matched = false;
        try { matched = new URL(a.href).hostname.toLowerCase().replace(/^www\\./, "") === ${JSON.stringify(host)}; } catch {}
        if (!matched) continue;
        let node = a.parentElement;
        let optimisticFailed = false;
        for (let d = 0; d < 6 && node && node !== document.body; d++, node = node.parentElement) {
          if (node.querySelectorAll("[data-hook='comment'], [data-hook='comment-date'], [data-testid='comment'], time").length > 1) break;
          const cardText = (node.innerText || "").trim();
          if (cardText.length > 1200) break;
          if (FAIL_RE.test(cardText)) { optimisticFailed = true; break; }
          if (node.matches("li, article, [role='listitem'], [data-hook='comment'], [data-testid='comment']")) break;
        }
        if (optimisticFailed) continue;
        return { href: a.href, rel: a.getAttribute("rel") ?? "" };
      }
      return null;
    })()`;
    for (const frame of this.page.frames()) {
      const found = await frame.evaluate(script).catch(() => null) as { href: string; rel: string } | null;
      if (found) return found;
    }
    return null;
  }
  async pageText() {
    const texts = await Promise.all(this.page.frames().map((frame) => frame.evaluate(() => document.body?.innerText ?? "").catch(() => "")));
    return texts.join("\n");
  }
  async currentUrl() { return this.page.url(); }
  async wait(ms: number) { await this.page.waitForTimeout(ms); }
  async bringToFront() { await this.page.bringToFront().catch(() => undefined); }
  async evalString<T = unknown>(expr: string): Promise<T> { return this.page.evaluate(expr) as Promise<T>; }
  async fillPassword(ref: string, password: string) { await this.locate(ref).fill(password); }
  async screenshot(path: string) { await this.page.screenshot({ path, fullPage: false }).catch(() => undefined); }
  async captureLinkScreenshot(landingHost: string, outputPath: string) {
    return captureLinkScreenshot(this.page, landingHost, outputPath);
  }
  async googleSignIn(email: string, clickRef?: string) {
    return googleSignIn(this, email, clickRef);
  }
  async searchGmail(query: string) {
    return searchGmail(this.context, query);
  }
  async close() { for (const page of this.pages.values()) await page.close().catch(() => undefined); }
}

/**
 * 统一浏览器驱动门面：默认使用 Ego Lite（PUBLISH_BROWSER_DRIVER=ego），
 * 仅当显式设置 PUBLISH_BROWSER_DRIVER=playwright 时回退到自启动 Playwright Chrome。
 * 保留对显式传入 profileDir / context 的单测兼容。
 */
class ActiveBrowserManager implements IBrowserManager {
  private readonly ego = new EgoBrowserManager();
  private readonly playwright = new BrowserManager();

  private get active(): IBrowserManager {
    return (process.env.PUBLISH_BROWSER_DRIVER ?? "ego").toLowerCase() === "playwright" ? this.playwright : this.ego;
  }

  newSession(allowedDomains: string[], options?: SessionCreateOptions) {
    return this.active.newSession(allowedDomains, options);
  }
  openManualLogin(url?: string) { return this.active.openManualLogin(url); }
  finishManualLogin() { return this.active.finishManualLogin(); }
  setGoogleSession(state: "ok" | "signed_out" | "unknown") {
    this.ego.setGoogleSession(state);
    this.playwright.setGoogleSession(state);
  }
  checkGoogleSession(context?: BrowserContext) {
    if (context) return this.playwright.checkGoogleSession(context);
    return this.active.checkGoogleSession();
  }
  hasGoogleSession(profileDir?: string) {
    if (profileDir) return this.playwright.hasGoogleSession(profileDir);
    return this.active.hasGoogleSession();
  }
  status() { return this.active.status(); }
  publicPage() { return this.playwright.publicPage(); }
  verifyUrl(pageUrl: string, landingUrl: string, snippets: string[], options?: Parameters<NonNullable<IBrowserManager["verifyUrl"]>>[3]) {
    if (this.active.verifyUrl) return this.active.verifyUrl(pageUrl, landingUrl, snippets, options);
    throw new Error("当前浏览器驱动不支持 verifyUrl");
  }
  get supportsEgoVerify() {
    return Boolean(this.active.verifyUrl);
  }
  get supportsSpaceManagement() {
    return Boolean(this.active.listSpaces);
  }
  isBridgeRunning(): boolean {
    return this.active.isBridgeRunning ? this.active.isBridgeRunning() : false;
  }
  async probeHealth(): Promise<{ ok: boolean; bridgeRunning: boolean; reason?: string }> {
    if (this.active.probeHealth) return this.active.probeHealth();
    return { ok: true, bridgeRunning: true };
  }
  listSpaces(): Promise<EgoSpacesView> {
    if (!this.active.listSpaces) throw new Error("当前浏览器驱动不支持 Ego 窗口管理");
    return this.active.listSpaces();
  }
  cleanupZombieSpaces(options?: { includePinned?: boolean; waitForCreating?: boolean }): Promise<EgoSpacesCleanupResult> {
    if (!this.active.cleanupZombieSpaces) throw new Error("当前浏览器驱动不支持 Ego 窗口清理");
    return this.active.cleanupZombieSpaces(options);
  }
  closeSpace(spaceId: number, options?: { force?: boolean }): Promise<EgoSpaceCloseResult> {
    if (!this.active.closeSpace) throw new Error("当前浏览器驱动不支持关闭 Ego 窗口");
    return this.active.closeSpace(spaceId, options);
  }
  async close() {
    await this.ego.close().catch(() => undefined);
    await this.playwright.close().catch(() => undefined);
  }
}

export const browserManager = new ActiveBrowserManager();
