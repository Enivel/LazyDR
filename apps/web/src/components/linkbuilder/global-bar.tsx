"use client";

import { useEffect, useId, useRef, useState } from "react";
import { AppWindow, Bell, BellRing, Bot, CheckCircle2, ChevronDown, KeyRound, Laptop, ListChecks, LoaderCircle, Pause, Play, RefreshCw, ShieldAlert, SlidersHorizontal, Square, TriangleAlert, X } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { api, isCloudSaasMode, isLocalWorkbench, jobDisplayTime, query, send, shortDate, usageText, type Health, type Job, type Meta, type Page, type Usage } from "./api";
import { ErrorNotice, Pager, StatusBadge, useResource } from "./common";
import { BrowserSpacesDialog } from "./browser-spaces-dialog";
import { EgoConnectDialog } from "./ego-connect-dialog";
import { ModelConfigDialog } from "./model-config-dialog";
import { JobDialog } from "./jobs";

const NOTIFY_PREF_KEY = "linkbuilder.desktopNotify";

/**
 * 全站共享的后台调度器状态与控制 hook。
 * 将运行态、模型用量、Google 登录确认、待办角标与桌面提醒收口在一处，保证任意页面都能实时感知后台状态。
 */
export function useRunnerController(version: number, onChanged: () => void, enabled = true, onOpenJob?: (id: string) => void) {
  const cloud = isCloudSaasMode();
  const [panel, setPanel] = useState<"devices" | "model" | "google" | null>(null);
  const [desktopNotify, setDesktopNotify] = useState(() => {
    try {
      return typeof window !== "undefined" && "Notification" in window && Notification.permission === "granted" && localStorage.getItem(NOTIFY_PREF_KEY) === "1";
    } catch {
      return false;
    }
  });
  // 云端模式空闲时完全停止 health/usage 轮询（由 /ws/web 休眠推送与操作事件驱动），有在途任务时 15s 兜底刷新
  const healthInterval = cloud ? 15_000 : 4000;
  const usageInterval = cloud ? 0 : 15000;
  const health = useResource<Health>(enabled ? "health" : null, healthInterval, version, {
    forceInterval: cloud,
    background: !cloud && desktopNotify,
    pollWhile: ({ runner }) => !cloud || Boolean(runner.running.length || runner.active || runner.queued),
  });
  const usage = useResource<{ today: Usage; total: Usage }>(enabled ? "usage" : null, usageInterval, version);
  const [notice, setNotice] = useState<string | null>(null);
  const [noticeSeq, setNoticeSeq] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const priorRounds = useRef(new Set<string>());

  const runner = health.data?.runner;
  const attentionCount = health.data?.attentionCount ?? 0;
  const waitingCount = health.data?.activeHumanCount ?? health.data?.needsHumanCount ?? runner?.waiting?.length ?? 0;

  const deviceState = !cloud ? "local" : !runner || health.error ? "unknown" : runner.browser.launched ? "online" : "offline";
  const googleState = runner?.browser.manualLogin
    ? "manual"
    : (cloud && runner?.pausedKind === "google") || runner?.browser.googleSession === "signed_out"
      ? "signed_out"
      : !health.error && (!cloud || deviceState === "online") && runner?.browser.googleSession === "ok" ? "ok" : "unknown";

  // 一进一出时总数可能不变。同一任务的新一轮请求也要重新提醒。
  useEffect(() => {
    if (!runner) return;
    const rounds = runner.waitingRounds ?? runner.waitingJobs?.filter(item => item.sessionId)
      ?? runner.waiting?.map(jobId => ({ jobId, since: undefined })) ?? [];
    const key = (item: { jobId: string; since?: string }) => `${item.jobId}/${item.since ?? ""}`;
    const next = rounds.find(item => !priorRounds.current.has(key(item)));
    priorRounds.current = new Set(rounds.map(key));
    if (desktopNotify && waitingCount && next && "Notification" in window && Notification.permission === "granted") {
      try {
        const notice = new Notification("LazyDR 有页面等待人工验证", {
          body: `当前有 ${waitingCount} 个页面等待处理，点击打开任务。`,
          tag: "linkbuilder-human-waiting",
        });
        notice.onclick = () => {
          notice.close();
          window.focus();
          onOpenJob?.(next.jobId);
        };
      } catch {
        /* ignore notification errors */
      }
    }
  }, [desktopNotify, waitingCount, runner, onOpenJob]);

  const showNotice = (message: string | null) => {
    setNotice(message);
    if (message) setNoticeSeq((seq) => seq + 1);
  };

  const toggleDesktopNotify = async () => {
    if (typeof window === "undefined" || !("Notification" in window)) {
      showNotice("当前浏览器不支持桌面通知。");
      return;
    }
    if (desktopNotify) {
      setDesktopNotify(false);
      try { localStorage.setItem(NOTIFY_PREF_KEY, "0"); } catch { /* ignore */ }
      showNotice("已关闭验证码桌面提醒。");
      return;
    }
    const perm = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
    if (perm === "granted") {
      setDesktopNotify(true);
      try { localStorage.setItem(NOTIFY_PREF_KEY, "1"); } catch { /* ignore */ }
      showNotice("已开启桌面提醒：遇到验证码等待处理时会第一时间通知你。");
    } else {
      setError("浏览器拒绝了通知权限，请在地址栏左侧允许通知后再试。");
    }
  };

  const runAction = async (task: () => Promise<unknown>, successMessage?: string) => {
    setBusy(true);
    setError(null);
    try {
      await task();
      if (successMessage) showNotice(successMessage);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "操作失败");
    } finally {
      setBusy(false);
    }
  };

  const toggleRunner = (enabled?: boolean) => runAction(async () => {
    const next = enabled ?? !runner?.enabled;
    if (next) {
      // 新版健康接口返回全库排队数。旧服务缺少该字段时仅在手动恢复前补查。
      const queued = runner?.queued ?? await api<Page<Job>>("jobs?status=queued&pageSize=1")
        .then((result) => result.total).catch(() => undefined);
      const summary = queued == null ? "当前排队数量未知" : `当前共 ${queued} 条排队任务`;
      if (queued !== 0 && !window.confirm(
        `恢复所有项目的调度？${summary}，其他项目符合条件的任务也可能开始执行。单独暂停的批次仍会保持暂停。`,
      )) return;
    }
    const result = await send<Partial<Health["runner"]>>("runner", { enabled: next });
    if (next) {
      if (result.pausedKind || result.enabled === false) {
        setError(result.pausedReason || "仍处于暂停状态，请检查设备与登录状态。");
      } else {
        if (panel === "google") setPanel(null);
        showNotice("已恢复所有项目的任务调度。单独暂停的批次仍然暂停。");
      }
    }
  });

  const openGoogleLogin = (message = "已打开专用浏览器。登录 Google 后，请回到工作台确认。") => {
    if (cloud) {
      setPanel("google");
      return;
    }
    return runAction(() => send("browser/login"), message);
  };

  const checkGoogleLogin = () => runAction(async () => {
    const { googleSession } = await send<{ googleSession: "ok" | "signed_out" | "unknown" }>("browser/check-google");
    if (googleSession === "unknown") setError("暂时无法确认 Google 登录。请检查网络和账号验证后重试。");
    else showNotice(googleSession === "ok" ? "已确认 Google 登录。调度设置保持不变。" : "Google 账号页要求登录，请在 Ego 中登录。");
  });

  const confirmGoogleLogin = async () => {
    if (cloud) {
      if (runner?.pausedKind === "google") await toggleRunner(true);
      else await health.refresh();
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await send<{ loggedIn: boolean; resumed: boolean; requeued: number; googleSession?: string }>("browser/login-done");
      if (result.loggedIn) {
        showNotice(`已确认 Google 登录${result.resumed ? "，已恢复所有项目的任务调度" : ""}${result.requeued ? `（${result.requeued} 个任务重新排队）` : ""}。`);
      } else if (result.googleSession === "unknown") {
        setError("暂时无法确认 Google 登录。请检查网络和账号验证，调度没有恢复。");
      } else {
        setError("没有检测到 Google 登录。请再点「登录 Google」，在弹出的窗口里完整登录（看到自己的账号头像），然后再点「我已登录，确认并恢复全部项目」。");
      }
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "操作失败");
    } finally {
      setBusy(false);
    }
  };

  return {
    health: health.data,
    refreshHealth: health.refresh,
    cloud,
    deviceState,
    googleState,
    panel,
    openDevices: () => setPanel("devices"),
    openModelConfig: () => setPanel("model"),
    closePanel: () => setPanel(null),
    runner,
    usage: usage.data,
    attentionCount,
    waitingCount,
    notice,
    noticeSeq,
    setNotice: showNotice,
    error: error ?? health.error,
    setError,
    busy,
    desktopNotify,
    toggleDesktopNotify,
    toggleRunner,
    openGoogleLogin,
    confirmGoogleLogin,
    checkGoogleLogin,
    notifyChanged: onChanged,
  };
}

