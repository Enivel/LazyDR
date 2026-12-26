"use client";

import { useEffect, useMemo, useState } from "react";
import { Camera, Check, ChevronDown, ChevronRight, CircleStop, Copy, Download, Hand, LoaderCircle, MoreHorizontal, Pause, Play, RefreshCw, RotateCcw, Search, Trash2, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { TableCell, TableRow } from "@/components/ui/table";
import { isCloudSaasMode, isMaskedJob, formatCost, humanHint, humanKindLabels, jobDisplayTime, jobStatusLabels, query, relativeTime, safeUrl, send, shortDate, usageText, type AttentionBucket, type AttentionPage, type AttentionSummary, type Batch, type Job, type Meta, type Page, type ProjectWithCounts } from "./api";
import { ErrorNotice, ExternalLink, MultiFilter, Pager, useDebounced, useResource } from "./common";
import { canVerifyManualSubmission, collectPageUrls, confirmAbandon, confirmLivePage, confirmNotPosted, confirmRetry, confirmSiteExclusion, confirmVerifyOnly, exportFilteredJobs, humanAction, isPlatformDraft, recordedTargetUrl, type HumanDecision } from "./job-actions";
import { activeHumanPath, api } from "./api";
import { RequeueWithGuidanceDialog } from "./requeue-guidance-dialog";
import { publicationCheck } from "./publication-check";
import { verificationDisplay } from "./verification-display";

type Open = (id: string) => void;

function formatElapsed(iso: string, nowMs: number) {
  const sec = Math.max(0, Math.floor((nowMs - Date.parse(iso)) / 1000));
  if (!Number.isFinite(sec)) return "";
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return `${min}m ${rem}s`;
}

// 仅在有运行中任务时挂载，秒表更新限于这一组行。
function RunningJobs({ jobs, onOpenJob, cancellingId, cancelRunning, showProject, onSelectProject }: {
  jobs: Job[];
  onOpenJob: Open;
  cancellingId: string | null;
  cancelRunning: (id: string) => Promise<void>;
  showProject: boolean;
  onSelectProject?: (projectId: string) => void;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  return jobs.map((job) => (
    <div key={job.id} className="flex min-w-0 items-center gap-2 px-3.5 py-2 hover:bg-muted/40">
      <button type="button" className="flex min-w-0 flex-1 items-center gap-2 text-left" onClick={() => onOpenJob(job.id)}>
        <LoaderCircle aria-label="执行中" className="size-3.5 shrink-0 animate-spin text-sky-600" />
        <span className="flex min-w-0 flex-1 flex-col gap-0.5 @2xl:flex-row @2xl:items-center @2xl:gap-3">
          <span className="min-w-0 @2xl:w-44 @2xl:shrink-0">
            <span className="block truncate text-sm font-medium">{job.sourceHost}</span>
            {showProject && <span className="block truncate text-xs text-slate-500">{job.projectName || "项目未提供"}</span>}
          </span>
          <span className="min-w-0 truncate text-xs text-muted-foreground">{job.stage || "执行中"}</span>
        </span>
        {job.usage?.cost != null && job.usage.cost > 0 && (
          <span className="hidden shrink-0 text-xs text-muted-foreground tabular-nums @2xl:inline" title={usageText(job.usage)}>
            {formatCost(job.usage.cost)}
          </span>
        )}
        <span className="shrink-0 text-xs tabular-nums text-muted-foreground" title="距离最近一次状态更新的耗时">
          {formatElapsed(job.updatedAt, nowMs)}
        </span>
      </button>
      {showProject && job.projectId && onSelectProject && (
        <Button size="sm" variant="ghost" className="px-1 text-xs text-sky-700" onClick={() => onSelectProject(job.projectId!)}>
          查看项目
        </Button>
      )}
      {!showProject && <Button
        size="sm"
        variant="ghost"
        className="h-7 shrink-0 px-2 text-xs text-muted-foreground hover:text-destructive"
        disabled={cancellingId === job.id}
        onClick={() => void cancelRunning(job.id)}
        title="停止当前执行中的任务"
      >
        <CircleStop data-icon="inline-start" className="size-3.5" />
        停止
      </Button>}
    </div>
  ));
}

export function csvCell(value: string | null | undefined) {
  const s = value ?? "";
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function Empty({ text, colSpan }: { text: string; colSpan: number }) {
  return (
    <TableRow>
      <TableCell colSpan={colSpan} className="py-10 text-center text-muted-foreground">
        {text}
      </TableCell>
    </TableRow>
  );
}

/** 发布任务支持全部项目与单个项目。跨项目视图只提供批次筛选，整批管理和失败重试留在项目内。 */
export function ProgressView({
  projectId: scopeId,
  projects = [],
  onSelectProject,
  failedCount = 0,
  globalRunningCount = 0,
  initialBatchId,
  onBatchChange,
  filterPreset,
  version,
  meta,
  onOpenJob,
  onChanged,
  onNotify,
}: {
  projectId?: string | null;
  projects?: ProjectWithCounts[];
  onSelectProject?: (projectId: string) => void;
  failedCount?: number;
  globalRunningCount?: number;
  initialBatchId?: string;
  onBatchChange?: (id?: string) => void;
  filterPreset?: { statuses: string[]; seq: number } | null;
  version: number;
  meta: Meta | null;
  onOpenJob: Open;
  onChanged: () => void;
  onNotify?: (message: string) => void;
}) {
  const projectId = scopeId?.trim() || undefined;
  const projectNames = new Map(projects.map((project) => [project.id, project.name]));
  const cloud = isCloudSaasMode();
  const [batchId, setBatchId] = useState(initialBatchId);
  const [previousBatch, setPreviousBatch] = useState(initialBatchId);
  const [previousProject, setPreviousProject] = useState(projectId);
  // 项目内仍可管理该项目的原有运行任务和批次。全部项目下只汇总外链及文章发布。
  const publishKinds = ["publish", "article"];
  const running = useResource<Page<Job>>(`jobs?${query({ kind: projectId ? undefined : publishKinds, status: "running", projectId, batchId, pageSize: 20 })}`, 3000, version);
  const batches = useResource<Batch[]>(projectId ? `batches?${query({ projectId })}` : "batches", 5000, version);
  const [queueOnly, setQueueOnly] = useState(!initialBatchId && !filterPreset);
  const [showAllBatches, setShowAllBatches] = useState(false);
  const [statuses, setStatuses] = useState<string[]>([]);
  const [searchText, setSearchText] = useState("");
  const debouncedSearch = useDebounced(searchText, 300);
  // 默认隐藏「已取消」的历史噪声记录，让真实发出的和排队中的任务留在首屏。
  const [showCancelled, setShowCancelled] = useState(false);
  const [page, setPage] = useState(1);
  const [retryingFailed, setRetryingFailed] = useState(false);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [batchBusyId, setBatchBusyId] = useState<string | null>(null);
  const [stoppingAllBatches, setStoppingAllBatches] = useState(false);
  const [retryNotice, setRetryNotice] = useState<string | null>(null);
  const recent = useResource<Page<Job>>(
    `jobs?${query({
      projectId,
      batchId,
      kind: projectId && batchId ? undefined : projectId ? "publish" : publishKinds,
      status: queueOnly ? "queued" : statuses,
      search: debouncedSearch.trim() || undefined,
      excludeCancelled: !queueOnly && !showCancelled && !statuses.length ? "1" : undefined,
      page,
      pageSize: 20,
    })}`,
    5000,
    version,
  );
  const [error, setError] = useState<string | null>(null);
  const publicationJobs = (jobs: Job[]) => jobs
    .filter((job) => (projectId ? job.projectId === projectId : publishKinds.includes(job.kind)) && (!batchId || job.batchId === batchId))
    .map((job) => job.projectName || !job.projectId ? job : { ...job, projectName: projectNames.get(job.projectId) ?? null });
  const runningJobs = publicationJobs(running.data?.records ?? []);
  const recentJobs = recent.data ? publicationJobs(recent.data.records) : undefined;
  const publishBatches = batches.data?.filter((batch) => projectId || publishKinds.includes(batch.kind)) ?? [];

  if (previousBatch !== initialBatchId || previousProject !== projectId) {
    setPreviousProject(projectId);
    setPreviousBatch(initialBatchId);
    setBatchId(initialBatchId);
    setShowAllBatches(false);
    if (initialBatchId) setQueueOnly(false);
    setRetryNotice(null);
    setPage(1);
  }
  const selectBatch = (id?: string) => {
    setBatchId(id);
    if (id) setQueueOnly(false);
    setPage(1);
    onBatchChange?.(id);
  };
  const selectedBatch = publishBatches.find(item => item.id === batchId);
  const [appliedPreset, setAppliedPreset] = useState<number>();
  if (appliedPreset !== filterPreset?.seq) {
    setAppliedPreset(filterPreset?.seq);
    if (filterPreset) {
      setQueueOnly(false);
      setStatuses(filterPreset.statuses);
      setPage(1);
    }
  }

  const cancelRunning = async (jobId: string) => {
    if (!projectId || !runningJobs.some((job) => job.id === jobId && job.status === "running")) return;
    setCancellingId(jobId);
    setError(null);
    try {
      await send(`jobs/${jobId}/cancel`);
      onNotify?.("已请求停止该任务。");
      await Promise.all([running.refresh(), recent.refresh()]);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "停止失败");
    } finally {
      setCancellingId(null);
    }
  };
  const retryAllFailed = async () => {
    if (!projectId || cloud) return;
    if (!window.confirm([
      `重试本项目符合条件的失败任务（最多 ${failedCount} 条）？`,
      "范围覆盖所有批次，不受当前搜索和筛选限制。已有提交记录的任务不会重发。",
      "每条任务沿用原模式。无人值守任务仍需人工时会跳过，不会等待接管。",
      "相关批次会恢复，阻塞站点将重置为未探索，其他项目也可再次选中。",
    ].join("\n\n"))) return;
    setRetryingFailed(true);
    setError(null);
    setRetryNotice(null);
    try {
      const res = await send<{ count: number }>("jobs/retry-failed", { projectId });
      const msg = res.count > 0 ? `已将 ${res.count} 条失败任务按各自原模式重新排队` : "当前没有可直接重试的失败任务";
      if (onNotify) onNotify(msg);
      else setRetryNotice(msg);
      await Promise.all([recent.refresh(), batches.refresh()]);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "批量重试失败");
    } finally {
      setRetryingFailed(false);
    }
  };
  const batchAction = async (id: string, action: "pause" | "resume" | "stop") => {
    const batch = publishBatches.find((item) => item.id === id);
    if (!batch || (!projectId && action !== "stop")) return;
    if (action === "stop") {
      const multiProjectHint = !projectId && (visibleProjects.get(id)?.size ?? 0) > 1 ? "（该批次包含多个项目，将一并停止）" : "";
      const confirmText = cloud
        ? `停止批次「${batch.name}」排队中的所有任务？${multiProjectHint}正在执行的任务仍可能完成提交。`
        : `停止批次「${batch.name}」的所有任务？${multiProjectHint}排队中的任务将取消，执行中和等待人工的任务将收到停止请求。已发出的内容无法撤回。`;
      if (!window.confirm(confirmText)) return;
    }
    setBatchBusyId(id);
    setError(null);
    try {
      await send(`batches/${id}/${action}`);
      if (action === "stop") onNotify?.(`已停止批次「${batch.name}」。`);
      await Promise.all([batches.refresh(), running.refresh(), recent.refresh()]);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "操作失败");
    } finally {
      setBatchBusyId(null);
    }
  };
  const stopAllActiveBatches = async () => {
    if (cloud || stoppingAllBatches) return;
    const scopeText = projectId ? `项目「${scopeLabel}」` : "全部项目";
    const confirmText = [
      `一键删除并停止${scopeText}所有进行中和暂停的批次（跨页全量生效）？`,
      "全部排队中任务将被取消，执行中和等待人工的任务将收到停止请求。",
      "已上线、已提交待审和待核实的外链记录会完整保留，不会被删除。",
    ].join("\n\n");
    if (!window.confirm(confirmText)) return;
    setStoppingAllBatches(true);
    setError(null);
    try {
      const res = await send<{ stoppedBatches: number; cancelledQueued: number; cancelledRunning: number }>("batches/stop-all", {
        projectId: projectId ?? undefined,
        kinds: projectId ? undefined : ["publish", "article"],
      });
      if (batchId) selectBatch(undefined);
      onNotify?.(
        res.stoppedBatches > 0 || res.cancelledQueued > 0
          ? `已清空 ${res.stoppedBatches} 个批次，取消 ${res.cancelledQueued} 条排队任务${res.cancelledRunning ? `，请求停止 ${res.cancelledRunning} 条进行中任务` : ""}。`
          : "当前没有进行中或暂停的批次需要清理。",
      );
      await Promise.all([batches.refresh(), running.refresh(), recent.refresh()]);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "一键清空批次失败");
    } finally {
      setStoppingAllBatches(false);
    }
  };
  const active = publishBatches.filter((batch) => ["running", "paused"].includes(batch.status) && (!batchId || batch.id === batchId));
  // 批次接口没有项目字段，且可能关联多个项目。仅使用任务中的真实归属，不根据批次名称推断。
  const visibleProjects = new Map<string, Map<string, string>>();
  if (!projectId) {
    for (const job of [...runningJobs, ...(recentJobs ?? [])]) {
      if (!job.projectId || !job.projectName) continue;
      const names = visibleProjects.get(job.batchId) ?? new Map<string, string>();
      names.set(job.projectId, job.projectName);
      visibleProjects.set(job.batchId, names);
    }
  }
  const hasActiveFilters = Boolean(batchId || statuses.length || searchText.trim() || showCancelled);
  const scopeLabel = projectId ? projectNames.get(projectId) || "当前项目" : "全部项目";

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <ErrorNotice message={error ?? running.error ?? batches.error ?? recent.error} />
      <section className="@container min-w-0 divide-y overflow-hidden rounded-xl border bg-card">
          <header className="flex flex-wrap items-center gap-2 px-3.5 py-2.5">
            <h2 className="text-sm font-semibold">执行中 {running.data?.total ?? "—"}</h2>
            <span className="min-w-0 flex-1 truncate text-xs text-slate-500" title={scopeLabel}>
              {scopeLabel}{batchId && ` · ${selectedBatch?.name || "所选批次"}`}
            </span>
            {batchId ? (
              <Button size="sm" variant="secondary" className="max-w-64" onClick={() => selectBatch()} aria-label="取消批次筛选">
                <span className="truncate">{selectedBatch?.name || batchId}</span><X className="size-3.5" />
              </Button>
            ) : publishBatches.length > 0 && (
              <DropdownMenu>
                <DropdownMenuTrigger render={<Button size="sm" variant="outline" />}>
                  筛选批次 <ChevronDown className="size-3.5" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="max-h-80 w-72 max-w-[calc(100vw-2rem)]">
                  {publishBatches.map((batch) => (
                    <DropdownMenuItem key={batch.id} onClick={() => selectBatch(batch.id)}>
                      <span className="min-w-0 flex-1 truncate" title={batch.name}>{batch.name}</span>
                      <span className="text-xs text-slate-500">{shortDate(batch.createdAt)}</span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </header>
          {runningJobs.length > 0 && (
            <RunningJobs jobs={runningJobs} showProject={!projectId} onSelectProject={onSelectProject} onOpenJob={onOpenJob} cancellingId={cancellingId} cancelRunning={cancelRunning} />
          )}
          {running.data && running.data.total > runningJobs.length && (
            <Button size="sm" variant="ghost" className="w-full" onClick={() => {
              setQueueOnly(false);
              setSearchText("");
              setStatuses(["running"]);
              setPage(1);
            }}>在任务列表查看全部执行中任务</Button>
          )}
          {active.length > 0 && (
            <div className="flex flex-wrap items-center justify-between gap-1.5 bg-slate-50 px-3.5 py-2 text-xs text-slate-500">
              <span className="font-medium text-slate-700">{batchId ? "当前批次" : "近期进行中和暂停的批次"}</span>
              <div className="flex flex-wrap items-center gap-2">
                <span>{projectId ? "暂停、继续和停止作用于整个批次" : "可在此直接取消整个批次；暂停或继续请切换到对应项目"}</span>
                {!batchId && !cloud && (
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-6 px-2 text-xs text-destructive hover:bg-destructive/10 hover:text-destructive"
                    disabled={stoppingAllBatches}
                    onClick={() => void stopAllActiveBatches()}
                  >
                    {stoppingAllBatches ? <LoaderCircle className="size-3.5 animate-spin" /> : <Trash2 className="size-3.5" />}
                    {stoppingAllBatches ? "清理中…" : projectId ? "一键删除本项目批次" : "一键删除所有批次"}
                  </Button>
                )}
              </div>
            </div>
          )}
          {(showAllBatches ? active : active.slice(0, 4)).map((batch) => {
            const replenish = batch.replenish;
            const finished = batch.total - (batch.counts.queued ?? 0) - (batch.counts.running ?? 0);
            const pct = replenish
              ? replenish.target ? Math.min(100, (replenish.effective / replenish.target) * 100) : 0
              : batch.total ? (finished / batch.total) * 100 : 0;
            return (
              <div key={batch.id} className="flex flex-wrap items-center gap-2 px-3.5 py-2 text-xs">
                <span className={batch.status === "running" ? "shrink-0 text-sky-700" : "shrink-0 text-amber-700"}>
                  {batch.status === "running" ? "进行中" : "已暂停"}
                </span>
                <div className="min-w-0 flex-1 basis-44">
                  <button type="button" className="flex w-full items-center gap-1 text-left text-sm font-medium hover:underline"
                    title={batch.name} onClick={() => selectBatch(batchId === batch.id ? undefined : batch.id)} aria-pressed={batchId === batch.id}>
                    <span className="truncate">{batch.name}</span>
                    <span className="shrink-0 text-xs text-sky-700">{batchId === batch.id ? "取消筛选" : "查看本批"}</span>
                  </button>
                  {!projectId && (
                    <div className="mt-0.5 flex flex-wrap gap-x-2 text-slate-500">
                      {Array.from(visibleProjects.get(batch.id) ?? []).map(([id, name]) => onSelectProject && projectNames.has(id) ? (
                        <button type="button" key={id} className="max-w-full truncate text-sky-700 hover:underline" title={`查看项目「${name}」`} onClick={() => onSelectProject(id)}>{name}</button>
                      ) : <span key={id} className="max-w-full truncate">{name}</span>)}
                      {!visibleProjects.has(batch.id) && <span>创建于 {shortDate(batch.createdAt)}</span>}
                    </div>
                  )}
                </div>
                <span className="tabular-nums text-slate-600">排队 {batch.counts.queued ?? 0}</span>
                {replenish && replenish.replenished > 0 && (
                  <span className="shrink-0 rounded bg-primary/10 px-1.5 py-0.5 text-[11px] font-medium text-primary">
                    已补 {replenish.replenished}
                  </span>
                )}
                <div
                  className="h-1.5 w-28 overflow-hidden rounded-full bg-muted"
                  title={replenish ? `有效 ${replenish.effective} / 目标 ${replenish.target}（累计尝试 ${batch.total}，明确失败 ${replenish.failed}，补站上限 ${replenish.maxAttempts}）` : undefined}
                >
                  <div className="h-full bg-sky-500" style={{ width: `${pct}%` }} />
                </div>
                <span
                  className="text-right tabular-nums text-muted-foreground"
                  title={replenish ? `有效（已上线/待审/待核实）：${replenish.effective}；明确失败：${replenish.failed}；总任务数：${batch.total}` : undefined}
                >
                  {replenish ? `计入目标 ${replenish.effective} / ${replenish.target}` : `已处理 ${finished} / ${batch.total}`}
                </span>
                <div className="flex shrink-0 items-center gap-1">
                  {projectId && (batch.status === "running" ? (
                    <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" disabled={batchBusyId === batch.id} onClick={() => void batchAction(batch.id, "pause")}>
                      <Pause data-icon="inline-start" className="size-3.5" />
                      暂停
                    </Button>
                  ) : (
                    <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" disabled={batchBusyId === batch.id} onClick={() => void batchAction(batch.id, "resume")}>
                      <Play data-icon="inline-start" className="size-3.5" />
                      继续
                    </Button>
                  ))}
                  <Button
                    size="sm"
                    variant="ghost"
                    className="h-7 px-2 text-xs text-muted-foreground hover:text-destructive"
                    disabled={batchBusyId === batch.id}
                    title={projectId ? "停止此批次" : "取消并停止此批次"}
                    onClick={() => void batchAction(batch.id, "stop")}
                  >
                    <CircleStop data-icon="inline-start" className="size-3.5" />
                    {batchBusyId === batch.id ? "处理中…" : projectId ? "停止" : "取消"}
                  </Button>
                </div>
              </div>
            );
          })}
          {active.length > 4 && (
            <button type="button" aria-expanded={showAllBatches} className="w-full py-2 text-xs text-sky-700 hover:bg-sky-50"
              onClick={() => setShowAllBatches(!showAllBatches)}>
              {showAllBatches ? "收起批次" : `展开其余 ${active.length - 4} 个近期发布批次`}
            </button>
          )}
          {running.data && batches.data && !runningJobs.length && !active.length && (
            <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 text-xs text-muted-foreground">
              <span>
                {batchId ? "此批次暂无执行中的发布任务" : "暂无执行中的发布任务"}
                {projectId && !batchId && globalRunningCount > 0 ? `（全局有 ${globalRunningCount} 个任务在执行）` : ""}
              </span>
              <span className="hidden lg:inline">同一站点的任务依次执行</span>
            </div>
          )}
      </section>

      <section className="min-w-0 rounded-xl border bg-card">
        <header className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <div role="group" aria-label="任务范围" className="flex gap-0.5 rounded-lg bg-slate-50 p-0.5">
              {[true, false].map((queued) => (
                <button key={String(queued)} type="button" aria-pressed={queued === queueOnly}
                  className="rounded-md px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-100 aria-pressed:bg-sky-100 aria-pressed:text-sky-900"
                  onClick={() => {
                    if (queued === queueOnly) return;
                    setQueueOnly(queued);
                    setStatuses([]);
                    setShowCancelled(false);
                    setPage(1);
                  }}>
                  {queued ? "排队中" : "全部任务"}
                </button>
              ))}
            </div>
            {recent.data && <span className="text-xs tabular-nums text-slate-500">{recent.data.total.toLocaleString()} 条</span>}
            {retryNotice && <span className="text-xs text-emerald-600">{retryNotice}</span>}
          </div>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {projectId && failedCount > 0 && !cloud && (
              <Button size="sm" variant="outline" disabled={retryingFailed} onClick={() => void retryAllFailed()}>
                <RotateCcw data-icon="inline-start" className={retryingFailed ? "animate-spin" : ""} />
                按原模式重试本项目失败任务
              </Button>
            )}
            <div className="relative w-full sm:w-52">
              <Search className="pointer-events-none absolute top-2.5 left-2.5 size-3.5 text-muted-foreground" />
              <Input
                className="h-8 pl-8 pr-7 text-xs"
                placeholder={queueOnly ? "搜索排队中的站点" : "搜索站点域名"}
                value={searchText}
                onChange={(e) => {
                  setSearchText(e.target.value);
                  setPage(1);
                }}
              />
              {searchText && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => {
                    setSearchText("");
                    setPage(1);
                  }}
                  className="absolute top-2 right-2 rounded p-0.5 text-muted-foreground hover:text-foreground"
                >
                  <X className="size-3.5" />
                </button>
              )}
            </div>
            {!queueOnly && !statuses.length && (
              <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
                <input type="checkbox" checked={showCancelled} onChange={(e) => { setShowCancelled(e.target.checked); setPage(1); }} />
                显示已取消
              </label>
            )}
            <MultiFilter label="状态" values={statuses} onChange={(v) => { setQueueOnly(false); setStatuses(v); setPage(1); }} options={Object.entries(jobStatusLabels).filter(([v]) => v !== "explored").map(([value, label]) => ({ value, label }))} />
            {hasActiveFilters && (
              <Button
                size="sm"
                variant="ghost"
                className="h-8 px-2 text-xs"
                onClick={() => {
                  selectBatch();
                  setShowCancelled(false);
                  setStatuses([]);
                  setSearchText("");
                  setPage(1);
                }}
              >
                <X className="mr-1 size-3" />
                清除筛选
              </Button>
            )}
          </div>
        </header>
        <PublicationList
          view="progress"
          jobs={recentJobs}
          meta={meta}
          showProject={!projectId}
          onSelectProject={onSelectProject}
          onOpenJob={onOpenJob}
          empty={queueOnly
            ? "暂无排队中的发布任务，可切换到「全部任务」查看历史。"
            : hasActiveFilters ? "当前筛选下暂无发布任务" : "还没有发布任务"}
        />
        {recent.data && recent.data.total > 0 && <Pager data={recent.data} onChange={setPage} />}
      </section>
    </div>
  );
}

function TaskStatus({ job }: { job: Job }) {
  const draft = isPlatformDraft(job) && job.status === "submitted";
  const tone = draft ? "bg-slate-100 text-slate-600"
    : job.status === "live" ? "bg-emerald-50 text-emerald-700"
    : job.status === "failed" || job.status === "blocked" ? "bg-rose-50 text-rose-700"
    : ["needs_human", "uncertain"].includes(job.status) ? "bg-amber-50 text-amber-800"
    : ["running", "submitted"].includes(job.status) ? "bg-sky-50 text-sky-800"
    : "bg-muted text-muted-foreground";
  return (
    <span className={`inline-flex shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-xs font-medium leading-4 ${tone}`}>
      {job.status === "running" && <LoaderCircle className="size-3 animate-spin" />}
      {draft ? "平台草稿" : job.blockCode === "no_hyperlink" ? "无超链接" : jobStatusLabels[job.status] ?? job.status}
    </span>
  );
}

function PageLink({ label, url, secondary }: { label: string; url?: string | null; secondary?: boolean }) {
  return (
    <div className="flex min-w-0 items-center gap-2 text-xs leading-5">
      <span className="shrink-0 text-muted-foreground">{label}</span>
      {url ? (
        <span className={`flex min-w-0 ${secondary ? "text-muted-foreground" : "text-sky-700"}`}>
          <ExternalLink url={url} singleLine>{url}</ExternalLink>
        </span>
      ) : <span className="text-muted-foreground">未记录</span>}
    </div>
  );
}

/** 三种任务列表共用同一信息顺序，按实际可用宽度排列。费用、入口和日志在详情中查看。 */
function PublicationList({ jobs, meta, view, showProject, onSelectProject, onOpenJob, empty }: {
  jobs?: Job[];
  meta?: Meta | null;
  view: "feed" | "results" | "progress";
  showProject?: boolean;
  onSelectProject?: (id: string) => void;
  onOpenJob: Open;
  empty: string;
}) {
  const layout = "min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1.5 px-3 @2xl:grid-cols-[minmax(0,1fr)_7rem_minmax(0,1.7fr)_7rem_3.5rem] @2xl:px-4 @4xl:gap-x-5";
  return (
    <div className="@container min-w-0">
      <div className={`${layout} hidden border-b bg-muted/30 py-2 text-xs font-medium text-muted-foreground @2xl:grid`}>
        <span>{showProject ? "站点 / 项目" : "站点"}</span>
        <span>状态</span>
        <span>{view === "results" ? "结果页与推广目标" : "页面与进展"}</span>
        <span className="text-right">时间</span>
        <span className="sr-only">操作</span>
      </div>
      <ul className="divide-y">
        {jobs?.map(job => {
          const ts = jobDisplayTime(job);
          const draft = isPlatformDraft(job) && job.status === "submitted";
          const masked = isMaskedJob(job);
          const target = masked ? null : recordedTargetUrl(job);
          const check = masked || draft ? null : publicationCheck(job);
          const block = job.blockCode && job.blockCode !== "no_hyperlink"
            ? meta?.blockCodes[job.blockCode] ?? job.blockCode : "";
          const description = job.status === "running" ? job.stage : job.reason || job.stage;
          const info = job.status === "live" || draft || masked ? ""
            : job.blockCode === "other" && description ? description : block || description;
          const resultLabel = draft ? "草稿页" : job.status === "live" ? "上线页" : "结果页";
          const hasPage = Boolean(job.resultUrl) || job.status === "live" || draft || view === "results";
          const rel = job.blockCode !== "no_hyperlink" && !draft &&
            (job.linkRel || (job.status === "live" ? "链接属性待确认" : ""));
          const context = [showProject ? job.projectName || "未指定项目" : "", job.kind === "article" ? "文章分发" : job.siteLinkType]
            .filter(Boolean).join(" · ");
          return (
            <li key={job.id} className={`${layout} grid cursor-pointer py-3 transition-colors hover:bg-sky-50/50`} onClick={() => onOpenJob(job.id)}>
              <div className="min-w-0">
                <div className="flex min-w-0 items-center gap-1.5 text-sm font-medium">
                  <span className="truncate" title={job.sourceHost}>{job.sourceHost}</span>
                  {job.resultScreenshot && <Camera aria-label="有成果截图" className="size-3.5 shrink-0 text-sky-700" />}
                </div>
                {showProject && onSelectProject && job.projectId ? (
                  <button
                    type="button"
                    className="mt-1 block max-w-full truncate text-left text-xs text-sky-700 hover:underline"
                    title={`查看项目 · ${context}`}
                    onClick={(event) => { event.stopPropagation(); onSelectProject(job.projectId!); }}
                  >
                    {context}
                  </button>
                ) : context && <p className="mt-1 truncate text-xs text-muted-foreground" title={context}>{context}</p>}
              </div>
              <div className="flex min-w-0 flex-col items-end gap-1 @2xl:items-start">
                <TaskStatus job={job} />
                {rel && <span className="max-w-full truncate text-xs text-muted-foreground" title={rel}>{rel}</span>}
                {check && <span className={`max-w-full truncate text-xs ${check.tone}`} title={check.reason}>{check.label}</span>}
              </div>
              <div className="col-span-2 min-w-0 space-y-0.5 @2xl:col-span-1">
                {masked && <span className="text-xs text-muted-foreground">执行后可查看页面</span>}
                {!masked && hasPage && <PageLink label={resultLabel} url={job.resultUrl} />}
                {!masked && !hasPage && job.entryUrl && <PageLink label="参考入口" url={job.entryUrl} secondary />}
                {!masked && (view === "results" || (view === "feed" && target && job.status === "live")) && (
                  <PageLink label="推广目标" url={target} secondary />
                )}
                {info && <p className="line-clamp-2 text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]" title={description || info}>{info}</p>}
                {!draft && job.status !== "live" && job.nextCheckAt && (
                  <p className="text-xs text-muted-foreground">下次复查 {shortDate(job.nextCheckAt)}</p>
                )}
              </div>
              <time dateTime={ts} title={relativeTime(ts)} className="text-xs whitespace-nowrap text-muted-foreground tabular-nums @2xl:text-right">
                {shortDate(ts)}
              </time>
              <button type="button" aria-label={`查看 ${job.sourceHost} 的任务详情`}
                title={`查看详情与费用 · ${formatCost(job.usage?.cost)} · ${usageText(job.usage)}`}
                className="inline-flex h-7 items-center justify-end gap-0.5 text-xs text-sky-700 hover:underline"
                onClick={event => { event.stopPropagation(); onOpenJob(job.id); }}>
                详情 <ChevronRight className="size-3.5" />
              </button>
            </li>
          );
        })}
      </ul>
      {jobs && !jobs.length && <p className="px-4 py-10 text-center text-sm text-muted-foreground">{empty}</p>}
    </div>
  );
}

export function RelBadge({ job }: { job: Job }) {
  if (job.blockCode === "no_hyperlink") return <Badge variant="destructive">无超链接</Badge>;
  if (!job.linkRel) return <span className="text-xs text-muted-foreground">待确认</span>;
  return <Badge variant={job.linkRel === "dofollow" ? "default" : "outline"}>{job.linkRel}</Badge>;
}

/** The links this project has: live first, then the ones waiting for moderation. Matches top metric cards by default. */
export function ResultsView({
  projectId,
  projectName,
  meta,
  filterPreset,
  onResultsModeChange,
  version,
  onOpenJob,
  onNotify,
}: {
  projectId: string;
  projectName?: string;
  meta?: Meta | null;
  filterPreset?: { statuses: string[]; seq: number } | null;
  onResultsModeChange?: (enabled: boolean) => void;
  version: number;
  onOpenJob: Open;
  onNotify?: (message: string) => void;
}) {
  const [page, setPage] = useState(1);
  const [searchText, setSearchText] = useState("");
  const [statuses, setStatuses] = useState<string[]>([]);
  const [linkRels, setLinkRels] = useState<string[]>([]);
  const [linkTypes, setLinkTypes] = useState<string[]>([]);
  const [includeNoHyperlink, setIncludeNoHyperlink] = useState(false);
  const [exporting, setExporting] = useState<"csv" | "live" | "matched" | null>(null);
  const [copied, setCopied] = useState<"live" | "matched" | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const search = useDebounced(searchText);

  const [appliedPreset, setAppliedPreset] = useState<number>();
  if (appliedPreset !== filterPreset?.seq) {
    setAppliedPreset(filterPreset?.seq);
    if (filterPreset) {
      setStatuses(filterPreset.statuses);
      setPage(1);
    }
  }

  const filterParams = {
    projectId,
    kind: "publish",
    posted: statuses.length ? undefined : "1",
    excludeBlacklist: "1",
    status: statuses,
    linkRel: linkRels,
    linkType: linkTypes,
    search: search || undefined,
    includeNoHyperlink: includeNoHyperlink ? "1" : undefined,
  };
  const results = useResource<Page<Job>>(
    `jobs?${query({ ...filterParams, page, pageSize: 25 })}`,
    10000,
    version,
  );
  const activeFilters = (search ? 1 : 0) + statuses.length + linkRels.length + linkTypes.length + (includeNoHyperlink ? 1 : 0);

  const fetchFullFiltered = async () => {
    const res = await exportFilteredJobs(filterParams);
    return res.records;
  };

  const exportCsv = async () => {
    setExporting("csv");
    setActionError(null);
    try {
      const rows = await fetchFullFiltered();
      if (!rows.length) {
        onNotify?.("当前筛选条件下没有可导出的外链记录。");
        return;
      }
      const header = ["站点", "外链类型", "推广目标页", "结果页", "参考入口", "超链接属性", "状态", "费用(元)", "提交时间", "上线时间"];
      const lines = [
        header.map(csvCell).join(","),
        ...rows.map((job) =>
          [
            job.sourceHost,
            job.siteLinkType ?? "",
            recordedTargetUrl(job) ?? "未记录",
            job.resultUrl ?? "",
            job.entryUrl,
            job.blockCode === "no_hyperlink" ? "无超链接" : job.linkRel ?? "待确认",
            jobStatusLabels[job.status] ?? job.status,
            job.usage?.cost != null ? job.usage.cost.toFixed(4) : "",
            job.submittedAt ?? "",
            job.liveAt ?? "",
          ]
            .map(csvCell)
            .join(","),
        ),
      ];
      // 加 UTF-8 BOM，确保 Excel 打开中文列头不乱码
      const blob = new Blob([`\uFEFF${lines.join("\r\n")}`], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      const safeName = (projectName ?? projectId).replace(/[^a-zA-Z0-9._-\u4e00-\u9fa5]/g, "_");
      a.href = url;
      a.download = `backlinks-${safeName}-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
      onNotify?.(`已导出 ${rows.length} 条外链记录为 CSV。`);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "导出 CSV 失败");
    } finally {
      setExporting(null);
    }
  };

  const copyUrls = async (mode: "live" | "matched") => {
    setExporting(mode);
    setActionError(null);
    try {
      const urls = collectPageUrls(await fetchFullFiltered(), mode);
      if (!urls.length) {
        setActionError(mode === "live" ? "筛选结果中没有已上线且提供结果页的记录。可用「复制匹配页」获取入口或待审地址。" : "当前筛选没有有效页面地址。");
        return;
      }
      await navigator.clipboard.writeText(urls.join("\n"));
      setCopied(mode);
      window.setTimeout(() => setCopied(null), 2000);
      onNotify?.(`已复制 ${urls.length} 个${mode === "live" ? "已上线结果页" : "匹配页面（缺少结果页时使用入口地址）"}。`);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "复制失败（请检查浏览器剪贴板权限）");
    } finally {
      setExporting(null);
    }
  };

  return (
    <section className="min-w-0 rounded-xl border bg-card">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-3 sm:px-4">
        {onResultsModeChange ? (
          <FeedModeSwitch results projectName={projectName} total={results.data?.total} onChange={onResultsModeChange} />
        ) : (
          <span className="text-sm font-medium">
            发布成果与待核实{results.data ? `（共 ${results.data.total} 条）` : ""}
          </span>
        )}
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {onResultsModeChange && (
            <Button size="icon-sm" variant="outline" aria-label="刷新" title="刷新" onClick={() => void results.refresh()}>
              <RefreshCw className="size-3.5" />
            </Button>
          )}
          {(["live", "matched"] as const).map(mode => (
            <Button key={mode} size="sm" variant="outline" disabled={exporting !== null || !results.data?.total || searchText !== search}
              title={mode === "live" ? "只复制筛选中已上线且有结果页的 URL" : "复制筛选中所有状态的页面，没有结果页时复制参考入口"}
              onClick={() => void copyUrls(mode)}>
              {copied === mode ? <Check data-icon="inline-start" className="text-emerald-600" /> : <Copy data-icon="inline-start" />}
              {copied === mode ? "已复制" : mode === "live" ? "复制已上线结果页" : "复制匹配页（含入口）"}
            </Button>
          ))}
          <Button size="sm" variant="outline" disabled={exporting !== null || !results.data?.total || searchText !== search} onClick={() => void exportCsv()}>
            {exporting === "csv" ? <LoaderCircle data-icon="inline-start" className="animate-spin" /> : <Download data-icon="inline-start" />}
            导出 CSV
          </Button>
        </div>
      </header>

      {/* 贴着成果表格的轻量多维度筛选条 */}
      <div className="flex flex-wrap items-center gap-2 border-b bg-muted/20 px-4 py-2.5">
        <div className="relative w-full sm:w-52">
          <Search className="pointer-events-none absolute top-2.5 left-2.5 size-3.5 text-muted-foreground" />
          <Input
            className="h-8 pl-8 text-xs"
            placeholder="搜索站点域名或结果页"
            value={searchText}
            onChange={(e) => {
              setSearchText(e.target.value);
              setPage(1);
            }}
          />
        </div>
        <MultiFilter
          label="状态"
          values={statuses}
          onChange={(v) => { setStatuses(v); setPage(1); }}
          options={[
            { value: "live", label: "已上线" },
            { value: "submitted", label: "已提交待上线" },
            { value: "uncertain", label: "结果待核实" },
          ]}
        />
        <MultiFilter
          label="超链接"
          values={linkRels}
          onChange={(v) => { setLinkRels(v); setPage(1); }}
          options={[
            { value: "dofollow", label: "dofollow" },
            { value: "nofollow", label: "nofollow" },
            { value: "ugc", label: "ugc" },
            { value: "sponsored", label: "sponsored" },
            { value: "__none", label: "待确认" },
          ]}
        />
        <MultiFilter
          label="外链类型"
          values={linkTypes}
          onChange={(v) => { setLinkTypes(v); setPage(1); }}
          options={[...(meta?.linkTypes ?? []).map((v) => ({ value: v, label: v })), { value: "__none", label: "未分类" }]}
        />
        <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
          <input
            type="checkbox"
            checked={includeNoHyperlink}
            onChange={(e) => {
              setIncludeNoHyperlink(e.target.checked);
              setPage(1);
            }}
          />
          含无超链接失败
        </label>
        {activeFilters > 0 && (
          <Button
            size="sm"
            variant="ghost"
            className="h-7 px-2 text-xs"
            onClick={() => {
              setSearchText("");
              setStatuses([]);
              setLinkRels([]);
              setLinkTypes([]);
              setIncludeNoHyperlink(false);
              setPage(1);
            }}
          >
            <X className="mr-1 size-3" />
            清除筛选
          </Button>
        )}
      </div>

      <ErrorNotice message={actionError ?? results.error} />
      <PublicationList view="results" jobs={results.data?.records} meta={meta} onOpenJob={onOpenJob} empty="还没有匹配的外链" />
      {results.data && results.data.total > 0 && <Pager data={results.data} onChange={setPage} />}
    </section>
  );
}

/**
 * 待处理事项列表：
 * - 传入 projectId（在具体项目工作台内）：严格只展示并批量操作该项目的待处理任务；
 * - 不传 projectId（在全局「数据总览」页内）：汇总展示全站跨项目与探索任务的待处理事项；
 * - 所有分类计数与批量条均来自后端全量聚合（attentionSummary），支持分类筛选、搜索、分页与「指引并重发」闭环。
 */
export function AttentionView({
  initialVerification = false,
  projectId,
  projectName,
  version,
  meta,
  onOpenJob,
  onOpenSite,
  onChanged,
  onNotify,
}: {
  initialVerification?: boolean;
  projectId?: string;
  projectName?: string;
  version: number;
  meta: Meta | null;
  onOpenJob: Open;
  onOpenSite: (host: string) => void;
  onChanged: () => void;
  onNotify?: (message: string) => void;
}) {
  const cloud = isCloudSaasMode();
  const scope = projectId ? `「${projectName ?? "当前项目"}」` : "全部项目";
  const [bucket, setBucket] = useState<AttentionBucket>(initialVerification ? "verification" : "all");
  const verificationView = bucket === "verification" || bucket === "active_human";
  const [searchText, setSearchText] = useState("");
  const debouncedSearch = useDebounced(searchText, 300);
  const [page, setPage] = useState(1);
  const [requeueJob, setRequeueJob] = useState<Job | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const items = useResource<AttentionPage>(
    `jobs?${query({
      attention: "1",
      projectId: projectId || undefined,
      attentionBucket: bucket === "all" ? undefined : bucket,
      search: debouncedSearch.trim() || undefined,
      page,
      pageSize: 20,
    })}`,
    4000,
    version,
  );

  const notify = (msg: string) => {
    setFeedback(msg);
    onNotify?.(msg);
  };

  const act = async (job: Job, action: string, message?: string, payload?: unknown) => {
    const id = job.id;
    if (action === "retry" && !confirmRetry(job, undefined, "interactive")) return;
    if (action === "not-posted" && !confirmNotPosted(job)) return;
    if (action === "mark-unpublishable" && !confirmSiteExclusion(job)) return;
    if (action === "dismiss" && !window.confirm(`仅将 ${job.sourceHost} 的本次任务移出待处理？不会禁止其他项目使用本站。`)) return;
    setBusy(id);
    setError(null);
    try {
      const body = action === "live" ? confirmLivePage(job) : payload;
      if (body === null) return;
      const result = await send<{ verifyOnly?: boolean }>(`jobs/${id}/${action}`, body);
      if (cloud && action === "not-posted") notify(result.verifyOnly ? "已标记未发出，保留提交记录，后续只能核验。" : "已标记未发出。");
      else if (message) notify(message);
      await items.refresh();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "操作失败");
    } finally {
      setBusy(null);
    }
  };

  const verifyOne = async (job: Job) => {
    setBusy(job.id);
    setError(null);
    try {
      const updated = await send<Job>(`jobs/${job.id}/verify`);
      notify(
        updated.status === "live"
          ? `${job.sourceHost}：核验发现外链已上线！`
          : updated.status === "submitted"
            ? `${job.sourceHost}：已转为待上线观察。`
            : `${job.sourceHost}：暂未在公开页面检测到外链。`,
      );
      await items.refresh();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "立即核验失败");
    } finally {
      setBusy(null);
    }
  };

  const human = async (job: Job, decision: HumanDecision) => {
    if (decision === "abandon" && !confirmAbandon(job)) return;
    if (decision === "verify-only" && !confirmVerifyOnly(job)) return;
    if (decision === "continue" && !humanHint(job) && !confirmRetry(job)) return;
    const id = job.id;
    setBusy(id);
    setError(null);
    try {
      notify(await humanAction(job, decision));
      await items.refresh();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "操作失败");
    } finally {
      setBusy(null);
    }
  };

  const startReview = async () => {
    setBusy("start-review");
    setError(null);
    try {
      const queue = await api<AttentionPage>(activeHumanPath(projectId));
      const next = queue.records.find(job => job.status === "needs_human" && humanHint(job) && (!projectId || job.projectId === projectId));
      if (next) onOpenJob(next.id);
      else {
        notify("当前没有仍可接管的页面。");
        await items.refresh();
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : "读取等待列表失败");
    } finally {
      setBusy(null);
    }
  };

  const humanBatch = async (decision: "continue" | "abandon") => {
    const effect = decision === "continue" ? "重新排队，任务会从头执行，同批次中已暂停的任务也可能恢复" : "放弃处理，站点可能被所有项目标为无法发送";
    if (!window.confirm(`${scope}中所有未保留页面的人工任务都将${effect}。不受搜索和分类筛选限制，确定继续？`)) return;
    setBusy("batch");
    setError(null);
    try {
      const res = await send<{ count: number }>("jobs/resolve-human-batch", { action: decision, ...(projectId ? { projectId } : {}) });
      notify(decision === "continue" ? `已重新排队 ${res.count} 个失活人工任务。` : `已放弃 ${res.count} 个失活人工任务。`);
      await items.refresh();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "批量操作失败");
    } finally {
      setBusy(null);
    }
  };

  const clearBlockedUncertain = async () => {
    if (!window.confirm(`已逐条确认${scope}的所有提交遇阻任务均未发出？不受当前筛选限制。清除提交记录后可以再次发送，若仍在审核可能造成重复发帖。`)) return;
    setBusy("clear-uncertain");
    setError(null);
    try {
      const res = await send<{ count: number }>("jobs/clear-blocked-uncertain", projectId ? { projectId } : {});
      notify(`已批量确认 ${res.count} 条提交遇阻任务未发出，站点已释放可重发。`);
      await items.refresh();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "批量操作失败");
    } finally {
      setBusy(null);
    }
  };

  const auditUncertain = async () => {
    if (!window.confirm(`核验${scope}的待核实任务（最多 15 条）？不受当前筛选限制。系统可能标记上线、转为待审或清除判定未发出的提交记录。`)) return;
    setBusy("audit-uncertain");
    setError(null);
    try {
      const res = await send<{ scanned: number; promotedLive: number; movedSubmitted: number; clearedNotPosted: number; remaining: number }>(
        "jobs/audit-uncertain",
        { limit: 15, ...(projectId ? { projectId } : {}) },
      );
      notify(`已核验 ${res.scanned} 条待核实：挽回上线 ${res.promotedLive} 条 · 转为待审 ${res.movedSubmitted} 条 · 清理未发出 ${res.clearedNotPosted} 条 · 保留人工 ${res.remaining} 条`);
      await items.refresh();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "AI 批量核验失败");
    } finally {
      setBusy(null);
    }
  };

  const summary: AttentionSummary = items.data?.attentionSummary ?? {
    total: items.data?.total ?? 0,
    verification: 0,
    needsHuman: 0,
    activeHuman: 0,
    lostHuman: 0,
    blocked: 0,
    uncertainBlocked: 0,
    uncertainUnverified: 0,
    totalUncertain: 0,
    submittedStale: 0,
    failed: 0,
  };

  const bucketOptions: Array<{ value: AttentionBucket; label: string; count: number }> = [
    { value: "all", label: "全部", count: summary.total },
    { value: "verification", label: "验证与接管", count: summary.verification ?? 0 },
    { value: "needs_human", label: "需人工处理", count: summary.needsHuman },
    { value: "blocked", label: "无法发送", count: summary.blocked },
    { value: "uncertain_blocked", label: "提交遇阻", count: summary.uncertainBlocked },
    { value: "uncertain_unverified", label: "未见上线", count: summary.uncertainUnverified },
    { value: "submitted_stale", label: "待审超时", count: summary.submittedStale },
    { value: "failed", label: cloud ? "执行失败" : "重试已结束", count: summary.failed },
  ];

  const openExternal = (url: string | null | undefined) => {
    const safe = safeUrl(url);
    if (safe) window.open(safe, "_blank", "noopener,noreferrer");
  };

  return (
    <section className="min-w-0 rounded-xl border bg-card">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-3 sm:px-4">
        <span className="min-w-0 text-sm font-medium [overflow-wrap:anywhere]">
          {projectId ? `「${projectName ?? "当前项目"}」待处理` : "待处理"}
          {items.data ? `（共 ${summary.total.toLocaleString()} 条）` : ""}
          {!projectId && !cloud && <span className="text-xs font-normal text-muted-foreground">含各项目与探索任务</span>}
        </span>
        {!cloud && (summary.totalUncertain > 0 || summary.lostHuman > 1 || summary.uncertainBlocked > 0) && (
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            {summary.totalUncertain > 0 && (
              <Button size="sm" variant="secondary" disabled={busy !== null}
                title={`${scope}共 ${summary.totalUncertain} 条待核实，每次最多核验 15 条`}
                onClick={() => void auditUncertain()}>
                {busy === "audit-uncertain" && <LoaderCircle data-icon="inline-start" className="animate-spin" />}
                AI 核验（{summary.totalUncertain > 15 ? "每次最多 15 条" : `${summary.totalUncertain} 条`}）
              </Button>
            )}
            {(summary.uncertainBlocked > 0 || summary.lostHuman > 1) && (
              <DropdownMenu>
                <DropdownMenuTrigger render={<Button size="sm" variant="outline" disabled={busy !== null} />}>
                  {(busy === "batch" || busy === "clear-uncertain") && <LoaderCircle className="animate-spin" />}
                  批量处理 <ChevronDown data-icon="inline-end" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-72 max-w-[90vw]">
                  <p className="px-1.5 py-1 text-xs text-muted-foreground [overflow-wrap:anywhere]">{scope} · 不受搜索和分类筛选限制</p>
                  {summary.uncertainBlocked > 0 && <>
                    <DropdownMenuSeparator />
                    <p className="px-1.5 py-1 text-xs text-muted-foreground">提交遇阻（{summary.uncertainBlocked} 条）</p>
                    <DropdownMenuItem onClick={() => void clearBlockedUncertain()}>
                      全部确认未发出，允许再次发送
                    </DropdownMenuItem>
                  </>}
                  {summary.lostHuman > 1 && <>
                    <DropdownMenuSeparator />
                    <p className="px-1.5 py-1 text-xs text-muted-foreground">未保留页面的人工任务（{summary.lostHuman} 条）</p>
                    <DropdownMenuItem onClick={() => void humanBatch("continue")}>全部重新排队</DropdownMenuItem>
                    <DropdownMenuItem variant="destructive" onClick={() => void humanBatch("abandon")}>全部放弃</DropdownMenuItem>
                  </>}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
        )}
      </header>

      <ErrorNotice message={error ?? items.error} />
      {cloud && <p className="border-b px-4 py-2 text-xs text-muted-foreground">云端失败任务在此处理，人工确认未发出的记录可在发布明细查看。批量处理、指引重发、忽略和禁止站点仅限本地。</p>}

      {summary.activeHuman > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-amber-500/10 px-4 py-2.5 text-xs text-amber-900 dark:text-amber-300">
          <span className="inline-flex items-center gap-1.5 font-medium">
            <Hand className="size-3.5" />
            {scope}有 {summary.activeHuman} 个页面可接管{summary.activeHuman > 1 ? "，处理后自动打开下一个" : ""}
          </span>
          <Button size="sm" disabled={busy !== null} onClick={() => void startReview()}>
            {busy === "start-review" && <LoaderCircle className="size-3 animate-spin" />}
            {summary.activeHuman > 1 ? "连续处理" : "立即接管"}
          </Button>
        </div>
      )}

      {feedback && (
        <div className="flex items-center justify-between gap-2 border-b bg-emerald-500/10 px-4 py-2 text-xs text-emerald-700 dark:text-emerald-400">
          <span>{feedback}</span>
          <button type="button" onClick={() => setFeedback(null)} className="rounded p-0.5 hover:bg-emerald-500/15" aria-label="关闭提示">
            <X className="size-3.5" />
          </button>
        </div>
      )}

      {/* 紧贴列表的分类筛选条与搜索 */}
      {summary.total > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {bucketOptions
              .filter((opt) => opt.value === "all" || opt.count > 0 || bucket === opt.value)
              .map((opt) => {
                const active = opt.value === "verification" ? verificationView : bucket === opt.value;
                return (
                  <button
                    key={opt.value}
                    aria-pressed={active}
                    title={opt.value === "verification" ? "汇总人工任务和验证遇阻的待办，优先显示仍能接管的页面" : undefined}
                    type="button"
                    onClick={() => {
                      setBucket(opt.value);
                      setPage(1);
                    }}
                    className={`inline-flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs transition ${
                      active
                        ? "border border-sky-200 bg-sky-50 font-medium text-sky-800"
                        : "border bg-background text-muted-foreground hover:bg-muted hover:text-foreground"
                    }`}
                  >
                    <span>{opt.label}</span>
                    <span className={active ? "opacity-80" : "text-muted-foreground"}>{opt.count}</span>
                  </button>
                );
              })}
          </div>
          <div className="relative w-full sm:w-56">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
            <Input
              className="h-8 bg-background pl-8 text-xs"
              placeholder="搜索域名或原因…"
              value={searchText}
              onChange={(e) => {
                setSearchText(e.target.value);
                setPage(1);
              }}
            />
          </div>
        </div>
      )}

      {verificationView && items.data && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-muted/20 px-4 py-2 text-xs text-muted-foreground">
          <span>
            {bucket === "active_human"
              ? summary.activeHuman > 0 ? "仅显示仍保留页面的任务。" : "当前没有可接管的页面。"
              : <>{summary.activeHuman === 0 && "当前没有可接管的页面。"}遇阻任务可重试，有提交记录的请先核验。</>}
          </span>
          {(summary.activeHuman > 0 || bucket === "active_human") && (
            <button type="button" className="font-medium text-sky-700 hover:underline dark:text-sky-400"
              onClick={() => { setBucket(bucket === "active_human" ? "verification" : "active_human"); setPage(1); }}>
              {bucket === "active_human" ? "查看全部验证任务" : "只看可接管"}
            </button>
          )}
        </div>
      )}
      <div className="@container min-w-0 divide-y">
        {items.data?.records.map((job) => {
          const activeHuman = job.status === "needs_human" ? humanHint(job) : null;
          const hasSubmitIntent = ["submitted", "uncertain"].includes(job.status) ||
            (cloud ? Boolean(job.submissionIntentAt || job.submittedAt) : Boolean(job.submissionIntentAt && job.blockCode !== "no_hyperlink"));
          const canConfirm = ["submitted", "uncertain", "needs_human"].includes(job.status);
          const canVerify = ["publish", "article"].includes(job.kind) && !isPlatformDraft(job)
            && (!cloud || job.status !== "needs_human");
          const isLostHuman = !activeHuman && job.status === "needs_human" && !hasSubmitIntent;
          const verificationBlocked = job.blockCode === "captcha_unsolvable";
          const verification = verificationDisplay(job, Boolean(activeHuman), hasSubmitIntent);
          const verificationReason = verificationView && verification.reason;
          const masked = isMaskedJob(job);
          const targetPageUrl = masked ? null : safeUrl(job.resultUrl) ?? safeUrl(job.entryUrl);
          const reason = job.blockCode ? meta?.blockCodes[job.blockCode] ?? job.blockCode : null;
          const explanation = reason && job.blockCode !== "other" && job.reason && !job.reason.includes(reason)
            ? `${reason} · ${job.reason}` : job.reason || reason;
          const nextStep = activeHuman ? activeHuman.instruction
            : isLostHuman ? "原页面未保留，请重新排队。"
            : hasSubmitIntent ? canVerify ? "先核验公开页面，避免重复提交。" : "请核实是否已经发出。"
            : verificationBlocked ? "可重新自动尝试，仍需人工时可接管保留的页面。"
            : job.status === "failed" ? `已尝试 ${job.attempts} 次，请查看失败原因后重试。`
            : job.blockCode === "no_hyperlink" ? "内容已发出，请先检查链接是否可点击。"
            : job.blockCode === "missing_project_field" ? "补齐项目信息后再重试。"
            : cloud ? "查看遇阻原因后再重试。" : "补充指引后重试，或仅忽略本次任务。";
          const project = !projectId && job.projectName ? job.projectName : "";
          return (
            <div key={job.id} className="flex min-w-0 flex-col gap-2.5 px-3 py-3 hover:bg-sky-50/40 @2xl:flex-row @2xl:items-center @2xl:justify-between @2xl:px-4">
              <button type="button" className="min-w-0 flex-1 text-left" onClick={() => onOpenJob(job.id)} aria-label={`查看 ${job.sourceHost} 的任务详情`}>
                <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="max-w-full truncate text-sm font-medium">{job.sourceHost}</span>
                  {verificationView ? (
                    <span className={`rounded-md px-2 py-0.5 text-xs font-medium ${activeHuman ? "bg-emerald-50 text-emerald-800" : hasSubmitIntent ? "bg-sky-50 text-sky-800" : isLostHuman ? "bg-amber-50 text-amber-900" : "bg-slate-100 text-slate-600"}`}>
                      {verification.label}
                    </span>
                  ) : <TaskStatus job={job} />}
                  {activeHuman && <span className="text-xs text-amber-800">{humanKindLabels[activeHuman.kind] ?? "待接管"}</span>}
                  {(project || job.kind === "explore") && (
                    <span className="max-w-full truncate text-xs text-muted-foreground">{project || "站点探索"}</span>
                  )}
                  {job.updatedAt && <time title={shortDate(job.updatedAt)} className="text-xs text-muted-foreground" dateTime={job.updatedAt}>{relativeTime(job.updatedAt)}</time>}
                </span>
                <span className={`mt-1 text-[13px] leading-5 [overflow-wrap:anywhere] ${verificationReason ? "line-clamp-2" : "block"}`} title={verificationReason || undefined}>
                  {verificationReason || nextStep}
                </span>
                {!verificationReason && !activeHuman && explanation && explanation !== nextStep && (
                  <span className="mt-0.5 line-clamp-1 text-xs text-muted-foreground [overflow-wrap:anywhere]" title={explanation}>
                    {explanation}
                  </span>
                )}
              </button>

              <div className="flex min-w-0 flex-wrap items-center gap-1.5 @max-md:gap-1 @max-md:[&_button]:px-1.5 @max-md:[&_button]:text-xs @2xl:max-w-[48%] @2xl:justify-end">
                {activeHuman ? (
                  <>
                    <Button size="sm" variant="secondary" disabled={busy === job.id} onClick={() => onOpenJob(job.id)}>
                      打开实时画面
                    </Button>
                    <Button size="sm" variant="outline" disabled={busy === job.id} onClick={() => void human(job, "continue")}>
                      我处理好了，继续
                    </Button>
                  </>
                ) : isLostHuman ? (
                  <>
                    {!cloud && <Button size="sm" variant="secondary" disabled={busy === job.id} onClick={() => setRequeueJob(job)}>
                      指引并重发
                    </Button>}
                    <Button size="sm" variant="outline" disabled={busy === job.id} onClick={() => void human(job, "continue")}>
                      重新排队
                    </Button>
                  </>
                ) : hasSubmitIntent ? (
                  <>
                    {canVerify && (
                      <Button size="sm" variant="secondary" disabled={busy === job.id} onClick={() => void verifyOne(job)}>立即核验</Button>
                    )}
                    {(canConfirm || (cloud && job.status === "failed" && canVerify)) && <Button
                      size="sm" variant="outline" disabled={busy === job.id}
                      onClick={() => void act(job, "live", `${job.sourceHost}：已确认上线。`)}
                    >
                      确认上线
                    </Button>}
                  </>
                ) : (
                  <>
                    {!cloud && <Button size="sm" variant={verificationBlocked ? "outline" : "secondary"} disabled={busy === job.id} onClick={() => setRequeueJob(job)}>
                      补充指引
                    </Button>}
                    <Button size="sm" variant={verificationBlocked ? "secondary" : "outline"} disabled={busy === job.id}
                      title="先自动处理，仍需人工且有名额时保留页面。本次选择不影响原批次。"
                      onClick={() => void act(job, "retry", `${job.sourceHost} 已重新排队，先自动处理，必要时可接管保留的页面。`, { skipHuman: false })}>
                      {verificationBlocked || job.content?.skipHuman === true ? "重试（可接管）" : "重试"}
                    </Button>
                    {!cloud && <Button
                      size="sm" variant="outline" disabled={busy === job.id || Boolean(job.submissionIntentAt)}
                      title={job.submissionIntentAt ? "已有提交记录，请先核验" : "仅移出本次待处理，其他项目仍可选用本站"}
                      onClick={() => void act(job, "dismiss", `${job.sourceHost}：已仅忽略本次任务。`)}
                    >
                      <span className="@max-md:hidden">仅忽略本次任务</span>
                      <span className="@md:hidden">忽略本次</span>
                    </Button>}
                  </>
                )}
                <DropdownMenu>
                  <DropdownMenuTrigger render={<Button size="icon-sm" variant="outline" aria-label="更多操作" disabled={busy === job.id} />}>
                    <MoreHorizontal className="size-4" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-52">
                    <DropdownMenuItem onClick={() => onOpenJob(job.id)}>查看详情与截图</DropdownMenuItem>
                    {!activeHuman && targetPageUrl && (
                      <DropdownMenuItem onClick={() => openExternal(targetPageUrl)}>{safeUrl(job.resultUrl) ? "打开结果页" : "打开参考入口"}</DropdownMenuItem>
                    )}
                    {!activeHuman && !masked && <DropdownMenuItem onClick={() => onOpenSite(job.sourceHost)}>编辑站点笔记与状态</DropdownMenuItem>}
                    {activeHuman || isLostHuman ? (
                      <>
                        <DropdownMenuSeparator />
                        {canVerifyManualSubmission(job) && (
                          <DropdownMenuItem onClick={() => void human(job, "verify-only")}>已手动提交，仅核验</DropdownMenuItem>
                        )}
                        <DropdownMenuItem variant="destructive" onClick={() => void human(job, "abandon")}>
                          {cloud ? "放弃本次" : "放弃并标记遇阻"}
                        </DropdownMenuItem>
                      </>
                    ) : hasSubmitIntent ? (
                      <>
                        {(canConfirm || !cloud) && <DropdownMenuSeparator />}
                        {canConfirm && <DropdownMenuItem onClick={() => void act(job, "not-posted", `${job.sourceHost}：已确认未发出，站点已释放。`)}>
                          确认未发出（不重发）
                        </DropdownMenuItem>}
                        {!cloud && <DropdownMenuItem onClick={() => setRequeueJob(job)}>指引并重发</DropdownMenuItem>}
                      </>
                    ) : !cloud && (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem variant="destructive"
                          onClick={() => void act(job, "mark-unpublishable", `${job.sourceHost}：所有项目的自动选站都将跳过本站。`, {})}>
                          所有项目禁用本站
                        </DropdownMenuItem>
                      </>
                    )}
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </div>
          );
        })}
        {items.data && !items.data.records.length && (
          <div className="px-4 py-12 text-center text-sm text-muted-foreground">
            {summary.total > 0
              ? "当前筛选条件下没有匹配的待处理事项"
              : projectId
                ? `项目「${projectName ?? "当前项目"}」没有待处理任务`
                : "全站没有待处理任务"}
          </div>
        )}
      </div>

      {items.data && items.data.total > 0 && <Pager data={items.data} onChange={setPage} />}

      {requeueJob && (
        <RequeueWithGuidanceDialog
          job={requeueJob}
          meta={meta}
          onClose={() => setRequeueJob(null)}
          onOpenJob={onOpenJob}
          onSuccess={(message) => {
            setRequeueJob(null);
            notify(message);
            void items.refresh();
            onChanged();
          }}
        />
      )}
    </section>
  );
}

export type FeedFilterPreset = {
  statuses?: string[];
  linkRels?: string[];
  linkTypes?: string[];
  dateFrom?: string | null;
  dateTo?: string | null;
  label?: string | null;
  seq: number;
};

function FeedModeSwitch({ results, projectName, total, onChange }: {
  results: boolean;
  projectName?: string | null;
  total?: number;
  onChange: (enabled: boolean) => void;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
      <div role="group" aria-label="发布明细范围" className="inline-flex shrink-0 rounded-lg border p-0.5">
        {([false, true] as const).map(enabled => (
          <button
            key={String(enabled)}
            type="button"
            aria-pressed={enabled === results}
            title={enabled ? "仅看外链发布成果及待核实记录，排除黑名单" : "查看外链和文章分发任务"}
            className={`rounded-md px-2.5 py-1 text-[13px] transition-colors ${
              enabled === results ? "bg-sky-50 font-medium text-sky-800" : "text-muted-foreground hover:bg-muted"
            }`}
            onClick={() => { if (enabled !== results) onChange(enabled); }}
          >
            {enabled ? "外链成果" : "全部记录"}
          </button>
        ))}
      </div>
      <span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
        {projectName && <span title={projectName} className="max-w-36 truncate">{projectName}</span>}
        {total != null && <span className="shrink-0 tabular-nums">{total.toLocaleString()} 条</span>}
      </span>
    </div>
  );
}

/**
 * 全站发布动态流（跨项目实时明细）：
 * - 按时间倒序实时列出全站所有项目的每条外链发布记录（运行中置顶，每 5 秒自动刷新）；
 * - 清晰展示时间、所属项目、目标网站与具体外链页面 URL、外链类型、超链接属性与发送结果/原因；
 * - 支持按项目、状态、超链接、外链类型多选筛选、日期区间钻取、关键词搜索与全量筛选导出 CSV，点击整行弹出任务详情与截图。
 */
export function GlobalFeedView({
  version,
  meta,
  fixedProjectId = null,
  fixedProjectName = null,
  initialFilter = null,
  resultsMode,
  resultsPreset = null,
  onResultsModeChange,
  onOpenJob,
  onNotify,
}: {
  version: number;
  meta: Meta | null;
  fixedProjectId?: string | null;
  fixedProjectName?: string | null;
  initialFilter?: FeedFilterPreset | null;
  resultsMode?: boolean;
  resultsPreset?: { statuses: string[]; seq: number } | null;
  onResultsModeChange?: (enabled: boolean) => void;
  onOpenJob: Open;
  onNotify?: (message: string) => void;
}) {
  const [localResultsMode, setLocalResultsMode] = useState(false);
  const showResults = fixedProjectId && (resultsMode ?? localResultsMode);
  const changeMode = (enabled: boolean) => {
    if (resultsMode === undefined) setLocalResultsMode(enabled);
    onResultsModeChange?.(enabled);
  };
  const [page, setPage] = useState(1);
  const [searchText, setSearchText] = useState("");
  const [projectIds, setProjectIds] = useState<string[]>([]);
  const [statuses, setStatuses] = useState<string[]>([]);
  const [linkRels, setLinkRels] = useState<string[]>([]);
  const [linkTypes, setLinkTypes] = useState<string[]>([]);
  const [dateFrom, setDateFrom] = useState("");
  const [dateTo, setDateTo] = useState("");
  const [showCancelled, setShowCancelled] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const search = useDebounced(searchText);
  const tzOffsetMinutes = useMemo(() => (typeof window === "undefined" ? -480 : new Date().getTimezoneOffset()), []);

  const [scope, setScope] = useState(fixedProjectId);
  if (scope !== fixedProjectId) {
    setScope(fixedProjectId);
    setLocalResultsMode(false);
    setPage(1);
  }

  const [appliedFilter, setAppliedFilter] = useState<number>();
  if (appliedFilter !== initialFilter?.seq) {
    setAppliedFilter(initialFilter?.seq);
    if (initialFilter) {
      setLocalResultsMode(false);
      setStatuses(initialFilter.statuses ? [...initialFilter.statuses] : []);
      setLinkRels(initialFilter.linkRels ? [...initialFilter.linkRels] : []);
      setLinkTypes(initialFilter.linkTypes ? [...initialFilter.linkTypes] : []);
      setDateFrom(initialFilter.dateFrom ?? "");
      setDateTo(initialFilter.dateTo ?? "");
      setSearchText("");
      setShowCancelled(false);
      setPage(1);
    }
  }

  const projects = useResource<ProjectWithCounts[]>(fixedProjectId ? null : "projects", 15000, version);
  const effectiveProjectIds = fixedProjectId ? [fixedProjectId] : projectIds;
  const hasDateRange = Boolean(dateFrom || dateTo);
  const filterParams = {
    kind: ["publish", "article"],
    projectId: effectiveProjectIds,
    status: statuses,
    linkRel: linkRels,
    linkType: linkTypes,
    dateFrom: dateFrom || undefined,
    dateTo: dateTo || undefined,
    tzOffsetMinutes: hasDateRange ? tzOffsetMinutes : undefined,
    excludeBlacklist: hasDateRange ? "1" : undefined,
    search: search || undefined,
    excludeCancelled: !showCancelled && !statuses.length ? "1" : undefined,
  };
  const feed = useResource<Page<Job>>(
    showResults ? null : `jobs?${query({ ...filterParams, sort: "recent", page, pageSize: 25 })}`,
    5000,
    version,
  );

  if (fixedProjectId && showResults) {
    return (
      <ResultsView
        key={fixedProjectId}
        projectId={fixedProjectId}
        projectName={fixedProjectName ?? undefined}
        filterPreset={resultsPreset}
        onResultsModeChange={changeMode}
        meta={meta}
        version={version}
        onOpenJob={onOpenJob}
        onNotify={onNotify}
      />
    );
  }

  const activeFilters =
    (search ? 1 : 0) +
    (fixedProjectId ? 0 : projectIds.length) +
    statuses.length +
    linkRels.length +
    linkTypes.length +
    (hasDateRange ? 1 : 0) +
    (showCancelled ? 1 : 0);

  const quickPreset =
    !statuses.length
      ? "all"
      : statuses.length === 1 && statuses[0] === "live"
        ? "live"
        : statuses.length === 2 && statuses.includes("submitted") && statuses.includes("uncertain")
          ? "submitted"
          : statuses.length === 2 && statuses.includes("blocked") && statuses.includes("failed")
            ? "failed"
            : null;

  const exportCsv = async () => {
    setExporting(true);
    setActionError(null);
    try {
      const res = await exportFilteredJobs({ ...filterParams, sort: "recent" });
      if (!res.records.length) {
        onNotify?.("当前筛选条件下没有可导出的发布动态。");
        return;
      }
      const header = ["时间", "项目", "任务类型", "目标网站", "外链结果页", "站点参考入口", "外链类型", "超链接属性", "发送结果", "阻塞码", "结果说明"];
      const lines = [
        header.map(csvCell).join(","),
        ...res.records.map((job) =>
          [
            job.liveAt ?? job.submittedAt ?? job.updatedAt,
            job.projectName ?? "",
            isPlatformDraft(job) ? "平台草稿" : job.kind === "article" ? "文章分发" : "外链发布",
            job.sourceHost,
            job.resultUrl ?? "",
            job.entryUrl,
            job.siteLinkType ?? "",
            job.blockCode === "no_hyperlink" ? "无超链接" : job.linkRel ?? "待确认",
            jobStatusLabels[job.status] ?? job.status,
            job.blockCode ? meta?.blockCodes[job.blockCode] ?? job.blockCode : "",
            job.reason ?? job.stage ?? "",
          ]
            .map(csvCell)
            .join(","),
        ),
      ];
      const blob = new Blob([`\uFEFF${lines.join("\r\n")}`], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `backlinks-feed-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
      onNotify?.(`已导出 ${res.records.length} 条匹配的发布动态为 CSV。`);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "导出 CSV 失败");
    } finally {
      setExporting(false);
    }
  };

  return (
    <section className="min-w-0 rounded-xl border bg-card">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-3 sm:px-4">
        {fixedProjectId ? (
          <FeedModeSwitch results={false} projectName={fixedProjectName} total={feed.data?.total} onChange={changeMode} />
        ) : (
          <span className="min-w-0 text-sm font-medium [overflow-wrap:anywhere]">
            发布明细{feed.data ? `（共 ${feed.data.total.toLocaleString()} 条）` : ""}
          </span>
        )}
        <div className="order-last flex min-w-0 flex-wrap items-center gap-1 text-xs md:order-none md:mr-auto">
          {(
            [
              ["all", fixedProjectId ? "全部状态" : "全部", []],
              ["live", "已上线", ["live"]],
              ["submitted", "待审或待核实", ["submitted", "uncertain"]],
              ["failed", "失败或遇阻", ["blocked", "failed"]],
            ] as const
          ).map(([key, label, nextStatuses]) => (
            <button
              key={key}
              type="button"
              onClick={() => {
                setStatuses([...nextStatuses]);
                setPage(1);
              }}
              aria-pressed={quickPreset === key}
              className={`rounded-md border px-2 py-1 transition ${
                quickPreset === key ? "border-sky-200 bg-sky-50 font-medium text-sky-800" : "border-transparent text-muted-foreground hover:bg-muted hover:text-foreground"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button size="sm" variant="outline" aria-label="刷新" title="刷新" className="max-sm:size-7 max-sm:p-0" onClick={() => void feed.refresh()}>
            <RefreshCw data-icon="inline-start" />
            <span className="hidden sm:inline">刷新</span>
          </Button>
          <Button size="sm" variant="outline" title="导出 CSV" aria-label="导出 CSV" className="max-sm:size-7 max-sm:p-0" disabled={exporting || !feed.data?.total} onClick={() => void exportCsv()}>
            {exporting ? <LoaderCircle data-icon="inline-start" className="animate-spin" /> : <Download data-icon="inline-start" />}
            <span className="hidden sm:inline">导出 CSV</span>
          </Button>
        </div>
      </header>

      {/* 贴着动态表格的多维筛选条 */}
      <div className="flex flex-wrap items-center gap-2 border-b bg-muted/20 px-4 py-2.5">
        <div className="relative w-full sm:w-56">
          <Search className="pointer-events-none absolute top-2.5 left-2.5 size-3.5 text-muted-foreground" />
          <Input
            className="h-8 pl-8 text-xs"
            placeholder="搜域名、网址、项目或原因"
            value={searchText}
            onChange={(e) => {
              setSearchText(e.target.value);
              setPage(1);
            }}
          />
        </div>
        {!fixedProjectId && (projects.data?.length ?? 0) > 0 && (
          <MultiFilter
            label="项目"
            values={projectIds}
            onChange={(v) => { setProjectIds(v); setPage(1); }}
            options={projects.data!.map((p) => ({ value: p.id, label: p.name }))}
          />
        )}
        <MultiFilter
          label="状态"
          values={statuses}
          onChange={(v) => { setStatuses(v); setPage(1); }}
          options={Object.entries(jobStatusLabels)
            .filter(([v]) => v !== "explored")
            .map(([value, label]) => ({ value, label }))}
        />
        <MultiFilter
          label="超链接"
          values={linkRels}
          onChange={(v) => { setLinkRels(v); setPage(1); }}
          options={[
            { value: "dofollow", label: "dofollow" },
            { value: "nofollow", label: "nofollow" },
            { value: "ugc", label: "ugc" },
            { value: "sponsored", label: "sponsored" },
            { value: "__none", label: "待确认" },
          ]}
        />
        <MultiFilter
          label="外链类型"
          values={linkTypes}
          onChange={(v) => { setLinkTypes(v); setPage(1); }}
          options={[...(meta?.linkTypes ?? []).map((v) => ({ value: v, label: v })), { value: "__none", label: "未分类" }]}
        />
        {hasDateRange && (
          <span className="inline-flex h-8 items-center gap-1.5 rounded-md border bg-background px-2.5 text-xs text-foreground tabular-nums">
            <span>
              日期：
              {dateFrom && dateTo
                ? dateFrom === dateTo
                  ? dateFrom
                  : `${dateFrom.slice(5)} ~ ${dateTo.slice(5)}`
                : dateFrom
                  ? `${dateFrom} 起`
                  : `截至 ${dateTo}`}
            </span>
            <button
              type="button"
              aria-label="清除日期筛选"
              className="rounded-sm p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
              onClick={() => {
                setDateFrom("");
                setDateTo("");
                setPage(1);
              }}
            >
              <X className="size-3" />
            </button>
          </span>
        )}
        {!statuses.length && (
          <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
            <input
              type="checkbox"
              checked={showCancelled}
              onChange={(e) => {
                setShowCancelled(e.target.checked);
                setPage(1);
              }}
            />
            显示已取消
          </label>
        )}
        {activeFilters > 0 && (
          <Button
            size="sm"
            variant="ghost"
            className="h-7 px-2 text-xs"
            onClick={() => {
              setSearchText("");
              setProjectIds([]);
              setStatuses([]);
              setLinkRels([]);
              setLinkTypes([]);
              setDateFrom("");
              setDateTo("");
              setShowCancelled(false);
              setPage(1);
            }}
          >
            <X className="mr-1 size-3" />
            清除筛选
          </Button>
        )}
      </div>

      <ErrorNotice message={actionError ?? feed.error} />

      <PublicationList view="feed" jobs={feed.data?.records} meta={meta} showProject={!fixedProjectId} onOpenJob={onOpenJob} empty="当前筛选下没有发布记录" />
      {feed.data && feed.data.total > 0 && <Pager data={feed.data} onChange={setPage} />}
    </section>
  );
}
