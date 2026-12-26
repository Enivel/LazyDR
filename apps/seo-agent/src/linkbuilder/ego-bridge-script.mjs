/**
 * 运行在 `ego-browser nodejs` 内置 Node.js (ESM) 运行时中的常驻本地桥接服务。
 * 通过 127.0.0.1 随机端口 + 一次性随机 Token 接收 seo-agent 的 JSON-RPC 指令，
 * 将外链工作台的浏览器操作全部映射到 Ego Lite 原生 TaskSpace / Page / CDP 协议。
 *
 * 注意：脚本启动前由 ego-browser.ts 注入 `__BRIDGE_TOKEN__` 与 `__PROFILE_ID__` 占位符。
 */
const http = await import("node:http");
const fs = await import("node:fs");
const os = await import("node:os");
const path = await import("node:path");
const crypto = await import("node:crypto");

const POINTER_DIR = "__POINTER_DIR_URL__";
/** 坐标点击派发（失败不阻塞桥接启动，只有真正调用时才报错） */
const pointerLib = await import(`${POINTER_DIR}/input-dispatch.mjs`).catch(() => null);
const {
  parseEgoIframeSnapshot,
  findMatchingEgoRef,
  isNoiseIframeUrl,
  isCaptchaIframeUrl,
  detectCaptchaKindFromFrameUrl,
} = await import("__IFRAME_PARSER_URL__");
const { parseCdpSubmitRequests, sanitizeResponsePreview } = await import("__NETWORK_CAPTURE_URL__");
const { SUPPRESS_PERMISSION_PROMPTS_JS, isPermissionPromptError, reconcileSessionTabs, submissionContextScript } = await import("__EGO_GUARDS_URL__");
const { formatManagedSpaceName, inspectTaskSpaces, closeSpaceSafely } = await import("__WINDOW_REGISTRY_URL__");

const BRIDGE_TOKEN = "__BRIDGE_TOKEN__";
const PROFILE_ID = "__PROFILE_ID__";
const READY_FILE = "__READY_FILE__";
const BRIDGE_MODE = "__BRIDGE_MODE__";
const BRIDGE_TICKET_URL = "__BRIDGE_TICKET_URL__";
const BRIDGE_STATUS_FILE = "__BRIDGE_STATUS_FILE__";

// 防止单步异步监听（如文件选择器超时、断开管道等）产生未捕获异常导致整个桥接进程退出并丢失活跃会话
process.on("unhandledRejection", (reason) => {
  console.error("[ego-bridge] 忽略未捕获异步拒绝（保护活跃会话）：", reason instanceof Error ? reason.message : String(reason));
});
process.on("uncaughtException", (err) => {
  if (err && (err.code === "EPIPE" || err.code === "ECONNRESET" || err.code === "ERR_STREAM_DESTROYED")) return;
  console.error("[ego-bridge] 捕获未预期异常（保持桥接存活）：", err instanceof Error ? err.stack || err.message : String(err));
});

/** 收集页面可交互元素（分层扫描 + 穿透开放 Shadow DOM），给每个元素打上 data-lb-ref 标记 */
const COLLECT_JS = String.raw`(prefix, frameIndex) => {
  const customOptionSelector = ".select-kit-row,.select-kit-collection > li,[role=menuitemradio],[role=menuitemcheckbox],.chosen-results li.active-result,.select2-results__option,.ui-menu-item,.autocomplete-suggestion,.ant-select-item-option,.el-select-dropdown__item,.MuiAutocomplete-option,.MuiMenuItem-root,[data-radix-collection-item],[cmdk-item],*:not(summary)[role=listbox] > *,[role=menu] > *";
  const primarySelector = "input:not([type=hidden]):not([type=checkbox]):not([type=radio]),textarea,select,[contenteditable='true'],[contenteditable=''],[role=option],[role=menuitem]," + customOptionSelector + ",[role=textbox],[role=combobox],button[type=submit],input[type=submit]";
  const buttonSelector = "button,[role=button],summary";
  const choiceSelector = "input[type=checkbox],input[type=radio],[role=checkbox],[role=radio],[role=switch],[role=tab]";
  const secondarySelector = "a[href],[role=link]";
  const isVisible = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) return false;
    const s = getComputedStyle(el);
    return s.display !== "none" && s.visibility !== "hidden" && Number(s.opacity) !== 0;
  };
  const text = (v) => (v || "").replace(/\s+/g, " ").trim();
  const associatedLabel = (el) => {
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
  const labelFor = (el) => {
    const l = associatedLabel(el);
    if (l) return text(l.innerText);
    const aria = el.getAttribute("aria-label");
    if (aria) return text(aria);
    const by = el.getAttribute("aria-labelledby");
    if (by) return text(by.split(/\s+/).map((k) => document.getElementById(k)?.innerText || "").join(" "));
    const tagLower = (el.tagName || "").toLowerCase();
    const typeLower = (el.getAttribute("type") || "").toLowerCase();
    const isEditable =
      tagLower === "textarea" ||
      tagLower === "select" ||
      Boolean(el.isContentEditable) ||
      (tagLower === "input" && !["submit", "button", "reset"].includes(typeLower));
    if (isEditable) {
      // 输入型控件严禁用动态填入的 el.value / el.innerText 当名称，防止配方把上个项目的 URL 或正文录死成 target.name
      return text(el.getAttribute("title") || el.getAttribute("placeholder") || el.getAttribute("name") || el.id || "");
    }
    return text(el.getAttribute("title") || el.getAttribute("placeholder") || el.innerText || el.value || "");
  };
  const roots = [document];
  const walkRoots = (root) => {
    for (const node of root.querySelectorAll("*")) {
      if (node.shadowRoot && roots.length < 40) {
        roots.push(node.shadowRoot);
        walkRoots(node.shadowRoot);
      }
    }
  };
  walkRoots(document);
  for (const root of roots) {
    for (const old of root.querySelectorAll("[data-lb-ref]")) old.removeAttribute("data-lb-ref");
  }
  const seen = new Set();
  const out = [];
  let n = 0;
  let choiceCount = 0;
  const collectPass = (selector, maxPassCount) => {
    for (const root of roots) {
      for (const el of root.querySelectorAll(selector)) {
        if (n >= 400) return;
        if (maxPassCount && choiceCount >= maxPassCount && !(el.checked || el.getAttribute("aria-checked") === "true")) continue;
        if (seen.has(el)) continue;
        seen.add(el);
        const editableRoot = el.closest?.("[contenteditable='true']");
        if (editableRoot && editableRoot !== el) continue;
        const tag = el.tagName.toLowerCase();
        const type = (el.getAttribute("type") || "").toLowerCase();
        if (tag === "input" && type === "hidden") continue;
        const fileInput = tag === "input" && type === "file";
        const role = el.getAttribute("role");
        const choiceInput = (tag === "input" && (type === "radio" || type === "checkbox")) || role === "checkbox" || role === "radio" || role === "switch";
        if (!fileInput && !(choiceInput ? isChoiceVisible(el) : isVisible(el))) continue;
        if (maxPassCount) choiceCount++;
        let name = labelFor(el).slice(0, 120);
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
        if (!name && tag === "a" && !el.querySelector("img,svg")) continue;
        const ref = prefix + (++n);
        el.setAttribute("data-lb-ref", ref);
        const rect = el.getBoundingClientRect();
        const info = { ref, tag, name: name || (el.getAttribute("name") || el.getAttribute("id") || tag), frame: frameIndex };
        const rawFieldKey = text(el.getAttribute("name") || el.id || "");
        if (rawFieldKey) info.fieldKey = rawFieldKey.slice(0, 80);
        if (type) info.type = type;
        if (role === "menuitemradio" || role === "menuitemcheckbox") info.role = "option";
        else if (role) info.role = role;
        else if (el.matches?.(customOptionSelector)) info.role = "option";
        else if (el.matches?.(customOptionSelector)) info.role = "option";
        else if (el.getAttribute("aria-haspopup") === "listbox" || (tag === "button" && el.getAttribute("aria-expanded") !== null && el.getAttribute("role") !== "switch")) info.role = "combobox";
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
          if (type === "password") info.value = el.value ? "***" : "";
          else if (type === "checkbox" || type === "radio") {
            info.checked = Boolean(el.checked);
            info.value = String(el.checked);
          } else if (type === "file") {
            const count = el.files?.length || 0;
            if (count > 0) info.value = Array.from(el.files).map((f) => f.name).join(", ").slice(0, 120);
          } else if (el.value) info.value = el.value.slice(0, 200);
          if (el instanceof HTMLInputElement && el.maxLength > 0 && el.maxLength <= 128) info.maxLength = el.maxLength;
        } else if (choiceInput && el.getAttribute("aria-checked") !== null) {
          info.checked = el.getAttribute("aria-checked") === "true";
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
        if (el.closest?.("[role='dialog'], [aria-modal='true'], dialog[open], #POPUPS_ROOT, [data-hook*='login' i], [data-hook*='signup' i], [data-testid*='signUp' i], [data-testid*='login' i]")) {
          info.inModal = true;
        }
        out.push(info);
      }
    }
  };
  collectPass(primarySelector, 0);
  collectPass(buttonSelector, 0);
  collectPass(choiceSelector, 110);
  collectPass(secondarySelector, 0);
  return out;
}`;

/** 检测第三方可见交互式人机验证组件特征（排除隐形 reCAPTCHA v3 徽标与静默脚本，避免误报警） */
const DETECT_CAPTCHAS_JS = String.raw`() => {
  const found = new Set();
  const isBoxVisible = (el) => {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    if (r.width < 12 || r.height < 12) return false;
    const s = getComputedStyle(el);
    return s.display !== "none" && s.visibility !== "hidden" && Number(s.opacity) !== 0;
  };
  const hasSolvedToken = (sel) => {
    const el = document.querySelector(sel);
    return Boolean(el && String(el.value || "").trim().length > 10);
  };
  for (const frame of Array.from(document.querySelectorAll("iframe"))) {
    if (!isBoxVisible(frame)) continue;
    const src = (frame.getAttribute("src") || "").toLowerCase();
    const title = (frame.getAttribute("title") || "").toLowerCase();
    const isV2Anchor = src.includes("recaptcha/api2/anchor") || src.includes("recaptcha/enterprise/anchor") || src.includes("recaptcha/api2/bframe");
    if ((isV2Anchor || (title.includes("recaptcha") && !title.includes("badge") && frame.getBoundingClientRect().width >= 200)) && !hasSolvedToken("[name='g-recaptcha-response']")) {
      found.add("reCAPTCHA");
    }
    if ((src.includes("hcaptcha") || title.includes("hcaptcha")) && !hasSolvedToken("[name='h-captcha-response']")) found.add("hCaptcha");
    if ((src.includes("challenges.cloudflare.com") || src.includes("turnstile")) && !hasSolvedToken("input[name='cf-turnstile-response']")) found.add("Cloudflare Turnstile");
  }
  const v2Box = document.querySelector(".g-recaptcha:not([data-size='invisible']),[data-sitekey][class*='recaptcha']:not(.grecaptcha-badge)");
  if (!hasSolvedToken("[name='g-recaptcha-response']") && v2Box && isBoxVisible(v2Box)) found.add("reCAPTCHA");
  const hBox = document.querySelector(".h-captcha");
  if (!hasSolvedToken("[name='h-captcha-response']") && hBox && isBoxVisible(hBox)) found.add("hCaptcha");
  const cfInterstitial = document.querySelector("#challenge-running,#challenge-form");
  const cfBox = document.querySelector(".cf-turnstile:not([data-appearance='interaction-only']),[data-ts]:not([data-ts-failed])");
  if (!hasSolvedToken("input[name='cf-turnstile-response']") && (cfInterstitial || (cfBox && isBoxVisible(cfBox)))) {
    found.add("Cloudflare Turnstile");
  }
  return Array.from(found);
}`;

/** 自动清理 Google AdSense Vignette 全屏插屏广告遮罩，避免点击登录/提交按钮被劫持跳转到外部广告页 */
const DISMISS_GOOGLE_VIGNETTE_JS = String.raw`() => {
  let cleaned = false;
  const hideOverlay = (node) => {
    if (!node || !(node instanceof HTMLElement)) return;
    node.style.setProperty("display", "none", "important");
    node.style.setProperty("pointer-events", "none", "important");
    node.style.setProperty("visibility", "hidden", "important");
    cleaned = true;
  };
  for (const el of Array.from(document.querySelectorAll("ins.adsbygoogle[data-vignette-loaded='true'],div[id*='google_vignette'],iframe[id^='aswift_'],div[id^='aswift_']"))) {
    const r = el.getBoundingClientRect();
    const st = getComputedStyle(el);
    const isFullOverlay = (st.position === "fixed" || st.position === "absolute") && r.width >= innerWidth * 0.75 && r.height >= innerHeight * 0.75;
    if (el.matches?.("ins.adsbygoogle[data-vignette-loaded='true'],div[id*='google_vignette']") || isFullOverlay) {
      hideOverlay(el.tagName === "IFRAME" && el.parentElement?.id?.startsWith("aswift_") ? el.parentElement : el);
    }
  }
  if (location.hash === "#google_vignette") {
    try { history.replaceState(null, "", location.pathname + location.search); } catch {}
    if (document.documentElement) document.documentElement.style.overflow = "";
    if (document.body) document.body.style.overflow = "";
    cleaned = true;
  }
  return cleaned;
}`;

const COLLECT_VALIDATION_JS = String.raw`() => {
  const out = [];
  const text = (v) => (v || "").replace(/\s+/g, " ").trim();
  for (const el of Array.from(document.querySelectorAll("input,textarea,select"))) {
    if (el.type === "hidden" || el.disabled) continue;
    const invalidAttr = el.getAttribute("aria-invalid") === "true";
    const nativeMsg = typeof el.validationMessage === "string" && !el.validity?.valid ? text(el.validationMessage) : "";
    if (invalidAttr || nativeMsg) {
      const name = text(el.getAttribute("aria-label") || el.getAttribute("placeholder") || el.getAttribute("name") || el.id || el.tagName);
      out.push(((name ? name + ": " : "") + (nativeMsg || "invalid")).slice(0, 140));
    }
    if (out.length >= 6) break;
  }
  for (const alertEl of Array.from(document.querySelectorAll("[role='alert'],.error-message,.field-error,.invalid-feedback,[class*='error-text']"))) {
    if (out.length >= 10) break;
    const r = alertEl.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    const msg = text(alertEl.innerText);
    if (msg && msg.length >= 3 && msg.length <= 160 && !out.includes(msg)) out.push(msg);
  }
  return out;
}`;

/** 零成本 DOM 页面风控探测：检测 robots noindex（仅限非提交/登录/编辑中间页）与典型灰产/垃圾外链农场特征 */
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

