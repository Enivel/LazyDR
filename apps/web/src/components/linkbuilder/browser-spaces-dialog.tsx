"use client";

import { useState } from "react";
import { AppWindow, Pin, RefreshCw, Trash2, X } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { send, shortDate, type BrowserSpaceItem, type BrowserSpacesResponse } from "./api";
import { ErrorNotice, useResource } from "./common";

const KIND_LABELS: Record<BrowserSpaceItem["kind"], string> = {
  task: "任务",
  pool: "并发池",
  profile: "抓取",
  verify: "核验",
  login: "登录",
  probe: "探活",
  legacy: "旧标识",
  external: "外部",
};

const OWNERSHIP_LABELS: Record<string, string> = {
  agent: "自动托管",
  agentDelegatedToUser: "已交接用户",
  user: "用户接管",
  inactive: "非活跃",
};

function SpaceStatusBadge({ status }: { status: BrowserSpaceItem["status"] }) {
  if (status === "zombie") {
    return <Badge variant="destructive">僵尸窗口</Badge>;
  }
  if (status === "waiting_human") {
    return <Badge variant="outline" className="border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-300">等待人工</Badge>;
  }
  if (status === "active") {
    return <Badge variant="outline" className="border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300">活跃中</Badge>;
  }
  if (status === "pinned") {
    return (
      <Badge variant="secondary" className="gap-1">
        <Pin className="size-3" />
        已置顶保护
      </Badge>
    );
  }
  return <Badge variant="outline" className="text-muted-foreground">外部只读</Badge>;
}

/**
 * Ego 窗口统一维护弹窗：
 * 展示工作台在 Ego Lite 中创建的窗口标识与真实托管状态，支持一键清理僵尸窗口与单个手动关闭。
 */
