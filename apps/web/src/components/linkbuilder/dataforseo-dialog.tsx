"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, ChevronLeft, ChevronRight, LoaderCircle, RefreshCw, Wallet } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { send } from "./api";
import { ErrorNotice, useResource } from "./common";

type Config = {
  enabled: boolean;
  source: "cli" | "manual";
  hasCredentials: boolean;
  dailyLimitUsd: number | null;
  monthlyLimitUsd: number;
  useForMiner: boolean;
  useForMetrics: boolean;
};
type Totals = { spentUsd: number; reservedUsd: number; remainingUsd: number | null; requests: number; pending: number };
type Account = { balanceUsd: number; spentUsd: number | null; date: string | null; timezone: string | null; checkedAt: string };
type DailyRow = Totals & {
  date: string;
  screeningUsd: number;
  backlinksUsd: number;
  metricsUsd: number;
  monitorUsd?: number;
};

export type MonitorProjectRow = {
  id: string;
  name: string;
  landingPageUrl: string;
  targetHost: string | null;
  selected: boolean;
  pendingSubmitted: number;
  pendingUncertain: number;
  liveCount: number;
  lastCheckedAt: string | null;
  lastDetailFetchedAt: string | null;
  lastNewDomains: number | null;
  lastLostDomains: number | null;
  lastFetchedLinks: number;
  lastPromotedCount: number;
  totalPromotedCount: number;
  lastOutcome: "promoted" | "synced" | "unchanged" | "error" | null;
  lastError: string | null;
};

export type MonthlyCostBucket = {
  active: boolean;
  minUsd: number;
  maxUsd: number;
  summary: string;
};

export type MonthlyEstimate = {
  rates: {
    backlinksBaseUsd: number;
    backlinksRowUsd: number;
    trafficBaseUsd: number;
    trafficRowUsd: number;
  };
  inputs: {
    selectedProjects: number;
    intervalDays: number;
    maxRowsPerProject: number;
    minerAutoEnabled: boolean;
    minerDailySeedLimit: number;
    minerPageSize: number;
    minerScheduleIntervalDays?: number;
    minerMaxHighRankUnexplored?: number;
    minerHighRankUnexplored?: number;
    metricsAutoEnabled: boolean;
    metricsDailyLimit: number;
    metricsBatchSize: number;
    metricsStaleDays: number;
    metricsMode?: "rank_first" | "full";
    metricsTrafficMinRank?: number;
    metricsPendingSites: number;
    metricsTotalSites: number;
  };
  monitor: MonthlyCostBucket;
  miner: MonthlyCostBucket;
  metrics: MonthlyCostBucket;
  totalMinUsd: number;
  totalMaxUsd: number;
};

export type MonitorConfig = {
  autoEnabled: boolean;
  intervalDays: number;
  projectIds: string[];
  maxRowsPerProject: number;
};

export type MonitorStatus = {
  running: boolean;
  config: MonitorConfig;
  lastRunAt: string | null;
  nextRunAt: string | null;
  lastRunSummary: {
    source: "auto" | "manual";
    startedAt: string;
    finishedAt: string;
    checkedProjects: number;
    fetchedProjects: number;
    skippedUnchanged: number;
    newLinksFound: number;
    promotedLive: number;
    errors: number;
    pausedReason: string | null;
  } | null;
  pausedReason: string | null;
  resumeOn: string | null;
  progress: {
    totalProjects: number;
    processedProjects: number;
    currentProjectName: string | null;
    promotedLive: number;
  } | null;
  projects: MonitorProjectRow[];
  estimate: MonthlyEstimate;
};

export type DataForSeoStatus = {
  readiness?: { state: string; message: string };
  config: Config;
  date: string;
  month: string;
  today: Totals;
  thisMonth: Totals;
  history: DailyRow[];
  monitor?: MonitorStatus;
};

export type DataForSeoFeatureTarget = "monitor" | "miner" | "metrics";

