"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowRight, Check, ChevronDown, ChevronUp, Copy, Pickaxe, Send, Sparkles } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { CreateProjectActions } from "./project-prompt";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import {
  formatCost,
  isCloudSaasMode,
  jobDisplayTime,
  jobStatusLabels,
  query,
  relativeTime,
  shortDate,
  type DailyPublishPoint as LocalDailyPoint,
  type DailyPublishStats as LocalDailyStats,
  type AttentionPage,
  type Job,
  type ProjectWithCounts,
  type JobTrackMode,
  type Page,
  type SiteMetricsStatus,
  type SiteMinerStatus,
} from "./api";
import { ErrorNotice, useResource } from "./common";
import type { FeedFilterPreset } from "./project-views";

// 租户的自定义模型可能没有价格。空值表示费用未知，零表示已知无消耗。
type WithNullableCost<T> = Omit<T, "cost"> & { cost: number | null };
type DailyPublishPoint = WithNullableCost<LocalDailyPoint>;
type DailyPublishStats = Omit<LocalDailyStats, "daily" | "summary" | "byProject"> & {
  daily: DailyPublishPoint[];
  byProject: WithNullableCost<LocalDailyStats["byProject"][number]>[];
  summary: {
    [K in keyof LocalDailyStats["summary"]]: K extends `${string}Cost` ? number | null : LocalDailyStats["summary"][K]
  };
};

function reportCost(value: number | null | undefined) {
  return value == null ? "—" : formatCost(value, "¥0.00");
}

const RANGE_OPTIONS = [
  { value: 7, label: "近 7 天" },
  { value: 14, label: "近 14 天" },
  { value: 30, label: "近 30 天" },
  { value: 90, label: "近 90 天" },
] as const;

const NON_DOFOLLOW_RELS = ["nofollow", "ugc", "sponsored", "__none"];

function formatShortDay(dateStr: string) {
  return dateStr.slice(5).replace("-", "/");
}

