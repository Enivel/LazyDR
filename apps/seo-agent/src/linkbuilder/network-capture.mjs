/**
 * 提交接口抓包与脱敏摘要工具（纯 ESM，零外部依赖）：
 * - 供 Ego Lite（CDP Network 事件）与 Playwright 驱动共用；
 * - 提取点击提交后的非噪声 POST/AJAX 请求、HTTP 状态、响应摘要与表单字段名（绝不留存密码/令牌等值）；
 * - 生成精简模型回执与「### 提交接口记录」站点笔记，并评估后续能否直调接口。
 */

const NOISE_EXT_RE = /\.(?:css|js|mjs|cjs|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|eot|otf|map|mp4|webm|mp3|wav)(?:$|\?)/i;

const NOISE_HOST_RE =
  /(?:google-analytics\.com|googletagmanager\.com|analytics\.google\.com|region1\.google-analytics\.com|clarity\.ms|hotjar\.com|facebook\.com\/tr|connect\.facebook\.net|sentry\.io|ingest\.sentry\.io|doubleclick\.net|googlesyndication\.com|googleadservices\.com|challenges\.cloudflare\.com|google\.com\/recaptcha|recaptcha\.net|hcaptcha\.com|js\.stripe\.com|api\.stripe\.com|plausible\.io|umami\.is|posthog\.com|mixpanel\.com|amplitude\.com|segment\.io|intercom\.io|crisp\.chat|hub\.lazydr\.com|frog\.wix\.com|panorama\.wixapps\.net|stats\.wp\.com|pixel\.wp\.com|cloudflareinsights\.com|bam\.nr-data\.net|browser-intake-datadoghq\.com)/i;

/** 同域统计埋点、RUM 遥测、CSP 上报与反爬探针路径（不能当作业务提交回执，也不得沉淀为 HTTP 直提模板） */
const NOISE_PATH_RE =
  /(?:^|\/)(?:cdn-cgi\/(?:rum|challenge-platform|bm|trace|scripts)|services\/collector\/(?:raw|event)|api\/v\d+\/etclient|etclient|antibot|_vercel\/(?:insights|speed-insights)|csp-report|report-csp|rum|telemetry|beacon|analytics\/collect|log[-_]?event|event[-_]?track|track[-_]?event|pixel)(?:\/|$)/i;

const NOISE_RESOURCE_TYPE_RE = /^(?:Ping|Beacon|Image|Stylesheet|Script|Font|Media|Manifest|CSPViolationReport|Preflight)$/i;

const SENSITIVE_QUERY_RE = /^(?:token|key|api[_-]?key|secret|auth|password|passwd|pwd|code|sig|signature|session|sid|nonce|csrf|_token|email)$/i;
const CSRF_NAME_RE = /csrf|xsrf|nonce|_token|authenticity_token|__requestverificationtoken/i;
const CAPTCHA_FIELD_RE = /turnstile|recaptcha|h-captcha|hcaptcha|captcha/i;

const EMAIL_INLINE_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const SECRET_ASSIGN_RE = /(password|passwd|pwd|secret|token|otp|passcode|api[_-]?key|authorization)\s*[:=：]\s*["']?([^\s"',;}{]+)/gi;
const DIGIT_RUN_RE = /\d{6,}/g;

const MUTATING_METHOD_RE = /^(?:POST|PUT|PATCH)$/i;

/** 过滤静态资源、统计埋点、同域遥测/反爬路径、广告与验证码域名 */
export function isNoiseNetworkUrl(rawUrl) {
  const raw = String(rawUrl || "").trim();
  if (!raw || !/^https?:\/\//i.test(raw)) return true;
  if (NOISE_HOST_RE.test(raw)) return true;
  try {
    const parsed = new URL(raw);
    if (NOISE_EXT_RE.test(parsed.pathname)) return true;
    if (NOISE_PATH_RE.test(parsed.pathname)) return true;
    return false;
  } catch {
    return true;
  }
}

/** 清理 URL 中的敏感查询参数，保留普通路由参数（如 action=tb_tougao） */
export function sanitizeEndpointUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    for (const key of [...u.searchParams.keys()]) {
      if (SENSITIVE_QUERY_RE.test(key)) {
        u.searchParams.set(key, "[已脱敏]");
      }
    }
    return `${u.origin}${u.pathname}${u.search}`.slice(0, 180);
  } catch {
    return String(rawUrl || "").slice(0, 180);
  }
}

