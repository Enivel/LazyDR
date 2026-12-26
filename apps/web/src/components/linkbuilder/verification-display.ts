import type { Job } from "./api";

type VerificationJob = Pick<Job, "reason" | "content" | "status" | "blockCode">;

/** 只解释已保存的任务记录。开启无人值守本身不能证明跳过了验证。 */
export function unattendedSkipRecorded(reason: string | null) {
  return /^无人值守模式(?:自动跳过|[^\n]*标记跳过)/.test(reason?.trim() ?? "");
}

export function verificationDisplay(job: VerificationJob, active: boolean, hasSubmitIntent: boolean) {
  const skipped = unattendedSkipRecorded(job.reason);
  const waiting = job.status === "needs_human";
  const label = active ? "可接管"
    : hasSubmitIntent ? "先核验结果"
    : waiting ? "页面未保留"
    : skipped ? "无人值守已跳过"
    : job.content?.skipHuman === true ? "无人值守遇阻" : "验证遇阻";
  const reason = !active && !waiting && !hasSubmitIntent && job.blockCode === "captcha_unsolvable"
    ? job.reason?.trim().replace(/^无人值守模式自动跳过(?:（[^）]*）)?[：:]\s*/, "")
    : undefined;
  return { label, reason };
}

export function retryModeHint(unattended: boolean) {
  return unattended
    ? "本次沿用无人值守。先自动处理，仍需人工时跳过，不保留页面。"
    : "本次先自动处理。仍需人工且有空余名额时，会保留页面供接管。";
}