/** 探测 Wix / Disqus 等懒加载评论区挂载状态 */
const PROBE_LAZY_COMMENTS_JS = String.raw`() => {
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

/** 查找页面真实评论/回复区强锚点并将其瞬时居中（避开顶部导航与纯数字统计徽标） */
const SCROLL_TO_COMMENT_ANCHOR_JS = String.raw`() => {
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
    'iframe[src*="disqus.com"]', 'iframe[src*="utteranc"]', 'iframe[src*="giscus"]', 'iframe[src*="facebook.com/plugins/comments"]',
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
}`;

/** 读取当前页面滚动进度，便于向模型如实回报是否到底 */
const SCROLL_PROGRESS_JS = String.raw`() => {
  const height = Math.max(document.documentElement?.scrollHeight ?? 0, document.body?.scrollHeight ?? 0, innerHeight);
  const y = Math.round(scrollY);
  const pct = Math.min(100, Math.round(((y + innerHeight) / Math.max(height, 1)) * 100));
  return { y, height, viewport: Math.round(innerHeight), pct };
}`;

/** 收集所有子 frame（扁平化 Page.getFrameTree） */
async function listChildFrames(page) {
  try {
    const { frameTree } = await page.cdp("Page.getFrameTree");
    const out = [];
    const walk = (node) => {
      for (const child of node.childFrames || []) {
        if (child?.frame?.id) out.push({ id: child.frame.id, url: child.frame.url || "" });
        walk(child);
      }
    };
    if (frameTree) walk(frameTree);
    return out;
  } catch {
    return [];
  }
}

/** 取子 frame 宿主 iframe 在页面上的尺寸（可穿透封闭 shadow root）；取不到时返回 null */
async function frameOwnerBox(page, frameId) {
  try {
    const owner = await page.cdp("DOM.getFrameOwner", { frameId });
    if (!owner?.backendNodeId) return null;
    const { model } = await page.cdp("DOM.getBoxModel", { backendNodeId: owner.backendNodeId });
    if (!model) return null;
    return { width: Number(model.width) || 0, height: Number(model.height) || 0 };
  } catch {
    return null;
  }
}

/** 在指定子 frame 的隔离执行上下文里执行 JS 表达式并返回反序列化后的值 */
async function evalInFrame(page, frameId, expression) {
  try {
    const { executionContextId } = await page.cdp("Page.createIsolatedWorld", { frameId, worldName: "seo_linkbuilder" });
    const res = await page.cdp("Runtime.evaluate", {
      contextId: executionContextId,
      expression: `JSON.stringify((() => { ${expression} })())`,
      returnByValue: true,
    });
    if (res?.exceptionDetails) return null;
    const raw = res?.result?.value;
    return typeof raw === "string" ? JSON.parse(raw) : raw ?? null;
  } catch {
    return null;
  }
}

/** 强制将页面上的 TinyMCE / CKEditor / SCEditor(MyBB) 及同源富文本 iframe 内容同步回关联的隐藏 <textarea>，并触发原生 input/change 校验更新 */
async function syncRichEditorsToForm(page) {
  await page.evaluate(() => {
    const writeTa = (ta, nextVal) => {
      if (!ta || !("value" in ta)) return;
      const proto = HTMLTextAreaElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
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
        if (tag === "br") return "\n";
        if (tag === "script" || tag === "style") return "";
        const inner = Array.from(node.childNodes).map(walk).join("");
        if (tag === "a") {
          const href = (node.getAttribute("href") || "").trim();
          const label = inner.trim() || href;
          return href ? `[url=${href}]${label}[/url]` : inner;
        }
        if (tag === "p" || tag === "div" || tag === "li") return inner ? `${inner}\n` : "";
        return inner;
      };
      return walk(root).replace(/\n{3,}/g, "\n\n").trim();
    };
    try {
      if (window.tinymce?.triggerSave) window.tinymce.triggerSave();
      if (Array.isArray(window.tinymce?.editors)) {
        for (const ed of window.tinymce.editors) {
          try {
            const fBody = ed?.getBody?.();
            const bodyHtml = fBody?.innerHTML ?? "";
            ed?.setDirty?.(true);
            ed?.save?.();
            const target = ed?.getElement?.() || (ed?.id ? document.getElementById(ed.id) : null);
            if (target && bodyNeedsSync(target, fBody)) {
              writeTa(target, bodyHtml);
            } else if (target) {
              target.setCustomValidity?.("");
              target.dispatchEvent(new Event("input", { bubbles: true }));
              target.dispatchEvent(new Event("change", { bubbles: true }));
            }
          } catch {}
        }
      }
      // 兜底：若存在紧挨着 .tox-tinymce / .mce-tinymce 的隐藏 textarea，直接从其同容器 iframe 同步内容
      for (const wrap of Array.from(document.querySelectorAll(".tox-tinymce,.mce-tinymce,.wp-editor-wrap"))) {
        const parent = wrap.parentElement;
        const ta = parent?.querySelector("textarea");
        const frame = wrap.querySelector("iframe") || parent?.querySelector("iframe");
        let fBody = null;
        try { fBody = frame?.contentDocument?.body ?? null; } catch {}
        if (ta && fBody && bodyNeedsSync(ta, fBody)) {
          writeTa(ta, fBody.innerHTML);
        }
      }
    } catch {}
    try {
      if (window.CKEDITOR?.instances) {
        for (const inst of Object.values(window.CKEDITOR.instances)) inst?.updateElement?.();
      }
    } catch {}
    // SCEditor（MyBB 等论坛常用）：优先调用实例 updateOriginal，若仍未同步则将 iframe 内容转 BBCode 写入隐藏 textarea
    try {
      for (const ta of Array.from(document.querySelectorAll("textarea"))) {
        try {
          window.sceditor?.instance?.(ta)?.updateOriginal?.();
        } catch {}
        try {
          window.jQuery?.(ta)?.sceditor?.("instance")?.updateOriginal?.();
        } catch {}
      }
      for (const wrap of Array.from(document.querySelectorAll(".sceditor-container"))) {
        const parent = wrap.parentElement;
        const ta = wrap.querySelector("textarea") || wrap.previousElementSibling?.matches?.("textarea") && wrap.previousElementSibling || parent?.querySelector("textarea");
        const frame = wrap.querySelector("iframe");
        let fBody = null;
        try { fBody = frame?.contentDocument?.body ?? null; } catch {}
        if (ta && fBody && bodyNeedsSync(ta, fBody)) {
          const bb = htmlToBbcode(fBody);
          if (bb) writeTa(ta, bb);
        }
      }
    } catch {}
    // 通用同源可编辑 iframe 兜底：同 <form> 内若存在已写入内容的可编辑 iframe 与空/未含链接的隐藏 textarea，主动回填
    try {
      for (const form of Array.from(document.querySelectorAll("form"))) {
        const hiddenTas = Array.from(form.querySelectorAll("textarea")).filter(isHiddenTextarea);
        if (!hiddenTas.length) continue;
        for (const frame of Array.from(form.querySelectorAll("iframe"))) {
          let fDoc = null;
          let fBody = null;
          try {
            fDoc = frame.contentDocument;
            fBody = fDoc?.body ?? null;
          } catch {}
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
  }).catch(() => undefined);
}

/** 轻量剪贴板互斥锁，防止并发任务同时调用 keyboard.paste 串味 */
let pasteChain = Promise.resolve();
function withPasteLock(fn) {
  const next = pasteChain.then(fn, fn);
  pasteChain = next.catch(() => undefined);
  return next;
}

function spaceOptions() {
  return PROFILE_ID ? { profileId: PROFILE_ID } : {};
}

function normalizeHostname(rawUrl) {
  try {
    return new URL(rawUrl).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return "";
  }
}

function squashText(t) {
  return String(t || "").replace(/\s+/g, " ").trim().toLowerCase();
}

/** 统一执行基于 Ego 原生 `@ref` 的操作：若并发 CDP 截图导致 Stale ref，自动刷新全页快照找回语义匹配的 `@ref` 后重试一次 */
async function runWithEgoRef(page, meta, fn) {
  try {
    return await fn(meta.egoRef);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!/stale ref/i.test(msg)) throw err;
    const rawSnap = await page.snapshot({ scope: "full_page" }).catch(() => "");
    const refreshed = findMatchingEgoRef(rawSnap, meta);
    if (!refreshed) throw err;
    meta.egoRef = refreshed;
    return await fn(refreshed);
  }
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function ensureNetworkEnabled(s, page) {
  const key = page?.targetId || page?.label || String(s.activeNum);
  if (s.netEnabledPages.has(key)) return;
  await page.cdp("Network.enable").catch(() => undefined);
  s.netEnabledPages.add(key);
}

/** 仅对当前自动化页面注入权限静默拒绝护栏（不改全局用户配置），防 notifications/push/geolocation 弹窗打断代理 */
async function ensurePageGuards(s, page) {
  if (!page) return;
  // 测试开关：会话创建时 pageGuards=false 就不注入「屏蔽权限弹窗」脚本（默认注入）
  if (s.pageGuards === false) return;
  const key = page?.targetId || page?.label || String(s.activeNum);
  if (s.guardedPages.has(key)) return;
  s.guardedPages.add(key);
  await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: SUPPRESS_PERMISSION_PROMPTS_JS }).catch(() => undefined);
  await page.evaluate(SUPPRESS_PERMISSION_PROMPTS_JS).catch(() => undefined);
}

/** 活跃任务会话表：sessionId -> { id, task, spaceId, kind, label, purpose, createdAt, pages, labelToNum, nextNum, activeNum, dialogs, frameMap, ... } */
const sessions = new Map();
/** 活跃临时空间表（核验 / 探活等短期空间）：spaceId -> { spaceId, kind, label, purpose, createdAt, task } */
const ephemeralSpaces = new Map();
/** 常驻并发窗口池（L2 单 Ego 极速池）：少量桌面窗口 × 每窗多个热 Tab，彻底消除每条任务开关窗口冷启动 */
const poolSpaces = new Map();
let poolSeq = 0;
let poolAllocChain = Promise.resolve();
const MAX_POOL_SPACES = Math.max(1, Math.min(4, Number(process.env.PUBLISH_EGO_POOL_SPACES || 2)));
const MAX_TABS_PER_POOL_SPACE = Math.max(1, Math.min(6, Number(process.env.PUBLISH_EGO_POOL_TABS || 4)));
const MAX_TOTAL_MANAGED_TABS = Math.max(4, Math.min(18, Number(process.env.PUBLISH_EGO_MAX_TABS || 12)));

function countManagedTabs() {
  let total = creatingSpacesCount;
  for (const pool of poolSpaces.values()) total += Math.max(1, pool.tabs.size);
  for (const s of sessions.values()) {
    if (!s.pooled) total += Math.max(1, s.pages.size);
  }
  total += ephemeralSpaces.size;
  return total;
}

/** CDP 重资源拦截列表：屏蔽音视频/字体/广告埋点（严禁匹配任何 Cloudflare/reCAPTCHA/hCaptcha 域名） */
const FAST_BLOCKED_MEDIA_AND_TRACKERS = [
  "*.mp4", "*.webm", "*.mp3", "*.wav", "*.ogg",
  "*.woff", "*.woff2", "*.ttf", "*.otf", "*.eot",
  "*google-analytics.com*", "*googletagmanager.com*", "*doubleclick.net*",
  "*googlesyndication.com*", "*googleadservices.com*", "*connect.facebook.net*",
  "*facebook.com/tr*", "*hotjar.com*", "*clarity.ms*", "*sentry.io*",
  "*mixpanel.com*", "*segment.io*", "*intercom.io*", "*crisp.chat*",
];
/** 仅在明确无验证码（attributes.captcha === "none"）的常规可发站上额外屏蔽静态图片加速加载 */
const FAST_BLOCKED_IMAGES = ["*.png", "*.jpg", "*.jpeg", "*.gif", "*.webp", "*.avif", "*.ico"];

async function applyFastResourceBlocking(page, { fastBlocking = true, blockImages = false } = {}) {
  const urls = fastBlocking
    ? (blockImages ? [...FAST_BLOCKED_MEDIA_AND_TRACKERS, ...FAST_BLOCKED_IMAGES] : FAST_BLOCKED_MEDIA_AND_TRACKERS)
    : [];
  await page.cdp("Network.enable").catch(() => undefined);
  await page.cdp("Network.setBlockedURLs", { urls }).catch(() => undefined);
}

let sessionSeq = 0;
let ephemeralSeq = 0;
let creatingSpacesCount = 0;
let manualLoginSpace = null;

function withPoolAllocLock(fn) {
  const next = poolAllocChain.then(fn, fn);
  poolAllocChain = next.catch(() => undefined);
  return next;
}

/** 从常驻窗口池租借一个热 Tab（空闲 Tab 复用优先，否则在未满窗口内 newPage，否则扩建新池窗口直到上限） */
async function acquirePooledTab(sessionId) {
  return await withPoolAllocLock(async () => {
    // 1. 优先复用已有池窗口里的空闲热 Tab
    for (const pool of poolSpaces.values()) {
      if (pool.handedOff) continue;
      for (const [label, tab] of pool.tabs.entries()) {
        if (!tab.busy) {
          tab.busy = true;
          tab.sessionId = sessionId;
          return { pool, label };
        }
      }
    }
    // 2. 在未满的池窗口内新增一个 Tab（严守全局受管标签硬上限）
    if (countManagedTabs() < MAX_TOTAL_MANAGED_TABS) {
      for (const pool of poolSpaces.values()) {
        if (pool.handedOff) continue;
        if (pool.tabs.size < MAX_TABS_PER_POOL_SPACE) {
          try {
            const newPage = await pool.task.newPage();
            const label = newPage.label;
            pool.tabs.set(label, { busy: true, sessionId });
            return { pool, label };
          } catch {
            // 若该池窗口已失效或触达单窗页预算，跳到下一个窗口
            pool.full = true;
          }
        }
      }
    }
    // 3. 尚未达到常驻窗口上限且未触达全局标签硬上限时新建一个池窗口
    if (poolSpaces.size < MAX_POOL_SPACES && countManagedTabs() < MAX_TOTAL_MANAGED_TABS) {
      const seq = ++poolSeq;
      const task = await createManagedTaskSpace("pool", `并发池`, seq);
      const pool = {
        spaceId: task.spaceId,
        seq,
        task,
        createdAt: Date.now(),
        handedOff: false,
        tabs: new Map([["p1", { busy: true, sessionId }]]),
      };
      poolSpaces.set(task.spaceId, pool);
      return { pool, label: "p1" };
    }
    return null;
  });
}

async function releasePooledTab(s) {
  const pool = s.poolSpace;
  const homeLabel = s.poolLabel;
  if (!pool || !homeLabel) return;
  // 关闭该会话在运行期间额外弹出的弹窗标签页，只保留归属池的母 Tab
  for (const label of [...s.pages.values()]) {
    if (label === homeLabel) continue;
    await pool.task.page(label).close().catch(() => undefined);
  }
  const tab = pool.tabs.get(homeLabel);
  if (!tab) return;
  try {
    const page = pool.task.page(homeLabel);
    await applyFastResourceBlocking(page, { fastBlocking: false, blockImages: false });
    await page.goto("about:blank", { waitUntil: "domcontentloaded", timeout: 5000 });
    tab.busy = false;
    tab.sessionId = null;
    if (s.handedOff) pool.handedOff = false;
  } catch {
    // 若该 Tab 或池窗口已损坏，摘除自愈
    pool.tabs.delete(homeLabel);
    if (pool.tabs.size === 0) {
      poolSpaces.delete(pool.spaceId);
      await closeSpaceById(pool.spaceId, pool.task).catch(() => undefined);
    }
  }
}

const egoSpaceApi = {
  listTaskSpaces: () => listTaskSpaces(),
  taskSpace: (id) => taskSpace(id),
  takeOverTaskSpace: (id) => takeOverTaskSpace(id),
  claimTaskSpace: (id) => claimTaskSpace(id),
};

async function createManagedTaskSpace(kind, label, seq) {
  if (closingAll) throw new Error("Ego 控制进程正在退出，无法创建新窗口");
  creatingSpacesCount += 1;
  try {
    const baseName = formatManagedSpaceName(kind, label, seq);
    try {
      return await taskSpace(baseName, spaceOptions());
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/EGO_TASK_SPACE_NAME_IN_USE|already exists|name.*in use/i.test(msg)) {
        const uniqueSuffix = `${seq ?? Date.now().toString(36).slice(-4)}-${Math.random().toString(36).slice(2, 5)}`;
        return await taskSpace(formatManagedSpaceName(kind, label, uniqueSuffix), spaceOptions());
      }
      throw err;
    }
  } finally {
    creatingSpacesCount = Math.max(0, creatingSpacesCount - 1);
  }
}

function getActiveSpaceRecords() {
  const map = new Map();
  for (const pool of poolSpaces.values()) {
    const busyCount = [...pool.tabs.values()].filter((t) => t.busy).length;
    map.set(pool.spaceId, {
      spaceId: pool.spaceId,
      sessionId: null,
      kind: "pool",
      label: `并发池 #${pool.seq}`,
      purpose: `复用标签 ${busyCount}/${pool.tabs.size}`,
      createdAt: pool.createdAt,
      handedOff: Boolean(pool.handedOff),
    });
  }
  for (const s of sessions.values()) {
    if (s.pooled) continue;
    map.set(s.spaceId, {
      spaceId: s.spaceId,
      sessionId: s.id,
      kind: s.kind || "task",
      label: s.label || "",
      purpose: s.purpose || null,
      createdAt: s.createdAt,
      handedOff: Boolean(s.handedOff),
    });
  }
  for (const ep of ephemeralSpaces.values()) {
    map.set(ep.spaceId, {
      spaceId: ep.spaceId,
      sessionId: null,
      kind: ep.kind || "probe",
      label: ep.label || "",
      purpose: ep.purpose || null,
      createdAt: ep.createdAt,
      handedOff: false,
    });
  }
  if (manualLoginSpace) {
    map.set(manualLoginSpace.spaceId, {
      spaceId: manualLoginSpace.spaceId,
      sessionId: null,
      kind: "login",
      label: "Google",
      purpose: "手动登录 Google",
      createdAt: manualLoginSpace.createdAt,
      handedOff: true,
    });
  }
  return map;
}

async function closeSpaceById(spaceId, taskHandle = null) {
  return await closeSpaceSafely(spaceId, egoSpaceApi, { taskHandle });
}

const perfStats = new Map();
/** 正在执行的桥接调用（诊断卡住时是哪个调用堵在前面） */
const inflight = new Map();
let inflightSeq = 0;
/** 桥接进程事件循环卡顿记录：区分「脚本自身计算卡死」和「在等 Ego 返回」 */
const lagEvents = [];
let lagLastTick = Date.now();
const lagTimer = setInterval(() => {
  const now = Date.now();
  const lag = now - lagLastTick - 1000;
  lagLastTick = now;
  if (lag > 1500) {
    lagEvents.push({
      at: new Date(now).toISOString(),
      lagMs: lag,
      inflight: [...inflight.values()].map((x) => ({ method: x.method, ageMs: now - x.at, url: x.url })),
    });
    if (lagEvents.length > 30) lagEvents.shift();
  }
}, 1000);
lagTimer?.unref?.();
/** 记录一段耗时并返回当前时间，便于链式打点 */
function perfMark(name, start) {
  const now = Date.now();
  const ms = now - start;
  const cur = perfStats.get(name) ?? { n: 0, total: 0, max: 0 };
  cur.n += 1;
  cur.total += ms;
  cur.max = Math.max(cur.max, ms);
  perfStats.set(name, cur);
  return now;
}

/** 本进程活跃窗口 + 其他控制进程上报的活跃窗口（只用于判定「正在使用、不可清理」） */
function activeRecordsWith(extraActive) {
  const map = getActiveSpaceRecords();
  for (const rec of Array.isArray(extraActive) ? extraActive : []) {
    const id = Number(rec?.spaceId);
    if (Number.isFinite(id) && !map.has(id)) map.set(id, { ...rec, spaceId: id });
  }
  return map;
}

async function waitCreatingIdle(maxWaitMs = 2500) {
  const deadline = Date.now() + maxWaitMs;
  while (creatingSpacesCount > 0 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 80));
  }
  return creatingSpacesCount === 0;
}

function requireSession(sessionId) {
  const s = sessions.get(sessionId);
  if (!s) throw new Error(`Ego 会话不存在或已关闭：${sessionId}`);
  return s;
}

/** 同步 TaskSpace 内标签页：独立会话自动 adopt 新弹出的未托管标签；常驻池会话严格隔离仅看自身归属标签，避免串扰同窗其他任务 */
async function syncTabs(s) {
  if (s.pooled) {
    // 池化会话的多 Tab 归属不同并发任务，仅维护自身 pages 映射，绝不抢占同窗其他任务的 Tab
    if (!s.pages.has(s.activeNum)) {
      s.activeNum = [...s.pages.keys()].at(-1) ?? 1;
    }
    return null;
  }
  return await reconcileSessionTabs(s, () => s.task.tabs(), {
    adopt: (page) => s.task.adopt(page),
    onNewPage: async (label) => {
      await ensurePageGuards(s, s.task.page(label));
    },
  });
}

function activePage(s) {
  const label = s.pages.get(s.activeNum) ?? [...s.pages.values()].at(-1);
  if (!label) throw new Error("浏览器标签页已全部关闭");
  return s.task.page(label);
}

/** 记录并自动确认页面同步弹窗（alert/confirm/prompt），避免阻塞后续操作 */
async function drainDialog(s, page, receipt) {
  const dialog = receipt?.dialog ?? (await page.info().catch(() => null))?.dialog;
  if (!dialog) return;
  const msg = `${dialog.type || "dialog"}: ${dialog.message || ""}`.slice(0, 300);
  s.dialogs.push(msg);
  await page.acceptDialog().catch(() => undefined);
}

/** 根据点击后的回执追踪新弹窗，切到新弹窗继续操作；自动拦截并关闭意外弹出的外部广告落地页 */
async function handlePopups(s, receipt, originHost = "") {
  const popups = receipt?.popups;
  if (Array.isArray(popups) && popups.length > 0) {
    let switched = false;
    for (const p of popups) {
      if (!p?.label) continue;
      const popupPage = s.task.page(p.label);
      const popupUrl = String(p.url || (await popupPage.url().catch(() => "")) || "");
      const popupHost = normalizeHostname(popupUrl);
      const isAdHijack =
        Boolean(popupUrl) &&
        popupHost !== originHost &&
        (/[?&](?:gclid|gad_source|gad_campaignid|gbraid|wbraid)=/i.test(popupUrl) ||
          /(?:^|\.)(?:googleadservices\.com|doubleclick\.net|googlesyndication\.com)$/i.test(popupHost));
      if (isAdHijack) {
        await popupPage.close().catch(() => undefined);
        continue;
      }
      if (!s.labelToNum.has(p.label)) {
        const num = s.nextNum++;
        s.pages.set(num, p.label);
        s.labelToNum.set(p.label, num);
        s.activeNum = num;
        await ensurePageGuards(s, popupPage);
        switched = true;
      } else {
        s.activeNum = s.labelToNum.get(p.label);
        switched = true;
      }
    }
    return switched;
  }
  return false;
}

async function settlePage(page, maxMs = 1200) {
  await page.waitForLoadState("domcontentloaded", { timeout: 8000 }).catch(() => undefined);
  if (maxMs <= 320) {
    await page.waitForTimeout(maxMs);
    return;
  }
  // 智能就绪：readyState 到达 complete 后给 220ms 微稳即刻返回，把常规点击/跳转从固定 1.2s 压到 ~0.25s
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    const ready = await page.evaluate(() => document.readyState === "complete").catch(() => false);
    if (ready) {
      await page.waitForTimeout(Math.min(220, Math.max(80, deadline - Date.now())));
      return;
    }
    await page.waitForTimeout(120);
  }
}

/** 检查主文档与子 frame 中是否已出现指向 landingHost 的已发布超链接（排除编辑器草稿、乐观渲染失败卡片与登录拦截态） */
async function findLinkInPage(page, landingUrl, exactLanding = false) {
  const host = normalizeHostname(landingUrl);
  if (!host) return null;
  const findScript = `
    if (document.body?.isContentEditable || document.designMode === "on") return null;
    const FAIL_RE = /unable to publish|failed to publish|could not post|error posting|try again or edit|unknown member|publishing\\.\\.\\.|posting\\.\\.\\.|submitting\\.\\.\\.|publication en cours|publicando\\.\\.\\.|wird veröffentlicht|发布失败|提交失败|正在发布/i;
    const AUTH_MODAL_RE = /sign up with google|sign in with google|already a member|log in to comment|sign up to comment|create an account/i;
    // 若顶层盖着可见的登录/注册拦截弹窗，说明提交被拦截，此时 DOM 里的乐观渲染卡片不算已发布
    const hasAuthModal = Array.from(document.querySelectorAll("[role='dialog'], [aria-modal='true'], [data-hook*='login' i], [data-hook*='signup' i], [data-testid*='signUp' i], [class*='modal' i]")).some((m) => {
      const s = getComputedStyle(m);
      if (s.display === "none" || s.visibility === "hidden" || Number(s.opacity) === 0) return false;
      const r = m.getBoundingClientRect();
      return r.width > 200 && r.height > 180 && AUTH_MODAL_RE.test(m.innerText || "");
    });
    if (hasAuthModal) return null;
    const targetPage = ${JSON.stringify(exactLanding ? landingUrl : null)};
    const matchesTarget = (u, host) => {
      if (u.hostname.toLowerCase().replace(/^www\\./, "") !== host) return false;
      if (!targetPage) return true;
      const wanted = new URL(targetPage);
      if (u.pathname.replace(/\\/+$/, "") !== wanted.pathname.replace(/\\/+$/, "")) return false;
      for (const [key, value] of wanted.searchParams) {
        if (!u.searchParams.getAll(key).includes(value)) return false;
      }
      return !wanted.hash || wanted.hash === u.hash;
    };
    const matchHrefHost = (rawHref, targetHost) => {
      try {
        const u = new URL(rawHref, location.href);
        if (matchesTarget(u, targetHost)) return true;
        for (const k of ["url", "u", "to", "target", "dest", "redirect", "link", "site", "goto", "href"]) {
          const val = u.searchParams.get(k);
          if (!val) continue;
          const candidates = [val];
          try { candidates.push(decodeURIComponent(val)); } catch {}
          if (/^[A-Za-z0-9+/=_-]{12,}$/.test(val)) {
            try { candidates.push(atob(val.replace(/-/g, "+").replace(/_/g, "/"))); } catch {}
          }
          for (const c of candidates) {
            try {
              const inner = new URL(/^https?:\\/\\//i.test(c) ? c : "https://" + c);
              if (matchesTarget(inner, targetHost)) return true;
            } catch {}
          }
        }
      } catch {}
      return false;
    };
    for (const a of Array.from(document.querySelectorAll("a[href]"))) {
      if (a.closest("[contenteditable='true'], [contenteditable='']")) continue;
      let matched = matchHrefHost(a.href, ${JSON.stringify(host)});
      if (!matched) {
        const dataTarget = a.getAttribute("data-url") || a.getAttribute("data-href") || a.getAttribute("data-target-url") || "";
        if (dataTarget) matched = matchHrefHost(dataTarget, ${JSON.stringify(host)});
      }
      if (!matched || !a.getClientRects().length || getComputedStyle(a).visibility === "hidden") continue;
      // 向上检查该链接所在的单条评论卡片（最多 6 层），遇到多评论列表容器立即停止，避免相邻他人旧评论的 Unknown member 误伤我们自己的已发布评论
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
      return { href: a.href, rel: a.getAttribute("rel") || "", text: (a.textContent || "").trim().slice(0, 120) };
    }
    return null;
  `;
  const mainHit = await page.evaluate(`(() => { ${findScript} })()`).catch(() => null);
  if (mainHit) return mainHit;
  const children = await listChildFrames(page);
  for (const frame of children) {
    const hit = await evalInFrame(page, frame.id, findScript);
    if (hit) return hit;
  }
  return null;
}