export function detectPayloadFormat(contentType, postData) {
  const ct = String(contentType || "").toLowerCase();
  const body = String(postData || "").trim();
  if (ct.includes("application/json") || body.startsWith("{") || body.startsWith("[")) return "json";
  if (ct.includes("multipart/form-data") || body.includes("Content-Disposition: form-data")) return "multipart";
  if (ct.includes("application/x-www-form-urlencoded")) return "form";
  if (body && /^[^=\s&]+=[^&]*(?:&[^=\s&]+=[^&]*)*$/.test(body.slice(0, 300))) return "form";
  return "unknown";
}

/**
 * 仅提取请求载荷中的字段键名及安全特征，绝不保留用户输入或凭据原文。
 * @param {string | null | undefined} postData
 * @param {string | null | undefined} contentType
 */
export function extractRequestFieldKeys(postData, contentType) {
  const body = String(postData || "");
  if (!body.trim()) {
    return { fieldKeys: [], hasCsrfOrNonce: false, hasCaptchaField: false };
  }
  const format = detectPayloadFormat(contentType, body);
  const rawKeys = [];

  if (format === "json") {
    try {
      const parsed = JSON.parse(body);
      const collectObj = (obj, prefix = "") => {
        if (!obj || typeof obj !== "object") return;
        if (Array.isArray(obj)) {
          if (obj[0] && typeof obj[0] === "object") collectObj(obj[0], prefix);
          return;
        }
        for (const [k, v] of Object.entries(obj)) {
          const full = prefix ? `${prefix}.${k}` : k;
          rawKeys.push(full);
          if (v && typeof v === "object" && !Array.isArray(v) && full.length < 28) {
            collectObj(v, full);
          }
        }
      };
      collectObj(parsed);
    } catch {
      /* ignore malformed JSON */
    }
  } else if (format === "form") {
    try {
      const params = new URLSearchParams(body);
      for (const k of params.keys()) rawKeys.push(k);
    } catch {
      /* ignore */
    }
  } else if (format === "multipart") {
    const re = /name="([^"]{1,60})"/gi;
    let m;
    while ((m = re.exec(body)) && rawKeys.length < 30) {
      rawKeys.push(m[1]);
    }
  }

  let hasCsrfOrNonce = false;
  let hasCaptchaField = false;
  const fieldKeys = [];
  for (const rawKey of rawKeys) {
    const k = String(rawKey || "").trim();
    if (!k) continue;
    if (CSRF_NAME_RE.test(k)) hasCsrfOrNonce = true;
    if (CAPTCHA_FIELD_RE.test(k)) hasCaptchaField = true;
    if (k.length <= 40 && !fieldKeys.includes(k)) {
      fieldKeys.push(k);
    }
    if (fieldKeys.length >= 12) break;
  }

  return { fieldKeys, hasCsrfOrNonce, hasCaptchaField };
}