export type RunnerController = ReturnType<typeof useRunnerController>;

function runnerLabel(ctrl: RunnerController, compact = false) {
  const { runner, deviceState, googleState } = ctrl;
  if (!runner) return ctrl.error ? "状态未知" : "连接中…";
  if (runner.browser.manualLogin) return "等待登录";
  if (runner.pausedKind === "google" && googleState === "unknown") return "登录待确认";
  if (runner.pausedKind === "google") return compact ? "需登录" : "需登录 Google";
  if (deviceState === "offline") return "设备离线";
  if (deviceState === "unknown") return compact ? "状态未知" : "设备状态未知";
  if (runner.pausedKind) return compact ? "已暂停" : "已自动暂停";
  if (!runner.enabled) {
    const bypass = runner.running.length || runner.bypassQueued;
    return bypass && !compact ? `暂停 · 临时执行 ${bypass}` : "已暂停";
  }
  if (runner.running.length) return compact ? "执行中" : `执行中 ${runner.running.length}`;
  if (!ctrl.health?.model.configured) return compact ? "待配置" : "需配置模型";
  if (ctrl.waitingCount) return compact ? "待处理" : `等待处理 ${ctrl.waitingCount}`;
  if (runner.queued) return compact ? "排队中" : `排队中 ${runner.queued}`;
  if (googleState === "signed_out") return compact ? "需登录" : "需登录 Google";
  if (compact) return "空闲";
  return googleState === "ok" ? "空闲就绪" : "空闲 · 登录待确认";
}

type ActiveJobsTab = "running" | "queued" | "needs_human" | "recent";
const JOB_KIND_LABELS: Record<string, string> = {
  explore: "探索",
  publish: "发布",
  article: "发文",
};

/**
 * 当前任务列表弹窗：从运行状态菜单按需挂载与轮询，展示执行中、排队中、等待人工与最近完成任务。
 */
