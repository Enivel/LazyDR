import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ElementInfo, IBrowserSession, Snapshot } from "./browser.js";
import type { CapturedSubmitRequest } from "./network-capture.mjs";
import type { BlockCode, JobStatus } from "./types.js";

export type DiagnosticTrigger = "action_error" | "vision_miss" | "submit_rejected" | "loop_or_exhausted";

export type FailureStage = "entry" | "auth" | "captcha" | "form" | "submit" | "verify";

export const FAILURE_STAGE_LABELS: Record<FailureStage, string> = {
  entry: "进站访问",
  auth: "登录注册",
  captcha: "人机验证",
  form: "填表选框",
  submit: "表单提交",
  verify: "上线核验",
};

export interface DiagnosticEventMeta {
  diagSlot: 1 | 2 | 3;
  trigger: DiagnosticTrigger;
  step: number;
  url: string;
  hasScreenshot: boolean;
  viewport?: { width: number; height: number } | null;
  point?: { x: number; y: number } | null;
  coarsePoint?: { x: number; y: number } | null;
  validationHints?: string[];
  captchas?: string[];
  rawElementsCount: number;
  modelElementsCount: number;
  omittedCount: number;
  networkCount: number;
}

export interface DiagnosticBundlePayload extends DiagnosticEventMeta {
  createdAt: string;
  title: string;
  note: string;
  modelElements: Array<Record<string, unknown>>;
  omittedElements: ElementInfo[];
  network: CapturedSubmitRequest[];
  pageTextExcerpt: string;
}

export const MAX_DIAG_SLOTS = 3;

export function diagnosticPaths(evidenceDir: string, jobId: string, slot: 1 | 2 | 3) {
  return {
    shotPath: resolve(evidenceDir, `${jobId}-diag-${slot}.png`),
    jsonPath: resolve(evidenceDir, `${jobId}-diag-${slot}.json`),
  };
}

/**
 * 在关键异常节点按需抓拍现场证据包（截图 + 模型快照与被折叠元素对照 + 原生校验/接口回执），
 * 单任务最多留存 3 份，平时正常推进零额外磁盘开销。
 */
export async function captureDiagnosticBundle(input: {
  evidenceDir: string;
  jobId: string;
  slot: 1 | 2 | 3;
  trigger: DiagnosticTrigger;
  step: number;
  note: string;
  session: IBrowserSession;
  snapshot: Snapshot;
  modelElements: Array<Record<string, unknown>>;
  point?: { x: number; y: number } | null;
  coarsePoint?: { x: number; y: number } | null;
  viewport?: { width: number; height: number } | null;
  network?: CapturedSubmitRequest[];
}): Promise<DiagnosticEventMeta | null> {
  const { evidenceDir, jobId, slot, trigger, step, note, session, snapshot, modelElements } = input;
  try {
    mkdirSync(evidenceDir, { recursive: true });
    const { shotPath, jsonPath } = diagnosticPaths(evidenceDir, jobId, slot);
    await session.screenshot(shotPath).catch(() => undefined);
    const hasScreenshot = existsSync(shotPath);

    const vp =
      input.viewport ??
      (await session
        .evalString<{ width: number; height: number }>("({ width: innerWidth, height: innerHeight })")
        .catch(() => null));

    const pickedRefs = new Set(modelElements.map((el) => String(el.ref ?? "")));
    const omittedElements = snapshot.elements
      .filter((el) => !pickedRefs.has(el.ref))
      .slice(0, 60);

    const rawText = snapshot.text ?? "";
    const pageTextExcerpt =
      rawText.length > 1800
        ? `${rawText.slice(0, 1100)}\n…（中间省略 ${rawText.length - 1800} 字）…\n${rawText.slice(-700)}`
        : rawText;

    const network = (input.network ?? []).slice(-6);
    const meta: DiagnosticEventMeta = {
      diagSlot: slot,
      trigger,
      step,
      url: snapshot.url,
      hasScreenshot,
      viewport: vp?.width ? vp : null,
      point: input.point ?? null,
      coarsePoint: input.coarsePoint ?? null,
      validationHints: snapshot.validationHints?.length ? snapshot.validationHints.slice(0, 8) : undefined,
      captchas: snapshot.captchas?.length ? snapshot.captchas : undefined,
      rawElementsCount: snapshot.elements.length,
      modelElementsCount: modelElements.length,
      omittedCount: Math.max(0, snapshot.elements.length - modelElements.length),
      networkCount: network.length,
    };

    const payload: DiagnosticBundlePayload = {
      ...meta,
      createdAt: new Date().toISOString(),
      title: snapshot.title ?? "",
      note: note.slice(0, 500),
      modelElements: modelElements.slice(0, 80),
      omittedElements,
      network,
      pageTextExcerpt,
    };

    writeFileSync(jsonPath, JSON.stringify(payload, null, 2), "utf8");
    return meta;
  } catch {
    return null;
  }
}

