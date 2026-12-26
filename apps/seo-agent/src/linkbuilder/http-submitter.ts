import { assessDiscoverability } from "./discoverability.js";
import { createTaskIdentity, generateReplayContent, schedulePublicPageAudit } from "./agent.js";
import { callJsonModel, ModelServiceError, ModelUnavailableError } from "./model.js";
import { proxyFetch } from "./proxy-fetch.js";
import { composeContent, slotValues } from "./replay.js";
import type { LinkStore } from "./store.js";
import { normalizeHost } from "./store.js";
import { SUBMISSION_RECEIPT, submissionPageReason } from "./submission-page.js";
import { isDemoField, isDirectoryProductNameField } from "./directory-draft-guard.js";
import { isNoiseNetworkUrl } from "./network-capture.mjs";
import { anchorsFromHtml, extractHtmlTitleAndExcerpt, relKind, squashText, verifiedPages, type LinkCheck } from "./verify.js";
import type { HttpSubmitTemplate, HttpTemplateSlot, Job } from "./types.js";

const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const CAPTCHA_OR_WAF_HTML_RE =
  /cf-turnstile|challenges\.cloudflare\.com|g-recaptcha|h-captcha|hcaptcha|recaptcha\/api|just a moment\.\.\.|verify you are human|checking your browser|ddos-guard|captcha/i;

const HTTP_REJECT_BODY_RE =
  /error:\s*please\s+(?:fill|type|enter)|comment\s+submission\s+failed|duplicate\s+comment|you\s+are\s+posting\s+comments\s+too\s+quickly|invalid\s+(?:nonce|csrf|token|captcha)|security\s+check\s+failed|forbidden|unauthorized|access\s+denied|spam\s+detected|comments\s+are\s+closed|sorry,\s+you\s+must\s+be\s+logged\s+in/i;

const HTTP_SUCCESS_BODY_RE =
  /awaiting\s+moderation|your\s+comment\s+is\s+awaiting|thank\s+you\s+for\s+(?:your\s+)?(?:comment|submi)|submission\s+received|submitted\s+successfully|successfully\s+(?:submitted|posted|saved|added)|"ok"\s*:\s*true|"success"\s*:\s*(?:true|"ok")|评论已提交|等待审核|提交成功|投稿成功/i;

function parseAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tag)) !== null) {
    attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? "";
  }
  return attrs;
}

function decodeHtmlEntity(raw: string): string {
  return raw
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/gi, "'");
}

/**
 * 从静态 HTML 中零浏览器解析可直调的免登录无验证码表单模板：
 * 1) 标准 WordPress 评论表单（action 含 wp-comments-post.php）；
 * 2) 免登录无验证码标准 POST 提交表单（含网址 + 简介/评论字段）。
 * 严守验证码边界：任何命中 captcha/recaptcha/turnstile/hcaptcha 或密码/文件上传的表单一律返回 null，交由 Ego 浏览器处理。
 */