function formatTokens(tokens: number) {
  if (!tokens) return "0";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(2)}M`;
  if (tokens >= 10_000) return `${(tokens / 10_000).toFixed(1)} 万`;
  return tokens.toLocaleString();
}

/** 计算美观的纵轴刻度上限（向上取整到 5 / 10 / 20 / 50 等整洁数字） */
function niceAxisMax(rawMax: number) {
  if (rawMax <= 4) return 4;
  if (rawMax <= 10) return Math.ceil(rawMax / 2) * 2;
  const magnitude = 10 ** Math.floor(Math.log10(rawMax));
  const normalized = rawMax / magnitude;
  const step = normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
  return Math.ceil(rawMax / ((step * magnitude) / 5)) * ((step * magnitude) / 5);
}

/**
 * 每日发布统计图表视图（三层清爽结构 + 全数字可点击钻取）：
 * - 第一层：今日已上线、当前待审池、近 N 天上线，已知单价时另列模型费用
 * - 第二层：左「每日趋势（图/表切换）」 + 右「实时动态流（刚上线 / 待处理）」
 * - 第三层：产出拆解（外链类型分布 + 各项目产出或待审转化） + 底部默认折叠的外链库挖链资产条
 */
export function DailyStatsView({
  mode,
  projectId = null,
  projectName,
  attentionCount = 0,
  projects = [],
  onOpenProjects,
  onOpenProgress,
  version,
  singleHeader = false,
  onCreateProject,
  onQuickPublish,
  onNotify,
  onOpenGlobalStats,
  onOpenGlobalFeed,
  onOpenFeed,
  onOpenJob,
  onOpenAttention,
  onSelectProject,
  onOpenPendingTracker,
}: {
  mode?: "project" | "global";
  projectId?: string | null;
  projectName?: string | null;
  projects?: ProjectWithCounts[];
  attentionCount?: number;
  onOpenProjects?: () => void;
  onOpenProgress?: () => void;
  version: number;
  singleHeader?: boolean;
  onCreateProject?: () => void;
  onQuickPublish?: () => void;
  onNotify?: (message: string) => void;
  onOpenGlobalStats?: () => void;
  onOpenGlobalFeed?: () => void;
  onOpenFeed?: (preset?: Omit<FeedFilterPreset, "seq">) => void;
  onOpenJob?: (jobId: string) => void;
  onOpenAttention?: () => void;
  onSelectProject?: (projectId: string) => void;
  onOpenPendingTracker?: (initialTrackMode?: JobTrackMode) => void;
}) {
  const effectiveMode: "project" | "global" = mode ?? (projectId ? "project" : "global");
  const [days, setDays] = useState<number>(14);
  const [trendTab, setTrendTab] = useState<"chart" | "table">("chart");
  const [feedTab, setFeedTab] = useState<"live" | "attention">("live");
  const [showFailed, setShowFailed] = useState(false);
  const [showCostLine, setShowCostLine] = useState(false);
  const [onlyPostedTypes, setOnlyPostedTypes] = useState(true);
  const [showEmptyTrend, setShowEmptyTrend] = useState(false);
  const [libraryExpanded, setLibraryExpanded] = useState(false);
  const [hoveredIdx, setHoveredIdx] = useState<number | null>(null);
  const [copiedReport, setCopiedReport] = useState(false);

  // 客户端获取本地时区偏移（例如东八区 -480），确保“今天/昨天”与本机日历完全一致
  const tzOffsetMinutes = useMemo(() => (typeof window === "undefined" ? -480 : new Date().getTimezoneOffset()), []);
  const effectiveProjectId = effectiveMode === "project" && projectId ? projectId : undefined;

  const statsRes = useResource<DailyPublishStats>(
    `stats/daily?${query({ days, projectId: effectiveProjectId, tzOffsetMinutes })}`,
    10_000,
    version,
  );
  const liveFeedRes = useResource<Page<Job>>(
    feedTab === "live"
      ? `jobs?${query({ kind: ["publish", "article"], projectId: effectiveProjectId, status: ["live"], sort: "live_recent", pageSize: 8 })}`
      : null,
    10_000,
    version,
  );
  const attentionFeedRes = useResource<AttentionPage>(
    feedTab === "attention"
      ? `jobs?${query({ projectId: effectiveProjectId, attention: "1", sort: "recent", pageSize: 8 })}`
      : null,
    10_000,
    version,
  );
  const cloud = isCloudSaasMode();
  const metricsRes = useResource<SiteMetricsStatus>(effectiveMode === "global" && !cloud ? "sites/metrics" : null, 15_000, version);
  const minerRes = useResource<SiteMinerStatus>(effectiveMode === "global" && !cloud ? "sites/miner" : null, 15_000, version);

  const data = statsRes.data;
  const daily = useMemo(() => data?.daily ?? [], [data?.daily]);
  const summary = data?.summary;
  const todayKey = daily.at(-1)?.date ?? "";
  const yesterdayKey = daily.length >= 2 ? daily[daily.length - 2].date : "";
  const startKey = daily[0]?.date ?? "";

  const openFeed = (preset?: Omit<FeedFilterPreset, "seq">) => {
    if (onOpenFeed) {
      onOpenFeed(preset);
      return;
    }
    onOpenGlobalFeed?.();
  };

  // 图表纵轴上限与刻度
  const maxVal = useMemo(() => {
    const raw = daily.reduce((acc, pt) => {
      const h = pt.live + pt.submitted + (showFailed ? pt.failed : 0);
      return Math.max(acc, h);
    }, 0);
    return niceAxisMax(raw);
  }, [daily, showFailed]);

  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((ratio) => Math.round(maxVal * ratio));
  const activePoint: DailyPublishPoint | null =
    hoveredIdx != null && daily[hoveredIdx]
      ? daily[hoveredIdx]
      : daily.at(-1) ?? null;

  // 倒序仅展示有活动的日期，避免 90 天视图出现大段空白行
  const activeRows = useMemo(
    () => [...daily].reverse().filter((pt) => pt.attempts > 0 || pt.tokens > 0 || pt.live + pt.submitted + pt.failed > 0),
    [daily],
  );

  const todayLive = summary?.todayLive ?? 0;
  const todayDofollow = summary?.todayDofollow ?? 0;
  const todayNonDofollow = Math.max(0, todayLive - todayDofollow);
  const deltaFromYesterday = summary ? summary.todayLive - summary.yesterdayLive : 0;

  const rangeLive = summary?.rangeLive ?? 0;
  const rangeDofollow = summary?.rangeDofollow ?? 0;
  const rangeNonDofollow = Math.max(0, rangeLive - rangeDofollow);
  const rangeDofollowPct = rangeLive > 0 ? Math.round((rangeDofollow / rangeLive) * 100) : 0;
  const avgDailyLive = (rangeLive / Math.max(1, days)).toFixed(1);

  const todayCost = summary?.todayCost;
  const rangeCost = summary?.rangeCost;
  const avgPerLive = todayLive > 0
    ? (todayCost == null ? null : todayCost / todayLive)
    : (rangeLive > 0 && rangeCost != null ? rangeCost / rangeLive : null);
  const avgDailyCost = rangeCost == null ? null : rangeCost / Math.max(1, days);

  const copyDailyReport = async () => {
    if (!data || !summary) return;
    const scopeTitle = effectiveMode === "project" && projectName ? `项目「${projectName}」` : "全项目合计";
    const lines = [
      `【SEO 外链战报 · ${todayKey}】（${scopeTitle}）`,
      `- 今日上线：${summary.todayLive} 条（dofollow ${summary.todayDofollow}，nofollow/其他 ${todayNonDofollow}，待审转正 ${summary.todayPromoted ?? 0}，较昨日 ${deltaFromYesterday >= 0 ? `+${deltaFromYesterday}` : deltaFromYesterday}，今日费用 ${reportCost(summary.todayCost)}）`,
      `- 当前待审池：${summary.pendingTotal ?? 0} 条（已提交待审 ${summary.pendingSubmitted ?? summary.pendingRechecking ?? 0} · 待核实 ${summary.pendingUncertain ?? 0}）`,
      `- 近 7 天上线：${summary.last7DaysLive} 条（待审转正 ${summary.promotedLast7Days ?? 0}，日均 ${(summary.last7DaysLive / 7).toFixed(1)} 条，近 7 天费用 ${reportCost(summary.last7DaysCost)}）`,
      `- 近 ${days} 天累计：上线 ${summary.rangeLive} 条（dofollow ${summary.rangeDofollow}，nofollow/其他 ${rangeNonDofollow}）· 待审 ${summary.rangeSubmitted} 条 · 成功率 ${summary.rangeSuccessRate}% · 消耗 ${formatTokens(summary.rangeTokens)} token · 费用 ${reportCost(summary.rangeCost)}`,
    ];
    if (effectiveMode === "global" && data.byProject?.length) {
      lines.push(
        `- 各项目近 ${days} 天上线：` +
          data.byProject.map((p) => `${p.projectName} ${p.live} 上线${p.submitted ? `+${p.submitted}待审` : ""}${p.cost != null && p.cost > 0 ? `(${formatCost(p.cost)})` : ""}`).join(" / "),
      );
    }
    const topTypes = (data.byLinkType ?? []).filter((t) => t.live + t.submitted > 0).slice(0, 5);
    if (topTypes.length) {
      lines.push(
        `- 主要外链类型：` +
          topTypes.map((t) => `${t.linkType} ${t.live} 上线${t.submitted ? `+${t.submitted}待审` : ""}`).join("，"),
      );
    }
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      setCopiedReport(true);
      window.setTimeout(() => setCopiedReport(false), 2000);
      onNotify?.(`已复制${effectiveMode === "project" && projectName ? `「${projectName}」` : "全局"}今日外链战报到剪贴板。`);
    } catch {
      onNotify?.("复制失败，请检查浏览器剪贴板权限。");
    }
  };

  const clickableText =
    "cursor-pointer rounded px-1 -mx-1 py-0.5 transition hover:bg-muted/70 hover:text-foreground";

  const running = projects.reduce((n, p) => n + (p.counts.running ?? 0), 0);
  const queued = projects.reduce((n, p) => n + (p.counts.queued ?? 0), 0);
  const hasProgress = running + queued > 0;
  // 全局接管由顶部横幅提示，项目内仅复用动态列表的精确汇总，避免把已丢失会话的任务计入。
  const handoffs = effectiveProjectId && !attentionFeedRes.error ? attentionFeedRes.data?.attentionSummary?.activeHuman : undefined;
  const showCost = todayCost != null || rangeCost != null;
  const showTrend = showEmptyTrend || activeRows.length > 0;
  const activeRangeLabel = RANGE_OPTIONS.find((opt) => opt.value === days)?.label ?? `近 ${days} 天`;

  return (
    <div className="flex flex-col gap-4">
      <ErrorNotice message={statsRes.error} />

      <section aria-label="发布概况" className="ws-surface rounded-2xl">
        <div className="flex min-w-0 items-center gap-2 border-b border-slate-100 px-2 py-2 sm:gap-3 sm:px-4">
          <h2 className="shrink-0 pl-1 text-sm font-semibold sm:pl-0" title="含文章阵地，已排除黑名单">
            {!singleHeader && projectName ? `${projectName} · 发布概况` : "发布概况"}
          </h2>
          <div className="ml-auto flex shrink-0 items-center gap-1">
            {!singleHeader && effectiveMode === "project" && onOpenGlobalStats && (
              <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={onOpenGlobalStats}>
                查看全站总览
                <ArrowRight data-icon="inline-end" />
              </Button>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger render={<Button size="sm" variant="ghost" className="h-7 gap-1 px-2 text-xs tabular-nums" />}>
                {activeRangeLabel}
                <ChevronDown className="size-3.5 text-muted-foreground" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-32">
                <DropdownMenuRadioGroup
                  value={String(days)}
                  onValueChange={(v) => {
                    const num = Number(v);
                    if (Number.isFinite(num) && num > 0) {
                      setDays(num);
                      setHoveredIdx(null);
                    }
                  }}
                >
                  {RANGE_OPTIONS.map((opt) => (
                    <DropdownMenuRadioItem key={opt.value} value={String(opt.value)}>
                      {opt.label}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
            <Button
              size="sm"
              variant="ghost"
              className="h-7 gap-1 px-2 text-xs max-sm:size-7 max-sm:p-0"
              aria-label={copiedReport ? "已复制" : "复制战报"}
              disabled={!summary}
              onClick={() => void copyDailyReport()}
              title={effectiveMode === "project" ? "复制当前项目外链战报" : "复制全站外链战报"}
            >
              {copiedReport ? <Check data-icon="inline-start" className="text-emerald-600" /> : <Copy data-icon="inline-start" />}
              <span className="hidden sm:inline">{copiedReport ? "已复制" : "复制战报"}</span>
            </Button>
            {effectiveMode === "project" && onQuickPublish ? (
              <Button size="sm" className="h-8 text-xs sm:ml-2" onClick={onQuickPublish}>
                <Send data-icon="inline-start" className="max-sm:hidden" />
                发外链
              </Button>
            ) : onCreateProject ? (
              <CreateProjectActions onManual={onCreateProject} />
            ) : null}
          </div>
        </div>
        <div className={cn("grid grid-cols-2 gap-px bg-slate-100", showCost ? "md:grid-cols-4" : "sm:grid-cols-3")}>
          {/* 卡 1：今日已上线 */}
          <div className="min-w-0 bg-card px-3 py-4 sm:px-4 lg:px-5">
            <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
              <span>今日已上线</span>
            </div>
            <div className="mt-2 flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <button
                type="button"
                onClick={() => openFeed({ statuses: ["live"], dateFrom: todayKey || undefined, dateTo: todayKey || undefined })}
                className="text-[25px] font-semibold leading-none sm:text-[28px] tracking-tight tabular-nums text-[#059669] transition hover:underline"
                title="查看今日全部已上线明细"
              >
                {summary ? todayLive : "—"}
              </button>
              {summary && (
                <button
                  type="button"
                  onClick={() =>
                    yesterdayKey
                      ? openFeed({ statuses: ["live"], dateFrom: yesterdayKey, dateTo: yesterdayKey })
                      : openFeed({ statuses: ["live"] })
                  }
                  className={cn(
                    "text-xs tabular-nums transition hover:underline",
                    deltaFromYesterday >= 0 ? "text-emerald-600" : "text-muted-foreground",
                  )}
                  title="查看昨日已上线明细"
                >
                  较昨日 {deltaFromYesterday >= 0 ? `+${deltaFromYesterday}` : deltaFromYesterday}
                </button>
              )}
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground tabular-nums">
              <button
                type="button"
                onClick={() =>
                  openFeed({
                    statuses: ["live"],
                    linkRels: ["dofollow"],
                    dateFrom: todayKey || undefined,
                    dateTo: todayKey || undefined,
                  })
                }
                className={clickableText}
              >
                dofollow <strong className="font-medium text-foreground">{todayDofollow}</strong>
              </button>
              <button
                type="button"
                onClick={() =>
                  openFeed({
                    statuses: ["live"],
                    linkRels: NON_DOFOLLOW_RELS,
                    dateFrom: todayKey || undefined,
                    dateTo: todayKey || undefined,
                  })
                }
                className={clickableText}
              >
                <span title="nofollow、ugc、sponsored 和属性待核实">其他</span> <strong className="font-medium text-foreground">{todayNonDofollow}</strong>
              </button>
            </div>
          </div>

          {/* 卡 2：当前待审池 */}
          <div className="min-w-0 bg-card px-3 py-4 sm:px-4 lg:px-5">
            <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
              <span>待审或待核实</span>
            </div>
            <div className="mt-2 flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <button
                type="button"
                onClick={() => onOpenPendingTracker?.("submitted")}
                className="text-[25px] font-semibold leading-none sm:text-[28px] tracking-tight tabular-nums text-[#d97706] transition hover:underline dark:text-amber-400"
                title="追踪待审池明细"
              >
                {summary?.pendingTotal ?? "—"}
              </button>
              {onOpenPendingTracker && (
                <button
                  type="button"
                  onClick={() => onOpenPendingTracker("submitted")}
                  className="inline-flex items-center gap-0.5 text-xs font-medium text-[#0284c7] hover:underline"
                >
                  追踪
                  <ArrowRight className="size-3" />
                </button>
              )}
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground tabular-nums">
              <button
                type="button"
                onClick={() => onOpenPendingTracker?.("submitted")}
                className={clickableText}
              >
                待审 <strong className="font-medium text-foreground">{summary ? (summary.pendingSubmitted ?? 0) : "—"}</strong>
              </button>
              <button
                type="button"
                onClick={() => onOpenPendingTracker?.("uncertain")}
                className={clickableText}
              >
                待核实 <strong className="font-medium text-foreground">{summary ? (summary.pendingUncertain ?? 0) : "—"}</strong>
              </button>
            </div>
          </div>

          {/* 卡 3：近 N 天上线 */}
          <div className={cn("min-w-0 bg-card px-3 py-4 sm:px-4 lg:px-5", !showCost && "col-span-2 sm:col-span-1")}>
            <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
              <span>近 {days} 天上线</span>
            </div>
            <div className="mt-2 flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <button
                type="button"
                onClick={() =>
                  openFeed({
                    statuses: ["live"],
                    dateFrom: startKey || undefined,
                    dateTo: todayKey || undefined,
                  })
                }
                className="text-[25px] font-semibold leading-none sm:text-[28px] tracking-tight tabular-nums text-[#0b0f17] transition hover:underline"
                title={`查看近 ${days} 天全部已上线明细`}
              >
                {summary ? rangeLive : "—"}
              </button>
              <span className="text-xs text-muted-foreground tabular-nums">日均 {avgDailyLive} 条</span>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground tabular-nums">
              <button
                type="button"
                onClick={() =>
                  openFeed({
                    statuses: ["live"],
                    linkRels: ["dofollow"],
                    dateFrom: startKey || undefined,
                    dateTo: todayKey || undefined,
                  })
                }
                className={clickableText}
              >
                dofollow <strong className="font-medium text-foreground">{rangeDofollow}</strong> ({rangeDofollowPct}%)
              </button>
              <button
                type="button"
                onClick={() =>
                  openFeed({
                    statuses: ["live"],
                    linkRels: NON_DOFOLLOW_RELS,
                    dateFrom: startKey || undefined,
                    dateTo: todayKey || undefined,
                  })
                }
                className={clickableText}
              >
                <span title="nofollow、ugc、sponsored 和属性待核实">其他</span> <strong className="font-medium text-foreground">{rangeNonDofollow}</strong>
              </button>
            </div>
          </div>

          {showCost && (
            <div className="min-w-0 bg-card px-3 py-4 sm:px-4 lg:px-5">
              <div className="flex items-center justify-between text-xs font-medium text-muted-foreground">
                <span>今日模型费用</span>
              </div>
              <div className="mt-2 flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <button
                  type="button"
                  onClick={() => openFeed({ dateFrom: todayKey || undefined, dateTo: todayKey || undefined })}
                  className="text-[25px] font-semibold leading-none sm:text-[28px] tracking-tight tabular-nums text-[#0b2545] transition hover:underline"
                  title="查看今日发布明细与单条费用"
                >
                  {reportCost(todayCost)}
                </button>
                <span className="text-xs text-muted-foreground tabular-nums">
                  {!todayLive && avgPerLive != null ? `近 ${days} 天单条` : "单条上线"} {reportCost(avgPerLive)}
                </span>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground tabular-nums">
                <button
                  type="button"
                  onClick={() => {
                    setTrendTab("chart");
                    setShowEmptyTrend(true);
                    setShowCostLine(true);
                  }}
                  className={cn(clickableText, "flex flex-wrap items-center gap-x-2 gap-y-1 text-left")}
                  title="在趋势图中叠加每日费用曲线"
                >
                  <span>近 {days} 天 <strong className="font-medium text-foreground">{reportCost(rangeCost)}</strong></span>
                  <span>日均 {reportCost(avgDailyCost)}</span>
                </button>
              </div>
            </div>
          )}
        </div>
        {onOpenProjects && projects.length > 0 && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-b-2xl border-t border-slate-100 bg-slate-50/50 px-3 py-2 text-xs text-slate-600 tabular-nums sm:px-5">
            {(!hasProgress && projects.length > 1) ? <span>共 {projects.length} 个项目</span> : <button
              type="button"
              onClick={onOpenProgress ?? onOpenProjects}
              className="inline-flex items-center gap-1.5 py-1 hover:text-sky-700 hover:underline"
              title="查看发布任务"
            >
              {hasProgress ? `执行中 ${running} · 排队 ${queued}` : "查看发布任务"}
              <ArrowRight className="size-3" />
            </button>}
            {onOpenAttention && (
              <button type="button" onClick={onOpenAttention} className="inline-flex items-center gap-1.5 py-1 hover:text-sky-700 hover:underline"
                title="查看需要接管、补充资料或核实结果的任务">
                {handoffs != null && handoffs > 0 && <span className="font-medium text-amber-700">{handoffs} 项等你接管 · </span>}
                待处理 {attentionCount} <ArrowRight className="size-3" />
              </button>
            )}
            {effectiveMode === "global" && !hasProgress && (
              <button type="button" onClick={onQuickPublish ?? onOpenProjects} className="ml-auto py-1 font-medium text-sky-700 hover:underline">
                {onQuickPublish ? "发外链" : "选择项目发布"}
              </button>
            )}
          </div>
        )}
      </section>

      {!showTrend && summary && (
        <button type="button" onClick={() => setShowEmptyTrend(true)} className="text-left text-xs text-muted-foreground hover:underline">
          近 {days} 天暂无发布活动 · 展开趋势图
        </button>
      )}
      {/* 第二层：主视角双栏 — 左 2/3 每日趋势（图表/明细切换） + 右 1/3 实时动态流 */}
      <div className="grid gap-4 lg:grid-cols-12">
        {showTrend && <section onMouseLeave={() => setHoveredIdx(null)} className="ws-surface min-w-0 rounded-2xl p-3 sm:p-4 lg:col-span-8">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-3">
              <div className="flex rounded-full border border-[#e2e8f0] bg-[#f2f6fb] p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setTrendTab("chart")}
                  className={cn(
                    "rounded-full px-3 py-0.5 transition",
                    trendTab === "chart" ? "bg-white font-semibold text-[#0b0f17] shadow-xs" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  趋势图
                </button>
                <button
                  type="button"
                  onClick={() => setTrendTab("table")}
                  className={cn(
                    "rounded-full px-3 py-0.5 transition",
                    trendTab === "table" ? "bg-white font-semibold text-[#0b0f17] shadow-xs" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  每日明细
                </button>
              </div>

              {trendTab === "chart" && (
                <div className="flex flex-wrap items-center gap-2 text-xs sm:gap-3">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="size-2.5 rounded-xs bg-emerald-500" />
                    已上线
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="size-2.5 rounded-xs bg-amber-400" />
                    待审核
                  </span>
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-muted-foreground">
                    <input
                      type="checkbox"
                      checked={showFailed}
                      onChange={(e) => setShowFailed(e.target.checked)}
                      className="accent-slate-500"
                    />
                    未成功
                  </label>
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-muted-foreground">
                    <input
                      type="checkbox"
                      checked={showCostLine}
                      onChange={(e) => setShowCostLine(e.target.checked)}
                      className="accent-indigo-500"
                    />
                    费用曲线
                  </label>
                </div>
              )}
            </div>

            {trendTab === "chart" && activePoint && (
              <div className="flex flex-wrap items-center gap-1.5 rounded-lg bg-muted/60 px-2.5 py-1 text-xs tabular-nums">
                <button
                  type="button"
                  onClick={() => openFeed({ dateFrom: activePoint.date, dateTo: activePoint.date })}
                  className="font-medium hover:underline"
                  title="查看该日全部动态"
                >
                  <span className="hidden sm:inline">{activePoint.date}{activePoint.date === todayKey ? "（今天）" : ""}</span>
                  <span className="sm:hidden">{activePoint.date === todayKey ? "今天" : activePoint.date.slice(5)}</span>
                </button>
                <span>·</span>
                <button
                  type="button"
                  onClick={() => openFeed({ statuses: ["live"], dateFrom: activePoint.date, dateTo: activePoint.date })}
                  className="font-medium text-emerald-600 hover:underline"
                >
                  上线 {activePoint.live}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    openFeed({
                      statuses: ["live"],
                      linkRels: ["dofollow"],
                      dateFrom: activePoint.date,
                      dateTo: activePoint.date,
                    })
                  }
                  className="text-muted-foreground hover:text-foreground hover:underline"
                >
                  dofollow {activePoint.dofollow}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    openFeed({
                      statuses: ["submitted", "uncertain"],
                      dateFrom: activePoint.date,
                      dateTo: activePoint.date,
                    })
                  }
                  className="text-amber-600 hover:underline"
                >
                  待审 {activePoint.submitted}
                </button>
                {activePoint.cost != null && <span className="font-medium text-indigo-600 dark:text-indigo-400">
                  {reportCost(activePoint.cost)}
                </span>}
              </div>
            )}

            {trendTab === "table" && (
              <span className="text-xs text-muted-foreground">共 {activeRows.length} 个活跃日（点击数字看当日明细）</span>
            )}
          </div>

          {trendTab === "chart" ? (
            <DailyBarChart
              daily={daily}
              maxVal={maxVal}
              yTicks={yTicks}
              showFailed={showFailed}
              showCostLine={showCostLine}
              todayKey={todayKey}
              hoveredIdx={hoveredIdx}
              onHover={setHoveredIdx}
              onSelectDay={(date) => openFeed({ dateFrom: date, dateTo: date })}
            />
          ) : (
            <div className="max-h-64 overflow-y-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>日期</TableHead>
                    <TableHead className="text-right">已上线</TableHead>
                    <TableHead className="text-right">待审转正</TableHead>
                    <TableHead className="text-right">dofollow</TableHead>
                    <TableHead className="text-right">待审核</TableHead>
                    <TableHead className="text-right">未成功</TableHead>
                    <TableHead className="text-right">成功率</TableHead>
                    <TableHead className="text-right">费用</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {activeRows.map((pt) => {
                    const rate = pt.attempts ? Math.round(((pt.live + pt.submitted) / pt.attempts) * 100) : 0;
                    return (
                      <TableRow key={pt.date}>
                        <TableCell className="font-mono text-xs">
                          <button
                            type="button"
                            onClick={() => openFeed({ dateFrom: pt.date, dateTo: pt.date })}
                            className="hover:underline"
                          >
                            {pt.date}
                          </button>
                          {pt.date === todayKey && <Badge variant="secondary" className="ml-1.5 text-[10px]">今天</Badge>}
                        </TableCell>
                        <TableCell className="text-right font-medium tabular-nums text-emerald-600">
                          <button
                            type="button"
                            onClick={() => openFeed({ statuses: ["live"], dateFrom: pt.date, dateTo: pt.date })}
                            className="hover:underline"
                          >
                            {pt.live}
                          </button>
                        </TableCell>
                        <TableCell className="text-right tabular-nums text-xs text-teal-600">
                          <button
                            type="button"
                            onClick={() => onOpenPendingTracker?.("promoted")}
                            className="hover:underline"
                          >
                            {pt.promoted ?? 0}
                          </button>
                        </TableCell>
                        <TableCell className="text-right tabular-nums text-xs">
                          <button
                            type="button"
                            onClick={() =>
                              openFeed({
                                statuses: ["live"],
                                linkRels: ["dofollow"],
                                dateFrom: pt.date,
                                dateTo: pt.date,
                              })
                            }
                            className="hover:underline"
                          >
                            {pt.dofollow}
                          </button>
                        </TableCell>
                        <TableCell className="text-right tabular-nums text-xs text-amber-600">
                          <button
                            type="button"
                            onClick={() =>
                              openFeed({
                                statuses: ["submitted", "uncertain"],
                                dateFrom: pt.date,
                                dateTo: pt.date,
                              })
                            }
                            className="hover:underline"
                          >
                            {pt.submitted}
                          </button>
                        </TableCell>
                        <TableCell className="text-right tabular-nums text-xs text-muted-foreground">
                          <button
                            type="button"
                            onClick={() =>
                              openFeed({
                                statuses: ["blocked", "failed"],
                                dateFrom: pt.date,
                                dateTo: pt.date,
                              })
                            }
                            className="hover:underline"
                          >
                            {pt.failed}
                          </button>
                        </TableCell>
                        <TableCell className="text-right tabular-nums text-xs">{rate}%</TableCell>
                        <TableCell className="text-right font-mono text-xs tabular-nums text-indigo-600 dark:text-indigo-400">
                          {reportCost(pt.cost)}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                  {!activeRows.length && (
                    <TableRow>
                      <TableCell colSpan={8} className="py-8 text-center text-xs text-muted-foreground">
                        近 {days} 天暂无发布明细
                      </TableCell>
                    </TableRow>
                  )}
                </TableBody>
              </Table>
            </div>
          )}
        </section>}

        {/* 右 1/3：实时动态流（刚上线 / 待处理） */}
        <section className={cn("ws-surface flex min-w-0 flex-col justify-between rounded-2xl p-4 sm:p-5", showTrend ? "lg:col-span-4" : "lg:col-span-12")}>
          <div className="min-h-0 flex-1">
            <div className="mb-3 flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5">
                <Sparkles className="size-3.5 text-[#0284c7]" />
                <h3 className="text-sm font-semibold text-[#0b0f17]">最新动态</h3>
              </div>
              <div className="flex rounded-full border border-[#e2e8f0] bg-[#f2f6fb] p-0.5 text-xs">
                <button
                  type="button"
                  onClick={() => setFeedTab("live")}
                  className={cn(
                    "rounded-full px-2.5 py-0.5 transition",
                    feedTab === "live" ? "bg-white font-semibold text-[#0b0f17] shadow-xs" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  刚上线
                </button>
                <button
                  type="button"
                  onClick={() => setFeedTab("attention")}
                  className={cn(
                    "rounded-full px-2.5 py-0.5 transition",
                    feedTab === "attention" ? "bg-white font-semibold text-[#0b0f17] shadow-xs" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  待处理
                </button>
              </div>
            </div>

            {(() => {
              const activeRes = feedTab === "live" ? liveFeedRes : attentionFeedRes;
              const rows = activeRes.data?.records ?? [];
              if (activeRes.error) {
                return <p className="py-6 text-center text-xs text-destructive">{activeRes.error}</p>;
              }
              if (!activeRes.data) {
                return <p className="py-8 text-center text-xs text-muted-foreground">加载最新动态中…</p>;
              }
              if (!rows.length) {
                return (
                  <p className="py-8 text-center text-xs text-muted-foreground">
                    {feedTab === "live" ? "暂无已上线记录" : "当前没有待处理任务"}
                  </p>
                );
              }
              return (
                <div className="flex max-h-60 flex-col divide-y overflow-y-auto pr-0.5">
                  {rows.map((job) => {
                    const ts = jobDisplayTime(job);
                    const relLabel = job.linkRel && job.linkRel !== "unknown" ? job.linkRel : null;
                    return (
                      <button
                        key={job.id}
                        type="button"
                        onClick={() => onOpenJob?.(job.id)}
                        className="flex flex-col gap-1 py-2 text-left transition first:pt-0 last:pb-0 hover:bg-muted/40 rounded px-1.5 -mx-1.5"
                      >
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="truncate font-medium text-foreground">{job.sourceHost}</span>
                          <span className="shrink-0 text-[11px] text-muted-foreground tabular-nums">
                            {relativeTime(ts)}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                          {effectiveMode === "global" && job.projectName && (
                            <span className="max-w-28 truncate rounded bg-muted px-1.5 py-0.5 text-muted-foreground">
                              {job.projectName}
                            </span>
                          )}
                          {feedTab === "live" ? (
                            <span
                              className={cn(
                                "rounded px-1.5 py-0.5 font-medium",
                                relLabel === "dofollow"
                                  ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                                  : "bg-muted text-muted-foreground",
                              )}
                            >
                              {relLabel ?? "已上线"}
                            </span>
                          ) : (
                            <span className="rounded bg-destructive/10 px-1.5 py-0.5 text-destructive">
                              {jobStatusLabels[job.status] ?? job.status}
                            </span>
                          )}
                          {job.siteLinkType && (
                            <span className="truncate text-muted-foreground">{job.siteLinkType}</span>
                          )}
                        </div>
                        {feedTab === "attention" && (job.reason || job.stage) && (
                          <p className="line-clamp-1 text-[11px] text-muted-foreground">
                            {job.reason ?? job.stage}
                          </p>
                        )}
                      </button>
                    );
                  })}
                </div>
              );
            })()}
          </div>

          <div className="mt-3 flex items-center justify-between border-t pt-2.5 text-xs">
            <span className="text-muted-foreground">点击条目查看截图与详情</span>
            {feedTab === "live" ? (
              <button
                type="button"
                onClick={() => openFeed({ statuses: ["live"] })}
                className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
              >
                全部已上线
                <ArrowRight className="size-3" />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => (onOpenAttention ? onOpenAttention() : openFeed({ statuses: ["blocked", "failed", "needs_human"] }))}
                className="inline-flex items-center gap-1 font-medium text-primary hover:underline"
              >
                前往待处理
                <ArrowRight className="size-3" />
              </button>
            )}
          </div>
        </section>
      </div>

      <details className="group rounded-2xl border border-slate-200 bg-white">
        <summary className="cursor-pointer px-4 py-3 text-sm font-medium">
          近 {days} 天外链类型与{effectiveMode === "global" ? "项目产出" : "审核转正"}分析
          {todayCost == null && rangeCost == null && <span className="ml-2 text-xs text-muted-foreground">模型费用暂未提供</span>}
        </summary>
      <div className="grid gap-4 p-2 lg:grid-cols-2">
        {/* 左栏：近 N 天外链类型分布（默认仅展示有上线/待审的类型，数字均可点钻取） */}
        <section className="ws-surface min-w-0 rounded-2xl p-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-medium">近 {days} 天外链类型分布</h3>
            <label className="flex cursor-pointer items-center gap-1.5 text-xs text-muted-foreground">
              <input
                type="checkbox"
                checked={onlyPostedTypes}
                onChange={(e) => setOnlyPostedTypes(e.target.checked)}
              />
              仅看有上线/待审
            </label>
          </div>
          {(() => {
            const rawList = data?.byLinkType ?? [];
            const list = onlyPostedTypes ? rawList.filter((item) => item.live + item.submitted > 0) : rawList;
            const totalLive = summary?.rangeLive ?? 0;
            if (!list.length) {
              return <p className="py-8 text-center text-xs text-muted-foreground">近 {days} 天暂无外链类型记录</p>;
            }
            return (
              <div className="flex max-h-72 flex-col gap-3 overflow-y-auto pr-1">
                {list.map((item) => {
                  const total = item.live + item.submitted + item.failed;
                  const livePct = total ? Math.round((item.live / total) * 100) : 0;
                  const subPct = total ? Math.round((item.submitted / total) * 100) : 0;
                  const shareOfLive = totalLive > 0 && item.live > 0 ? Math.round((item.live / totalLive) * 100) : 0;
                  const typeKey = item.linkType === "未分类" ? "__none" : item.linkType;
                  return (
                    <div key={item.linkType} className="flex flex-col gap-1.5">
                      <div className="flex items-center justify-between gap-2 text-sm">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() =>
                              openFeed({
                                linkTypes: [typeKey],
                                dateFrom: startKey || undefined,
                                dateTo: todayKey || undefined,
                              })
                            }
                            className="truncate font-medium hover:underline"
                          >
                            {item.linkType}
                          </button>
                          {shareOfLive > 0 && (
                            <Badge variant="secondary" className="px-1.5 py-0 text-[10px] font-normal tabular-nums">
                              占上线 {shareOfLive}%
                            </Badge>
                          )}
                        </div>
                        <span className="flex shrink-0 items-center gap-1.5 text-xs tabular-nums text-muted-foreground">
                          <button
                            type="button"
                            onClick={() =>
                              openFeed({
                                statuses: ["live"],
                                linkTypes: [typeKey],
                                dateFrom: startKey || undefined,
                                dateTo: todayKey || undefined,
                              })
                            }
                            className="hover:underline"
                          >
                            <strong className="text-emerald-600">{item.live}</strong> 上线
                          </button>
                          <span>·</span>
                          <button
                            type="button"
                            onClick={() =>
                              openFeed({
                                statuses: ["live"],
                                linkRels: ["dofollow"],
                                linkTypes: [typeKey],
                                dateFrom: startKey || undefined,
                                dateTo: todayKey || undefined,
                              })
                            }
                            className="hover:text-foreground hover:underline"
                          >
                            {item.dofollow} dofollow
                          </button>
                          <span>·</span>
                          <button
                            type="button"
                            onClick={() =>
                              openFeed({
                                statuses: ["submitted", "uncertain"],
                                linkTypes: [typeKey],
                                dateFrom: startKey || undefined,
                                dateTo: todayKey || undefined,
                              })
                            }
                            className="hover:text-foreground hover:underline"
                          >
                            {item.submitted} 待审
                          </button>
                        </span>
                      </div>
                      <div className="flex h-2 w-full overflow-hidden rounded-full bg-muted">
                        {livePct > 0 && <div className="bg-emerald-500" style={{ width: `${livePct}%` }} />}
                        {subPct > 0 && <div className="bg-amber-400" style={{ width: `${subPct}%` }} />}
                      </div>
                      <div className="flex justify-between text-[11px] text-muted-foreground tabular-nums">
                        <span>总处理 {total} 条 · 成功率 {total ? Math.round(((item.live + item.submitted) / total) * 100) : 0}%</span>
                        <button
                          type="button"
                          onClick={() =>
                            openFeed({
                              statuses: ["blocked", "failed"],
                              linkTypes: [typeKey],
                              dateFrom: startKey || undefined,
                              dateTo: todayKey || undefined,
                            })
                          }
                          className="hover:text-foreground hover:underline"
                        >
                          未成功 {item.failed} 条
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            );
          })()}
        </section>

        {/* 右栏：全局展示各项目产出；单项目展示待审转化概况 */}
        {effectiveMode === "global" ? (
          <section className="ws-surface min-w-0 rounded-2xl p-5">
            <div className="mb-3 flex items-center justify-between">
              <h3 className="text-sm font-medium">近 {days} 天各项目产出</h3>
              {onSelectProject && <span className="text-[11px] text-muted-foreground">点击项目切换单项目统计</span>}
            </div>
            {data?.byProject.length ? (
              <div className="flex max-h-72 flex-col gap-2 overflow-y-auto pr-1">
                {data.byProject.map((item) => {
                  const total = item.live + item.submitted + item.failed;
                  const livePct = total ? Math.round((item.live / total) * 100) : 0;
                  const subPct = total ? Math.round((item.submitted / total) * 100) : 0;
                  const dofollowPct = item.live > 0 ? Math.round((item.dofollow / item.live) * 100) : 0;
                  const clickable = Boolean(onSelectProject && item.projectId !== "__article__");
                  return (
                    <div
                      key={item.projectId}
                      role={clickable ? "button" : undefined}
                      tabIndex={clickable ? 0 : undefined}
                      onClick={() => clickable && onSelectProject?.(item.projectId)}
                      onKeyDown={(e) => {
                        if (clickable && (e.key === "Enter" || e.key === " ")) {
                          e.preventDefault();
                          onSelectProject?.(item.projectId);
                        }
                      }}
                      className={cn(
                        "flex flex-col gap-1.5 rounded-lg p-2 transition",
                        clickable && "cursor-pointer hover:bg-muted/50",
                      )}
                    >
                      <div className="flex items-center justify-between gap-2 text-sm">
                        <span className="flex min-w-0 items-center gap-1 truncate font-medium">
                          <span className="truncate">{item.projectName}</span>
                          {clickable && <ArrowRight className="size-3 shrink-0 text-muted-foreground" />}
                        </span>
                        <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                          <strong className="text-emerald-600">{item.live}</strong> 上线
                          {item.live > 0 ? ` (${dofollowPct}% dofollow)` : ""} · {item.submitted} 待审 ·{" "}
                          <strong className="font-medium text-foreground">{reportCost(item.cost)}</strong>
                        </span>
                      </div>
                      <div className="flex h-2 w-full overflow-hidden rounded-full bg-muted">
                        {livePct > 0 && <div className="bg-emerald-500" style={{ width: `${livePct}%` }} />}
                        {subPct > 0 && <div className="bg-amber-400" style={{ width: `${subPct}%` }} />}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
              <p className="py-8 text-center text-xs text-muted-foreground">近 {days} 天暂无发布记录</p>
            )}
          </section>
        ) : (
          <section className="ws-surface flex min-w-0 flex-col justify-between rounded-2xl p-5">
            <div>
              <div className="mb-3 flex items-center justify-between gap-2">
                <h3 className="text-sm font-medium">待审转化概况</h3>
              </div>
              <div className="grid grid-cols-2 gap-2.5">
                <button
                  type="button"
                  onClick={() => onOpenPendingTracker?.("promoted")}
                  className="rounded-lg border bg-muted/20 p-3 text-left transition hover:border-primary/40 hover:bg-muted/40"
                >
                  <p className="text-xs text-muted-foreground">近 7 天待审转正</p>
                  <p className="mt-1 text-xl font-semibold text-emerald-600 tabular-nums">
                    {summary?.promotedLast7Days ?? 0}
                  </p>
                  <p className="mt-0.5 text-[11px] text-muted-foreground tabular-nums">
                    近 {days} 天转正 {summary?.rangePromoted ?? 0} 条
                  </p>
                </button>
                <div className="rounded-lg border bg-muted/20 p-3">
                  <p className="text-xs text-muted-foreground">平均审核等待耗时</p>
                  <p className="mt-1 text-xl font-semibold tabular-nums">
                    {summary?.avgPromoteHours != null ? `${summary.avgPromoteHours}h` : "—"}
                  </p>
                  <p className="mt-0.5 text-[11px] text-muted-foreground">
                    {summary?.avgPromoteHours != null ? `基于近 ${days} 天转正记录` : "近区间暂无待审转正样本"}
                  </p>
                </div>
              </div>
            </div>
            {onOpenPendingTracker && (
              <div className="mt-3 flex flex-wrap items-center justify-end gap-2 border-t pt-3">
                <Button size="sm" variant="outline" onClick={() => onOpenPendingTracker("submitted")}>
                  已提交待审
                </Button>
                <Button size="sm" variant="outline" onClick={() => onOpenPendingTracker("uncertain")}>
                  待核实
                </Button>
                <Button size="sm" onClick={() => onOpenPendingTracker("promoted")}>
                  查看待审转正记录
                  <ArrowRight data-icon="inline-end" />
                </Button>
              </div>
            )}
          </section>
        )}
      </div>

      </details>

      {/* 底部：外链库资产与自动挖链（默认收起成一行紧凑摘要条，点击可展开完整详情） */}
      {effectiveMode === "global" && (
        <LibraryGrowthStatsSection
          metrics={metricsRes.data ?? null}
          miner={minerRes.data ?? null}
          expanded={libraryExpanded}
          onToggle={() => setLibraryExpanded((v) => !v)}
        />
      )}
    </div>
  );
}

/** 外链库自动挖链与权重补全统计模块（默认收起为摘要条，按需展开详情） */
function LibraryGrowthStatsSection({
  metrics,
  miner,
  expanded,
  onToggle,
}: {
  metrics: SiteMetricsStatus | null;
  miner: SiteMinerStatus | null;
  expanded: boolean;
  onToggle: () => void;
}) {
  const mStats = metrics?.stats;
  const gStats = miner?.stats;
  const coveragePct = mStats && mStats.total > 0 ? Math.round((mStats.enriched / mStats.total) * 100) : 0;
  const buckets = mStats?.asBuckets;
  const totalForBar = Math.max(1, mStats?.total ?? 0);
  const bucketRows = buckets
    ? [
        { label: "权重 50+（高权重）", count: buckets.as50Plus, tone: "bg-emerald-500" },
        { label: "权重 30–49（优质）", count: buckets.as30To49, tone: "bg-teal-500" },
        { label: "权重 15–29（中等）", count: buckets.as15To29, tone: "bg-sky-500" },
        { label: "权重 0–14（偏低）", count: buckets.asUnder15, tone: "bg-slate-400" },
        { label: "待补全权重", count: buckets.unknown, tone: "bg-muted-foreground/25" },
      ]
    : [];
  const history = gStats?.dailyHistory ?? [];

  return (
    <section className="rounded-xl border bg-card px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-3 text-xs">
          <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
            <Pickaxe className="size-3.5 text-primary" />
            外链库资产与自动挖链
          </span>
          <span className="text-muted-foreground tabular-nums">
            高权站 (权重≥30) <strong className="font-medium text-emerald-600">{mStats?.highAuthority.toLocaleString() ?? "…"}</strong>
          </span>
          <span className="text-muted-foreground">·</span>
          <span className="text-muted-foreground tabular-nums">
            今日新挖 <strong className="font-medium text-foreground">+{miner?.daily.sitesPromoted ?? 0}</strong>
          </span>
          <span className="text-muted-foreground">·</span>
          <span className="text-muted-foreground tabular-nums">
            权重覆盖 <strong className="font-medium text-foreground">{mStats ? `${coveragePct}%` : "…"}</strong>
          </span>
        </div>

        <Button size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={onToggle}>
          {expanded ? "收起详情" : "展开详情"}
          {expanded ? <ChevronUp className="ml-1 size-3.5" /> : <ChevronDown className="ml-1 size-3.5" />}
        </Button>
      </div>

      {expanded && (
        <div className="mt-4 flex flex-col gap-4 border-t pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground tabular-nums">
            <span>
              挖链状态：{miner?.running ? "运行中" : miner?.pausedKind ? "已暂停" : "空闲"}
              {miner?.lastRunAt ? ` · 最近 ${shortDate(miner.lastRunAt)}` : ""}
            </span>
            <span>
              权重补全：{metrics?.running ? "运行中" : metrics?.pausedKind ? "已暂停" : "空闲"}
              {metrics?.lastBatchAt ? ` · 最近 ${shortDate(metrics.lastBatchAt)}` : ""}
            </span>
          </div>

          <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
            <div className="rounded-lg border bg-muted/20 p-3">
              <p className="text-xs text-muted-foreground">自动挖链累计入库</p>
              <p className="mt-1 text-2xl font-semibold text-emerald-600 tabular-nums">
                {gStats?.promotedTotal.toLocaleString() ?? "…"}
              </p>
              <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                今日新入库 {miner?.daily.sitesPromoted ?? 0} · 交集候选 {gStats?.intersectionHosts.toLocaleString() ?? 0}
              </p>
            </div>
            <div className="rounded-lg border bg-muted/20 p-3">
              <p className="text-xs text-muted-foreground">独立产品种子池</p>
              <p className="mt-1 text-2xl font-semibold tabular-nums">
                {gStats?.totalSeeds.toLocaleString() ?? "…"}
              </p>
              <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                已反查 {gStats?.minedSeeds ?? 0} · 今日 {miner?.daily.seedsMined ?? 0}/{miner?.config.dailySeedLimit ?? 20}
              </p>
            </div>
            <div className="rounded-lg border bg-muted/20 p-3">
              <p className="text-xs text-muted-foreground">权重 / 流量覆盖率</p>
              <p className="mt-1 text-2xl font-semibold tabular-nums">
                {mStats ? `${coveragePct}%` : "…"}
              </p>
              <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                已补全 {mStats?.enriched.toLocaleString() ?? 0}/{mStats?.total.toLocaleString() ?? 0} · 今日 {metrics?.daily.processed ?? 0}/{metrics?.config.dailyLimit ?? 1500}
              </p>
            </div>
            <div className="rounded-lg border bg-muted/20 p-3">
              <p className="text-xs text-muted-foreground">全库高权站 (权重 ≥ 30)</p>
              <p className="mt-1 text-2xl font-semibold text-emerald-600 tabular-nums">
                {mStats?.highAuthority.toLocaleString() ?? "…"}
              </p>
              <p className="mt-1 text-xs text-muted-foreground tabular-nums">
                异常提示 {mStats?.flagged.toLocaleString() ?? 0} · 累计反链源 {gStats?.uniqueReferrers.toLocaleString() ?? 0}
              </p>
            </div>
          </div>

          <div className="grid gap-4 lg:grid-cols-2">
            <div className="rounded-lg border p-3">
              <div className="mb-3 flex items-center justify-between">
                <h4 className="text-xs font-medium">全库权重分布</h4>
                <span className="text-[11px] text-muted-foreground tabular-nums">
                  已排除黑名单，共 {mStats?.total.toLocaleString() ?? 0} 站
                </span>
              </div>
              <div className="flex flex-col gap-2.5">
                {bucketRows.map((row) => {
                  const pct = Math.round((row.count / totalForBar) * 1000) / 10;
                  return (
                    <div key={row.label} className="flex flex-col gap-1">
                      <div className="flex items-center justify-between text-xs tabular-nums">
                        <span>{row.label}</span>
                        <span className="text-muted-foreground">
                          {row.count.toLocaleString()} 站 ({pct}%)
                        </span>
                      </div>
                      <div className="h-2 w-full overflow-hidden rounded-full bg-muted">
                        <div className={cn("h-full rounded-full transition-all", row.tone)} style={{ width: `${Math.min(100, pct)}%` }} />
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="rounded-lg border p-3">
              <div className="mb-2 flex items-center justify-between">
                <h4 className="text-xs font-medium">近 14 天自动挖链每日明细</h4>
                <span className="text-[11px] text-muted-foreground tabular-nums">
                  门槛：≥{miner?.config.minSeedCount ?? 3} 家共引 · 权重≥{miner?.config.minAuthorityScore ?? 10}
                </span>
              </div>
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="h-8 text-xs">日期</TableHead>
                      <TableHead className="h-8 text-right text-xs">新增种子</TableHead>
                      <TableHead className="h-8 text-right text-xs">已反查种子</TableHead>
                      <TableHead className="h-8 text-right text-xs">新挖入库</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {history.map((row) => (
                      <TableRow key={row.date}>
                        <TableCell className="py-1.5 text-xs tabular-nums">{row.date}</TableCell>
                        <TableCell className="py-1.5 text-right text-xs tabular-nums">{row.seedsAdded}</TableCell>
                        <TableCell className="py-1.5 text-right text-xs tabular-nums">{row.seedsMined}</TableCell>
                        <TableCell className="py-1.5 text-right text-xs font-medium text-emerald-600 tabular-nums">
                          {row.sitesPromoted > 0 ? `+${row.sitesPromoted}` : "0"}
                        </TableCell>
                      </TableRow>
                    ))}
                    {!history.length && (
                      <TableRow>
                        <TableCell colSpan={4} className="py-6 text-center text-xs text-muted-foreground">
                          暂无近 14 天挖链记录
                        </TableCell>
                      </TableRow>
                    )}
                  </TableBody>
                </Table>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

/** 纯原生响应式 SVG 堆叠柱状图 + 可选费用趋势折线（右侧 Y 轴），点击柱子可直达当日明细 */
function DailyBarChart({
  daily,
  maxVal,
  yTicks,
  showFailed,
  showCostLine,
  todayKey,
  hoveredIdx,
  onHover,
  onSelectDay,
}: {
  daily: DailyPublishPoint[];
  maxVal: number;
  yTicks: number[];
  showFailed: boolean;
  showCostLine: boolean;
  todayKey: string;
  hoveredIdx: number | null;
  onHover: (idx: number | null) => void;
  onSelectDay?: (date: string) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(720);
  useEffect(() => {
    const node = container.current;
    if (!node) return;
    const observer = new ResizeObserver(([entry]) => {
      const next = Math.floor(entry.contentRect.width);
      if (next > 0) setWidth(next);
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  if (!daily.length) return <div ref={container} className="flex h-44 items-center justify-center text-xs text-muted-foreground">暂无发布数据</div>;

  const maxCostRaw = daily.reduce((acc, pt) => Math.max(acc, pt.cost || 0), 0);
  const hasCost = showCostLine && maxCostRaw > 0;
  const maxCost = maxCostRaw > 0 ? maxCostRaw * 1.15 : 1;

  const height = width < 500 ? 196 : 248;
  const padLeft = 36;
  const padRight = hasCost ? 54 : 14;
  const padTop = 22;
  const padBottom = 30;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const slotW = plotW / daily.length;
  const barW = Math.max(1, Math.min(34, slotW * 0.62));
  const labelEvery = Math.max(1, Math.ceil(44 / slotW));
  const yPos = (val: number) => padTop + plotH - (val / Math.max(maxVal, 1)) * plotH;
  const yCostPos = (val: number) => padTop + plotH - (val / maxCost) * plotH;
  const costPoints = hasCost
    ? daily.map((pt, idx) => pt.cost == null ? null : ({
        x: padLeft + idx * slotW + slotW / 2,
        y: yCostPos(pt.cost),
        cost: pt.cost,
      }))
    : [];
  const costPath = costPoints.map((p, idx) => !p ? "" : `${!costPoints[idx - 1] ? "M" : "L"}${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ");
  const costTicks = hasCost ? [0, 0.5, 1].map((r) => maxCost * r) : [];

  return (
    <div ref={container} className="w-full min-w-0">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="block w-full select-none"
        height={height}
        role="group"
        aria-label="每日外链发布趋势，左右方向键切换日期，回车查看明细"
      >
        {yTicks.map((tick) => {
          const y = yPos(tick);
          return (
            <g key={tick}>
              <line
                x1={padLeft}
                x2={width - padRight}
                y1={y}
                y2={y}
                className="stroke-border"
                strokeDasharray={tick === 0 ? undefined : "3 3"}
                strokeWidth={1}
              />
              <text
                x={padLeft - 8}
                y={y + 4}
                textAnchor="end"
                className="fill-muted-foreground text-[10px]"
              >
                {tick}
              </text>
            </g>
          );
        })}

        {daily.map((pt, idx) => {
          const xCenter = padLeft + idx * slotW + slotW / 2;
          const xBar = xCenter - barW / 2;
          const isHovered = hoveredIdx === idx;
          const isToday = pt.date === todayKey;

          const liveH = (pt.live / Math.max(maxVal, 1)) * plotH;
          const subH = (pt.submitted / Math.max(maxVal, 1)) * plotH;
          const failH = showFailed ? (pt.failed / Math.max(maxVal, 1)) * plotH : 0;

          const yLive = padTop + plotH - liveH;
          const ySub = yLive - subH;
          const yFail = ySub - failH;
          const topY = Math.min(yLive, ySub, yFail);

          const showXLabel = (daily.length - 1 - idx) % labelEvery === 0;
          const showTopNum = slotW >= 22 && pt.live > 0;

          return (
            <g
              key={pt.date}
              className="cursor-pointer focus-visible:outline-sky-600"
              role="button"
              aria-label={`${pt.date} 上线 ${pt.live}，待审 ${pt.submitted}，查看当日明细`}
              tabIndex={idx === (hoveredIdx ?? daily.length - 1) ? 0 : -1}
              onMouseEnter={() => onHover(idx)}
              onFocus={() => onHover(idx)}
              onKeyDown={(event) => {
                if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
                  event.preventDefault();
                  const target = idx + (event.key === "ArrowLeft" ? -1 : 1);
                  container.current?.querySelectorAll<SVGGElement>('g[role="button"]')[target]?.focus();
                } else if (event.key === "Enter" || event.key === " ") {
                  event.preventDefault();
                  onSelectDay?.(pt.date);
                }
              }}
              onClick={() => onSelectDay?.(pt.date)}
            >
              <rect
                x={padLeft + idx * slotW}
                y={padTop}
                width={slotW}
                height={plotH}
                className={cn(isHovered ? "fill-[#eef7ff]" : "fill-transparent")}
                rx={4}
              />

              {failH > 0 && (
                <rect
                  x={xBar}
                  y={yFail}
                  width={barW}
                  height={Math.max(1.5, failH)}
                  rx={2}
                  className="fill-slate-300 transition-opacity dark:fill-slate-600"
                  opacity={hoveredIdx == null || isHovered ? 0.85 : 0.45}
                />
              )}

              {subH > 0 && (
                <rect
                  x={xBar}
                  y={ySub}
                  width={barW}
                  height={Math.max(2, subH)}
                  rx={2}
                  className="fill-amber-400 transition-opacity"
                  opacity={hoveredIdx == null || isHovered ? 0.95 : 0.55}
                />
              )}

              {liveH > 0 && (
                <rect
                  x={xBar}
                  y={yLive}
                  width={barW}
                  height={Math.max(2, liveH)}
                  rx={2}
                  className="fill-emerald-500 transition-opacity"
                  opacity={hoveredIdx == null || isHovered ? 1 : 0.6}
                />
              )}

              {showTopNum && (
                <text
                  x={xCenter}
                  y={Math.max(12, topY - 5)}
                  textAnchor="middle"
                  className="fill-emerald-600 text-[10px] font-medium"
                >
                  {pt.live}
                </text>
              )}

              {showXLabel && (
                <text
                  x={xCenter}
                  y={height - 10}
                  textAnchor="middle"
                  className={cn(
                    "text-[10px]",
                    isToday ? "fill-primary font-semibold" : "fill-muted-foreground",
                  )}
                >
                  {isToday ? "今天" : formatShortDay(pt.date)}
                </text>
              )}
            </g>
          );
        })}

        {hasCost && (
          <g className="pointer-events-none">
            {costTicks.map((tick, idx) => {
              const y = yCostPos(tick);
              return (
                <text
                  key={idx}
                  x={width - padRight + 8}
                  y={y + 4}
                  textAnchor="start"
                  className="fill-indigo-600/80 text-[10px] dark:fill-indigo-400/80"
                >
                  {tick === 0 ? "¥0" : formatCost(tick, "¥0")}
                </text>
              );
            })}
            <path
              d={costPath}
              fill="none"
              className="stroke-[#0284c7]"
              strokeWidth={1.9}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
            {costPoints.map((p, idx) => {
              if (!p) return null;
              const isHovered = hoveredIdx === idx;
              if (!isHovered && daily.length > 31 && p.cost <= 0) return null;
              return (
                <circle
                  key={idx}
                  cx={p.x}
                  cy={p.y}
                  r={isHovered ? 4 : 2.3}
                  className={cn(
                    "fill-[#0284c7] stroke-white",
                    isHovered ? "stroke-2" : "stroke-1",
                  )}
                />
              );
            })}
          </g>
        )}
      </svg>
    </div>
  );
}
