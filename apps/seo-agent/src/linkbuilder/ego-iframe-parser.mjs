/**
 * Ego Lite 原生快照中的跨域 `<iframe>` 解析器（零外部依赖，纯 ESM）：
 * - 当 `evalInFrame` 因同源/OOPIF 限制无法穿透第三方内嵌表单（如 Google Forms / Tally / Airtable / Typeform / Disqus）时，
 *   从 `page.snapshot({ scope: "full_page" })` 输出中提取非噪声子框的可见文字与交互控件，并记录可恢复的 `@ref` 元数据。
 */

/** 人机验证帧：默认当噪声跳过，但点验证码时恰恰需要它们里面的元素编号。 */
const CAPTCHA_IFRAME_HOSTS = [
  "recaptcha",
  "hcaptcha.com",
  "challenges.cloudflare.com",
  "turnstile",
];

const NOISE_IFRAME_HOSTS = [
  "doubleclick.net",
  "googlesyndication.com",
  "googletagmanager.com",
  "google-analytics.com",
  "googleadservices.com",
  "facebook.com/tr",
  "connect.facebook.net",
  "stripe.com",
  "js.stripe.com",
  "intercom",
  "crisp.chat",
  "hotjar.com",
  "clarity.ms",
  "accounts.google.com/gsi/",
];

/** 识别子 frame URL 对应的人机验证类型（可穿透 Closed Shadow DOM 内的 OOPIF）。 */
export function detectCaptchaKindFromFrameUrl(url) {
  const raw = String(url || "").trim().toLowerCase();
  if (!raw) return null;
  if (raw.includes("challenges.cloudflare.com") || raw.includes("turnstile")) return "Cloudflare Turnstile";
  if (raw.includes("hcaptcha.com")) return "hCaptcha";
  if (
    (raw.includes("recaptcha/api2/anchor") || raw.includes("recaptcha/enterprise/anchor") || raw.includes("recaptcha/api2/bframe")) &&
    !raw.includes("size=invisible")
  ) {
    return "reCAPTCHA";
  }
  return null;
}

export function isCaptchaIframeUrl(url) {
  const raw = String(url || "").trim().toLowerCase();
  return Boolean(raw && CAPTCHA_IFRAME_HOSTS.some((needle) => raw.includes(needle)));
}

/** 过滤空白/伪协议/广告/统计/支付/验证码等无需 AI 读取的噪声 iframe URL */
export function isNoiseIframeUrl(url, options = {}) {
  const raw = String(url || "").trim().toLowerCase();
  if (!raw || raw === "about:blank" || raw.startsWith("javascript:") || raw.startsWith("data:")) {
    return true;
  }
  // 人机验证帧默认仍是噪声；采集页面元素时显式放行，否则验证码复选框永远拿不到可点的元素编号
  if (isCaptchaIframeUrl(raw)) {
    return options?.allowCaptcha !== true;
  }
  return NOISE_IFRAME_HOSTS.some((needle) => raw.includes(needle));
}

function unescapeQuoted(raw) {
  return String(raw || "")
    .replace(/\\"/g, '"')
    .replace(/\\n/g, " ")
    .replace(/\\\\/g, "\\")
    .trim();
}

function hostOf(url) {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "");
  } catch {
    return String(url || "").slice(0, 60);
  }
}

function extractRefAttr(line) {
  const start = line.indexOf("[ref=");
  if (start < 0 || !line.endsWith("]")) return null;
  const inside = line.slice(start + 1, -1);
  const m = /^ref=(\d+)(?:,\s*(.*))?$/.exec(inside);
  if (!m) return null;
  return { refNum: m[1], attrs: m[2] || "", beforeBracket: line.slice(0, start).trimEnd() };
}

function parseUrlAttr(attrs) {
  const m = /(?:^|,\s*)url=([^\s,\]]+(?:\s*[^\s,\]]+)*?)(?:,\s*[a-zA-Z_]+=|$)/.exec(attrs);
  if (m) return m[1].trim();
  const simple = /(?:^|,\s*)url=(\S+)/.exec(attrs);
  return simple ? simple[1].replace(/,$/, "").trim() : "";
}

function parseValueAttr(attrs) {
  const quoted = /(?:^|,\s*)value="((?:[^"\\]|\\.)*)"/.exec(attrs);
  if (quoted) return unescapeQuoted(quoted[1]);
  const unquoted = /(?:^|,\s*)value=([^\s,\]]+)/.exec(attrs);
  return unquoted ? unquoted[1].trim() : "";
}

function collectTextboxValue(lines, lineIdx, parentIndent, ownName) {
  const chunks = [];
  for (let j = lineIdx + 1; j < lines.length && j <= lineIdx + 12; j++) {
    const raw = lines[j];
    if (!raw.trim()) continue;
    const indent = raw.search(/\S/);
    if (indent <= parentIndent) break;
    const trimmed = raw.trim();
    if (/\[ref=\d+/.test(trimmed)) break;
    const tm = /^(?:text|statictext)\s+"((?:[^"\\]|\\.)*)"/.exec(trimmed);
    if (!tm) continue;
    const txt = unescapeQuoted(tm[1]);
    if (!txt || txt === ownName || SKIP_BOILERPLATE_TEXT.test(txt)) continue;
    chunks.push(txt);
  }
  return chunks.join(" ").trim();
}