function redactText(raw, maxLen = 220) {
  return String(raw || "")
    .replace(EMAIL_INLINE_RE, "[邮箱]")
    .replace(SECRET_ASSIGN_RE, "$1:[已脱敏]")
    .replace(DIGIT_RUN_RE, "[数字]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

/** 清理并压缩响应正文，去除 HTML 标签与脚本，脱敏邮箱/令牌/长数字 */
export function sanitizeResponsePreview(rawBody, mimeType = "") {
  const raw = String(rawBody || "").trim();
  if (!raw) return "";
  const mt = String(mimeType || "").toLowerCase();
  if (mt.includes("json") || raw.startsWith("{") || raw.startsWith("[")) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const picked = {};
        const priorityKeys = [
          "ok", "success", "status", "code", "err", "error", "msg", "message",
          "detail", "reason", "id", "url", "href", "link", "redirect", "slug", "status_text",
        ];
        for (const k of priorityKeys) {
          if (k in parsed && parsed[k] !== undefined) picked[k] = parsed[k];
        }
        const candidate = Object.keys(picked).length > 0 ? JSON.stringify(picked) : JSON.stringify(parsed);
        return redactText(candidate, 220);
      }
      return redactText(JSON.stringify(parsed), 220);
    } catch {
      return redactText(raw, 220);
    }
  }
  if (mt.includes("html") || /<\/?[a-z][\s\S]*>/i.test(raw)) {
    const stripped = raw
      .replace(/<script\b[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[\s\S]*?<\/style>/gi, " ")
      .replace(/<[^>]+>/g, " ");
    return redactText(stripped, 220);
  }
  return redactText(raw, 220);
}

function endpointDisplayPath(sanitizedUrl) {
  try {
    const u = new URL(sanitizedUrl);
    return `${u.pathname}${u.search}`.slice(0, 100);
  } catch {
    return String(sanitizedUrl || "").slice(0, 100);
  }
}

export function endpointHostPath(sanitizedUrl) {
  try {
    const u = new URL(sanitizedUrl);
    return `${u.hostname.toLowerCase()}${u.pathname}${u.search}`.slice(0, 120);
  } catch {
    return String(sanitizedUrl || "").slice(0, 120);
  }
}

function headerLookup(headers, targetName) {
  if (!headers || typeof headers !== "object") return "";
  const lower = targetName.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (String(k).toLowerCase() === lower) return String(v || "");
  }
  return "";
}

/**
 * 解析 Ego Lite `page.events()` 返回的 CDP Network 事件，按 `requestId` 聚合出点击提交期间的候选提交请求。
 * @param {Array<{ method?: string; params?: Record<string, any> }>} events
 */
export function parseCdpSubmitRequests(events) {
  const byId = new Map();
  for (const ev of Array.isArray(events) ? events : []) {
    const methodName = ev?.method;
    const params = ev?.params;
    const reqId = params?.requestId;
    if (!methodName || !reqId) continue;

    if (methodName === "Network.requestWillBeSent") {
      const req = params.request;
      if (!req?.url) continue;
      const httpMethod = String(req.method || "GET").toUpperCase();
      const resourceType = String(params.type || "");
      if (NOISE_RESOURCE_TYPE_RE.test(resourceType)) continue;
      const isInteresting = MUTATING_METHOD_RE.test(httpMethod) || resourceType === "XHR" || resourceType === "Fetch";
      if (!isInteresting || isNoiseNetworkUrl(req.url)) continue;

      const contentType = headerLookup(req.headers, "content-type");
      const postData = typeof req.postData === "string" ? req.postData : "";
      const extracted = extractRequestFieldKeys(postData, contentType);
      byId.set(reqId, {
        requestId: reqId,
        method: httpMethod,
        url: sanitizeEndpointUrl(req.url),
        resourceType: resourceType || "Other",
        payloadFormat: MUTATING_METHOD_RE.test(httpMethod) ? detectPayloadFormat(contentType, postData) : "unknown",
        fieldKeys: extracted.fieldKeys,
        hasCsrfOrNonce: extracted.hasCsrfOrNonce,
        hasCaptchaField: extracted.hasCaptchaField,
        status: null,
        mimeType: "",
        state: "pending",
        errorText: "",
        responsePreview: "",
        fetchBodyEligible: false,
      });
    } else if (methodName === "Network.responseReceived") {
      const item = byId.get(reqId);
      if (!item) continue;
      const resp = params.response;
      item.status = typeof resp?.status === "number" ? resp.status : null;
      item.mimeType = String(resp?.mimeType || "");
      if (item.status !== null) {
        item.state = item.status >= 400 ? "error" : "ok";
      }
    } else if (methodName === "Network.loadingFinished") {
      const item = byId.get(reqId);
      if (!item) continue;
      if (item.state === "pending" && item.status !== null) {
        item.state = item.status >= 400 ? "error" : "ok";
      }
      const mt = item.mimeType.toLowerCase();
      item.fetchBodyEligible =
        item.state !== "pending" &&
        (mt.includes("json") ||
          mt.includes("text/plain") ||
          mt.includes("xml") ||
          (mt.includes("html") && (item.resourceType === "XHR" || item.resourceType === "Fetch" || MUTATING_METHOD_RE.test(item.method))));
    } else if (methodName === "Network.loadingFailed") {
      const item = byId.get(reqId);
      if (!item) continue;
      item.state = "error";
      item.errorText = redactText(params.errorText || "请求失败", 80);
      item.fetchBodyEligible = false;
    }
  }

  return sortAndCapCapturedRequests([...byId.values()]);
}

