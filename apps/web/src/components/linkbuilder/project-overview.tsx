"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  CalendarClock,
  Check,
  ChevronDown,
  FolderCog,
  Globe,
  RotateCcw,
  LoaderCircle,
  MoreHorizontal,
  Pencil,
  Plus,
  Search,
  Send,
  Trash2,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import type { WorkbenchTab } from "@/lib/workspace-route";
import { isCloudSaasMode, type DailyQuota, type ProjectWithCounts } from "./api";
import { ExternalLink } from "./common";
import { ProjectAvatar } from "./projects";
import { CreateProjectActions } from "./project-prompt";

export type OverviewFilter = "all" | "auto" | "attention" | "running";

function displayHost(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

export type ProjectOverviewSummary = {
  total: number;
  live: number;
  pending: number;
  autoCount: number;
  attention: number;
  attentionProjects: number;
  running: number;
};

/** 汇总项目总览头部所需的核心计数指标（全部项目 / 已上线 / 待上线 / 自动发开启 / 待处理）。 */
export function summarizeProjects(projects: ProjectWithCounts[]): ProjectOverviewSummary {
  let live = 0;
  let pending = 0;
  let autoCount = 0;
  let attention = 0;
  let running = 0;
  let attentionProjects = 0;
  for (const p of projects) {
    live += p.counts.live ?? 0;
    pending += (p.counts.submitted ?? 0) + (p.counts.uncertain ?? 0);
    if (p.dailyQuota?.autoEnabled) autoCount += 1;
    if ((p.attentionCount ?? 0) > 0) {
      attention += p.attentionCount ?? 0;
      attentionProjects += 1;
    }
    if ((p.counts.running ?? 0) + (p.counts.queued ?? 0) > 0) running += 1;
  }
  return { total: projects.length, live, pending, autoCount, attention, attentionProjects, running };
}

export function ProjectOverviewList({
  search, setSearch, filter, setFilter, onOpenMetric,
  projects,
  loading,
  hideHeader = false,
  onOpenProject,
  onPublish,
  onConfigAuto,
  onEdit,
  onDelete,
  onCreate,
  formatAutoLabel,
}: {
  search: string;
  setSearch: (query: string) => void;
  filter: OverviewFilter;
  setFilter: (filter: OverviewFilter) => void;
  onOpenMetric: (projectId: string, metric: "live" | "pending" | "running") => void;
  projects: ProjectWithCounts[];
  loading: boolean;
  hideHeader?: boolean;
  onOpenProject: (id: string, tab?: WorkbenchTab) => void;
  onPublish: (project: ProjectWithCounts, manualMode?: boolean) => void;
  onConfigAuto: (project: ProjectWithCounts) => void;
  onEdit: (project: ProjectWithCounts) => void;
  onDelete: (project: ProjectWithCounts) => void;
  onCreate: () => void;
  formatAutoLabel: (q: DailyQuota | undefined) => string;
}) {
  const cloud = isCloudSaasMode();

  const summary = useMemo(() => summarizeProjects(projects), [projects]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return projects.filter((p) => {
      if (filter === "auto" && !(cloud ? p.assets?.autoDailyPublish : p.dailyQuota?.autoEnabled)) return false;
      if (filter === "attention" && (p.attentionCount ?? 0) <= 0) return false;
      if (filter === "running" && (p.counts.running ?? 0) <= 0 && (p.counts.queued ?? 0) <= 0) return false;
      if (!q) return true;
      return p.name.toLowerCase().includes(q) || p.landingPageUrl.toLowerCase().includes(q);
    });
  }, [projects, search, filter, cloud]);

  const filterTabs: Array<{ id: OverviewFilter; label: string; count: number }> = [
    { id: "all", label: "全部", count: projects.length },
    { id: "auto", label: cloud ? "计划偏好" : "自动发", count: cloud ? projects.filter((p) => p.assets?.autoDailyPublish).length : summary.autoCount },
    { id: "attention", label: "有待处理", count: summary.attentionProjects },
    { id: "running", label: "进行中", count: summary.running },
  ];

  return (
    <section className="ws-surface overflow-hidden rounded-2xl">
      {!hideHeader && (
        <header className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
            <h2 className="text-sm font-semibold">全部项目（{projects.length}）</h2>
            <p className="text-xs text-muted-foreground tabular-nums">
              已上线 <span className="font-medium text-emerald-600 dark:text-emerald-400">{summary.live}</span>
              {" · "}待上线 <span className="font-medium text-foreground">{summary.pending}</span>
              {" · "}自动发开启 <span className="font-medium text-foreground">{summary.autoCount}</span> 个
              {summary.attention > 0 && (
                <>
                  {" · "}待处理 <span className="font-medium text-destructive">{summary.attention}</span>
                </>
              )}
            </p>
          </div>
          <CreateProjectActions onManual={onCreate} />
        </header>
      )}

      {/* 贴着项目总表的搜索与状态筛选条 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b px-3 py-3 sm:px-4">
        <div className="flex max-w-full flex-wrap items-center gap-1">
          {filterTabs.map((item) => {
            const active = filter === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => setFilter(item.id)}
                aria-pressed={active}
                className={cn(
                  "inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-xs transition sm:px-2.5",
                  active
                    ? "bg-sky-50 font-semibold text-sky-800"
                    : "text-slate-600 hover:bg-slate-50 hover:text-foreground",
                )}
              >
                <span>{item.label}</span>
                <span className={cn("tabular-nums", active ? "opacity-85" : "text-muted-foreground/80")}>
                  {item.count}
                </span>
              </button>
            );
          })}
        </div>

        <div className="flex items-center gap-2 max-sm:w-full">
          <div className="relative w-full sm:w-56">
            <Search className="pointer-events-none absolute top-2.5 left-2.5 size-3.5 text-muted-foreground" />
            <Input
              className="h-8 pl-8 pr-7 text-xs"
              placeholder="搜索项目名称或域名"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
            {search && (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => setSearch("")}
                className="absolute top-2 right-2 rounded p-0.5 text-muted-foreground hover:text-foreground"
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>
        </div>
      </div>

      <Table className="max-md:block md:table-fixed md:[&_td]:px-2 md:[&_th]:px-2 lg:[&_td]:px-4 lg:[&_th]:px-4">
        <TableHeader className="max-md:sr-only">
          <TableRow>
            <TableHead>项目</TableHead>
            <TableHead className="w-[16%]">{cloud ? "发布偏好" : "每日计划"}</TableHead>
            <TableHead className="w-[10%] text-right">已上线</TableHead>
            <TableHead className="w-[14%] text-right">待审或待核实</TableHead>
            <TableHead className="w-[14%] text-right">执行中 / 排队</TableHead>
            <TableHead className="w-[10%] text-right">待处理</TableHead>
            <TableHead className="w-32 text-right lg:w-40">操作</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody className="max-md:block">
          {filtered.map((project) => {
            const live = project.counts.live ?? 0;
            const pending = (project.counts.submitted ?? 0) + (project.counts.uncertain ?? 0);
            const running = project.counts.running ?? 0;
            const queued = project.counts.queued ?? 0;
            const attention = project.attentionCount ?? 0;
            const q = project.dailyQuota;
            const quotaDone = Boolean(q?.autoEnabled && q.limit && q.postedToday >= q.limit);
            const manualCandidates = q?.manualCandidates ?? 0;

            return (
              <TableRow
                key={project.id}
                className="cursor-pointer transition hover:bg-muted/40 max-md:grid max-md:grid-cols-[minmax(0,1fr)_auto_auto] max-md:items-center max-md:gap-y-2 max-md:p-3 max-md:[&>td]:p-0"
                onClick={() => onOpenProject(project.id)}
              >
                <TableCell className="min-w-0 max-md:col-span-2 max-md:min-w-0 max-md:pr-1">
                  <div className="flex items-center gap-2.5">
                    <ProjectAvatar project={project} className="size-7" />
                    <div className="min-w-0">
                      <button type="button" onClick={(event) => { event.stopPropagation(); onOpenProject(project.id); }}
                        className="block max-w-full truncate text-left font-medium text-foreground hover:underline">{project.name}</button>
                      <div className="truncate font-mono text-xs text-muted-foreground">
                        <ExternalLink url={project.landingPageUrl} singleLine>
                          {displayHost(project.landingPageUrl)}
                        </ExternalLink>
                      </div>
                    </div>
                  </div>
                </TableCell>

                <TableCell className="max-md:col-span-2 max-md:row-start-3" onClick={(e) => e.stopPropagation()}>
                  <button
                    type="button"
                    onClick={() => onConfigAuto(project)}
                    title={cloud ? "配置项目发布偏好" : "设置每日时段、额度和选站配比。本轮计入已上线、已提交、待核实和执行中的任务。"}
                    className="inline-flex max-w-full items-center gap-1.5 py-1 text-left text-xs whitespace-normal text-slate-600 transition hover:text-sky-700"
                  >
                    <CalendarClock className={cn("size-3.5 shrink-0", q?.autoEnabled && "text-emerald-600")} />
                    <span className="min-w-0 tabular-nums">
                      {cloud && !q ? (project.assets?.autoDailyPublish ? "已保存 · 未调度" : "发布偏好")
                        : q?.autoEnabled ? <>
                          <span className={cn("block font-medium", quotaDone ? "text-emerald-700" : "text-slate-800")}>
                            本轮 {q.postedToday}/{q.limit ?? "不限"}
                          </span>
                          <span className="text-[11px] text-slate-500">{formatAutoLabel(q)}</span>
                        </> : <>
                          <span>自动发未开启</span>
                          {Boolean(q?.postedToday) && <span className="block text-[11px] text-slate-500">本轮计入 {q?.postedToday} 条</span>}
                        </>}
                    </span>
                  </button>
                </TableCell>

                <TableCell className="text-right font-semibold tabular-nums text-emerald-600 max-md:row-start-2 max-md:text-left">
                  <button type="button" className="py-1 hover:underline" title="查看已上线链接"
                    aria-label={`${project.name} 已上线 ${live}`}
                    onClick={e => { e.stopPropagation(); onOpenMetric(project.id, "live"); }}>
                    <span className="mr-1 text-xs font-normal text-muted-foreground md:hidden">上线</span>{live}
                  </button>
                </TableCell>
                <TableCell className="text-right tabular-nums max-md:row-start-2 max-md:pr-2">
                  <button type="button" className="py-1 hover:text-sky-700 hover:underline" title="查看待审或待核实记录"
                    aria-label={`${project.name} 待审或待核实 ${pending}`}
                    onClick={e => { e.stopPropagation(); onOpenMetric(project.id, "pending"); }}>
                    <span className="mr-1 text-xs text-muted-foreground md:hidden">待审或核实</span>{pending}
                  </button>
                </TableCell>
                <TableCell className="text-right tabular-nums max-md:col-start-3 max-md:row-start-3">
                  <button type="button" className="inline-flex items-center gap-1 py-1 text-slate-600 hover:text-sky-700 hover:underline"
                    aria-label={`${project.name} 执行中 ${running} 排队 ${queued}`} title="查看执行中和排队的任务"
                    onClick={e => { e.stopPropagation(); onOpenMetric(project.id, "running"); }}>
                    <span className="text-xs text-muted-foreground md:hidden">执行 / 排队</span>
                    {running > 0 && <LoaderCircle className="size-3.5 animate-spin text-sky-600" />}
                    {running} / {queued}
                  </button>
                </TableCell>
                <TableCell className="text-right tabular-nums max-md:col-start-3 max-md:row-start-2">
                  <span className="mr-1 text-xs text-muted-foreground md:hidden">待处理</span>
                  {attention > 0 ? (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onOpenProject(project.id, "attention");
                      }}
                      title="点击直接查看该项目需要处理的事项"
                      className="inline-flex items-center py-1 font-medium text-sky-700 hover:underline"
                    >
                      {attention}
                    </button>
                  ) : (
                    <span className="text-muted-foreground">—</span>
                  )}
                </TableCell>

                <TableCell className="text-right max-md:col-start-3 max-md:row-start-1" onClick={(e) => e.stopPropagation()}>
                  <div className="inline-flex items-center justify-end gap-1">
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => onPublish(project)}
                    >
                      <Send data-icon="inline-start" />
                      发外链
                    </Button>
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        render={
                          <Button
                            size="icon-sm"
                            variant="ghost"
                            aria-label={`${project.name} 更多操作`}
                          />
                        }
                      >
                        <MoreHorizontal className="size-4" />
                      </DropdownMenuTrigger>
                      <DropdownMenuContent align="end" className="w-60">
                        <DropdownMenuItem onClick={() => onOpenProject(project.id)}>
                          查看项目
                        </DropdownMenuItem>
                        <DropdownMenuItem onClick={() => onConfigAuto(project)}>
                          <CalendarClock />
                          {cloud ? "发布偏好" : "自动发 / 滴灌设置"}
                        </DropdownMenuItem>
                        {manualCandidates > 0 && (
                          <DropdownMenuItem onClick={() => onPublish(project, true)}>
                            <RotateCcw />
                            重试验证遇阻站点（{manualCandidates}）
                          </DropdownMenuItem>
                        )}
                        <DropdownMenuItem onClick={() => onEdit(project)}>
                          <Pencil />
                          编辑项目资料
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem variant="destructive" onClick={() => onDelete(project)}>
                          <Trash2 />
                          删除项目
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </div>
                </TableCell>
              </TableRow>
            );
          })}

          {!loading && filtered.length === 0 && (
            <TableRow>
              <TableCell colSpan={7} className="py-10 text-center text-sm text-muted-foreground">
                {projects.length === 0 ? "还没有项目" : <>没有匹配的项目
                  <button type="button" className="ml-2 text-sky-700 hover:underline" onClick={() => { setSearch(""); setFilter("all"); }}>清除筛选</button>
                </>}
              </TableCell>
            </TableRow>
          )}
        </TableBody>
      </Table>
    </section>
  );
}

/** 单项目工作台顶部面包屑旁的可搜索项目切换器 */
export function ProjectSwitcherMenu({
  projects,
  current,
  onSelect,
  onBackAll,
  onCreate,
}: {
  projects: ProjectWithCounts[];
  current: ProjectWithCounts;
  onSelect: (id: string) => void;
  onBackAll: () => void;
  onCreate: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const focusTimer = window.setTimeout(() => inputRef.current?.focus(), 0);
    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(
      (p) => p.name.toLowerCase().includes(q) || p.landingPageUrl.toLowerCase().includes(q),
    );
  }, [projects, search]);

  return (
    <div ref={rootRef} className="relative">
      <Button
        type="button"
        variant="outline"
        size="sm"
        aria-expanded={open}
        aria-label="切换项目"
        onClick={() => { if (!open) setSearch(""); setOpen(!open); }}
        className="h-8 max-w-60 gap-1.5 px-2.5 font-semibold"
      >
        <ProjectAvatar project={current} className="size-4" />
        <span className="truncate">{current.name}</span>
        <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
      </Button>

      {open && (
        <div
          role="dialog"
          aria-label="切换项目列表"
          className="absolute left-0 top-full z-50 mt-1.5 w-80 max-w-[calc(100vw-2rem)] rounded-xl border bg-popover p-1.5 text-popover-foreground shadow-lg"
        >
          <div className="relative p-1">
            <Search className="pointer-events-none absolute top-3.5 left-3 size-3.5 text-muted-foreground" />
            <Input
              ref={inputRef}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索项目名称或域名..."
              className="h-8 pl-8 pr-7 text-xs"
            />
            {search && (
              <button
                type="button"
                aria-label="清空"
                onClick={() => setSearch("")}
                className="absolute top-3 right-2.5 rounded p-0.5 text-muted-foreground hover:text-foreground"
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>

          <div className="mt-1 max-h-72 overflow-y-auto py-0.5">
            {filtered.map((p) => {
              const selected = p.id === current.id;
              const live = p.counts.live ?? 0;
              const attention = p.attentionCount ?? 0;
              const autoEnabled = Boolean(p.dailyQuota?.autoEnabled);
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => {
                    onSelect(p.id);
                    setOpen(false);
                  }}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition",
                    selected ? "bg-accent text-accent-foreground" : "hover:bg-muted/70",
                  )}
                >
                  <ProjectAvatar project={p} className="size-5" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate font-medium text-foreground">{p.name}</span>
                      {autoEnabled && (
                        <span className="shrink-0 rounded bg-emerald-500/10 px-1 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-400">
                          滴灌
                        </span>
                      )}
                    </div>
                    <p className="truncate font-mono text-[11px] text-muted-foreground">
                      {displayHost(p.landingPageUrl)}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1 tabular-nums">
                    <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                      上线 {live}
                    </span>
                    {attention > 0 && (
                      <span className="rounded bg-destructive/15 px-1.5 py-0.5 text-[11px] font-medium text-destructive">
                        {attention}
                      </span>
                    )}
                    {selected && <Check className="ml-0.5 size-3.5 text-primary" />}
                  </div>
                </button>
              );
            })}
            {filtered.length === 0 && (
              <p className="py-6 text-center text-xs text-muted-foreground">没有匹配的项目</p>
            )}
          </div>

          <div className="mt-1 flex items-center justify-between border-t pt-1.5">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-xs text-muted-foreground"
              onClick={() => {
                setOpen(false);
                onBackAll();
              }}
            >
              <ArrowLeft className="mr-1 size-3.5" />
              全部项目
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="h-7 px-2 text-xs"
              onClick={() => {
                setOpen(false);
                onCreate();
              }}
            >
              <Plus className="mr-1 size-3.5" />
              手动新建项目
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

/**
 * 顶栏全局项目作用域切换器（支持「全部项目（全局）」与任意单项目无缝切换 + 随时新建/管理项目）。
 */
export function GlobalProjectSwitcher({
  projects,
  current,
  loading = false,
  onSelect,
  onCreate,
  onManage,
}: {
  projects: ProjectWithCounts[];
  current: ProjectWithCounts | null;
  loading?: boolean;
  onSelect: (id: string | null) => void;
  onCreate: () => void;
  onManage?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const focusTimer = window.setTimeout(() => inputRef.current?.focus(), 0);
    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.clearTimeout(focusTimer);
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const summary = useMemo(() => summarizeProjects(projects), [projects]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(
      (p) => p.name.toLowerCase().includes(q) || p.landingPageUrl.toLowerCase().includes(q),
    );
  }, [projects, search]);

  return (
    <div ref={rootRef} className="min-w-0 sm:relative">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        ref={triggerRef}
        aria-haspopup="dialog"
        disabled={loading}
        aria-expanded={open}
        aria-label="切换全局或指定项目视角"
        title={loading ? "正在加载项目" : current?.name ?? "全部项目"}
        onClick={() => {
          if (!open) setSearch("");
          setOpen(!open);
        }}
        className="h-8 max-w-full gap-1 rounded-md px-1 text-slate-800 sm:gap-2 md:pl-0"
      >
        {current ? (
          <ProjectAvatar project={current} className="hidden size-4.5 sm:inline-flex" />
        ) : (
          <span className="hidden size-4 shrink-0 items-center justify-center text-slate-500 sm:flex">
            <Globe className="size-4" />
          </span>
        )}
        <span className="max-w-32 truncate text-[13px] lg:max-w-44">{loading ? "加载中…" : current?.name ?? "全部项目"}</span>
        <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
      </Button>

      {open && (
        <div
          role="dialog"
          aria-label="全局项目切换器"
          className="absolute top-full left-3 z-50 mt-1 flex max-h-[calc(100dvh-4rem)] w-80 max-w-[calc(100vw-1.5rem)] flex-col overflow-y-auto rounded-2xl sm:left-0 sm:mt-2 border border-[#dbe6f0] bg-white/98 p-2 text-popover-foreground shadow-[0_18px_42px_-16px_rgba(11,37,69,0.22)] backdrop-blur-md"
        >
          <div className="relative p-1">
            <Search className="pointer-events-none absolute top-3.5 left-3 size-3.5 text-muted-foreground" />
            <Input
              ref={inputRef}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索项目名称或域名..."
              className="h-8 pl-8 pr-7 text-xs"
            />
            {search && (
              <button
                type="button"
                aria-label="清空"
                onClick={() => setSearch("")}
                className="absolute top-3 right-2.5 rounded p-0.5 text-muted-foreground hover:text-foreground"
              >
                <X className="size-3.5" />
              </button>
            )}
          </div>

          <div className="mt-1 min-h-16 max-h-72 overflow-y-auto overscroll-contain py-0.5">
            {!search.trim() && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    onSelect(null);
                    setOpen(false);
                  }}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-lg px-2 py-2 text-left text-xs transition",
                    current === null ? "bg-accent text-accent-foreground" : "hover:bg-muted/70",
                  )}
                >
                  <span className="flex size-5 shrink-0 items-center justify-center rounded bg-primary text-primary-foreground">
                    <Globe className="size-3" />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium text-foreground">全部项目（全局）</p>
                    <p className="truncate text-[11px] text-muted-foreground tabular-nums">
                      共 {summary.total} 个项目 · 待审 {summary.pending}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1 tabular-nums">
                    <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                      上线 {summary.live}
                    </span>
                    {current === null && <Check className="ml-0.5 size-3.5 text-primary" />}
                  </div>
                </button>
                {projects.length > 0 && <div className="my-1.5 h-px bg-border" />}
              </>
            )}

            {filtered.map((p) => {
              const selected = current?.id === p.id;
              const live = p.counts.live ?? 0;
              const attention = p.attentionCount ?? 0;
              const autoEnabled = Boolean(p.dailyQuota?.autoEnabled);
              return (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => {
                    onSelect(p.id);
                    setOpen(false);
                  }}
                  className={cn(
                    "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition",
                    selected ? "bg-accent text-accent-foreground" : "hover:bg-muted/70",
                  )}
                >
                  <ProjectAvatar project={p} className="size-5" />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5">
                      <span className="truncate font-medium text-foreground">{p.name}</span>
                      {autoEnabled && (
                        <span className="shrink-0 rounded bg-emerald-500/10 px-1 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-400">
                          滴灌
                        </span>
                      )}
                    </div>
                    <p className="truncate font-mono text-[11px] text-muted-foreground">
                      {displayHost(p.landingPageUrl)}
                    </p>
                  </div>
                  <div className="flex shrink-0 items-center gap-1 tabular-nums">
                    <span className="rounded bg-emerald-500/10 px-1.5 py-0.5 text-[11px] font-medium text-emerald-700 dark:text-emerald-400">
                      上线 {live}
                    </span>
                    {attention > 0 && (
                      <span className="rounded bg-destructive/15 px-1.5 py-0.5 text-[11px] font-medium text-destructive">
                        {attention}
                      </span>
                    )}
                    {selected && <Check className="ml-0.5 size-3.5 text-primary" />}
                  </div>
                </button>
              );
            })}

            {filtered.length === 0 && (
              <p className="py-6 text-center text-xs text-muted-foreground">
                {projects.length === 0 ? "还没有项目，点击下方新建" : "没有匹配的项目"}
              </p>
            )}
          </div>

          <div className="mt-1 flex items-center justify-between border-t pt-1.5">
            {onManage ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="h-7 px-2 text-xs text-muted-foreground"
                onClick={() => {
                  setOpen(false);
                  onManage();
                }}
              >
                <FolderCog className="mr-1 size-3.5" />
                管理项目
              </Button>
            ) : (
              <span />
            )}
            <Button
              type="button"
              size="sm"
              className="h-7 px-2.5 text-xs"
              onClick={() => {
                setOpen(false);
                onCreate();
              }}
            >
              <Plus className="mr-1 size-3.5" />
              手动新建项目
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
