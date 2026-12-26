"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Camera, Check, ChevronDown, Copy, Download, LoaderCircle, Radar, RefreshCw, Search, X } from "lucide-react";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import {
  api,
  isLocalWorkbench,
  isMaskedJob,
  jobStatusLabels,
  query,
  send,
  shortDate,
  type Job,
  type JobTrackMode,
  type Meta,
  type MonitoredBacklinksPage,
  type Page,
  type PendingTrackSummary,
  type ProjectWithCounts,
  type SubmittedVerifySweepStatus,
} from "./api";
import { DataForSeoDialog, type DataForSeoStatus } from "./dataforseo-dialog";
import { ProjectMonitorDialog } from "./project-monitor-dialog";
import { ErrorNotice, ExternalLink, MultiFilter, Pager, useDebounced, useResource } from "./common";
import { collectPageUrls, exportFilteredJobs } from "./job-actions";
import { publicationCheck } from "./publication-check";
import { csvCell, Empty } from "./project-views";

const PROMOTED_MIN_MS = 300_000;

function formatPromoteDuration(submittedAt: string | null | undefined, liveAt: string | null | undefined) {
  if (!submittedAt || !liveAt) return null;
  const diffMs = Date.parse(liveAt) - Date.parse(submittedAt);
  if (!Number.isFinite(diffMs) || diffMs < 0) return null;
  if (diffMs < PROMOTED_MIN_MS) return "即时上线";
  const hours = diffMs / 3_600_000;
  if (hours < 24) {
    const rounded = hours < 1 ? Math.max(1, Math.round(diffMs / 60_000)) + " 分钟" : `${Math.round(hours * 10) / 10} 小时`;
    return `间隔 ${rounded}`;
  }
  const days = Math.round((hours / 24) * 10) / 10;
  return `间隔 ${days} 天`;
}

function normalizeInitialMode(input: JobTrackMode | undefined): JobTrackMode | undefined {
  if (!input) return undefined;
  if (input === "rechecking" || input === "stale") return "submitted";
  return input;
}

/**
 * 待审与上线追踪视图：
 * - 统一追踪「已提交待审」「待核实」「全部上线」「延迟上线」4 个真实口径池；
 * - 兼容项目外链每周监控状态展示、一键触发对账同步、批量补检待审与单条立即核验。
 */
