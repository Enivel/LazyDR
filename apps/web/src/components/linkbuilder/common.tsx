"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { AlertCircle, ArrowUpRight, ChevronDown, ChevronLeft, ChevronRight, LoaderCircle, Lock } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { api, isCloudSaasMode, jobStatusLabels, safeUrl, siteStatusLabels, type Page } from "./api";

// 多个视图共用的只读资源只合并在途请求，完成后立即失效，不缓存账号数据。
const sharedReads = new Map<string, Promise<unknown>>();

function readResource<T>(path: string, signal: AbortSignal): Promise<T> {
  if (path !== "projects" && path !== "meta") return api<T>(path, { signal });
  const existing = sharedReads.get(path);
  if (existing) return existing as Promise<T>;
  const promise = api<T>(path).finally(() => sharedReads.delete(path));
  sharedReads.set(path, promise);
  return promise;
}

/**
 * Polls a GET endpoint; keeps the last good data while a refresh is in flight.
 * 云端 SaaS 模式下由 /ws/web 休眠推送驱动实时刷新，普通短轮询自动降频至 >= 60s（除非显式 forceInterval），
 * 避免 3~10s 心跳反复唤醒 Durable Object 破坏 $0 休眠。
 */
export function useResource<T>(
  path: string | null,
  interval = 0,
  version = 0,
  options?: { forceInterval?: boolean; pollWhile?: (data: T) => boolean; background?: boolean },
) {
  const [state, setState] = useState<{ path: string | null; data: T | null; error: string | null }>({ path: null, data: null, error: null });
  const pending = useRef<{ path: string; controller: AbortController; refreshAgain: boolean; promise: Promise<void> } | null>(null);
  const activePath = useRef(path);
  const data = state.path === path ? state.data : null;
  const shouldPoll = data == null || !options?.pollWhile || options.pollWhile(data);
  const effectiveInterval = !shouldPoll ? 0 :
    interval > 0 && isCloudSaasMode() && !options?.forceInterval
      ? Math.max(interval, 60_000)
      : interval;
  const refresh = useCallback(async function refreshResource() {
    if (!path || activePath.current !== path) return;
    const current = pending.current;
    if (current?.path === path) {
      // 慢请求期间只排一次后续刷新，每次返回的结果都能渲染。
      current.refreshAgain = true;
      await current.promise;
      return;
    }
    const controller = new AbortController();
    const request = { path, controller, refreshAgain: false, promise: Promise.resolve() };
    pending.current = request;
    request.promise = readResource<T>(path, controller.signal)
      .then((data) => {
        if (pending.current === request) setState({ path, data, error: null });
      })
      .catch((error: unknown) => {
        if (pending.current === request)
          setState((prev) => ({ path, data: prev.path === path ? prev.data : null, error: error instanceof Error ? error.message : "加载失败" }));
      })
      .finally(() => {
        if (pending.current !== request) return;
        pending.current = null;
        if (request.refreshAgain) void refreshResource();
      });
    await request.promise;
  }, [path]);
  useEffect(() => {
    activePath.current = path;
    return () => {
      activePath.current = null;
      pending.current?.controller.abort();
      pending.current = null;
    };
  }, [path]);
  useEffect(() => {
    void refresh();
  }, [refresh, version]);
  useEffect(() => {
    if (!effectiveInterval || !path) return;
    const timer = setInterval(() => {
      if ((document.visibilityState === "visible" || options?.background) && !pending.current) void refresh();
    }, effectiveInterval);
    return () => clearInterval(timer);
  }, [refresh, effectiveInterval, path, options?.background]);
  return { data, error: state.path === path ? state.error : null, refresh };
}

export function useDebounced<T>(value: T, ms = 300) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return debounced;
}

export function ErrorNotice({ message }: { message: string | null | undefined }) {
  if (!message) return null;
  return (
    <Alert variant="destructive">
      <AlertCircle />
      <AlertDescription>{message}</AlertDescription>
    </Alert>
  );
}

const tone: Record<string, "default" | "secondary" | "destructive" | "outline"> = {
  live: "default",
  workable: "default",
  submitted: "secondary",
  explored: "secondary",
  blocked: "destructive",
  failed: "destructive",
  needs_human: "destructive",
  uncertain: "destructive",
  unsupported: "outline",
  cancelled: "outline",
};

export function StatusBadge({ status, kind = "job" }: { status: string; kind?: "job" | "site" }) {
  return (
    <Badge variant={tone[status] ?? "secondary"}>
      {status === "running" && <LoaderCircle data-icon="inline-start" className="animate-spin" />}
      {(kind === "site" ? siteStatusLabels : jobStatusLabels)[status] ?? status}
    </Badge>
  );
}

export type SiteStatusValue = "workable" | "unexplored" | "blocked" | "unsupported";
export const SITE_STATUS_OPTIONS: Array<{ value: SiteStatusValue; label: string }> = [
  { value: "workable", label: "已跑通" },
  { value: "unexplored", label: "未探索" },
  { value: "blocked", label: "无法发送" },
  { value: "unsupported", label: "不支持" },
];

