"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { Ban, Camera, ExternalLink as ExternalLinkIcon, Link2, MessageSquarePlus, Monitor, RotateCcw, ScanSearch, XCircle } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import {
  formatCompactCount,
  scoreLabel,
  humanHint,
  humanKindLabels,
  isCloudSaasMode,
  isMaskedJob,
  metricsFlagLabel,
  saasUrl,
  send,
  shortDate,
  siteStatusLabels,
  usageText,
  type HumanHint,
  type Job,
  type JobEvent,
  type JobScreenshots,
  type JobWithMask,
  type Meta,
  type Playbook,
  type Site,
  type Usage,
} from "./api";
import { ErrorNotice, ExternalLink, StatusBadge, useResource } from "./common";
import {
  canVerifyManualSubmission, confirmAbandon, confirmLivePage, confirmNotPosted, confirmRetry,
  confirmSiteExclusion, confirmVerifyOnly, humanAction, isPlatformDraft, recordedTargetUrl, type HumanDecision,
} from "./job-actions";
import { useJobUpdates } from "./live-channel";
import { LiveHumanViewport, type LiveControls, type LiveState } from "./live-viewport";
import { DetailsGroup } from "./overflow-details";
import { discoveryPending, publicationCheck } from "./publication-check";
import { attributeChips } from "./sites";
import { TagDetails } from "./tags";
import { unattendedSkipRecorded } from "./verification-display";

type ShotKind = "result" | "before" | "final";
type JobTab = "live" | "screenshots" | "details" | "events" | "guidance";
type EventFilter = "all" | "warn" | "diag" | "thought";

type DiagnosticMeta = {
  diagSlot: 1 | 2 | 3;
  trigger: string;
  step: number;
  url: string;
  hasScreenshot?: boolean;
  viewport?: { width: number; height: number } | null;
  point?: { x: number; y: number } | null;
  coarsePoint?: { x: number; y: number } | null;
  validationHints?: string[];
  captchas?: string[];
  rawElementsCount?: number;
  modelElementsCount?: number;
  omittedCount?: number;
  networkCount?: number;
};

type DiagnosticDetailPayload = DiagnosticMeta & {
  title?: string;
  note?: string;
  modelElements?: Array<Record<string, unknown>>;
  omittedElements?: Array<Record<string, unknown>>;
  network?: Array<{ method: string; url: string; status?: number | null; state?: string; preview?: string }>;
  pageTextExcerpt?: string;
};

function parseDiagMeta(data: unknown): DiagnosticMeta | null {
  if (!data || typeof data !== "object") return null;
  const slot = (data as { diagSlot?: unknown }).diagSlot;
  if (slot !== 1 && slot !== 2 && slot !== 3) return null;
  return data as DiagnosticMeta;
}