export function PendingTrackerView({
  projectId,
  projectName,
  projects,
  meta,
  version,
  initialMode,
  initialModeSeq,
  onOpenJob,
  onChanged,
  onNotify,
}: {
  projectId: string | null;
  projectName?: string | null;
  projects: ProjectWithCounts[];
  meta: Meta | null;
  version: number;
  initialMode?: JobTrackMode;
  initialModeSeq?: number;
  onOpenJob: (id: string) => void;
  onChanged: () => void;
  onNotify?: (message: string) => void;
}) {
  const [mode, setMode] = useState<JobTrackMode | undefined>(normalizeInitialMode(initialMode));
  const [page, setPage] = useState(1);
  const [searchText, setSearchText] = useState("");
  const [filterProjectIds, setFilterProjectIds] = useState<string[]>([]);
  const [linkRels, setLinkRels] = useState<string[]>([]);
  const [linkTypes, setLinkTypes] = useState<string[]>([]);
  const [verifyingId, setVerifyingId] = useState<string | null>(null);
  const [exporting, setExporting] = useState<"csv" | "copy" | null>(null);
  const [copied, setCopied] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [sweepStatus, setSweepStatus] = useState<SubmittedVerifySweepStatus | null>(null);
  const [sweepStarting, setSweepStarting] = useState(false);
  const [monitorSyncBusy, setMonitorSyncBusy] = useState(false);
  const [monitorDialogOpen, setMonitorDialogOpen] = useState(false);
  const [dfsDialogOpen, setDfsDialogOpen] = useState(false);
  const [discoveredView, setDiscoveredView] = useState(false);
  const [discoveredMatched, setDiscoveredMatched] = useState<"all" | "matched" | "organic">("all");
  const [discoveredPage, setDiscoveredPage] = useState(1);
  const wasSweepRunning = useRef(false);
  const wasMonitorRunning = useRef(false);
  const search = useDebounced(searchText);
  const localAdmin = isLocalWorkbench();

  const [scope, setScope] = useState({ projectId, initialMode, initialModeSeq });
  const newPreset = scope.initialMode !== initialMode || scope.initialModeSeq !== initialModeSeq;
  if (scope.projectId !== projectId || newPreset) {
    setScope({ projectId, initialMode, initialModeSeq });
    setMode(newPreset ? normalizeInitialMode(initialMode) : undefined);
    setPage(1);
    setDiscoveredPage(1);
    if (newPreset) setDiscoveredView(false);
    if (scope.projectId !== projectId) setFilterProjectIds([]);
  }

  const summaryRes = useResource<PendingTrackSummary>(
    `stats/pending-summary?${query({ projectId: projectId ?? undefined })}`,
    10_000,
    version,
  );
  const dfsRes = useResource<DataForSeoStatus>(
    localAdmin ? "dataforseo" : null,
    30_000,
    version,
  );
  const monitor = dfsRes.data?.monitor;
  const monitorEnabled = Boolean(dfsRes.data?.config.enabled && monitor?.config.autoEnabled);
  const monitoredProjectIds = new Set(
    monitorEnabled ? (monitor?.projects.filter((p) => p.selected).map((p) => p.id) ?? []) : [],
  );
  const monitorRunning = Boolean(monitor?.running);

  const summary = summaryRes.data;
  const submittedTotal = summary?.submittedTotal ?? ((summary?.recheckingTotal ?? 0) + (summary?.staleTotal ?? 0));
  const uncertainTotal = summary?.uncertainTotal ?? 0;
  const pendingMode: JobTrackMode = summary && submittedTotal === 0 && uncertainTotal > 0 ? "uncertain" : "submitted";
  // 仅在首次进入当前项目时根据汇总选择分组。显式入口、手动切换和后续轮询都不触发自动跳转。
  if (!mode && !newPreset && scope.projectId === projectId && (summary || summaryRes.error)) {
    setMode(pendingMode);
  }
  const isLiveMode = mode === "promoted" || mode === "live";
  const selectMode = (next: JobTrackMode) => {
    setMode(next);
    setPage(1);
  };
  const effectiveProjectIds = projectId ? [projectId] : filterProjectIds;
  const sortMode = mode === "promoted" || mode === "live" ? "live_recent" : "recent";
  const filterParams = {
    trackMode: mode,
    projectId: effectiveProjectIds,
    linkRel: linkRels,
    linkType: linkTypes,
    search: search || undefined,
  };
  const listRes = useResource<Page<Job>>(
    !discoveredView && mode ? `jobs?${query({ ...filterParams, sort: sortMode, page, pageSize: 25 })}` : null,
    8_000,
    version,
  );
  const discoveredRes = useResource<MonitoredBacklinksPage>(
    localAdmin && discoveredView
      ? `dataforseo/monitor/backlinks?${query({
          projectId: effectiveProjectIds,
          search: search || undefined,
          linkRel: linkRels,
          matched: discoveredMatched,
          page: discoveredPage,
          pageSize: 25,
        })}`
      : null,
    15_000,
    version,
  );

  const finishMonitorSync = useEffectEvent(() => {
    void Promise.all([summaryRes.refresh(), listRes.refresh(), discoveredRes.refresh()]);
    onChanged();
    const s = monitor?.lastRunSummary;
    if (s) {
      onNotify?.(
        `项目外链对账完成：检查 ${s.checkedProjects} 个项目，发现 ${s.newLinksFound} 条最新外链，自动转正上线 ${s.promotedLive} 条。`,
      );
    }
  });

  useEffect(() => {
    if (!monitorRunning) return;
    wasMonitorRunning.current = true;
    const timer = window.setInterval(() => { void dfsRes.refresh(); }, 2000);
    return () => window.clearInterval(timer);
  }, [monitorRunning, dfsRes]);

  useEffect(() => {
    if (monitorRunning || !wasMonitorRunning.current) return;
    wasMonitorRunning.current = false;
    finishMonitorSync();
  }, [monitorRunning]);

  // 补检过程中可能已切换项目或筛选，完成后刷新当前列表。
  const finishSweep = useEffectEvent((st: SubmittedVerifySweepStatus) => {
    void Promise.all([summaryRes.refresh(), listRes.refresh()]);
    onChanged();
    onNotify?.(
      `待审补检完成：已处理 ${st.processed} 条，新上线 ${st.promotedLive} 条${st.stillPending ? `，仍待审 ${st.stillPending} 条` : ""}${st.errors ? `，核验失败 ${st.errors} 条` : ""}。`,
    );
  });

  // 初始化读取与轮询批量补检进度（仅在运行时每 2 秒轮询，结束时自动刷新汇总与列表）
  useEffect(() => {
    let active = true;
    let timer: number | null = null;
    const poll = async () => {
      try {
        const st = await api<SubmittedVerifySweepStatus>("jobs/verify-submitted");
        if (!active) return;
        setSweepStatus(st);
        if (st.running) {
          wasSweepRunning.current = true;
          timer = window.setTimeout(poll, 2000);
        } else if (wasSweepRunning.current) {
          wasSweepRunning.current = false;
          finishSweep(st);
        }
      } catch {
        // 运行过程中遇到网络抖动时继续查询，避免按钮永久停在“正在批量补检”。
        if (active && wasSweepRunning.current) timer = window.setTimeout(poll, 5000);
      }
    };
    void poll();
    return () => {
      active = false;
      if (timer) window.clearTimeout(timer);
    };
  }, [sweepStarting, version]);

  const startBatchSweep = async (filtered: boolean) => {
    if (filtered && mode !== "submitted") return;
    const scopeName = projectId ? `项目「${projectName || projectId}」`
      : filtered && filterProjectIds.length ? `选中的 ${filterProjectIds.length} 个项目` : "全部项目";
    const scopeLabel = filtered
      ? `${scopeName}「待审」下符合当前筛选的任务（跨页）`
      : `${scopeName}中的待审任务，不受分组或列表筛选限制`;
    if (!window.confirm(`补检${scopeLabel}？每次最多 500 条，仅核验状态为已提交的外链任务，不含文章、待核实任务和黑名单站点。`)) return;
    setSweepStarting(true);
    setActionError(null);
    try {
      const res = await send<{ started: boolean; total: number; status: SubmittedVerifySweepStatus }>("jobs/verify-submitted", {
        directoryOnly: false,
        limit: 500,
        concurrency: 8,
        projectId: projectId ?? undefined,
        ...(filtered ? { projectIds: effectiveProjectIds, search: search || undefined, linkTypes, linkRels, trackMode: "submitted" } : {}),
      });
      setSweepStatus(res.status);
      if (res.started) {
        wasSweepRunning.current = true;
        onNotify?.(`已启动批量补检：共 ${res.total} 条待审记录正在核验中…`);
      } else if (res.total === 0) {
        onNotify?.("当前范围内暂无待核验的待审记录。");
      } else {
        onNotify?.("后台已有批量补检任务正在执行中。");
      }
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "启动批量补检失败");
    } finally {
      setSweepStarting(false);
    }
  };

  const triggerMonitorSync = async () => {
    setMonitorSyncBusy(true);
    setActionError(null);
    try {
      const targetIds = projectId ? [projectId] : undefined;
      const res = await send<{ started: boolean }>("dataforseo/monitor/run", targetIds ? { projectIds: targetIds } : {});
      if (res.started) {
        wasMonitorRunning.current = true;
        onNotify?.("已启动 DataForSEO 项目外链增量同步，正在对比待审外链…");
      } else {
        onNotify?.("后台已有项目外链同步正在执行中。");
      }
      await dfsRes.refresh();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "启动项目外链同步失败");
    } finally {
      setMonitorSyncBusy(false);
    }
  };

  const verifySingle = async (job: Job) => {
    setVerifyingId(job.id);
    setActionError(null);
    try {
      const updated = await send<Job>(`jobs/${job.id}/verify`);
      onNotify?.(
        updated.status === "live"
          ? `${job.sourceHost}：核验发现外链已上线！`
          : updated.blockCode === "no_hyperlink"
            ? `${job.sourceHost}：页面已发布但未检测到有效超链接。`
            : `${job.sourceHost}：仍处于待审/待核实状态${updated.nextCheckAt ? `（下次复查 ${shortDate(updated.nextCheckAt)}）` : ""}。`,
      );
      await Promise.all([summaryRes.refresh(), listRes.refresh()]);
      onChanged();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "立即核验失败");
    } finally {
      setVerifyingId(null);
    }
  };

  const copyLiveUrls = async () => {
    setExporting("copy");
    setActionError(null);
    try {
      const res = await exportFilteredJobs({ ...filterParams, sort: sortMode });
      const urls = collectPageUrls(res.records, "live");
      if (!urls.length) {
        onNotify?.("当前筛选条件下没有明确的已上线结果页地址。");
        return;
      }
      await navigator.clipboard.writeText(urls.join("\n"));
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
      onNotify?.(`已复制 ${urls.length} 个已上线结果页到剪贴板。`);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "复制 URL 失败");
    } finally {
      setExporting(null);
    }
  };

  const exportCsv = async () => {
    setExporting("csv");
    setActionError(null);
    try {
      const res = await exportFilteredJobs({ ...filterParams, sort: sortMode });
      if (!res.records.length) {
        onNotify?.("当前筛选条件下没有可导出的追踪记录。");
        return;
      }
      const header = ["项目", "目标网站", "外链类型", "外链结果页", "参考入口", "超链接属性", "状态", "提交时间", "上线时间", "下次复查", "提交至上线间隔", "说明"];
      const lines = [
        header.map(csvCell).join(","),
        ...res.records.map((job) =>
          [
            job.projectName ?? "",
            job.sourceHost,
            job.siteLinkType ?? "",
            job.resultUrl ?? "",
            job.entryUrl,
            job.blockCode === "no_hyperlink" ? "无超链接" : job.linkRel ?? "待确认",
            jobStatusLabels[job.status] ?? job.status,
            job.submittedAt ?? "",
            job.liveAt ?? "",
            job.nextCheckAt ?? "",
            formatPromoteDuration(job.submittedAt, job.liveAt) ?? "",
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
      a.download = `pending-track-${mode}-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
      URL.revokeObjectURL(url);
      onNotify?.(`已导出 ${res.records.length} 条追踪记录为 CSV。`);
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "导出 CSV 失败");
    } finally {
      setExporting(null);
    }
  };

  const hasFilters = Boolean(searchText || (!projectId && filterProjectIds.length) || linkRels.length || linkTypes.length);
  const ready = Boolean(mode && listRes.data?.total && searchText === search);
  const sweeping = sweepStarting || Boolean(sweepStatus?.running);
  const groups: Array<{ key: JobTrackMode; label: string; total?: number; hint: string }> = isLiveMode
    ? [
        { key: "live", label: "全部上线", total: summary?.liveTotal, hint: "含即时与延迟上线，按上线时间倒序" },
        { key: "promoted", label: "延迟上线", total: summary?.promotedTotal, hint: "提交至上线相隔至少 5 分钟" },
      ]
    : [
        { key: "submitted", label: "待审", total: summary ? submittedTotal : undefined, hint: "已确认提交，等待审核或外链监控自动对账" },
        { key: "uncertain", label: "待核实", total: summary ? uncertainTotal : undefined, hint: "提交遇阻或缺少回执，可核验或去待处理清理" },
      ];
  const group = groups.find(item => item.key === mode);
  const scopeTitle = projectName || (projectId ? "当前项目" : "全部项目");
  const canSyncMonitor = Boolean(
    localAdmin &&
    dfsRes.data?.config.enabled &&
    !monitorRunning &&
    !monitorSyncBusy &&
    (projectId ? monitoredProjectIds.has(projectId) : monitoredProjectIds.size > 0),
  );
  const activeMonitorSummary = projectId
    ? monitor?.projects.find((p) => p.id === projectId)
    : null;

  return (
    <section className="min-w-0 overflow-hidden rounded-xl border bg-card">
      <header className="flex flex-wrap items-center justify-between gap-1.5 border-b px-3 py-2">
        <div className="flex items-center gap-1" role="group" aria-label="追踪范围">
          <button
            type="button"
            aria-pressed={!discoveredView && !isLiveMode}
            onClick={() => {
              setDiscoveredView(false);
              if (isLiveMode) selectMode(pendingMode);
            }}
            className="rounded-md px-2 py-1.5 text-[13px] font-medium text-muted-foreground hover:bg-muted aria-pressed:bg-sky-50 aria-pressed:text-sky-800"
          >
            待审与待核实
          </button>
          <button
            type="button"
            aria-pressed={!discoveredView && isLiveMode}
            onClick={() => {
              setDiscoveredView(false);
              if (!isLiveMode) selectMode("live");
            }}
            className="rounded-md px-2 py-1.5 text-[13px] font-medium text-muted-foreground hover:bg-muted aria-pressed:bg-sky-50 aria-pressed:text-sky-800"
          >
            上线结果
          </button>
          {localAdmin && (
            <button
              type="button"
              aria-pressed={discoveredView}
              onClick={() => {
                setDiscoveredView(true);
                setDiscoveredPage(1);
              }}
              className="rounded-md px-2 py-1.5 text-[13px] font-medium text-muted-foreground hover:bg-muted aria-pressed:bg-sky-50 aria-pressed:text-sky-800"
            >
              监控发现
            </button>
          )}
        </div>
        <div className="ml-auto flex items-center gap-0.5 sm:gap-1">
          <Button size="icon-sm" variant="ghost" aria-label="刷新" title="刷新" onClick={() => void Promise.all([summaryRes.refresh(), listRes.refresh(), discoveredRes.refresh()])}>
            <RefreshCw className="size-3.5" />
          </Button>
          {!discoveredView && isLiveMode && (
            <Button
              size="sm" variant="ghost" className="px-1.5 text-xs"
              title="复制当前筛选下的全部已上线结果页" aria-label="复制已上线结果页"
              disabled={exporting !== null || !ready} onClick={() => void copyLiveUrls()}
            >
              {copied ? <Check className="text-emerald-600" /> : <Copy />}
              <span className="hidden sm:inline">{copied ? "已复制" : "复制结果页"}</span>
            </Button>
          )}
          {!discoveredView && (
            <Button
              size="sm" variant="ghost" className="px-1.5 text-xs"
              title="导出当前筛选下的全部记录" aria-label="导出 CSV"
              disabled={exporting !== null || !ready} onClick={() => void exportCsv()}
            >
              {exporting === "csv" ? <LoaderCircle className="animate-spin" /> : <Download />}
              <span className="hidden sm:inline">导出 CSV</span>
            </Button>
          )}
          {localAdmin && (
            <Button
              size="sm"
              variant="outline"
              className="px-2 text-xs"
              title="配置项目外链定时监控与自动对账，或立即同步最新外链"
              onClick={() => setMonitorDialogOpen(true)}
            >
              {monitorRunning ? <LoaderCircle className="size-3.5 animate-spin" /> : <Radar className="size-3.5" />}
              <span>{monitorRunning ? "同步外链中" : "外链监控"}</span>
              {!monitorRunning && monitorEnabled && (
                <span className="text-[11px] text-sky-700 tabular-nums">
                  {projectId
                    ? activeMonitorSummary?.selected ? "已开" : "未选"
                    : monitoredProjectIds.size > 0 ? `${monitoredProjectIds.size}项` : ""}
                </span>
              )}
            </Button>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger render={<Button size="sm" variant="outline" className="px-2 text-xs" disabled={sweeping} />}>
              {sweeping && <LoaderCircle className="animate-spin" />}
              {sweeping ? "补检中" : "补检待审"}
              <ChevronDown className="size-3" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-52">
              {mode === "submitted" && (
                <DropdownMenuItem disabled={!ready} onClick={() => void startBatchSweep(true)}>
                  补检当前筛选（跨页）
                </DropdownMenuItem>
              )}
              <DropdownMenuItem onClick={() => void startBatchSweep(false)}>
                {projectId ? "补检本项目待审" : "补检全部项目待审"}
              </DropdownMenuItem>
              {localAdmin && dfsRes.data?.config.enabled && (
                <DropdownMenuItem disabled={!canSyncMonitor} onClick={() => void triggerMonitorSync()}>
                  {monitorRunning ? "外链对账同步中…" : projectId ? "同步本项目 DataForSEO 外链" : "同步已选项目 DataForSEO 外链"}
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </header>
      {sweepStatus?.running && (
        <p role="status" className="border-b px-3 py-2 text-xs text-muted-foreground tabular-nums">
          补检中 {sweepStatus.processed}/{sweepStatus.total} · 新上线 {sweepStatus.promotedLive} 条
        </p>
      )}
      {monitorRunning && monitor?.progress && (
        <p role="status" className="border-b bg-sky-50/60 px-3 py-2 text-xs text-sky-900 tabular-nums">
          正在通过 DataForSEO 同步外链 {monitor.progress.processedProjects}/{monitor.progress.totalProjects}
          {monitor.progress.currentProjectName ? ` · ${monitor.progress.currentProjectName}` : ""}
          {monitor.progress.promotedLive > 0 ? ` · 新转正 ${monitor.progress.promotedLive} 条` : ""}
        </p>
      )}
      {discoveredView ? (
        <>
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b px-3 py-2">
            <div className="flex flex-wrap items-center gap-1 text-xs" role="group" aria-label="监控外链分类">
              {([
                { key: "all" as const, label: "全部发现" },
                { key: "matched" as const, label: "已对账待审" },
                { key: "organic" as const, label: "自然/外部" },
              ]).map((item) => (
                <button
                  key={item.key}
                  type="button"
                  aria-pressed={discoveredMatched === item.key}
                  className="inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-muted-foreground hover:bg-muted aria-pressed:bg-sky-50 aria-pressed:font-medium aria-pressed:text-sky-800"
                  onClick={() => {
                    setDiscoveredMatched(item.key);
                    setDiscoveredPage(1);
                  }}
                >
                  {item.label}
                </button>
              ))}
              {discoveredRes.data && (
                <span className="ml-1 text-muted-foreground tabular-nums">
                  共 {discoveredRes.data.stats.total.toLocaleString()} 条 · dofollow {discoveredRes.data.stats.dofollowTotal.toLocaleString()} · 高权(≥20) {discoveredRes.data.stats.highRankTotal.toLocaleString()}
                </span>
              )}
            </div>
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <div className="relative w-full sm:w-48">
                <Search className="pointer-events-none absolute top-2 left-2.5 size-3.5 text-muted-foreground" />
                <Input
                  className="h-7 pl-8 text-xs"
                  placeholder="搜来源域名、链接或锚文本"
                  value={searchText}
                  onChange={(e) => {
                    setSearchText(e.target.value);
                    setDiscoveredPage(1);
                  }}
                />
              </div>
              {!projectId && projects.length > 0 && (
                <MultiFilter
                  label="项目"
                  values={filterProjectIds}
                  onChange={(v) => {
                    setFilterProjectIds(v);
                    setDiscoveredPage(1);
                  }}
                  options={projects.map((p) => ({ value: p.id, label: p.name }))}
                />
              )}
              <MultiFilter
                label="超链接"
                values={linkRels}
                onChange={(v) => {
                  setLinkRels(v);
                  setDiscoveredPage(1);
                }}
                options={[
                  { value: "dofollow", label: "dofollow" },
                  { value: "nofollow", label: "nofollow" },
                  { value: "ugc", label: "ugc" },
                  { value: "sponsored", label: "sponsored" },
                  { value: "__none", label: "未知" },
                ]}
              />
            </div>
          </div>
          <ErrorNotice message={actionError ?? discoveredRes.error} />
          <Table className="table-fixed max-sm:block">
            <TableHeader className="max-sm:sr-only">
              <TableRow>
                <TableHead className="w-[26%]">{projectId ? "来源域名与权重" : "来源与项目"}</TableHead>
                <TableHead>外链页面与锚文本</TableHead>
                <TableHead className="w-[18%]">属性与来源</TableHead>
                <TableHead className="w-28 text-right">首次发现</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody className="max-sm:block">
              {discoveredRes.data?.records.map((item) => (
                <TableRow
                  key={item.id}
                  className={cn(
                    item.matchedJobId && "cursor-pointer",
                    "max-sm:grid max-sm:grid-cols-[minmax(0,1fr)_auto] max-sm:items-center max-sm:gap-y-1.5 max-sm:px-3 max-sm:py-3 max-sm:[&>td]:p-0",
                  )}
                  onClick={() => {
                    if (item.matchedJobId) onOpenJob(item.matchedJobId);
                  }}
                >
                  <TableCell className="min-w-0">
                    <div className="flex items-center gap-1.5 text-[13px] font-medium">
                      <span className="truncate" title={item.sourceHost}>{item.sourceHost}</span>
                      {item.domainRank != null && (
                        <span className={cn("shrink-0 rounded bg-muted px-1 py-0.5 text-[10px] tabular-nums", item.domainRank >= 30 && "bg-emerald-50 text-emerald-700")}>
                          Rank {item.domainRank}
                        </span>
                      )}
                      {item.backlinkSpamScore != null && item.backlinkSpamScore >= 60 && (
                        <span className="shrink-0 rounded bg-destructive/10 px-1 py-0.5 text-[10px] text-destructive tabular-nums">
                          垃圾 {item.backlinkSpamScore}
                        </span>
                      )}
                    </div>
                    {!projectId && (
                      <p className="mt-0.5 truncate text-xs text-muted-foreground">{item.projectName ?? item.projectId}</p>
                    )}
                  </TableCell>
                  <TableCell className="min-w-0 text-xs max-sm:col-span-2">
                    <div className="truncate text-sky-800">
                      <ExternalLink url={item.urlFrom} singleLine>
                        <span>{item.title || item.urlFrom}</span>
                      </ExternalLink>
                    </div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-muted-foreground">
                      {item.anchor && <span className="truncate">锚文本：{item.anchor}</span>}
                      {item.urlTo && <span className="truncate">→ {item.urlTo}</span>}
                    </div>
                  </TableCell>
                  <TableCell className="min-w-0 text-xs max-sm:col-span-2">
                    <div className="flex flex-col items-start gap-0.5">
                      <span className={item.linkRel === "dofollow" ? "font-medium text-emerald-700" : "text-muted-foreground"}>
                        {item.linkRel ?? "未知"}
                      </span>
                      {item.matchedJobId ? (
                        <span className="text-sky-700">已对账待审任务</span>
                      ) : (
                        <span className="text-muted-foreground">自然 / 外部外链</span>
                      )}
                    </div>
                  </TableCell>
                  <TableCell className="text-right text-xs text-muted-foreground tabular-nums max-sm:col-start-2 max-sm:row-start-1">
                    <div>{item.firstSeen ? shortDate(item.firstSeen) : shortDate(item.capturedAt)}</div>
                    {item.matchedJobId && (
                      <button
                        type="button"
                        className="mt-0.5 text-sky-700 hover:underline"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenJob(item.matchedJobId!);
                        }}
                      >
                        查看任务
                      </button>
                    )}
                  </TableCell>
                </TableRow>
              ))}
              {!discoveredRes.data && !discoveredRes.error && <Empty text="正在加载监控发现的外链明细…" colSpan={4} />}
              {discoveredRes.data && !discoveredRes.data.records.length && (
                <Empty text="暂未落库监控外链记录，点击右上角「外链监控 → 立即同步外链」后将自动完整保存全部外链明细" colSpan={4} />
              )}
            </TableBody>
          </Table>
          {discoveredRes.data && discoveredRes.data.total > 0 && (
            <Pager data={discoveredRes.data} onChange={setDiscoveredPage} />
          )}
        </>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b px-3 py-2">
        <div className="flex flex-wrap items-center gap-1 text-xs" role="group" aria-label={`${scopeTitle}分组统计，已排除黑名单`}>
          {groups.map(item => (
            <button
              key={item.key}
              type="button"
              aria-pressed={mode === item.key}
              title={`${scopeTitle} · ${item.hint}，已排除黑名单`}
              className="inline-flex items-center gap-1.5 rounded-md px-2 py-1.5 text-muted-foreground hover:bg-muted aria-pressed:bg-sky-50 aria-pressed:font-medium aria-pressed:text-sky-800"
              onClick={() => selectMode(item.key)}
            >
              {item.label}
              <span className="tabular-nums">{item.total?.toLocaleString() ?? "—"}</span>
            </button>
          ))}
          {!hasFilters && mode === "submitted" && monitorEnabled && (projectId ? activeMonitorSummary?.selected : monitoredProjectIds.size > 0) && (
            <span className="ml-1 text-muted-foreground tabular-nums">
              每 {monitor?.config.intervalDays ?? 7} 天外链对账
              {projectId && activeMonitorSummary?.lastCheckedAt
                ? ` · 上次 ${shortDate(activeMonitorSummary.lastCheckedAt)}`
                : !projectId && monitor?.lastRunAt
                  ? ` · 上次 ${shortDate(monitor.lastRunAt)}`
                  : ""}
            </span>
          )}
          {!hasFilters && mode === "promoted" && (
            <span className="ml-1 text-muted-foreground">间隔 ≥ 5 分钟{summary ? ` · 近 7 天新增 ${summary.promotedLast7Days}` : ""}</span>
          )}
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <div className="relative w-full sm:w-48">
            <Search className="pointer-events-none absolute top-2 left-2.5 size-3.5 text-muted-foreground" />
            <Input
              className="h-7 pl-8 text-xs"
              placeholder="搜域名、结果页或说明"
              value={searchText}
              onChange={(e) => {
                setSearchText(e.target.value);
                setPage(1);
              }}
            />
          </div>
          {!projectId && projects.length > 0 && (
            <MultiFilter
              label="项目"
              values={filterProjectIds}
              onChange={(v) => {
                setFilterProjectIds(v);
                setPage(1);
              }}
              options={projects.map((p) => ({ value: p.id, label: p.name }))}
            />
          )}
          <MultiFilter
            label="超链接"
            values={linkRels}
            onChange={(v) => {
              setLinkRels(v);
              setPage(1);
            }}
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
            onChange={(v) => {
              setLinkTypes(v);
              setPage(1);
            }}
            options={[...(meta?.linkTypes ?? []).map((v) => ({ value: v, label: v })), { value: "__none", label: "未分类" }]}
          />
          {hasFilters && listRes.data && searchText === search && (
            <span className="text-xs text-muted-foreground">匹配 {listRes.data.total.toLocaleString()} 条</span>
          )}
          {hasFilters && (
            <Button
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-xs"
              onClick={() => {
                setSearchText("");
                setFilterProjectIds([]);
                setLinkRels([]);
                setLinkTypes([]);
                setPage(1);
              }}
            >
              <X className="mr-1 size-3" />
              清除筛选
            </Button>
          )}
        </div>
      </div>
      <ErrorNotice message={actionError ?? summaryRes.error ?? listRes.error} />

      <Table className="table-fixed max-sm:block">
        <TableHeader className="max-sm:sr-only">
          <TableRow>
            <TableHead className="w-[30%]">{projectId ? "站点" : "站点与项目"}</TableHead>
            <TableHead>{isLiveMode ? "上线时间与间隔" : "核验与追踪"}</TableHead>
            <TableHead className="w-[23%]">链接与属性</TableHead>
            <TableHead className="w-24 text-right">操作</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody className="max-sm:block">
          {listRes.data?.records.map((job) => {
            const duration = formatPromoteDuration(job.submittedAt, job.liveAt);
            const canVerifyNow = job.status === "submitted" || job.status === "uncertain";
            const siteInfo = [
              !projectId && (job.projectName ?? "未指定项目"),
              job.kind === "article" && "文章分发",
              job.siteLinkType,
            ].filter(Boolean).join(" · ");
            const status = job.status === "uncertain" ? "待核实" : "待审";
            const note = job.reason || job.stage;
            const check = isMaskedJob(job) ? null : publicationCheck(job);
            return (
              <TableRow
                key={job.id}
                className="cursor-pointer max-sm:grid max-sm:grid-cols-[minmax(0,1fr)_auto] max-sm:items-center max-sm:gap-y-1.5 max-sm:px-3 max-sm:py-3 max-sm:[&>td]:p-0"
                onClick={() => onOpenJob(job.id)}
              >
                <TableCell className="min-w-0">
                  <button
                    type="button"
                    onClick={(event) => { event.stopPropagation(); onOpenJob(job.id); }}
                    className="flex max-w-full items-center gap-1.5 text-left text-[13px] font-medium hover:underline"
                    title={job.sourceHost}
                  >
                    <span className="truncate">{job.sourceHost}</span>
                    {job.resultScreenshot && (
                      <span title="已有成果截图，点击查看" className="shrink-0 text-emerald-600">
                        <Camera className="size-3.5" />
                      </span>
                    )}
                  </button>
                  {siteInfo && <p className="mt-0.5 truncate text-xs text-muted-foreground" title={siteInfo}>{siteInfo}</p>}
                </TableCell>
                <TableCell className="min-w-0 text-xs tabular-nums max-sm:col-span-2">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                    {isLiveMode ? (
                      <>
                        <span className="font-medium text-emerald-700">
                          <span className="sm:hidden">上线 </span>{shortDate(job.liveAt)}
                        </span>
                        {duration && <span className="text-muted-foreground">{duration}</span>}
                      </>
                    ) : (
                      <>
                        {job.nextCheckAt ? (
                          <span className="font-medium text-sky-800">
                            <span className="sm:hidden">下次复查 </span>{shortDate(job.nextCheckAt)}
                          </span>
                        ) : job.projectId && monitoredProjectIds.has(job.projectId) ? (
                          <span className="font-medium text-sky-700" title="已纳入 DataForSEO 每周项目外链自动对账">
                            每周外链对账
                          </span>
                        ) : job.status === "uncertain" ? (
                          <span className="font-medium text-amber-700">待核实确认</span>
                        ) : (
                          <span className="font-medium text-muted-foreground">待手动补检</span>
                        )}
                        <span className={cn(job.status === "uncertain" ? "text-amber-700" : "text-muted-foreground")}>{status}</span>
                      </>
                    )}
                  </div>
                  <div className="mt-0.5 flex items-center gap-2 text-muted-foreground">
                    <span className="shrink-0">{job.submittedAt ? `提交 ${shortDate(job.submittedAt)}` : `更新 ${shortDate(job.updatedAt)}`}</span>
                    {!isLiveMode && note && <span className="truncate" title={note}>{note}</span>}
                  </div>
                </TableCell>
                <TableCell className="min-w-0 text-xs max-sm:col-span-2">
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 sm:flex-col sm:items-start">
                    <div className="flex items-center gap-2 text-sky-800">
                      {job.resultUrl ? (
                        <ExternalLink url={job.resultUrl} singleLine><span>结果页</span></ExternalLink>
                      ) : <span className="text-muted-foreground">暂无结果页</span>}
                      <ExternalLink url={job.entryUrl} singleLine><span>入口</span></ExternalLink>
                    </div>
                    <span className={job.linkRel === "dofollow" ? "text-emerald-700" : "text-muted-foreground"}>
                      {job.blockCode === "no_hyperlink" ? "无超链接" : job.linkRel || "属性待确认"}
                    </span>
                    {check && <span className={`max-w-full truncate ${check.tone}`} title={check.reason}>{check.label}</span>}
                  </div>
                </TableCell>
                <TableCell className="text-right max-sm:col-start-2 max-sm:row-start-1" onClick={(e) => e.stopPropagation()}>
                  {canVerifyNow ? (
                    <Button size="sm" variant="outline" className="px-2 text-xs" disabled={verifyingId === job.id} onClick={() => void verifySingle(job)}>
                      {verifyingId === job.id && <LoaderCircle data-icon="inline-start" className="animate-spin" />}
                      立即核验
                    </Button>
                  ) : (
                    <Button size="sm" variant="ghost" className="px-2 text-xs" onClick={() => onOpenJob(job.id)}>查看详情</Button>
                  )}
                </TableCell>
              </TableRow>
            );
          })}
          {!listRes.data && !listRes.error && <Empty text="正在加载追踪记录…" colSpan={4} />}
          {listRes.data && !listRes.data.records.length && (
            <Empty text={hasFilters ? "当前筛选下暂无匹配记录" : `暂无「${group?.label}」记录`} colSpan={4} />
          )}
        </TableBody>
      </Table>
      {listRes.data && listRes.data.total > 0 && <Pager data={listRes.data} onChange={setPage} />}
        </>
      )}
      {localAdmin && monitorDialogOpen && (
        <ProjectMonitorDialog
          currentProjectId={projectId}
          onClose={() => {
            setMonitorDialogOpen(false);
            void dfsRes.refresh();
          }}
          onChanged={() => {
            void Promise.all([summaryRes.refresh(), listRes.refresh(), discoveredRes.refresh(), dfsRes.refresh()]);
            onChanged();
          }}
          onOpenDataForSeo={() => {
            setMonitorDialogOpen(false);
            setDfsDialogOpen(true);
          }}
        />
      )}
      {localAdmin && dfsDialogOpen && (
        <DataForSeoDialog
          onClose={() => {
            setDfsDialogOpen(false);
            void dfsRes.refresh();
          }}
          onChanged={() => {
            void dfsRes.refresh();
            onChanged();
          }}
        />
      )}
    </section>
  );
}
