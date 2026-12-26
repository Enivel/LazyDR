"use client";

import { Fragment, useState } from "react";
import { createPortal } from "react-dom";
import { AlertTriangle, ArrowDown, ArrowUp, ArrowUpDown, Ban, BarChart3, ChevronDown, Compass, Pickaxe, Plus, RefreshCw, Search, Send, SlidersHorizontal, Sparkles, Tags, Wallet, Wrench } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuGroup, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { cn } from "@/lib/utils";
import { isCloudSaasMode, scoreLabel, formatCompactCount, metricsFlagLabel, query, send, shortDate, siteStatusLabels, type Meta, type ProjectWithCounts, type Site, type SiteFilterPayload, type SiteMetricsStatus, type SiteMinerStatus, type SiteReadiness, type SitesPage, type Stats, type TagsResponse } from "./api";
import { BlacklistDialog } from "./blacklist-dialog";
import { CatalogBlurMask } from "./catalog-blur-mask";
import { ErrorNotice, ExternalLink, MultiFilter, Pager, SITE_STATUS_OPTIONS, SiteStatusMenu, StatusBadge, useDebounced, useResource, type SiteStatusValue } from "./common";
import { AddSiteDialog, ExploreDialog, PublishDialog } from "./create-batch";
import { JobDialog } from "./jobs";
import { MetricsEnrichDialog } from "./metrics-dialog";
import { MinerDialog } from "./miner-dialog";
import { DataForSeoDialog } from "./dataforseo-dialog";
import { DetailsButton, DetailsTable, StatusDetail } from "./overflow-details";
import { SiteDialog } from "./site-dialog";
import { BackfillDialog, TagChip, TagDetails, TagManagerDialog } from "./tags";

type ClassifyStatus = {
  configured: boolean;
  running: boolean;
  active: number;
  queued: number;
  processed: number;
  hydrogenReviewed: number;
  failed: number;
  spentUsd: number;
  budgetUsd: number;
  budgetExhausted: boolean;
  lastError: string | null;
};

type SortKey = "host" | "status" | "linkType" | "authorityScore" | "organicTraffic" | "exploredAt" | "createdAt" | "lastJobAt" | "liveCount";
const COLUMNS: Array<{ key: SortKey | null; label: string; className?: string }> = [
  { key: "host", label: "站点" },
  { key: "status", label: "状态", className: "w-23 sm:w-26" },
  { key: "linkType", label: "类型 / rel", className: "hidden w-25 md:table-cell" },
  { key: "authorityScore", label: "权重", className: "hidden w-15 text-right sm:table-cell" },
  { key: "organicTraffic", label: "月流量", className: "hidden w-21 text-right sm:table-cell" },
  { key: null, label: "标签", className: "hidden w-24 lg:table-cell" },
  { key: "liveCount", label: "各项目发布", className: "hidden w-30 md:table-cell" },
  { key: "exploredAt", label: "最近探索", className: "hidden w-28 xl:table-cell" },
  { key: "createdAt", label: "添加时间", className: "hidden w-28 xl:table-cell" },
];

const READINESS_LABELS: Record<SiteReadiness, string> = {
  ready: "可尝试",
  fresh: "待首轮尝试",
  auto_skipped: "预判无入口/付费",
  excluded: "暂不自动发",
};

function cleanDisplayTitle(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const mdLink = /^\[([^\]]+)\]\(https?:\/\/[^)]+\)$/.exec(trimmed);
  return mdLink ? mdLink[1].trim() : trimmed;
}

/**
 * 外链库管理（全产品唯一外链站点总库）：
 * - 顶部指标全部来自后端聚合（排除黑名单）；
 * - 合并原「外链库管理」与「可选站点」能力：支持标签/状态/类型/某项目未发筛选、排序、多选勾选批量探索与发布、添加站点、同步反链库与黑名单管理。
 */
