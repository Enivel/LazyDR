"use client";

import { useState } from "react";
import { AlertTriangle, Cloud, Compass, Pickaxe, Play, Plus, RefreshCw, Square, Wallet } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { isLocalWorkbench, send, shortDate, type SiteMinerStatus } from "./api";
import { ErrorNotice, useResource } from "./common";
import { type DataForSeoStatus } from "./dataforseo-dialog";

const USD_TO_CNY = 7.25;
const DFS_BACKLINKS_BASE = 0.024;
const DFS_BACKLINKS_ROW = 0.000036;
const fmtUsd = (n: number) => `$${n < 0.01 ? n.toFixed(4) : n < 10 ? n.toFixed(2) : n.toFixed(1)}`;
const fmtCny = (n: number) => {
  const cny = n * USD_TO_CNY;
  return `¥${cny < 1 ? cny.toFixed(2) : cny < 10 ? cny.toFixed(1) : Math.round(cny)}`;
};

const STAGE_LABELS: Record<SiteMinerStatus["stage"], string> = {
  idle: "空闲",
  fetching_devto: "正在收集公共新品种子站",
  discovering_project_competitors: "正在按本地项目发现同行竞品种子",
  screening_seeds: "正在预筛种子站体量（权重区间）",
  mining_seed: "正在反查种子站入站外链",
  enriching_sites: "正在本地预筛并打标后上传成品站",
  waiting: "种子间隔等待中",
  cooldown: "频控冷却中",
};

