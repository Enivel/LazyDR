"use client";

import { useState } from "react";
import { AlertTriangle, Ban, BookmarkCheck, ChevronDown, ChevronRight, ExternalLink as ExternalLinkIcon, LoaderCircle, RotateCcw, Sparkles } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { send, shortDate, type Job, type JobScreenshots, type Meta, type Playbook, type Site } from "./api";
import { confirmRetry, confirmSiteExclusion } from "./job-actions";
import { ErrorNotice, ExternalLink, StatusBadge, useResource } from "./common";

const QUICK_TIPS = [
  "先关闭遮挡弹窗再提交",
  "先确认已登录状态，未登录则先用 Google 登录",
  "提交后等待页面跳转完成再核验",
  "当前页无入口，改从站内导航找提交/评论入口",
];

type SiteDetail = { site: Site; playbook: Playbook | null };
type JobDetailLite = { job: Job; screenshots?: JobScreenshots };

/**
 * 「给指引并重发」专注弹窗：
 * - 同屏展示上次失败/遇阻原因、现场截图与该站点既有的人工指导；
 * - 支持一键点击常见建议、纠正入口 URL、选择是否追加保存到站点长期指导；
 * - 对曾点击过提交的任务明确提示会先标记「确认未发出」再重新加入队列。
 */