export function LibraryManager({
  singleHeader = false,
  externalVersion = 0,
  runnerPaused = false,
  activeProject = null,
  activeProjectId = activeProject?.id,
  onPublished,
  isAdmin = true,
  headerContextSlot,
  headerActionsSlot,
  onOpenBlacklist,
  onNotify,
  onChanged,
}: {
  singleHeader?: boolean;
  externalVersion?: number;
  runnerPaused?: boolean;
  activeProject?: ProjectWithCounts | null;
  activeProjectId?: string | null;
  onPublished?: (projectId: string, batchId?: string) => void;
  isAdmin?: boolean;
  headerContextSlot?: HTMLElement | null;
  headerActionsSlot?: HTMLElement | null;
  onOpenBlacklist?: () => void;
  onNotify?: (message: string) => void;
  onChanged?: () => void;
} = {}) {
  const singleHeaderMode = Boolean(singleHeader || (headerContextSlot && headerActionsSlot));
  const [localVersion, setLocalVersion] = useState(0);
  const version = externalVersion + localVersion;
  const refresh = () => {
    setLocalVersion((v) => v + 1);
    onChanged?.();
  };
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [expandedHost, setExpandedHost] = useState<string | null>(null);
  const [searchText, setSearchText] = useState("");
  const [readiness, setReadiness] = useState<SiteReadiness | undefined>("ready");
  const [statuses, setStatuses] = useState<string[]>([]);
  const [blockCodes, setBlockCodes] = useState<string[]>([]);
  const [linkTypes, setLinkTypes] = useState<string[]>([]);
  const [tagIds, setTagIds] = useState<string[]>([]);
  const [tagged, setTagged] = useState<string[]>([]);
  const [risky, setRisky] = useState<"" | "exclude" | "only">("");
  const [notPostedFor, setNotPostedFor] = useState(activeProjectId ?? "");
  const [previousProject, setPreviousProject] = useState(activeProjectId);
  const [sort, setSort] = useState<{ key: SortKey | null; order: "asc" | "desc" }>({ key: null, order: "desc" });
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [dialog, setDialog] = useState<"tags" | "backfill" | "metrics" | "dataforseo" | "miner" | "add-site" | "blacklist" | null>(null);
  const [siteHost, setSiteHost] = useState<string | null>(null);
  const [jobId, setJobId] = useState<string | null>(null);
  const [explore, setExplore] = useState<{ hosts?: string[]; filter?: SiteFilterPayload; total?: number; summary?: string } | null>(null);
  const [publishBatch, setPublishBatch] = useState<{ hosts?: string[]; filter?: SiteFilterPayload; summary?: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [updatingHost, setUpdatingHost] = useState<string | null>(null);
  const [bulkUpdating, setBulkUpdating] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const search = useDebounced(searchText.trim());
  if (previousProject !== activeProjectId) {
    setPreviousProject(activeProjectId);
    setNotPostedFor(activeProjectId ?? "");
    setPage(1);
    setSelected(new Set());
  }

  const emitNotice = (message: string) => {
    if (onNotify) onNotify(message);
    else setNotice(message);
  };

  const cloud = isCloudSaasMode();
  const stats = useResource<Stats>("stats", cloud ? 60_000 : 30000, version);
  const classify = useResource<ClassifyStatus>(isAdmin && !cloud ? "sites/classify" : null, 5000, version);
  const metricsStatus = useResource<SiteMetricsStatus>(isAdmin && !cloud ? "sites/metrics" : null, 8000, version);
  const minerStatus = useResource<SiteMinerStatus>(isAdmin && !cloud ? "sites/miner" : null, 8000, version);
  const meta = useResource<Meta>("meta", 0, version);
  const dictionary = useResource<TagsResponse>("tags", 0, version);
  const projects = useResource<ProjectWithCounts[]>("projects", 0, version);
  const searchTooShort = !isAdmin && search.trim().length === 1;
  const effectiveSearch = searchTooShort ? "" : search;
  const sites = useResource<SitesPage>(
    `sites?${query({
      page,
      pageSize: 25,
      search: effectiveSearch,
      readiness,
      status: statuses,
      blockCode: blockCodes,
      linkType: linkTypes,
      tag: tagIds,
      tagged: tagged.length === 1 ? tagged[0] : undefined,
      risky: risky || undefined,
      notPostedFor: notPostedFor || undefined,
      sort: isAdmin ? (sort.key ?? undefined) : undefined,
      order: isAdmin && sort.key ? sort.order : undefined,
    })}`,
    isAdmin && !cloud ? 10000 : 0,
    version,
  );
  const reset = <T,>(setter: (value: T) => void) => (value: T) => {
    setter(value);
    setPage(1);
  };
  const notionTag = (dictionary.data?.tags ?? []).find((t) => t.name === "Notion外链库");
  const minedTag = (dictionary.data?.tags ?? []).find((t) => t.name === "竞品反链挖掘");
  const isDefaultReady = readiness === "ready" && statuses.length === 0;
  const currentFilter: SiteFilterPayload = {
    ...(effectiveSearch ? { search: effectiveSearch } : {}),
    ...(readiness ? { readiness } : {}),
    ...(statuses.length ? { statuses } : {}),
    ...(blockCodes.length ? { blockCodes } : {}),
    ...(linkTypes.length ? { linkTypes } : {}),
    ...(tagIds.length ? { tags: tagIds.map(Number).filter((n) => Number.isInteger(n) && n > 0) } : {}),
    ...(tagged.length === 1 ? { tagged: tagged[0] } : {}),
    ...(risky ? { risky } : {}),
    ...(notPostedFor ? { notPostedFor } : {}),
  };
  const selectedProjectName = notPostedFor
    ? projects.data?.find((p) => p.id === notPostedFor)?.name ?? (activeProject?.id === notPostedFor ? activeProject.name : undefined)
    : undefined;
  const projectScope = cloud ? "排除该项目已有发布任务的站点" : "排除该项目排队中、执行中、已提交、已上线或待核实的站点";
  const tagSummary = tagIds.map((id) => dictionary.data?.tags.find((tag) => String(tag.id) === id)?.name ?? "所选标签").join("/");
  const advancedSummary = [
    blockCodes.map((c) => meta.data?.blockCodes[c] ?? c).join("/"),
    tagSummary,
    tagged.length === 1 ? (tagged[0] === "yes" ? "已打标签" : "未打标签") : "",
    risky === "only" ? "仅看风险站" : risky === "exclude" ? "排除风险站" : "",
  ].filter(Boolean).join(" · ");
  const filterSummary = [
    readiness ? READINESS_LABELS[readiness] : "",
    statuses.length ? statuses.map((s) => siteStatusLabels[s] ?? s).join("/") : "",
    linkTypes.map((value) => value === "__none" ? "未判定" : value).join("/"),
    advancedSummary,
    notPostedFor ? `${selectedProjectName ?? "所选项目"}未发` : "",
    effectiveSearch ? `含「${effectiveSearch}」` : "",
  ].filter(Boolean).join(" · ") || "全部站点";

  type PresetKey = "ready" | "workable" | "fresh" | "auto_skipped" | "unusable" | "excluded" | "mined" | "notion" | "captcha" | "no_hyperlink";
  const applyPreset = (preset: PresetKey) => {
    setSearchText("");
    setLinkTypes([]);
    setTagged([]);
    setRisky("");
    setPage(1);
    if (preset === "ready") {
      setReadiness("ready");
      setStatuses([]);
      setBlockCodes([]);
      setTagIds([]);
    } else if (preset === "workable") {
      setReadiness(undefined);
      setStatuses(["workable"]);
      setBlockCodes([]);
      setTagIds([]);
    } else if (preset === "fresh") {
      setReadiness("fresh");
      setStatuses([]);
      setBlockCodes([]);
      setTagIds([]);
    } else if (preset === "auto_skipped") {
      setReadiness("auto_skipped");
      setStatuses([]);
      setBlockCodes([]);
      setTagIds([]);
    } else if (preset === "excluded") {
      setReadiness("excluded");
      setStatuses([]);
      setBlockCodes([]);
      setTagIds([]);
    } else if (preset === "unusable") {
      setReadiness(undefined);
      setStatuses(["blocked", "unsupported"]);
      setBlockCodes([]);
      setTagIds([]);
    } else if (preset === "mined" && minedTag) {
      setReadiness(undefined);
      setStatuses([]);
      setBlockCodes([]);
      setTagIds([String(minedTag.id)]);
    } else if (preset === "notion" && notionTag) {
      setReadiness(undefined);
      setStatuses([]);
      setBlockCodes([]);
      setTagIds([String(notionTag.id)]);
    } else if (preset === "captcha") {
      setReadiness(undefined);
      setStatuses(["blocked"]);
      setBlockCodes(["captcha_unsolvable"]);
      setTagIds([]);
    } else if (preset === "no_hyperlink") {
      setReadiness(undefined);
      setStatuses([]);
      setBlockCodes(["no_hyperlink"]);
      setTagIds([]);
    }
  };
  const activePreset: PresetKey | null =
    !searchText && !linkTypes.length && !tagged.length
      ? isDefaultReady && !blockCodes.length && !tagIds.length
        ? "ready"
        : !readiness && statuses.length === 1 && statuses[0] === "workable" && !blockCodes.length && !tagIds.length
          ? "workable"
          : readiness === "fresh" && !statuses.length && !blockCodes.length && !tagIds.length
            ? "fresh"
            : readiness === "auto_skipped" && !statuses.length && !blockCodes.length && !tagIds.length
              ? "auto_skipped"
              : readiness === "excluded" && !statuses.length && !blockCodes.length && !tagIds.length
                ? "excluded"
                : !readiness && statuses.length === 2 && statuses.includes("blocked") && statuses.includes("unsupported") && !blockCodes.length && !tagIds.length
                  ? "unusable"
                  : minedTag && !readiness && !statuses.length && !blockCodes.length && tagIds.length === 1 && tagIds[0] === String(minedTag.id)
                    ? "mined"
                    : notionTag && !readiness && !statuses.length && !blockCodes.length && tagIds.length === 1 && tagIds[0] === String(notionTag.id)
                      ? "notion"
                      : !readiness && statuses.length === 1 && statuses[0] === "blocked" && blockCodes.length === 1 && blockCodes[0] === "captcha_unsolvable" && !tagIds.length
                        ? "captcha"
                        : !readiness && !statuses.length && blockCodes.length === 1 && blockCodes[0] === "no_hyperlink" && !tagIds.length
                          ? "no_hyperlink"
                          : null
      : null;

  const records = sites.data?.records ?? [];
  const tagging = stats.data?.tagging;
  const siteCounts = stats.data?.sites ?? {};
  const workableTotal = stats.data ? (siteCounts.workable ?? 0) : undefined;
  const unusableTotal = stats.data?.unusableSiteTotal ?? (stats.data ? (siteCounts.blocked ?? 0) + (siteCounts.unsupported ?? 0) : undefined);
  const autoSkippedTotal = stats.data?.autoSkippedSiteTotal;
  const freshTotal = stats.data?.freshSiteTotal ?? (stats.data && autoSkippedTotal != null ? Math.max(0, (siteCounts.unexplored ?? 0) - autoSkippedTotal) : undefined);
  const readyTotal = stats.data?.readySiteTotal ?? (workableTotal != null && freshTotal != null ? workableTotal + freshTotal : undefined);
  const excludedTotal = stats.data?.excludedSiteTotal ?? (autoSkippedTotal != null && unusableTotal != null ? autoSkippedTotal + unusableTotal : undefined);
  const activeBackgroundTools = (metricsStatus.data?.running ? 1 : 0) + (classify.data?.running ? 1 : 0);
  const classifySpent = Number(classify.data?.spentUsd ?? 0);
  const classifyBudget = Number(classify.data?.budgetUsd ?? 0);

  const categories: Array<{ key: PresetKey; label: string; value?: number; hint: string; active: boolean }> = [
    { key: "ready", label: "可尝试", value: readyTotal, hint: "已跑通和待首轮尝试的站点，最终可选数以发布确认页为准", active: readiness === "ready" },
    { key: "workable", label: "已跑通", value: workableTotal, hint: "实际跑通、探索确认可放链接或人工标为已跑通的站点", active: !readiness && statuses.length === 1 && statuses[0] === "workable" },
    { key: "fresh", label: "待首轮尝试", value: freshTotal, hint: "未探索且未被预判跳过的新候选", active: readiness === "fresh" },
    { key: "excluded", label: "暂不自动发", value: excludedTotal, hint: "预判跳过和确认不可用的站点，仍可在站点详情中手动尝试", active: readiness === "excluded" || readiness === "auto_skipped" || activePreset === "unusable" },
  ];
  const morePresets: Array<[PresetKey, string]> = [
    ["auto_skipped", `预判跳过${autoSkippedTotal == null ? "" : ` · ${autoSkippedTotal.toLocaleString()}`}`],
    ["unusable", `确认不可用${unusableTotal == null ? "" : ` · ${unusableTotal.toLocaleString()}`}`],
    ...(minedTag ? [["mined", `自动挖链 · ${minedTag.siteCount}`] as [PresetKey, string]] : []),
    ...(notionTag ? [["notion", `Notion 外链库 · ${notionTag.siteCount}`] as [PresetKey, string]] : []),
    ["captcha", "仅差验证码"],
    ["no_hyperlink", "无超链接可优化"],
  ];
  const toggleSort = (key: SortKey) => {
    setSort((prev) =>
      prev.key === key
        ? { key, order: prev.order === "desc" ? "asc" : "desc" }
        : { key, order: key === "host" || key === "status" || key === "linkType" ? "asc" : "desc" },
    );
    setPage(1);
  };
  const toggleSelect = (host: string, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (on) next.add(host);
      else next.delete(host);
      return next;
    });
  const syncSites = async () => {
    setSyncing(true);
    setActionError(null);
    try {
      const result = await send<{ added: number; budgetExhausted?: boolean; classifierWarning?: string }>("sites/sync");
      if (result.budgetExhausted && result.classifierWarning) {
        setActionError(result.classifierWarning);
      }
      emitNotice(result.added ? `已从反链库同步 ${result.added} 个新站点${result.budgetExhausted ? "（智能识别预算已满，未自动识别）" : "并加入入站智能识别队列"}。` : "站点库已是最新，没有新增域名。");
      refresh();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "同步失败");
    } finally {
      setSyncing(false);
    }
  };
  const updateSiteStatus = async (site: Site, next: SiteStatusValue) => {
    setUpdatingHost(site.sourceHost);
    setActionError(null);
    try {
      const blocked = next === "blocked" || next === "unsupported";
      await send(
        `sites/${encodeURIComponent(site.sourceHost)}`,
        {
          status: next,
          blockCode: blocked ? (site.blockCode ?? "other") : null,
          blockReason: blocked ? (site.blockReason ?? null) : null,
        },
        "PATCH",
      );
      emitNotice(`${site.sourceHost} 已改为「${siteStatusLabels[next] ?? next}」。`);
      refresh();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "修改状态失败");
    } finally {
      setUpdatingHost(null);
    }
  };
  const batchUpdateStatus = async (next: SiteStatusValue) => {
    if (!selected.size) return;
    setBulkUpdating(true);
    setActionError(null);
    try {
      const result = await send<{ updated: number }>("sites/batch-status", {
        hosts: [...selected],
        status: next,
      });
      setSelected(new Set());
      emitNotice(`已将 ${result.updated} 个站点改为「${siteStatusLabels[next] ?? next}」。`);
      refresh();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "批量修改状态失败");
    } finally {
      setBulkUpdating(false);
    }
  };
  const unlockClassifyBudget = async (addUsd = 10) => {
    setActionError(null);
    try {
      const res = await send<ClassifyStatus>("sites/classify/budget", { addUsd });
      emitNotice(`已放开额外 $${addUsd} 智能识别额度，当前上限 $${Number(res.budgetUsd ?? 0).toFixed(2)}（已用 $${Number(res.spentUsd ?? 0).toFixed(2)}）。`);
      refresh();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "放开额度失败");
    }
  };
  const toggleClassify = async () => {
    setActionError(null);
    try {
      if (classify.data?.running) {
        await send("sites/classify/stop");
        emitNotice("已停止入站智能识别队列。");
      } else {
        const res = await send<{ queued: number }>("sites/classify", { limit: 500 });
        emitNotice(res.queued ? `已将 ${res.queued} 个未探索站点加入深度识别队列。` : "暂无需要识别的未探索站点（或已达预算上限）。");
      }
      refresh();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "操作失败");
    }
  };
  const activeFilters = (isDefaultReady ? 0 : 1) + blockCodes.length + linkTypes.length + tagIds.length + tagged.length + (risky ? 1 : 0) + (notPostedFor ? 1 : 0) + (search ? 1 : 0);
  const searchPending = search !== searchText.trim();
  const selectionOffPage = selected.size - records.filter((site) => selected.has(site.sourceHost)).length;
  const clearFilters = () => {
    applyPreset("ready");
    setRisky("");
    setNotPostedFor("");
  };

  const toolbarActions = (
    <>
      {isAdmin && (
        <>
          <Button
            size="sm"
            className={singleHeaderMode ? "h-8 text-xs max-lg:w-8 max-lg:px-0" : undefined}
            variant={minerStatus.data?.running ? "secondary" : "outline"}
            aria-label={minerStatus.data?.running ? "自动挖链中" : "自动挖链"}
            onClick={() => setDialog("miner")}
            title={minerStatus.data ? `种子池 ${minerStatus.data.stats.totalSeeds} 个 · 今日已反查 ${minerStatus.data.daily.seedsMined}/${minerStatus.data.config.dailySeedLimit}` : "自动挖链"}
          >
            {minerStatus.data?.running ? (
              <RefreshCw data-icon="inline-start" className="animate-spin" />
            ) : (
              <Pickaxe data-icon="inline-start" />
            )}
            <span className={singleHeaderMode ? "max-lg:sr-only" : undefined}>{minerStatus.data?.running ? "自动挖链中" : "自动挖链"}</span>
            {minerStatus.data?.stats.promotedTotal ? (
              <Badge variant="secondary" className={cn("tabular-nums", singleHeaderMode && "max-lg:sr-only")}>
                +{minerStatus.data.stats.promotedTotal}
              </Badge>
            ) : null}
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  size="sm"
                  className={singleHeaderMode ? "h-8 text-xs max-lg:w-8 max-lg:px-0" : undefined}
                  variant={activeBackgroundTools > 0 ? "secondary" : "outline"}
                />
              }
            >
              {activeBackgroundTools > 0 ? (
                <RefreshCw data-icon="inline-start" className="animate-spin" />
              ) : (
                <Wrench data-icon="inline-start" />
              )}
              <span className={singleHeaderMode ? "max-lg:sr-only" : undefined}>数据工具</span>
              {activeBackgroundTools > 0 ? (
                <Badge variant="secondary" className={cn("tabular-nums", singleHeaderMode && "max-lg:sr-only")}>运行中 {activeBackgroundTools}</Badge>
              ) : tagging?.untagged ? (
                <Badge variant="secondary" className={cn("tabular-nums", singleHeaderMode && "max-lg:sr-only")}>{tagging.untagged}</Badge>
              ) : null}
              <ChevronDown data-icon="inline-end" className={singleHeaderMode ? "max-lg:hidden" : undefined} />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-64">
              <DropdownMenuGroup>
                <DropdownMenuLabel>全库数据补全与识别</DropdownMenuLabel>
                {!cloud && (
                  <DropdownMenuItem onClick={() => setDialog("dataforseo")}>
                    <Wallet className="size-4" />
                    <span className="flex-1">DataForSEO 费用管理</span>
                    {(minerStatus.data?.dataForSeoEnabled || metricsStatus.data?.dataForSeoEnabled) && <span className="text-xs text-muted-foreground">已启用</span>}
                  </DropdownMenuItem>
                )}
                <DropdownMenuItem onClick={() => setDialog("metrics")}>
                  <BarChart3 className="size-4" />
                  <span className="flex-1">{metricsStatus.data?.running ? "权重/流量补全中" : "权重/流量补全"}</span>
                  {metricsStatus.data?.stats && (
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {(metricsStatus.data.stats.enriched ?? 0).toLocaleString()}/{(metricsStatus.data.stats.total ?? 0).toLocaleString()}
                    </span>
                  )}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setDialog("backfill")}>
                  <Sparkles className="size-4" />
                  <span className="flex-1">批量补打标签</span>
                  {tagging?.untagged ? (
                    <span className="text-xs text-amber-600 tabular-nums">未打 {tagging.untagged}</span>
                  ) : (
                    <span className="text-xs text-muted-foreground">{tagging ? "已齐全" : "—"}</span>
                  )}
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={classify.data?.budgetExhausted && !classify.data?.running}
                  onClick={() => void toggleClassify()}
                >
                  <Compass className="size-4" />
                  <span className="flex-1">
                    {classify.data?.running
                      ? `停止智能识别 (${(classify.data.queued ?? 0) + (classify.data.active ?? 0)})`
                      : classify.data?.budgetExhausted
                        ? "智能识别（预算已满）"
                        : "启动智能识别"}
                  </span>
                  {classify.data && (
                    <span className="text-xs text-muted-foreground tabular-nums">
                      ${classifySpent.toFixed(2)}/${classifyBudget}
                    </span>
                  )}
                </DropdownMenuItem>
                <DropdownMenuItem disabled={syncing} onClick={() => void syncSites()}>
                  <RefreshCw className={cn("size-4", syncing && "animate-spin")} />
                  <span className="flex-1">{syncing ? "同步反链库中…" : "同步反链库"}</span>
                </DropdownMenuItem>
              </DropdownMenuGroup>
              <DropdownMenuSeparator />
              <DropdownMenuGroup>
                <DropdownMenuLabel>词典与规则</DropdownMenuLabel>
                <DropdownMenuItem onClick={() => setDialog("tags")}>
                  <Tags className="size-4" />
                  <span>管理标签</span>
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => (onOpenBlacklist ? onOpenBlacklist() : setDialog("blacklist"))}>
                  <Ban className="size-4" />
                  <span>黑名单管理</span>
                </DropdownMenuItem>
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </>
      )}
      <Button
        size={singleHeaderMode ? "icon-sm" : "sm"}
        variant="ghost"
        className={singleHeaderMode ? "h-8 w-8" : undefined}
        onClick={refresh}
        aria-label="刷新站点列表与聚合指标"
        title="刷新站点列表与聚合指标"
      >
        <RefreshCw data-icon={singleHeaderMode ? undefined : "inline-start"} className={singleHeaderMode ? "size-3.5" : undefined} />
        {!singleHeaderMode && "刷新"}
      </Button>
      {isAdmin && (
        <Button size="sm" className={singleHeaderMode ? "h-8 text-xs" : undefined} onClick={() => setDialog("add-site")}>
          <Plus data-icon="inline-start" />
          添加站点
        </Button>
      )}
    </>
  );

  return (
    <div className="flex w-full min-w-0 flex-col gap-3">
      {singleHeaderMode && headerContextSlot && createPortal(
        <div className="flex min-w-0 items-center gap-2.5">
          <h1 className="truncate text-sm font-semibold text-foreground">外链库</h1>
          {stats.data && (
            <span className="hidden text-xs text-muted-foreground tabular-nums sm:inline">
              全库 {(stats.data.siteTotal ?? 0).toLocaleString()} 站
              {metricsStatus.data?.stats ? ` · 高权 ${(metricsStatus.data.stats.highAuthority ?? 0).toLocaleString()}` : ""}
            </span>
          )}
        </div>,
        headerContextSlot,
      )}

      {singleHeaderMode && headerActionsSlot && createPortal(toolbarActions, headerActionsSlot)}
      <ErrorNotice message={actionError ?? sites.error ?? stats.error} />
      {classify.data?.budgetExhausted && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/50 bg-amber-500/10 px-3 py-2 text-sm text-amber-900 dark:text-amber-200">
          <span>
            智能识别费用已达到上限（已用 ${classifySpent.toFixed(2)} / ${classifyBudget.toFixed(2)}），新入站外链已暂停识别（未静默跳过），请确认放开额度。
          </span>
          <Button size="sm" variant="outline" onClick={() => void unlockClassifyBudget(10)}>
            再放开 $10 额度
          </Button>
        </div>
      )}
      {isAdmin && !cloud && [minerStatus.data, metricsStatus.data].some((s) => s?.pausedKind === "budget" || s?.pausedKind === "dataforseo") && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs">
          <span>{[minerStatus.data, metricsStatus.data].find((s) => s?.pausedKind === "budget" || s?.pausedKind === "dataforseo")?.pausedReason}</span>
          <Button variant="outline" size="sm" onClick={() => setDialog("dataforseo")}>查看费用与限额</Button>
        </div>
      )}
      {notice && (
        <div className="flex items-center justify-between gap-2 rounded-lg border bg-card px-3 py-2 text-sm">
          {notice}
          <Button size="sm" variant="ghost" onClick={() => setNotice(null)}>
            知道了
          </Button>
        </div>
      )}

      <section className="min-w-0 overflow-hidden rounded-xl border border-slate-200 bg-white">
        {/* 独立模式保留模块操作栏；嵌入单 Header 主壳时操作已升格至唯一顶栏 */}
        {!singleHeaderMode && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b p-3">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold">站点列表</h2>
              <span className="text-xs text-muted-foreground tabular-nums">
                {stats.data ? `全库 ${(stats.data.siteTotal ?? 0).toLocaleString()} 站` : ""}
                {metricsStatus.data?.stats ? ` · 高权 ${(metricsStatus.data.stats.highAuthority ?? 0).toLocaleString()}` : ""}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {toolbarActions}
            </div>
          </div>
        )}

        <div className="flex flex-col gap-2 border-b border-slate-100 p-3 md:flex-row md:items-center md:gap-3">
          <div className="flex items-center gap-2 text-xs text-slate-500 md:block">
            <h2 className="font-semibold text-slate-800">全库分类</h2>
            <span className="md:hidden">{stats.data?.siteTotal?.toLocaleString() ?? "—"} 站</span>
            <span className="text-[11px]">不随项目变化</span>
          </div>
          <div className="grid flex-1 grid-cols-4 gap-1 sm:gap-2">
            {categories.map((item) => (
              <button
                key={item.key}
                type="button"
                title={`${item.hint}。点击切换分类，保留项目范围，重置其他条件。`}
                aria-pressed={item.active}
                onClick={() => applyPreset(item.key)}
                className={cn(
                  "flex min-w-0 cursor-pointer flex-col items-center justify-center gap-0.5 rounded-lg border py-1.5 text-xs transition sm:flex-row sm:gap-2 sm:px-2",
                  item.active ? "border-sky-200 bg-sky-50 text-sky-900" : "border-transparent bg-slate-50 text-slate-600 hover:bg-sky-50",
                )}
              >
                <span className="max-sm:text-[11px]">{item.label}</span>
                <span className="text-sm font-semibold tabular-nums text-slate-900">{item.value?.toLocaleString() ?? "—"}</span>
              </button>
            ))}
          </div>
        </div>

        <div className="space-y-2 p-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <div className="relative min-w-0 grow basis-40 md:max-w-64">
              <Search className="pointer-events-none absolute top-2 left-2.5 size-3.5 text-muted-foreground" />
              <Input
                aria-label="搜索域名或标题"
                className="h-7 pl-8 text-xs md:text-xs"
                placeholder={isAdmin ? "搜索域名或标题" : "域名或标题，至少 2 字"}
                value={searchText}
                onChange={(e) => reset(setSearchText)(e.target.value)}
              />
            </div>
            <MultiFilter
              label="状态"
              values={statuses}
              onChange={(next) => {
                setReadiness(undefined);
                setStatuses(next);
                setPage(1);
              }}
              options={Object.entries(siteStatusLabels).map(([value, label]) => ({ value, label }))}
            />
            <MultiFilter label="外链类型" values={linkTypes} onChange={reset(setLinkTypes)} options={[...(meta.data?.linkTypes ?? []).map((value) => ({ value, label: value })), { value: "__none", label: "未判定" }]} />
            <Button size="sm" variant={showAdvanced || advancedSummary ? "secondary" : "outline"}
              aria-expanded={showAdvanced} onClick={() => setShowAdvanced(!showAdvanced)}>
              <SlidersHorizontal data-icon="inline-start" />
              更多筛选
              <ChevronDown className={cn("size-3", showAdvanced && "rotate-180")} />
            </Button>
            {activeProject && (!notPostedFor || notPostedFor === activeProject.id) ? (
              <Button
                type="button"
                size="sm"
                aria-pressed={notPostedFor === activeProject.id}
                className="max-w-full min-w-0"
                variant={notPostedFor === activeProject.id ? "secondary" : "outline"}
                onClick={() => reset(setNotPostedFor)(notPostedFor === activeProject.id ? "" : activeProject.id)}
                title={`仅看「${activeProject.name}」未发 · ${projectScope}`}
              >
                <span className="truncate">仅看「{activeProject.name}」未发</span>
              </Button>
            ) : (projects.data?.length ?? 0) > 0 && (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button className="max-w-full min-w-0" variant={notPostedFor ? "secondary" : "outline"} size="sm" />
                  }
                >
                  <span className="truncate">{notPostedFor ? `仅看「${selectedProjectName ?? "所选项目"}」未发` : "不限项目"}</span>
                  <ChevronDown data-icon="inline-end" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="w-56">
                  <DropdownMenuGroup>
                    <DropdownMenuLabel>按项目过滤未发站点</DropdownMenuLabel>
                    <DropdownMenuRadioGroup
                      value={notPostedFor}
                      onValueChange={(next) => reset(setNotPostedFor)(typeof next === "string" ? next : "")}
                    >
                      <DropdownMenuRadioItem value="">不限项目</DropdownMenuRadioItem>
                      {projects.data!.map((p) => (
                        <DropdownMenuRadioItem key={p.id} value={p.id}>
                          <span className="truncate">仅看「{p.name}」未发</span>
                        </DropdownMenuRadioItem>
                      ))}
                    </DropdownMenuRadioGroup>
                  </DropdownMenuGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {activeFilters > 0 && (
              <Button size="sm" variant="ghost" onClick={clearFilters} title="清空项目和筛选条件，回到可尝试分类">重置筛选</Button>
            )}
          </div>
          {searchTooShort && <p className="text-xs text-amber-700">请输入至少 2 个字符进行检索。</p>}
          {showAdvanced && (
            <div className="space-y-2 rounded-lg bg-slate-50 p-2.5 text-xs">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-slate-500">全库快捷分类</span>
                {morePresets.map(([key, label]) => (
                  <Button key={key} size="sm" variant={activePreset === key ? "secondary" : "ghost"} onClick={() => applyPreset(key)}>
                    {label}
                  </Button>
                ))}
              </div>
              <div className="flex flex-wrap gap-1.5">
                <MultiFilter
                  label="阻塞原因"
                  values={blockCodes}
                  onChange={reset(setBlockCodes)}
                  options={Object.entries(meta.data?.blockCodes ?? {}).map(([value, label]) => ({ value, label }))}
                />
                {(dictionary.data?.dimensions ?? []).map((dimension) => {
                  const allTags = dictionary.data?.tags ?? [];
                  const ofDimension = (id: string) => allTags.some((tag) => String(tag.id) === id && tag.dimension === dimension.key);
                  return (
                    <MultiFilter
                      key={dimension.key}
                      label={dimension.label}
                      values={tagIds.filter(ofDimension)}
                      onChange={(next) => reset(setTagIds)([...tagIds.filter((id) => !ofDimension(id)), ...next])}
                      options={allTags.filter((tag) => tag.dimension === dimension.key).map((tag) => ({ value: String(tag.id), label: `${tag.name}（${tag.siteCount}）` }))}
                    />
                  );
                })}
                <MultiFilter label="标签状态" values={tagged} onChange={reset(setTagged)} options={[{ value: "yes", label: "已打标签" }, { value: "no", label: "未打标签" }]} />
                <div className="inline-flex items-center rounded-md border bg-background p-0.5">
                  {([
                    { value: "" as const, label: "风险不限" },
                    { value: "exclude" as const, label: "排除风险站" },
                    { value: "only" as const, label: "仅看风险站" },
                  ]).map((opt) => (
                    <button
                      key={opt.value || "all"}
                      type="button"
                      aria-pressed={risky === opt.value}
                      onClick={() => reset(setRisky)(opt.value)}
                      className={cn(
                        "rounded px-2 py-1 text-xs transition-colors",
                        risky === opt.value
                          ? opt.value === "only"
                            ? "bg-amber-50 font-medium text-amber-800"
                            : "bg-sky-50 font-medium text-sky-800"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
              <p className="text-slate-500">同一类标签匹配任一项，不同类标签需同时满足。括号内为全库数量。</p>
            </div>
          )}
          {(advancedSummary || statuses.length > 0 || linkTypes.length > 0 || readiness === "auto_skipped" || !readiness) && (
            <p className="text-xs leading-5 break-words text-slate-500">筛选条件 · {filterSummary}</p>
          )}
          {sites.data?.restricted && (
            <p className="text-xs text-slate-500">
              可预览前 {sites.data.maxVisiblePages ?? 3} 页。按筛选发布会从全部匹配站点中选取，实际数量以发布确认页为准。
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2 pt-0.5">
            <h2 className="text-sm font-semibold text-slate-900">
              匹配站点 <span className="ml-1 tabular-nums">{searchPending ? "…" : sites.data?.total.toLocaleString() ?? "—"}</span>
            </h2>
            <span className="min-w-0 grow basis-44 text-xs text-slate-500 max-md:order-last max-md:basis-full">
              {notPostedFor ? projectScope : activeProject ? `全库筛选 · 发布给「${activeProject.name}」` : "全库筛选 · 发布时选择项目"}
            </span>
            {sites.data && sites.data.total > 0 && selected.size === 0 && (
              <>
                {isAdmin && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setExplore({ filter: currentFilter, total: sites.data!.total, summary: filterSummary })}
                    disabled={searchTooShort || searchPending}
                    title="跨页对当前筛选条件下的站点发起批量探索"
                  >
                    <Compass data-icon="inline-start" />
                    按筛选探索
                  </Button>
                )}
                <Button
                  size="sm"
                  disabled={searchTooShort || searchPending}
                  onClick={() => setPublishBatch({ filter: currentFilter, summary: filterSummary })}
                  title="从所有匹配站点中选择发布，最终范围以确认页为准"
                >
                  <Send data-icon="inline-start" />
                  按筛选发布
                </Button>
              </>
            )}
          </div>
        </div>

        {selected.size > 0 && (
          <div className="flex flex-wrap items-center gap-2 border-t bg-muted/40 px-4 py-2 text-sm">
            <span className="font-medium">已选 {selected.size} 个站点{selectionOffPage > 0 && `（含本页外 ${selectionOffPage} 个）`}</span>
            <Button size="sm" variant="ghost" onClick={() => setSelected(new Set())}>
              清空
            </Button>
            <div className="ml-auto flex flex-wrap gap-2">
              {isAdmin && (
                <>
                  <DropdownMenu>
                    <DropdownMenuTrigger render={<Button size="sm" variant="outline" disabled={bulkUpdating} />}>
                      修改站点状态
                      <ChevronDown data-icon="inline-end" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      {SITE_STATUS_OPTIONS.map((option) => (
                        <DropdownMenuItem key={option.value} onClick={() => void batchUpdateStatus(option.value)}>
                          设为「{option.label}」
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                  <Button size="sm" variant="outline" onClick={() => setExplore({ hosts: [...selected] })}>
                    <Compass data-icon="inline-start" />
                    批量探索
                  </Button>
                </>
              )}
              <Button size="sm" onClick={() => setPublishBatch({ hosts: [...selected] })}>
                <Send data-icon="inline-start" />
                批量发布
              </Button>
            </div>
          </div>
        )}

        <DetailsTable className="table-fixed text-[13px] [&_td]:px-1.5 [&_td]:py-2 [&_th]:h-9 [&_th]:px-1.5 sm:[&_td]:px-2 sm:[&_th]:px-2">
          <TableHeader>
            <TableRow>
              <TableHead className="w-8 text-center sm:w-10">
                <Checkbox
                  aria-label="选择本页"
                  checked={records.length > 0 && records.every((site) => selected.has(site.sourceHost))}
                  onCheckedChange={(checked) => records.forEach((site) => toggleSelect(site.sourceHost, Boolean(checked)))}
                />
              </TableHead>
              {COLUMNS.map((column) => (
                <TableHead
                  key={column.label}
                  className={column.className}
                  aria-sort={column.key && sort.key === column.key ? (sort.order === "asc" ? "ascending" : "descending") : undefined}
                >
                  {isAdmin && column.key ? (
                    <button type="button" onClick={() => toggleSort(column.key!)} title={column.key === "liveCount" ? "按已上线任务数排序" : undefined} className="inline-flex cursor-pointer items-center gap-1 hover:text-sky-800">
                      {column.label}
                      {sort.key === column.key ? (sort.order === "asc" ? <ArrowUp className="size-3" /> : <ArrowDown className="size-3" />) : <ArrowUpDown className="size-3 text-muted-foreground/60" />}
                    </button>
                  ) : column.label}
                </TableHead>
              ))}
              <TableHead className="w-17 text-center sm:w-20">
                {isAdmin && (
                  <DropdownMenu>
                    <DropdownMenuTrigger className="inline-flex cursor-pointer items-center gap-1 text-xs xl:hidden">
                      排序 <ChevronDown className="size-3" />
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" className="w-44">
                      {COLUMNS.map(({ key, label }) => key && (
                        <DropdownMenuItem key={key} onClick={() => toggleSort(key)}>
                          {key === "liveCount" ? "已上线任务数" : label}
                          {sort.key === key && <span className="ml-auto text-xs">{sort.order === "asc" ? "升序" : "降序"}</span>}
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
                <span className={isAdmin ? "hidden xl:inline" : undefined}>操作</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {records.map((site) => {
              const expanded = expandedHost === site.sourceHost;
              const title = cleanDisplayTitle(site.title);
              const rel = site.attributes?.linkRel && site.attributes.linkRel !== "unknown" ? site.attributes.linkRel : "—";
              const score = site.attributes?.authorityScore;
              const metric = scoreLabel(site.attributes);
              const traffic = site.attributes?.organicTraffic;
              const spamScore = site.attributes?.spamScore;
              const highSpam = Boolean((spamScore != null && spamScore >= 60) || site.attributes?.metricsFlags?.includes("high_spam_score") || site.attributes?.metricsFlags?.includes("spam_farm_page"));
              const flags = [
                ...(spamScore != null ? [`垃圾分 ${spamScore}`] : []),
                ...(site.attributes?.metricsFlags?.map(metricsFlagLabel) ?? []),
              ].join("、");
              const failureCode = site.blockCode ?? site.lastFailure?.blockCode;
              const reason = site.blockReason ?? site.lastFailure?.reason;
              const failure = failureCode || reason || site.lastFailure
                ? [failureCode ? meta.data?.blockCodes[failureCode] ?? failureCode : "任务失败", reason].filter(Boolean).join(" · ")
                : null;
              const jobs = site.projectJobs ?? [];
              const projectDetails = jobs.length > 0 && (
                <DetailsButton context={site.sourceHost} unit="项目" total={jobs.length}>
                  {() => {
                    const selectedJob = jobs.find((job) => job.projectId === (notPostedFor || activeProjectId));
                    const ordered = selectedJob ? [selectedJob, ...jobs.filter((job) => job !== selectedJob)] : jobs;
                    return (
                      <ul className="divide-y">
                        {ordered.map((job) => (
                          <StatusDetail key={job.projectId} name={job.name}><StatusBadge status={job.status} /></StatusDetail>
                        ))}
                      </ul>
                    );
                  }}
                </DetailsButton>
              );
              const noHistory = cloud ? "未提供" : "暂无发布记录";
              const tags = site.tags ?? [];
              const tagDetails = tags.length > 0 && <TagDetails host={site.sourceHost} tags={tags} visible={0} />;
              return (
                <Fragment key={site.sourceHost}>
                  <TableRow className="cursor-pointer" data-state={selected.has(site.sourceHost) ? "selected" : undefined} onClick={() => setSiteHost(site.sourceHost)}>
                    <TableCell className="text-center" onClick={(e) => e.stopPropagation()}>
                      <Checkbox
                        aria-label={`选择 ${site.sourceHost}`}
                        checked={selected.has(site.sourceHost)}
                        onCheckedChange={(checked) => toggleSelect(site.sourceHost, Boolean(checked))}
                      />
                    </TableCell>
                    <TableCell className="overflow-hidden">
                      <div className="truncate font-medium text-[#0b2545]">
                        <ExternalLink url={site.entryUrl} singleLine>{site.sourceHost}</ExternalLink>
                      </div>
                      {title && <p className="hidden truncate text-xs text-slate-500 sm:block" title={title}>{title}</p>}
                      <p className="truncate text-[11px] tabular-nums text-slate-500 sm:hidden">
                        {metric} {score ?? "—"} · 月流量 {traffic == null ? "—" : formatCompactCount(traffic)}
                      </p>
                      {failure && <p className="truncate text-xs text-rose-700" title={failure}>{failure}</p>}
                      <div className="flex flex-wrap gap-x-2 empty:hidden max-[23rem]:gap-x-1 max-[23rem]:[&_button]:text-[11px] lg:hidden">
                        {projectDetails && <span className="md:hidden">{projectDetails}</span>}
                        {tagDetails}
                      </div>
                    </TableCell>
                    <TableCell>
                      {isAdmin ? (
                        <SiteStatusMenu
                          status={site.status}
                          autoSkip={Boolean(site.autoSkip)}
                          disabled={updatingHost === site.sourceHost}
                          onSelect={(next) => void updateSiteStatus(site, next)}
                        />
                      ) : site.status === "unexplored" ? (
                        <Badge variant={site.autoSkip ? "outline" : "secondary"}>{site.autoSkip ? "预判跳过" : "待尝试"}</Badge>
                      ) : (
                        <StatusBadge kind="site" status={site.status} />
                      )}
                      <p className="mt-0.5 truncate text-xs text-slate-500 md:hidden">{site.linkType ?? "类型待定"}</p>
                    </TableCell>
                    <TableCell className="hidden md:table-cell">
                      <p className="truncate">{site.linkType ?? "—"}</p>
                      <p className="truncate text-xs text-slate-500">{rel}</p>
                    </TableCell>
                    <TableCell className="hidden text-right tabular-nums sm:table-cell">
                      <span title={metric} className={cn("inline-flex items-center gap-1 font-medium", score != null && score >= 50 && "text-emerald-700")}>
                        {score ?? "—"}
                        {flags && (
                          <span title={flags}>
                            <AlertTriangle className={cn("size-3", highSpam ? "text-destructive" : "text-amber-600")} />
                          </span>
                        )}
                      </span>
                    </TableCell>
                    <TableCell className="hidden text-right text-xs tabular-nums sm:table-cell">
                      {traffic == null ? "—" : <span title={`${(site.attributes?.metricsDatabase ?? "us").toUpperCase()} 预估月自然流量 ${traffic.toLocaleString()}`}>{formatCompactCount(traffic)}</span>}
                    </TableCell>
                    <TableCell className="hidden text-xs text-slate-500 lg:table-cell">
                      {tagDetails || "未打标签"}
                    </TableCell>
                    <TableCell className="hidden text-xs text-slate-500 md:table-cell">
                      {projectDetails || noHistory}
                    </TableCell>
                    <TableCell className="hidden text-xs text-slate-500 xl:table-cell">{shortDate(site.exploredAt)}</TableCell>
                    <TableCell className="hidden text-xs text-slate-500 xl:table-cell">{shortDate(site.createdAt)}</TableCell>
                    <TableCell className="text-right" onClick={(e) => e.stopPropagation()}>
                      <Button size="sm" variant="ghost" className="px-1 text-xs text-sky-800" aria-label={`查看 ${site.sourceHost} 详情`} onClick={() => setSiteHost(site.sourceHost)}>详情</Button>
                      <Button size="icon-sm" variant="ghost" className="w-6" aria-expanded={expanded}
                        aria-label={`${expanded ? "收起" : "展开"} ${site.sourceHost} 信息`}
                        onClick={() => setExpandedHost(expanded ? null : site.sourceHost)}>
                        <ChevronDown className={cn("size-3.5", expanded && "rotate-180")} />
                      </Button>
                    </TableCell>
                  </TableRow>
                  {expanded && (
                    <TableRow className="bg-slate-50/70">
                      <TableCell colSpan={COLUMNS.length + 2} className="whitespace-normal">
                        <div className="space-y-2 px-2 py-1 text-xs leading-5 text-slate-600 [overflow-wrap:anywhere] sm:pl-10">
                          <p className="font-medium text-slate-900">{site.sourceHost}{title && ` · ${title}`}</p>
                          <div className="flex flex-wrap gap-x-4 gap-y-0.5">
                            <span>类型 {site.linkType ?? "未判定"}</span>
                            <span>rel {rel}</span>
                            <span>{metric} {score ?? "—"}</span>
                            <span>{(site.attributes?.metricsDatabase ?? "us").toUpperCase()} 预估月自然流量 {traffic?.toLocaleString() ?? "—"}</span>
                            {site.attributes?.organicKeywords != null && (
                              <span>自然词数 {site.attributes.organicKeywords.toLocaleString()}</span>
                            )}
                            {spamScore != null && (
                              <span className={highSpam ? "font-medium text-destructive" : undefined}>垃圾分 {spamScore}</span>
                            )}
                            <span>最近探索 {shortDate(site.exploredAt)}</span>
                            <span>添加时间 {shortDate(site.createdAt)}</span>
                          </div>
                          {flags && <p className="text-amber-700">{flags}</p>}
                          <div className="flex flex-wrap items-center gap-1 [&_[data-slot=badge]]:max-w-full">
                            站点标签 {tags.length ? tags.map((tag) => <TagChip key={tag.id} tag={tag} />) : "未打标签"}
                          </div>
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                            各项目发布 {jobs.length ? jobs.map((job) => (
                              <span key={job.projectId} className="inline-flex min-w-0 items-center gap-1">
                                <span>{job.name}</span><StatusBadge status={job.status} />
                              </span>
                            )) : noHistory}
                          </div>
                          {failure && <p className="text-rose-700">失败原因 · {failure}</p>}
                        </div>
                      </TableCell>
                    </TableRow>
                  )}
                </Fragment>
              );
            })}
            {!sites.data && !sites.error && (
              <TableRow><TableCell colSpan={COLUMNS.length + 2} className="text-center text-xs text-slate-500">正在加载站点…</TableCell></TableRow>
            )}
            {sites.data && !records.length && !(sites.data.restricted && page > (sites.data.maxVisiblePages ?? 3)) && (
              <TableRow>
                <TableCell colSpan={COLUMNS.length + 2} className="py-12 text-center whitespace-normal text-muted-foreground">
                  <div className="flex flex-col items-center gap-2">
                    <span>
                      {searchText.trim() && (readiness || statuses.length > 0)
                        ? "没有符合条件的站点（当前视图可能隐藏了「预判跳过 / 不可用」站点）"
                        : "没有符合条件的站点"}
                    </span>
                    {searchText.trim() && (readiness || statuses.length > 0) && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => {
                          setReadiness(undefined);
                          setStatuses([]);
                          setPage(1);
                        }}
                      >
                        取消状态限制后搜索
                      </Button>
                    )}
                  </div>
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </DetailsTable>
        {sites.data?.restricted &&
          (page >= (sites.data.maxVisiblePages ?? 3)) &&
          ((sites.data.hiddenCount ?? 0) > 0 || page > (sites.data.maxVisiblePages ?? 3)) && (
            <CatalogBlurMask
              hiddenCount={sites.data.hiddenCount ?? 0}
              maxVisiblePages={sites.data.maxVisiblePages ?? 3}
              maxVisibleItems={sites.data.maxVisibleItems ?? 75}
              total={sites.data.total}
              overLimitPage={page > (sites.data.maxVisiblePages ?? 3)}
              onBackToLastPage={() => setPage(sites.data?.maxVisiblePages ?? 3)}
              onAutoPublish={
                sites.data.total > 0
                  ? () => setPublishBatch({ filter: currentFilter, summary: filterSummary })
                  : undefined
              }
            />
          )}
        {sites.data && <Pager data={sites.data} onChange={setPage} />}
      </section>

      {isAdmin && dialog === "tags" && <TagManagerDialog onClose={() => setDialog(null)} onChanged={refresh} />}
      {isAdmin && dialog === "backfill" && <BackfillDialog onClose={() => { setDialog(null); refresh(); }} onChanged={refresh} />}
      {isAdmin && !cloud && dialog === "dataforseo" && <DataForSeoDialog onClose={() => { setDialog(null); refresh(); }} onChanged={refresh} />}
      {isAdmin && dialog === "metrics" && (
        <MetricsEnrichDialog
          onClose={() => { setDialog(null); refresh(); }}
          onChanged={refresh}
          onOpenDataForSeo={!cloud ? () => setDialog("dataforseo") : undefined}
        />
      )}
      {isAdmin && dialog === "miner" && (
        <MinerDialog
          onClose={() => { setDialog(null); refresh(); }}
          onChanged={refresh}
          onOpenDataForSeo={!cloud ? () => setDialog("dataforseo") : undefined}
        />
      )}
      {isAdmin && dialog === "add-site" && <AddSiteDialog onClose={() => setDialog(null)} onAdded={(host) => { setDialog(null); refresh(); setSiteHost(host); }} />}
      {isAdmin && dialog === "blacklist" && <BlacklistDialog onClose={() => setDialog(null)} onChanged={refresh} />}
      {siteHost && (
        <SiteDialog
          host={siteHost}
          meta={meta.data}
          isAdmin={isAdmin}
          onClose={() => setSiteHost(null)}
          onChanged={refresh}
          onOpenJob={(id) => { setSiteHost(null); setJobId(id); }}
          onCreateBatch={(kind, hosts) => { setSiteHost(null); if (kind === "explore") setExplore({ hosts }); else setPublishBatch({ hosts }); }}
        />
      )}
      {jobId && <JobDialog id={jobId} meta={meta.data} onClose={() => setJobId(null)} onChanged={refresh} onOpenSite={(host) => { setJobId(null); setSiteHost(host); }} />}
      {explore && (
        <ExploreDialog
          hosts={explore.hosts}
          filter={explore.filter}
          total={explore.total}
          summary={explore.summary}
          onClose={() => setExplore(null)}
          onCreated={(message) => {
            setExplore(null);
            setSelected(new Set());
            emitNotice(message);
            refresh();
          }}
        />
      )}
      {publishBatch && (
        <PickProjectDialog
          projects={projects.data ?? []}
          defaultProjectId={notPostedFor || activeProject?.id || undefined}
          hosts={publishBatch.hosts}
          presetFilter={publishBatch.filter}
          presetSummary={publishBatch.summary}
          meta={meta.data}
          runnerPaused={runnerPaused}
          onClose={() => setPublishBatch(null)}
          onCreated={(message, projectId, batchId) => {
            setPublishBatch(null);
            onPublished?.(projectId, batchId);
            setSelected(new Set());
            emitNotice(message);
            refresh();
          }}
        />
      )}
    </div>
  );
}

/** Publishing always belongs to one project: pick it (or use active project filter), then reuse the normal publish dialog. */
function PickProjectDialog({
  projects,
  defaultProjectId,
  hosts,
  presetFilter,
  presetSummary,
  meta,
  runnerPaused,
  onClose,
  onCreated,
}: {
  projects: ProjectWithCounts[];
  defaultProjectId?: string;
  hosts?: string[];
  presetFilter?: SiteFilterPayload;
  presetSummary?: string;
  meta: Meta | null;
  runnerPaused: boolean;
  onClose: () => void;
  onCreated: (message: string, projectId: string, batchId?: string) => void;
}) {
  const [projectId, setProjectId] = useState<string | null>(defaultProjectId ?? (projects.length === 1 ? projects[0].id : null));
  const project = projects.find((p) => p.id === projectId);
  if (project) {
    return (
      <PublishDialog
        project={project}
        hosts={hosts}
        presetFilter={presetFilter}
        presetSummary={presetSummary}
        meta={meta}
        runnerPaused={runnerPaused}
        onClose={onClose}
        onCreated={onCreated}
      />
    );
  }
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>选择要发布的项目</DialogTitle>
          <DialogDescription>
            {hosts
              ? `将 ${hosts.slice(0, 3).join("、")}${hosts.length > 3 ? ` 等 ${hosts.length} 个站点` : ""} 发布给哪个项目？`
              : `将当前筛选（${presetSummary || "外链库"}）的站点发布给哪个项目？`}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-1">
          {projects.map((p) => (
            <Button key={p.id} variant="outline" className="justify-start" onClick={() => setProjectId(p.id)}>
              {p.name}
            </Button>
          ))}
          {!projects.length && <p className="text-sm text-muted-foreground">还没有项目，请先在「项目管理」里创建。</p>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            取消
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
