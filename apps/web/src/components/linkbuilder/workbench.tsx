"use client";

import Link from "next/link";
import { useCallback, useEffect, useEffectEvent, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeft,
  ArrowRight,
  BarChart3,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  ClipboardCheck,
  RotateCcw,
  Library,
  Link2,
  LoaderCircle,
  MoreHorizontal,
  MousePointerClick,
  Pencil,
  Send,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import type { WorkbenchTab } from "@/lib/workspace-route";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { isCloudSaasMode, send, type BoostLinkSummary, type DailyQuota, type JobTrackMode, type Meta, type Project, type ProjectWithCounts } from "./api";
import { BoostLinksDialog } from "./boost-links-dialog";
import { ErrorNotice, ExternalLink, useResource } from "./common";
import { AddSiteDialog, ExploreDialog, PublishDialog } from "./create-batch";
import { RunnerGlobalBanners, RunnerStatusControls, useRunnerController, type RunnerController } from "./global-bar";
import { QueuedJobDialog } from "./queued-job-dialog";
import { firstPublishProject, LaunchGuide } from "./launch-guide";
import { CreateProjectActions, ProjectPromptButton } from "./project-prompt";
import { LibraryManager } from "./library";
import { ProjectOverviewList, ProjectSwitcherMenu, summarizeProjects, type ProjectOverviewSummary, type OverviewFilter } from "./project-overview";
import { ProjectInsights } from "./project-insights";
import { PendingTrackerView } from "./pending-tracker-view";
import { AttentionView, GlobalFeedView, ProgressView, ResultsView, type FeedFilterPreset } from "./project-views";
import { DeleteProjectDialog, ProjectAvatar, ProjectDialog, ProjectsPanel } from "./projects";
import { PublishMixEditor, formatMixSummary, normalizePublishMixClient } from "./publish-mix";
import { SiteDialog } from "./site-dialog";

type Overview = {
  counts: Record<string, number>;
  attention: number;
  globalAttention?: number;
  candidates: { workable: number; unexplored: number; blocked: number; manual?: number };
  liveHosts?: number;
  dailyQuota?: DailyQuota;
  boostLinks?: BoostLinkSummary;
};

type FilterPreset = { statuses: string[]; seq: number } | null;

const pad2 = (h: number) => `${String(h).padStart(2, "0")}:00`;
function formatAutoWindow(start = 22, end = 9) {
  return start === end ? "全天 24 小时" : `${pad2(start)}–${pad2(end)}`;
}
function formatAutoButtonLabel(q: DailyQuota | undefined) {
  if (!q) return isCloudSaasMode() ? "发布策略" : "每日计划";
  if (!q.autoEnabled) return q.limit ? `每日限额 ${q.postedToday}/${q.limit ?? "不限"}` : "开启每日自动发";
  const prefix = q.spreadEnabled !== false ? "分时自动发" : "每日自动发";
  if (q.nextAutoReason === "done") return `${prefix} · ${q.postedToday}/${q.limit ?? "不限"} ✓`;
  if (q.inWindow === false) return `${prefix} · ${pad2(q.windowStartHour ?? 22)} 开始`;
  if (q.nextAutoAt) {
    const mins = Math.max(1, Math.round((Date.parse(q.nextAutoAt) - Date.now()) / 60_000));
    if (Number.isFinite(mins)) return `${prefix} · ${q.postedToday}/${q.limit ?? "不限"} · 约 ${mins} 分钟后`;
  }
  return `${prefix} · ${q.postedToday}/${q.limit ?? "不限"}`;
}

function readProjectFromUrl(): string | null {
  if (typeof window === "undefined") return null;
  const param = new URLSearchParams(window.location.search).get("project");
  return param && param.trim() ? param : null;
}

export type WorkbenchView = "projects" | "library";
export type PublishPreset = { track?: JobTrackMode; feed?: FeedFilterPreset; statuses?: string[]; verification?: number };

/**
 * 发外链主工作台：
 * - 默认进入「项目总览表」，一屏扫描全部项目的自动发状态、上线进度与待办；
 * - 主壳统一控制项目范围和五个发布页面，单项目与全部项目共用列表；
 * - 独立模式保留自带全局状态条与「项目 / 外链库管理」切换。
 */
export function LinkWorkbench({
  embedded = false,
  singleHeader = false,
  isAdmin = true,
  initialView = "projects",
  externalVersion = 0,
  sharedMeta,
  sharedProjects,
  projectView,
  externalRunner,
  controlledProjectId,
  onProjectIdChange,
  headerActionsSlot,
  requestedTab,
  resetProjectSeq = 0,
  createProjectSeq = 0,
  onOverviewSummary,
  onOpenLibrary,
  onOpenGlobalStats,
  onChanged,
}: {
  embedded?: boolean;
  singleHeader?: boolean;
  isAdmin?: boolean;
  initialView?: WorkbenchView;
  externalVersion?: number;
  sharedMeta?: { data: Meta | null };
  externalRunner?: RunnerController;
  controlledProjectId?: string | null;
  sharedProjects?: { data: ProjectWithCounts[] | null; error: string | null };
  projectView?: { tab: WorkbenchTab; batchId?: string; preset?: PublishPreset };
  onProjectIdChange?: (id: string | null, tab?: WorkbenchTab, batchId?: string, preset?: PublishPreset) => void;
  headerActionsSlot?: HTMLElement | null;
  requestedTab?: { tab: WorkbenchTab; seq: number } | null;
  resetProjectSeq?: number;
  createProjectSeq?: number;
  onOverviewSummary?: (summary: ProjectOverviewSummary | null) => void;
  onOpenLibrary?: () => void;
  onOpenGlobalStats?: (projectId?: string | null) => void;
  onChanged?: () => void;
}) {
  const isControlledProject = controlledProjectId !== undefined;
  const singleHeaderMode = singleHeader || Boolean(embedded && projectView);
  const [view, setView] = useState<WorkbenchView>(initialView);
  const [localVersion, setLocalVersion] = useState(0);
  const version = externalVersion + localVersion;
  const refresh = () => {
    setLocalVersion((v) => v + 1);
    onChanged?.();
  };
  const [localTab, setLocalTab] = useState<WorkbenchTab>("results");
  const tab = projectView?.tab ?? localTab;
  const preset = projectView?.preset;
  const statusFilter = preset?.statuses ? { statuses: preset.statuses, seq: 1 } : null;
  const managingProjects = !singleHeaderMode || tab === "projects";
  const [localProjectId, setLocalProjectId] = useState(readProjectFromUrl);
  const activeProjectId = isControlledProject ? controlledProjectId : localProjectId;
  const [resultsPreset, setResultsPreset] = useState<FilterPreset>(null);
  const [progressPreset, setProgressPreset] = useState<FilterPreset>(null);
  const [projectSearch, setProjectSearch] = useState("");
  const [projectFilter, setProjectFilter] = useState<OverviewFilter>("all");
  const [activeMetricKey, setActiveMetricKey] = useState<string | null>(null);

  const [siteHost, setSiteHost] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [publish, setPublish] = useState<{ project: ProjectWithCounts; hosts?: string[]; manualMode?: boolean } | null>(null);
  const [autoDailyProject, setAutoDailyProject] = useState<ProjectWithCounts | null>(null);
  const [boostLinksProject, setBoostLinksProject] = useState<ProjectWithCounts | null>(null);
  const [editingProject, setEditingProject] = useState<ProjectWithCounts | "new" | null>(null);
  const [deletingProject, setDeletingProject] = useState<ProjectWithCounts | null>(null);
  const [explore, setExplore] = useState<string[] | null>(null);
  const [dialog, setDialog] = useState<"projects" | "add-site" | null>(null);

  // 独立模式下自己托管调度器状态；嵌入主壳时直接复用主壳顶栏的同一控制器，关闭本地轮询避免重复请求。
  const ownRunner = useRunnerController(version, refresh, !externalRunner, setJobId);
  const ctrl = externalRunner ?? ownRunner;
  const runner = ctrl.runner;

  const ownProjects = useResource<ProjectWithCounts[]>(sharedProjects ? null : "projects", 15000, version);
  const projects = sharedProjects ?? ownProjects;
  const ownMeta = useResource<Meta>(sharedMeta ? null : "meta", 0, version);
  const meta = sharedMeta ?? ownMeta;
  const project = activeProjectId ? projects.data?.find((p) => p.id === activeProjectId) ?? null : null;
  const overview = useResource<Overview>(project ? `projects/${project.id}/overview` : null, 5000, version);

  // 独立模式下客户端挂载读取 URL ?project= 参数，并响应浏览器前进/后退；受控模式下由主壳统一管理 URL
  useEffect(() => {
    if (isControlledProject) return;
    const onPop = () => setLocalProjectId(readProjectFromUrl());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, [isControlledProject]);

  // 顶栏全局切换项目时，重置筛选预设避免串项目。
  const [previousProject, setPreviousProject] = useState(controlledProjectId);
  if (previousProject !== controlledProjectId) {
    setPreviousProject(controlledProjectId);
    if (isControlledProject) {
      setResultsPreset(null);
      setProgressPreset(null);
      setActiveMetricKey(null);
    }
  }

  const syncProjectUrl = useCallback((id: string | null) => {
    if (typeof window === "undefined") return;
    const url = new URL(window.location.href);
    if (id) url.searchParams.set("project", id);
    else url.searchParams.delete("project");
    window.history.pushState(null, "", url.toString());
  }, []);

  const openProject = useCallback(
    (id: string, targetTab: WorkbenchTab = singleHeaderMode ? "projects" : "results", batchId?: string) => {
      if (isControlledProject) {
        onProjectIdChange?.(id, targetTab, batchId);
      } else {
        setLocalProjectId(id);
        syncProjectUrl(id);
      }
      setLocalTab(targetTab);
      setResultsPreset(null);
      setProgressPreset(null);
      setActiveMetricKey(targetTab === "attention" ? "attention" : null);
    },
    [isControlledProject, onProjectIdChange, singleHeaderMode, syncProjectUrl],
  );

  const openProjectMetric = (id: string, metric: "live" | "pending" | "running") => {
    const target = metric === "running" ? "progress" : "results";
    const statuses = metric === "running" ? ["running", "queued"] : metric === "live" ? ["live"] : ["submitted", "uncertain"];
    if (projectView) {
      onProjectIdChange?.(id, target, undefined, { statuses });
      return;
    }
    openProject(id, target);
    setActiveMetricKey(metric);
    if (metric === "running") setProgressPreset(nextPreset(statuses));
    else setResultsPreset(nextPreset(statuses));
  };

  const closeProject = useCallback(() => {
    if (isControlledProject) {
      onProjectIdChange?.(null);
    } else {
      setLocalProjectId(null);
      syncProjectUrl(null);
    }
    setResultsPreset(null);
    setProgressPreset(null);
    setActiveMetricKey(null);
  }, [isControlledProject, onProjectIdChange, syncProjectUrl]);

  // 外部操作按序号消费一次，只有 URL 和主壳同步在提交渲染后执行。
  const [navigation, setNavigation] = useState<{ id: string | null } | null>(null);
  const notifyNavigation = useEffectEvent((id: string | null) => {
    if (isControlledProject) onProjectIdChange?.(id);
    else if (id) syncProjectUrl(id);
  });
  useEffect(() => {
    if (navigation) notifyNavigation(navigation.id);
  }, [navigation]);

  const [lastReset, setLastReset] = useState(0);
  if (lastReset !== resetProjectSeq) {
    setLastReset(resetProjectSeq);
    if (resetProjectSeq > 0) {
      if (isControlledProject) setNavigation({ id: null });
      else setLocalProjectId(null);
      setResultsPreset(null);
      setProgressPreset(null);
      setActiveMetricKey(null);
    }
  }

  const [lastCreate, setLastCreate] = useState(0);
  if (lastCreate !== createProjectSeq) {
    setLastCreate(createProjectSeq);
    if (createProjectSeq > 0) setEditingProject("new");
  }

  // 将项目总览汇总同步到外层主壳顶栏
  const computedSummary = !project && projects.data?.length ? summarizeProjects(projects.data) : null;
  const sumTotal = computedSummary?.total ?? -1;
  const sumLive = computedSummary?.live ?? -1;
  const sumPending = computedSummary?.pending ?? -1;
  const sumAuto = computedSummary?.autoCount ?? -1;
  const sumAttention = computedSummary?.attention ?? -1;
  const sumAttentionProjects = computedSummary?.attentionProjects ?? -1;
  const sumRunning = computedSummary?.running ?? -1;

  useEffect(() => {
    if (!onOverviewSummary) return;
    if (sumTotal < 0) {
      onOverviewSummary(null);
      return;
    }
    onOverviewSummary({
      total: sumTotal,
      live: sumLive,
      pending: sumPending,
      autoCount: sumAuto,
      attention: sumAttention,
      attentionProjects: sumAttentionProjects,
      running: sumRunning,
    });
  }, [onOverviewSummary, sumTotal, sumLive, sumPending, sumAuto, sumAttention, sumAttentionProjects, sumRunning]);

  useEffect(() => {
    return () => {
      onOverviewSummary?.(null);
    };
  }, [onOverviewSummary]);

  // 等项目加载后再响应「去处理」，常规刷新不重复打开待办。
  const [consumedTabSeq, setConsumedTabSeq] = useState<number>();
  if (requestedTab && requestedTab.seq !== consumedTabSeq && projects.data) {
    setConsumedTabSeq(requestedTab.seq);
    setLocalTab(requestedTab.tab);
    if (requestedTab.tab === "attention" && projects.data.length) {
      setActiveMetricKey("attention");
      if (!project || !(project.attentionCount ?? 0)) {
        const target = projects.data.find((p) => (p.attentionCount ?? 0) > 0) ?? projects.data[0];
        if (!isControlledProject) setLocalProjectId(target.id);
        setNavigation({ id: target.id });
        setResultsPreset(null);
        setProgressPreset(null);
      }
    }
  }

  const nextPreset = (statuses: string[]) => (prev: FilterPreset): FilterPreset => ({
    statuses,
    seq: (prev?.seq ?? 0) + 1,
  });

  const setTab = (next: WorkbenchTab, statuses?: string[]) => {
    if (projectView) {
      onProjectIdChange?.(activeProjectId, next, undefined, statuses ? { statuses } : undefined);
    } else {
      setLocalTab(next);
      if (statuses && next === "results") setResultsPreset(nextPreset(statuses));
      if (statuses && next === "progress") setProgressPreset(nextPreset(statuses));
    }
  };
  const counts = overview.data?.counts ?? project?.counts ?? {};
  const manualCandidates = overview.data?.dailyQuota?.manualCandidates ?? overview.data?.candidates.manual ?? 0;
  const currentQuota = overview.data?.dailyQuota ?? project?.dailyQuota;
  const metrics: Array<{
    id: string;
    label: string;
    value: number | string;
    tone?: string;
    hint?: string;
    onClick: () => void;
  }> = [
    {
      id: "live",
      label: "已上线",
      value: counts.live ?? 0,
      tone: "text-emerald-600 dark:text-emerald-400",
      hint: "点击查看本项目全部已上线外链",
      onClick: () => {
        setTab("results", ["live"]);
        setActiveMetricKey("live");
      },
    },
    {
      id: "pending",
      label: "待审 / 待核实",
      value: (counts.submitted ?? 0) + (counts.uncertain ?? 0),
      hint: "已提交待审或尚待核实，具体复查安排见明细",
      onClick: () => {
        setTab("results", ["submitted", "uncertain"]);
        setActiveMetricKey("pending");
      },
    },
    {
      id: "running",
      label: "执行中 / 排队",
      value: `${counts.running ?? 0} / ${counts.queued ?? 0}`,
      hint: "点击查看实时进展与排队任务",
      onClick: () => {
        setTab("progress", ["running", "queued"]);
        setActiveMetricKey("running");
      },
    },
    {
      id: "attention",
      label: "待处理",
      value: overview.data?.attention ?? project?.attentionCount ?? 0,
      tone: overview.data?.attention ? "text-destructive" : "",
      hint: "当前项目中等待人工处理或核实的任务",
      onClick: () => {
        setTab("attention");
        setActiveMetricKey("attention");
      },
    },
    {
      id: "blocked",
      label: "无法发送",
      value: (counts.blocked ?? 0) + (counts.failed ?? 0),
      hint: "点击筛选无法发送与失败的发送记录",
      onClick: () => {
        setTab("progress", ["blocked", "failed"]);
        setActiveMetricKey("blocked");
      },
    },
  ];

  const candidateTotal = overview.data ? overview.data.candidates.workable + overview.data.candidates.unexplored : null;
  const showLibrary = !embedded && view === "library";
  const autoTargetOverview = autoDailyProject && project?.id === autoDailyProject.id ? overview.data?.dailyQuota : autoDailyProject?.dailyQuota;

  const guideProject = firstPublishProject(project, projects.data ?? []);

  return (
    <div className={cn("mx-auto flex w-full flex-col gap-4", embedded ? "" : cn("px-4 py-6", view === "library" ? "max-w-7xl" : "max-w-6xl"))}>
      {singleHeaderMode && headerActionsSlot && createPortal(
        !project ? (
          projects.data?.length && managingProjects ? (
            <>
              <Button size="sm" variant="ghost" className="h-8 px-2 text-xs" onClick={() => setDialog("projects")}
                title="检查所有项目的资料完整度和已发站点" aria-label="项目资料检查">
                <ClipboardCheck className="size-3.5 sm:hidden" />
                <span className="hidden sm:inline">资料检查</span>
              </Button>
              <CreateProjectActions onManual={() => setEditingProject("new")} />
            </>
          ) : null
        ) : (
          <>
            <Button
              size="sm"
              variant="outline"
              className={cn(
                "hidden h-8 text-xs lg:inline-flex",
                overview.data?.dailyQuota?.autoEnabled &&
                  "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/15 dark:text-emerald-400",
              )}
              onClick={() => setAutoDailyProject(project)}
              title={
                overview.data?.dailyQuota?.autoEnabled
                  ? `定时时段：${formatAutoWindow(overview.data.dailyQuota.windowStartHour, overview.data.dailyQuota.windowEndHour)}，点击修改`
                  : "配置夜间分散滴灌、发布时段与每日上限条数"
              }
            >
              <CalendarClock
                data-icon="inline-start"
                className={overview.data?.dailyQuota?.autoEnabled ? "text-emerald-600 dark:text-emerald-400" : ""}
              />
              {ctrl.cloud ? "发布偏好" : "每日计划"}
            </Button>

            <div className="inline-flex items-center">
              <Button size="sm" className="h-8 rounded-r-none text-xs" onClick={() => setPublish({ project })}>
                <Send className="max-sm:hidden" data-icon="inline-start" />
                发外链
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      size="sm"
                      aria-label="更多发布方式"
                      className="h-8 rounded-l-none border-l border-primary-foreground/20 px-2"
                    />
                  }
                >
                  <ChevronDown className="size-3.5" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-60">
                  <DropdownMenuItem onClick={() => setPublish({ project })}>
                    <Send />
                    一键自动挑站发外链
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    disabled={manualCandidates === 0}
                    onClick={() => setPublish({ project, manualMode: true })}
                  >
                    <RotateCcw />
                    <span>重试验证遇阻站点</span>
                    <span className="ml-auto text-xs tabular-nums text-muted-foreground">
                      {manualCandidates}
                    </span>
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onClick={() => (onOpenLibrary ? onOpenLibrary() : setView("library"))}>
                    <Library />
                    <span>去外链库手动挑站</span>
                    {candidateTotal != null && (
                      <span className="ml-auto text-xs tabular-nums text-muted-foreground">
                        {candidateTotal}
                      </span>
                    )}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>

            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button size="icon-sm" variant="outline" aria-label="项目更多操作" className="h-8 w-8" />
                }
              >
                <MoreHorizontal className="size-4" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-48">
                <DropdownMenuItem className="lg:hidden" onClick={() => setAutoDailyProject(project)}>
                  <CalendarClock />
                  {ctrl.cloud ? "发布偏好" : "每日计划"}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setEditingProject(project)}>
                  <Pencil />
                  编辑项目资料
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setBoostLinksProject(project)}>
                  <Link2 />
                  <span>引流链接</span>
                  {(overview.data?.boostLinks?.active ?? 0) > 0 && (
                    <span className="ml-auto rounded bg-primary/10 px-1.5 text-[11px] font-medium tabular-nums text-primary">
                      {overview.data?.boostLinks?.active}
                    </span>
                  )}
                </DropdownMenuItem>
                {onOpenGlobalStats && (
                  <DropdownMenuItem onClick={() => onOpenGlobalStats(project.id)}>
                    <BarChart3 />
                    查看该项目数据概览
                  </DropdownMenuItem>
                )}
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onClick={() => setDeletingProject(project)}>
                  <Trash2 />
                  删除项目
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </>
        ),
        headerActionsSlot,
      )}
      {/* 独立路由 /publish 下保留自带顶栏与全局横幅；嵌入主壳时由主壳顶栏统一承担 */}
      {!embedded && (
        <>
          <header className="flex flex-wrap items-center gap-3">
            <h1 className="text-xl font-semibold">外链工作台</h1>
            <nav aria-label="一级入口" className="flex rounded-lg border bg-muted/40 p-0.5">
              {([["projects", "发外链", Send], ["library", "外链库管理", Library]] as const).map(([value, label, Icon]) => (
                <button
                  key={value}
                  type="button"
                  aria-current={view === value ? "page" : undefined}
                  onClick={() => {
                    setView(value);
                    if (value === "projects") closeProject();
                  }}
                  className={cn(
                    "flex items-center gap-1.5 rounded-md px-3 py-1 text-sm",
                    view === value ? "bg-background font-medium shadow-sm" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  <Icon className="size-4" />
                  {label}
                </button>
              ))}
              <Link
                href="/publish/schemes"
                className="flex items-center gap-1.5 rounded-md px-3 py-1 text-sm text-muted-foreground hover:text-foreground"
              >
                <MousePointerClick className="size-4" />
                站点方案
              </Link>
            </nav>
            <div className="ml-auto">
              <RunnerStatusControls ctrl={ctrl} onOpenJob={setJobId} />
            </div>
          </header>
          <RunnerGlobalBanners
            ctrl={ctrl}
            hideDeviceNotice={!showLibrary && (projects.data?.length === 0 || Boolean(guideProject))}
            onGoAttention={() => {
              setView("projects");
              const target = project && (project.attentionCount ?? 0) > 0
                ? project
                : projects.data?.find((p) => (p.attentionCount ?? 0) > 0) ?? projects.data?.[0];
              if (target) openProject(target.id, "attention");
            }}
          />
        </>
      )}

      <ErrorNotice message={projects.error ?? overview.error} />

      {showLibrary ? (
        <LibraryManager
          isAdmin={isAdmin}
          externalVersion={version}
          runnerPaused={Boolean(runner && !runner.enabled)}
          onNotify={(message) => ctrl.setNotice(message)}
          onChanged={refresh}
        />
      ) : managingProjects && projects.data && !projects.data.length ? (
        <LaunchGuide ctrl={ctrl} onCreate={() => setEditingProject("new")} />
      ) : (
        <>
          {managingProjects && guideProject && !showLibrary && (
            <LaunchGuide
              ctrl={ctrl}
              project={guideProject}
              onPublish={() => setPublish({ project: guideProject })}
              onPlan={() => setAutoDailyProject(guideProject)}
            />
          )}
          {!managingProjects ? (
            <div className="min-w-0" key={activeProjectId ?? "all"}>
              {tab === "progress" && (
                <ProgressView
                  key={preset?.statuses?.join(",") ?? "queue"}
                  projectId={activeProjectId}
                  projects={projects.data ?? []}
                  onSelectProject={(id) => openProject(id, "progress", projectView?.batchId)}
                  initialBatchId={projectView?.batchId}
                  onBatchChange={(id) => onProjectIdChange?.(activeProjectId, "progress", id, preset)}
                  failedCount={counts.failed ?? 0}
                  globalRunningCount={runner?.running.length ?? 0}
                  filterPreset={statusFilter}
                  version={version}
                  meta={meta.data}
                  onOpenJob={setJobId}
                  onChanged={refresh}
                  onNotify={(message) => ctrl.setNotice(message)}
                />
              )}
              {(tab === "feed" || tab === "results") && (
                <GlobalFeedView
                  key={preset?.feed ? "filtered" : tab}
                  version={version}
                  meta={meta.data}
                  fixedProjectId={activeProjectId}
                  fixedProjectName={project?.name}
                  initialFilter={preset?.feed}
                  resultsMode={tab === "results"}
                  resultsPreset={statusFilter}
                  onResultsModeChange={(enabled) => setTab(enabled ? "results" : "feed")}
                  onOpenJob={setJobId}
                  onNotify={(message) => ctrl.setNotice(message)}
                />
              )}
              {tab === "pending" && (
                <PendingTrackerView
                  projectId={activeProjectId}
                  projectName={project?.name}
                  projects={projects.data ?? []}
                  meta={meta.data}
                  version={version}
                  initialMode={preset?.track}
                  initialModeSeq={preset?.track ? 1 : undefined}
                  onOpenJob={setJobId}
                  onChanged={refresh}
                  onNotify={(message) => ctrl.setNotice(message)}
                />
              )}
              {tab === "attention" && (
                <AttentionView
                  key={`${activeProjectId ?? "all"}-${preset?.verification ?? 0}`}
                  initialVerification={Boolean(preset?.verification)}
                  projectId={activeProjectId ?? undefined}
                  projectName={project?.name}
                  version={version}
                  meta={meta.data}
                  onOpenJob={setJobId}
                  onOpenSite={setSiteHost}
                  onChanged={refresh}
                  onNotify={(message) => ctrl.setNotice(message)}
                />
              )}
            </div>
          ) : !project ? (
            <ProjectOverviewList
              search={projectSearch} setSearch={setProjectSearch}
              filter={projectFilter} setFilter={setProjectFilter}
              onOpenMetric={openProjectMetric}
              projects={projects.data ?? []}
              loading={!projects.data && !projects.error}
              hideHeader={embedded}
              onOpenProject={openProject}
              onPublish={(target, manualMode) => setPublish({ project: target, manualMode })}
              onConfigAuto={(target) => setAutoDailyProject(target)}
              onEdit={(target) => setEditingProject(target)}
              onDelete={(target) => setDeletingProject(target)}
              onCreate={() => setEditingProject("new")}
              formatAutoLabel={quota => {
                if (!quota) return "计划未设置";
                if (runner && (!runner.enabled || runner.pausedKind)) return "调度暂停";
                if (quota.nextAutoReason === "done") return "本轮已满";
                if (quota.nextAutoAt) {
                  const clock = new Date(quota.nextAutoAt).toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false, hour: "2-digit", minute: "2-digit" });
                  return `下次 ${clock} 北京时间`;
                }
                return formatAutoWindow(quota.windowStartHour, quota.windowEndHour);
              }}
            />
          ) : singleHeaderMode ? (
            <>
              <section className="ws-surface overflow-hidden rounded-2xl">
                <div className="flex flex-wrap items-center gap-3 border-b border-slate-100 px-3 py-4 sm:px-5">
                  <ProjectAvatar project={project} className="size-10" />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
                      <h1 className="truncate text-base font-semibold" title={project.name}>{project.name}</h1>
                      <span className="min-w-0 max-w-full truncate text-xs text-slate-500 sm:max-w-64">
                        <ExternalLink url={project.landingPageUrl} singleLine>{project.landingPageUrl}</ExternalLink>
                      </span>
                      {overview.data?.liveHosts != null && (
                        <span className="text-xs text-slate-500 tabular-nums">已上线来源域名 {overview.data.liveHosts.toLocaleString()} 个</span>
                      )}
                    </div>
                    <p className="mt-0.5 hidden truncate text-xs text-slate-500 sm:block" title={project.projectSummary || undefined}>
                      {project.projectSummary || "补充项目介绍，帮助生成更贴合网站的发布内容。"}
                    </p>
                  </div>
                  <div className="ml-auto flex shrink-0 flex-wrap gap-1.5">
                    <ProjectPromptButton kind="report" projectId={project.id} variant="outline" />
                    <Button size="sm" variant="ghost" onClick={() => setEditingProject(project)}>
                      <Pencil data-icon="inline-start" /> 编辑资料
                    </Button>
                  </div>
                </div>
                {currentQuota?.autoEnabled && (
                  <button type="button" onClick={() => setAutoDailyProject(project)}
                    className="flex w-full flex-wrap items-center gap-x-4 gap-y-1 border-b bg-sky-50/60 px-4 py-2 text-left text-xs text-slate-600 hover:bg-sky-50">
                    <b>本轮已计入 {currentQuota.postedToday} / {currentQuota.limit ?? "不限"}</b>
                    {currentQuota.postedByStatus && <span>上线 {currentQuota.postedByStatus.live} · 待审 {currentQuota.postedByStatus.submitted} · 待核实 {currentQuota.postedByStatus.uncertain} · 执行中 {currentQuota.postedByStatus.running}</span>}
                    <span>已尝试 {currentQuota.attemptsToday} / {currentQuota.maxDailyAttempts ?? "不限"}</span>
                    <span className="text-sky-800">{runner && (!runner.enabled || runner.pausedKind) ? "调度已暂停" : formatAutoButtonLabel(currentQuota)} · 北京时间</span>
                  </button>
                )}
                {/* 紧凑一行 KPI 指标条，点击直接联动当前视图与状态筛选 */}
                <div className="grid grid-cols-3 gap-px bg-slate-100 sm:grid-cols-5">
                  {metrics.map((metric) => {
                    return (
                      <button
                        key={metric.id}
                        type="button"
                        onClick={metric.onClick}
                        title={metric.hint}
                        className={cn(
                          "flex min-w-0 flex-col gap-1 bg-white px-2.5 py-2.5 text-left transition hover:bg-sky-50 sm:px-4 lg:flex-row lg:items-baseline lg:justify-between",
                          metric.id === "blocked" && "max-sm:col-span-2",
                        )}
                      >
                        <span className="text-xs text-muted-foreground">{metric.label}</span>
                        <span className={cn("text-xl font-semibold tabular-nums leading-none", metric.tone)}>
                          {metric.value}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>

              <ProjectInsights
                key={project.id}
                projectId={project.id}
                version={version}
                onOpenFeed={(filter) => onProjectIdChange?.(project.id, "feed", undefined, { feed: { ...filter, seq: 1 } })}
                onTrack={(track) => onProjectIdChange?.(project.id, "pending", undefined, { track })}
              />

              <section aria-label="项目工具" className="ws-surface grid divide-y divide-slate-100 overflow-hidden rounded-2xl sm:grid-cols-3 sm:divide-x sm:divide-y-0">
                {[
                  {
                    label: "去外链库挑站", icon: Library, color: "bg-sky-50 text-sky-700",
                    description: candidateTotal == null ? "查看候选站点" : `${candidateTotal.toLocaleString()} 个候选站 · 已跑通 ${overview.data?.candidates.workable.toLocaleString()}`,
                    onClick: () => onOpenLibrary ? onOpenLibrary() : setView("library"),
                  },
                  {
                    label: "引流链接", icon: Link2, color: "bg-violet-50 text-violet-700",
                    description: overview.data?.boostLinks?.total
                      ? `引流中 ${overview.data.boostLinks.active} · 已完成 ${overview.data.boostLinks.done} · 暂停 ${overview.data.boostLinks.paused}`
                      : ctrl.cloud ? "查看引流链接" : "添加需要推广的链接",
                    onClick: () => setBoostLinksProject(project),
                  },
                  {
                    label: ctrl.cloud ? "发布偏好" : "每日计划", icon: CalendarClock, color: "bg-emerald-50 text-emerald-700",
                    description: ctrl.cloud ? "查看发布时段和选站偏好" : currentQuota?.autoEnabled
                      ? `自动发已开启 · ${formatAutoWindow(currentQuota.windowStartHour, currentQuota.windowEndHour)}`
                      : "自动发未开启 · 设置时段和额度",
                    onClick: () => setAutoDailyProject(project),
                  },
                ].map(({ label, icon: Icon, color, description, onClick }) => (
                  <button type="button" key={label} onClick={onClick}
                    className="flex min-w-0 items-center gap-3 px-4 py-4 text-left transition hover:bg-slate-50 sm:gap-2 lg:gap-3 lg:px-5">
                    <span className={cn("grid size-9 shrink-0 place-items-center rounded-xl", color)}><Icon className="size-4.5" /></span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-sm font-medium">{label}</span>
                      <span className="mt-1 block text-xs text-slate-500 tabular-nums">{description}</span>
                    </span>
                    <ChevronRight className="size-4 shrink-0 text-slate-400" />
                  </button>
                ))}
              </section>
            </>
          ) : (
            <>
              {/* 独立模式下的单项目工作台：紧凑一体化顶栏 + 联动 KPI 条 */}
              <section className="overflow-hidden rounded-xl border bg-card">
                <div className="flex flex-wrap items-center justify-between gap-2.5 border-b px-4 py-2.5">
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-8 px-2 text-muted-foreground hover:text-foreground"
                      onClick={closeProject}
                    >
                      <ArrowLeft data-icon="inline-start" />
                      全部项目
                    </Button>
                    <span className="text-muted-foreground/40">/</span>
                    <ProjectSwitcherMenu
                      projects={projects.data ?? []}
                      current={project}
                      onSelect={(id) => openProject(id)}
                      onBackAll={closeProject}
                      onCreate={() => setEditingProject("new")}
                    />
                    <span className="max-w-56 truncate font-mono text-xs text-muted-foreground">
                      <ExternalLink url={project.landingPageUrl} singleLine>
                        {project.landingPageUrl}
                      </ExternalLink>
                    </span>
                    <ProjectPromptButton kind="report" projectId={project.id} variant="outline" />
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                      onClick={() => setEditingProject(project)}
                    >
                      <Pencil className="mr-1 size-3.5" />
                      编辑资料
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                      onClick={() => setBoostLinksProject(project)}
                      title="配置或查看缺乏自然索引的专题页/资料页，发其他外链时自动顺带引流"
                    >
                      <Link2 className="mr-1 size-3.5" />
                      引流链接
                      {(overview.data?.boostLinks?.active ?? 0) > 0 && (
                        <span className="ml-1 rounded bg-primary/10 px-1 py-0 text-[11px] font-medium tabular-nums text-primary">
                          {overview.data?.boostLinks?.active}
                        </span>
                      )}
                    </Button>
                    {onOpenGlobalStats && (
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 px-2 text-xs text-muted-foreground hover:text-foreground"
                        onClick={() => onOpenGlobalStats(project.id)}
                        title="跳转至数据统计中心并自动选中当前项目"
                      >
                        <BarChart3 className="mr-1 size-3.5" />
                        数据统计
                      </Button>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      className={cn(
                        "h-8",
                        overview.data?.dailyQuota?.autoEnabled &&
                          "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 hover:bg-emerald-500/15 dark:text-emerald-400",
                      )}
                      onClick={() => setAutoDailyProject(project)}
                      title={
                        overview.data?.dailyQuota?.autoEnabled
                          ? `定时时段：${formatAutoWindow(overview.data.dailyQuota.windowStartHour, overview.data.dailyQuota.windowEndHour)}，点击修改`
                          : "配置夜间分散滴灌、发布时段与每日上限条数"
                      }
                    >
                      <CalendarClock
                        data-icon="inline-start"
                        className={overview.data?.dailyQuota?.autoEnabled ? "text-emerald-600 dark:text-emerald-400" : ""}
                      />
                      {formatAutoButtonLabel(overview.data?.dailyQuota)}
                    </Button>

                    <div className="inline-flex items-center">
                      <Button size="sm" className="h-8 rounded-r-none" onClick={() => setPublish({ project })}>
                        <Send data-icon="inline-start" />
                        发外链
                      </Button>
                      <DropdownMenu>
                        <DropdownMenuTrigger
                          render={
                            <Button
                              size="sm"
                              aria-label="更多发布方式"
                              className="h-8 rounded-l-none border-l border-primary-foreground/20 px-2"
                            />
                          }
                        >
                          <ChevronDown className="size-3.5" />
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-60">
                          <DropdownMenuItem onClick={() => setPublish({ project })}>
                            <Send />
                            一键自动挑站发外链
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            disabled={manualCandidates === 0}
                            onClick={() => setPublish({ project, manualMode: true })}
                          >
                            <RotateCcw />
                            <span>重试验证遇阻站点</span>
                            <span className="ml-auto text-xs tabular-nums text-muted-foreground">
                              {manualCandidates}
                            </span>
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem onClick={() => (onOpenLibrary ? onOpenLibrary() : setView("library"))}>
                            <Library />
                            <span>去外链库手动挑站</span>
                            {candidateTotal != null && (
                              <span className="ml-auto text-xs tabular-nums text-muted-foreground">
                                {candidateTotal}
                              </span>
                            )}
                          </DropdownMenuItem>
                          <DropdownMenuItem onClick={() => setEditingProject(project)}>
                            <Pencil />
                            编辑项目资料
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </div>
                  </div>
                </div>

                {/* 紧凑一行 KPI 指标条，点击直接联动下方 Tab 与状态筛选 */}
                <div className="grid grid-cols-2 divide-y sm:grid-cols-5 sm:divide-x sm:divide-y-0">
                  {metrics.map((metric) => {
                    const selected = activeMetricKey === metric.id;
                    return (
                      <button
                        key={metric.id}
                        type="button"
                        onClick={metric.onClick}
                        title={metric.hint}
                        className={cn(
                          "flex items-baseline justify-between gap-2 px-4 py-2.5 text-left transition hover:bg-muted/50",
                          selected && "bg-muted/50",
                        )}
                      >
                        <span className="text-xs text-muted-foreground">{metric.label}</span>
                        <span className={cn("text-xl font-semibold tabular-nums leading-none", metric.tone)}>
                          {metric.value}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </section>

              <Tabs
                value={tab}
                onValueChange={(value) => {
                  const next = value as WorkbenchTab;
                  setTab(next);
                  setActiveMetricKey(next === "attention" ? "attention" : null);
                  if (next === "results") setResultsPreset(nextPreset([]));
                  if (next === "progress") setProgressPreset(nextPreset([]));
                }}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <TabsList>
                    <TabsTrigger
                      value="results"
                      onClick={() => {
                        if (tab === "results" && activeMetricKey) {
                          setActiveMetricKey(null);
                          setResultsPreset(nextPreset([]));
                        }
                      }}
                    >
                      已上线与待审
                      {(counts.live ?? 0) + (counts.submitted ?? 0) + (counts.uncertain ?? 0) > 0 ? (
                        <span className="ml-1 text-xs text-muted-foreground">
                          ({(counts.live ?? 0) + (counts.submitted ?? 0) + (counts.uncertain ?? 0)})
                        </span>
                      ) : null}
                    </TabsTrigger>
                    <TabsTrigger
                      value="progress"
                      onClick={() => {
                        if (tab === "progress" && activeMetricKey) {
                          setActiveMetricKey(null);
                          setProgressPreset(nextPreset([]));
                        }
                      }}
                    >
                      进展
                      {(counts.running ?? 0) + (counts.queued ?? 0) > 0 ? (
                        <span className="ml-1 rounded-full bg-primary/15 px-1.5 text-xs text-primary">
                          {(counts.running ?? 0) + (counts.queued ?? 0)}
                        </span>
                      ) : null}
                    </TabsTrigger>
                    <TabsTrigger value="attention">
                      需要处理
                      {overview.data?.attention ? (
                        <span className="ml-1 rounded-full bg-destructive px-1.5 text-xs text-white">{overview.data.attention}</span>
                      ) : null}
                    </TabsTrigger>
                  </TabsList>

                  <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <span>{candidateTotal == null ? "…" : `还有 ${candidateTotal} 个未发站点`}</span>
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-7 px-2 text-xs"
                      onClick={() => (onOpenLibrary ? onOpenLibrary() : setView("library"))}
                    >
                      去外链库挑站
                      <ArrowRight data-icon="inline-end" />
                    </Button>
                  </div>
                </div>

                <TabsContent value="results" className="mt-3">
                  <ResultsView
                    key={project.id}
                    projectId={project.id}
                    projectName={project.name}
                    meta={meta.data}
                    filterPreset={resultsPreset}
                    version={version}
                    onOpenJob={setJobId}
                    onNotify={(message) => ctrl.setNotice(message)}
                  />
                </TabsContent>
                <TabsContent value="progress" className="mt-3">
                  <ProgressView
                    key={project.id}
                    projectId={project.id}
                    failedCount={counts.failed ?? 0}
                    globalRunningCount={runner?.running.length ?? 0}
                    filterPreset={progressPreset}
                    version={version}
                    meta={meta.data}
                    onOpenJob={setJobId}
                    onChanged={refresh}
                    onNotify={(message) => ctrl.setNotice(message)}
                  />
                </TabsContent>
                <TabsContent value="attention" className="mt-3">
                  <AttentionView
                    key={project.id}
                    projectId={project.id}
                    projectName={project.name}
                    version={version}
                    meta={meta.data}
                    onOpenJob={setJobId}
                    onOpenSite={setSiteHost}
                    onChanged={refresh}
                    onNotify={(message) => ctrl.setNotice(message)}
                  />
                </TabsContent>
              </Tabs>
            </>
          )}
        </>
      )}

      {siteHost && (
        <SiteDialog
          host={siteHost}
          meta={meta.data}
          isAdmin={isAdmin}
          onClose={() => setSiteHost(null)}
          onChanged={refresh}
          onOpenJob={(id) => {
            setSiteHost(null);
            setJobId(id);
          }}
          onCreateBatch={(kind, hosts) => {
            setSiteHost(null);
            if (kind === "explore") setExplore(hosts);
            else if (project) setPublish({ project, hosts });
          }}
        />
      )}
      {jobId && (
        <QueuedJobDialog key={jobId} id={jobId} projectId={activeProjectId} meta={meta.data}
          waiting={ctrl.waitingCount > 0} onSelect={setJobId} onNotify={ctrl.setNotice}
          onClose={() => setJobId(null)} onChanged={refresh}
          onOpenSite={(host) => { setJobId(null); setSiteHost(host); }} />
      )}
      {publish && (
        <PublishDialog
          project={publish.project}
          hosts={publish.hosts}
          manualMode={publish.manualMode}
          meta={meta.data}
          runnerPaused={Boolean(runner && !runner.enabled)}
          onClose={() => setPublish(null)}
          onCreated={(message, targetId, batchId) => {
            setPublish(null);
            ctrl.setNotice(message);
            openProject(targetId, "progress", batchId);
            refresh();
          }}
        />
      )}
      {autoDailyProject && (
        <AutoDailyDialog
          project={autoDailyProject}
          quota={autoTargetOverview}
          onClose={() => setAutoDailyProject(null)}
          onSaved={(message) => {
            setAutoDailyProject(null);
            ctrl.setNotice(message);
            refresh();
          }}
        />
      )}
      {boostLinksProject && (
        <BoostLinksDialog
          project={boostLinksProject}
          onClose={() => setBoostLinksProject(null)}
          onChanged={refresh}
        />
      )}
      {explore && (
        <ExploreDialog
          hosts={explore}
          onClose={() => setExplore(null)}
          onCreated={(message) => {
            setExplore(null);
            ctrl.setNotice(message);
            refresh();
          }}
        />
      )}
      {dialog === "add-site" && <AddSiteDialog onClose={() => setDialog(null)} onAdded={(host) => { setDialog(null); refresh(); setSiteHost(host); }} />}
      {editingProject && (
        <ProjectDialog
          project={editingProject === "new" ? null : editingProject}
          onClose={() => setEditingProject(null)}
          onSaved={(saved) => {
            const wasNew = editingProject === "new";
            setEditingProject(null);
            if (wasNew && saved) openProject(saved.id);
            refresh();
          }}
        />
      )}
      {deletingProject && (
        <DeleteProjectDialog
          project={deletingProject}
          onClose={() => setDeletingProject(null)}
          onDeleted={() => {
            const deletedId = deletingProject.id;
            setDeletingProject(null);
            if (activeProjectId === deletedId) closeProject();
            refresh();
          }}
        />
      )}
      {dialog === "projects" && (
        <Dialog open onOpenChange={(open) => !open && setDialog(null)}>
          <DialogContent className="max-h-[94vh] overflow-y-auto sm:max-w-4xl">
            <DialogHeader>
              <DialogTitle>项目资料检查</DialogTitle>
            </DialogHeader>
            <ProjectsPanel version={version} onChanged={refresh} />
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}

const AUTO_DAILY_PRESETS = ["10", "15", "20", "30"] as const;
const HOURS = Array.from({ length: 24 }, (_, i) => i);
const WINDOW_PRESETS = [
  { label: "夜间 22:00–09:00（推荐）", start: 22, end: 9 },
  { label: "全天 24 小时", start: 0, end: 0 },
  { label: "白天 09:00–22:00", start: 9, end: 22 },
] as const;

/** 每日自动发与夜间随机滴灌配置弹窗 */
function AutoDailyDialog({
  project,
  quota,
  onClose,
  onSaved,
}: {
  project: Project;
  quota?: Overview["dailyQuota"];
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const assets = project.assets ?? {};
  const [autoEnabled, setAutoEnabled] = useState(Boolean(assets.autoDailyPublish));
  const [spreadEnabled, setSpreadEnabled] = useState(assets.autoPublishSpread === undefined ? true : Boolean(assets.autoPublishSpread));
  const [startHour, setStartHour] = useState(
    typeof assets.autoPublishStartHour === "number" && assets.autoPublishStartHour >= 0 && assets.autoPublishStartHour <= 23
      ? assets.autoPublishStartHour
      : 22,
  );
  const [endHour, setEndHour] = useState(
    typeof assets.autoPublishEndHour === "number" && assets.autoPublishEndHour >= 0 && assets.autoPublishEndHour <= 23
      ? assets.autoPublishEndHour
      : 9,
  );
  const [limitText, setLimitText] = useState(
    typeof assets.dailyPublishLimit === "number" && assets.dailyPublishLimit > 0
      ? String(assets.dailyPublishLimit)
      : "20",
  );
  const [maxAttemptsText, setMaxAttemptsText] = useState(
    typeof assets.dailyMaxAttempts === "number" && assets.dailyMaxAttempts > 0
      ? String(assets.dailyMaxAttempts)
      : "100",
  );
  const [publishMix, setPublishMix] = useState(() => normalizePublishMixClient(assets.publishMix));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const trimmed = limitText.trim();
      const parsed = trimmed ? Number(trimmed) : NaN;
      if (autoEnabled && (!Number.isInteger(parsed) || parsed < 1 || parsed > 500)) {
        throw new Error("开启每日自动发时，每轮计入上限需为 1~500 的整数");
      }
      if (!autoEnabled && trimmed && (!Number.isInteger(parsed) || parsed < 1 || parsed > 500)) {
        throw new Error("每轮计入上限需为 1~500 的整数，或留空表示不限");
      }
      const dailyPublishLimit = Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
      const trimmedAttempts = maxAttemptsText.trim();
      const parsedAttempts = trimmedAttempts ? Number(trimmedAttempts) : NaN;
      if (trimmedAttempts && (!Number.isInteger(parsedAttempts) || parsedAttempts < 1 || parsedAttempts > 2000)) {
        throw new Error("每轮总尝试硬上限需为 1~2000 的整数，或留空使用默认值");
      }
      if (dailyPublishLimit && Number.isInteger(parsedAttempts) && parsedAttempts < dailyPublishLimit) {
        throw new Error(`总尝试硬上限（${parsedAttempts}）不能小于每轮计入上限（${dailyPublishLimit}）`);
      }
      const dailyMaxAttempts = Number.isInteger(parsedAttempts) && parsedAttempts > 0 ? parsedAttempts : undefined;
      const normalizedMix = normalizePublishMixClient(publishMix);
      await send<Project>(
        `projects/${project.id}`,
        {
          expectedLandingPageUrl: project.landingPageUrl,
          assetsPatch: {
            autoDailyPublish: autoEnabled && Boolean(dailyPublishLimit),
            dailyPublishLimit: dailyPublishLimit ?? null,
            dailyMaxAttempts: dailyMaxAttempts ?? null,
            autoPublishSpread: spreadEnabled,
            autoPublishStartHour: startHour,
            autoPublishEndHour: endHour,
            publishMix: normalizedMix,
          },
        },
        "PATCH",
      );
      const winLabel = formatAutoWindow(startHour, endHour);
      const mixLabel = formatMixSummary(normalizedMix);
      onSaved(
        isCloudSaasMode() ? "已保存项目偏好。当前云端未提供每日自动调度，请从项目手动安排发布。" :
        autoEnabled && dailyPublishLimit
          ? `已保存「${project.name}」策略与${spreadEnabled ? "分散滴灌" : "每日自动发"}（${winLabel} · 目标 ${dailyPublishLimit} 条 / 总尝试上限 ${dailyMaxAttempts ?? Math.max(100, dailyPublishLimit * 4)} 次 · ${mixLabel}）`
          : `已保存「${project.name}」外链配比策略（${mixLabel}）${dailyPublishLimit ? `，保留无人值守限额 ${dailyPublishLimit} 条` : ""}`,
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存失败");
      setBusy(false);
    }
  };

  const windowHours = startHour === endHour ? 24 : startHour < endHour ? endHour - startHour : 24 - startHour + endHour;
  const parsedLimit = Number(limitText) || 15;
  const avgMin = Math.max(6, Math.round((windowHours * 60) / Math.max(1, parsedLimit)));

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>发布策略与定时滴灌设置 · {project.name}</DialogTitle>
          <DialogDescription>
            {isCloudSaasMode()
              ? "云端仅保存这些项目偏好，暂未启用每日自动调度和按配比发布。请在项目中手动发起批次。"
              : "设置本项目的选站配比和自动发布时段。更改会用于后续新批次或新的定时轮次。"}
          </DialogDescription>
        </DialogHeader>

        <ErrorNotice message={error} />

        {quota && (
          <div className="grid grid-cols-2 gap-2 rounded-lg border bg-muted/30 p-3 text-xs sm:grid-cols-4">
            <div title="包含已上线、待审、待核实和执行中。明确失败与跳过不占此额度">
              <p className="text-muted-foreground">本轮已计入 / 目标</p>
              <p className="mt-0.5 text-sm font-semibold tabular-nums">
                {quota.postedToday} / {quota.limit ?? "不限"}
              </p>
            </div>
            <div title="包含明确失败、验证码跳过等所有尝试，触达硬上限即强制停止">
              <p className="text-muted-foreground">本轮总尝试</p>
              <p className="mt-0.5 text-sm font-semibold tabular-nums">
                {quota.attemptsToday} / {quota.maxDailyAttempts ?? "—"}
              </p>
            </div>
            <div>
              <p className="text-muted-foreground">当前状态</p>
              <p className="mt-0.5 text-sm font-semibold tabular-nums">
                {!quota.autoEnabled ? "未开启" : quota.nextAutoReason === "done"
                  ? <span className="text-emerald-600">本轮已满 ✓</span>
                  : !quota.inWindow
                    ? <span className="text-muted-foreground">等待窗口</span>
                    : quota.nextAutoAt
                      ? `下次 ${new Date(quota.nextAutoAt).toLocaleTimeString("zh-CN", { timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit", hour12: false })}`
                      : <span className="text-emerald-600">运行窗口内</span>}
              </p>
            </div>
            <div>
              <p className="text-muted-foreground">待手工验证码</p>
              <p className="mt-0.5 text-sm font-semibold tabular-nums">{quota.manualCandidates} 个</p>
            </div>
          </div>
        )}

        <div className="space-y-4 py-1">
          <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 text-sm transition hover:bg-muted/40">
            <input
              type="checkbox"
              className="mt-0.5 size-4 accent-primary"
              checked={autoEnabled}
              onChange={(e) => {
                setAutoEnabled(e.target.checked);
                if (e.target.checked && !limitText.trim()) setLimitText("15");
              }}
            />
            <div className="space-y-0.5">
              <p className="font-medium">{isCloudSaasMode() ? "保存每日自动发偏好（云端尚未调度）" : "开启每日自动发（无人值守后台执行）"}</p>
              <p className="text-xs text-muted-foreground">
                自动随机挑站，排除长期发文阵地，同一站点跨项目冷却 72 小时。先自动处理，仍需人工验证时跳过，不保留页面。
              </p>
            </div>
          </label>

          {/* 发布时段选择 */}
          <div className="space-y-2 rounded-lg border p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-sm font-medium">允许自动发的时段（北京时间）</span>
              <div className="flex flex-wrap gap-1">
                {WINDOW_PRESETS.map((preset) => {
                  const active = startHour === preset.start && endHour === preset.end;
                  return (
                    <Button
                      key={preset.label}
                      type="button"
                      size="sm"
                      variant={active ? "secondary" : "ghost"}
                      className="h-6 px-2 text-xs"
                      onClick={() => {
                        setStartHour(preset.start);
                        setEndHour(preset.end);
                      }}
                    >
                      {preset.label}
                    </Button>
                  );
                })}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="text-muted-foreground">自定义：从</span>
              <select
                aria-label="开始小时"
                className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                value={startHour}
                onChange={(e) => setStartHour(Number(e.target.value))}
              >
                {HOURS.map((h) => (
                  <option key={h} value={h}>{pad2(h)}</option>
                ))}
              </select>
              <span className="text-muted-foreground">到</span>
              <select
                aria-label="结束小时"
                className="h-8 rounded-md border border-input bg-background px-2 text-xs"
                value={endHour}
                onChange={(e) => setEndHour(Number(e.target.value))}
              >
                {HOURS.map((h) => (
                  <option key={h} value={h}>{pad2(h)}</option>
                ))}
              </select>
              <span className="text-muted-foreground">
                （共 {windowHours} 小时{startHour > endHour ? "，跨午夜算同一轮" : startHour === endHour ? "，全天生效" : ""}）
              </span>
            </div>
          </div>

          <label className="flex cursor-pointer items-start gap-2.5 rounded-lg border p-3 text-sm transition hover:bg-muted/40">
            <input
              type="checkbox"
              className="mt-0.5 size-4 accent-primary"
              checked={spreadEnabled}
              onChange={(e) => setSpreadEnabled(e.target.checked)}
            />
            <div className="space-y-0.5">
              <p className="font-medium">随机分散滴灌（推荐 · 防集中发链留痕）</p>
              <p className="text-xs text-muted-foreground">
                每次仅发 1 条：按 {windowHours} 小时发 {parsedLimit} 条估算，成功发 1 条后平均随机等待约 {Math.round(avgMin * 0.65)}–{Math.round(avgMin * 1.35)} 分钟；遇到坏站/验证码跳过仅短休 2–4 分钟立刻换下一站。
              </p>
            </div>
          </label>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-1">
                <label htmlFor="auto-daily-limit" className="text-sm font-medium">
                  每轮计入上限（条）
                </label>
                <div className="flex items-center gap-0.5">
                  {AUTO_DAILY_PRESETS.map((preset) => (
                    <Button
                      key={preset}
                      type="button"
                      size="sm"
                      variant={limitText === preset ? "secondary" : "ghost"}
                      className="h-6 px-1.5 text-xs"
                      onClick={() => setLimitText(preset)}
                    >
                      {preset}
                    </Button>
                  ))}
                </div>
              </div>
              <Input
                id="auto-daily-limit"
                type="number"
                min={1}
                max={500}
                placeholder={autoEnabled ? "例如 20" : "留空表示不限"}
                value={limitText}
                onChange={(e) => setLimitText(e.target.value)}
              />
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-1">
                <label htmlFor="auto-daily-max-attempts" className="text-sm font-medium">
                  每轮总尝试硬上限（次）
                </label>
                <div className="flex items-center gap-0.5">
                  {(["60", "100", "150"] as const).map((preset) => (
                    <Button
                      key={preset}
                      type="button"
                      size="sm"
                      variant={maxAttemptsText === preset ? "secondary" : "ghost"}
                      className="h-6 px-1.5 text-xs"
                      onClick={() => setMaxAttemptsText(preset)}
                    >
                      {preset}
                    </Button>
                  ))}
                </div>
              </div>
              <Input
                id="auto-daily-max-attempts"
                type="number"
                min={1}
                max={2000}
                placeholder="默认 100"
                value={maxAttemptsText}
                onChange={(e) => setMaxAttemptsText(e.target.value)}
              />
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            <b>已上线、待审、待核实和执行中</b>均占用本轮额度，实际公开链接数以已上线为准。失败和跳过只计入总尝试次数。任一上限达到后本轮停止。手动「发外链」和「重试验证遇阻站点」不受此限制。
          </p>

          <PublishMixEditor
            value={publishMix}
            onChange={setPublishMix}
            sampleTotal={parsedLimit}
            postedByBucket={quota?.postedByBucket}
          />
        </div>

        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button disabled={busy} onClick={() => void save()}>
            {busy && <LoaderCircle className="animate-spin" data-icon="inline-start" />}
            保存设置
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