export function RequeueWithGuidanceDialog({
  job,
  meta,
  onClose,
  onSuccess,
  onOpenJob,
}: {
  job: Job;
  meta: Meta | null;
  onClose: () => void;
  onSuccess: (message: string) => void;
  onOpenJob: (id: string) => void;
}) {
  const siteDetail = useResource<SiteDetail>(`sites/${encodeURIComponent(job.sourceHost)}`, 0);
  const jobDetail = useResource<JobDetailLite>(`jobs/${job.id}`, 0);

  const [guidance, setGuidance] = useState("");
  const [saveToSitePlaybook, setSaveToSitePlaybook] = useState(true);
  const [showEntryUrl, setShowEntryUrl] = useState(false);
  const [entryUrl, setEntryUrl] = useState(job.entryUrl);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const needsConfirmNotPosted = Boolean(job.submissionIntentAt && job.blockCode !== "no_hyperlink");
  const existingGuidance = siteDetail.data?.playbook?.humanGuidance?.trim() ?? "";
  const screenshots = jobDetail.data?.screenshots ?? {
    result: Boolean(job.resultScreenshot),
    before: false,
    final: job.screenshot,
  };
  const previewKind = screenshots.final ? "final" : screenshots.before ? "before" : screenshots.result ? "result" : null;
  const previewUrl = previewKind ? `/api/publish/jobs/${job.id}/screenshot?kind=${previewKind}&v=${encodeURIComponent(job.updatedAt)}` : null;

  const appendTip = (tip: string) => {
    setGuidance((prev) => {
      const trimmed = prev.trim();
      if (!trimmed) return tip;
      if (trimmed.includes(tip)) return prev;
      return `${trimmed}\n${tip}`;
    });
  };

  const entryUrlChanged = Boolean(showEntryUrl && entryUrl.trim() && entryUrl.trim() !== job.entryUrl);

  const submit = async () => {
    if (!confirmRetry(job, { saveToSite: saveToSitePlaybook && (Boolean(guidance.trim()) || entryUrlChanged) })) return;
    setBusy(true);
    setError(null);
    try {
      const trimmedGuidance = guidance.trim();
      const trimmedEntryUrl = entryUrl.trim();
      const payload = {
        confirmNotPosted: needsConfirmNotPosted ? true : undefined,
        guidance: trimmedGuidance || undefined,
        saveToSitePlaybook,
        entryUrl: entryUrlChanged ? trimmedEntryUrl : undefined,
      };
      const res = await send<{ job: Job; playbookSaved: boolean; playbookVersion: number | null }>(
        `jobs/${job.id}/requeue-with-guidance`,
        payload,
      );
      const parts: string[] = [];
      if (needsConfirmNotPosted) parts.push("已确认未发出");
      if (trimmedGuidance) {
        parts.push(res.playbookSaved ? `已写入「${job.sourceHost}」人工指导` : "已附带本次指引");
      }
      parts.push("任务已重新加入执行队列");
      onSuccess(`${job.sourceHost}：${parts.join("，")}。`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "重新排队失败");
    } finally {
      setBusy(false);
    }
  };

  const saveOnly = async () => {
    setBusy(true);
    setError(null);
    try {
      const trimmedGuidance = guidance.trim();
      const trimmedEntryUrl = entryUrl.trim();
      const res = await send<{ job: Job; playbookSaved: boolean; siteStatus: string | null }>(
        `jobs/${job.id}/save-guidance`,
        {
          guidance: trimmedGuidance || undefined,
          entryUrl: entryUrlChanged ? trimmedEntryUrl : undefined,
        },
      );
      const notes: string[] = [];
      if (res.playbookSaved) notes.push("已保存到站点长期人工指导");
      else if (trimmedGuidance) notes.push("站点指导中已包含该说明");
      if (entryUrlChanged) notes.push("已更新站点入口地址");
      if (res.siteStatus === "unexplored") notes.push("站点已重置为待探索供下次拉取");
      onSuccess(`${job.sourceHost}：${notes.join("，") || "已保存供下次使用"}。`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存指导失败");
    } finally {
      setBusy(false);
    }
  };

  const markUnpublishable = async () => {
    if (!confirmSiteExclusion(job)) return;
    setBusy(true);
    setError(null);
    try {
      await send(`jobs/${job.id}/mark-unpublishable`, {
        reason: guidance.trim() || undefined,
      });
      onSuccess(`${job.sourceHost}：已标记为不能发（不支持），后续不再拉取。`);
    } catch (e) {
      setError(e instanceof Error ? e.message : "标记站点失败");
    } finally {
      setBusy(false);
    }
  };

  const hasGuidance = guidance.trim().length > 0;
  const canSaveOnly = hasGuidance || entryUrlChanged;
  const canMarkUnpublishable = !needsConfirmNotPosted || job.blockCode === "no_hyperlink";
  const submitLabel = needsConfirmNotPosted
    ? hasGuidance
      ? "确认未发出并按指引重发"
      : "确认未发出并直接重发"
    : hasGuidance
      ? "保存并重试"
      : "直接重试";

  const targetPageUrl = job.resultUrl || job.entryUrl;

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex flex-wrap items-center gap-2">
            <span>人工处理与指引 · {job.sourceHost}</span>
            <StatusBadge status={job.status} />
            {job.blockCode && <Badge variant="outline">{meta?.blockCodes[job.blockCode] ?? job.blockCode}</Badge>}
          </DialogTitle>
          <DialogDescription className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {job.projectName && <span>项目：{job.projectName}</span>}
            <span>更新于 {shortDate(job.updatedAt)}</span>
            <ExternalLink url={targetPageUrl}>{targetPageUrl === job.resultUrl ? "打开结果页" : "打开入口页"}</ExternalLink>
            <button
              type="button"
              className="inline-flex items-center gap-1 text-xs text-primary underline-offset-4 hover:underline"
              onClick={() => {
                onClose();
                onOpenJob(job.id);
              }}
            >
              查看完整日志
            </button>
          </DialogDescription>
        </DialogHeader>

        <ErrorNotice message={error} />

        <div className="flex flex-col gap-3 text-sm">
          {/* 上次执行结果与截图速览 */}
          <div className="grid gap-3 rounded-lg border bg-muted/20 p-3 md:grid-cols-[1fr_auto]">
            <div className="min-w-0">
              <p className="mb-1 text-xs font-medium text-muted-foreground">上次执行情况</p>
              <p className="text-xs leading-relaxed [overflow-wrap:anywhere]">
                {job.reason || "暂无具体失败原因"}
              </p>
            </div>
            {previewUrl && (
              <a
                href={previewUrl}
                target="_blank"
                rel="noreferrer"
                title="点击新标签页查看大图"
                className="group relative block shrink-0 overflow-hidden rounded-md border bg-background md:w-44"
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={previewUrl} alt="上次执行截图" className="max-h-32 w-full object-contain object-top transition group-hover:opacity-90" />
                <span className="flex items-center justify-center gap-1 border-t bg-muted/40 py-0.5 text-[11px] text-muted-foreground">
                  查看大图 <ExternalLinkIcon className="size-3" />
                </span>
              </a>
            )}
          </div>

          {/* 该站点已有的人工指导 */}
          {existingGuidance && (
            <div className="rounded-lg border bg-muted/30 p-3">
              <p className="mb-1 text-xs font-medium text-muted-foreground">
                该站点已有人工指导（新内容会追加在末尾，不会覆盖）
              </p>
              <p className="whitespace-pre-wrap text-xs leading-relaxed [overflow-wrap:anywhere]">{existingGuidance}</p>
            </div>
          )}

          {/* 本次新指引输入 */}
          <div>
            <Label htmlFor="requeue-guidance" className="mb-1.5 flex items-center gap-1.5 text-xs font-medium">
              <Sparkles className="size-3.5 text-primary" />
              添加人工指导 / 评论（写给 AI 下次按此操作，可选）
            </Label>
            <Textarea
              id="requeue-guidance"
              autoFocus
              rows={4}
              value={guidance}
              onChange={(e) => setGuidance(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !busy) {
                  e.preventDefault();
                  void submit();
                }
              }}
              placeholder="例如：提交前先关掉右下角订阅弹窗；页面未登录时先点右上角 Sign in 用 Google 登录；或者写明表单/入口的具体位置。"
            />
            <div className="mt-2 flex flex-wrap gap-1.5">
              {QUICK_TIPS.map((tip) => (
                <button
                  key={tip}
                  type="button"
                  onClick={() => appendTip(tip)}
                  className="rounded-md border bg-background px-2 py-1 text-xs text-muted-foreground transition hover:border-foreground/30 hover:bg-muted hover:text-foreground"
                >
                  + {tip}
                </button>
              ))}
            </div>
          </div>

          {/* 是否保存到站点长期人工指导 */}
          <div className="flex items-start gap-2 rounded-lg border px-3 py-2.5">
            <Checkbox
              id="save-to-site-playbook"
              checked={saveToSitePlaybook}
              onCheckedChange={(checked) => setSaveToSitePlaybook(Boolean(checked))}
              className="mt-0.5"
            />
            <div className="min-w-0 flex-1">
              <Label htmlFor="save-to-site-playbook" className="cursor-pointer text-xs font-medium">
                同时追加保存到该站点长期人工指导
              </Label>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {hasGuidance
                  ? saveToSitePlaybook
                    ? "保存后，后续其他项目发这个站点也会严格遵循这条指引。"
                    : "取消勾选后，这条指引仅对当前这一次重发有效。"
                  : "当前未填写新指引，将保持站点原有指导不变直接重发。"}
              </p>
            </div>
          </div>

          {/* 可折叠纠正入口 URL */}
          <div>
            <button
              type="button"
              onClick={() => setShowEntryUrl((v) => !v)}
              className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
            >
              {showEntryUrl ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
              纠正入口 URL（当前入口页不对时）
            </button>
            {showEntryUrl && (
              <div className="mt-2">
                <Input
                  value={entryUrl}
                  onChange={(e) => setEntryUrl(e.target.value)}
                  placeholder="https://..."
                  className="h-8 text-xs"
                />
                <p className="mt-1 text-[11px] text-muted-foreground">
                  仅限 {job.sourceHost} 域名下的网址；勾选“保存到长期指导”时会同步更新站点默认入口。
                </p>
              </div>
            )}
          </div>

          {/* 提交意图防重发说明 */}
          {needsConfirmNotPosted && (
            <div className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-900 dark:text-amber-300">
              <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
              <span>
                该任务已有提交记录，未查到公开链接也可能仍在审核。重发会清除防重记录，请先核实对方确实没有收到内容。
              </span>
            </div>
          )}
        </div>

        <DialogFooter className="sm:justify-between">
          <div>
            {canMarkUnpublishable && (
              <Button
                variant="outline"
                className="text-destructive border-destructive/30 hover:bg-destructive/10 hover:text-destructive"
                disabled={busy}
                onClick={() => void markUnpublishable()}
              >
                <Ban data-icon="inline-start" />
                所有项目禁用本站
              </Button>
            )}
          </div>
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button variant="outline" disabled={busy} onClick={onClose}>
              取消
            </Button>
            <Button variant="outline" disabled={busy || !canSaveOnly} onClick={() => void saveOnly()}>
              <BookmarkCheck data-icon="inline-start" />
              仅保存供下次用
            </Button>
            <Button disabled={busy} onClick={() => void submit()}>
              {busy ? <LoaderCircle data-icon="inline-start" className="animate-spin" /> : <RotateCcw data-icon="inline-start" />}
              {submitLabel}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