type Tab = "config" | "usage";
const USD_TO_CNY = 7.25;
export const dollars = (n: number | null | undefined) => n == null ? "待核实" : n.toLocaleString("en-US", {
  style: "currency", currency: "USD", minimumFractionDigits: 2, maximumFractionDigits: 6,
});
export const approxRange = (minUsd: number, maxUsd: number) => {
  if (minUsd <= 0 && maxUsd <= 0) return "$0.00 / 月";
  const fmt = (v: number) => `$${v < 0.01 ? v.toFixed(4) : v < 10 ? v.toFixed(2) : v.toFixed(1)}`;
  return Math.abs(maxUsd - minUsd) < 0.01 ? `约 ${fmt(maxUsd)} / 月` : `${fmt(minUsd)} ~ ${fmt(maxUsd)} / 月`;
};
export const approxCnyRange = (minUsd: number, maxUsd: number) => {
  if (minUsd <= 0 && maxUsd <= 0) return "¥0";
  const lo = minUsd * USD_TO_CNY;
  const hi = maxUsd * USD_TO_CNY;
  const fmt = (v: number) => (v < 1 ? v.toFixed(2) : v < 10 ? v.toFixed(1) : Math.round(v).toString());
  return Math.abs(hi - lo) < 0.5 ? `约 ¥${fmt(hi)}` : `约 ¥${fmt(lo)} ~ ¥${fmt(hi)}`;
};
const roundUsd = (v: number) => Math.round(Math.max(0, v) * 10000) / 10000;

/** 与服务端同源的估算函数：在凭据弹窗切换总开关时即时联动各已开启功能的月预估 */
function computeMasterToggleEstimate(base: MonthlyEstimate, enabled: boolean, monitorAutoEnabled: boolean): MonthlyEstimate {
  const r = base.rates;
  const inp = base.inputs;
  const selectedProjects = Math.max(0, Math.floor(inp.selectedProjects));
  const intervalDays = Math.max(1, Math.min(30, Math.floor(inp.intervalDays || 7)));
  const maxRows = Math.max(10, Math.min(1000, Math.floor(inp.maxRowsPerProject || 100)));

  const monitorActive = enabled && monitorAutoEnabled && selectedProjects > 0;
  let monitorMin = 0;
  let monitorMax = 0;
  if (monitorActive) {
    const runsPerMonth = 30 / intervalDays;
    const probePerRun = r.backlinksBaseUsd + selectedProjects * r.backlinksRowUsd;
    const lowDetailProjects = Math.max(1, Math.ceil(selectedProjects * 0.3));
    const lowDetailPerProject = r.backlinksBaseUsd + Math.min(25, maxRows) * r.backlinksRowUsd;
    const highDetailPerProject = r.backlinksBaseUsd + maxRows * r.backlinksRowUsd;
    monitorMin = runsPerMonth * (probePerRun + lowDetailProjects * lowDetailPerProject);
    monitorMax = runsPerMonth * (probePerRun + selectedProjects * highDetailPerProject);
  }
  const monitorSummary = !enabled
    ? "DataForSEO 总开关未启用"
    : !monitorAutoEnabled
      ? "未开启定时监控"
      : selectedProjects === 0
        ? "尚未勾选监控项目"
        : `已选 ${selectedProjects} 个项目 · 每 ${intervalDays} 天 1 次增量对账`;

  const minerIntervalDays = Math.max(1, Math.min(30, Math.floor(inp.minerScheduleIntervalDays ?? 7)));
  const minerMaxStock = Math.max(0, Math.floor(inp.minerMaxHighRankUnexplored ?? 500));
  const minerStock = Math.max(0, Math.floor(inp.minerHighRankUnexplored ?? 0));
  const minerStandby = minerMaxStock > 0 && minerStock >= minerMaxStock;
  const minerActive = enabled && inp.minerAutoEnabled && !minerStandby;
  let minerMin = 0;
  let minerMax = 0;
  if (minerActive) {
    const runsPerMonth = 30 / minerIntervalDays;
    const roundBacklinkCost = inp.minerDailySeedLimit * (r.backlinksBaseUsd + inp.minerPageSize * r.backlinksRowUsd);
    const monthlyScreenMin = 4 * (r.backlinksBaseUsd + 200 * r.backlinksRowUsd);
    const monthlyScreenMax = 8 * (r.backlinksBaseUsd + 300 * r.backlinksRowUsd);
    minerMax = runsPerMonth * roundBacklinkCost + monthlyScreenMax;
    minerMin = runsPerMonth * roundBacklinkCost * 0.5 + monthlyScreenMin;
  }
  const minerSummary = !enabled
    ? "DataForSEO 总开关未启用"
    : !inp.minerAutoEnabled
      ? "未开启自动精挖"
      : minerStandby
        ? `高权未探索库存充足（${minerStock}/${minerMaxStock}），已省钱待机`
        : `每 ${minerIntervalDays} 天精挖 ${inp.minerDailySeedLimit} 种子 · 每站 ${inp.minerPageSize} 条（服务端滤低权）`;

  const metricsMode = inp.metricsMode === "full" ? "full" : "rank_first";
  const metricsTrafficMinRank = Math.max(0, Math.min(100, Math.floor(inp.metricsTrafficMinRank ?? 20)));
  const metricsActive = enabled && inp.metricsAutoEnabled;
  let metricsMin = 0;
  let metricsMax = 0;
  if (metricsActive) {
    const batchSize = Math.max(5, Math.min(1000, inp.metricsBatchSize));
    const monthlyCapSites = inp.metricsDailyLimit * 30;
    const steadySitesPerMonth = Math.max(
      inp.metricsPendingSites,
      Math.ceil(inp.metricsTotalSites * (30 / Math.max(1, inp.metricsStaleDays))),
    );
    const maxSites = Math.min(monthlyCapSites, steadySitesPerMonth);
    const minSites = Math.min(maxSites, inp.metricsPendingSites > 0 ? Math.min(inp.metricsPendingSites, Math.ceil(maxSites * 0.5)) : Math.ceil(maxSites * 0.25));
    if (metricsMode === "rank_first") {
      const rankBatchCost = r.backlinksBaseUsd + batchSize * r.backlinksRowUsd;
      const trafficBatchCost = (r.backlinksBaseUsd + batchSize * r.backlinksRowUsd) + (r.trafficBaseUsd + batchSize * r.trafficRowUsd);
      const calcTwoStage = (sites: number) => {
        if (sites <= 0) return 0;
        const rankBatches = Math.ceil(sites / batchSize);
        const trafficSites = Math.ceil(sites * 0.35);
        const trafficBatches = trafficSites > 0 ? Math.ceil(trafficSites / batchSize) : 0;
        return rankBatches * rankBatchCost + trafficBatches * trafficBatchCost;
      };
      metricsMax = calcTwoStage(maxSites);
      metricsMin = calcTwoStage(minSites);
    } else {
      const costPerBatch =
        2 * (r.backlinksBaseUsd + batchSize * r.backlinksRowUsd) +
        (r.trafficBaseUsd + batchSize * r.trafficRowUsd);
      metricsMax = maxSites > 0 ? Math.ceil(maxSites / batchSize) * costPerBatch : 0;
      metricsMin = minSites > 0 ? Math.ceil(minSites / batchSize) * costPerBatch : 0;
    }
  }
  const metricsSummary = !enabled
    ? "DataForSEO 总开关未启用"
    : !inp.metricsAutoEnabled
      ? "未开启自动补全"
      : `${metricsMode === "rank_first" ? `先查权重、Rank≥${metricsTrafficMinRank} 补流量` : "三项全量"} · 每批 ${inp.metricsBatchSize} 站 · ${inp.metricsStaleDays} 天周期`;

  return {
    ...base,
    monitor: { active: monitorActive, minUsd: roundUsd(monitorMin), maxUsd: roundUsd(monitorMax), summary: monitorSummary },
    miner: { active: minerActive, minUsd: roundUsd(minerMin), maxUsd: roundUsd(minerMax), summary: minerSummary },
    metrics: { active: metricsActive, minUsd: roundUsd(metricsMin), maxUsd: roundUsd(metricsMax), summary: metricsSummary },
    totalMinUsd: roundUsd(monitorMin + minerMin + metricsMin),
    totalMaxUsd: roundUsd(monitorMax + minerMax + metricsMax),
  };
}

