"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Check, CheckCircle2, Copy, KeyRound, Laptop, RefreshCw, RotateCw, Trash2, Unplug } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { isLocalWorkbench, saasFetch } from "./api";
import { ErrorNotice } from "./common";

type AuthorizedClient = {
  clientId: string;
  label: string;
  prefix: string;
  hostname: string;
  platform: string;
  arch: string;
  profileId: string;
  pid: number | null;
  online: boolean;
  connectedAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  activeJobs: number;
  waitingHuman: number;
};

type BridgeStatus = {
  connected: boolean;
  email?: string;
  device: {
    hostname: string;
    platform: string;
    arch: string;
    profileId: string;
    connectedAt: string;
  } | null;
  authorizedClients?: AuthorizedClient[];
  activeJobs: number;
  waitingHuman: number;
  pausedKind: string | null;
  pausedReason: string | null;
};

type TokenRow = {
  id: string;
  kind: "bridge" | "mcp";
  prefix: string;
  label: string;
  deviceHostname: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

type ConnectDialogProps = { onClose: () => void; onNotice: (msg: string) => void };

export function EgoConnectDialog(props: ConnectDialogProps) {
  return isLocalWorkbench() ? <LocalSkillDialog {...props} /> : <CloudConnectDialog {...props} />;
}

function LocalSkillDialog({ onClose, onNotice }: ConnectDialogProps) {
  const [prompt, setPrompt] = useState("");
  const [serverOrigin, setServerOrigin] = useState("");
  const [error, setError] = useState("");
  const [copied, setCopied] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    void fetch("/api/bridge/setup-prompt", { signal: controller.signal, cache: "no-store" })
      .then(async (res) => {
        if (!res.ok) throw new Error();
        const info = await res.json() as { mode?: string; serverOrigin?: string; prompt?: string };
        if (info.mode !== "local" || info.serverOrigin !== window.location.origin || !info.prompt) throw new Error();
        if (controller.signal.aborted) return;
        setServerOrigin(info.serverOrigin);
        setPrompt(info.prompt);
        setError("");
      })
      .catch(() => { if (!controller.signal.aborted) setError("无法读取本地接入指令，请重试。"); });
    return () => controller.abort();
  }, [attempt]);

  async function copy() {
    if (!prompt) return;
    try {
      await navigator.clipboard.writeText(prompt);
      setError("");
      setCopied(true);
      onNotice("已复制本地接入指令，请粘贴给这台 Mac 上的 AI 助手。");
    } catch {
      setError("复制失败，请手动选中下方的指令复制。");
    }
  }

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>本地 Skill 接入</DialogTitle>
          <DialogDescription>仅在这台电脑上使用。首次只读核对身份，无需登录或密钥。</DialogDescription>
        </DialogHeader>
        <ErrorNotice message={error} />
        <pre className="whitespace-pre-wrap break-all rounded-lg border bg-muted/40 p-3 text-xs leading-relaxed">
          {prompt || (error ? "尚未加载" : "正在加载接入指令…")}
        </pre>
        <p className="text-xs leading-relaxed text-muted-foreground">
          如需长期使用，可在本机仓库运行 <code>pnpm skill:install</code>，再让助手重新加载 Skill。已有自定义文件会保留。
        </p>
        <DialogFooter>
          {serverOrigin && <a href="/skill.md" target="_blank" rel="noreferrer" className="self-center text-xs underline">查看 Skill 指南</a>}
          {!prompt && error && <Button size="sm" variant="outline" onClick={() => setAttempt((n) => n + 1)}>重试</Button>}
          <Button size="sm" onClick={() => void copy()} disabled={!prompt}>
            {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
            {copied ? "已复制" : "复制接入指令"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function CloudConnectDialog({ onClose, onNotice }: ConnectDialogProps) {
  const [selectedTab, setTab] = useState<"clients" | "connect" | "tokens" | null>(null);
  const [prompt, setPrompt] = useState<string>("");
  const [mcpUrl, setMcpUrl] = useState<string>("");
  const [status, setStatus] = useState<BridgeStatus | null>(null);
  const [tokens, setTokens] = useState<TokenRow[] | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [tabError, setTabError] = useState<string | null>(null);
  const [refreshSeq, setRefreshSeq] = useState(0);
  const statusRequest = useRef<AbortController | null>(null);
  const [copiedPrompt, setCopiedPrompt] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [newlyRotated, setNewlyRotated] = useState<{ kind: string; rawToken: string } | null>(null);

  const connected = Boolean(status?.connected);
  const clients = status?.authorizedClients ?? [];
  const onlineClients = clients.filter((c) => c.online);
  const tab = selectedTab ?? (status && !connected && !clients.length ? "connect" : "clients");

  const refreshStatus = useCallback(() => {
    statusRequest.current?.abort();
    const controller = new AbortController();
    statusRequest.current = controller;
    return saasFetch("/api/bridge/status", { signal: controller.signal }).then(async (res) => {
      if (!res.ok) throw new Error("无法读取设备状态，请检查工作台登录状态并刷新。");
      const data = await res.json() as BridgeStatus;
      if (typeof data.connected !== "boolean") throw new Error("未收到有效的设备状态，请刷新重试。");
      if (!controller.signal.aborted) {
        setStatus(data);
        setStatusError(null);
      }
    }).catch((e: unknown) => {
      if (!controller.signal.aborted) {
        setStatus(null);
        setStatusError(e instanceof Error ? e.message : "设备状态读取失败");
      }
    }).finally(() => {
      if (statusRequest.current === controller) statusRequest.current = null;
    });
  }, []);

  const refreshAll = () => {
    setRefreshSeq((seq) => seq + 1);
    return refreshStatus();
  };

  useEffect(() => {
    void refreshStatus();
    const poll = () => {
      if (document.visibilityState === "visible" && !statusRequest.current) void refreshStatus();
    };
    const timer = window.setInterval(poll, 5000);
    document.addEventListener("visibilitychange", poll);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", poll);
      statusRequest.current?.abort();
    };
  }, [refreshStatus]);

  // 接入说明与密钥按需读取，设备在线状态单独刷新。
  useEffect(() => {
    if (tab === "clients") return;
    const controller = new AbortController();
    const url = tab === "connect" ? "/api/bridge/setup-prompt" : "/api/auth/tokens";
    void saasFetch(url, { signal: controller.signal }).then(async (res) => {
      const data = await res.json() as { prompt?: string; mcpUrl?: string; tokens?: TokenRow[] };
      if (controller.signal.aborted) return;
      if (!res.ok || (tab === "connect" ? !data.prompt : !Array.isArray(data.tokens))) throw new Error();
      if (data.mcpUrl) setMcpUrl(data.mcpUrl);
      if (data.prompt) setPrompt(data.prompt);
      if (data.tokens) setTokens(data.tokens);
      setTabError(null);
    }).catch(() => {
      if (!controller.signal.aborted) setTabError(tab === "connect" ? "接入说明暂时无法加载，请刷新重试。" : "密钥列表暂时无法加载，请刷新重试。");
    });
    return () => controller.abort();
  }, [tab, refreshSeq]);

  const copyPrompt = async () => {
    if (!prompt) return;
    try {
      await navigator.clipboard.writeText(prompt);
      setError(null);
      setCopiedPrompt(true);
      onNotice("已复制接入指令。请粘贴到执行电脑上的 AI 助手，再核对设备码并授权。");
      setTimeout(() => setCopiedPrompt(false), 2000);
    } catch {
      setError("复制失败，请手动选中下方提示词复制。");
    }
  };

  const disconnectLocal = async (clientId?: string, hostname?: string) => {
    if (!window.confirm(`确认断开${clientId ? hostname || "这台电脑" : "全部在线电脑"}？运行中的任务可能中断，设备授权将保留。`)) return;
    setBusy(true);
    setError(null);
    try {
      const res = await saasFetch("/api/bridge/disconnect", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(clientId ? { clientId } : {}),
      });
      if (!res.ok) throw new Error("退出守护程序请求失败");
      const result = await res.json() as { disconnected: boolean };
      if (!result.disconnected) {
        onNotice("设备已离线，无需重复断开。");
        await refreshAll();
        return;
      }
      onNotice(
        clientId
          ? `已向「${hostname || clientId}」发送退出指令，该电脑上的本地守护进程将自动关闭。`
          : "已向全部在线电脑发送退出指令，本地后台进程将自动停止。",
      );
      await refreshAll();
    } catch (e) {
      setError(e instanceof Error ? e.message : "操作失败");
    } finally {
      setBusy(false);
    }
  };

  const rotateToken = async (kind: "bridge" | "mcp") => {
    if (!window.confirm(kind === "bridge" ? "轮换将使全部 Ego 密钥失效并断开已连接电脑，确认轮换？" : "轮换将使全部旧 MCP 密钥失效，确认轮换？")) return;
    setBusy(true);
    setError(null);
    try {
      const res = await saasFetch("/api/auth/tokens/rotate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind }),
      });
      const json = (await res.json().catch(() => ({}))) as { error?: string; rawToken?: string };
      if (!res.ok) throw new Error(json.error || "轮换失败");
      if (json.rawToken) setNewlyRotated({ kind, rawToken: json.rawToken });
      onNotice(kind === "bridge" ? "已轮换本地 Ego 连接密钥，旧连接已断开。" : "已轮换远程 MCP 密钥。");
      await refreshAll();
    } catch (e) {
      setError(e instanceof Error ? e.message : "轮换失败");
    } finally {
      setBusy(false);
    }
  };

  const revokeToken = async (tokenId: string, kind: "bridge" | "mcp") => {
    if (!window.confirm(kind === "bridge" ? "确认撤销这台电脑的授权？它将断开连接，重新接入需再次授权。" : "确认吊销此 MCP 密钥？使用它的客户端将失去访问权限。")) return;
    setBusy(true);
    setError(null);
    try {
      const res = await saasFetch("/api/auth/tokens/revoke", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ tokenId, kind }),
      });
      if (!res.ok) throw new Error("吊销失败");
      if (newlyRotated?.kind === kind) setNewlyRotated(null);
      onNotice("已吊销该密钥。");
      await refreshAll();
    } catch (e) {
      setError(e instanceof Error ? e.message : "吊销失败");
    } finally {
      setBusy(false);
    }
  };

  const formatOs = (raw: string) => {
    const s = raw.toLowerCase();
    if (s.includes("darwin") || s.includes("mac")) return "macOS";
    if (s.includes("win")) return "Windows";
    if (s.includes("linux")) return "Linux";
    return raw || "Desktop";
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>连接执行电脑</DialogTitle>
          <DialogDescription>
            云端安排任务，在线电脑使用 Ego Lite 浏览器执行。可以接入多台电脑，发布时选择其中一台。
          </DialogDescription>
        </DialogHeader>

        <ErrorNotice message={error ?? statusError ?? tabError} />

        {/* 静态语义连接状态条（严格不使用呼吸点） */}
        <div
          className={cn(
            "flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3.5 py-2.5 text-sm",
            connected
              ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-950 dark:text-emerald-100"
              : "border-amber-500/35 bg-amber-500/10 text-amber-950 dark:text-amber-100",
          )}
        >
          <div className="flex items-center gap-2">
            {connected ? <CheckCircle2 className="size-4 text-emerald-600" /> : <Laptop className="size-4 text-amber-600" />}
            <div>
              <div className="font-medium">
                {!status ? statusError ? "设备状态未知" : "正在检查设备…" : connected
                  ? onlineClients.length > 0
                    ? `${onlineClients.length} 台电脑在线（${onlineClients.map((c) => c.hostname).slice(0, 3).join("、")}${onlineClients.length > 3 ? " 等" : ""}）`
                    : `本地 Ego 已在线 · ${status?.device?.hostname || "已连接设备"}`
                  : "当前没有在线电脑"}
              </div>
              <div className="text-xs opacity-80">
                {!status ? "连接状态以设备回报为准。" : connected
                  ? `并发执行中 ${status?.activeJobs ?? 0} 个 · 等待人工验证 ${status?.waitingHuman ?? 0} 个`
                  : clients.length ? "已有授权，请在执行电脑上启动连接程序，或重新接入。" : "你可以先创建项目或排队，连接成功后才能执行。"}
              </div>
            </div>
          </div>
          <div className="flex items-center gap-1.5">
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => void refreshAll()} aria-label="刷新设备状态" title="刷新状态">
              <RefreshCw className="size-3.5" />
            </Button>
            {!connected && tab !== "connect" && status && (
              <Button size="sm" variant="outline" onClick={() => { setTabError(null); setTab("connect"); }}>接入电脑</Button>
            )}
            {connected && (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void disconnectLocal()}>
                <Unplug className="size-3.5" />
                断开全部电脑
              </Button>
            )}
          </div>
        </div>

        <Tabs value={tab} onValueChange={(v) => { setTabError(null); setError(null); setTab(v as "clients" | "connect" | "tokens"); }} className="w-full">
          <TabsList className="grid w-full grid-cols-3">
            <TabsTrigger value="clients">设备{status && ` ${onlineClients.length}/${clients.length}`}</TabsTrigger>
            <TabsTrigger value="connect">接入电脑</TabsTrigger>
            <TabsTrigger value="tokens">高级设置</TabsTrigger>
          </TabsList>

          <TabsContent value="clients" className="mt-3 space-y-2.5">
            {!status ? null : clients.length === 0 ? (
              <div className="rounded-lg border border-dashed py-7 text-center text-xs text-muted-foreground">
                暂无已授权的电脑。<Button size="sm" variant="link" onClick={() => setTab("connect")}>接入第一台电脑</Button>
              </div>
            ) : (
              <div className="max-h-72 space-y-2 overflow-auto pr-0.5">
                {clients.map((c) => (
                  <div
                    key={c.clientId}
                    className={cn(
                      "flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2.5 text-xs",
                      c.online ? "border-emerald-500/35 bg-card" : "bg-muted/20",
                    )}
                  >
                    <div className="min-w-0 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-medium text-foreground">{c.hostname || c.label}</span>
                        <span
                          className={cn(
                            "rounded-full px-2 py-0.5 text-[11px] font-medium",
                            c.online
                              ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
                              : "bg-muted text-muted-foreground",
                          )}
                        >
                          {c.online ? "在线" : "离线"}
                        </span>
                        <span className="rounded-full border bg-muted/40 px-2 py-0.5 text-[11px] text-muted-foreground">
                          {formatOs(c.platform)}
                          {c.arch ? ` · ${c.arch}` : ""}
                        </span>
                      </div>
                      <div className="text-[11px] text-muted-foreground">
                        {c.online
                          ? `执行中 ${c.activeJobs} · 待人工验证 ${c.waitingHuman}${c.pid ? ` · PID ${c.pid}` : ""}${c.connectedAt ? ` · 上线于 ${new Date(c.connectedAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}` : ""}`
                          : `当前离线${c.lastUsedAt ? ` · 最近活跃 ${new Date(c.lastUsedAt).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })}` : ""}`}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {c.online && (
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          onClick={() => void disconnectLocal(c.clientId, c.hostname)}
                          title="通知该电脑退出后台守护进程并关闭受管任务窗口"
                        >
                          <Unplug className="size-3.5" />
                          断开电脑
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busy}
                        onClick={() => void revokeToken(c.clientId, "bridge")}
                        aria-label={`撤销 ${c.hostname || c.label} 的授权`}
                        title="移除该设备授权并断开连接"
                      >
                        <Trash2 className="size-3.5 text-destructive" />
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </TabsContent>

          <TabsContent value="connect" className="mt-3 space-y-3">
            <ol className="list-decimal space-y-2 pl-5 text-sm leading-relaxed">
              <li>在要执行任务的电脑上准备 Ego Lite 和可运行命令的 AI 助手，例如 Codex、Claude Code 或 Cursor。</li>
              <li>复制下面的指令，粘贴给这台电脑上的助手。它会检查 Ego Lite 并打开授权页。</li>
              <li>用当前工作台账号登录，核对设备名和设备码。批准后请保持助手运行，直到这台电脑显示在线。</li>
            </ol>
            <Button size="sm" disabled={!prompt} onClick={() => void copyPrompt()}>
              {copiedPrompt ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
              {copiedPrompt ? "已复制" : "复制接入指令"}
            </Button>
            <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-lg border bg-muted/40 p-3 text-xs leading-relaxed text-foreground">
              {prompt || (tabError ? "请点击上方刷新按钮重试" : "正在加载接入指令…")}
            </pre>
            <p className="text-xs leading-relaxed text-muted-foreground">
              指令不包含私有密钥。授权同时允许助手通过 MCP 管理项目和任务，可在高级设置中单独撤销。重启电脑后请重新连接。
            </p>
          </TabsContent>

          <TabsContent value="tokens" className="mt-3 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-muted/30 px-3 py-2 text-xs">
              <div className="space-y-0.5">
                <div className="font-medium text-foreground">云端远程 MCP 端点（Streamable HTTP）</div>
                <code className="text-muted-foreground">{mcpUrl || "/mcp"}</code>
              </div>
              <div className="flex items-center gap-1.5">
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void rotateToken("bridge")}>
                  <RotateCw className="size-3.5" />
                  轮换 Ego 密钥
                </Button>
                <Button size="sm" variant="outline" disabled={busy} onClick={() => void rotateToken("mcp")}>
                  <KeyRound className="size-3.5" />
                  轮换 MCP 密钥
                </Button>
              </div>
            </div>

            {newlyRotated && (
              <div className="rounded-lg border border-emerald-500/40 bg-emerald-500/10 p-3 text-xs">
                <div className="font-medium text-foreground">
                  新签发 {newlyRotated.kind === "bridge" ? "Ego 连接密钥" : "远程 MCP 密钥"}（仅展示一次，请立即保存）：
                </div>
                <code className="mt-1 block break-all rounded bg-background px-2 py-1 text-foreground">
                  {newlyRotated.rawToken}
                </code>
              </div>
            )}

            <div className="max-h-52 space-y-1.5 overflow-auto">
              {!tokens ? <p className="text-xs text-muted-foreground">{tabError ? "密钥状态未知" : "正在读取密钥…"}</p> : tokens.filter((t) => !t.revokedAt).length === 0 ? (
                <div className="rounded-lg border border-dashed py-6 text-center text-xs text-muted-foreground">
                  暂无活跃令牌，完成一次 AI 助手接入或点击上方轮换按钮生成。
                </div>
              ) : (
                tokens
                  .filter((t) => !t.revokedAt)
                  .map((tk) => (
                    <div key={tk.id} className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs">
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex items-center gap-2 font-medium text-foreground">
                          <span className="rounded border bg-muted px-1.5 py-px text-[10px] uppercase">{tk.kind}</span>
                          <span className="truncate">{tk.label || tk.prefix}</span>
                        </div>
                        <div className="font-mono text-[11px] text-muted-foreground">
                          {tk.prefix}
                          {tk.lastUsedAt ? ` · 最近使用 ${new Date(tk.lastUsedAt).toLocaleString()}` : " · 尚未使用"}
                        </div>
                      </div>
                      <Button size="icon-sm" variant="ghost" disabled={busy} onClick={() => void revokeToken(tk.id, tk.kind)} title="吊销此密钥">
                        <Trash2 className="size-3.5 text-destructive" />
                      </Button>
                    </div>
                  ))
              )}
            </div>
          </TabsContent>
        </Tabs>

        <DialogFooter>
          <Button variant="outline" size="sm" disabled={busy} onClick={onClose}>
            关闭
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