/**
 * 使用 Ego Lite (Chromium) 原生 CDP 一步直出高质量压缩截图（零外部依赖、跨 macOS/Windows）。
 * - 成果/诊断图默认 WebP(85)，相比 Retina PNG 体积缩小 90%+ 且文字锐利无噪点；
 * - 视觉大模型读图推荐 JPEG(85)，100% 兼容各类多模态网关；
 * - 支持 clip 矢量级高清局部裁切，并支持通过 60s 签名 URL 直接流式 PUT 到 R2（不占 DO 内存）。
 */
async function captureCompressedScreenshot(page, opts = {}) {
  const outputPath = opts.outputPath || null;
  const uploadUrl = opts.uploadUrl || null;
  const returnBase64 = Boolean(opts.returnBase64);
  const explicitFormat = opts.format ? String(opts.format).toLowerCase() : null;
  // 兼容本地旧调用方（如 inspector.ts 检查 PNG 魔数）：未显式指定格式且本地输出 .png 时保持 PNG
  const targetFormat = explicitFormat
    || (outputPath && !uploadUrl && /\.png$/i.test(outputPath) ? "png" : "webp");
  const quality = Math.max(30, Math.min(98, Number(opts.quality ?? (targetFormat === "webp" ? 85 : 85))));
  const maxWidth = Number(opts.maxWidth ?? 1440);

  let clip = null;
  if (opts.clip && typeof opts.clip === "object") {
    clip = {
      x: Math.max(0, Number(opts.clip.x) || 0),
      y: Math.max(0, Number(opts.clip.y) || 0),
      width: Math.max(1, Number(opts.clip.width) || 1),
      height: Math.max(1, Number(opts.clip.height) || 1),
      scale: Math.max(0.25, Math.min(4, Number(opts.clip.scale) || 1)),
    };
  } else if (targetFormat !== "png" && maxWidth > 0) {
    const vp = await page.evaluate(() => ({
      width: Math.max(1, window.innerWidth || document.documentElement?.clientWidth || 1280),
      height: Math.max(1, window.innerHeight || document.documentElement?.clientHeight || 800),
      dpr: window.devicePixelRatio || 1,
    })).catch(() => null);
    if (vp && vp.width * vp.dpr > maxWidth) {
      clip = {
        x: 0,
        y: 0,
        width: vp.width,
        height: vp.height,
        scale: Math.max(0.5, Math.min(1, maxWidth / vp.width)),
      };
    }
  }

  let actualFormat = targetFormat;
  let base64 = null;

  if (targetFormat === "png" && outputPath && !clip && !uploadUrl && !returnBase64) {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    await page.screenshot({ path: outputPath, fullPage: false }).catch(() => undefined);
    const exists = fs.existsSync(outputPath);
    const bytes = exists ? fs.statSync(outputPath).size : 0;
    return { saved: exists, format: "png", mimeType: "image/png", bytes };
  }

  const tryCdp = async (fmt) => {
    const params = {
      format: fmt,
      fromSurface: true,
      ...(fmt !== "png" ? { quality } : {}),
      ...(clip ? { clip } : {}),
    };
    const res = await page.cdp("Page.captureScreenshot", params).catch(() => null);
    return res && typeof res.data === "string" && res.data.length > 0 ? res.data : null;
  };

  base64 = await tryCdp(actualFormat);
  if (!base64 && actualFormat === "webp") {
    actualFormat = "jpeg";
    base64 = await tryCdp("jpeg");
  }
  if (!base64) {
    // 终极兜底：走原生 page.screenshot 写临时文件再读回
    const fallbackTmp = path.join(os.tmpdir(), `ego-shot-${crypto.randomUUID()}.png`);
    try {
      await page.screenshot({ path: fallbackTmp, fullPage: false }).catch(() => undefined);
      if (fs.existsSync(fallbackTmp)) {
        base64 = fs.readFileSync(fallbackTmp).toString("base64");
        actualFormat = "png";
      }
    } finally {
      try { fs.rmSync(fallbackTmp, { force: true }); } catch { /* ignore */ }
    }
  }

  if (!base64) return { saved: false, format: actualFormat, mimeType: `image/${actualFormat}`, bytes: 0 };
  const buf = Buffer.from(base64, "base64");
  const mimeType = actualFormat === "jpeg" ? "image/jpeg" : actualFormat === "webp" ? "image/webp" : "image/png";

  let uploaded = false;
  if (uploadUrl) {
    const putRes = await fetch(uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": mimeType },
      body: buf,
      signal: AbortSignal.timeout(30_000),
    });
    if (!putRes.ok) {
      throw new Error(`截图直传 R2 失败（HTTP ${putRes.status}）`);
    }
    uploaded = true;
  }
  if (outputPath) {
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, buf);
  }
  return {
    saved: Boolean(uploaded || (outputPath && fs.existsSync(outputPath)) || returnBase64),
    uploaded,
    format: actualFormat,
    mimeType,
    bytes: buf.length,
    ...(returnBase64 ? { dataBase64: base64 } : {}),
  };
}

/** 成果截图：在主文档或子 frame 里高亮指向 landingHost 的链接，支持本地压缩直传 R2 或本地写盘 */
async function captureLinkScreenshotOnPage(page, landingHost, outputPathOrOpts) {
  const isLegacyPath = typeof outputPathOrOpts === "string";
  const opts = isLegacyPath ? { outputPath: outputPathOrOpts } : (outputPathOrOpts || {});
  try {
    const host = String(landingHost || "").toLowerCase().replace(/^www\./, "");
    const highlightCode = `
      if (document.body?.isContentEditable || document.designMode === "on") return false;
      let target = null;
      for (const el of Array.from(document.querySelectorAll("a[href]"))) {
        if (el.closest("[contenteditable='true'], [contenteditable='']")) continue;
        try {
          if (new URL(el.href).hostname.toLowerCase().replace(/^www\\./, "") === ${JSON.stringify(host)}) {
            target = el;
            break;
          }
        } catch {}
      }
      if (!target) return false;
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
    `;
    const cleanupCode = `
      for (const el of Array.from(document.querySelectorAll("[data-__seo-highlight='1']"))) {
        el.style.outline = el.dataset.__seoPrevOutline || "";
        el.style.outlineOffset = el.dataset.__seoPrevOutlineOffset || "";
        el.style.backgroundColor = el.dataset.__seoPrevBg || "";
        el.style.borderRadius = el.dataset.__seoPrevRadius || "";
        delete el.dataset.__seoHighlight;
        delete el.dataset.__seoPrevOutline;
        delete el.dataset.__seoPrevOutlineOffset;
        delete el.dataset.__seoPrevBg;
        delete el.dataset.__seoPrevRadius;
      }
      return true;
    `;
    let highlightedFrameId = null;
    const matchedMain = await page.evaluate(`(() => { ${highlightCode} })()`).catch(() => false);
    if (!matchedMain) {
      const children = await listChildFrames(page);
      for (const frame of children) {
        const matched = await evalInFrame(page, frame.id, highlightCode);
        if (matched) {
          highlightedFrameId = frame.id;
          // 顺便尝试把对应 iframe 滚入主文档视口中央
          await page.evaluate((frameUrl) => {
            for (const f of Array.from(document.querySelectorAll("iframe"))) {
              if (!frameUrl || f.src === frameUrl || (f.src && frameUrl.includes(f.src))) {
                f.scrollIntoView({ behavior: "instant", block: "center" });
                break;
              }
            }
          }, frame.url).catch(() => undefined);
          break;
        }
      }
    }
    await page.waitForTimeout(250);
    const shot = await captureCompressedScreenshot(page, {
      outputPath: opts.outputPath,
      uploadUrl: opts.uploadUrl,
      format: opts.format ?? (opts.uploadUrl ? "webp" : undefined),
      quality: opts.quality ?? 85,
      maxWidth: opts.maxWidth ?? 1440,
      returnBase64: opts.returnBase64,
    });
    if (matchedMain) {
      await page.evaluate(`(() => { ${cleanupCode} })()`).catch(() => undefined);
    } else if (highlightedFrameId) {
      await evalInFrame(page, highlightedFrameId, cleanupCode);
    }
    return isLegacyPath ? Boolean(shot.saved) : shot;
  } catch {
    return isLegacyPath ? false : { saved: false, format: "webp", mimeType: "image/webp", bytes: 0 };
  }
}

/** 统计主文档与子 frame 中指定文本片段的出现次数 */
async function countTextsInPage(page, snippets) {
  if (!snippets.length) return [];
  const needles = snippets.map(squashText);
  const countScript = `
    const body = (document.body?.innerText || "").replace(/\\s+/g, " ").trim().toLowerCase();
    return ${JSON.stringify(needles)}.map((needle) => needle ? body.split(needle).length - 1 : 0);
  `;
  const total = new Array(needles.length).fill(0);
  const add = (arr) => {
    if (Array.isArray(arr)) arr.forEach((v, i) => { total[i] += Number(v) || 0; });
  };
  add(await page.evaluate(`(() => { ${countScript} })()`).catch(() => null));
  for (const frame of await listChildFrames(page)) {
    add(await evalInFrame(page, frame.id, countScript));
  }
  return total;
}

