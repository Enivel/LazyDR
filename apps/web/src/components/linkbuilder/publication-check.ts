import type { Discoverability, Job, PublicationReview } from "./api";

type CheckContent = {
  publicationReview?: PublicationReview;
  discoverability?: Discoverability;
  boostEvaluatedUrl?: string;
  boostEligibility?: { capture: boolean };
  boostDecision?: { capture: boolean; pageRole: string; reason: string };
};

const discoveryLabels = {
  discoverable: "已找到公开入口",
  weak: "公开入口较弱",
  suspected_orphan: "疑似孤岛页",
  unknown: "可发现性待确认",
  blocked: "抓取或索引受限",
};

// 结果页可能在手动核验或正式上线后变更，不能沿用上一页的信号和入池判定。
export function publicationCheck(job: Job) {
  const data = job.content as CheckContent | null;
  if (!data || job.kind === "explore") return null;
  const review = data.publicationReview;
  if (review && (job.status !== "live" || review.pageUrl === job.resultUrl)) {
    return { review, label: "正式页待核验", tone: "text-amber-700", reason: review.reason, warning: review.reason };
  }
  if (job.status !== "live" || !job.resultUrl) return null;
  const discovery = data.discoverability?.pageUrl === job.resultUrl ? data.discoverability : undefined;
  const boost = data.boostEvaluatedUrl === job.resultUrl ? data.boostDecision : undefined;
  if (!discovery && !boost) return null;

  const blocked = discovery && (discovery.status === "blocked" || discovery.noindex || discovery.robots === "disallowed");
  const label = discovery?.noindex ? "禁止索引"
    : discovery?.robots === "disallowed" ? "禁止抓取"
    : discovery ? discoveryLabels[discovery.status]
    : boost?.pageRole;
  const tone = blocked ? "text-rose-700"
    : discovery?.status === "discoverable" ? "text-emerald-700"
    : discovery?.status === "unknown" || (!discovery && boost?.capture) ? "text-muted-foreground"
    : "text-amber-700";
  return {
    discovery, boost, label, tone,
    recommend: discovery?.status === "weak" && boost?.capture === false && data.boostEligibility?.capture === true,
    reason: discovery?.reason ?? boost?.reason,
    warning: blocked ? discovery.reason : boost?.capture === false ? boost.reason : undefined,
  };
}

// 发布会话关闭后才会进行后台检测，服务中断遗留的时间戳不应导致持续轮询。
export function discoveryPending(job: Job, now = Date.now()) {
  const pendingAt = job.content?.discoveryPendingAt;
  if (job.status !== "live" || typeof pendingAt !== "string") return false;
  const elapsed = now - Date.parse(pendingAt);
  return elapsed >= 0 && elapsed < 180_000;
}
