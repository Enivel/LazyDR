import type { ElementInfo, Snapshot } from "./browser.js";
import type { Project } from "./types.js";
import { isDirectoryProductNameField } from "./directory-draft-guard.js";

import type { ContentFormat, RecipeStep, Slot, Target } from "./recipe-fields.js";
export { composeContent, type ContentFormat, type RecipeStep, type Slot, type Target } from "./recipe-fields.js";

export type Recipe = {
  id: number;
  sourceHost: string;
  status: "active" | "disabled" | "stale";
  startUrl: string;
  steps: RecipeStep[];
  successCount: number;
  failureCount: number;
  consecutiveFailures: number;
  lastUsedAt: string | null;
  sourceJobId: string | null;
  createdAt: string;
};

const norm = (value: string | undefined) => (value ?? "").replace(/\s+/g, " ").trim().toLowerCase();
const sameUrl = (a: string, b: string) => a.replace(/\/+$/, "").toLowerCase() === b.replace(/\/+$/, "").toLowerCase();

export type SlotValues = { email: string; displayName: string; contactEmail: string | null; landingUrl: string; projectName: string; username: string };

export function slotValues(project: Project, email: string, displayName: string, username: string): SlotValues {
  return { email, displayName, contactEmail: project.senderEmail, landingUrl: project.landingPageUrl, projectName: project.name, username };
}

/**
 * 判断一次输入文本对应的项目槽位。
 * 除了精确匹配注入值外，也会结合字段名和链接特征归一（避免模型填了化名导致槽位退化成 dynamic 进而打断回放）。
 */
export function classifyText(text: string, values: SlotValues, target?: Target): Slot {
  const value = text.trim();
  if (isDirectoryProductNameField(target?.name, target?.placeholder, target?.fieldKey)) return "projectName";
  if (value === values.email) return "email";
  if (value === values.displayName) return "displayName";
  if (values.contactEmail && value === values.contactEmail) return "contactEmail";
  if (sameUrl(value, values.landingUrl)) return "landingUrl";
  if (value === values.projectName) return "projectName";
  if (value === values.username) return "username";
  const field = `${target?.name ?? ""} ${target?.placeholder ?? ""}`.toLowerCase();
  const landingHost = (() => { try { return new URL(values.landingUrl).hostname.replace(/^www\./, "").toLowerCase(); } catch { return ""; } })();
  if (landingHost && value.toLowerCase().includes(landingHost)) {
    return /^https?:\/\/\S+$/i.test(value) ? "landingUrl" : "content";
  }
  if (/\b(e-?mail|mail)\b|邮箱/.test(field) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) return "email";
  if (/\b(website|homepage|url|site)\b|网址|网站|主页/.test(field) && /^https?:\/\/\S+$/i.test(value)) return "landingUrl";
  if (/\b(user\s*name|handle|login)\b|用户名/.test(field) && value.length >= 2 && value.length <= 40 && !/\s/.test(value)) return "username";
  if (/\b(name|author|nick)\b|姓名|昵称|称呼/.test(field) && value.length >= 2 && value.length <= 60 && !/^https?:/i.test(value)) return "displayName";
  if (value.length >= 40) return "content";
  return "dynamic";
}

export function contentFormatOf(text: string): ContentFormat {
  if (/<a\s[^>]*href=/i.test(text)) return "html";
  if (/\[url[=\]]/i.test(text)) return "bbcode";
  if (/\]\(https?:/.test(text)) return "markdown";
  return "plain";
}