export function readDiagnosticBundle(evidenceDir: string, jobId: string, slot: number): DiagnosticBundlePayload | null {
  if (slot !== 1 && slot !== 2 && slot !== 3) return null;
  const { jsonPath } = diagnosticPaths(evidenceDir, jobId, slot);
  if (!existsSync(jsonPath)) return null;
  try {
    return JSON.parse(readFileSync(jsonPath, "utf8")) as DiagnosticBundlePayload;
  } catch {
    return null;
  }
}

/**
 * 对未上线完结的任务自动归因卡点阶段，便于直接统计折损漏斗，无需人工逐条翻日志。
 */
export function inferFailureStage(input: {
  status: JobStatus;
  blockCode?: BlockCode | string | null;
  reason?: string | null;
  url?: string | null;
  submits: number;
  typedContent: boolean;
}): { stage: FailureStage; label: string } {
  const bc = input.blockCode ?? "";
  const rsn = input.reason ?? "";
  const url = input.url ?? "";

  if (bc === "no_hyperlink" || input.status === "uncertain") {
    return { stage: input.submits > 0 ? "verify" : "submit", label: FAILURE_STAGE_LABELS[input.submits > 0 ? "verify" : "submit"] };
  }
  if (bc === "captcha_unsolvable" || /captcha|recaptcha|hcaptcha|turnstile|验证码|人机验证|安全验证/i.test(rsn)) {
    return { stage: "captcha", label: FAILURE_STAGE_LABELS.captcha };
  }
  if (
    bc === "login_failed" ||
    bc === "phone_required" ||
    bc === "email_verification_timeout" ||
    bc === "oauth_scope_rejected" ||
    /(?:^|[/?&=_-])(?:register|signup|sign-up|login|signin|sign-in)(?:$|[/?&=_-])/i.test(url) ||
    /登录|注册|密码|激活邮件|微信扫码/i.test(rsn)
  ) {
    return { stage: "auth", label: FAILURE_STAGE_LABELS.auth };
  }
  if (bc === "site_broken" || /入口无法打开|404\s*(?:死页|页面|Page Not Found)/i.test(rsn)) {
    return { stage: "entry", label: FAILURE_STAGE_LABELS.entry };
  }
  if (input.submits > 0 || /提交按钮|未捕获到\s*POST|提交未发出|Continue to plan/i.test(rsn)) {
    return { stage: "submit", label: FAILURE_STAGE_LABELS.submit };
  }
  if (input.typedContent || bc === "missing_project_field" || /必填|下拉|combobox|富文本|分类勾选/i.test(rsn)) {
    return { stage: "form", label: FAILURE_STAGE_LABELS.form };
  }
  return { stage: "entry", label: FAILURE_STAGE_LABELS.entry };
}

/**
 * 证据文件生命周期自动清理：
 * - 超过 7 天的诊断现场包（`-diag-*`）与临时验证码截图（`-captcha.png`）自动回收；
 * - 已确认上线（`live`）满 3 天的任务仅永久保留 `-result.png` 成果图，清理过程临时图以控盘。
 */
export function pruneEvidenceDirectory(
  evidenceDir: string,
  getJobState?: (jobId: string) => { status: string; updatedAt: string } | null,
): { removed: number } {
  if (!existsSync(evidenceDir)) return { removed: 0 };
  const nowMs = Date.now();
  const sevenDaysMs = 7 * 86_400_000;
  const threeDaysMs = 3 * 86_400_000;
  let removed = 0;

  let files: string[];
  try {
    files = readdirSync(evidenceDir);
  } catch {
    return { removed: 0 };
  }

  for (const name of files) {
    const diagOrTemp = /^([0-9a-f-]{36})-(diag-[123]\.(?:png|json)|captcha\.png|before\.png|doc\.[a-z0-9]+)$/i.exec(name);
    if (!diagOrTemp) continue;
    const jobId = diagOrTemp[1];
    const suffix = diagOrTemp[2].toLowerCase();
    const fullPath = resolve(evidenceDir, name);
    let mtimeMs = nowMs;
    try {
      mtimeMs = statSync(fullPath).mtimeMs;
    } catch {
      continue;
    }
    const ageMs = nowMs - mtimeMs;
    const isTransientDiag = suffix.startsWith("diag-") || suffix === "captcha.png" || suffix.startsWith("doc.");
    if (isTransientDiag && ageMs > sevenDaysMs) {
      try { unlinkSync(fullPath); removed++; } catch { /* ignore */ }
      continue;
    }
    if (ageMs > threeDaysMs && getJobState) {
      const state = getJobState(jobId);
      if (state?.status === "live") {
        try { unlinkSync(fullPath); removed++; } catch { /* ignore */ }
      }
    }
  }
  return { removed };
}
