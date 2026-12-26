"use client";

import { useState } from "react";
import { AlertTriangle, BarChart3, Play, RefreshCw, ShieldAlert, Square, Wallet } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { isLocalWorkbench, send, shortDate, type SiteMetricsStatus } from "./api";
import { ErrorNotice, useResource } from "./common";
import { type DataForSeoStatus } from "./dataforseo-dialog";

const USD_TO_CNY = 7.25;
const fmtUsd = (n: number) => `$${n < 0.01 ? n.toFixed(4) : n < 10 ? n.toFixed(2) : n.toFixed(1)}`;
const fmtCny = (n: number) => {
  const cny = n * USD_TO_CNY;
  return `¥${cny < 1 ? cny.toFixed(2) : cny < 10 ? cny.toFixed(1) : Math.round(cny)}`;
};

export function MetricsEnrichDialog({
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
  const resource = useResource<SiteMetricsStatus>("sites/metrics", 3000, version);
  const dfsResource = useResource<DataForSeoStatus>(localAdmin ? "dataforseo" : null, 15000, version);
  const data = resource.data;
  const dfs = dfsResource.data;
  const dataForSeoActive = Boolean(data?.dataForSeoEnabled ?? dfs?.config.enabled);

  const [autoEnabled, setAutoEnabled] = useState(true);
  const [dailyLimit, setDailyLimit] = useState("1000");
  const [batchSize, setBatchSize] = useState("500");
  const [intervalSec, setIntervalSec] = useState("120");
  const [staleDays, setStaleDays] = useState("180");
  const [mode, setMode] = useState<"rank_first" | "full">("rank_first");
  const [trafficMinRank, setTrafficMinRank] = useState("20");
  const [minBatchToAutoRun, setMinBatchToAutoRun] = useState("100");
  const [initialized, setInitialized] = useState(false);
  const [busy, setBusy] = useState(false);
  const [spamBusy, setSpamBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  // 每次打开只用首份配置初始化，后续状态轮询不覆盖正在编辑的字段。
  if (data && !initialized) {
    setAutoEnabled(data.config.autoEnabled);
    setDailyLimit(String(data.config.dailyLimit));
    setBatchSize(String(data.config.batchSize));
    setIntervalSec(String(data.config.intervalSec));
    setStaleDays(String(data.config.staleDays));
    setMode(data.config.mode === "full" ? "full" : "rank_first");
    setTrafficMinRank(String(data.config.trafficMinRank ?? 20));
    setMinBatchToAutoRun(String(data.config.minBatchToAutoRun ?? 100));
    setInitialized(true);
  }

  const buildPayload = () => ({
    autoEnabled,
    dailyLimit: Math.max(50, Math.min(5000, Number(dailyLimit) || 1000)),
    batchSize: Math.max(5, Math.min(1000, Number(batchSize) || 500)),
    intervalSec: Math.max(30, Math.min(3600, Number(intervalSec) || 120)),
    staleDays: Math.max(1, Math.min(365, Number(staleDays) || 180)),
    mode,
    trafficMinRank: Math.max(0, Math.min(100, Number(trafficMinRank) || 20)),
    minBatchToAutoRun: Math.max(1, Math.min(1000, Number(minBatchToAutoRun) || 100)),
  });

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

  const stats = data?.stats;
  const spamStats = data?.spamStats;
  const daily = data?.daily;
  const spamPending = spamStats?.workablePending ?? 0;
  const spamEstUsd = spamPending > 0 ? 0.024 + spamPending * 0.000036 : 0;

  const runSpamCheck = async () => {
    setSpamBusy(true);
    setError(null);
    setNotice(null);
    try {
      const res = await send<{ checked: number; updated: number; highSpamCount: number }>("sites/metrics/spam-check", {
        statuses: ["workable"],
        limit: 1000,
      });
      setNotice(
        res.checked > 0
          ? `垃圾分体检完成：共检测 ${res.checked} 个可发送站，发现 ${res.highSpamCount} 个高风险站（≥60，已自动拦截）。`
          : "当前所有可发送主力站都已完成垃圾分体检，无需重复查询。",
      );
      setVersion((v) => v + 1);
      onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "垃圾分体检失败");
    } finally {
      setSpamBusy(false);
    }
  };
  const coveragePct = stats && stats.total > 0 ? Math.round((stats.enriched / stats.total) * 100) : 0;
  const dailyPct = data && data.config.dailyLimit > 0 ? Math.min(100, Math.round(((daily?.processed ?? 0) / data.config.dailyLimit) * 100)) : 0;

  const estDailyLimit = Math.max(50, Math.min(5000, Number(dailyLimit) || 1000));
  const estBatchSize = Math.max(5, Math.min(1000, Number(batchSize) || 500));
  const estStaleDays = Math.max(1, Math.min(365, Number(staleDays) || 180));
  const estTrafficRank = Math.max(0, Math.min(100, Number(trafficMinRank) || 20));
  const rankBatchUsd = 0.024 + estBatchSize * 0.000036;
  const trafficBatchUsd = (0.024 + estBatchSize * 0.000036) + (0.012 + estBatchSize * 0.00012);
  const fullBatchUsd = rankBatchUsd + trafficBatchUsd;
  const calcCostForSites = (sites: number) => {
    if (sites <= 0) return 0;
    if (mode === "rank_first") {
      const rankBatches = Math.ceil(sites / estBatchSize);
      const trafficSites = Math.ceil(sites * 0.35);
      const trafficBatches = trafficSites > 0 ? Math.ceil(trafficSites / estBatchSize) : 0;
      return rankBatches * rankBatchUsd + trafficBatches * trafficBatchUsd;
    }
    return Math.ceil(sites / estBatchSize) * fullBatchUsd;
  };
  const pendingSites = stats?.pending ?? 0;
  const totalSites = stats?.total ?? 0;
  const pendingCostUsd = calcCostForSites(pendingSites);
  const monthlySitesMax = Math.min(
    estDailyLimit * 30,
    Math.max(pendingSites, Math.ceil(totalSites * (30 / estStaleDays))),
  );
  const monthlyMaxUsd = calcCostForSites(monthlySitesMax);

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <BarChart3 className="size-4" />
            外链站点权重与流量慢速补全
          </DialogTitle>
          <DialogDescription>
            通过 DataForSEO 分批补全 Rank（权重）、月自然流量和反链数，与自动挖链共用日/月预算。连接公共外链库后，公开站点指标会自动共享。
          </DialogDescription>
        </DialogHeader>

        <ErrorNotice message={error ?? resource.error} />

        {data?.pausedKind && data.pausedReason && (
          <div className="flex items-start gap-2 rounded-lg border border-amber-500/50 bg-amber-500/10 p-3 text-xs text-amber-900 dark:text-amber-200">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" />
            <div>
              <p className="font-medium">{data.pausedKind === "budget" ? "预算不足，补全已暂停" : "补全已暂停"}</p>
              <p className="mt-0.5 opacity-90">{data.pausedReason}</p>
            </div>
          </div>
        )}

        {notice && <div className="rounded-lg border bg-muted/40 px-3 py-2 text-xs">{notice}</div>}

        <div className="grid grid-cols-2 gap-3 rounded-lg border bg-muted/20 p-3 sm:grid-cols-4">
          <div>
            <p className="text-xs text-muted-foreground">已补全 / 全库</p>
            <p className="text-lg font-semibold tabular-nums">
              {stats ? `${stats.enriched.toLocaleString()} / ${stats.total.toLocaleString()}` : "…"}
            </p>
            <p className="text-[11px] text-muted-foreground tabular-nums">覆盖率 {coveragePct}%</p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">待补全 / 待刷新</p>
            <p className="text-lg font-semibold tabular-nums">{stats?.pending.toLocaleString() ?? "…"}</p>
            <p className="text-[11px] text-muted-foreground">优先可发与未探索站</p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">高权站 (权重≥30)</p>
            <p className="text-lg font-semibold text-emerald-600 tabular-nums">{stats?.highAuthority.toLocaleString() ?? "…"}</p>
            <p className="text-[11px] text-muted-foreground tabular-nums">异常提示 {stats?.flagged ?? 0} 个</p>
          </div>
          <div>
            <p className="text-xs text-muted-foreground">今日进度 ({daily?.date ?? "—"})</p>
            <p className="text-lg font-semibold tabular-nums">
              {daily ? `${daily.processed.toLocaleString()} / ${data?.config.dailyLimit.toLocaleString()}` : "…"}
            </p>
            <p className="text-[11px] text-muted-foreground tabular-nums">已跑 {daily?.batches ?? 0} 批 ({dailyPct}%)</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs">
          <div className="flex items-center gap-2">
            <span className="text-muted-foreground">当前状态：</span>
            {data?.running ? (
              <Badge variant="secondary" className="gap-1">
                <RefreshCw className="size-3 animate-spin" />
                {data.cooldownUntil ? "频控冷却中" : data.nextBatchAt ? "批次间隔等待中" : "正在查询批次"}
              </Badge>
            ) : data?.pausedKind ? (
              <Badge variant="destructive">已暂停</Badge>
            ) : daily && data && daily.processed >= data.config.dailyLimit ? (
              <Badge variant="outline">今日配额已完成</Badge>
            ) : (
              <Badge variant="outline">空闲</Badge>
            )}
          </div>
          <div className="text-muted-foreground tabular-nums">
            {data?.nextBatchAt
              ? `下次批次：${shortDate(data.nextBatchAt)}`
              : data?.lastBatchAt
                ? `最近一批：${shortDate(data.lastBatchAt)}${data.lastBatchSummary ? `（更新 ${data.lastBatchSummary.updated}）` : ""}`
                : "尚未执行批次"}
          </div>
        </div>

        <div className="space-y-2 rounded-lg border bg-muted/20 p-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="font-medium text-foreground">查询策略</span>
            <div className="inline-flex rounded-md border bg-background p-0.5">
              {[
                { id: "rank_first" as const, label: "两段式省钱（推荐）" },
                { id: "full" as const, label: "三项全量" },
              ].map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={mode === opt.id}
                  onClick={() => setMode(opt.id)}
                  className={cn(
                    "rounded px-2.5 py-1 text-xs transition-colors",
                    mode === opt.id ? "bg-sky-50 font-medium text-sky-800" : "text-muted-foreground hover:text-foreground",
                  )}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>
          <p className="text-[11px] text-muted-foreground">
            {mode === "rank_first"
              ? `新站先批量仅查权重 Rank（${estBatchSize} 站仅 ${fmtUsd(rankBatchUsd)}），仅对「可发送」或 Rank ≥ ${estTrafficRank} 的高潜站按需补流量与反链数。`
              : `每批一次查齐权重、反链数与月自然流量（${estBatchSize} 站约 ${fmtUsd(fullBatchUsd)}）。`}
          </p>
        </div>

        <div className="grid grid-cols-2 gap-3 text-xs sm:grid-cols-3">
          <label className="flex flex-col gap-1">
            <span className="text-muted-foreground">每批域名数（≤1000）</span>
            <Input
              type="number"
              min={5}
              max={1000}
              value={batchSize}
              onChange={(e) => setBatchSize(e.target.value)}
              className="h-8 text-xs tabular-nums"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-muted-foreground">刷新周期（天）</span>
            <Input
              type="number"
              min={1}
              max={365}
              value={staleDays}
              onChange={(e) => setStaleDays(e.target.value)}
              className="h-8 text-xs tabular-nums"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-muted-foreground">自动攒批门槛（站）</span>
            <Input
              type="number"
              min={1}
              max={1000}
              value={minBatchToAutoRun}
              onChange={(e) => setMinBatchToAutoRun(e.target.value)}
              className="h-8 text-xs tabular-nums"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-muted-foreground">每日上限（条）</span>
            <Input
              type="number"
              min={50}
              max={5000}
              value={dailyLimit}
              onChange={(e) => setDailyLimit(e.target.value)}
              className="h-8 text-xs tabular-nums"
            />
          </label>
          {mode === "rank_first" && (
            <label className="flex flex-col gap-1">
              <span className="text-muted-foreground">补流量权重门槛</span>
              <Input
                type="number"
                min={0}
                max={100}
                value={trafficMinRank}
                onChange={(e) => setTrafficMinRank(e.target.value)}
                className="h-8 text-xs tabular-nums"
              />
            </label>
          )}
          <label className="flex flex-col gap-1">
            <span className="text-muted-foreground">批间间隔（秒）</span>
            <Input
              type="number"
              min={30}
              max={3600}
              value={intervalSec}
              onChange={(e) => setIntervalSec(e.target.value)}
              className="h-8 text-xs tabular-nums"
            />
          </label>
        </div>

        <label className="flex cursor-pointer items-center gap-2 text-xs">
          <Checkbox checked={autoEnabled} onCheckedChange={(checked) => setAutoEnabled(Boolean(checked))} />
          <span>开启自动攒批补全（待补全攒够 {minBatchToAutoRun} 站或满 7 天再合并发大包，避免零散小批浪费）</span>
        </label>

        {spamStats && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#e2e8f0] bg-muted/20 p-3 text-xs">
            <div className="min-w-0 space-y-0.5">
              <div className="flex items-center gap-1.5 font-medium text-foreground">
                <ShieldAlert className="size-3.5 text-amber-600" />
                <span>可发送主力站垃圾分体检（Spam Score）</span>
              </div>
              <p className="text-[11px] text-muted-foreground tabular-nums">
                已体检 {spamStats.workableChecked}/{spamStats.workableTotal} 站
                {spamStats.workableHighSpam > 0 ? ` · 高垃圾分(≥60) ${spamStats.workableHighSpam} 站` : ""}
                {spamStats.activeRiskyTotal > 0 ? ` · 自动发已硬拦截风险站 ${spamStats.activeRiskyTotal.toLocaleString()} 个` : ""}
                {spamPending > 0 ? ` · 待检 ${spamPending} 站约 ${fmtUsd(spamEstUsd)}` : " · 全部已体检"}
              </p>
            </div>
            <Button
              size="sm"
              variant="outline"
              disabled={busy || spamBusy || !dataForSeoActive || spamPending === 0}
              onClick={() => void runSpamCheck()}
            >
              {spamBusy ? <RefreshCw className="size-3.5 animate-spin" /> : <ShieldAlert className="size-3.5" />}
              {spamBusy ? "体检中…" : spamPending > 0 ? `体检 ${spamPending} 站` : "已全部体检"}
            </Button>
          </div>
        )}

        <div className="space-y-2 rounded-xl border border-[#dce8f5] bg-[#f7fbff]/80 p-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 font-medium text-foreground">
              <Wallet className="size-3.5 text-sky-700" />
              <span>
                {!dataForSeoActive
                  ? "DataForSEO 凭据未启用（当前不会扣费）"
                  : !autoEnabled
                    ? "自动补全未开启（手动补全按下方估算）"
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
              <p className="text-[11px] text-muted-foreground">{mode === "rank_first" ? `单批查权重（${estBatchSize} 站）` : `单批全查（${estBatchSize} 站）`}</p>
              <p className="font-semibold text-foreground">{fmtUsd(mode === "rank_first" ? rankBatchUsd : fullBatchUsd)}</p>
              <p className="text-[11px] text-muted-foreground">约 {fmtCny(mode === "rank_first" ? rankBatchUsd : fullBatchUsd)}</p>
            </div>
            <div>
              <p className="text-[11px] text-muted-foreground">补完待补全 {pendingSites} 站</p>
              <p className="font-semibold text-foreground">{fmtUsd(pendingCostUsd)}</p>
              <p className="text-[11px] text-muted-foreground">约 {fmtCny(pendingCostUsd)}</p>
            </div>
            <div>
              <p className="text-[11px] text-muted-foreground">按 {estStaleDays} 天周期月上限</p>
              <p className="font-semibold text-foreground">{fmtUsd(monthlyMaxUsd)}</p>
              <p className="text-[11px] text-muted-foreground">约 {fmtCny(monthlyMaxUsd)} / 月</p>
            </div>
          </div>
          <p className="text-[11px] leading-relaxed text-muted-foreground tabular-nums">
            {dfs ? (
              <>
                大批量打包减少 $0.024 基础请求费。当前预算硬上限：
                <strong className="font-medium text-foreground">
                  日限 {dfs.config.dailyLimitUsd === null ? "不限" : fmtUsd(dfs.config.dailyLimitUsd)} · 月限 {fmtUsd(dfs.config.monthlyLimitUsd)}
                </strong>
                ，超额前自动暂停。
              </>
            ) : (
              "大批量打包减少 $0.024 基础请求费，受 DataForSEO 日/月预算硬上限约束。"
            )}
          </p>
        </div>

        {data?.lastError && !data.pausedKind && (
          <p className={cn("text-xs text-amber-700 dark:text-amber-300")}>最近提示：{data.lastError}</p>
        )}

        <DialogFooter className="flex flex-wrap items-center justify-between gap-2 sm:justify-between">
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void act(() => send("sites/metrics/config", buildPayload()), "已保存补全节流设置。")}
          >
            保存设置
          </Button>
          <div className="flex items-center gap-2">
            {data?.running ? (
              <Button
                size="sm"
                variant="destructive"
                disabled={busy}
                onClick={() => void act(() => send("sites/metrics/stop"), "已发送停止信号。")}
              >
                <Square data-icon="inline-start" />
                停止补全
              </Button>
            ) : (
              <Button
                size="sm"
                disabled={busy}
                onClick={() =>
                  void act(
                    () => send("sites/metrics/start", buildPayload()),
                    "已启动权重/流量慢速补全队列。",
                  )
                }
              >
                <Play data-icon="inline-start" />
                {data?.pausedKind ? "继续补全" : "立即开始补全"}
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
