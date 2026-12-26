"use client";

import { useState } from "react";
import { CheckCircle2, ChevronDown, ChevronRight, Link2, LoaderCircle, Pause, Play, Plus, RotateCcw, Sparkles, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { isCloudSaasMode, shortDate, send, type BoostLink, type BoostLinkStatus, type BoostLinkSummary, type Project } from "./api";
import { ErrorNotice, ExternalLink, useResource } from "./common";

type BoostLinksResponse = {
  records: BoostLink[];
  summary: BoostLinkSummary;
};

const STATUS_TABS: Array<{ key: BoostLinkStatus | "all"; label: string }> = [
  { key: "all", label: "全部" },
  { key: "active", label: "引流中" },
  { key: "done", label: "已完成" },
  { key: "paused", label: "已暂停" },
];

const STATUS_STYLE: Record<BoostLinkStatus, { label: string; className: string }> = {
  active: { label: "引流中", className: "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400" },
  done: { label: "已完成", className: "border-border bg-muted/60 text-muted-foreground" },
  paused: { label: "已暂停", className: "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400" },
};

/**
 * 项目级「待引流链接池」管理弹窗：
 * 用于录入或查看缺乏独立索引入口的外链专题页/资料页，后续发外链时顺带引流，达到目标次数后自动标为完成。
 */
export function BoostLinksDialog({
  project,
  onClose,
  onChanged,
}: {
  project: Project;
  onClose: () => void;
  onChanged: () => void;
}) {
  const cloud = isCloudSaasMode();
  const [filter, setFilter] = useState<BoostLinkStatus | "all">("all");
  const [version, setVersion] = useState(0);
  const [urlsText, setUrlsText] = useState("");
  const [note, setNote] = useState("");
  const [targetText, setTargetText] = useState("3");
  const [busy, setBusy] = useState(false);
  const [rowBusyId, setRowBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const list = useResource<BoostLinksResponse>(
    `projects/${project.id}/boost-links?status=${filter}`,
    0,
    version,
  );
  const summary = list.data?.summary ?? { total: 0, active: 0, done: 0, paused: 0 };
  const records = list.data?.records ?? [];

  const reload = () => {
    setVersion((v) => v + 1);
    onChanged();
  };

  const addLinks = async () => {
    if (!urlsText.trim()) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const target = Math.min(20, Math.max(1, Math.floor(Number(targetText) || 3)));
      const res = await send<{ added: number; skipped: number; invalid: string[] }>(
        `projects/${project.id}/boost-links`,
        {
          url: urlsText.trim(),
          note: note.trim() || undefined,
          targetMentions: target,
        },
      );
      setUrlsText("");
      setNote("");
      const parts = [`新增 ${res.added} 条`];
      if (res.skipped > 0) parts.push(`已更新/去重 ${res.skipped} 条`);
      if (res.invalid.length > 0) parts.push(`跳过无效 ${res.invalid.length} 条`);
      setNotice(parts.join(" · "));
      reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : "添加失败");
    } finally {
      setBusy(false);
    }
  };

  const updateRow = async (
    item: BoostLink,
    patch: { status?: BoostLinkStatus; targetMentions?: number },
    message: string,
  ) => {
    setRowBusyId(item.id);
    setError(null);
    setNotice(null);
    try {
      await send<BoostLink>(`projects/${project.id}/boost-links/${item.id}`, patch, "PATCH");
      setNotice(message);
      reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : "更新失败");
    } finally {
      setRowBusyId(null);
    }
  };

  const removeRow = async (item: BoostLink) => {
    if (!window.confirm(`从引流池删除 ${item.url} 及其提及记录？已发布的外链不会被删除。`)) return;
    setRowBusyId(item.id);
    setError(null);
    setNotice(null);
    try {
      await send<{ deleted: boolean }>(`projects/${project.id}/boost-links/${item.id}`, undefined, "DELETE");
      setNotice(`已删除 ${item.host} 的待引流链接`);
      reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : "删除失败");
    } finally {
      setRowBusyId(null);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[92vh] overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Link2 className="size-4 text-primary" />
            待引流链接池 · {project.name}
          </DialogTitle>
          <DialogDescription>
            {cloud
              ? "云端仅支持查看引流池。添加、修改、删除与自动引用仅在本地提供。"
              : "发布其他外链时，系统会尝试在内容中提及池内页面。达到目标次数或人工标记后显示已完成。"}
            提及次数按提交记录统计，无法证明链接已公开、被搜索引擎收录或带来访问。
          </DialogDescription>
        </DialogHeader>

        <ErrorNotice message={error ?? list.error} />

        {/* 后端聚合统计条 */}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/25 px-3 py-2 text-xs">
          <div className="flex flex-wrap items-center gap-4 tabular-nums">
            <span>
              总计 <b>{summary.total}</b>
            </span>
            <span className="text-emerald-700 dark:text-emerald-400">
              引流中 <b>{summary.active}</b>
            </span>
            <span className="text-muted-foreground">
              已完成 <b>{summary.done}</b>
            </span>
            <span className="text-amber-700 dark:text-amber-400">
              已暂停 <b>{summary.paused}</b>
            </span>
          </div>
          {notice && <span className="text-emerald-600 dark:text-emerald-400">{notice}</span>}
        </div>

        {/* 录入表单 */}
        {!cloud && <details className="rounded-lg border p-3">
          <summary className="cursor-pointer text-sm font-medium">添加待引流链接</summary>
          <div className="mt-2 flex flex-col gap-2.5">
          <p className="text-xs font-medium text-muted-foreground">手动添加待引流链接（支持换行批量粘贴）</p>
          <Textarea
            rows={2}
            placeholder={"粘贴 1 条或多条页面 URL（每行一条）\nhttps://directory.example.com/products/demo"}
            value={urlsText}
            onChange={(e) => setUrlsText(e.target.value)}
            disabled={busy}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Input
              className="min-w-44 flex-1"
              placeholder="可选备注（如：parsers 专题页，缺自然索引入口）"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              disabled={busy}
            />
            <div className="flex items-center gap-1.5 text-xs">
              <span className="text-muted-foreground">目标引用</span>
              <Input
                type="number"
                min={1}
                max={20}
                className="w-16 text-center tabular-nums"
                value={targetText}
                onChange={(e) => setTargetText(e.target.value)}
                disabled={busy}
              />
              <span className="text-muted-foreground">次后完成</span>
            </div>
            <Button size="sm" disabled={busy || !urlsText.trim()} onClick={() => void addLinks()}>
              {busy ? <LoaderCircle className="animate-spin" data-icon="inline-start" /> : <Plus data-icon="inline-start" />}
              加入引流池
            </Button>
          </div>
          </div>
        </details>}

        {/* 状态筛选 */}
        <div className="flex flex-wrap items-center gap-1.5">
          {STATUS_TABS.map((item) => (
            <Button
              key={item.key}
              size="sm"
              variant={filter === item.key ? "secondary" : "ghost"}
              className="h-7 px-2.5 text-xs"
              onClick={() => setFilter(item.key)}
            >
              {item.label}
              {item.key === "all" && summary.total > 0 ? ` (${summary.total})` : null}
              {item.key === "active" && summary.active > 0 ? ` (${summary.active})` : null}
              {item.key === "done" && summary.done > 0 ? ` (${summary.done})` : null}
              {item.key === "paused" && summary.paused > 0 ? ` (${summary.paused})` : null}
            </Button>
          ))}
        </div>

        {/* 列表 */}
        <div className="flex max-h-96 flex-col divide-y overflow-y-auto rounded-lg border">
          {!records.length ? (
            <div className="px-4 py-8 text-center text-xs text-muted-foreground">
              {!list.data && !list.error ? "加载中…" : "当前筛选下暂无待引流链接"}
            </div>
          ) : (
            records.map((item) => {
              const st = STATUS_STYLE[item.status];
              const isBusy = rowBusyId === item.id;
              const expanded = expandedId === item.id;
              return (
                <div key={item.id} className="flex flex-col gap-1.5 px-3 py-2.5 text-xs">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant="outline" className={`h-5 px-1.5 text-[11px] font-normal ${st.className}`}>
                          {st.label}
                        </Badge>
                        <Badge variant="outline" className="h-5 gap-1 px-1.5 text-[11px] font-normal text-muted-foreground">
                          {item.source === "auto" ? (
                            <>
                              <Sparkles className="size-3" />
                              AI 自动发现
                            </>
                          ) : (
                            "手动录入"
                          )}
                        </Badge>
                        <span className="tabular-nums text-muted-foreground">
                          已顺带 <b>{item.mentionCount}</b> / {item.targetMentions} 次
                        </span>
                      </div>
                      <div className="truncate font-mono text-xs">
                        <ExternalLink url={item.url} singleLine>
                          {item.url}
                        </ExternalLink>
                      </div>
                      {item.note && <p className="text-muted-foreground">{item.note}</p>}
                    </div>

                    <div className="flex shrink-0 items-center gap-1">
                      {item.mentionedIn.length > 0 && (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="h-7 px-2 text-xs text-muted-foreground"
                          onClick={() => setExpandedId(expanded ? null : item.id)}
                        >
                          {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
                          记录 ({item.mentionedIn.length})
                        </Button>
                      )}
                      {!cloud && <>
                      {item.status === "active" && (
                        <>
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 px-2 text-xs"
                            disabled={isBusy}
                            onClick={() => void updateRow(item, { status: "paused" }, "已暂停该链接引流")}
                            title="暂停自动携带"
                          >
                            <Pause className="mr-1 size-3" />
                            暂停
                          </Button>
                          <Button
                            size="sm"
                            variant="outline"
                            className="h-7 px-2 text-xs"
                            disabled={isBusy}
                            onClick={() => void updateRow(item, { status: "done" }, "已标记为完成")}
                            title="直接标记完成，不再自动带"
                          >
                            <CheckCircle2 className="mr-1 size-3" />
                            标完成
                          </Button>
                        </>
                      )}
                      {item.status === "paused" && (
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 px-2 text-xs"
                          disabled={isBusy}
                          onClick={() => void updateRow(item, { status: "active" }, "已恢复引流")}
                        >
                          <Play className="mr-1 size-3" />
                          恢复
                        </Button>
                      )}
                      {item.status === "done" && (
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-7 px-2 text-xs"
                          disabled={isBusy || item.mentionCount >= 18}
                          onClick={() =>
                            void updateRow(
                              item,
                              { status: "active", targetMentions: Math.min(20, item.mentionCount + 2) },
                              "已重新开启并追加 2 次引流目标",
                            )
                          }
                        >
                          <RotateCcw className="mr-1 size-3" />
                          再推 2 次
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="ghost"
                        className="h-7 px-2 text-xs text-destructive hover:text-destructive"
                        disabled={isBusy}
                        onClick={() => void removeRow(item)}
                        title="删除该记录"
                      >
                        <Trash2 className="size-3.5" />
                      </Button>
                      </>}
                    </div>
                  </div>

                  {expanded && item.mentionedIn.length > 0 && (
                    <div className="mt-1 rounded border bg-muted/20 px-2.5 py-2 text-[11px] text-muted-foreground">
                      <p className="mb-1 font-medium text-foreground">以下任务提交时曾提及该页面</p>
                      <ul className="space-y-1">
                        {item.mentionedIn.map((m, idx) => (
                          <li key={`${m.jobId}-${idx}`} className="flex flex-wrap items-center justify-between gap-2">
                            <span className="truncate">
                              {m.host}
                              {m.url ? (
                                <>
                                  {" · "}
                                  <ExternalLink url={m.url}>{m.url}</ExternalLink>
                                </>
                              ) : null}
                            </span>
                            <span className="shrink-0 tabular-nums">{shortDate(m.at)}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