function BudgetMeter({ label, totals, limit }: { label: string; totals: Totals; limit: number | null }) {
  const ratio = limit === null ? 0 : limit === 0 ? 100 : Math.min(100, (totals.spentUsd + totals.reservedUsd) / limit * 100);
  return (
    <div className="min-w-0 space-y-1.5 text-xs tabular-nums">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        <span className="text-muted-foreground">{label}已消费</span>
        <span><strong className="text-sm">{dollars(totals.spentUsd)}</strong> <span className="text-muted-foreground">/ {limit === null ? "不设日限" : dollars(limit)}</span></span>
      </div>
      {limit !== null && (
        <div className="h-1.5 overflow-hidden rounded-full bg-muted">
          <div className={cn("h-full rounded-full", ratio >= 85 ? "bg-amber-500" : "bg-sky-500")} style={{ width: ratio + "%" }} />
        </div>
      )}
      <div className="flex flex-wrap justify-between gap-1 text-muted-foreground">
        <span>{totals.requests} 次请求{totals.pending > 0 && ` · 预留 ${dollars(totals.reservedUsd)}`}</span>
        {totals.remainingUsd !== null && <span className={totals.remainingUsd === 0 ? "text-amber-700" : ""}>剩余 {dollars(totals.remainingUsd)}</span>}
      </div>
    </div>
  );
}

