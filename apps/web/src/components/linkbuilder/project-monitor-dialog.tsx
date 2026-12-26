"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, LoaderCircle, Play, Radar, RefreshCw, Square, Wallet } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { send, shortDate } from "./api";
import { ErrorNotice, useResource } from "./common";
import { approxCnyRange, approxRange, dollars, type MonitorStatus } from "./dataforseo-dialog";

type MonitorEndpointResponse = {
  monitor: MonitorStatus;
  dataForSeoEnabled: boolean;
  dailyLimitUsd: number | null;
  monthlyLimitUsd: number;
};

type Draft = {
  autoEnabled: boolean;
  intervalDays: number;
  maxRowsPerProject: string;
  projectIds: string[];
};

const roundUsd = (v: number) => Math.round(Math.max(0, v) * 10000) / 10000;

export function ProjectMonitorDialog({
  currentProjectId,
  onClose,
  onChanged,
  onOpenDataForSeo,
}: {
  currentProjectId?: string | null;
  onClose: () => void;
  onChanged?: () => void;
  onOpenDataForSeo?: () => void;
}) {
  const [version, setVersion] = useState(0);
  const resource = useResource<MonitorEndpointResponse>("dataforseo/monitor", 10_000, version);
  const data = resource.data;
  const monitor = data?.monitor;
  const running = Boolean(monitor?.running);
  const dfsEnabled = Boolean(data?.dataForSeoEnabled);

  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState<"save" | "run" | "stop" | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const wasRunning = useRef(false);

  // 运行时加快轮询，结束时自动刷新并给出结果提示
  useEffect(() => {
    if (!running) return;
    wasRunning.current = true;
    const timer = window.setInterval(() => {
      void resource.refresh();
    }, 2000);
    return () => window.clearInterval(timer);
  }, [running, resource]);

  useEffect(() => {
    if (running || !wasRunning.current || !monitor?.lastRunSummary) return;
    wasRunning.current = false;
    const s = monitor.lastRunSummary;
    const timer = window.setTimeout(() => {
      setNotice(
        `外链同步完成：检查 ${s.checkedProjects} 个项目，发现 ${s.newLinksFound} 条最新外链，自动转正上线 ${s.promotedLive} 条${s.skippedUnchanged ? `，跳过无新增 ${s.skippedUnchanged} 个` : ""}。`,
      );
      onChanged?.();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [running, monitor?.lastRunSummary, onChanged]);

  const form = useMemo<Draft | null>(() => {
    if (draft) return draft;
    if (!monitor) return null;
    return {
      autoEnabled: monitor.config.autoEnabled,
      intervalDays: monitor.config.intervalDays,
      maxRowsPerProject: String(monitor.config.maxRowsPerProject),
      projectIds: monitor.config.projectIds,
    };
  }, [draft, monitor]);

  const edit = (patch: Partial<Draft>) => {
    if (!form) return;
    setDraft({ ...form, ...patch });
    setNotice(null);
    setError(null);
  };

  const projects = useMemo(() => {
    const list = monitor?.projects ?? [];
    if (!currentProjectId) return list;
    return [...list].sort((a, b) => (a.id === currentProjectId ? -1 : b.id === currentProjectId ? 1 : 0));
  }, [monitor?.projects, currentProjectId]);

  const validProjectIds = useMemo(
    () => projects.filter((p) => p.targetHost).map((p) => p.id),
    [projects],
  );
  const selectedValidIds = useMemo(
    () => (form ? form.projectIds.filter((id) => validProjectIds.includes(id)) : []),
    [form, validProjectIds],
  );

  const toggleProject = (projectId: string) => {
    if (!form) return;
    const set = new Set(form.projectIds);
    if (set.has(projectId)) set.delete(projectId);
    else set.add(projectId);
    edit({ projectIds: [...set] });
  };

  const parsedMaxRows = Math.max(10, Math.min(1000, Math.floor(Number(form?.maxRowsPerProject) || 100)));
  const intervalDays = Math.max(1, Math.min(30, Math.floor(form?.intervalDays || 7)));
  const rates = monitor?.estimate.rates ?? {
    backlinksBaseUsd: 0.024,
    backlinksRowUsd: 0.000036,
    trafficBaseUsd: 0.012,
    trafficRowUsd: 0.00012,
  };

  const selectedCount = selectedValidIds.length;
  const probePerRun = selectedCount > 0 ? roundUsd(rates.backlinksBaseUsd + selectedCount * rates.backlinksRowUsd) : 0;
  const detailPerProjectMax = roundUsd(rates.backlinksBaseUsd + parsedMaxRows * rates.backlinksRowUsd);
  const detailPerProjectLow = roundUsd(rates.backlinksBaseUsd + Math.min(25, parsedMaxRows) * rates.backlinksRowUsd);
  const runsPerMonth = 30 / intervalDays;
  const lowDetailProjects = selectedCount > 0 ? Math.max(1, Math.ceil(selectedCount * 0.3)) : 0;
  const estMinUsd = form?.autoEnabled && selectedCount > 0
    ? roundUsd(runsPerMonth * (probePerRun + lowDetailProjects * detailPerProjectLow))
    : 0;
  const estMaxUsd = form?.autoEnabled && selectedCount > 0
    ? roundUsd(runsPerMonth * (probePerRun + selectedCount * detailPerProjectMax))
    : 0;

  const buildPayload = () => ({
    autoEnabled: Boolean(form?.autoEnabled),
    intervalDays,
    maxRowsPerProject: parsedMaxRows,
    projectIds: selectedValidIds,
  });

  const saveConfig = async () => {
    if (!form || busy) return;
    setBusy("save");
    setError(null);
    setNotice(null);
    try {
      await send("dataforseo/monitor/config", buildPayload());
      setDraft(null);
      setNotice(
        form.autoEnabled && selectedValidIds.length > 0
          ? `已保存：已选 ${selectedValidIds.length} 个项目，每 ${intervalDays} 天自动对账一次。`
          : "已保存项目外链监控设置。",
      );
      setVersion((v) => v + 1);
      onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存监控设置失败");
    } finally {
      setBusy(null);
    }
  };

  const startSync = async () => {
    if (!form || busy) return;
    setBusy("run");
    setError(null);
    setNotice(null);
    try {
      if (draft) {
        await send("dataforseo/monitor/config", buildPayload());
        setDraft(null);
      }
      const res = await send<{ started: boolean }>("dataforseo/monitor/run", {});
      if (res.started) {
        wasRunning.current = true;
        setNotice("已启动项目外链增量同步，正在对比待审外链…");
      } else {
        setNotice("后台已有项目外链同步正在执行中。");
      }
      setVersion((v) => v + 1);
      onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "启动项目外链同步失败");
    } finally {
      setBusy(null);
    }
  };

  const stopSync = async () => {
    if (busy) return;
    setBusy("stop");
    setError(null);
    try {
      await send("dataforseo/monitor/stop", {});
      setNotice("已发送停止信号。");
      setVersion((v) => v + 1);
      onChanged?.();
    } catch (e) {
      setError(e instanceof Error ? e.message : "停止同步失败");
    } finally {
      setBusy(null);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !busy) onClose(); }}>
      <DialogContent className="flex max-h-[88vh] flex-col sm:max-w-2xl" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Radar className="size-4" />
            项目外链监控与自动对账
          </DialogTitle>
          <DialogDescription>
            定期增量拉取已选项目的最新入站外链，自动把命中的待审记录标为已上线并回填真实详情页链接。
          </DialogDescription>
        </DialogHeader>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto pr-1 text-xs">
          <ErrorNotice message={error ?? resource.error} />

          {!dfsEnabled && data && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-50/90 px-3 py-2.5 text-amber-900">
              <div className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                <span>DataForSEO 凭据尚未启用，当前可先勾选项目并保存，开启凭据后才会开始按周期查询与计费。</span>
              </div>
              {onOpenDataForSeo && (
                <Button size="sm" variant="outline" className="h-7 shrink-0 text-xs" onClick={onOpenDataForSeo}>
                  去配置凭据与预算
                </Button>
              )}
            </div>
          )}

          {monitor?.pausedReason && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-50 px-3 py-2 text-amber-900">
              <span>{monitor.pausedReason}</span>
              {onOpenDataForSeo && (
                <Button size="sm" variant="outline" className="h-7 text-xs" onClick={onOpenDataForSeo}>
                  调整预算限额
                </Button>
              )}
            </div>
          )}

          {notice && (
            <p role="status" className="rounded-lg border bg-muted/40 px-3 py-2 text-emerald-700 dark:text-emerald-300">
              {notice}
            </p>
          )}

          {running && monitor?.progress && (
            <div role="status" className="flex flex-wrap items-center gap-2 rounded-xl border border-sky-200 bg-sky-50/70 px-3 py-2 text-sky-900 tabular-nums">
              <LoaderCircle className="size-3.5 shrink-0 animate-spin" />
              <span>
                正在同步外链 {monitor.progress.processedProjects}/{monitor.progress.totalProjects}
                {monitor.progress.currentProjectName ? ` · ${monitor.progress.currentProjectName}` : ""}
                {monitor.progress.promotedLive > 0 ? ` · 已新转正 ${monitor.progress.promotedLive} 条` : ""}
              </span>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2">
            <div className="flex items-center gap-2">
              <span className="text-muted-foreground">当前状态：</span>
              {running ? (
                <Badge variant="secondary" className="gap-1">
                  <RefreshCw className="size-3 animate-spin" />
                  同步中
                </Badge>
              ) : monitor?.pausedReason ? (
                <Badge variant="destructive">已暂停</Badge>
              ) : dfsEnabled && monitor?.config.autoEnabled && selectedCount > 0 ? (
                <Badge variant="secondary">已开启 · 每 {monitor.config.intervalDays} 天</Badge>
              ) : (
                <Badge variant="outline">未开启</Badge>
              )}
            </div>
            <div className="text-muted-foreground tabular-nums">
              {monitor?.lastRunSummary
                ? `上次 ${shortDate(monitor.lastRunSummary.finishedAt)}（新转正 ${monitor.lastRunSummary.promotedLive} 条）`
                : "尚未同步"}
              {monitor?.nextRunAt ? ` · 下次 ${shortDate(monitor.nextRunAt)}` : ""}
            </div>
          </div>

          {form && (
            <>
              <div className="space-y-3 rounded-xl border bg-muted/20 p-3.5">
                <label className="flex cursor-pointer items-start gap-2">
                  <Checkbox
                    className="mt-0.5"
                    checked={form.autoEnabled}
                    onCheckedChange={(checked) => edit({ autoEnabled: Boolean(checked) })}
                  />
                  <span>
                    <strong className="font-medium text-foreground">开启定时外链监控与自动对账</strong>
                    <span className="mt-0.5 block text-[11px] text-muted-foreground">
                      每次先批量预检新增来源域名，只对有新外链的项目拉取最新明细，无变化的项目自动跳过。
                    </span>
                  </span>
                </label>

                <div className="flex flex-wrap items-center justify-between gap-3 border-t pt-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-muted-foreground">巡检频率</span>
                    <div className="inline-flex rounded-md border bg-background p-0.5">
                      {[
                        { days: 7, label: "每周 1 次" },
                        { days: 3, label: "每 3 天" },
                        { days: 14, label: "每 2 周" },
                      ].map((opt) => (
                        <button
                          key={opt.days}
                          type="button"
                          aria-pressed={form.intervalDays === opt.days}
                          onClick={() => edit({ intervalDays: opt.days })}
                          className={cn(
                            "rounded px-2.5 py-1 text-xs transition-colors",
                            form.intervalDays === opt.days
                              ? "bg-sky-50 font-medium text-sky-800"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  <label className="flex items-center gap-2">
                    <span className="text-muted-foreground">单项目拉取上限</span>
                    <Input
                      type="number"
                      min={10}
                      max={1000}
                      value={form.maxRowsPerProject}
                      onChange={(e) => edit({ maxRowsPerProject: e.target.value })}
                      className="h-7 w-20 text-xs tabular-nums"
                    />
                    <span className="text-muted-foreground">条</span>
                  </label>
                </div>
              </div>

              <div className="space-y-2 rounded-xl border p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="font-medium text-foreground">选择要监控的项目</span>
                    <span className="ml-2 text-muted-foreground tabular-nums">
                      已选 {selectedCount} / {validProjectIds.length} 个
                    </span>
                  </div>
                  <div className="flex items-center gap-2.5">
                    <button
                      type="button"
                      className="text-sky-700 hover:underline disabled:opacity-40"
                      disabled={!validProjectIds.length || selectedCount === validProjectIds.length}
                      onClick={() => edit({ projectIds: validProjectIds })}
                    >
                      全选可用项目
                    </button>
                    <button
                      type="button"
                      className="text-muted-foreground hover:text-foreground hover:underline disabled:opacity-40"
                      disabled={selectedCount === 0}
                      onClick={() => edit({ projectIds: [] })}
                    >
                      清空
                    </button>
                  </div>
                </div>

                {projects.length > 0 ? (
                  <div className="max-h-56 divide-y overflow-auto rounded-lg border bg-background">
                    {projects.map((project) => {
                      const disabled = !project.targetHost;
                      const checked = !disabled && form.projectIds.includes(project.id);
                      const isCurrent = project.id === currentProjectId;
                      return (
                        <label
                          key={project.id}
                          className={cn(
                            "flex items-center justify-between gap-3 px-3 py-2",
                            isCurrent && "bg-sky-50/50",
                            disabled ? "cursor-not-allowed opacity-55" : "cursor-pointer hover:bg-muted/40",
                          )}
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            <input
                              type="checkbox"
                              className="size-3.5 shrink-0"
                              disabled={disabled}
                              checked={checked}
                              onChange={() => toggleProject(project.id)}
                            />
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span className="truncate font-medium text-foreground">{project.name}</span>
                                {isCurrent && (
                                  <Badge variant="secondary" className="h-4 px-1.5 text-[10px]">当前项目</Badge>
                                )}
                              </div>
                              <span className="block truncate text-[11px] text-muted-foreground">
                                {project.targetHost ?? "未填写有效网站域名"}
                                {project.lastError ? ` · 上次异常：${project.lastError}` : ""}
                              </span>
                            </div>
                          </div>
                          <div className="shrink-0 text-right text-[11px] tabular-nums text-muted-foreground">
                            <span>待审 {project.pendingSubmitted}</span>
                            {project.totalPromotedCount > 0 && (
                              <span className="ml-2 text-emerald-700">已转正 {project.totalPromotedCount}</span>
                            )}
                            {project.lastCheckedAt && (
                              <span className="ml-2">上次 {shortDate(project.lastCheckedAt)}</span>
                            )}
                          </div>
                        </label>
                      );
                    })}
                  </div>
                ) : (
                  <p className="py-4 text-center text-muted-foreground">当前还没有项目</p>
                )}
              </div>

              <div className="space-y-2 rounded-xl border border-[#dce8f5] bg-[#f7fbff]/80 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 font-medium text-foreground">
                    <Wallet className="size-3.5 text-sky-700" />
                    <span>
                      {!dfsEnabled
                        ? "DataForSEO 凭据未启用（当前不会扣费）"
                        : !form.autoEnabled
                          ? "定时监控未开启（手动同步按单次估算）"
                          : "本项目监控预计消耗"}
                    </span>
                  </div>
                  {onOpenDataForSeo && (
                    <button type="button" className="text-sky-700 hover:underline" onClick={onOpenDataForSeo}>
                      {dfsEnabled ? "查看预算与账单" : "去配置凭据与预算"}
                    </button>
                  )}
                </div>

                <div className="grid grid-cols-3 gap-2 rounded-lg border border-[#e6eff8] bg-background/80 p-2.5 tabular-nums">
                  <div>
                    <p className="text-[11px] text-muted-foreground">单次批量预检</p>
                    <p className="font-semibold text-foreground">{dollars(probePerRun)}</p>
                    <p className="text-[11px] text-muted-foreground">{selectedCount} 个项目合 1 次</p>
                  </div>
                  <div>
                    <p className="text-[11px] text-muted-foreground">单项目拉新上限</p>
                    <p className="font-semibold text-foreground">{dollars(detailPerProjectMax)}</p>
                    <p className="text-[11px] text-muted-foreground">有新增时最多 {parsedMaxRows} 条</p>
                  </div>
                  <div>
                    <p className="text-[11px] text-muted-foreground">预计月消耗</p>
                    <p className="font-semibold text-foreground">{approxRange(estMinUsd, estMaxUsd)}</p>
                    <p className="text-[11px] text-muted-foreground">{approxCnyRange(estMinUsd, estMaxUsd)}</p>
                  </div>
                </div>

                {data && (
                  <p className="text-[11px] leading-relaxed text-muted-foreground tabular-nums">
                    与自动挖链、指标补全共用 DataForSEO 预算硬上限：
                    <strong className="font-medium text-foreground">
                      日限 {data.dailyLimitUsd === null ? "不限" : dollars(data.dailyLimitUsd)} · 月限 {dollars(data.monthlyLimitUsd)}
                    </strong>
                    ，超额前自动暂停。
                  </p>
                )}
              </div>
            </>
          )}
        </div>

        <DialogFooter className="flex flex-wrap items-center justify-between gap-2 border-t pt-3 sm:justify-between">
          <Button size="sm" variant="outline" disabled={!form || !!busy} onClick={() => void saveConfig()}>
            {busy === "save" && <LoaderCircle className="animate-spin" />}
            保存设置
          </Button>
          <div className="flex items-center gap-2">
            {running ? (
              <Button size="sm" variant="destructive" disabled={!!busy} onClick={() => void stopSync()}>
                {busy === "stop" ? <LoaderCircle className="animate-spin" /> : <Square data-icon="inline-start" />}
                停止同步
              </Button>
            ) : (
              <Button
                size="sm"
                disabled={!form || !!busy || !dfsEnabled || selectedCount === 0}
                title={!dfsEnabled ? "请先在设置中启用 DataForSEO 凭据" : selectedCount === 0 ? "请先至少勾选 1 个监控项目" : "立即增量同步已选项目的最新外链并自动对账待审记录"}
                onClick={() => void startSync()}
              >
                {busy === "run" ? <LoaderCircle className="animate-spin" /> : <Play data-icon="inline-start" />}
                立即同步外链
              </Button>
            )}
            <Button size="sm" variant="ghost" disabled={!!busy} onClick={onClose}>
              关闭
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
