export type HumanFocusMeta = {
  tag: string;
  type: string;
  role: string;
  name: string;
};

export type HumanTraceEvent =
  | {
      kind: "click";
      at: number;
      tag: string;
      type: string;
      role: string;
      name: string;
      checked?: boolean | null;
      url?: string;
    }
  | {
      kind: "type";
      at: number;
      field: string;
      text: string;
    }
  | {
      kind: "type_sensitive";
      at: number;
      category: string;
    }
  | {
      kind: "press";
      at: number;
      key: string;
    }
  | {
      kind: "desktop_handoff";
      at: number;
    };

const SENSITIVE_FIELD_RE =
  /password|passwd|pwd|密码|口令|phone|mobile|tel|手机|电话|验证码|校验码|短信|动态码|otp|pin|passcode|verification|captcha|code|token|secret|cvv|card/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const INLINE_EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const DIGIT_RUN_RE = /\d{6,}/g;
// 自动聚焦、Tab 或跨域组件可能没有可靠的字段名。仅保留能明确识别的公开资料输入。
const PUBLIC_FIELD_RE = /^(?:category|categories|tags?|nickname|display name|company name|product name|分类|类别|标签|昵称|显示名称|公司名称|产品名称)$/i;

function sensitiveCategory(focus: HumanFocusMeta | null, text: string): string | null {
  const inputType = (focus?.type ?? "").toLowerCase();
  const fieldName = focus?.name ?? "";
  if (inputType === "password" || /password|passwd|pwd|密码|口令/i.test(fieldName)) return "密码";
  if (inputType === "tel" || /phone|mobile|tel|手机|电话/i.test(fieldName)) return "手机号";
  if (/验证码|校验码|短信|动态码|otp|pin|passcode|verification|captcha|code/i.test(fieldName)) return "验证码";
  if (SENSITIVE_FIELD_RE.test(fieldName)) return "敏感字段";
  const trimmed = text.trim();
  if (/^\+?[\d\-\s]{7,18}$/.test(trimmed) && /\d{7,}/.test(trimmed.replace(/\D/g, ""))) return "手机号";
  if (/^\d{4,8}$/.test(trimmed)) return "验证码";
  if (EMAIL_RE.test(trimmed)) return "邮箱";
  if (!focus || !["input", "textarea", "select"].includes(focus.tag) || !PUBLIC_FIELD_RE.test(fieldName.trim())) return "输入内容";
  return null;
}

function sanitizeText(raw: string, trimEdges = true): string {
  const cleaned = raw
    .replace(/https?:\/\/[^\s，。]+/gi, shortUrlPath)
    .replace(/((?:验证码|校验码|动态码|密码|口令|otp|passcode|verification code|token|password)\s*(?:为|是|[:：=]|is)?\s*)[a-z0-9_-]*\d[a-z0-9_-]*/gi, "$1[已脱敏]")
    .replace(INLINE_EMAIL_RE, "[邮箱]")
    .replace(DIGIT_RUN_RE, "[数字]")
    .replace(/\s+/g, " ")
    .slice(0, 60);
  return trimEdges ? cleaned.trim() : cleaned;
}

/**
 * 将人工在实时画面中输入的文本追加到轨迹并执行严格脱敏：
 * 密码/手机号/验证码/邮箱等敏感信息绝不保留原文；非敏感连续输入合并为单条记录后再次脱敏。
 */
export function appendHumanTextEvent(trace: HumanTraceEvent[], focus: HumanFocusMeta | null, rawText: string) {
  if (!rawText) return;
  const at = Date.now();
  const prev = trace.at(-1);

  const cat = sensitiveCategory(focus, rawText);
  if (cat) {
    if (prev?.kind === "type_sensitive" && prev.category === cat) {
      prev.at = at;
      return;
    }
    if (trace.length >= 60) return;
    trace.push({ kind: "type_sensitive", at, category: cat });
    return;
  }

  const field = focus?.name ? sanitizeText(focus.name).slice(0, 32) : "";
  if (prev?.kind === "type" && prev.field === field && at - prev.at < 8000) {
    const mergedRaw = `${prev.text}${rawText}`;
    const mergedCat = sensitiveCategory(focus, mergedRaw);
    if (mergedCat) {
      trace[trace.length - 1] = { kind: "type_sensitive", at, category: mergedCat };
      return;
    }
    prev.text = sanitizeText(mergedRaw, false);
    prev.at = at;
    return;
  }

  if (trace.length >= 60) return;
  const safe = sanitizeText(rawText, true);
  if (!safe) return;
  trace.push({ kind: "type", at, field, text: safe });
}