function Summary({ data, estimate }: { data: DataForSeoStatus; estimate?: MonthlyEstimate }) {
  const est = estimate ?? data.monitor?.estimate;
  const exceedsLimit = Boolean(est && est.totalMaxUsd > data.config.monthlyLimitUsd && data.config.monthlyLimitUsd > 0);
  return (
    <div className={cn("grid gap-4 sm:gap-5", est ? "sm:grid-cols-3" : "sm:grid-cols-2")}>
      <BudgetMeter label="今日" totals={data.today} limit={data.config.dailyLimitUsd} />
      <BudgetMeter label="本月" totals={data.thisMonth} limit={data.config.monthlyLimitUsd} />
      {est && (
        <div className="min-w-0 space-y-1.5 text-xs tabular-nums">
          <div className="flex flex-wrap items-baseline justify-between gap-x-2">
            <span className="text-muted-foreground">预计月消耗</span>
            <strong className="text-sm text-foreground">{approxRange(est.totalMinUsd, est.totalMaxUsd)}</strong>
          </div>
          <div className="flex flex-wrap justify-between gap-1 text-muted-foreground">
            <span>{approxCnyRange(est.totalMinUsd, est.totalMaxUsd)} / 月</span>
            {exceedsLimit && <span className="text-amber-700">高于月限额</span>}
          </div>
        </div>
      )}
    </div>
  );
}

function featureBadgeLabel(key: DataForSeoFeatureTarget, estimate: MonthlyEstimate, enabled: boolean): { text: string; active: boolean } {
  if (!enabled) return { text: "总开关未启", active: false };
  if (key === "monitor") {
    if (estimate.monitor.active) return { text: "已开启", active: true };
    if (estimate.monitor.summary.includes("未勾选") || estimate.monitor.summary.includes("未选择")) return { text: "未选项目", active: false };
    return { text: "未开启", active: false };
  }
  if (key === "miner") {
    if (estimate.miner.active) return { text: "已开启", active: true };
    if (estimate.miner.summary.includes("省钱待机")) return { text: "省钱待机", active: false };
    return { text: "未开启", active: false };
  }
  return estimate.metrics.active ? { text: "已开启", active: true } : { text: "未开启", active: false };
}

function EnabledFeaturesEstimate({
  estimate,
  enabled,
  monthlyLimitUsd,
  compact = false,
  onNavigateFeature,
}: {
  estimate: MonthlyEstimate;
  enabled: boolean;
  monthlyLimitUsd: number;
  compact?: boolean;
  onNavigateFeature?: (target: DataForSeoFeatureTarget) => void;
}) {
  const rows: Array<{ key: DataForSeoFeatureTarget; label: string; location: string; bucket: MonthlyCostBucket }> = [
    { key: "monitor", label: "项目外链监控", location: "待审追踪 → 外链监控", bucket: estimate.monitor },
    { key: "miner", label: "自动挖链", location: "外链库 → 自动挖链", bucket: estimate.miner },
    { key: "metrics", label: "站点指标自动补全", location: "外链库 → 指标补全", bucket: estimate.metrics },
  ];
  const exceedsMax = estimate.totalMaxUsd > monthlyLimitUsd && estimate.totalMaxUsd > 0;
  const exceedsMin = estimate.totalMinUsd > monthlyLimitUsd && estimate.totalMinUsd > 0;
  return (
    <div className={cn("rounded-xl border border-[#dce8f5] bg-[#f7fbff]/80 text-xs", compact ? "p-3" : "p-3.5")}>
      <div className="flex flex-wrap items-baseline justify-between gap-2 pb-2">
        <span className="font-medium text-foreground">已开启功能与月消耗预估</span>
        <span className="tabular-nums">
          <strong className="text-sm text-foreground">{approxRange(estimate.totalMinUsd, estimate.totalMaxUsd)}</strong>
          <span className="ml-1.5 text-muted-foreground">（{approxCnyRange(estimate.totalMinUsd, estimate.totalMaxUsd)}）</span>
        </span>
      </div>
      <div className="divide-y divide-[#e6eff8] border-t border-[#e6eff8]">
        {rows.map((item) => {
          const badge = featureBadgeLabel(item.key, estimate, enabled);
          return (
            <div key={item.key} className="flex flex-wrap items-center justify-between gap-2 py-2.5">
              <div className="min-w-0 space-y-0.5">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className={cn("font-medium", badge.active ? "text-foreground" : "text-muted-foreground")}>
                    {item.label}
                  </span>
                  <Badge variant={badge.active ? "secondary" : "outline"} className="h-4 px-1.5 text-[10px]">
                    {badge.text}
                  </Badge>
                  {onNavigateFeature ? (
                    <button
                      type="button"
                      onClick={() => onNavigateFeature(item.key)}
                      className="inline-flex items-center gap-0.5 text-[11px] text-sky-700 hover:underline"
                    >
                      <span>{item.location}</span>
                      <ArrowUpRight className="size-3" />
                    </button>
                  ) : (
                    <span className="text-[11px] text-muted-foreground">{item.location}</span>
                  )}
                </div>
                <p className="text-[11px] text-muted-foreground">{item.bucket.summary}</p>
              </div>
              <span className={cn("shrink-0 tabular-nums", item.bucket.active ? "font-medium text-foreground" : "text-muted-foreground")}>
                {approxRange(item.bucket.minUsd, item.bucket.maxUsd)}
              </span>
            </div>
          );
        })}
      </div>
      {exceedsMax && (
        <p className="mt-2 rounded-lg bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-800">
          {exceedsMin
            ? `预估月消耗高于当前月限额（${dollars(monthlyLimitUsd)}），达到限额后将自动暂停后续付费请求。`
            : `预估上限略高于当前月限额（${dollars(monthlyLimitUsd)}），若实际增长较多会触及限额并自动暂停。`}
        </p>
      )}
      <p className="mt-2 text-[11px] leading-relaxed text-muted-foreground">
        按单次请求 $0.024 + 每条 $0.000036（流量接口 $0.012 + $0.00012/条）实时估算；各功能的开关与参数请在对应功能页面管理。
      </p>
    </div>
  );
}