const PASSWORD_FIELD_RE = /password|passwd|pwd|密码|口令/i;
const MULTILINE_NAME_RE = /description|about|bio|summary|comment|message|details|review|简介|描述|评论|正文/i;
function parseRoleAndName(prefix) {
  const trimmed = prefix.trim();
  const sp = /^([a-zA-Z0-9_-]+)(?:\s+"((?:[^"\\]|\\.)*)")?/.exec(trimmed);
  if (!sp) return { role: "", name: "" };
  return {
    role: sp[1].toLowerCase(),
    name: sp[2] !== undefined ? unescapeQuoted(sp[2]) : "",
  };
}

const SKIP_BOILERPLATE_TEXT = /^(您的回答|未共享的内容|切勿通过 Google 表单提交密码。|\* 表示必填|此问题为必填|帮助和反馈|清除表单内容|Your answer|Required)$/i;

const INTERACTIVE_ROLE_MAP = {
  textbox: { tag: "input", type: "text" },
  searchbox: { tag: "input", type: "search" },
  spinbutton: { tag: "input", type: "number" },
  radiobutton: { tag: "input", type: "radio" },
  checkbox: { tag: "input", type: "checkbox" },
  switch: { tag: "input", type: "checkbox" },
  combobox: { tag: "select", role: "combobox" },
  listbox: { tag: "select", role: "listbox" },
  button: { tag: "button" },
  anchor: { tag: "a" },
  link: { tag: "a" },
  option: { tag: "div", role: "option" },
  menuitem: { tag: "div", role: "menuitem" },
  tab: { tag: "div", role: "tab" },
};

function peekChildText(lines, lineIdx, parentIndent) {
  for (let j = lineIdx + 1; j < lines.length && j <= lineIdx + 6; j++) {
    const raw = lines[j];
    if (!raw.trim()) continue;
    const indent = raw.search(/\S/);
    if (indent <= parentIndent) break;
    const trimmed = raw.trim();
    const tm = /^text\s+"((?:[^"\\]|\\.)*)"/.exec(trimmed);
    if (tm) {
      const txt = unescapeQuoted(tm[1]);
      if (txt && !SKIP_BOILERPLATE_TEXT.test(txt)) return txt;
    }
  }
  return "";
}

/**
 * 解析 Ego Lite `full_page` 快照里的非同源非噪声 `iframe` 子树。
 * @param {string} rawSnapshot
 * @param {{ startFrameIndex?: number; skipUrls?: Set<string> | string[]; maxElements?: number; maxTextChars?: number }} [options]
 */