export function SiteStatusMenu({
  status,
  autoSkip = false,
  disabled = false,
  onSelect,
}: {
  status: string;
  autoSkip?: boolean;
  disabled?: boolean;
  onSelect: (next: SiteStatusValue) => void;
}) {
  const variant = status === "unexplored" && autoSkip ? "outline" : (tone[status] ?? "secondary");
  const displayLabel =
    status === "unexplored"
      ? autoSkip
        ? "预判跳过"
        : "待尝试"
      : (siteStatusLabels[status] ?? status);
  const titleText =
    status === "unexplored"
      ? autoSkip
        ? "未探索（预判无入口/付费，自动发链默认跳过；点击可手动修改状态）"
        : "未探索新候选（自动发链会直接选用；点击可手动修改状态）"
      : "点击直接修改站点状态";
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            type="button"
            variant={variant}
            size="xs"
            disabled={disabled}
            title={titleText}
            className={`h-6 gap-1 px-2 text-xs font-medium${status === "unexplored" && autoSkip ? " text-muted-foreground" : ""}`}
            onClick={(e) => e.stopPropagation()}
          />
        }
      >
        {displayLabel}
        <ChevronDown className="size-3 opacity-75" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" onClick={(e) => e.stopPropagation()}>
        <DropdownMenuGroup>
          <DropdownMenuLabel>修改站点状态</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={status}
            onValueChange={(next) => {
              if (typeof next === "string" && next !== status) {
                onSelect(next as SiteStatusValue);
              }
            }}
          >
            {SITE_STATUS_OPTIONS.map((option) => (
              <DropdownMenuRadioItem key={option.value} value={option.value}>
                {option.label}
              </DropdownMenuRadioItem>
            ))}
          </DropdownMenuRadioGroup>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function Pager({
  data,
  onChange,
}: {
  data: Pick<Page<unknown>, "page" | "total" | "totalPages"> & {
    restricted?: boolean;
    maxVisiblePages?: number;
    hiddenCount?: number;
  };
  onChange: (page: number) => void;
}) {
  const effectiveMaxPage =
    data.restricted && typeof data.maxVisiblePages === "number" && data.maxVisiblePages > 0
      ? Math.min(Math.max(1, data.totalPages), data.maxVisiblePages)
      : Math.max(1, data.totalPages);
  const reachedPreviewCap = Boolean(data.restricted && data.page >= effectiveMaxPage && data.totalPages > effectiveMaxPage);
  const hiddenCount = data.hiddenCount ?? 0;

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-t px-4 py-3">
      <p className="text-xs text-muted-foreground">
        共 {data.total.toLocaleString()} 条 · 第 {data.page} / {effectiveMaxPage} 页
        {data.restricted && hiddenCount > 0 && (
          <span className="ml-1.5 text-[#0284c7]">
            （可预览前 {effectiveMaxPage} 页，其余 {hiddenCount.toLocaleString()} 条已隐藏）
          </span>
        )}
      </p>
      <div className="flex gap-2">
        <Button variant="outline" size="sm" disabled={data.page <= 1} onClick={() => onChange(data.page - 1)}>
          <ChevronLeft data-icon="inline-start" />
          上一页
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={data.page >= effectiveMaxPage}
          onClick={() => onChange(data.page + 1)}
          title={reachedPreviewCap ? `普通账号最多预览前 ${effectiveMaxPage} 页，剩余站点已隐藏保护` : undefined}
        >
          {reachedPreviewCap ? (
            <>
              <Lock data-icon="inline-start" className="size-3.5" />
              已达预览上限
            </>
          ) : (
            <>
              下一页
              <ChevronRight data-icon="inline-end" />
            </>
          )}
        </Button>
      </div>
    </div>
  );
}

export function ExternalLink({ url, children, singleLine = false }: { url: string | null | undefined; children: ReactNode; singleLine?: boolean }) {
  const href = safeUrl(url);
  if (!href) return <span className={singleLine ? "block truncate" : undefined}>{children}</span>;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      title={typeof children === "string" ? children : href}
      className={`inline-flex min-w-0 max-w-full gap-1 underline-offset-4 hover:underline ${singleLine ? "items-center" : "items-start"}`}
      onClick={(e) => e.stopPropagation()}
    >
      <span className={singleLine ? "min-w-0 truncate" : "min-w-0 [overflow-wrap:anywhere]"}>{children}</span>
      <ArrowUpRight className="size-3 shrink-0" />
    </a>
  );
}

export function MultiFilter({ label, values, options, onChange }: { label: string; values: string[]; options: { value: string; label: string }[]; onChange: (values: string[]) => void }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant={values.length ? "secondary" : "outline"} size="sm" />}>
        {label}
        {values.length > 0 ? ` · ${values.length}` : ""}
        <ChevronDown data-icon="inline-end" />
      </DropdownMenuTrigger>
      <DropdownMenuContent className="max-h-80 overflow-y-auto">
        <DropdownMenuGroup>
          <DropdownMenuLabel>{label}（可多选）</DropdownMenuLabel>
          {options.map((option) => (
            <DropdownMenuCheckboxItem
              key={option.value}
              checked={values.includes(option.value)}
              closeOnClick={false}
              onCheckedChange={(checked) => onChange(checked ? [...values, option.value] : values.filter((v) => v !== option.value))}
            >
              {option.label}
            </DropdownMenuCheckboxItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