function formatClickStep(ev: Extract<HumanTraceEvent, { kind: "click" }>): string | null {
  const label = sanitizeText(ev.name).slice(0, 40);
  if (ev.type === "checkbox" || ev.role === "checkbox" || ev.role === "switch") {
    const verb = ev.checked === false ? "取消勾选" : "勾选";
    return label ? `${verb}「${label}」` : `${verb}复选框`;
  }
  if (ev.type === "radio" || ev.role === "radio") {
    return label ? `选择「${label}」` : "选择单选项";
  }
  if (["input", "textarea", "select"].includes(ev.tag)) {
    return label ? `聚焦「${label}」` : null;
  }
  if (label) return `点击「${label}」`;
  if (ev.role) return `点击 ${ev.role}`;
  return null;
}

function shortUrlPath(raw: string): string {
  if (!raw) return "";
  try {
    const u = new URL(raw);
    if (u.protocol !== "https:" && u.protocol !== "http:") return "";
    const path = u.pathname.replace(/\/(?:[\w-]{16,}|[\w-]*\d[\w-]{3,})(?=\/|$)/g, "/…");
    return `${u.hostname}${path}`.slice(0, 80);
  } catch {
    return "";
  }
}

export function summarizeHumanTrace(input: {
  kind: string;
  instruction: string;
  beforeUrl: string;
  afterUrl: string;
  trace: HumanTraceEvent[];
}): { shortSummary: string; markdownEntry: string; stepCount: number } {
  const steps: string[] = [];
  const pushStep = (text: string | null) => {
    if (!text) return;
    if (steps.at(-1) === text) return;
    steps.push(text);
  };

  let hadDesktopHandoff = false;
  for (let i = 0; i < input.trace.length; i++) {
    const ev = input.trace[i];
    if (ev.kind === "desktop_handoff") {
      hadDesktopHandoff = true;
      continue;
    }
    if (ev.kind === "click") {
      const next = input.trace[i + 1];
      // 聚焦输入框紧接着就输入时，直接由后续输入步表达，减少冗余
      if (["input", "textarea"].includes(ev.tag) && (next?.kind === "type" || next?.kind === "type_sensitive")) {
        continue;
      }
      pushStep(formatClickStep(ev));
      continue;
    }
    if (ev.kind === "type_sensitive") {
      pushStep(`填入${ev.category}（已脱敏）`);
      continue;
    }
    if (ev.kind === "type") {
      if (!PUBLIC_FIELD_RE.test(ev.field) || ["captcha", "cloudflare", "login", "email_code"].includes(input.kind)) {
        pushStep("填入内容（已脱敏）");
        continue;
      }
      const text = ev.text.trim();
      if (!text) continue;
      const target = ev.field ? `在「${ev.field}」输入「${text}」` : `输入「${text}」`;
      pushStep(target);
      continue;
    }
    if (ev.kind === "press") {
      pushStep(`按键 ${ev.key}`);
    }
  }

  const trimmedSteps = steps.slice(0, 10);
  const beforePath = shortUrlPath(input.beforeUrl);
  const afterPath = shortUrlPath(input.afterUrl);
  const urlChanged = Boolean(beforePath && afterPath && beforePath !== afterPath);

  const parts: string[] = [];
  if (trimmedSteps.length) parts.push(trimmedSteps.join(" → "));
  if (hadDesktopHandoff) parts.push("期间曾切至桌面浏览器处理");
  if (urlChanged) parts.push(`页面跳转：${beforePath} → ${afterPath}`);
  if (!parts.length) {
    parts.push(afterPath ? `在 ${afterPath} 完成「${input.kind}」处理` : `完成「${input.kind}」人工处理`);
  }

  const shortSummary = parts.join("；").slice(0, 220);
  const safeReason = sanitizeText(input.instruction).slice(0, 48);
  const label = safeReason ? `${input.kind}（${safeReason}）` : input.kind;
  const markdownEntry = `- [${label}] ${shortSummary}`;
  return { shortSummary, markdownEntry, stepCount: trimmedSteps.length };
}

const ACCOUNT_SECTION_HEADER = "### 站点复用账号";
const SECTION_HEADER = "### 人工实操记录";
const RUN_HISTORY_HEADER = "### 历史执行参考";
const API_ENDPOINT_HEADER = "### 提交接口记录";
const MAX_ACCOUNT_ENTRIES = 2;
const MAX_TRACE_ENTRIES = 5;
const MAX_RUN_HISTORY_ENTRIES = 5;
const MAX_API_ENDPOINT_ENTRIES = 3;
const MAX_AI_NOTES = 20000;
const SENSITIVE_ASSIGN_RE = /(password|passwd|pwd|secret|token|otp|passcode|验证码|口令)\s*[:=：]\s*\S+/gi;