function EventDiagnosticCard({ jobId, meta }: { jobId: string; meta: DiagnosticMeta }) {
  const bundle = useResource<DiagnosticDetailPayload>(`jobs/${jobId}/diagnostic?slot=${meta.diagSlot}`);
  const [showElements, setShowElements] = useState<"none" | "model" | "omitted">("none");
  const vp = bundle.data?.viewport ?? meta.viewport;
  const pt = bundle.data?.point ?? meta.point;
  const coarse = bundle.data?.coarsePoint ?? meta.coarsePoint;
  const hints = bundle.data?.validationHints ?? meta.validationHints ?? [];
  const net = bundle.data?.network ?? [];
  const imgUrl = saasUrl(`/api/publish/jobs/${jobId}/screenshot?kind=diag-${meta.diagSlot}`);

  return (
    <div className="mt-2 flex flex-col gap-2 rounded-md border bg-muted/20 p-2.5 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-muted-foreground">
        <span className="truncate">
          第 {meta.step} 步 · {meta.url}
        </span>
        <span>
          控件：模型可见 {bundle.data?.modelElementsCount ?? meta.modelElementsCount ?? 0} / 总计{" "}
          {bundle.data?.rawElementsCount ?? meta.rawElementsCount ?? 0}
          {(bundle.data?.omittedCount ?? meta.omittedCount ?? 0) > 0
            ? `（折叠 ${bundle.data?.omittedCount ?? meta.omittedCount}）`
            : ""}
        </span>
      </div>

      {meta.hasScreenshot !== false && (
        <div className="relative overflow-hidden rounded border bg-background">
          <img src={imgUrl} alt={`异常现场 #${meta.diagSlot}`} className="block max-h-72 w-full object-contain" />
          {vp && vp.width > 0 && vp.height > 0 && coarse && (
            <div
              title={`粗定位 (${Math.round(coarse.x)}, ${Math.round(coarse.y)})`}
              className="pointer-events-none absolute size-4 -translate-x-1/2 -translate-y-1/2 rounded-full border border-amber-500 bg-amber-400/20"
              style={{ left: `${(coarse.x / vp.width) * 100}%`, top: `${(coarse.y / vp.height) * 100}%` }}
            />
          )}
          {vp && vp.width > 0 && vp.height > 0 && pt && (
            <div
              title={`实际点击落点 (${Math.round(pt.x)}, ${Math.round(pt.y)})`}
              className="pointer-events-none absolute size-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-red-600 bg-red-500/20"
              style={{ left: `${(pt.x / vp.width) * 100}%`, top: `${(pt.y / vp.height) * 100}%` }}
            />
          )}
        </div>
      )}

      {hints.length > 0 && (
        <div className="rounded border border-amber-500/30 bg-amber-500/5 px-2 py-1.5 text-[11px] text-amber-900">
          <span className="font-medium">表单校验提示：</span>
          {hints.join(" ｜ ")}
        </div>
      )}

      {net.length > 0 && (
        <div className="rounded border bg-background px-2 py-1.5 text-[11px]">
          <p className="mb-1 font-medium text-muted-foreground">最近接口回执：</p>
          {net.map((r, idx) => (
            <div key={idx} className="truncate font-mono text-[11px]">
              {r.method} {r.status ?? r.state ?? "-"} · {r.url} {r.preview ? `→ ${r.preview.slice(0, 120)}` : ""}
            </div>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => setShowElements(showElements === "model" ? "none" : "model")}
          className="rounded border bg-background px-2 py-0.5 text-[11px] hover:bg-muted"
        >
          {showElements === "model" ? "收起模型可见控件" : `查看模型可见控件 (${bundle.data?.modelElements?.length ?? meta.modelElementsCount ?? 0})`}
        </button>
        {(bundle.data?.omittedCount ?? meta.omittedCount ?? 0) > 0 && (
          <button
            type="button"
            onClick={() => setShowElements(showElements === "omitted" ? "none" : "omitted")}
            className="rounded border bg-background px-2 py-0.5 text-[11px] hover:bg-muted"
          >
            {showElements === "omitted" ? "收起被折叠控件" : `查看被折叠控件 (${bundle.data?.omittedElements?.length ?? meta.omittedCount ?? 0})`}
          </button>
        )}
        <a
          href={imgUrl}
          target="_blank"
          rel="noreferrer"
          className="ml-auto inline-flex items-center gap-1 text-[11px] text-muted-foreground hover:text-foreground"
        >
          原图 <ExternalLinkIcon className="size-3" />
        </a>
      </div>

      {showElements !== "none" && bundle.data && (
        <pre className="max-h-48 overflow-auto rounded border bg-background p-2 font-mono text-[11px] leading-relaxed">
          {JSON.stringify(showElements === "model" ? bundle.data.modelElements : bundle.data.omittedElements, null, 2)}
        </pre>
      )}
    </div>
  );
}
type JobDetailRecipe = {
  status: "active" | "disabled" | "stale";
  steps: unknown[];
  successCount: number;
  failureCount: number;
  lastUsedAt: string | null;
  createdAt: string;
};
type JobDetailResponse = {
  job: JobWithMask & { assignedClientName?: string | null };
  site?: Site | null;
  playbook?: Playbook | null;
  recipe?: JobDetailRecipe | null;
  screenshots?: JobScreenshots;
  usage: Usage;
  events: JobEvent[];
};

const RECIPE_STATUS_LABELS: Record<JobDetailRecipe["status"], string> = {
  active: "使用中",
  disabled: "已停用",
  stale: "待重新学习",
};

/**
 * 展示任务的页面截图证据（优先显示外链成果截图，支持与提交前/结束时截图切换及查看原图）。
 */
function ScreenshotPanel({
  job,
  screenshots,
  busy,
  onCaptureResult,
}: {
  job: JobWithMask & { assignedClientName?: string | null };
  screenshots: JobScreenshots;
  busy: boolean;
  onCaptureResult: () => void;
}) {
  const content = (job.content ?? {}) as { resultScreenshotAt?: string; beforeScreenshotAt?: string };
  const items = useMemo(() => {
    const list: Array<{ kind: ShotKind; label: string; hint: string; version: string }> = [];
    if (screenshots.result) {
      list.push({
        kind: "result",
        label: "成果截图",
        hint: content.resultScreenshotAt
          ? `已定位并绿框高亮外链 · 拍摄于 ${shortDate(content.resultScreenshotAt)}`
          : "已定位并绿框高亮外链",
        version: content.resultScreenshotAt ?? job.updatedAt,
      });
    }
    if (screenshots.before) {
      list.push({
        kind: "before",
        label: "提交前截图",
        hint: content.beforeScreenshotAt ? `点击提交前页面状态 · ${shortDate(content.beforeScreenshotAt)}` : "点击提交前页面状态",
        version: content.beforeScreenshotAt ?? job.updatedAt,
      });
    }
    if (screenshots.final || (!screenshots.result && !screenshots.before && job.screenshot)) {
      list.push({
        kind: "final",
        label: "结束时截图",
        hint: "任务结束时的页面快照",
        version: job.updatedAt,
      });
    }
    return list;
  }, [screenshots.result, screenshots.before, screenshots.final, job.screenshot, job.updatedAt, content.resultScreenshotAt, content.beforeScreenshotAt]);

  const [choice, setChoice] = useState<{ kind: ShotKind; resultAt?: string } | null>(null);
  const resultAt = screenshots.result ? content.resultScreenshotAt : undefined;
  const selected = choice && choice.resultAt === resultAt ? choice.kind : "result";

  const canCaptureResult = (job.kind === "publish" || job.kind === "article") && !isPlatformDraft(job) && ["live", "submitted", "uncertain"].includes(job.status);
  if (!items.length && !canCaptureResult) {
    return (
      <div className="rounded-lg border border-dashed py-10 text-center text-xs text-muted-foreground">
        当前任务暂无页面截图记录
      </div>
    );
  }

  const active = items.find((item) => item.kind === selected) ?? items[0] ?? null;
  const imgUrl = active ? saasUrl(`/api/publish/jobs/${job.id}/screenshot?kind=${active.kind}&v=${encodeURIComponent(active.version)}`) : null;

  return (
    <div className="rounded-lg border p-3">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1 text-xs font-medium text-muted-foreground">
            <Camera className="size-3.5" />
            截图版本
          </span>
          {items.map((item) => (
            <button
              key={item.kind}
              type="button"
              onClick={() => setChoice({ kind: item.kind, resultAt })}
              className={`rounded-md px-2 py-0.5 text-xs transition ${
                active?.kind === item.kind
                  ? "bg-foreground text-background font-medium"
                  : "bg-muted/70 text-muted-foreground hover:bg-muted hover:text-foreground"
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-2">
          {canCaptureResult && !screenshots.result && (
            <Button size="sm" variant="outline" className="h-7 px-2 text-xs" disabled={busy} onClick={onCaptureResult}>
              <Camera data-icon="inline-start" className="size-3.5" />
              补拍成果截图
            </Button>
          )}
          {imgUrl && (
            <a
              href={imgUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground hover:underline"
            >
              查看原图
              <ExternalLinkIcon className="size-3" />
            </a>
          )}
        </div>
      </div>

      {active && imgUrl ? (
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
            <span>{active.hint}</span>
            {active.kind === "result" && <Badge variant="secondary" className="text-[11px]">{job.status === "live" ? "公开可见成果" : "核验截图"}</Badge>}
          </div>
          <a href={imgUrl} target="_blank" rel="noreferrer" title="点击在新标签页查看高清原图" className="block overflow-hidden rounded-lg border bg-muted/20">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={imgUrl} alt={active.label} className="max-h-[360px] w-full object-contain object-top transition hover:opacity-95" />
          </a>
        </div>
      ) : (
        <p className="py-6 text-center text-xs text-muted-foreground">
          暂无成果截图，点击右上角「补拍成果截图」可无登录打开结果页并自动高亮截取外链位置。
        </p>
      )}
    </div>
  );
}

const entryLabels = { found: "已找到", not_found: "本次未找到", unknown: "未确认" };
const robotsLabels = { allowed: "允许抓取", disallowed: "禁止抓取", unknown: "未确认" };

function PublicationEvidence({ job }: { job: Job }) {
  if (isMaskedJob(job) || isPlatformDraft(job)) return null;
  const check = publicationCheck(job);
  if (discoveryPending(job) && !check?.review) return <p className="text-muted-foreground">正在检查公开入口和索引限制…</p>;
  if (!check) return null;
  const { review, discovery, boost } = check;
  const checkedAt = review?.checkedAt ?? discovery?.checkedAt;
  return (
    <details className="mt-0.5 [overflow-wrap:anywhere]">
      <summary className="w-fit cursor-pointer text-muted-foreground hover:text-foreground">
        <span className={`font-medium ${check.tone}`}>{check.label}</span>
        {boost && <span> · {boost.capture ? "自动入池审核通过" : check.recommend ? "建议手动入池" : "未自动入池"}</span>}
        <span className="ml-2 underline-offset-2 hover:underline">核验依据</span>
      </summary>
      <div className="mt-1.5 space-y-1 rounded-md border bg-background px-2.5 py-2 leading-5">
        {(review || discovery) && <p><span className="mr-2 text-muted-foreground">{shortDate(checkedAt)}</span>{check.reason}</p>}
        {review?.detailUrl && <p>候选详情页 <ExternalLink url={review.detailUrl}>{review.detailUrl}</ExternalLink></p>}
        {discovery && (
          <>
            <div className="flex flex-wrap gap-x-4 gap-y-1 text-muted-foreground">
              <ExternalLink url={discovery.sitemapUrl}>Sitemap {entryLabels[discovery.sitemap]}</ExternalLink>
              <ExternalLink url={discovery.entryUrl}>公开内链 {entryLabels[discovery.internal]}</ExternalLink>
              <span>robots.txt {robotsLabels[discovery.robots]}</span>
              <span>noindex {discovery.noindex == null ? "未确认" : discovery.noindex ? "已检出" : "未检出"}</span>
            </div>
            {discovery.canonical && <p>规范网址 <ExternalLink url={discovery.canonical}>{discovery.canonical}</ExternalLink></p>}
            <p className="text-muted-foreground">仅检查了部分公开入口和抓取限制，无法确认 Google 是否已收录。</p>
          </>
        )}
        {boost && <p>引流评估 · {boost.pageRole} · {boost.reason}</p>}
      </div>
    </details>
  );
}

/** 展示发布页与目标站点的完整结构化属性，避免在正文区散落重复行。 */
function JobAttributesCard({
  job,
  site,
  playbook,
  recipe,
  busy,
  boostNotice,
  onAddBoost,
}: {
  job: Job;
  site: Site | null | undefined;
  playbook: Playbook | null | undefined;
  recipe: JobDetailRecipe | null | undefined;
  busy: boolean;
  boostNotice: string | null;
  onAddBoost: () => void;
}) {
  const attrs = site?.attributes;
  const effectiveLinkType = site?.linkType ?? job.siteLinkType;
  const effectiveLinkRel = publicationCheck(job)?.review ? "待核验" :
    job.blockCode === "no_hyperlink"
      ? "纯文本（无超链接）"
      : job.linkRel ?? (attrs?.linkRel && attrs.linkRel !== "unknown" ? attrs.linkRel : null);
  const siteChips = useMemo(() => {
    if (!site) return [];
    const relChip = attrs?.linkRel && attrs.linkRel !== "unknown" ? attrs.linkRel : null;
    return attributeChips(site).filter((chip) => !(effectiveLinkRel && relChip && chip === relChip));
  }, [site, attrs?.linkRel, effectiveLinkRel]);

  const hasMetrics = attrs && (attrs.authorityScore != null || attrs.organicTraffic != null || attrs.backlinksCount != null);
  const hasCounts = Boolean(site && (site.liveCount > 0 || site.submittedCount > 0));
  const campaignGoal = (
    job.content as {
      campaignGoal?: { targetUrl?: string | null; anchorTexts?: string[] | null; note?: string | null };
    } | null
  )?.campaignGoal;
  const targetUrl = recordedTargetUrl(job);
  const hasGoal = Boolean(targetUrl || campaignGoal?.anchorTexts?.length || campaignGoal?.note);
  const showSecondary = Boolean(
    attrs?.requiredFields?.length || attrs?.linkPlacement || attrs?.blogUrl || attrs?.editorUrl || hasCounts || job.nextCheckAt,
  );

  return (
    <div className="shrink-0 rounded-lg border bg-muted/20 px-3 py-2.5 text-xs">
      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <span>
            <span className="text-muted-foreground">发送页面：</span>
            <ExternalLink url={job.entryUrl}>{job.entryUrl}</ExternalLink>
          </span>
          {attrs?.submitUrl && attrs.submitUrl !== job.entryUrl && (
            <span>
              <span className="text-muted-foreground">提交入口：</span>
              <ExternalLink url={attrs.submitUrl}>{attrs.submitUrl}</ExternalLink>
            </span>
          )}
        </div>
        {hasGoal && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            {targetUrl && (
              <span>
                <span className="text-muted-foreground">推广目标页：</span>
                <ExternalLink url={targetUrl}>{targetUrl}</ExternalLink>
              </span>
            )}
            {campaignGoal?.anchorTexts?.length ? (
              <span>
                <span className="text-muted-foreground">指定锚文本：</span>
                <span>{campaignGoal.anchorTexts.join("、")}</span>
              </span>
            ) : null}
            {campaignGoal?.note && (
              <span>
                <span className="text-muted-foreground">建设目标：</span>
                <span>{campaignGoal.note}</span>
              </span>
            )}
          </div>
        )}
        {job.resultUrl && (
          <div className="flex flex-wrap items-center gap-2">
            <span>
              <span className="text-muted-foreground">结果页：</span>
              <ExternalLink url={job.resultUrl}>{job.resultUrl}</ExternalLink>
            </span>
            {!isCloudSaasMode() && job.projectId && (
              <Button
                size="sm"
                variant="outline"
                className="h-6 px-2 text-xs"
                disabled={busy}
                onClick={onAddBoost}
                title="加入项目待引流链接池，后续发其他外链时自动顺带提及"
              >
                <Link2 className="mr-1 size-3" />
                加入引流池
              </Button>
            )}
            {boostNotice && <span className="text-emerald-600">{boostNotice}</span>}
          </div>
        )}
        <PublicationEvidence job={job} />
      </div>

      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        {site && (
          <Badge variant="outline" className="bg-background font-normal">
            站点：{siteStatusLabels[site.status] ?? site.status}
          </Badge>
        )}
        {effectiveLinkType && (
          <Badge variant="outline" className="bg-background font-normal">
            类型：{effectiveLinkType}
          </Badge>
        )}
        {effectiveLinkRel && (
          <Badge variant={job.blockCode === "no_hyperlink" ? "destructive" : "secondary"} className="font-normal">
            链接：{effectiveLinkRel}
          </Badge>
        )}
        {hasMetrics && attrs && (
          <Badge variant="secondary" className="font-normal tabular-nums">
            {scoreLabel(attrs)} {attrs.authorityScore ?? "—"} · 月流量 {formatCompactCount(attrs.organicTraffic)} · 反链 {formatCompactCount(attrs.backlinksCount)}
          </Badge>
        )}
        {attrs?.metricsFlags?.map((flag) => (
          <Badge key={flag} variant="outline" className="border-amber-500/40 bg-amber-500/10 font-normal text-amber-700">
            {metricsFlagLabel(flag)}
          </Badge>
        ))}
        {siteChips.map((chip) => (
          <Badge key={chip} variant="outline" className="bg-background font-normal">
            {chip}
          </Badge>
        ))}
        {site?.tags.slice(0, 6).map((tag) => (
          <Badge key={tag.id} variant="secondary" className="font-normal text-muted-foreground">
            {tag.name}
          </Badge>
        ))}
        {site && site.tags.length > 6 && (
          <DetailsGroup>
            <TagDetails host={site.sourceHost} tags={site.tags} visible={6} />
          </DetailsGroup>
        )}
        {Boolean(site?.hasGuidance || playbook?.humanGuidance?.trim()) && (
          <Badge variant="secondary" className="border border-primary/25 bg-primary/10 font-normal text-primary">
            含人工指导
          </Badge>
        )}
        {recipe && (
          <Badge variant="outline" className="bg-background font-normal">
            回放：{RECIPE_STATUS_LABELS[recipe.status]}（{recipe.steps.length}步）
          </Badge>
        )}
      </div>

      {showSecondary && (
        <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-border/60 pt-2 text-[11px] text-muted-foreground">
          {attrs?.requiredFields?.length ? (
            <span>必填：{attrs.requiredFields.join("、")}</span>
          ) : null}
          {attrs?.linkPlacement && <span>位置：{attrs.linkPlacement}</span>}
          {attrs?.blogUrl && (
            <span>
              专栏：<ExternalLink url={attrs.blogUrl}>{attrs.blogUrl}</ExternalLink>
            </span>
          )}
          {attrs?.editorUrl && (
            <span>
              编辑器：<ExternalLink url={attrs.editorUrl}>{attrs.editorUrl}</ExternalLink>
            </span>
          )}
          {hasCounts && site && (
            <span>
              全库统计：已上线 {site.liveCount} · 已提交 {site.submittedCount}
            </span>
          )}
          {job.nextCheckAt && <span>下次自动核验：{shortDate(job.nextCheckAt)}</span>}
        </div>
      )}
    </div>
  );
}

function waitDuration(ms: number) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
  return `${Math.floor(seconds / 3600)} 小时 ${Math.floor(seconds / 60) % 60} 分`;
}

function HumanTimer({ hint, onExpire }: { hint: HumanHint; onExpire: (since: string) => void }) {
  const [now, setNow] = useState(() => Date.now());
  const start = Date.parse(hint.since);
  const deadline = Date.parse(hint.expiresAt ?? "");
  const expired = deadline <= now;
  useEffect(() => {
    if (expired) {
      onExpire(hint.since);
      return;
    }
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [expired, hint.since, onExpire]);
  if (expired) return <span className="text-destructive">本次接管已到期</span>;
  return (
    <span className="flex flex-wrap gap-x-2 font-normal tabular-nums">
      {Number.isFinite(start) && <span>已等 {waitDuration(now - start)}</span>}
      {Number.isFinite(deadline) && <span className={deadline - now < 300_000 ? "text-destructive" : ""}>剩余 {waitDuration(deadline - now)}</span>}
    </span>
  );
}

type JobDialogProps = {
  id: string;
  meta: Meta | null;
  onClose: () => void;
  onOpenSite: (host: string) => void;
  onChanged: () => void;
  hasNextHuman?: boolean;
  onAdvanceHuman?: (jobId: string, action: HumanDecision | "skip", message?: string) => Promise<void> | void;
};

export function JobDialog(props: JobDialogProps) {
  // 连续处理时切换到另一任务，不能沿用上一个站点的指导草稿、画面或错误。
  return <JobDialogBody key={props.id} {...props} />;
}

function JobDialogBody({ id, meta, onClose, onOpenSite, onChanged, hasNextHuman, onAdvanceHuman }: JobDialogProps) {
  const liveControls = useRef<LiveControls>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [liveState, setLiveState] = useState<LiveState>("connecting");
  const [expiredSince, setExpiredSince] = useState<string | null>(null);
  const detail = useResource<JobDetailResponse>(`jobs/${id}`, isCloudSaasMode() ? 6000 : 3000, 0, {
    forceInterval: true,
    pollWhile: ({ job }) => !job?.status || ["queued", "running", "needs_human"].includes(job.status) || (!isCloudSaasMode() && discoveryPending(job)),
  });
  useJobUpdates(id, detail.refresh);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cloud = isCloudSaasMode();
  const [notice, setNotice] = useState<string | null>(null);
  const [quickTip, setQuickTip] = useState("");
  const [saveToSitePlaybook, setSaveToSitePlaybook] = useState(true);
  const [tipSaved, setTipSaved] = useState<string | null>(null);
  const [boostNotice, setBoostNotice] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<JobTab>("events");
  const [showMore, setShowMore] = useState(false);
  const [eventFilter, setEventFilter] = useState<EventFilter>("all");
  const [openDiagSlots, setOpenDiagSlots] = useState<Record<number, boolean>>({});
  const [observed, setObserved] = useState<{ id: string; humanSince?: string } | null>(null);

  const job = detail.data?.job;
  const site = detail.data?.site;
  const playbook = detail.data?.playbook;
  const recipe = detail.data?.recipe;
  const screenshots = detail.data?.screenshots ?? { result: Boolean(job?.resultScreenshot), before: false, final: Boolean(job?.screenshot) };
  const activeHuman = job?.status === "needs_human" ? humanHint(job) : null;
  const hasLiveTab = Boolean(activeHuman || job?.status === "running");

  const expired = Boolean(activeHuman && expiredSince === activeHuman.since);
  const lostSession = Boolean(job?.status === "needs_human" && (!activeHuman || liveState === "lost" || expired));
  const skippedByUnattended = Boolean(job && job.status === "blocked" && !job.submissionIntentAt
    && (job.reason?.includes("无人值守模式") || (job.content?.skipHuman && job.blockCode === "captcha_unsolvable")));
  const hasSubmitIntent = cloud ? Boolean(job?.submissionIntentAt || job?.submittedAt) : Boolean(job?.submissionIntentAt && job?.blockCode !== "no_hyperlink");
  const fields = (job?.content as { fields?: Record<string, string> } | null)?.fields;
  const fieldCount = fields ? Object.keys(fields).length : 0;
  const replayInfo = (job?.content as { replay?: { steps: number; executed: number; completed: boolean; handedOver: string | null } } | null)?.replay;
  const shotCount = Number(screenshots.result) + Number(screenshots.before) + Number(screenshots.final || (!screenshots.result && !screenshots.before && Boolean(job?.screenshot)));
  const events = useMemo(() => detail.data?.events ?? [], [detail.data?.events]);
  const diagEventCount = useMemo(() => events.filter((event) => Boolean(parseDiagMeta(event.data))).length, [events]);
  const failStageLabel = (job?.content as { failStageLabel?: string } | null)?.failStageLabel;
  const filteredEvents = useMemo(() => {
    if (eventFilter === "warn") return events.filter((event) => event.level === "warn" || event.level === "error");
    if (eventFilter === "diag") return events.filter((event) => Boolean(parseDiagMeta(event.data)));
    if (eventFilter === "thought") return events.filter((event) => event.message.startsWith("🤔"));
    return events;
  }, [events, eventFilter]);

  // 仅首次打开或有新的人工请求时自动定位，普通刷新保留用户手动选中的页签。
  if (job && (observed?.id !== job.id || observed.humanSince !== activeHuman?.since)) {
    setObserved({ id: job.id, humanSince: activeHuman?.since });
    setShowMore(false);
    if (observed?.id !== job.id) setNotice(null);
    if (activeHuman) {
      setLiveState("connecting");
      setActiveTab("live");
    }
    else if (observed?.id !== job.id) {
      if (job.status === "running") setActiveTab("events");
      else if (shotCount) setActiveTab("screenshots");
      else if (fieldCount || replayInfo) setActiveTab("details");
      else setActiveTab("events");
    }
  } else if (job && !hasLiveTab && activeTab === "live") {
    setActiveTab(shotCount ? "screenshots" : "events");
  }

  const decide = async (decision: HumanDecision | "skip") => {
    if (!job || busy) return;
    if (decision === "skip" && (!onAdvanceHuman || !hasNextHuman)) return;
    if (decision === "abandon" && !confirmAbandon(job)) return;
    if (decision === "verify-only" && !confirmVerifyOnly(job)) return;
    if (decision === "continue" && !activeHuman && !confirmRetry(job)) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      if (activeHuman && decision !== "abandon") {
        await liveControls.current?.flushInput();
        if (!mounted.current) return;
      }
      if (decision === "skip") {
        await onAdvanceHuman?.(id, decision);
        return;
      }
      const trimmed = quickTip.trim();
      if (!cloud && decision === "continue" && trimmed) {
        await send(`jobs/${job.id}/save-guidance`, { guidance: trimmed, markReviewed: false });
        setQuickTip("");
      }
      const message = await humanAction(job, decision);
      setNotice(message);
      onChanged();
      if (activeHuman && onAdvanceHuman && mounted.current) {
        await onAdvanceHuman(id, decision, message);
        return;
      }
      await detail.refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : "操作失败");
      await detail.refresh();
    } finally {
      setBusy(false);
    }
  };

  const act = async (action: "retry" | "cancel" | "verify" | "live" | "not-posted") => {
    setBusy(true);
    setError(null);
    try {
      if (!job || (action === "not-posted" && !confirmNotPosted(job))) return;
      if (action === "retry" && !confirmRetry(job)) return;
      const body = action === "live" ? confirmLivePage(job) : action === "retry" ? {} : undefined;
      if (body === null) return;
      const result = await send<{ verifyOnly?: boolean }>(`jobs/${id}/${action}`, body);
      setNotice(action === "not-posted" && result.verifyOnly ? "已记录未发出，已有提交记录，仍须保留防重保护，只能继续核验。" : null);
      await detail.refresh();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "操作失败");
    } finally {
      setBusy(false);
    }
  };

  const retry = async (interactive: boolean) => {
    if (!job || busy || !confirmRetry(job, undefined, interactive ? "interactive" : "original")) return;
    setBusy(true);
    setError(null);
    try {
      // 旧本地服务默认转人工，故按原模式时显式携带原任务的 skipHuman。
      const body = interactive ? { skipHuman: false, prioritize: true }
        : cloud ? { prioritize: true } : { skipHuman: Boolean(job.content?.skipHuman), prioritize: true };
      await send(`jobs/${id}/retry`, body);
      setNotice(interactive ? "已请求重试，先自动处理。如需接管，请查看保留的页面。" : "已请求按原模式重试。");
      if (interactive) setActiveTab("live");
      await detail.refresh();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "重新执行失败");
    } finally {
      setBusy(false);
    }
  };

  const addResultToBoostPool = async () => {
    if (!job?.projectId || !job.resultUrl) return;
    const warning = publicationCheck(job)?.warning;
    if (warning && !window.confirm(`${warning}\n\n入池后，其他发布任务可能引用这个结果页。仍要手动加入引流池吗？`)) return;
    setBusy(true);
    setError(null);
    setBoostNotice(null);
    try {
      const res = await send<{ added: number; skipped: number }>(`projects/${job.projectId}/boost-links`, {
        url: job.resultUrl,
        title: `${job.sourceHost}${job.siteLinkType ? ` · ${job.siteLinkType}` : ""}`,
        note: `来自任务 ${job.sourceHost} 结果页`,
        targetMentions: 3,
      });
      setBoostNotice(res.added > 0 ? "已加入待引流池（目标 3 次）" : "该链接已在待引流池中");
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "加入引流池失败");
    } finally {
      setBusy(false);
    }
  };

  const saveQuickGuidanceOnly = async () => {
    if (!job || !quickTip.trim()) return;
    setBusy(true);
    setError(null);
    setTipSaved(null);
    try {
      const res = await send<{ job: Job; playbookSaved: boolean; siteStatus: string | null }>(
        `jobs/${job.id}/save-guidance`,
        {
          guidance: quickTip.trim(),
          markReviewed: !activeHuman,
        },
      );
      setQuickTip("");
      setTipSaved(
        res.playbookSaved
          ? res.siteStatus === "unexplored"
            ? "已保存站点人工指导供下次使用，站点已重置为待探索。"
            : "已保存站点人工指导，后续执行该站点将严格遵循。"
          : "站点指导中已包含该说明。",
      );
      await detail.refresh();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "写入人工指导失败");
    } finally {
      setBusy(false);
    }
  };

  const markSiteUnpublishable = async () => {
    if (!job || !confirmSiteExclusion(job)) return;
    setBusy(true);
    setError(null);
    setTipSaved(null);
    try {
      await send(`jobs/${job.id}/mark-unpublishable`, {
        reason: quickTip.trim() || undefined,
      });
      setQuickTip("");
      setTipSaved("已标记该站点为不能发（不支持），后续选站不再拉出。");
      await detail.refresh();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "标记站点失败");
    } finally {
      setBusy(false);
    }
  };

  const requeueWithQuickGuidance = async () => {
    if (!job || !confirmRetry(job, { saveToSite: saveToSitePlaybook && Boolean(quickTip.trim()) })) return;
    setBusy(true);
    setError(null);
    setTipSaved(null);
    try {
      const trimmed = quickTip.trim();
      const res = await send<{ job: Job; playbookSaved: boolean }>(`jobs/${job.id}/requeue-with-guidance`, {
        confirmNotPosted: hasSubmitIntent ? true : undefined,
        guidance: trimmed || undefined,
        saveToSitePlaybook,
      });
      setQuickTip("");
      const msg = hasSubmitIntent
        ? trimmed
          ? res.playbookSaved
            ? "已确认未发出、写入站点指导，并重新加入排队。"
            : "已确认未发出并附带本次指引，重新加入排队。"
          : "已确认未发出，并重新加入排队。"
        : res.playbookSaved
          ? "已写入站点指导，并重新加入排队。"
          : "已附带本次指引，并重新加入排队。";
      setTipSaved(msg);
      await detail.refresh();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "重新排队失败");
    } finally {
      setBusy(false);
    }
  };

  const canTeach = Boolean(!cloud && job && (["blocked", "failed", "needs_human", "uncertain", "submitted", "live", "explored"].includes(job.status) || job.blockCode === "no_hyperlink"));
  const canVerify = Boolean((job?.kind === "publish" || job?.kind === "article") && !isPlatformDraft(job) &&
    (["submitted", "uncertain", "live"].includes(job.status) || (cloud && job.status === "failed" && hasSubmitIntent)));
  const canConfirmState = Boolean((job?.kind === "publish" || job?.kind === "article") && ["submitted", "uncertain", "needs_human"].includes(job.status));
  const canConfirmLive = canConfirmState || (cloud && job?.status === "failed" && hasSubmitIntent && canVerify);
  const canMarkUnpublishable = Boolean(!cloud && job && !["queued", "running", "live"].includes(job.status) && (!hasSubmitIntent || job.blockCode === "no_hyperlink"));
  const canRetry = Boolean(job && !job.submissionIntentAt && (!cloud || (!hasSubmitIntent && !activeHuman)) && ["failed", "blocked", "needs_human", "cancelled", "explored"].includes(job.status));

  const showInteractiveRetry = skippedByUnattended || job?.content?.skipHuman === true || job?.blockCode === "captcha_unsolvable";
  const canContinue = !lostSession && (liveState === "ready" || liveState === "desktop" || liveState === "readonly");
  const compact = activeHuman && !lostSession && !showMore;
  const jobInfo = <>尝试 {job?.attempts ?? 0} 次 · 创建于 {shortDate(job?.createdAt)} · 模型 {usageText(detail.data?.usage)}</>;

  const reasonToneClass = !job
    ? ""
    : ["blocked", "failed", "uncertain"].includes(job.status)
      ? "border-destructive/30 bg-destructive/5 text-destructive"
      : job.status === "needs_human"
        ? "border-amber-500/40 bg-amber-500/5 text-amber-800"
        : job.status === "live"
          ? "border-emerald-500/30 bg-emerald-500/5 text-emerald-800"
          : "border-border bg-muted/30 text-foreground";

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex max-h-[92vh] flex-col gap-3 overflow-hidden sm:max-w-4xl">
        <DialogHeader className="shrink-0 gap-1.5 pr-12">
          <DialogTitle className="flex flex-wrap items-center gap-2 [overflow-wrap:anywhere]">
            {job ? `${job.kind === "explore" ? "探索" : job.kind === "article" ? "文章分发" : "发布"} · ${job.sourceHost}` : "任务"}
            {job && (isPlatformDraft(job) ? <Badge variant="outline">平台草稿</Badge> : <StatusBadge status={job.status} />)}
            {job && job.status !== "live" && failStageLabel && (
              <Badge variant="outline" className="font-normal text-xs">
                卡点：{failStageLabel}
              </Badge>
            )}
          </DialogTitle>
          <DialogDescription className={activeHuman ? "flex items-center gap-2 text-xs" : undefined}>
            {activeHuman ? (
              <>
                <span className="truncate" title={job?.projectName ?? undefined}>{job?.projectName || "站点探索"}</span>
                {!lostSession && (
                  <button type="button" className="shrink-0 text-sky-700 hover:underline dark:text-sky-400" aria-expanded={showMore} onClick={() => setShowMore(!showMore)}>
                    {showMore ? "收起更多操作" : "更多操作"}
                  </button>
                )}
              </>
            ) : <>{job?.projectName ? `项目：${job.projectName} · ` : ""}{jobInfo}</>}
          </DialogDescription>
        </DialogHeader>

        <ErrorNotice message={error ?? detail.error} />
        {notice && <p className="text-xs text-muted-foreground">{notice}</p>}
        {job && isPlatformDraft(job) && <p className="text-xs text-amber-700">这是平台草稿，尚未公开发布。草稿不纳入待审追踪和上线链接复制。</p>}

        {job && (
          <div className="flex min-h-0 flex-1 flex-col gap-3">
            {activeHuman && !compact && <p className="text-xs text-muted-foreground">{jobInfo}</p>}
            {!compact && <JobAttributesCard
              job={job}
              site={site}
              playbook={playbook}
              recipe={recipe}
              busy={busy}
              boostNotice={boostNotice}
              onAddBoost={() => void addResultToBoostPool()}
            />}

            {!compact && (job.blockCode || (job.reason && job.reason !== activeHuman?.instruction)) && (
              <div className={`shrink-0 rounded-lg border px-3 py-2 text-xs leading-relaxed ${reasonToneClass}`}>
                {job.blockCode ? <span className="font-medium">{meta?.blockCodes[job.blockCode] ?? job.blockCode}：</span> : null}
                <span>{job.reason || job.stage}</span>
              </div>
            )}

            {activeHuman && (
              <div className="flex shrink-0 flex-col gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-950">
                <div className="flex flex-wrap items-center justify-between gap-1 font-medium">
                  <span>{humanKindLabels[activeHuman.kind] ?? "需要人工"}{job.assignedClientName && ` · ${job.assignedClientName}`}</span>
                  <HumanTimer key={activeHuman.since} hint={activeHuman} onExpire={setExpiredSince} />
                </div>
                {lostSession ? (
                  <p>当前会话已失效，请刷新任务状态。{hasSubmitIntent ? "已有提交记录，只能核验结果。" : "原页面无法继续，请等待状态更新后再重试。"}</p>
                ) : (
                  <>
                    <p className="[overflow-wrap:anywhere]">{activeHuman.instruction}</p>
                    <p className="text-amber-800">
                      {liveState === "desktop" ? "请在执行设备的 Ego 窗口中处理，也可切回网页。"
                        : liveState === "ready" ? "" : liveState === "readonly" ? "请在执行设备的浏览器中处理。"
                        : liveState === "switching" ? "正在切换控制端。" : liveState === "error" ? "连接异常，请检查执行设备。" : "正在连接，画面就绪后可操作。"}
                      {canVerifyManualSubmission(job) ? "已提交内容请选「仅核验」，避免重复提交。"
                        : job.kind === "explore" ? "探索任务请勿提交内容。" : "如已手动提交，请先核实结果，避免重复提交。"}
                      {!cloud && quickTip.trim() && " 继续时会将已填指导保存到站点长期笔记。"}
                    </p>
                  </>
                )}
                <div className="flex flex-wrap items-center gap-1.5">
                  {lostSession ? (
                    <Button size="sm" variant="outline" disabled={busy} onClick={() => void detail.refresh()}>刷新任务状态</Button>
                  ) : (
                    <>
                      <Button size="sm" disabled={busy || !canContinue} onClick={() => void decide("continue")}>
                        {busy ? "处理中…" : "我处理好了，继续"}
                      </Button>
                      {canVerifyManualSubmission(job) && (
                        <Button size="sm" variant="outline" disabled={busy || liveState === "switching"} onClick={() => void decide("verify-only")}>
                          已手动提交，仅核验
                        </Button>
                      )}
                    </>
                  )}
                  {onAdvanceHuman && hasNextHuman && (
                    <Button size="sm" variant="outline" disabled={busy || liveState === "switching"} onClick={() => void decide("skip")}>
                      暂时跳过，看下一个
                    </Button>
                  )}
                </div>
              </div>
            )}

            {lostSession && !activeHuman && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/30 px-3 py-2 text-xs">
                <span>原页面未保留。{hasSubmitIntent ? "已有提交记录，请核实是否发出，避免重复发送。" : "重新排队会从头执行。"}</span>
                {!hasSubmitIntent && <div className="flex flex-wrap gap-1.5">
                  <Button size="sm" variant="outline" disabled={busy} onClick={() => void decide("continue")}>重新排队</Button>
                  <Button size="sm" variant="ghost" className="text-destructive" disabled={busy} onClick={() => void decide("abandon")}>
                    {cloud ? "放弃本次" : "放弃，可能影响所有项目"}
                  </Button>
                </div>}
              </div>
            )}

            {!activeHuman && skippedByUnattended && canRetry && (
              <div className="shrink-0 rounded-lg border border-amber-500/40 bg-amber-500/5 px-3 py-2 text-xs text-muted-foreground">
                {unattendedSkipRecorded(job.reason) ? "上次因无人值守而跳过。" : "上次在无人值守模式下遇阻。"}
                {job.content?.skipHuman === true
                  ? "两种重试都会先自动处理。仍需人工时，允许接管会在有名额时保留页面，无人值守会跳过。"
                  : "选择「重试（可接管）」后，仍需人工且有名额时会保留页面。"}
              </div>
            )}

            <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as JobTab)} className="flex min-h-0 flex-1 flex-col gap-0">
              <TabsList variant="line" className="h-9 w-full shrink-0 justify-start gap-1 overflow-x-auto rounded-none border-b px-0">
                {hasLiveTab && (
                  <TabsTrigger value="live" className="flex-none shrink-0 px-3 text-xs sm:text-sm">
                    <Monitor className="size-3.5" />
                    实时画面
                  </TabsTrigger>
                )}
                <TabsTrigger value="screenshots" className="flex-none shrink-0 px-3 text-xs sm:text-sm">
                  页面截图
                  {shotCount > 0 && <span className="text-xs text-muted-foreground">({shotCount})</span>}
                </TabsTrigger>
                <TabsTrigger value="details" className="flex-none shrink-0 px-3 text-xs sm:text-sm">
                  填写与结果
                  {fieldCount > 0 && <span className="text-xs text-muted-foreground">({fieldCount})</span>}
                </TabsTrigger>
                <TabsTrigger value="events" className="flex-none shrink-0 px-3 text-xs sm:text-sm">
                  执行日志
                  {events.length > 0 && <span className="text-xs text-muted-foreground">({events.length})</span>}
                </TabsTrigger>
                <TabsTrigger value="guidance" className="flex-none shrink-0 px-3 text-xs sm:text-sm">
                  指导与笔记
                  {Boolean(playbook?.humanGuidance?.trim()) && (
                    <span className="ml-0.5 rounded bg-primary/10 px-1 py-0.2 text-[10px] text-primary">已设</span>
                  )}
                </TabsTrigger>
              </TabsList>

              {hasLiveTab && (
                <TabsContent value="live" keepMounted={Boolean(activeHuman)} className="min-h-0 flex-1 overflow-y-auto pt-3">
                  <div className="flex flex-col gap-2">
                    {!activeHuman && <p className="text-xs text-muted-foreground">
                      {job.content?.skipHuman === true
                        ? "正在无人值守执行。仍需人工验证时将跳过，不保留页面。"
                        : "正在自动执行。需要人工且保留了页面时，这里会显示接管操作。"}
                    </p>}
                    <LiveHumanViewport key={activeHuman?.since ?? "preview"} ref={liveControls}
                      jobId={job.id} interactive={Boolean(activeHuman)} since={activeHuman?.since}
                      disabled={busy || expired} onState={setLiveState} />
                  </div>
                </TabsContent>
              )}

              <TabsContent value="screenshots" className="min-h-0 flex-1 overflow-y-auto pt-3">
                <ScreenshotPanel
                  job={job}
                  screenshots={screenshots}
                  busy={busy}
                  onCaptureResult={() => void act("verify")}
                />
              </TabsContent>

              <TabsContent value="details" className="min-h-0 flex-1 overflow-y-auto pt-3">
                <div className="flex flex-col gap-3 text-xs">
                  {fields && fieldCount > 0 ? (
                    <div className="rounded-lg border p-3">
                      <p className="mb-2 font-medium text-muted-foreground">填写的内容（{fieldCount} 项）</p>
                      <div className="flex flex-col gap-1.5">
                        {Object.entries(fields).map(([key, value]) => (
                          <p key={key} className="[overflow-wrap:anywhere]">
                            <span className="text-muted-foreground">{key}：</span>
                            {value}
                          </p>
                        ))}
                      </div>
                    </div>
                  ) : (
                    <div className="rounded-lg border border-dashed p-4 text-center text-muted-foreground">
                      本次任务暂未记录表单填写内容
                    </div>
                  )}

                  {replayInfo && (
                    <div className="rounded-lg border p-3">
                      <p className="mb-1 font-medium text-muted-foreground">流程回放情况</p>
                      <p>
                        {replayInfo.completed
                          ? `已按站点记录流程自动回放完成（${replayInfo.steps} 步），模型仅生成正文`
                          : `尝试回放 ${replayInfo.executed}/${replayInfo.steps} 步后转交 Agent 继续${replayInfo.handedOver ? `：${replayInfo.handedOver}` : ""}`}
                      </p>
                    </div>
                  )}

                  <div className="rounded-lg border p-3">
                    <p className="mb-2 font-medium text-muted-foreground">时间节点与来源参考</p>
                    <div className="grid gap-1.5 sm:grid-cols-2">
                      <p><span className="text-muted-foreground">创建时间：</span>{shortDate(job.createdAt)}</p>
                      <p><span className="text-muted-foreground">提交时间：</span>{job.submittedAt ? shortDate(job.submittedAt) : "尚未提交完成"}</p>
                      <p><span className="text-muted-foreground">提交点击：</span>{job.submissionIntentAt ? shortDate(job.submissionIntentAt) : "尚未触发有效提交"}</p>
                      <p><span className="text-muted-foreground">上线时间：</span>{job.liveAt ? shortDate(job.liveAt) : "未上线"}</p>
                      <p><span className="text-muted-foreground">最近更新：</span>{shortDate(job.updatedAt)}</p>
                    </div>
                    {site?.reference && (
                      <p className="mt-2 border-t pt-2 text-muted-foreground [overflow-wrap:anywhere]">
                        竞品参考外链：{site.reference.anchorText ? `「${site.reference.anchorText}」→ ` : ""}
                        {site.reference.targetUrl}
                      </p>
                    )}
                  </div>
                </div>
              </TabsContent>

              <TabsContent value="events" className="min-h-0 flex-1 overflow-y-auto pt-3">
                <div className="flex flex-col gap-2">
                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    {(
                      [
                        { value: "all" as const, label: `全部 (${events.length})` },
                        { value: "warn" as const, label: "仅告警 / 错误" },
                        ...(diagEventCount > 0 ? [{ value: "diag" as const, label: `异常现场 (${diagEventCount})` }] : []),
                        { value: "thought" as const, label: "仅模型判断" },
                      ]
                    ).map((item) => (
                      <button
                        key={item.value}
                        type="button"
                        onClick={() => setEventFilter(item.value)}
                        className={`rounded-md px-2 py-1 transition ${
                          eventFilter === item.value
                            ? "bg-foreground text-background font-medium"
                            : "bg-muted/70 text-muted-foreground hover:bg-muted hover:text-foreground"
                        }`}
                      >
                        {item.label}
                      </button>
                    ))}
                  </div>
                  <div className="rounded-lg border">
                    {filteredEvents.length > 0 ? (
                      filteredEvents.map((event) => {
                        const diag = parseDiagMeta(event.data);
                        const expanded = Boolean(diag && openDiagSlots[event.id]);
                        return (
                          <div key={event.id} className="border-b px-3 py-1.5 text-xs last:border-0">
                            <div className="flex items-start gap-3">
                              <span className="shrink-0 tabular-nums text-muted-foreground">
                                {new Date(event.createdAt).toLocaleTimeString("zh-CN", { hour12: false })}
                              </span>
                              <span className={`min-w-0 flex-1 [overflow-wrap:anywhere] ${event.level === "error" ? "text-destructive" : event.level === "warn" ? "text-amber-600" : ""}`}>
                                {event.message}
                              </span>
                              {diag && (
                                <button
                                  type="button"
                                  onClick={() => setOpenDiagSlots((prev) => ({ ...prev, [event.id]: !prev[event.id] }))}
                                  className="shrink-0 rounded border bg-muted/60 px-2 py-0.5 text-[11px] font-medium text-foreground hover:bg-muted"
                                >
                                  {expanded ? "收起现场" : `查看现场 #${diag.diagSlot}`}
                                </button>
                              )}
                            </div>
                            {diag && expanded && <EventDiagnosticCard jobId={job.id} meta={diag} />}
                          </div>
                        );
                      })
                    ) : (
                      <p className="py-8 text-center text-xs text-muted-foreground">暂无匹配日志</p>
                    )}
                  </div>
                </div>
              </TabsContent>

              <TabsContent value="guidance" className="min-h-0 flex-1 overflow-y-auto pt-3">
                <div className="flex flex-col gap-3 text-xs">
                  {cloud && <p className="text-muted-foreground">保存任务指导、指引重发与禁止站点仅在本地提供。</p>}
                  {canTeach && (
                    <div className="rounded-lg border bg-muted/25 p-3">
                      <p className="mb-1.5 flex items-center gap-1.5 font-medium">
                        <MessageSquarePlus className="size-3.5 text-primary" />
                        添加人工指导 / 评论（{job.sourceHost}）
                      </p>
                      <Textarea
                        rows={2}
                        className="min-h-16 bg-background text-xs"
                        placeholder="例如，先关闭右下角弹窗。请勿填写验证码、密码或其他敏感信息。"
                        value={quickTip}
                        onChange={(e) => setQuickTip(e.target.value)}
                      />
                      {activeHuman && <p className="mt-1 text-muted-foreground">点击「继续」也会保存这里的指导，供其他项目在本站使用。请勿填写密码或验证码。</p>}
                      <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                        {!activeHuman && job.status !== "live" ? (
                          <div className="flex items-center gap-2">
                            <Checkbox
                              id="job-dialog-save-playbook"
                              checked={saveToSitePlaybook}
                              onCheckedChange={(checked) => setSaveToSitePlaybook(Boolean(checked))}
                            />
                            <Label htmlFor="job-dialog-save-playbook" className="cursor-pointer text-xs text-muted-foreground">
                              重试时同时追加保存到站点长期人工指导
                            </Label>
                          </div>
                        ) : (
                          <span />
                        )}
                        <div className="flex flex-wrap gap-2">
                          {activeHuman || job.status === "live" ? (
                            <Button size="sm" disabled={busy || !quickTip.trim()} onClick={() => void saveQuickGuidanceOnly()}>
                              保存供下次用
                            </Button>
                          ) : hasSubmitIntent ? (
                            <>
                              <Button size="sm" variant="outline" disabled={busy || !quickTip.trim()} onClick={() => void saveQuickGuidanceOnly()}>
                                仅保存供下次用
                              </Button>
                              <Button size="sm" disabled={busy} onClick={() => void requeueWithQuickGuidance()}>
                                {quickTip.trim() ? "确认未发出并按指引重发" : "确认未发出并重发"}
                              </Button>
                            </>
                          ) : (
                            <>
                              <Button size="sm" variant="outline" disabled={busy || !quickTip.trim()} onClick={() => void saveQuickGuidanceOnly()}>
                                仅保存供下次用
                              </Button>
                              <Button size="sm" disabled={busy || !quickTip.trim()} onClick={() => void requeueWithQuickGuidance()}>
                                保存并重试
                              </Button>
                            </>
                          )}
                        </div>
                      </div>
                      {tipSaved && <p className="mt-2 text-emerald-600">{tipSaved}</p>}
                    </div>
                  )}

                  <div className="rounded-lg border p-3">
                    <div className="mb-1.5 flex items-center justify-between gap-2">
                      <span className="font-medium text-muted-foreground">站点长期人工指导</span>
                      {!isMaskedJob(job) && (
                        <Button size="sm" variant="ghost" className="h-6 px-2 text-xs" onClick={() => onOpenSite(job.sourceHost)}>
                          打开站点详情编辑
                        </Button>
                      )}
                    </div>
                    {playbook?.humanGuidance?.trim() ? (
                      <p className="whitespace-pre-wrap leading-relaxed [overflow-wrap:anywhere]">{playbook.humanGuidance}</p>
                    ) : (
                      <p className="text-muted-foreground">暂未设置长期人工指导</p>
                    )}
                  </div>

                  <div className="rounded-lg border p-3">
                    <div className="mb-1.5 flex items-center justify-between gap-2">
                      <span className="font-medium text-muted-foreground">AI 站点笔记与历史执行参考</span>
                      {playbook && <span className="text-muted-foreground">v{playbook.version}</span>}
                    </div>
                    {playbook?.aiNotes?.trim() ? (
                      <p className="whitespace-pre-wrap leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">
                        {playbook.aiNotes}
                      </p>
                    ) : (
                      <p className="text-muted-foreground">暂无 AI 笔记与历史记录</p>
                    )}
                  </div>
                </div>
              </TabsContent>
            </Tabs>
          </div>
        )}

        <DialogFooter className={compact ? "hidden" : "max-h-[35dvh] shrink-0 overflow-y-auto sm:items-center sm:justify-between"}>
          <div className="flex flex-wrap items-center gap-2">
            {job && !isMaskedJob(job) && (
              <Button variant="ghost" size="sm" onClick={() => onOpenSite(job.sourceHost)}>
                查看站点完整设置
              </Button>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            {activeHuman && (
              <Button size="sm" variant="ghost" className="text-destructive" disabled={busy || expired || liveState === "switching"} onClick={() => void decide("abandon")}>
                {cloud ? "放弃本次" : "放弃，可能影响所有项目"}
              </Button>
            )}
            {job && ["queued", "running"].includes(job.status) && (
              <Button variant="outline" disabled={busy} onClick={() => void act("cancel")}>
                <XCircle data-icon="inline-start" />
                停止任务
              </Button>
            )}
            {canVerify && (
              <Button variant="outline" disabled={busy} onClick={() => void act("verify")}>
                <ScanSearch data-icon="inline-start" />
                立即核验
              </Button>
            )}
            {canConfirmState && (
              <Button variant="outline" disabled={busy} onClick={() => void act("not-posted")}>
                确认未发出
              </Button>
            )}
            {canConfirmLive && (
                <Button
                  variant={job?.status === "submitted" || job?.status === "uncertain" ? "default" : "outline"}
                  disabled={busy}
                  onClick={() => void act("live")}
                >
                  确认已上线
                </Button>
            )}
            {canMarkUnpublishable && (
              site?.status === "unsupported" ? (
                <span className="px-2 text-xs text-muted-foreground">站点已标为不支持</span>
              ) : (
                <Button
                  variant="outline"
                  className="text-destructive border-destructive/30 hover:bg-destructive/10 hover:text-destructive"
                  disabled={busy}
                  onClick={() => void markSiteUnpublishable()}
                >
                  <Ban data-icon="inline-start" />
                  所有项目禁用本站
                </Button>
              )
            )}
            {canRetry && (
              <>
                {showInteractiveRetry && (
                  <Button disabled={busy} onClick={() => void retry(true)}>
                    <Monitor data-icon="inline-start" />
                    重试（可接管）
                  </Button>
                )}
                <Button variant={showInteractiveRetry || activeHuman ? "outline" : "default"} disabled={busy} onClick={() => void retry(false)}>
                  <RotateCcw data-icon="inline-start" />
                  {job?.content?.skipHuman === true ? "无人值守重试" : "按原模式重试"}
                </Button>
              </>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
