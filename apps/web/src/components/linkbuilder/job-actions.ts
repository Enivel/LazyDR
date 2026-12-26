import { api, humanHint, isCloudSaasMode, query, safeUrl, send, type Job } from "./api";
import { retryModeHint } from "./verification-display";

export function isPlatformDraft(job: Job) {
  return job.kind === "article" && (job.content?.publishMode === "draft" || job.stage === "已存平台草稿");
}

/** 只读取本次任务记录的地址，不用项目当前配置推断历史推广页。 */
export function recordedTargetUrl(job: Job & { targetUrl?: string | null }) {
  const goal = job.content?.campaignGoal as { targetUrl?: unknown } | undefined;
  for (const value of [goal?.targetUrl, job.content?.targetUrl, job.targetUrl]) {
    if (typeof value === "string" && safeUrl(value)) return value.trim();
  }
  return null;
}

export function collectPageUrls(records: Job[], mode: "live" | "matched") {
  const urls = new Set<string>();
  for (const job of records) {
    if (mode === "live" && (job.status !== "live" || isPlatformDraft(job) || job.blockCode === "no_hyperlink")) continue;
    const url = safeUrl(job.resultUrl) ?? (mode === "matched" ? safeUrl(job.entryUrl) : null);
    if (url) urls.add(url);
  }
  return [...urls];
}

export async function exportFilteredJobs(params: Parameters<typeof query>[0]) {
  const result = await api<{ records: Job[]; total: number; truncated?: boolean }>(
    `jobs/export?${query({ ...params, compact: "1" })}`,
  );
  if (!result?.records || result.truncated || result.records.length !== result.total ||
    new Set(result.records.map(job => job.id)).size !== result.total) {
    throw new Error("导出期间数据有变化或传输不完整，请刷新后重试。");
  }
  return result;
}

function sessionNotice(job: Job) {
  return humanHint(job) ? "当前保留的浏览器会话将结束，未保存的输入可能丢失。\n" : "";
}

export function confirmRetry(job: Job, guidance?: { saveToSite: boolean }, mode?: "interactive" | "original") {
  const sent = Boolean(job.submissionIntentAt || job.submittedAt || ["submitted", "uncertain"].includes(job.status));
  return window.confirm([
    `${job.sourceHost} · ${job.kind === "explore" ? "重新探索" : "重新排队执行"}？`,
    sessionNotice(job),
    (mode === "interactive" || guidance) && `${retryModeHint(false)}不影响原批次的验证设置。`,
    mode === "original" && (job.content?.skipHuman === true ? retryModeHint(true) : "沿用本任务的原模式，先自动处理。"),
    sent && "此前已经尝试提交。若对方已收到内容，重发可能产生重复，请先核实。",
    sent && job.blockCode !== "no_hyperlink" && "继续即确认此前未发出，清除提交记录后重新排队。",
    guidance?.saveToSite && "新的站点指导或入口会用于其他项目。",
    guidance && "若站点已被标为无法发送或不支持，会重置为未探索，其他项目也可重新选中。",
    !isCloudSaasMode() && "已暂停或停止的批次将恢复，其他排队任务也可能开始执行。全局手动暂停时，本次重试仍可执行。",
  ].filter(Boolean).join("\n"));
}

export function confirmSiteExclusion(job: Job) {
  return window.confirm(`${sessionNotice(job)}将 ${job.sourceHost} 标为所有项目都不支持的站点？\n后续自动选站会跳过它，同站其他项目的阻塞记录也会移出待处理。若只是本项目不合适，请取消并选择「仅忽略本次任务」。`);
}

export function confirmNotPosted(job: Job) {
  const note = isCloudSaasMode()
    ? "记录为未发出。已有提交记录的任务仍保留防重保护，只能继续核验。"
    : "将清除本次提交记录，允许后续再次发送。本次操作不会立即重发。";
  return window.confirm(`${sessionNotice(job)}已核实 ${job.sourceHost} 没有收到本次内容？\n${note}`);
}

export function confirmLivePage(job: Job) {
  const input = window.prompt(`${sessionNotice(job)}确认已在公开页面看到目标链接？请核对或填写公开结果页 URL。留空仅标记上线，不会将入口页当作成果复制。`, job.resultUrl ?? "");
  if (input === null) return null;
  const value = input.trim();
  if (!value && job.resultUrl) throw new Error("请核对已有的结果页地址，或取消此次确认。");
  if (value && !safeUrl(value)) throw new Error("请填写有效的 HTTP 或 HTTPS 结果页地址。");
  return { resultUrl: value || null };
}

export function confirmAbandon(job: Job) {
  const effect = isCloudSaasMode() ? "本次任务将停止并标记遇阻。" : "本次任务将停止，站点可能被所有项目标为无法发送。";
  return window.confirm(`${sessionNotice(job)}放弃处理 ${job.sourceHost}？\n${effect}`);
}

export type HumanDecision = "continue" | "abandon" | "verify-only";

export function canVerifyManualSubmission(job: Job) {
  // 旧云端将未知 action 当作继续。仅向返回本轮时限的新服务发送仅核验操作。
  return job.status === "needs_human" && (job.kind === "publish" || job.kind === "article")
    && !isPlatformDraft(job) && Boolean(humanHint(job)?.expiresAt);
}

export function confirmVerifyOnly(job: Job) {
  return window.confirm(`${job.sourceHost} · 确认已经手动提交内容？\n将结束本次人工接管，保留提交记录，仅核验结果，不会再次发送。如只完成了验证码或登录，请取消并选择「继续」。`);
}

export async function humanAction(job: Job, action: HumanDecision): Promise<string> {
  const hint = humanHint(job);
  if (job.status !== "needs_human" || (action === "verify-only" && !canVerifyManualSubmission(job))) {
    throw new Error("当前任务不支持此操作，请刷新后查看。");
  }
  if (hint?.expiresAt && Date.parse(hint.expiresAt) <= Date.now()) {
    throw new Error("这次人工请求已到期，请刷新后查看任务状态。");
  }
  const result = await send<{
    ok?: boolean; resumed?: boolean; requeued?: boolean; verifyOnly?: boolean; abandoned?: boolean; status?: string;
  }>(`jobs/${job.id}/human`, {
    action,
    ...(hint ? { since: hint.since } : action === "continue" ? { requeue: true } : {}),
  });
  if (!result || result.ok === false) throw new Error("任务状态已变化，请刷新后确认处理结果。");
  if (result.verifyOnly) return "已保留提交记录，仅核验结果，不再发送。";
  if (result.requeued || result.status === "queued") return "原页面未保留，已重新排队。";
  if (action === "abandon") return "已放弃本次人工处理。";
  if (result.resumed || result.status === "running") return "已从原页面继续执行。";
  return "已提交处理请求，请查看最新任务状态。";
}