export function sortAndCapCapturedRequests(list) {
  return [...list]
    .sort((a, b) => {
      const aMut = MUTATING_METHOD_RE.test(a.method) ? 0 : 1;
      const bMut = MUTATING_METHOD_RE.test(b.method) ? 0 : 1;
      return aMut - bMut;
    })
    .slice(0, 5);
}

/** 面向模型上下文与日志的精简接口回执描述 */
export function summarizeSubmitNetworkForModel(requests) {
  const list = Array.isArray(requests) ? requests : [];
  if (!list.length) {
    return "点击后未捕获到 POST/AJAX 提交请求（可能被前端表单校验或隐形人机验证拦截）";
  }
  const parts = [];
  for (const req of list.slice(0, 3)) {
    const path = endpointDisplayPath(req.url);
    if (req.state === "pending") {
      parts.push(`${req.method} ${path} → 挂起未返回(pending)`);
      continue;
    }
    if (req.errorText && req.status == null) {
      parts.push(`${req.method} ${path} → 失败(${req.errorText})`);
      continue;
    }
    const statusText = req.status != null ? String(req.status) : req.state;
    const preview = req.responsePreview ? ` ${req.responsePreview.slice(0, 140)}` : "";
    parts.push(`${req.method} ${path} → ${statusText}${preview}`);
  }
  return parts.join(" | ").slice(0, 320);
}

/** 生成写入站点笔记「### 提交接口记录」的单行脱敏摘要，含直调可行性评估 */
export function formatApiEndpointNote(req, opts = {}) {
  const key = `${req.method} ${endpointHostPath(req.url)}`;
  const fieldsText = req.fieldKeys?.length ? req.fieldKeys.slice(0, 8).join(",") : "未知/无";
  const receiptText =
    req.state === "pending"
      ? "挂起未返回"
      : `${req.status ?? req.state}${req.responsePreview ? ` ${req.responsePreview.slice(0, 90)}` : ""}`;

  let feasibility;
  if (req.hasCaptchaField || opts.captcha === "manual" || opts.captcha === "auto") {
    feasibility = "需过人机验证，不可离线直调";
  } else if (opts.auth && opts.auth !== "none" && opts.auth !== "unknown") {
    feasibility = req.hasCsrfOrNonce
      ? "需登录会话与动态令牌（已登录页内可 fetch 复用）"
      : "需登录会话（已登录页内可 fetch 复用）";
  } else if (req.hasCsrfOrNonce) {
    feasibility = "免登录但含动态 CSRF/Nonce（需先打开页面取令牌后 fetch）";
  } else if (req.state === "ok") {
    feasibility = "具备直接接口提交条件（免登录无验证码）";
  } else {
    feasibility = `待确认（状态 ${req.status ?? req.state}）`;
  }

  return `- [${key}] 格式: ${req.payloadFormat || "unknown"}；字段: ${fieldsText}；回执: ${receiptText}；直调评估: ${feasibility}`.slice(0, 320);
}