/** 判断元素名是否被动态填入的 URL 或长正文污染，避免写死进回放配方导致下个项目找不到元素 */
function isPollutedDynamicName(element: ElementInfo): boolean {
  const isInputLike =
    element.tag === "textarea" ||
    element.tag === "select" ||
    element.type === "richtext" ||
    (element.tag === "input" && !["submit", "button", "reset"].includes(element.type ?? ""));
  if (!isInputLike) return false;
  const n = (element.name ?? "").trim();
  if (!n) return false;
  if (/^https?:\/\//i.test(n)) return true;
  if (element.value && norm(n) === norm(element.value) && n.length >= 16) return true;
  if (n.length > 60) return true;
  return false;
}

export function describeTarget(element: ElementInfo, snapshot: Snapshot): Target {
  const safeName = isPollutedDynamicName(element) ? "" : element.name;
  const name = norm(safeName);
  const fieldKey = element.fieldKey?.trim() || undefined;
  const same = snapshot.elements.filter((other) => {
    if (other.tag !== element.tag || other.type !== element.type) return false;
    if (fieldKey && other.fieldKey?.trim() === fieldKey) return true;
    const otherSafe = isPollutedDynamicName(other) ? "" : other.name;
    return norm(otherSafe) === name;
  });
  return {
    tag: element.tag,
    ...(element.type ? { type: element.type } : {}),
    ...(element.role ? { role: element.role } : {}),
    name: safeName,
    ...(element.placeholder ? { placeholder: element.placeholder } : {}),
    ...(fieldKey ? { fieldKey } : {}),
    nth: Math.max(0, same.indexOf(element)),
  };
}

/** 无区分度的通用表单占位符（如 Google/Notion 表单全部输入框共用「你的答案 / Your answer」），不可当作字段唯一标识 */
const GENERIC_PLACEHOLDER_RE =
  /^(?:你的答案|您的答案|您的回答|你的回答|请输入|请填写|在此输入|输入内容|选填|必填|your\s+answer|enter\s+(?:text|value|here|answer|your\s+answer)|type\s+(?:here|something|your\s+answer)|write\s+here|placeholder|required|optional|text|answer|\.{2,3})$/i;

/** Finds the element a recorded target stands for on the current page, or null when the page does not match. */
export function resolveTarget(target: Target, snapshot: Snapshot): ElementInfo | null {
  const name = norm(target.name);
  const placeholder = norm(target.placeholder);
  const hasSpecificPlaceholder = Boolean(placeholder && !GENERIC_PLACEHOLDER_RE.test(placeholder));
  const fieldKey = norm(target.fieldKey);
  const scored: Array<{ element: ElementInfo; score: number }> = [];
  for (const element of snapshot.elements) {
    if (element.tag !== target.tag || (target.type && element.type !== target.type) || (target.role && element.role !== target.role)) continue;
    if (element.disabled) continue;
    const elementName = norm(element.name);
    const elementFieldKey = norm(element.fieldKey);
    const elementPlaceholder = norm(element.placeholder);
    let score = 0;
    if (fieldKey && elementFieldKey && elementFieldKey === fieldKey) score = 5;
    else if (name && elementName === name) score = 4;
    else if (name.length >= 3 && elementName.length >= 3 && (elementName.includes(name) || name.includes(elementName))) score = 3;
    else if (hasSpecificPlaceholder && elementPlaceholder === placeholder) score = 2;
    else if (!name && !elementName) score = 1;
    // 兼容历史配方把动态值误录为 target.name 的情况：若页面同类型唯一编辑框（textarea/richtext/email/url）仍可安全定位
    else if (
      (target.tag === "textarea" || target.type === "richtext" || target.type === "email" || target.type === "url") &&
      (name.length > 45 || /^https?:\/\//i.test(name))
    ) {
      score = 1;
    }
    if (score) scored.push({ element, score });
  }
  if (!scored.length) return null;
  const best = Math.max(...scored.map((entry) => entry.score));
  const top = scored.filter((entry) => entry.score === best);
  if (best === 1 && top.length > 1) return null;
  // 若仅靠占位符兜底却命中多个同名占位符控件且原字段名明确，宁可中断交由 Agent，绝不盲目覆写同一个框
  if (best === 2 && top.length > 1 && name) return null;
  return (top[Math.min(target.nth, top.length - 1)] ?? top[0]).element;
}

/** 瞬态弹窗/登录入口按钮：回放时若已登录或弹窗未出现，找不到可直接跳过而不打断整个回放 */
const TRANSIENT_OPTIONAL_CLICK_RE =
  /^(?:ok|okay|accept(?:\s+all)?|agree|got\s+it|close|dismiss|i\s+understand|登录|登錄|sign\s*in|log\s*in|register|sign\s*up|立即注册|立即註冊)$/i;

/** Collects the actions of one job and turns them into a recipe once the job succeeded. */
export class RecipeRecorder {
  private readonly steps: RecipeStep[] = [];
  private contentCount = 0;
  constructor(private readonly values: SlotValues) {}

  add(step: RecipeStep) {
    if (step.slot === "content" || step.op === "paste_link") step.contentKey = `c${++this.contentCount}`;
    this.steps.push(step);
  }

  /**
   * Keeps only what a replay needs: steps after the last page jump (earlier ones were detours), the login prelude
   * when Google login was used, and the last write to every field. Returns null when the path cannot be replayed.
   */
  build(entryUrl: string, hostOf: (url: string) => string | null): { startUrl: string; steps: RecipeStep[] } | null {
    let all = [...this.steps];
    // Retries after a rejection happen: the successful path ends with the last submit, earlier submit clicks are dropped.
    const lastSubmit = all.reduce((last, step, index) => ((step.op === "click" || step.op === "press") && step.submit ? index : last), -1);
    if (lastSubmit < 0) return null;
    // Anything recorded after the last submit (checking the result, scrolling) is not part of the path.
    all = all.slice(0, lastSubmit + 1).filter((step, index) => !((step.op === "click" || step.op === "press") && step.submit && index !== lastSubmit));
    // Password sign-up / e-mail verification cannot be replayed (the account exists after the first run), so only the
    // publishing part after the last such step is kept; the agent logs in when the replay cannot find the form.
    const complexAuth = all.reduce((last, step, index) => (["fill_password", "check_email"].includes(step.op) ? index : last), -1);
    if (complexAuth >= 0) all = all.slice(complexAuth + 1);
    let startUrl = entryUrl;
    const lastNavigate = all.reduce((last, step, index) => (step.op === "navigate" ? index : last), -1);
    if (lastNavigate >= 0 && all[lastNavigate].url && hostOf(all[lastNavigate].url!)) {
      startUrl = all[lastNavigate].url!;
      all = all.slice(lastNavigate + 1);
    }
    // Login prelude = everything up to the Google login step; those steps are optional on replay.
    const googleAt = all.findIndex((step) => step.op === "google_login");
    const steps = all.map((step, index) => {
      const isTransientOptionalClick =
        step.op === "click" &&
        !step.submit &&
        Boolean(step.target && (TRANSIENT_OPTIONAL_CLICK_RE.test(norm(step.target.name)) || (step.target.tag === "div" && (!norm(step.target.name) || norm(step.target.name) === "div"))));
      return (googleAt >= 0 && index <= googleAt) || isTransientOptionalClick ? { ...step, optional: true } : step;
    });
    // Only the last write to a field matters (earlier ones were rewrites after a rejection).
    const seen = new Set<string>();
    const deduped: RecipeStep[] = [];
    for (let index = steps.length - 1; index >= 0; index--) {
      const step = steps[index];
      const key =
        step.op === "type" && step.target
          ? `${step.target.tag}|${step.target.type}|${norm(step.target.fieldKey) || norm(step.target.name)}|${step.target.nth}`
          : null;
      if (key) { if (seen.has(key)) continue; seen.add(key); }
      deduped.unshift(step);
    }
    if (!deduped.some((step) => (step.op === "click" || step.op === "press") && step.submit)) return null;
    if (!deduped.some((step) => step.slot === "content" || step.op === "paste_link")) return null;
    // 去重与截断后重新连续编号 c1..cN，避免跳过 c1 直接从 c2 开始导致模型漏返 key
    let contentIdx = 0;
    const normalized = deduped.map((step) =>
      step.slot === "content" || step.op === "paste_link"
        ? { ...step, contentKey: `c${++contentIdx}` }
        : step,
    );
    return { startUrl, steps: normalized };
  }
}

export function isRecipeProductNameStep(step: RecipeStep, live?: ElementInfo | null): boolean {
  return step.op === "type" &&
    isDirectoryProductNameField(step.target?.name, step.target?.fieldKey, step.target?.placeholder,
      live?.name, live?.fieldKey, live?.placeholder);
}

export function recipeSlotText(step: RecipeStep, values: SlotValues, live?: ElementInfo | null): string | null {
  // Repair legacy recipes at execution, even before they can be re-learned.
  if (isRecipeProductNameStep(step, live)) return values.projectName;
  switch (step.slot) {
    case "email": return values.email;
    case "displayName": return values.displayName;
    case "contactEmail": return values.contactEmail;
    case "landingUrl": return values.landingUrl;
    case "projectName": return values.projectName;
    case "username": return values.username;
    default: return null;
  }
}