export type AccountReuseNoteInput = {
  method?: string | null;
  email?: string | null;
  status?: string | null;
  hasPassword?: boolean;
  note?: string | null;
  profileUrl?: string | null;
};

/** 生成可安全写入 AI 笔记「### 站点复用账号」的通用复用记录（不含明文密码）。 */
export function formatAccountReuseNote(input: AccountReuseNoteInput): string | null {
  const email = (input.email ?? "").replace(/\s+/g, " ").trim();
  const method = (input.method ?? "").trim();
  if (!email && !method) return null;

  const cleanedNote = (input.note ?? "")
    .replace(SENSITIVE_ASSIGN_RE, "$1:[已脱敏]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 160);
  const usernameMatch = /\busername\s*[:=：]\s*([^\s|,;]+)/i.exec(cleanedNote);
  const username = usernameMatch ? usernameMatch[1].trim() : "";
  const remainingNote = usernameMatch
    ? cleanedNote
        .replace(usernameMatch[0], "")
        .replace(/^[\s|·,;]+|[\s|·,;]+$/g, "")
        .trim()
    : cleanedNote;
  const extraNote =
    remainingNote && !/^自动接管 Google OAuth 登录$/.test(remainingNote) ? remainingNote.slice(0, 100) : "";

  const profileUrl =
    input.profileUrl && /^https?:\/\//i.test(input.profileUrl.trim()) ? input.profileUrl.trim().slice(0, 180) : "";

  if (method === "google") {
    const parts = [
      email ? `邮箱: ${email}` : null,
      username ? `用户名: ${username}` : null,
      extraNote ? `备注: ${extraNote}` : null,
      profileUrl ? `主页: ${profileUrl}` : null,
      "下次直接调用 google_login 复用，切勿重复注册",
    ].filter(Boolean);
    return `- [Google·通用复用] ${parts.join(" | ")}`;
  }

  const pwdState = input.hasPassword
    ? "已加密存入本站账号库（下次登录直接调用 fill_password 自动填写，切勿重复注册）"
    : "未保存密码";
  const parts = [
    email ? `邮箱: ${email}` : null,
    username ? `用户名: ${username}` : null,
    extraNote ? `备注: ${extraNote}` : null,
    `密码: ${pwdState}`,
    profileUrl ? `主页: ${profileUrl}` : null,
  ].filter(Boolean);
  return `- [邮箱密码·通用复用] ${parts.join(" | ")}`;
}

function sanitizeRunText(raw: string, maxLen: number): string {
  return raw
    .replace(INLINE_EMAIL_RE, "[邮箱]")
    .replace(SENSITIVE_ASSIGN_RE, "$1:[已脱敏]")
    .replace(DIGIT_RUN_RE, "[数字]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export type RunAttemptSummaryInput = {
  kind: "publish" | "explore" | "article";
  outcome: "submitted" | "explored" | "blocked" | "needs_human" | "failed";
  blockCode?: string | null;
  reason: string;
  startUrl: string;
  lastUrl?: string | null;
  filledFields?: string[];
  failedSteps?: string[];
  notes?: string[];
  stepsUsed?: number;
  maxSteps?: number;
  date?: Date;
};

/** 生成单次执行结果的脱敏精简摘要，写入站点「历史执行参考」供后续任务避坑复用。 */
export function summarizeRunAttempt(input: RunAttemptSummaryInput): string {
  const d = input.date ?? new Date();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const kindLabel = input.kind === "explore" ? "探索" : input.kind === "article" ? "发文" : "发布";
  const outcomeLabel =
    input.outcome === "submitted"
      ? "已提交"
      : input.outcome === "explored"
        ? "已探索"
        : input.outcome === "needs_human"
          ? "待人工"
          : input.outcome === "failed"
            ? "失败"
            : input.blockCode
              ? `受阻(${input.blockCode})`
              : "受阻";

  const parts: string[] = [];
  const startPath = shortUrlPath(input.startUrl);
  const lastPath = input.lastUrl ? shortUrlPath(input.lastUrl) : "";
  if (lastPath && lastPath !== startPath) {
    parts.push(`到达 ${lastPath}`);
  }

  const safeFields: string[] = [];
  for (const field of input.filledFields ?? []) {
    if (!field || SENSITIVE_FIELD_RE.test(field)) continue;
    const clean = sanitizeRunText(field, 24);
    if (clean && !safeFields.includes(clean)) safeFields.push(clean);
  }
  if (safeFields.length) {
    parts.push(`已填 ${safeFields.slice(0, 6).join("/")}${safeFields.length > 6 ? `等${safeFields.length}项` : ""}`);
  }

  const safeNotes: string[] = [];
  for (const note of input.notes ?? []) {
    const clean = sanitizeRunText(note, 48);
    if (clean && !safeNotes.includes(clean)) safeNotes.push(clean);
  }
  if (safeNotes.length) {
    parts.push(`发现 ${safeNotes.slice(-2).join(" / ")}`);
  }

  const safeFailed: string[] = [];
  for (const step of input.failedSteps ?? []) {
    const clean = sanitizeRunText(step, 64);
    if (clean && !safeFailed.includes(clean)) safeFailed.push(clean);
  }
  if (safeFailed.length) {
    parts.push(`踩坑 ${safeFailed.slice(-2).join("；")}`);
  }

  const cleanReason = sanitizeRunText(input.reason || "未完成", 110) || "未完成";
  const stepSuffix =
    input.stepsUsed && input.maxSteps && (input.outcome === "failed" || input.outcome === "blocked")
      ? ` (${input.stepsUsed}/${input.maxSteps}步)`
      : "";
  parts.push(`结果 ${cleanReason}${stepSuffix}`);

  const body = parts.join("；").slice(0, 280);
  return `- [${mm}/${dd} ${kindLabel}·${outcomeLabel}] ${body}`;
}

function splitNamedSection(aiNotes: string, header: string): { base: string; entries: string[] } {
  const normalized = (aiNotes ?? "").trim();
  if (!normalized) return { base: "", entries: [] };
  const idx = normalized.indexOf(header);
  if (idx === -1) return { base: normalized, entries: [] };
  const before = normalized.slice(0, idx).trim();
  const rest = normalized.slice(idx + header.length);
  const nextHeading = rest.search(/\n#{1,3}\s+/);
  const sectionBody = (nextHeading === -1 ? rest : rest.slice(0, nextHeading)).trim();
  const after = nextHeading === -1 ? "" : rest.slice(nextHeading).trim();
  const base = [before, after].filter(Boolean).join("\n\n").trim();
  const entries = sectionBody
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- "));
  return { base, entries };
}

function splitPlaybookSections(aiNotes: string): {
  base: string;
  accountEntries: string[];
  humanEntries: string[];
  historyEntries: string[];
  apiEntries: string[];
} {
  const zero = splitNamedSection(aiNotes, ACCOUNT_SECTION_HEADER);
  const first = splitNamedSection(zero.base, SECTION_HEADER);
  const second = splitNamedSection(first.base, RUN_HISTORY_HEADER);
  const third = splitNamedSection(second.base, API_ENDPOINT_HEADER);
  return {
    base: third.base,
    accountEntries: zero.entries,
    humanEntries: first.entries,
    historyEntries: second.entries,
    apiEntries: third.entries,
  };
}

function dedupeKeepLast(entries: string[], max: number, keyExtractor?: (line: string) => string): string[] {
  const unique: string[] = [];
  for (const item of entries) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const key = keyExtractor ? keyExtractor(trimmed) : trimmed;
    const filtered = unique.filter((existing) => (keyExtractor ? keyExtractor(existing) : existing) !== key);
    filtered.push(trimmed);
    unique.splice(0, unique.length, ...filtered);
  }
  return unique.slice(-max);
}

function endpointEntryKey(line: string): string {
  const m = /^- \[([^\]]+)\]/.exec(line.trim());
  return m ? m[1] : line.trim();
}

function accountEntryKey(line: string): string {
  const kind = endpointEntryKey(line);
  const email = /邮箱:\s*([^\s|]+)/.exec(line);
  return email ? `${kind}|${email[1].toLowerCase()}` : kind;
}

function formatPlaybookSections(
  base: string,
  accountEntries: string[],
  humanEntries: string[],
  historyEntries: string[],
  apiEntries: string[],
): string {
  const keptAccounts = dedupeKeepLast(accountEntries, MAX_ACCOUNT_ENTRIES, accountEntryKey);
  const keptHuman = dedupeKeepLast(humanEntries, MAX_TRACE_ENTRIES);
  const keptApi = dedupeKeepLast(apiEntries, MAX_API_ENDPOINT_ENTRIES, endpointEntryKey);
  const keptHistory = dedupeKeepLast(historyEntries, MAX_RUN_HISTORY_ENTRIES);
  const blocks: string[] = [];
  if (keptAccounts.length) blocks.push(`${ACCOUNT_SECTION_HEADER}\n${keptAccounts.join("\n")}`);
  if (keptHuman.length) blocks.push(`${SECTION_HEADER}\n${keptHuman.join("\n")}`);
  if (keptApi.length) blocks.push(`${API_ENDPOINT_HEADER}\n${keptApi.join("\n")}`);
  if (keptHistory.length) blocks.push(`${RUN_HISTORY_HEADER}\n${keptHistory.join("\n")}`);
  const tail = blocks.join("\n\n");
  const normalizedBase = base.trim();
  if (!tail) return normalizedBase.slice(0, MAX_AI_NOTES);
  if (!normalizedBase) return tail.slice(0, MAX_AI_NOTES);
  const maxBase = Math.max(0, MAX_AI_NOTES - tail.length - 2);
  const trimmedBase = normalizedBase.length > maxBase ? normalizedBase.slice(0, maxBase).trim() : normalizedBase;
  return trimmedBase ? `${trimmedBase}\n\n${tail}` : tail.slice(0, MAX_AI_NOTES);
}

/** 将站点通用复用账号信息合并入 AI 笔记「### 站点复用账号」小节（去重、不含明文密码）。 */
export function mergeAccountIntoAiNotes(existingAiNotes: string, entry: string): string {
  const { base, accountEntries, humanEntries, historyEntries, apiEntries } = splitPlaybookSections(existingAiNotes);
  return formatPlaybookSections(base, [...accountEntries, entry], humanEntries, historyEntries, apiEntries);
}

/** 将新的人工实操条目合并入站点 AI 笔记专属小节（去重、最多保留最近 5 条）。 */
export function mergeHumanTraceIntoAiNotes(existingAiNotes: string, entry: string): string {
  const { base, accountEntries, humanEntries, historyEntries, apiEntries } = splitPlaybookSections(existingAiNotes);
  return formatPlaybookSections(base, accountEntries, [...humanEntries, entry], historyEntries, apiEntries);
}

/** 将抓包提取的提交接口摘要合并入站点 AI 笔记「### 提交接口记录」小节（按端点去重、最多保留最近 3 条）。 */
export function mergeApiEndpointIntoAiNotes(existingAiNotes: string, entry: string): string {
  const { base, accountEntries, humanEntries, historyEntries, apiEntries } = splitPlaybookSections(existingAiNotes);
  return formatPlaybookSections(base, accountEntries, humanEntries, historyEntries, [...apiEntries, entry]);
}

/** 将单次执行摘要合并入站点 AI 笔记「### 历史执行参考」小节（去重、最多保留最近 5 条）。 */
export function mergeRunHistoryIntoAiNotes(existingAiNotes: string, entry: string): string {
  const { base, accountEntries, humanEntries, historyEntries, apiEntries } = splitPlaybookSections(existingAiNotes);
  return formatPlaybookSections(base, accountEntries, humanEntries, [...historyEntries, entry], apiEntries);
}

/** 在 AI 生成新笔记覆盖写入时，保留既有的「站点复用账号」「人工实操记录」「提交接口记录」与「历史执行参考」小节不被冲掉。 */
export function preservePlaybookSections(
  existingAiNotes: string,
  nextAiNotes: string,
  opts?: { accountEntry?: string | null; humanEntries?: string[]; runHistoryEntry?: string | null; apiEndpointEntries?: string[] },
): string {
  const prev = splitPlaybookSections(existingAiNotes);
  const next = splitPlaybookSections(nextAiNotes);
  const accountEntries = [
    ...prev.accountEntries,
    ...next.accountEntries,
    ...(opts?.accountEntry ? [opts.accountEntry] : []),
  ];
  const humanEntries = [...prev.humanEntries, ...next.humanEntries, ...(opts?.humanEntries ?? [])];
  const apiEntries = [...prev.apiEntries, ...next.apiEntries, ...(opts?.apiEndpointEntries ?? [])];
  const historyEntries = [
    ...prev.historyEntries,
    ...next.historyEntries,
    ...(opts?.runHistoryEntry ? [opts.runHistoryEntry] : []),
  ];
  return formatPlaybookSections(next.base, accountEntries, humanEntries, historyEntries, apiEntries);
}

/** 在 AI 生成新笔记覆盖写入时，保留既有与本次新增的人工实操记录小节不被冲掉。 */
export function preserveHumanTraceSection(existingAiNotes: string, nextAiNotes: string, extraEntries: string[] = []): string {
  return preservePlaybookSections(existingAiNotes, nextAiNotes, { humanEntries: extraEntries });
}