export function extractDirectHttpTemplateFromHtml(
  pageUrl: string,
  html: string,
): {
  kind: "wp_comment" | "html_form";
  pageUrl: string;
  endpointUrl: string;
  method: "POST";
  payloadFormat: "form";
  fieldMap: Record<string, HttpTemplateSlot>;
  staticFields: Record<string, string>;
  hiddenFieldNames: string[];
  successHints: string[];
  contentFormat: "html" | "plain";
} | null {
  if (!html || CAPTCHA_OR_WAF_HTML_RE.test(html)) return null;
  const formRe = /<form\b([^>]*)>([\s\S]*?)<\/form>/gi;
  let formMatch: RegExpExecArray | null;
  while ((formMatch = formRe.exec(html)) !== null) {
    const formAttrs = parseAttributes(formMatch[1] || "");
    const formBody = formMatch[2] || "";
    const method = (formAttrs.method || "get").trim().toLowerCase();
    const rawAction = decodeHtmlEntity((formAttrs.action || "").trim());
    let endpointUrl = pageUrl;
    if (rawAction) {
      try {
        endpointUrl = new URL(rawAction, pageUrl).href;
      } catch {
        continue;
      }
    }
    const isWpComment = /wp-comments-post\.php/i.test(endpointUrl);
    if (!isWpComment && method !== "post") continue;
    // 跳过登录/注册/搜索/订阅/带文件上传/带验证码的表单
    if (/wp-login|login|signin|sign-in|register|signup|search|newsletter|subscribe|mailchimp/i.test(`${rawAction} ${formAttrs.id ?? ""} ${formAttrs.class ?? ""}`)) {
      continue;
    }
    if (CAPTCHA_OR_WAF_HTML_RE.test(formBody)) continue;
    if (/<input\b[^>]*type\s*=\s*["']?(?:password|file)["']?/i.test(formBody)) continue;

    const fieldMap: Record<string, HttpTemplateSlot> = {};
    const staticFields: Record<string, string> = {};
    const hiddenFieldNames: string[] = [];

    const controlRe = /<(input|textarea|select)\b([^>]*)>/gi;
    let ctrl: RegExpExecArray | null;
    while ((ctrl = controlRe.exec(formBody)) !== null) {
      const tag = ctrl[1].toLowerCase();
      const attrs = parseAttributes(ctrl[2] || "");
      const name = (attrs.name || "").trim();
      if (!name) continue;
      const type = (attrs.type || (tag === "textarea" ? "textarea" : "text")).toLowerCase();
      if (type === "hidden") {
        if (!hiddenFieldNames.includes(name)) hiddenFieldNames.push(name);
        continue;
      }
      if (type === "submit" || type === "button" || type === "reset" || type === "image") {
        if (attrs.value) staticFields[name] = decodeHtmlEntity(attrs.value);
        continue;
      }
      if (type === "checkbox") {
        // 如 WP 评论 cookies-consent 可跳过，协议勾选默认给值
        if (/agree|terms|policy|consent|privacy/i.test(`${name} ${attrs.id ?? ""}`)) {
          staticFields[name] = attrs.value || "1";
        }
        continue;
      }
      const hint = `${name} ${attrs.id ?? ""} ${attrs.placeholder ?? ""}`.toLowerCase();
      if (isDemoField(name, attrs.id, attrs.placeholder)) {
        // Mark as browser-only rather than letting the website slot overwrite this URL.
        hiddenFieldNames.push(name);
        continue;
      }
      if (!isWpComment && isDirectoryProductNameField(name, attrs.id, attrs.placeholder)) {
        fieldMap[name] = "projectName";
      } else if (tag === "textarea" || /\b(comment|message|description|desc|bio|body|content|review|summary)\b/.test(hint)) {
        if (!Object.values(fieldMap).includes("content")) fieldMap[name] = "content";
      } else if (type === "email" || /\b(e-?mail|mail)\b/.test(hint)) {
        fieldMap[name] = "email";
      } else if (type === "url" || /\b(url|website|homepage|site_url|link)\b/.test(hint)) {
        fieldMap[name] = "landingUrl";
      } else if (/\b(author|name|your_name|nickname|submitter)\b/.test(hint)) {
        fieldMap[name] = isWpComment ? "displayName" : /\b(site|tool|app|product|project|startup)\b/.test(hint) ? "projectName" : "displayName";
      } else if (/\b(title|headline|subject)\b/.test(hint)) {
        fieldMap[name] = "title";
      }
    }

    if (hiddenFieldNames.some((name) => isDemoField(name))) continue;
    const slots = new Set(Object.values(fieldMap));
    if (isWpComment && slots.has("content") && (slots.has("landingUrl") || slots.has("author" as never) || slots.has("displayName"))) {
      return {
        kind: "wp_comment",
        pageUrl,
        endpointUrl,
        method: "POST",
        payloadFormat: "form",
        fieldMap,
        staticFields,
        hiddenFieldNames,
        successHints: ["awaiting moderation", "comment-"],
        contentFormat: slots.has("landingUrl") ? "plain" : "html",
      };
    }
    if (!isWpComment && slots.has("landingUrl") && slots.has("content")) {
      return {
        kind: "html_form",
        pageUrl,
        endpointUrl,
        method: "POST",
        payloadFormat: "form",
        fieldMap,
        staticFields,
        hiddenFieldNames,
        successHints: ["thank you", "submitted", "success"],
        contentFormat: "plain",
      };
    }
  }
  return null;
}

/** 从最新 GET 到的页面 HTML 里提取表单隐藏字段实时值（如 comment_post_ID、CSRF/nonce）。 */
export function extractHiddenFieldsFromHtml(html: string, names: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  const wanted = new Set(names);
  const inputRe = /<input\b([^>]*)>/gi;
  let m: RegExpExecArray | null;
  while ((m = inputRe.exec(html)) !== null) {
    const attrs = parseAttributes(m[1] || "");
    const name = (attrs.name || "").trim();
    if (!name) continue;
    const type = (attrs.type || "").toLowerCase();
    if (type !== "hidden" && !wanted.has(name)) continue;
    if (wanted.size === 0 || wanted.has(name)) {
      out[name] = decodeHtmlEntity(attrs.value ?? "");
    }
  }
  return out;
}

function collectCookieHeader(res: Response): string {
  const headers = res.headers as Headers & { getSetCookie?: () => string[] };
  const rawList = typeof headers.getSetCookie === "function"
    ? headers.getSetCookie()
    : (res.headers.get("set-cookie") ? [res.headers.get("set-cookie")!] : []);
  const pairs: string[] = [];
  for (const line of rawList) {
    const first = line.split(";")[0]?.trim();
    if (first && first.includes("=")) pairs.push(first);
  }
  return pairs.join("; ");
}

/** 流式限长，超时或取消也覆盖已收到响应头、仍在等待正文的阶段。 */
async function readLimitedBody(res: Response, maxBytes: number, signal: AbortSignal) {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const stop = () => { void reader.cancel().catch(() => undefined); };
  signal.addEventListener("abort", stop, { once: true });
  try {
    const decoder = new TextDecoder();
    let text = "";
    let remaining = maxBytes;
    while (remaining > 0) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      text += decoder.decode(value.subarray(0, remaining), { stream: true });
      remaining -= value.byteLength;
    }
    return text + decoder.decode();
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
  }
}

export type HttpSubmitDeps = {
  assess?: typeof assessDiscoverability;
  fetchImpl?: typeof fetch;
  model?: typeof callJsonModel;
  timeoutMs?: number;
  cancelled?: () => boolean;
  signal?: AbortSignal;
};

export type HttpSubmitResult = {
  status: "completed" | "degraded";
  outcome?: "live" | "submitted" | "uncertain";
  reason: string;
  durationMs: number;
};

/**
 * L1 纯 HTTP 极速直调提交器（0 浏览器、0.5~2s/条，支持 50~100 并发）：
 * - 优先消费后台预生成正文（0ms 等 LLM）；
 * - GET 获取实时 Cookie 与隐藏字段/CSRF token（检测到验证码/WAF 立即无损降级至 L2 Ego）；
 * - 发送前持久化提交意图，捕获明确拒绝后降级回 Ego 浏览器，结果未知时仅核验；
 * - 2xx/302 确认后直接结单 live/submitted 并纳入公开核验。
 */
export async function runHttpDirectJob(
  store: LinkStore,
  job: Job,
  template: HttpSubmitTemplate,
  deps: HttpSubmitDeps = {},
): Promise<HttpSubmitResult> {
  const t0 = performance.now();
  const fetchFn = deps.fetchImpl ?? proxyFetch;
  const timeoutMs = deps.timeoutMs ?? 10_000;
  const cancelled = () => deps.cancelled?.() || deps.signal?.aborted;
  const ensureActive = () => {
    if (cancelled()) throw new DOMException("任务已取消", "AbortError");
  };
  const requestSignal = (controller: AbortController) =>
    deps.signal ? AbortSignal.any([controller.signal, deps.signal]) : controller.signal;
  ensureActive();
  const site = store.getSite(job.sourceHost);
  const project = store.getJobProject(job.id);
  if (!site || !project) {
    store.requeueFromHttpDegrade(job.id, "缺少站点或项目资料");
    return { status: "degraded", reason: "缺少站点或项目资料", durationMs: performance.now() - t0 };
  }

  const degrade = (reason: string, penalizeTemplate = true, confirmedRejected = false): HttpSubmitResult => {
    ensureActive();
    if (penalizeTemplate) store.recordHttpTemplateOutcome(site.sourceHost, false);
    store.requeueFromHttpDegrade(job.id, reason, confirmedRejected ? { confirmedRejected: true } : undefined);
    return { status: "degraded", reason, durationMs: Math.round(performance.now() - t0) };
  };

  if (isNoiseNetworkUrl(template.endpointUrl)) {
    store.recordHttpTemplateOutcome(site.sourceHost, false);
    store.recordHttpTemplateOutcome(site.sourceHost, false);
    return degrade(`模板命中同域埋点/反爬噪声接口（${template.endpointUrl}），已自动禁用并转交浏览器处理`, false);
  }

  // Existing templates may have recorded a demo or an account-scoped draft ID as a fixed field.
  // Browser review owns these cases; never put a project URL into a video control or reuse a saved draft ID.
  const isDraftField = (name: string) => /^(?:draft|listing|submission)[_-]?(?:id|token|key)$/i.test(name);
  const fieldNames = [...Object.keys(template.fieldMap), ...Object.keys(template.staticFields), ...template.hiddenFieldNames];
  if (fieldNames.some((name) => isDemoField(name) || isDraftField(name))) {
    return degrade("模板包含演示视频或已保存的草稿标识，转交浏览器核对当前项目后处理", false);
  }

  if (template.kind !== "wp_comment" && [...Object.keys(template.staticFields), ...template.hiddenFieldNames].some((name) => isDirectoryProductNameField(name))) {
    return degrade("模板把目录产品名记录为固定或隐藏字段，转交浏览器核对", false);
  }

  store.updateJob(job.id, { stage: `L1 HTTP 直调 (${template.kind})` });
  store.addEvent(job.id, `⚡ 启动 L1 纯 HTTP 直调（${template.method} ${template.endpointUrl}）`, "info");

  // 1. 拉取表单页实时 Cookie 与隐藏字段（如 WP comment_post_ID / CSRF nonce），同时做验证码/WAF 实时安全防线
  const landing = new URL(project.landingPageUrl);
  const landingHost = normalizeHost(project.landingPageUrl).host;
  const targetLinks = (html: string) => anchorsFromHtml(html, template.pageUrl).filter(({ href }) => {
    const url = new URL(href);
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    return (host === landingHost || host.endsWith("." + landingHost)) &&
      (landing.pathname === "/" || url.pathname.replace(/\/+$/, "") === landing.pathname.replace(/\/+$/, "")) &&
      [...landing.searchParams].every(([k, v]) => url.searchParams.getAll(k).includes(v));
  });
  let priorLinks: string[] | undefined;
  let cookieHeader = "";
  let liveHiddenFields: Record<string, string> = {};
  let pageTitle = site.title || site.sourceHost;
  let pageTextSnippet = pageTitle;
  const needsGetPage =
    template.kind === "wp_comment" ||
    template.kind === "html_form" ||
    template.hiddenFieldNames.length > 0;
  if (needsGetPage) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    const signal = requestSignal(ac);
    try {
      const getRes = await fetchFn(template.pageUrl, {
        method: "GET",
        headers: { "User-Agent": BROWSER_UA, Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8" },
        redirect: "follow",
        signal,
      });
      ensureActive();
      if (!getRes.ok) {
        void getRes.body?.cancel().catch(() => undefined);
        return degrade(`表单页 GET 返回 HTTP ${getRes.status}`);
      }
      cookieHeader = collectCookieHeader(getRes);
      const html = await readLimitedBody(getRes, 300_000, signal);
      ensureActive();
      priorLinks = targetLinks(html).map((a) => a.href);
      if (CAPTCHA_OR_WAF_HTML_RE.test(html)) {
        return degrade("表单页出现人机验证或 WAF 挑战，转交 Ego 浏览器处理");
      }
      liveHiddenFields = extractHiddenFieldsFromHtml(html, template.hiddenFieldNames);
      const titleM = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
      if (titleM?.[1]) pageTitle = decodeHtmlEntity(titleM[1]).replace(/\s+/g, " ").trim().slice(0, 140);
      pageTextSnippet = html
        .replace(/<(script|style|noscript|svg)[^>]*>[\s\S]*?<\/\1>/gi, " ")
        .replace(/<[^>]+>/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 1600);
    } catch (err) {
      return degrade(`表单页 GET 失败：${err instanceof Error ? err.message.slice(0, 100) : String(err)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  // 2. 获取正文（优先 0ms 命中后台预生成缓存，未命中则现场单次调用非思考模型）
  const taskIdentity = createTaskIdentity(store.getAccount(site.entryUrl)?.note);
  const values = slotValues(project, taskIdentity.email, taskIdentity.displayName, taskIdentity.usernameHint);
  const needsContent = Object.values(template.fieldMap).includes("content");
  let contentEntry: { text: string; anchorText: string } | null = null;
  if (needsContent) {
    const prefetched = (
      job.content as {
        prefetchedTexts?: {
          targetLandingUrl?: string;
          generatedAt?: string;
          entries?: Array<{ key: string; text: string; anchorText: string }>;
        };
      } | null
    )?.prefetchedTexts;
    const hit =
      prefetched?.entries?.[0] &&
      (!prefetched.generatedAt || Date.now() - Date.parse(prefetched.generatedAt) < 6 * 3600_000) &&
      (!prefetched.targetLandingUrl || prefetched.targetLandingUrl.replace(/\/+$/, "") === project.landingPageUrl.replace(/\/+$/, ""))
        ? prefetched.entries[0]
        : null;
    if (hit) {
      contentEntry = { text: hit.text, anchorText: hit.anchorText };
      store.addEvent(job.id, "⚡ 命中后台预生成正文缓存（0ms 等待大模型）", "info");
    } else {
      try {
        const model = deps.model ?? callJsonModel;
        const boostLinks =
          site.linkType && /评论|留言|论坛|社区|comment|forum/i.test(site.linkType)
            ? store.pickBoostLinks(project.id, site.sourceHost, 3)
            : [];
        const generated = await generateReplayContent(
          model,
          project,
          {
            steps: [
              {
                op: "type",
                target: { tag: "textarea", name: "Comment", nth: 0 },
                slot: "content",
                contentKey: "c1",
                format: template.contentFormat,
              },
            ],
          },
          { url: template.pageUrl, title: pageTitle, text: pageTextSnippet },
          site.linkType,
          (usage) => store.recordUsage(job.id, usage),
          boostLinks,
        );
        const first = generated.get("c1") ?? [...generated.values()][0];
        if (!first) return degrade("正文生成返回空槽位", false);
        contentEntry = { text: first.text, anchorText: first.anchorText };
      } catch (err) {
        ensureActive();
        if (err instanceof ModelUnavailableError || err instanceof ModelServiceError) throw err;
        return degrade(`正文生成失败：${err instanceof Error ? err.message.slice(0, 100) : String(err)}`, false);
      }
    }
  }

  // 3. 拼装提交字段（先隐藏字段 → 静态字段 → 动态槽位）
  const payloadObj: Record<string, string> = { ...liveHiddenFields, ...template.staticFields };
  const hasDedicatedUrlField = Object.values(template.fieldMap).includes("landingUrl");
  for (const [fieldName, slot] of Object.entries(template.fieldMap)) {
    const verifiedSlot = template.kind !== "wp_comment" && isDirectoryProductNameField(fieldName) ? "projectName" : slot;
    switch (verifiedSlot) {
      case "email":
        payloadObj[fieldName] = values.email;
        break;
      case "contactEmail":
        payloadObj[fieldName] = values.contactEmail || values.email;
        break;
      case "displayName":
        payloadObj[fieldName] = values.displayName;
        break;
      case "landingUrl":
        payloadObj[fieldName] = values.landingUrl;
        break;
      case "projectName":
        payloadObj[fieldName] = values.projectName;
        break;
      case "username":
        payloadObj[fieldName] = values.username;
        break;
      case "title":
        payloadObj[fieldName] = project.name;
        break;
      case "content":
        if (contentEntry) {
          payloadObj[fieldName] = hasDedicatedUrlField
            ? contentEntry.text
            : composeContent(template.contentFormat, contentEntry.text, contentEntry.anchorText, project.landingPageUrl);
        }
        break;
    }
  }

  let bodyStr: string;
  const reqHeaders: Record<string, string> = {
    "User-Agent": BROWSER_UA,
    Referer: template.pageUrl,
    Origin: new URL(template.pageUrl).origin,
    Accept: template.payloadFormat === "json" ? "application/json, text/plain, */*" : "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  };
  if (cookieHeader) reqHeaders.Cookie = cookieHeader;
  if (template.payloadFormat === "json") {
    reqHeaders["Content-Type"] = "application/json";
    bodyStr = JSON.stringify(payloadObj);
  } else {
    reqHeaders["Content-Type"] = "application/x-www-form-urlencoded";
    bodyStr = new URLSearchParams(payloadObj).toString();
  }

  // 在持久化意图和发送请求之间不等待其他异步操作。取消与网络错误只在发送前允许退出。
  ensureActive();
  store.markSubmissionIntent(job.id);
  const ac = new AbortController();
  const signal = requestSignal(ac);
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  let status: number | undefined;
  let resultUrl = template.pageUrl;
  const jobContent = () => ({
    ...(job.content ?? {}), fields: payloadObj, httpDirect: true, httpStatus: status,
    ...(priorLinks?.length ? { httpPriorLinks: priorLinks } : {}),
  });
  const uncertain = (reason: string): HttpSubmitResult => {
    if (store.getJob(job.id)?.status === "running") {
      store.updateJob(job.id, {
        status: "uncertain", stage: "L1 结果不明 · 待核实", reason, resultUrl,
        nextCheckAt: new Date(Date.now() + 5 * 60_000).toISOString(),
        content: { ...jobContent(), verifyOnly: true },
      });
    }
    return { status: "completed", outcome: "uncertain", reason, durationMs: Math.round(performance.now() - t0) };
  };
  let locationHeader = "";
  let respBody = "";
  try {
    const res = await fetchFn(template.endpointUrl, {
      method: template.method, headers: reqHeaders, body: bodyStr, redirect: "manual", signal,
    });
    status = res.status;
    locationHeader = res.headers.get("location") || "";
    if (status >= 300 && status < 400) {
      void res.body?.cancel().catch(() => undefined);
    } else {
      respBody = await readLimitedBody(res, 200_000, signal);
    }
    signal.throwIfAborted();
    ensureActive();
  } catch (err) {
    return uncertain(cancelled() ? "发送后收到取消，保留提交意图，仅核验" :
      `HTTP 请求或读取响应失败，仅核验：${err instanceof Error ? err.message.slice(0, 100) : String(err)}`);
  } finally {
    clearTimeout(timer);
  }

  // 明确拒绝才允许降级。超时、服务端异常和无法确认用途的重定向均可能已经落库。
  // 模板、脚本、隐藏提示中可能预置成功和报错文案，不能用它们判断本次结果。
  const responsePage = extractHtmlTitleAndExcerpt(respBody);
  const receipt = squashText(responsePage.fullText);
  const intermediate = submissionPageReason({ url: template.endpointUrl, title: responsePage.pageTitle, text: receipt });
  if (status >= 200 && status < 300 && intermediate && intermediate !== SUBMISSION_RECEIPT) {
    return uncertain(`HTTP ${status} 返回${intermediate}，保留提交意图，仅核验正式公开页`);
  }
  const hintMatched = HTTP_SUCCESS_BODY_RE.test(receipt) ||
    template.successHints.some((hint) => {
      const text = squashText(hint);
      if (!text || text === "comment-") return false;
      return /^(?:success|submitted)$/.test(text) ? receipt === text : receipt.includes(text);
    });
  const rejected = HTTP_REJECT_BODY_RE.test(receipt);
  if (status >= 500 || status === 408 || status === 409 || /duplicate\s+comment/i.test(receipt)) {
    if (status >= 500) {
      store.recordHttpTemplateOutcome(site.sourceHost, false, { immediateDisable: true });
    } else if (!/duplicate\s+comment/i.test(receipt)) {
      store.recordHttpTemplateOutcome(site.sourceHost, false);
    }
    return uncertain(`HTTP ${status}，无法排除已提交，仅核验`);
  }
  // 200 页面可能同时包含已提交评论及下一条评论的验证码；仅明确拒绝文案可以撤销意图。
  const challenge = /^(?:just a moment|verify you are human|checking your browser)|captcha (?:verification )?(?:failed|invalid)/i.test(receipt);
  if (status >= 400 || (!hintMatched && (rejected || challenge))) {
    return degrade(`接口拒绝或校验拦截（HTTP ${status}）`, true, true);
  }
  if (locationHeader) {
    try {
      resultUrl = new URL(locationHeader, template.endpointUrl).href;
    } catch {
      return uncertain("返回了无效跳转地址，仅核验");
    }
  }
  const isRedirect = status >= 300 && status < 400;
  if (isRedirect && (!locationHeader || !/^https?:/i.test(resultUrl) ||
    /(?:^|[/?&=_-])(?:log-?in|sign-?in|error|403|404)(?:[/?&=_.#-]|$)/i.test(resultUrl) ||
    !/#comment-\d+|unapproved=\d+|moderation-hash=|thank|success|submitted/i.test(locationHeader))) {
    resultUrl = template.pageUrl;
    store.recordHttpTemplateOutcome(site.sourceHost, false);
    return uncertain(`HTTP ${status} 未确认提交成功，保留原页面待核验`);
  }

  // 仅当公开 GET 同时确认新增外链和本次正文时，才允许立即上线。
  // 响应里只有链接、隐藏预览、旧链接或没有提交前基线时，仍需后续独立核验。
  const newLink = priorLinks && targetLinks(respBody).find((a) => !priorLinks.includes(a.href));
  if (newLink && contentEntry && !isRedirect) {
    const verifyController = new AbortController();
    const verifySignal = requestSignal(verifyController);
    const verifyTimer = setTimeout(() => verifyController.abort(), timeoutMs);
    let published: LinkCheck | undefined;
    try {
      const page = await fetchFn(template.pageUrl, {
        method: "GET", headers: { "User-Agent": BROWSER_UA, Accept: "text/html" },
        redirect: "follow", signal: verifySignal,
      });
      const html = await readLimitedBody(page, 300_000, verifySignal);
      ensureActive();
      const match = page.ok && targetLinks(html).find((a) => a.href === newLink.href);
      const needle = squashText(contentEntry.text).slice(0, 48);
      if (match && needle.length >= 12) {
        const { pageTitle, fullText } = extractHtmlTitleAndExcerpt(html);
        const url = page.url || resultUrl;
        const reason = submissionPageReason({ url, title: pageTitle, text: fullText });
        if (reason && reason !== SUBMISSION_RECEIPT) return uncertain(`公开核验命中${reason}，仅复查正式公开页`);
        if (!reason && squashText(fullText).includes(needle)) {
          published = { found: true, checkedUrl: url, method: "http", href: match.href, rel: match.rel,
            anchorText: match.text, textFound: true, pageTitle, pageExcerpt: fullText.slice(0, 1800) };
          verifiedPages.set(published, { html, xRobotsTag: page.headers.get("x-robots-tag") });
        }
      }
    } catch {
      if (cancelled()) return uncertain("发送后收到取消，仅核验");
      // 临时公开核验失败，仍按原提交回执安排复查。
    } finally {
      clearTimeout(verifyTimer);
    }
    if (published) {
      const { checkedUrl: url, pageExcerpt: _omit, ...rest } = published;
      const rel = relKind(published.rel);
      const assess = deps.assess ?? (deps.fetchImpl ? undefined : assessDiscoverability);
      store.recordHttpTemplateOutcome(site.sourceHost, true);
      store.applySiteReport(site.sourceHost, { status: "workable", attributes: { auth: "none", captcha: "none", linkRel: rel } });
      const liveJob = store.updateJob(job.id, {
        status: "live", stage: "L1 直调已上线", reason: `公开页面已确认本次正文和新增 ${rel} 超链接`,
        resultUrl: url, linkRel: rel, nextCheckAt: null,
        content: { ...jobContent(), verification: { ...rest, checkedUrl: url },
          ...(assess ? { discoveryPendingAt: new Date().toISOString() } : {}) },
      });
      if (assess) schedulePublicPageAudit(store, liveJob, published, { assess, boostJudgeModel: deps.model });
      store.addEvent(job.id, `🚀 L1 HTTP 直调公开核验通过（${rel}）`, "info");
      return { status: "completed", outcome: "live", reason: `direct live (${rel})`, durationMs: Math.round(performance.now() - t0) };
    }
  }
  if (!isRedirect && !hintMatched) {
    store.recordHttpTemplateOutcome(site.sourceHost, false);
    return uncertain(`HTTP ${status} 无明确成功回执，仅核验`);
  }
  store.recordHttpTemplateOutcome(site.sourceHost, true);
  store.applySiteReport(site.sourceHost, { status: "workable", attributes: { auth: "none", captcha: "none" } });
  store.updateJob(job.id, {
    status: "submitted",
    stage: "L1 直调已提交 · 待核验",
    reason: `L1 纯 HTTP 直调提交成功（HTTP ${status}${locationHeader ? ` → ${resultUrl}` : ""}），等待公开核验`,
    resultUrl,
    nextCheckAt: new Date(Date.now() + 3 * 60_000).toISOString(),
    content: jobContent(),
  });
  store.addEvent(job.id, `✅ L1 HTTP 直调提交成功（HTTP ${status}，耗时 ${Math.round(performance.now() - t0)}ms）`, "info");
  return { status: "completed", outcome: "submitted", reason: `HTTP ${status}`, durationMs: Math.round(performance.now() - t0) };
}