function ActiveJobsDialog({
  ctrl,
  initialTab,
  onClose,
  onOpenJob,
}: {
  ctrl: RunnerController;
  initialTab: ActiveJobsTab;
  onClose: () => void;
  onOpenJob: (id: string) => void;
}) {
  const [tab, setTab] = useState<ActiveJobsTab>(initialTab);
  const [page, setPage] = useState(1);
  const [refreshSeq, setRefreshSeq] = useState(0);
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const runningRes = useResource<Page<Job>>(
    `jobs?${query({ status: "running", page: tab === "running" ? page : 1, pageSize: tab === "running" ? 25 : 1 })}`,
    tab === "running" ? 3000 : 5000,
    refreshSeq,
  );
  const queuedRes = useResource<Page<Job>>(
    `jobs?${query({ status: "queued", page: tab === "queued" ? page : 1, pageSize: tab === "queued" ? 25 : 1 })}`,
    tab === "queued" ? 3000 : 5000,
    refreshSeq,
  );
  const waitingRes = useResource<Page<Job>>(
    `jobs?${query({ status: "needs_human", page: tab === "needs_human" ? page : 1, pageSize: tab === "needs_human" ? 25 : 1 })}`,
    5000,
    refreshSeq,
  );
  const recentRes = useResource<Page<Job>>(
    `jobs?${query({
      status: ["live", "submitted", "explored", "blocked", "failed", "uncertain"],
      page: tab === "recent" ? page : 1,
      pageSize: tab === "recent" ? 25 : 1,
    })}`,
    tab === "recent" ? 5000 : 0,
    refreshSeq,
  );

  const currentRes =
    tab === "running"
      ? runningRes
      : tab === "queued"
        ? queuedRes
        : tab === "needs_human"
          ? waitingRes
          : recentRes;

  const cancelJob = async (job: Job) => {
    setCancellingId(job.id);
    setActionError(null);
    try {
      await send(`jobs/${job.id}/cancel`);
      ctrl.setNotice(`${job.sourceHost}：已${job.status === "running" ? "发送停止指令" : "取消排队"}。`);
      setRefreshSeq((s) => s + 1);
      ctrl.notifyChanged();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "操作失败");
    } finally {
      setCancellingId(null);
    }
  };

  const runner = ctrl.runner;
  const records = currentRes.data?.records ?? [];
  const tabs: Array<{ key: ActiveJobsTab; label: string; total: number | undefined; empty: string }> = [
    { key: "running", label: "执行中", total: runningRes.data?.total, empty: "当前没有正在执行的任务" },
    { key: "queued", label: "排队中", total: queuedRes.data?.total, empty: "当前没有排队中的任务" },
    { key: "needs_human", label: "等待人工", total: waitingRes.data?.total, empty: "当前没有等待人工处理的任务" },
    { key: "recent", label: "最近完成", total: recentRes.data?.total, empty: "暂无最近完成的任务" },
  ];
  const activeTabMeta = tabs.find((item) => item.key === tab)!;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-5xl">
        <DialogHeader>
          <div className="flex flex-wrap items-center justify-between gap-2 pr-6">
            <DialogTitle>当前任务列表</DialogTitle>
            <Button size="sm" variant="outline" onClick={() => setRefreshSeq((s) => s + 1)}>
              <RefreshCw data-icon="inline-start" />
              刷新
            </Button>
          </div>
          <DialogDescription>
            点击任意任务行可查看实时进度与日志；正在执行或排队中的任务支持直接停止或取消。
          </DialogDescription>
        </DialogHeader>

        <Tabs
          value={tab}
          onValueChange={(next) => {
            setTab(next as ActiveJobsTab);
            setPage(1);
          }}
        >
          <TabsList className="w-full justify-start overflow-x-auto">
            {tabs.map((item) => (
              <TabsTrigger key={item.key} value={item.key} className="gap-1.5">
                <span>{item.label}</span>
                {item.total != null && (
                  <Badge variant="secondary" className="h-5 px-1.5 text-[11px] tabular-nums">
                    {item.total.toLocaleString()}
                  </Badge>
                )}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>

        <ErrorNotice message={actionError ?? currentRes.error} />

        <div className="overflow-hidden rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>状态</TableHead>
                <TableHead>类型</TableHead>
                <TableHead>站点</TableHead>
                <TableHead>项目</TableHead>
                <TableHead>当前进度 / 原因</TableHead>
                <TableHead className="text-right">更新时间</TableHead>
                <TableHead className="text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {records.map((job) => {
                const canCancel = job.status === "running" || job.status === "queued";
                return (
                  <TableRow
                    key={job.id}
                    className="cursor-pointer hover:bg-muted/40"
                    onClick={() => onOpenJob(job.id)}
                  >
                    <TableCell>
                      <StatusBadge status={job.status} />
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground">
                      {JOB_KIND_LABELS[job.kind] ?? job.kind}
                    </TableCell>
                    <TableCell className="max-w-44 truncate font-medium">{job.sourceHost}</TableCell>
                    <TableCell className="max-w-36 truncate text-sm text-muted-foreground">
                      {job.projectName ?? "—"}
                    </TableCell>
                    <TableCell className="max-w-80 text-xs text-muted-foreground">
                      <span className="line-clamp-2" title={job.reason || job.stage || ""}>
                        {job.stage || job.reason || "—"}
                      </span>
                    </TableCell>
                    <TableCell className="text-right text-xs tabular-nums text-muted-foreground">
                      {shortDate(jobDisplayTime(job))}
                    </TableCell>
                    <TableCell className="text-right" onClick={(e) => e.stopPropagation()}>
                      {canCancel ? (
                        <Button
                          size="xs"
                          variant="outline"
                          disabled={cancellingId === job.id}
                          onClick={() => void cancelJob(job)}
                        >
                          <Square data-icon="inline-start" className="size-3" />
                          {job.status === "running" ? "停止" : "取消"}
                        </Button>
                      ) : (
                        <span className="text-xs text-muted-foreground">—</span>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
              {currentRes.data && !records.length && (
                <TableRow>
                  <TableCell colSpan={7} className="py-10 text-center text-sm text-muted-foreground">
                    {activeTabMeta.empty}
                  </TableCell>
                </TableRow>
              )}
              {!currentRes.data && !currentRes.error && (
                <TableRow>
                  <TableCell colSpan={7} className="py-10 text-center text-sm text-muted-foreground">
                    加载中…
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
          {currentRes.data && tab !== "running" && currentRes.data.totalPages > 1 && (
            <Pager data={currentRes.data} onChange={setPage} />
          )}
        </div>

        <DialogFooter className="flex-wrap items-center justify-between gap-2 sm:justify-between">
          <span className="text-xs text-muted-foreground">
            全局调度 · {runnerLabel(ctrl)}{runner && `（并发 ${runner.concurrency}）`}
          </span>
          <div className="flex items-center gap-2">
            {runner && (
              <Button size="sm" variant="outline" disabled={ctrl.busy || !runner} onClick={() => void ctrl.toggleRunner()}>
                {runner.enabled ? <Pause data-icon="inline-start" /> : <Play data-icon="inline-start" />}
                {runner.enabled ? "暂停全部" : "恢复全部项目"}
              </Button>
            )}
            <Button size="sm" variant="secondary" onClick={onClose}>
              关闭
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** 调度器三通道并发配置弹窗（支持在界面直接调整并持久化生效，默认 Ego 3+2、HTTP 50）。 */
export function ConcurrencyDialog({
  runner,
  onClose,
  onSaved,
}: {
  runner: Health["runner"] | undefined;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const initFast = runner?.channels?.ego_fast.concurrency ?? 3;
  const initInteractive = runner?.channels?.ego_interactive.concurrency ?? 2;
  const initHttp = runner?.channels?.http.concurrency ?? 50;
  const [egoFast, setEgoFast] = useState(String(initFast));
  const [egoInteractive, setEgoInteractive] = useState(String(initInteractive));
  const [httpConc, setHttpConc] = useState(String(initHttp));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fastNum = Math.max(1, Math.min(10, Math.floor(Number(egoFast) || 3)));
  const interNum = Math.max(1, Math.min(6, Math.floor(Number(egoInteractive) || 2)));
  const httpNum = Math.max(1, Math.min(100, Math.floor(Number(httpConc) || 50)));
  const egoTotal = fastNum + interNum;

  const submit = async () => {
    setSaving(true);
    setError(null);
    try {
      await send(
        "runner/config",
        {
          egoFastConcurrency: fastNum,
          egoInteractiveConcurrency: interNum,
          httpConcurrency: httpNum,
        },
        "PATCH",
      );
      onSaved(`并发已更新：Ego ${fastNum}+${interNum}（合计 ${egoTotal} 标签）、纯 HTTP ${httpNum}，已立即生效。`);
      onClose();
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存并发配置失败");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>调度器并发设置</DialogTitle>
          <DialogDescription>
            调整桌面 Ego 浏览器与纯 HTTP 直调的并发上限，保存后立即热生效并持久记住。
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 py-1 text-sm">
          <ErrorNotice message={error} />
          <div className="grid grid-cols-2 gap-3">
            <label className="space-y-1">
              <span className="block text-xs font-medium">Ego 极速通道（1~10）</span>
              <Input
                type="number"
                min={1}
                max={10}
                value={egoFast}
                onChange={(e) => setEgoFast(e.target.value)}
              />
              <span className="block text-[11px] text-muted-foreground">
                回放/常驻池 · 当前活跃 {runner?.channels?.ego_fast.active ?? 0}
              </span>
            </label>
            <label className="space-y-1">
              <span className="block text-xs font-medium">Ego 交互通道（1~6）</span>
              <Input
                type="number"
                min={1}
                max={6}
                value={egoInteractive}
                onChange={(e) => setEgoInteractive(e.target.value)}
              />
              <span className="block text-[11px] text-muted-foreground">
                首次探索/复杂站 · 当前活跃 {runner?.channels?.ego_interactive.active ?? 0}
              </span>
            </label>
          </div>
          <label className="block space-y-1">
            <span className="block text-xs font-medium">纯 HTTP 直调通道（1~100）</span>
            <Input
              type="number"
              min={1}
              max={100}
              value={httpConc}
              onChange={(e) => setHttpConc(e.target.value)}
            />
            <span className="block text-[11px] text-muted-foreground">
              不打开浏览器、几乎不占内存 · 当前活跃 {runner?.channels?.http.active ?? 0}
            </span>
          </label>
          <div className={cn(
            "rounded-lg border px-3 py-2 text-xs",
            egoTotal > 8
              ? "border-amber-500/50 bg-amber-500/10 text-amber-900 dark:text-amber-200"
              : "bg-muted/40 text-muted-foreground",
          )}>
            桌面 Ego 同时最多执行 <strong className="text-foreground tabular-nums">{egoTotal}</strong> 个标签（默认推荐 <strong>3 + 2 = 5</strong>）。
            {egoTotal > 8 ? " 超过 8 个在单台电脑上可能导致 Ego 响应变慢，建议保持在 3+2 ~ 5+3 之间。" : " 遇到 Ego 退出或连续建窗超时会自动暂停，不再强行拉起。"}
          </div>
        </div>
        <DialogFooter className="flex-wrap items-center justify-between gap-2 sm:justify-between">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={saving}
            onClick={() => {
              setEgoFast("3");
              setEgoInteractive("2");
              setHttpConc("50");
            }}
          >
            恢复推荐 (3+2)
          </Button>
          <div className="flex items-center gap-2">
            <Button type="button" size="sm" variant="outline" disabled={saving} onClick={onClose}>
              取消
            </Button>
            <Button type="button" size="sm" disabled={saving} onClick={() => void submit()}>
              {saving ? "保存中…" : "保存并生效"}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** 顶部常驻运行状态与快捷操作控件（用量、可点击任务状态胶囊、桌面提醒开关、暂停/恢复、登录 Google）。 */
export function RunnerStatusControls({ ctrl, onOpenJob }: { ctrl: RunnerController; onOpenJob?: (id: string) => void }) {
  const [jobsOpen, setJobsOpen] = useState(false);
  const [spacesOpen, setSpacesOpen] = useState(false);
  const [connectOpen, setConnectOpen] = useState(false);
  const [concurrencyOpen, setConcurrencyOpen] = useState(false);
  const [configOpen, setConfigOpen] = useState(false);
  const [localJobId, setLocalJobId] = useState<string | null>(null);
  const fallbackMeta = useResource<Meta>(!onOpenJob && localJobId ? "meta" : null, 0);
  const runner = ctrl.runner;
  const config = ctrl.health?.model;
  const active = Boolean(runner?.enabled && !runner.pausedKind && !runner.browser.manualLogin && ctrl.googleState === "ok" && ctrl.health?.model.configured);
  const tempCount = !runner?.enabled ? (runner?.running.length || runner?.bypassQueued || 0) : 0;
  const zombieSpaces = runner?.browser.spaces?.zombie ?? 0;
  const initialTab: ActiveJobsTab =
    (runner?.running.length ?? 0) > 0
      ? "running"
      : ctrl.waitingCount ? "needs_human" : runner?.queued || runner?.bypassQueued ? "queued" : "running";
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <span className="hidden text-xs text-muted-foreground xl:inline" title={`累计：${usageText(ctrl.usage?.total)}`}>
          今日 {usageText(ctrl.usage?.today)}
        </span>
        <button
          type="button"
          onClick={() => setJobsOpen(true)}
          title="点击查看当前任务列表"
          className="flex cursor-pointer items-center gap-1.5 rounded-full border bg-muted/40 px-2.5 py-1 text-xs text-muted-foreground transition hover:border-foreground/25 hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
        >
          {(active && runner?.running.length) || tempCount > 0 ? (
            <LoaderCircle className={cn("size-3.5 animate-spin", active ? "text-emerald-600" : "text-amber-600")} />
          ) : (
            <span
              className={cn(
                "size-1.5 rounded-full",
                active ? "bg-emerald-500" : "bg-amber-500",
              )}
            />
          )}
          {runnerLabel(ctrl)}
        </button>
        <Button
          size="icon-sm"
          variant={ctrl.desktopNotify ? "secondary" : "ghost"}
          onClick={() => void ctrl.toggleDesktopNotify()}
          aria-label={ctrl.desktopNotify ? "关闭验证码桌面提醒" : "开启验证码桌面提醒"}
          title={ctrl.desktopNotify ? "已开启验证码桌面提醒（点击关闭）" : "开启桌面提醒：有验证码等你处理时系统自动弹窗提示"}
        >
          {ctrl.desktopNotify ? <BellRing className="size-3.5 text-primary" /> : <Bell className="size-3.5 text-muted-foreground" />}
        </Button>
        <Button size="sm" variant="outline" disabled={ctrl.busy || !runner} onClick={() => void ctrl.toggleRunner()}>
          {runner?.enabled ? <Pause data-icon="inline-start" /> : <Play data-icon="inline-start" />}
          {runner?.enabled ? "暂停全部" : "恢复全部项目"}
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={ctrl.busy || runner?.browser.manualLogin}
          onClick={() => void ctrl.openGoogleLogin()}
        >
          <KeyRound data-icon="inline-start" />
          登录 Google
        </Button>
        {runner?.browser.driver === "ego" && (
          <Button
            size="sm"
            variant={zombieSpaces > 0 ? "secondary" : "ghost"}
            onClick={() => setSpacesOpen(true)}
            title="统一查看与清理工作台创建的 Ego Lite 窗口"
          >
            <AppWindow data-icon="inline-start" />
            窗口
            {zombieSpaces > 0 && (
              <span className="ml-1 rounded-full bg-destructive/15 px-1.5 py-px text-[10px] font-medium text-destructive tabular-nums">
                {zombieSpaces}
              </span>
            )}
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          onClick={() => setConcurrencyOpen(true)}
          disabled={ctrl.cloud}
          title={ctrl.cloud ? "并发由云端管理" : "配置桌面 Ego 并发（极速 + 交互）与纯 HTTP 并发数"}
        >
          <SlidersHorizontal data-icon="inline-start" />
          并发{" "}
          <span className="tabular-nums">
            {runner?.channels
              ? `${runner.channels.ego_fast.concurrency}+${runner.channels.ego_interactive.concurrency}`
              : runner?.concurrency ?? "—"}
          </span>
        </Button>
        <Button
          size="sm"
          variant={config?.unrestricted ? "secondary" : "ghost"}
          onClick={() => setConfigOpen(true)}
          title={config?.unrestricted ? "无限制模式已开启：验证码优先自解" : "配置模型 API 接口与凭据"}
        >
          {config?.unrestricted ? <ShieldAlert data-icon="inline-start" className="text-destructive" /> : <Bot data-icon="inline-start" />}
          API 配置
          {config?.unrestricted && <span className="ml-1 rounded-full bg-destructive/15 px-1.5 py-px text-[10px] font-medium text-destructive">无限制</span>}
        </Button>
        <Button
          size="sm"
          variant="outline"
          onClick={() => setConnectOpen(true)}
          title={isLocalWorkbench() ? "复制本机 AI 助手接入指令" : "查看远程本地 Ego 连接状态、复制 AI 助手一键接入提示词或管理 MCP 密钥"}
        >
          <Laptop data-icon="inline-start" />
          {isLocalWorkbench() ? "本地 Skill" : "云端接入"}
        </Button>
      </div>
      {connectOpen && (
        <EgoConnectDialog
          onClose={() => setConnectOpen(false)}
          onNotice={(msg) => ctrl.setNotice(msg)}
        />
      )}
      {jobsOpen && (
        <ActiveJobsDialog
          ctrl={ctrl}
          initialTab={initialTab}
          onClose={() => setJobsOpen(false)}
          onOpenJob={(id) => {
            setJobsOpen(false);
            if (onOpenJob) onOpenJob(id);
            else setLocalJobId(id);
          }}
        />
      )}
      {spacesOpen && (
        <BrowserSpacesDialog
          onClose={() => setSpacesOpen(false)}
          onChanged={() => ctrl.notifyChanged()}
          onNotice={(msg) => ctrl.setNotice(msg)}
          onOpenJob={(id) => {
            setSpacesOpen(false);
            if (onOpenJob) onOpenJob(id);
            else setLocalJobId(id);
          }}
        />
      )}
      {concurrencyOpen && (
        <ConcurrencyDialog
          runner={runner}
          onClose={() => setConcurrencyOpen(false)}
          onSaved={(msg) => {
            ctrl.setNotice(msg);
            ctrl.notifyChanged();
          }}
        />
      )}
      {configOpen && (
        <ModelConfigDialog
          onClose={() => setConfigOpen(false)}
          onSaved={() => ctrl.notifyChanged()}
        />
      )}
      {!onOpenJob && localJobId && (
        <JobDialog
          id={localJobId}
          meta={fallbackMeta.data}
          onClose={() => setLocalJobId(null)}
          onChanged={() => ctrl.notifyChanged()}
          onOpenSite={() => setLocalJobId(null)}
        />
      )}
    </>
  );
}

/** 仅菜单展开时补查健康接口未返回的队列总数。 */
function RunnerQueueSummary({ ctrl }: { ctrl: RunnerController }) {
  const runner = ctrl.runner;
  const queue = useResource<Page<Job>>(runner && runner.queued == null ? "jobs?status=queued&pageSize=1" : null);
  const waiting = useResource<Page<Job>>(runner && ctrl.health?.needsHumanCount == null ? "jobs?status=needs_human&pageSize=1" : null);
  return (
    <div className="flex justify-between gap-2 tabular-nums text-slate-600">
      <span>执行中 {runner?.running.length ?? "—"}</span>
      <span>排队中 {runner?.queued ?? queue.data?.total ?? "—"}</span>
      <span>等待人工 {ctrl.health?.needsHumanCount ?? waiting.data?.total ?? "—"}</span>
    </div>
  );
}

/** 单顶栏只展示调度状态，设备、登录和全局操作在菜单内查看。 */
export function RunnerStatusPill({
  ctrl,
  clientsSummary,
  onOpenJob,
}: {
  ctrl: RunnerController;
  clientsSummary?: { online: number; total: number } | null;
  onOpenJob?: (id: string) => void;
}) {
  const [jobsOpen, setJobsOpen] = useState(false);
  const [localJobId, setLocalJobId] = useState<string | null>(null);
  const fallbackMeta = useResource<Meta>(!onOpenJob && localJobId ? "meta" : null, 0);
  const runner = ctrl.runner;
  const initialTab: ActiveJobsTab = runner?.running.length ? "running" : ctrl.waitingCount ? "needs_human" : runner?.queued || runner?.bypassQueued ? "queued" : "running";
  const status = runnerLabel(ctrl);
  const device = { local: "本机执行", online: "在线", offline: "离线", unknown: "待确认" }[ctrl.deviceState];
  const login = { manual: "等待登录", signed_out: "需登录", ok: "已登录", unknown: "待确认" }[ctrl.googleState];
  const dotColor = !runner || ctrl.deviceState === "unknown"
    ? "bg-slate-400"
    : !runner.enabled || runner.pausedKind || ctrl.deviceState === "offline" || ctrl.googleState === "manual" ||
      ctrl.googleState === "signed_out" || !ctrl.health?.model.configured || ctrl.waitingCount
      ? "bg-amber-500"
      : runner.running.length || runner.queued
        ? "bg-sky-500"
        : ctrl.googleState === "ok" ? "bg-emerald-500" : "bg-slate-400";

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label={`运行状态 · ${status}`}
          title={`运行状态 · ${status}${ctrl.usage ? ` · 今日用量 ${usageText(ctrl.usage.today)}` : ""}`}
          className="inline-flex h-8 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1 text-xs font-medium whitespace-nowrap text-slate-600 transition hover:bg-slate-100 focus-visible:outline-2 focus-visible:outline-ring data-popup-open:bg-slate-100 sm:gap-1.5 sm:px-2"
        >
          <span aria-hidden className={cn("size-1.5 rounded-full", dotColor)} />
          {runnerLabel(ctrl, true)}
          <ChevronDown aria-hidden className="size-3.5 text-slate-400" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" sideOffset={8} className="w-68 max-w-[calc(100vw-1.5rem)]">
          <div className="space-y-2 px-2.5 py-2 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-semibold text-slate-900">全部项目</span>
              <span className="text-slate-600">{status}</span>
            </div>
            <RunnerQueueSummary ctrl={ctrl} />
            <div className="flex justify-between gap-2 text-slate-500">
              <span>执行设备</span>
              <span className="text-slate-700">{device}</span>
            </div>
            <div className="flex justify-between gap-2 text-slate-500">
              <span>Google 登录</span>
              <span className="text-slate-700">{login}</span>
            </div>
          </div>
          <DropdownMenuSeparator />
          {!ctrl.cloud && runner && !runner.browser.manualLogin && (
            <DropdownMenuItem disabled={ctrl.busy} className="cursor-pointer gap-2 px-2.5 py-2" onClick={() => void ctrl.checkGoogleLogin()}>
              <KeyRound />检查 Google 登录状态
            </DropdownMenuItem>
          )}
          <DropdownMenuItem className="cursor-pointer gap-2 px-2.5 py-2" onClick={() => setJobsOpen(true)}>
            <ListChecks />查看任务列表
          </DropdownMenuItem>
          <DropdownMenuItem className="cursor-pointer gap-2 px-2.5 py-2" onClick={ctrl.openDevices}>
            <Laptop />{ctrl.deviceState === "offline" ? "接入或管理设备" : "管理设备"}
            {clientsSummary && (
              <span className="ml-auto text-xs tabular-nums text-slate-500">{clientsSummary.online}/{clientsSummary.total} 在线</span>
            )}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            className="cursor-pointer gap-2 px-2.5 py-2"
            disabled={ctrl.busy || !runner}
            onClick={() => void ctrl.toggleRunner()}
          >
            {runner?.enabled ? <Pause /> : <Play />}
            {!runner ? "调度状态待确认" : runner.enabled ? "暂停所有项目的调度" : "恢复所有项目的调度"}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      {jobsOpen && (
        <ActiveJobsDialog
          ctrl={ctrl}
          initialTab={initialTab}
          onClose={() => setJobsOpen(false)}
          onOpenJob={(id) => {
            setJobsOpen(false);
            if (onOpenJob) onOpenJob(id);
            else setLocalJobId(id);
          }}
        />
      )}
      {!onOpenJob && localJobId && (
        <JobDialog
          id={localJobId}
          meta={fallbackMeta.data}
          onClose={() => setLocalJobId(null)}
          onChanged={() => ctrl.notifyChanged()}
          onOpenSite={() => setLocalJobId(null)}
        />
      )}
    </>
  );
}

/**
 * 右下角轻量非侵入式 Toast 通知：
 * - 使用原生 popover="manual" 进入顶层，不挤压页面主体排版；
 * - 鼠标悬停或键盘聚焦期间暂停自动关闭，确保操作和阅读不被打断；
 * - 优先使用 ariaNotify() 播报，并在不支持的浏览器回退至预挂载的 ARIA live region。
 */
function NoticeToast({ ctrl }: { ctrl: RunnerController }) {
  const toastId = useId();
  const popRef = useRef<HTMLDivElement | null>(null);
  const priorFocusRef = useRef<HTMLElement | null>(null);
  const [paused, setPaused] = useState(false);
  const hasAriaNotify = typeof document !== "undefined" && "ariaNotify" in document && typeof document.ariaNotify === "function";
  const runner = ctrl.runner;
  const canQuickStart = Boolean(
    runner && !runner.enabled && !runner.pausedKind && !runner.browser.manualLogin && (ctrl.notice?.includes("立即开始执行") || ctrl.notice?.includes("恢复全部项目")),
  );

  const spoken = canQuickStart ? `${ctrl.notice}，可执行操作` : ctrl.notice;
  useEffect(() => {
    const el = popRef.current as (HTMLDivElement & { showPopover?: () => void; hidePopover?: () => void }) | null;
    if (!ctrl.notice) {
      try { if (el?.matches(":popover-open")) el.hidePopover?.(); } catch { /* ignore */ }
      return;
    }
    if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement && !el?.contains(document.activeElement)) {
      priorFocusRef.current = document.activeElement;
    }
    try {
      if (el && typeof el.showPopover === "function" && !el.matches(":popover-open")) {
        el.showPopover();
      }
    } catch {
      /* fallback to fixed positioning when popover API is unavailable */
    }
    const doc = document as Document & { ariaNotify?: (text: string) => void };
    if (spoken && hasAriaNotify) doc.ariaNotify?.(spoken);
  }, [ctrl.notice, ctrl.noticeSeq, spoken, hasAriaNotify]);

  // 含「立即开始执行」按钮时保持常驻等待用户确认；普通提示在未聚焦/未悬停时 4.5 秒后自动收起
  useEffect(() => {
    if (!ctrl.notice || paused || canQuickStart) return;
    const timer = window.setTimeout(() => ctrl.setNotice(null), 4500);
    return () => window.clearTimeout(timer);
  }, [ctrl.notice, ctrl.noticeSeq, paused, canQuickStart, ctrl]);

  const dismiss = () => {
    const el = popRef.current as (HTMLDivElement & { hidePopover?: () => void }) | null;
    const wasFocusedInside = Boolean(el && document.activeElement && el.contains(document.activeElement));
    try { if (el?.matches(":popover-open")) el.hidePopover?.(); } catch { /* ignore */ }
    ctrl.setNotice(null);
    if (wasFocusedInside && priorFocusRef.current?.isConnected) {
      priorFocusRef.current.focus();
    }
  };

  return (
    <div role="region" aria-label="系统通知" className="absolute size-0">
      <p className="sr-only">系统通知播报</p>
      <div aria-live="polite" className="sr-only">
        {!hasAriaNotify && spoken && <span key={ctrl.noticeSeq}>{spoken}</span>}
      </div>
      {ctrl.notice && (
        <div
          ref={popRef}
          id={toastId}
          popover="manual"
          onMouseEnter={() => setPaused(true)}
          onMouseLeave={() => setPaused(false)}
          onFocus={() => setPaused(true)}
          onBlur={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setPaused(false);
          }}
          className="lb-toast z-50 flex items-start gap-2.5 rounded-xl border bg-card/95 p-3.5 text-sm text-card-foreground shadow-lg backdrop-blur"
        >
          <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-600" />
          <div className="min-w-0 flex-1 space-y-2">
            <p className="leading-snug [overflow-wrap:anywhere]">{ctrl.notice}</p>
            {canQuickStart && (
              <div>
                <Button
                  size="sm"
                  disabled={ctrl.busy}
                  onClick={() => {
                    void ctrl.toggleRunner(true);
                    dismiss();
                  }}
                >
                  <Play data-icon="inline-start" />
                  恢复全部项目
                </Button>
              </div>
            )}
          </div>
          <button
            type="button"
            popoverTarget={toastId}
            popoverTargetAction="hide"
            onClick={dismiss}
            aria-label="关闭通知"
            className="rounded-md p-1 text-muted-foreground transition hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
          >
            <X className="size-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * 全局异常与操作提示横幅：
 * 顶部仅保留需要立刻介入的系统级告警（Google 登录窗口、自动暂停、模型未配置、有验证码等待处理、或报错）；
 * 普通成功提示走右下角轻量 Toast，避免反复挤压页面排版。
 */
export function RunnerGlobalBanners({
  ctrl,
  onGoAttention,
  hideDeviceNotice = false,
}: {
  ctrl: RunnerController;
  onGoAttention: () => void;
  hideDeviceNotice?: boolean;
}) {
  const runner = ctrl.runner;
  const offline = ctrl.deviceState === "offline";
  const showPause = runner?.pausedReason && !(runner.pausedKind === "google" && runner.browser.manualLogin) && !(runner.pausedKind === "bridge_offline" && offline);
  const dfs = ctrl.cloud ? undefined : ctrl.health?.dataForSeo;
  const dfsWarning = dfs && ["cli_missing", "cli_unverified", "manual_missing", "invalid"].includes(dfs.state);
  const hasBanner =
    dfsWarning ||
    (offline && !hideDeviceNotice) ||
    Boolean(runner?.browser.manualLogin) ||
    Boolean(showPause) ||
    Boolean(ctrl.health && !ctrl.health.model.configured) ||
    ctrl.waitingCount > 0 ||
    Boolean(ctrl.error);

  const browserName = runner?.browser.driver === "ego" ? "Ego Lite" : "专用浏览器";
  return (
    <>
      {hasBanner && (
        <div className="flex flex-col gap-2.5">
          {offline && !hideDeviceNotice && (
            <Alert>
              <Laptop />
              <AlertTitle>没有在线的执行电脑</AlertTitle>
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>可以先创建项目和排队。请接入电脑或启动已授权电脑上的 Ego 客户端。</span>
                <Button size="sm" variant="outline" onClick={ctrl.openDevices}>接入或查看设备</Button>
              </AlertDescription>
            </Alert>
          )}
          {runner?.browser.manualLogin && !ctrl.cloud && (
            <Alert>
              <TriangleAlert />
              <AlertTitle>{browserName} 的登录页面正开着，发布任务已暂停</AlertTitle>
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>在 {browserName} 里完成 Google 登录后，点击确认。检测到登录后，系统将关闭登录页并恢复因登录暂停的调度。</span>
                <Button size="sm" disabled={ctrl.busy} onClick={() => void ctrl.confirmGoogleLogin()}>
                  我已登录，确认并恢复全部项目
                </Button>
              </AlertDescription>
            </Alert>
          )}

          {showPause && runner && (
            <Alert variant="destructive">
              <TriangleAlert />
              <AlertTitle>
                {runner.pausedKind === "google"
                  ? (ctrl.googleState === "unknown" ? "已暂停，Google 登录状态待确认" : "已暂停：需要登录 Google")
                  : runner.pausedKind === "auth"
                    ? "已自动暂停：模型 API Key 无效（401）"
                    : runner.pausedKind === "balance"
                      ? "已自动暂停：模型余额不足（402）"
                      : runner.pausedKind === "model"
                        ? "已自动暂停：模型连续调用失败"
                        : runner.pausedKind === "bridge_offline"
                          ? "已自动暂停：本地电脑客户端均已离线"
                          : runner.pausedKind === "ego"
                            ? "已自动暂停：Ego Lite 已退出或繁忙"
                            : "执行已自动暂停"}
              </AlertTitle>
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>
                  {runner.pausedReason}
                  {(runner.pausedKind === "auth" || runner.pausedKind === "balance") &&
                    " 请先更换有效的 API Key 或充值，再恢复全部项目。"}
                  {runner.pausedKind === "model" &&
                    " 请先检查模型配置或服务状态，再恢复全部项目。"}
                </span>
                {(runner.pausedKind === "auth" || runner.pausedKind === "balance" || runner.pausedKind === "model") && (
                  <Button size="sm" variant="outline" onClick={ctrl.openModelConfig}>配置模型</Button>
                )}
                {runner.pausedKind === "google" ? (
                  <Button
                    size="sm"
                    disabled={ctrl.busy}
                    onClick={() => void ctrl.openGoogleLogin(`已在 ${browserName} 打开登录页：登录 Google 后点顶部的「我已登录，确认并恢复全部项目」。`)}
                  >
                    {ctrl.cloud ? "查看登录步骤" : "登录 Google"}
                  </Button>
                ) : (
                  <Button size="sm" disabled={ctrl.busy} onClick={() => void ctrl.toggleRunner(true)}>
                    恢复全部项目
                  </Button>
                )}
              </AlertDescription>
            </Alert>
          )}

          {ctrl.health && !ctrl.health.model.configured && runner?.pausedKind !== "auth" && runner?.pausedKind !== "balance" && (
            <Alert variant="destructive">
              <TriangleAlert />
              <AlertTitle>模型未配置</AlertTitle>
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>请配置可用的模型后再开始自动发布。</span>
                <Button size="sm" variant="outline" onClick={ctrl.openModelConfig}>配置模型</Button>
              </AlertDescription>
            </Alert>
          )}

          {ctrl.waitingCount > 0 && (
            <Alert>
              <TriangleAlert />
              <AlertTitle>有 {ctrl.waitingCount} 个页面等待人工验证</AlertTitle>
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>完成验证后点「继续」。如果已手动提交内容，请选「仅核验」。</span>
                <Button size="sm" onClick={onGoAttention}>
                  查看全部项目的验证任务
                </Button>
              </AlertDescription>
            </Alert>
          )}

          {dfsWarning && (
            <Alert>
              <TriangleAlert />
              <AlertTitle>请检查本机 DataForSEO 设置</AlertTitle>
              <AlertDescription>{dfs.message}</AlertDescription>
            </Alert>
          )}
          <ErrorNotice message={ctrl.error} />
        </div>
      )}
      {ctrl.panel === "devices" && (
        <EgoConnectDialog
          onClose={() => { ctrl.closePanel(); ctrl.notifyChanged(); }}
          onNotice={(message) => { ctrl.setNotice(message); ctrl.notifyChanged(); }}
        />
      )}
      {ctrl.panel === "model" && <ModelConfigDialog onClose={ctrl.closePanel} onSaved={ctrl.notifyChanged} />}
      {ctrl.panel === "google" && (
        <Dialog open onOpenChange={(open) => !open && !ctrl.busy && ctrl.closePanel()}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>在执行电脑上登录 Google</DialogTitle>
              <DialogDescription>工作台账号和发布用的浏览器分别登录。</DialogDescription>
            </DialogHeader>
            <ol className="list-decimal space-y-2 pl-5 text-sm leading-relaxed">
              <li>在执行任务的电脑上启动 Ego Lite。若有多台设备，请选择出现登录提示的那台。</li>
              <li>在该电脑的 Ego 专用浏览器中打开 Google，登录并确认右上角已显示账号头像。</li>
              <li>{runner?.pausedKind === "google"
                ? "回到这里确认。系统会检查对应设备的会话，通过后恢复所有项目的任务调度。"
                : "云端会在执行任务时检查登录状态。若任务因登录暂停，请回来确认并恢复调度。"}</li>
            </ol>
            <ErrorNotice message={ctrl.error} />
            <DialogFooter>
              <Button variant="outline" disabled={ctrl.busy} onClick={ctrl.openDevices}>查看设备</Button>
              {runner?.pausedKind === "google" ? (
                <Button disabled={ctrl.busy || ctrl.deviceState !== "online"} onClick={() => void ctrl.confirmGoogleLogin()}>{ctrl.busy ? "正在检查…" : "确认登录并恢复全部项目"}</Button>
              ) : (
                <Button onClick={ctrl.closePanel}>知道了</Button>
              )}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
      <NoticeToast ctrl={ctrl} />
    </>
  );
}