export function BrowserSpacesDialog({
  onClose,
  onChanged,
  onOpenJob,
  onNotice,
}: {
  onClose: () => void;
  onChanged: () => void;
  onOpenJob?: (jobId: string) => void;
  onNotice: (message: string) => void;
}) {
  const [refreshSeq, setRefreshSeq] = useState(0);
  const [showExternal, setShowExternal] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [closingId, setClosingId] = useState<number | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const res = useResource<BrowserSpacesResponse>("browser/spaces", 8000, refreshSeq);
  const data = res.data;
  const loading = !data && !res.error;
  const summary = data?.summary;
  const autoCleanup = data?.autoCleanup;

  const visibleSpaces = (data?.spaces ?? []).filter((item) => showExternal || item.managed);

  const handleCleanup = async () => {
    setCleaning(true);
    setActionError(null);
    try {
      const result = await send<BrowserSpacesResponse>("browser/spaces/cleanup", { includePinned: false });
      if (result.skipped) {
        onNotice(result.reason || "当前有新窗口正在创建中，请稍后再试。");
      } else if ((result.cleaned ?? 0) > 0) {
        const failTip = result.failed?.length ? `，另有 ${result.failed.length} 个未能关闭` : "";
        onNotice(`已清理 ${result.cleaned} 个僵尸窗口${failTip}。`);
      } else if (result.failed?.length) {
        setActionError(`清理失败：${result.failed[0].name}（${result.failed[0].reason}）`);
      } else {
        onNotice("当前没有需要清理的僵尸窗口。");
      }
      setRefreshSeq((s) => s + 1);
      onChanged();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "清理失败");
    } finally {
      setCleaning(false);
    }
  };

  const handleCloseSpace = async (item: BrowserSpaceItem) => {
    const isActive = item.status === "active" || item.status === "waiting_human";
    if (isActive && typeof window !== "undefined") {
      const confirmed = window.confirm(`窗口「${item.name}」当前正被活跃任务使用，强制关闭会导致对应任务中断。确定要强制关闭吗？`);
      if (!confirmed) return;
    }
    setClosingId(item.spaceId);
    setActionError(null);
    try {
      const result = await send<BrowserSpacesResponse>(`browser/spaces/${item.spaceId}/close`, { force: isActive });
      if (result.closed) {
        onNotice(`已关闭窗口：${item.name}`);
      } else {
        setActionError(result.reason || `未能关闭窗口 ${item.name}`);
      }
      setRefreshSeq((s) => s + 1);
      onChanged();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : "关闭窗口失败");
    } finally {
      setClosingId(null);
    }
  };

  const activeCount = (summary?.active ?? 0) + (summary?.waitingHuman ?? 0);
  const zombieCount = summary?.zombie ?? 0;

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-5xl">
        <DialogHeader>
          <div className="flex flex-wrap items-center justify-between gap-2 pr-6">
            <DialogTitle className="flex items-center gap-2">
              <AppWindow className="size-4 text-muted-foreground" />
              Ego 窗口维护
            </DialogTitle>
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant={zombieCount > 0 ? "destructive" : "outline"}
                disabled={cleaning || loading || zombieCount === 0}
                onClick={() => void handleCleanup()}
              >
                <Trash2 data-icon="inline-start" />
                {cleaning ? "清理中…" : `清理僵尸窗口${zombieCount > 0 ? ` (${zombieCount})` : ""}`}
              </Button>
              <Button size="sm" variant="outline" disabled={loading} onClick={() => setRefreshSeq((s) => s + 1)}>
                <RefreshCw data-icon="inline-start" />
                刷新
              </Button>
            </div>
          </div>
          <DialogDescription>
            统一维护外链工作台创建的 Ego Lite 窗口（前缀 <code className="rounded bg-muted px-1 py-0.5 text-xs">SEO ·</code> 及历史旧标识）。系统会在启动时与后台每 2 分钟自动回收脱离托管的僵尸窗口，绝不触碰用户自建、置顶或外部窗口。
          </DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
          <div className="rounded-lg border bg-muted/20 px-3 py-2">
            <div className="text-xs text-muted-foreground">活跃托管窗口</div>
            <div className="mt-0.5 text-lg font-semibold tabular-nums">{summary ? activeCount : "—"}</div>
          </div>
          <div className="rounded-lg border bg-muted/20 px-3 py-2">
            <div className="text-xs text-muted-foreground">待清理僵尸窗口</div>
            <div className={`mt-0.5 text-lg font-semibold tabular-nums ${zombieCount > 0 ? "text-destructive" : ""}`}>
              {summary ? zombieCount : "—"}
            </div>
          </div>
          <div className="rounded-lg border bg-muted/20 px-3 py-2">
            <div className="text-xs text-muted-foreground">本次启动已累计回收</div>
            <div className="mt-0.5 text-lg font-semibold tabular-nums">{autoCleanup ? autoCleanup.totalCleanedCount : "—"}</div>
          </div>
          <div className="rounded-lg border bg-muted/20 px-3 py-2">
            <div className="text-xs text-muted-foreground">上次自动巡检</div>
            <div className="mt-0.5 text-sm font-medium tabular-nums">
              {autoCleanup?.lastRunAt ? shortDate(autoCleanup.lastRunAt) : "待巡检"}
            </div>
          </div>
        </div>

        <ErrorNotice message={actionError ?? res.error ?? autoCleanup?.lastError ?? null} />

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
          <span>
            工作台窗口 {summary?.managedTotal ?? 0} 个
            {summary?.pinned ? `（含 ${summary.pinned} 个置顶保护）` : ""}
            {summary ? ` · 外部/用户窗口 ${summary.external} 个` : ""}
          </span>
          <label className="inline-flex cursor-pointer items-center gap-1.5 select-none">
            <input
              type="checkbox"
              checked={showExternal}
              onChange={(e) => setShowExternal(e.target.checked)}
              className="size-3.5 rounded border-input accent-primary"
            />
            显示外部 / 用户窗口（只读）
          </label>
        </div>

        <div className="overflow-hidden rounded-lg border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>状态</TableHead>
                <TableHead>类型</TableHead>
                <TableHead>窗口标识</TableHead>
                <TableHead>控制权</TableHead>
                <TableHead>最近页面 / 关联任务</TableHead>
                <TableHead className="text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {visibleSpaces.map((item) => (
                <TableRow key={item.spaceId}>
                  <TableCell>
                    <SpaceStatusBadge status={item.status} />
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {KIND_LABELS[item.kind] ?? item.kind}
                  </TableCell>
                  <TableCell className="max-w-60">
                    <div className="truncate font-medium" title={item.name}>
                      {item.name}
                    </div>
                    <div className="text-[11px] text-muted-foreground tabular-nums">
                      #{item.spaceId}
                      {item.purpose ? ` · ${item.purpose}` : ""}
                    </div>
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">
                    {OWNERSHIP_LABELS[item.ownership] ?? item.ownership}
                  </TableCell>
                  <TableCell className="max-w-64 text-xs text-muted-foreground">
                    <div className="truncate" title={item.recentTabTitles.join(" | ")}>
                      {item.recentTabTitles[0] || "—"}
                    </div>
                    {(item.jobs ?? (item.jobId ? [{ id: item.jobId, sourceHost: item.jobSourceHost }] : [])).map(job => (
                      <button
                        type="button"
                        key={job.id}
                        onClick={() => onOpenJob?.(job.id)}
                        className="mt-0.5 block max-w-full truncate text-[11px] text-primary hover:underline"
                      >
                        关联任务：{job.sourceHost || job.id.slice(0, 8)}
                      </button>
                    ))}
                  </TableCell>
                  <TableCell className="text-right">
                    {item.managed && item.canClose ? (
                      <Button
                        size="sm"
                        variant={item.status === "zombie" ? "outline" : "ghost"}
                        disabled={closingId === item.spaceId}
                        onClick={() => void handleCloseSpace(item)}
                      >
                        <X data-icon="inline-start" />
                        {closingId === item.spaceId
                          ? "关闭中…"
                          : item.status === "active" || item.status === "waiting_human"
                            ? "强关"
                            : "关闭"}
                      </Button>
                    ) : (
                      <span className="text-xs text-muted-foreground">受保护</span>
                    )}
                  </TableCell>
                </TableRow>
              ))}
              {!loading && visibleSpaces.length === 0 && (
                <TableRow>
                  <TableCell colSpan={6} className="py-8 text-center text-sm text-muted-foreground">
                    当前没有工作台创建的 Ego 窗口
                  </TableCell>
                </TableRow>
              )}
              {loading && visibleSpaces.length === 0 && (
                <TableRow>
                  <TableCell colSpan={6} className="py-8 text-center text-sm text-muted-foreground">
                    正在读取 Ego Lite 窗口状态…
                  </TableCell>
                </TableRow>
              )}
            </TableBody>
          </Table>
        </div>

        <DialogFooter>
          <Button size="sm" variant="secondary" onClick={onClose}>
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