/** Google 登录检测与单步驱动逻辑（对齐 google-auth.ts 全部安全规则） */
const isGoogleUrl = (u) => { try { return new URL(u).hostname === "accounts.google.com"; } catch { return false; } };
const SENSITIVE_SCOPE = /\b(gmail|google drive|your drive|contacts|calendar|youtube|google photos|send email|delete|see, edit, create)\b|查看、修改|管理您的|云端硬盘|通讯录|日历/i;
const OAUTH_APP_ERROR_TEXT = /\b(redirect_uri_mismatch|invalid_client|unauthorized_client|unsupported_response_type|invalid_scope|deleted_client|org_internal|disallowed_useragent)\b|access\s+blocked:\s*(?:this\s+app['’]?s\s+request\s+is\s+invalid|.*has\s+not\s+completed\s+the\s+google\s+verification)|app\s+is\s+currently\s+being\s+tested|doesn['’]t\s+comply\s+with\s+google['’]s\s+oauth\s*2\.0\s+policy|此应用的请求无效|应用发送的请求无效|不符合\s*Google\s*的\s*OAuth|未完成\s*Google\s*验证|错误\s*400[:：]\s*[a-z_]+|error\s*400[:：]\s*[a-z_]+|error\s*401[:：]\s*(?:deleted_client|invalid_client)/i;
const BLOCKING_TEXT = /couldn['’]t sign you in|this browser or app may not be secure|verify it['’]s you|2-step verification|use your passkey|confirm your identity|无法登录|此浏览器或应用可能不安全|验证您的身份|两步验证|通行密钥/i;
const CONTINUE_RE = /^(continue|allow|confirm|i understand|next|继续|允许|确认|我了解|下一步)$/i;
const SIGNED_OUT_URL = /\/signin\/(v\d+\/)?identifier|\/v3\/signin\/identifier/;
const SIGNED_OUT_TEXT = /email or phone|forgot email|邮箱或电话|电子邮件地址或电话|忘记了电子邮件地址/i;
const CHALLENGE_URL = /\/signin\/(v\d+\/)?challenge\//i;

async function googleStepEgo(page, email) {
  await page.waitForLoadState("domcontentloaded", { timeout: 8000 }).catch(() => undefined);
  const url = await page.url().catch(() => "");
  const inspect = await page.evaluate((targetEmail) => {
    const isVis = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 2 && r.height > 2 && s.display !== "none" && s.visibility !== "hidden" && Number(s.opacity) !== 0;
    };
    const text = document.body?.innerText || "";
    const hasPassword = Array.from(document.querySelectorAll("input[type=password]")).some(isVis);
    const hasIdentifier = Array.from(document.querySelectorAll("input#identifierId, input[name=identifier], input[name=Email]")).some(isVis);
    const hasEmailInput = Array.from(document.querySelectorAll("input[type=email]")).some(isVis);
    const accounts = Array.from(document.querySelectorAll("[data-identifier], [data-email]")).filter(isVis).map((el) => ({
      email: (el.getAttribute("data-identifier") || el.getAttribute("data-email") || "").trim(),
      matched: !!targetEmail && (el.getAttribute("data-identifier") || el.getAttribute("data-email") || "").toLowerCase() === targetEmail.toLowerCase(),
    }));
    const buttons = Array.from(document.querySelectorAll("button, [role=button]")).filter(isVis).map((el) => (el.innerText || el.getAttribute("aria-label") || "").trim());
    return { text, hasPassword, hasIdentifier, hasEmailInput, accounts, buttons };
  }, email).catch(() => null);
  if (!inspect) return "waiting";
  if (CHALLENGE_URL.test(url)) {
    return { status: "needs_human", reason: "Google 要求额外身份验证（Passkey / 两步验证）。请点击“登录 Google”在 Ego Lite 中完成一次。" };
  }
  if (OAUTH_APP_ERROR_TEXT.test(inspect.text)) {
    const matched = inspect.text.match(OAUTH_APP_ERROR_TEXT)?.[0] ?? "OAuth 400";
    return {
      status: "failed",
      reason: `目标网站自身的 Google 登录配置损坏（${matched}），无法通过 Google 登录；请直接改用页面上的邮箱密码注册/登录（fill_password）`,
    };
  }
  if (BLOCKING_TEXT.test(inspect.text)) {
    return { status: "needs_human", reason: `Google 要求额外验证：${inspect.text.match(BLOCKING_TEXT)?.[0]}。请点击“登录 Google”在 Ego Lite 中完成一次。` };
  }
  if (inspect.hasPassword) {
    return { status: "needs_human", reason: "Google 要求重新输入密码。请点击“登录 Google”在 Ego Lite 中登录一次。" };
  }
  if (SIGNED_OUT_URL.test(url) || SIGNED_OUT_TEXT.test(inspect.text) || inspect.hasIdentifier) {
    return { status: "needs_human", signedOut: true, reason: `Ego Lite 没有登录 Google（页面在要求输入邮箱）。请点击顶部“登录 Google”，用 ${email} 登录一次后再重试。` };
  }
  // 匹配指定邮箱账号
  if (inspect.accounts.some((a) => a.matched)) {
    await page.click(`[data-identifier="${email}" i], [data-email="${email}" i]`, { timeout: 3000 }).catch(async () => {
      await page.evaluate((targetEmail) => {
        for (const el of Array.from(document.querySelectorAll("[data-identifier], [data-email]"))) {
          const val = (el.getAttribute("data-identifier") || el.getAttribute("data-email") || "").toLowerCase();
          if (val === targetEmail.toLowerCase()) { el.click(); break; }
        }
      }, email);
    });
    return "acted";
  }
  if (inspect.hasEmailInput) {
    return { status: "needs_human", reason: `Ego Lite 尚未登录 ${email}。请点击“登录 Google”完成一次登录。` };
  }
  if (/choose an account|选择账号|选择帐号/i.test(inspect.text)) {
    // 若只登录了唯一一个 Google 账号，直接选用它，避免因默认邮箱不同而卡死
    if (inspect.accounts.length === 1) {
      const onlyEmail = inspect.accounts[0].email;
      await page.click(`[data-identifier="${onlyEmail}"], [data-email="${onlyEmail}"]`, { timeout: 3000 }).catch(async () => {
        await page.evaluate(() => {
          const el = document.querySelector("[data-identifier], [data-email]");
          if (el) el.click();
        });
      });
      return "acted";
    }
    return { status: "needs_human", reason: `Google 账号列表中没有 ${email}` };
  }
  if (SENSITIVE_SCOPE.test(inspect.text) && /(wants|would like) (access|to access)|想要访问|请求访问/i.test(inspect.text)) {
    await page.evaluate(() => {
      for (const btn of Array.from(document.querySelectorAll("button, [role=button]"))) {
        if (/^(cancel|deny|取消|拒绝)$/i.test((btn.innerText || "").trim())) { btn.click(); break; }
      }
    }).catch(() => undefined);
    return { status: "blocked", blockCode: "oauth_scope_rejected", reason: "网站的 Google 授权要求访问邮件/云盘等额外权限，已拒绝" };
  }
  const continueBtn = inspect.buttons.find((b) => CONTINUE_RE.test(b));
  if (continueBtn) {
    await page.evaluate((btnText) => {
      for (const btn of Array.from(document.querySelectorAll("button, [role=button]"))) {
        if ((btn.innerText || btn.getAttribute("aria-label") || "").trim() === btnText) { btn.click(); break; }
      }
    }, continueBtn);
    return "acted";
  }
  return "waiting";
}

/** RPC 方法分发实现 */
const handlers = {
  async ping() {
    return { ok: true };
  },

  async hasGoogleSession() {
    // 复用已有会话中的任意页面，没有则临时建一个轻量空间读取 Cookie 后立刻关闭
    let tempTask = null;
    try {
      let page = null;
      const existing = [...sessions.values()][0];
      if (existing) {
        page = activePage(existing);
      } else {
        tempTask = await createManagedTaskSpace("probe", "Cookie", ++ephemeralSeq);
        ephemeralSpaces.set(tempTask.spaceId, {
          spaceId: tempTask.spaceId,
          kind: "probe",
          label: "Cookie",
          purpose: "检测 Google 登录态",
          createdAt: Date.now(),
          task: tempTask,
        });
        page = tempTask.page("p1");
      }
      const { cookies = [] } = await page.cdp("Network.getAllCookies");
      const nowSec = Date.now() / 1000;
      const authNames = new Set(["SID", "__Secure-1PSID", "__Secure-3PSID", "SAPISID", "__Secure-1PAPISID"]);
      const loggedIn = cookies.some((c) =>
        String(c.domain || "").includes("google.com") &&
        authNames.has(c.name) &&
        (!c.expires || c.expires < 0 || c.expires > nowSec)
      );
      return { loggedIn };
    } catch {
      return { loggedIn: false };
    } finally {
      if (tempTask) {
        ephemeralSpaces.delete(tempTask.spaceId);
        await closeSpaceById(tempTask.spaceId, tempTask).catch(() => undefined);
      }
    }
  },

  async checkGoogleSession() {
    const probe = await createManagedTaskSpace("probe", "Google", ++ephemeralSeq);
    ephemeralSpaces.set(probe.spaceId, {
      spaceId: probe.spaceId,
      kind: "probe",
      label: "Google",
      purpose: "校验 Google 账号页登录态",
      createdAt: Date.now(),
      task: probe,
    });
    try {
      const page = probe.page("p1");
      await page.goto("https://myaccount.google.com/", { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.waitForTimeout(1500);
      const url = await page.url().catch(() => "");
      const signedIn = normalizeHostname(url) === "myaccount.google.com";
      return { state: signedIn ? "ok" : "signed_out" };
    } finally {
      ephemeralSpaces.delete(probe.spaceId);
      await closeSpaceById(probe.spaceId, probe).catch(() => undefined);
    }
  },

  async openManualLogin({ url }) {
    if (manualLoginSpace != null) {
      const spaces = await listTaskSpaces().catch(() => []);
      if (spaces.some((s) => s.id === manualLoginSpace.spaceId)) {
        return { spaceId: manualLoginSpace.spaceId };
      }
      manualLoginSpace = null;
    }
    const task = await createManagedTaskSpace("login", "Google");
    manualLoginSpace = { spaceId: task.spaceId, createdAt: Date.now(), task };
    try {
      const page = task.page("p1");
      await page.goto(url || "https://accounts.google.com/", { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => undefined);
      await task.handOff();
      return { spaceId: task.spaceId };
    } catch (err) {
      manualLoginSpace = null;
      await closeSpaceById(task.spaceId, task).catch(() => undefined);
      throw err;
    }
  },

  async finishManualLogin() {
    if (manualLoginSpace != null) {
      const targetId = manualLoginSpace.spaceId;
      const targetTask = manualLoginSpace.task;
      manualLoginSpace = null;
      await closeSpaceById(targetId, targetTask).catch(() => undefined);
    }
    return await handlers.hasGoogleSession();
  },

  async "session.create"({ label, kind = "task", purpose = null, pooled = false, blockImages = false, fastBlocking = true, pageGuards = true }) {
    const seq = ++sessionSeq;
    const id = `ego-${seq}-${Date.now().toString(36)}`;
    const safeKind = ["task", "pool", "inspector", "profile", "verify", "login", "probe"].includes(kind) ? kind : "task";
    const safeLabel = String(label || id).slice(0, 40);
    const poolEnabled = Boolean(pooled) && safeKind === "task" && process.env.PUBLISH_EGO_POOL !== "false";
    let task;
    let homeLabel = "p1";
    let poolSpace = null;
    if (poolEnabled) {
      const leased = await acquirePooledTab(id).catch(() => null);
      if (leased) {
        poolSpace = leased.pool;
        task = leased.pool.task;
        homeLabel = leased.label;
      }
    }
    if (!task) {
      if (countManagedTabs() >= MAX_TOTAL_MANAGED_TABS) {
        throw new Error(`EGO_POOL_BUSY: 当前 Ego 并发标签已达安全上限 (${MAX_TOTAL_MANAGED_TABS})，拒绝继续开窗`);
      }
      task = await createManagedTaskSpace(safeKind, safeLabel, seq);
    }
    const pages = new Map([[1, homeLabel]]);
    const labelToNum = new Map([[homeLabel, 1]]);
    const sessionState = {
      id,
      task,
      spaceId: task.spaceId,
      kind: poolSpace ? "pool" : safeKind,
      label: safeLabel,
      purpose: purpose ? String(purpose).slice(0, 120) : null,
      createdAt: Date.now(),
      pooled: Boolean(poolSpace),
      poolSpace,
      poolLabel: poolSpace ? homeLabel : null,
      fastBlocking: Boolean(fastBlocking) && process.env.PUBLISH_FAST_BLOCK !== "false",
      pageGuards: pageGuards !== false,
      // 屏蔽图片会触发 Ego Lite 渲染进程崩溃（错误代码 11），仅在显式开启 PUBLISH_EGO_BLOCK_IMAGES=true 时生效
      blockImages: Boolean(blockImages) && process.env.PUBLISH_EGO_BLOCK_IMAGES === "true" && process.env.PUBLISH_FAST_BLOCK !== "false",
      pages,
      labelToNum,
      nextNum: 2,
      activeNum: 1,
      dialogs: [],
      frameMap: new Map(),
      netEnabledPages: new Set(),
      guardedPages: new Set(),
      handedOff: false,
      controlInterrupted: false,
      lastTabSyncAt: 0,
    };
    sessions.set(id, sessionState);
    try {
      const homePage = task.page(homeLabel);
      await ensurePageGuards(sessionState, homePage);
      if (sessionState.fastBlocking) {
        await applyFastResourceBlocking(homePage, {
          fastBlocking: true,
          blockImages: sessionState.blockImages,
        });
      }
    } catch (err) {
      sessions.delete(id);
      if (sessionState.pooled) {
        await releasePooledTab(sessionState).catch(() => undefined);
      } else {
        await closeSpaceById(task.spaceId, task).catch(() => undefined);
      }
      throw err;
    }
    return { sessionId: id, spaceId: task.spaceId, name: task.name, pooled: sessionState.pooled };
  },

  async "session.goto"({ sessionId, url }) {
    const s = requireSession(sessionId);
    let t0 = Date.now();
    await syncTabs(s);
    t0 = perfMark("goto.syncTabs", t0);
    const page = activePage(s);
    await ensureNetworkEnabled(s, page);
    t0 = perfMark("goto.ensureNetwork", t0);
    await ensurePageGuards(s, page);
    t0 = perfMark("goto.pageGuards", t0);
    if (s.fastBlocking) {
      await applyFastResourceBlocking(page, { fastBlocking: true, blockImages: s.blockImages });
    }
    t0 = perfMark("goto.fastBlocking", t0);
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 });
    t0 = perfMark("goto.navigate", t0);
    await settlePage(page);
    t0 = perfMark("goto.settle", t0);
    await page.cdp("Network.enable").catch(() => undefined);
    t0 = perfMark("goto.networkEnable", t0);
    await drainDialog(s, page);
    perfMark("goto.drainDialog", t0);
    return { url: await page.url() };
  },

  /** 诊断：当前正在执行的调用（按已等待时长排序）与最近的事件循环卡顿 */
  async "debug.state"() {
    const now = Date.now();
    return {
      inflight: [...inflight.values()].map((x) => ({ method: x.method, ageMs: now - x.at, sessionId: x.sessionId, url: x.url })).sort((a, b) => b.ageMs - a.ageMs).slice(0, 12),
      lagEvents: lagEvents.slice(-8),
      sessions: sessions.size,
    };
  },

  /** 诊断：桥接内部各步骤耗时统计（次数/平均/最大），reset=true 时读完清零 */
  async "debug.perf"({ reset = false } = {}) {
    const out = {};
    for (const [k, v] of perfStats) out[k] = { n: v.n, avg: Math.round(v.total / v.n), max: v.max };
    if (reset) perfStats.clear();
    return out;
  },

  async "session.snapshot"({ sessionId }) {
    const s = requireSession(sessionId);
    await syncTabs(s);
    const page = activePage(s);
    await drainDialog(s, page);
    await page.evaluate(`(${DISMISS_GOOGLE_VIGNETTE_JS})()`).catch(() => false);
    s.frameMap.clear();
    const elements = [];
    const mainEls = await page.evaluate(`(${COLLECT_JS})("e", 0)`).catch(() => []);
    if (Array.isArray(mainEls)) {
      for (const el of mainEls) {
        elements.push(el);
        s.frameMap.set(el.ref, { frameId: null, frameIndex: 0 });
      }
    }
    const allChildren = await listChildFrames(page);
    const children = allChildren
      .filter((frame) => {
        const isBlank = !frame.url || frame.url === "about:blank";
        return isBlank || !isNoiseIframeUrl(frame.url, { allowCaptcha: true });
      })
      .slice(0, 8);
    const frameCaptchaKinds = new Set();
    for (const frame of allChildren) {
      const kind = detectCaptchaKindFromFrameUrl(frame.url);
      if (kind) frameCaptchaKinds.add(kind);
    }
    const sameOriginFrameUrls = new Set();
    const sameOriginTexts = [];
    let failedChildFrame = false;
    let turnstileFrameSolved = false;
    const activeCaptchaFrames = new Set();
    let nextFrameIndex = 1;
    for (let i = 0; i < children.length; i++) {
      const frame = children[i];
      const isBlank = !frame.url || frame.url === "about:blank";
      const isCaptchaFrame = !isBlank && isCaptchaIframeUrl(frame.url);
      const captchaKind = !isBlank ? detectCaptchaKindFromFrameUrl(frame.url) : null;
      const curIdx = nextFrameIndex++;
      const prefix = `f${curIdx}e`;
      const frameEls = await evalInFrame(page, frame.id, `return (${COLLECT_JS})(${JSON.stringify(prefix)}, ${curIdx});`);
      if (Array.isArray(frameEls)) {
        const normUrl = String(frame.url || "").split("#")[0].replace(/\/+$/, "");
        if (normUrl && !isBlank) sameOriginFrameUrls.add(normUrl);
        for (const el of frameEls) {
          elements.push(el);
          s.frameMap.set(el.ref, { frameId: frame.id, frameIndex: curIdx });
        }
        if (isCaptchaFrame && frameEls.length === 0) {
          failedChildFrame = true;
        }
        if (!isBlank) {
          const fText = await evalInFrame(page, frame.id, `return (document.body?.innerText || "").replace(/\\n{3,}/g, "\\n\\n").trim().slice(0, 1600);`);
          const trimmedFText = typeof fText === "string" ? fText.trim() : "";
          const minLen = isCaptchaFrame ? 2 : 20;
          if (trimmedFText.length >= minLen) {
            sameOriginTexts.push(`[内嵌子框 ${normalizeHostname(frame.url) || "iframe"}]\n${trimmedFText}`);
          }
          if (captchaKind && (frameEls.length > 0 || trimmedFText.length >= 2)) {
            activeCaptchaFrames.add(captchaKind);
          }
          if (
            isCaptchaFrame &&
            captchaKind === "Cloudflare Turnstile" &&
            /\bsuccess!?\b|成功[！!]?|已验证|已驗證/i.test(trimmedFText) &&
            !/verify\s+you\s+are\s+human|验证您是|驗證您是|确认您是|確認您是/i.test(trimmedFText)
          ) {
            turnstileFrameSolved = true;
          }
        }
      } else if (!isBlank) {
        failedChildFrame = true;
        if (captchaKind) activeCaptchaFrames.add(captchaKind);
      }
    }
    const docIframeUrls = await page.evaluate(() =>
      Array.from(document.querySelectorAll("iframe")).map((f) => ({
        src: f.src || f.getAttribute("src") || "",
        w: f.getBoundingClientRect().width,
        h: f.getBoundingClientRect().height,
      })),
    ).catch(() => []);
    const hasUncapturedDocIframe = docIframeUrls.some((f) => {
      if (f.w <= 40 || f.h <= 40 || isNoiseIframeUrl(f.src, { allowCaptcha: true })) return false;
      const norm = String(f.src || "").split("#")[0].replace(/\/+$/, "");
      return !sameOriginFrameUrls.has(norm);
    });
    const mainBody = await page.evaluate(() => document.body?.innerText?.replace(/\n{3,}/g, "\n\n").trim() ?? "").catch(() => "");
    let text = mainBody.length > 7000 ? `${mainBody.slice(0, 4500)}\n…（中间省略 ${mainBody.length - 7000} 字）…\n${mainBody.slice(-2500)}` : mainBody;
    const domCaptchas = await page.evaluate(`(${DETECT_CAPTCHAS_JS})()`).catch(() => []);
    const solvedTokens = await page
      .evaluate(() => ({
        turnstile: Boolean((document.querySelector("input[name='cf-turnstile-response']")?.value || "").trim().length > 10),
        hcaptcha: Boolean((document.querySelector("[name='h-captcha-response']")?.value || "").trim().length > 10),
        recaptcha: Boolean((document.querySelector("[name='g-recaptcha-response']")?.value || "").trim().length > 10),
      }))
      .catch(() => ({ turnstile: false, hcaptcha: false, recaptcha: false }));
    const captchaSet = new Set(Array.isArray(domCaptchas) ? domCaptchas : []);
    for (const kind of activeCaptchaFrames) {
      if (kind === "Cloudflare Turnstile" && !solvedTokens.turnstile && !turnstileFrameSolved) captchaSet.add(kind);
      if (kind === "hCaptcha" && !solvedTokens.hcaptcha) captchaSet.add(kind);
      if (kind === "reCAPTCHA" && !solvedTokens.recaptcha) captchaSet.add(kind);
    }
    const validationHints = await page.evaluate(`(${COLLECT_VALIDATION_JS})()`).catch(() => []);
    const pageRisk = await page.evaluate(`(${DETECT_PAGE_RISK_JS})()`).catch(() => null);
    const scroll = await page.evaluate(() => ({
      y: Math.round(scrollY),
      height: Math.max(document.body?.scrollHeight ?? 0, innerHeight),
      viewport: innerHeight,
    })).catch(() => ({ y: 0, height: 900, viewport: 900 }));
    const tabsInfo = await Promise.all([...s.pages.entries()].map(async ([num, label]) => {
      const p = s.task.page(label);
      return {
        id: num,
        url: await p.url().catch(() => ""),
        title: (await p.title().catch(() => "")).slice(0, 80),
      };
    }));
    // 注意：必须在所有 page.cdp(...) 结束后再调用 page.snapshot()，否则 CDP 会使刚生成的 @ref 失效
    let iframeExtraText = sameOriginTexts.join("\n\n");
    if (failedChildFrame || hasUncapturedDocIframe) {
      const rawEgoSnap = await page.snapshot({ scope: "full_page" }).catch(() => "");
      if (rawEgoSnap) {
        const parsed = parseEgoIframeSnapshot(rawEgoSnap, {
          startFrameIndex: nextFrameIndex,
          skipUrls: sameOriginFrameUrls,
          maxElements: Math.max(20, 400 - elements.length),
          maxTextChars: 2600,
          allowCaptcha: true,
        });
        for (const el of parsed.elements) {
          elements.push(el);
        }
        for (const [k, meta] of parsed.metas.entries()) {
          s.frameMap.set(k, meta);
        }
        if (parsed.iframeText) {
          if (
            /\[内嵌子框 [^\]]*(?:cloudflare|turnstile)[^\]]*\][\s\S]*?(?:\bsuccess!?\b|成功[！!]?|已验证|已驗證)/i.test(parsed.iframeText) &&
            !/verify\s+you\s+are\s+human|验证您是|驗證您是|确认您是|確認您是/i.test(parsed.iframeText)
          ) {
            turnstileFrameSolved = true;
          }
          iframeExtraText = [iframeExtraText, parsed.iframeText].filter(Boolean).join("\n\n").slice(0, 2800);
        }
      }
    }
    if (turnstileFrameSolved) {
      captchaSet.delete("Cloudflare Turnstile");
    }
    // 恢复旧逻辑：页面里有 Cloudflare Turnstile 验证子框就算有验证码。
    // 新版 Cloudflare 全屏验证页把复选框放在封闭的 shadow root + 跨域子框里，子框内读不到任何元素和文字，
    // 上面「子框里读得到内容才算」的条件永远不满足，导致验证页认不出来、系统不自动点验证框。
    // 这里按子框在页面上的实际尺寸判断：可见的验证框（宽高都 > 40px）才算，隐形 / interaction-only 的 0 尺寸子框不算；
    // 已拿到通过令牌或子框显示成功时照旧不算。
    if (!captchaSet.has("Cloudflare Turnstile") && !solvedTokens.turnstile && !turnstileFrameSolved && frameCaptchaKinds.has("Cloudflare Turnstile")) {
      for (const frame of allChildren) {
        if (detectCaptchaKindFromFrameUrl(frame.url) !== "Cloudflare Turnstile") continue;
        const box = await frameOwnerBox(page, frame.id);
        if (!box || (box.width > 40 && box.height > 40)) {
          captchaSet.add("Cloudflare Turnstile");
          break;
        }
      }
    }
    const captchas = Array.from(captchaSet);
    if (iframeExtraText) {
      text = text ? `${text}\n\n${iframeExtraText}` : iframeExtraText;
    }
    const dialogs = s.dialogs.splice(0);
    return {
      url: await page.url().catch(() => ""),
      title: await page.title().catch(() => ""),
      text,
      elements,
      pages: tabsInfo,
      activePage: s.activeNum,
      scroll,
      dialogs,
      captchas: Array.isArray(captchas) ? captchas : [],
      ...(Array.isArray(validationHints) && validationHints.length ? { validationHints } : {}),
      ...(pageRisk && typeof pageRisk === "object" ? { pageRisk } : {}),
    };
  },

  async "session.click"({ sessionId, ref }) {
    const s = requireSession(sessionId);
    const page = activePage(s);
    await drainDialog(s, page);
    await page.evaluate(`(${DISMISS_GOOGLE_VIGNETTE_JS})()`).catch(() => false);
    const beforeHost = normalizeHostname(await page.url().catch(() => ""));
    const submitting = s.nextClickIsSubmit;
    s.nextClickIsSubmit = false;
    const safeToRetry = async (err) => {
      if (!submitting) return true;
      if (/stale ref|intercepts pointer events|not visible|not enabled/i.test(String(err))) return true;
      return page.evaluate("window.__lbSubmissionProbe?.dispatched === false").catch(() => false);
    };
    const sel = `[data-lb-ref="${ref}"]`;
    const meta = s.frameMap.get(ref);
    if (!meta?.frameId && !meta?.egoRef) {
      const center = await page.evaluate((selector) => {
        const el = document.querySelector(selector);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
      }, sel).catch(() => null);
      if (center) s.lastPointer = center;
    }
    let receipt = null;
    if (meta?.egoRef) {
      receipt = await runWithEgoRef(page, meta, async (egoRef) => {
        try {
          return await page.click(egoRef, { timeout: 10_000, label: "click iframe element" });
        } catch (err) {
          if (isPermissionPromptError(err) || !await safeToRetry(err)) throw err;
          return await page.click(egoRef, { force: true, timeout: 6000, label: "force click iframe element" });
        }
      });
    } else {
      try {
        receipt = await page.click(sel, { timeout: 10_000, label: "click page element" });
      } catch (firstErr) {
        if (isPermissionPromptError(firstErr) || !await safeToRetry(firstErr)) throw firstErr;
        try {
          receipt = await page.click(sel, { force: true, timeout: 6000, label: "force click element" });
        } catch (err) {
          if (isPermissionPromptError(err) || !await safeToRetry(err)) throw err;
          if (meta?.frameId) {
            const ok = await evalInFrame(page, meta.frameId, `const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.scrollIntoView({ block: "center" }); const lbl = el.id ? document.querySelector('label[for="' + CSS.escape(el.id) + '"]') : el.closest("label"); if (lbl && el.getBoundingClientRect().width < 2) lbl.click(); else el.click(); return true;`);
            if (!ok) throw err;
          } else {
            const ok = await page.evaluate((selector) => {
              const el = document.querySelector(selector);
              if (!el) return false;
              el.scrollIntoView({ block: "center" });
              const lbl = el.id ? document.querySelector('label[for="' + CSS.escape(el.id) + '"]') : el.closest("label");
              if (lbl && el.getBoundingClientRect().width < 2) lbl.click();
              else el.click();
              return true;
            }, sel).catch(() => false);
            if (!ok) throw err;
          }
        }
      }
    }
    await drainDialog(s, page, receipt);
    // 自定义下拉/combobox（如 Discourse select-kit / InSided / Radix）若点击外层容器后仍保持 aria-expanded="false" 且未挂载可见选项，尝试点内层触发器或键盘展开
    if (!meta?.frameId && !meta?.egoRef) {
      const comboboxState = await page.evaluate((selector) => {
        const el = document.querySelector(selector);
        if (!el) return null;
        const isDropdownTrigger =
          el.matches?.('[role="combobox"], [aria-haspopup="listbox"], [aria-haspopup="menu"], summary.select-kit-header, .select-kit-header') ||
          Boolean(el.closest?.(".select-kit-header"));
        if (!isDropdownTrigger) return null;
        const expanded = el.getAttribute("aria-expanded") === "true" || el.closest?.("details")?.hasAttribute("open");
        const hasVisibleOptions = Array.from(
          document.querySelectorAll('[role="option"], [role="menuitem"], .select-kit-row, .select-kit-collection > li, [data-radix-collection-item], [cmdk-item]'),
        ).some((opt) => {
          const r = opt.getBoundingClientRect();
          const st = getComputedStyle(opt);
          return r.width > 4 && r.height > 4 && st.display !== "none" && st.visibility !== "hidden";
        });
        if (expanded || hasVisibleOptions) return { collapsed: false };
        const inner = el.querySelector("input, button, [role='button'], .select-kit-header-wrapper");
        if (inner && inner !== el) {
          inner.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
          inner.click?.();
        }
        const focusTarget = el.querySelector("input") || el;
        focusTarget.focus?.();
        return { collapsed: true, tag: (el.tagName || "").toLowerCase() };
      }, sel).catch(() => null);
      if (comboboxState?.collapsed) {
        await page.waitForTimeout(160);
        const stillCollapsed = await page.evaluate((selector) => {
          const el = document.querySelector(selector);
          if (!el) return false;
          if (el.getAttribute("aria-expanded") === "true" || el.closest?.("details")?.hasAttribute("open")) return false;
          return !Array.from(
            document.querySelectorAll('[role="option"], [role="menuitem"], .select-kit-row, .select-kit-collection > li, [data-radix-collection-item], [cmdk-item]'),
          ).some((opt) => {
            const r = opt.getBoundingClientRect();
            const st = getComputedStyle(opt);
            return r.width > 4 && r.height > 4 && st.display !== "none" && st.visibility !== "hidden";
          });
        }, sel).catch(() => false);
        if (stillCollapsed) {
          await page.keyboard.press(comboboxState.tag === "summary" ? "Enter" : "ArrowDown").catch(() => undefined);
          await page.waitForTimeout(220);
        }
      }
    }
    const hadPopup = await handlePopups(s, receipt, beforeHost);
    if (!hadPopup) await syncTabs(s);
    await settlePage(activePage(s));
    return { url: await activePage(s).url().catch(() => "") };
  },

  /** 原始输入事件转发（实时画面接管用）：鼠标/滚轮/键盘/文本 */
  async "session.input"({ sessionId, events }) {
    const s = requireSession(sessionId);
    if (s.handedOff) throw new Error("当前已切到桌面浏览器窗口，请先切回网页实时操作");
    const page = activePage(s);
    let sent = 0;
    for (const ev of Array.isArray(events) ? events : []) {
      try {
        if (ev.kind === "mouse") {
          const params = { type: ev.type, x: Math.round(Number(ev.x) || 0), y: Math.round(Number(ev.y) || 0), buttons: Number(ev.buttons) || 0, modifiers: Number(ev.modifiers) || 0 };
          if (ev.type === "mousePressed" || ev.type === "mouseReleased") { params.button = ev.button || "left"; params.clickCount = Number(ev.clickCount) || 1; }
          if (ev.type === "mouseWheel") { params.deltaX = Number(ev.deltaX) || 0; params.deltaY = Number(ev.deltaY) || 0; }
          await page.cdp("Input.dispatchMouseEvent", params);
          if (ev.type !== "mouseMoved") s.lastPointer = { x: params.x, y: params.y };
          if (ev.type === "mouseReleased") s.lastTabSyncAt = 0;
        } else if (ev.kind === "key") {
          await page.cdp("Input.dispatchKeyEvent", {
            type: ev.type, key: ev.key, code: ev.code,
            windowsVirtualKeyCode: Number(ev.keyCode) || 0, nativeVirtualKeyCode: Number(ev.keyCode) || 0,
            modifiers: Number(ev.modifiers) || 0,
            ...(ev.text ? { text: ev.text, unmodifiedText: ev.text } : {}),
          });
          if (ev.key === "Enter") s.lastTabSyncAt = 0;
        } else if (ev.kind === "text" && ev.text) {
          await page.cdp("Input.insertText", { text: String(ev.text) });
        }
        sent++;
      } catch { /* 单条失败不影响其余 */ }
    }
    return { sent };
  },

  /** 当前页 JPEG 帧（实时画面用；指针移动期间复用上一帧避免抢占 CDP 通道导致轨迹跳帧） */
  /** 调试：只执行快照里的某一步，用来二分定位哪一步会干扰 Cloudflare 验证（仅本机调试接口使用） */
  async "session.debugSnapshotPart"({ sessionId, part }) {
    const s = requireSession(sessionId);
    const page = activePage(s);
    switch (part) {
      case "sync": await syncTabs(s); return "ok";
      case "drain": await drainDialog(s, page); return "ok";
      case "vignette": return await page.evaluate(`(${DISMISS_GOOGLE_VIGNETTE_JS})()`);
      case "collect": { const r = await page.evaluate(`(${COLLECT_JS})("e", 0)`); return Array.isArray(r) ? r.length : r; }
      case "frames": return (await listChildFrames(page)).length;
      case "iframes": return await page.evaluate(() => document.querySelectorAll("iframe").length);
      case "body": return (await page.evaluate(() => document.body?.innerText ?? "")).length;
      case "detect": return await page.evaluate(`(${DETECT_CAPTCHAS_JS})()`);
      case "validation": return await page.evaluate(`(${COLLECT_VALIDATION_JS})()`);
      case "tabs": return await Promise.all([...s.pages.entries()].map(async ([, label]) => { const p = s.task.page(label); return [await p.url().catch(() => ""), await p.title().catch(() => "")]; }));
      case "egosnap": return String(await page.snapshot({ scope: "full_page" }).catch((e) => "ERR " + e.message)).length;
      default: throw new Error("unknown part");
    }
  },

  /** 调试：在当前页执行一条原始 CDP 命令（仅本机调试接口使用） */
  async "session.debugCdp"({ sessionId, method, params = {} }) {
    const s = requireSession(sessionId);
    const page = activePage(s);
    return await page.cdp(String(method), params || {});
  },

  async "session.frameJpeg"({ sessionId, quality = 55 }) {
    const s = requireSession(sessionId);
    if (s.handedOff) throw new Error("当前已切到桌面浏览器窗口，请先切回网页实时操作");
    if ((s.mutingCapture || 0) > 0 && s.lastJpegData) {
      return { data: s.lastJpegData };
    }
    if (Date.now() - (s.lastTabSyncAt || 0) > 4000) {
      s.lastTabSyncAt = Date.now();
      await syncTabs(s).catch(() => undefined);
    }
    const page = activePage(s);
    const q = Number(quality) || 55;
    let shot = null;
    try {
      shot = await page.cdp("Page.captureScreenshot", { format: "jpeg", quality: q, fromSurface: true, optimizeForSpeed: true });
    } catch {
      shot = await page.cdp("Page.captureScreenshot", { format: "jpeg", quality: q, fromSurface: true });
    }
    if (shot?.data) s.lastJpegData = shot.data;
    return { data: shot?.data ?? "" };
  },

  /** 按坐标派发一次点击（路径规划 + 内核派发），移动期间自动挂起实时画面抓帧防卡顿 */
  async "session.pointerClick"({ sessionId, x, y, button = "left", wander = false }) {
    const s = requireSession(sessionId);
    const page = activePage(s);
    if (!pointerLib) throw new Error("指针派发模块不可用（检查 UI_POINTER_DIR）");
    const tx = Math.round(Number(x));
    const ty = Math.round(Number(y));
    if (!Number.isFinite(tx) || !Number.isFinite(ty)) throw new Error("坐标无效");
    const res = await pointerLib.clickAt(page, { x: tx, y: ty }, {
      from: s.lastPointer || undefined,
      mode: "pipeline",
      inFlight: 12,
      button,
      wander: Boolean(wander),
      pauseCapture: () => { s.mutingCapture = (s.mutingCapture || 0) + 1; },
      resumeCapture: () => { s.mutingCapture = Math.max(0, (s.mutingCapture || 0) - 1); },
    });
    s.lastPointer = res.landedAt;
    await settlePage(page);
    return { landedAt: res.landedAt, points: res.path.length, hz: res.move.effectiveHz, elapsedMs: res.totalElapsedMs, wander: res.wander ?? null };
  },

  async "session.type"({ sessionId, ref, text }) {
    const s = requireSession(sessionId);
    const page = activePage(s);
    const sel = `[data-lb-ref="${ref}"]`;
    const meta = s.frameMap.get(ref);
    if (!meta?.frameId && !meta?.egoRef) {
      const center = await page.evaluate((selector) => {
        const el = document.querySelector(selector);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 ? { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } : null;
      }, sel).catch(() => null);
      if (center) s.lastPointer = center;
    }
    if (meta?.egoRef) {
      await runWithEgoRef(page, meta, async (egoRef) => {
        try {
          await page.fill(egoRef, text, { timeout: 10_000 });
          return;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/stale ref/i.test(msg)) throw err;
        }
        await page.click(egoRef, { timeout: 8000, label: "focus iframe field" });
        await page.keyboard.press("ControlOrMeta+a").catch(() => undefined);
        await page.keyboard.press("Backspace").catch(() => undefined);
        await page.keyboard.insertText(text);
      });
      await syncRichEditorsToForm(page);
      return { ok: true };
    }
    if (meta?.frameId) {
      await evalInFrame(
        page,
        meta.frameId,
        `
          const el = document.querySelector(${JSON.stringify(sel)});
          if (!el) throw new Error("子框内找不到目标输入元素");
          el.focus?.();
          if (el.isContentEditable || el.tagName === "BODY") {
            el.innerText = ${JSON.stringify(text)};
          } else if ("value" in el) {
            const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
            const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
            if (setter) setter.call(el, ${JSON.stringify(text)});
            else el.value = ${JSON.stringify(text)};
          }
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
          return true;
        `,
      );
      await syncRichEditorsToForm(page);
      return { ok: true };
    }
    const isRich = !meta?.frameId && await page.evaluate((selector) => {
      const el = document.querySelector(selector);
      return Boolean(el && el.isContentEditable);
    }, sel).catch(() => false);

    if (!isRich) {
      try {
        await page.fill(sel, text, { timeout: 10_000 });
        return { ok: true };
      } catch { /* fall through to keyboard insert */ }
    }
    if (isRich && text.length > 48) {
      await withPasteLock(async () => {
        await page.click(sel, { timeout: 8000, label: "focus rich editor" }).catch(() => page.click(sel, { force: true, timeout: 5000 }));
        await page.keyboard.press("ControlOrMeta+a").catch(() => undefined);
        await page.keyboard.press("Backspace").catch(() => undefined);
        await page.keyboard.paste({ text });
        await page.waitForTimeout(220);
      });
      await syncRichEditorsToForm(page);
      return { ok: true };
    }
    try {
      await page.click(sel, { timeout: 8000, label: "focus input field" });
    } catch {
      await page.click(sel, { force: true, timeout: 5000 }).catch(() => undefined);
    }
    await page.keyboard.press("ControlOrMeta+a").catch(() => undefined);
    await page.keyboard.press("Backspace").catch(() => undefined);
    await page.keyboard.insertText(text);
    // 校验写入；若自定义组件仍未拿到值则用 DOM 赋值兜底
    if (!meta?.frameId) {
      await page.evaluate(({ selector, value }) => {
        const el = document.querySelector(selector);
        if (!el) return;
        const current = el.isContentEditable ? (el.innerText || "").trim() : ("value" in el ? String(el.value || "").trim() : "");
        if (current) return;
        if (el.isContentEditable) {
          el.textContent = value;
        } else if ("value" in el) {
          const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
          if (setter) setter.call(el, value);
          else el.value = value;
        }
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
      }, { selector: sel, value: text }).catch(() => undefined);
    }
    return { ok: true };
  },

  async "session.insertLinkedHtml"({ sessionId, ref, html, plain, landingUrl }) {
    const s = requireSession(sessionId);
    const page = activePage(s);
    const sel = `[data-lb-ref="${ref}"]`;
    const host = normalizeHostname(landingUrl);

    const hasAnchor = async () => {
      // 若文章本身无外链（纯养号干货文），只要编辑器已有正文内容即视为写入成功
      if (!host) {
        return await page.evaluate((selector) => {
          const el = document.querySelector(selector);
          const text = el ? (el.isContentEditable ? el.innerText : el.value || el.textContent || "") : "";
          return text.trim().length > 10;
        }, sel).catch(() => true);
      }
      const checkCode = `
        for (const a of Array.from(document.querySelectorAll("a[href]"))) {
          try { if (new URL(a.href).hostname.toLowerCase().replace(/^www\\./, "") === ${JSON.stringify(host)}) return true; } catch {}
        }
        return false;
      `;
      if (await page.evaluate(`(() => { ${checkCode} })()`).catch(() => false)) return true;
      for (const frame of await listChildFrames(page)) {
        if (await evalInFrame(page, frame.id, checkCode)) return true;
      }
      return false;
    };

    const meta = s.frameMap.get(ref);
    // 0. 若目标是子框富文本（如 TinyMCE iframe body f1e1），优先走主页面 tinymce 官方 setContent API，确保编辑器内部状态机与隐藏 textarea 完整同步
    if (meta?.frameId) {
      await page.evaluate((contentHtml) => {
        try {
          if (Array.isArray(window.tinymce?.editors) && window.tinymce.editors.length > 0) {
            const ed = window.tinymce.activeEditor || window.tinymce.editors[0];
            ed?.setContent?.(contentHtml);
            ed?.setDirty?.(true);
            ed?.save?.();
          }
        } catch {}
      }, html).catch(() => undefined);
      await syncRichEditorsToForm(page);
      if (await hasAnchor()) return { method: "tinymce_api" };
    }

    // 1. 先尝试无锁 DOM 富文本注入（execCommand("insertHTML") + 合成粘贴事件），彻底消除 10~16 并发下全局剪贴板互斥锁串行排队
    const domCode = `
      const el = document.querySelector(${JSON.stringify(sel)});
      if (!el) return false;
      el.focus?.();
      try { document.execCommand("selectAll", false); } catch {}
      const inserted = document.execCommand?.("insertHTML", false, ${JSON.stringify(html)});
      if (!inserted && (el.isContentEditable || el.tagName === "BODY")) el.innerHTML = ${JSON.stringify(html)};
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertFromPaste" }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return true;
    `;
    if (meta?.frameId) await evalInFrame(page, meta.frameId, domCode);
    else await page.evaluate(`(() => { ${domCode} })()`).catch(() => false);
    await syncRichEditorsToForm(page);
    await page.waitForTimeout(180);
    if (await hasAnchor()) return { method: "dom_insert" };

    // 2. 兜底（仅对拒绝 insertHTML 的 Quill / Wix / Draft.js 编辑器）：使用 Ego Lite 原生剪贴板富文本粘贴
    if (!meta?.frameId) {
      await withPasteLock(async () => {
        await page.click(sel, { timeout: 8000, label: "focus rich editor" }).catch(() => page.click(sel, { force: true, timeout: 5000 }));
        await page.keyboard.press("ControlOrMeta+a").catch(() => undefined);
        await page.keyboard.press("Backspace").catch(() => undefined);
        await page.keyboard.paste({ text: plain, html });
        await page.waitForTimeout(300);
      });
      await syncRichEditorsToForm(page);
      if (await hasAnchor()) return { method: "ego_paste" };
    }

    throw new Error("富文本编辑器未保留 <a> 超链接，请改用编辑器自带的链接按钮或 HTML/BBCode 源码模式");
  },

  async "session.select"({ sessionId, ref, value }) {
    const s = requireSession(sessionId);
    const page = activePage(s);
    const sel = `[data-lb-ref="${ref}"]`;
    const meta = s.frameMap.get(ref);
    if (meta?.egoRef) {
      let selected = false;
      try {
        await runWithEgoRef(page, meta, (egoRef) => page.selectOption(egoRef, { label: value }, { timeout: 5000 }));
        selected = true;
      } catch (err) {
        if (/stale ref/i.test(err instanceof Error ? err.message : String(err))) throw err;
      }
      if (!selected) {
        try {
          await runWithEgoRef(page, meta, (egoRef) => page.selectOption(egoRef, { value }, { timeout: 5000 }));
          selected = true;
        } catch { /* fall through to custom dropdown click */ }
      }
      if (!selected) {
        await runWithEgoRef(page, meta, (egoRef) => page.click(egoRef, { timeout: 6000, label: "open iframe dropdown" }));
        await page.waitForTimeout(450);
        const snap = await page.snapshot({ scope: "full_page" }).catch(() => "");
        const needle = value.trim().toLowerCase();
        const optionLines = String(snap).split(/\r?\n/).filter((l) => /\b(option|menuitem)\b/i.test(l) && /\[ref=\d+/.test(l));
        const matchLine =
          optionLines.find((l) => {
            const q = /"((?:[^"\\]|\\.)*)"/.exec(l);
            return q && q[1].trim().toLowerCase() === needle;
          }) ??
          optionLines.find((l) => {
            const q = /"((?:[^"\\]|\\.)*)"/.exec(l);
            return q && q[1].trim().toLowerCase().includes(needle);
          });
        const refMatch = matchLine && /\[ref=(\d+)/.exec(matchLine);
        if (!refMatch) {
          const avail = optionLines
            .map((l) => /"((?:[^"\\]|\\.)*)"/.exec(l)?.[1]?.trim() ?? "")
            .filter(Boolean);
          const unique = [...new Set(avail)].slice(0, 60);
          const preview = unique.join(" | ").slice(0, 1200);
          throw new Error(
            unique.length > 0
              ? `内嵌子框下拉列表中找不到选项「${value}」。可见可选项（共 ${unique.length} 项，请直接选用其一）：${preview}`
              : `内嵌子框下拉列表中找不到选项「${value}」（展开后未检测到可见选项）`,
          );
        }
        await page.click(`@${refMatch[1]}`, { timeout: 6000, label: "pick iframe dropdown option" });
        await page.waitForTimeout(300);
      }
      return { ok: true };
    }
    const isNativeSelect = await page.evaluate((selector) => {
      const el = document.querySelector(selector);
      return Boolean(el && el.tagName.toLowerCase() === "select");
    }, sel).catch(() => false);

    if (isNativeSelect) {
      try { await page.selectOption(sel, { label: value }, { timeout: 5000 }); return { ok: true }; } catch {}
      try { await page.selectOption(sel, { value }, { timeout: 5000 }); return { ok: true }; } catch {}
      const matched = await page.evaluate(({ selector, target }) => {
        const el = document.querySelector(selector);
        if (!(el instanceof HTMLSelectElement)) return null;
        const needle = target.replace(/\s+/g, " ").trim().toLowerCase();
        const opts = Array.from(el.options);
        const exact = opts.find((o) => o.text.replace(/\s+/g, " ").trim().toLowerCase() === needle || o.value.trim().toLowerCase() === needle);
        if (exact) return exact.value;
        const opt = opts.find((o) => o.text.replace(/\s+/g, " ").trim().toLowerCase().includes(needle) || o.value.trim().toLowerCase().includes(needle));
        return opt ? opt.value : null;
      }, { selector: sel, target: value }).catch(() => null);
      if (matched != null) {
        await page.selectOption(sel, { value: matched }, { timeout: 5000 });
        return { ok: true };
      }
      const available = await page.evaluate((selector) => {
        const el = document.querySelector(selector);
        if (!(el instanceof HTMLSelectElement)) return { total: 0, items: [] };
        const opts = Array.from(el.options)
          .filter((o) => !o.disabled)
          .map((o) => ({ label: o.text.replace(/\s+/g, " ").trim(), value: o.value.trim() }))
          .filter((o) => o.label || o.value)
          .filter((o, idx) => !(idx === 0 && !o.value && /^(select|choose|please|--|请选择)/i.test(o.label)));
        return { total: opts.length, items: opts.slice(0, 150).map((o) => o.label || o.value) };
      }, sel).catch(() => ({ total: 0, items: [] }));
      const joined = available.items.join(" | ");
      const preview = joined.length > 1500 ? `${joined.slice(0, 1500)}…` : joined;
      throw new Error(
        available.total > 0
          ? `下拉框中找不到选项「${value}」。该下拉框全部可选项（共 ${available.total} 项，请直接选用以下原名之一）：${preview}`
          : `下拉框中找不到选项「${value}」（该下拉框当前无可选选项）`,
      );
    }

    // 自定义下拉组件：先展开（含 combobox 键盘兜底），再匹配点击可见选项
    await page.click(sel, { timeout: 6000, label: "open custom dropdown" }).catch(() => page.click(sel, { force: true, timeout: 4000 }));
    await page.waitForTimeout(350);
    const optionSel = '[role="option"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], .select-kit-row, .select-kit-collection > li, [data-radix-collection-item], [cmdk-item], .chosen-results li.active-result, .select2-results__option, .ui-menu-item, .autocomplete-suggestion, .ant-select-item-option, [class*="option" i], li';
    const tryPickVisibleOption = async () =>
      await page.evaluate(({ target, selector }) => {
        const needle = target.trim().toLowerCase();
        const isVis = (el) => {
          const r = el.getBoundingClientRect();
          const st = getComputedStyle(el);
          return r.width > 4 && r.height > 4 && st.display !== "none" && st.visibility !== "hidden";
        };
        const candidates = Array.from(document.querySelectorAll(selector)).filter(isVis);
        const hit = candidates.find((el) => (el.innerText || "").trim().toLowerCase() === needle)
          ?? candidates.find((el) => (el.innerText || "").trim().toLowerCase().includes(needle));
        if (!hit) return false;
        hit.scrollIntoView({ block: "center" });
        hit.click();
        return true;
      }, { target: value, selector: optionSel }).catch(() => false);
    let picked = await tryPickVisibleOption();
    if (!picked) {
      await page.evaluate((selector) => {
        const el = document.querySelector(selector);
        (el?.querySelector?.("input") || el)?.focus?.();
      }, sel).catch(() => undefined);
      await page.keyboard.press("ArrowDown").catch(() => undefined);
      await page.waitForTimeout(300);
      picked = await tryPickVisibleOption();
    }
    if (!picked) {
      const visibleOptions = await page.evaluate((selector) => {
        const isVis = (el) => {
          const r = el.getBoundingClientRect();
          const st = getComputedStyle(el);
          return r.width > 4 && r.height > 4 && st.display !== "none" && st.visibility !== "hidden";
        };
        const seen = new Set();
        const out = [];
        for (const el of Array.from(document.querySelectorAll(selector))) {
          if (!isVis(el)) continue;
          const t = (el.innerText || "").replace(/\s+/g, " ").trim();
          if (!t || t.length > 80 || seen.has(t)) continue;
          seen.add(t);
          out.push(t);
          if (out.length >= 60) break;
        }
        return out;
      }, optionSel).catch(() => []);
      const preview = visibleOptions.join(" | ").slice(0, 1400);
      throw new Error(
        visibleOptions.length > 0
          ? `自定义下拉列表中找不到选项「${value}」。当前展开的可见选项（共 ${visibleOptions.length} 项，请直接选用其一）：${preview}`
          : `自定义下拉列表中找不到选项「${value}」（展开后未检测到可见选项，可能是普通输入框或需先输入关键词筛选）`,
      );
    }
    await page.waitForTimeout(300);
    return { ok: true };
  },

  async "session.check"({ sessionId, ref, checked }) {
    const s = requireSession(sessionId);
    const page = activePage(s);
    const sel = `[data-lb-ref="${ref}"]`;
    const meta = s.frameMap.get(ref);
    if (meta?.egoRef) {
      const curSnap = await page.snapshot({ scope: "full_page" }).catch(() => "");
      const lineMatch = curSnap
        ? new RegExp(`\\[ref=${escapeRegExp(meta.egoRef.slice(1))}\\b[^\\]]*\\]`).exec(curSnap)
        : null;
      const isCheckedNow = lineMatch ? /\bchecked\b/i.test(lineMatch[0]) && !/checked=false/i.test(lineMatch[0]) : null;
      if (isCheckedNow !== checked) {
        await runWithEgoRef(page, meta, async (egoRef) => {
          try {
            await page.click(egoRef, { timeout: 6000, label: checked ? "check iframe option" : "uncheck iframe option" });
          } catch {
            await page.click(egoRef, { force: true, timeout: 4000, label: "force toggle iframe option" });
          }
        });
      }
      return { ok: true };
    }
    const current = await page.evaluate((selector) => {
      const el = document.querySelector(selector);
      if (!el) return null;
      if ("checked" in el) return Boolean(el.checked);
      return el.getAttribute("aria-checked") === "true";
    }, sel).catch(() => null);
    if (current !== checked) {
      await page.click(sel, { timeout: 6000, label: checked ? "check checkbox" : "uncheck checkbox" })
        .catch(() => page.click(sel, { force: true, timeout: 4000 }))
        .catch(() => undefined);
      // 复核勾选结果：防止点击落在 label 内的协议 <a> 链接或被透明层拦截导致 checked 仍未生效
      await page.evaluate(({ selector, want }) => {
        const el = document.querySelector(selector);
        if (!el) return;
        const nowVal = "checked" in el ? Boolean(el.checked) : el.getAttribute("aria-checked") === "true";
        if (nowVal === want) return;
        if ("checked" in el) {
          el.checked = want;
          el.setCustomValidity?.("");
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        } else {
          el.click?.();
        }
      }, { selector: sel, want: checked }).catch(() => undefined);
    }
    return { ok: true };
  },

  async "session.press"({ sessionId, key }) {
    const s = requireSession(sessionId);
    s.nextClickIsSubmit = false;
    const page = activePage(s);
    await drainDialog(s, page);
    await page.keyboard.press(key);
    await drainDialog(s, page);
    await page.waitForTimeout(800);
    return { ok: true };
  },

  async "session.upload"({ sessionId, ref, filePath, downloadUrl, fileName, dataBase64 }) {
    const s = requireSession(sessionId);
    const page = activePage(s);
    let tempDir = null;
    let resolvedFilePath = filePath;
    try {
      if (downloadUrl || dataBase64) {
        tempDir = path.join(os.tmpdir(), `ego-up-${crypto.randomUUID()}`);
        fs.mkdirSync(tempDir, { recursive: true });
        const safeName = path.basename(String(fileName || "upload.png")).replace(/[^a-zA-Z0-9._-]/g, "_") || "upload.png";
        resolvedFilePath = path.join(tempDir, safeName);
        if (downloadUrl) {
          const dlRes = await fetch(downloadUrl, { signal: AbortSignal.timeout(30_000) });
          if (!dlRes.ok) throw new Error(`拉取待上传文件失败（HTTP ${dlRes.status}）`);
          const ab = await dlRes.arrayBuffer();
          fs.writeFileSync(resolvedFilePath, Buffer.from(ab));
        } else {
          fs.writeFileSync(resolvedFilePath, Buffer.from(String(dataBase64), "base64"));
        }
      }
      if (!resolvedFilePath || !fs.existsSync(resolvedFilePath)) {
        throw new Error("缺少有效的待上传文件");
      }
      const sel = `[data-lb-ref="${ref}"]`;
      // 优先定位真实的 <input type="file">（支持 ref 本身，或 ref 对应 label/dropzone/父容器内唯一关联的隐藏 file input）
      const resolvedSel = await page.evaluate((selector, token) => {
        for (const old of document.querySelectorAll("[data-lb-upload-target]")) {
          old.removeAttribute("data-lb-upload-target");
        }
        const el = document.querySelector(selector);
        if (!el) return null;
        const isFileInput = (node) => node && node.tagName === "INPUT" && String(node.type || "").toLowerCase() === "file";
        let target = null;
        if (isFileInput(el)) {
          target = el;
        } else {
          const forId = el.getAttribute("for") || el.closest("label")?.getAttribute("for");
          if (forId) {
            const byId = document.getElementById(forId);
            if (isFileInput(byId)) target = byId;
          }
          if (!target) {
            const inside = el.querySelectorAll('input[type="file"]');
            if (inside.length === 1) target = inside[0];
          }
          if (!target) {
            let p = el.parentElement;
            for (let d = 0; d < 2 && p && p !== document.body; d++, p = p.parentElement) {
              const nearby = p.querySelectorAll('input[type="file"]');
              if (nearby.length === 1) { target = nearby[0]; break; }
            }
          }
        }
        if (!target) return null;
        target.setAttribute("data-lb-upload-target", token);
        return `[data-lb-upload-target="${token}"]`;
      }, sel, ref).catch(() => null);

      if (resolvedSel) {
        try {
          await page.setInputFiles(resolvedSel, [resolvedFilePath]);
          await page.evaluate((selector) => {
            const input = document.querySelector(selector);
            if (input) {
              input.dispatchEvent(new Event("input", { bubbles: true }));
              input.dispatchEvent(new Event("change", { bubbles: true }));
              input.removeAttribute("data-lb-upload-target");
            }
          }, resolvedSel).catch(() => undefined);
          await drainDialog(s, page);
          await page.waitForTimeout(1200);
          await drainDialog(s, page);
          return { ok: true };
        } catch {
          // 回退到 FileChooser 点击流程
        }
      }

      let chooserErr = null;
      const chooserPromise = page.waitForFileChooser({ timeout: 6000 }).catch((err) => {
        chooserErr = err;
        return null;
      });
      await page.click(sel, { timeout: 6000, label: "open file chooser" })
        .catch(() => page.click(sel, { force: true, timeout: 4000 }));
      const chooser = await chooserPromise;
      if (!chooser) throw chooserErr || new Error("点击后未弹出文件选择框");
      const res = await chooser.setFiles([resolvedFilePath]);
      await drainDialog(s, page, res);
      await page.waitForTimeout(1200);
      return { ok: true };
    } finally {
      if (tempDir) {
        try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    }
  },

  async "session.scroll"({ sessionId, direction }) {
    const s = requireSession(sessionId);
    const page = activePage(s);
    if (direction === "bottom") {
      // 1. 优先 DOM 锚点直达：评论区已存在于 DOM 中则 0ms 直接跳到其正中央
      let anchored = await page.evaluate(`(${SCROLL_TO_COMMENT_ANCHOR_JS})()`).catch(() => ({ found: false }));
      const beforeWaitHeight = (await page.evaluate(`(${SCROLL_PROGRESS_JS})()`).catch(() => null))?.height ?? 0;

      // 2. 兜底关键落点瞬跳（55% → 75% → 90% → 100%）：无论文章多长均只需 <= 4 跳（< 1 秒），
      //    既避免一屏屏慢滚半途而废，也避免一脚跳进超大 Footer 而越过文章末尾的懒加载评论容器。
      if (!anchored?.found) {
        for (const ratio of [0.55, 0.75, 0.9, 1.0]) {
          await page.evaluate((r) => {
            const h = Math.max(document.documentElement?.scrollHeight ?? 0, document.body?.scrollHeight ?? 0, innerHeight);
            const maxY = Math.max(0, h - innerHeight);
            window.scrollTo({ top: Math.round(maxY * r), behavior: "instant" });
          }, ratio).catch(() => undefined);
          await page.waitForTimeout(240);
          anchored = await page.evaluate(`(${SCROLL_TO_COMMENT_ANCHOR_JS})()`).catch(() => ({ found: false }));
          if (anchored?.found) break;
        }
      }

      // 3. Wix / Disqus 等懒加载评论动态轮询（最长 6 秒，就绪即停）
      const probe = await page.evaluate(`(${PROBE_LAZY_COMMENTS_JS})()`).catch(() => null);
      if (probe && probe.hasHint && !probe.ready) {
        const deadline = Date.now() + 6000;
        while (Date.now() < deadline) {
          await page.waitForTimeout(400);
          const next = await page.evaluate(`(${PROBE_LAZY_COMMENTS_JS})()`).catch(() => null);
          if (next?.ready) break;
          // 懒加载尚未出现 loading 提示时给 2.4 秒挂载窗口，避免空等 6 秒
          if (!next || (!next.loading && Date.now() > deadline - 3600)) break;
        }
      } else {
        await page.waitForTimeout(400);
      }

      // 4. 懒加载完成后再确认一次评论区锚点：若新挂载了评论区则将其居中；若高度撑大且无锚点则补贴底
      const finalAnchor = await page.evaluate(`(${SCROLL_TO_COMMENT_ANCHOR_JS})()`).catch(() => ({ found: false }));
      let progress = await page.evaluate(`(${SCROLL_PROGRESS_JS})()`).catch(() => null);
      if (!finalAnchor?.found && progress && progress.height > beforeWaitHeight + 120 && progress.pct < 98) {
        await page.evaluate(() => {
          const h = Math.max(document.documentElement?.scrollHeight ?? 0, document.body?.scrollHeight ?? 0, innerHeight);
          window.scrollTo({ top: Math.max(0, h - innerHeight), behavior: "instant" });
        }).catch(() => undefined);
        await page.waitForTimeout(250);
        progress = await page.evaluate(`(${SCROLL_PROGRESS_JS})()`).catch(() => progress);
      }
      const summary = finalAnchor?.found
        ? `已直接定位到评论区（${finalAnchor.pct}%，${finalAnchor.y}/${finalAnchor.height}px）`
        : progress
          ? `已滚动至页面底部（${progress.pct}%，${progress.y}/${progress.height}px）`
          : "已滚动至页面底部";
      return { ok: true, summary };
    }
    await page.evaluate((d) => {
      if (d === "top") scrollTo(0, 0);
      else scrollBy(0, (d === "down" ? 1 : -1) * innerHeight * 0.85);
    }, direction);
    await page.waitForTimeout(600);
    const progress = await page.evaluate(`(${SCROLL_PROGRESS_JS})()`).catch(() => null);
    const summary = progress ? `已滚动（当前 ${progress.pct}%，${progress.y}/${progress.height}px）` : "已滚动";
    return { ok: true, summary };
  },

  async "session.switchTo"({ sessionId, pageId }) {
    const s = requireSession(sessionId);
    await syncTabs(s);
    if (!s.pages.has(pageId)) throw new Error(`标签页 ${pageId} 不存在`);
    s.activeNum = pageId;
    await activePage(s).evaluate(() => window.focus()).catch(() => undefined);
    return { ok: true };
  },

  async "session.findLink"({ sessionId, url, exactLanding }) {
    const s = requireSession(sessionId);
    return await findLinkInPage(activePage(s), url, exactLanding);
  },

  async "session.countTexts"({ sessionId, snippets }) {
    const s = requireSession(sessionId);
    return await countTextsInPage(activePage(s), snippets);
  },

  async "session.pageText"({ sessionId }) {
    const s = requireSession(sessionId);
    const page = activePage(s);
    const parts = [await page.evaluate(() => document.body?.innerText ?? "").catch(() => "")];
    for (const frame of await listChildFrames(page)) {
      const t = await evalInFrame(page, frame.id, `return document.body?.innerText ?? "";`);
      if (t) parts.push(String(t));
    }
    return { text: parts.join("\n") };
  },

  async "session.currentUrl"({ sessionId }) {
    const s = requireSession(sessionId);
    return { url: await activePage(s).url().catch(() => "") };
  },

  async "session.wait"({ sessionId, ms }) {
    const s = requireSession(sessionId);
    await activePage(s).waitForTimeout(ms);
    return { ok: true };
  },

  async "session.bringToFront"({ sessionId }) {
    const s = requireSession(sessionId);
    await activePage(s).evaluate(() => window.focus()).catch(() => undefined);
    return { ok: true };
  },

  async "session.evalString"({ sessionId, expr }) {
    const s = requireSession(sessionId);
    if (s.handedOff) throw new Error("当前已切到桌面浏览器窗口，请先切回网页实时操作");
    const value = await activePage(s).evaluate(expr);
    return { value };
  },

  async "session.screenshot"({ sessionId, outputPath, uploadUrl, format, quality, clip, maxWidth, returnBase64 }) {
    const s = requireSession(sessionId);
    return await captureCompressedScreenshot(activePage(s), {
      outputPath,
      uploadUrl,
      format,
      quality,
      clip,
      maxWidth,
      returnBase64,
    });
  },

  async "session.captureLinkScreenshot"({ sessionId, landingHost, outputPath, uploadUrl, format, quality, maxWidth, returnBase64 }) {
    const s = requireSession(sessionId);
    const res = await captureLinkScreenshotOnPage(activePage(s), landingHost, {
      outputPath,
      uploadUrl,
      format,
      quality,
      maxWidth,
      returnBase64,
    });
    return typeof res === "boolean" ? { saved: res } : res;
  },

  async "session.handOff"({ sessionId }) {
    const s = requireSession(sessionId);
    stopLiveHub(sessionId, "handed_off");
    if (s.blockImages) {
      await applyFastResourceBlocking(activePage(s), { fastBlocking: false, blockImages: false });
      s.blockImages = false;
    }
    if (!s.handedOff) {
      await s.task.handOff();
      s.handedOff = true;
      if (s.poolSpace) s.poolSpace.handedOff = true;
    }
    return { ok: true };
  },

  async "session.takeOver"({ sessionId }) {
    const s = requireSession(sessionId);
    if (s.handedOff || s.controlInterrupted) {
      const spaces = await listTaskSpaces().catch(() => []);
      const entry = spaces.find((item) => item.id === s.spaceId);
      if (entry?.ownership === "agentDelegatedToUser" || s.handedOff) {
        s.task = await takeOverTaskSpace(s.spaceId);
      } else if (entry?.ownership === "user") {
        s.task = await claimTaskSpace(s.spaceId);
      } else {
        s.task = await taskSpace(s.spaceId);
      }
      s.handedOff = false;
      s.controlInterrupted = false;
      if (s.poolSpace) s.poolSpace.handedOff = false;
      await syncTabs(s);
    }
    return { ok: true };
  },

  async "session.googleSignIn"({ sessionId, email, clickRef }) {
    const s = requireSession(sessionId);
    const homeNum = s.activeNum;
    await syncTabs(s);
    const beforeNums = new Set(s.pages.keys());
    const leavePopup = async (result) => {
      if (result.status !== "ok" && !(result.status === "needs_human" && result.signedOut)) {
        await syncTabs(s);
        for (const [num, label] of [...s.pages.entries()]) {
          if (!beforeNums.has(num)) {
            const p = s.task.page(label);
            const u = await p.url().catch(() => "");
            if (isGoogleUrl(u)) await p.close().catch(() => undefined);
          }
        }
        await syncTabs(s);
        if (s.pages.has(homeNum)) s.activeNum = homeNum;
      }
      return result;
    };

    if (clickRef) {
      await handlers["session.click"]({ sessionId, ref: clickRef });
    }

    const deadline = Date.now() + 60_000;
    let sawGoogle = false;
    let actions = 0;
    let idle = 0;
    while (Date.now() < deadline) {
      await syncTabs(s);
      let googlePage = null;
      for (const [, label] of [...s.pages.entries()].reverse()) {
        const p = s.task.page(label);
        const u = await p.url().catch(() => "");
        if (isGoogleUrl(u)) { googlePage = p; break; }
      }
      if (googlePage) {
        sawGoogle = true;
        const step = await googleStepEgo(googlePage, email);
        if (step === "acted") {
          if (++actions > 8) return await leavePopup({ status: "failed", reason: "Google 授权步骤循环，未能完成" });
          idle = 0;
          await googlePage.waitForTimeout(2000).catch(() => undefined);
          continue;
        }
        if (step !== "waiting") return await leavePopup(step);
        if (++idle > 10) return await leavePopup({ status: "failed", reason: `Google 页面停留在未识别状态：${(await googlePage.url().catch(() => "")).slice(0, 120)}` });
        await googlePage.waitForTimeout(1000).catch(() => undefined);
        continue;
      }
      // 检测 Google One Tap 嵌入 iframe
      const current = activePage(s);
      const oneTap = (await listChildFrames(current)).find((f) => /accounts\.google\.com\/gsi\/iframe/.test(f.url));
      if (oneTap && actions < 3) {
        const clicked = await evalInFrame(current, oneTap.id, `
          const el = document.querySelector('[data-email=${JSON.stringify(email)} i], #continue-as, [role=button]');
          if (!el) return false;
          el.click();
          return true;
        `);
        if (clicked) {
          sawGoogle = true;
          actions++;
          await current.waitForTimeout(2500);
          continue;
        }
      }
      if (sawGoogle) break;
      const opened = [...s.pages.keys()].some((num) => !beforeNums.has(num));
      if (!opened && Date.now() > deadline - 50_000) {
        return await leavePopup({ status: "failed", reason: "点击后没有出现 Google 登录窗口，可能点错了按钮" });
      }
      await current.waitForTimeout(800);
    }
    if (!sawGoogle) return await leavePopup({ status: "failed", reason: "等待 Google 登录窗口超时" });
    await syncTabs(s);
    if (s.pages.has(homeNum)) s.activeNum = homeNum;
    await settlePage(activePage(s), 2500);
    return { status: "ok", detail: `已通过 Google 账号 ${email} 授权，执行了 ${actions} 个步骤` };
  },

  async "session.searchGmail"({ sessionId, query, attempts = 5, maxMessages = 3 }) {
    const s = requireSession(sessionId);
    if (s.handedOff) throw new Error("当前已切到桌面浏览器窗口，请先切回网页实时操作");
    const mailPage = await s.task.newPage();
    const unwrap = (href) => {
      try {
        const u = new URL(href);
        if (u.hostname.endsWith("google.com") && u.pathname === "/url") return u.searchParams.get("q") ?? href;
        return href;
      } catch { return href; }
    };
    const extractCodes = (subject, text) => {
      const combined = [subject, text].filter(Boolean).join("\n");
      if (!combined) return [];
      const codes = [];
      const push = (raw) => {
        const normalized = /^[0-9\-\s]+$/.test(raw) ? raw.replace(/[-\s]+/g, "") : raw.trim();
        if (normalized.length < 4 || normalized.length > 8) return;
        if (!codes.includes(normalized)) codes.push(normalized);
      };
      const prefixRe = /(?:验证码|校验码|动态码|确认码|verification\s+code|security\s+code|confirmation\s+code|one[- ]time(?:\s+password|\s+code)?|otp|pin(?:\s+code)?|passcode|login\s+code|sign[- ]in\s+code)[\s:：is为是\[\(#]*([0-9]{2,4}[-\s][0-9]{2,4}|[0-9]{4,8}|(?=[A-Z0-9]{5,8}(?:[^A-Z0-9]|$))(?=[A-Z0-9]*\d)[A-Z0-9]{5,8})/gi;
      const suffixRe = /\b([0-9]{2,4}[-\s][0-9]{2,4}|[0-9]{4,8})\s+(?:is\s+(?:your\s+)?|为您的|是您的)?(?:verification\s+code|security\s+code|confirmation\s+code|one[- ]time(?:\s+password|\s+code)?|otp|pin(?:\s+code)?|passcode|login\s+code|sign[- ]in\s+code|验证码|校验码|动态码|确认码)/gi;
      for (const re of [prefixRe, suffixRe]) {
        let m;
        while ((m = re.exec(combined)) !== null) {
          if (m[1]) push(m[1]);
        }
      }
      for (const raw of combined.match(/\b\d{4,8}\b/g) ?? []) {
        if (/^(?:19\d{2}|20[0-3]\d)$/.test(raw)) continue;
        push(raw);
      }
      return codes.slice(0, 5);
    };
    try {
      const normalizedQuery = String(query || "").trim();
      const isGenericQuery = !normalizedQuery || /^(verify|verification|code|confirm|otp|验证码|激活|确认)$/i.test(normalizedQuery);
      for (let attempt = 0; attempt < attempts; attempt++) {
        const search = attempt >= 2 && !isGenericQuery
          ? "in:anywhere (verify OR verification OR code OR confirm OR otp OR 验证码 OR 激活 OR 确认) newer_than:1h"
          : `in:anywhere ${normalizedQuery} newer_than:2d`.trim();
        await mailPage.goto(`https://mail.google.com/mail/u/0/#search/${encodeURIComponent(search)}`, { waitUntil: "domcontentloaded", timeout: 45_000 });
        const curUrl = await mailPage.url().catch(() => "");
        if (/accounts\.google\.com/.test(curUrl)) {
          return { signedOut: true, messages: [] };
        }
        await mailPage.waitForTimeout(3500);
        const rowCount = await mailPage.evaluate(() => document.querySelectorAll("div[role=main] tr.zA").length).catch(() => 0);
        const count = Math.min(rowCount, maxMessages);
        if (count > 0) {
          const messages = [];
          for (let index = 0; index < count; index++) {
            const clicked = await mailPage.evaluate((i) => {
              const rows = document.querySelectorAll("div[role=main] tr.zA");
              const row = rows[i];
              if (!row) return false;
              row.scrollIntoView({ block: "center" });
              row.click();
              return true;
            }, index).catch(() => false);
            if (!clicked) continue;
            for (let w = 0; w < 12; w++) {
              const hasBody = await mailPage.evaluate(() => document.querySelectorAll("div.a3s").length > 0).catch(() => false);
              if (hasBody) break;
              await mailPage.waitForTimeout(400);
            }
            const msg = await mailPage.evaluate(() => {
              const bodies = Array.from(document.querySelectorAll("div.a3s"));
              const body = bodies[bodies.length - 1];
              if (!body) return null;
              const subject = (document.querySelector("h2.hP")?.innerText || "").trim();
              const from = document.querySelector("span.gD")?.getAttribute("email") || "";
              const text = (body.innerText || "").replace(/\n{3,}/g, "\n\n").slice(0, 3000);
              const links = Array.from(body.querySelectorAll("a[href]")).map((a) => a.href);
              return { subject, from, text, links };
            }).catch(() => null);
            if (msg) {
              const links = [...new Set(msg.links.map(unwrap).filter((href) => /^https?:/.test(href) && !/unsubscribe|google\.com\/(?!url)|mail\.google/i.test(href)))].slice(0, 15);
              const codes = extractCodes(msg.subject, msg.text);
              messages.push({ subject: msg.subject, from: msg.from, text: msg.text, links, codes });
            }
            await mailPage.evaluate(() => history.back()).catch(() => undefined);
            await mailPage.waitForTimeout(1500);
          }
          if (messages.length) return { signedOut: false, messages };
        }
        if (attempt < attempts - 1) await mailPage.waitForTimeout(6000);
      }
      return { signedOut: false, messages: [] };
    } finally {
      await mailPage.close().catch(() => undefined);
    }
  },

  async "session.close"({ sessionId }) {
    stopLiveHub(sessionId, "session_closed");
    const s = sessions.get(sessionId);
    if (!s) return { ok: true, closed: true };
    sessions.delete(sessionId);
    if (s.pooled) {
      await releasePooledTab(s).catch(() => undefined);
      return { ok: true, closed: true, pooled: true };
    }
    const res = await closeSpaceById(s.spaceId, s.task).catch((err) => ({
      closed: false,
      reason: err instanceof Error ? err.message : String(err),
    }));
    return { ok: true, ...res };
  },

  async "spaces.list"({ extraActive = [] } = {}) {
    const rawSpaces = await listTaskSpaces();
    return inspectTaskSpaces(rawSpaces, activeRecordsWith(extraActive));
  },

  /** 本桥接进程当前正在使用的窗口记录（多控制进程模式下由主进程汇总，防止清理时误关别的进程的窗口） */
  async "spaces.active"() {
    return { records: [...getActiveSpaceRecords().values()], creating: creatingSpacesCount > 0 };
  },

  async "spaces.cleanup"({ includePinned = false, waitForCreating = false, extraActive = [], candidateIds } = {}) {
    if (creatingSpacesCount > 0) {
      const idle = waitForCreating ? await waitCreatingIdle(2500) : false;
      if (!idle) {
        const snapshot = inspectTaskSpaces(await listTaskSpaces(), activeRecordsWith(extraActive));
        return {
          skipped: true,
          reason: "当前有新窗口正在创建中，跳过本次清理",
          cleaned: 0,
          failed: [],
          ...snapshot,
        };
      }
    }
    const before = inspectTaskSpaces(await listTaskSpaces(), activeRecordsWith(extraActive));
    const candidates = candidateIds === undefined ? null : new Set(candidateIds);
    const targets = before.spaces.filter(
      (item) => (!candidates || candidates.has(item.spaceId)) &&
        (item.canAutoClean || (includePinned && item.managed && item.status === "pinned")),
    );
    const isActive = (id) => creatingSpacesCount > 0 || activeRecordsWith(extraActive).has(id);
    let cleaned = 0;
    const failed = [];
    for (const item of targets) {
      if (isActive(item.spaceId)) continue;
      const res = await closeSpaceSafely(item.spaceId, egoSpaceApi, {
        cleanup: { includePinned, isActive },
      }).catch((err) => ({ closed: false, reason: err instanceof Error ? err.message : String(err) }));
      if (res.closed && !res.alreadyGone) cleaned += 1;
      if (!res.closed) failed.push({ spaceId: item.spaceId, name: item.name, reason: res.reason || "关闭失败" });
    }
    const after = inspectTaskSpaces(await listTaskSpaces(), activeRecordsWith(extraActive));
    return { skipped: false, cleaned, failed, ...after };
  },

  async "spaces.close"({ spaceId, force = false, extraActive = [] }) {
    const id = Number(spaceId);
    if (!Number.isFinite(id)) throw new Error("无效的窗口 ID");
    const snapshot = inspectTaskSpaces(await listTaskSpaces(), activeRecordsWith(extraActive));
    const target = snapshot.spaces.find((item) => item.spaceId === id);
    if (!target) {
      return { closed: true, alreadyGone: true, ...snapshot };
    }
    if (!target.managed) {
      throw new Error("不能关闭非外链工作台创建的外部或用户窗口");
    }
    const isActive = target.status === "active" || target.status === "waiting_human";
    if (isActive && !force) {
      throw new Error("该窗口正由当前活跃会话使用中；请先停止对应任务，或开启强制关闭");
    }
    let taskHandle = null;
    if (target.sessionId && sessions.has(target.sessionId)) {
      taskHandle = sessions.get(target.sessionId).task;
      sessions.delete(target.sessionId);
    }
    if (ephemeralSpaces.has(id)) {
      taskHandle = taskHandle ?? ephemeralSpaces.get(id).task;
      ephemeralSpaces.delete(id);
    }
    if (manualLoginSpace?.spaceId === id) {
      taskHandle = taskHandle ?? manualLoginSpace.task;
      manualLoginSpace = null;
    }
    const res = await closeSpaceById(id, taskHandle);
    const after = inspectTaskSpaces(await listTaskSpaces().catch(() => []), activeRecordsWith(extraActive));
    return { ...res, ...after };
  },

  /** 在 Ego Lite 临时空间中执行页面渲染核验与/或高亮成果截图（零额外浏览器进程；支持本地压缩直传 R2） */
  async verifyUrl({ pageUrl, landingUrl, exactLanding, snippets = [], screenshotPath, screenshotUploadUrl, screenshotFormat, screenshotQuality, captureOnly = false }, ctx) {
    if (countManagedTabs() >= MAX_TOTAL_MANAGED_TABS + 2) {
      return { found: false, checkedUrl: pageUrl, error: "EGO_POOL_BUSY: 跳过浏览器核验以保护系统负载", textFound: false };
    }
    const landingHost = normalizeHostname(landingUrl);
    const needles = snippets.map(squashText);
    const hostLabel = normalizeHostname(pageUrl) || "page";
    const task = await createManagedTaskSpace("verify", hostLabel, ++ephemeralSeq);
    if (ctx?.isAborted?.()) {
      await closeSpaceById(task.spaceId, task).catch(() => undefined);
      return { found: false, checkedUrl: pageUrl, error: "client aborted", textFound: false };
    }
    ephemeralSpaces.set(task.spaceId, {
      spaceId: task.spaceId,
      kind: "verify",
      label: hostLabel,
      purpose: captureOnly ? "外链成果截图" : "外链页面核验",
      createdAt: Date.now(),
      task,
    });
    const page = task.page("p1");
    let textFound = false;
    const seeText = (t) => {
      const sq = squashText(t);
      if (needles.some((n) => n && sq.includes(n))) textFound = true;
    };
    const captureOpts = (screenshotPath || screenshotUploadUrl)
      ? {
          outputPath: screenshotPath,
          uploadUrl: screenshotUploadUrl,
          format: screenshotFormat ?? (screenshotUploadUrl ? "webp" : undefined),
          quality: screenshotQuality ?? 85,
        }
      : null;
    try {
      await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: SUPPRESS_PERMISSION_PROMPTS_JS }).catch(() => undefined);
      await page.goto(pageUrl, { waitUntil: "domcontentloaded", timeout: captureOnly ? 25_000 : 45_000 });
      if (captureOnly) {
        await page.waitForTimeout(1200);
        const shot = captureOpts
          ? await captureLinkScreenshotOnPage(page, landingHost, captureOpts)
          : null;
        const screenshotSaved = Boolean(typeof shot === "boolean" ? shot : shot?.saved);
        return {
          found: true,
          checkedUrl: await page.url().catch(() => pageUrl),
          method: "http",
          textFound: false,
          screenshotSaved,
          ...(shot && typeof shot === "object" ? { screenshotFormat: shot.format, screenshotBytes: shot.bytes } : {}),
        };
      }
      // 针对 Wix / Disqus 等懒加载评论区：先尝试直跳评论区锚点并等待挂载，再分段比例快跳到底部并停留，避免长文章滚不到位漏判
      const scrollStops = ["comment", 0.45, 0.72, 0.9, 1.0, 1.0];
      for (let round = 0; round < scrollStops.length; round++) {
        const stop = scrollStops[round];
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
        seeText(await page.evaluate(() => document.body?.innerText ?? "").catch(() => ""));
        for (const frame of await listChildFrames(page)) {
          seeText(await evalInFrame(page, frame.id, `return document.body?.innerText ?? "";`));
        }
        const hit = await findLinkInPage(page, landingUrl, exactLanding);
        if (hit) {
          const shot = captureOpts
            ? await captureLinkScreenshotOnPage(page, landingHost, captureOpts)
            : null;
          const screenshotSaved = Boolean(typeof shot === "boolean" ? shot : shot?.saved);
          const pageMeta = await page.evaluate(() => ({
            pageTitle: String(document.title || "").replace(/\s+/g, " ").trim().slice(0, 200),
            pageExcerpt: String(document.body?.innerText || "").replace(/\s+/g, " ").trim().slice(0, 1800),
          })).catch(() => ({ pageTitle: "", pageExcerpt: "" }));
          return {
            found: true,
            checkedUrl: await page.url().catch(() => pageUrl),
            href: hit.href,
            rel: hit.rel,
            anchorText: hit.text,
            method: "browser",
            textFound,
            screenshotSaved,
            ...(pageMeta.pageTitle ? { pageTitle: pageMeta.pageTitle } : {}),
            ...(pageMeta.pageExcerpt ? { pageExcerpt: pageMeta.pageExcerpt } : {}),
            ...(shot && typeof shot === "object" ? { screenshotFormat: shot.format, screenshotBytes: shot.bytes } : {}),
          };
        }
      }
      return { found: false, checkedUrl: await page.url().catch(() => pageUrl), method: "browser", textFound };
    } catch (error) {
      return { found: false, checkedUrl: pageUrl, error: error instanceof Error ? error.message : String(error), textFound };
    } finally {
      ephemeralSpaces.delete(task.spaceId);
      await closeSpaceById(task.spaceId, task).catch(() => undefined);
    }
  },

  async "session.submissionContext"({ sessionId, ref, key }) {
    const s = requireSession(sessionId);
    const page = activePage(s);
    const frameId = ref || key ? s.frameMap.get(ref)?.frameId : s.submissionFrame;
    s.submissionFrame = ref || key ? frameId : undefined;
    const script = submissionContextScript({ ref, key });
    const result = frameId
      ? await evalInFrame(page, frameId, "return " + script)
      : await page.evaluate(script);
    return result ?? { kind: "unknown", validationBlocked: false, validationErrors: [], url: "" };
  },

  async "session.beginNetworkCapture"({ sessionId }) {
    const s = requireSession(sessionId);
    s.nextClickIsSubmit = true;
    const page = activePage(s);
    // 提交前先同步所有富文本编辑器（TinyMCE / CKEditor / SCEditor / 同源 iframe）回关联隐藏 textarea
    await syncRichEditorsToForm(page);
    // 每次提交抓包前无条件刷新 Network.enable，避免跨站导航或进程切换后旧缓存跳过启用导致 0 抓包
    await page.cdp("Network.enable");
    await page.events();
    return { ok: true };
  },

  async "session.collectSubmitNetwork"({ sessionId }) {
    const s = requireSession(sessionId);
    const page = activePage(s);
    const evs = await page.events();
    if (!Array.isArray(evs)) throw new Error("提交抓包结果不可用");
    const requests = parseCdpSubmitRequests(evs);
    let bodyReads = 0;
    for (const req of requests) {
      if (!req.fetchBodyEligible || !req.requestId || bodyReads >= 3) continue;
      bodyReads++;
      const res = await page.cdp("Network.getResponseBody", { requestId: req.requestId }).catch(() => null);
      if (res && typeof res.body === "string") {
        const text = res.base64Encoded ? Buffer.from(res.body, "base64").toString("utf8") : res.body;
        req.responsePreview = sanitizeResponsePreview(text, req.mimeType);
      }
      delete req.requestId;
      delete req.fetchBodyEligible;
    }
    for (const req of requests) {
      delete req.requestId;
      delete req.fetchBodyEligible;
    }
    return { requests };
  },

  async shutdown() {
    await closeAllManagedSpaces();
    setTimeout(() => { void gracefulStop(); }, 30);
    return { ok: true };
  },
};

let resolveExit = null;
const exitPromise = new Promise((resolve) => { resolveExit = resolve; });

let closingAll = null;
function closeAllManagedSpaces() {
  // shutdown RPC 和退出信号可能同时到达，让两者都等到本轮回收结束。
  return closingAll ??= drainManagedSpaces();
}

async function drainManagedSpaces() {
  stopAllLiveHubs("bridge_stopping");
  await waitCreatingIdle(2500);
  const closeOnExit = (id, taskHandle) =>
    closeSpaceSafely(id, egoSpaceApi, { taskHandle, cleanup: {} }).catch(() => undefined);
  for (const [, s] of [...sessions.entries()]) {
    sessions.delete(s.id);
    if (!s.pooled && !s.handedOff) await closeOnExit(s.spaceId, s.task);
  }
  for (const [spaceId, pool] of [...poolSpaces.entries()]) {
    poolSpaces.delete(spaceId);
    if (!pool.handedOff) await closeOnExit(spaceId, pool.task);
  }
  for (const [spaceId, ep] of [...ephemeralSpaces.entries()]) {
    ephemeralSpaces.delete(spaceId);
    await closeOnExit(spaceId, ep.task);
  }
  if (manualLoginSpace) {
    const target = manualLoginSpace;
    manualLoginSpace = null;
    await closeOnExit(target.spaceId, target.task);
  }
}

let activeServer = null;
let activeLocalLiveServer = null;
let localLivePort = null;
let activeWs = null;
let stopRequested = false;

const LOCAL_LIVE_SECRET = crypto.randomBytes(24).toString("base64url");
const localAllowedOrigins = new Set();
let localDevTicketOrigin = false;
if (BRIDGE_TICKET_URL && !BRIDGE_TICKET_URL.startsWith("__")) {
  try {
    const parsedTicket = new URL(BRIDGE_TICKET_URL);
    localAllowedOrigins.add(parsedTicket.origin);
    if (parsedTicket.hostname === "localhost" || parsedTicket.hostname === "127.0.0.1") {
      localDevTicketOrigin = true;
    }
  } catch { /* ignore */ }
}

const isAllowedLocalOrigin = (origin) => {
  if (!origin) return false;
  if (localAllowedOrigins.has(origin)) return true;
  if (localDevTicketOrigin) {
    try {
      const u = new URL(origin);
      if (u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1")) {
        return true;
      }
    } catch { /* ignore */ }
  }
  return false;
};

const verifyLocalToken = (sessionId, token) => {
  if (!sessionId || !token || typeof token !== "string") return false;
  const dot = token.indexOf(".");
  if (dot <= 0) return false;
  const expStr = token.slice(0, dot);
  const sigHex = token.slice(dot + 1);
  if (!/^\d+$/.test(expStr) || !/^[0-9a-f]{64}$/i.test(sigHex)) return false;
  const exp = Number(expStr);
  if (!Number.isFinite(exp) || exp <= Date.now()) return false;
  try {
    const expectedHex = crypto
      .createHmac("sha256", LOCAL_LIVE_SECRET)
      .update(`${sessionId}:${Math.floor(exp)}`)
      .digest("hex");
    return crypto.timingSafeEqual(Buffer.from(expectedHex, "hex"), Buffer.from(sigHex, "hex"));
  } catch {
    return false;
  }
};

const encodeBinaryLiveFrame = (sessionId, jpegBuf, keepalive = false) => {
  const idBytes = Buffer.from(String(sessionId), "utf8");
  const payload = !keepalive && jpegBuf ? jpegBuf : Buffer.alloc(0);
  const out = Buffer.allocUnsafe(5 + idBytes.length + payload.length);
  out[0] = 0x4c; // 'L'
  out[1] = 0x46; // 'F'
  out[2] = keepalive ? 1 : 0;
  out.writeUInt16BE(idBytes.length, 3);
  idBytes.copy(out, 5);
  if (payload.length > 0) payload.copy(out, 5 + idBytes.length);
  return out;
};

const liveHubs = new Map();

const writeLocalMjpegFrame = (res, jpegBuf) => {
  const header = Buffer.from(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpegBuf.length}\r\n\r\n`, "ascii");
  res.write(header);
  res.write(jpegBuf);
  res.write("\r\n");
};

const writeLocalMjpegKeepalive = (res) => {
  res.write("--frame\r\nContent-Type: text/plain\r\nX-Live-Keepalive: 1\r\nContent-Length: 0\r\n\r\n");
};

const stopLiveHub = (sessionId, reason = "stopped") => {
  const hub = liveHubs.get(sessionId);
  if (!hub) return;
  hub.stopped = true;
  liveHubs.delete(sessionId);
  for (const sub of hub.localSubs) {
    try {
      if (!sub.res.writableEnded && !sub.res.destroyed) sub.res.end();
    } catch { /* ignore */ }
  }
  hub.localSubs.clear();
  for (const [ws] of hub.cloudSubs) {
    try {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "live_ended", sessionId, reason }));
      }
    } catch { /* ignore */ }
  }
  hub.cloudSubs.clear();
};

const stopAllLiveHubs = (reason = "bridge_stopping") => {
  for (const sessionId of [...liveHubs.keys()]) {
    stopLiveHub(sessionId, reason);
  }
};

const runLiveHubLoop = async (hub) => {
  const { sessionId } = hub;
  try {
    while (!hub.stopped && !stopRequested) {
      if (hub.localSubs.size === 0 && hub.cloudSubs.size === 0) break;
      const s = sessions.get(sessionId);
      if (!s || s.handedOff) {
        stopLiveHub(sessionId, !s ? "session_closed" : "handed_off");
        break;
      }

      let anyLocal = false;
      let anyLocalInteractive = false;
      let anyCloudInteractive = false;
      for (const sub of hub.localSubs) {
        if (sub.res.writableEnded || sub.res.destroyed) {
          hub.localSubs.delete(sub);
          continue;
        }
        anyLocal = true;
        if (sub.interactive) anyLocalInteractive = true;
      }
      for (const [ws, sub] of hub.cloudSubs) {
        if (ws.readyState !== WebSocket.OPEN) {
          hub.cloudSubs.delete(ws);
          continue;
        }
        if (sub.interactive) anyCloudInteractive = true;
      }
      if (hub.localSubs.size === 0 && hub.cloudSubs.size === 0) break;

      const targetIntervalMs = anyLocal
        ? (anyLocalInteractive ? 120 : 320)
        : (anyCloudInteractive ? 200 : 500);
      const targetQuality = (anyLocalInteractive || anyCloudInteractive) ? 65 : (anyLocal ? 58 : 56);
      const startedAt = Date.now();

      if ((s.mutingCapture || 0) > 0) {
        const now = Date.now();
        for (const sub of hub.localSubs) {
          if (sub.res.writableLength <= 512 * 1024 && now - sub.lastSentAt >= 2000) {
            try {
              writeLocalMjpegKeepalive(sub.res);
              sub.lastSentAt = now;
            } catch {
              hub.localSubs.delete(sub);
            }
          }
        }
        for (const [ws, sub] of hub.cloudSubs) {
          if (ws.readyState === WebSocket.OPEN && ws.bufferedAmount <= 512 * 1024 && now - sub.lastSentAt >= 2000) {
            try {
              ws.send(encodeBinaryLiveFrame(sessionId, null, true));
              sub.lastSentAt = now;
            } catch {
              hub.cloudSubs.delete(ws);
            }
          }
        }
        await new Promise((r) => setTimeout(r, 120));
        continue;
      }

      let frameBuf = null;
      try {
        if (Date.now() - (s.lastTabSyncAt || 0) > 4000) {
          s.lastTabSyncAt = Date.now();
          await syncTabs(s).catch(() => undefined);
        }
        const page = activePage(s);
        let shot = null;
        try {
          shot = await page.cdp("Page.captureScreenshot", {
            format: "jpeg",
            quality: targetQuality,
            fromSurface: true,
            optimizeForSpeed: true,
          });
        } catch {
          shot = await page.cdp("Page.captureScreenshot", {
            format: "jpeg",
            quality: targetQuality,
            fromSurface: true,
          });
        }
        if (shot?.data) {
          s.lastJpegData = shot.data;
          frameBuf = Buffer.from(shot.data, "base64");
        }
      } catch {
        await new Promise((r) => setTimeout(r, 250));
        continue;
      }

      if (hub.stopped || stopRequested) break;

      const now = Date.now();
      if (frameBuf && frameBuf.length > 0) {
        const changed =
          !hub.lastFrameBuf ||
          hub.lastFrameBuf.length !== frameBuf.length ||
          !hub.lastFrameBuf.equals(frameBuf);
        if (changed) hub.lastFrameBuf = frameBuf;

        for (const sub of hub.localSubs) {
          if (sub.res.writableEnded || sub.res.destroyed) {
            hub.localSubs.delete(sub);
            continue;
          }
          if (sub.res.writableLength > 512 * 1024) continue;
          try {
            if (changed || sub.lastSentAt === 0) {
              writeLocalMjpegFrame(sub.res, frameBuf);
              sub.lastSentAt = now;
            } else if (now - sub.lastSentAt >= 2000) {
              writeLocalMjpegKeepalive(sub.res);
              sub.lastSentAt = now;
            }
          } catch {
            hub.localSubs.delete(sub);
          }
        }

        for (const [ws, sub] of hub.cloudSubs) {
          if (ws.readyState !== WebSocket.OPEN) {
            hub.cloudSubs.delete(ws);
            continue;
          }
          if (ws.bufferedAmount > 512 * 1024) continue;
          try {
            if (changed || sub.lastSentAt === 0) {
              ws.send(encodeBinaryLiveFrame(sessionId, frameBuf, false));
              sub.lastSentAt = now;
            } else if (now - sub.lastSentAt >= 2000) {
              ws.send(encodeBinaryLiveFrame(sessionId, null, true));
              sub.lastSentAt = now;
            }
          } catch {
            hub.cloudSubs.delete(ws);
          }
        }
      }

      const elapsedMs = Date.now() - startedAt;
      const waitMs = Math.max(25, targetIntervalMs - elapsedMs);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  } finally {
    if (liveHubs.get(sessionId) === hub && hub.localSubs.size === 0 && hub.cloudSubs.size === 0) {
      liveHubs.delete(sessionId);
    }
  }
};

const ensureLiveHub = (sessionId) => {
  let hub = liveHubs.get(sessionId);
  if (!hub) {
    hub = {
      sessionId,
      localSubs: new Set(),
      cloudSubs: new Map(),
      lastFrameBuf: null,
      stopped: false,
      running: false,
    };
    liveHubs.set(sessionId, hub);
  }
  return hub;
};

const startLiveHub = (hub) => {
  if (!hub.running) {
    hub.running = true;
    void runLiveHubLoop(hub);
  }
};

const addLocalLiveSub = (sessionId, res, interactive) => {
  const hub = ensureLiveHub(sessionId);
  const sub = { res, interactive: Boolean(interactive), lastSentAt: 0 };
  hub.localSubs.add(sub);
  startLiveHub(hub);
  if (hub.lastFrameBuf && !res.writableEnded && !res.destroyed) {
    try {
      writeLocalMjpegFrame(res, hub.lastFrameBuf);
      sub.lastSentAt = Date.now();
    } catch {
      hub.localSubs.delete(sub);
    }
  }
  return () => {
    hub.localSubs.delete(sub);
    if (liveHubs.get(sessionId) === hub && hub.localSubs.size === 0 && hub.cloudSubs.size === 0) {
      hub.stopped = true;
      liveHubs.delete(sessionId);
    }
  };
};

const setCloudLiveSub = (ws, sessionId, opts = {}) => {
  const s = sessions.get(sessionId);
  if (!s || s.handedOff) {
    if (ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(JSON.stringify({ type: "live_ended", sessionId, reason: !s ? "session_closed" : "handed_off" }));
      } catch { /* ignore */ }
    }
    return;
  }
  const hub = ensureLiveHub(sessionId);
  const existing = hub.cloudSubs.get(ws);
  const sub = existing ?? { ws, interactive: Boolean(opts.interactive), lastSentAt: 0 };
  sub.interactive = Boolean(opts.interactive);
  hub.cloudSubs.set(ws, sub);
  startLiveHub(hub);
  if (hub.lastFrameBuf && sub.lastSentAt === 0 && ws.readyState === WebSocket.OPEN && ws.bufferedAmount <= 512 * 1024) {
    try {
      ws.send(encodeBinaryLiveFrame(sessionId, hub.lastFrameBuf, false));
      sub.lastSentAt = Date.now();
    } catch {
      hub.cloudSubs.delete(ws);
    }
  }
};

const removeCloudLiveSub = (ws, sessionId) => {
  const hub = liveHubs.get(sessionId);
  if (!hub) return;
  hub.cloudSubs.delete(ws);
  if (hub.localSubs.size === 0 && hub.cloudSubs.size === 0) {
    hub.stopped = true;
    liveHubs.delete(sessionId);
  }
};

const removeAllCloudLiveSubs = (ws) => {
  for (const sessionId of [...liveHubs.keys()]) {
    removeCloudLiveSub(ws, sessionId);
  }
};

const buildLocalLiveHeaders = (origin, extra = {}) => ({
  "Access-Control-Allow-Origin": origin,
  "Access-Control-Allow-Private-Network": "true",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Live-Token",
  "Access-Control-Max-Age": "600",
  Vary: "Origin, Access-Control-Request-Private-Network",
  "Cache-Control": "no-store",
  ...extra,
});

const startLocalLiveServer = async () => {
  const server = http.createServer(async (req, res) => {
    const origin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
    if (!isAllowedLocalOrigin(origin)) {
      res.writeHead(403, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify({ error: "forbidden origin" }));
      return;
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204, buildLocalLiveHeaders(origin));
      res.end();
      return;
    }

    let reqUrl;
    try {
      reqUrl = new URL(req.url || "/", "http://127.0.0.1");
    } catch {
      res.writeHead(400, buildLocalLiveHeaders(origin, { "Content-Type": "application/json" }));
      res.end(JSON.stringify({ error: "bad url" }));
      return;
    }

    const token =
      reqUrl.searchParams.get("token") ||
      (typeof req.headers["x-live-token"] === "string" ? req.headers["x-live-token"].trim() : "");

    if (req.method === "GET" && reqUrl.pathname === "/live/ping") {
      const sessionId = reqUrl.searchParams.get("sessionId") || "";
      if (!verifyLocalToken(sessionId, token)) {
        res.writeHead(401, buildLocalLiveHeaders(origin, { "Content-Type": "application/json" }));
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const s = sessions.get(sessionId);
      if (!s || s.handedOff) {
        res.writeHead(s ? 409 : 404, buildLocalLiveHeaders(origin, { "Content-Type": "application/json" }));
        res.end(JSON.stringify({ error: s ? "session handed off" : "session not found" }));
        return;
      }
      res.writeHead(200, buildLocalLiveHeaders(origin, { "Content-Type": "application/json" }));
      res.end(JSON.stringify({ ok: true, mode: "local" }));
      return;
    }

    const streamMatch = /^\/live\/([^/]+)\/stream$/.exec(reqUrl.pathname);
    if (req.method === "GET" && streamMatch) {
      const sessionId = decodeURIComponent(streamMatch[1]);
      if (!verifyLocalToken(sessionId, token)) {
        res.writeHead(401, buildLocalLiveHeaders(origin, { "Content-Type": "application/json" }));
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const s = sessions.get(sessionId);
      if (!s || s.handedOff) {
        res.writeHead(s ? 409 : 404, buildLocalLiveHeaders(origin, { "Content-Type": "application/json" }));
        res.end(JSON.stringify({ error: s ? "session handed off" : "session not found" }));
        return;
      }
      const interactive = reqUrl.searchParams.get("interactive") === "1";
      res.writeHead(
        200,
        buildLocalLiveHeaders(origin, {
          "Content-Type": "multipart/x-mixed-replace; boundary=frame",
          Connection: "keep-alive",
        }),
      );
      const detach = addLocalLiveSub(sessionId, res, interactive);
      req.on("close", detach);
      res.on("close", detach);
      return;
    }

    const inputMatch = /^\/live\/([^/]+)\/input$/.exec(reqUrl.pathname);
    if (req.method === "POST" && inputMatch) {
      const sessionId = decodeURIComponent(inputMatch[1]);
      if (!verifyLocalToken(sessionId, token)) {
        res.writeHead(401, buildLocalLiveHeaders(origin, { "Content-Type": "application/json" }));
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const chunks = [];
      let totalBytes = 0;
      let tooLarge = false;
      for await (const chunk of req) {
        totalBytes += chunk.length;
        if (totalBytes > 64 * 1024) {
          tooLarge = true;
          break;
        }
        chunks.push(chunk);
      }
      if (tooLarge) {
        res.writeHead(413, buildLocalLiveHeaders(origin, { "Content-Type": "application/json" }));
        res.end(JSON.stringify({ error: "payload too large" }));
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        const events = Array.isArray(parsed?.events) ? parsed.events.slice(0, 200) : [];
        const result = events.length
          ? await handlers["session.input"]({ sessionId, events })
          : { sent: 0 };
        res.writeHead(200, buildLocalLiveHeaders(origin, { "Content-Type": "application/json" }));
        res.end(JSON.stringify({ ok: true, ...result }));
      } catch (err) {
        res.writeHead(409, buildLocalLiveHeaders(origin, { "Content-Type": "application/json" }));
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    res.writeHead(404, buildLocalLiveHeaders(origin, { "Content-Type": "application/json" }));
    res.end(JSON.stringify({ error: "not found" }));
  });

  server.on("connection", (socket) => {
    socket.on("error", () => {});
  });
  server.on("clientError", (_err, socket) => {
    socket.on("error", () => {});
    if (socket.writable && !socket.destroyed) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  activeLocalLiveServer = server;
  localLivePort = server.address()?.port ?? null;
};

const resolvedStatusFile = BRIDGE_STATUS_FILE && !BRIDGE_STATUS_FILE.startsWith("__")
  ? BRIDGE_STATUS_FILE
  : path.join(os.tmpdir(), "ego-seo-bridge-status.json");

const writeBridgeStatus = (patch) => {
  try {
    const payload = {
      pid: process.pid,
      platform: process.platform,
      arch: process.arch,
      hostname: os.hostname(),
      nodeVersion: process.version,
      updatedAt: new Date().toISOString(),
      ...patch,
    };
    const tmp = `${resolvedStatusFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), "utf8");
    fs.renameSync(tmp, resolvedStatusFile);
  } catch { /* ignore */ }
};

