"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LoaderCircle, Plus, Search, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { ErrorNotice } from "./common";

type BlacklistItem = { id: number; domain: string; created_at: string };

async function fetchBlacklist(signal: AbortSignal) {
  const response = await fetch("/api/backlink-blacklist", { cache: "no-store", signal });
  const payload = (await response.json()) as { blacklist?: BlacklistItem[]; error?: string };
  if (!response.ok) throw new Error(payload.error ?? "加载黑名单失败");
  return payload.blacklist ?? [];
}

/**
 * 独立黑名单管理弹窗：从左侧底栏或外链库顶部随时打开，不再要求用户钻进旧的「反链库」里翻找。
 * 黑名单域名会自动从外链库总数、批量探索与批量发布中排除。
 */
export function BlacklistDialog({ onClose, onChanged }: { onClose: () => void; onChanged: () => void }) {
  const [items, setItems] = useState<BlacklistItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [domain, setDomain] = useState("");
  const [filter, setFilter] = useState("");
  const [error, setError] = useState<string | null>(null);
  const request = useRef<AbortController | null>(null);

  const load = useCallback(() => {
    const controller = new AbortController();
    request.current = controller;
    return fetchBlacklist(controller.signal)
      .then(items => { if (!controller.signal.aborted) setItems(items); })
      .catch((e: unknown) => {
        if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "加载黑名单失败");
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
  }, []);

  useEffect(() => {
    void load();
    return () => request.current?.abort();
  }, [load]);

  const refreshAfterChange = async (blacklist?: BlacklistItem[]) => {
    // 初次加载晚于增删完成时，避免旧列表覆盖最新结果。
    request.current?.abort();
    if (blacklist) {
      setItems(blacklist);
      setLoading(false);
    } else {
      setLoading(true);
      await load();
    }
  };

  const add = async () => {
    const clean = domain.trim();
    if (!clean) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/backlink-blacklist", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ domain: clean }),
      });
      const payload = (await response.json()) as { blacklist?: BlacklistItem[]; error?: string };
      if (!response.ok) throw new Error(payload.error ?? "添加黑名单失败");
      setDomain("");
      await refreshAfterChange(payload.blacklist);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "添加黑名单失败");
    } finally {
      setBusy(false);
    }
  };

  const remove = async (target: string) => {
    setBusy(true);
    setError(null);
    try {
      const response = await fetch("/api/backlink-blacklist", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ domain: target }),
      });
      const payload = (await response.json()) as { blacklist?: BlacklistItem[]; error?: string };
      if (!response.ok) throw new Error(payload.error ?? "移除黑名单失败");
      await refreshAfterChange(payload.blacklist);
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : "移除黑名单失败");
    } finally {
      setBusy(false);
    }
  };

  const visible = useMemo(() => {
    const keyword = filter.trim().toLowerCase();
    if (!keyword) return items;
    return items.filter((item) => item.domain.toLowerCase().includes(keyword));
  }, [filter, items]);

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-h-[88vh] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>域名黑名单（{items.length}）</DialogTitle>
          <DialogDescription>加入黑名单的域名（及其子域名）会自动从外链库统计、筛选、探索与批量发布中排除。</DialogDescription>
        </DialogHeader>

        <ErrorNotice message={error} />

        <div className="flex gap-2">
          <Input
            placeholder="输入要屏蔽的域名，如 spam.example.com"
            value={domain}
            onChange={(e) => setDomain(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && domain.trim() && !busy) void add();
            }}
          />
          <Button disabled={!domain.trim() || busy} onClick={() => void add()}>
            {busy ? <LoaderCircle data-icon="inline-start" className="animate-spin" /> : <Plus data-icon="inline-start" />}
            加入黑名单
          </Button>
        </div>

        <div className="relative">
          <Search className="pointer-events-none absolute top-2.5 left-2.5 size-4 text-muted-foreground" />
          <Input className="pl-8" placeholder="在已有黑名单中搜索…" value={filter} onChange={(e) => setFilter(e.target.value)} />
        </div>

        <div className="max-h-80 divide-y overflow-y-auto rounded-lg border">
          {loading && !items.length && <p className="py-8 text-center text-sm text-muted-foreground">加载中…</p>}
          {!loading && !visible.length && <p className="py-8 text-center text-sm text-muted-foreground">没有匹配的黑名单域名</p>}
          {visible.map((item) => (
            <div key={item.id} className="flex items-center justify-between gap-2 px-3 py-2 text-sm">
              <span className="truncate font-mono text-xs">{item.domain}</span>
              <Button size="icon-sm" variant="ghost" disabled={busy} aria-label={`移除 ${item.domain}`} onClick={() => void remove(item.domain)}>
                <Trash2 className="size-3.5 text-muted-foreground" />
              </Button>
            </div>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}