export function MinerDialog({
  onClose,
  onChanged,
  onOpenDataForSeo,
}: {
  onClose: () => void;
  onChanged?: () => void;
  onOpenDataForSeo?: () => void;
}) {
  const [version, setVersion] = useState(0);
  const localAdmin = isLocalWorkbench();
  const resource = useResource<SiteMinerStatus>("sites/miner", 3000, version);
  const dfsResource = useResource<DataForSeoStatus>(localAdmin ? "dataforseo" : null, 15000, version);
  const data = resource.data;
  const dfs = dfsResource.data;
  const dataForSeoActive = Boolean(data?.dataForSeoEnabled ?? dfs?.config.enabled);

  const [autoEnabled, setAutoEnabled] = useState(true);
  const [dailySeedLimit, setDailySeedLimit] = useState("10");
  const [minSeedCount, setMinSeedCount] = useState("2");
  const [minAuthorityScore, setMinAuthorityScore] = useState("10");
  const [intervalSec, setIntervalSec] = useState("120");
  const [pageSize, setPageSize] = useState("150");
  const [seedMinAs, setSeedMinAs] = useState("10");
  const [seedMaxAs, setSeedMaxAs] = useState("35");
  const [scheduleIntervalDays, setScheduleIntervalDays] = useState("7");
  const [maxHighRankUnexplored, setMaxHighRankUnexplored] = useState("500");
  const [enableProjectCompetitors, setEnableProjectCompetitors] = useState(true);
  const [enablePublicSeeds, setEnablePublicSeeds] = useState(true);
  const [enableCloudCoordination, setEnableCloudCoordination] = useState(true);
  const [initialized, setInitialized] = useState(false);

  const [manualText, setManualText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // 每次打开只用首份配置初始化，后续状态轮询不覆盖正在编辑的字段。
  if (data && !initialized) {
    setAutoEnabled(data.config.autoEnabled);
    setDailySeedLimit(String(data.config.dailySeedLimit));
    setMinSeedCount(String(data.config.minSeedCount));
    setMinAuthorityScore(String(data.config.minAuthorityScore));
    setIntervalSec(String(data.config.intervalSec));
    setPageSize(String(data.config.pageSize ?? 150));
    setSeedMinAs(String(data.config.seedMinAs ?? 10));
    setSeedMaxAs(String(data.config.seedMaxAs ?? 35));
    setScheduleIntervalDays(String(data.config.scheduleIntervalDays ?? 7));
    setMaxHighRankUnexplored(String(data.config.maxHighRankUnexplored ?? 500));
    setEnableProjectCompetitors(data.config.enableProjectCompetitors ?? true);
    setEnablePublicSeeds(data.config.enablePublicSeeds ?? true);
    setEnableCloudCoordination(data.config.enableCloudCoordination ?? true);
    setInitialized(true);
  }

  const buildPayload = () => {
    const parsedSeedMinAs = Math.max(0, Math.min(100, Number(seedMinAs) || 0));
    const parsedSeedMaxAs = Math.max(parsedSeedMinAs, Math.max(10, Math.min(100, Number(seedMaxAs) || 35)));
    return {
      autoEnabled,
      dailySeedLimit: Math.max(1, Math.min(200, Number(dailySeedLimit) || 10)),
      minSeedCount: Math.max(2, Math.min(10, Number(minSeedCount) || 2)),
      minAuthorityScore: Math.max(0, Math.min(100, Number(minAuthorityScore) || 0)),
      intervalSec: Math.max(15, Math.min(1800, Number(intervalSec) || 120)),
      pageSize: Math.max(10, Math.min(500, Number(pageSize) || 150)),
      seedMinAs: parsedSeedMinAs,
      seedMaxAs: parsedSeedMaxAs,
      scheduleIntervalDays: Math.max(1, Math.min(30, Number(scheduleIntervalDays) || 7)),
      maxHighRankUnexplored: Math.max(0, Math.min(100000, Number(maxHighRankUnexplored) || 0)),
      enableProjectCompetitors,
      enablePublicSeeds,
      enableCloudCoordination,
    };
  };

  const act = async (fn: () => Promise<unknown>, okMessage: string) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await fn();
      setNotice(okMessage);
      setVersion((v) => v + 1);
      onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "操作失败");
    } finally {
      setBusy(false);
    }
  };

  const addSeeds = async () => {
    if (!manualText.trim()) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await send<{ added: number; total: number; accepted: string[] }>("sites/miner/seeds", { text: manualText });
      setManualText("");
      setNotice(`已加入 ${res.added} 个新同行种子站（本次识别 ${res.accepted.length} 个域名，种子池共 ${res.total} 个）。`);
      setVersion((v) => v + 1);
      onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "添加种子站失败");
    } finally {
      setBusy(false);
    }
  };

  const collectSeedsNow = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await send<{ added: number; total: number; devtoAdded: number; showhnAdded: number; projectAdded?: number }>("sites/miner/collect", {});
      const projectPart = res.projectAdded ? `项目竞品 +${res.projectAdded}、` : "";
      setNotice(`收集完成：新增 ${res.added} 个同行站（${projectPart}dev.to +${res.devtoAdded}、Show HN +${res.showhnAdded}），种子池共 ${res.total} 个。`);
      setVersion((v) => v + 1);
      onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "收集同行站失败");
    } finally {
      setBusy(false);
    }
  };

  const discoverProjectCompetitorsNow = async () => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await send<{ manualAdded: number; discoveredAdded: number; added: number; checkedProjects: number; total: number }>(
        "sites/miner/collect-project-seeds",
        { force: true },
      );
      setNotice(
        `项目垂直竞品同步完成：扫描 ${res.checkedProjects} 个项目，手填竞品 +${res.manualAdded}、自动发现 +${res.discoveredAdded}，种子池共 ${res.total} 个。`,
      );
      setVersion((v) => v + 1);
      onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "按项目发现竞品失败");
    } finally {
      setBusy(false);
    }
  };

  const stats = data?.stats;
  const daily = data?.daily;

  // 按当前输入框里的省钱策略实时估算 DataForSEO 成本（修改任一参数立即联动）
  const estSeeds = Math.max(1, Math.min(200, Number(dailySeedLimit) || 10));
  const estPageSize = Math.max(10, Math.min(500, Number(pageSize) || 150));
  const estMinRank = Math.max(0, Math.min(100, Number(minAuthorityScore) || 0));
  const estScheduleDays = Math.max(1, Math.min(30, Number(scheduleIntervalDays) || 7));
  const estMaxStock = Math.max(0, Math.min(100000, Number(maxHighRankUnexplored) || 0));
  const currentHighRankStock = data?.highRankUnexplored ?? 0;
  const estStandby = estMaxStock > 0 && currentHighRankStock >= estMaxStock;
  const perSeedUsd = DFS_BACKLINKS_BASE + estPageSize * DFS_BACKLINKS_ROW;
  const roundBacklinksUsd = estSeeds * perSeedUsd;
  // 大包单接口 Rank 预筛（最多 500 个/批仅 1 次请求，约 $0.031 ~ $0.042）
  const screenOneBatchUsd = DFS_BACKLINKS_BASE + 250 * DFS_BACKLINKS_ROW;
  const roundTotalUsd = roundBacklinksUsd + screenOneBatchUsd;
  const runsPerMonth = 30 / estScheduleDays;
  const monthlyMinUsd = estStandby ? 0 : runsPerMonth * roundBacklinksUsd * 0.5 + 4 * screenOneBatchUsd;
  const monthlyMaxUsd = estStandby ? 0 : runsPerMonth * roundBacklinksUsd + 8 * screenOneBatchUsd;
  const dailyCapUsd = dfs?.config.dailyLimitUsd ?? null;
  const monthlyCapUsd = dfs?.config.monthlyLimitUsd ?? null;
  const cappedMonthlyMax = monthlyCapUsd != null ? Math.min(monthlyMaxUsd, monthlyCapUsd) : monthlyMaxUsd;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[88vh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Pickaxe className="size-4" />
            {data?.cloud?.active ? "协同自动挖链" : "自动挖链"}
          </DialogTitle>
          <DialogDescription>
            {data?.cloud?.active
              ? "优先从同行竞品发现外链来源。公共库会协调种子分配，避免重复反查，并汇总社区共同引用的站点。"
              : "从同行竞品发现外链来源，在本机筛选并去重入库。"}
          </DialogDescription>
        </DialogHeader>

        <ErrorNotice message={error ?? resource.error} />

        {data?.pausedKind && data.pausedReason && (
          <div className="flex items-start gap-2 rounded-lg border border-amber-500/50 bg-amber-500/10 p-3 text-xs text-amber-900 dark:text-amber-200">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            <div>
              <p className="font-medium">{data.pausedKind === "budget" ? "预算不足，挖链已暂停" : "挖链已暂停"}</p>
              <p className="mt-0.5 opacity-90">{data.pausedReason}</p>
            </div>
          </div>
        )}

        {notice && <div className="rounded-lg border bg-muted/40 px-3 py-2 text-xs">{notice}</div>}

        <div className="grid grid-cols-2 gap-3 rounded-lg border bg-muted/20 p-3 sm:grid-cols-4">
          <div>
            <p className="text-xs text-muted-foreground">独立种子池</p>
            <p className="text-lg font-semibold tabular-nums">{stats?.totalSeeds.toLocaleString() ?? "…"}</p>
            <p className="text-[11px] text-muted-foreground tabular-nums">
              已反查 {stats?.minedSeeds ?? 0} · 待查 {stats?.pendingSeeds ?? 0}
              {stats?.projectCompetitorSeeds ? ` · 项目竞品 ${stats.projectCompetitorSeeds}` : ""}
            </p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">今日已反查种子</p>
            <p className="text-lg font-semibold tabular-nums">
              {daily ? `${daily.seedsMined} / ${data?.config.dailySeedLimit}` : "…"}
            </p>
            <p className="text-[11px] text-muted-foreground tabular-nums">今日新发现 {daily?.seedsDiscovered ?? 0} 种子</p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">共同反链交集</p>
            <p className="text-lg font-semibold tabular-nums">{stats?.intersectionHosts.toLocaleString() ?? "…"}</p>
            <p className="text-[11px] text-muted-foreground tabular-nums">累计反链源 {stats?.uniqueReferrers.toLocaleString() ?? 0}</p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">累计新挖入库</p>
            <p className="text-lg font-semibold text-emerald-600 tabular-nums">{stats?.promotedTotal.toLocaleString() ?? "…"}</p>
            <p className="text-[11px] text-muted-foreground tabular-nums">今日新入库 {daily?.sitesPromoted ?? 0} 站</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs">
          <div className="flex items-center gap-2">
            <span className="text-muted-foreground">当前状态：</span>
            {data?.running ? (
              <Badge variant="secondary" className="gap-1">
                <RefreshCw className="size-3 animate-spin" />
                {STAGE_LABELS[data.stage]}
                {data.currentSeed ? ` (${data.currentSeed})` : ""}
              </Badge>
            ) : data?.collectingSeeds ? (
              <Badge variant="secondary" className="gap-1">
                <RefreshCw className="size-3 animate-spin" />
                正在收集新同行站…
              </Badge>
            ) : data?.pausedKind ? (
              <Badge variant="destructive">已暂停</Badge>
            ) : data?.inventoryStandby ? (
              <Badge variant="secondary">库存充足 · 省钱待机</Badge>
            ) : daily && data && daily.seedsMined >= data.config.dailySeedLimit ? (
              <Badge variant="outline">本轮配额已完成</Badge>
            ) : (
              <Badge variant="outline">空闲</Badge>
            )}
          </div>
          <div className="text-muted-foreground tabular-nums">
            {data?.nextActionAt
              ? `下次动作：${shortDate(data.nextActionAt)}`
              : data?.inventoryStandby
                ? `高权未探索 ${data.highRankUnexplored ?? 0} ≥ 水位 ${data.config.maxHighRankUnexplored ?? 500}`
                : data?.nextScheduledMineAt
                  ? `下次计划：${shortDate(data.nextScheduledMineAt)}`
                  : data?.lastRunAt
                    ? `最近完成：${shortDate(data.lastRunAt)}`
                    : data?.lastSeedCollectAt
                      ? `上次收种：${shortDate(data.lastSeedCollectAt)}`
                      : "尚未执行"}
          </div>
        </div>

        <div className="grid grid-cols-2 gap-3 text-xs sm:grid-cols-4">
          <label className="flex flex-col gap-1">
            <span className="text-muted-foreground">每轮反查种子数</span>
            <Input type="number" min={1} max={200} value={dailySeedLimit} onChange={(e) => setDailySeedLimit(e.target.value)} className="h-8 text-xs tabular-nums" />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-muted-foreground">精挖周期（天）</span>
            <Input type="number" min={1} max={30} value={scheduleIntervalDays} onChange={(e) => setScheduleIntervalDays(e.target.value)} className="h-8 text-xs tabular-nums" />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-muted-foreground">单站拉取（≤500）</span>
            <Input type="number" min={10} max={500} value={pageSize} onChange={(e) => setPageSize(e.target.value)} className="h-8 text-xs tabular-nums" />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-muted-foreground" title="查询时由 DataForSEO 服务端直接过滤低于此权重的垃圾站">最低 Rank（服务端直滤）</span>
            <Input type="number" min={0} max={100} value={minAuthorityScore} onChange={(e) => setMinAuthorityScore(e.target.value)} className="h-8 text-xs tabular-nums" />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-muted-foreground" title="高权（Rank≥20）未探索库存达到此数时自动待机不花钱，0=不限">高权库存水位（0=不限）</span>
            <Input type="number" min={0} max={100000} value={maxHighRankUnexplored} onChange={(e) => setMaxHighRankUnexplored(e.target.value)} className="h-8 text-xs tabular-nums" />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-muted-foreground">交集门槛（≥家）</span>
            <Input type="number" min={2} max={10} value={minSeedCount} onChange={(e) => setMinSeedCount(e.target.value)} className="h-8 text-xs tabular-nums" />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-muted-foreground">种子 Rank 下限</span>
            <Input type="number" min={0} max={100} value={seedMinAs} onChange={(e) => setSeedMinAs(e.target.value)} className="h-8 text-xs tabular-nums" />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-muted-foreground">种子 Rank 上限</span>
            <Input type="number" min={10} max={100} value={seedMaxAs} onChange={(e) => setSeedMaxAs(e.target.value)} className="h-8 text-xs tabular-nums" />
          </label>
        </div>

        {data?.cloud && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/15 px-3 py-2 text-xs">
            <div className="flex items-center gap-2">
              <Cloud className="size-3.5 text-sky-700" />
              <span className="font-medium">
                {data.cloud.active
                  ? "云端共享防撞车已开启"
                  : data.cloud.configured
                    ? "已关闭云端协同（当前仅单机挖链）"
                    : "当前为单机模式（未接入云端共享中心）"}
              </span>
            </div>
            <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground tabular-nums">
              {data.cloud.active && data.cloud.stats ? (
                <>
                  <span>云端种子 {data.cloud.stats.totalSeeds.toLocaleString()}（待查 {data.cloud.stats.pendingSeeds.toLocaleString()}）</span>
                  <span>· 锁定中 {data.cloud.stats.activeLeases}</span>
                  <span>· 全局交集 {data.cloud.stats.intersectionHosts.toLocaleString()}</span>
                </>
              ) : null}
              {daily?.skippedByCloud ? <span>· 今日云端防重跳过 {daily.skippedByCloud} 个</span> : null}
            </div>
          </div>
        )}

        <div className="space-y-2 rounded-lg border p-3 text-xs">
          <label className="flex cursor-pointer items-center gap-2">
            <Checkbox checked={autoEnabled} onCheckedChange={(checked) => setAutoEnabled(Boolean(checked))} />
            <span>开启自动精挖（每 {estScheduleDays} 天 1 轮，高权库存 ≥ {estMaxStock} 时自动待机）</span>
          </label>
          <label className="flex cursor-pointer items-center gap-2">
            <Checkbox checked={enableProjectCompetitors} onCheckedChange={(checked) => setEnableProjectCompetitors(Boolean(checked))} />
            <span>按本地项目自动发现同行竞品（同步手填竞品并按行业/关键词扩种，不上传项目隐私）</span>
          </label>
          <label className="flex cursor-pointer items-center gap-2">
            <Checkbox checked={enableCloudCoordination} onCheckedChange={(checked) => setEnableCloudCoordination(Boolean(checked))} />
            <span>协同挖链{data?.cloud?.configured ? "（与社区分配种子、汇总共同来源）" : "（公共外链库连接后自动生效）"}</span>
          </label>
          <label className="flex cursor-pointer items-center gap-2">
            <Checkbox checked={enablePublicSeeds} onCheckedChange={(checked) => setEnablePublicSeeds(Boolean(checked))} />
            <span>同时收集公共新品榜单种子（dev.to + Show HN）</span>
          </label>
        </div>

        {/* 实时成本预估与预算硬顶保护 */}
        <div className="space-y-2 rounded-xl border border-[#dce8f5] bg-[#f7fbff]/80 p-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 font-medium text-foreground">
              <Wallet className="size-3.5 text-sky-700" />
              <span>
                {!dataForSeoActive
                  ? "DataForSEO 凭据未启用（当前不会扣费）"
                  : !autoEnabled
                    ? "自动精挖未开启（手动挖掘按单轮成本估算）"
                    : "DataForSEO 实时成本预估"}
              </span>
            </div>
            {onOpenDataForSeo && (
              <button type="button" className="text-sky-700 hover:underline" onClick={onOpenDataForSeo}>
                {dataForSeoActive ? "查看预算与账单" : "去配置凭据与预算"}
              </button>
            )}
          </div>

          <div className="grid grid-cols-3 gap-2 rounded-lg border border-[#e6eff8] bg-background/80 p-2.5 tabular-nums">
            <div>
              <p className="text-[11px] text-muted-foreground">单种子反查</p>
              <p className="font-semibold text-foreground">{fmtUsd(perSeedUsd)}</p>
              <p className="text-[11px] text-muted-foreground">直滤 Rank≥{estMinRank} · {estPageSize} 条</p>
            </div>
            <div>
              <p className="text-[11px] text-muted-foreground">每轮（{estSeeds} 种子）</p>
              <p className="font-semibold text-foreground">约 {fmtUsd(roundTotalUsd)}</p>
              <p className="text-[11px] text-muted-foreground">约 {fmtCny(roundTotalUsd)} / 轮</p>
            </div>
            <div>
              <p className="text-[11px] text-muted-foreground">预计月消耗</p>
              <p className="font-semibold text-foreground">
                {estStandby ? "$0.00（待机）" : `${fmtUsd(monthlyMinUsd)} ~ ${fmtUsd(monthlyMaxUsd)}`}
              </p>
              <p className="text-[11px] text-muted-foreground">
                {estStandby ? `库存 ${currentHighRankStock}/${estMaxStock}` : `约 ${fmtCny(monthlyMinUsd)} ~ ${fmtCny(monthlyMaxUsd)}`}
              </p>
            </div>
          </div>

          <p className="text-[11px] leading-relaxed text-muted-foreground tabular-nums">
            已启用省钱策略：反查由 DataForSEO 服务端直滤低权垃圾站、预筛改用单接口 500 站大包 Rank 查询。
            {estStandby && `当前高权未探索站已有 ${currentHighRankStock.toLocaleString()} 个（达到水位 ${estMaxStock}），自动反查待机零扣费；手动点「立即开始挖掘」仍可随时执行。`}
            {dfs && (
              <>
                {" "}预算硬上限：
                <strong className="font-medium text-foreground">
                  日限 {dailyCapUsd === null ? "不限" : fmtUsd(dailyCapUsd)} · 月限 {fmtUsd(dfs.config.monthlyLimitUsd)}
                </strong>
                {!estStandby && monthlyCapUsd !== null && monthlyMaxUsd > monthlyCapUsd
                  ? `（实际最高受月限额截停在 ${fmtUsd(cappedMonthlyMax)}/月）。`
                  : "，超额前自动暂停。"}
              </>
            )}
          </p>
        </div>

        {/* 手动补充同行竞品种子站 */}
        <div className="flex flex-col gap-2 rounded-lg border p-3">
          <div className="flex items-center justify-between">
            <span className="text-xs font-medium">手动补充同行竞品种子站（优先反查）</span>
            <span className="text-[11px] text-muted-foreground">支持换行、逗号或空格分隔域名/网址</span>
          </div>
          <div className="flex gap-2">
            <Textarea
              rows={2}
              placeholder="例如：lmstudio.ai, cursor.com, raycast.com"
              value={manualText}
              onChange={(e) => setManualText(e.target.value)}
              className="min-h-14 text-xs"
            />
            <Button size="sm" variant="outline" disabled={busy || !manualText.trim()} onClick={() => void addSeeds()} className="shrink-0 self-end">
              <Plus data-icon="inline-start" />
              加入种子池
            </Button>
          </div>
        </div>

        {/* 热门交叉引用外链源预览 */}
        {stats && stats.topIntersections.length > 0 && (
          <div className="flex flex-col gap-1.5 rounded-lg border p-3">
            <p className="text-xs font-medium">高频共同引用外链来源（Top 10）</p>
            <div className="grid grid-cols-1 gap-1 text-xs sm:grid-cols-2">
              {stats.topIntersections.map((item) => (
                <div key={item.host} className="flex items-center justify-between gap-2 rounded bg-muted/30 px-2 py-1 tabular-nums">
                  <span className="truncate font-medium">{item.host}</span>
                  <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground">
                    <span>{item.seedCount} 家引用</span>
                    {item.authorityScore != null && <span>权重 {item.authorityScore}</span>}
                    {item.inLibrary && <Badge variant="secondary" className="h-4 px-1 text-[10px]">在库</Badge>}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        {data?.lastError && !data.pausedKind && (
          <p className="text-xs text-amber-700 dark:text-amber-300">最近提示：{data.lastError}</p>
        )}

        <DialogFooter className="flex flex-wrap items-center justify-between gap-2 sm:justify-between">
          <div className="flex items-center gap-2">
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void act(() => send("sites/miner/config", buildPayload()), "已保存自动挖链规则。")}
            >
              保存规则
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() => void discoverProjectCompetitorsNow()}
            >
              <Compass className="size-3.5" data-icon="inline-start" />
              按项目找竞品
            </Button>
            <Button
              size="sm"
              variant="outline"
              disabled={busy || Boolean(data?.collectingSeeds)}
              onClick={() => void collectSeedsNow()}
            >
              <RefreshCw className={data?.collectingSeeds ? "size-3.5 animate-spin" : "size-3.5"} data-icon="inline-start" />
              收集同行站
            </Button>
          </div>
          <div className="flex items-center gap-2">
            {data?.running ? (
              <Button size="sm" variant="destructive" disabled={busy} onClick={() => void act(() => send("sites/miner/stop"), "已发送停止信号。")}>
                <Square data-icon="inline-start" />
                停止挖掘
              </Button>
            ) : (
              <Button size="sm" disabled={busy} onClick={() => void act(() => send("sites/miner/start", buildPayload()), "已启动三步自动挖链。")}>
                <Play data-icon="inline-start" />
                {data?.pausedKind ? "继续挖掘" : "立即开始挖掘"}
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={onClose}>
              关闭
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