export function parseEgoIframeSnapshot(rawSnapshot, options = {}) {
  const lines = String(rawSnapshot || "").split(/\r?\n/);
  const skipUrls = new Set(
    Array.from(options.skipUrls || []).map((u) => String(u || "").split("#")[0].replace(/\/+$/, "")),
  );
  const maxElements = options.maxElements ?? 200;
  const maxTextChars = options.maxTextChars ?? 2600;
  let frameIndex = options.startFrameIndex ?? 1;

  const elements = [];
  const metas = new Map();
  const textSections = [];
  const links = [];
  let totalTextLen = 0;

  let i = 0;
  while (i < lines.length && elements.length < maxElements) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed.startsWith("iframe ")) {
      i++;
      continue;
    }
    const iframeIndent = line.search(/\S/);
    const refParsed = extractRefAttr(line);
    const frameUrl = refParsed ? parseUrlAttr(refParsed.attrs) : "";
    const normFrameUrl = frameUrl.split("#")[0].replace(/\/+$/, "");

    // 找到该 iframe 子树的结束行号
    let end = i + 1;
    while (end < lines.length) {
      const next = lines[end];
      if (next.trim() && next.search(/\S/) <= iframeIndent) break;
      end++;
    }

    if (!frameUrl || isNoiseIframeUrl(frameUrl, { allowCaptcha: options.allowCaptcha }) || skipUrls.has(normFrameUrl)) {
      i = end;
      continue;
    }

    const curFrameIndex = frameIndex++;
    const prefix = `f${curFrameIndex}e`;
    let localSeq = 0;
    const seenTexts = new Set();
    const frameTexts = [];
    let frameTextLen = 0;
    const occurrenceMap = new Map();

    for (let k = i + 1; k < end; k++) {
      const sub = lines[k];
      const subTrim = sub.trim();
      if (!subTrim) continue;
      const subIndent = sub.search(/\S/);

      // 收集 text / heading / root 行文本
      const textMatch = /^(?:text|heading|root)\s+"((?:[^"\\]|\\.)*)"/.exec(subTrim);
      if (textMatch) {
        const txt = unescapeQuoted(textMatch[1]);
        if (txt && txt.length >= 2 && !SKIP_BOILERPLATE_TEXT.test(txt) && !seenTexts.has(txt)) {
          seenTexts.add(txt);
          if (frameTextLen < 1800) {
            frameTexts.push(txt);
            frameTextLen += txt.length + 1;
          }
        }
      }

      if (elements.length >= maxElements) continue;

      const parsedRef = extractRefAttr(sub);
      if (!parsedRef) continue;
      const { role, name: rawName } = parseRoleAndName(parsedRef.beforeBracket);
      const mapped = INTERACTIVE_ROLE_MAP[role];
      if (!mapped) continue;

      let name = rawName;
      if (!name) {
        name = peekChildText(lines, k, subIndent);
      }
      if (!name && role === "textbox") name = "textbox";
      if (!name && role === "button") name = "button";
      if (!name && (role === "anchor" || role === "link")) {
        const hrefPreview = parseUrlAttr(parsedRef.attrs);
        if (!hrefPreview) continue;
        name = hrefPreview.slice(0, 80);
      }

      const cleanName = String(name || role).slice(0, 120);
      const occKey = `${normFrameUrl}|${role}|${cleanName}`;
      const occ = occurrenceMap.get(occKey) || 0;
      occurrenceMap.set(occKey, occ + 1);

      const ref = `${prefix}${++localSeq}`;
      const elInfo = {
        ref,
        tag: mapped.tag,
        name: cleanName,
        frame: curFrameIndex,
        inViewport: true,
      };
      const attrLower = parsedRef.attrs.toLowerCase();
      if (role === "textbox" && (/\bmultiline\b/i.test(attrLower) || MULTILINE_NAME_RE.test(cleanName))) {
        elInfo.tag = "textarea";
        delete elInfo.type;
      } else if (mapped.type) {
        elInfo.type = mapped.type;
      }
      if (mapped.role) elInfo.role = mapped.role;

      if (role === "textbox" || role === "searchbox" || role === "spinbutton" || role === "combobox") {
        const rawVal = parseValueAttr(parsedRef.attrs) || (rawName ? collectTextboxValue(lines, k, subIndent, cleanName) : "");
        if (rawVal) {
          elInfo.value = PASSWORD_FIELD_RE.test(cleanName) ? "(已填写)" : rawVal.slice(0, 120);
        }
      }
      if (mapped.type === "checkbox" || mapped.type === "radio") {
        elInfo.checked = /\bchecked\b/.test(attrLower) && !/checked=false/.test(attrLower);
      }
      if (/\bdisabled\b/.test(attrLower)) elInfo.disabled = true;
      if (/\brequired\b/.test(attrLower) || cleanName.endsWith("*")) elInfo.required = true;
      if (mapped.tag === "a") {
        const href = parseUrlAttr(parsedRef.attrs);
        if (href) {
          elInfo.href = href.slice(0, 200);
          links.push({ href, text: cleanName, frameUrl });
        }
      }

      elements.push(elInfo);
      metas.set(ref, {
        frameId: null,
        frameIndex: curFrameIndex,
        egoRef: `@${parsedRef.refNum}`,
        egoRole: role,
        egoName: cleanName,
        egoFrameUrl: normFrameUrl,
        egoOccurrence: occ,
      });
    }

    if (frameTexts.length > 0 && totalTextLen < maxTextChars) {
      const host = hostOf(frameUrl);
      const joined = frameTexts.join("\n").slice(0, Math.max(0, maxTextChars - totalTextLen));
      if (joined) {
        textSections.push(`[内嵌子框 ${host}]\n${joined}`);
        totalTextLen += joined.length + 24;
      }
    }

    i = end;
  }

  return {
    elements,
    metas,
    iframeText: textSections.join("\n\n"),
    links,
  };
}

/**
 * 当缓存的 `@ref` 因并发 CDP 截图等原因失效时，重新从最新 `full_page` 快照中按原语义信息找回新 `@ref`。
 * @param {string} rawSnapshot
 * @param {{ egoFrameUrl?: string; egoRole?: string; egoName?: string; egoOccurrence?: number } | null | undefined} targetMeta
 * @returns {string | null}
 */
export function findMatchingEgoRef(rawSnapshot, targetMeta) {
  if (!targetMeta?.egoRole || !rawSnapshot) return null;
  const parsed = parseEgoIframeSnapshot(rawSnapshot, { maxElements: 500, maxTextChars: 100, allowCaptcha: true });
  let firstFallback = null;
  for (const meta of parsed.metas.values()) {
    if (meta.egoFrameUrl !== targetMeta.egoFrameUrl) continue;
    if (meta.egoRole !== targetMeta.egoRole) continue;
    if (meta.egoName !== targetMeta.egoName) continue;
    if (meta.egoOccurrence === (targetMeta.egoOccurrence ?? 0)) return meta.egoRef;
    if (!firstFallback) firstFallback = meta.egoRef;
  }
  return firstFallback;
}