let stopPromise = null;
const gracefulStop = (reason = "signal") => {
  stopRequested = true;
  if (stopPromise) return stopPromise;
  stopPromise = (async () => {
    stopAllLiveHubs(reason);
    try {
      await closeAllManagedSpaces();
    } finally {
      if (activeWs) {
        try { activeWs.close(1000, reason); } catch { /* ignore */ }
        activeWs = null;
      }
      if (activeServer) {
        activeServer.close();
        activeServer.closeAllConnections?.();
        activeServer = null;
      }
      if (activeLocalLiveServer) {
        activeLocalLiveServer.close();
        activeLocalLiveServer.closeAllConnections?.();
        activeLocalLiveServer = null;
        localLivePort = null;
      }
      if (BRIDGE_MODE === "ws") {
        writeBridgeStatus({ status: "stopped", reason });
      }
      resolveExit?.();
    }
  })();
  return stopPromise;
};

for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => { void gracefulStop(sig); });
}

if (BRIDGE_MODE === "ws") {
  // 云端 SaaS 反向 WebSocket 长连接模式：
  // 1) 通过标准 fetch() + Authorization: Bearer ebk_xxx 换取 30 秒一次性 WS Ticket（避免长密钥出现在 URL 中）；
  // 2) 使用 Node 26 原生 WebSocket 接入 Cloudflare TenantHubAgent DO；
  // 3) 每 25 秒发纯文本 "ping" 命中 Cloudflare setWebSocketAutoResponse("ping","pong") 实现 $0 休眠保活；
  // 4) 仅当前会话后台运行，支持云端下发 shutdown / replaced 优雅退出，绝不写系统开机自启；
  // 5) 同步启动仅监听 127.0.0.1 的本地直连服务，供同机浏览器免中转拉取实时画面与键鼠输入。
  try {
    await startLocalLiveServer();
  } catch (err) {
    localLivePort = null;
    console.error("[ego-bridge] 本地直连服务启动失败（自动降级云端推流）：", err instanceof Error ? err.message : String(err));
  }
  writeBridgeStatus({ status: "connecting" });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let attempt = 0;

  while (!stopRequested) {
    try {
      const ticketRes = await fetch(BRIDGE_TICKET_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${BRIDGE_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          hostname: os.hostname(),
          platform: process.platform,
          arch: process.arch,
          nodeVersion: process.version,
          profileId: PROFILE_ID || "Default",
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (ticketRes.status === 401 || ticketRes.status === 403) {
        const body = await ticketRes.text().catch(() => "");
        writeBridgeStatus({ status: "revoked", error: `连接令牌已失效或被吊销（HTTP ${ticketRes.status}）: ${body.slice(0, 160)}` });
        await gracefulStop("token_revoked");
        break;
      }
      if (!ticketRes.ok) {
        throw new Error(`换取连接票据失败（HTTP ${ticketRes.status}）`);
      }
      const ticketData = await ticketRes.json();
      if (!ticketData?.wsUrl) throw new Error("服务端未返回有效 wsUrl");

      await new Promise((resolveClosed) => {
        const ws = new WebSocket(ticketData.wsUrl);
        activeWs = ws;
        let pingTimer = null;
        let lastPongAt = Date.now();
        let closed = false;

        const finish = (code, reason) => {
          if (closed) return;
          closed = true;
          if (pingTimer) clearInterval(pingTimer);
          removeAllCloudLiveSubs(ws);
          if (activeWs === ws) activeWs = null;
          resolveClosed({ code, reason });
        };

        ws.addEventListener("open", () => {
          attempt = 0;
          lastPongAt = Date.now();
          ws.send(JSON.stringify({
            type: "hello",
            protocolVersion: 1,
            hostname: os.hostname(),
            platform: process.platform,
            arch: process.arch,
            nodeVersion: process.version,
            profileId: PROFILE_ID || "Default",
            pid: process.pid,
            localLive: localLivePort ? { port: localLivePort, secret: LOCAL_LIVE_SECRET } : null,
          }));
          // 每 25 秒发送纯文本 "ping" 触发 Cloudflare DO 边缘 AutoResponse（零休眠唤醒费）
          pingTimer = setInterval(() => {
            if (closed || ws.readyState !== WebSocket.OPEN) return;
            if (Date.now() - lastPongAt > 65_000) {
              try { ws.close(4000, "heartbeat_timeout"); } catch { /* ignore */ }
              return;
            }
            try { ws.send("ping"); } catch { /* ignore */ }
          }, 25_000);
        });

        ws.addEventListener("message", (event) => {
          if (typeof event.data !== "string") return;
          const raw = event.data;
          if (raw === "pong") {
            lastPongAt = Date.now();
            return;
          }
          lastPongAt = Date.now();
          let msg;
          try { msg = JSON.parse(raw); } catch { return; }

          if (msg.type === "welcome") {
            if (Array.isArray(msg.allowedOrigins)) {
              for (const orig of msg.allowedOrigins) {
                if (typeof orig === "string" && /^https?:\/\//i.test(orig)) {
                  localAllowedOrigins.add(orig.replace(/\/+$/, ""));
                }
              }
            }
            writeBridgeStatus({
              status: "connected",
              tenantId: msg.tenantId || null,
              tenantEmail: msg.email || null,
              connectedAt: new Date().toISOString(),
            });
            return;
          }
          if (msg.type === "live_start" && typeof msg.sessionId === "string" && msg.sessionId) {
            setCloudLiveSub(ws, msg.sessionId, { interactive: Boolean(msg.interactive) });
            return;
          }
          if (msg.type === "live_stop" && typeof msg.sessionId === "string" && msg.sessionId) {
            removeCloudLiveSub(ws, msg.sessionId);
            return;
          }
          if (msg.type === "replaced") {
            writeBridgeStatus({ status: "replaced", reason: msg.reason || "新连接已接管当前租户" });
            void gracefulStop("replaced");
            finish(4002, "replaced");
            return;
          }
          if (msg.type === "shutdown") {
            writeBridgeStatus({ status: "stopped", reason: msg.reason || "云端已通知断开连接" });
            void gracefulStop("remote_shutdown");
            finish(1000, "remote_shutdown");
            return;
          }
          if (msg.type === "rpc_req" && msg.id && msg.method) {
            const fn = handlers[msg.method];
            void (async () => {
              try {
                if (!fn) throw new Error(`未知桥接方法：${msg.method}`);
                const result = await fn(msg.params || {}, { isAborted: () => closed || stopRequested });
                if (closed && msg.method === "session.create" && result?.sessionId) {
                  await handlers["session.close"]({ sessionId: result.sessionId }).catch(() => undefined);
                  return;
                }
                if (!closed && ws.readyState === WebSocket.OPEN) {
                  ws.send(JSON.stringify({ type: "rpc_res", id: msg.id, ok: true, result }));
                }
              } catch (error) {
                if (!closed && ws.readyState === WebSocket.OPEN) {
                  ws.send(JSON.stringify({
                    type: "rpc_res",
                    id: msg.id,
                    ok: false,
                    error: error instanceof Error ? error.message : String(error),
                  }));
                }
              }
            })();
          }
        });

        ws.addEventListener("close", (ev) => {
          if (ev.code === 4001 || ev.code === 4002 || ev.reason === "remote_shutdown" || (ev.code === 1000 && stopRequested)) {
            stopRequested = true;
            writeBridgeStatus({ status: ev.code === 4001 ? "revoked" : "stopped", closeCode: ev.code, reason: ev.reason || "" });
          } else if (!stopRequested) {
            writeBridgeStatus({ status: "reconnecting", closeCode: ev.code, reason: ev.reason || "" });
          }
          finish(ev.code, ev.reason);
        });

        ws.addEventListener("error", () => {
          if (!stopRequested) writeBridgeStatus({ status: "reconnecting", error: "websocket_error" });
        });
      });
    } catch (err) {
      if (stopRequested) break;
      writeBridgeStatus({
        status: "reconnecting",
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (stopRequested) break;
    attempt += 1;
    const backoffMs = Math.min(15_000, [1000, 2000, 5000, 10_000, 15_000][Math.min(attempt - 1, 4)]);
    await sleep(backoffMs);
  }
  await gracefulStop("ws_loop_end");
} else {
  const server = http.createServer(async (req, res) => {
    if (req.method !== "POST" || req.url !== "/rpc") {
      res.writeHead(404);
      res.end("not found");
      return;
    }
    if (req.headers.authorization !== `Bearer ${BRIDGE_TOKEN}`) {
      res.writeHead(401);
      res.end("unauthorized");
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let clientGone = false;
    const markGone = () => {
      if (!res.writableEnded) clientGone = true;
    };
    req.on("close", markGone);
    res.on("close", markGone);
    try {
      const { method, params = {} } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const fn = handlers[method];
      if (!fn) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: `未知桥接方法：${method}` }));
        return;
      }
      const inflightKey = ++inflightSeq;
      if (!String(method).startsWith("debug.")) {
        inflight.set(inflightKey, { method, at: Date.now(), sessionId: params?.sessionId ?? null, url: typeof params?.url === "string" ? params.url.slice(0, 120) : params?.pageUrl ? String(params.pageUrl).slice(0, 120) : null });
      }
      let result;
      try {
        result = await fn(params, { isAborted: () => clientGone });
      } finally {
        inflight.delete(inflightKey);
      }
      // 关键防泄漏：若调用方在 session.create 期间已超时断开，立刻回滚关闭/归还刚建好的会话，绝不遗留孤儿标签
      if (clientGone) {
        if (method === "session.create" && result?.sessionId) {
          await handlers["session.close"]({ sessionId: result.sessionId }).catch(() => undefined);
        }
        return;
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, result }));
    } catch (error) {
      if (clientGone || res.writableEnded) return;
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }));
    }
  });

  activeServer = server;
  server.on("connection", (socket) => {
    socket.on("error", () => {});
  });
  server.on("clientError", (_err, socket) => {
    socket.on("error", () => {});
    if (socket.writable && !socket.destroyed) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  // ego-browser nodejs 会缓冲 stdout 直到脚本结束，因此通过原子写入就绪文件实时通知父进程端口号
  const readyTmp = `${READY_FILE}.tmp`;
  fs.writeFileSync(readyTmp, JSON.stringify({ port }), "utf8");
  fs.renameSync(readyTmp, READY_FILE);
}

// 保持事件循环常驻，直到收到 shutdown 或父进程退出信号
await exitPromise;
// 云端 WS 守护模式在完成优雅清理后显式退出进程，确保不因底层浏览器句柄残留导致进程常驻
if (BRIDGE_MODE === "ws") {
  process.exit(0);
}