function DailyUsageTable({ data, maxHeightClass = "max-h-72" }: { data: DataForSeoStatus; maxHeightClass?: string }) {
  const [selection, setSelection] = useState<string | null>(null);
  const month = selection ?? data.month;
  const previous = useResource<DataForSeoStatus>(month === data.month ? null : "dataforseo?month=" + month, 0, 0);
  const rows = (month === data.month ? data : previous.data)?.history;
  function move(delta: number) {
    const [year, m] = month.split("-").map(Number);
    const next = new Date(Date.UTC(year, m - 1 + delta, 1)).toISOString().slice(0, 7);
    setSelection(next === data.month ? null : next);
  }
  return (
    <div className="space-y-2.5 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="font-medium">本机每日消费记录 · 美元</span>
        <div className="flex items-center gap-1.5">
          <Button size="icon-sm" variant="ghost" aria-label="上个月" onClick={() => move(-1)}><ChevronLeft /></Button>
          <span className="tabular-nums">{month}</span>
          <Button size="icon-sm" variant="ghost" aria-label="下个月" disabled={month >= data.month} onClick={() => move(1)}><ChevronRight /></Button>
        </div>
      </div>
      <ErrorNotice message={previous.error} />
      <div className={cn(maxHeightClass, "overflow-auto rounded-xl border")}>
        <div className="divide-y sm:hidden">
          {rows?.map((row) => (
            <div key={row.date} className="space-y-2 p-3 tabular-nums">
              <div className="flex flex-wrap items-center justify-between gap-1">
                <span className="font-medium">{row.date.slice(5)} · {row.requests} 次请求</span>
                <strong>已消费 {dollars(row.spentUsd)}</strong>
              </div>
              <div className="grid grid-cols-2 gap-1.5 text-muted-foreground">
                <span>种子预筛：{dollars(row.screeningUsd)}</span>
                <span>竞品反查：{dollars(row.backlinksUsd)}</span>
                <span>指标补全：{dollars(row.metricsUsd)}</span>
                <span>项目监控：{dollars(row.monitorUsd ?? 0)}</span>
              </div>
              {row.pending > 0 && <p className="text-amber-700">预留 {dollars(row.reservedUsd)}（{row.pending} 次）</p>}
            </div>
          ))}
        </div>
        <table className={cn(rows?.length && "max-sm:hidden", "w-full whitespace-nowrap text-right tabular-nums [&_td]:px-2.5 [&_td]:py-2.5 [&_th]:px-2.5 [&_th]:py-2 [&_th]:font-medium")}>
          <thead className="sticky top-0 bg-muted text-muted-foreground">
            <tr>
              <th className="text-left">日期</th>
              <th>请求</th>
              <th>预筛</th>
              <th>反查</th>
              <th>指标补全</th>
              <th>项目监控</th>
              <th>已消费</th>
              <th>预留</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {rows?.map((row) => (
              <tr key={row.date}>
                <td className="text-left">{row.date.slice(5)}</td>
                <td>{row.requests}</td>
                <td>{dollars(row.screeningUsd)}</td>
                <td>{dollars(row.backlinksUsd)}</td>
                <td>{dollars(row.metricsUsd)}</td>
                <td>{dollars(row.monitorUsd ?? 0)}</td>
                <td className="font-medium">{dollars(row.spentUsd)}</td>
                <td>{row.pending ? dollars(row.reservedUsd) : "—"}</td>
              </tr>
            ))}
            {!rows?.length && (
              <tr>
                <td colSpan={8} className="h-20 text-center text-muted-foreground">
                  {previous.error ? "无法加载账单" : rows ? "这个月还没有本机计费请求" : "读取中…"}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
      <p className="leading-relaxed text-muted-foreground">
        只列出有请求的日期。已消费按接口回执统计，预留包含执行中或待核实的请求，也会占用预算。账户其他工具的消费不计入本机限额。
      </p>
    </div>
  );
}

/** 系统设置页的 DataForSEO 面板：只管理凭据、预算限额，以及只读展示各功能启用状态、月消耗预估与消费账单 */
export function DataForSeoPanel({
  version,
  onChanged,
  onNavigateFeature,
}: {
  version: number;
  onChanged: () => void;
  onNavigateFeature?: (target: DataForSeoFeatureTarget) => void;
}) {
  const { data, error, refresh } = useResource<DataForSeoStatus>("dataforseo", 30000, version);
  const [tab, setTab] = useState<Tab | null>(null);

  return (
    <section className="ws-surface space-y-4 rounded-2xl p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-sky-100 text-sky-700"><Wallet className="size-4" /></span>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold">DataForSEO 凭据与费用</h2>
              {data && (
                <Badge variant={data.config.enabled ? "secondary" : "outline"}>
                  {data.config.enabled ? "已启用" : "未启用"}
                </Badge>
              )}
              {data && (
                <span className="text-xs text-muted-foreground">
                  {data.config.source === "cli" ? "本机 CLI 凭据" : data.config.hasCredentials ? "已保存手动凭据" : "未填写手动凭据"}
                </span>
              )}
            </div>
            <p className="mt-0.5 text-xs text-muted-foreground">
              管理 API 凭据、日/月预算上限并汇总已开启功能的消耗情况；具体业务功能请在对应页面开启。
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" onClick={() => setTab("config")}>配置凭据与预算</Button>
          <Button size="sm" variant="outline" onClick={() => setTab("usage")}>完整账单</Button>
        </div>
      </div>

      <ErrorNotice message={error} />
      {data?.config.enabled && data.readiness && (
        <p className="text-sm text-muted-foreground" role="status">{data.readiness.message}</p>
      )}
      {data && <Summary data={data} />}

      {data?.monitor?.estimate && (
        <EnabledFeaturesEstimate
          estimate={data.monitor.estimate}
          enabled={data.config.enabled}
          monthlyLimitUsd={data.config.monthlyLimitUsd}
          compact
          onNavigateFeature={onNavigateFeature}
        />
      )}

      {data && (
        <div className="border-t pt-4">
          <DailyUsageTable data={data} maxHeightClass="max-h-56" />
        </div>
      )}

      {tab && (
        <DataForSeoDialog
          initial={tab}
          onClose={() => setTab(null)}
          onChanged={() => {
            void refresh();
            onChanged();
          }}
        />
      )}
    </section>
  );
}

type Draft = {
  source: Config["source"];
  enabled: boolean;
  daily: string;
  monthly: string;
  login: string;
  key: string;
  clear: boolean;
};

function draftOf(data: DataForSeoStatus): Draft {
  const cfg = data.config;
  return {
    source: cfg.source,
    enabled: cfg.enabled,
    daily: String(cfg.dailyLimitUsd ?? ""),
    monthly: String(cfg.monthlyLimitUsd),
    login: "",
    key: "",
    clear: false,
  };
}

export function DataForSeoDialog({ initial = "config", onClose, onChanged }: { initial?: Tab; onClose: () => void; onChanged: () => void }) {
  const { data, error, refresh } = useResource<DataForSeoStatus>("dataforseo", 10000);
  const [tab, setTab] = useState(initial);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState<"save" | "test" | null>(null);
  const [notice, setNotice] = useState("");
  const [failure, setFailure] = useState<string | null>(null);
  const [account, setAccount] = useState<Account | null>(null);
  const form = draft ?? (data ? draftOf(data) : null);
  const feedback = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (failure || notice) feedback.current?.scrollIntoView({ block: "nearest" });
  }, [failure, notice]);

  function edit(patch: Partial<Draft>) {
    if (!form) return;
    setDraft({ ...form, ...patch });
    setNotice("");
    setFailure(null);
    if ("source" in patch || "key" in patch || "login" in patch || "clear" in patch) setAccount(null);
  }

  const liveEstimate = data?.monitor?.estimate && form
    ? computeMasterToggleEstimate(data.monitor.estimate, form.enabled, data.monitor.config.autoEnabled)
    : data?.monitor?.estimate;

  const parsedMonthlyLimit = form && /^\d*\.?\d*$/.test(form.monthly) && form.monthly !== ""
    ? Number(form.monthly)
    : (data?.config.monthlyLimitUsd ?? 5);

  async function submit(action: "test" | "save") {
    if (!form || !data || busy) return;
    const current = tab === "config" ? form : draftOf(data);
    const manual = current.source === "manual";
    const login = current.login.trim();
    const apiKey = current.key.trim();
    const replace = manual && !!(login || apiKey);
    const valid = (amount: string) => /^(?:\d+\.?\d{0,6}|\.\d{1,6})$/.test(amount) && Number(amount) <= 1_000_000;
    if (!valid(current.monthly) || (current.daily !== "" && !valid(current.daily))) {
      setFailure("限额应为 0 至 100 万美元，最多 6 位小数。月限额必填。");
      return;
    }
    if (manual && ((replace && (!login || !apiKey)) || (!replace && (!data.config.hasCredentials || current.clear) && (current.enabled || action === "test")))) {
      setFailure("请同时填写 API Login 和 API Key。");
      return;
    }
    setBusy(action);
    setFailure(null);
    setNotice("");
    try {
      const saving = action === "save";
      const payload: Record<string, unknown> = {
        source: current.source,
        enabled: current.enabled,
        dailyLimitUsd: current.daily === "" ? null : Number(current.daily),
        monthlyLimitUsd: Number(current.monthly),
        // 业务功能开关归位到各自功能页，凭据层保持放行，避免旧字段静默阻塞。
        useForMiner: true,
        useForMetrics: true,
        clearCredentials: current.clear,
        ...(replace ? { credentials: { login, apiKey } } : {}),
      };
      const result = await send<DataForSeoStatus & { account: Account | null }>(
        saving ? "dataforseo" : "dataforseo/test",
        payload,
        saving ? "PUT" : "POST",
      );
      setAccount(result.account);
      if (saving) {
        setDraft(null);
        setNotice(result.config.enabled ? "已保存并启用，各功能页已开启的任务可按预算执行。" : "已保存。工作台不会发起 DataForSEO 付费请求。");
        await refresh();
        onChanged();
      } else {
        setNotice(tab === "config" ? "连接成功，未修改已保存的设置。" : "已刷新账户信息。");
      }
    } catch (e) {
      setAccount(null);
      setFailure(e instanceof Error ? e.message : "操作失败，请重试。");
    } finally {
      setBusy(null);
    }
  }

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="flex max-h-[88vh] flex-col sm:max-w-xl" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2"><Wallet className="size-4" />DataForSEO 凭据与预算</DialogTitle>
          <DialogDescription>配置 API 凭据并按北京时间控制日/月预算上限；具体功能开关请在各自功能页设置。</DialogDescription>
        </DialogHeader>
        {data && <Summary data={data} estimate={tab === "config" ? liveEstimate : undefined} />}
        {data && (
          <div className="flex gap-1 rounded-lg bg-muted p-1">
            {(["config", "usage"] as const).map((id) => (
              <button
                type="button"
                key={id}
                disabled={!!busy}
                aria-pressed={tab === id}
                onClick={() => { setTab(id); setFailure(null); setNotice(""); setAccount(null); }}
                className={cn("flex-1 rounded-md px-3 py-1.5 text-xs font-medium", tab === id ? "bg-background shadow-sm" : "text-muted-foreground hover:text-foreground")}
              >
                {id === "config" ? "凭据与预算" : "每日消费记录"}
              </button>
            ))}
          </div>
        )}
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1">
          {!data && !error && <p className="py-6 text-center text-muted-foreground">正在读取本机配置…</p>}
          {data && tab === "usage" && <DailyUsageTable data={data} />}
          {data && form && tab === "config" && (
            <fieldset disabled={!!busy} className="min-w-0 space-y-4 text-xs">
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">凭据来源</span>
                  <div className="flex gap-4">
                    {(["cli", "manual"] as const).map((source) => (
                      <label key={source} className="flex items-center gap-1.5">
                        <input type="radio" name="dfs-source" checked={form.source === source} onChange={() => edit({ source, key: "", login: "", clear: false })} />
                        {source === "cli" ? "本机 CLI" : "手动填写"}
                      </label>
                    ))}
                  </div>
                </div>
                {form.source === "cli" ? (
                  <p className="leading-relaxed text-muted-foreground">沿用本机 dataforseo 命令的凭据。测试连接可免费查询账户余额和当日消费。</p>
                ) : (
                  <>
                    {!form.clear && (
                      <div className="grid gap-3 sm:grid-cols-2">
                        <label className="space-y-1.5"><span>API Login</span>
                          <Input autoComplete="off" spellCheck={false} placeholder={data.config.hasCredentials ? "留空沿用已保存账号" : "DataForSEO 登录邮箱"} value={form.login} onChange={(e) => edit({ login: e.target.value })} />
                        </label>
                        <label className="space-y-1.5"><span>API Key（API Password）</span>
                          <Input type="password" autoComplete="new-password" placeholder={data.config.hasCredentials ? "留空沿用已保存密钥" : "粘贴 API 密码"} value={form.key} onChange={(e) => edit({ key: e.target.value })} />
                        </label>
                      </div>
                    )}
                    <div className="flex flex-wrap items-center justify-between gap-1 text-muted-foreground">
                      <span>{form.clear ? "保存后将清除手动凭据，并关闭付费查询。" : "API 凭据仅在本机加密保存，调用需要本机 CLI。"}</span>
                      {data.config.hasCredentials && (
                        <button type="button" className="text-destructive underline underline-offset-2" onClick={() => edit({ clear: !form.clear, enabled: false, login: "", key: "" })}>
                          {form.clear ? "撤销移除" : "移除手动凭据"}
                        </button>
                      )}
                    </div>
                  </>
                )}
              </div>

              <div className="grid grid-cols-2 gap-3">
                <label className="space-y-1.5"><span>每日限额（美元）</span>
                  <Input inputMode="decimal" placeholder="留空不设日限" value={form.daily} onChange={(e) => edit({ daily: e.target.value.trim() })} />
                </label>
                <label className="space-y-1.5"><span>每月限额（美元）</span>
                  <Input inputMode="decimal" required value={form.monthly} onChange={(e) => edit({ monthly: e.target.value.trim() })} />
                </label>
              </div>
              <p className="-mt-2 leading-relaxed text-muted-foreground">日限额可留空。任一限额设为 0 即停止新的付费请求。预算不足时自动暂停，下个周期继续。</p>

              <label className="flex items-start gap-2.5 rounded-xl border bg-muted/25 p-3.5">
                <input type="checkbox" disabled={form.clear} className="mt-0.5 size-4" checked={form.enabled} onChange={(e) => edit({ enabled: e.target.checked })} />
                <span>
                  <strong className="font-medium text-foreground">启用 DataForSEO 付费查询</strong>
                  <span className="mt-0.5 block text-[11px] text-muted-foreground">
                    关闭时，所有功能均不会发起付费请求；开启后，仅在对应功能页打开的任务按上述预算执行。
                  </span>
                </span>
              </label>

              {liveEstimate && (
                <EnabledFeaturesEstimate
                  estimate={liveEstimate}
                  enabled={form.enabled}
                  monthlyLimitUsd={parsedMonthlyLimit}
                  compact
                />
              )}
            </fieldset>
          )}
          {(failure || error || notice || account) && (
            <div ref={feedback} className="space-y-2">
              <ErrorNotice message={failure ?? error} />
              {notice && <p role="status" className="text-xs text-emerald-700 dark:text-emerald-300">{notice}</p>}
              {account && (
                <div className="space-y-1 rounded-xl bg-sky-50 p-3 text-xs text-sky-900 dark:bg-sky-950 dark:text-sky-100">
                  <p className="flex flex-wrap justify-between gap-2 font-medium tabular-nums">
                    <span>全账户当日消费 {dollars(account.spentUsd)}</span>
                    <span>账户余额 {dollars(account.balanceUsd)}</span>
                  </p>
                  <p>{account.date ?? "日期待核实"} · {account.timezone ?? "账户时区"} · 包含其他工具，按账户时区统计。</p>
                </div>
              )}
            </div>
          )}
        </div>
        <DialogFooter className="flex-row items-center justify-end border-t pt-3">
          {data && (
            <Button size="sm" variant="outline" disabled={!!busy || (tab === "config" && form?.clear)} onClick={() => void submit("test")} className="mr-auto">
              {busy === "test" ? <LoaderCircle className="animate-spin" /> : <RefreshCw />}
              {tab === "usage" ? "刷新全账户余额" : "测试连接"}
            </Button>
          )}
          <Button size="sm" variant="outline" disabled={!!busy} onClick={onClose}>关闭</Button>
          {tab === "config" && data && (
            <Button size="sm" disabled={!!busy} onClick={() => void submit("save")}>
              {busy === "save" && <LoaderCircle className="animate-spin" />}
              {form?.enabled && !data.config.enabled ? "保存并启用" : "保存设置"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
